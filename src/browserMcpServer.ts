import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	type CallToolResult,
	type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import * as vscode from 'vscode';

type McpToolResult = CallToolResult;
type McpToolDefinition = Tool;

// Serializes overlapping CDP sessions targeting the same VS Code BrowserTab
// when multiple Browser Copilot chat tabs invoke browser tools concurrently.
const browserTabCdpQueues = new WeakMap<vscode.BrowserTab, Promise<void>>();

interface CdpMessage {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code?: number; message?: string; data?: unknown };
	sessionId?: string;
}

export interface BrowserTabSummary {
	index: number;
	title: string;
	url: string;
	isActive: boolean;
}

const TOOL_DEFINITIONS: McpToolDefinition[] = [
	{
		name: 'list_browser_tabs',
		description: 'List all currently open VS Code Integrated Browser tabs with their 0-based index, title, URL, and active status.',
		inputSchema: {
			type: 'object',
			properties: {},
		},
	},
	{
		name: 'open_browser_tab',
		description: 'Open a new VS Code Integrated Browser tab at the given URL.',
		inputSchema: {
			type: 'object',
			properties: {
				url: { type: 'string', description: 'The URL to open (e.g. https://example.com).' },
				viewColumn: {
					type: 'string',
					enum: ['active', 'beside'],
					description: 'Where to open the tab. Defaults to "active".',
				},
				preserveFocus: { type: 'boolean', description: 'When true, do not steal focus.' },
				background: { type: 'boolean', description: 'When true, open in the background.' },
			},
			required: ['url'],
		},
	},
	{
		name: 'close_browser_tab',
		description: 'Close a VS Code Integrated Browser tab by its 0-based index (defaults to the active browser tab).',
		inputSchema: {
			type: 'object',
			properties: {
				index: { type: 'integer', minimum: 0, description: '0-based tab index from list_browser_tabs. Omit for active tab.' },
			},
		},
	},
	{
		name: 'navigate_browser_tab',
		description: 'Navigate an existing Integrated Browser tab to a new URL via CDP Page.navigate.',
		inputSchema: {
			type: 'object',
			properties: {
				url: { type: 'string', description: 'Destination URL.' },
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
			},
			required: ['url'],
		},
	},
	{
		name: 'read_browser_tab',
		description: 'Read content (visible text, HTML, or links) from a VS Code Integrated Browser tab.',
		inputSchema: {
			type: 'object',
			properties: {
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
				mode: {
					type: 'string',
					enum: ['text', 'html', 'links'],
					description: 'Extraction mode: "text" (default), "html", or "links".',
				},
				selector: { type: 'string', description: 'Optional CSS selector to scope extraction.' },
				maxLength: { type: 'integer', minimum: 100, maximum: 200000, description: 'Max characters to return (default 20000).' },
			},
		},
	},
	{
		name: 'eval_in_browser_tab',
		description: 'Evaluate a JavaScript expression inside an Integrated Browser tab via CDP Runtime.evaluate and return its JSON-serializable result.',
		inputSchema: {
			type: 'object',
			properties: {
				expression: { type: 'string', description: 'JavaScript expression to evaluate in page context.' },
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
				awaitPromise: { type: 'boolean', description: 'Whether to await a returned Promise (default true).' },
			},
			required: ['expression'],
		},
	},
	{
		name: 'click_in_browser_tab',
		description: 'Click an element in an Integrated Browser tab by CSS selector or matching visible text.',
		inputSchema: {
			type: 'object',
			properties: {
				selector: { type: 'string', description: 'CSS selector of the element to click.' },
				text: { type: 'string', description: 'Visible text substring to match if selector is omitted.' },
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
			},
		},
	},
	{
		name: 'type_in_browser_tab',
		description: 'Focus an input/textarea/contenteditable element by CSS selector and enter text into it.',
		inputSchema: {
			type: 'object',
			properties: {
				selector: { type: 'string', description: 'CSS selector of the input element.' },
				text: { type: 'string', description: 'Text to enter.' },
				clear: { type: 'boolean', description: 'Replace existing value (default true). If false, appends.' },
				submit: { type: 'boolean', description: 'Press Enter / submit parent form after typing (default false).' },
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
			},
			required: ['selector', 'text'],
		},
	},
	{
		name: 'screenshot_browser_tab',
		description: 'Capture a screenshot of an Integrated Browser tab via CDP Page.captureScreenshot.',
		inputSchema: {
			type: 'object',
			properties: {
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
				format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default "png").' },
				quality: { type: 'integer', minimum: 1, maximum: 100, description: 'JPEG quality 1-100.' },
				fullPage: { type: 'boolean', description: 'Capture beyond viewport (default false).' },
			},
		},
	},
	{
		name: 'cdp_send',
		description: 'Send a raw Chrome DevTools Protocol (CDP) command to the attached page target of an Integrated Browser tab.',
		inputSchema: {
			type: 'object',
			properties: {
				method: { type: 'string', description: 'CDP method name, e.g. "DOM.getDocument", "Page.reload", "Accessibility.getFullAXTree".' },
				params: { type: 'object', description: 'Optional CDP parameters object.' },
				index: { type: 'integer', minimum: 0, description: '0-based tab index. Omit for active tab.' },
			},
			required: ['method'],
		},
	},
];

