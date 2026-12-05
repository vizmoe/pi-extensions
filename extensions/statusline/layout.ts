import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	formatCompactNumber,
	formatCost,
	formatCwd,
	formatElapsed,
	formatModelName,
	formatPercent,
	formatResetCountdown,
	formatTokensPerSecond,
	sanitizeStatusText,
} from "./format.ts";
import {
	contextSeverityColor,
	ICONS,
	quotaSeverityColor,
	renderBar,
	renderSep,
	renderTightSep,
	THINKING_LABELS,
	thinkingIcon,
	thinkingThemeColor,
} from "./icons.ts";
import type { QuotaSnapshot, QuotaWindow, StatuslineConfig, StatusSnapshot } from "./types.ts";

type DetailTier = "full" | "compact" | "minimal";

export interface RenderedSegment {
	id: string;
	/** Lower number = higher importance (1 = critical, 9 = auxiliary). */
	priority: number;
	side: "left" | "right";
	/** Whether the segment can be dropped completely when space is exhausted. */
	droppable: boolean;
	variants: Record<DetailTier, string>;
}

const TIER_ORDER: readonly DetailTier[] = ["full", "compact", "minimal"];
const MIN_ALIGN_GAP = 2;

// ---------------------------------------------------------------------------
// Individual Segment Renderers (Minimalist, Colored Nerd Font Icons, High Salience)
// ---------------------------------------------------------------------------

function buildModelSegment(theme: Theme, snap: StatusSnapshot): RenderedSegment | undefined {
	if (!snap.model) {
		const fallback = `${theme.fg("dim", ICONS.model)} ${theme.fg("muted", "no-model")}`;
		return {
			id: "model",
			priority: 1,
			side: "left",
			droppable: false,
			variants: { full: fallback, compact: fallback, minimal: fallback },
		};
	}

	const { provider, id, availableProviderCount } = snap.model;
	const icon = theme.fg("accent", ICONS.model);
	const fullLabel = formatModelName(provider, id, availableProviderCount, "full");
	const compactLabel = formatModelName(provider, id, availableProviderCount, "compact");
	const minimalLabel = formatModelName(provider, id, availableProviderCount, "minimal");

	return {
		id: "model",
		priority: 1,
		side: "left",
		droppable: false,
		variants: {
			full: `${icon} ${theme.style(fullLabel, { fg: "text", bold: true })}`,
			compact: `${icon} ${theme.style(compactLabel, { fg: "text", bold: true })}`,
			minimal: `${icon} ${theme.style(minimalLabel, { fg: "text", bold: true })}`,
		},
	};
}

function buildThinkingSegment(theme: Theme, snap: StatusSnapshot): RenderedSegment | undefined {
	if (!snap.model || !snap.model.reasoning) return undefined;
	const level = snap.model.thinkingLevel;
	const color = thinkingThemeColor(level);
	const icon = thinkingIcon(level);
	const label = THINKING_LABELS[level];
	const bold = level === "high" || level === "xhigh" || level === "max";

	return {
		id: "thinking",
		priority: 3,
		side: "left",
		droppable: true,
		variants: {
			full: theme.style(`${icon} ${label}`, { fg: color, bold }),
			compact: theme.style(`${icon}${label}`, { fg: color, bold }),
			minimal: theme.style(icon, { fg: color, bold }),
		},
	};
}

