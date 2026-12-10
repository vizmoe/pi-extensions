import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors } from "@earendil-works/pi-tui";
import type { QuotaAmount } from "./format.ts";

/**
 * Curated BMP Nerd Font icons (every glyph verified visibleWidth === 1 in pi-tui).
 * Shared Single Source of Truth across `pi-statusline` and `pi-btw`.
 */
export const ICONS = {
	model: "\uF2DB", // nf-fa-microchip
	thinkingOff: "\uF1DB", // nf-fa-circle_thin
	thinkingMinimal: "\uF10C", // nf-fa-circle_o
	thinkingLow: "\uF192", // nf-fa-dot_circle_o
	thinkingMedium: "\uF042", // nf-fa-adjust
	thinkingHigh: "\uF0EB", // nf-fa-lightbulb
	thinkingXhigh: "\uF06D", // nf-fa-fire
	thinkingMax: "\uF135", // nf-fa-rocket
	context: "\uF1C0", // nf-fa-database
	autoCompact: "\uF066", // nf-fa-compress (active compaction phase)
	fastModeOn: "\u{F0241}", // nf-md-flash (filled lightning bolt, narrow 1c)
	fastModeOff: "\u{F06D5}", // nf-md-flash_outline (outline lightning bolt, narrow 1c)
	quota: "\uF0E4", // nf-fa-tachometer
	reset: "\uF021", // nf-fa-refresh
	clock: "\uF017", // nf-fa-clock_o
	balance: "\uF0D6", // nf-fa-money
	route: "\uF074", // nf-fa-random
	resetCard: "\uF19C", // nf-fa-bank
	speed: "\uF0E7", // nf-fa-bolt
	ttft: "\uF251", // nf-fa-hourglass_start
	lastRound: "\uF1DA", // nf-fa-history
	tokenIn: "\uF062", // nf-fa-arrow_up (narrow: 1 space, uniform with ahead/behind)
	tokenOut: "\uF063", // nf-fa-arrow_down (narrow: 1 space, uniform with ahead/behind)
	cacheRead: "\uF1B2", // nf-fa-cube
	cacheWrite: "\uF0C7", // nf-fa-save
	spinner: "\uF110", // nf-fa-spinner
	sessionTotal: "\uF51E", // nf-oct-stack (cumulative session total)
	rounds: "\uF0E6", // nf-fa-comments_o (conversation user rounds / BTW sidechain)
	folder: "\uF07C", // nf-fa-folder_open
	sessionTag: "\uF02B", // nf-fa-tag
	branch: "\uE725", // nf-dev-git_branch
	detached: "\uF417", // nf-oct-git_commit
	merge: "\uE727", // nf-dev-git_merge
	worktree: "\uF1BB", // nf-fa-tree
	lock: "\uF023", // nf-fa-lock
	clean: "\uF00C", // nf-fa-check
	staged: "\uF457", // nf-oct-diff_added
	unstaged: "\uF459", // nf-oct-diff_modified
	untracked: "\uF128", // nf-fa-question
	ahead: "\uF062", // nf-fa-arrow_up
	behind: "\uF063", // nf-fa-arrow_down
	subagent: "\uEE0D", // nf-fa-robot
	tool: "\uF0AD", // nf-fa-wrench
	progress: "\uF075", // nf-fa-comment
	queued: "\uF252", // nf-fa-hourglass_half
	paused: "\uF04C", // nf-fa-pause
	failed: "\uF00D", // nf-fa-times
	schedule: "\uF073", // nf-fa-calendar
	warning: "\uF071", // nf-fa-warning
	plugin: "\uF12E", // nf-fa-puzzle_piece
	sep: "·",
	barFilled: "█",
	barEmpty: "░",
} as const;

/**
 * Nerd Font glyphs whose visual ink overflows past 1 cell into the following
 * space cell (~1.5-2.0 cells in Sarasa Mono / JetBrains Mono / CaskaydiaCove NF).
 * Pairing these icons with 2 spaces produces a uniform ~1-cell visual gap.
 */
