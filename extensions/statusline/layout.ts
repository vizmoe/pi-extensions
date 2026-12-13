import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, mixColors, parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	formatCompactNumber,
	formatContextPercent,
	formatCostDisplay,
	formatCwd,
	formatDurationCompact,
	formatElapsed,
	formatModelName,
	formatPercent,
	formatResetCountdown,
	formatTokensPerSecond,
	formatTtft,
	sanitizeStatusText,
} from "./format.ts";
import {
	balanceTone,
	bankedResetTone,
	cacheHitTone,
	contextSeverityColor,
	costTone,
	ICONS,
	iconGap,
	iconLabel,
	isWideIcon,
	outputRateTone,
	paintTone,
	quotaResetTone,
	quotaSeverityColor,
	renderBar,
	renderSep,
	subagentElapsedTone,
	THINKING_LABELS,
	thinkingIcon,
	thinkingThemeColor,
	ttftTone,
} from "./icons.ts";
import { isActiveSubagentState } from "./subagents.ts";
import type {
	FooterHitBox,
	FooterHitTargetId,
	FooterInteractionState,
	ModelSnapshot,
	QuotaSnapshot,
	QuotaWindow,
	RenderedStatuslineLayout,
	StatuslineConfig,
	StatusSnapshot,
	SubagentTaskItem,
} from "./types.ts";

type DetailTier = "full" | "compact" | "minimal";
type RowZone = "left" | "center" | "right";

export interface RenderedSegment {
	id: FooterHitTargetId;
	/** Lower number = higher importance (1 = critical, 9 = auxiliary). */
	priority: number;
	zone: RowZone;
	/** Whether the segment can be dropped completely when space is exhausted. */
	droppable: boolean;
	variants: Record<DetailTier, string>;
}

export function hitBoxKey(id: FooterHitTargetId, payloadId?: string): string {
	return payloadId ? `${id}:${payloadId}` : id;
}

/** Hit-test zero-based footer-local `(x, y)` coordinates against rendered hit-boxes. */
export function findHitBox(hitBoxes: readonly FooterHitBox[], x: number, y: number): FooterHitBox | undefined {
	for (const box of hitBoxes) {
		if (box.row === y && x >= box.startCol && x < box.endCol) {
			return box;
		}
	}
	return undefined;
}

const TIER_ORDER: readonly DetailTier[] = ["full", "compact", "minimal"];
const MIN_ZONE_GAP = 2;

// Pi Radius-style smoothstep sRGB rainbow shimmer (#4d9abf -> #83ccd2 -> #f1be57 -> #f09082)
const MODEL_SHIMMER_COLORS = ["#4d9abf", "#83ccd2", "#f1be57", "#f09082"].map((hex) => parseColor(hex));
const MODEL_SHIMMER_CHARS_PER_COLOR = 4;
const MODEL_SHIMMER_CHARS_PER_SECOND = 10;

export function renderModelShimmer(theme: Theme, text: string, phaseMs: number): string {
	if (!text) return "";
	const mode = theme.getColorMode();
	const stops = MODEL_SHIMMER_COLORS;
	const cycle = stops.length * MODEL_SHIMMER_CHARS_PER_COLOR;
	const cycleMs = (cycle / MODEL_SHIMMER_CHARS_PER_SECOND) * 1000;
	const safePhaseMs = Number.isFinite(phaseMs) ? ((phaseMs % cycleMs) + cycleMs) % cycleMs : 0;
	const offset = (safePhaseMs / 1000) * MODEL_SHIMMER_CHARS_PER_SECOND;

	let result = "";
	let index = 0;
	for (const ch of text) {
		const position = (((index - offset) % cycle) + cycle) % cycle;
		const band = Math.floor(position / MODEL_SHIMMER_CHARS_PER_COLOR);
		const t = position / MODEL_SHIMMER_CHARS_PER_COLOR - band;
		const amount = t * t * (3 - 2 * t);
		const from = stops[band]!;
		const to = stops[(band + 1) % stops.length]!;
		result += foregroundAnsi(mixColors(from, to, amount, "srgb"), mode) + ch;
		index += 1;
	}
	return `${result}\x1b[39m`;
}

// ---------------------------------------------------------------------------
// Individual Segment Renderers
// Uniform regular weight (no abrupt bolding), colored Nerd Font icons, crisp hierarchy.
// ---------------------------------------------------------------------------

function buildModelSegment(theme: Theme, snap: StatusSnapshot): RenderedSegment {
	const gap = iconGap(ICONS.model);
	if (!snap.model) {
		const fallback = `${theme.fg("dim", ICONS.model)}${gap}${theme.fg("muted", "no-model")}`;
		return {
			id: "model",
			priority: 1,
			zone: "left",
			droppable: false,
			variants: { full: fallback, compact: fallback, minimal: fallback },
		};
	}

	const { provider, id, availableProviderCount } = snap.model;
	const icon = theme.fg("accent", ICONS.model);
	const phaseMs = snap.shimmerPhaseMs ?? snap.nowMs;
	const fullLabel = formatModelName(provider, id, availableProviderCount, "full");
	const compactLabel = formatModelName(provider, id, availableProviderCount, "compact");
	const minimalLabel = formatModelName(provider, id, availableProviderCount, "minimal");

	return {
		id: "model",
		priority: 1,
		zone: "left",
		droppable: false,
		variants: {
			full: `${icon}${gap}${renderModelShimmer(theme, fullLabel, phaseMs)}`,
			compact: `${icon}${gap}${renderModelShimmer(theme, compactLabel, phaseMs)}`,
			minimal: `${icon}${gap}${renderModelShimmer(theme, minimalLabel, phaseMs)}`,
		},
	};
}

function buildThinkingSegment(theme: Theme, snap: StatusSnapshot): RenderedSegment | undefined {
	if (!snap.model?.reasoning) return undefined;
	const level = snap.model.thinkingLevel;
	const color = thinkingThemeColor(level);
	const icon = thinkingIcon(level);
	const label = THINKING_LABELS[level];
	const gap = iconGap(icon);

	return {
		id: "thinking",
		priority: 3,
		zone: "left",
		droppable: true,
		variants: {
			full: `${theme.fg(color, icon)}${gap}${theme.fg(color, label)}`,
			compact: `${theme.fg(color, icon)}${gap}${theme.fg(color, label)}`,
			minimal: theme.fg(color, icon),
		},
	};
}

function buildContextSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["context"],
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.context) return undefined;
	const { tokens, contextWindow, percent } = snap.context;
	if (contextWindow <= 0 && tokens === null) return undefined;

	const tone = contextSeverityColor(percent);
	const icon = paintTone(theme, tone, ICONS.context);
	const gap = iconGap(ICONS.context);
	const winStr = contextWindow > 0 ? formatCompactNumber(contextWindow) : "?";
	const compactCount = snap.context.compactionCount ?? 0;
	const compactBadge =
		compactCount > 0 ? ` ${paintTone(theme, compactCount >= 3 ? "muted" : "dim", `c${compactCount}`)}` : "";

	if (percent === null || tokens === null) {
		const ratio = theme.fg("muted", `?/${winStr}`);
		const pct = theme.fg("dim", "(?)");
		return {
			id: "context",
			priority: 1,
			zone: "left",
			droppable: false,
			variants: {
				full: `${icon}${gap}${ratio} ${pct}${compactBadge}`,
				compact: `${icon}${gap}${ratio} ${pct}`,
				minimal: `${icon}${gap}${theme.fg("muted", "?")}`,
			},
		};
	}

	// Highlight ratio itself once context pressure rises (>=60%)
	const ratioTone = percent >= 60 ? tone : "text";
	const ratioText = paintTone(theme, ratioTone, `${formatCompactNumber(tokens)}/${winStr}`);
	const pctText = paintTone(theme, tone, `(${formatContextPercent(percent)})`);
	const bar = cfg.showBar ? `${renderBar(theme, percent, cfg.barWidth, tone)} ` : "";

	return {
		id: "context",
		priority: 1,
		zone: "left",
		droppable: false,
		variants: {
			full: `${icon}${gap}${bar}${ratioText} ${pctText}${compactBadge}`,
			compact: `${icon}${gap}${ratioText} ${pctText}`,
			minimal: `${icon}${gap}${paintTone(theme, tone, formatContextPercent(percent))}`,
		},
	};
}

function buildFastModeSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["fastMode"],
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.fastMode?.supported) return undefined;
	const icon = snap.fastMode.enabled ? paintTone(theme, "amber", ICONS.fastModeOn) : theme.fg("dim", ICONS.fastModeOff);
	return {
		id: "fast_mode",
		priority: 4,
		zone: "left",
		droppable: true,
		variants: {
			full: icon,
			compact: icon,
			minimal: icon,
		},
	};
}

function pickMostConstrainedWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
	if (windows.length === 0) return undefined;
	return windows.reduce((best, win) => (win.remainingPercent < best.remainingPercent ? win : best));
}

function formatWindowReset(win: QuotaWindow, cfg: StatuslineConfig["quota"], nowMs: number): string | undefined {
	if (!cfg.showResetTime || win.resetsAtMs === undefined) return undefined;
	// Continuous token buckets refill automatically; omit stale "now" countdown once elapsed.
	if (win.discipline === "token_bucket" && win.resetsAtMs <= nowMs) return undefined;
	return formatResetCountdown(win.resetsAtMs, nowMs);
}

function formatQuotaWindowFull(
	theme: Theme,
	win: QuotaWindow,
	cfg: StatuslineConfig["quota"],
	nowMs: number,
	includeBar: boolean,
): string {
	const tone = quotaSeverityColor(win.remainingPercent);
	const pctValue = cfg.display === "remaining" ? win.remainingPercent : win.usedPercent;
	const bar = includeBar && cfg.showBar ? `${renderBar(theme, pctValue, cfg.barWidth, tone)} ` : "";
	const pctStr = paintTone(theme, tone, formatPercent(pctValue));
	const label = theme.fg("muted", win.label);
	const reset = formatWindowReset(win, cfg, nowMs);
	const resetTone = quotaResetTone(win.remainingPercent, win.resetsAtMs, nowMs);
	const resetStr = reset ? ` ${paintTone(theme, resetTone, iconLabel(ICONS.reset, reset))}` : "";
	return `${label} ${bar}${pctStr}${resetStr}`;
}

function formatQuotaWindowCompact(
	theme: Theme,
	win: QuotaWindow,
	cfg: StatuslineConfig["quota"],
	nowMs: number,
): string {
	const tone = quotaSeverityColor(win.remainingPercent);
	const pctValue = cfg.display === "remaining" ? win.remainingPercent : win.usedPercent;
	const pctStr = paintTone(theme, tone, formatPercent(pctValue));
	const reset = formatWindowReset(win, cfg, nowMs);
	const resetTone = quotaResetTone(win.remainingPercent, win.resetsAtMs, nowMs);
	const resetStr = reset ? ` ${paintTone(theme, resetTone, iconLabel(ICONS.reset, reset))}` : "";
	return `${theme.fg("muted", win.label)} ${pctStr}${resetStr}`;
}

