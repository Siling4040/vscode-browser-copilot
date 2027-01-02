import './panel.css';
import { QuotaIndicatorController } from './quota';
import {
	initRendererThemeObserver,
	installMarkdownInteractions,
	renderMarkdown,
	scheduleMermaidRender,
} from './renderer';
import type {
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
	WebviewToExtensionMessage,
} from '../shared/protocol';

declare function acquireVsCodeApi(): {
	postMessage(message: WebviewToExtensionMessage): void;
	getState(): unknown;
	setState(state: unknown): void;
};

interface TextSegment {
	kind: 'text';
	el: HTMLElement;
	text: string;
	renderedStreaming: boolean;
	finalized: boolean;
}

interface ThoughtSegment {
	kind: 'thought';
	el: HTMLDetailsElement;
	contentEl: HTMLElement;
	text: string;
}

interface ToolsSegment {
	kind: 'tools';
	el: HTMLElement;
}

type TurnSegment = TextSegment | ThoughtSegment | ToolsSegment;

interface ToolCardEntry {
	details: HTMLDetailsElement;
	nameSpan: HTMLElement;
	statusSpan: HTMLElement;
	detail: HTMLElement;
	name: string;
	args: Record<string, unknown> | null;
	result: unknown;
}

interface TurnNode {
	wrap: HTMLElement;
	timeline: HTMLElement;
	placeholder: HTMLElement | null;
	activeSegment: TurnSegment | null;
	textSegments: TextSegment[];
	tools: Map<string, ToolCardEntry>;
}

interface TabStatusState {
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
	quota: QuotaStatusResponse | null;
}

interface TabView {
	tabId: string;
	messagesEl: HTMLElement;
	emptyStateEl: HTMLElement;
	turnNodes: Map<number, TurnNode>;
	dirtyTextSegments: Set<TextSegment>;
	permissionCards: Map<number, HTMLElement>;
	isStreaming: boolean;
	draftText: string;
	savedScrollTop: number;
	pinnedToBottom: boolean;
	pendingScrollOnVisible: boolean;
	needsMermaidFlush: boolean;
	statusState: TabStatusState;
	sessions: SessionListItem[];
	sessionsLoading: boolean;
	sessionsLoadedOnce: boolean;
	sessionsSupported: boolean;
	sessionsError: string;
}

interface SlashMenuItem {
	kind: 'command' | 'provider' | 'model' | 'effort' | 'resume';
	id: string;
	label: string;
	subtitle: string;
	badge: string;
	badgeStyle: 'current' | 'locked' | 'subtle';
	disabled?: boolean;
	isCurrent?: boolean;
	openInTabId?: string;
	cwd?: string;
}

type SlashMenuMode = null | 'commands' | 'provider' | 'model' | 'effort' | 'resume';

const vscode = acquireVsCodeApi();

const statusDot = document.getElementById('status-dot') as HTMLElement;
const statusText = document.getElementById('status-text') as HTMLElement;
const metaChip = document.getElementById('meta-chip') as HTMLElement;
const errorBanner = document.getElementById('error-banner') as HTMLElement;
const errorBannerText = document.getElementById('error-banner-text') as HTMLElement;
const retryBtn = document.getElementById('retry-btn') as HTMLButtonElement;
const settingsBtn = document.getElementById('settings-btn') as HTMLButtonElement;
const messagesHost = document.getElementById('messages-host') as HTMLElement;
const composerWrap = document.getElementById('composer-wrap') as HTMLElement;
const slashMenuEl = document.getElementById('slash-menu') as HTMLElement;
const slashMenuTitleEl = document.getElementById('slash-menu-title') as HTMLElement;
const slashMenuListEl = document.getElementById('slash-menu-list') as HTMLElement;
const promptInput = document.getElementById('prompt-input') as HTMLTextAreaElement;
const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
const newTabBtn = document.getElementById('new-tab-btn') as HTMLButtonElement;
const tabsListEl = document.getElementById('tabs-list') as HTMLElement;

let expandThinkingByDefault = document.body.dataset.expandThinking !== 'false';
const tabViews = new Map<string, TabView>();
let tabSummaries: TabSummary[] = [];
let activeTabId = '';

let renderRafId: number | null = null;
let scrollRafId: number | null = null;

initRendererThemeObserver(messagesHost);
installMarkdownInteractions(messagesHost, (url) => {
	vscode.postMessage({ type: 'openExternal', url });
});

const quotaIndicator = new QuotaIndicatorController({
	onRefresh: (tabId) => {
		vscode.postMessage({ type: 'refreshQuota', tabId });
	},
	onOpenExternal: (url) => {
		vscode.postMessage({ type: 'openExternal', url });
	},
});

const menu: {
	mode: SlashMenuMode;
	filter: string;
	activeIndex: number;
	items: SlashMenuItem[];
	dismissedText: string | null;
} = {
	mode: null,
	filter: '',
	activeIndex: 0,
	items: [],
	dismissedText: null,
};

let isPointerDown = false;
let lastPointerDownAt = 0;
let focusRafId: number | null = null;
let focusTimers: number[] = [];
let pendingForceFocus = false;

function createEmptyStatusState(): TabStatusState {
	return {
		status: 'disconnected',
		error: '',
		host: '',
		remoteMcpPort: 0,
		localMcpPort: 0,
		remoteCwd: '',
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
		quota: null,
	};
}

function createEmptyStateElement(): HTMLElement {
	const el = document.createElement('div');
	el.className = 'empty-state';

	const h3 = document.createElement('h3');
	h3.textContent = 'Browser Copilot';
	el.appendChild(h3);

	const desc = document.createElement('div');
	desc.textContent = 'Ask anything about your open Integrated Browser tabs. Prompts stream over SSH to your remote ACP agent, which calls back into this extension\'s reverse-tunneled Browser MCP server. Open multiple session tabs to run turns in parallel.';
	el.appendChild(desc);

	const hints = document.createElement('div');
	hints.className = 'cmd-hints';
	for (const cmd of ['/new', '/provider', '/model', '/effort', '/resume', '/clear']) {
		const code = document.createElement('code');
		code.textContent = cmd;
		hints.appendChild(code);
	}
	el.appendChild(hints);

	return el;
}

function isNearBottom(el: HTMLElement): boolean {
	return el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
}

