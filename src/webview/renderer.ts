import './renderer.css';
import MarkdownIt, { type Env, type MarkdownIt as MarkdownItInstance, type Token } from 'markdown-it';
import mermaid from 'mermaid';
import { mathPlugin } from './mathPlugin';

interface RenderEnv extends Env {
	src: string;
	isStreaming: boolean;
	themeKey: string;
}

type MermaidCacheEntry =
	| { ok: true; svg: string }
	| { ok: false; error: string };

const MAX_CACHE_ENTRIES = 150;
const svgCache = new Map<string, MermaidCacheEntry>();
const sourceViewKeys = new Set<string>();

let activeThemeKey = '';
let mermaidRenderSeq = 0;
let mermaidQueue: Promise<void> = Promise.resolve();
let debounceTimer: number | null = null;
const pendingContainers = new Map<HTMLElement, (() => void) | undefined>();

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function hashString(input: string): string {
	let h = 2166136261;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(36);
}

function detectThemeKey(): 'dark' | 'light' {
	const cls = document.body?.classList;
	if (!cls) {
		return 'dark';
	}
	if (cls.contains('vscode-light') || cls.contains('vscode-high-contrast-light')) {
		return 'light';
	}
	if (cls.contains('vscode-dark') || cls.contains('vscode-high-contrast')) {
		return 'dark';
	}
	return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function ensureMermaidInitialized(): string {
	const themeKey = detectThemeKey();
	if (activeThemeKey === themeKey) {
		return themeKey;
	}
	activeThemeKey = themeKey;
	const style = typeof document !== 'undefined' && document.body
		? getComputedStyle(document.body)
		: null;
	const fontFamily = style?.getPropertyValue('--vscode-font-family').trim() || 'sans-serif';

	mermaid.initialize({
		startOnLoad: false,
		securityLevel: 'strict',
		suppressErrorRendering: true,
		theme: themeKey === 'dark' ? 'dark' : 'default',
		fontFamily,
	});
	return themeKey;
}

function setCacheEntry(key: string, entry: MermaidCacheEntry): void {
	if (svgCache.has(key)) {
		svgCache.delete(key);
	}
	svgCache.set(key, entry);
	if (svgCache.size > MAX_CACHE_ENTRIES) {
		const oldest = svgCache.keys().next().value;
		if (oldest !== undefined) {
			svgCache.delete(oldest);
		}
	}
}

function isFenceClosed(src: string, token: Token): boolean {
	if (!token.map) {
		return true;
	}
	const lines = src.split('\n');
	const [startLine, endLine] = token.map;
	if (endLine <= startLine + 1) {
		return false;
	}
	const closingLine = lines[endLine - 1];
	if (closingLine === undefined) {
		return false;
	}
	const markerChar = token.markup[0];
	const minLen = token.markup.length;
	// Strip leading whitespace / blockquote markers
	const stripped = closingLine.replace(/^[\s>]+/, '').trim();
	if (stripped.length < minLen) {
		return false;
	}
	for (let i = 0; i < stripped.length; i++) {
		if (stripped[i] !== markerChar) {
			return false;
		}
	}
	return true;
}

function renderMermaidPlaceholder(code: string, closed: boolean, env: RenderEnv): string {
	const normalized = code.replace(/\n$/, '');
	const codeHash = hashString(normalized);
	const cacheKey = `${env.themeKey}\0${normalized}`;
	const escapedSource = escapeHtml(normalized);
	const showSource = sourceViewKeys.has(codeHash);

	if (env.isStreaming && !closed) {
		return (
			`<div class="mermaid-block mermaid-streaming" data-mermaid-hash="${codeHash}">`
			+ `<div class="mermaid-header">`
			+ `<span class="mermaid-title">mermaid <span class="mermaid-status">streaming…</span></span>`
			+ `<span class="mermaid-actions">`
			+ `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`
			+ `</span>`
			+ `</div>`
			+ `<div class="mermaid-diagram"></div>`
			+ `<pre class="mermaid-source"><code>${escapedSource}</code></pre>`
			+ `</div>`
		);
	}

	const cached = svgCache.get(cacheKey);
	if (cached) {
		if (cached.ok) {
			const toggleLabel = showSource ? 'Diagram' : 'Source';
			return (
				`<div class="mermaid-block mermaid-rendered${showSource ? ' show-source' : ''}" data-mermaid-hash="${codeHash}">`
				+ `<div class="mermaid-header">`
				+ `<span class="mermaid-title">mermaid</span>`
				+ `<span class="mermaid-actions">`
				+ `<button type="button" class="md-mini-btn" data-action="toggle-mermaid">${toggleLabel}</button>`
				+ `<button type="button" class="md-mini-btn" data-action="expand-mermaid">Expand</button>`
				+ `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`
				+ `</span>`
				+ `</div>`
				+ `<div class="mermaid-diagram">${cached.svg}</div>`
				+ `<pre class="mermaid-source"><code>${escapedSource}</code></pre>`
				+ `</div>`
			);
		}
		return (
			`<div class="mermaid-block mermaid-failed" data-mermaid-hash="${codeHash}">`
			+ `<div class="mermaid-header">`
			+ `<span class="mermaid-title">mermaid <span class="mermaid-status">syntax error</span></span>`
			+ `<span class="mermaid-actions">`
			+ `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`
			+ `</span>`
			+ `</div>`
			+ `<div class="mermaid-error">${escapeHtml(cached.error)}</div>`
			+ `<div class="mermaid-diagram"></div>`
			+ `<pre class="mermaid-source"><code>${escapedSource}</code></pre>`
			+ `</div>`
		);
	}

	return (
		`<div class="mermaid-block mermaid-pending" data-mermaid-pending="true" data-mermaid-hash="${codeHash}">`
		+ `<div class="mermaid-header">`
		+ `<span class="mermaid-title">mermaid <span class="mermaid-status">rendering…</span></span>`
		+ `<span class="mermaid-actions">`
		+ `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`
		+ `</span>`
		+ `</div>`
		+ `<div class="mermaid-diagram"></div>`
		+ `<pre class="mermaid-source"><code>${escapedSource}</code></pre>`
		+ `</div>`
	);
}

function createMarkdownRenderer(): MarkdownItInstance {
	const md = new MarkdownIt({
		html: false,
		linkify: true,
		typographer: false,
		breaks: false,
	});

	// Block unsafe link protocols
	const defaultValidateLink = md.validateLink.bind(md);
	md.validateLink = (url: string) => {
		const trimmed = url.trim().toLowerCase();
		if (trimmed.startsWith('javascript:') || trimmed.startsWith('vbscript:') || trimmed.startsWith('data:')) {
			return false;
		}
		return defaultValidateLink(url);
	};

	md.use(mathPlugin);

	// Wrap tables for horizontal scroll in narrow/bottom panels
	const defaultTableOpen = md.renderer.rules.table_open
		?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
	const defaultTableClose = md.renderer.rules.table_close
		?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

	md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
		`<div class="md-table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`;
	md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
		`${defaultTableClose(tokens, idx, options, env, self)}</div>`;

	// Annotate external links
	const defaultLinkOpen = md.renderer.rules.link_open
		?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
	md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
		const token = tokens[idx];
		token.attrSet('rel', 'noopener noreferrer');
		token.attrSet('target', '_blank');
		return defaultLinkOpen(tokens, idx, options, env, self);
	};

	// Intercept fenced code blocks for Mermaid + Copy header
	md.renderer.rules.fence = (tokens, idx, _options, env) => {
		const token = tokens[idx];
		const renderEnv = (env as Partial<RenderEnv> | undefined) ?? {};
		const envObj: RenderEnv = {
			src: renderEnv.src ?? '',
			isStreaming: Boolean(renderEnv.isStreaming),
			themeKey: renderEnv.themeKey ?? detectThemeKey(),
		};
		const info = token.info ? token.info.trim() : '';
		const lang = info ? info.split(/\s+/)[0].toLowerCase() : '';

		if (lang === 'mermaid') {
			const closed = !envObj.isStreaming || isFenceClosed(envObj.src, token);
			return renderMermaidPlaceholder(token.content, closed, envObj);
		}

		const code = token.content.replace(/\n$/, '');
		const escapedCode = escapeHtml(code);
		const langLabel = lang ? `<span class="code-block-lang">${escapeHtml(lang)}</span>` : `<span class="code-block-lang">code</span>`;
		return (
			`<div class="code-block-wrap">`
			+ `<div class="code-block-header">`
			+ langLabel
			+ `<button type="button" class="md-mini-btn" data-action="copy-code">Copy</button>`
			+ `</div>`
			+ `<pre><code>${escapedCode}</code></pre>`
			+ `</div>`
		);
	};

	return md;
}

