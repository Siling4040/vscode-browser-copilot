import type {
	QuotaMeter,
	QuotaPool,
	QuotaStatusResponse,
	RemoteSessionItem,
} from 'remote-agent';

export type { QuotaMeter, QuotaPool, QuotaStatusResponse };

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface PickerOption {
	value: string;
	name: string;
	description?: string;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: string;
}

export interface WebviewPermissionRequest {
	requestId: number;
	tabId: string;
	toolName: string;
	title: string;
	options: AcpPermissionOption[];
}

export interface ToolCallPayload {
	id: string;
	name: string;
	rawName: string;
	status: string;
	args: Record<string, unknown>;
	result?: unknown;
}

export interface SessionListItem extends RemoteSessionItem {
	openInTabId?: string;
	openInTabTitle?: string;
}

export interface TabSummary {
	tabId: string;
	title: string;
	providerName: string;
	modelName: string;
	status: ConnectionStatus;
	isStreaming: boolean;
	pendingPermissionCount: number;
	hasUnread: boolean;
	hasError: boolean;
	isActive: boolean;
}

export interface TabStatusPayload {
	tabId: string;
	status: ConnectionStatus;
	error: string;
	host: string;
	remoteMcpPort: number;
	localMcpPort: number;
	remoteCwd: string;
	sessionId: string;
	sessionTitle: string;
	providerOptions: PickerOption[];
	currentProviderName: string;
	modelOptions: PickerOption[];
	currentModelId: string;
	currentModelName: string;
	effortOptions: PickerOption[];
	currentEffort: string;
	currentEffortName: string;
	expandThinkingByDefault: boolean;
	isStreaming: boolean;
	quota: QuotaStatusResponse | null;
}

export type TabReplayEvent =
	| { type: 'replayUserMessage'; text: string }
	| { type: 'turnStart'; turnId: number; prompt: string }
	| { type: 'assistantChunk'; turnId: number; text: string }
	| { type: 'thoughtChunk'; turnId: number; text: string }
	| { type: 'toolCall'; turnId: number; toolCall: ToolCallPayload }
	| { type: 'turnEnd'; turnId?: number; stopReason: string }
	| { type: 'turnError'; turnId?: number; message: string }
	| { type: 'systemInfo'; message: string }
	| { type: 'systemError'; message: string };

export type ExtensionToWebviewMessage =
	| { type: 'tabsState'; tabs: TabSummary[]; activeTabId: string }
	| { type: 'tabRemoved'; tabId: string }
	| ({ type: 'status' } & TabStatusPayload)
	| { type: 'quotaUpdate'; tabId: string; quota: QuotaStatusResponse | null }
	| {
		type: 'sessionList';
		tabId: string;
		host: string;
		provider: string;
		sessions: SessionListItem[];
		supported?: boolean;
		error?: string;
	}
	| { type: 'focusInput' }
	| { type: 'resetChat'; tabId: string }
	| { type: 'replayUserMessage'; tabId: string; text: string }
	| { type: 'replayEnd'; tabId: string }
	| { type: 'turnStart'; tabId: string; turnId: number; prompt: string }
	| { type: 'assistantChunk'; tabId: string; turnId: number; text: string }
	| { type: 'thoughtChunk'; tabId: string; turnId: number; text: string }
	| { type: 'toolCall'; tabId: string; turnId: number; toolCall: ToolCallPayload }
	| { type: 'turnEnd'; tabId: string; turnId?: number; stopReason: string }
	| { type: 'turnError'; tabId: string; turnId?: number; message: string }
	| { type: 'systemInfo'; tabId: string; message: string }
	| { type: 'systemError'; tabId: string; message: string }
	| { type: 'permissionRequest'; tabId: string; request: WebviewPermissionRequest }
	| { type: 'permissionResolved'; tabId: string; requestId: number }
	| {
		type: 'hydrateTab';
		tabId: string;
		events: TabReplayEvent[];
		pendingPermissions: WebviewPermissionRequest[];
		isStreaming: boolean;
	};

export type WebviewToExtensionMessage =
	| { type: 'ready' }
	| { type: 'createTab'; providerName?: string }
	| { type: 'switchTab'; tabId: string }
	| { type: 'closeTab'; tabId: string }
	| { type: 'sendPrompt'; tabId: string; text: string }
	| { type: 'cancel'; tabId: string }
	| { type: 'clearTab'; tabId: string }
	| { type: 'reconnect'; tabId: string }
	| { type: 'openSettings' }
	| { type: 'openExternal'; url: string }
	| { type: 'setProvider'; tabId: string; providerName: string }
	| { type: 'setModel'; tabId: string; modelId: string }
	| { type: 'setEffort'; tabId: string; effortValue: string }
	| { type: 'listSessions'; tabId: string }
	| { type: 'resumeSession'; tabId: string; sessionId: string; cwd?: string }
	| { type: 'permissionResponse'; tabId: string; requestId: number; optionId: string | null }
	| { type: 'refreshQuota'; tabId: string };
