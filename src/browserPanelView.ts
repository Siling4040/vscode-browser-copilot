import * as vscode from 'vscode';
import {
	ChatSessionTab,
	readExtensionSettings,
	type ChatSessionTabHost,
	type ProviderSelection,
} from './chatSessionTab';
import type { VscodeSessionLockStore } from './sessionLock';
import type {
	ExtensionToWebviewMessage,
	QuotaStatusResponse,
	WebviewPermissionRequest,
	WebviewToExtensionMessage,
} from './shared/protocol';

const SELECTION_STATE_KEY = 'browserCopilot.selectionState';
const QUOTA_CACHE_TTL_MS = 30_000;

interface SelectionState {
	provider: string;
	byProvider: Record<string, ProviderSelection>;
}

interface QuotaCacheEntry {
	quota: QuotaStatusResponse | null;
	fetchedAt: number;
}

interface QuotaInFlightEntry {
	force: boolean;
	promise: Promise<QuotaStatusResponse | null>;
}

export class BrowserPanelViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'browserCopilot.tabsView';

	private view: vscode.WebviewView | undefined;
	private readonly log: (line: string) => void;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly tabs = new Map<string, ChatSessionTab>();
	private readonly tabOrder: string[] = [];
	private activeTabId = '';
	private nextTabSeq = 1;
	private nextPermissionRequestId = 1;
	private selectionState: SelectionState;
	private readonly quotaCache = new Map<string, QuotaCacheEntry>();
	private readonly quotaInFlight = new Map<string, QuotaInFlightEntry>();

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly output: vscode.OutputChannel,
		private readonly sessionLocks: VscodeSessionLockStore,
		private readonly globalState: vscode.Memento,
	) {
		this.selectionState = this.loadSelectionState();
		this.log = (line: string) => {
			const ts = new Date().toISOString().slice(11, 23);
			this.output.appendLine(`[${ts}] ${line}`);
		};

		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (!e.affectsConfiguration('browserCopilot')) {
					return;
				}
				if (e.affectsConfiguration('browserCopilot.remoteAcpCommands')) {
					const settings = readExtensionSettings();
					if (
						this.selectionState.provider
						&& !settings.remoteAcpCommands.some((b) => b.name === this.selectionState.provider)
					) {
						this.selectionState.provider = settings.remoteAcpCommands[0]?.name ?? '';
						this.saveSelectionState();
					}
				}
				const hasView = Boolean(this.view);
				for (const tab of this.tabs.values()) {
					tab.onConfigurationChanged(e, hasView);
				}
				this.pushTabsState();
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
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
		};

		webviewView.webview.html = this.getHtml(webviewView.webview);

		const messageSub = webviewView.webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) => {
			void this.handleWebviewMessage(msg);
		});

		const visibilitySub = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible) {
				this.pushTabsState();
				this.getActiveTab()?.pushStatus();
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

		const initial = this.ensureInitialTab();
		this.pushTabsState();
		initial.pushStatus();
		initial.startConnectIfDisconnected();
	}

	/**
	 * Opens a new session tab without interrupting any ongoing turns in existing tabs.
	 */
	public async newChat(providerName?: string): Promise<void> {
		this.createTab(providerName);
		this.view?.show(false);
	}

	/**
	 * Resets the currently active tab to a fresh session (used by `/clear` and `browserCopilot.clearChat`).
	 */
	public async clearActiveTab(): Promise<void> {
		const tab = this.ensureInitialTab();
		this.view?.show(false);
		await tab.clearChat();
	}

	/**
	 * Reconnects only the currently active tab without disturbing background tabs.
	 */
	public async reconnect(): Promise<void> {
		const tab = this.ensureInitialTab();
		await tab.reconnect();
	}

	public async closeActiveTab(): Promise<void> {
		if (!this.activeTabId) {
			return;
		}
		await this.closeTab(this.activeTabId);
	}

	public switchRelativeTab(delta: number): void {
		if (this.tabOrder.length <= 1) {
			return;
		}
		const idx = this.tabOrder.indexOf(this.activeTabId);
		const base = idx >= 0 ? idx : 0;
		const nextIdx = (base + delta + this.tabOrder.length) % this.tabOrder.length;
		this.switchTab(this.tabOrder[nextIdx]);
	}

	public dispose(): void {
		const closing = Array.from(this.tabs.values()).map((tab) => tab.dispose());
		this.tabs.clear();
		this.tabOrder.length = 0;
		this.activeTabId = '';
		void Promise.allSettled(closing);

		for (const d of this.disposables) {
			d.dispose();
		}
		this.disposables.length = 0;
	}

	private createTabHost(): ChatSessionTabHost {
		return {
			log: this.log,
			sessionLocks: this.sessionLocks,
			post: (msg) => this.post(msg),
			isTabActive: (tabId) => this.activeTabId === tabId && Boolean(this.view?.visible),
			onTabMetaChanged: () => this.pushTabsState(),
			allocatePermissionRequestId: () => this.nextPermissionRequestId++,
			resolveRemoteMcpPort: (tabId, configuredPort) => {
				if (configuredPort <= 0) {
					return { port: 0, fallbackUsed: false };
				}
				for (const other of this.tabs.values()) {
					if (other.tabId !== tabId && other.fixedRemoteMcpPort === configuredPort) {
						return { port: 0, fallbackUsed: true };
					}
				}
				return { port: configuredPort, fallbackUsed: false };
			},
			findTabBySessionId: (sessionId) => {
				for (const tab of this.tabs.values()) {
					if (tab.currentSessionId === sessionId) {
						return tab;
					}
				}
				return undefined;
			},
			switchToTab: (tabId) => {
				this.switchTab(tabId);
			},
			getProviderSelection: (providerName) => this.selectionState.byProvider[providerName],
			onDefaultProviderChanged: (providerName) => {
				this.selectionState.provider = providerName;
				this.saveSelectionState();
			},
			onDefaultModelChanged: (providerName, modelId) => {
				const prev = this.selectionState.byProvider[providerName] ?? {};
				this.selectionState.byProvider[providerName] = {
					...prev,
					modelId,
				};
				this.saveSelectionState();
			},
			onDefaultEffortChanged: (providerName, modelId, effortValue) => {
				const prev = this.selectionState.byProvider[providerName] ?? {};
				const effortByModel = modelId
					? { ...(prev.effortByModel ?? {}), [modelId]: effortValue }
					: prev.effortByModel;
				this.selectionState.byProvider[providerName] = {
					...prev,
					effort: effortValue,
					...(effortByModel ? { effortByModel } : {}),
				};
				this.saveSelectionState();
			},
			onBackgroundPermissionRequest: (tab, req) => {
				if (this.view?.visible && this.activeTabId === tab.tabId) {
					return;
				}
				void vscode.window
					.showInformationMessage(
						`Browser Copilot (${tab.displayTitle}) requests permission: ${req.title || req.toolName}`,
						'Open Tab',
					)
					.then((choice) => {
						if (choice === 'Open Tab' && this.tabs.has(tab.tabId)) {
							this.switchTab(tab.tabId);
							this.view?.show(false);
						}
					});
			},
			fetchQuota: (cacheKey, fetcher, options) => this.fetchQuotaCached(cacheKey, fetcher, options),
			updateQuotaCache: (cacheKey, quota, sourceTabId) => this.updateQuotaCache(cacheKey, quota, sourceTabId),
		};
	}

	private fetchQuotaCached(
		cacheKey: string,
		fetcher: () => Promise<QuotaStatusResponse | null>,
		options?: { force?: boolean; sourceTabId?: string },
	): Promise<QuotaStatusResponse | null> {
		const force = Boolean(options?.force);
		if (!force) {
			const cached = this.quotaCache.get(cacheKey);
			if (cached && Date.now() - cached.fetchedAt < QUOTA_CACHE_TTL_MS) {
				return Promise.resolve(cached.quota);
			}
			const inFlight = this.quotaInFlight.get(cacheKey);
			if (inFlight) {
				return inFlight.promise;
			}
		} else {
			const inFlight = this.quotaInFlight.get(cacheKey);
			if (inFlight?.force) {
				return inFlight.promise;
			}
		}

		const entry: QuotaInFlightEntry = {
			force,
			promise: Promise.resolve().then(fetcher),
		};
		this.quotaInFlight.set(cacheKey, entry);

		return entry.promise.then(
			(quota) => {
				if (this.quotaInFlight.get(cacheKey) === entry) {
					this.quotaInFlight.delete(cacheKey);
				}
				this.updateQuotaCache(cacheKey, quota, options?.sourceTabId);
				return quota;
			},
			(err) => {
				if (this.quotaInFlight.get(cacheKey) === entry) {
					this.quotaInFlight.delete(cacheKey);
				}
				throw err;
			},
		);
	}

	private updateQuotaCache(cacheKey: string, quota: QuotaStatusResponse | null, excludeTabId?: string): void {
		this.quotaCache.set(cacheKey, { quota, fetchedAt: Date.now() });
		for (const tab of this.tabs.values()) {
			if (excludeTabId && tab.tabId === excludeTabId) {
				continue;
			}
			tab.syncSharedQuota(cacheKey, quota);
		}
	}

	private ensureInitialTab(): ChatSessionTab {
		const existing = this.getActiveTab();
		if (existing) {
			return existing;
		}
		return this.createTab();
	}

	private getActiveTab(): ChatSessionTab | undefined {
		if (this.activeTabId) {
			const active = this.tabs.get(this.activeTabId);
			if (active) {
				return active;
			}
		}
		const firstId = this.tabOrder[0];
		return firstId ? this.tabs.get(firstId) : undefined;
	}

	private resolveTargetTab(tabId?: string): ChatSessionTab {
		if (tabId) {
			const matched = this.tabs.get(tabId);
			if (matched) {
				return matched;
			}
		}
		return this.ensureInitialTab();
	}

	private loadSelectionState(): SelectionState {
		const raw = this.globalState.get<unknown>(SELECTION_STATE_KEY);
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return { provider: '', byProvider: {} };
		}
		const rec = raw as Record<string, unknown>;
		const provider = typeof rec.provider === 'string' ? rec.provider.trim() : '';
		const byProvider: Record<string, ProviderSelection> = {};
		if (rec.byProvider && typeof rec.byProvider === 'object' && !Array.isArray(rec.byProvider)) {
			for (const [provName, entry] of Object.entries(rec.byProvider as Record<string, unknown>)) {
				const trimmedProv = provName.trim();
				if (!trimmedProv || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
					continue;
				}
				const e = entry as Record<string, unknown>;
				const selection: ProviderSelection = {};
				if (typeof e.modelId === 'string' && e.modelId.trim()) {
					selection.modelId = e.modelId.trim();
				}
				if (typeof e.effort === 'string') {
					selection.effort = e.effort;
				}
				if (e.effortByModel && typeof e.effortByModel === 'object' && !Array.isArray(e.effortByModel)) {
					const effortByModel: Record<string, string> = {};
					for (const [mid, eff] of Object.entries(e.effortByModel as Record<string, unknown>)) {
						if (mid && typeof eff === 'string') {
							effortByModel[mid] = eff;
						}
					}
					if (Object.keys(effortByModel).length > 0) {
						selection.effortByModel = effortByModel;
					}
				}
				byProvider[trimmedProv] = selection;
			}
		}
		return { provider, byProvider };
	}

	private saveSelectionState(): void {
		void this.globalState.update(SELECTION_STATE_KEY, this.selectionState);
	}

	private createTab(providerName?: string): ChatSessionTab {
		const tabId = `tab-${this.nextTabSeq++}`;
		const initialProvider = providerName?.trim() || this.selectionState.provider;
		const tab = new ChatSessionTab(tabId, initialProvider, this.createTabHost());

		this.tabs.set(tabId, tab);
		this.tabOrder.push(tabId);
		this.activeTabId = tabId;

		this.pushTabsState();
		tab.pushStatus();
		if (this.view?.visible) {
			this.post({ type: 'focusInput' });
		}
		tab.startConnectIfDisconnected();
		return tab;
	}

	private switchTab(tabId: string): void {
		const tab = this.tabs.get(tabId);
		if (!tab) {
			return;
		}
		this.activeTabId = tabId;
		tab.markRead();
		this.pushTabsState();
		tab.pushStatus();
		this.post({ type: 'focusInput' });
		tab.startConnectIfDisconnected();
	}

	private async closeTab(tabId: string): Promise<void> {
		const tab = this.tabs.get(tabId);
		if (!tab) {
			return;
		}
		const idx = this.tabOrder.indexOf(tabId);
		this.tabs.delete(tabId);
		if (idx >= 0) {
			this.tabOrder.splice(idx, 1);
		}

		this.post({ type: 'tabRemoved', tabId });

		if (this.activeTabId === tabId) {
			const nextId = this.tabOrder[idx] ?? this.tabOrder[idx - 1] ?? '';
			this.activeTabId = nextId;
		}

		// Dispose asynchronously in the background so UI tab removal feels instant
		void tab.dispose();

		if (this.tabOrder.length === 0) {
			this.createTab();
			return;
		}

		const active = this.getActiveTab();
		active?.markRead();
		this.pushTabsState();
		active?.pushStatus();
		if (this.view?.visible) {
			this.post({ type: 'focusInput' });
		}
	}

	private pushTabsState(): void {
		const tabs = this.tabOrder
			.map((id) => this.tabs.get(id))
			.filter((t): t is ChatSessionTab => Boolean(t))
			.map((t) => t.getSummary(t.tabId === this.activeTabId));
		this.post({
			type: 'tabsState',
			tabs,
			activeTabId: this.activeTabId,
		});
	}

	private async handleWebviewMessage(msg: WebviewToExtensionMessage): Promise<void> {
		switch (msg?.type) {
			case 'ready': {
				const initial = this.ensureInitialTab();
				this.pushTabsState();
				for (const id of this.tabOrder) {
					const tab = this.tabs.get(id);
					tab?.hydrateToWebview();
				}
				initial.startConnectIfDisconnected();
				if (this.view?.visible) {
					this.post({ type: 'focusInput' });
				}
				break;
			}

			case 'createTab':
				this.createTab(msg.providerName);
				break;

			case 'switchTab':
				if (typeof msg.tabId === 'string' && msg.tabId) {
					this.switchTab(msg.tabId);
				}
				break;

			case 'closeTab':
				if (typeof msg.tabId === 'string' && msg.tabId) {
					await this.closeTab(msg.tabId);
				}
				break;

			case 'clearTab': {
				const tab = this.resolveTargetTab(msg.tabId);
				await tab.clearChat();
				break;
			}

			case 'sendPrompt': {
				const text = typeof msg.text === 'string' ? msg.text.trim() : '';
				if (!text) {
					return;
				}
				const tab = this.resolveTargetTab(msg.tabId);
				const lower = text.toLowerCase();
				if (lower === '/clear') {
					await tab.clearChat();
					return;
				}
				if (lower === '/new') {
					this.createTab();
					return;
				}
				await tab.runPrompt(text);
				break;
			}

			case 'cancel': {
				const tab = this.resolveTargetTab(msg.tabId);
				await tab.cancelTurn();
				break;
			}

			case 'reconnect': {
				const tab = this.resolveTargetTab(msg.tabId);
				await tab.reconnect().catch(() => {});
				break;
			}

			case 'openSettings':
				await vscode.commands.executeCommand('workbench.action.openSettings', 'browserCopilot');
				break;

			case 'openExternal': {
				const rawUrl = typeof msg.url === 'string' ? msg.url.trim() : '';
				if (/^https?:\/\//i.test(rawUrl)) {
					try {
						await vscode.env.openExternal(vscode.Uri.parse(rawUrl));
					} catch {
						// Ignore malformed URLs
					}
				}
				break;
			}

			case 'setProvider':
				if (typeof msg.providerName === 'string' && msg.providerName.trim()) {
					const tab = this.resolveTargetTab(msg.tabId);
					await tab.handleSetProvider(msg.providerName.trim());
				}
				break;

			case 'setModel':
				if (typeof msg.modelId === 'string' && msg.modelId) {
					const tab = this.resolveTargetTab(msg.tabId);
					await tab.handleSetModel(msg.modelId);
				}
				break;

			case 'setEffort':
				if (typeof msg.effortValue === 'string') {
					const tab = this.resolveTargetTab(msg.tabId);
					await tab.handleSetEffort(msg.effortValue);
				}
				break;

			case 'listSessions': {
				const tab = this.resolveTargetTab(msg.tabId);
				await tab.pushSessionList();
				break;
			}

			case 'resumeSession':
				if (typeof msg.sessionId === 'string' && msg.sessionId) {
					const tab = this.resolveTargetTab(msg.tabId);
					await tab.handleResumeSession(msg.sessionId, msg.cwd);
				}
				break;

			case 'permissionResponse':
				if (msg.requestId !== undefined) {
					const id = Number(msg.requestId);
					const optionId = msg.optionId ?? null;
					const target = msg.tabId ? this.tabs.get(msg.tabId) : undefined;
					if (target && target.resolvePermission(id, optionId)) {
						break;
					}
					for (const tab of this.tabs.values()) {
						if (tab.resolvePermission(id, optionId)) {
							break;
						}
					}
				}
				break;

			case 'refreshQuota': {
				const tab = this.resolveTargetTab(msg.tabId);
				await tab.refreshQuota(true);
				break;
			}
		}
	}

	private post(payload: ExtensionToWebviewMessage): void {
		if (this.view) {
			void this.view.webview.postMessage(payload);
		}
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = createNonce();
		const initialExpandThinking = vscode.workspace
			.getConfiguration('browserCopilot')
			.get<boolean>('expandThinkingByDefault', true);
		const mainScriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.js'),
		);
		const mainStyleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'main.css'),
		);
		const csp = [
			`default-src 'none'`,
			`style-src ${webview.cspSource} 'unsafe-inline'`,
			`font-src ${webview.cspSource} data:`,
			`img-src ${webview.cspSource} data:`,
			`script-src ${webview.cspSource} 'nonce-${nonce}'`,
		].join('; ');

		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="${csp}" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>Browser Copilot</title>
	<link rel="stylesheet" href="${mainStyleUri}" />
