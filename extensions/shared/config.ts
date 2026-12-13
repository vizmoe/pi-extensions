import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";

export interface LoadHostSettingsOptions {
	/** Top-level key inside `settings.json` (e.g. `"statusline"`, `"btw"`, `"interview"`). */
	section: string;
	/** Active workspace directory for optional project-level `<CONFIG_DIR_NAME>/settings.json`. */
	cwd?: string;
	/** Must be `true` (from `ctx.isProjectTrusted()`) before any project-level settings file is read. */
	projectTrusted: boolean;
	/** Explicit agent directory override (primarily for tests). Defaults to `resolvePiAgentDir(env)`. */
	agentDir?: string;
	/** Optional standalone JSON file inside `agentDir` (e.g. `"pi-btw.json"`, `"pi-interview.json"`). */
	standaloneFile?: string;
	/** Optional process environment override (primarily for tests). */
	env?: NodeJS.ProcessEnv;
}

export interface LoadedHostExtensionSettings {
	agentDir: string;
	globalSettings?: Record<string, unknown>;
	globalSection?: Record<string, unknown>;
	standalone?: Record<string, unknown>;
	projectSettings?: Record<string, unknown>;
	projectSection?: Record<string, unknown>;
	/** Paths of settings files that were successfully loaded (ordered from lowest to highest precedence). */
	sources: string[];
}

export function getHostConfigDirName(): string {
	return CONFIG_DIR_NAME || ".pi";
}

export function getPiRuntimeVersion(): string {
	return VERSION || "unknown";
}

export function asConfigRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function readJsonRecordSafe(filePath: string): Record<string, unknown> | undefined {
	try {
		if (!existsSync(filePath)) return undefined;
		return asConfigRecord(JSON.parse(readFileSync(filePath, "utf8")));
	} catch {
		return undefined;
	}
}

function expandHomePrefix(rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
		return join(homedir(), rawPath.slice(2));
	}
	return rawPath;
}

/**
 * Resolve the active Pi agent directory dynamically (never cached at module load),
 * preferring Pi's own `getAgentDir()` so `--agent-dir`, `PI_CODING_AGENT_DIR`,
 * `~` expansion, and custom host config directory names stay aligned.
 */
export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env.PI_CODING_AGENT_DIR;
	const trimmed = raw?.trim();
	if (env === process.env && (raw === undefined || (trimmed !== undefined && trimmed.length > 0))) {
		return getAgentDir();
	}
	if (trimmed && trimmed.length > 0) {
		return expandHomePrefix(trimmed);
	}
	return join(homedir(), getHostConfigDirName(), "agent");
}

/**
 * Unified host settings loader shared by `statusline`, `pi-btw`, and `pi-interview`.
 * Enforces `projectTrusted === true` (fail-closed) before reading any project-level settings file.
 */
export function loadHostExtensionSettings(options: LoadHostSettingsOptions): LoadedHostExtensionSettings {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? resolvePiAgentDir(env);
	const sources: string[] = [];

	const globalSettingsPath = join(agentDir, "settings.json");
	const globalSettings = readJsonRecordSafe(globalSettingsPath);
	const globalSection = asConfigRecord(globalSettings?.[options.section]);
	if (globalSection) sources.push(globalSettingsPath);

	let standalone: Record<string, unknown> | undefined;
	if (options.standaloneFile) {
		const standalonePath = join(agentDir, options.standaloneFile);
		standalone = readJsonRecordSafe(standalonePath);
		if (standalone) sources.push(standalonePath);
	}

	let projectSettings: Record<string, unknown> | undefined;
	let projectSection: Record<string, unknown> | undefined;
	if (options.projectTrusted === true && options.cwd) {
		const projectSettingsPath = join(options.cwd, getHostConfigDirName(), "settings.json");
		projectSettings = readJsonRecordSafe(projectSettingsPath);
		projectSection = asConfigRecord(projectSettings?.[options.section]);
		if (projectSection) sources.push(projectSettingsPath);
	}

	return {
		agentDir,
		...(globalSettings ? { globalSettings } : {}),
		...(globalSection ? { globalSection } : {}),
		...(standalone ? { standalone } : {}),
		...(projectSettings ? { projectSettings } : {}),
		...(projectSection ? { projectSection } : {}),
		sources,
	};
}
