import type { QuotaMeter, QuotaPool, QuotaStatusResponse } from '../shared/protocol';

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export type QuotaSeverity = 'ok' | 'warn' | 'low';

export interface QuotaRenderState {
	tabId: string;
	providerName: string;
	modelId: string;
	modelName: string;
	quota: QuotaStatusResponse | null;
}

export interface QuotaControllerCallbacks {
	onRefresh(tabId: string): void;
	onOpenExternal(url: string): void;
}

export function hasDisplayableQuota(
	quota: QuotaStatusResponse | null | undefined,
): quota is QuotaStatusResponse {
	if (!quota || !Array.isArray(quota.pools) || quota.pools.length === 0) {
		return false;
	}
	return quota.pools.some((pool) => Array.isArray(pool.meters) && pool.meters.length > 0);
}

export function getMeterRemainingPercent(meter: QuotaMeter): number | null {
	if (typeof meter.usedPercent === 'number' && Number.isFinite(meter.usedPercent)) {
		return Math.max(0, Math.min(100, 100 - meter.usedPercent));
	}
	if (typeof meter.limit === 'number' && Number.isFinite(meter.limit) && meter.limit > 0) {
		if (typeof meter.remaining === 'number' && Number.isFinite(meter.remaining)) {
			return Math.max(0, Math.min(100, (meter.remaining / meter.limit) * 100));
		}
		if (typeof meter.used === 'number' && Number.isFinite(meter.used)) {
			return Math.max(0, Math.min(100, ((meter.limit - meter.used) / meter.limit) * 100));
		}
	}
	return null;
}

export function getMeterSeverity(
	remainingPercent: number | null,
	meter: QuotaMeter,
	pool?: QuotaPool,
): QuotaSeverity {
	if (pool?.state === 'exhausted' || meter.status === 'exceeded') {
		return 'low';
	}
	if (remainingPercent !== null) {
		if (remainingPercent <= 10) {
			return 'low';
		}
		if (remainingPercent <= 30) {
			return 'warn';
		}
		return 'ok';
	}
	if (meter.status === 'warning') {
		return 'warn';
	}
	return 'ok';
}

function parseIsoDurationHours(duration: string | null | undefined): number | null {
	if (!duration || typeof duration !== 'string') {
		return null;
	}
	const trimmed = duration.trim().toUpperCase();
	const match = trimmed.match(
		/^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/,
	);
	if (!match) {
		return null;
	}
	const years = match[1] ? Number.parseFloat(match[1]) : 0;
	const months = match[2] ? Number.parseFloat(match[2]) : 0;
	const weeks = match[3] ? Number.parseFloat(match[3]) : 0;
	const days = match[4] ? Number.parseFloat(match[4]) : 0;
	const hours = match[5] ? Number.parseFloat(match[5]) : 0;
	const minutes = match[6] ? Number.parseFloat(match[6]) : 0;
	const seconds = match[7] ? Number.parseFloat(match[7]) : 0;
	const total =
		years * 365 * 24
		+ months * 30 * 24
		+ weeks * 7 * 24
		+ days * 24
		+ hours
		+ minutes / 60
		+ seconds / 3600;
	return total > 0 ? total : null;
}

export function formatWindowShort(meter: QuotaMeter): string {
	const hours = parseIsoDurationHours(meter.window);
	if (hours !== null) {
		if (hours < 1) {
			return `${Math.max(1, Math.round(hours * 60))}m`;
		}
		if (hours < 24) {
			const rounded = Math.round(hours * 10) / 10;
			return `${rounded}h`;
		}
		const days = hours / 24;
		if (days >= 28 && days <= 31) {
			return '1mo';
		}
		return `${Math.round(days)}d`;
	}
	const hint = `${meter.meterId} ${meter.label ?? ''}`.toLowerCase();
	if (hint.includes('5h') || hint.includes('five hour') || hint.includes('5-hour')) {
		return '5h';
	}
	if (hint.includes('weekly') || hint.includes('7d') || hint.includes('7-day')) {
		return '7d';
	}
	if (hint.includes('daily') || hint.includes('24h')) {
		return '1d';
	}
	if (hint.includes('monthly') || hint.includes('30d')) {
		return '1mo';
	}
	return meter.label?.trim() || meter.meterId;
}