const WIDE_ICONS: ReadonlySet<string> = new Set([
	ICONS.model,
	ICONS.thinkingOff,
	ICONS.thinkingMinimal,
	ICONS.thinkingLow,
	ICONS.thinkingMedium,
	ICONS.thinkingXhigh,
	ICONS.thinkingMax,
	ICONS.context,
	ICONS.autoCompact,
	ICONS.quota,
	ICONS.reset,
	ICONS.clock,
	ICONS.balance,
	ICONS.route,
	ICONS.resetCard,
	ICONS.speed,
	ICONS.ttft,
	ICONS.lastRound,
	ICONS.cacheRead,
	ICONS.cacheWrite,
	ICONS.spinner,
	ICONS.sessionTotal,
	ICONS.rounds,
	ICONS.folder,
	ICONS.sessionTag,
	ICONS.detached,
	ICONS.worktree,
	ICONS.lock,
	ICONS.clean,
	ICONS.staged,
	ICONS.unstaged,
	ICONS.subagent,
	ICONS.tool,
	ICONS.progress,
	ICONS.schedule,
	ICONS.warning,
	ICONS.plugin,
]);

export function isWideIcon(glyph: string): boolean {
	return WIDE_ICONS.has(glyph);
}

/** Trailing gap calibrated so wide and narrow Nerd Font icons leave a uniform ~1-cell visual space. */
export function iconGap(icon: string): string {
	return WIDE_ICONS.has(icon) ? "  " : " ";
}

/** Pair an icon and label using the icon's calibrated gap (for same-color icon + text). */
export function iconLabel(icon: string, label: string): string {
	return `${icon}${iconGap(icon)}${label}`;
}

const BAR_EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;

const HOUR_MS = 3_600_000;
const FORTY_EIGHT_HOURS_MS = 48 * HOUR_MS;
const SEVEN_DAYS_MS = 7 * 24 * HOUR_MS;

export type SemanticTone = ThemeColor | "amber";

const AMBER_CACHE = new WeakMap<Theme, Color>();

function resolveAmberColor(theme: Theme): Color {
	let cached = AMBER_CACHE.get(theme);
	if (!cached) {
		cached = mixColors(theme.colors.warning, theme.colors.error, 0.42);
		AMBER_CACHE.set(theme, cached);
	}
	return cached;
}

/** Paint text with either a Pi theme token or a theme-derived semantic amber. */
export function paintTone(theme: Theme, tone: SemanticTone, text: string): string {
	if (tone === "amber") {
		return theme.style(text, { fg: resolveAmberColor(theme) });
	}
	return theme.fg(tone, text);
}

export const THINKING_LABELS: Readonly<Record<ThinkingLevel, string>> = {
	off: "off",
	minimal: "min",
	low: "low",
	medium: "med",
	high: "high",
	xhigh: "xhi",
	max: "max",
};

export function thinkingThemeColor(level: ThinkingLevel): ThemeColor {
	switch (level) {
		case "off":
			return "thinkingOff";
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
	}
}

export function thinkingIcon(level: ThinkingLevel): string {
	switch (level) {
		case "off":
			return ICONS.thinkingOff;
		case "minimal":
			return ICONS.thinkingMinimal;
		case "low":
			return ICONS.thinkingLow;
		case "medium":
			return ICONS.thinkingMedium;
		case "high":
			return ICONS.thinkingHigh;
		case "xhigh":
			return ICONS.thinkingXhigh;
		case "max":
			return ICONS.thinkingMax;
	}
}

export function contextSeverityColor(percent: number | null): SemanticTone {
	if (percent === null) return "muted";
	if (percent >= 80) return "error";
	if (percent >= 60) return "amber";
	return "success";
}

export function quotaSeverityColor(remainingPercent: number): SemanticTone {
	if (remainingPercent <= 10) return "error";
	if (remainingPercent <= 25) return "amber";
	return "success";
}