function formatGroupPeerCompact(
	theme: Theme,
	peer: QuotaSnapshot,
	cfg: StatuslineConfig["quota"],
	nowMs: number,
): string | undefined {
	const primary = pickMostConstrainedWindow(peer.windows);
	if (!primary && peer.balance) {
		const bTone = balanceTone(peer.balanceAmount ?? peer.balance);
		const balIcon = paintTone(theme, bTone === "text" ? "success" : bTone, ICONS.balance);
		return `${balIcon}${iconGap(ICONS.balance)}${theme.fg("muted", peer.providerLabel)} ${paintTone(theme, bTone, peer.balance)}`;
	}
	if (!primary) return undefined;
	const tone = quotaSeverityColor(primary.remainingPercent);
	const pctValue = cfg.display === "remaining" ? primary.remainingPercent : primary.usedPercent;
	const reset = formatWindowReset(primary, cfg, nowMs);
	const resetTone = quotaResetTone(primary.remainingPercent, primary.resetsAtMs, nowMs);
	const resetStr = reset ? ` ${paintTone(theme, resetTone, iconLabel(ICONS.reset, reset))}` : "";
	return `${paintTone(theme, tone, ICONS.quota)}${iconGap(ICONS.quota)}${theme.fg("muted", peer.providerLabel)} ${theme.fg("muted", primary.label)} ${paintTone(theme, tone, formatPercent(pctValue))}${resetStr}`;
}

function buildQuotaSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["quota"],
	zone: RowZone = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.quota) return undefined;
	const q: QuotaSnapshot = snap.quota;
	if (!cfg.showRateLimits && q.kind === "rate_limit") return undefined;
	const primary = pickMostConstrainedWindow(q.windows);

	const iconTone = primary ? quotaSeverityColor(primary.remainingPercent) : "success";
	const icon = paintTone(theme, q.stale ? "dim" : iconTone, ICONS.quota);
	const quotaGap = iconGap(ICONS.quota);
	const staleTag = q.stale ? theme.fg("dim", "~") : "";
	const routeBadge = q.viaLastServed ? `${theme.fg("muted", ICONS.route)}${iconGap(ICONS.route)}` : "";
	const providerTag = `${routeBadge}${theme.fg("muted", q.providerLabel)}`;

	// Format secondary peers in a routing group (shown in full tier when space permits)
	const peerParts = (q.groupPeers ?? [])
		.slice(0, 2)
		.map((peer) => formatGroupPeerCompact(theme, peer, cfg, snap.nowMs))
		.filter((s): s is string => s !== undefined);
	const peersSuffix = peerParts.length > 0 ? `${renderSep(theme)}${peerParts.join(renderSep(theme))}` : "";

	// Balance-only or spend-accrual-only provider (e.g. DeepSeek ¥174.96, OpenRouter $11.55, Baseten 1.2k/30d)
	if (!primary && q.balance) {
		const bTone = q.stale ? "dim" : balanceTone(q.balanceAmount ?? q.balance);
		const balIcon = paintTone(theme, bTone === "text" ? "success" : bTone, ICONS.balance);
		const balGap = iconGap(ICONS.balance);
		const bal = paintTone(theme, bTone, q.balance);
		return {
			id: "quota",
			priority: 2,
			zone,
			droppable: true,
			variants: {
				full: `${balIcon}${balGap}${providerTag} ${bal}${staleTag}${peersSuffix}`,
				compact: `${balIcon}${balGap}${routeBadge}${bal}${staleTag}`,
				minimal: `${balIcon}${balGap}${bal}`,
			},
		};
	}

	if (!primary) return undefined;

	// Full tier: up to 2 windows + optional extra credits & banked reset cards + group peers
	const visibleWindows = q.windows.slice(0, 2);
	const winParts = visibleWindows.map((win, idx) =>
		formatQuotaWindowFull(theme, win, cfg, snap.nowMs, visibleWindows.length === 1 || idx === 0),
	);
	const extras: string[] = [];
	if (q.balance && visibleWindows.length === 1) {
		const bTone = balanceTone(q.balanceAmount ?? q.balance);
		const balIconTone = bTone === "text" ? "syntaxString" : bTone;
		const balTextTone = bTone === "text" ? "muted" : bTone;
		extras.push(
			`${paintTone(theme, balIconTone, ICONS.balance)}${iconGap(ICONS.balance)}${paintTone(theme, balTextTone, q.balance)}`,
		);
	}
	if (q.resetCards && q.resetCards > 0) {
		const resetTone = bankedResetTone(q.resetCardExpiresAtMs, snap.nowMs);
		const exp = cfg.showResetTime ? formatResetCountdown(q.resetCardExpiresAtMs, snap.nowMs) : undefined;
		const expText = exp ? ` (${exp})` : "";
		extras.push(paintTone(theme, resetTone, iconLabel(ICONS.resetCard, `${q.resetCards}${expText}`)));
	}
	const extraText = extras.length > 0 ? `  ${extras.join("  ")}` : "";

	// Compact tier: most constrained window + reset countdown (single active member)
	const compactWin = formatQuotaWindowCompact(theme, primary, cfg, snap.nowMs);

	// Minimal tier: icon + percentage (+ reset countdown)
	const pctValue = cfg.display === "remaining" ? primary.remainingPercent : primary.usedPercent;
	const minTone = quotaSeverityColor(primary.remainingPercent);
	const minPct = paintTone(theme, minTone, formatPercent(pctValue));
	const minReset = formatWindowReset(primary, cfg, snap.nowMs);
	const minResetTone = quotaResetTone(primary.remainingPercent, primary.resetsAtMs, snap.nowMs);
	const minimal = minReset
		? `${icon}${quotaGap}${minPct} ${paintTone(theme, minResetTone, iconLabel(ICONS.reset, minReset))}`
		: `${icon}${quotaGap}${minPct}`;

	return {
		id: "quota",
		priority: 2,
		zone,
		droppable: true,
		variants: {
			full: `${icon}${quotaGap}${providerTag} ${winParts.join(theme.fg("dim", " | "))}${extraText}${staleTag}${peersSuffix}`,
			compact: `${icon}${quotaGap}${compactWin}${staleTag}`,
			minimal,
		},
	};
}

function buildTokensPerSecondSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["tokensPerSecond"],
	zone: RowZone = "center",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.outputRate) return undefined;
	const { tokensPerSecond } = snap.outputRate;
	if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return undefined;

	const rateTone = outputRateTone(tokensPerSecond);
	const iconTone = rateTone === "text" ? "syntaxVariable" : rateTone;
	const icon = paintTone(theme, iconTone, ICONS.speed);
	const gap = iconGap(ICONS.speed);
	const fullVal = formatTokensPerSecond(tokensPerSecond, false);
	const compactVal = formatTokensPerSecond(tokensPerSecond, true);
	const rawNum = tokensPerSecond < 10 ? tokensPerSecond.toFixed(1) : `${Math.round(tokensPerSecond)}`;

	const numPart = fullVal.replace(/(tok\/s|t\/s)$/, "");
	const unitPart = fullVal.slice(numPart.length);
	const compactNum = compactVal.replace(/(tok\/s|t\/s)$/, "");
	const compactUnit = compactVal.slice(compactNum.length);

	return {
		id: "tokens_per_second",
		priority: 5,
		zone,
		droppable: true,
		variants: {
			full: `${icon}${gap}${paintTone(theme, rateTone, numPart)} ${theme.fg("dim", unitPart)}`,
			compact: `${icon}${gap}${paintTone(theme, rateTone, compactNum)}${theme.fg("dim", compactUnit)}`,
			minimal: `${icon}${gap}${paintTone(theme, rateTone, rawNum)}${theme.fg("dim", "t/s")}`,
		},
	};
}

function buildTtftSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["ttft"],
	zone: RowZone = "left",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.ttft) return undefined;
	const { ttftMs, stallCount, stallDurationMs } = snap.ttft;
	const val = formatTtft(ttftMs);
	if (!val) return undefined;

	const tone = ttftTone(ttftMs);
	const iconTone = tone === "text" ? "mdLink" : tone;
	const icon = paintTone(theme, iconTone, ICONS.ttft);
	const gap = iconGap(ICONS.ttft);
	const valText = paintTone(theme, tone, val);
	const unitFull = theme.fg("dim", "ttft");

	// Management by Exception: surface mid-stream stall cue only when stalls occurred
	let stallFull = "";
	let stallCompact = "";
	if (stallCount > 0 && stallDurationMs > 0) {
		const stallDur = formatDurationCompact(stallDurationMs);
		if (stallDur) {
			const warnIcon = paintTone(theme, "amber", ICONS.warning);
			const warnGap = iconGap(ICONS.warning);
			const countPrefix = stallCount > 1 ? `${stallCount}x ` : "";
			stallFull = `${renderSep(theme)}${warnIcon}${warnGap}${paintTone(theme, "amber", `${countPrefix}${stallDur}`)}`;
			stallCompact = ` ${warnIcon}${warnGap}${paintTone(theme, "amber", stallDur)}`;
		}
	}

	return {
		id: "ttft",
		priority: 5,
		zone,
		droppable: true,
		variants: {
			full: `${icon}${gap}${valText} ${unitFull}${stallFull}`,
			compact: `${icon}${gap}${valText}${stallCompact}`,
			minimal: `${icon}${gap}${valText}`,
		},
	};
}

function formatRoundPrefix(theme: Theme, userRounds: number | undefined): string {
	if (!userRounds || userRounds <= 0) return "";
	const badge = `R${userRounds}`;
	return `${theme.fg("syntaxVariable", badge)}${renderSep(theme)}`;
}

function buildExecutionSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["execution"],
	showRounds: boolean,
	zone: RowZone = "left",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.execution) return undefined;
	const e = snap.execution;
	const elapsed = formatElapsed(e.startedAtMs, snap.nowMs);
	const roundPrefix = formatRoundPrefix(theme, showRounds ? snap.sessionTotal.userRounds : undefined);
	const turnLabel = e.turnNumber > 0 ? `${e.turnNumber}t` : "";
	const turnPrefix = turnLabel ? `${theme.fg("text", turnLabel)} ` : "";

	let icon: string = ICONS.spinner;
	let tone: import("./icons.ts").SemanticTone = "accent";
	let phaseLabel = "prefill";
	let minPhaseLabel = "prefill";

	switch (e.phase) {
		case "prefill":
			icon = ICONS.spinner;
			tone = "accent";
			phaseLabel = "prefill";
			minPhaseLabel = "prefill";
			break;
		case "thinking":
			icon = snap.model ? thinkingIcon(snap.model.thinkingLevel) : ICONS.thinkingHigh;
			tone = snap.model ? thinkingThemeColor(snap.model.thinkingLevel) : "accent";
			phaseLabel = "thinking";
			minPhaseLabel = "think";
			break;
		case "streaming":
			icon = ICONS.speed;
			tone = "success";
			phaseLabel = "streaming";
			minPhaseLabel = "stream";
			break;
		case "tool_exec": {
			const toolElapsedSec =
				e.primaryToolStartedAtMs !== undefined
					? Math.floor(Math.max(0, snap.nowMs - e.primaryToolStartedAtMs) / 1000)
					: 0;
			const isLong = toolElapsedSec >= 30;
			const toolName = truncatePlainAscii(e.primaryToolName ?? "tool", 18);
			const fanOut = e.activeToolCount > 1 ? ` x${e.activeToolCount}` : "";
			const hangDur =
				isLong && e.primaryToolStartedAtMs !== undefined
					? ` (${formatElapsed(e.primaryToolStartedAtMs, snap.nowMs)})`
					: "";
			icon = ICONS.tool;
			tone = isLong ? "amber" : "mdLink";
			phaseLabel = `${toolName}${fanOut}${hangDur}`;
			minPhaseLabel = `${truncatePlainAscii(e.primaryToolName ?? "tool", 10)}${fanOut}`;
			break;
		}
		case "compacting":
			icon = ICONS.autoCompact;
			tone = "amber";
			phaseLabel = e.compactionReason === "overflow" ? "compacting (overflow)" : "compacting";
			minPhaseLabel = "compact";
			break;
		case "retrying": {
			const statusPart = e.retryHttpStatus ? `${e.retryHttpStatus} ` : "";
			const attemptPart = e.retryCount > 1 ? ` #${e.retryCount}` : "";
			const waitPart =
				e.retryAfterAtMs !== undefined && e.retryAfterAtMs > snap.nowMs
					? ` (${formatElapsed(snap.nowMs, e.retryAfterAtMs)})`
					: "";
			icon = ICONS.reset;
			tone = e.retryCount >= 3 ? "error" : "amber";
			phaseLabel = `${statusPart}retry${attemptPart}${waitPart}`;
			minPhaseLabel = `${statusPart}retry`;
			break;
		}
		case "awaiting_input":
			icon = ICONS.warning;
			tone = "amber";
			phaseLabel = e.promptKind ? `input (${e.promptKind})` : "input";
			minPhaseLabel = "input";
			break;
	}

	const gap = iconGap(icon);
	const errFullLabel = e.toolErrorCount > 0 ? iconLabel(ICONS.warning, `${e.toolErrorCount} err`) : "";
	const errFull = errFullLabel ? ` ${paintTone(theme, "amber", errFullLabel)}` : "";
	const errCompactLabel = e.toolErrorCount > 0 ? `${e.toolErrorCount}e` : "";
	const errCompact = errCompactLabel ? ` ${paintTone(theme, "amber", errCompactLabel)}` : "";

	let mailFull = "";
	if (e.queuedSteerCount > 0 || e.queuedFollowUpCount > 0) {
		let mailLabel = `queued ${e.queuedFollowUpCount}`;
		if (e.queuedSteerCount > 0 && e.queuedFollowUpCount > 0) {
			mailLabel = `steer ${e.queuedSteerCount}, +${e.queuedFollowUpCount}`;
		} else if (e.queuedSteerCount > 0) {
			mailLabel = `steer ${e.queuedSteerCount}`;
		}
		mailFull = ` ${theme.fg("syntaxVariable", iconLabel(ICONS.queued, mailLabel))}`;
	}

	const headFull = `${paintTone(theme, tone, icon)}${gap}${roundPrefix}${turnPrefix}${paintTone(theme, tone, phaseLabel)}`;
	const headCompact = `${paintTone(theme, tone, icon)}${gap}${roundPrefix}${turnPrefix}${paintTone(theme, tone, minPhaseLabel)}`;
	const elapsedStr = theme.fg("dim", elapsed);
	const minHead = turnLabel ? theme.fg("text", turnLabel) : paintTone(theme, tone, minPhaseLabel);

	return {
		id: "execution",
		priority: 2,
		zone,
		droppable: false,
		variants: {
			full: `${headFull} ${elapsedStr}${errFull}${mailFull}`,
			compact: `${headCompact} ${elapsedStr}${errCompact}`,
			minimal: `${paintTone(theme, tone, icon)}${gap}${roundPrefix}${minHead} ${elapsedStr}`,
		},
	};
}

function buildLastRoundSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["lastRound"],
	showRounds: boolean,
	zone: RowZone = "center",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.lastRound) return undefined;
	const r = snap.lastRound;
	const icon = theme.fg("mdLink", ICONS.lastRound);
	const gap = iconGap(ICONS.lastRound);
	const roundPrefix = formatRoundPrefix(theme, showRounds ? snap.sessionTotal.userRounds : undefined);
	const hideZeroCost =
		r.outcome === "aborted" && r.cost <= 0 && r.input <= 0 && r.output <= 0 && r.cacheRead <= 0 && r.cacheWrite <= 0;
	const costStr = hideZeroCost
		? ""
		: paintTone(theme, costTone(r.cost, "round"), formatCostDisplay(r.cost, r.costEstimated));
	const costPart = costStr ? ` ${costStr}` : "";
	const durStr = cfg.showDuration && r.durationMs ? formatDurationCompact(r.durationMs) : "";
	const durPart = durStr ? ` ${theme.fg("dim", durStr)}` : "";
	const turnsLabel = r.responses > 1 ? `${r.responses}t` : "";
	const turnsPart = turnsLabel ? ` ${theme.fg("dim", turnsLabel)}` : "";
	const toolErrCount = r.toolErrors && r.toolErrors > 0 ? r.toolErrors : 0;
	const toolErrFullLabel = toolErrCount > 0 ? iconLabel(ICONS.warning, `${toolErrCount} err`) : "";
	const toolErrFull = toolErrFullLabel ? ` ${paintTone(theme, "amber", toolErrFullLabel)}` : "";
	const toolErrCompactLabel = toolErrCount > 0 ? `${toolErrCount}e` : "";
	const toolErrCompact = toolErrCompactLabel ? ` ${paintTone(theme, "amber", toolErrCompactLabel)}` : "";

	let outcomeMark = "";
	if (r.outcome === "truncated") {
		outcomeMark = ` ${theme.fg("error", "trunc")}`;
	} else if (r.outcome === "error") {
		outcomeMark = ` ${theme.fg("error", "err")}`;
	} else if (r.outcome === "aborted") {
		outcomeMark = ` ${paintTone(theme, "amber", "aborted")}`;
	} else if (r.outcome === "running") {
		outcomeMark = ` ${paintTone(theme, "amber", ICONS.spinner)}`;
	}

	const inPart = `${theme.fg("mdLink", ICONS.tokenIn)}${iconGap(ICONS.tokenIn)}${theme.fg("dim", formatCompactNumber(r.input))}`;
	const outPart = `${theme.fg("success", ICONS.tokenOut)}${iconGap(ICONS.tokenOut)}${theme.fg("dim", formatCompactNumber(r.output))}`;
	const tokenParts = [inPart, outPart];
	if (cfg.showCache && r.cacheRead > 0) {
		const hitTone = cacheHitTone(r.cacheRead, r.input, r.cacheWrite);
		tokenParts.push(
			`${paintTone(theme, hitTone, ICONS.cacheRead)}${iconGap(ICONS.cacheRead)}${paintTone(theme, hitTone === "success" ? "success" : "dim", formatCompactNumber(r.cacheRead))}`,
		);
	}
	if (cfg.showCache && r.cacheWrite > 0) {
		tokenParts.push(
			`${theme.fg("accent", ICONS.cacheWrite)}${iconGap(ICONS.cacheWrite)}${theme.fg("dim", formatCompactNumber(r.cacheWrite))}`,
		);
	}

	const minimalBody = hideZeroCost ? `${durPart}${outcomeMark}`.trimStart() : `${costStr}${durPart}${outcomeMark}`;

	return {
		id: "last_round",
		priority: 4,
		zone,
		droppable: true,
		variants: {
			full: `${icon}${gap}${roundPrefix}${tokenParts.join(" ")}${costPart}${durPart}${turnsPart}${toolErrFull}${outcomeMark}`,
			compact: `${icon}${gap}${roundPrefix}${inPart} ${outPart}${costPart}${durPart}${turnsPart}${toolErrCompact}${outcomeMark}`,
			minimal: `${icon}${gap}${roundPrefix}${minimalBody}`,
		},
	};
}

function buildRoundsSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["sessionTotal"],
	zone: RowZone = "left",
): RenderedSegment | undefined {
	if (!cfg.enabled) return undefined;
	const rounds = snap.sessionTotal.userRounds;
	if (!rounds || rounds <= 0) return undefined;

	const label = theme.fg("dim", `R${rounds}`);
	const full = `${theme.fg("syntaxVariable", ICONS.rounds)}${iconGap(ICONS.rounds)}${label}`;
	return {
		id: "rounds",
		priority: 4,
		zone,
		droppable: true,
		variants: {
			full,
			compact: full,
			minimal: label,
		},
	};
}

function buildBtwSegment(theme: Theme, snap: StatusSnapshot, zone: RowZone = "right"): RenderedSegment | undefined {
	const s = snap.sessionTotal;
	const streaming = s.btwStreaming ?? 0;
	const unread = s.btwUnread ?? 0;
	const hasDraft = s.btwHasDraft === true;
	if (streaming <= 0 && unread <= 0 && !hasDraft) return undefined;

	let full: string;
	let compact: string;
	if (streaming > 0) {
		const label = streaming > 1 ? `btw x${streaming}` : "btw";
		full = `${theme.fg("accent", ICONS.spinner)}${iconGap(ICONS.spinner)}${theme.fg("accent", label)}`;
		compact = full;
	} else if (unread > 0) {
		const label = unread > 1 ? `btw (${unread})` : "btw ready";
		full = `${theme.fg("success", ICONS.clean)}${iconGap(ICONS.clean)}${theme.fg("accent", label)}`;
		compact = `${theme.fg("success", ICONS.clean)}${iconGap(ICONS.clean)}${theme.fg("accent", unread > 1 ? `btw:${unread}` : "btw")}`;
	} else {
		full = `${theme.fg("accent", ICONS.rounds)}${iconGap(ICONS.rounds)}${theme.fg("muted", "btw draft")}`;
		compact = `${theme.fg("accent", ICONS.rounds)}${iconGap(ICONS.rounds)}${theme.fg("muted", "btw")}`;
	}

	return {
		id: "btw",
		priority: 3,
		zone,
		droppable: true,
		variants: { full, compact, minimal: compact },
	};
}

function buildSessionTotalSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["sessionTotal"],
	zone: RowZone = "center",
): RenderedSegment | undefined {
	if (!cfg.enabled) return undefined;
	const s = snap.sessionTotal;
	if (s.totalTokens <= 0 && s.cost <= 0) return undefined;

	const spendTone = costTone(s.cost, "session");
	const icon = paintTone(theme, spendTone === "text" ? "syntaxString" : spendTone, ICONS.sessionTotal);
	const gap = iconGap(ICONS.sessionTotal);
	const costStr = paintTone(theme, spendTone, formatCostDisplay(s.cost, s.costEstimated));

	const fullText = cfg.showTokens
		? `${icon}${gap}${theme.fg("dim", formatCompactNumber(s.totalTokens))}  ${costStr}`
		: `${icon}${gap}${costStr}`;

	return {
		id: "session_total",
		priority: 4,
		zone,
		droppable: true,
		variants: {
			full: fullText,
			compact: `${icon}${gap}${costStr}`,
			minimal: `${icon}${gap}${costStr}`,
		},
	};
}

function buildCwdSegment(theme: Theme, snap: StatusSnapshot, enabled: boolean): RenderedSegment | undefined {
	if (!enabled || !snap.cwd) return undefined;
	const icon = theme.fg("mdLink", ICONS.folder);
	const gap = iconGap(ICONS.folder);
	const fullPath = formatCwd(snap.cwd, "full");
	const shortPath = formatCwd(snap.cwd, "compact");
	const sessionSuffix = snap.sessionName
		? ` ${theme.fg("accent", ICONS.sessionTag)}${iconGap(ICONS.sessionTag)}${theme.fg("dim", snap.sessionName)}`
		: "";

	return {
		id: "cwd",
		priority: 7,
		zone: "left",
		droppable: true,
		variants: {
			full: `${icon}${gap}${theme.fg("muted", fullPath)}${sessionSuffix}`,
			compact: `${icon}${gap}${theme.fg("muted", shortPath)}`,
			minimal: `${icon}${gap}${theme.fg("muted", shortPath)}`,
		},
	};
}

