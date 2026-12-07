import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type InterviewHostMode = ExtensionContext["mode"];

export type GlimpseMode = "on-demand" | "auto" | "off";
export type NoninteractivePolicy = "unavailable" | "defaults";

export interface InterviewConfig {
	enabled: boolean;
	glimpse: GlimpseMode;
	glimpseWidth: number;
	glimpseHeight: number;
	glimpseFloating: boolean;
	preselectRecommended: boolean;
	noninteractivePolicy: NoninteractivePolicy;
	preseededAnswers?: Record<string, unknown>;
	emitBell: boolean;
}

export const DEFAULT_INTERVIEW_CONFIG: InterviewConfig = {
	enabled: true,
	glimpse: "auto",
	glimpseWidth: 740,
	glimpseHeight: 640,
	glimpseFloating: false,
	preselectRecommended: false,
	noninteractivePolicy: "unavailable",
	emitBell: true,
};

export interface GlimpseWindowLike {
	on(event: "ready" | "message" | "closed" | "error", listener: (...args: unknown[]) => void): unknown;
	off?(event: "ready" | "message" | "closed" | "error", listener: (...args: unknown[]) => void): unknown;
	removeListener?(event: "ready" | "message" | "closed" | "error", listener: (...args: unknown[]) => void): unknown;
	send(js: string): void;
	setHTML?(html: string): void;
	show?(options?: { title?: string }): void;
	close(): void;
}

export interface GlimpseOpenOptions {
	width?: number;
	height?: number;
	title?: string;
	floating?: boolean;
	frameless?: boolean;
	noDock?: boolean;
	autoClose?: boolean;
	openLinks?: boolean;
}

export interface GlimpseNativeHostInfo {
	path: string;
	platform: string;
	buildHint?: string;
}

export interface GlimpseModuleLike {
	open(html: string, options?: GlimpseOpenOptions): GlimpseWindowLike;
	getNativeHostInfo?(): GlimpseNativeHostInfo;
}

export type GlimpseModuleLoader = () => Promise<GlimpseModuleLike | undefined>;

export interface InterviewCapabilities {
	mode: InterviewHostMode;
	hasUI: boolean;
	isRemote: boolean;
	tuiSupported: boolean;
	rpcDialogSupported: boolean;
	glimpseAvailable: boolean;
	glimpseReason: string;
	glimpseModule?: GlimpseModuleLike;
	recommendedTransport: "tui+glimpse" | "tui" | "rpc" | "noninteractive";
}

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

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const envDir = env.PI_CODING_AGENT_DIR?.trim();
	return envDir && envDir.length > 0 ? envDir : join(homedir(), ".pi", "agent");
}

function parseGlimpseMode(raw: unknown): GlimpseMode | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "on-demand" || lower === "auto" || lower === "off") return lower;
	return undefined;
}

function parseNoninteractivePolicy(raw: unknown): NoninteractivePolicy | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "unavailable" || lower === "defaults") return lower;
	return undefined;
}

function applyRawConfig(base: InterviewConfig, raw: Record<string, unknown> | undefined): InterviewConfig {
	if (!raw) return base;
	const next: InterviewConfig = {
		...base,
		...(base.preseededAnswers ? { preseededAnswers: { ...base.preseededAnswers } } : {}),
	};

	if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
	const glimpse = parseGlimpseMode(raw.glimpse);
	if (glimpse) next.glimpse = glimpse;
	if (typeof raw.glimpseWidth === "number" && Number.isFinite(raw.glimpseWidth)) {
		next.glimpseWidth = Math.max(420, Math.min(1600, Math.round(raw.glimpseWidth)));
	}
	if (typeof raw.glimpseHeight === "number" && Number.isFinite(raw.glimpseHeight)) {
		next.glimpseHeight = Math.max(360, Math.min(1200, Math.round(raw.glimpseHeight)));
	}
	if (typeof raw.glimpseFloating === "boolean") next.glimpseFloating = raw.glimpseFloating;
	if (typeof raw.preselectRecommended === "boolean") next.preselectRecommended = raw.preselectRecommended;
	const noninteractivePolicy = parseNoninteractivePolicy(raw.noninteractivePolicy);
	if (noninteractivePolicy) next.noninteractivePolicy = noninteractivePolicy;
	const preseeded = asRecord(raw.preseededAnswers);
	if (preseeded) next.preseededAnswers = { ...preseeded };
	if (typeof raw.emitBell === "boolean") next.emitBell = raw.emitBell;

	return next;
}

export function loadInterviewConfig(
	cwd: string,
	projectTrusted: boolean,
	agentDir = resolvePiAgentDir(),
	env: NodeJS.ProcessEnv = process.env,
): InterviewConfig {
	let cfg: InterviewConfig = { ...DEFAULT_INTERVIEW_CONFIG };

	const globalSettings = readJsonFile(join(agentDir, "settings.json"));
	cfg = applyRawConfig(cfg, asRecord(globalSettings?.interview));

	const globalInterviewFile = readJsonFile(join(agentDir, "pi-interview.json"));
	cfg = applyRawConfig(cfg, globalInterviewFile);

	if (projectTrusted && cwd) {
		const projectSettings = readJsonFile(join(cwd, ".pi", "settings.json"));
		cfg = applyRawConfig(cfg, asRecord(projectSettings?.interview));
	}

	const envGlimpse = parseGlimpseMode(env.PI_INTERVIEW_GLIMPSE);
	if (envGlimpse) cfg.glimpse = envGlimpse;

	if (env.PI_INTERVIEW_PRESEED?.trim()) {
		try {
			const parsed = asRecord(JSON.parse(env.PI_INTERVIEW_PRESEED));
			if (parsed) cfg.preseededAnswers = parsed;
		} catch {
			// Ignore malformed env preseed JSON cleanly
		}
	}

	return cfg;
}

