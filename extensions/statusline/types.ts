import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { BtwLedgerSnapshot } from "../shared/btw-protocol.ts";
import type { QuotaAmount, QuotaCurrency } from "../shared/format.ts";

export type { QuotaAmount, QuotaCurrency };

export type LayoutMode = "auto" | "compact" | "balanced" | "detailed";
export type QuotaDisplayMode = "remaining" | "used";

export interface StatuslineConfig {
	enabled: boolean;
	layout: LayoutMode;
	maxLines: number;
	showCwd: boolean;
	showExtensionStatuses: boolean;
	context: {
		enabled: boolean;
		showBar: boolean;
		barWidth: number;
	};
	fastMode: {
		enabled: boolean;
	};
	quota: {
		enabled: boolean;
		display: QuotaDisplayMode;
		showBar: boolean;
		barWidth: number;
		showResetTime: boolean;
		allowPrivateEndpoints: boolean;
		showRateLimits: boolean;
		magpieUrl: string | null;
		magpieRefreshSec: number;
		builtinRefreshSec: number;
	};
	tokensPerSecond: {
		enabled: boolean;
	};
	ttft: {
		enabled: boolean;
	};
	execution: {
		enabled: boolean;
	};
	lastRound: {
		enabled: boolean;
		showCache: boolean;
		showDuration: boolean;
	};
	sessionTotal: {
		enabled: boolean;
		showTokens: boolean;
	};
	git: {
		enabled: boolean;
		showAheadBehind: boolean;
		showUntracked: boolean;
		showWorktree: boolean;
		refreshSec: number;
	};
	subagents: {
		enabled: boolean;
		maxVisible: number;
		retainCompletedSec: number;
		showSchedules: boolean;
	};
}

export interface ContextSnapshot {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
	/** Number of context compactions along the active session branch. */
	compactionCount?: number;
}

export interface FastModeSnapshot {
	/** True when the active model/provider exposes a Fast Mode / priority tier option. */
	supported: boolean;
	/** True when Fast Mode (`service_tier: "priority"`) is currently active. */
	enabled: boolean;
	/** Authoritative source of the current Fast Mode state. */
	source: "magpie" | "override" | "model" | "observed" | "default";
}

export type RoundOutcome = "completed" | "running" | "truncated" | "aborted" | "error";

export type ExecutionPhase =
	| "prefill"
	| "thinking"
	| "streaming"
	| "tool_exec"
	| "compacting"
	| "retrying"
	| "awaiting_input";

export interface ActiveExecutionSnapshot {
	phase: ExecutionPhase;
	/** 1-based current agent-loop turn count (`turnIndex + 1`); 0 for standalone idle compaction. */
	turnNumber: number;
	/** Epoch ms when the active run (or standalone compaction) started. */
	startedAtMs: number;
	/** Top-level tool executions currently in flight. */
	activeToolCount: number;
	/** Name of the longest-running in-flight tool, if any. */
	primaryToolName?: string;
	/** Epoch ms when `primaryToolName` started (for >=30s amber hang cue). */
	primaryToolStartedAtMs?: number;
	/** Completed tool calls in this run so far. */
	completedToolCalls: number;
	/** Failed tool calls (`isError === true`) in this run so far. */
	toolErrorCount: number;
	/** Last provider HTTP error status when retrying (e.g. 429, 503). */
	retryHttpStatus?: number;
	/** Consecutive/total error HTTP retry attempts in this run. */
	retryCount: number;
	/** Epoch ms when HTTP Retry-After expires, if provided. */
	retryAfterAtMs?: number;
	/** Trigger reason when `phase === "compacting"`. */
	compactionReason?: "manual" | "threshold" | "overflow";
	/** Blocking UI prompt kind when `phase === "awaiting_input"`. */
	promptKind?: string;
	/** Queued mid-flight steer messages awaiting the next turn boundary. */
	queuedSteerCount: number;
	/** Queued follow-up messages awaiting settlement. */
	queuedFollowUpCount: number;
}