function buildGitFullFlags(theme: Theme, g: StatusSnapshot["git"], cfg: StatuslineConfig["git"]): string {
	const flags: string[] = [];
	if (g.conflicted > 0) flags.push(theme.fg("error", iconLabel(ICONS.warning, String(g.conflicted))));
	if (g.staged > 0) flags.push(theme.fg("toolDiffAdded", iconLabel(ICONS.staged, String(g.staged))));
	if (g.unstaged > 0) flags.push(paintTone(theme, "amber", iconLabel(ICONS.unstaged, String(g.unstaged))));
	if (cfg.showUntracked && g.untracked > 0) {
		flags.push(theme.fg("muted", iconLabel(ICONS.untracked, String(g.untracked))));
	}
	if (cfg.showAheadBehind && g.aheadBehindTruncated) {
		flags.push(theme.fg("dim", iconLabel(ICONS.ahead, "?")));
		flags.push(theme.fg("dim", iconLabel(ICONS.behind, "?")));
	} else {
		if (cfg.showAheadBehind && g.ahead > 0) flags.push(theme.fg("mdLink", iconLabel(ICONS.ahead, String(g.ahead))));
		if (cfg.showAheadBehind && g.behind > 0) {
			flags.push(paintTone(theme, "amber", iconLabel(ICONS.behind, String(g.behind))));
		}
	}
	if (g.scanTruncated || (g.unhashedLargeCount ?? 0) > 0) {
		flags.push(theme.fg("dim", "~?"));
	}
	if (flags.length > 0) return `  ${flags.join("  ")}`;
	return g.scanned ? ` ${theme.fg("success", ICONS.clean)}` : "";
}

function buildGitCompactSuffix(
	theme: Theme,
	g: StatusSnapshot["git"],
	cfg: StatuslineConfig["git"],
	dirtyTotal: number,
): string {
	const parts: string[] = [];
	if (g.conflicted > 0) parts.push(theme.fg("error", iconLabel(ICONS.warning, String(g.conflicted))));
	else if (dirtyTotal > 0) parts.push(paintTone(theme, "amber", iconLabel(ICONS.unstaged, String(dirtyTotal))));
	if (cfg.showAheadBehind && g.aheadBehindTruncated) {
		parts.push(theme.fg("dim", iconLabel(ICONS.ahead, "?")));
		parts.push(theme.fg("dim", iconLabel(ICONS.behind, "?")));
	} else {
		if (cfg.showAheadBehind && g.ahead > 0) parts.push(theme.fg("mdLink", iconLabel(ICONS.ahead, String(g.ahead))));
		if (cfg.showAheadBehind && g.behind > 0) {
			parts.push(paintTone(theme, "amber", iconLabel(ICONS.behind, String(g.behind))));
		}
	}
	if (g.scanTruncated || (g.unhashedLargeCount ?? 0) > 0) {
		parts.push(theme.fg("dim", "~?"));
	}
	if (parts.length > 0) return ` ${parts.join(" ")}`;
	return g.scanned ? ` ${theme.fg("success", ICONS.clean)}` : "";
}

function buildGitMinDirty(
	theme: Theme,
	g: StatusSnapshot["git"],
	hasConflictOrOp: boolean,
	dirtyTotal: number,
): string {
	if (hasConflictOrOp) return ` ${theme.fg("error", ICONS.warning)}`;
	if (dirtyTotal > 0) return ` ${paintTone(theme, "amber", ICONS.unstaged)}`;
	if (g.scanTruncated || (g.unhashedLargeCount ?? 0) > 0) return ` ${theme.fg("dim", "~?")}`;
	return g.scanned ? ` ${theme.fg("success", ICONS.clean)}` : "";
}

function buildGitWorktreeBadges(
	theme: Theme,
	g: StatusSnapshot["git"],
	cfg: StatuslineConfig["git"],
	minDirty: string,
): { full: string; compact: string; minimal: string } {
	if (!cfg.showWorktree) return { full: "", compact: "", minimal: "" };
	const wtIcon = theme.fg("syntaxVariable", ICONS.worktree);
	const wtGap = iconGap(ICONS.worktree);
	if (!g.isWorktree) {
		const full =
			g.linkedWorktreeCount > 0 ? `  ${wtIcon}${wtGap}${theme.fg("muted", String(g.linkedWorktreeCount))}` : "";
		return { full, compact: "", minimal: "" };
	}

	const lockIcon = paintTone(theme, "amber", ICONS.lock);
	const countText = g.linkedWorktreeCount > 1 ? theme.fg("dim", `(${g.linkedWorktreeCount})`) : "";
	const minimal = `${minDirty ? "  " : " "}${wtIcon}`;
	if (g.mainRepoName) {
		const repoText = theme.fg("muted", g.mainRepoName);
		const countPart = countText ? ` ${countText}` : "";
		const lockPart = g.worktreeLocked ? ` ${lockIcon}` : "";
		return {
			full: `  ${wtIcon}${wtGap}${repoText}${countPart}${lockPart}`,
			compact: `  ${wtIcon}${wtGap}${repoText}${lockPart}`,
			minimal,
		};
	}

	const countPart = countText ? `${wtGap}${countText}` : "";
	const lockSep = countText ? " " : wtGap;
	const lockPart = g.worktreeLocked ? `${lockSep}${lockIcon}` : "";
	const compactLock = g.worktreeLocked ? `${wtGap}${lockIcon}` : "";
	return {
		full: `  ${wtIcon}${countPart}${lockPart}`,
		compact: `  ${wtIcon}${compactLock}`,
		minimal,
	};
}

function buildGitSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["git"],
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.git.isRepo || !snap.git.branch) return undefined;
	const g = snap.git;
	const dirtyTotal = g.staged + g.unstaged + g.untracked + g.conflicted;
	const hasConflictOrOp = g.conflicted > 0 || g.operation !== undefined;

	let iconTone: "error" | "amber" | "success" = "success";
	if (hasConflictOrOp) iconTone = "error";
	else if (dirtyTotal > 0) iconTone = "amber";

	let branchTone: "error" | "amber" | "text" = "text";
	if (hasConflictOrOp) branchTone = "error";
	else if (g.detached) branchTone = "amber";

	const rawIcon = g.detached ? ICONS.detached : ICONS.branch;
	const icon = paintTone(theme, iconTone, rawIcon);
	const gap = iconGap(rawIcon);
	const branchText = paintTone(theme, branchTone, snap.git.branch);
	const opBadge = g.operation ? ` ${theme.fg("error", iconLabel(ICONS.merge, g.operation.toUpperCase()))}` : "";

	const fullFlags = buildGitFullFlags(theme, g, cfg);
	const compactSuffix = buildGitCompactSuffix(theme, g, cfg, dirtyTotal);
	const minDirty = buildGitMinDirty(theme, g, hasConflictOrOp, dirtyTotal);
	const wt = buildGitWorktreeBadges(theme, g, cfg, minDirty);

	return {
		id: "git",
		priority: 3,
		zone: "left",
		droppable: true,
		variants: {
			full: `${icon}${gap}${branchText}${opBadge}${fullFlags}${wt.full}`,
			compact: `${icon}${gap}${branchText}${opBadge}${compactSuffix}${wt.compact}`,
			minimal: `${icon}${gap}${branchText}${minDirty}${wt.minimal}`,
		},
	};
}

const PATH_ORIENTED_TOOLS = new Set(["read", "write", "edit", "ls", "find"]);

function fitToolArgsToBudget(toolName: string, rawArgs: string, maxCols: number): string | undefined {
	if (maxCols < 4 || !rawArgs) return undefined;
	if (visibleWidth(rawArgs) <= maxCols) return rawArgs;

	if (PATH_ORIENTED_TOOLS.has(toolName.toLowerCase())) {
		const segments = rawArgs.split("/").filter(Boolean);
		if (segments.length >= 2) {
			const candidates: string[] = [];
			if (segments.length >= 4) candidates.push(`.../${segments.slice(-3).join("/")}`);
			if (segments.length >= 3) candidates.push(`.../${segments.slice(-2).join("/")}`);
			candidates.push(segments.slice(-2).join("/"));
			candidates.push(segments[segments.length - 1]!);
			for (const cand of candidates) {
				if (visibleWidth(cand) <= maxCols) return cand;
			}
		}
	}

	return truncateToWidth(rawArgs, maxCols, "...");
}

function resolveDistinctSubagentTask(item: SubagentTaskItem): string | undefined {
	if (!item.task) return undefined;
	const normTask = item.task.trim().toLowerCase();
	if (!normTask) return undefined;
	const normAgent = item.agent.trim().toLowerCase();
	if (normTask === normAgent) return undefined;
	const normLabel = item.label?.trim().toLowerCase();
	if (normLabel && (normTask === normLabel || normLabel.includes(normTask))) return undefined;
	return item.task;
}

function formatCompactSubagentAction(item: SubagentTaskItem): string | undefined {
	if (item.state === "attention" && item.statusNote) return item.statusNote;
	if (item.progressText)
		return item.progressText.length > 26 ? `${item.progressText.slice(0, 23)}...` : item.progressText;
	if (item.currentTool) {
		const argsBudget = Math.max(0, 24 - item.currentTool.length - 1);
		const fittedArgs = item.currentToolArgs
			? fitToolArgsToBudget(item.currentTool, item.currentToolArgs, argsBudget)
			: undefined;
		const raw = fittedArgs ? `${item.currentTool} ${fittedArgs}` : item.currentTool;
		return raw.length > 24 ? `${raw.slice(0, 21)}...` : raw;
	}
	const distinctTask = resolveDistinctSubagentTask(item);
	if (distinctTask) return distinctTask.length > 24 ? `${distinctTask.slice(0, 21)}...` : distinctTask;
	return undefined;
}

/** Compact inline summary used ONLY in 1-line `compact` layout mode. */
function buildSubagentInlineSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["subagents"],
	zone: RowZone = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled) return undefined;
	const s = snap.subagents;
	if (s.items.length === 0) return undefined;

	const top = s.items[0]!;
	const subGap = iconGap(ICONS.subagent);

	if (s.activeCount > 0) {
		const attention = s.attentionCount > 0;
		const iconTone = attention ? "amber" : "accent";
		const icon = paintTone(theme, iconTone, ICONS.subagent);
		const countStr = paintTone(theme, iconTone, `${s.activeCount}`);
		const warnBadge = attention ? ` ${theme.fg("error", ICONS.warning)}` : "";
		const action = formatCompactSubagentAction(top);
		const topName = top.label && top.label.toLowerCase() !== top.agent.toLowerCase() ? top.label : top.agent;
		const detail = action
			? ` ${theme.fg("muted", `${topName}:`)} ${theme.fg("dim", action)}`
			: ` ${theme.fg("muted", topName)}`;

		return {
			id: "subagents",
			priority: 2,
			zone,
			droppable: false,
			variants: {
				full: `${icon}${subGap}${countStr}${detail}${warnBadge}`,
				compact: `${icon}${subGap}${countStr} ${theme.fg("muted", topName)}${warnBadge}`,
				minimal: `${icon}${subGap}${countStr}${warnBadge}`,
			},
		};
	}

	// Recently completed item retained for 30s
	const doneTone = top.state === "failed" ? "error" : top.state === "stopped" ? "dim" : "success";
	const badge = top.state === "completed" ? ICONS.clean : ICONS.failed;
	const topName = top.label ?? top.agent;
	return {
		id: "subagents",
		priority: 8,
		zone,
		droppable: true,
		variants: {
			full: `${theme.fg(doneTone, ICONS.subagent)}${subGap}${theme.fg(doneTone, badge)}${iconGap(badge)}${theme.fg("muted", topName)}`,
			compact: `${theme.fg(doneTone, ICONS.subagent)}${subGap}${theme.fg(doneTone, badge)}${iconGap(badge)}${theme.fg("dim", String(s.items.length))}`,
			minimal: `${theme.fg(doneTone, ICONS.subagent)}${subGap}${theme.fg("dim", String(s.items.length))}`,
		},
	};
}

function buildSchedulesSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["subagents"],
	zone: RowZone = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled || !cfg.showSchedules || !snap.subagents.schedules) return undefined;
	const sc = snap.subagents.schedules;
	const gap = iconGap(ICONS.schedule);

	if (sc.activeCount === 0 && sc.pausedCount > 0) {
		return {
			id: "schedules",
			priority: 6,
			zone,
			droppable: true,
			variants: {
				full: `${theme.fg("dim", ICONS.schedule)}${gap}${theme.fg("dim", `${sc.pausedCount} paused`)}`,
				compact: `${theme.fg("dim", ICONS.schedule)}${gap}${theme.fg("dim", `${sc.pausedCount}p`)}`,
				minimal: `${theme.fg("dim", ICONS.schedule)}${gap}${theme.fg("dim", String(sc.pausedCount))}`,
			},
		};
	}

	if (sc.activeCount <= 0) return undefined;

	const countdown = sc.nextRunAtMs !== undefined ? formatResetCountdown(sc.nextRunAtMs, snap.nowMs) : undefined;
	const deltaMs = sc.nextRunAtMs !== undefined ? sc.nextRunAtMs - snap.nowMs : Number.POSITIVE_INFINITY;
	const imminent = sc.nextRunAtMs !== undefined && deltaMs <= 300_000;
	const icon = paintTone(theme, imminent ? "amber" : "syntaxVariable", ICONS.schedule);
	const timeTone = imminent ? "amber" : "dim";

	if (sc.activeCount === 1 && sc.nextName) {
		const shortName = truncatePlainAscii(sc.nextName, 18);
		return {
			id: "schedules",
			priority: 6,
			zone,
			droppable: true,
			variants: {
				full: countdown
					? `${icon}${gap}${theme.fg("muted", shortName)} ${paintTone(theme, timeTone, countdown)}`
					: `${icon}${gap}${theme.fg("muted", shortName)}`,
				compact: countdown
					? `${icon}${gap}${paintTone(theme, timeTone, countdown)}`
					: `${icon}${gap}${theme.fg("muted", "1")}`,
				minimal: `${icon}${gap}${paintTone(theme, imminent ? "amber" : "muted", "1")}`,
			},
		};
	}

	const countStr = paintTone(theme, imminent ? "amber" : "muted", String(sc.activeCount));
	return {
		id: "schedules",
		priority: 6,
		zone,
		droppable: true,
		variants: {
			full: countdown
				? `${icon}${gap}${countStr} ${theme.fg("dim", ICONS.sep)} ${paintTone(theme, timeTone, countdown)}`
				: `${icon}${gap}${countStr}`,
			compact: countdown
				? `${icon}${gap}${countStr} ${paintTone(theme, timeTone, countdown)}`
				: `${icon}${gap}${countStr}`,
			minimal: `${icon}${gap}${countStr}`,
		},
	};
}

function truncatePlainAscii(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	if (maxChars <= 3) return text.slice(0, maxChars);
	return `${text.slice(0, maxChars - 3)}...`;
}

function normalizeModelComparable(raw: string): { vendor?: string; slug: string } {
	const cleaned = raw.trim().toLowerCase().replace(/@.*$/, "");
	const withoutMagpie = cleaned.startsWith("magpie/") ? cleaned.slice("magpie/".length) : cleaned;
	const slash = withoutMagpie.indexOf("/");
	if (slash > 0 && slash < withoutMagpie.length - 1) {
		return { vendor: withoutMagpie.slice(0, slash), slug: withoutMagpie.slice(slash + 1) };
	}
	return { slug: withoutMagpie };
}

/** Management by exception: surface a subagent's model badge only when it diverges from the parent session model. */
export function subagentUsesDifferentModel(subModel: string | undefined, parent: ModelSnapshot | undefined): boolean {
	if (!subModel) return false;
	if (!parent) return true;
	const sub = normalizeModelComparable(subModel);
	const par = normalizeModelComparable(parent.id);
	if (sub.vendor && par.vendor && sub.vendor !== par.vendor) return true;
	if (sub.vendor && !par.vendor && parent.provider && parent.provider !== "magpie") {
		if (sub.vendor !== parent.provider.toLowerCase()) return true;
	}
	return sub.slug !== par.slug;
}

function formatSubagentModelName(raw: string): string {
	const cleaned = raw.trim().replace(/@.*$/, "");
	const withoutMagpie = cleaned.toLowerCase().startsWith("magpie/") ? cleaned.slice("magpie/".length) : cleaned;
	const slash = withoutMagpie.indexOf("/");
	const short = slash > 0 && slash < withoutMagpie.length - 1 ? withoutMagpie.slice(slash + 1) : withoutMagpie;
	return truncatePlainAscii(short, 22);
}

/** Bounded-height status rollup for subagents hidden beyond `maxVisible`. */
function formatOverflowRollup(
	theme: Theme,
	totalCount: number,
	hiddenItems: readonly SubagentTaskItem[],
	innerWidth: number,
): string {
	if (hiddenItems.length === 0) return "";
	if (innerWidth < 72) {
		return theme.fg("accent", `+${hiddenItems.length}`);
	}
	const base = `${theme.fg("accent", `+${hiddenItems.length}`)}${theme.fg("dim", `/${totalCount}`)}`;
	if (innerWidth < 104) {
		return base;
	}

	let attn = 0;
	let paused = 0;
	let run = 0;
	let queue = 0;
	let fail = 0;
	let done = 0;
	for (const h of hiddenItems) {
		switch (h.state) {
			case "attention":
				attn += 1;
				break;
			case "paused":
				paused += 1;
				break;
			case "running":
				run += 1;
				break;
			case "queued":
				queue += 1;
				break;
			case "failed":
				fail += 1;
				break;
			case "completed":
			case "stopped":
				done += 1;
				break;
		}
	}

	const buckets: string[] = [];
	if (attn > 0) buckets.push(theme.fg("error", `${attn} attn`));
	if (paused > 0) buckets.push(paintTone(theme, "amber", `${paused} pause`));
	if (run > 0) buckets.push(theme.fg("accent", `${run} run`));
	if (queue > 0) buckets.push(theme.fg("dim", `${queue} queue`));
	if (fail > 0) buckets.push(theme.fg("error", `${fail} fail`));
	if (done > 0) buckets.push(theme.fg("success", `${done} done`));

	if (buckets.length === 0) return base;
	const joiner = theme.fg("dim", ", ");
	return `${base} ${theme.fg("dim", "(")}${buckets.join(joiner)}${theme.fg("dim", ")")}`;
}

function isSubagentToolLongRunning(item: SubagentTaskItem, nowMs: number): boolean {
	if (!item.currentTool) return false;
	if (item.longRunningTool) return true;
	const elapsedSec =
		item.currentToolStartedAtMs !== undefined ? Math.floor(Math.max(0, nowMs - item.currentToolStartedAtMs) / 1000) : 0;
	return elapsedSec >= 30;
}

function renderSubagentToolPart(theme: Theme, item: SubagentTaskItem, nowMs: number, maxCols: number): string {
	if (!item.currentTool || maxCols <= 0) return "";
	const isLongTool = isSubagentToolLongRunning(item, nowMs);
	const toolTone = isLongTool ? "amber" : "mdLink";
	const prefixStr = `${paintTone(theme, toolTone, ICONS.tool)}${iconGap(ICONS.tool)}${paintTone(theme, toolTone, item.currentTool)}`;
	const durStr =
		isLongTool && item.currentToolStartedAtMs !== undefined
			? ` ${paintTone(theme, "amber", `(${formatElapsed(item.currentToolStartedAtMs, nowMs)})`)}`
			: "";
	const baseNoArgs = `${prefixStr}${durStr}`;
	const baseW = visibleWidth(baseNoArgs);
	if (maxCols <= baseW) {
		return baseW <= maxCols ? baseNoArgs : truncateToWidth(baseNoArgs, maxCols, "...");
	}
	if (!item.currentToolArgs) return baseNoArgs;
	const fittedArgs = fitToolArgsToBudget(item.currentTool, item.currentToolArgs, maxCols - baseW - 1);
	return fittedArgs ? `${prefixStr} ${theme.fg("muted", fittedArgs)}${durStr}` : baseNoArgs;
}

function renderSubagentProgressPart(theme: Theme, progressText: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	const raw = `${theme.fg("syntaxVariable", ICONS.progress)}${iconGap(ICONS.progress)}${theme.fg("syntaxVariable", truncatePlainAscii(progressText, 56))}`;
	return visibleWidth(raw) <= maxCols ? raw : truncateToWidth(raw, maxCols, "...");
}

function buildSubagentActionForBudget(
	theme: Theme,
	item: SubagentTaskItem,
	nowMs: number,
	innerWidth: number,
	sep: string,
	sepW: number,
	budgetCols: number,
): string {
	if (budgetCols <= 0) return "";
	if ((item.state === "attention" || item.state === "failed") && item.statusNote) {
		const note = theme.fg("error", item.statusNote);
		return visibleWidth(note) <= budgetCols ? note : truncateToWidth(note, budgetCols, "...");
	}
	if (!isActiveSubagentState(item.state)) return "";

	const hasProgress = Boolean(item.progressText);
	const hasTool = Boolean(item.currentTool);
	const isLongTool = isSubagentToolLongRunning(item, nowMs);

	if (hasProgress && hasTool) {
		if (innerWidth >= 120) {
			const progStr = renderSubagentProgressPart(theme, item.progressText!, Math.min(budgetCols, 48));
			const remForTool = budgetCols - visibleWidth(progStr) - sepW;
			const bareToolW = visibleWidth(
				renderSubagentToolPart(theme, { ...item, currentToolArgs: undefined }, nowMs, 200),
			);
			if (remForTool >= bareToolW) {
				const toolStr = renderSubagentToolPart(theme, item, nowMs, remForTool);
				return `${progStr}${sep}${toolStr}`;
			}
		}
		return isLongTool
			? renderSubagentToolPart(theme, item, nowMs, budgetCols)
			: renderSubagentProgressPart(theme, item.progressText!, budgetCols);
	}
	if (hasTool) return renderSubagentToolPart(theme, item, nowMs, budgetCols);
	if (hasProgress) return renderSubagentProgressPart(theme, item.progressText!, budgetCols);
	if (item.state === "queued") return truncateToWidth(theme.fg("dim", "queued"), budgetCols, "...");
	if (item.state === "paused") return truncateToWidth(paintTone(theme, "amber", "paused"), budgetCols, "...");
	return "";
}

function minViableSubagentActionWidth(
	theme: Theme,
	item: SubagentTaskItem,
	nowMs: number,
	innerWidth: number,
	sepW: number,
	fullActW: number,
): number {
	if (fullActW <= 0) return 0;
	if (!((item.state === "attention" || item.state === "failed") && item.statusNote) && item.currentTool) {
		const bareToolW = visibleWidth(renderSubagentToolPart(theme, { ...item, currentToolArgs: undefined }, nowMs, 200));
		const minArgsW = item.currentToolArgs ? 1 + Math.min(14, visibleWidth(item.currentToolArgs)) : 0;
		const minToolW = Math.min(fullActW, bareToolW + minArgsW);
		if (item.progressText && innerWidth >= 120) {
			const progW = visibleWidth(renderSubagentProgressPart(theme, item.progressText, 32));
			return Math.min(fullActW, progW + sepW + minToolW);
		}
		return minToolW;
	}
	return Math.min(fullActW, 24);
}