const md = createMarkdownRenderer();

export function renderMarkdown(source: string, isStreaming = false): string {
	if (!source) {
		return '';
	}
	const themeKey = ensureMermaidInitialized();
	const env: RenderEnv = { src: source, isStreaming, themeKey };
	return md.render(source, env);
}

function applyMermaidResult(blockEl: HTMLElement, entry: MermaidCacheEntry): void {
	const codeHash = blockEl.getAttribute('data-mermaid-hash') || '';
	const diagramEl = blockEl.querySelector<HTMLElement>('.mermaid-diagram');
	const titleEl = blockEl.querySelector<HTMLElement>('.mermaid-title');
	const actionsEl = blockEl.querySelector<HTMLElement>('.mermaid-actions');
	const existingErr = blockEl.querySelector<HTMLElement>('.mermaid-error');

	blockEl.removeAttribute('data-mermaid-pending');
	blockEl.classList.remove('mermaid-pending', 'mermaid-streaming', 'mermaid-failed', 'mermaid-rendered');

	if (entry.ok) {
		existingErr?.remove();
		blockEl.classList.add('mermaid-rendered');
		const showSource = sourceViewKeys.has(codeHash);
		blockEl.classList.toggle('show-source', showSource);
		if (diagramEl) {
			diagramEl.innerHTML = entry.svg;
		}
		if (titleEl) {
			titleEl.textContent = 'mermaid';
		}
		if (actionsEl) {
			actionsEl.innerHTML =
				`<button type="button" class="md-mini-btn" data-action="toggle-mermaid">${showSource ? 'Diagram' : 'Source'}</button>`
				+ `<button type="button" class="md-mini-btn" data-action="expand-mermaid">Expand</button>`
				+ `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`;
		}
	} else {
		blockEl.classList.add('mermaid-failed');
		if (titleEl) {
			titleEl.innerHTML = 'mermaid <span class="mermaid-status">syntax error</span>';
		}
		if (actionsEl) {
			actionsEl.innerHTML = `<button type="button" class="md-mini-btn" data-action="copy-mermaid">Copy</button>`;
		}
		let errEl = existingErr;
		if (!errEl) {
			errEl = document.createElement('div');
			errEl.className = 'mermaid-error';
			diagramEl?.parentElement?.insertBefore(errEl, diagramEl);
		}
		errEl.textContent = entry.error;
	}
}

