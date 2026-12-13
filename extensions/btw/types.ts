import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import type { FileEntry } from "@earendil-works/pi-coding-agent";

export type BtwLayoutMode = "center" | "full";
export type BtwThreadMode = "readonly" | "promoted" | "debate";
export type BtwThreadLifecycle = "ephemeral" | "saved" | "promoted";
export type BtwAnchorState = "aligned" | "drifted" | "compacted" | "orphaned";
export type BtwDebateTransport = "auto" | "subagents" | "direct";
export type BtwRecoveryMode = "live" | "snapshot" | "legacy_text" | "cross_session" | "orphan_parent";

export interface BtwRetryState {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage?: string;
}

export interface BtwStoreDoctorReport {
	rootDir: string;
	scannedFiles: number;
	validThreads: number;
	repairedOrphans: string[];
	migratedThreads: string[];
	corruptedFiles: Array<{ path: string; reason: string }>;
	cleanedStaleLocks: string[];
	cleanedTempFiles: string[];
	indexRebuilt: boolean;
}

export interface BtwModelRef {
	provider: string;
	id: string;
	api?: string;
}

export interface BtwUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface BtwToolActivity {
	id: string;
	name: string;
	status: "running" | "ok" | "blocked" | "error";
	summary?: string;
}

export interface BtwAnchorSnapshot {
	parentSessionId: string;
	parentSessionFile: string | null;
	anchorLeafId: string | null;
	forkedAtMs: number;
	parentMessageCount: number;
	parentModel?: {
		provider: string;
		api: string;
		model: string;
	};
	lastImportedLeafId?: string | null;
}

export interface BtwExchangeEntry {
	id: string;
	timestamp: number;
	role: "user" | "assistant" | "system_note" | "debate_round";
	text: string;
	thinking?: string;
	model?: string;
	provider?: string;
	usage?: BtwUsageTotals;
	cacheHitRatio?: number;
	toolCalls?: BtwToolActivity[];
	debateSpeaker?: string;
	debateRound?: number;
	/** Marks whether this turn was executed on the promoted pi-subagents runner (already counted in subagents RPC cost). */
	viaSubagentRunId?: string;
}

export interface BtwDebateConfig {
	models: string[];
	rounds: number;
	transport: BtwDebateTransport;
	synthesizerModel?: string;
}

export interface BtwThreadRecord {
	version: 1;
	schemaVersion?: 1 | 2;
	id: string;
	title?: string;
	lifecycle: BtwThreadLifecycle;
	mode: BtwThreadMode;
	cwd: string;
	createdAtMs: number;
	updatedAtMs: number;
	anchor: BtwAnchorSnapshot;
	modelOverride?: BtwModelRef;
	thinkingOverride?: ThinkingLevel;
	promotedRunId?: string;
	promotedAgent?: string;
	promotedWorktree?: boolean;
	promotedAsyncDir?: string;
	debateConfig?: BtwDebateConfig;
	/** Cumulative BTW-local usage (excludes turns executed inside promoted pi-subagents runs). */
	localUsage: BtwUsageTotals;
	/** Most recent prompt cache hit ratio in [0, 1]. */
	lastCacheHitRatio?: number;
	exchanges: BtwExchangeEntry[];
	/** Canonical Pi SessionManager entries (header + entries) for lossless re-hydration across restarts. */
	sessionEntries?: FileEntry[];
}

export interface BtwThreadSummary {
	id: string;
	title?: string;
	lifecycle: BtwThreadLifecycle;
	mode: BtwThreadMode;
	cwd: string;
	parentSessionId: string;
	anchorLeafId: string | null;
	promotedRunId?: string;
	createdAtMs: number;
	updatedAtMs: number;
	exchangeCount: number;
	preview: string;
	lastCacheHitRatio?: number;
}

export interface BtwDriftStatus {
	state: BtwAnchorState;
	driftTurns: number;
	currentLeafId: string | null;
	compactedAfterAnchor: boolean;
	parentTouchedFiles: string[];
}

export interface BtwParentPrefixSnapshot {
	capturedAtMs: number;
	sessionId: string;
	leafId: string | null;
	systemMessages: SystemMessage[];
	model?: {
		provider: string;
		api: string;
		model: string;
	};
}

export interface BtwSearchResult {
	summary: BtwThreadSummary;
	score: number;
	snippet: string;
}

export interface BtwConfig {
	enabled: boolean;
	defaultLayout: BtwLayoutMode;
	readonlyTools: string[];
	defaultPromoteAgent: string;
	autoWorktreeOnOverlap: boolean;
	keepParentCacheWarm: boolean;
	parentCacheTtlMs: number;
	childCacheRetention: "short" | "inherit";
	persistEphemeral: boolean;
	ephemeralMaxAgeMs: number;
	debateDefaultRounds: number;
	debateDefaultModels: string[];
	debateTransport: BtwDebateTransport;
	storageDir?: string;
}

export function emptyBtwUsage(): BtwUsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

export function addBtwUsage(target: BtwUsageTotals, delta: Partial<BtwUsageTotals> | undefined): void {
	if (!delta) return;
	if (typeof delta.input === "number" && Number.isFinite(delta.input) && delta.input > 0) target.input += delta.input;
	if (typeof delta.output === "number" && Number.isFinite(delta.output) && delta.output > 0)
		target.output += delta.output;
	if (typeof delta.cacheRead === "number" && Number.isFinite(delta.cacheRead) && delta.cacheRead > 0) {
		target.cacheRead += delta.cacheRead;
	}
	if (typeof delta.cacheWrite === "number" && Number.isFinite(delta.cacheWrite) && delta.cacheWrite > 0) {
		target.cacheWrite += delta.cacheWrite;
	}
	if (typeof delta.cost === "number" && Number.isFinite(delta.cost) && delta.cost > 0) target.cost += delta.cost;
	if (typeof delta.turns === "number" && Number.isFinite(delta.turns) && delta.turns > 0) target.turns += delta.turns;
}

export function cloneBtwUsage(src: BtwUsageTotals): BtwUsageTotals {
	return {
		input: src.input,
		output: src.output,
		cacheRead: src.cacheRead,
		cacheWrite: src.cacheWrite,
		cost: src.cost,
		turns: src.turns,
	};
}

export function computeCacheHitRatio(
	usage: Pick<BtwUsageTotals, "input" | "cacheRead" | "cacheWrite">,
): number | undefined {
	const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
	if (totalInput <= 0) return undefined;
	return usage.cacheRead / totalInput;
}

export function truncateAscii(text: string, maxLen: number): string {
	if (maxLen <= 0) return "";
	if (text.length <= maxLen) return text;
	if (maxLen <= 3) return ".".repeat(maxLen);
	return `${text.slice(0, maxLen - 3)}...`;
}