function renderSubagentTaskRow(
	theme: Theme,
	item: SubagentTaskItem,
	parentModel: ModelSnapshot | undefined,
	nowMs: number,
	totalWidth: number,
	totalCount: number,
	hiddenItems: readonly SubagentTaskItem[],
	rowIndex: number,
	interaction?: FooterInteractionState,
): { line: string; hitBox?: FooterHitBox } {
	if (totalWidth <= 0) return { line: "" };
	const outerPad = totalWidth >= 40 ? 1 : 0;
	const innerWidth = totalWidth - outerPad * 2;
	if (innerWidth <= 0) return { line: "" };

	const active = isActiveSubagentState(item.state);
	const sep = renderSep(theme);
	const sepW = visibleWidth(sep);

	// 1. Right-pinned pressure alert (when triggered) + duration (+ status rollup on last visible row)
	const endRefMs = active ? nowMs : (item.endedAtMs ?? nowMs);
	const elapsedText = formatElapsed(item.startedAtMs, endRefMs);
	const elapsedTone = active ? subagentElapsedTone(item.startedAtMs, nowMs) : "dim";
	const clockPart = paintTone(theme, elapsedTone, iconLabel(ICONS.clock, elapsedText));

	let pressurePart = "";
	if (active && innerWidth >= 56) {
		if (item.deadlineAtMs !== undefined && item.deadlineAtMs - nowMs <= 120_000) {
			const remMs = item.deadlineAtMs - nowMs;
			const pTone = remMs <= 30_000 ? "error" : "amber";
			const label = remMs <= 0 ? "timeout" : `${formatElapsed(nowMs, item.deadlineAtMs)} left`;
			pressurePart = paintTone(theme, pTone, label);
		} else if (item.wrapUpRequested) {
			pressurePart = paintTone(theme, "amber", "wrap-up");
		} else if (item.budgetAlert) {
			pressurePart = paintTone(theme, item.budgetAlert.severity, item.budgetAlert.label);
		}
	}

	const overflowText = formatOverflowRollup(theme, totalCount, hiddenItems, innerWidth);
	const overflowPart = overflowText ? `${sep}${overflowText}` : "";
	const rightStr = `${pressurePart ? `${pressurePart}${sep}` : ""}${clockPart}${overflowPart}`;
	const rightW = visibleWidth(rightStr);

	// 2. Lead icon + state badge + identity
	const leadTone =
		item.state === "attention" || item.state === "failed"
			? "error"
			: item.state === "paused"
				? "amber"
				: item.state === "completed"
					? "success"
					: item.state === "queued" || item.state === "stopped"
						? "dim"
						: "accent";

	let statePrefix = "";
	if (item.state === "completed") {
		statePrefix = `${theme.fg("success", ICONS.clean)}${iconGap(ICONS.clean)}`;
	} else if (item.state === "failed") {
		statePrefix = `${theme.fg("error", ICONS.failed)}${iconGap(ICONS.failed)}`;
	} else if (item.state === "stopped") {
		statePrefix = `${theme.fg("dim", ICONS.failed)}${iconGap(ICONS.failed)}`;
	} else if (item.state === "queued") {
		statePrefix = `${theme.fg("dim", ICONS.queued)}${iconGap(ICONS.queued)}`;
	} else if (item.state === "paused") {
		statePrefix = `${paintTone(theme, "amber", ICONS.paused)}${iconGap(ICONS.paused)}`;
	} else if (item.state === "attention") {
		statePrefix = `${theme.fg("error", ICONS.warning)}${iconGap(ICONS.warning)}`;
	}

	const nameTone = active
		? item.state === "attention"
			? "error"
			: item.state === "paused"
				? "amber"
				: item.state === "queued"
					? "muted"
					: "text"
		: item.state === "failed"
			? "error"
			: "muted";

	let identityText: string;
	if (item.label && item.label.toLowerCase() !== item.agent.toLowerCase()) {
		if (item.label.toLowerCase().includes(item.agent.toLowerCase())) {
			identityText = paintTone(theme, nameTone, item.label);
		} else {
			identityText = `${paintTone(theme, nameTone, item.agent)} ${theme.fg("muted", `(${item.label})`)}`;
		}
	} else {
		identityText = paintTone(theme, nameTone, item.agent);
	}
	if (item.phase) {
		identityText += ` ${theme.fg("dim", `[${item.phase}]`)}`;
	}
	if (item.stepIndex !== undefined && item.stepTotal !== undefined && item.stepTotal > 1) {
		identityText += ` ${theme.fg("dim", `(${item.stepIndex}/${item.stepTotal})`)}`;
	}
	if (subagentUsesDifferentModel(item.model, parentModel) && innerWidth >= 72) {
		identityText += ` ${theme.fg("accent", ICONS.model)}${iconGap(ICONS.model)}${theme.fg("muted", formatSubagentModelName(item.model!))}`;
	}
	if (item.scheduleOrigin) {
		const sameAsIdentity =
			item.scheduleOrigin.toLowerCase() === item.agent.toLowerCase() ||
			(item.label !== undefined && item.scheduleOrigin.toLowerCase() === item.label.toLowerCase());
		if (!sameAsIdentity && innerWidth >= 100) {
			identityText += ` ${theme.fg("syntaxVariable", ICONS.schedule)}${iconGap(ICONS.schedule)}${theme.fg("dim", truncatePlainAscii(item.scheduleOrigin, 16))}`;
		} else {
			identityText += ` ${theme.fg("syntaxVariable", ICONS.schedule)}`;
		}
	}

	const rowKey = hitBoxKey("subagent_row", item.id);
	const rowHovered = Boolean(interaction?.interactive && interaction.hoveredKey === rowKey);
	const rawHeadStr = `${paintTone(theme, leadTone, ICONS.subagent)}${iconGap(ICONS.subagent)}${statePrefix}${identityText}`;
	const headStr = rowHovered ? theme.style(rawHeadStr, { underline: true }) : rawHeadStr;
	const headW = visibleWidth(headStr);
	const headSep = (endsWithWideIcon(rawHeadStr) ? " " : "") + sep;
	const headSepW = visibleWidth(headSep);

	// 3. Allocate remaining horizontal budget between distinct task description and live tool/progress action
	const leftMaxW = Math.max(0, innerWidth - rightW - MIN_ZONE_GAP);
	const availW = leftMaxW - headW - headSepW;
	let leftStr = headStr;

	if (availW >= 6) {
		const distinctTask = resolveDistinctSubagentTask(item);
		const taskTone = active ? "text" : "muted";
		const fullActStr = buildSubagentActionForBudget(theme, item, nowMs, innerWidth, sep, sepW, 400);
		const fullActW = visibleWidth(fullActStr);
		const hasAction = fullActW > 0;

		if (distinctTask && hasAction) {
			const taskFullW = visibleWidth(distinctTask);
			const minActW = minViableSubagentActionWidth(theme, item, nowMs, innerWidth, sepW, fullActW);
			if (taskFullW + sepW + fullActW <= availW) {
				leftStr = `${headStr}${headSep}${theme.fg(taskTone, distinctTask)}${sep}${fullActStr}`;
			} else if (14 + sepW + minActW <= availW) {
				const usable = availW - sepW;
				const keepFullTask = taskFullW <= Math.max(48, Math.floor(usable * 0.62)) && usable - taskFullW >= minActW;
				let taskBudget = keepFullTask
					? taskFullW
					: Math.min(taskFullW, Math.max(14, Math.min(usable - minActW, Math.floor(usable * 0.42))));
				const actBudget = Math.max(minActW, usable - taskBudget);
				const actFit = buildSubagentActionForBudget(theme, item, nowMs, innerWidth, sep, sepW, actBudget);
				taskBudget = Math.min(taskFullW, Math.max(14, usable - visibleWidth(actFit)));
				const taskFit = truncateToWidth(theme.fg(taskTone, distinctTask), taskBudget, "...");
				leftStr = `${headStr}${headSep}${taskFit}${sep}${actFit}`;
			} else if (availW >= 8) {
				// Prioritize live progress/tool action when squeezed
				const actFit = buildSubagentActionForBudget(theme, item, nowMs, innerWidth, sep, sepW, availW);
				if (actFit) leftStr = `${headStr}${headSep}${actFit}`;
			}
		} else if (distinctTask && availW >= 8) {
			const taskFit = truncateToWidth(theme.fg(taskTone, distinctTask), availW, "...");
			leftStr = `${headStr}${headSep}${taskFit}`;
		} else if (hasAction) {
			const actFit = buildSubagentActionForBudget(theme, item, nowMs, innerWidth, sep, sepW, availW);
			if (actFit) leftStr = `${headStr}${headSep}${actFit}`;
		}
	}

	const finalLeft = visibleWidth(leftStr) > leftMaxW ? truncateToWidth(leftStr, Math.max(1, leftMaxW), "...") : leftStr;
	const finalLeftW = visibleWidth(finalLeft);
	const minGap = MIN_ZONE_GAP + (endsWithWideIcon(finalLeft) ? 1 : 0);
	const gap = Math.max(1, innerWidth - finalLeftW - rightW);

	const innerLine =
		finalLeftW + minGap + rightW <= innerWidth
			? `${finalLeft}${" ".repeat(gap)}${rightStr}`
			: finalLeftW + 1 + rightW <= innerWidth
				? `${finalLeft}${" ".repeat(gap)}${rightStr}`
				: truncateToWidth(`${finalLeft} ${rightStr}`, innerWidth, "...");

	const padded = outerPad > 0 ? `${" ".repeat(outerPad)}${innerLine}` : innerLine;
	const line = truncateToWidth(padded, totalWidth, "...");
	const lineW = visibleWidth(line);
	const hitBox: FooterHitBox | undefined =
		lineW > outerPad
			? {
					id: "subagent_row",
					row: rowIndex,
					startCol: outerPad,
					endCol: Math.min(totalWidth, lineW),
					payloadId: item.id,
				}
			: undefined;
	return { line, hitBox };
}

