import { loadHostExtensionSettings, resolvePiAgentDir } from "../shared/config.ts";
import type { BtwConfig, BtwDebateTransport, BtwLayoutMode } from "./types.ts";

export { resolvePiAgentDir };

export const DEFAULT_READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

export const DEFAULT_BTW_CONFIG: BtwConfig = {
	enabled: true,
	defaultLayout: "center",
	readonlyTools: [...DEFAULT_READONLY_TOOLS],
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

function parseLayout(raw: unknown): BtwLayoutMode | undefined {
	if (raw === "center" || raw === "full") return raw;
	// Gracefully migrate legacy side-split / float configs to the centered modal sheet
	if (raw === "split" || raw === "float") return "center";
	return undefined;
}

function parseDebateTransport(raw: unknown): BtwDebateTransport | undefined {
	return raw === "auto" || raw === "subagents" || raw === "direct" ? raw : undefined;
}

function parseStringList(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const list = raw.map((item) => (typeof item === "string" ? item.trim() : "")).filter((item) => item.length > 0);
	return list.length > 0 ? [...new Set(list)] : undefined;
}

function applyRawConfig(base: BtwConfig, raw: Record<string, unknown> | undefined): BtwConfig {
	if (!raw) return base;
	const next: BtwConfig = {
		...base,
		readonlyTools: [...base.readonlyTools],
		debateDefaultModels: [...base.debateDefaultModels],
	};

	if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
	const layout = parseLayout(raw.defaultLayout);
	if (layout) next.defaultLayout = layout;
	const readonlyTools = parseStringList(raw.readonlyTools);
	if (readonlyTools) next.readonlyTools = readonlyTools;
	if (typeof raw.defaultPromoteAgent === "string" && raw.defaultPromoteAgent.trim().length > 0) {
		next.defaultPromoteAgent = raw.defaultPromoteAgent.trim();
	}
	if (typeof raw.autoWorktreeOnOverlap === "boolean") next.autoWorktreeOnOverlap = raw.autoWorktreeOnOverlap;
	if (typeof raw.keepParentCacheWarm === "boolean") next.keepParentCacheWarm = raw.keepParentCacheWarm;
	if (
		typeof raw.parentCacheTtlMs === "number" &&
		Number.isFinite(raw.parentCacheTtlMs) &&
		raw.parentCacheTtlMs >= 30_000
	) {
		next.parentCacheTtlMs = Math.round(raw.parentCacheTtlMs);
	}
	if (raw.childCacheRetention === "short" || raw.childCacheRetention === "inherit") {
		next.childCacheRetention = raw.childCacheRetention;
	}
	if (typeof raw.persistEphemeral === "boolean") next.persistEphemeral = raw.persistEphemeral;
	if (
		typeof raw.ephemeralMaxAgeMs === "number" &&
		Number.isFinite(raw.ephemeralMaxAgeMs) &&
		raw.ephemeralMaxAgeMs >= 60_000
	) {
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
	const loaded = loadHostExtensionSettings({
		section: "btw",
		cwd,
		projectTrusted,
		agentDir,
		standaloneFile: "pi-btw.json",
	});
	let cfg: BtwConfig = {
		...DEFAULT_BTW_CONFIG,
		readonlyTools: [...DEFAULT_BTW_CONFIG.readonlyTools],
		debateDefaultModels: [...DEFAULT_BTW_CONFIG.debateDefaultModels],
	};

	cfg = applyRawConfig(cfg, loaded.globalSection);
	cfg = applyRawConfig(cfg, loaded.standalone);
	cfg = applyRawConfig(cfg, loaded.projectSection);

	const envRetention = process.env.PI_CACHE_RETENTION?.trim().toLowerCase();
	if (envRetention === "long") {
		cfg.parentCacheTtlMs = Math.max(cfg.parentCacheTtlMs, 60 * 60 * 1_000);
	}

	return cfg;
}