</head>
<body data-expand-thinking="${initialExpandThinking ? 'true' : 'false'}">
	<div class="app">
		<div class="workspace">
			<div class="tabs-bar" id="tabs-bar" aria-label="Chat Sessions">
				<div class="tabs-list" id="tabs-list" role="tablist" aria-label="Open chat sessions"></div>
				<div class="tabs-actions">
					<button class="tabs-add-btn" id="new-tab-btn" type="button" title="New Session Tab">+</button>
				</div>
			</div>

			<div class="main-column">
				<div class="topbar">
					<div class="topbar-left">
						<span class="status-pill" id="status-pill">
							<span class="dot" id="status-dot"></span>
							<span id="status-text">Disconnected</span>
						</span>
					</div>
					<div class="topbar-right">
						<span class="meta-chip" id="meta-chip"></span>
						<div class="quota-anchor" id="quota-anchor" hidden>
							<button
								class="quota-btn"
								id="quota-btn"
								type="button"
								aria-haspopup="true"
								aria-expanded="false"
								aria-controls="quota-popover"
								aria-label="Usage quota"
							>
								<svg class="quota-ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
									<circle class="quota-ring-track" cx="10" cy="10" r="7" />
									<circle class="quota-ring-arc" id="quota-ring-arc" cx="10" cy="10" r="7" />
								</svg>
							</button>
							<div class="quota-popover" id="quota-popover" role="dialog" aria-label="Usage quota details" hidden></div>
						</div>
					</div>
				</div>

				<div class="banner" id="error-banner">
					<span id="error-banner-text"></span>
					<div class="banner-actions">
						<button class="secondary-btn" id="retry-btn" type="button">Reconnect</button>
						<button class="secondary-btn" id="settings-btn" type="button">Settings</button>
					</div>
				</div>

				<div class="messages-host" id="messages-host"></div>

				<div class="composer-wrap" id="composer-wrap">
					<div class="slash-menu" id="slash-menu" role="listbox" aria-label="Slash Commands">
						<div class="slash-menu-header">
							<span id="slash-menu-title">Commands</span>
							<span class="slash-menu-hint" id="slash-menu-hint">↑↓ Navigate · Enter Select · Esc Close</span>
						</div>
						<div class="slash-menu-list" id="slash-menu-list"></div>
					</div>
					<div class="composer">
						<textarea id="prompt-input" rows="1" autofocus placeholder="Ask Browser Copilot…"></textarea>
						<button id="send-btn" class="primary-btn" type="button">Send</button>
					</div>
				</div>
			</div>
		</div>
	</div>

	<script type="module" nonce="${nonce}" src="${mainScriptUri}"></script>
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
