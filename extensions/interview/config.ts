import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type InterviewHostMode = ExtensionContext["mode"];
export type GlimpseMode = "on-demand" | "auto" | "off";
export type WebMode = "on-demand" | "auto" | "always" | "off";
export type NoninteractivePolicy = "unavailable" | "defaults";

export interface InterviewConfig {
	enabled: boolean;
	glimpse: GlimpseMode;
	glimpseWidth: number;
	glimpseHeight: number;
	/** Float Glimpse window above normal desktop windows (`window.level = .floating`). */
	glimpseFloating: boolean;
	/** Hide Glimpse from macOS Dock & Cmd+Tab switcher (`activationPolicy = .accessory`). */
	glimpseNoDock: boolean;
	/** Borderless window chrome (`--frameless`). */
	glimpseFrameless: boolean;
	/** Pure-Node loopback HTTP browser surface (`on-demand` | `auto` | `always` | `off`). */
	web: WebMode;
	/** Starting loopback port for the optional HTTP surface (scans forward on collision; 0 = ephemeral). */
	webPort: number;
	preselectRecommended: boolean;
	noninteractivePolicy: NoninteractivePolicy;
	preseededAnswers?: Record<string, unknown>;
	emitBell: boolean;
}

export const DEFAULT_INTERVIEW_CONFIG: InterviewConfig = {
	enabled: true,
	glimpse: "auto",
	glimpseWidth: 760,
	glimpseHeight: 660,
	glimpseFloating: true,
	glimpseNoDock: true,
	glimpseFrameless: false,
	web: "on-demand",
	webPort: 8377,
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
	webAvailable: boolean;
	shouldAutoStartWeb: boolean;
	recommendedTransport: "tui+glimpse" | "tui+web" | "tui" | "rpc" | "noninteractive";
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

function parseWebMode(raw: unknown): WebMode | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "on-demand" || lower === "auto" || lower === "always" || lower === "off") return lower;
	return undefined;
}

function parseNoninteractivePolicy(raw: unknown): NoninteractivePolicy | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "unavailable" || lower === "defaults") return lower;
	return undefined;
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "1" || lower === "true" || lower === "yes" || lower === "on") return true;
	if (lower === "0" || lower === "false" || lower === "no" || lower === "off") return false;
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
	if (typeof raw.glimpseNoDock === "boolean") next.glimpseNoDock = raw.glimpseNoDock;
	if (typeof raw.glimpseFrameless === "boolean") next.glimpseFrameless = raw.glimpseFrameless;
	const web = parseWebMode(raw.web);
	if (web) next.web = web;
	if (typeof raw.webPort === "number" && Number.isFinite(raw.webPort)) {
		next.webPort = Math.max(0, Math.min(65535, Math.floor(raw.webPort)));
	}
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

	const envWeb = parseWebMode(env.PI_INTERVIEW_WEB);
	if (envWeb) cfg.web = envWeb;

	const envFloat = parseEnvBool(env.PI_INTERVIEW_GLIMPSE_FLOATING);
	if (envFloat !== undefined) cfg.glimpseFloating = envFloat;

	const envNoDock = parseEnvBool(env.PI_INTERVIEW_GLIMPSE_NO_DOCK);
	if (envNoDock !== undefined) cfg.glimpseNoDock = envNoDock;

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
		env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim() || env.MOSH_SERVER_SIGNAL_TMOUT?.trim(),
	);
}

interface GlimpseCandidate {
	filePath: string;
	trustedRoot: string;
}

function resolveGlimpseCandidatesWithRoots(
	agentDir = resolvePiAgentDir(),
	cwd?: string,
	execPath = process.execPath,
	projectTrusted = false,
): GlimpseCandidate[] {
	const candidates: GlimpseCandidate[] = [
		{
			filePath: join(agentDir, "npm", "node_modules", "glimpseui", "src", "glimpse.mjs"),
			trustedRoot: agentDir,
		},
		{
			filePath: join(agentDir, "node_modules", "glimpseui", "src", "glimpse.mjs"),
			trustedRoot: agentDir,
		},
	];
	if (projectTrusted === true && cwd) {
		candidates.push(
			{
				filePath: join(cwd, ".pi", "npm", "node_modules", "glimpseui", "src", "glimpse.mjs"),
				trustedRoot: cwd,
			},
			{
				filePath: join(cwd, "node_modules", "glimpseui", "src", "glimpse.mjs"),
				trustedRoot: cwd,
			},
		);
	}
	if (execPath) {
		const prefix = dirname(dirname(execPath));
		candidates.push({
			filePath: join(prefix, "lib", "node_modules", "glimpseui", "src", "glimpse.mjs"),
			trustedRoot: prefix,
		});
	}

	const seen = new Set<string>();
	const deduped: GlimpseCandidate[] = [];
	for (const c of candidates) {
		if (seen.has(c.filePath)) continue;
		seen.add(c.filePath);
		deduped.push(c);
	}
	return deduped;
}

function resolveVerifiedRealpath(filePath: string, trustedRoot: string): string | undefined {
	try {
		const realRoot = realpathSync(trustedRoot);
		const realFile = realpathSync(filePath);
		const rel = relative(realRoot, realFile);
		const firstSeg = rel.split(/[/\\]/)[0];
		if (!rel || firstSeg === ".." || isAbsolute(rel)) {
			return undefined;
		}
		return realFile;
	} catch {
		return undefined;
	}
}

/**
 * Resolve candidate locations for optional `glimpseui`, including Pi's user npm directory
 * (`~/.pi/agent/npm/node_modules/glimpseui`) and—only when `projectTrusted === true`—project-local directories.
 */