export interface RoundUsageSnapshot {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** True when `cost` includes API-equivalent estimates derived from Pi's built-in reference catalog. */
	costEstimated?: boolean;
	responses: number;
	outcome: RoundOutcome;
	/** End-to-end wall-clock execution duration of the round (ms), excluding detached background subagents. */
	durationMs?: number;
	/** Summed active LLM inference duration across assistant responses in this round (ms). */
	inferenceMs?: number;
	/** Critical-path tool execution wall time (ms), computed as the union of overlapping tool intervals. */
	toolWallMs?: number;
	/** Non-work wait time (ms) spent in HTTP retry backoff or human-in-the-loop UI prompts. */
	waitMs?: number;
	/** Total tool calls observed in this round. */
	toolCalls?: number;
	/** Failed tool calls (`isError === true`) observed in this round. */
	toolErrors?: number;
	/** Provider HTTP retry attempts (429/5xx) observed in this round. */
	retryCount?: number;
}

export interface SessionUsageSnapshot {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	/** True when `cost` includes API-equivalent estimates derived from Pi's built-in reference catalog. */
	costEstimated?: boolean;
	subagentRuns: number;
	subagentTokens: number;
	subagentCost: number;
	/** Cumulative BTW-local sidechain attribution along the active branch (separate from subagents). */
	btwTurns?: number;
	btwTokens?: number;
	btwCost?: number;
	btwThreads?: number;
	btwStreaming?: number;
	btwUnread?: number;
	btwHasDraft?: boolean;
	/** Cumulative user rounds along the active session branch. */
	userRounds?: number;
}

export interface SubagentUsageLedger {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	runs: number;
}

export interface SubagentCostSnapshot {
	/** Authoritative settled child usage reported by `pi-subagents` RPC `method: "cost"` for the current branch. */
	rpcSettled?: SubagentUsageLedger & {
		/** Run IDs already reflected in `rpcSettled` (used to hand off live async usage without double-counting). */
		settledRunIds: ReadonlySet<string>;
	};
	/** Live usage from currently running foreground/slash subagent calls (cleared immediately on tool/slash end). */
	inFlightForeground?: SubagentUsageLedger;
	/** Live usage from active (or briefly handing-off) async runs, keyed by `runId` for exact dedup against branch/RPC. */
	inFlightAsync?: ReadonlyArray<{ runId: string; usage: SubagentUsageLedger }>;
	/** Authoritative level-triggered branch-scoped BTW ledger snapshot (for exact 3-way attribution). */
	btwLedger?: BtwLedgerSnapshot;
}

export interface OutputRateSnapshot {
	tokensPerSecond: number;
	outputTokens: number;
	durationMs: number;
	modelId?: string;
}

export interface TtftSnapshot {
	/** Monotonic ms from turn_start (or message_start fallback) to first non-empty delta. */
	ttftMs: number;
	/** Monotonic ms to first visible text/toolcall delta when thinking preceded visible output. */
	firstTextMs?: number;
	/** Number of mid-stream silent pauses >= 1000ms after output began. */
	stallCount: number;
	/** Cumulative duration (ms) of all mid-stream stalls in this turn. */
	stallDurationMs: number;
	modelId?: string;
}

export type QuotaWindowDiscipline = "fixed" | "rolling" | "token_bucket";

export type QuotaKind = "window_allowance" | "rate_limit" | "prepaid_balance" | "spend_accrual" | "hybrid";

export type QuotaAcquisitionSource = "magpie" | "active_poll" | "passive_headers" | "passive_error";

export type QuotaEndpointStability =
	| "public_api"
	| "private_undocumented"
	| "passive_headers"
	| "passive_error"
	| "none";

export type QuotaAuthMode = "oauth" | "api_key" | "ambient";

export type QuotaFailureKind =
	| "auth_error"
	| "forbidden"
	| "not_found"
	| "rate_limited"
	| "schema_drift"
	| "transient"
	| "network";