export function isRemoteTerminalSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(
		env.SSH_CONNECTION?.trim() ||
			env.SSH_CLIENT?.trim() ||
			env.SSH_TTY?.trim() ||
			env.MOSH_SERVER_SIGNAL_TMOUT?.trim(),
	);
}

/**
 * Resolve candidate locations for optional `glimpseui`, including Pi's user/project
 * npm package directories (`~/.pi/agent/npm/node_modules/glimpseui`, `.pi/npm/node_modules/glimpseui`).
 */
export function resolveGlimpseCandidatePaths(
	agentDir = resolvePiAgentDir(),
	cwd?: string,
	execPath = process.execPath,
): string[] {
	const paths: string[] = [
		join(agentDir, "npm", "node_modules", "glimpseui", "src", "glimpse.mjs"),
		join(agentDir, "node_modules", "glimpseui", "src", "glimpse.mjs"),
	];
	if (cwd) {
		paths.push(
			join(cwd, ".pi", "npm", "node_modules", "glimpseui", "src", "glimpse.mjs"),
			join(cwd, "node_modules", "glimpseui", "src", "glimpse.mjs"),
		);
	}
	if (execPath) {
		paths.push(join(dirname(dirname(execPath)), "lib", "node_modules", "glimpseui", "src", "glimpse.mjs"));
	}
	return [...new Set(paths)];
}

/**
 * Dynamically load optional `glimpseui` without introducing any static dependency or direct subprocess import.
 * Checks standard Node resolution first, then Pi's `~/.pi/agent/npm/node_modules/glimpseui` and project/global installs.
 */
export async function defaultGlimpseLoader(
	agentDir = resolvePiAgentDir(),
	cwd?: string,
): Promise<GlimpseModuleLike | undefined> {
	const moduleName = "glimpseui";
	const specifiers: string[] = [moduleName];
	for (const filePath of resolveGlimpseCandidatePaths(agentDir, cwd)) {
		if (existsSync(filePath)) {
			specifiers.push(pathToFileURL(filePath).href);
		}
	}

	for (const specifier of specifiers) {
		try {
			const mod = (await import(specifier)) as Partial<GlimpseModuleLike>;
			if (typeof mod?.open === "function") {
				return mod as GlimpseModuleLike;
			}
		} catch {
			// Optional dependency not installed at this location
		}
	}
	return undefined;
}

export interface CapabilityProbeOptions {
	mode: InterviewHostMode;
	hasUI: boolean;
	config: InterviewConfig;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	glimpseLoader?: GlimpseModuleLoader;
	pathExists?: (path: string) => boolean;
}

/**
 * Runtime Capability Negotiation across Pi's 4 execution modes (`tui`, `rpc`, `json`, `print`),
 * SSH/headless display detection, and optional `glimpseui` native binary availability.
 */
export async function probeInterviewCapabilities(
	options: CapabilityProbeOptions,
): Promise<InterviewCapabilities> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const pathExists = options.pathExists ?? existsSync;
	const isRemote = isRemoteTerminalSession(env);
	const tuiSupported = options.mode === "tui" && options.hasUI;
	const rpcDialogSupported = options.mode === "rpc" && options.hasUI;

	let glimpseAvailable = false;
	let glimpseReason = "Disabled by config (glimpse=off).";
	let glimpseModule: GlimpseModuleLike | undefined;

	if (!tuiSupported) {
		glimpseReason = `Glimpse enhancement requires interactive TUI mode (current mode: ${options.mode}).`;
	} else if (options.config.glimpse === "off") {
		glimpseReason = "Disabled by config (glimpse=off).";
	} else if (isRemote) {
		glimpseReason = "Skipped in remote SSH/mosh session (local GUI window would not appear on client display).";
	} else if (platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
		glimpseReason = "Skipped on headless Linux session (DISPLAY and WAYLAND_DISPLAY are unset).";
	} else if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
		glimpseReason = `Unsupported desktop platform for Glimpse (${platform}).`;
	} else {
		const loader = options.glimpseLoader ?? (() => defaultGlimpseLoader(resolvePiAgentDir(env), options.cwd));
		const loaded = await loader();
		if (!loaded) {
			glimpseReason = "Optional package 'glimpseui' is not installed (install with: pi install npm:glimpseui).";
		} else {
			try {
				const hostInfo = loaded.getNativeHostInfo?.();
				if (hostInfo && hostInfo.platform !== "linux-chromium" && !pathExists(hostInfo.path)) {
					glimpseReason = `glimpseui binary missing at ${hostInfo.path}${hostInfo.buildHint ? ` (${hostInfo.buildHint})` : ""}.`;
				} else {
					glimpseAvailable = true;
					glimpseModule = loaded;
					glimpseReason = hostInfo
						? `Available (${hostInfo.platform}).`
						: "Available.";
				}
			} catch (err) {
				glimpseReason = `glimpseui host check failed: ${err instanceof Error ? err.message : String(err)}`;
			}
		}
	}

	let recommendedTransport: InterviewCapabilities["recommendedTransport"];
	if (tuiSupported) {
		recommendedTransport =
			glimpseAvailable && options.config.glimpse === "auto" ? "tui+glimpse" : "tui";
	} else if (rpcDialogSupported) {
		recommendedTransport = "rpc";
	} else {
		recommendedTransport = "noninteractive";
	}

	return {
		mode: options.mode,
		hasUI: options.hasUI,
		isRemote,
		tuiSupported,
		rpcDialogSupported,
		glimpseAvailable,
		glimpseReason,
		...(glimpseModule ? { glimpseModule } : {}),
		recommendedTransport,
	};
}