/**
 * Creates a standard `@modelcontextprotocol/sdk` MCP Server wrapping VS Code
 * Integrated Browser APIs, intended to be plugged directly into `remote-agent`
 * in memory via `proxy.registerInMemoryServer('vscode-browser', server)`.
 */
export function createBrowserMcpServer(log: (line: string) => void): Server {
	const handler = new BrowserMcpToolHandler(log);
	const server = new Server(
		{ name: 'vscode-browser-mcp', version: '0.2.2' },
		{ capabilities: { tools: {} } },
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		log(`[MCP] tools/list -> ${TOOL_DEFINITIONS.length} tools`);
		return { tools: TOOL_DEFINITIONS };
	});

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const toolName = request.params.name;
		const args = (request.params.arguments && typeof request.params.arguments === 'object')
			? (request.params.arguments as Record<string, unknown>)
			: {};
		log(`[MCP] tools/call ${toolName}(${JSON.stringify(args).slice(0, 200)})`);
		return await handler.executeTool(toolName, args);
	});

	return server;
}

export class BrowserMcpToolHandler {
	constructor(private readonly log: (line: string) => void) {}

	public static getTabSnapshots(): { ok: boolean; tabs: BrowserTabSummary[]; error?: string } {
		try {
			const browserTabs = vscode.window.browserTabs;
			const activeTab = vscode.window.activeBrowserTab;
			const tabs: BrowserTabSummary[] = browserTabs.map((tab, index) => ({
				index,
				title: tab.title?.trim() || '(Untitled)',
				url: tab.url || '',
				isActive: tab === activeTab,
			}));
			return { ok: true, tabs };
		} catch (err) {
			return {
				ok: false,
				tabs: [],
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	public async executeTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
		try {
			switch (name) {
				case 'list_browser_tabs':
					return this.toolListBrowserTabs();
				case 'open_browser_tab':
					return await this.toolOpenBrowserTab(args);
				case 'close_browser_tab':
					return await this.toolCloseBrowserTab(args);
				case 'navigate_browser_tab':
					return await this.toolNavigateBrowserTab(args);
				case 'read_browser_tab':
					return await this.toolReadBrowserTab(args);
				case 'eval_in_browser_tab':
					return await this.toolEvalInBrowserTab(args);
				case 'click_in_browser_tab':
					return await this.toolClickInBrowserTab(args);
				case 'type_in_browser_tab':
					return await this.toolTypeInBrowserTab(args);
				case 'screenshot_browser_tab':
					return await this.toolScreenshotBrowserTab(args);
				case 'cdp_send':
					return await this.toolCdpSend(args);
				default:
					return errorResult(`Unknown tool: ${name}`);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.log(`[MCP] Tool ${name} failed: ${msg}`);
			return errorResult(msg);
		}
	}

	private resolveTab(indexArg: unknown): { tab: vscode.BrowserTab; index: number } {
		const tabs = vscode.window.browserTabs;
		if (tabs.length === 0) {
			throw new Error('No Integrated Browser tabs are currently open.');
		}
		if (typeof indexArg === 'number' && Number.isInteger(indexArg)) {
			if (indexArg < 0 || indexArg >= tabs.length) {
				throw new Error(`Tab index ${indexArg} out of range (0..${tabs.length - 1}).`);
			}
			return { tab: tabs[indexArg], index: indexArg };
		}
		const active = vscode.window.activeBrowserTab;
		if (active) {
			const idx = tabs.indexOf(active);
			return { tab: active, index: idx >= 0 ? idx : 0 };
		}
		return { tab: tabs[0], index: 0 };
	}

	private toolListBrowserTabs(): McpToolResult {
		const tabs = vscode.window.browserTabs;
		const active = vscode.window.activeBrowserTab;
		const activeIndex = active ? tabs.indexOf(active) : -1;
		const payload = {
			count: tabs.length,
			activeIndex,
			tabs: tabs.map((tab, index) => ({
				index,
				title: tab.title || '',
				url: tab.url || '',
				isActive: tab === active,
			})),
		};
		return jsonResult(payload);
	}

	private async toolOpenBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const url = requireString(args.url, 'url');
		const options: vscode.BrowserTabShowOptions = {};
		if (args.viewColumn === 'beside') {
			options.viewColumn = vscode.ViewColumn.Beside;
		} else if (args.viewColumn === 'active') {
			options.viewColumn = vscode.ViewColumn.Active;
		}
		if (typeof args.preserveFocus === 'boolean') {
			options.preserveFocus = args.preserveFocus;
		}
		if (typeof args.background === 'boolean') {
			options.background = args.background;
		}

		const tab = await vscode.window.openBrowserTab(url, options);
		const index = vscode.window.browserTabs.indexOf(tab);
		return jsonResult({
			index,
			title: tab.title || '',
			url: tab.url || url,
		});
	}

	private async toolCloseBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const { tab, index } = this.resolveTab(args.index);
		const info = { index, title: tab.title || '', url: tab.url || '' };
		await tab.close();
		return jsonResult({ closed: true, tab: info });
	}

	private async toolNavigateBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const url = requireString(args.url, 'url');
		const { tab, index } = this.resolveTab(args.index);
		const navResult = await this.withTabPageCdp(tab, async (send) => {
			return await send('Page.navigate', { url });
		});
		return jsonResult({
			index,
			requestedUrl: url,
			title: tab.title || '',
			url: tab.url || url,
			result: navResult,
		});
	}