export interface QuotaDiagnostic {
	providerId: string;
	authMode: QuotaAuthMode;
	partitionKey?: string;
	capabilityAcquisition: "hybrid" | "active_poll" | "passive_headers" | "passive_error" | "unsupported";
	stability: QuotaEndpointStability;
	note?: string;
	circuitState?: "closed" | "open" | "half_open";
	circuitReopensAtMs?: number;
	negativeKind?: QuotaFailureKind;
	negativeUntilMs?: number;
	lastSchemaDriftAtMs?: number;
	activeAcquisition?: QuotaAcquisitionSource;
}

export interface QuotaWindow {
	/** Short normalized label such as "5h", "7d", "1d", "1M", "req", "tok". */
	label: string;
	/** Used percentage in [0, 100]. */
	usedPercent: number;
	/** Remaining percentage in [0, 100]. */
	remainingPercent: number;
	/** Epoch milliseconds when this window resets, if known. */
	resetsAtMs?: number;
	/** Window replenishment algorithm: fixed calendar reset, rolling window, or continuous token bucket. */
	discipline?: QuotaWindowDiscipline;
	/** Optional absolute remaining count for rate-limit windows (e.g. remaining requests/tokens). */
	remaining?: number;
	/** Optional absolute limit count for rate-limit windows. */
	limit?: number;
	/** Unit of `remaining`/`limit` when reported. */
	unit?: "requests" | "tokens" | "credits";
	/** True when this window is currently consuming paid/extra credits. */
	usingCredits?: boolean;
	/** Optional display override such as "46.6/70 cr". */
	detail?: string;
}

export interface QuotaSnapshot {
	source: "magpie" | "builtin";
	providerId: string;
	providerLabel: string;
	plan?: string;
	/** Canonical economic/operational category of this quota reading. */
	kind?: QuotaKind;
	/** Channel through which this reading was obtained. */
	acquisition?: QuotaAcquisitionSource;
	/** Stability tier of the upstream signal that produced this reading. */
	stability?: QuotaEndpointStability;
	windows: QuotaWindow[];
	/** Formatted balance/spend display string such as "$11.55", "¥174.96", or "39k". */
	balance?: string;
	/** Authoritative structured monetary/credit quantity produced by the provider ACL. */
	balanceAmount?: QuotaAmount;
	/** Available rate-limit reset cards (e.g. Codex). */
	resetCards?: number;
	/** Soonest expiration epoch ms among banked reset cards, if known. */
	resetCardExpiresAtMs?: number;
	/** True when an authoritative 429 confirmed allowance/spend-cap exhaustion. */
	exhausted?: boolean;
	/** Compact status tag for exhaustion without a timed reset (e.g. "cap"). */
	resetNote?: string;
	/** Epoch ms when the reading was fetched or last refreshed by the provider. */
	updatedAtMs: number;
	/** True when displaying cached data after a failed refresh. */
	stale?: boolean;
	/** True when this entry came from Magpie's routing group resolution (`group/*`). */
	viaLastServed?: boolean;
	/** Additional members of a Magpie routing group shown alongside the active member when space permits. */
	groupPeers?: QuotaSnapshot[];
}

export type GitOperationState = "rebase" | "merge" | "cherry-pick" | "revert" | "bisect";

export interface GitStatusSnapshot {
	isRepo: boolean;
	scanned: boolean;
	repoRoot?: string;
	branch: string | null;
	detached: boolean;
	operation?: GitOperationState;
	/** True when cwd is inside a linked worktree (`git worktree add`), not the main checkout. */
	isWorktree: boolean;
	/** Entry name under `<commonDir>/worktrees/<name>` when `isWorktree` is true. */
	worktreeName?: string;
	/** True when `<gitDir>/locked` exists (`git worktree lock`). */
	worktreeLocked: boolean;
	/** Basename of the main repository when inside a linked worktree (e.g. `pi-extensions`). */
	mainRepoName?: string;
	/** Number of active (non-prunable) linked worktrees attached to this repository. */
	linkedWorktreeCount: number;
	staged: number;
	unstaged: number;
	untracked: number;
	conflicted: number;
	ahead: number;
	behind: number;
	/** True when ahead/behind commit-graph traversal hit the safety cap before converging. */
	aheadBehindTruncated?: boolean;
	/** True when MAX_SCAN_MS or MAX_WORKTREE_ENTRIES truncated tracked-file or untracked scanning. */
	scanTruncated?: boolean;
	/** Count of modified/smudged tracked files exceeding MAX_STREAM_HASH_BYTES (or hash budget) conservatively treated as unstaged. */
	unhashedLargeCount?: number;
	hasUpstream: boolean;
}