function prettifyId(id: string): string {
	const cleaned = id.trim().replace(/[_-]+/g, ' ');
	if (!cleaned) {
		return id;
	}
	return cleaned.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function formatPoolDisplayLabel(pool: QuotaPool): string {
	return pool.label?.trim() || prettifyId(pool.poolId);
}

function formatMeterDisplayLabel(meter: QuotaMeter): string {
	const raw = meter.label?.trim();
	if (raw) {
		return raw;
	}
	const short = formatWindowShort(meter);
	if (short === '5h') {
		return '5-hour limit';
	}
	if (short === '7d') {
		return 'Weekly limit';
	}
	if (short === '1d') {
		return 'Daily limit';
	}
	if (short === '1mo') {
		return 'Monthly limit';
	}
	return prettifyId(meter.meterId);
}

function formatAmount(value: number, unit?: string | null): string {
	const normalizedUnit = unit?.trim() || '';
	if (/^[A-Z]{3}$/.test(normalizedUnit)) {
		try {
			return new Intl.NumberFormat(undefined, {
				style: 'currency',
				currency: normalizedUnit,
				maximumFractionDigits: 2,
			}).format(value);
		} catch {
			return `${value.toFixed(2)} ${normalizedUnit}`;
		}
	}
	const formattedNum = Number.isInteger(value)
		? value.toLocaleString()
		: value.toLocaleString(undefined, { maximumFractionDigits: 2 });
	return normalizedUnit ? `${formattedNum} ${normalizedUnit}` : formattedNum;
}

function formatMeterAmountSummary(meter: QuotaMeter): string {
	const hasRemaining = typeof meter.remaining === 'number' && Number.isFinite(meter.remaining);
	const hasUsed = typeof meter.used === 'number' && Number.isFinite(meter.used);
	const hasLimit = typeof meter.limit === 'number' && Number.isFinite(meter.limit);

	if (hasRemaining && hasLimit) {
		return `${formatAmount(meter.remaining!, meter.unit)} / ${formatAmount(meter.limit!, meter.unit)} left`;
	}
	if (hasRemaining) {
		return `${formatAmount(meter.remaining!, meter.unit)} left`;
	}
	if (hasUsed && hasLimit) {
		return `${formatAmount(meter.used!, meter.unit)} / ${formatAmount(meter.limit!, meter.unit)} used`;
	}
	if (hasUsed) {
		return `${formatAmount(meter.used!, meter.unit)} used`;
	}
	return '';
}

export function formatResetTime(resetsAt: string | null | undefined, nowMs = Date.now()): string {
	if (!resetsAt || typeof resetsAt !== 'string') {
		return '';
	}
	const targetMs = Date.parse(resetsAt);
	if (!Number.isFinite(targetMs)) {
		return '';
	}

	const diffMs = targetMs - nowMs;
	if (diffMs <= 0) {
		return 'Resets soon';
	}

	const totalMinutes = Math.floor(diffMs / 60_000);
	let rel: string;
	if (totalMinutes < 1) {
		rel = '<1m';
	} else if (totalMinutes < 60) {
		rel = `${totalMinutes}m`;
	} else {
		const totalHours = Math.floor(totalMinutes / 60);
		const remMinutes = totalMinutes % 60;
		if (totalHours < 24) {
			rel = remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
		} else {
			const days = Math.floor(totalHours / 24);
			const remHours = totalHours % 24;
			rel = remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
		}
	}

	const nowDate = new Date(nowMs);
	const targetDate = new Date(targetMs);
	const sameLocalDay =
		nowDate.getFullYear() === targetDate.getFullYear()
		&& nowDate.getMonth() === targetDate.getMonth()
		&& nowDate.getDate() === targetDate.getDate();

	let clock = '';
	try {
		clock = sameLocalDay
			? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(targetDate)
			: new Intl.DateTimeFormat(undefined, {
				month: 'short',
				day: 'numeric',
				hour: '2-digit',
				minute: '2-digit',
			}).format(targetDate);
	} catch {
		clock = targetDate.toLocaleTimeString();
	}

	return clock ? `Resets in ${rel} (${clock})` : `Resets in ${rel}`;
}

export function selectPrimaryPoolAndMeter(
	quota: QuotaStatusResponse,
	currentModelId: string,
	currentModelName: string,
): { pool: QuotaPool; meter: QuotaMeter; remainingPercent: number | null } | null {
	const poolsWithMeters = quota.pools.filter((p) => Array.isArray(p.meters) && p.meters.length > 0);
	if (poolsWithMeters.length === 0) {
		return null;
	}

	const poolsWithPercent = poolsWithMeters.filter((p) =>
		p.meters.some((m) => getMeterRemainingPercent(m) !== null),
	);
	const candidatePools = poolsWithPercent.length > 0 ? poolsWithPercent : poolsWithMeters;

	let selectedPool = candidatePools[0];
	if (candidatePools.length > 1) {
		const modelHint = `${currentModelName} ${currentModelId}`.toLowerCase();
		const isThirdPartyModel =
			/\b(claude|sonnet|opus|haiku|gpt|o1|o3|o4|codex|openai|anthropic)\b/.test(modelHint)
			|| modelHint.includes('claude')
			|| modelHint.includes('gpt');

		if (isThirdPartyModel) {
			const matched = candidatePools.find((p) =>
				/claude|gpt|3p|openai|anthropic|codex/i.test(`${p.label ?? ''} ${p.poolId}`),
			);
			if (matched) {
				selectedPool = matched;
			}
		} else {
			const matchedGemini = candidatePools.find((p) =>
				/gemini/i.test(`${p.label ?? ''} ${p.poolId}`),
			);
			if (matchedGemini) {
				selectedPool = matchedGemini;
			}
		}
	}

	const candidates = selectedPool.meters.map((meter, idx) => ({
		meter,
		idx,
		remaining: getMeterRemainingPercent(meter),
		durationHours: parseIsoDurationHours(meter.window),
		isPrimaryHint: /5h|primary|short|hour/i.test(`${meter.meterId} ${meter.label ?? ''}`),
	}));

	const percentCandidates = candidates.filter(
		(c): c is typeof c & { remaining: number } => c.remaining !== null,
	);
	if (percentCandidates.length === 0) {
		return {
			pool: selectedPool,
			meter: selectedPool.meters[0],
			remainingPercent: null,
		};
	}

	const shortest = [...percentCandidates].sort((a, b) => {
		const aDur = a.durationHours ?? Number.POSITIVE_INFINITY;
		const bDur = b.durationHours ?? Number.POSITIVE_INFINITY;
		if (aDur !== bDur) {
			return aDur - bDur;
		}
		if (a.isPrimaryHint !== b.isPrimaryHint) {
			return a.isPrimaryHint ? -1 : 1;
		}
		return a.idx - b.idx;
	})[0];

	const mostConstrained = [...percentCandidates].sort((a, b) => {
		if (a.remaining !== b.remaining) {
			return a.remaining - b.remaining;
		}
		return a.idx - b.idx;
	})[0];

	// Prefer shortest/primary window unless another meter is critically low or significantly tighter
	const useConstrained =
		mostConstrained !== shortest
		&& (
			(mostConstrained.remaining <= 15 && mostConstrained.remaining < shortest.remaining)
			|| (mostConstrained.remaining < 50 && shortest.remaining - mostConstrained.remaining >= 25)
		);

	const chosen = useConstrained ? mostConstrained : shortest;
	return {
		pool: selectedPool,
		meter: chosen.meter,
		remainingPercent: chosen.remaining,
	};
}

function buildTooltip(
	quota: QuotaStatusResponse,
	primary: { pool: QuotaPool; meter: QuotaMeter; remainingPercent: number | null },
): string {
	const lines: string[] = [];
	const poolTitle = formatPoolDisplayLabel(primary.pool);
	const windowShort = formatWindowShort(primary.meter);

	if (primary.remainingPercent !== null) {
		lines.push(
			`Usage: ${Math.round(primary.remainingPercent)}% remaining (${windowShort}) · ${poolTitle}`,
		);
	} else {
		const amount = formatMeterAmountSummary(primary.meter);
		lines.push(amount ? `Usage: ${amount} · ${poolTitle}` : `Usage · ${poolTitle}`);
	}

	for (const pool of quota.pools) {
		if (!pool.meters || pool.meters.length === 0) {
			continue;
		}
		const name = formatPoolDisplayLabel(pool);
		const summaries = pool.meters.map((m) => {
			const rem = getMeterRemainingPercent(m);
			const short = formatWindowShort(m);
			if (rem !== null) {
				return `${short} ${Math.round(rem)}%`;
			}
			const amt = formatMeterAmountSummary(m);
			return amt ? `${short} ${amt}` : short;
		});
		lines.push(`${name}: ${summaries.join(' · ')}`);
	}

	lines.push('Click for details');
	return lines.join('\n');
}

export class QuotaIndicatorController {
	private readonly anchorEl: HTMLElement;
	private readonly buttonEl: HTMLButtonElement;
	private readonly ringArcEl: SVGCircleElement;
	private readonly popoverEl: HTMLElement;

	private currentState: QuotaRenderState | null = null;
	private popoverOpen = false;
	private refreshing = false;
	private refreshTimeoutId: number | null = null;

	constructor(private readonly callbacks: QuotaControllerCallbacks) {
		this.anchorEl = document.getElementById('quota-anchor') as HTMLElement;
		this.buttonEl = document.getElementById('quota-btn') as HTMLButtonElement;
		this.ringArcEl = document.getElementById('quota-ring-arc') as unknown as SVGCircleElement;
		this.popoverEl = document.getElementById('quota-popover') as HTMLElement;

		this.ringArcEl.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(2)}`;
		this.ringArcEl.style.strokeDashoffset = '0';

		this.buttonEl.addEventListener('click', (e) => {
			e.stopPropagation();
			if (this.popoverOpen) {
				this.closePopover();
			} else {
				this.openPopover();
			}
		});
	}

	public isOpen(): boolean {
		return this.popoverOpen;
	}

	public containsTarget(node: Node | null): boolean {
		return Boolean(node && this.anchorEl.contains(node));
	}

	public closePopover(): void {
		if (!this.popoverOpen) {
			return;
		}
		this.popoverOpen = false;
		this.popoverEl.hidden = true;
		this.buttonEl.setAttribute('aria-expanded', 'false');
		this.buttonEl.classList.remove('open');
	}

	public clearRefreshing(): void {
		if (this.refreshTimeoutId !== null) {
			clearTimeout(this.refreshTimeoutId);
			this.refreshTimeoutId = null;
		}
		if (this.refreshing) {
			this.refreshing = false;
			if (this.popoverOpen && this.currentState) {
				this.renderPopover(this.currentState);
			}
		}
	}

	public update(state: QuotaRenderState): void {
		const tabChanged = Boolean(this.currentState && this.currentState.tabId !== state.tabId);
		this.currentState = state;
		if (tabChanged) {
			this.clearRefreshing();
			this.closePopover();
		}

		if (!hasDisplayableQuota(state.quota)) {
			this.clearRefreshing();
			this.closePopover();
			this.anchorEl.hidden = true;
			return;
		}

		const primary = selectPrimaryPoolAndMeter(state.quota, state.modelId, state.modelName);
		if (!primary) {
			this.clearRefreshing();
			this.closePopover();
			this.anchorEl.hidden = true;
			return;
		}

		this.anchorEl.hidden = false;

		const remaining = primary.remainingPercent;
		const fraction = remaining !== null ? Math.max(0, Math.min(1, remaining / 100)) : 1;
		const severity = getMeterSeverity(remaining, primary.meter, primary.pool);

		this.ringArcEl.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(2)}`;
		this.ringArcEl.style.strokeDashoffset = `${(RING_CIRCUMFERENCE * (1 - fraction)).toFixed(2)}`;
		this.ringArcEl.style.opacity = fraction <= 0.001 ? '0' : '1';

		this.buttonEl.dataset.severity = severity;
		this.buttonEl.dataset.exhausted = fraction <= 0.001 ? 'true' : 'false';
		const tooltip = buildTooltip(state.quota, primary);
		this.buttonEl.title = tooltip;
		const ariaValue = remaining !== null
			? `${Math.round(remaining)}% remaining (${formatWindowShort(primary.meter)})`
			: 'available';
		this.buttonEl.setAttribute('aria-label', `Usage quota: ${ariaValue}`);

		if (this.popoverOpen) {
			this.renderPopover(state);
		}
	}

	private openPopover(): void {
		if (!this.currentState || !hasDisplayableQuota(this.currentState.quota)) {
			return;
		}
		this.popoverOpen = true;
		this.renderPopover(this.currentState);
		this.popoverEl.hidden = false;
		this.buttonEl.setAttribute('aria-expanded', 'true');
		this.buttonEl.classList.add('open');
	}

	private triggerRefresh(): void {
		if (!this.currentState || this.refreshing) {
			return;
		}
		this.refreshing = true;
		if (this.refreshTimeoutId !== null) {
			clearTimeout(this.refreshTimeoutId);
		}
		this.refreshTimeoutId = window.setTimeout(() => {
			this.refreshTimeoutId = null;
			this.clearRefreshing();
		}, 15_000);
		if (this.popoverOpen) {
			this.renderPopover(this.currentState);
		}
		this.callbacks.onRefresh(this.currentState.tabId);
	}

	private renderPopover(state: QuotaRenderState): void {
		if (!hasDisplayableQuota(state.quota)) {
			this.closePopover();
			return;
		}

		const primary = selectPrimaryPoolAndMeter(state.quota, state.modelId, state.modelName);
		this.popoverEl.textContent = '';

		// Header
		const header = document.createElement('div');
		header.className = 'quota-popover-header';

		const titleWrap = document.createElement('div');
		titleWrap.className = 'quota-popover-title-wrap';

		const titleEl = document.createElement('span');
		titleEl.className = 'quota-popover-title';
		titleEl.textContent = 'Usage Quota';
		titleWrap.appendChild(titleEl);

		if (state.providerName) {
			const provEl = document.createElement('span');
			provEl.className = 'quota-popover-provider';
			provEl.textContent = state.providerName;
			titleWrap.appendChild(provEl);
		}

		header.appendChild(titleWrap);

		const refreshBtn = document.createElement('button');
		refreshBtn.type = 'button';
		refreshBtn.className = `quota-refresh-btn${this.refreshing ? ' spinning' : ''}`;
		refreshBtn.disabled = this.refreshing;
		refreshBtn.title = 'Refresh usage quota';
		refreshBtn.innerHTML =
			'<svg class="quota-refresh-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
			+ '<path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" '
			+ 'd="M13.5 8a5.5 5.5 0 1 1-1.4-3.65M13.5 2.5v2.75h-2.75" />'
			+ '</svg>'
			+ `<span>${this.refreshing ? 'Refreshing…' : 'Refresh'}</span>`;
		refreshBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.triggerRefresh();
		});
		header.appendChild(refreshBtn);

		this.popoverEl.appendChild(header);

		// Pools
		const body = document.createElement('div');
		body.className = 'quota-popover-body';

		const displayPools = state.quota.pools.filter(
			(pool) => (Array.isArray(pool.meters) && pool.meters.length > 0) || pool.state === 'unavailable' || pool.state === 'exhausted',
		);

		const percentPoolCount = displayPools.filter((p) =>
			p.meters.some((m) => getMeterRemainingPercent(m) !== null),
		).length;

		for (const pool of displayPools) {
			const poolEl = document.createElement('div');
			poolEl.className = 'quota-pool';
			const isPrimaryPool = Boolean(primary && primary.pool === pool && percentPoolCount > 1);
			if (isPrimaryPool) {
				poolEl.classList.add('primary');
			}

			const poolHeader = document.createElement('div');
			poolHeader.className = 'quota-pool-header';

			const poolName = document.createElement('span');
			poolName.className = 'quota-pool-name';
			poolName.textContent = formatPoolDisplayLabel(pool);
			if (pool.description?.trim()) {
				poolName.title = pool.description.trim();
			}
			poolHeader.appendChild(poolName);

			const poolBadges = document.createElement('div');
			poolBadges.className = 'quota-pool-badges';

			if (isPrimaryPool) {
				const activeBadge = document.createElement('span');
				activeBadge.className = 'quota-badge active';
				activeBadge.textContent = 'Active';
				poolBadges.appendChild(activeBadge);
			}

			if (pool.state === 'exhausted') {
				const stateBadge = document.createElement('span');
				stateBadge.className = 'quota-badge low';
				stateBadge.textContent = 'Exhausted';
				poolBadges.appendChild(stateBadge);
			} else if (pool.state === 'unavailable') {
				const stateBadge = document.createElement('span');
				stateBadge.className = 'quota-badge warn';
				stateBadge.textContent = 'Unavailable';
				poolBadges.appendChild(stateBadge);
			}

			if (pool.url && /^https?:\/\//i.test(pool.url.trim())) {
				const linkBtn = document.createElement('button');
				linkBtn.type = 'button';
				linkBtn.className = 'quota-link-btn';
				linkBtn.textContent = 'Manage ↗';
				linkBtn.title = pool.url.trim();
				linkBtn.addEventListener('click', (e) => {
					e.stopPropagation();
					this.callbacks.onOpenExternal(pool.url!.trim());
				});
				poolBadges.appendChild(linkBtn);
			}

			if (poolBadges.childElementCount > 0) {
				poolHeader.appendChild(poolBadges);
			}
			poolEl.appendChild(poolHeader);

			if (pool.state === 'unavailable' && pool.description?.trim()) {
				const descEl = document.createElement('div');
				descEl.className = 'quota-pool-desc';
				descEl.textContent = pool.description.trim();
				poolEl.appendChild(descEl);
			}

			const metersWrap = document.createElement('div');
			metersWrap.className = 'quota-meters';

			for (const meter of pool.meters) {
				const remaining = getMeterRemainingPercent(meter);
				const severity = getMeterSeverity(remaining, meter, pool);
				const amountSummary = formatMeterAmountSummary(meter);
				const resetText = formatResetTime(meter.resetsAt);

				const meterEl = document.createElement('div');
				meterEl.className = 'quota-meter';

				const topRow = document.createElement('div');
				topRow.className = 'quota-meter-row';

				const labelEl = document.createElement('span');
				labelEl.className = 'quota-meter-label';
				labelEl.textContent = formatMeterDisplayLabel(meter);
				topRow.appendChild(labelEl);

				const valueEl = document.createElement('span');
				valueEl.className = `quota-meter-value severity-${severity}`;
				if (remaining !== null) {
					valueEl.textContent = `${Math.round(remaining)}% left`;
				} else if (amountSummary) {
					valueEl.textContent = amountSummary;
				} else if (meter.status) {
					valueEl.textContent = meter.status;
				}
				topRow.appendChild(valueEl);
				meterEl.appendChild(topRow);

				if (remaining !== null) {
					const barTrack = document.createElement('div');
					barTrack.className = 'quota-bar-track';
					const barFill = document.createElement('div');
					barFill.className = `quota-bar-fill severity-${severity}`;
					barFill.style.width = `${Math.max(0, Math.min(100, remaining)).toFixed(1)}%`;
					barTrack.appendChild(barFill);
					meterEl.appendChild(barTrack);
				}

				const metaParts: string[] = [];
				if (resetText) {
					metaParts.push(resetText);
				}
				if (remaining !== null && amountSummary) {
					metaParts.push(amountSummary);
				}
				if (metaParts.length > 0) {
					const metaEl = document.createElement('div');
					metaEl.className = 'quota-meter-meta';
					metaEl.textContent = metaParts.join(' · ');
					meterEl.appendChild(metaEl);
				}

				metersWrap.appendChild(meterEl);
			}

			poolEl.appendChild(metersWrap);
			body.appendChild(poolEl);
		}

		this.popoverEl.appendChild(body);
	}
}
