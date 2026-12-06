import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BtwConfig, BtwDebateTransport, BtwLayoutMode } from "./types.ts";

export const DEFAULT_READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

export const DEFAULT_BTW_CONFIG: BtwConfig = {
	enabled: true,
	defaultLayout: "split",
	splitWidthPercent: 46,
	minSplitTerminalWidth: 100,
	readonlyTools: [...DEFAULT_READONLY_TOOLS],
	focusShortcuts: ["alt+/", "ctrl+alt+b", "ctrl+alt+w"],
	layoutShortcuts: ["alt+w", "alt+shift+m"],
	defaultPromoteAgent: "worker",
	autoWorktreeOnOverlap: true,
	keepParentCacheWarm: true,
	parentCacheTtlMs: 5 * 60 * 1_000,
	childCacheRetention: "short",
	persistEphemeral: false,
	ephemeralMaxAgeMs: 24 * 60 * 60 * 1_000,
	debateDefaultRounds: 2,
	debateDefaultModels: [],
	debateTransport: "auto",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
	try {
		return asRecord(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

export function resolvePiAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	return envDir && envDir.length > 0 ? envDir : join(homedir(), ".pi", "agent");
}

function parseLayout(raw: unknown): BtwLayoutMode | undefined {
	return raw === "split" || raw === "full" || raw === "float" ? raw : undefined;
}

function parseDebateTransport(raw: unknown): BtwDebateTransport | undefined {
	return raw === "auto" || raw === "subagents" || raw === "direct" ? raw : undefined;
}

function parseStringList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const list = raw
		.map((item) => (typeof item === "string" ? item.trim() : ""))
		.filter((item) => item.length > 0);
	return list.length > 0 ? [...new Set(list)] : undefined;
}

function parseShortcutEnv(raw: string | undefined): string[] | undefined {
	if (!raw?.trim()) return undefined;
	const parts = raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter((s) => s.length > 0);
	return parts.length > 0 ? parts : undefined;
}

function applyRawConfig(base: BtwConfig, raw: Record<string, unknown> | undefined): BtwConfig {
	if (!raw) return base;
	const next: BtwConfig = {
		...base,
		readonlyTools: [...base.readonlyTools],
		focusShortcuts: [...base.focusShortcuts],
		layoutShortcuts: [...base.layoutShortcuts],
		debateDefaultModels: [...base.debateDefaultModels],
	};

	if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
	const layout = parseLayout(raw.defaultLayout);
	if (layout) next.defaultLayout = layout;
	if (typeof raw.splitWidthPercent === "number" && Number.isFinite(raw.splitWidthPercent)) {
		next.splitWidthPercent = Math.max(28, Math.min(75, Math.round(raw.splitWidthPercent)));
	}
	if (typeof raw.minSplitTerminalWidth === "number" && Number.isFinite(raw.minSplitTerminalWidth)) {
		next.minSplitTerminalWidth = Math.max(60, Math.min(240, Math.round(raw.minSplitTerminalWidth)));
	}
	const readonlyTools = parseStringList(raw.readonlyTools);
	if (readonlyTools) next.readonlyTools = readonlyTools;
	const focusShortcuts = parseStringList(raw.focusShortcuts);
	if (focusShortcuts) next.focusShortcuts = focusShortcuts.map((s) => s.toLowerCase());
	const layoutShortcuts = parseStringList(raw.layoutShortcuts);
	if (layoutShortcuts) next.layoutShortcuts = layoutShortcuts.map((s) => s.toLowerCase());
	if (typeof raw.defaultPromoteAgent === "string" && raw.defaultPromoteAgent.trim().length > 0) {
		next.defaultPromoteAgent = raw.defaultPromoteAgent.trim();
	}
	if (typeof raw.autoWorktreeOnOverlap === "boolean") next.autoWorktreeOnOverlap = raw.autoWorktreeOnOverlap;
	if (typeof raw.keepParentCacheWarm === "boolean") next.keepParentCacheWarm = raw.keepParentCacheWarm;
	if (typeof raw.parentCacheTtlMs === "number" && Number.isFinite(raw.parentCacheTtlMs) && raw.parentCacheTtlMs >= 30_000) {
		next.parentCacheTtlMs = Math.round(raw.parentCacheTtlMs);
	}
	if (raw.childCacheRetention === "short" || raw.childCacheRetention === "inherit") {
		next.childCacheRetention = raw.childCacheRetention;
	}
	if (typeof raw.persistEphemeral === "boolean") next.persistEphemeral = raw.persistEphemeral;
	if (typeof raw.ephemeralMaxAgeMs === "number" && Number.isFinite(raw.ephemeralMaxAgeMs) && raw.ephemeralMaxAgeMs >= 60_000) {
		next.ephemeralMaxAgeMs = Math.round(raw.ephemeralMaxAgeMs);
	}
	if (typeof raw.debateDefaultRounds === "number" && Number.isFinite(raw.debateDefaultRounds)) {
		next.debateDefaultRounds = Math.max(1, Math.min(5, Math.round(raw.debateDefaultRounds)));
	}
	const debateModels = parseStringList(raw.debateDefaultModels);
	if (debateModels) next.debateDefaultModels = debateModels;
	const transport = parseDebateTransport(raw.debateTransport);
	if (transport) next.debateTransport = transport;
	if (typeof raw.storageDir === "string" && raw.storageDir.trim().length > 0) {
		next.storageDir = raw.storageDir.trim();
	}
	return next;
}

export function loadBtwConfig(cwd: string, projectTrusted: boolean, agentDir = resolvePiAgentDir()): BtwConfig {
	let cfg: BtwConfig = {
		...DEFAULT_BTW_CONFIG,
		readonlyTools: [...DEFAULT_BTW_CONFIG.readonlyTools],
		focusShortcuts: [...DEFAULT_BTW_CONFIG.focusShortcuts],
		layoutShortcuts: [...DEFAULT_BTW_CONFIG.layoutShortcuts],
		debateDefaultModels: [...DEFAULT_BTW_CONFIG.debateDefaultModels],
	};

	const globalSettings = readJsonFile(join(agentDir, "settings.json"));
	cfg = applyRawConfig(cfg, asRecord(globalSettings?.btw));

	const globalBtwFile = readJsonFile(join(agentDir, "pi-btw.json"));
	cfg = applyRawConfig(cfg, globalBtwFile);

	if (projectTrusted && cwd) {
		const projectSettings = readJsonFile(join(cwd, ".pi", "settings.json"));
		cfg = applyRawConfig(cfg, asRecord(projectSettings?.btw));
	}

	const envFocus = parseShortcutEnv(process.env.PI_BTW_FOCUS_KEYS);
	if (envFocus) cfg.focusShortcuts = envFocus;

	const envRetention = process.env.PI_CACHE_RETENTION?.trim().toLowerCase();
	if (envRetention === "long") {
		cfg.parentCacheTtlMs = Math.max(cfg.parentCacheTtlMs, 60 * 60 * 1_000);
	}

	return cfg;
}
