import {
	extractUpdateText,
	RemoteAgentProxy,
	SessionLockedError,
	splitShellWords,
	type AcpConfigOption,
	type ProxyConfigInput,
	type SessionHistoryListItem,
	type SessionInfo,
} from 'remote-agent';
import * as vscode from 'vscode';
import { createBrowserMcpServer } from './browserMcpServer';
import type { VscodeSessionHistoryStore } from './sessionStorage';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface WebviewIncomingMessage {
	type?: string;
	text?: string;
	url?: string;
	providerName?: string;
	modelId?: string;
	effortValue?: string;
	sessionId?: string;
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

interface PickerOption {
	value: string;
	name: string;
	description?: string;
}

interface AcpBackendEntry {
	name: string;
	command: string;
}

const DEFAULT_ACP_BACKEND: AcpBackendEntry = {
	name: 'agy',
	command: 'agy acp --dangerously-skip-permissions',
};

function normalizeAcpCommands(raw: unknown): AcpBackendEntry[] {
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		const entries: AcpBackendEntry[] = [];
		for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
			if (typeof val !== 'string') {
				continue;
			}
			const command = val.trim();
			if (!command) {
				continue;
			}
			const name = key.trim() || splitShellWords(command)[0] || 'acp';
			entries.push({ name, command });
		}
		return entries;
	}
	if (Array.isArray(raw)) {
		const entries: AcpBackendEntry[] = [];
		for (const item of raw) {
			if (typeof item !== 'string') {
				continue;
			}
			const command = item.trim();
			if (!command) {
				continue;
			}
			entries.push({ name: splitShellWords(command)[0] || 'acp', command });
		}
		return entries;
	}
	if (typeof raw === 'string') {
		const command = raw.trim();
		if (command) {
			return [{ name: splitShellWords(command)[0] || 'acp', command }];
		}
	}
	return [];
}

function findModelConfigOption(configOptions: AcpConfigOption[]): AcpConfigOption | undefined {
	return configOptions.find((opt) => opt.id === 'model' || opt.category === 'model');
}

function findEffortConfigOption(configOptions: AcpConfigOption[]): AcpConfigOption | undefined {
	return configOptions.find(
		(opt) =>
			opt.id === 'thought_level'
			|| opt.category === 'thought_level'
			|| opt.id === 'effort'
			|| opt.id === 'reasoning_effort'
			|| opt.category === 'reasoning_effort',
	);
}

const SELECTED_PROVIDER_STATE_KEY = 'browserCopilot.selectedProvider';