function renderMermaidQueued(themeKey: string, source: string): Promise<MermaidCacheEntry> {
	const cacheKey = `${themeKey}\0${source}`;
	const existing = svgCache.get(cacheKey);
	if (existing) {
		return Promise.resolve(existing);
	}

	let resolveResult!: (entry: MermaidCacheEntry) => void;
	const resultPromise = new Promise<MermaidCacheEntry>((resolve) => {
		resolveResult = resolve;
	});

	mermaidQueue = mermaidQueue.then(async () => {
		const cached = svgCache.get(cacheKey);
		if (cached) {
			resolveResult(cached);
			return;
		}
		ensureMermaidInitialized();
		const renderId = `bc-mermaid-${++mermaidRenderSeq}`;
		try {
			const rendered = await mermaid.render(renderId, source);
			const entry: MermaidCacheEntry = { ok: true, svg: rendered.svg };
			setCacheEntry(cacheKey, entry);
			resolveResult(entry);
		} catch (err) {
			// Clean up any stray element mermaid may have created
			document.getElementById(renderId)?.remove();
			const message = err instanceof Error ? err.message : String(err);
			const entry: MermaidCacheEntry = { ok: false, error: message };
			setCacheEntry(cacheKey, entry);
			resolveResult(entry);
		}
	});

	return resultPromise;
}