function getOrCreateTabView(tabId: string): TabView {
	const existing = tabViews.get(tabId);
	if (existing) {
		return existing;
	}

	const messagesEl = document.createElement('div');
	messagesEl.className = 'messages';
	messagesEl.dataset.tabId = tabId;
	const emptyStateEl = createEmptyStateElement();
	messagesEl.appendChild(emptyStateEl);
	messagesHost.appendChild(messagesEl);

	const view: TabView = {
		tabId,
		messagesEl,
		emptyStateEl,
		turnNodes: new Map(),
		dirtyTextSegments: new Set(),
		permissionCards: new Map(),
		isStreaming: false,
		draftText: '',
		savedScrollTop: 0,
		pinnedToBottom: true,
		pendingScrollOnVisible: false,
		needsMermaidFlush: false,
		statusState: createEmptyStatusState(),
		sessions: [],
		sessionsLoading: false,
		sessionsLoadedOnce: false,
		sessionsSupported: true,
		sessionsError: '',
	};

	messagesEl.addEventListener('scroll', () => {
		if (view.tabId !== activeTabId || messagesEl.clientHeight === 0) {
			return;
		}
		view.savedScrollTop = messagesEl.scrollTop;
		view.pinnedToBottom = isNearBottom(messagesEl);
	}, { passive: true });

	tabViews.set(tabId, view);
	if (tabId === activeTabId) {
		messagesEl.classList.add('active');
	}
	return view;
}

function getActiveTabView(): TabView | undefined {
	return activeTabId ? tabViews.get(activeTabId) : undefined;
}

function removeTabView(tabId: string): void {
	const view = tabViews.get(tabId);
	if (!view) {
		return;
	}
	view.dirtyTextSegments.clear();
	view.turnNodes.clear();
	view.permissionCards.clear();
	view.messagesEl.remove();
	tabViews.delete(tabId);
	if (activeTabId === tabId) {
		activeTabId = '';
	}
}

function activateTab(nextTabId: string, focusInput: boolean): void {
	if (!nextTabId) {
		return;
	}
	const prev = getActiveTabView();
	if (prev && prev.tabId !== nextTabId) {
		prev.draftText = promptInput.value;
		if (prev.messagesEl.clientHeight > 0) {
			prev.savedScrollTop = prev.messagesEl.scrollTop;
			prev.pinnedToBottom = isNearBottom(prev.messagesEl);
		}
		prev.messagesEl.classList.remove('active');
		closeMenu(false);
		quotaIndicator.closePopover();
	}

	const changed = activeTabId !== nextTabId;
	activeTabId = nextTabId;
	const next = getOrCreateTabView(nextTabId);
	next.messagesEl.classList.add('active');

	if (changed) {
		promptInput.value = next.draftText;
		autoSizeInput();
	}

	renderActiveChrome(next);
	flushTabPendingRenders(next);
	restoreTabScroll(next);

	if (focusInput) {
		scheduleFocusPromptInput(true);
	}
}

function flushTabPendingRenders(tab: TabView): void {
	if (tab.tabId !== activeTabId) {
		return;
	}
	if (tab.dirtyTextSegments.size > 0) {
		const pending = Array.from(tab.dirtyTextSegments);
		tab.dirtyTextSegments.clear();
		for (const seg of pending) {
			renderTextSegmentNow(tab, seg, tab.isStreaming && !seg.finalized);
		}
	}
	if (!tab.isStreaming) {
		for (const node of tab.turnNodes.values()) {
			for (const seg of node.textSegments) {
				if (seg.renderedStreaming) {
					renderTextSegmentNow(tab, seg, false);
				}
			}
		}
	}
	if (tab.needsMermaidFlush) {
		tab.needsMermaidFlush = false;
		scheduleMermaidRender(tab.messagesEl, !tab.isStreaming, () => {
			if (tab.pinnedToBottom) {
				scrollToBottom(tab);
			}
		});
	}
}

function restoreTabScroll(tab: TabView): void {
	if (tab.tabId !== activeTabId) {
		return;
	}
	if (tab.pinnedToBottom || tab.pendingScrollOnVisible) {
		scrollToBottom(tab);
		return;
	}
	const targetTop = tab.savedScrollTop;
	tab.messagesEl.scrollTop = targetTop;
	requestAnimationFrame(() => {
		if (tab.tabId === activeTabId && !tab.pinnedToBottom) {
			tab.messagesEl.scrollTop = targetTop;
		}
	});
}

function clearPendingFocus(): void {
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

function isInteractiveElement(el: Element | null): boolean {
	if (!el || el === document.body || el === document.documentElement) {
		return false;
	}
	return Boolean(el.closest('button, select, input, a, summary, [tabindex]'));
}

function focusPromptInput(force: boolean): void {
	if (isPointerDown) {
		return;
	}
	if (!force && Date.now() - lastPointerDownAt < 150) {
		return;
	}
	promptInput.focus({ preventScroll: true });
}

function scheduleFocusPromptInput(force: boolean): void {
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
		const timerId = window.setTimeout(() => {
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
	if (menu.mode && e.target instanceof Node && !composerWrap.contains(e.target)) {
		closeMenu(false);
	}
	if (quotaIndicator.isOpen() && e.target instanceof Node && !quotaIndicator.containsTarget(e.target)) {
		quotaIndicator.closePopover();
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
		const active = getActiveTabView();
		if (active) {
			flushTabPendingRenders(active);
			if (active.pendingScrollOnVisible || active.pinnedToBottom) {
				active.pendingScrollOnVisible = false;
				scrollToBottom(active);
			}
		}
	}
});

document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && quotaIndicator.isOpen()) {
		e.preventDefault();
		quotaIndicator.closePopover();
		return;
	}

	// Alt+1..9 quick tab switching
	if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && /^[1-9]$/.test(e.key)) {
		const idx = Number.parseInt(e.key, 10) - 1;
		if (idx >= 0 && idx < tabSummaries.length) {
			e.preventDefault();
			const targetTab = tabSummaries[idx];
			if (targetTab.tabId !== activeTabId) {
				vscode.postMessage({ type: 'switchTab', tabId: targetTab.tabId });
			}
			return;
		}
	}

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

retryBtn.addEventListener('click', () => vscode.postMessage({ type: 'reconnect', tabId: activeTabId }));
settingsBtn.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
newTabBtn.addEventListener('click', () => vscode.postMessage({ type: 'createTab' }));

tabsListEl.addEventListener('wheel', (e) => {
	if (tabsListEl.scrollWidth <= tabsListEl.clientWidth) {
		return;
	}
	if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
		e.preventDefault();
		tabsListEl.scrollLeft += e.deltaY;
	}
}, { passive: false });

function formatRelativeTime(ts: number): string {
	if (!ts) {
		return '';
	}
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) {
		return 'just now';
	}
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) {
		return `${diffMin}m ago`;
	}
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) {
		return `${diffHr}h ago`;
	}
	const diffDay = Math.floor(diffHr / 24);
	return `${diffDay}d ago`;
}