export class BrowserPanelViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	public static readonly viewType = 'browserCopilot.tabsView';

	private view: vscode.WebviewView | undefined;
	private readonly log: (line: string) => void;
	private proxy: RemoteAgentProxy | undefined;
	private connectingPromise: Promise<SessionInfo> | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly pendingPermissions = new Map<number, (result: Record<string, unknown>) => void>();
	private readonly toolCallMeta = new Map<string, { name: string; title: string }>();
	private nextPermissionRequestId = 1;

	private status: ConnectionStatus = 'disconnected';
	private statusError = '';
	private isStreaming = false;
	private sessionTitle = '';
	private activeAssistantTurnId = 0;
	private selectedProviderName = '';
	private connectedProviderCommand = '';

	private isReplayingHistory = false;
	private replayBuffer: Array<Record<string, unknown>> = [];

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly output: vscode.OutputChannel,
		private readonly sessionStore: VscodeSessionHistoryStore,
		private readonly globalState?: vscode.Memento,
	) {
		this.selectedProviderName = this.globalState?.get<string>(SELECTED_PROVIDER_STATE_KEY, '')?.trim() || '';
		this.log = (line: string) => {
			const ts = new Date().toISOString().slice(11, 23);
			this.output.appendLine(`[${ts}] ${line}`);
		};

		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration('browserCopilot')) {
					this.pushStatus();
					if (e.affectsConfiguration('browserCopilot.remoteHost')) {
						void this.pushSessionList();
					}
					const transportChanged =
						e.affectsConfiguration('browserCopilot.remoteHost')
						|| e.affectsConfiguration('browserCopilot.remoteMcpPort')
						|| e.affectsConfiguration('browserCopilot.sshArgs');
					const commandsChanged =
						e.affectsConfiguration('browserCopilot.remoteAcpCommands')
						|| e.affectsConfiguration('browserCopilot.remoteAgyCommand');

					if (commandsChanged) {
						const settings = this.readSettings();
						const active = this.resolveActiveProvider(settings.remoteAcpCommands);
						if (this.selectedProviderName && active.name !== this.selectedProviderName) {
							this.selectedProviderName = active.name;
							void this.globalState?.update(SELECTED_PROVIDER_STATE_KEY, active.name);
						}
						if (this.view && !transportChanged && this.connectedProviderCommand && active.command !== this.connectedProviderCommand) {
							void this.reconnect();
						}
					}

					if (transportChanged && this.view) {
						void this.reconnect();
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
			localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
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
		this.toolCallMeta.clear();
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
		this.toolCallMeta.clear();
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
		this.toolCallMeta.clear();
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
			const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
			this.connectedProviderCommand = activeProvider.command;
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

			// Register VS Code globalStorage history & cross-window locking callbacks
			const providerName = activeProvider.name;
			proxy.registerSessionHistoryStorage(this.sessionStore.toCallbacks(() => providerName));

			// Plug the VS Code Integrated Browser MCP server directly into McpHub in memory
			proxy.registerInMemoryServer('vscode-browser', createBrowserMcpServer(this.log));

			this.proxy = proxy;
			await proxy.start();
			const info = await proxy.openSessionWithInfo({
				cwd: settings.remoteCwd,
				preferredModel: settings.model,
			});

			this.sessionTitle = info.title || '';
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
		remoteAcpCommands: AcpBackendEntry[];
		remoteCwd: string;
		remoteMcpPort: number;
		sshArgs: string[];
		model: string;
	} {
		const cfg = vscode.workspace.getConfiguration('browserCopilot');
		const remoteHost = cfg.get<string>('remoteHost', 'nas').trim() || 'nas';

		const acpCommandsInspect = cfg.inspect<Record<string, string>>('remoteAcpCommands');
		const configuredAcpCommands =
			acpCommandsInspect?.workspaceFolderValue
			?? acpCommandsInspect?.workspaceValue
			?? acpCommandsInspect?.globalValue;
		const hasConfiguredAcpCommands = configuredAcpCommands !== undefined;

		let remoteAcpCommands = hasConfiguredAcpCommands
			? normalizeAcpCommands(configuredAcpCommands)
			: [];

		if (remoteAcpCommands.length === 0 && !hasConfiguredAcpCommands) {
			const legacyInspect = cfg.inspect<unknown>('remoteAgyCommand');
			const configuredLegacy =
				legacyInspect?.workspaceFolderValue
				?? legacyInspect?.workspaceValue
				?? legacyInspect?.globalValue;
			if (configuredLegacy !== undefined) {
				remoteAcpCommands = normalizeAcpCommands(configuredLegacy);
			}
		}

		if (remoteAcpCommands.length === 0) {
			remoteAcpCommands = [DEFAULT_ACP_BACKEND];
		}

		let remoteCwd = cfg.get<string>('remoteCwd', '').trim();
		const remoteMcpPort = cfg.get<number>('remoteMcpPort', 0) || 0;
		const sshArgs = cfg.get<string[]>('sshArgs', []);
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
			remoteAcpCommands,
			remoteCwd,
			remoteMcpPort,
			sshArgs: Array.isArray(sshArgs) ? sshArgs : [],
			model,
		};
	}

	private resolveActiveProvider(backends: AcpBackendEntry[]): AcpBackendEntry {
		if (this.selectedProviderName) {
			const matched = backends.find((b) => b.name === this.selectedProviderName);
			if (matched) {
				return matched;
			}
		}
		return backends[0] ?? DEFAULT_ACP_BACKEND;
	}

	private buildProxyConfig(settings: ReturnType<BrowserPanelViewProvider['readSettings']>): ProxyConfigInput {
		const activeBackend = this.resolveActiveProvider(settings.remoteAcpCommands);
		const cmdTokens = splitShellWords(activeBackend.command);
		if (cmdTokens.length === 0) {
			cmdTokens.push(...splitShellWords(DEFAULT_ACP_BACKEND.command));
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
		const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '';
		const cached = toolCallId ? this.toolCallMeta.get(toolCallId) : undefined;
		const resolvedName = typeof toolCall.name === 'string' && toolCall.name
			? toolCall.name
			: (cached?.name || 'tool');
		const resolvedTitle = typeof toolCall.title === 'string' && toolCall.title
			? toolCall.title
			: (typeof toolCall.name === 'string' && toolCall.name
				? toolCall.name
				: (cached?.title || cached?.name || 'Permission requested'));

		const req: AcpPermissionRequest = {
			requestId,
			toolName: resolvedName,
			title: resolvedTitle,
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
					await this.handleSetProvider(msg.providerName.trim());
				}
				break;

			case 'setModel':
				if (typeof msg.modelId === 'string' && msg.modelId) {
					await this.handleSetModel(msg.modelId);
				}
				break;

			case 'setEffort':
				if (typeof msg.effortValue === 'string') {
					await this.handleSetEffort(msg.effortValue);
				}
				break;

			case 'listSessions':
				await this.pushSessionList();
				break;

			case 'resumeSession':
				if (typeof msg.sessionId === 'string' && msg.sessionId) {
					await this.handleResumeSession(msg.sessionId);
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

	private async handleSetProvider(providerName: string): Promise<void> {
		const settings = this.readSettings();
		const target = settings.remoteAcpCommands.find((b) => b.name === providerName);
		if (!target) {
			this.post({
				type: 'systemError',
				message: `Unknown provider "${providerName}". Check browserCopilot.remoteAcpCommands in Settings.`,
			});
			return;
		}

		const current = this.resolveActiveProvider(settings.remoteAcpCommands);
		if (current.name === target.name && this.proxy?.isStarted) {
			this.post({ type: 'systemInfo', message: `Already using provider ${target.name}.` });
			return;
		}

		this.selectedProviderName = target.name;
		void this.globalState?.update(SELECTED_PROVIDER_STATE_KEY, target.name);

		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		this.sessionTitle = '';
		this.post({ type: 'resetChat' });

		try {
			await this.closeProxy();
			await this.ensureConnected();
			void this.pushSessionList();
			this.post({ type: 'systemInfo', message: `Provider switched to ${target.name}` });
		} catch (err) {
			this.post({
				type: 'systemError',
				message: `Failed to switch provider to ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	private async handleSetModel(modelId: string): Promise<void> {
		try {
			await this.ensureConnected();
			await this.proxy!.setModel(modelId);
			this.pushStatus();
			const label = this.getModelDisplayName(modelId);
			this.post({ type: 'systemInfo', message: `Model switched to ${label}` });
		} catch (err) {
			this.post({
				type: 'systemError',
				message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	private async handleSetEffort(effortValue: string): Promise<void> {
		try {
			await this.ensureConnected();
			const effortOpt = findEffortConfigOption(this.proxy!.sessionInfo?.configOptions ?? []);
			if (!effortOpt) {
				throw new Error('Current model does not expose a configurable effort / thinking level.');
			}
			await this.proxy!.setConfigOption(effortOpt.id, effortValue);
			this.pushStatus();
			const label = this.getEffortDisplayName(effortValue);
			this.post({ type: 'systemInfo', message: `Effort set to ${label}` });
		} catch (err) {
			this.post({
				type: 'systemError',
				message: `Failed to set effort: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	private async pushSessionList(): Promise<void> {
		const settings = this.readSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
		const all = this.sessionStore
			.loadAll()
			.filter(
				(r) =>
					(r.remoteHost?.trim() ?? '') === settings.remoteHost
					&& (r.provider?.trim() ?? '') === activeProvider.name,
			);
		const currentSessionId = this.proxy?.sessionId ?? null;
		const sessions: SessionHistoryListItem[] = all.map((r) => {
			const isCurrent = Boolean(currentSessionId && r.sessionId === currentSessionId);
			return {
				...r,
				isCurrent,
				locked: !isCurrent && this.sessionStore.isLockedByOther(r.sessionId),
			};
		});
		sessions.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));

		this.post({
			type: 'sessionList',
			host: settings.remoteHost,
			provider: activeProvider.name,
			sessions,
		});
	}

	private async handleResumeSession(sessionId: string): Promise<void> {
		const trimmed = sessionId.trim();
		if (!trimmed) {
			return;
		}

		if (this.proxy?.sessionId === trimmed) {
			this.post({ type: 'systemInfo', message: 'Already viewing this session.' });
			return;
		}

		const settings = this.readSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
		const saved = this.sessionStore.loadAll().find((r) => r.sessionId === trimmed);
		if (saved?.provider && saved.provider !== activeProvider.name) {
			this.post({
				type: 'systemError',
				message: `Cannot resume session: it belongs to provider "${saved.provider}", not "${activeProvider.name}".`,
			});
			await this.pushSessionList();
			return;
		}

		// Fast-fail before interrupting or clearing chat if locked by another VS Code window
		if (this.sessionStore.isLockedByOther(trimmed)) {
			this.post({
				type: 'systemError',
				message: `Cannot resume session: it is currently open in another VS Code window.`,
			});
			await this.pushSessionList();
			return;
		}

		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();

		this.isReplayingHistory = true;
		this.replayBuffer = [];

		try {
			await this.ensureConnected();
			const info = await this.proxy!.resumeSession(trimmed);
			const buffered = this.replayBuffer;
			this.replayBuffer = [];
			this.isReplayingHistory = false;

			this.sessionTitle = info.title || '';
			this.toolCallMeta.clear();
			this.post({ type: 'resetChat' });
			this.pushStatus();

			const replayedCount = this.flushReplayBuffer(buffered);
			const label = info.title || `${info.sessionId.slice(0, 8)}…`;
			this.post({
				type: 'systemInfo',
				message: replayedCount > 0
					? `Resumed session: ${label}`
					: `Resumed session: ${label} (no prior messages replayed)`,
			});
		} catch (err) {
			this.replayBuffer = [];
			this.isReplayingHistory = false;
			if (err instanceof SessionLockedError) {
				this.post({
					type: 'systemError',
					message: 'Cannot resume session: it is currently open in another VS Code window.',
				});
				await this.pushSessionList();
				return;
			}
			this.post({
				type: 'systemError',
				message: `Failed to resume session: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	private flushReplayBuffer(updates: Array<Record<string, unknown>>): number {
		let count = 0;
		let pendingUserText = '';
		let inAssistantTurn = false;

		const flushPendingUser = () => {
			if (pendingUserText) {
				this.post({ type: 'replayUserMessage', text: pendingUserText });
				pendingUserText = '';
				count += 1;
			}
		};

		const ensureAssistantTurnForReplay = () => {
			flushPendingUser();
			if (!inAssistantTurn) {
				this.activeAssistantTurnId += 1;
				inAssistantTurn = true;
				count += 1;
			}
		};

		for (const params of updates) {
			const update = (params.update ?? {}) as Record<string, unknown>;
			const { kind, text } = extractUpdateText(update);

			if (kind === 'user_message_chunk') {
				if (inAssistantTurn) {
					inAssistantTurn = false;
				}
				if (text) {
					pendingUserText += text;
				}
				continue;
			}

			if (kind === 'agent_message_chunk') {
				if (text) {
					ensureAssistantTurnForReplay();
					this.post({
						type: 'assistantChunk',
						turnId: this.activeAssistantTurnId,
						text,
					});
				}
				continue;
			}

			if (kind === 'agent_thought_chunk') {
				if (text) {
					ensureAssistantTurnForReplay();
					this.post({
						type: 'thoughtChunk',
						turnId: this.activeAssistantTurnId,
						text,
					});
				}
				continue;
			}

			if (kind === 'tool_call' || kind === 'tool_call_update') {
				ensureAssistantTurnForReplay();
				this.emitToolCallUpdate(update, kind);
				continue;
			}
		}

		flushPendingUser();
		if (count > 0) {
			this.post({ type: 'replayEnd' });
		}
		return count;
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
			if (!this.isReplayingHistory) {
				this.sessionTitle = update.title;
				this.pushStatus();
			}
			return;
		}

		if (kind === 'config_option_update') {
			if (!this.isReplayingHistory) {
				this.pushStatus();
			}
			return;
		}

		if (this.isReplayingHistory) {
			this.replayBuffer.push(params);
			return;
		}

		if (kind === 'agent_message_chunk') {
			const { text } = extractUpdateText(update);
			if (text) {
				this.post({
					type: 'assistantChunk',
					turnId: this.activeAssistantTurnId,
					text,
				});
			}
			return;
		}

		if (kind === 'agent_thought_chunk') {
			const { text } = extractUpdateText(update);
			if (text) {
				this.post({
					type: 'thoughtChunk',
					turnId: this.activeAssistantTurnId,
					text,
				});
			}
			return;
		}

		if (kind === 'tool_call' || kind === 'tool_call_update') {
			this.emitToolCallUpdate(update, kind);
		}
	}

	private emitToolCallUpdate(update: Record<string, unknown>, kind: string): void {
		const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
		const rawName = typeof update.name === 'string'
			? update.name
			: (typeof update.title === 'string' ? update.title : '');
		const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;

		// Highlight MCP browser tool names clearly in the UI
		let displayName = rawName;
		if (rawName === 'call_mcp_tool' && typeof args.ToolName === 'string') {
			const server = typeof args.ServerName === 'string' ? `${args.ServerName}/` : '';
			displayName = `${server}${args.ToolName}`;
		}

		if (toolCallId && (displayName || rawName)) {
			const prev = this.toolCallMeta.get(toolCallId);
			this.toolCallMeta.set(toolCallId, {
				name: displayName || prev?.name || rawName,
				title: displayName || rawName || prev?.title || '',
			});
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

	private getModelOptions(): { options: PickerOption[]; currentValue: string; currentName: string } {
		const info = this.proxy?.sessionInfo;
		if (!info) {
			return { options: [], currentValue: '', currentName: '' };
		}
		const modelConfig = findModelConfigOption(info.configOptions ?? []);
		if (modelConfig && modelConfig.options.length > 0) {
			const currentValue = modelConfig.currentValue || info.currentModelId;
			const found = modelConfig.options.find((o) => o.value === currentValue);
			return {
				options: modelConfig.options.map((o) => {
					const groupLabel = o.groupName || o.group || '';
					const descParts = [groupLabel, o.description].filter(Boolean);
					return {
						value: o.value,
						name: o.name,
						...(descParts.length > 0 ? { description: descParts.join(' · ') } : {}),
					};
				}),
				currentValue,
				currentName: found?.name || currentValue,
			};
		}

		const options: PickerOption[] = (info.availableModels ?? []).map((m) => ({
			value: m.modelId,
			name: m.name,
		}));
		const currentValue = info.currentModelId || '';
		const found = options.find((o) => o.value === currentValue);
		return {
			options,
			currentValue,
			currentName: found?.name || currentValue,
		};
	}

	private getEffortOptions(): { options: PickerOption[]; currentValue: string; currentName: string } {
		const info = this.proxy?.sessionInfo;
		if (!info) {
			return { options: [], currentValue: '', currentName: '' };
		}
		const effortConfig = findEffortConfigOption(info.configOptions ?? []);
		if (!effortConfig) {
			return { options: [], currentValue: '', currentName: '' };
		}
		const currentValue = effortConfig.currentValue || '';
		const found = effortConfig.options.find((o) => o.value === currentValue);
		return {
			options: effortConfig.options.map((o) => ({
				value: o.value,
				name: o.name,
				...(o.description ? { description: o.description } : {}),
			})),
			currentValue,
			currentName: found?.name || currentValue,
		};
	}

	private getModelDisplayName(modelId: string): string {
		const { options } = this.getModelOptions();
		return options.find((o) => o.value === modelId)?.name || modelId;
	}

	private getEffortDisplayName(effortValue: string): string {
		const { options } = this.getEffortOptions();
		return options.find((o) => o.value === effortValue)?.name || effortValue || 'Default';
	}

	private pushStatus(): void {
		const cfg = vscode.workspace.getConfiguration('browserCopilot');
		const settings = this.readSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
		const providerOptions: PickerOption[] = settings.remoteAcpCommands.map((b) => ({
			value: b.name,
			name: b.name,
			description: b.command,
		}));
		const expandThinkingByDefault = cfg.get<boolean>('expandThinkingByDefault', true);
		const info = this.proxy?.sessionInfo;
		const model = this.getModelOptions();
		const effort = this.getEffortOptions();

		this.post({
			type: 'status',
			status: this.status,
			error: this.statusError,
			host: info?.remoteHost ?? settings.remoteHost,
			remoteMcpPort: info?.remoteMcpPort ?? 0,
			localMcpPort: info?.localMcpPort ?? 0,
			remoteCwd: info?.remoteCwd ?? '',
			sessionId: info?.sessionId ?? '',
			sessionTitle: this.sessionTitle || info?.title || '',
			providerOptions,
			currentProviderName: activeProvider.name,
			modelOptions: model.options,
			currentModelId: model.currentValue,
			currentModelName: model.currentName,
			effortOptions: effort.options,
			currentEffort: effort.currentValue,
			currentEffortName: effort.currentName,
			expandThinkingByDefault,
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
		const initialExpandThinking = vscode.workspace
			.getConfiguration('browserCopilot')
			.get<boolean>('expandThinkingByDefault', true);
		const rendererScriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'renderer.js'),
		);
		const rendererStyleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', 'renderer.css'),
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
	<link rel="stylesheet" href="${rendererStyleUri}" />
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
		.session-title-chip {
			display: none;
			max-width: 240px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
			font-size: 11px;
			color: var(--vscode-foreground);
			padding: 1px 6px;
			border-radius: 3px;
			background: var(--vscode-editorWidget-background, transparent);
			border: 1px solid var(--vscode-panel-border);
		}
		.session-title-chip.visible {
			display: inline-block;
		}
		.meta-chip {
			display: none;
			font-size: 11px;
			color: var(--vscode-descriptionForeground);
			white-space: nowrap;
		}
		.meta-chip.visible {
			display: inline-flex;
			align-items: center;
			gap: 4px;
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
			max-width: 480px;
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
		.empty-state .cmd-hints {
			margin-top: 8px;
			display: flex;
			flex-wrap: wrap;
			justify-content: center;
			gap: 6px;
		}
		.empty-state code {
			font-family: var(--vscode-editor-font-family);
			font-size: 11px;
			padding: 1px 5px;
			border-radius: 3px;
			background: var(--vscode-textCodeBlock-background);
			color: var(--vscode-foreground);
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
		.msg.error .msg-body,
		.turn-error {
			color: var(--vscode-errorForeground);
			background: var(--vscode-inputValidation-errorBackground);
			border: 1px solid var(--vscode-inputValidation-errorBorder);
			border-radius: 4px;
			padding: 8px 10px;
			font-size: 12px;
			white-space: pre-wrap;
			word-break: break-word;
		}
		.msg.system .msg-body {
			color: var(--vscode-descriptionForeground);
			background: var(--vscode-editorWidget-background, transparent);
			border: 1px dashed var(--vscode-panel-border);
			border-radius: 4px;
			padding: 5px 9px;
			font-size: 11px;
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
		.turn-timeline {
			display: flex;
			flex-direction: column;
			gap: 6px;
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
		.composer-wrap {
			position: relative;
			flex: 0 0 auto;
		}
		.slash-menu {
			display: none;
			position: absolute;
			left: 12px;
			right: 12px;
			bottom: calc(100% + 4px);
			max-height: 280px;
			overflow: hidden;
			flex-direction: column;
			border-radius: 5px;
			border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border));
			background: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background));
			color: var(--vscode-editorSuggestWidget-foreground, var(--vscode-foreground));
			box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
			z-index: 50;
		}
		.slash-menu.visible {
			display: flex;
		}
		.slash-menu-header {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 8px;
			padding: 6px 10px;
			border-bottom: 1px solid var(--vscode-panel-border);
			font-size: 11px;
			font-weight: 600;
			color: var(--vscode-descriptionForeground);
		}
		.slash-menu-hint {
			font-weight: 400;
			font-size: 10px;
			opacity: 0.85;
		}
		.slash-menu-list {
			overflow-y: auto;
			padding: 4px;
			display: flex;
			flex-direction: column;
			gap: 2px;
		}
		.slash-menu-item {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 10px;
			padding: 6px 8px;
			border-radius: 4px;
			cursor: pointer;
			font-size: 12px;
			user-select: none;
		}
		.slash-menu-item:hover:not(.disabled) {
			background: var(--vscode-list-hoverBackground);
		}
		.slash-menu-item.active {
			background: var(--vscode-list-activeSelectionBackground);
			color: var(--vscode-list-activeSelectionForeground);
		}
		.slash-menu-item.disabled {
			opacity: 0.58;
			cursor: not-allowed;
		}
		.slash-menu-item-main {
			display: flex;
			flex-direction: column;
			gap: 2px;
			min-width: 0;
			flex: 1 1 auto;
		}
		.slash-menu-item-title {
			display: flex;
			align-items: center;
			gap: 6px;
			font-weight: 500;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		.slash-menu-item-cmd {
			font-family: var(--vscode-editor-font-family);
			font-weight: 600;
		}
		.slash-menu-item-sub {
			font-size: 11px;
			color: var(--vscode-descriptionForeground);
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		.slash-menu-item.active .slash-menu-item-sub {
			color: inherit;
			opacity: 0.85;
		}
		.slash-menu-badge {
			flex: 0 0 auto;
			font-size: 10px;
			padding: 1px 6px;
			border-radius: 3px;
			background: var(--vscode-badge-background);
			color: var(--vscode-badge-foreground);
			white-space: nowrap;
		}
		.slash-menu-badge.locked {
			background: var(--vscode-inputValidation-warningBackground, rgba(210, 153, 34, 0.2));
			color: var(--vscode-editorWarning-foreground, #d29922);
			border: 1px solid var(--vscode-inputValidation-warningBorder, rgba(210, 153, 34, 0.45));
		}
		.slash-menu-badge.subtle {
			background: transparent;
			color: var(--vscode-descriptionForeground);
			border: 1px solid var(--vscode-panel-border);
		}
		.slash-menu-item.active .slash-menu-badge.subtle {
			color: inherit;
			border-color: currentColor;
			opacity: 0.85;
		}
		.slash-menu-empty {
			padding: 10px 10px;
			font-size: 11px;
			color: var(--vscode-descriptionForeground);
			text-align: center;
		}
		.composer {
			display: flex;
			align-items: flex-end;
			gap: 8px;
			padding: 8px 12px;
			border-top: 1px solid var(--vscode-panel-border);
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
				<span class="session-title-chip" id="session-title-chip"></span>
			</div>
			<div class="topbar-right">
				<span class="meta-chip" id="meta-chip"></span>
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
				<div>Ask anything about your open Integrated Browser tabs. Prompts stream over SSH to your remote ACP agent, which calls back into this extension's reverse-tunneled Browser MCP server.</div>
				<div class="cmd-hints">
					<code>/provider</code>
					<code>/model</code>
					<code>/effort</code>
					<code>/resume</code>
					<code>/clear</code>
				</div>
			</div>
		</div>

		<div class="composer-wrap" id="composer-wrap">
			<div class="slash-menu" id="slash-menu" role="listbox" aria-label="Slash Commands">
				<div class="slash-menu-header">
					<span id="slash-menu-title">Commands</span>
					<span class="slash-menu-hint" id="slash-menu-hint">↑↓ Navigate · Enter Select · Esc Close</span>
				</div>
				<div class="slash-menu-list" id="slash-menu-list"></div>
			</div>
			<div class="composer">
				<textarea id="prompt-input" rows="1" autofocus placeholder="Ask Browser Copilot… (Enter to send, / for /provider, /model, /effort, /resume, /clear)"></textarea>
				<button id="send-btn" class="primary-btn" type="button">Send</button>
			</div>
		</div>
	</div>

	<script type="module" nonce="${nonce}">
		import {
			renderMarkdown,
			scheduleMermaidRender,
			initRendererThemeObserver,
			installMarkdownInteractions,
		} from '${rendererScriptUri}';

		const vscode = acquireVsCodeApi();

		const statusDot = document.getElementById('status-dot');
		const statusText = document.getElementById('status-text');
		const sessionTitleChip = document.getElementById('session-title-chip');
		const metaChip = document.getElementById('meta-chip');
		const logsBtn = document.getElementById('logs-btn');
		const errorBanner = document.getElementById('error-banner');
		const errorBannerText = document.getElementById('error-banner-text');
		const retryBtn = document.getElementById('retry-btn');
		const settingsBtn = document.getElementById('settings-btn');
		const messagesEl = document.getElementById('messages');
		const emptyStateEl = document.getElementById('empty-state');
		const composerWrap = document.getElementById('composer-wrap');
		const slashMenuEl = document.getElementById('slash-menu');
		const slashMenuTitleEl = document.getElementById('slash-menu-title');
		const slashMenuListEl = document.getElementById('slash-menu-list');
		const promptInput = document.getElementById('prompt-input');
		const sendBtn = document.getElementById('send-btn');

		let isStreaming = false;
		const turnNodes = new Map();
		const dirtyTextSegments = new Set();
		let renderRafId = null;
		let scrollRafId = null;
		let pendingScrollOnVisible = false;

		initRendererThemeObserver(messagesEl);
		installMarkdownInteractions(messagesEl, (url) => {
			vscode.postMessage({ type: 'openExternal', url });
		});

		const state = {
			host: '',
			sessionId: '',
			sessionTitle: '',
			providerOptions: [],
			currentProviderName: '',
			modelOptions: [],
			currentModelId: '',
			currentModelName: '',
			effortOptions: [],
			currentEffort: '',
			currentEffortName: '',
			expandThinkingByDefault: ${initialExpandThinking ? 'true' : 'false'},
			sessions: [],
			sessionsLoading: false,
			sessionsLoadedOnce: false,
		};

		// Slash menu state: mode is null | 'commands' | 'provider' | 'model' | 'effort' | 'resume'
		const menu = {
			mode: null,
			filter: '',
			activeIndex: 0,
			items: [],
			dismissedText: null,
		};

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
			if (menu.mode && !composerWrap.contains(e.target)) {
				closeMenu(false);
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
				flushPendingScrollOnVisible();
			}
		});

		document.addEventListener('keydown', (e) => {
			if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) {
				return;
			}
			const target = e.target;
			if (
				target === promptInput
				|| (target instanceof HTMLElement && (
					target.isContentEditable
					|| target.tagName === 'INPUT'
					|| target.tagName === 'TEXTAREA'
					|| target.tagName === 'SELECT'
				))
			) {
				return;
			}
			e.preventDefault();
			promptInput.focus({ preventScroll: true });
			const len = promptInput.value.length;
			promptInput.setSelectionRange(len, len);
		});

		logsBtn.addEventListener('click', () => vscode.postMessage({ type: 'showLogs' }));
		retryBtn.addEventListener('click', () => vscode.postMessage({ type: 'reconnect' }));
		settingsBtn.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));

		function formatRelativeTime(ts) {
			if (!ts) return '';
			const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
			if (diffSec < 60) return 'just now';
			const diffMin = Math.floor(diffSec / 60);
			if (diffMin < 60) return diffMin + 'm ago';
			const diffHr = Math.floor(diffMin / 60);
			if (diffHr < 24) return diffHr + 'h ago';
			const diffDay = Math.floor(diffHr / 24);
			return diffDay + 'd ago';
		}

		function closeMenu(markDismissed) {
			if (markDismissed) {
				menu.dismissedText = promptInput.value;
			} else {
				menu.dismissedText = null;
			}
			menu.mode = null;
			menu.items = [];
			menu.activeIndex = 0;
			slashMenuEl.classList.remove('visible');
		}

		function openSubmenu(mode, filterText) {
			menu.dismissedText = null;
			menu.mode = mode;
			menu.filter = (filterText || '').trim().toLowerCase();
			menu.activeIndex = 0;

			if (mode === 'resume') {
				state.sessionsLoading = true;
				vscode.postMessage({ type: 'listSessions' });
			}

			renderMenu();
		}

		function syncMenuFromInput() {
			const raw = promptInput.value;
			if (menu.dismissedText !== null && raw === menu.dismissedText) {
				return;
			}
			menu.dismissedText = null;

			if (!raw.startsWith('/') || raw.includes('\\n')) {
				if (menu.mode) closeMenu(false);
				return;
			}

			const subMatch = raw.match(/^\\/(provider|model|effort|resume)\\s+(.*)$/i);
			if (subMatch) {
				const subCmd = subMatch[1].toLowerCase();
				const filterText = subMatch[2] || '';
				const wasResume = menu.mode === 'resume';
				menu.mode = subCmd;
				menu.filter = filterText.trim().toLowerCase();
				menu.activeIndex = 0;
				if (subCmd === 'resume' && !wasResume) {
					state.sessionsLoading = true;
					vscode.postMessage({ type: 'listSessions' });
				}
				renderMenu();
				return;
			}

			// Command completion mode: "/", "/p", "/m", "/mod", "/model", "/e", "/r", "/c"
			const cmdQuery = raw.slice(1).toLowerCase();
			menu.mode = 'commands';
			menu.filter = cmdQuery;
			menu.activeIndex = 0;
			renderMenu();
		}

		function buildMenuItems() {
			if (menu.mode === 'commands') {
				const allCommands = [
					{
						kind: 'command',
						id: 'provider',
						label: '/provider',
						subtitle: 'Switch ACP backend provider',
						badge: state.currentProviderName || '',
						badgeStyle: 'subtle',
					},
					{
						kind: 'command',
						id: 'model',
						label: '/model',
						subtitle: 'Switch ACP model',
						badge: state.currentModelName || '',
						badgeStyle: 'subtle',
					},
					{
						kind: 'command',
						id: 'effort',
						label: '/effort',
						subtitle: 'Set thinking / reasoning effort',
						badge: state.currentEffortName || (state.effortOptions.length ? '' : 'n/a'),
						badgeStyle: 'subtle',
					},
					{
						kind: 'command',
						id: 'resume',
						label: '/resume',
						subtitle: 'Resume a saved session opened in VS Code',
						badge: '',
						badgeStyle: 'subtle',
					},
					{
						kind: 'command',
						id: 'clear',
						label: '/clear',
						subtitle: 'Start a fresh session',
						badge: '',
						badgeStyle: 'subtle',
					},
				];
				const q = menu.filter;
				return q
					? allCommands.filter((c) => c.id.startsWith(q))
					: allCommands;
			}

			if (menu.mode === 'provider') {
				const q = menu.filter;
				return state.providerOptions
					.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q))
					.map((p) => {
						const isCurrent = p.name === state.currentProviderName;
						return {
							kind: 'provider',
							id: p.name,
							label: p.name,
							subtitle: p.description || '',
							badge: isCurrent ? 'Current' : '',
							badgeStyle: isCurrent ? 'current' : 'subtle',
							isCurrent,
						};
					});
			}

			if (menu.mode === 'model') {
				const q = menu.filter;
				return state.modelOptions
					.filter((m) =>
						!q
						|| m.name.toLowerCase().includes(q)
						|| m.value.toLowerCase().includes(q)
						|| (m.description || '').toLowerCase().includes(q),
					)
					.map((m) => {
						const isCurrent = m.value === state.currentModelId;
						return {
							kind: 'model',
							id: m.value,
							label: m.name,
							subtitle: m.description || (m.value !== m.name ? m.value : ''),
							badge: isCurrent ? 'Current' : '',
							badgeStyle: isCurrent ? 'current' : 'subtle',
							isCurrent,
						};
					});
			}

			if (menu.mode === 'effort') {
				const q = menu.filter;
				return state.effortOptions
					.filter((e) => !q || e.name.toLowerCase().includes(q) || e.value.toLowerCase().includes(q))
					.map((e) => {
						const isCurrent = e.value === state.currentEffort;
						return {
							kind: 'effort',
							id: e.value,
							label: e.name,
							subtitle: e.description || e.value,
							badge: isCurrent ? 'Current' : '',
							badgeStyle: isCurrent ? 'current' : 'subtle',
							isCurrent,
						};
					});
			}

			if (menu.mode === 'resume') {
				const q = menu.filter;
				return state.sessions
					.filter((s) => {
						if (!q) return true;
						const title = (s.title || '').toLowerCase();
						return title.includes(q) || s.sessionId.toLowerCase().includes(q);
					})
					.map((s) => {
						const title = s.title && s.title.trim() ? s.title.trim() : 'Untitled session';
						const parts = [s.sessionId.slice(0, 8)];
						const rel = formatRelativeTime(s.updatedAt || s.createdAt);
						if (rel) parts.push(rel);
						if (s.modelId) parts.push(s.modelId);
						let badge = '';
						let badgeStyle = 'subtle';
						if (s.isCurrent) {
							badge = 'Current';
							badgeStyle = 'current';
						} else if (s.locked) {
							badge = 'Open in another window';
							badgeStyle = 'locked';
						}
						return {
							kind: 'resume',
							id: s.sessionId,
							label: title,
							subtitle: parts.join(' · '),
							badge,
							badgeStyle,
							disabled: Boolean(s.locked),
							isCurrent: Boolean(s.isCurrent),
						};
					});
			}

			return [];
		}

		function renderMenu() {
			if (!menu.mode) {
				slashMenuEl.classList.remove('visible');
				return;
			}

			const titles = {
				commands: 'Slash Commands',
				provider: 'Select Provider (/provider)',
				model: 'Select Model (/model)',
				effort: 'Select Effort (/effort)',
				resume: state.currentProviderName
					? ('Resume Session (/resume · ' + state.currentProviderName + ')')
					: 'Resume Session (/resume)',
			};
			slashMenuTitleEl.textContent = titles[menu.mode] || 'Menu';

			menu.items = buildMenuItems();
			if (menu.activeIndex >= menu.items.length) {
				menu.activeIndex = Math.max(0, menu.items.length - 1);
			}

			slashMenuListEl.textContent = '';

			if (menu.mode === 'resume' && state.sessionsLoading && menu.items.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'slash-menu-empty';
				empty.textContent = 'Loading saved sessions…';
				slashMenuListEl.appendChild(empty);
				slashMenuEl.classList.add('visible');
				return;
			}

			if (menu.items.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'slash-menu-empty';
				if (menu.mode === 'provider' && state.providerOptions.length === 0) {
					empty.textContent = 'No ACP providers configured in browserCopilot.remoteAcpCommands.';
				} else if (menu.mode === 'effort' && state.effortOptions.length === 0) {
					empty.textContent = 'Current model does not support configurable effort.';
				} else if (menu.mode === 'model' && state.modelOptions.length === 0) {
					empty.textContent = 'No models available yet (waiting for ACP session).';
				} else if (menu.mode === 'resume' && state.sessions.length === 0) {
					empty.textContent = 'No saved VS Code sessions for '
						+ (state.currentProviderName || 'this provider')
						+ ' on '
						+ (state.host || 'this host')
						+ ' yet.';
				} else {
					empty.textContent = 'No matches.';
				}
				slashMenuListEl.appendChild(empty);
				slashMenuEl.classList.add('visible');
				return;
			}

			menu.items.forEach((item, idx) => {
				const row = document.createElement('div');
				row.className = 'slash-menu-item'
					+ (idx === menu.activeIndex ? ' active' : '')
					+ (item.disabled ? ' disabled' : '');
				row.setAttribute('role', 'option');
				row.setAttribute('aria-selected', idx === menu.activeIndex ? 'true' : 'false');
				if (item.disabled) {
					row.setAttribute('aria-disabled', 'true');
				}

				const main = document.createElement('div');
				main.className = 'slash-menu-item-main';

				const titleEl = document.createElement('div');
				titleEl.className = 'slash-menu-item-title' + (item.kind === 'command' ? ' slash-menu-item-cmd' : '');
				titleEl.textContent = item.label;
				main.appendChild(titleEl);

				if (item.subtitle) {
					const subEl = document.createElement('div');
					subEl.className = 'slash-menu-item-sub';
					subEl.textContent = item.subtitle;
					main.appendChild(subEl);
				}

				row.appendChild(main);

				if (item.badge) {
					const badge = document.createElement('span');
					badge.className = 'slash-menu-badge'
						+ (item.badgeStyle === 'locked' ? ' locked' : '')
						+ (item.badgeStyle === 'subtle' ? ' subtle' : '');
					badge.textContent = item.badge;
					row.appendChild(badge);
				}

				row.addEventListener('mouseenter', () => {
					if (menu.activeIndex !== idx) {
						menu.activeIndex = idx;
						updateActiveRowHighlight();
					}
				});

				row.addEventListener('mousedown', (e) => {
					// Keep focus on prompt input while handling click cleanly
					e.preventDefault();
				});

				row.addEventListener('click', () => {
					selectMenuItem(item);
				});

				slashMenuListEl.appendChild(row);
			});

			slashMenuEl.classList.add('visible');
			scrollActiveMenuItemIntoView();
		}

		function updateActiveRowHighlight() {
			const rows = slashMenuListEl.children;
			for (let i = 0; i < rows.length; i++) {
				const isActive = i === menu.activeIndex;
				rows[i].classList.toggle('active', isActive);
				rows[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
			}
			scrollActiveMenuItemIntoView();
		}

		function scrollActiveMenuItemIntoView() {
			const activeEl = slashMenuListEl.children[menu.activeIndex];
			if (activeEl && typeof activeEl.scrollIntoView === 'function') {
				activeEl.scrollIntoView({ block: 'nearest' });
			}
		}

		function selectMenuItem(item) {
			if (!item) return;

			if (item.kind === 'command') {
				if (item.id === 'clear') {
					promptInput.value = '';
					autoSizeInput();
					closeMenu(false);
					vscode.postMessage({ type: 'newChat' });
					return;
				}
				promptInput.value = '/' + item.id + ' ';
				autoSizeInput();
				openSubmenu(item.id, '');
				scheduleFocusPromptInput(true);
				return;
			}

			if (item.kind === 'provider') {
				promptInput.value = '';
				autoSizeInput();
				closeMenu(false);
				if (!item.isCurrent) {
					vscode.postMessage({ type: 'setProvider', providerName: item.id });
				}
				scheduleFocusPromptInput(true);
				return;
			}

			if (item.kind === 'model') {
				promptInput.value = '';
				autoSizeInput();
				closeMenu(false);
				if (!item.isCurrent) {
					vscode.postMessage({ type: 'setModel', modelId: item.id });
				}
				scheduleFocusPromptInput(true);
				return;
			}

			if (item.kind === 'effort') {
				promptInput.value = '';
				autoSizeInput();
				closeMenu(false);
				if (!item.isCurrent) {
					vscode.postMessage({ type: 'setEffort', effortValue: item.id });
				}
				scheduleFocusPromptInput(true);
				return;
			}

			if (item.kind === 'resume') {
				if (item.disabled) {
					addSystemError('Session is already open in another VS Code window.');
					return;
				}
				promptInput.value = '';
				autoSizeInput();
				closeMenu(false);
				if (!item.isCurrent) {
					vscode.postMessage({ type: 'resumeSession', sessionId: item.id });
				}
				scheduleFocusPromptInput(true);
				return;
			}
		}

		function autoSizeInput() {
			promptInput.style.height = 'auto';
			promptInput.style.height = Math.min(promptInput.scrollHeight, 140) + 'px';
		}

		promptInput.addEventListener('input', () => {
			autoSizeInput();
			syncMenuFromInput();
		});

		promptInput.addEventListener('keydown', (e) => {
			if (menu.mode) {
				if (e.key === 'ArrowDown') {
					e.preventDefault();
					if (menu.items.length > 0) {
						menu.activeIndex = (menu.activeIndex + 1) % menu.items.length;
						updateActiveRowHighlight();
					}
					return;
				}
				if (e.key === 'ArrowUp') {
					e.preventDefault();
					if (menu.items.length > 0) {
						menu.activeIndex = (menu.activeIndex - 1 + menu.items.length) % menu.items.length;
						updateActiveRowHighlight();
					}
					return;
				}
				if (e.key === 'Escape') {
					e.preventDefault();
					closeMenu(true);
					return;
				}
				if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && menu.items.length > 0) {
					e.preventDefault();
					selectMenuItem(menu.items[menu.activeIndex]);
					return;
				}
				if (e.key === 'Enter' && !e.shiftKey) {
					// Menu open with 0 items (e.g. no effort options / no saved sessions): do not send slash text to LLM
					e.preventDefault();
					return;
				}
			}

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

			// Handle bare slash commands if menu was dismissed
			const bareMatch = text.match(/^\\/(provider|model|effort|resume)(?:\\s+(.*))?$/i);
			if (bareMatch) {
				const subCmd = bareMatch[1].toLowerCase();
				const arg = (bareMatch[2] || '').trim();
				promptInput.value = '/' + subCmd + ' ' + arg;
				autoSizeInput();
				openSubmenu(subCmd, arg);
				return;
			}

			promptInput.value = '';
			autoSizeInput();
			closeMenu(false);
			vscode.postMessage({ type: 'sendPrompt', text });
		}

		function setStreaming(streaming) {
			isStreaming = streaming;
			sendBtn.textContent = streaming ? 'Stop' : 'Send';
		}

		function scrollToBottom() {
			if (document.visibilityState !== 'visible' || messagesEl.clientHeight === 0) {
				pendingScrollOnVisible = true;
			} else {
				pendingScrollOnVisible = false;
			}
			messagesEl.scrollTop = messagesEl.scrollHeight;
			if (scrollRafId === null) {
				scrollRafId = requestAnimationFrame(() => {
					scrollRafId = null;
					if (document.visibilityState !== 'visible' || messagesEl.clientHeight === 0) {
						pendingScrollOnVisible = true;
					}
					messagesEl.scrollTop = messagesEl.scrollHeight;
				});
			}
		}

		function flushPendingScrollOnVisible() {
			if (!pendingScrollOnVisible) return;
			pendingScrollOnVisible = false;
			scrollToBottom();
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

		function addSystemInfo(message) {
			ensureEmptyHidden();
			const wrap = document.createElement('div');
			wrap.className = 'msg system';
			const body = document.createElement('div');
			body.className = 'msg-body';
			body.textContent = message;
			wrap.appendChild(body);
			messagesEl.appendChild(wrap);
			scrollToBottom();
		}

		function addSystemError(message) {
			ensureEmptyHidden();
			const errWrap = document.createElement('div');
			errWrap.className = 'msg error';
			const body = document.createElement('div');
			body.className = 'msg-body';
			body.textContent = message || 'Unknown error';
			errWrap.appendChild(body);
			messagesEl.appendChild(errWrap);
			scrollToBottom();
		}

		function createAssistantTurnNode(turnId, opts) {
			const showHeader = !opts || opts.showHeader !== false;
			const withPlaceholder = !opts || opts.withPlaceholder !== false;
			const sharedTools = (opts && opts.tools) ? opts.tools : new Map();

			const wrap = document.createElement('div');
			wrap.className = 'msg assistant';

			if (showHeader) {
				const role = document.createElement('div');
				role.className = 'msg-role';
				role.textContent = 'Browser Copilot';
				wrap.appendChild(role);
			}

			const timeline = document.createElement('div');
			timeline.className = 'turn-timeline';
			wrap.appendChild(timeline);

			let placeholder = null;
			if (withPlaceholder) {
				placeholder = document.createElement('div');
				placeholder.className = 'msg-body';
				placeholder.textContent = '…';
				timeline.appendChild(placeholder);
			}

			messagesEl.appendChild(wrap);
			const node = {
				wrap,
				timeline,
				placeholder,
				activeSegment: null,
				textSegments: [],
				tools: sharedTools,
			};
			turnNodes.set(turnId, node);
			scrollToBottom();
			return node;
		}

		function ensureAssistantTurn(turnId, opts) {
			const existing = turnNodes.get(turnId);
			if (existing) {
				const existingToolId = opts && opts.toolCallId;
				if (existingToolId && existing.tools.has(existingToolId)) {
					return existing;
				}
				if (existing.wrap === messagesEl.lastElementChild) {
					return existing;
				}
				clearTurnPlaceholder(existing);
				if (existing.activeSegment && existing.activeSegment.kind === 'text') {
					finalizeTextSegment(existing.activeSegment);
				}
				existing.activeSegment = null;
				return createAssistantTurnNode(turnId, {
					showHeader: false,
					withPlaceholder: false,
					tools: existing.tools,
				});
			}
			ensureEmptyHidden();
			return createAssistantTurnNode(turnId, {
				showHeader: true,
				withPlaceholder: true,
			});
		}

		function appendTurnError(node, message) {
			clearTurnPlaceholder(node);
			if (node.activeSegment && node.activeSegment.kind === 'text') {
				finalizeTextSegment(node.activeSegment);
			}
			const errEl = document.createElement('div');
			errEl.className = 'turn-error';
			errEl.textContent = message || 'Unknown error';
			node.timeline.appendChild(errEl);
			node.activeSegment = null;
			scrollToBottom();
		}

		function clearTurnPlaceholder(node) {
			if (node && node.placeholder) {
				node.placeholder.remove();
				node.placeholder = null;
			}
		}

		function renderTextSegmentNow(seg, streaming) {
			if (!seg || !seg.el || !seg.el.isConnected) return;
			seg.el.innerHTML = renderMarkdown(seg.text, streaming);
			seg.renderedStreaming = streaming;
			scheduleMermaidRender(seg.el, !streaming, scrollToBottom);
			scrollToBottom();
		}

		function scheduleTextSegmentRender(seg) {
			dirtyTextSegments.add(seg);
			if (renderRafId !== null) return;
			renderRafId = requestAnimationFrame(() => {
				renderRafId = null;
				const pending = Array.from(dirtyTextSegments);
				dirtyTextSegments.clear();
				for (const s of pending) {
					renderTextSegmentNow(s, isStreaming);
				}
			});
		}

		function finalizeTextSegment(seg) {
			if (!seg || seg.kind !== 'text') return;
			dirtyTextSegments.delete(seg);
			renderTextSegmentNow(seg, false);
		}

		function finalizeAllPendingTurns(turnId) {
			if (renderRafId !== null) {
				cancelAnimationFrame(renderRafId);
				renderRafId = null;
			}
			const pending = Array.from(dirtyTextSegments);
			dirtyTextSegments.clear();
			for (const seg of pending) {
				renderTextSegmentNow(seg, false);
			}
			const nodesToFinalize = (turnId && turnNodes.has(turnId))
				? [turnNodes.get(turnId)]
				: Array.from(turnNodes.values());
			for (const node of nodesToFinalize) {
				if (!node) continue;
				clearTurnPlaceholder(node);
				for (const seg of node.textSegments) {
					if (seg.renderedStreaming) {
						renderTextSegmentNow(seg, false);
					}
				}
			}
			scheduleMermaidRender(messagesEl, true, scrollToBottom);
			scrollToBottom();
		}

		function appendAssistantChunk(node, chunk) {
			if (!chunk) return;
			if (node.activeSegment && node.activeSegment.kind === 'text') {
				node.activeSegment.text += chunk;
				scheduleTextSegmentRender(node.activeSegment);
			} else {
				const cleaned = chunk.replace(/^\\n+/, '');
				if (!cleaned.trim()) return;
				clearTurnPlaceholder(node);
				const body = document.createElement('div');
				body.className = 'msg-body';
				node.timeline.appendChild(body);
				const seg = { kind: 'text', el: body, text: cleaned, renderedStreaming: isStreaming };
				node.textSegments.push(seg);
				node.activeSegment = seg;
				scheduleTextSegmentRender(seg);
				scrollToBottom();
			}
		}

		function appendThoughtChunk(node, chunk) {
			if (!chunk) return;
			if (node.activeSegment && node.activeSegment.kind === 'thought') {
				node.activeSegment.text += chunk;
				node.activeSegment.contentEl.textContent = node.activeSegment.text;
			} else {
				if (node.activeSegment && node.activeSegment.kind === 'text') {
					finalizeTextSegment(node.activeSegment);
				}
				const cleaned = chunk.replace(/^\\n+/, '');
				if (!cleaned.trim()) return;
				clearTurnPlaceholder(node);
				const details = document.createElement('details');
				details.className = 'thought-block';
				details.open = Boolean(state.expandThinkingByDefault);
				const summary = document.createElement('summary');
				summary.textContent = 'Thinking';
				const contentEl = document.createElement('div');
				contentEl.className = 'thought-content';
				contentEl.textContent = cleaned;
				details.appendChild(summary);
				details.appendChild(contentEl);
				node.timeline.appendChild(details);
				node.activeSegment = { kind: 'thought', el: details, contentEl, text: cleaned };
			}
			scrollToBottom();
		}

		function upsertToolCard(node, toolCall) {
			clearTurnPlaceholder(node);
			if (node.activeSegment && node.activeSegment.kind === 'text') {
				finalizeTextSegment(node.activeSegment);
			}
			const key = toolCall.id || ((toolCall.name || 'tool') + '-' + node.tools.size);
			let entry = node.tools.get(key);
			if (!entry) {
				let toolsList;
				if (node.activeSegment && node.activeSegment.kind === 'tools') {
					toolsList = node.activeSegment.el;
				} else {
					toolsList = document.createElement('div');
					toolsList.className = 'tools-list';
					node.timeline.appendChild(toolsList);
					node.activeSegment = { kind: 'tools', el: toolsList };
				}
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
				toolsList.appendChild(details);
				entry = {
					details,
					nameSpan,
					statusSpan,
					detail,
					name: toolCall.name || 'tool',
					args: null,
					result: undefined,
				};
				node.tools.set(key, entry);
			}
			if (toolCall.name) {
				entry.name = toolCall.name;
			}
			entry.nameSpan.textContent = entry.name || 'tool';
			if (toolCall.status) {
				entry.statusSpan.textContent = toolCall.status;
			}
			if (toolCall.args && Object.keys(toolCall.args).length > 0) {
				entry.args = toolCall.args;
			}
			if (toolCall.result !== undefined) {
				entry.result = toolCall.result;
			}
			const lines = [];
			if (entry.args && Object.keys(entry.args).length > 0) {
				lines.push('Args: ' + JSON.stringify(entry.args, null, 2));
			}
			if (entry.result !== undefined) {
				const formatted = typeof entry.result === 'string'
					? entry.result
					: JSON.stringify(entry.result, null, 2);
				lines.push('Result: ' + formatted.slice(0, 4000));
			}
			entry.detail.textContent = lines.join('\\n\\n') || '(no details)';
			scrollToBottom();
		}

		function renderStatus(msg) {
			const prevHost = state.host;
			const prevProvider = state.currentProviderName;
			state.host = msg.host || state.host;
			state.sessionId = msg.sessionId || '';
			state.sessionTitle = msg.sessionTitle || '';
			state.providerOptions = Array.isArray(msg.providerOptions) ? msg.providerOptions : [];
			state.currentProviderName = msg.currentProviderName || '';
			if ((prevHost && state.host && prevHost !== state.host) || (prevProvider && state.currentProviderName && prevProvider !== state.currentProviderName)) {
				state.sessions = [];
				state.sessionsLoadedOnce = false;
			}
			state.modelOptions = Array.isArray(msg.modelOptions) ? msg.modelOptions : [];
			state.currentModelId = msg.currentModelId || '';
			state.currentModelName = msg.currentModelName || '';
			state.effortOptions = Array.isArray(msg.effortOptions) ? msg.effortOptions : [];
			state.currentEffort = msg.currentEffort || '';
			state.currentEffortName = msg.currentEffortName || '';
			if (typeof msg.expandThinkingByDefault === 'boolean' && state.expandThinkingByDefault !== msg.expandThinkingByDefault) {
				state.expandThinkingByDefault = msg.expandThinkingByDefault;
				for (const el of messagesEl.querySelectorAll('details.thought-block')) {
					el.open = state.expandThinkingByDefault;
				}
			}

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

			if (state.sessionTitle) {
				sessionTitleChip.textContent = state.sessionTitle;
				sessionTitleChip.title = state.sessionTitle;
				sessionTitleChip.classList.add('visible');
			} else {
				sessionTitleChip.textContent = '';
				sessionTitleChip.classList.remove('visible');
			}

			const metaParts = [];
			if (state.currentProviderName) metaParts.push(state.currentProviderName);
			if (state.currentModelName) metaParts.push(state.currentModelName);
			if (state.currentEffortName) metaParts.push(state.currentEffortName);
			if (metaParts.length > 0) {
				metaChip.textContent = metaParts.join(' · ');
				metaChip.title = 'Use /provider, /model, or /effort to change';
				metaChip.classList.add('visible');
			} else {
				metaChip.textContent = '';
				metaChip.classList.remove('visible');
			}

			if (menu.mode === 'commands' || menu.mode === 'provider' || menu.mode === 'model' || menu.mode === 'effort' || menu.mode === 'resume') {
				renderMenu();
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
				case 'sessionList':
					state.sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
					state.sessionsLoading = false;
					state.sessionsLoadedOnce = true;
					if (msg.host) state.host = msg.host;
					if (menu.mode === 'resume') {
						renderMenu();
					}
					break;
				case 'focusInput':
					scheduleFocusPromptInput(true);
					flushPendingScrollOnVisible();
					break;
				case 'resetChat':
					if (renderRafId !== null) {
						cancelAnimationFrame(renderRafId);
						renderRafId = null;
					}
					if (scrollRafId !== null) {
						cancelAnimationFrame(scrollRafId);
						scrollRafId = null;
					}
					pendingScrollOnVisible = false;
					dirtyTextSegments.clear();
					turnNodes.clear();
					messagesEl.textContent = '';
					emptyStateEl.style.display = '';
					messagesEl.appendChild(emptyStateEl);
					setStreaming(false);
					scheduleFocusPromptInput(true);
					break;
				case 'replayUserMessage':
					addUserMessage(msg.text || '');
					break;
				case 'replayEnd':
					finalizeAllPendingTurns();
					scrollToBottom();
					break;
				case 'turnStart':
					addUserMessage(msg.prompt);
					ensureAssistantTurn(msg.turnId);
					setStreaming(true);
					break;
				case 'assistantChunk': {
					const node = ensureAssistantTurn(msg.turnId);
					appendAssistantChunk(node, msg.text || '');
					break;
				}
				case 'thoughtChunk': {
					const node = ensureAssistantTurn(msg.turnId);
					appendThoughtChunk(node, msg.text || '');
					break;
				}
				case 'toolCall': {
					const node = ensureAssistantTurn(msg.turnId, {
						toolCallId: msg.toolCall && msg.toolCall.id ? msg.toolCall.id : '',
					});
					upsertToolCard(node, msg.toolCall);
					break;
				}
				case 'turnEnd':
					setStreaming(false);
					finalizeAllPendingTurns(msg.turnId);
					break;
				case 'systemInfo':
					addSystemInfo(msg.message || '');
					break;
				case 'turnError': {
					setStreaming(false);
					finalizeAllPendingTurns(msg.turnId);
					const node = msg.turnId ? turnNodes.get(msg.turnId) : null;
					if (node && node.wrap === messagesEl.lastElementChild) {
						appendTurnError(node, msg.message || 'Unknown error');
					} else {
						addSystemError(msg.message || 'Unknown error');
					}
					break;
				}
				case 'systemError':
					setStreaming(false);
					addSystemError(msg.message || 'Unknown error');
					break;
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