export async function hydrateMermaidBlocks(
	container: HTMLElement,
	onHydrated?: () => void,
): Promise<void> {
	const pending = Array.from(container.querySelectorAll<HTMLElement>('.mermaid-block[data-mermaid-pending="true"]'));
	if (pending.length === 0) {
		return;
	}
	const themeKey = ensureMermaidInitialized();

	for (const blockEl of pending) {
		if (!blockEl.isConnected) {
			continue;
		}
		const sourceEl = blockEl.querySelector<HTMLElement>('.mermaid-source code');
		const source = (sourceEl?.textContent || '').trim();
		if (!source) {
			applyMermaidResult(blockEl, { ok: false, error: 'Empty mermaid diagram.' });
			onHydrated?.();
			continue;
		}
		const entry = await renderMermaidQueued(themeKey, source);
		// Re-check connection: streaming may have replaced the DOM node while awaiting
		if (blockEl.isConnected) {
			applyMermaidResult(blockEl, entry);
			onHydrated?.();
		}
	}
}

export function scheduleMermaidRender(
	container: HTMLElement,
	immediate = false,
	onHydrated?: () => void,
): void {
	if (!container.querySelector('.mermaid-block[data-mermaid-pending="true"]')) {
		return;
	}
	pendingContainers.set(container, onHydrated ?? pendingContainers.get(container));

	const flush = () => {
		debounceTimer = null;
		const targets = Array.from(pendingContainers.entries());
		pendingContainers.clear();
		for (const [target, callback] of targets) {
			if (target.isConnected) {
				void hydrateMermaidBlocks(target, callback);
			}
		}
	};

	if (immediate) {
		if (debounceTimer !== null) {
			window.clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		flush();
		return;
	}

	if (debounceTimer !== null) {
		window.clearTimeout(debounceTimer);
	}
	debounceTimer = window.setTimeout(flush, 150);
}

export function initRendererThemeObserver(rootContainer: HTMLElement): void {
	ensureMermaidInitialized();

	const observer = new MutationObserver(() => {
		const nextTheme = detectThemeKey();
		if (nextTheme === activeThemeKey) {
			return;
		}
		svgCache.clear();
		ensureMermaidInitialized();
		const allBlocks = rootContainer.querySelectorAll<HTMLElement>('.mermaid-block:not(.mermaid-streaming)');
		for (const blockEl of allBlocks) {
			blockEl.setAttribute('data-mermaid-pending', 'true');
		}
		if (allBlocks.length > 0) {
			void hydrateMermaidBlocks(rootContainer);
		}
	});

	observer.observe(document.body, {
		attributes: true,
		attributeFilter: ['class'],
	});
}

function openMermaidLightbox(svgHtml: string): void {
	document.querySelector('.mermaid-lightbox')?.remove();

	let zoom = 1;
	const overlay = document.createElement('div');
	overlay.className = 'mermaid-lightbox';
	overlay.setAttribute('role', 'dialog');
	overlay.setAttribute('aria-modal', 'true');
	overlay.setAttribute('aria-label', 'Mermaid diagram preview');

	const dialog = document.createElement('div');
	dialog.className = 'mermaid-lightbox-dialog';

	const bar = document.createElement('div');
	bar.className = 'mermaid-lightbox-bar';
	const label = document.createElement('span');
	label.textContent = 'Mermaid Diagram';

	const controls = document.createElement('div');
	controls.className = 'mermaid-lightbox-controls';

	const zoomOutBtn = document.createElement('button');
	zoomOutBtn.type = 'button';
	zoomOutBtn.className = 'md-mini-btn';
	zoomOutBtn.textContent = '−';
	zoomOutBtn.title = 'Zoom out';

	const resetBtn = document.createElement('button');
	resetBtn.type = 'button';
	resetBtn.className = 'md-mini-btn';
	resetBtn.textContent = '100%';
	resetBtn.title = 'Reset zoom';

	const zoomInBtn = document.createElement('button');
	zoomInBtn.type = 'button';
	zoomInBtn.className = 'md-mini-btn';
	zoomInBtn.textContent = '+';
	zoomInBtn.title = 'Zoom in';

	const closeBtn = document.createElement('button');
	closeBtn.type = 'button';
	closeBtn.className = 'md-mini-btn';
	closeBtn.textContent = 'Close';

	controls.append(zoomOutBtn, resetBtn, zoomInBtn, closeBtn);
	bar.append(label, controls);

	const stage = document.createElement('div');
	stage.className = 'mermaid-lightbox-stage';
	stage.innerHTML = svgHtml;

	const svgEl = stage.querySelector('svg');
	const applyZoom = () => {
		resetBtn.textContent = `${Math.round(zoom * 100)}%`;
		if (svgEl) {
			svgEl.style.transform = `scale(${zoom})`;
		}
	};

	zoomInBtn.addEventListener('click', () => {
		zoom = Math.min(3, +(zoom + 0.25).toFixed(2));
		applyZoom();
	});
	zoomOutBtn.addEventListener('click', () => {
		zoom = Math.max(0.4, +(zoom - 0.25).toFixed(2));
		applyZoom();
	});
	resetBtn.addEventListener('click', () => {
		zoom = 1;
		applyZoom();
	});

	const close = () => {
		window.removeEventListener('keydown', onKeyDown);
		overlay.remove();
	};
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			close();
		}
	};

	closeBtn.addEventListener('click', close);
	overlay.addEventListener('click', (e) => {
		if (e.target === overlay) {
			close();
		}
	});
	window.addEventListener('keydown', onKeyDown);

	dialog.append(bar, stage);
	overlay.appendChild(dialog);
	document.body.appendChild(overlay);
}