export type SubagentTaskState = "running" | "queued" | "attention" | "paused" | "completed" | "failed" | "stopped";

export interface SubagentBudgetAlert {
	label: string;
	severity: "amber" | "error";
}

export interface SubagentTaskItem {
	id: string;
	agent: string;
	model?: string;
	label?: string;
	phase?: string;
	stepIndex?: number;
	stepTotal?: number;
	task?: string;
	progressText?: string;
	progressUpdatedAtMs?: number;
	currentTool?: string;
	currentToolArgs?: string;
	currentToolStartedAtMs?: number;
	longRunningTool?: boolean;
	toolCount?: number;
	turnCount?: number;
	lastTool?: {
		tool: string;
		args?: string;
	};
	recentOutputTail?: string;
	scheduleOrigin?: string;
	deadlineAtMs?: number;
	wrapUpRequested?: boolean;
	budgetAlert?: SubagentBudgetAlert;
	state: SubagentTaskState;
	statusNote?: string;
	startedAtMs: number;
	endedAtMs?: number;
	expiresAtMs?: number;
	source: "events" | "rpc" | "status_file" | "tool" | "slash";
}

export interface ScheduleSummary {
	activeCount: number;
	pausedCount: number;
	runningCount: number;
	nextName?: string;
	nextRunAtMs?: number;
}

export interface SubagentSnapshot {
	activeCount: number;
	attentionCount: number;
	items: SubagentTaskItem[];
	nextExpiryAtMs?: number;
	schedules?: ScheduleSummary;
}

export interface ModelSnapshot {
	provider: string;
	id: string;
	reasoning: boolean;
	thinkingLevel: ThinkingLevel;
	availableProviderCount: number;
}

export interface StatusSnapshot {
	nowMs: number;
	/** Optional override for model shimmer phase (ms); defaults to `nowMs`. */
	shimmerPhaseMs?: number;
	cwd: string;
	sessionName?: string;
	model?: ModelSnapshot;
	context?: ContextSnapshot;
	fastMode?: FastModeSnapshot;
	quota?: QuotaSnapshot;
	outputRate?: OutputRateSnapshot;
	ttft?: TtftSnapshot;
	execution?: ActiveExecutionSnapshot;
	lastRound?: RoundUsageSnapshot;
	sessionTotal: SessionUsageSnapshot;
	git: GitStatusSnapshot;
	subagents: SubagentSnapshot;
	extensionStatuses: ReadonlyArray<readonly [string, string]>;
}

export type FooterHitTargetId =
	| "model"
	| "thinking"
	| "context"
	| "fast_mode"
	| "quota"
	| "execution"
	| "last_round"
	| "rounds"
	| "ttft"
	| "tokens_per_second"
	| "btw"
	| "session_total"
	| "cwd"
	| "git"
	| "schedules"
	| "extensions"
	| "subagents"
	| "subagent_row";

export interface FooterHitBox {
	id: FooterHitTargetId;
	/** Zero-based row index inside the rendered footer lines array. */
	row: number;
	/** Inclusive start column in terminal cells (zero-based). */
	startCol: number;
	/** Exclusive end column in terminal cells (zero-based). */
	endCol: number;
	/** Optional payload identifier (e.g. subagent item id for `subagent_row`). */
	payloadId?: string;
}

export interface FooterInteractionState {
	/** Active only when Pi runs in fullscreen viewport mode (`tui.mode === "fullscreen"`). */
	interactive: boolean;
	/** Currently hovered hit-box key (`id` or `subagent_row:<payloadId>`). */
	hoveredKey?: string;
	/** Transient in-place feedback text keyed by hit-box key (e.g. `cwd -> "copied"`). */
	flash?: Readonly<Record<string, string>>;
}

export interface RenderedStatuslineLayout {
	lines: string[];
	hitBoxes: FooterHitBox[];
}