function buildContextSegment(theme: Theme, snap: StatusSnapshot, cfg: StatuslineConfig["context"]): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.context) return undefined;
	const { tokens, contextWindow, percent, autoCompactEnabled } = snap.context;
	if (contextWindow <= 0 && tokens === null) return undefined;

	const color = contextSeverityColor(percent);
	const urgent = percent !== null && percent >= 80;
	const icon = theme.fg(color, ICONS.context);
	const winStr = contextWindow > 0 ? formatCompactNumber(contextWindow) : "?";
	const autoBadge = cfg.showAutoCompact && autoCompactEnabled ? ` ${theme.fg("muted", ICONS.autoCompact)}` : "";

	if (percent === null || tokens === null) {
		const unknown = `${icon} ${theme.fg("muted", `?/${winStr}`)}${autoBadge}`;
		return {
			id: "context",
			priority: 1,
			side: "left",
			droppable: false,
			variants: {
				full: unknown,
				compact: `${icon} ${theme.fg("muted", `?/${winStr}`)}`,
				minimal: `${icon} ${theme.fg("muted", "?")}`,
			},
		};
	}

	const pctText = theme.style(formatPercent(percent), { fg: color, bold: urgent });
	const detailText = theme.fg("dim", `${formatCompactNumber(tokens)}/${winStr}`);
	const bar = cfg.showBar ? `${renderBar(theme, percent, cfg.barWidth, color)} ` : "";

	return {
		id: "context",
		priority: 1,
		side: "left",
		droppable: false,
		variants: {
			full: `${icon} ${bar}${pctText} ${detailText}${autoBadge}`,
			compact: `${icon} ${pctText} ${detailText}`,
			minimal: `${icon} ${pctText}`,
		},
	};
}

function pickMostConstrainedWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
	if (windows.length === 0) return undefined;
	return windows.reduce((best, win) => (win.remainingPercent < best.remainingPercent ? win : best));
}

function formatQuotaWindowFull(
	theme: Theme,
	win: QuotaWindow,
	cfg: StatuslineConfig["quota"],
	nowMs: number,
	includeBar: boolean,
): string {
	const color = quotaSeverityColor(win.remainingPercent);
	const urgent = win.remainingPercent <= 10;
	const pctValue = cfg.display === "remaining" ? win.remainingPercent : win.usedPercent;
	const bar = includeBar && cfg.showBar ? `${renderBar(theme, pctValue, cfg.barWidth, color)} ` : "";
	const pctStr = theme.style(formatPercent(pctValue), { fg: color, bold: urgent });
	const label = theme.fg("muted", win.label);
	const reset = cfg.showResetTime ? formatResetCountdown(win.resetsAtMs, nowMs) : undefined;
	const resetStr = reset ? ` ${theme.fg("dim", `${ICONS.reset}${reset}`)}` : "";
	return `${label} ${bar}${pctStr}${resetStr}`;
}

function formatQuotaWindowCompact(
	theme: Theme,
	win: QuotaWindow,
	cfg: StatuslineConfig["quota"],
	nowMs: number,
): string {
	const color = quotaSeverityColor(win.remainingPercent);
	const urgent = win.remainingPercent <= 10;
	const pctValue = cfg.display === "remaining" ? win.remainingPercent : win.usedPercent;
	const pctStr = theme.style(formatPercent(pctValue), { fg: color, bold: urgent });
	const reset = cfg.showResetTime ? formatResetCountdown(win.resetsAtMs, nowMs) : undefined;
	const resetStr = reset ? ` ${theme.fg("dim", `${ICONS.reset}${reset}`)}` : "";
	return `${theme.fg("muted", win.label)} ${pctStr}${resetStr}`;
}

function buildQuotaSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["quota"],
	side: "left" | "right" = "left",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.quota) return undefined;
	const q: QuotaSnapshot = snap.quota;
	const primary = pickMostConstrainedWindow(q.windows);

	const iconColor = primary ? quotaSeverityColor(primary.remainingPercent) : "success";
	const icon = theme.fg(q.stale ? "dim" : iconColor, ICONS.quota);
	const staleTag = q.stale ? theme.fg("dim", "~") : "";
	const routeBadge = q.viaLastServed ? `${theme.fg("muted", ICONS.route)}` : "";
	const providerTag = `${routeBadge}${theme.fg("dim", q.providerLabel)}`;

	// Balance-only provider (e.g. DeepSeek ¥174.96, OpenRouter $11.55)
	if (!primary && q.balance) {
		const balIcon = theme.fg(q.stale ? "dim" : "success", ICONS.balance);
		const bal = theme.style(q.balance, { fg: "text", bold: true });
		return {
			id: "quota",
			priority: 2,
			side,
			droppable: true,
			variants: {
				full: `${balIcon} ${providerTag} ${bal}${staleTag}`,
				compact: `${balIcon} ${bal}${staleTag}`,
				minimal: `${balIcon} ${bal}`,
			},
		};
	}

	if (!primary) return undefined;

	// Full tier: show up to 2 most relevant windows (bar on single window or primary constrained window)
	const visibleWindows = q.windows.slice(0, 2);
	const winParts = visibleWindows.map((win, idx) =>
		formatQuotaWindowFull(theme, win, cfg, snap.nowMs, visibleWindows.length === 1 || idx === 0),
	);
	const extras: string[] = [];
	if (q.balance && visibleWindows.length === 1) {
		extras.push(`${theme.fg("syntaxString", ICONS.balance)}${theme.fg("dim", q.balance)}`);
	}
	if (q.resetCards && q.resetCards > 0) {
		extras.push(`${theme.fg("mdLink", ICONS.resetCard)}${theme.fg("dim", String(q.resetCards))}`);
	}
	const extraText = extras.length > 0 ? ` ${extras.join(" ")}` : "";

	// Compact tier: single most-constrained window + reset countdown
	const compactWin = formatQuotaWindowCompact(theme, primary, cfg, snap.nowMs);

	// Minimal tier: icon + percentage (+ reset icon & countdown if available)
	const pctValue = cfg.display === "remaining" ? primary.remainingPercent : primary.usedPercent;
	const minColor = quotaSeverityColor(primary.remainingPercent);
	const minPct = theme.style(formatPercent(pctValue), { fg: minColor, bold: primary.remainingPercent <= 10 });
	const minReset = cfg.showResetTime ? formatResetCountdown(primary.resetsAtMs, snap.nowMs) : undefined;
	const minimal = minReset ? `${icon} ${minPct} ${theme.fg("dim", `${ICONS.reset}${minReset}`)}` : `${icon} ${minPct}`;

	return {
		id: "quota",
		priority: 2,
		side,
		droppable: true,
		variants: {
			full: `${icon} ${providerTag} ${winParts.join(theme.fg("dim", " "))}${extraText}${staleTag}`,
			compact: `${icon} ${compactWin}${staleTag}`,
			minimal,
		},
	};
}

function buildTokensPerSecondSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["tokensPerSecond"],
	side: "left" | "right" = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.outputRate) return undefined;
	const { tokensPerSecond } = snap.outputRate;
	if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return undefined;

	const icon = theme.fg("syntaxVariable", ICONS.speed);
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
		side,
		droppable: true,
		variants: {
			full: `${icon} ${theme.fg("text", numPart)} ${theme.fg("dim", unitPart)}`,
			compact: `${icon} ${theme.fg("text", compactNum)}${theme.fg("dim", compactUnit)}`,
			minimal: `${icon}${theme.fg("text", rawNum)}${theme.fg("dim", "t/s")}`,
		},
	};
}

function buildLastRoundSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["lastRound"],
	side: "left" | "right" = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.lastRound) return undefined;
	const r = snap.lastRound;
	const icon = theme.fg("mdLink", ICONS.lastRound);
	const costStr = theme.fg("text", formatCost(r.cost));
	const partialMark = r.partial ? ` ${theme.fg("warning", ICONS.spinner)}` : "";

	const inPart = `${theme.fg("mdLink", ICONS.tokenIn)}${theme.fg("dim", formatCompactNumber(r.input))}`;
	const outPart = `${theme.fg("success", ICONS.tokenOut)}${theme.fg("dim", formatCompactNumber(r.output))}`;
	const tokenParts = [inPart, outPart];
	if (cfg.showCache && r.cacheRead > 0) {
		tokenParts.push(`${theme.fg("syntaxVariable", ICONS.cacheRead)}${theme.fg("dim", formatCompactNumber(r.cacheRead))}`);
	}
	if (cfg.showCache && r.cacheWrite > 0) {
		tokenParts.push(`${theme.fg("accent", ICONS.cacheWrite)}${theme.fg("dim", formatCompactNumber(r.cacheWrite))}`);
	}

	return {
		id: "last_round",
		priority: 4,
		side,
		droppable: true,
		variants: {
			full: `${icon} ${tokenParts.join(" ")} ${costStr}${partialMark}`,
			compact: `${icon} ${inPart} ${outPart} ${costStr}${partialMark}`,
			minimal: `${icon} ${costStr}${partialMark}`,
		},
	};
}

function buildSessionTotalSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["sessionTotal"],
	side: "left" | "right" = "right",
): RenderedSegment | undefined {
	if (!cfg.enabled) return undefined;
	const s = snap.sessionTotal;
	if (s.totalTokens <= 0 && s.cost <= 0) return undefined;

	const icon = theme.fg("syntaxString", ICONS.sessionTotal);
	const costStr = theme.style(formatCost(s.cost), { fg: "text", bold: s.cost >= 1 });
	const tokStr = cfg.showTokens
		? `${theme.fg("muted", ICONS.tokens)}${theme.fg("dim", formatCompactNumber(s.totalTokens))} `
		: "";

	return {
		id: "session_total",
		priority: 4,
		side,
		droppable: true,
		variants: {
			full: `${icon} ${tokStr}${costStr}`,
			compact: `${icon} ${costStr}`,
			minimal: `${icon}${costStr}`,
		},
	};
}

function buildCwdSegment(theme: Theme, snap: StatusSnapshot, enabled: boolean): RenderedSegment | undefined {
	if (!enabled || !snap.cwd) return undefined;
	const icon = theme.fg("mdLink", ICONS.folder);
	const fullPath = formatCwd(snap.cwd, "full");
	const shortPath = formatCwd(snap.cwd, "compact");
	const sessionSuffix = snap.sessionName
		? ` ${theme.fg("accent", ICONS.sessionTag)} ${theme.fg("dim", snap.sessionName)}`
		: "";

	return {
		id: "cwd",
		priority: 7,
		side: "left",
		droppable: true,
		variants: {
			full: `${icon} ${theme.fg("muted", fullPath)}${sessionSuffix}`,
			compact: `${icon} ${theme.fg("muted", shortPath)}`,
			minimal: `${icon} ${theme.fg("muted", shortPath)}`,
		},
	};
}

function buildGitSegment(theme: Theme, snap: StatusSnapshot, cfg: StatuslineConfig["git"]): RenderedSegment | undefined {
	if (!cfg.enabled || !snap.git.isRepo || !snap.git.branch) return undefined;
	const g = snap.git;
	const branch = snap.git.branch;
	const dirtyTotal = g.staged + g.unstaged + g.untracked + g.conflicted;
	const hasConflictOrOp = g.conflicted > 0 || g.operation !== undefined;

	const iconColor = hasConflictOrOp ? "error" : dirtyTotal > 0 ? "warning" : "success";
	const icon = theme.fg(iconColor, g.detached ? ICONS.detached : ICONS.branch);
	const branchText = theme.fg(g.detached ? "warning" : "text", branch);
	const opBadge = g.operation
		? ` ${theme.style(`${ICONS.merge} ${g.operation.toUpperCase()}`, { fg: "error", bold: true })}`
		: "";

	const flags: string[] = [];
	if (g.conflicted > 0) flags.push(theme.style(`${ICONS.warning}${g.conflicted}`, { fg: "error", bold: true }));
	if (g.staged > 0) flags.push(theme.fg("toolDiffAdded", `${ICONS.staged}${g.staged}`));
	if (g.unstaged > 0) flags.push(theme.fg("warning", `${ICONS.unstaged}${g.unstaged}`));
	if (cfg.showUntracked && g.untracked > 0) flags.push(theme.fg("muted", `${ICONS.untracked}${g.untracked}`));
	if (cfg.showAheadBehind && g.ahead > 0) flags.push(theme.fg("mdLink", `${ICONS.ahead}${g.ahead}`));
	if (cfg.showAheadBehind && g.behind > 0) flags.push(theme.fg("warning", `${ICONS.behind}${g.behind}`));

	const fullFlags =
		flags.length > 0 ? ` ${flags.join(" ")}` : g.scanned ? ` ${theme.fg("success", ICONS.clean)}` : "";

	const compactParts: string[] = [];
	if (g.conflicted > 0) compactParts.push(theme.fg("error", `${ICONS.warning}${g.conflicted}`));
	else if (dirtyTotal > 0) compactParts.push(theme.fg("warning", `${ICONS.unstaged}${dirtyTotal}`));
	if (cfg.showAheadBehind && g.ahead > 0) compactParts.push(theme.fg("mdLink", `${ICONS.ahead}${g.ahead}`));
	if (cfg.showAheadBehind && g.behind > 0) compactParts.push(theme.fg("warning", `${ICONS.behind}${g.behind}`));
	const compactSuffix =
		compactParts.length > 0 ? ` ${compactParts.join(" ")}` : g.scanned ? ` ${theme.fg("success", ICONS.clean)}` : "";

	const minDirty = hasConflictOrOp
		? ` ${theme.fg("error", ICONS.warning)}`
		: dirtyTotal > 0
			? ` ${theme.fg("warning", ICONS.unstaged)}`
			: g.scanned
				? ` ${theme.fg("success", ICONS.clean)}`
				: "";

	return {
		id: "git",
		priority: 3,
		side: "left",
		droppable: true,
		variants: {
			full: `${icon} ${branchText}${opBadge}${fullFlags}`,
			compact: `${icon} ${branchText}${opBadge}${compactSuffix}`,
			minimal: `${icon} ${branchText}${minDirty}`,
		},
	};
}

