import katex from 'katex';
import type { MarkdownIt as MarkdownItInstance, StateBlock, StateInline } from 'markdown-it';

function isWhitespaceCode(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigitCode(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function isEscaped(src: string, pos: number): boolean {
	let backslashes = 0;
	let i = pos - 1;
	while (i >= 0 && src.charCodeAt(i) === 0x5c) {
		backslashes += 1;
		i -= 1;
	}
	return (backslashes & 1) === 1;
}

/**
 * If `src[pos]` opens a markdown inline code span (one or more backticks with a
 * matching closing run before `max`), return the index just past the closing
 * backticks so math scanning never matches a delimiter inside inline code.
 */
function skipBacktickSpan(src: string, pos: number, max: number): number {
	let tickEnd = pos;
	while (tickEnd < max && src.charCodeAt(tickEnd) === 0x60) {
		tickEnd += 1;
	}
	const tickLen = tickEnd - pos;
	let scan = tickEnd;
	while (scan < max) {
		if (src.charCodeAt(scan) === 0x60) {
			let closeEnd = scan;
			while (closeEnd < max && src.charCodeAt(closeEnd) === 0x60) {
				closeEnd += 1;
			}
			if (closeEnd - scan === tickLen) {
				return closeEnd;
			}
			scan = closeEnd;
			continue;
		}
		scan += 1;
	}
	return pos + 1;
}

function renderKatex(tex: string, displayMode: boolean): string {
	const trimmed = tex.trim();
	if (!trimmed) {
		return '';
	}
	try {
		const html = katex.renderToString(trimmed, {
			displayMode,
			throwOnError: false,
			errorColor: 'var(--vscode-errorForeground, #f85149)',
			strict: 'ignore',
			trust: false,
		});
		return displayMode ? `<div class="math-block">${html}</div>` : html;
	} catch {
		const escaped = trimmed
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;');
		return displayMode
			? `<pre class="math-fallback"><code>${escaped}</code></pre>`
			: `<code class="math-fallback">${escaped}</code>`;
	}
}

/**
 * Inline math parser supporting:
 * - `$...$` (Pandoc/GitHub rules: no leading/trailing space, no trailing digit like `$5 and $10`)
 * - `$$...$$` (inline display math)
 * - `\(...\)` (LaTeX inline math)
 * - `\[...\]` (LaTeX display math inside a paragraph/list)
 */
function mathInlineRule(state: StateInline, silent: boolean): boolean {
	const src = state.src;
	const start = state.pos;
	const max = state.posMax;

	if (start >= max) {
		return false;
	}

	const ch = src.charCodeAt(start);

	// Case 1: \( ... \) or \[ ... \]
	if (ch === 0x5c /* \ */ && start + 1 < max) {
		const next = src.charCodeAt(start + 1);
		const isParen = next === 0x28; // (
		const isBracket = next === 0x5b; // [
		if (!isParen && !isBracket) {
			return false;
		}
		const closeChar = isParen ? 0x29 : 0x5d; // ) or ]
		let pos = start + 2;
		while (pos + 1 < max) {
			if (src.charCodeAt(pos) === 0x60) {
				pos = skipBacktickSpan(src, pos, max);
				continue;
			}
			if (
				src.charCodeAt(pos) === 0x5c
				&& src.charCodeAt(pos + 1) === closeChar
				&& !isEscaped(src, pos)
			) {
				const content = src.slice(start + 2, pos);
				if (!content.trim()) {
					return false;
				}
				if (!silent) {
					const token = state.push(isBracket ? 'math_inline_display' : 'math_inline', 'math', 0);
					token.markup = isBracket ? '\\[' : '\\(';
					token.content = content;
				}
				state.pos = pos + 2;
				return true;
			}
			pos += 1;
		}
		return false;
	}

	// Case 2: $...$ or $$...$$
	if (ch !== 0x24 /* $ */) {
		return false;
	}

	const isDouble = start + 1 < max && src.charCodeAt(start + 1) === 0x24;

	if (isDouble) {
		let pos = start + 2;
		while (pos + 1 < max) {
			if (src.charCodeAt(pos) === 0x60) {
				pos = skipBacktickSpan(src, pos, max);
				continue;
			}
			if (
				src.charCodeAt(pos) === 0x24
				&& src.charCodeAt(pos + 1) === 0x24
				&& !isEscaped(src, pos)
			) {
				const content = src.slice(start + 2, pos);
				if (!content.trim()) {
					return false;
				}
				if (!silent) {
					const token = state.push('math_inline_display', 'math', 0);
					token.markup = '$$';
					token.content = content;
				}
				state.pos = pos + 2;
				return true;
			}
			pos += 1;
		}
		return false;
	}

	// Single $...$
	if (start + 2 >= max) {
		return false;
	}
	// Do not allow whitespace immediately after opening $
	if (isWhitespaceCode(src.charCodeAt(start + 1))) {
		return false;
	}
	// Do not open immediately after an alphanumeric character (e.g. foo$bar$ unless needed; allow punctuation/space)
	let pos = start + 1;
	while (pos < max) {
		const code = src.charCodeAt(pos);
		if (code === 0x60) {
			pos = skipBacktickSpan(src, pos, max);
			continue;
		}
		if (code === 0x0a) {
			// Avoid runaway single-$ matching across blank lines; allow single line breaks only if not empty
			if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x0a) {
				return false;
			}
		}
		if (code === 0x24 && !isEscaped(src, pos)) {
			// Closing $ cannot be preceded by whitespace
			if (isWhitespaceCode(src.charCodeAt(pos - 1))) {
				return false;
			}
			// Closing $ cannot be followed by a digit (prevents "$5 and $10")
			if (pos + 1 < max && isDigitCode(src.charCodeAt(pos + 1))) {
				return false;
			}
			const content = src.slice(start + 1, pos);
			if (!content.trim()) {
				return false;
			}
			if (!silent) {
				const token = state.push('math_inline', 'math', 0);
				token.markup = '$';
				token.content = content;
			}
			state.pos = pos + 1;
			return true;
		}
		pos += 1;
	}

	return false;
}

/**
 * Block math parser supporting `$$ ... $$` and `\[ ... \]`.
 */
function mathBlockRule(
	state: StateBlock,
	startLine: number,
	endLine: number,
	silent: boolean,
): boolean {
	let pos = state.bMarks[startLine] + state.tShift[startLine];
	let max = state.eMarks[startLine];

	if (state.sCount[startLine] - state.blkIndent >= 4) {
		return false;
	}

	if (pos + 2 > max) {
		return false;
	}

	const firstTwo = state.src.slice(pos, pos + 2);
	let closeDelim: string;
	if (firstTwo === '$$') {
		closeDelim = '$$';
	} else if (firstTwo === '\\[') {
		closeDelim = '\\]';
	} else {
		return false;
	}

	pos += 2;
	let firstLine = state.src.slice(pos, max);

	// Single-line block: $$ ... $$ or \[ ... \]
	const trimmedFirst = firstLine.trim();
	if (trimmedFirst.endsWith(closeDelim)) {
		const inner = trimmedFirst.slice(0, -closeDelim.length).trim();
		if (silent) {
			return true;
		}
		state.line = startLine + 1;
		const token = state.push('math_block', 'math', 0);
		token.block = true;
		token.markup = firstTwo;
		token.content = inner;
		token.map = [startLine, state.line];
		return true;
	}

	// Multi-line block
	let nextLine = startLine;
	let foundClose = false;
	let lastLine = '';

	while (nextLine + 1 < endLine) {
		nextLine += 1;
		const linePos = state.bMarks[nextLine] + state.tShift[nextLine];
		const lineMax = state.eMarks[nextLine];

		if (linePos < lineMax && state.sCount[nextLine] < state.blkIndent) {
			break;
		}

		const lineText = state.src.slice(linePos, lineMax);
		const trimmed = lineText.trim();
		if (trimmed.endsWith(closeDelim)) {
			lastLine = lineText.slice(0, lineText.lastIndexOf(closeDelim));
			foundClose = true;
			break;
		}
	}

	// Only accept unclosed block math if it starts cleanly on its own line (helps streaming $$ blocks)
	if (!foundClose && firstLine.trim().length > 0 && closeDelim === '\\]') {
		return false;
	}

	if (silent) {
		return true;
	}

	const bodyLines: string[] = [];
	if (firstLine.trim()) {
		bodyLines.push(firstLine);
	}
	const contentEndLine = foundClose ? nextLine : nextLine + 1;
	if (contentEndLine > startLine + 1) {
		bodyLines.push(state.getLines(startLine + 1, contentEndLine, state.blkIndent, false));
	}
	if (foundClose && lastLine.trim()) {
		bodyLines.push(lastLine);
	}

	state.line = foundClose ? nextLine + 1 : endLine;

	const token = state.push('math_block', 'math', 0);
	token.block = true;
	token.markup = firstTwo;
	token.content = bodyLines.join('\n').trim();
	token.map = [startLine, state.line];
	return true;
}

export function mathPlugin(md: MarkdownItInstance): void {
	md.inline.ruler.before('escape', 'math_inline', mathInlineRule);
	md.block.ruler.after('blockquote', 'math_block', mathBlockRule, {
		alt: ['paragraph', 'reference', 'blockquote', 'list'],
	});

	md.renderer.rules.math_inline = (tokens, idx) => renderKatex(tokens[idx].content, false);
	md.renderer.rules.math_inline_display = (tokens, idx) => renderKatex(tokens[idx].content, true);
	md.renderer.rules.math_block = (tokens, idx) => renderKatex(tokens[idx].content, true);
}