function closeMenu(markDismissed: boolean): void {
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

function openSubmenu(mode: Exclude<SlashMenuMode, null | 'commands'>, filterText: string): void {
	menu.dismissedText = null;
	menu.mode = mode;
	menu.filter = (filterText || '').trim().toLowerCase();
	menu.activeIndex = 0;

	if (mode === 'resume') {
		const active = getActiveTabView();
		if (active) {
			active.sessionsLoading = true;
			active.sessionsError = '';
			vscode.postMessage({ type: 'listSessions', tabId: active.tabId });
		}
	}

	renderMenu();
}

function syncMenuFromInput(): void {
	const raw = promptInput.value;
	if (menu.dismissedText !== null && raw === menu.dismissedText) {
		return;
	}
	menu.dismissedText = null;

	if (!raw.startsWith('/') || raw.includes('\n')) {
		if (menu.mode) {
			closeMenu(false);
		}
		return;
	}

	const subMatch = raw.match(/^\/(provider|model|effort|resume)\s+(.*)$/i);
	if (subMatch) {
		const subCmd = subMatch[1].toLowerCase() as 'provider' | 'model' | 'effort' | 'resume';
		const filterText = subMatch[2] || '';
		const wasResume = menu.mode === 'resume';
		menu.mode = subCmd;
		menu.filter = filterText.trim().toLowerCase();
		menu.activeIndex = 0;
		if (subCmd === 'resume' && !wasResume) {
			const active = getActiveTabView();
			if (active) {
				active.sessionsLoading = true;
				active.sessionsError = '';
				vscode.postMessage({ type: 'listSessions', tabId: active.tabId });
			}
		}
		renderMenu();
		return;
	}

	const cmdQuery = raw.slice(1).toLowerCase();
	menu.mode = 'commands';
	menu.filter = cmdQuery;
	menu.activeIndex = 0;
	renderMenu();
}

function buildMenuItems(): SlashMenuItem[] {
	const active = getActiveTabView();
	const st = active?.statusState ?? createEmptyStatusState();

	if (menu.mode === 'commands') {
		const allCommands: SlashMenuItem[] = [
			{
				kind: 'command',
				id: 'new',
				label: '/new',
				subtitle: 'Open a new session tab (keeps current turn running)',
				badge: '',
				badgeStyle: 'subtle',
			},
			{
				kind: 'command',
				id: 'provider',
				label: '/provider',
				subtitle: 'Switch ACP backend provider for this tab',
				badge: st.currentProviderName || '',
				badgeStyle: 'subtle',
			},
			{
				kind: 'command',
				id: 'model',
				label: '/model',
				subtitle: 'Switch ACP model for this tab',
				badge: st.currentModelName || '',
				badgeStyle: 'subtle',
			},
			{
				kind: 'command',
				id: 'effort',
				label: '/effort',
				subtitle: 'Set thinking / reasoning effort',
				badge: st.currentEffortName || (st.effortOptions.length ? '' : 'n/a'),
				badgeStyle: 'subtle',
			},
			{
				kind: 'command',
				id: 'resume',
				label: '/resume',
				subtitle: 'Resume a remote session from the active ACP provider',
				badge: '',
				badgeStyle: 'subtle',
			},
			{
				kind: 'command',
				id: 'clear',
				label: '/clear',
				subtitle: 'Reset current tab to a fresh session',
				badge: '',
				badgeStyle: 'subtle',
			},
		];
		const q = menu.filter;
		return q ? allCommands.filter((c) => c.id.startsWith(q)) : allCommands;
	}

	if (menu.mode === 'provider') {
		const q = menu.filter;
		return st.providerOptions
			.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q))
			.map((p) => {
				const isCurrent = p.name === st.currentProviderName;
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
		return st.modelOptions
			.filter((m) =>
				!q
				|| m.name.toLowerCase().includes(q)
				|| m.value.toLowerCase().includes(q)
				|| (m.description || '').toLowerCase().includes(q),
			)
			.map((m) => {
				const isCurrent = m.value === st.currentModelId;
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
		return st.effortOptions
			.filter((e) => !q || e.name.toLowerCase().includes(q) || e.value.toLowerCase().includes(q))
			.map((e) => {
				const isCurrent = e.value === st.currentEffort;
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
		const sessions = active?.sessions ?? [];
		return sessions
			.filter((s) => {
				if (!q) {
					return true;
				}
				const title = (s.title || '').toLowerCase();
				const cwd = (s.cwd || '').toLowerCase();
				return title.includes(q) || s.sessionId.toLowerCase().includes(q) || cwd.includes(q);
			})
			.map((s) => {
				const title = s.title && s.title.trim() ? s.title.trim() : 'Untitled session';
				const parts = [s.sessionId.slice(0, 8)];
				const rel = formatRelativeTime(s.updatedAt);
				if (rel) {
					parts.push(rel);
				}
				if (s.cwd) {
					parts.push(s.cwd);
				}
				let badge = '';
				let badgeStyle: 'current' | 'locked' | 'subtle' = 'subtle';
				if (s.isCurrent) {
					badge = 'Current';
					badgeStyle = 'current';
				} else if (s.openInTabId) {
					badge = 'Switch to tab';
					badgeStyle = 'subtle';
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
					openInTabId: s.openInTabId,
					cwd: s.cwd || undefined,
				};
			});
	}

	return [];
}

function renderMenu(): void {
	if (!menu.mode) {
		slashMenuEl.classList.remove('visible');
		return;
	}

	const active = getActiveTabView();
	const st = active?.statusState ?? createEmptyStatusState();

	const titles: Record<Exclude<SlashMenuMode, null>, string> = {
		commands: 'Slash Commands',
		provider: 'Select Provider (/provider)',
		model: 'Select Model (/model)',
		effort: 'Select Effort (/effort)',
		resume: st.currentProviderName
			? `Resume Session (/resume · ${st.currentProviderName})`
			: 'Resume Session (/resume)',
	};
	slashMenuTitleEl.textContent = titles[menu.mode] || 'Menu';

	menu.items = buildMenuItems();
	if (menu.mode === 'commands' && menu.items.length === 0) {
		closeMenu(false);
		return;
	}
	if (menu.activeIndex >= menu.items.length) {
		menu.activeIndex = Math.max(0, menu.items.length - 1);
	}

	slashMenuListEl.textContent = '';

	if (menu.mode === 'resume' && active?.sessionsLoading && menu.items.length === 0) {
		const empty = document.createElement('div');
		empty.className = 'slash-menu-empty';
		empty.textContent = 'Loading remote sessions…';
		slashMenuListEl.appendChild(empty);
		slashMenuEl.classList.add('visible');
		return;
	}

	if (menu.items.length === 0) {
		const empty = document.createElement('div');
		empty.className = 'slash-menu-empty';
		if (menu.mode === 'provider' && st.providerOptions.length === 0) {
			empty.textContent = 'No ACP providers configured in browserCopilot.remoteAcpCommands.';
		} else if (menu.mode === 'effort' && st.effortOptions.length === 0) {
			empty.textContent = 'Current model does not support configurable effort.';
		} else if (menu.mode === 'model' && st.modelOptions.length === 0) {
			empty.textContent = 'No models available yet (waiting for ACP session).';
		} else if (menu.mode === 'resume' && active?.sessionsError) {
			empty.textContent = `Failed to load remote sessions: ${active.sessionsError}`;
		} else if (menu.mode === 'resume' && active && !active.sessionsSupported) {
			empty.textContent =
				`Provider ${st.currentProviderName || 'selected'} does not support listing remote sessions.`;
		} else if (menu.mode === 'resume' && (active?.sessions.length ?? 0) === 0) {
			empty.textContent =
				`No remote sessions found for ${st.currentProviderName || 'this provider'} on ${st.host || 'this host'}.`;
		} else {
			empty.textContent = 'No matches.';
		}
		slashMenuListEl.appendChild(empty);
		slashMenuEl.classList.add('visible');
		return;
	}

	menu.items.forEach((item, idx) => {
		const row = document.createElement('div');
		row.className =
			'slash-menu-item'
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
			badge.className =
				'slash-menu-badge'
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

function updateActiveRowHighlight(): void {
	const rows = slashMenuListEl.children;
	for (let i = 0; i < rows.length; i++) {
		const isActive = i === menu.activeIndex;
		rows[i].classList.toggle('active', isActive);
		rows[i].setAttribute('aria-selected', isActive ? 'true' : 'false');
	}
	scrollActiveMenuItemIntoView();
}

function scrollActiveMenuItemIntoView(): void {
	const activeEl = slashMenuListEl.children[menu.activeIndex];
	if (activeEl && typeof activeEl.scrollIntoView === 'function') {
		activeEl.scrollIntoView({ block: 'nearest' });
	}
}

function selectMenuItem(item: SlashMenuItem | undefined): void {
	if (!item) {
		return;
	}

	if (item.kind === 'command') {
		if (item.id === 'new') {
			promptInput.value = '';
			autoSizeInput();
			closeMenu(false);
			vscode.postMessage({ type: 'createTab' });
			return;
		}
		if (item.id === 'clear') {
			promptInput.value = '';
			autoSizeInput();
			closeMenu(false);
			vscode.postMessage({ type: 'clearTab', tabId: activeTabId });
			return;
		}
		promptInput.value = `/${item.id} `;
		autoSizeInput();
		openSubmenu(item.id as 'provider' | 'model' | 'effort' | 'resume', '');
		scheduleFocusPromptInput(true);
		return;
	}

	if (item.kind === 'provider') {
		promptInput.value = '';
		autoSizeInput();
		closeMenu(false);
		if (!item.isCurrent) {
			vscode.postMessage({ type: 'setProvider', tabId: activeTabId, providerName: item.id });
		}
		scheduleFocusPromptInput(true);
		return;
	}

	if (item.kind === 'model') {
		promptInput.value = '';
		autoSizeInput();
		closeMenu(false);
		if (!item.isCurrent) {
			vscode.postMessage({ type: 'setModel', tabId: activeTabId, modelId: item.id });
		}
		scheduleFocusPromptInput(true);
		return;
	}

	if (item.kind === 'effort') {
		promptInput.value = '';
		autoSizeInput();
		closeMenu(false);
		if (!item.isCurrent) {
			vscode.postMessage({ type: 'setEffort', tabId: activeTabId, effortValue: item.id });
		}
		scheduleFocusPromptInput(true);
		return;
	}

	if (item.kind === 'resume') {
		if (item.disabled) {
			const active = getActiveTabView();
			if (active) {
				addSystemError(active, 'Session is already open in another VS Code window.');
			}
			return;
		}
		promptInput.value = '';
		autoSizeInput();
		closeMenu(false);
		if (item.openInTabId) {
			vscode.postMessage({ type: 'switchTab', tabId: item.openInTabId });
		} else if (!item.isCurrent) {
			vscode.postMessage({
				type: 'resumeSession',
				tabId: activeTabId,
				sessionId: item.id,
				...(item.cwd ? { cwd: item.cwd } : {}),
			});
		}
		scheduleFocusPromptInput(true);
	}
}

function autoSizeInput(): void {
	promptInput.style.height = 'auto';
	promptInput.style.height = `${Math.min(promptInput.scrollHeight, 140)}px`;
}

promptInput.addEventListener('input', () => {
	const active = getActiveTabView();
	if (active) {
		active.draftText = promptInput.value;
	}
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
		if (e.key === 'Enter' && !e.shiftKey && menu.mode !== 'commands') {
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

function submitOrCancel(): void {
	const active = getActiveTabView();
	if (active?.isStreaming) {
		vscode.postMessage({ type: 'cancel', tabId: active.tabId });
		return;
	}
	const text = promptInput.value.trim();
	if (!text) {
		return;
	}

	const bareMatch = text.match(/^\/(provider|model|effort|resume)(?:\s+(.*))?$/i);
	if (bareMatch) {
		const subCmd = bareMatch[1].toLowerCase() as 'provider' | 'model' | 'effort' | 'resume';
		const arg = (bareMatch[2] || '').trim();
		promptInput.value = `/${subCmd} ${arg}`;
		if (active) {
			active.draftText = promptInput.value;
		}
		autoSizeInput();
		openSubmenu(subCmd, arg);
		return;
	}

	promptInput.value = '';
	if (active) {
		active.draftText = '';
	}
	autoSizeInput();
	closeMenu(false);

	const lower = text.toLowerCase();
	if (lower === '/new') {
		vscode.postMessage({ type: 'createTab' });
		return;
	}
	if (lower === '/clear') {
		vscode.postMessage({ type: 'clearTab', tabId: activeTabId });
		return;
	}
	vscode.postMessage({ type: 'sendPrompt', tabId: activeTabId, text });
}

function updateSendButtonForActive(): void {
	const active = getActiveTabView();
	sendBtn.textContent = active?.isStreaming ? 'Stop' : 'Send';
}

function scrollToBottom(tab: TabView): void {
	if (tab.tabId !== activeTabId) {
		tab.pinnedToBottom = true;
		tab.pendingScrollOnVisible = true;
		return;
	}
	if (document.visibilityState !== 'visible' || tab.messagesEl.clientHeight === 0) {
		tab.pendingScrollOnVisible = true;
	} else {
		tab.pendingScrollOnVisible = false;
	}
	tab.pinnedToBottom = true;
	tab.messagesEl.scrollTop = tab.messagesEl.scrollHeight;
	if (scrollRafId === null) {
		scrollRafId = requestAnimationFrame(() => {
			scrollRafId = null;
			const current = getActiveTabView();
			if (!current || !current.pinnedToBottom) {
				return;
			}
			if (document.visibilityState !== 'visible' || current.messagesEl.clientHeight === 0) {
				current.pendingScrollOnVisible = true;
				return;
			}
			current.messagesEl.scrollTop = current.messagesEl.scrollHeight;
			current.savedScrollTop = current.messagesEl.scrollTop;
		});
	}
}

function ensureEmptyHidden(tab: TabView): void {
	if (tab.emptyStateEl && tab.emptyStateEl.parentNode) {
		tab.emptyStateEl.style.display = 'none';
	}
}

function addUserMessage(tab: TabView, text: string): void {
	ensureEmptyHidden(tab);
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
	tab.messagesEl.appendChild(wrap);
	scrollToBottom(tab);
}

function addSystemInfo(tab: TabView, message: string): void {
	ensureEmptyHidden(tab);
	const wrap = document.createElement('div');
	wrap.className = 'msg system';
	const body = document.createElement('div');
	body.className = 'msg-body';
	body.textContent = message;
	wrap.appendChild(body);
	tab.messagesEl.appendChild(wrap);
	scrollToBottom(tab);
}

function addSystemError(tab: TabView, message: string): void {
	ensureEmptyHidden(tab);
	const errWrap = document.createElement('div');
	errWrap.className = 'msg error';
	const body = document.createElement('div');
	body.className = 'msg-body';
	body.textContent = message || 'Unknown error';
	errWrap.appendChild(body);
	tab.messagesEl.appendChild(errWrap);
	scrollToBottom(tab);
}

function createAssistantTurnNode(
	tab: TabView,
	turnId: number,
	opts?: { showHeader?: boolean; withPlaceholder?: boolean; tools?: Map<string, ToolCardEntry> },
): TurnNode {
	const showHeader = !opts || opts.showHeader !== false;
	const withPlaceholder = !opts || opts.withPlaceholder !== false;
	const sharedTools = opts?.tools ?? new Map<string, ToolCardEntry>();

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

	let placeholder: HTMLElement | null = null;
	if (withPlaceholder) {
		placeholder = document.createElement('div');
		placeholder.className = 'msg-body';
		placeholder.textContent = '…';
		timeline.appendChild(placeholder);
	}

	tab.messagesEl.appendChild(wrap);
	const node: TurnNode = {
		wrap,
		timeline,
		placeholder,
		activeSegment: null,
		textSegments: [],
		tools: sharedTools,
	};
	tab.turnNodes.set(turnId, node);
	scrollToBottom(tab);
	return node;
}

function ensureAssistantTurn(
	tab: TabView,
	turnId: number,
	opts?: { toolCallId?: string },
): TurnNode {
	const existing = tab.turnNodes.get(turnId);
	if (existing) {
		const existingToolId = opts?.toolCallId;
		if (existingToolId && existing.tools.has(existingToolId)) {
			return existing;
		}
		if (existing.wrap === tab.messagesEl.lastElementChild) {
			return existing;
		}
		clearTurnPlaceholder(existing);
		if (existing.activeSegment && existing.activeSegment.kind === 'text') {
			finalizeTextSegment(tab, existing.activeSegment);
		}
		existing.activeSegment = null;
		return createAssistantTurnNode(tab, turnId, {
			showHeader: false,
			withPlaceholder: false,
			tools: existing.tools,
		});
	}
	ensureEmptyHidden(tab);
	return createAssistantTurnNode(tab, turnId, {
		showHeader: true,
		withPlaceholder: true,
	});
}

function clearTurnPlaceholder(node: TurnNode | undefined): void {
	if (node?.placeholder) {
		node.placeholder.remove();
		node.placeholder = null;
	}
}

function appendTurnError(tab: TabView, node: TurnNode, message: string): void {
	clearTurnPlaceholder(node);
	if (node.activeSegment && node.activeSegment.kind === 'text') {
		finalizeTextSegment(tab, node.activeSegment);
	}
	const errEl = document.createElement('div');
	errEl.className = 'turn-error';
	errEl.textContent = message || 'Unknown error';
	node.timeline.appendChild(errEl);
	node.activeSegment = null;
	scrollToBottom(tab);
}

function renderTextSegmentNow(tab: TabView, seg: TextSegment, streaming: boolean): void {
	if (!seg.el.isConnected) {
		return;
	}
	seg.el.innerHTML = renderMarkdown(seg.text, streaming);
	seg.renderedStreaming = streaming;
	if (tab.tabId === activeTabId) {
		scheduleMermaidRender(seg.el, !streaming, () => {
			if (tab.pinnedToBottom) {
				scrollToBottom(tab);
			}
		});
		if (tab.pinnedToBottom) {
			scrollToBottom(tab);
		}
	} else {
		tab.needsMermaidFlush = true;
	}
}

function scheduleTextSegmentRender(tab: TabView, seg: TextSegment): void {
	tab.dirtyTextSegments.add(seg);
	// Defer Markdown/Mermaid rendering for background tabs until the user switches to them
	if (tab.tabId !== activeTabId) {
		tab.needsMermaidFlush = true;
		return;
	}
	if (renderRafId !== null) {
		return;
	}
	renderRafId = requestAnimationFrame(() => {
		renderRafId = null;
		const active = getActiveTabView();
		if (!active || active.dirtyTextSegments.size === 0) {
			return;
		}
		const pending = Array.from(active.dirtyTextSegments);
		active.dirtyTextSegments.clear();
		for (const s of pending) {
			renderTextSegmentNow(active, s, active.isStreaming && !s.finalized);
		}
	});
}

function finalizeTextSegment(tab: TabView, seg: TextSegment): void {
	seg.finalized = true;
	if (tab.tabId !== activeTabId) {
		tab.dirtyTextSegments.add(seg);
		tab.needsMermaidFlush = true;
		return;
	}
	tab.dirtyTextSegments.delete(seg);
	renderTextSegmentNow(tab, seg, false);
}

function finalizeAllPendingTurns(tab: TabView, turnId?: number): void {
	const nodesToFinalize = (turnId && tab.turnNodes.has(turnId))
		? [tab.turnNodes.get(turnId)!]
		: Array.from(tab.turnNodes.values());

	if (tab.tabId !== activeTabId) {
		for (const node of nodesToFinalize) {
			clearTurnPlaceholder(node);
			for (const seg of node.textSegments) {
				if (seg.renderedStreaming) {
					tab.dirtyTextSegments.add(seg);
				}
			}
		}
		tab.needsMermaidFlush = true;
		return;
	}

	if (renderRafId !== null) {
		cancelAnimationFrame(renderRafId);
		renderRafId = null;
	}
	const pending = Array.from(tab.dirtyTextSegments);
	tab.dirtyTextSegments.clear();
	for (const seg of pending) {
		renderTextSegmentNow(tab, seg, false);
	}
	for (const node of nodesToFinalize) {
		clearTurnPlaceholder(node);
		for (const seg of node.textSegments) {
			if (seg.renderedStreaming) {
				renderTextSegmentNow(tab, seg, false);
			}
		}
	}
	scheduleMermaidRender(tab.messagesEl, true, () => {
		if (tab.pinnedToBottom) {
			scrollToBottom(tab);
		}
	});
	if (tab.pinnedToBottom) {
		scrollToBottom(tab);
	}
}

function appendAssistantChunk(tab: TabView, node: TurnNode, chunk: string): void {
	if (!chunk) {
		return;
	}
	if (node.activeSegment && node.activeSegment.kind === 'text') {
		node.activeSegment.text += chunk;
		scheduleTextSegmentRender(tab, node.activeSegment);
		return;
	}
	const cleaned = chunk.replace(/^\n+/, '');
	if (!cleaned.trim()) {
		return;
	}
	clearTurnPlaceholder(node);
	const body = document.createElement('div');
	body.className = 'msg-body';
	node.timeline.appendChild(body);
	const seg: TextSegment = {
		kind: 'text',
		el: body,
		text: cleaned,
		renderedStreaming: tab.isStreaming,
		finalized: false,
	};
	node.textSegments.push(seg);
	node.activeSegment = seg;
	scheduleTextSegmentRender(tab, seg);
	if (tab.pinnedToBottom) {
		scrollToBottom(tab);
	}
}

function appendThoughtChunk(tab: TabView, node: TurnNode, chunk: string): void {
	if (!chunk) {
		return;
	}
	if (node.activeSegment && node.activeSegment.kind === 'thought') {
		node.activeSegment.text += chunk;
		node.activeSegment.contentEl.textContent = node.activeSegment.text;
	} else {
		if (node.activeSegment && node.activeSegment.kind === 'text') {
			finalizeTextSegment(tab, node.activeSegment);
		}
		const cleaned = chunk.replace(/^\n+/, '');
		if (!cleaned.trim()) {
			return;
		}
		clearTurnPlaceholder(node);
		const details = document.createElement('details');
		details.className = 'thought-block';
		details.open = Boolean(expandThinkingByDefault);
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
	if (tab.pinnedToBottom) {
		scrollToBottom(tab);
	}
}

function upsertToolCard(tab: TabView, node: TurnNode, toolCall: ToolCallPayload): void {
	clearTurnPlaceholder(node);
	if (node.activeSegment && node.activeSegment.kind === 'text') {
		finalizeTextSegment(tab, node.activeSegment);
	}
	const key = toolCall.id || `${toolCall.name || 'tool'}-${node.tools.size}`;
	let entry = node.tools.get(key);
	if (!entry) {
		let toolsList: HTMLElement;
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
	const lines: string[] = [];
	if (entry.args && Object.keys(entry.args).length > 0) {
		lines.push(`Args: ${JSON.stringify(entry.args, null, 2)}`);
	}
	if (entry.result !== undefined) {
		const formatted = typeof entry.result === 'string'
			? entry.result
			: JSON.stringify(entry.result, null, 2);
		lines.push(`Result: ${formatted.slice(0, 4000)}`);
	}
	entry.detail.textContent = lines.join('\n\n') || '(no details)';
	if (tab.pinnedToBottom) {
		scrollToBottom(tab);
	}
}

function renderPermissionRequest(tab: TabView, req: WebviewPermissionRequest): void {
	if (tab.permissionCards.has(req.requestId)) {
		return;
	}
	ensureEmptyHidden(tab);
	const card = document.createElement('div');
	card.className = 'perm-card';
	const heading = document.createElement('div');
	heading.textContent = `Permission requested: ${req.title || req.toolName}`;
	card.appendChild(heading);

	const btns = document.createElement('div');
	btns.className = 'perm-buttons';
	const options = (req.options && req.options.length > 0)
		? req.options
		: [{ optionId: 'allow_once', name: 'Allow' }, { optionId: '', name: 'Deny' }];

	for (const opt of options) {
		const b = document.createElement('button');
		b.className = 'secondary-btn';
		b.type = 'button';
		b.textContent = opt.name;
		b.addEventListener('click', () => {
			vscode.postMessage({
				type: 'permissionResponse',
				tabId: tab.tabId,
				requestId: req.requestId,
				optionId: opt.optionId || null,
			});
			removePermissionCard(tab, req.requestId);
		});
		btns.appendChild(b);
	}
	card.appendChild(btns);
	tab.permissionCards.set(req.requestId, card);
	tab.messagesEl.appendChild(card);
	if (tab.pinnedToBottom) {
		scrollToBottom(tab);
	}
}

function removePermissionCard(tab: TabView, requestId: number): void {
	const card = tab.permissionCards.get(requestId);
	if (card) {
		tab.permissionCards.delete(requestId);
		card.remove();
	}
}

function resetTabDom(tab: TabView): void {
	if (tab.tabId === activeTabId) {
		if (renderRafId !== null) {
			cancelAnimationFrame(renderRafId);
			renderRafId = null;
		}
		if (scrollRafId !== null) {
			cancelAnimationFrame(scrollRafId);
			scrollRafId = null;
		}
	}
	tab.pendingScrollOnVisible = false;
	tab.pinnedToBottom = true;
	tab.savedScrollTop = 0;
	tab.needsMermaidFlush = false;
	tab.dirtyTextSegments.clear();
	tab.turnNodes.clear();
	tab.permissionCards.clear();
	tab.messagesEl.textContent = '';
	tab.emptyStateEl.style.display = '';
	tab.messagesEl.appendChild(tab.emptyStateEl);
	tab.isStreaming = false;
	if (tab.tabId === activeTabId) {
		updateSendButtonForActive();
	}
}

function applyStatusPayload(msg: TabStatusPayload): void {
	const tab = getOrCreateTabView(msg.tabId);
	const st = tab.statusState;
	const prevHost = st.host;
	const prevProvider = st.currentProviderName;

	st.status = msg.status || 'disconnected';
	st.error = msg.error || '';
	st.host = msg.host || st.host;
	st.remoteMcpPort = msg.remoteMcpPort || 0;
	st.localMcpPort = msg.localMcpPort || 0;
	st.remoteCwd = msg.remoteCwd || '';
	st.sessionId = msg.sessionId || '';
	st.sessionTitle = msg.sessionTitle || '';
	st.providerOptions = Array.isArray(msg.providerOptions) ? msg.providerOptions : [];
	st.currentProviderName = msg.currentProviderName || '';
	if (
		(prevHost && st.host && prevHost !== st.host)
		|| (prevProvider && st.currentProviderName && prevProvider !== st.currentProviderName)
	) {
		tab.sessions = [];
		tab.sessionsLoadedOnce = false;
		tab.sessionsSupported = true;
		tab.sessionsError = '';
	}
	st.modelOptions = Array.isArray(msg.modelOptions) ? msg.modelOptions : [];
	st.currentModelId = msg.currentModelId || '';
	st.currentModelName = msg.currentModelName || '';
	st.effortOptions = Array.isArray(msg.effortOptions) ? msg.effortOptions : [];
	st.currentEffort = msg.currentEffort || '';
	st.currentEffortName = msg.currentEffortName || '';
	if ('quota' in msg) {
		st.quota = msg.quota ?? null;
	}
	tab.isStreaming = Boolean(msg.isStreaming);

	if (typeof msg.expandThinkingByDefault === 'boolean' && expandThinkingByDefault !== msg.expandThinkingByDefault) {
		expandThinkingByDefault = msg.expandThinkingByDefault;
		for (const el of messagesHost.querySelectorAll<HTMLDetailsElement>('details.thought-block')) {
			el.open = expandThinkingByDefault;
		}
	}

	if (tab.tabId === activeTabId) {
		renderActiveChrome(tab);
	}
}

function renderActiveChrome(tab: TabView): void {
	const st = tab.statusState;
	statusDot.className = `dot ${st.status || ''}`;
	if (st.status === 'connected') {
		statusText.textContent = st.host ? `Connected · ${st.host}` : 'Connected';
		errorBanner.classList.remove('visible');
	} else if (st.status === 'connecting') {
		statusText.textContent = `Connecting to ${st.host}…`;
		errorBanner.classList.remove('visible');
	} else if (st.status === 'error') {
		statusText.textContent = `Error · ${st.host}`;
		errorBannerText.textContent = st.error || 'Connection error';
		errorBanner.classList.add('visible');
	} else {
		statusText.textContent = st.host ? `Disconnected · ${st.host}` : 'Disconnected';
		if (st.error) {
			errorBannerText.textContent = st.error;
			errorBanner.classList.add('visible');
		} else {
			errorBanner.classList.remove('visible');
		}
	}

	const metaParts: string[] = [];
	if (st.currentProviderName) {
		metaParts.push(st.currentProviderName);
	}
	if (st.currentModelName) {
		metaParts.push(st.currentModelName);
	}
	if (st.currentEffortName) {
		metaParts.push(st.currentEffortName);
	}
	if (metaParts.length > 0) {
		metaChip.textContent = metaParts.join(' · ');
		metaChip.title = 'Use /provider, /model, or /effort to change';
		metaChip.classList.add('visible');
	} else {
		metaChip.textContent = '';
		metaChip.classList.remove('visible');
	}

	quotaIndicator.update({
		tabId: tab.tabId,
		providerName: st.currentProviderName,
		modelId: st.currentModelId,
		modelName: st.currentModelName,
		quota: st.quota,
	});

	if (menu.mode) {
		renderMenu();
	}

	updateSendButtonForActive();
}

function renderTabsSidebar(tabs: TabSummary[], nextActiveTabId: string): void {
	tabSummaries = tabs;
	const validIds = new Set(tabs.map((t) => t.tabId));
	for (const existingId of Array.from(tabViews.keys())) {
		if (!validIds.has(existingId)) {
			removeTabView(existingId);
		}
	}
	for (const summary of tabs) {
		getOrCreateTabView(summary.tabId);
	}

	if (nextActiveTabId && nextActiveTabId !== activeTabId) {
		activateTab(nextActiveTabId, false);
	} else if (nextActiveTabId) {
		const active = getOrCreateTabView(nextActiveTabId);
		active.messagesEl.classList.add('active');
	}

	tabsListEl.textContent = '';

	let activeItemEl: HTMLElement | null = null;
	for (let idx = 0; idx < tabs.length; idx++) {
		const tab = tabs[idx];
		const item = document.createElement('div');
		item.className = `tab-item${tab.isActive ? ' active' : ''}`;
		item.setAttribute('role', 'tab');
		item.setAttribute('aria-selected', tab.isActive ? 'true' : 'false');
		item.dataset.tabId = tab.tabId;

		const tooltipParts = [tab.title];
		if (tab.providerName) {
			tooltipParts.push(tab.providerName);
		}
		if (tab.modelName) {
			tooltipParts.push(tab.modelName);
		}
		if (idx < 9) {
			tooltipParts.push(`Alt+${idx + 1}`);
		}
		item.title = tooltipParts.join(' · ');

		const indicator = document.createElement('span');
		let indicatorClass: string = tab.status;
		if (tab.pendingPermissionCount > 0) {
			indicatorClass = 'permission';
		} else if (tab.isStreaming) {
			indicatorClass = 'streaming';
		} else if (tab.hasError) {
			indicatorClass = 'error';
		} else if (tab.hasUnread) {
			indicatorClass = 'unread';
		}
		indicator.className = `tab-indicator ${indicatorClass}`;
		item.appendChild(indicator);

		const body = document.createElement('div');
		body.className = 'tab-item-body';

		const titleEl = document.createElement('div');
		titleEl.className = 'tab-item-title';
		titleEl.textContent = tab.title || 'New Chat';
		body.appendChild(titleEl);

		item.appendChild(body);

		const closeBtn = document.createElement('button');
		closeBtn.type = 'button';
		closeBtn.className = 'tab-close-btn';
		closeBtn.title = tab.isStreaming ? 'Cancel turn and close tab' : 'Close tab';
		closeBtn.textContent = '×';
		closeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			vscode.postMessage({ type: 'closeTab', tabId: tab.tabId });
		});
		item.appendChild(closeBtn);

		item.addEventListener('click', () => {
			if (tab.tabId !== activeTabId) {
				activateTab(tab.tabId, true);
				vscode.postMessage({ type: 'switchTab', tabId: tab.tabId });
			} else {
				scheduleFocusPromptInput(true);
			}
		});

		item.addEventListener('auxclick', (e) => {
			if (e.button === 1) {
				e.preventDefault();
				vscode.postMessage({ type: 'closeTab', tabId: tab.tabId });
			}
		});

		tabsListEl.appendChild(item);
		if (tab.isActive) {
			activeItemEl = item;
		}
	}

	activeItemEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function applyReplayEvent(tab: TabView, event: TabReplayEvent): void {
	switch (event.type) {
		case 'replayUserMessage':
			addUserMessage(tab, event.text || '');
			break;
		case 'turnStart':
			addUserMessage(tab, event.prompt);
			ensureAssistantTurn(tab, event.turnId);
			tab.isStreaming = true;
			break;
		case 'assistantChunk': {
			const node = ensureAssistantTurn(tab, event.turnId);
			appendAssistantChunk(tab, node, event.text || '');
			break;
		}
		case 'thoughtChunk': {
			const node = ensureAssistantTurn(tab, event.turnId);
			appendThoughtChunk(tab, node, event.text || '');
			break;
		}
		case 'toolCall': {
			const node = ensureAssistantTurn(tab, event.turnId, {
				toolCallId: event.toolCall?.id || '',
			});
			upsertToolCard(tab, node, event.toolCall);
			break;
		}
		case 'turnEnd':
			tab.isStreaming = false;
			finalizeAllPendingTurns(tab, event.turnId);
			break;
		case 'turnError': {
			tab.isStreaming = false;
			finalizeAllPendingTurns(tab, event.turnId);
			const node = event.turnId ? tab.turnNodes.get(event.turnId) : undefined;
			if (node && node.wrap === tab.messagesEl.lastElementChild) {
				appendTurnError(tab, node, event.message || 'Unknown error');
			} else {
				addSystemError(tab, event.message || 'Unknown error');
			}
			break;
		}
		case 'systemInfo':
			addSystemInfo(tab, event.message || '');
			break;
		case 'systemError':
			tab.isStreaming = false;
			addSystemError(tab, event.message || '');
			break;
	}
}

window.addEventListener('message', (event: MessageEvent<ExtensionToWebviewMessage>) => {
	const msg = event.data;
	if (!msg || !msg.type) {
		return;
	}

	switch (msg.type) {
		case 'tabsState':
			renderTabsSidebar(msg.tabs || [], msg.activeTabId || '');
			break;

		case 'tabRemoved':
			removeTabView(msg.tabId);
			break;

		case 'status':
			applyStatusPayload(msg);
			break;

		case 'quotaUpdate': {
			const tab = getOrCreateTabView(msg.tabId);
			tab.statusState.quota = msg.quota ?? null;
			if (tab.tabId === activeTabId) {
				quotaIndicator.clearRefreshing();
				quotaIndicator.update({
					tabId: tab.tabId,
					providerName: tab.statusState.currentProviderName,
					modelId: tab.statusState.currentModelId,
					modelName: tab.statusState.currentModelName,
					quota: tab.statusState.quota,
				});
			}
			break;
		}

		case 'sessionList': {
			const tab = getOrCreateTabView(msg.tabId);
			tab.sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
			tab.sessionsLoading = false;
			tab.sessionsLoadedOnce = true;
			tab.sessionsSupported = msg.supported !== false;
			tab.sessionsError = typeof msg.error === 'string' ? msg.error : '';
			if (msg.host) {
				tab.statusState.host = msg.host;
			}
			if (tab.tabId === activeTabId && menu.mode === 'resume') {
				renderMenu();
			}
			break;
		}

		case 'focusInput': {
			scheduleFocusPromptInput(true);
			const active = getActiveTabView();
			if (active && (active.pendingScrollOnVisible || active.pinnedToBottom)) {
				active.pendingScrollOnVisible = false;
				scrollToBottom(active);
			}
			break;
		}

		case 'resetChat': {
			const tab = getOrCreateTabView(msg.tabId);
			resetTabDom(tab);
			if (tab.tabId === activeTabId) {
				scheduleFocusPromptInput(true);
			}
			break;
		}

		case 'hydrateTab': {
			const tab = getOrCreateTabView(msg.tabId);
			resetTabDom(tab);
			for (const ev of msg.events || []) {
				applyReplayEvent(tab, ev);
			}
			tab.isStreaming = Boolean(msg.isStreaming);
			for (const req of msg.pendingPermissions || []) {
				renderPermissionRequest(tab, req);
			}
			if (!tab.isStreaming) {
				finalizeAllPendingTurns(tab);
			} else if (tab.tabId === activeTabId) {
				flushTabPendingRenders(tab);
			}
			if (tab.tabId === activeTabId) {
				updateSendButtonForActive();
				scrollToBottom(tab);
			}
			break;
		}

		case 'replayUserMessage': {
			const tab = getOrCreateTabView(msg.tabId);
			addUserMessage(tab, msg.text || '');
			break;
		}

		case 'replayEnd': {
			const tab = getOrCreateTabView(msg.tabId);
			finalizeAllPendingTurns(tab);
			scrollToBottom(tab);
			break;
		}

		case 'turnStart': {
			const tab = getOrCreateTabView(msg.tabId);
			addUserMessage(tab, msg.prompt);
			ensureAssistantTurn(tab, msg.turnId);
			tab.isStreaming = true;
			if (tab.tabId === activeTabId) {
				updateSendButtonForActive();
			}
			break;
		}

		case 'assistantChunk': {
			const tab = getOrCreateTabView(msg.tabId);
			const node = ensureAssistantTurn(tab, msg.turnId);
			appendAssistantChunk(tab, node, msg.text || '');
			break;
		}

		case 'thoughtChunk': {
			const tab = getOrCreateTabView(msg.tabId);
			const node = ensureAssistantTurn(tab, msg.turnId);
			appendThoughtChunk(tab, node, msg.text || '');
			break;
		}

		case 'toolCall': {
			const tab = getOrCreateTabView(msg.tabId);
			const node = ensureAssistantTurn(tab, msg.turnId, {
				toolCallId: msg.toolCall?.id || '',
			});
			upsertToolCard(tab, node, msg.toolCall);
			break;
		}

		case 'turnEnd': {
			const tab = getOrCreateTabView(msg.tabId);
			tab.isStreaming = false;
			finalizeAllPendingTurns(tab, msg.turnId);
			if (tab.tabId === activeTabId) {
				updateSendButtonForActive();
			}
			break;
		}

		case 'systemInfo': {
			const tab = getOrCreateTabView(msg.tabId);
			addSystemInfo(tab, msg.message || '');
			break;
		}

		case 'turnError': {
			const tab = getOrCreateTabView(msg.tabId);
			tab.isStreaming = false;
			finalizeAllPendingTurns(tab, msg.turnId);
			const node = msg.turnId ? tab.turnNodes.get(msg.turnId) : undefined;
			if (node && node.wrap === tab.messagesEl.lastElementChild) {
				appendTurnError(tab, node, msg.message || 'Unknown error');
			} else {
				addSystemError(tab, msg.message || 'Unknown error');
			}
			if (tab.tabId === activeTabId) {
				updateSendButtonForActive();
			}
			break;
		}

		case 'systemError': {
			const tab = getOrCreateTabView(msg.tabId);
			tab.isStreaming = false;
			addSystemError(tab, msg.message || '');
			if (tab.tabId === activeTabId) {
				updateSendButtonForActive();
			}
			break;
		}

		case 'permissionRequest': {
			const tab = getOrCreateTabView(msg.tabId);
			renderPermissionRequest(tab, msg.request);
			break;
		}

		case 'permissionResolved': {
			const tab = tabViews.get(msg.tabId);
			if (tab) {
				removePermissionCard(tab, msg.requestId);
			}
			break;
		}
	}
});

vscode.postMessage({ type: 'ready' });