	private async toolReadBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const { tab, index } = this.resolveTab(args.index);
		const mode = (args.mode === 'html' || args.mode === 'links') ? args.mode : 'text';
		const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : null;
		const maxLength = typeof args.maxLength === 'number' && args.maxLength > 0
			? Math.min(Math.floor(args.maxLength), 200000)
			: 20000;

		const expression = `(() => {
			const selector = ${JSON.stringify(selector)};
			const mode = ${JSON.stringify(mode)};
			const maxLength = ${JSON.stringify(maxLength)};
			const root = selector ? document.querySelector(selector) : document.body;
			if (!root) {
				return { error: 'Selector not found: ' + selector };
			}
			const base = {
				title: document.title || '',
				url: location.href || '',
			};
			if (mode === 'links') {
				const anchors = Array.from(root.querySelectorAll('a[href]'));
				const links = anchors.map((a) => ({
					text: (a.textContent || '').replace(/\\s+/g, ' ').trim(),
					href: a.href,
				})).filter((l) => l.href);
				return { ...base, linkCount: links.length, links: links.slice(0, 200) };
			}
			const raw = mode === 'html' ? (root.outerHTML || '') : (root.innerText || root.textContent || '');
			const truncated = raw.length > maxLength;
			return {
				...base,
				mode,
				truncated,
				totalLength: raw.length,
				content: truncated ? raw.slice(0, maxLength) : raw,
			};
		})()`;