/**
 * Banked reset card expiration semantics:
 * - > 7 days: blue (`mdLink`)
 * - > 48h and <= 7 days: amber (`amber`)
 * - > 0 and <= 48h: red (`error`)
 * - <= 0 (expired): dimmed (`dim`)
 */
export function bankedResetTone(expiresAtMs: number | undefined, nowMs: number): SemanticTone {
	if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return "mdLink";
	const deltaMs = expiresAtMs - nowMs;
	if (deltaMs > SEVEN_DAYS_MS) return "mdLink";
	if (deltaMs > FORTY_EIGHT_HOURS_MS) return "amber";
	if (deltaMs > 0) return "error";
	return "dim";
}

/**
 * Quota window reset countdown semantics:
 * Calm (`dim`) while quota is healthy (>25% left); once constrained (<=25% left),
 * reflects wait urgency (<=2h relief imminent -> green, <=24h -> amber, >24h -> red).
 */
export function quotaResetTone(remainingPercent: number, resetsAtMs: number | undefined, nowMs: number): SemanticTone {
	if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs)) return "dim";
	if (remainingPercent > 25) return "dim";
	const deltaMs = resetsAtMs - nowMs;
	if (deltaMs <= 0) return "success";
	if (deltaMs <= 2 * HOUR_MS) return "success";
	if (deltaMs <= 24 * HOUR_MS) return "amber";
	return "error";
}

/** Output rate semantics: fast >=60 tok/s (green), normal 15-59 (text), slow <15 (amber). */
export function outputRateTone(tokensPerSecond: number): SemanticTone {
	if (tokensPerSecond >= 60) return "success";
	if (tokensPerSecond < 15) return "amber";
	return "text";
}

/** Time-to-First-Token semantics: snappy <1.5s (green), normal 1.5-4s (text), slow 4-10s (amber), severe >=10s (red). */
export function ttftTone(ttftMs: number): SemanticTone {
	if (ttftMs < 1_500) return "success";
	if (ttftMs < 4_000) return "text";
	if (ttftMs < 10_000) return "amber";
	return "error";
}

/** Spend semantics for single-round or cumulative session cost. */
export function costTone(cost: number, scope: "round" | "session"): SemanticTone {
	if (scope === "round") {
		if (cost >= 1) return "error";
		if (cost >= 0.25) return "amber";
		return "text";
	}
	if (cost >= 10) return "error";
	if (cost >= 2) return "amber";
	return "text";
}

/** Prompt cache hit-rate semantics for last-round cache read count. */
export function cacheHitTone(cacheRead: number, input: number, cacheWrite: number): SemanticTone {
	const promptTotal = input + cacheRead + cacheWrite;
	if (promptTotal <= 0 || cacheRead <= 0) return "dim";
	const ratio = cacheRead / promptTotal;
	if (ratio >= 0.7) return "success";
	if (ratio >= 0.3) return "syntaxVariable";
	return "muted";
}

/** Prompt cache hit-rate semantics directly from a ratio in [0, 1]. */
export function cacheHitRatioTone(ratio: number | undefined): SemanticTone {
	if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) return "dim";
	if (ratio >= 0.7) return "success";
	if (ratio >= 0.3) return "syntaxVariable";
	return "muted";
}