function renderScheduleRow(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["subagents"],
	totalWidth: number,
	rowIndex: number,
	interaction?: FooterInteractionState,
): { line: string; hitBox?: FooterHitBox } | undefined {
	if (!cfg.enabled || !cfg.showSchedules || !snap.subagents.schedules || totalWidth <= 0) return undefined;
	const sc = snap.subagents.schedules;
	if (sc.activeCount <= 0 && sc.pausedCount <= 0) return undefined;

	const outerPad = totalWidth >= 40 ? 1 : 0;
	const innerWidth = totalWidth - outerPad * 2;
	if (innerWidth <= 0) return undefined;

	const sep = renderSep(theme);
	const gap = iconGap(ICONS.schedule);
	const hovered = Boolean(interaction?.interactive && interaction.hoveredKey === "schedules");

	let rawLeft: string;
	let rightStr = "";

	if (sc.activeCount === 0 && sc.pausedCount > 0) {
		const noun = sc.pausedCount === 1 ? "schedule" : "schedules";
		rawLeft = `${theme.fg("dim", ICONS.schedule)}${gap}${theme.fg("dim", `${sc.pausedCount} ${noun} paused`)}`;
	} else {
		const countdown = sc.nextRunAtMs !== undefined ? formatResetCountdown(sc.nextRunAtMs, snap.nowMs) : undefined;
		const deltaMs = sc.nextRunAtMs !== undefined ? sc.nextRunAtMs - snap.nowMs : Number.POSITIVE_INFINITY;
		const imminent = sc.nextRunAtMs !== undefined && deltaMs <= 300_000;
		const icon = paintTone(theme, imminent ? "amber" : "syntaxVariable", ICONS.schedule);
		const timeTone = imminent ? "amber" : "dim";

		const leftParts: string[] = [];
		if (sc.activeCount === 1 && sc.nextName) {
			const shortName = truncatePlainAscii(sc.nextName, 24);
			if (innerWidth >= 72) {
				leftParts.push(`${icon}${gap}${theme.fg("muted", "schedule")}${sep}${theme.fg("text", shortName)}`);
			} else {
				leftParts.push(`${icon}${gap}${theme.fg("text", shortName)}`);
			}
		} else {
			const noun = sc.activeCount === 1 ? "schedule" : "schedules";
			const countText = paintTone(theme, imminent ? "amber" : "text", `${sc.activeCount} ${noun}`);
			if (sc.nextName && innerWidth >= 72) {
				const shortName = truncatePlainAscii(sc.nextName, 22);
				leftParts.push(`${icon}${gap}${countText}${sep}${theme.fg("dim", "next:")} ${theme.fg("muted", shortName)}`);
			} else {
				leftParts.push(`${icon}${gap}${countText}`);
			}
		}

		if (sc.pausedCount > 0 && innerWidth >= 90) {
			leftParts.push(theme.fg("dim", `${sc.pausedCount} paused`));
		}
		rawLeft = leftParts.join(sep);

		if (countdown) {
			const clockLabel = countdown === "now" ? "now" : `in ${countdown}`;
			rightStr = paintTone(theme, timeTone, iconLabel(ICONS.clock, clockLabel));
		}
	}

	const styledLeft = hovered ? theme.style(rawLeft, { underline: true }) : rawLeft;
	const rightW = visibleWidth(rightStr);
	const leftMaxW = rightW > 0 ? Math.max(1, innerWidth - rightW - MIN_ZONE_GAP) : innerWidth;
	const finalLeft = visibleWidth(styledLeft) > leftMaxW ? truncateToWidth(styledLeft, leftMaxW, "...") : styledLeft;
	const finalLeftW = visibleWidth(finalLeft);

	let innerLine: string;
	if (rightW > 0) {
		const minGap = MIN_ZONE_GAP + (endsWithWideIcon(finalLeft) ? 1 : 0);
		const pad = Math.max(1, innerWidth - finalLeftW - rightW);
		innerLine =
			finalLeftW + minGap + rightW <= innerWidth
				? `${finalLeft}${" ".repeat(pad)}${rightStr}`
				: finalLeftW + 1 + rightW <= innerWidth
					? `${finalLeft}${" ".repeat(pad)}${rightStr}`
					: truncateToWidth(`${finalLeft} ${rightStr}`, innerWidth, "...");
	} else {
		innerLine = finalLeft;
	}

	const padded = outerPad > 0 ? `${" ".repeat(outerPad)}${innerLine}` : innerLine;
	const line = truncateToWidth(padded, totalWidth, "...");
	const lineW = visibleWidth(line);
	const hitBox: FooterHitBox | undefined =
		lineW > outerPad
			? {
					id: "schedules",
					row: rowIndex,
					startCol: outerPad,
					endCol: Math.min(totalWidth, lineW),
				}
			: undefined;
	return { line, hitBox };
}

function renderSubagentTaskRows(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["subagents"],
	width: number,
	startRowIndex: number,
	interaction?: FooterInteractionState,
): { lines: string[]; hitBoxes: FooterHitBox[] } {
	if (!cfg.enabled) return { lines: [], hitBoxes: [] };
	const lines: string[] = [];
	const hitBoxes: FooterHitBox[] = [];

	if (snap.subagents.items.length > 0) {
		const cap = Math.max(1, cfg.maxVisible);
		const visible = snap.subagents.items.slice(0, cap);
		const hidden = snap.subagents.items.slice(cap);
		for (let idx = 0; idx < visible.length; idx++) {
			const item = visible[idx]!;
			const rendered = renderSubagentTaskRow(
				theme,
				item,
				snap.model,
				snap.nowMs,
				width,
				snap.subagents.items.length,
				idx === visible.length - 1 ? hidden : [],
				startRowIndex + lines.length,
				interaction,
			);
			if (rendered.line.length > 0) {
				lines.push(rendered.line);
				if (rendered.hitBox) hitBoxes.push(rendered.hitBox);
			}
		}
	}

	const schedRow = renderScheduleRow(theme, snap, cfg, width, startRowIndex + lines.length, interaction);
	if (schedRow && schedRow.line.length > 0) {
		lines.push(schedRow.line);
		if (schedRow.hitBox) hitBoxes.push(schedRow.hitBox);
	}

	return { lines, hitBoxes };
}

function buildExtensionStatusesSegment(
	theme: Theme,
	snap: StatusSnapshot,
	enabled: boolean,
): RenderedSegment | undefined {
	if (!enabled || snap.extensionStatuses.length === 0) return undefined;
	const cleaned = snap.extensionStatuses.map(([, text]) => sanitizeStatusText(text)).filter((t) => t.length > 0);
	if (cleaned.length === 0) return undefined;

	const icon = theme.fg("muted", ICONS.plugin);
	const gap = iconGap(ICONS.plugin);
	const fullText = `${icon}${gap}${theme.fg("dim", cleaned.join(" · "))}`;
	const firstText = `${icon}${gap}${theme.fg("dim", cleaned[0]!)}`;

	return {
		id: "extensions",
		priority: 9,
		zone: "right",
		droppable: true,
		variants: {
			full: fullText,
			compact: firstText,
			minimal: firstText,
		},
	};
}

// ---------------------------------------------------------------------------
// Priority-Driven 3-Zone Responsive Row Packer (Left · Center · Right)
// Always uses uniform ` · ` separators between modules.
// ---------------------------------------------------------------------------

interface ActiveItem {
	seg: RenderedSegment;
	tierIdx: number; // 0 = full, 1 = compact, 2 = minimal
}

function endsWithWideIcon(styled: string): boolean {
	const plain = stripVTControlCharacters(styled);
	if (plain.length === 0) return false;
	const lastChar = Array.from(plain).at(-1);
	return lastChar !== undefined && isWideIcon(lastChar);
}

function measureZone(items: readonly ActiveItem[], sepWidth: number): number {
	if (items.length === 0) return 0;
	let total = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const text = item.seg.variants[TIER_ORDER[item.tierIdx]!];
		total += visibleWidth(text);
		if (i < items.length - 1) {
			total += sepWidth + (endsWithWideIcon(text) ? 1 : 0);
		}
	}
	return total;
}

function zoneEndsWithWideIcon(items: readonly ActiveItem[]): boolean {
	if (items.length === 0) return false;
	const last = items[items.length - 1]!;
	return endsWithWideIcon(last.seg.variants[TIER_ORDER[last.tierIdx]!]);
}

function measureZones(
	left: readonly ActiveItem[],
	center: readonly ActiveItem[],
	right: readonly ActiveItem[],
	sepWidth: number,
): number {
	const lw = measureZone(left, sepWidth);
	const cw = measureZone(center, sepWidth);
	const rw = measureZone(right, sepWidth);
	const leftExtra = zoneEndsWithWideIcon(left) ? 1 : 0;
	const centerExtra = zoneEndsWithWideIcon(center) ? 1 : 0;
	if (lw > 0 && cw > 0 && rw > 0) {
		return lw + cw + rw + (MIN_ZONE_GAP + leftExtra) + (MIN_ZONE_GAP + centerExtra);
	}
	if (lw > 0 && cw > 0) return lw + cw + MIN_ZONE_GAP + leftExtra;
	if (cw > 0 && rw > 0) return cw + rw + MIN_ZONE_GAP + centerExtra;
	if (lw > 0 && rw > 0) return lw + rw + MIN_ZONE_GAP + leftExtra;
	return lw + cw + rw;
}

interface ZoneSpan {
	id: FooterHitTargetId;
	relStart: number;
	relEnd: number;
}

interface ZoneRenderResult {
	text: string;
	width: number;
	spans: ZoneSpan[];
}

function applyFlashToSegment(
	theme: Theme,
	seg: RenderedSegment,
	interaction?: FooterInteractionState,
): RenderedSegment {
	const flashText = interaction?.flash?.[seg.id];
	if (!flashText) return seg;
	const badge = theme.fg("accent", `[${flashText}]`);
	const append = (v: string): string => `${v}${endsWithWideIcon(v) ? "  " : " "}${badge}`;
	return {
		...seg,
		variants: {
			full: append(seg.variants.full),
			compact: append(seg.variants.compact),
			minimal: append(seg.variants.minimal),
		},
	};
}

function renderZoneWithSpans(
	theme: Theme,
	items: readonly ActiveItem[],
	sep: string,
	sepWidth: number,
	interaction?: FooterInteractionState,
): ZoneRenderResult {
	let out = "";
	let cursor = 0;
	const spans: ZoneSpan[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const raw = item.seg.variants[TIER_ORDER[item.tierIdx]!];
		const w = visibleWidth(raw);
		const hovered = Boolean(interaction?.interactive && interaction.hoveredKey === item.seg.id);
		const styled = hovered ? theme.style(raw, { underline: true }) : raw;
		if (w > 0) {
			spans.push({ id: item.seg.id, relStart: cursor, relEnd: cursor + w });
		}
		out += styled;
		cursor += w;
		if (i < items.length - 1) {
			const extra = endsWithWideIcon(raw) ? 1 : 0;
			out += (extra ? " " : "") + sep;
			cursor += extra + sepWidth;
		}
	}
	return { text: out, width: cursor, spans };
}

