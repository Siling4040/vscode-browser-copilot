import {
	extractUpdateText,
	flattenSelectOptions,
	RemoteAgentProxy,
	SessionLockedError,
	splitShellWords,
	type ProxyConfigInput,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SelectConfigOption,
	type SessionConfigOption,
	type SessionInfo,
	type SessionNotification,
	type SessionUpdate,
} from 'remote-agent';
import * as vscode from 'vscode';
import { createBrowserMcpServer } from './browserMcpServer';
import type { VscodeSessionLockStore } from './sessionLock';
import type {
	AcpPermissionOption,
	ConnectionStatus,
	ExtensionToWebviewMessage,
	PickerOption,
	QuotaStatusResponse,
	SessionListItem,
	TabReplayEvent,
	TabStatusPayload,
	TabSummary,
	ToolCallPayload,
	WebviewPermissionRequest,
} from './shared/protocol';

export interface AcpBackendEntry {
	name: string;
	command: string;
}

export interface ExtensionSettings {
	remoteHost: string;
	remoteAcpCommands: AcpBackendEntry[];
	remoteCwd: string;
	remoteMcpPort: number;
	sshArgs: string[];
	model: string;
	expandThinkingByDefault: boolean;
}

export const DEFAULT_ACP_BACKEND: AcpBackendEntry = {
	name: 'agy',
	command: 'agy acp --dangerously-skip-permissions',
};

export interface ProviderSelection {
	modelId?: string;
	effort?: string;
	effortByModel?: Record<string, string>;
}

export function normalizeAcpCommands(raw: unknown): AcpBackendEntry[] {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return [];
	}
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

function extractSshRemoteHost(authority: string): string | null {
	const prefix = 'ssh-remote+';
	if (!authority.toLowerCase().startsWith(prefix)) {
		return null;
	}
	const raw = authority.slice(prefix.length).trim();
	if (!raw) {
		return null;
	}
	if (/^[0-9a-f]+$/i.test(raw) && raw.length % 2 === 0) {
		try {
			const decoded = Buffer.from(raw, 'hex').toString('utf8');
			const parsed = JSON.parse(decoded) as { hostName?: unknown };
			if (typeof parsed.hostName === 'string' && parsed.hostName.trim()) {
				return parsed.hostName.trim();
			}
		} catch {
			// Treat non-JSON hex strings as a literal host name.
		}
	}
	return raw;
}