function buildSubagentSegment(
	theme: Theme,
	snap: StatusSnapshot,
	cfg: StatuslineConfig["subagents"],
	side: "left" | "right" = "left",
): RenderedSegment | undefined {
	if (!cfg.enabled) return undefined;
	const s = snap.subagents;

	if (s.activeCount > 0) {
		const attention = s.attentionCount > 0;
		const iconColor = attention ? "warning" : "accent";
		const icon = theme.fg(iconColor, ICONS.subagent);
		const countStr = theme.style(`${s.activeCount}`, { fg: iconColor, bold: true });
		const warnBadge = attention ? ` ${theme.style(ICONS.warning, { fg: "warning", bold: true })}` : "";
		const elapsed =
			s.oldestStartedAtMs !== undefined
				? ` ${theme.fg("dim", `${ICONS.clock}${formatElapsed(s.oldestStartedAtMs, snap.nowMs)}`)}`
				: "";

		const namesFull =
			s.activeNames.length > 0
				? ` ${theme.fg("muted", `(${s.activeNames.slice(0, 3).join(", ")}${s.activeNames.length > 3 ? ",…" : ""})`)}`
				: "";
		const namesCompact =
			s.activeNames.length > 0
				? ` ${theme.fg("muted", `(${s.activeNames[0]}${s.activeNames.length > 1 ? ",…" : ""})`)}`
				: "";

		return {
			id: "subagents",
			// Active subagents are elevated to high priority so live background tasks stay visible!
			priority: 2,
			side,
			droppable: false,
			variants: {
				full: `${icon} ${countStr} ${theme.fg("muted", "active")}${namesFull}${elapsed}${warnBadge}`,
				compact: `${icon} ${countStr}${namesCompact}${elapsed}${warnBadge}`,
				minimal: `${icon} ${countStr}${warnBadge}`,
			},
		};
	}

	if (!cfg.showCompleted || s.completedCount <= 0) return undefined;

	const icon = theme.fg("dim", ICONS.subagent);
	const doneIcon = theme.fg("success", ICONS.clean);
	const costPart = s.completedCost > 0 ? ` (${formatCost(s.completedCost)})` : "";

	return {
		id: "subagents",
		priority: 8,
		side,
		droppable: true,
		variants: {
			full: `${icon} ${doneIcon}${theme.fg("dim", `${s.completedCount}${costPart}`)}`,
			compact: `${icon} ${doneIcon}${theme.fg("dim", `${s.completedCount}`)}`,
			minimal: `${icon} ${theme.fg("dim", `${s.completedCount}`)}`,
		},
	};
}