/** Balance / credits text semantics: prefers structured `QuotaAmount`, falls back to legacy string parsing. */
export function balanceTone(rawBalance: QuotaAmount | string | undefined): SemanticTone {
	if (!rawBalance) return "text";

	if (typeof rawBalance === "object") {
		if (!Number.isFinite(rawBalance.amount)) return "text";
		if (rawBalance.kind === "spend") {
			if (rawBalance.limit !== undefined && Number.isFinite(rawBalance.limit) && rawBalance.limit > 0) {
				const remainingPct = Math.max(
					0,
					Math.min(100, ((rawBalance.limit - rawBalance.amount) / rawBalance.limit) * 100),
				);
				return quotaSeverityColor(remainingPct);
			}
			return "text";
		}
		if (rawBalance.limit !== undefined && Number.isFinite(rawBalance.limit) && rawBalance.limit > 0) {
			const remainingPct = Math.max(
				0,
				Math.min(100, ((rawBalance.limit - rawBalance.amount) / rawBalance.limit) * 100),
			);
			return quotaSeverityColor(remainingPct);
		}
		if (rawBalance.currency === "CNY") {
			return rawBalance.amount <= 15 ? "error" : rawBalance.amount <= 50 ? "amber" : "success";
		}
		if (rawBalance.currency === "CREDITS") {
			return rawBalance.amount <= 100 ? "error" : rawBalance.amount <= 1_000 ? "amber" : "text";
		}
		return rawBalance.amount <= 2 ? "error" : rawBalance.amount <= 10 ? "amber" : "success";
	}

	const trimmed = rawBalance.trim();

	const cny = /^¥([\d,]+(?:\.\d+)?)/.exec(trimmed);
	if (cny?.[1]) {
		const n = Number(cny[1].replace(/,/g, ""));
		if (Number.isFinite(n)) return n <= 15 ? "error" : n <= 50 ? "amber" : "success";
	}

	const fx = /^[$€£]([\d,]+(?:\.\d+)?)/.exec(trimmed);
	if (fx?.[1]) {
		const n = Number(fx[1].replace(/,/g, ""));
		if (Number.isFinite(n)) return n <= 2 ? "error" : n <= 10 ? "amber" : "success";
	}

	const cr = /^([\d.]+)\s*([kKmM]?)(?:\s*credits?)?$/i.exec(trimmed);
	if (cr?.[1]) {
		const mult = cr[2]?.toLowerCase() === "m" ? 1_000_000 : cr[2]?.toLowerCase() === "k" ? 1_000 : 1;
		const n = Number(cr[1]) * mult;
		if (Number.isFinite(n)) return n <= 100 ? "error" : n <= 1_000 ? "amber" : "text";
	}

	return "text";
}

/** Subagent elapsed runtime semantics: <1m dim, 1-5m muted, >=5m amber. */
export function subagentElapsedTone(startedAtMs: number, nowMs: number): SemanticTone {
	const elapsedSec = Math.max(0, (nowMs - startedAtMs) / 1000);
	if (elapsedSec >= 300) return "amber";
	if (elapsedSec >= 60) return "muted";
	return "dim";
}

/**
 * Render a crisp fractional-block progress bar (`▏▎▍▌▋▊▉█` + `░`).
 */
export function renderBar(theme: Theme, percent: number, width: number, fillTone: SemanticTone): string {
	const clamped = Math.max(0, Math.min(100, percent));
	const maxEighths = width * 8;
	let totalEighths = Math.round((clamped / 100) * maxEighths);
	if (clamped > 0 && totalEighths === 0) totalEighths = 1;
	if (clamped < 100 && totalEighths === maxEighths && maxEighths > 1) totalEighths = maxEighths - 1;

	const fullBlocks = Math.floor(totalEighths / 8);
	const remEighths = totalEighths % 8;
	const partialGlyph = remEighths > 0 ? BAR_EIGHTHS[remEighths]! : "";
	const emptyBlocks = Math.max(0, width - fullBlocks - (remEighths > 0 ? 1 : 0));

	const filledStr = ICONS.barFilled.repeat(fullBlocks) + partialGlyph;
	const filledPart = filledStr ? paintTone(theme, fillTone, filledStr) : "";
	const emptyPart = emptyBlocks > 0 ? theme.fg("scrollbarTrack", ICONS.barEmpty.repeat(emptyBlocks)) : "";
	return filledPart + emptyPart;
}

export function renderSep(theme: Theme): string {
	return theme.fg("dim", ` ${ICONS.sep} `);
}