async function copyTextWithFeedback(text: string, button: HTMLButtonElement): Promise<void> {
	const original = button.textContent || 'Copy';
	try {
		await navigator.clipboard.writeText(text);
		button.textContent = 'Copied';
	} catch {
		button.textContent = 'Failed';
	}
	window.setTimeout(() => {
		if (button.isConnected) {
			button.textContent = original;
		}
	}, 1200);
}

export function installMarkdownInteractions(
	rootContainer: HTMLElement,
	onOpenExternal: (url: string) => void,
): void {
	rootContainer.addEventListener('click', (event) => {
		const target = event.target as HTMLElement | null;
		if (!target) {
			return;
		}

		// Handle external links cleanly via extension host
		const anchor = target.closest<HTMLAnchorElement>('a[href]');
		if (anchor && rootContainer.contains(anchor)) {
			const href = anchor.getAttribute('href') || '';
			if (/^https?:\/\//i.test(href)) {
				event.preventDefault();
				onOpenExternal(href);
			}
			return;
		}

		const btn = target.closest<HTMLButtonElement>('button[data-action]');
		if (!btn || !rootContainer.contains(btn)) {
			return;
		}

		const action = btn.getAttribute('data-action');
		if (action === 'copy-code') {
			const codeEl = btn.closest('.code-block-wrap')?.querySelector('pre code');
			if (codeEl) {
				void copyTextWithFeedback(codeEl.textContent || '', btn);
			}
			return;
		}

		const mermaidBlock = btn.closest<HTMLElement>('.mermaid-block');
		if (!mermaidBlock) {
			return;
		}

		if (action === 'copy-mermaid') {
			const codeEl = mermaidBlock.querySelector('.mermaid-source code');
			if (codeEl) {
				void copyTextWithFeedback(codeEl.textContent || '', btn);
			}
			return;
		}

		if (action === 'toggle-mermaid') {
			const hash = mermaidBlock.getAttribute('data-mermaid-hash') || '';
			const nowShowSource = !mermaidBlock.classList.contains('show-source');
			mermaidBlock.classList.toggle('show-source', nowShowSource);
			btn.textContent = nowShowSource ? 'Diagram' : 'Source';
			if (hash) {
				if (nowShowSource) {
					sourceViewKeys.add(hash);
				} else {
					sourceViewKeys.delete(hash);
				}
			}
			return;
		}

		if (action === 'expand-mermaid') {
			const diagramEl = mermaidBlock.querySelector<HTMLElement>('.mermaid-diagram');
			if (diagramEl && diagramEl.innerHTML.trim()) {
				openMermaidLightbox(diagramEl.innerHTML);
			}
		}
	});
}
