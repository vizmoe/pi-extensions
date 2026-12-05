import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * Curated BMP Nerd Font icons (every glyph verified visibleWidth === 1 in pi-tui).
 * Distinct icons across modules and sub-metrics for crisp minimalist scanning.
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
	autoCompact: "\uF066", // nf-fa-compress
	quota: "\uF0E4", // nf-fa-tachometer
	reset: "\uF021", // nf-fa-refresh
	clock: "\uF017", // nf-fa-clock_o
	balance: "\uF0D6", // nf-fa-money
	route: "\uF074", // nf-fa-random
	resetCard: "\uF0E2", // nf-fa-undo
	speed: "\uF0E7", // nf-fa-bolt
	lastRound: "\uF1DA", // nf-fa-history
	tokenIn: "\uF431", // nf-oct-arrow_up
	tokenOut: "\uF433", // nf-oct-arrow_down
	cacheRead: "\uF1B2", // nf-fa-cube
	cacheWrite: "\uF0C7", // nf-fa-save
	spinner: "\uF110", // nf-fa-spinner
	tokens: "\uE26B", // nf-seti-tokens
	sessionTotal: "\uF155", // nf-fa-dollar
	folder: "\uF07C", // nf-fa-folder_open
	sessionTag: "\uF02B", // nf-fa-tag
	branch: "\uE725", // nf-dev-git_branch
	detached: "\uF417", // nf-oct-git_commit
	merge: "\uE727", // nf-dev-git_merge
	clean: "\uF00C", // nf-fa-check
	staged: "\uF457", // nf-oct-diff_added
	unstaged: "\uF459", // nf-oct-diff_modified
	untracked: "\uF128", // nf-fa-question
	ahead: "\uF062", // nf-fa-arrow_up
	behind: "\uF063", // nf-fa-arrow_down
	subagent: "\uEE0D", // nf-fa-robot
	warning: "\uF071", // nf-fa-warning
	plugin: "\uF12E", // nf-fa-puzzle_piece
	sep: "·",
	barFilled: "━",
	barEmpty: "─",
} as const;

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

export function contextSeverityColor(percent: number | null): ThemeColor {
	if (percent === null) return "muted";
	if (percent >= 80) return "error";
	if (percent >= 60) return "warning";
	return "success";
}

export function quotaSeverityColor(remainingPercent: number): ThemeColor {
	if (remainingPercent <= 10) return "error";
	if (remainingPercent <= 25) return "warning";
	return "success";
}

export function renderBar(theme: Theme, percent: number, width: number, fillColor: ThemeColor): string {
	const clamped = Math.max(0, Math.min(100, percent));
	let filled = Math.round((clamped * width) / 100);
	if (clamped > 0 && filled === 0) filled = 1;
	if (clamped < 100 && filled === width && width > 1) filled = width - 1;
	const empty = Math.max(0, width - filled);
	const filledPart = filled > 0 ? theme.fg(fillColor, ICONS.barFilled.repeat(filled)) : "";
	const emptyPart = empty > 0 ? theme.fg("dim", ICONS.barEmpty.repeat(empty)) : "";
	return filledPart + emptyPart;
}

export function renderSep(theme: Theme): string {
	return theme.fg("dim", ` ${ICONS.sep} `);
}
