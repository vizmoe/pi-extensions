import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

/**
 * Curated BMP Nerd Font icons (every glyph verified visibleWidth === 1 in pi-tui).
 * Non-overlapping across modules for instant visual scanning.
 */
export const ICONS = {
	model: "\uF2DB", // nf-fa-microchip
	thinkingOff: "\uF1DB", // nf-fa-circle_thin
	thinkingLow: "\uF0EB", // nf-fa-lightbulb
	thinkingHigh: "\uF06D", // nf-fa-fire
	context: "\uF1C0", // nf-fa-database
	quota: "\uF0E4", // nf-fa-tachometer
	reset: "\uF021", // nf-fa-refresh
	speed: "\uF0E7", // nf-fa-bolt
	lastRound: "\uF1DA", // nf-fa-history
	sessionTotal: "\uF155", // nf-fa-dollar
	folder: "\uF07C", // nf-fa-folder_open
	branch: "\uE725", // nf-dev-git_branch
	clean: "\uF00C", // nf-fa-check
	subagent: "\uEE0D", // nf-fa-robot
	warning: "\uF071", // nf-fa-warning
	sep: "·",
	barFilled: "█",
	barEmpty: "░",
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
	if (level === "off") return ICONS.thinkingOff;
	if (level === "xhigh" || level === "max") return ICONS.thinkingHigh;
	return ICONS.thinkingLow;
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
	const filled = Math.round((clamped * width) / 100);
	const empty = Math.max(0, width - filled);
	const filledPart = filled > 0 ? theme.fg(fillColor, ICONS.barFilled.repeat(filled)) : "";
	const emptyPart = empty > 0 ? theme.fg("dim", ICONS.barEmpty.repeat(empty)) : "";
	return filledPart + emptyPart;
}

export function renderSep(theme: Theme): string {
	return theme.fg("dim", ` ${ICONS.sep} `);
}

export function renderTightSep(theme: Theme): string {
	return theme.fg("dim", " ");
}