export function readExtensionSettings(): ExtensionSettings {
	const cfg = vscode.workspace.getConfiguration('browserCopilot');
	const remoteHost = cfg.get<string>('remoteHost', 'nas').trim() || 'nas';

	const acpCommandsInspect = cfg.inspect<Record<string, string>>('remoteAcpCommands');
	const configuredAcpCommands =
		acpCommandsInspect?.workspaceFolderValue
		?? acpCommandsInspect?.workspaceValue
		?? acpCommandsInspect?.globalValue;

	let remoteAcpCommands = configuredAcpCommands !== undefined
		? normalizeAcpCommands(configuredAcpCommands)
		: [];

	if (remoteAcpCommands.length === 0) {
		remoteAcpCommands = [DEFAULT_ACP_BACKEND];
	}

	let remoteCwd = cfg.get<string>('remoteCwd', '').trim();
	const remoteMcpPort = cfg.get<number>('remoteMcpPort', 0) || 0;
	const sshArgs = cfg.get<string[]>('sshArgs', []);
	const model = cfg.get<string>('model', '').trim();
	const expandThinkingByDefault = cfg.get<boolean>('expandThinkingByDefault', true);

	if (!remoteCwd) {
		const ws = vscode.workspace.workspaceFolders?.[0];
		if (ws && ws.uri.scheme === 'vscode-remote') {
			const sshHost = extractSshRemoteHost(ws.uri.authority);
			if (sshHost && sshHost.toLowerCase() === remoteHost.toLowerCase()) {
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
		expandThinkingByDefault,
	};
}

function findModelConfigOption(configOptions: SessionConfigOption[]): SelectConfigOption | undefined {
	return configOptions.find(
		(opt): opt is SelectConfigOption =>
			opt.type === 'select' && (opt.id === 'model' || opt.category === 'model'),
	);
}

function findEffortConfigOption(configOptions: SessionConfigOption[]): SelectConfigOption | undefined {
	return configOptions.find(
		(opt): opt is SelectConfigOption =>
			opt.type === 'select'
			&& (opt.id === 'thought_level'
				|| opt.category === 'thought_level'
				|| opt.id === 'effort'
				|| opt.id === 'reasoning_effort'),
	);
}

function deriveTabFallbackTitle(text: string): string {
	const singleLine = text.replace(/\s+/g, ' ').trim();
	if (!singleLine) {
		return '';
	}
	return singleLine.length > 48 ? `${singleLine.slice(0, 47)}…` : singleLine;
}

export interface ChatSessionTabHost {
	readonly log: (line: string) => void;
	readonly sessionLocks: VscodeSessionLockStore;
	post(msg: ExtensionToWebviewMessage): void;
	isTabActive(tabId: string): boolean;
	onTabMetaChanged(tabId: string): void;
	allocatePermissionRequestId(): number;
	resolveRemoteMcpPort(tabId: string, configuredPort: number): { port: number; fallbackUsed: boolean };
	findTabBySessionId(sessionId: string): ChatSessionTab | undefined;
	switchToTab(tabId: string): void;
	getProviderSelection(providerName: string): ProviderSelection | undefined;
	onDefaultProviderChanged(providerName: string): void;
	onDefaultModelChanged(providerName: string, modelId: string): void;
	onDefaultEffortChanged(providerName: string, modelId: string, effortValue: string): void;
	onBackgroundPermissionRequest(tab: ChatSessionTab, req: WebviewPermissionRequest): void;
	fetchQuota(
		cacheKey: string,
		fetcher: () => Promise<QuotaStatusResponse | null>,
		options?: { force?: boolean; sourceTabId?: string },
	): Promise<QuotaStatusResponse | null>;
	updateQuotaCache(cacheKey: string, quota: QuotaStatusResponse | null, sourceTabId?: string): void;
}

interface PendingPermissionEntry {
	req: WebviewPermissionRequest;
	resolve: (result: RequestPermissionResponse) => void;
}

const MAX_TRANSCRIPT_EVENTS = 2000;

export class ChatSessionTab {
	public readonly tabId: string;
	public readonly createdAt: number;

	private proxy: RemoteAgentProxy | undefined;
	private connectingPromise: Promise<SessionInfo> | undefined;
	private readonly pendingPermissions = new Map<number, PendingPermissionEntry>();
	private readonly toolCallMeta = new Map<string, { name: string; title: string }>();
	private transcript: TabReplayEvent[] = [];

	private status: ConnectionStatus = 'disconnected';
	private statusError = '';
	private isStreaming = false;
	private sessionTitle = '';
	private fallbackTitle = '';
	private activeAssistantTurnId = 0;
	private selectedProviderName = '';
	private connectedProviderCommand = '';
	private claimedFixedRemoteMcpPort = 0;

	private hasUnread = false;
	private hasError = false;
	private disposed = false;
	private quota: QuotaStatusResponse | null = null;
	private quotaGeneration = 0;

	constructor(
		tabId: string,
		initialProviderName: string,
		private readonly host: ChatSessionTabHost,
	) {
		this.tabId = tabId;
		this.createdAt = Date.now();
		this.selectedProviderName = initialProviderName.trim();
	}

	public get currentSessionId(): string | null {
		return this.proxy?.sessionId ?? null;
	}

	public get streaming(): boolean {
		return this.isStreaming;
	}

	public get connectionStatus(): ConnectionStatus {
		return this.status;
	}

	public get fixedRemoteMcpPort(): number {
		return this.claimedFixedRemoteMcpPort;
	}

	public get displayTitle(): string {
		const raw = this.sessionTitle || this.proxy?.sessionInfo?.title || this.fallbackTitle;
		return raw?.trim() || 'New Chat';
	}

	public markRead(): void {
		if (this.hasUnread) {
			this.hasUnread = false;
			this.host.onTabMetaChanged(this.tabId);
		}
	}

	public getSummary(isActive: boolean): TabSummary {
		const settings = readExtensionSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
		const model = this.getModelOptions();
		return {
			tabId: this.tabId,
			title: this.displayTitle,
			providerName: activeProvider.name,
			modelName: model.currentName,
			status: this.status,
			isStreaming: this.isStreaming,
			pendingPermissionCount: this.pendingPermissions.size,
			hasUnread: isActive ? false : this.hasUnread,
			hasError: this.hasError || this.status === 'error',
			isActive,
		};
	}

	public getStatusPayload(): TabStatusPayload {
		const settings = readExtensionSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
		const providerOptions: PickerOption[] = settings.remoteAcpCommands.map((b) => ({
			value: b.name,
			name: b.name,
			description: b.command,
		}));
		const info = this.proxy?.sessionInfo;
		const model = this.getModelOptions();
		const effort = this.getEffortOptions();

		return {
			tabId: this.tabId,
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
			expandThinkingByDefault: settings.expandThinkingByDefault,
			isStreaming: this.isStreaming,
			quota: this.quota,
		};
	}

	public pushStatus(): void {
		if (this.disposed) {
			return;
		}
		this.host.post({ type: 'status', ...this.getStatusPayload() });
	}

	public hydrateToWebview(): void {
		if (this.disposed) {
			return;
		}
		this.pushStatus();
		this.host.post({
			type: 'hydrateTab',
			tabId: this.tabId,
			events: this.transcript,
			pendingPermissions: Array.from(this.pendingPermissions.values()).map((entry) => entry.req),
			isStreaming: this.isStreaming,
		});
	}

	public startConnectIfDisconnected(): void {
		if (this.disposed || this.status !== 'disconnected') {
			return;
		}
		void this.ensureConnected().catch(() => {});
	}

	public async clearChat(): Promise<void> {
		if (this.disposed) {
			return;
		}
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		this.toolCallMeta.clear();
		this.transcript = [];
		this.sessionTitle = '';
		this.fallbackTitle = '';
		this.hasUnread = false;
		this.hasError = false;
		this.host.post({ type: 'resetChat', tabId: this.tabId });
		this.host.onTabMetaChanged(this.tabId);

		try {
			this.status = 'connecting';
			this.statusError = '';
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);

			if (this.proxy?.isStarted) {
				const settings = readExtensionSettings();
				const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
				const preferredModel = this.resolvePreferredModel(activeProvider.name, settings.model);
				await this.proxy.openSessionWithInfo({ cwd: settings.remoteCwd, preferredModel });
				if (this.disposed) {
					return;
				}
				await this.applySavedEffort(this.proxy, activeProvider.name);
			} else {
				await this.ensureConnected();
			}
			if (this.disposed) {
				return;
			}
			this.status = 'connected';
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
		} catch (err) {
			if (this.disposed) {
				return;
			}
			this.status = 'error';
			this.statusError = err instanceof Error ? err.message : String(err);
			this.hasError = true;
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
		}
	}

	public async reconnect(): Promise<void> {
		if (this.disposed) {
			return;
		}
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		this.toolCallMeta.clear();
		await this.closeProxy();
		this.sessionTitle = '';
		this.hasError = false;
		this.host.onTabMetaChanged(this.tabId);
		await this.ensureConnected();
	}

	public async cancelTurn(): Promise<void> {
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
		}
	}

	public resolvePermission(requestId: number, optionId: string | null): boolean {
		const entry = this.pendingPermissions.get(requestId);
		if (!entry) {
			return false;
		}
		this.pendingPermissions.delete(requestId);
		entry.resolve({
			outcome: optionId
				? { outcome: 'selected', optionId }
				: { outcome: 'cancelled' },
		});
		this.host.post({ type: 'permissionResolved', tabId: this.tabId, requestId });
		this.host.onTabMetaChanged(this.tabId);
		return true;
	}

	public async runPrompt(text: string): Promise<void> {
		if (this.disposed || this.isStreaming) {
			return;
		}
		const turnId = ++this.activeAssistantTurnId;
		this.isStreaming = true;
		this.hasError = false;
		if (!this.sessionTitle && !this.fallbackTitle) {
			this.fallbackTitle = deriveTabFallbackTitle(text);
		}
		this.emitAndRecord({ type: 'turnStart', turnId, prompt: text });
		this.pushStatus();
		this.host.onTabMetaChanged(this.tabId);

		try {
			await this.ensureConnected();
			if (this.disposed) {
				return;
			}
			const result = await this.proxy!.sendMessage(text);
			if (this.disposed) {
				return;
			}
			const stopReason = result.stopReason || 'end_turn';
			this.isStreaming = false;
			if (!this.host.isTabActive(this.tabId)) {
				this.hasUnread = true;
			}
			this.emitAndRecord({ type: 'turnEnd', turnId, stopReason });
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			if (this.proxy?.isStarted && this.proxy.supportsQuota) {
				void this.refreshQuota(true);
			}
		} catch (err) {
			if (this.disposed) {
				return;
			}
			this.isStreaming = false;
			this.hasError = true;
			if (!this.host.isTabActive(this.tabId)) {
				this.hasUnread = true;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.emitAndRecord({ type: 'turnError', turnId, message });
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			if (this.proxy?.isStarted && this.proxy.supportsQuota) {
				void this.refreshQuota(true);
			}
		}
	}

	public async handleSetProvider(providerName: string): Promise<void> {
		if (this.disposed) {
			return;
		}
		const settings = readExtensionSettings();
		const target = settings.remoteAcpCommands.find((b) => b.name === providerName);
		if (!target) {
			this.emitAndRecord({
				type: 'systemError',
				message: `Unknown provider "${providerName}". Check browserCopilot.remoteAcpCommands in Settings.`,
			});
			return;
		}

		const current = this.resolveActiveProvider(settings.remoteAcpCommands);
		if (current.name === target.name && this.proxy?.isStarted) {
			this.emitAndRecord({ type: 'systemInfo', message: `Already using provider ${target.name}.` });
			return;
		}

		this.selectedProviderName = target.name;
		this.host.onDefaultProviderChanged(target.name);

		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		this.toolCallMeta.clear();
		this.transcript = [];
		this.sessionTitle = '';
		this.fallbackTitle = '';
		this.hasError = false;
		this.host.post({ type: 'resetChat', tabId: this.tabId });
		this.host.onTabMetaChanged(this.tabId);

		try {
			await this.closeProxy();
			await this.ensureConnected();
			if (this.disposed) {
				return;
			}
			this.emitAndRecord({ type: 'systemInfo', message: `Provider switched to ${target.name}` });
		} catch (err) {
			if (this.disposed) {
				return;
			}
			this.emitAndRecord({
				type: 'systemError',
				message: `Failed to switch provider to ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	public async handleSetModel(modelId: string): Promise<void> {
		if (this.disposed) {
			return;
		}
		try {
			await this.ensureConnected();
			await this.proxy!.setModel(modelId);
			const settings = readExtensionSettings();
			const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
			const resolvedModelId = this.getModelOptions().currentValue || modelId;
			this.host.onDefaultModelChanged(activeProvider.name, resolvedModelId);
			await this.applySavedEffort(this.proxy!, activeProvider.name);
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			const label = this.getModelDisplayName(resolvedModelId);
			this.emitAndRecord({ type: 'systemInfo', message: `Model switched to ${label}` });
		} catch (err) {
			this.emitAndRecord({
				type: 'systemError',
				message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	public async handleSetEffort(effortValue: string): Promise<void> {
		if (this.disposed) {
			return;
		}
		try {
			await this.ensureConnected();
			const effortOpt = findEffortConfigOption(this.proxy!.sessionInfo?.configOptions ?? []);
			if (!effortOpt) {
				throw new Error('Current model does not expose a configurable effort / thinking level.');
			}
			await this.proxy!.setConfigOption(effortOpt.id, effortValue);
			const settings = readExtensionSettings();
			const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
			const currentModelId = this.getModelOptions().currentValue;
			this.host.onDefaultEffortChanged(activeProvider.name, currentModelId, effortValue);
			this.pushStatus();
			const label = this.getEffortDisplayName(effortValue);
			this.emitAndRecord({ type: 'systemInfo', message: `Effort set to ${label}` });
		} catch (err) {
			this.emitAndRecord({
				type: 'systemError',
				message: `Failed to set effort: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	public async pushSessionList(): Promise<void> {
		if (this.disposed) {
			return;
		}
		const settings = readExtensionSettings();
		const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);

		try {
			await this.ensureConnected();
			if (this.disposed || !this.proxy) {
				return;
			}

			const host = this.proxy.sessionInfo?.remoteHost || settings.remoteHost;
			if (!this.proxy.supportsListSessions) {
				this.host.post({
					type: 'sessionList',
					tabId: this.tabId,
					host,
					provider: activeProvider.name,
					sessions: [],
					supported: false,
				});
				return;
			}

			const remoteSessions = await this.proxy.listSessions();
			if (this.disposed) {
				return;
			}

			const currentSessionId = this.proxy.sessionId;
			const sessions: SessionListItem[] = remoteSessions.map((r) => {
				const isCurrent = Boolean(currentSessionId && r.sessionId === currentSessionId);
				if (isCurrent) {
					return {
						...r,
						isCurrent: true,
						locked: false,
					};
				}

				const otherTab = this.host.findTabBySessionId(r.sessionId);
				if (otherTab && otherTab.tabId !== this.tabId) {
					return {
						...r,
						isCurrent: false,
						locked: false,
						openInTabId: otherTab.tabId,
						openInTabTitle: otherTab.displayTitle,
					};
				}

				const owner = this.host.sessionLocks.getLockOwner(r.sessionId);
				if (owner.kind === 'sameWindow' && owner.tabId !== this.tabId) {
					return {
						...r,
						isCurrent: false,
						locked: true,
					};
				}

				return {
					...r,
					isCurrent: false,
					locked: owner.kind === 'otherWindow',
				};
			});

			this.host.post({
				type: 'sessionList',
				tabId: this.tabId,
				host,
				provider: activeProvider.name,
				sessions,
				supported: true,
			});
		} catch (err) {
			if (this.disposed) {
				return;
			}
			this.host.post({
				type: 'sessionList',
				tabId: this.tabId,
				host: settings.remoteHost,
				provider: activeProvider.name,
				sessions: [],
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	public async handleResumeSession(sessionId: string, cwd?: string): Promise<void> {
		if (this.disposed) {
			return;
		}
		const trimmed = sessionId.trim();
		if (!trimmed) {
			return;
		}

		if (this.proxy?.sessionId === trimmed) {
			this.emitAndRecord({ type: 'systemInfo', message: 'Already viewing this session.' });
			return;
		}

		// If another tab in this same VS Code window already has this session open, switch to it cleanly.
		const existingTab = this.host.findTabBySessionId(trimmed);
		if (existingTab && existingTab.tabId !== this.tabId) {
			this.host.switchToTab(existingTab.tabId);
			return;
		}

		const owner = this.host.sessionLocks.getLockOwner(trimmed);
		if (owner.kind === 'otherWindow') {
			this.emitAndRecord({
				type: 'systemError',
				message: 'Cannot resume session: it is currently open in another VS Code window.',
			});
			await this.pushSessionList();
			return;
		}
		if (owner.kind === 'sameWindow' && owner.tabId !== this.tabId) {
			this.emitAndRecord({
				type: 'systemError',
				message: 'Cannot resume session: it is currently open in another tab.',
			});
			await this.pushSessionList();
			return;
		}

		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();

		try {
			await this.ensureConnected();
			const { session: info, history } = await this.proxy!.resumeSession(trimmed, { cwd });

			if (this.disposed) {
				return;
			}

			this.sessionTitle = info.title || '';
			this.fallbackTitle = '';
			this.hasError = false;
			this.toolCallMeta.clear();
			this.transcript = [];
			this.host.post({ type: 'resetChat', tabId: this.tabId });
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);

			const replayedCount = this.applyPulledHistory(history);
			const label = info.title || `${info.sessionId.slice(0, 8)}…`;
			this.emitAndRecord({
				type: 'systemInfo',
				message: replayedCount > 0
					? `Resumed session: ${label}`
					: `Resumed session: ${label} (no prior messages replayed)`,
			});
		} catch (err) {
			if (this.disposed) {
				return;
			}
			if (err instanceof SessionLockedError) {
				this.emitAndRecord({
					type: 'systemError',
					message: 'Cannot resume session: it is currently open in another tab or VS Code window.',
				});
				await this.pushSessionList();
				return;
			}
			this.emitAndRecord({
				type: 'systemError',
				message: `Failed to resume session: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	public onConfigurationChanged(e: vscode.ConfigurationChangeEvent, hasView: boolean): void {
		if (this.disposed) {
			return;
		}
		this.pushStatus();
		const transportChanged =
			e.affectsConfiguration('browserCopilot.remoteHost')
			|| e.affectsConfiguration('browserCopilot.remoteMcpPort')
			|| e.affectsConfiguration('browserCopilot.sshArgs');
		const commandsChanged = e.affectsConfiguration('browserCopilot.remoteAcpCommands');

		let providerCommandChanged = false;
		if (commandsChanged) {
			const settings = readExtensionSettings();
			const active = this.resolveActiveProvider(settings.remoteAcpCommands);
			if (this.selectedProviderName && active.name !== this.selectedProviderName) {
				this.selectedProviderName = active.name;
			}
			providerCommandChanged = Boolean(
				this.connectedProviderCommand && active.command !== this.connectedProviderCommand,
			);
			this.host.onTabMetaChanged(this.tabId);
		}

		if (hasView && (transportChanged || providerCommandChanged)) {
			if (this.isStreaming) {
				this.emitAndRecord({
					type: 'systemInfo',
					message: 'Connection settings changed. Current turn will continue; use Reconnect when ready.',
				});
			} else if (this.status === 'connected' || this.status === 'error') {
				void this.reconnect().catch(() => {});
			}
		}
	}

	public async refreshQuota(force = false): Promise<void> {
		if (this.disposed) {
			return;
		}
		const proxy = this.proxy;
		if (!proxy || !proxy.isStarted || !proxy.supportsQuota) {
			this.setQuota(null);
			return;
		}

		const gen = this.quotaGeneration;
		const cacheKey = this.getQuotaCacheKey();

		try {
			const nextQuota = await this.host.fetchQuota(
				cacheKey,
				() => proxy.getQuotaStatus(),
				{ force, sourceTabId: this.tabId },
			);
			if (this.disposed || this.proxy !== proxy || this.quotaGeneration !== gen) {
				return;
			}
			this.setQuota(nextQuota);
		} catch (err) {
			this.tabLog(`Quota fetch failed: ${err instanceof Error ? err.message : String(err)}`);
			if (force && !this.disposed && this.proxy === proxy && this.quotaGeneration === gen) {
				// Re-emit cached quota so the webview clears its refresh loading state
				this.host.post({ type: 'quotaUpdate', tabId: this.tabId, quota: this.quota });
			}
		}
	}

	public syncSharedQuota(cacheKey: string, quota: QuotaStatusResponse | null): void {
		if (this.disposed || !this.proxy?.isStarted || !this.proxy.supportsQuota) {
			return;
		}
		if (this.getQuotaCacheKey() !== cacheKey) {
			return;
		}
		this.setQuota(quota);
	}

	public async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		if (this.isStreaming && this.proxy) {
			await this.proxy.cancelTurn().catch(() => {});
			this.isStreaming = false;
		}
		this.cancelPendingPermissions();
		await this.closeProxy();
	}

	private async closeProxy(): Promise<void> {
		this.toolCallMeta.clear();
		this.claimedFixedRemoteMcpPort = 0;
		this.quotaGeneration += 1;
		if (this.quota !== null) {
			this.quota = null;
			if (!this.disposed) {
				this.host.post({ type: 'quotaUpdate', tabId: this.tabId, quota: null });
			}
		}
		const prev = this.proxy;
		this.proxy = undefined;
		if (prev) {
			await prev.close().catch(() => {});
		}
	}

	private cancelPendingPermissions(): void {
		if (this.pendingPermissions.size === 0) {
			return;
		}
		for (const [requestId, entry] of this.pendingPermissions) {
			entry.resolve({ outcome: { outcome: 'cancelled' } });
			if (!this.disposed) {
				this.host.post({ type: 'permissionResolved', tabId: this.tabId, requestId });
			}
		}
		this.pendingPermissions.clear();
		if (!this.disposed) {
			this.host.onTabMetaChanged(this.tabId);
		}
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
		this.hasError = false;
		this.pushStatus();
		this.host.onTabMetaChanged(this.tabId);

		try {
			await this.closeProxy();
			const settings = readExtensionSettings();
			const activeProvider = this.resolveActiveProvider(settings.remoteAcpCommands);
			this.connectedProviderCommand = activeProvider.command;
			const portAllocation = this.host.resolveRemoteMcpPort(this.tabId, settings.remoteMcpPort);
			this.claimedFixedRemoteMcpPort = portAllocation.port > 0 ? portAllocation.port : 0;
			const proxyConfig = this.buildProxyConfig(settings, portAllocation.port);

			if (portAllocation.fallbackUsed) {
				this.tabLog(
					`Configured remoteMcpPort ${settings.remoteMcpPort} is already in use by another tab; using auto-allocated remote port (0) for this tab.`,
				);
			}

			const proxy = new RemoteAgentProxy(proxyConfig, {
				log: (line) => this.tabLog(line),
				updateCallback: (params) => {
					this.handleAcpUpdate(params);
				},
				permissionCallback: (params) => this.handlePermissionRequest(params),
				quotaUpdateCallback: (quota) => {
					if (this.proxy !== proxy || this.disposed) {
						return;
					}
					const cacheKey = this.getQuotaCacheKey();
					this.host.updateQuotaCache(cacheKey, quota, this.tabId);
					this.setQuota(quota);
				},
				onDisconnect: (reason) => {
					if (this.proxy !== proxy || this.disposed) {
						return;
					}
					this.claimedFixedRemoteMcpPort = 0;
					this.quotaGeneration += 1;
					this.quota = null;
					this.cancelPendingPermissions();
					const wasStreaming = this.isStreaming;
					this.isStreaming = false;
					this.status = 'disconnected';
					this.statusError = reason;
					this.hasError = true;
					if (wasStreaming && !this.host.isTabActive(this.tabId)) {
						this.hasUnread = true;
					}
					this.pushStatus();
					this.host.onTabMetaChanged(this.tabId);
					if (wasStreaming) {
						this.emitAndRecord({ type: 'turnEnd', stopReason: 'disconnected' });
					}
				},
			});

			proxy.registerSessionLock(
				this.host.sessionLocks.toCallbacks(this.tabId),
			);

			proxy.registerInMemoryServer(
				'vscode-browser',
				createBrowserMcpServer((line) => this.tabLog(line)),
			);

			this.proxy = proxy;
			await proxy.start();
			const preferredModel = this.resolvePreferredModel(activeProvider.name, settings.model);
			const info = await proxy.openSessionWithInfo({
				cwd: settings.remoteCwd,
				preferredModel,
			});

			if (this.disposed) {
				await proxy.close().catch(() => {});
				throw new Error('Tab closed while connecting');
			}

			await this.applySavedEffort(proxy, activeProvider.name);

			if (this.disposed) {
				await proxy.close().catch(() => {});
				throw new Error('Tab closed while connecting');
			}

			const currentInfo = proxy.sessionInfo ?? info;
			this.sessionTitle = currentInfo.title || '';
			this.status = 'connected';
			this.statusError = '';
			this.hasError = false;
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			if (proxy.supportsQuota) {
				void this.refreshQuota(false);
			} else {
				this.setQuota(null);
			}
			return currentInfo;
		} catch (err) {
			await this.closeProxy();
			if (!this.disposed) {
				this.status = 'error';
				this.statusError = err instanceof Error ? err.message : String(err);
				this.hasError = true;
				this.pushStatus();
				this.host.onTabMetaChanged(this.tabId);
			}
			throw err;
		}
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

	private resolvePreferredModel(providerName: string, settingsModel: string): string {
		const saved = this.host.getProviderSelection(providerName)?.modelId?.trim();
		return saved || settingsModel;
	}

	private resolveSavedEffort(providerName: string, modelId: string): string | undefined {
		const saved = this.host.getProviderSelection(providerName);
		if (!saved) {
			return undefined;
		}
		if (
			modelId
			&& saved.effortByModel
			&& Object.prototype.hasOwnProperty.call(saved.effortByModel, modelId)
		) {
			return saved.effortByModel[modelId];
		}
		return saved.effort;
	}

	private async applySavedEffort(proxy: RemoteAgentProxy, providerName: string): Promise<void> {
		const configOptions = proxy.sessionInfo?.configOptions ?? [];
		const modelId = findModelConfigOption(configOptions)?.currentValue ?? '';
		const savedEffort = this.resolveSavedEffort(providerName, modelId);
		if (savedEffort === undefined) {
			return;
		}
		const effortOpt = findEffortConfigOption(configOptions);
		if (!effortOpt || effortOpt.currentValue === savedEffort) {
			return;
		}
		const choices = flattenSelectOptions(effortOpt.options);
		if (!choices.some((o) => o.value === savedEffort)) {
			return;
		}
		try {
			await proxy.setConfigOption(effortOpt.id, savedEffort);
		} catch (err) {
			this.tabLog(
				`Could not restore saved effort "${savedEffort}": ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	private buildProxyConfig(settings: ExtensionSettings, remoteMcpPort: number): ProxyConfigInput {
		const activeBackend = this.resolveActiveProvider(settings.remoteAcpCommands);
		const preferredModel = this.resolvePreferredModel(activeBackend.name, settings.model);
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
				model: preferredModel || undefined,
				initTimeoutMs: 30_000,
				turnTimeoutMs: 300_000,
			},
			tunnel: {
				localHost: '127.0.0.1',
				localPort: 0,
				remoteHost: '127.0.0.1',
				remotePort: remoteMcpPort,
				startupTimeoutMs: 20_000,
			},
			proxy: {
				aggregate: false,
			},
		};
	}

	private handlePermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		if (this.disposed) {
			return Promise.resolve({ outcome: { outcome: 'cancelled' } });
		}

		const options: AcpPermissionOption[] = params.options.map((o) => ({
			optionId: o.optionId,
			name: o.name,
			kind: o.kind,
		}));

		const requestId = this.host.allocatePermissionRequestId();
		const cached = this.toolCallMeta.get(params.toolCall.toolCallId);
		const resolvedName = params.toolCall.name || cached?.name || 'tool';
		const resolvedTitle =
			params.toolCall.title
			|| params.toolCall.name
			|| cached?.title
			|| cached?.name
			|| 'Permission requested';

		const req: WebviewPermissionRequest = {
			requestId,
			tabId: this.tabId,
			toolName: resolvedName,
			title: resolvedTitle,
			options,
		};

		return new Promise<RequestPermissionResponse>((resolve) => {
			this.pendingPermissions.set(requestId, { req, resolve });
			if (!this.host.isTabActive(this.tabId)) {
				this.hasUnread = true;
			}
			this.host.post({ type: 'permissionRequest', tabId: this.tabId, request: req });
			this.host.onTabMetaChanged(this.tabId);
			this.host.onBackgroundPermissionRequest(this, req);
		});
	}

	private applyPulledHistory(notifications: SessionNotification[]): number {
		let count = 0;
		let pendingUserText = '';
		let inAssistantTurn = false;

		const flushPendingUser = () => {
			if (pendingUserText) {
				this.emitAndRecord({ type: 'replayUserMessage', text: pendingUserText });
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

		for (const { update } of notifications) {
			if (update.sessionUpdate === 'user_message_chunk') {
				if (inAssistantTurn) {
					inAssistantTurn = false;
				}
				const text = extractUpdateText(update);
				if (text) {
					pendingUserText += text;
				}
				continue;
			}

			if (update.sessionUpdate === 'agent_message_chunk') {
				const text = extractUpdateText(update);
				if (text) {
					ensureAssistantTurnForReplay();
					this.emitAndRecord({
						type: 'assistantChunk',
						turnId: this.activeAssistantTurnId,
						text,
					});
				}
				continue;
			}

			if (update.sessionUpdate === 'agent_thought_chunk') {
				const text = extractUpdateText(update);
				if (text) {
					ensureAssistantTurnForReplay();
					this.emitAndRecord({
						type: 'thoughtChunk',
						turnId: this.activeAssistantTurnId,
						text,
					});
				}
				continue;
			}

			if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
				ensureAssistantTurnForReplay();
				this.emitToolCallUpdate(update);
			}
		}

		flushPendingUser();
		if (count > 0) {
			this.host.post({ type: 'replayEnd', tabId: this.tabId });
		}
		return count;
	}

	private handleAcpUpdate(notification: SessionNotification): void {
		if (this.disposed) {
			return;
		}
		const { update } = notification;

		if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
			this.sessionTitle = update.title;
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			return;
		}

		if (update.sessionUpdate === 'config_option_update') {
			this.pushStatus();
			this.host.onTabMetaChanged(this.tabId);
			return;
		}

		if (update.sessionUpdate === 'agent_message_chunk') {
			const text = extractUpdateText(update);
			if (text) {
				this.emitAndRecord({
					type: 'assistantChunk',
					turnId: this.activeAssistantTurnId,
					text,
				});
			}
			return;
		}

		if (update.sessionUpdate === 'agent_thought_chunk') {
			const text = extractUpdateText(update);
			if (text) {
				this.emitAndRecord({
					type: 'thoughtChunk',
					turnId: this.activeAssistantTurnId,
					text,
				});
			}
			return;
		}

		if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
			this.emitToolCallUpdate(update);
		}
	}

	private emitToolCallUpdate(
		update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
	): void {
		const toolCallId = update.toolCallId;
		const rawName = update.name ?? update.title ?? '';
		const args =
			update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
				? (update.rawInput as Record<string, unknown>)
				: {};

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

		const status = update.status ?? (update.sessionUpdate === 'tool_call' ? 'in_progress' : 'completed');

		const toolCall: ToolCallPayload = {
			id: toolCallId,
			name: displayName,
			rawName,
			status,
			args,
			result: update.rawOutput ?? update.content,
		};

		this.emitAndRecord({
			type: 'toolCall',
			turnId: this.activeAssistantTurnId,
			toolCall,
		});
	}

	private emitAndRecord(event: TabReplayEvent): void {
		this.recordTranscriptEvent(event);
		this.host.post({ ...event, tabId: this.tabId } as ExtensionToWebviewMessage);
	}

	private recordTranscriptEvent(event: TabReplayEvent): void {
		const last = this.transcript[this.transcript.length - 1];
		if (
			event.type === 'assistantChunk'
			&& last?.type === 'assistantChunk'
			&& last.turnId === event.turnId
		) {
			last.text += event.text;
			return;
		}
		if (
			event.type === 'thoughtChunk'
			&& last?.type === 'thoughtChunk'
			&& last.turnId === event.turnId
		) {
			last.text += event.text;
			return;
		}
		if (event.type === 'toolCall' && event.toolCall.id) {
			for (let i = this.transcript.length - 1; i >= 0; i--) {
				const prev = this.transcript[i];
				if (prev.type === 'toolCall' && prev.turnId === event.turnId && prev.toolCall.id === event.toolCall.id) {
					prev.toolCall = {
						...prev.toolCall,
						name: event.toolCall.name || prev.toolCall.name,
						rawName: event.toolCall.rawName || prev.toolCall.rawName,
						status: event.toolCall.status || prev.toolCall.status,
						args: Object.keys(event.toolCall.args).length > 0 ? event.toolCall.args : prev.toolCall.args,
						result: event.toolCall.result !== undefined ? event.toolCall.result : prev.toolCall.result,
					};
					return;
				}
			}
		}

		this.transcript.push(event);
		if (this.transcript.length > MAX_TRANSCRIPT_EVENTS) {
			this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT_EVENTS);
		}
	}

	private toPickerOptions(config: SelectConfigOption | undefined): {
		options: PickerOption[];
		currentValue: string;
		currentName: string;
	} {
		if (!config) {
			return { options: [], currentValue: '', currentName: '' };
		}
		const choices = flattenSelectOptions(config.options);
		const currentValue = config.currentValue;
		const found = choices.find((o) => o.value === currentValue);
		return {
			options: choices.map((o) => {
				const descParts = [o.groupName || o.group, o.description].filter(Boolean);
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

	private getModelOptions(): { options: PickerOption[]; currentValue: string; currentName: string } {
		const configOptions = this.proxy?.sessionInfo?.configOptions;
		return this.toPickerOptions(configOptions ? findModelConfigOption(configOptions) : undefined);
	}

	private getEffortOptions(): { options: PickerOption[]; currentValue: string; currentName: string } {
		const configOptions = this.proxy?.sessionInfo?.configOptions;
		return this.toPickerOptions(configOptions ? findEffortConfigOption(configOptions) : undefined);
	}

	private getModelDisplayName(modelId: string): string {
		const { options } = this.getModelOptions();
		return options.find((o) => o.value === modelId)?.name || modelId;
	}

	private getEffortDisplayName(effortValue: string): string {
		const { options } = this.getEffortOptions();
		return options.find((o) => o.value === effortValue)?.name || effortValue || 'Default';
	}

	private setQuota(next: QuotaStatusResponse | null): void {
		this.quota = next;
		if (!this.disposed) {
			this.host.post({ type: 'quotaUpdate', tabId: this.tabId, quota: next });
		}
	}

	private getQuotaCacheKey(): string {
		const settings = readExtensionSettings();
		const host = this.proxy?.sessionInfo?.remoteHost?.trim() || settings.remoteHost;
		const provider = this.resolveActiveProvider(settings.remoteAcpCommands).name;
		return `${host}\0${provider}`;
	}

	private tabLog(line: string): void {
		this.host.log(`[${this.tabId}] ${line}`);
	}
}