export function resolveGlimpseCandidatePaths(
	agentDir = resolvePiAgentDir(),
	cwd?: string,
	execPath = process.execPath,
	projectTrusted = false,
): string[] {
	return resolveGlimpseCandidatesWithRoots(agentDir, cwd, execPath, projectTrusted).map((c) => c.filePath);
}

/**
 * Dynamically load optional `glimpseui` without introducing any static dependency or direct subprocess import.
 * Checks standard Node resolution first, then Pi's `~/.pi/agent/npm/node_modules/glimpseui` and global installs
 * (plus project-local installs only when `projectTrusted === true`), verifying realpaths stay inside trusted roots.
 */
export async function defaultGlimpseLoader(
	agentDir = resolvePiAgentDir(),
	cwd?: string,
	projectTrusted = false,
	execPath = process.execPath,
): Promise<GlimpseModuleLike | undefined> {
	const moduleName = "glimpseui";
	const specifiers = new Set<string>([moduleName]);
	for (const candidate of resolveGlimpseCandidatesWithRoots(agentDir, cwd, execPath, projectTrusted)) {
		if (!existsSync(candidate.filePath)) continue;
		const verifiedRealPath = resolveVerifiedRealpath(candidate.filePath, candidate.trustedRoot);
		if (verifiedRealPath) {
			specifiers.add(pathToFileURL(verifiedRealPath).href);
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
	projectTrusted?: boolean;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	glimpseLoader?: GlimpseModuleLoader;
	pathExists?: (path: string) => boolean;
}

interface GlimpseProbeResult {
	available: boolean;
	reason: string;
	module?: GlimpseModuleLike;
}

function getGlimpseSkipReason(
	options: CapabilityProbeOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	isRemote: boolean,
	tuiSupported: boolean,
): string | undefined {
	if (!tuiSupported) {
		return `Glimpse enhancement requires interactive TUI mode (current mode: ${options.mode}).`;
	}
	if (options.config.glimpse === "off") {
		return "Disabled by config (glimpse=off).";
	}
	if (isRemote) {
		return "Skipped in remote SSH/mosh session (use loopback Web UI + SSH tunnel instead).";
	}
	if (platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
		return "Skipped on headless Linux session (DISPLAY and WAYLAND_DISPLAY are unset).";
	}
	if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
		return `Unsupported desktop platform for Glimpse (${platform}).`;
	}
	return undefined;
}

async function probeGlimpseCapability(
	options: CapabilityProbeOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	pathExists: (path: string) => boolean,
	isRemote: boolean,
	tuiSupported: boolean,
): Promise<GlimpseProbeResult> {
	const skipReason = getGlimpseSkipReason(options, env, platform, isRemote, tuiSupported);
	if (skipReason) {
		return { available: false, reason: skipReason };
	}

	const loader =
		options.glimpseLoader ??
		(() => defaultGlimpseLoader(resolvePiAgentDir(env), options.cwd, options.projectTrusted === true));
	const loaded = await loader();
	if (!loaded) {
		return {
			available: false,
			reason: "Optional package 'glimpseui' is not installed (install with: pi install npm:glimpseui).",
		};
	}

	try {
		const hostInfo = loaded.getNativeHostInfo?.();
		if (hostInfo && hostInfo.platform !== "linux-chromium" && !pathExists(hostInfo.path)) {
			const hintSuffix = hostInfo.buildHint ? ` (${hostInfo.buildHint})` : "";
			return { available: false, reason: `glimpseui binary missing at ${hostInfo.path}${hintSuffix}.` };
		}
		return {
			available: true,
			module: loaded,
			reason: hostInfo ? `Available (${hostInfo.platform}).` : "Available.",
		};
	} catch (err) {
		return {
			available: false,
			reason: `glimpseui host check failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

function selectRecommendedTransport(
	tuiSupported: boolean,
	rpcDialogSupported: boolean,
	glimpseAvailable: boolean,
	glimpseMode: InterviewConfig["glimpse"],
	shouldAutoStartWeb: boolean,
): InterviewCapabilities["recommendedTransport"] {
	if (tuiSupported) {
		if (glimpseAvailable && glimpseMode === "auto") return "tui+glimpse";
		return shouldAutoStartWeb ? "tui+web" : "tui";
	}
	return rpcDialogSupported ? "rpc" : "noninteractive";
}

/**
 * Runtime Capability Negotiation across Pi's 4 execution modes (`tui`, `rpc`, `json`, `print`),
 * SSH/headless display detection, optional `glimpseui` native binary, and pure-Node loopback web surface.
 */
export async function probeInterviewCapabilities(options: CapabilityProbeOptions): Promise<InterviewCapabilities> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const pathExists = options.pathExists ?? existsSync;
	const isRemote = isRemoteTerminalSession(env);
	const tuiSupported = options.mode === "tui" && options.hasUI;
	const rpcDialogSupported = options.mode === "rpc" && options.hasUI;

	const glimpse = await probeGlimpseCapability(options, env, platform, pathExists, isRemote, tuiSupported);
	const webAvailable = tuiSupported && options.config.web !== "off";
	const shouldAutoStartWeb =
		webAvailable &&
		(options.config.web === "always" || (options.config.web === "auto" && (isRemote || !glimpse.available)));
	const recommendedTransport = selectRecommendedTransport(
		tuiSupported,
		rpcDialogSupported,
		glimpse.available,
		options.config.glimpse,
		shouldAutoStartWeb,
	);

	return {
		mode: options.mode,
		hasUI: options.hasUI,
		isRemote,
		tuiSupported,
		rpcDialogSupported,
		glimpseAvailable: glimpse.available,
		glimpseReason: glimpse.reason,
		...(glimpse.module ? { glimpseModule: glimpse.module } : {}),
		webAvailable,
		shouldAutoStartWeb,
		recommendedTransport,
	};
}
