import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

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
		showAutoCompact: boolean;
	};
	quota: {
		enabled: boolean;
		display: QuotaDisplayMode;
		showBar: boolean;
		barWidth: number;
		showResetTime: boolean;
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
	autoCompactEnabled?: boolean;
}

export interface RoundUsageSnapshot {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	responses: number;
	partial: boolean;
	/** End-to-end wall-clock execution duration of the round (ms), excluding detached background subagents. */
	durationMs?: number;
	/** Summed active LLM inference duration across assistant responses in this round (ms). */
	inferenceMs?: number;
}

export interface SessionUsageSnapshot {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	subagentRuns: number;
	subagentCost: number;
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

export interface QuotaWindow {
	/** Short normalized label such as "5h", "7d", "1d", "1M". */
	label: string;
	/** Used percentage in [0, 100]. */
	usedPercent: number;
	/** Remaining percentage in [0, 100]. */
	remainingPercent: number;
	/** Epoch milliseconds when this window resets, if known. */
	resetsAtMs?: number;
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
	windows: QuotaWindow[];
	/** Formatted balance string such as "$11.55", "¥174.96", or "39.3k cr". */
	balance?: string;
	/** Available rate-limit reset cards (e.g. Codex). */
	resetCards?: number;
	/** Soonest expiration epoch ms among banked reset cards, if known. */
	resetCardExpiresAtMs?: number;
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
	cwd: string;
	sessionName?: string;
	model?: ModelSnapshot;
	context?: ContextSnapshot;
	quota?: QuotaSnapshot;
	outputRate?: OutputRateSnapshot;
	ttft?: TtftSnapshot;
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
	| "quota"
	| "last_round"
	| "ttft"
	| "tokens_per_second"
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
