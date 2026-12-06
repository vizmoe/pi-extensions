import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LayoutMode, QuotaDisplayMode, StatuslineConfig } from "./types.ts";

export const DEFAULT_CONFIG: StatuslineConfig = {
	enabled: true,
	layout: "auto",
	maxLines: 3,
	showCwd: true,
	showExtensionStatuses: true,
	context: {
		enabled: true,
		showBar: false,
		barWidth: 5,
		showAutoCompact: true,
	},
	quota: {
		enabled: true,
		display: "remaining",
		showBar: true,
		barWidth: 6,
		showResetTime: true,
		magpieUrl: null,
		magpieRefreshSec: 60,
		builtinRefreshSec: 180,
	},
	tokensPerSecond: {
		enabled: true,
	},
	ttft: {
		enabled: true,
	},
	execution: {
		enabled: true,
	},
	lastRound: {
		enabled: true,
		showCache: true,
		showDuration: true,
	},
	sessionTotal: {
		enabled: true,
		showTokens: true,
	},
	git: {
		enabled: true,
		showAheadBehind: true,
		showUntracked: true,
		showWorktree: true,
		refreshSec: 15,
	},
	subagents: {
		enabled: true,
		maxVisible: 3,
		retainCompletedSec: 30,
		showSchedules: true,
	},
};

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asBool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function asInt(value: unknown, min: number, max: number, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function asLayoutMode(value: unknown, fallback: LayoutMode): LayoutMode {
	return value === "auto" || value === "compact" || value === "balanced" || value === "detailed" ? value : fallback;
}

function asQuotaDisplay(value: unknown, fallback: QuotaDisplayMode): QuotaDisplayMode {
	return value === "remaining" || value === "used" ? value : fallback;
}

function asNullableUrl(value: unknown, fallback: string | null): string | null {
	if (value === null) return null;
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function parseStatuslineConfig(globalRoot: unknown, projectRoot?: unknown): StatuslineConfig {
	const g = asRecord(asRecord(globalRoot).statusline);
	const p = asRecord(asRecord(projectRoot).statusline);
	const merged = { ...g, ...p };

	const ctxObj = { ...asRecord(g.context), ...asRecord(p.context) };
	const quotaObj = { ...asRecord(g.quota), ...asRecord(p.quota) };
	const tpsObj = { ...asRecord(g.tokensPerSecond), ...asRecord(p.tokensPerSecond) };
	const ttftObj = { ...asRecord(g.ttft), ...asRecord(p.ttft) };
	const execObj = { ...asRecord(g.execution), ...asRecord(p.execution) };
	const lastObj = { ...asRecord(g.lastRound), ...asRecord(p.lastRound) };
	const sessObj = { ...asRecord(g.sessionTotal), ...asRecord(p.sessionTotal) };
	const gitObj = { ...asRecord(g.git), ...asRecord(p.git) };
	const subObj = { ...asRecord(g.subagents), ...asRecord(p.subagents) };

	const layout = asLayoutMode(merged.layout, DEFAULT_CONFIG.layout);
	const defaultMaxLines = layout === "compact" ? 1 : layout === "balanced" ? 2 : DEFAULT_CONFIG.maxLines;

	return {
		enabled: asBool(merged.enabled, DEFAULT_CONFIG.enabled),
		layout,
		maxLines: asInt(merged.maxLines, 1, 4, defaultMaxLines),
		showCwd: asBool(merged.showCwd, DEFAULT_CONFIG.showCwd),
		showExtensionStatuses: asBool(merged.showExtensionStatuses, DEFAULT_CONFIG.showExtensionStatuses),
		context: {
			enabled: asBool(ctxObj.enabled, DEFAULT_CONFIG.context.enabled),
			showBar: asBool(ctxObj.showBar, DEFAULT_CONFIG.context.showBar),
			barWidth: asInt(ctxObj.barWidth, 3, 12, DEFAULT_CONFIG.context.barWidth),
			showAutoCompact: asBool(ctxObj.showAutoCompact, DEFAULT_CONFIG.context.showAutoCompact),
		},
		quota: {
			enabled: asBool(quotaObj.enabled, DEFAULT_CONFIG.quota.enabled),
			display: asQuotaDisplay(quotaObj.display, DEFAULT_CONFIG.quota.display),
			showBar: asBool(quotaObj.showBar, DEFAULT_CONFIG.quota.showBar),
			barWidth: asInt(quotaObj.barWidth, 3, 12, DEFAULT_CONFIG.quota.barWidth),
			showResetTime: asBool(quotaObj.showResetTime, DEFAULT_CONFIG.quota.showResetTime),
			magpieUrl: asNullableUrl(quotaObj.magpieUrl, DEFAULT_CONFIG.quota.magpieUrl),
			magpieRefreshSec: asInt(quotaObj.magpieRefreshSec, 10, 600, DEFAULT_CONFIG.quota.magpieRefreshSec),
			builtinRefreshSec: asInt(quotaObj.builtinRefreshSec, 30, 1800, DEFAULT_CONFIG.quota.builtinRefreshSec),
		},
		tokensPerSecond: {
			enabled: asBool(tpsObj.enabled, DEFAULT_CONFIG.tokensPerSecond.enabled),
		},
		ttft: {
			enabled: asBool(ttftObj.enabled, DEFAULT_CONFIG.ttft.enabled),
		},
		execution: {
			enabled: asBool(execObj.enabled, DEFAULT_CONFIG.execution.enabled),
		},
		lastRound: {
			enabled: asBool(lastObj.enabled, DEFAULT_CONFIG.lastRound.enabled),
			showCache: asBool(lastObj.showCache, DEFAULT_CONFIG.lastRound.showCache),
			showDuration: asBool(lastObj.showDuration, DEFAULT_CONFIG.lastRound.showDuration),
		},
		sessionTotal: {
			enabled: asBool(sessObj.enabled, DEFAULT_CONFIG.sessionTotal.enabled),
			showTokens: asBool(sessObj.showTokens, DEFAULT_CONFIG.sessionTotal.showTokens),
		},
		git: {
			enabled: asBool(gitObj.enabled, DEFAULT_CONFIG.git.enabled),
			showAheadBehind: asBool(gitObj.showAheadBehind, DEFAULT_CONFIG.git.showAheadBehind),
			showUntracked: asBool(gitObj.showUntracked, DEFAULT_CONFIG.git.showUntracked),
			showWorktree: asBool(gitObj.showWorktree, DEFAULT_CONFIG.git.showWorktree),
			refreshSec: asInt(gitObj.refreshSec, 3, 120, DEFAULT_CONFIG.git.refreshSec),
		},
		subagents: {
			enabled: asBool(subObj.enabled, DEFAULT_CONFIG.subagents.enabled),
			maxVisible: asInt(subObj.maxVisible, 1, 5, DEFAULT_CONFIG.subagents.maxVisible),
			retainCompletedSec: asInt(subObj.retainCompletedSec, 0, 300, DEFAULT_CONFIG.subagents.retainCompletedSec),
			showSchedules: asBool(subObj.showSchedules, DEFAULT_CONFIG.subagents.showSchedules),
		},
	};
}

function readJsonSafe(filePath: string): unknown {
	try {
		if (!existsSync(filePath)) return undefined;
		return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	} catch {
		return undefined;
	}
}

export function getPiAgentDir(): string {
	const override = process.env.PI_CODING_AGENT_DIR?.trim();
	return override && override.length > 0 ? override : join(homedir(), ".pi", "agent");
}

export function loadStatuslineConfig(cwd: string, projectTrusted: boolean): StatuslineConfig {
	const globalSettings = readJsonSafe(join(getPiAgentDir(), "settings.json"));
	const projectSettings = projectTrusted ? readJsonSafe(join(cwd, ".pi", "settings.json")) : undefined;
	return parseStatuslineConfig(globalSettings, projectSettings);
}

/** Read Pi's compaction.enabled setting (defaults to true, matching Pi 1.8.0). */
export function readAutoCompactEnabled(cwd: string, projectTrusted: boolean): boolean {
	const globalSettings = asRecord(readJsonSafe(join(getPiAgentDir(), "settings.json")));
	const projectSettings = projectTrusted ? asRecord(readJsonSafe(join(cwd, ".pi", "settings.json"))) : {};
	const mergedCompaction = { ...asRecord(globalSettings.compaction), ...asRecord(projectSettings.compaction) };
	return mergedCompaction.enabled !== false;
}