		const evaluated = await this.evalExpression(tab, expression, false);
		return jsonResult({ index, ...evaluated });
	}

	private async toolEvalInBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const expression = requireString(args.expression, 'expression');
		const awaitPromise = typeof args.awaitPromise === 'boolean' ? args.awaitPromise : true;
		const { tab, index } = this.resolveTab(args.index);
		const value = await this.evalExpression(tab, expression, awaitPromise);
		return jsonResult({ index, value });
	}

	private async toolClickInBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : null;
		const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : null;
		if (!selector && !text) {
			throw new Error('Provide either "selector" or "text" to click_in_browser_tab.');
		}
		const { tab, index } = this.resolveTab(args.index);

		const expression = `(() => {
			const selector = ${JSON.stringify(selector)};
			const text = ${JSON.stringify(text)};
			let el = null;
			if (selector) {
				el = document.querySelector(selector);
			} else if (text) {
				const needle = text.toLowerCase();
				const candidates = Array.from(document.querySelectorAll('a, button, input[type="button"], input[type="submit"], [role="button"], [role="link"], label, span, div'));
				el = candidates.find((node) => {
					const t = (node.innerText || node.textContent || node.value || '').trim().toLowerCase();
					return t === needle;
				}) || candidates.find((node) => {
					const t = (node.innerText || node.textContent || node.value || '').trim().toLowerCase();
					return t.includes(needle);
				}) || null;
			}
			if (!el) {
				return { clicked: false, error: 'Element not found' };
			}
			el.scrollIntoView({ block: 'center', inline: 'center' });
			el.click();
			return {
				clicked: true,
				tagName: el.tagName,
				text: (el.innerText || el.textContent || '').trim().slice(0, 120),
			};
		})()`;

		const res = await this.evalExpression(tab, expression, false);
		return jsonResult({ index, ...res });
	}

	private async toolTypeInBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const selector = requireString(args.selector, 'selector');
		const text = requireString(args.text, 'text');
		const clear = typeof args.clear === 'boolean' ? args.clear : true;
		const submit = typeof args.submit === 'boolean' ? args.submit : false;
		const { tab, index } = this.resolveTab(args.index);

		const expression = `(() => {
			const selector = ${JSON.stringify(selector)};
			const text = ${JSON.stringify(text)};
			const clear = ${JSON.stringify(clear)};
			const submit = ${JSON.stringify(submit)};
			const el = document.querySelector(selector);
			if (!el) {
				return { ok: false, error: 'Selector not found: ' + selector };
			}
			el.scrollIntoView({ block: 'center', inline: 'center' });
			el.focus();
			if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
				const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
				const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
				const nextValue = clear ? text : (el.value + text);
				if (setter) {
					setter.call(el, nextValue);
				} else {
					el.value = nextValue;
				}
				el.dispatchEvent(new Event('input', { bubbles: true }));
				el.dispatchEvent(new Event('change', { bubbles: true }));
				if (submit) {
					el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
					el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
					if (el.form) {
						if (typeof el.form.requestSubmit === 'function') {
							el.form.requestSubmit();
						} else {
							el.form.submit();
						}
					}
				}
				return { ok: true, tagName: el.tagName, valueLength: el.value.length };
			}
			if (el.isContentEditable) {
				el.textContent = clear ? text : ((el.textContent || '') + text);
				el.dispatchEvent(new Event('input', { bubbles: true }));
				if (submit) {
					el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
					el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
				}
				return { ok: true, tagName: el.tagName, contentEditable: true };
			}
			return { ok: false, error: 'Element is not an input, textarea, or contenteditable: ' + el.tagName };
		})()`;

		const res = await this.evalExpression(tab, expression, false);
		return jsonResult({ index, ...res });
	}

	private async toolScreenshotBrowserTab(args: Record<string, unknown>): Promise<McpToolResult> {
		const { tab, index } = this.resolveTab(args.index);
		const format = args.format === 'jpeg' ? 'jpeg' : 'png';
		const cdpParams: Record<string, unknown> = { format };
		if (format === 'jpeg' && typeof args.quality === 'number') {
			cdpParams.quality = Math.max(1, Math.min(100, Math.floor(args.quality)));
		}
		if (args.fullPage === true) {
			cdpParams.captureBeyondViewport = true;
		}

		const result = await this.withTabPageCdp(tab, async (send) => {
			return await send('Page.captureScreenshot', cdpParams);
		});
		const data = typeof result.data === 'string' ? result.data : '';
		if (!data) {
			throw new Error('CDP Page.captureScreenshot returned no image data.');
		}
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						index,
						title: tab.title || '',
						url: tab.url || '',
						format,
					}),
				},
				{
					type: 'image',
					data,
					mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
				},
			],
		};
	}

	private async toolCdpSend(args: Record<string, unknown>): Promise<McpToolResult> {
		const method = requireString(args.method, 'method');
		const params = (args.params && typeof args.params === 'object')
			? (args.params as Record<string, unknown>)
			: undefined;
		const { tab, index } = this.resolveTab(args.index);
		const result = await this.withTabPageCdp(tab, async (send) => {
			return await send(method, params);
		});
		return jsonResult({ index, method, result });
	}

	private async evalExpression(
		tab: vscode.BrowserTab,
		expression: string,
		awaitPromise: boolean,
	): Promise<Record<string, unknown>> {
		const result = await this.withTabPageCdp(tab, async (send) => {
			return await send('Runtime.evaluate', {
				expression,
				returnByValue: true,
				awaitPromise,
			});
		});

		const exceptionDetails = result.exceptionDetails as Record<string, unknown> | undefined;
		if (exceptionDetails) {
			const ex = exceptionDetails.exception as Record<string, unknown> | undefined;
			const desc = typeof ex?.description === 'string'
				? ex.description
				: (typeof exceptionDetails.text === 'string' ? exceptionDetails.text : 'JavaScript evaluation error');
			throw new Error(desc);
		}

		const remoteObj = result.result as Record<string, unknown> | undefined;
		if (remoteObj && 'value' in remoteObj) {
			const v = remoteObj.value;
			if (v && typeof v === 'object' && !Array.isArray(v)) {
				return v as Record<string, unknown>;
			}
			return { result: v };
		}
		return { result: remoteObj?.description ?? null };
	}

	private async withTabPageCdp<T>(
		tab: vscode.BrowserTab,
		fn: (sendPage: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
	): Promise<T> {
		const prev = browserTabCdpQueues.get(tab) ?? Promise.resolve();
		let releaseQueue!: () => void;
		const current = new Promise<void>((resolve) => {
			releaseQueue = resolve;
		});
		const tail = prev.then(() => current, () => current);
		browserTabCdpQueues.set(tab, tail);

		await prev.catch(() => {});
		try {
			return await this.runWithTabPageCdp(tab, fn);
		} finally {
			releaseQueue();
			if (browserTabCdpQueues.get(tab) === tail) {
				browserTabCdpQueues.delete(tab);
			}
		}
	}

	private async runWithTabPageCdp<T>(
		tab: vscode.BrowserTab,
		fn: (sendPage: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
	): Promise<T> {
		const session = await tab.startCDPSession();
		let nextId = 1;
		const pending = new Map<number, {
			resolve: (val: Record<string, unknown>) => void;
			reject: (err: Error) => void;
			timer: NodeJS.Timeout;
		}>();

		const rejectAll = (err: Error) => {
			for (const [, entry] of pending) {
				clearTimeout(entry.timer);
				entry.reject(err);
			}
			pending.clear();
		};

		const msgSub = session.onDidReceiveMessage((raw) => {
			const msg = raw as CdpMessage;
			if (typeof msg?.id === 'number') {
				const entry = pending.get(msg.id);
				if (entry) {
					pending.delete(msg.id);
					clearTimeout(entry.timer);
					if (msg.error) {
						entry.reject(new Error(`CDP error ${msg.error.code ?? ''}: ${msg.error.message ?? 'Unknown error'}`));
					} else {
						entry.resolve(msg.result ?? {});
					}
				}
			}
		});

		const closeSub = session.onDidClose(() => {
			rejectAll(new Error('Browser CDP session closed unexpectedly.'));
		});

		const sendRaw = (
			method: string,
			params?: Record<string, unknown>,
			sessionId?: string,
		): Promise<Record<string, unknown>> => {
			const id = nextId++;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`CDP command timed out: ${method}`));
				}, 20000);
				pending.set(id, { resolve, reject, timer });

				const payload: Record<string, unknown> = { id, method };
				if (params !== undefined) {
					payload.params = params;
				}
				if (sessionId !== undefined) {
					payload.sessionId = sessionId;
				}
				Promise.resolve(session.sendMessage(payload)).catch((err) => {
					const entry = pending.get(id);
					if (entry) {
						pending.delete(id);
						clearTimeout(entry.timer);
						entry.reject(err instanceof Error ? err : new Error(String(err)));
					}
				});
			});
		};

		try {
			const targetsRes = await sendRaw('Target.getTargets');
			const targetInfos = Array.isArray(targetsRes.targetInfos)
				? (targetsRes.targetInfos as Array<{ targetId?: string; type?: string }>)
				: [];
			const pageTarget = targetInfos.find((t) => t.type === 'page' && t.targetId) ?? targetInfos.find((t) => t.targetId);
			if (!pageTarget?.targetId) {
				throw new Error('No attachable CDP target found for this browser tab.');
			}

			const attachRes = await sendRaw('Target.attachToTarget', {
				targetId: pageTarget.targetId,
				flatten: true,
			});
			const pageSessionId = typeof attachRes.sessionId === 'string' ? attachRes.sessionId : undefined;
			if (!pageSessionId) {
				throw new Error('CDP Target.attachToTarget did not return a sessionId.');
			}

			return await fn((method, params) => sendRaw(method, params, pageSessionId));
		} finally {
			msgSub.dispose();
			closeSub.dispose();
			rejectAll(new Error('CDP session closed.'));
			try {
				await session.close();
			} catch {
				// Ignore close errors if already closed.
			}
		}
	}
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`Missing required string argument "${field}".`);
	}
	return value;
}

function jsonResult(data: unknown): McpToolResult {
	return {
		content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
	};
}

function errorResult(message: string): McpToolResult {
	return {
		content: [{ type: 'text', text: message }],
		isError: true,
	};
}