function buildExtensionStatusesSegment(
	theme: Theme,
	snap: StatusSnapshot,
	enabled: boolean,
): RenderedSegment | undefined {
	if (!enabled || snap.extensionStatuses.length === 0) return undefined;
	const cleaned = snap.extensionStatuses
		.map(([, text]) => sanitizeStatusText(text))
		.filter((t) => t.length > 0);
	if (cleaned.length === 0) return undefined;

	const icon = theme.fg("muted", ICONS.plugin);
	const fullText = `${icon} ${theme.fg("dim", cleaned.join(" · "))}`;
	const firstText = `${icon} ${theme.fg("dim", cleaned[0]!)}`;

	return {
		id: "extensions",
		priority: 9,
		side: "right",
		droppable: true,
		variants: {
			full: fullText,
			compact: firstText,
			minimal: firstText,
		},
	};
}

// ---------------------------------------------------------------------------
// Priority-Driven Responsive Row Packer
// ---------------------------------------------------------------------------

interface ActiveItem {
	seg: RenderedSegment;
	tierIdx: number; // 0 = full, 1 = compact, 2 = minimal
}

function measureSide(items: readonly ActiveItem[], sepWidth: number): number {
	if (items.length === 0) return 0;
	let total = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const tier = TIER_ORDER[item.tierIdx]!;
		total += visibleWidth(item.seg.variants[tier]);
		if (i > 0) total += sepWidth;
	}
	return total;
}

function measureRow(left: readonly ActiveItem[], right: readonly ActiveItem[], sepWidth: number): number {
	const lw = measureSide(left, sepWidth);
	const rw = measureSide(right, sepWidth);
	if (lw > 0 && rw > 0) return lw + MIN_ALIGN_GAP + rw;
	return lw + rw;
}

function packRow(theme: Theme, segments: readonly RenderedSegment[], width: number): string {
	if (segments.length === 0 || width <= 0) return "";

	let left: ActiveItem[] = segments.filter((s) => s.side === "left").map((seg) => ({ seg, tierIdx: 0 }));
	let right: ActiveItem[] = segments.filter((s) => s.side === "right").map((seg) => ({ seg, tierIdx: 0 }));

	const normalSep = renderSep(theme);
	const tightSep = renderTightSep(theme);
	const normalSepW = visibleWidth(normalSep);
	const tightSepW = visibleWidth(tightSep);

	let useTight = false;
	const currentWidth = () => measureRow(left, right, useTight ? tightSepW : normalSepW);

	// Step 1: Degrade segments from full -> compact -> minimal, lowest priority (highest number) first
	while (currentWidth() > width) {
		const all = [...left, ...right];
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
		if (candidate) {
			candidate.tierIdx += 1;
			continue;
		}
		if (!useTight) {
			useTight = true;
			continue;
		}
		break;
	}

	// Step 2: Drop lowest-priority droppable segments until the row fits cleanly
	while (currentWidth() > width) {
		const all = [...left, ...right].filter((item) => item.seg.droppable);
		if (all.length === 0) break;
		let worst = all[0]!;
		for (const item of all) {
			if (item.seg.priority >= worst.seg.priority) worst = item;
		}
		left = left.filter((i) => i !== worst);
		right = right.filter((i) => i !== worst);
	}

	// Step 3: Greedy re-promotion (highest priority first) to reclaim slack left after a wide segment shrank/dropped
	if (useTight && measureRow(left, right, normalSepW) <= width) {
		useTight = false;
	}
	const survivors = [...left, ...right].sort((a, b) => a.seg.priority - b.seg.priority);
	for (const item of survivors) {
		while (item.tierIdx > 0) {
			item.tierIdx -= 1;
			if (currentWidth() > width) {
				item.tierIdx += 1;
				break;
			}
		}
	}

	const sep = useTight ? tightSep : normalSep;
	const leftStr = left.map((i) => i.seg.variants[TIER_ORDER[i.tierIdx]!]).join(sep);
	const rightStr = right.map((i) => i.seg.variants[TIER_ORDER[i.tierIdx]!]).join(sep);

	if (!leftStr && !rightStr) return "";
	if (!rightStr) return truncateToWidth(leftStr, width, "…");
	if (!leftStr) return truncateToWidth(rightStr, width, "…");

	const lw = visibleWidth(leftStr);
	const rw = visibleWidth(rightStr);
	const gap = width - lw - rw;
	if (gap >= 1) {
		return truncateToWidth(leftStr + " ".repeat(gap) + rightStr, width, "…");
	}
	return truncateToWidth(`${leftStr} ${rightStr}`, width, "…");
}