function packRow(
	theme: Theme,
	segments: readonly RenderedSegment[],
	totalWidth: number,
	rowIndex: number,
	interaction?: FooterInteractionState,
): { line: string; hitBoxes: FooterHitBox[] } {
	if (segments.length === 0 || totalWidth <= 0) return { line: "", hitBoxes: [] };

	// Subtle 1-cell outer horizontal padding prevents leftmost icons from touching the terminal edge
	const outerPad = totalWidth >= 40 ? 1 : 0;
	const innerWidth = totalWidth - outerPad * 2;
	if (innerWidth <= 0) return { line: "", hitBoxes: [] };

	const prepared = interaction?.flash ? segments.map((s) => applyFlashToSegment(theme, s, interaction)) : segments;

	let left: ActiveItem[] = prepared.filter((s) => s.zone === "left").map((seg) => ({ seg, tierIdx: 0 }));
	let center: ActiveItem[] = prepared.filter((s) => s.zone === "center").map((seg) => ({ seg, tierIdx: 0 }));
	let right: ActiveItem[] = prepared.filter((s) => s.zone === "right").map((seg) => ({ seg, tierIdx: 0 }));

	const sep = renderSep(theme);
	const sepW = visibleWidth(sep);

	const currentWidth = () => measureZones(left, center, right, sepW);

	// Step 1: Degrade segments from full -> compact -> minimal, lowest priority first
	while (currentWidth() > innerWidth) {
		const all = [...left, ...center, ...right];
		let candidate: ActiveItem | undefined;
		for (const item of all) {
			if (item.tierIdx >= TIER_ORDER.length - 1) continue;
			if (
				!candidate ||
				item.seg.priority > candidate.seg.priority ||
				(item.seg.priority === candidate.seg.priority && item.tierIdx < candidate.tierIdx)
			) {
				candidate = item;
			}
		}
		if (!candidate) break;
		candidate.tierIdx += 1;
	}

	// Step 2: Drop lowest-priority droppable segments until the row fits cleanly
	while (currentWidth() > innerWidth) {
		const all = [...left, ...center, ...right].filter((item) => item.seg.droppable);
		if (all.length === 0) break;
		let worst = all[0]!;
		for (const item of all) {
			if (item.seg.priority >= worst.seg.priority) worst = item;
		}
		left = left.filter((i) => i !== worst);
		center = center.filter((i) => i !== worst);
		right = right.filter((i) => i !== worst);
	}

	// Step 3: Greedy re-promotion (highest priority first) to utilize slack cleanly
	const survivors = [...left, ...center, ...right].sort((a, b) => a.seg.priority - b.seg.priority);
	for (const item of survivors) {
		while (item.tierIdx > 0) {
			item.tierIdx -= 1;
			if (currentWidth() > innerWidth) {
				item.tierIdx += 1;
				break;
			}
		}
	}

	const leftRendered = renderZoneWithSpans(theme, left, sep, sepW, interaction);
	const centerRendered = renderZoneWithSpans(theme, center, sep, sepW, interaction);
	const rightRendered = renderZoneWithSpans(theme, right, sep, sepW, interaction);

	const leftStr = leftRendered.text;
	const centerStr = centerRendered.text;
	const rightStr = rightRendered.text;

	const lw = leftRendered.width;
	const cw = centerRendered.width;
	const rw = rightRendered.width;

	const minGapAfterLeft = MIN_ZONE_GAP + (endsWithWideIcon(leftStr) ? 1 : 0);
	const minGapAfterCenter = MIN_ZONE_GAP + (endsWithWideIcon(centerStr) ? 1 : 0);

	let innerLine = "";
	let leftOffset = 0;
	let centerOffset = 0;
	let rightOffset = 0;

	if (lw > 0 && cw > 0 && rw > 0) {
		// 3-zone alignment: guarantee minimum visual gaps (accounting for trailing wide icons), then split slack symmetrically
		const extraSlack = Math.max(0, innerWidth - lw - cw - rw - minGapAfterLeft - minGapAfterCenter);
		const extra1 = Math.floor(extraSlack / 2);
		const extra2 = extraSlack - extra1;
		const gap1 = minGapAfterLeft + extra1;
		const gap2 = minGapAfterCenter + extra2;
		leftOffset = 0;
		centerOffset = lw + gap1;
		rightOffset = centerOffset + cw + gap2;
		innerLine = leftStr + " ".repeat(gap1) + centerStr + " ".repeat(gap2) + rightStr;
	} else if (lw > 0 && cw > 0) {
		const idealCenterStart = Math.floor((innerWidth - cw) / 2);
		const gap = Math.max(minGapAfterLeft, idealCenterStart - lw);
		leftOffset = 0;
		centerOffset = lw + gap;
		innerLine = leftStr + " ".repeat(gap) + centerStr;
	} else if (cw > 0 && rw > 0) {
		const idealCenterStart = Math.floor((innerWidth - cw) / 2);
		const maxCenterStart = innerWidth - rw - minGapAfterCenter - cw;
		const centerStart = Math.max(0, Math.min(maxCenterStart, idealCenterStart));
		const gap2 = Math.max(minGapAfterCenter, innerWidth - centerStart - cw - rw);
		centerOffset = centerStart;
		rightOffset = centerStart + cw + gap2;
		innerLine = " ".repeat(centerStart) + centerStr + " ".repeat(gap2) + rightStr;
	} else if (lw > 0 && rw > 0) {
		const gap = Math.max(minGapAfterLeft, innerWidth - lw - rw);
		leftOffset = 0;
		rightOffset = lw + gap;
		innerLine = leftStr + " ".repeat(gap) + rightStr;
	} else if (cw > 0) {
		const padLeft = Math.max(0, Math.floor((innerWidth - cw) / 2));
		centerOffset = padLeft;
		innerLine = " ".repeat(padLeft) + centerStr;
	} else if (rw > 0) {
		const padLeft = Math.max(0, innerWidth - rw);
		rightOffset = padLeft;
		innerLine = " ".repeat(padLeft) + rightStr;
	} else {
		leftOffset = 0;
		innerLine = leftStr;
	}

	if (!innerLine) return { line: "", hitBoxes: [] };
	const padded = outerPad > 0 ? `${" ".repeat(outerPad)}${innerLine}` : innerLine;
	const line = truncateToWidth(padded, totalWidth, "...");

	const hitBoxes: FooterHitBox[] = [];
	const pushZoneSpans = (spans: readonly ZoneSpan[], zoneOffset: number) => {
		for (const span of spans) {
			const startCol = outerPad + zoneOffset + span.relStart;
			const endCol = Math.min(totalWidth, outerPad + zoneOffset + span.relEnd);
			if (startCol < endCol) {
				hitBoxes.push({ id: span.id, row: rowIndex, startCol, endCol });
			}
		}
	};
	if (lw > 0) pushZoneSpans(leftRendered.spans, leftOffset);
	if (cw > 0) pushZoneSpans(centerRendered.spans, centerOffset);
	if (rw > 0) pushZoneSpans(rightRendered.spans, rightOffset);

	return { line, hitBoxes };
}

// ---------------------------------------------------------------------------
// Multi-Line Layout Orchestrator
// ---------------------------------------------------------------------------

/**
 * Render the complete minimalist multi-line statusline alongside exact cell-level hit-boxes
 * for fullscreen direct manipulation. Every returned line satisfies `visibleWidth(line) <= width`.
 */
export function renderStatuslineWithLayout(
	theme: Theme,
	snap: StatusSnapshot,
	config: StatuslineConfig,
	width: number,
	interaction?: FooterInteractionState,
): RenderedStatuslineLayout {
	if (width <= 0) return { lines: [], hitBoxes: [] };

	const effectiveMaxLines =
		config.layout === "compact"
			? 1
			: config.layout === "balanced"
				? Math.min(2, config.maxLines)
				: config.layout === "detailed"
					? Math.max(3, config.maxLines)
					: config.maxLines;

	const model = buildModelSegment(theme, snap);
	const thinking = buildThinkingSegment(theme, snap);
	const context = buildContextSegment(theme, snap, config.context);
	const fastMode = buildFastModeSegment(theme, snap, config.fastMode);
	const cwd = buildCwdSegment(theme, snap, config.showCwd);
	const git = buildGitSegment(theme, snap, config.git);
	const schedules = buildSchedulesSegment(theme, snap, config.subagents, "right");
	const extensions = buildExtensionStatusesSegment(theme, snap, config.showExtensionStatuses);

	const rows: RenderedSegment[][] = [];

	if (effectiveMaxLines <= 1) {
		// Single-line compact mode: inline compact subagent summary on the same line
		const execution = buildExecutionSegment(theme, snap, config.execution, config.sessionTotal.enabled, "center");
		const lastRound = execution
			? undefined
			: buildLastRoundSegment(theme, snap, config.lastRound, config.sessionTotal.enabled, "center");
		const rounds = execution || lastRound ? undefined : buildRoundsSegment(theme, snap, config.sessionTotal, "center");
		const ttft = buildTtftSegment(theme, snap, config.ttft, "center");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "center");
		const btwBadge = buildBtwSegment(theme, snap, "center");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "center");
		const quota = buildQuotaSegment(theme, snap, config.quota, "right");
		const subagentsInline = buildSubagentInlineSegment(theme, snap, config.subagents, "right");
		rows.push(
			[
				model,
				thinking,
				context,
				fastMode,
				execution,
				lastRound,
				rounds,
				ttft,
				tps,
				btwBadge,
				sessionTotal,
				quota,
				git,
				subagentsInline,
				schedules,
				cwd,
				extensions,
			].filter((s): s is RenderedSegment => s !== undefined),
		);
	} else if (effectiveMaxLines >= 3) {
		// Stratified 3-line base mode (default `auto` & `detailed`) + Row 4+ dynamic subagent & schedule rows.
		// Row 1 (Control & Capacity):    [Left] Model · Thinking · Context [· Fast]                    [Right] Quota
		// Row 2 (Telemetry & Execution): [Left] Execution (R<N> · 1t ...) / Last Round (R<N> · ...) · TTFT · tps [Right] BTW Badge · Session Total
		//                                (auto-collapses cleanly when idle with zero telemetry!)
		// Row 3 (Workspace):             [Left] Dir · Git                                              [Right] Extensions
		// Row 4+ (Subagents & Schedules): active/retained task rows + dedicated schedule row
		const quota = buildQuotaSegment(theme, snap, config.quota, "right");
		const execution = buildExecutionSegment(theme, snap, config.execution, config.sessionTotal.enabled, "left");
		const lastRound = execution
			? undefined
			: buildLastRoundSegment(theme, snap, config.lastRound, config.sessionTotal.enabled, "left");
		const rounds = execution || lastRound ? undefined : buildRoundsSegment(theme, snap, config.sessionTotal, "left");
		const ttft = buildTtftSegment(theme, snap, config.ttft, "left");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "left");
		const btwBadge = buildBtwSegment(theme, snap, "right");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "right");

		rows.push([model, thinking, context, fastMode, quota].filter((s): s is RenderedSegment => s !== undefined));
		rows.push(
			[execution, lastRound, rounds, ttft, tps, btwBadge, sessionTotal].filter(
				(s): s is RenderedSegment => s !== undefined,
			),
		);
		rows.push([cwd, git, extensions].filter((s): s is RenderedSegment => s !== undefined));
	} else {
		// Balanced 2-line base mode (`layout: "balanced"` or explicit `maxLines: 2`) + Row 3+ dynamic subagent & schedule rows
		// Line 1: [Left] Model · Thinking · Context [· Fast]   [Center] Execution / Last Round (R<N> · ...) · TTFT · tok/s · BTW · Session Total   [Right] Quota
		// Line 2: [Left] Dir · Git                             [Right] Extensions
		const execution = buildExecutionSegment(theme, snap, config.execution, config.sessionTotal.enabled, "center");
		const lastRound = execution
			? undefined
			: buildLastRoundSegment(theme, snap, config.lastRound, config.sessionTotal.enabled, "center");
		const rounds = execution || lastRound ? undefined : buildRoundsSegment(theme, snap, config.sessionTotal, "center");
		const ttft = buildTtftSegment(theme, snap, config.ttft, "center");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "center");
		const btwBadge = buildBtwSegment(theme, snap, "center");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "center");
		const quota = buildQuotaSegment(theme, snap, config.quota, "right");

		rows.push(
			[
				model,
				thinking,
				context,
				fastMode,
				execution,
				lastRound,
				rounds,
				ttft,
				tps,
				btwBadge,
				sessionTotal,
				quota,
			].filter((s): s is RenderedSegment => s !== undefined),
		);
		rows.push([cwd, git, extensions].filter((s): s is RenderedSegment => s !== undefined));
	}

	const baseLines: string[] = [];
	const hitBoxes: FooterHitBox[] = [];
	for (const row of rows) {
		if (row.length === 0) continue;
		if (baseLines.length >= effectiveMaxLines) break;
		const packed = packRow(theme, row, width, baseLines.length, interaction);
		if (packed.line.length > 0) {
			baseLines.push(packed.line);
			hitBoxes.push(...packed.hitBoxes);
		}
	}

	if (effectiveMaxLines <= 1) {
		return { lines: baseLines, hitBoxes };
	}

	// Append dynamic per-task subagent rows (0 when idle, capped at config.subagents.maxVisible)
	const subagentResult = renderSubagentTaskRows(theme, snap, config.subagents, width, baseLines.length, interaction);
	return {
		lines: [...baseLines, ...subagentResult.lines],
		hitBoxes: [...hitBoxes, ...subagentResult.hitBoxes],
	};
}

/**
 * Render the complete minimalist multi-line statusline for the given terminal width.
 * Every returned line is guaranteed to satisfy `visibleWidth(line) <= width`.
 */
export function renderStatusline(
	theme: Theme,
	snap: StatusSnapshot,
	config: StatuslineConfig,
	width: number,
): string[] {
	return renderStatuslineWithLayout(theme, snap, config, width).lines;
}
