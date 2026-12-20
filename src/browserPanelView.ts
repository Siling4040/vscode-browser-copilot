import {
	RemoteAgentProxy,
	splitShellWords,
	type ProxyConfigInput,
	type SessionInfo,
} from 'remote-agent';
import * as vscode from 'vscode';
import { createBrowserMcpServer } from './browserMcpServer';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface WebviewIncomingMessage {
	type?: string;
	text?: string;
	modelId?: string;
	requestId?: string | number;
	optionId?: string | null;
}

interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: string;
}

interface AcpPermissionRequest {
	requestId: number;
	toolName: string;
	title: string;
	options: AcpPermissionOption[];
	raw: Record<string, unknown>;
}

export class BrowserPanelViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'browserCopilot.tabsView';

	private view: vscode.WebviewView | undefined;
	private readonly log: (line: string) => void;
	private proxy: RemoteAgentProxy | undefined;
	private connectingPromise: Promise<SessionInfo> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly pendingPermissions = new Map<number, (result: Record<string, unknown>) => void>();
	private nextPermissionRequestId = 1;

	private status: ConnectionStatus = 'disconnected';
	private statusError = '';
	private isStreaming = false;
	private sessionTitle = '';
	private activeAssistantTurnId = 0;

	constructor(private readonly output: vscode.OutputChannel) {
		this.log = (line: string) => {
			const ts = new Date().toISOString().slice(11, 23);
			this.output.appendLine(`[${ts}] ${line}`);
		};

		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration('browserCopilot')) {
					this.pushStatus();
					if (
						e.affectsConfiguration('browserCopilot.remoteHost')
						|| e.affectsConfiguration('browserCopilot.remoteAgyCommand')
						|| e.affectsConfiguration('browserCopilot.remoteMcpPort')
						|| e.affectsConfiguration('browserCopilot.sshArgs')
						|| e.affectsConfiguration('browserCopilot.dangerouslySkipPermissions')
					) {
						if (this.view) {
							void this.reconnect();
						}
					}
				}
			}),
		);
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	): void {
		this.view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
		};

		webviewView.webview.html = this.getHtml(webviewView.webview);

		const messageSub = webviewView.webview.onDidReceiveMessage((msg: WebviewIncomingMessage) => {
			void this.handleWebviewMessage(msg);
		});

		const visibilitySub = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible) {
				this.pushStatus();
				this.post({ type: 'focusInput' });
			}
		});

		const disposeSub = webviewView.onDidDispose(() => {
			if (this.view === webviewView) {
				this.view = undefined;
			}
			messageSub.dispose();
			visibilitySub.dispose();
			disposeSub.dispose();
		});

		this.pushStatus();

		if (this.status === 'disconnected') {
			void this.ensureConnected();
		}
	}

	public async newChat(): Promise<void> {
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		this.sessionTitle = '';
		this.view?.show(false);
		this.post({ type: 'resetChat' });

		try {
			this.status = 'connecting';
			this.statusError = '';
			this.pushStatus();
			if (this.proxy?.isStarted) {
				const { remoteCwd, model } = this.readSettings();
				await this.proxy.openSessionWithInfo({ cwd: remoteCwd, preferredModel: model });
			} else {
				await this.ensureConnected();
			}
			this.status = 'connected';
			this.pushStatus();
		} catch (err) {
			this.status = 'error';
			this.statusError = err instanceof Error ? err.message : String(err);
			this.pushStatus();
		}
	}

	public async reconnect(): Promise<void> {
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		await this.closeProxy();
		this.sessionTitle = '';
		await this.ensureConnected();
	}

	public dispose(): void {
		this.cancelPendingPermissions();
		void this.closeProxy();
		for (const d of this.disposables) {
			d.dispose();
		}
		this.disposables.length = 0;
	}

	private async closeProxy(): Promise<void> {
		const prev = this.proxy;
		this.proxy = undefined;
		if (prev) {
			await prev.close().catch(() => {});
		}
	}

	private cancelPendingPermissions(): void {
		for (const [, resolve] of this.pendingPermissions) {
			resolve({ outcome: { outcome: 'cancelled' } });
		}
		this.pendingPermissions.clear();
	}

	private async ensureConnected(): Promise<SessionInfo> {
		if (this.proxy?.isStarted && this.proxy.sessionInfo) {
			this.status = 'connected';
			this.statusError = '';
			this.pushStatus();
			return this.proxy.sessionInfo;
		}
		if (this.connectingPromise) {
			return this.connectingPromise;
		}

		this.connectingPromise = this.doConnect();
		try {
			return await this.connectingPromise;
		} finally {
			this.connectingPromise = undefined;
		}
	}

	private async doConnect(): Promise<SessionInfo> {
		this.status = 'connecting';
		this.statusError = '';
		this.pushStatus();

		try {
			await this.closeProxy();
			const settings = this.readSettings();
			const proxyConfig = this.buildProxyConfig(settings);

			const proxy = new RemoteAgentProxy(proxyConfig, {
				log: this.log,
				updateCallback: (params) => {
					this.handleAcpUpdate(params);
				},
				permissionCallback: (params) => this.handlePermissionRequest(params),
				onDisconnect: (reason) => {
					if (this.proxy !== proxy) {
						return;
					}
					this.cancelPendingPermissions();
					this.isStreaming = false;
					this.status = 'disconnected';
					this.statusError = reason;
					this.pushStatus();
					this.post({ type: 'turnEnd', stopReason: 'disconnected' });
				},
			});

			// Plug the VS Code Integrated Browser MCP server directly into McpHub in memory
			proxy.registerInMemoryServer('vscode-browser', createBrowserMcpServer(this.log));

			this.proxy = proxy;
			await proxy.start();
			const info = await proxy.openSessionWithInfo({
				cwd: settings.remoteCwd,
				preferredModel: settings.model,
			});

			this.status = 'connected';
			this.statusError = '';
			this.pushStatus();
			return info;
		} catch (err) {
			await this.closeProxy();
			this.status = 'error';
			this.statusError = err instanceof Error ? err.message : String(err);
			this.pushStatus();
			throw err;
		}
	}

	private readSettings(): {
		remoteHost: string;
		remoteAgyCommand: string;
		remoteCwd: string;
		remoteMcpPort: number;
		sshArgs: string[];
		dangerouslySkipPermissions: boolean;
		model: string;
	} {
		const cfg = vscode.workspace.getConfiguration('browserCopilot');
		const remoteHost = cfg.get<string>('remoteHost', 'nas').trim() || 'nas';
		const remoteAgyCommand = cfg.get<string>('remoteAgyCommand', 'agy acp').trim() || 'agy acp';
		let remoteCwd = cfg.get<string>('remoteCwd', '').trim();
		const remoteMcpPort = cfg.get<number>('remoteMcpPort', 0) || 0;
		const sshArgs = cfg.get<string[]>('sshArgs', []);
		const dangerouslySkipPermissions = cfg.get<boolean>('dangerouslySkipPermissions', true);
		const model = cfg.get<string>('model', '').trim();

		if (!remoteCwd) {
			const ws = vscode.workspace.workspaceFolders?.[0];
			if (ws && ws.uri.scheme === 'vscode-remote') {
				const authority = ws.uri.authority.toLowerCase();
				if (authority === `ssh-remote+${remoteHost.toLowerCase()}`) {
					remoteCwd = ws.uri.path;
				}
			}
		}

		return {
			remoteHost,
			remoteAgyCommand,
			remoteCwd,
			remoteMcpPort,
			sshArgs: Array.isArray(sshArgs) ? sshArgs : [],
			dangerouslySkipPermissions,
			model,
		};
	}

	private buildProxyConfig(settings: ReturnType<BrowserPanelViewProvider['readSettings']>): ProxyConfigInput {
		const cmdTokens = splitShellWords(settings.remoteAgyCommand);
		if (cmdTokens.length === 0) {
			cmdTokens.push('agy', 'acp');
		}
		if (settings.dangerouslySkipPermissions && !cmdTokens.includes('--dangerously-skip-permissions')) {
			cmdTokens.push('--dangerously-skip-permissions');
		}

		return {
			ssh: {
				host: settings.remoteHost,
				extraArgs: settings.sshArgs,
				multiplexMode: 'single-process',
				ensureLocalBinPath: true,
				detectRemoteHome: true,
			},
			agent: {
				command: cmdTokens,
				remoteCwd: settings.remoteCwd,
				model: settings.model || undefined,
				autoApprove: settings.dangerouslySkipPermissions,
				initTimeoutMs: 30_000,
				turnTimeoutMs: 300_000,
			},
			tunnel: {
				localHost: '127.0.0.1',
				localPort: 0,
				remoteHost: '127.0.0.1',
				remotePort: settings.remoteMcpPort,
				startupTimeoutMs: 20_000,
			},
			proxy: {
				aggregate: false,
			},
		};
	}

	private handlePermissionRequest(params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
		const rawOptions = Array.isArray(params.options) ? params.options : [];
		const options: AcpPermissionOption[] = rawOptions
			.map((o) => o as Record<string, unknown>)
			.filter((o) => typeof o.optionId === 'string')
			.map((o) => ({
				optionId: String(o.optionId),
				name: typeof o.name === 'string' ? o.name : String(o.optionId),
				kind: typeof o.kind === 'string' ? o.kind : undefined,
			}));

		if (!this.view) {
			const allow = options.find((o) => o.kind?.startsWith('allow')) ?? options[0];
			return Promise.resolve(
				allow
					? { outcome: { outcome: 'selected', optionId: allow.optionId } }
					: { outcome: { outcome: 'cancelled' } },
			);
		}

		const requestId = this.nextPermissionRequestId++;
		const req: AcpPermissionRequest = {
			requestId,
			toolName: typeof toolCall.name === 'string' ? toolCall.name : 'tool',
			title: typeof toolCall.title === 'string'
				? toolCall.title
				: (typeof toolCall.name === 'string' ? toolCall.name : 'Permission requested'),
			options,
			raw: params,
		};

		return new Promise<Record<string, unknown>>((resolve) => {
			this.pendingPermissions.set(requestId, resolve);
			this.post({ type: 'permissionRequest', request: req });
		});
	}

	private async handleWebviewMessage(msg: WebviewIncomingMessage): Promise<void> {
		switch (msg?.type) {
			case 'ready':
				this.pushStatus();
				if (this.view?.visible) {
					this.post({ type: 'focusInput' });
				}
				if (this.status === 'disconnected') {
					void this.ensureConnected().catch(() => {});
				}
				break;

			case 'sendPrompt': {
				const text = typeof msg.text === 'string' ? msg.text.trim() : '';
				if (!text) {
					return;
				}
				if (text === '/clear') {
					await this.newChat();
					return;
				}
				if (this.isStreaming) {
					return;
				}
				await this.runPrompt(text);
				break;
			}

			case 'cancel':
				if (this.isStreaming && this.proxy) {
					await this.proxy.cancelTurn().catch(() => {});
				}
				break;

			case 'newChat':
				await this.newChat();
				break;

			case 'reconnect':
				await this.reconnect().catch(() => {});
				break;

			case 'openSettings':
				await vscode.commands.executeCommand('workbench.action.openSettings', 'browserCopilot');
				break;

			case 'showLogs':
				this.output.show(true);
				break;

			case 'setModel':
				if (typeof msg.modelId === 'string' && msg.modelId && this.proxy) {
					try {
						await this.proxy.setModel(msg.modelId);
						this.pushStatus();
					} catch (err) {
						this.post({
							type: 'systemError',
							message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
						});
					}
				}
				break;

			case 'permissionResponse':
				if (msg.requestId !== undefined) {
					const id = Number(msg.requestId);
					const resolver = this.pendingPermissions.get(id);
					if (resolver) {
						this.pendingPermissions.delete(id);
						const optionId = msg.optionId ?? null;
						resolver({
							outcome: optionId
								? { outcome: 'selected', optionId }
								: { outcome: 'cancelled' },
						});
					}
				}
				break;
		}
	}

	private async runPrompt(text: string): Promise<void> {
		const turnId = ++this.activeAssistantTurnId;
		this.isStreaming = true;
		this.post({ type: 'turnStart', turnId, prompt: text });

		try {
			await this.ensureConnected();
			const result = await this.proxy!.sendMessage(text);
			const stopReason = result.stopReason || 'end_turn';
			this.isStreaming = false;
			this.post({ type: 'turnEnd', turnId, stopReason });
		} catch (err) {
			this.isStreaming = false;
			const message = err instanceof Error ? err.message : String(err);
			this.post({ type: 'turnError', turnId, message });
		}
	}

	private handleAcpUpdate(params: Record<string, unknown>): void {
		const update = (params.update ?? {}) as Record<string, unknown>;
		const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

		if (kind === 'session_info_update' && typeof update.title === 'string') {
			this.sessionTitle = update.title;
			this.pushStatus();
			return;
		}

		if (kind === 'agent_message_chunk') {
			const content = (update.content ?? {}) as Record<string, unknown>;
			if (content.type === 'text' && typeof content.text === 'string') {
				this.post({
					type: 'assistantChunk',
					turnId: this.activeAssistantTurnId,
					text: content.text,
				});
			}
			return;
		}

		if (kind === 'agent_thought_chunk') {
			const content = (update.content ?? {}) as Record<string, unknown>;
			if (content.type === 'text' && typeof content.text === 'string') {
				this.post({
					type: 'thoughtChunk',
					turnId: this.activeAssistantTurnId,
					text: content.text,
				});
			}
			return;
		}

		if (kind === 'tool_call' || kind === 'tool_call_update') {
			const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
			const rawName = typeof update.name === 'string'
				? update.name
				: (typeof update.title === 'string' ? update.title : 'tool');
			const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;

			// Highlight MCP browser tool names clearly in the UI
			let displayName = rawName;
			if (rawName === 'call_mcp_tool' && typeof args.ToolName === 'string') {
				const server = typeof args.ServerName === 'string' ? `${args.ServerName}/` : '';
				displayName = `${server}${args.ToolName}`;
			}

			const status = typeof update.status === 'string'
				? update.status
				: (kind === 'tool_call' ? 'running' : 'completed');

			this.post({
				type: 'toolCall',
				turnId: this.activeAssistantTurnId,
				toolCall: {
					id: toolCallId,
					name: displayName,
					rawName,
					status,
					args,
					result: update.result ?? update.rawOutput ?? update.content,
				},
			});
		}
	}

	private pushStatus(): void {
		const cfg = vscode.workspace.getConfiguration('browserCopilot');
		const configuredHost = cfg.get<string>('remoteHost', 'nas').trim() || 'nas';
		const info = this.proxy?.sessionInfo;

		this.post({
			type: 'status',
			status: this.status,
			error: this.statusError,
			host: info?.remoteHost ?? configuredHost,
			remoteMcpPort: info?.remoteMcpPort ?? 0,
			localMcpPort: info?.localMcpPort ?? 0,
			remoteCwd: info?.remoteCwd ?? '',
			sessionTitle: this.sessionTitle,
			availableModels: info?.availableModels ?? [],
			currentModelId: info?.currentModelId ?? '',
			isStreaming: this.isStreaming,
		});
	}

	private post(payload: Record<string, unknown>): void {
		if (this.view) {
			void this.view.webview.postMessage(payload);
		}
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = createNonce();
		const csp = [
			`default-src 'none'`,
			`style-src ${webview.cspSource} 'unsafe-inline'`,
			`script-src 'nonce-${nonce}'`,
		].join('; ');

		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>Browser Copilot</title>
	<style>
		:root {
			color-scheme: light dark;
		}
		* {
			box-sizing: border-box;
		}
		html, body {
			height: 100%;
			margin: 0;
			padding: 0;
			font-family: var(--vscode-font-family);
			font-size: var(--vscode-font-size);
			color: var(--vscode-foreground);
			background: transparent;
		}
		.app {
			display: flex;
			flex-direction: column;
			height: 100vh;
			overflow: hidden;
		}
		.topbar {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			padding: 6px 12px;
			border-bottom: 1px solid var(--vscode-panel-border);
			flex: 0 0 auto;
			flex-wrap: wrap;
		}
		.topbar-left, .topbar-right {
			display: flex;
			align-items: center;
			gap: 8px;
			min-width: 0;
		}
		.status-pill {
			display: inline-flex;
			align-items: center;
			gap: 6px;
			font-size: 12px;
			color: var(--vscode-descriptionForeground);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		.dot {
			width: 8px;
			height: 8px;
			border-radius: 50%;
			flex: 0 0 auto;
			background: var(--vscode-descriptionForeground);
		}
		.dot.connected { background: var(--vscode-testing-iconPassed, #3fb950); }
		.dot.connecting { background: var(--vscode-charts-yellow, #d29922); }
		.dot.error { background: var(--vscode-testing-iconFailed, #f85149); }
		.pill-btn {
			display: inline-flex;
			align-items: center;
			gap: 5px;
			padding: 2px 8px;
			border-radius: 3px;
			border: 1px solid var(--vscode-panel-border);
			background: var(--vscode-editorWidget-background, transparent);
			color: var(--vscode-foreground);
			font-family: inherit;
			font-size: 11px;
			cursor: pointer;
			white-space: nowrap;
		}
		.pill-btn:hover {
			background: var(--vscode-list-hoverBackground);
		}
		select.model-select {
			max-width: 190px;
			padding: 2px 6px;
			border-radius: 3px;
			border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border));
			background: var(--vscode-dropdown-background);
			color: var(--vscode-dropdown-foreground);
			font-family: inherit;
			font-size: 11px;
		}
		.banner {
			display: none;
			padding: 8px 12px;
			font-size: 12px;
			border-bottom: 1px solid var(--vscode-inputValidation-errorBorder);
			background: var(--vscode-inputValidation-errorBackground);
			color: var(--vscode-errorForeground);
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			flex: 0 0 auto;
		}
		.banner.visible {
			display: flex;
		}
		.banner-actions {
			display: flex;
			gap: 6px;
			flex: 0 0 auto;
		}
		.messages {
			flex: 1 1 auto;
			overflow-y: auto;
			padding: 12px 14px;
			display: flex;
			flex-direction: column;
			gap: 12px;
		}
		.empty-state {
			margin: auto;
			max-width: 460px;
			text-align: center;
			color: var(--vscode-descriptionForeground);
			font-size: 12px;
			line-height: 1.5;
		}
		.empty-state h3 {
			margin: 0 0 6px;
			color: var(--vscode-foreground);
			font-size: 14px;
			font-weight: 600;
		}
		.msg {
			display: flex;
			flex-direction: column;
			gap: 6px;
			max-width: 100%;
		}
		.msg-role {
			font-size: 11px;
			font-weight: 600;
			color: var(--vscode-descriptionForeground);
			text-transform: uppercase;
			letter-spacing: 0.04em;
		}
		.msg.user .msg-body {
			background: var(--vscode-editorWidget-background);
			border: 1px solid var(--vscode-panel-border);
			border-radius: 6px;
			padding: 8px 10px;
			white-space: pre-wrap;
			word-break: break-word;
		}
		.msg.assistant .msg-body {
			line-height: 1.5;
			word-break: break-word;
		}
		.msg.assistant .msg-body p {
			margin: 0 0 8px;
		}
		.msg.assistant .msg-body p:last-child {
			margin-bottom: 0;
		}
		.msg.assistant .msg-body pre {
			margin: 6px 0;
			padding: 8px 10px;
			border-radius: 4px;
			background: var(--vscode-textCodeBlock-background);
			overflow-x: auto;
			font-family: var(--vscode-editor-font-family);
			font-size: 12px;
		}
		.msg.assistant .msg-body code {
			font-family: var(--vscode-editor-font-family);
			font-size: 0.92em;
			padding: 1px 4px;
			border-radius: 3px;
			background: var(--vscode-textCodeBlock-background);
		}
		.msg.assistant .msg-body pre code {
			padding: 0;
			background: transparent;
		}
		.msg.assistant .msg-body ul, .msg.assistant .msg-body ol {
			margin: 4px 0 8px 18px;
			padding: 0;
		}
		.msg.error .msg-body {
			color: var(--vscode-errorForeground);
			background: var(--vscode-inputValidation-errorBackground);
			border: 1px solid var(--vscode-inputValidation-errorBorder);
			border-radius: 4px;
			padding: 8px 10px;
			font-size: 12px;
			white-space: pre-wrap;
		}
		.thought-block {
			font-size: 12px;
			color: var(--vscode-descriptionForeground);
			border-left: 2px solid var(--vscode-panel-border);
			padding-left: 8px;
		}
		.thought-block summary {
			cursor: pointer;
			user-select: none;
		}
		.thought-content {
			margin-top: 4px;
			white-space: pre-wrap;
		}
		.tools-list {
			display: flex;
			flex-direction: column;
			gap: 4px;
		}
		.tool-card {
			border: 1px solid var(--vscode-panel-border);
			border-radius: 4px;
			background: var(--vscode-editorWidget-background, transparent);
			font-size: 11px;
		}
		.tool-card summary {
			cursor: pointer;
			padding: 4px 8px;
			display: flex;
			align-items: center;
			gap: 8px;
			list-style: none;
		}
		.tool-name {
			font-family: var(--vscode-editor-font-family);
			font-weight: 600;
		}
		.tool-status {
			margin-left: auto;
			color: var(--vscode-descriptionForeground);
		}
		.tool-detail {
			padding: 6px 8px;
			border-top: 1px solid var(--vscode-panel-border);
			font-family: var(--vscode-editor-font-family);
			white-space: pre-wrap;
			max-height: 180px;
			overflow: auto;
			color: var(--vscode-descriptionForeground);
		}
		.perm-card {
			border: 1px solid var(--vscode-focusBorder);
			border-radius: 5px;
			padding: 8px 10px;
			background: var(--vscode-editorWidget-background);
			font-size: 12px;
			display: flex;
			flex-direction: column;
			gap: 8px;
		}
		.perm-buttons {
			display: flex;
			gap: 6px;
			flex-wrap: wrap;
		}
		.composer {
			display: flex;
			align-items: flex-end;
			gap: 8px;
			padding: 8px 12px;
			border-top: 1px solid var(--vscode-panel-border);
			flex: 0 0 auto;
		}
		textarea#prompt-input {
			flex: 1 1 auto;
			resize: none;
			min-height: 34px;
			max-height: 140px;
			padding: 7px 10px;
			border-radius: 4px;
			border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
			background: var(--vscode-input-background);
			color: var(--vscode-input-foreground);
			font-family: inherit;
			font-size: var(--vscode-font-size);
			line-height: 1.4;
			outline: none;
		}
		textarea#prompt-input:focus {
			border-color: var(--vscode-focusBorder);
		}
		button.primary-btn {
			padding: 7px 14px;
			border: none;
			border-radius: 4px;
			background: var(--vscode-button-background);
			color: var(--vscode-button-foreground);
			font-family: inherit;
			font-size: 12px;
			font-weight: 500;
			cursor: pointer;
			flex: 0 0 auto;
		}
		button.primary-btn:hover {
			background: var(--vscode-button-hoverBackground);
		}
		button.primary-btn:disabled {
			opacity: 0.5;
			cursor: default;
		}
		button.secondary-btn {
			padding: 4px 8px;
			border: 1px solid var(--vscode-button-border, transparent);
			border-radius: 3px;
			background: var(--vscode-button-secondaryBackground);
			color: var(--vscode-button-secondaryForeground);
			font-family: inherit;
			font-size: 11px;
			cursor: pointer;
		}
		button.secondary-btn:hover {
			background: var(--vscode-button-secondaryHoverBackground);
		}
	</style>
</head>
<body>
	<div class="app">
		<div class="topbar">
			<div class="topbar-left">
				<span class="status-pill" id="status-pill">
					<span class="dot" id="status-dot"></span>
					<span id="status-text">Disconnected</span>
				</span>
			</div>
			<div class="topbar-right">
				<select class="model-select" id="model-select" style="display:none" title="ACP Model"></select>
				<button class="pill-btn" id="logs-btn" type="button" title="Open Browser Copilot Output Logs">Logs</button>
			</div>
		</div>

		<div class="banner" id="error-banner">
			<span id="error-banner-text"></span>
			<div class="banner-actions">
				<button class="secondary-btn" id="retry-btn" type="button">Reconnect</button>
				<button class="secondary-btn" id="settings-btn" type="button">Settings</button>
			</div>
		</div>

		<div class="messages" id="messages">
			<div class="empty-state" id="empty-state">
				<h3>Browser Copilot</h3>
				<div>Ask anything about your open Integrated Browser tabs. Prompts stream over SSH to remote <code>agy acp</code>, which calls back into this extension's reverse-tunneled Browser MCP server.</div>
			</div>
		</div>

		<div class="composer">
			<textarea id="prompt-input" rows="1" autofocus placeholder="Ask Browser Copilot about your open tabs… (Enter to send, /clear for new session)"></textarea>
			<button id="send-btn" class="primary-btn" type="button">Send</button>
		</div>
	</div>

	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();

		const statusDot = document.getElementById('status-dot');
		const statusText = document.getElementById('status-text');
		const modelSelect = document.getElementById('model-select');
		const logsBtn = document.getElementById('logs-btn');
		const errorBanner = document.getElementById('error-banner');
		const errorBannerText = document.getElementById('error-banner-text');
		const retryBtn = document.getElementById('retry-btn');
		const settingsBtn = document.getElementById('settings-btn');
		const messagesEl = document.getElementById('messages');
		const emptyStateEl = document.getElementById('empty-state');
		const promptInput = document.getElementById('prompt-input');
		const sendBtn = document.getElementById('send-btn');

		let isStreaming = false;
		const turnNodes = new Map();

		let isPointerDown = false;
		let lastPointerDownAt = 0;
		let focusRafId = null;
		let focusTimers = [];
		let pendingForceFocus = false;

		function clearPendingFocus() {
			if (focusRafId !== null) {
				cancelAnimationFrame(focusRafId);
				focusRafId = null;
			}
			for (const id of focusTimers) {
				clearTimeout(id);
			}
			focusTimers = [];
			pendingForceFocus = false;
		}

		function isInteractiveElement(el) {
			if (!el || el === document.body || el === document.documentElement) {
				return false;
			}
			return Boolean(el.closest('button, select, input, a, summary, [tabindex]'));
		}

		function focusPromptInput(force) {
			if (isPointerDown) {
				return;
			}
			if (!force && Date.now() - lastPointerDownAt < 150) {
				return;
			}
			promptInput.focus({ preventScroll: true });
		}

		function scheduleFocusPromptInput(force) {
			const effectiveForce = Boolean(force || pendingForceFocus);
			clearPendingFocus();
			pendingForceFocus = effectiveForce;
			focusPromptInput(effectiveForce);
			focusRafId = requestAnimationFrame(() => {
				focusRafId = null;
				if (document.activeElement === promptInput && document.hasFocus()) {
					return;
				}
				if (!effectiveForce && isInteractiveElement(document.activeElement)) {
					return;
				}
				focusPromptInput(effectiveForce);
			});
			const delays = [50, 150];
			delays.forEach((delay, idx) => {
				const timerId = setTimeout(() => {
					if (idx === delays.length - 1) {
						pendingForceFocus = false;
					}
					if (document.activeElement === promptInput && document.hasFocus()) {
						return;
					}
					if (isPointerDown || Date.now() - lastPointerDownAt < 200) {
						return;
					}
					if (!effectiveForce && isInteractiveElement(document.activeElement)) {
						return;
					}
					focusPromptInput(effectiveForce);
				}, delay);
				focusTimers.push(timerId);
			});
		}

		window.addEventListener('pointerdown', (e) => {
			isPointerDown = true;
			lastPointerDownAt = Date.now();
			if (e.target !== promptInput) {
				clearPendingFocus();
			}
		}, true);

		window.addEventListener('pointerup', () => {
			isPointerDown = false;
		}, true);

		window.addEventListener('pointercancel', () => {
			isPointerDown = false;
		}, true);

		window.addEventListener('blur', () => {
			isPointerDown = false;
			clearPendingFocus();
		});

		window.addEventListener('focus', () => {
			scheduleFocusPromptInput(false);
		});

		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') {
				scheduleFocusPromptInput(true);
			}
		});

		logsBtn.addEventListener('click', () => vscode.postMessage({ type: 'showLogs' }));
		retryBtn.addEventListener('click', () => vscode.postMessage({ type: 'reconnect' }));
		settingsBtn.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));

		modelSelect.addEventListener('change', () => {
			if (modelSelect.value) {
				vscode.postMessage({ type: 'setModel', modelId: modelSelect.value });
			}
		});

		function autoSizeInput() {
			promptInput.style.height = 'auto';
			promptInput.style.height = Math.min(promptInput.scrollHeight, 140) + 'px';
		}
		promptInput.addEventListener('input', autoSizeInput);

		promptInput.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				submitOrCancel();
			}
		});

		sendBtn.addEventListener('click', submitOrCancel);

		function submitOrCancel() {
			if (isStreaming) {
				vscode.postMessage({ type: 'cancel' });
				return;
			}
			const text = promptInput.value.trim();
			if (!text) return;
			promptInput.value = '';
			autoSizeInput();
			vscode.postMessage({ type: 'sendPrompt', text });
		}

		function setStreaming(streaming) {
			isStreaming = streaming;
			sendBtn.textContent = streaming ? 'Stop' : 'Send';
		}

		function scrollToBottom() {
			messagesEl.scrollTop = messagesEl.scrollHeight;
		}

		function ensureEmptyHidden() {
			if (emptyStateEl && emptyStateEl.parentNode) {
				emptyStateEl.style.display = 'none';
			}
		}

		function addUserMessage(text) {
			ensureEmptyHidden();
			const wrap = document.createElement('div');
			wrap.className = 'msg user';
			const role = document.createElement('div');
			role.className = 'msg-role';
			role.textContent = 'You';
			const body = document.createElement('div');
			body.className = 'msg-body';
			body.textContent = text;
			wrap.appendChild(role);
			wrap.appendChild(body);
			messagesEl.appendChild(wrap);
			scrollToBottom();
		}

		function ensureAssistantTurn(turnId) {
			let node = turnNodes.get(turnId);
			if (node) return node;
			ensureEmptyHidden();

			const wrap = document.createElement('div');
			wrap.className = 'msg assistant';

			const role = document.createElement('div');
			role.className = 'msg-role';
			role.textContent = 'Browser Copilot';
			wrap.appendChild(role);

			const thoughtDetails = document.createElement('details');
			thoughtDetails.className = 'thought-block';
			thoughtDetails.style.display = 'none';
			const thoughtSummary = document.createElement('summary');
			thoughtSummary.textContent = 'Thinking';
			const thoughtContent = document.createElement('div');
			thoughtContent.className = 'thought-content';
			thoughtDetails.appendChild(thoughtSummary);
			thoughtDetails.appendChild(thoughtContent);
			wrap.appendChild(thoughtDetails);

			const toolsList = document.createElement('div');
			toolsList.className = 'tools-list';
			wrap.appendChild(toolsList);

			const body = document.createElement('div');
			body.className = 'msg-body';
			body.textContent = '…';
			wrap.appendChild(body);

			messagesEl.appendChild(wrap);
			node = {
				wrap,
				thoughtDetails,
				thoughtContent,
				toolsList,
				body,
				text: '',
				thought: '',
				tools: new Map(),
			};
			turnNodes.set(turnId, node);
			scrollToBottom();
			return node;
		}

		function upsertToolCard(node, toolCall) {
			const key = toolCall.id || (toolCall.name + '-' + node.tools.size);
			let entry = node.tools.get(key);
			if (!entry) {
				const details = document.createElement('details');
				details.className = 'tool-card';
				const summary = document.createElement('summary');
				const nameSpan = document.createElement('span');
				nameSpan.className = 'tool-name';
				const statusSpan = document.createElement('span');
				statusSpan.className = 'tool-status';
				summary.appendChild(nameSpan);
				summary.appendChild(statusSpan);
				const detail = document.createElement('div');
				detail.className = 'tool-detail';
				details.appendChild(summary);
				details.appendChild(detail);
				node.toolsList.appendChild(details);
				entry = { details, nameSpan, statusSpan, detail };
				node.tools.set(key, entry);
			}
			entry.nameSpan.textContent = toolCall.name;
			entry.statusSpan.textContent = toolCall.status || '';
			const lines = [];
			if (toolCall.args && Object.keys(toolCall.args).length > 0) {
				lines.push('Args: ' + JSON.stringify(toolCall.args, null, 2));
			}
			if (toolCall.result !== undefined) {
				const formatted = typeof toolCall.result === 'string'
					? toolCall.result
					: JSON.stringify(toolCall.result, null, 2);
				lines.push('Result: ' + formatted.slice(0, 4000));
			}
			entry.detail.textContent = lines.join('\\n\\n') || '(no details)';
			scrollToBottom();
		}

		function escapeHtml(str) {
			return str
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/>/g, '&gt;')
				.replace(/"/g, '&quot;');
		}

		function renderMarkdown(md) {
			if (!md) return '';
			const codeBlocks = [];
			let work = md.replace(/\`\`\`([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\`\`\`/g, (_m, _lang, code) => {
				const idx = codeBlocks.length;
				codeBlocks.push('<pre><code>' + escapeHtml(code.replace(/\\n$/, '')) + '</code></pre>');
				return '\\u0000CODEBLOCK' + idx + '\\u0000';
			});

			work = escapeHtml(work);

			work = work.replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>');
			work = work.replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>');
			work = work.replace(/(^|[^\\*])\\*([^\\*\\n]+)\\*/g, '$1<em>$2</em>');

			const lines = work.split('\\n');
			const out = [];
			let inUl = false;

			function closeList() {
				if (inUl) {
					out.push('</ul>');
					inUl = false;
				}
			}

			for (const line of lines) {
				const blockMatch = line.match(/^\\u0000CODEBLOCK(\\d+)\\u0000$/);
				if (blockMatch) {
					closeList();
					out.push(codeBlocks[Number(blockMatch[1])]);
					continue;
				}
				const ulMatch = line.match(/^\\s*[-*]\\s+(.+)$/);
				if (ulMatch) {
					if (!inUl) {
						out.push('<ul>');
						inUl = true;
					}
					out.push('<li>' + ulMatch[1] + '</li>');
					continue;
				}
				closeList();
				if (line.trim() === '') {
					continue;
				}
				const hMatch = line.match(/^(#{1,3})\\s+(.+)$/);
				if (hMatch) {
					out.push('<p><strong>' + hMatch[2] + '</strong></p>');
				} else {
					out.push('<p>' + line + '</p>');
				}
			}
			closeList();

			return out.join('').replace(/\\u0000CODEBLOCK(\\d+)\\u0000/g, (_m, i) => codeBlocks[Number(i)]);
		}

		function renderStatus(msg) {
			statusDot.className = 'dot ' + (msg.status || '');
			if (msg.status === 'connected') {
				const tunnel = msg.remoteMcpPort ? (' · MCP :' + msg.remoteMcpPort + '→:' + msg.localMcpPort) : '';
				statusText.textContent = 'Connected · ' + msg.host + tunnel;
				errorBanner.classList.remove('visible');
			} else if (msg.status === 'connecting') {
				statusText.textContent = 'Connecting to ' + msg.host + '…';
				errorBanner.classList.remove('visible');
			} else if (msg.status === 'error') {
				statusText.textContent = 'Error · ' + msg.host;
				errorBannerText.textContent = msg.error || 'Connection error';
				errorBanner.classList.add('visible');
			} else {
				statusText.textContent = 'Disconnected · ' + msg.host;
				if (msg.error) {
					errorBannerText.textContent = msg.error;
					errorBanner.classList.add('visible');
				} else {
					errorBanner.classList.remove('visible');
				}
			}

			const models = msg.availableModels || [];
			if (models.length > 0) {
				modelSelect.style.display = '';
				const currentVal = msg.currentModelId || '';
				if (modelSelect.options.length !== models.length) {
					modelSelect.textContent = '';
					for (const m of models) {
						const opt = document.createElement('option');
						opt.value = m.modelId;
						opt.textContent = m.name;
						modelSelect.appendChild(opt);
					}
				}
				if (currentVal) {
					modelSelect.value = currentVal;
				}
			} else {
				modelSelect.style.display = 'none';
			}

			setStreaming(Boolean(msg.isStreaming));
		}

		function renderPermissionRequest(req) {
			ensureEmptyHidden();
			const card = document.createElement('div');
			card.className = 'perm-card';
			const heading = document.createElement('div');
			heading.textContent = 'Permission requested: ' + (req.title || req.toolName);
			card.appendChild(heading);

			const btns = document.createElement('div');
			btns.className = 'perm-buttons';
			const options = (req.options && req.options.length > 0)
				? req.options
				: [{ optionId: 'allow_once', name: 'Allow' }, { optionId: null, name: 'Deny' }];

			for (const opt of options) {
				const b = document.createElement('button');
				b.className = 'secondary-btn';
				b.type = 'button';
				b.textContent = opt.name;
				b.addEventListener('click', () => {
					vscode.postMessage({
						type: 'permissionResponse',
						requestId: req.requestId,
						optionId: opt.optionId,
					});
					card.remove();
				});
				btns.appendChild(b);
			}
			card.appendChild(btns);
			messagesEl.appendChild(card);
			scrollToBottom();
		}

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (!msg || !msg.type) return;

			switch (msg.type) {
				case 'status':
					renderStatus(msg);
					break;
				case 'focusInput':
					scheduleFocusPromptInput(true);
					break;
				case 'resetChat':
					turnNodes.clear();
					messagesEl.textContent = '';
					emptyStateEl.style.display = '';
					messagesEl.appendChild(emptyStateEl);
					setStreaming(false);
					scheduleFocusPromptInput(true);
					break;
				case 'turnStart':
					addUserMessage(msg.prompt);
					ensureAssistantTurn(msg.turnId);
					setStreaming(true);
					break;
				case 'assistantChunk': {
					const node = ensureAssistantTurn(msg.turnId);
					node.text += msg.text || '';
					node.body.innerHTML = renderMarkdown(node.text);
					scrollToBottom();
					break;
				}
				case 'thoughtChunk': {
					const node = ensureAssistantTurn(msg.turnId);
					node.thought += msg.text || '';
					node.thoughtDetails.style.display = '';
					node.thoughtContent.textContent = node.thought;
					scrollToBottom();
					break;
				}
				case 'toolCall': {
					const node = ensureAssistantTurn(msg.turnId);
					upsertToolCard(node, msg.toolCall);
					break;
				}
				case 'turnEnd':
					setStreaming(false);
					break;
				case 'turnError':
				case 'systemError': {
					setStreaming(false);
					ensureEmptyHidden();
					const errWrap = document.createElement('div');
					errWrap.className = 'msg error';
					const body = document.createElement('div');
					body.className = 'msg-body';
					body.textContent = msg.message || 'Unknown error';
					errWrap.appendChild(body);
					messagesEl.appendChild(errWrap);
					scrollToBottom();
					break;
				}
				case 'permissionRequest':
					renderPermissionRequest(msg.request);
					break;
			}
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
	}
}

function createNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let out = '';
	for (let i = 0; i < 32; i++) {
		out += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return out;
}