// ---------------------------------------------------------------------------
// Multi-Line Layout Orchestrator
// ---------------------------------------------------------------------------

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
	if (width <= 0) return [];

	const effectiveMaxLines =
		config.layout === "compact"
			? 1
			: config.layout === "detailed"
				? Math.max(3, config.maxLines)
				: config.maxLines;

	const model = buildModelSegment(theme, snap);
	const thinking = buildThinkingSegment(theme, snap);
	const context = buildContextSegment(theme, snap, config.context);
	const cwd = buildCwdSegment(theme, snap, config.showCwd);
	const git = buildGitSegment(theme, snap, config.git);
	const subagents = buildSubagentSegment(theme, snap, config.subagents);
	const extensions = buildExtensionStatusesSegment(theme, snap, config.showExtensionStatuses);

	const rows: RenderedSegment[][] = [];

	if (effectiveMaxLines <= 1) {
		// Single-line compact mode
		const quota = buildQuotaSegment(theme, snap, config.quota, "left");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "right");
		const lastRound = buildLastRoundSegment(theme, snap, config.lastRound, "right");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "right");
		const sub = buildSubagentSegment(theme, snap, config.subagents, "right");
		rows.push(
			[model, thinking, context, quota, git, tps, lastRound, sessionTotal, sub, cwd, extensions].filter(
				(s): s is RenderedSegment => s !== undefined,
			),
		);
	} else if (config.layout === "detailed" || (config.layout === "auto" && effectiveMaxLines >= 3 && width < 78)) {
		// 3-line mode (explicit detailed, or auto-expanded on narrow terminals when maxLines >= 3)
		const quota = buildQuotaSegment(theme, snap, config.quota, "right");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "left");
		const lastRound = buildLastRoundSegment(theme, snap, config.lastRound, "left");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "left");
		const sub = buildSubagentSegment(theme, snap, config.subagents, "right");

		rows.push([model, thinking, context, quota].filter((s): s is RenderedSegment => s !== undefined));
		rows.push([tps, lastRound, sessionTotal, sub].filter((s): s is RenderedSegment => s !== undefined));
		rows.push([cwd, git, extensions].filter((s): s is RenderedSegment => s !== undefined));
	} else {
		// Balanced 2-line mode (default):
		// Line 1 (Engine):   Model + Thinking + Context  <--->  Quota (+ Reset) + Output Rate (tok/s)
		// Line 2 (Workspace): CWD + Git + Subagents      <--->  Last Round + Session Total + Extensions
		const quota = buildQuotaSegment(theme, snap, config.quota, "right");
		const tps = buildTokensPerSecondSegment(theme, snap, config.tokensPerSecond, "right");
		const lastRound = buildLastRoundSegment(theme, snap, config.lastRound, "right");
		const sessionTotal = buildSessionTotalSegment(theme, snap, config.sessionTotal, "right");

		rows.push([model, thinking, context, quota, tps].filter((s): s is RenderedSegment => s !== undefined));
		rows.push(
			[cwd, git, subagents, lastRound, sessionTotal, extensions].filter(
				(s): s is RenderedSegment => s !== undefined,
			),
		);
	}

	const rendered: string[] = [];
	for (const row of rows) {
		if (row.length === 0) continue;
		const line = packRow(theme, row, width);
		if (line.length > 0) rendered.push(line);
	}

	return rendered.slice(0, effectiveMaxLines);
}
