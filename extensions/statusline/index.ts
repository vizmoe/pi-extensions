import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { BTW_OPEN_EVENT } from "../shared/btw-protocol.ts";
import { getPiRuntimeVersion, resolvePiAgentDir } from "../shared/config.ts";
import { loadStatuslineConfig } from "./config.ts";
import {
	formatCompactNumber,
	formatCost,
	formatCostDisplay,
	formatDurationCompact,
	formatElapsed,
	formatResetCountdown,
	formatTokensPerSecond,
	formatTtft,
} from "./format.ts";
import { EMPTY_GIT_SNAPSHOT, GitStatusMonitor } from "./git.ts";
import { findHitBox, hitBoxKey, renderStatuslineWithLayout, subagentUsesDifferentModel } from "./layout.ts";
import { QuotaManager } from "./quota/index.ts";
import { isMagpieModel, readMagpieFastPicks, resolveModelFastModeCapability } from "./quota/magpie.ts";
import { isActiveSubagentState, SubagentTracker } from "./subagents.ts";
import type {
	FastModeSnapshot,
	FooterHitBox,
	FooterInteractionState,
	LayoutMode,
	QuotaDisplayMode,
	StatuslineConfig,
	StatusSnapshot,
} from "./types.ts";
import { UsageTracker } from "./usage.ts";

const FILE_MUTATING_TOOLS = new Set(["write", "edit", "bash", "powershell", "codemode"]);
const THINKING_CYCLE: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const LAYOUT_CLICK_CYCLE: readonly LayoutMode[] = ["auto", "balanced", "compact"];
const FLASH_DURATION_MS = 1_200;
const HOVER_IDLE_CLEAR_MS = 3_000;
const MODEL_SHIMMER_FRAME_MS = 50;

function resolveStaticShimmerPhaseMs(): number | undefined {
	const raw = process.env.PI_STATUSLINE_SHIMMER_PHASE_MS?.trim();
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export default function statuslineExtension(pi: ExtensionAPI): void {
	let activeCtx: ExtensionContext | undefined;
	let activeTui: TUI | undefined;
	let config: StatuslineConfig = loadStatuslineConfig(process.cwd(), false);
	let magpieFastPicks: ReadonlySet<string> = readMagpieFastPicks();
	const fastModeOverrides = new Map<string, boolean>();
	const observedServiceTiers = new Map<string, boolean>();
	let enabled = config.enabled;
	let stateVersion = 0;
	let latestResponseId: string | undefined;

	const modelFastKey = (provider: string, id: string): string => `${provider.toLowerCase()}/${id.trim().toLowerCase()}`;

	const resolveFastModeSnapshot = (model: ExtensionContext["model"]): FastModeSnapshot | undefined => {
		if (!config.fastMode.enabled || !model) return undefined;
		const resolved = resolveModelFastModeCapability(model, quotaManager?.getMagpieFastCapableModels(), magpieFastPicks);
		if (!resolved.supported) return undefined;
		const key = modelFastKey(model.provider, model.id);
		const override = fastModeOverrides.get(key);
		if (override !== undefined) {
			return { supported: true, enabled: override, source: "override" };
		}
		if (!isMagpieModel(model.provider, model.baseUrl) && observedServiceTiers.has(key)) {
			return { supported: true, enabled: observedServiceTiers.get(key)!, source: "observed" };
		}
		return { supported: true, enabled: resolved.enabled, source: resolved.source };
	};

	const refreshMagpieFastPicks = (): void => {
		const prev = magpieFastPicks;
		const next = readMagpieFastPicks();
		// If the user explicitly toggled a model in Magpie settings.json, clear any stale local override for it.
		for (const key of Array.from(fastModeOverrides.keys())) {
			const slash = key.indexOf("/");
			if (slash <= 0) continue;
			const provider = key.slice(0, slash);
			const modelId = key.slice(slash + 1);
			if (provider === "magpie" && prev.has(modelId) !== next.has(modelId)) {
				fastModeOverrides.delete(key);
			}
		}
		magpieFastPicks = next;
	};

	function extractLatestResponseId(ctx: ExtensionContext): string | undefined {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "message" && entry.message.role === "assistant" && entry.message.responseId) {
				return entry.message.responseId;
			}
		}
		return undefined;
	}

	const usageTracker = new UsageTracker();
	let gitMonitor: GitStatusMonitor | undefined;
	let quotaManager: QuotaManager | undefined;
	let executionTimer: ReturnType<typeof setInterval> | undefined;
	let subagentTimer: ReturnType<typeof setInterval> | undefined;
	let shimmerTimer: ReturnType<typeof setInterval> | undefined;
	let subagentExpiryTimer: ReturnType<typeof setTimeout> | undefined;
	let countdownTimer: ReturnType<typeof setTimeout> | undefined;
	let trackedScheduleNextAtMs: number | undefined;
	let terminalFocused = true;
	let focusReportingTui: TUI | undefined;
	let unsubInput: (() => void) | undefined;
	let lastInputAtMs = Date.now();
	let exitFocusCleanupBound = false;
	let hoveredKey: string | undefined;
	let hoverClearTimer: ReturnType<typeof setTimeout> | undefined;
	const activeFlashes = new Map<string, string>();
	const flashTimers = new Map<string, ReturnType<typeof setTimeout>>();

	const clearHoverTimer = () => {
		if (hoverClearTimer) {
			clearTimeout(hoverClearTimer);
			hoverClearTimer = undefined;
		}
	};

	const clearInteractionTimers = () => {
		clearHoverTimer();
		hoveredKey = undefined;
		for (const timer of flashTimers.values()) clearTimeout(timer);
		flashTimers.clear();
		activeFlashes.clear();
	};

	const triggerFlash = (key: string, label: string, durationMs = FLASH_DURATION_MS) => {
		const prev = flashTimers.get(key);
		if (prev) clearTimeout(prev);
		activeFlashes.set(key, label);
		const timer = setTimeout(() => {
			activeFlashes.delete(key);
			flashTimers.delete(key);
			bumpAndRender();
		}, durationMs);
		timer.unref?.();
		flashTimers.set(key, timer);
		bumpAndRender();
	};

	const copyViaOsc52 = (tui: TUI, text: string): boolean => {
		try {
			const b64 = Buffer.from(text, "utf8").toString("base64");
			tui.terminal.write(`\x1b]52;c;${b64}\x07`);
			return true;
		} catch {
			return false;
		}
	};

	const cycleThinking = (delta: 1 | -1): ThinkingLevel | undefined => {
		const before = activeCtx?.thinkingLevel ?? pi.getThinkingLevel();
		const startIdx = Math.max(0, THINKING_CYCLE.indexOf(before));
		for (let step = 1; step <= THINKING_CYCLE.length; step++) {
			const idx = (startIdx + delta * step + THINKING_CYCLE.length * 2) % THINKING_CYCLE.length;
			const candidate = THINKING_CYCLE[idx]!;
			if (candidate === before) break;
			pi.setThinkingLevel(candidate);
			const after = pi.getThinkingLevel();
			if (after !== before) return after;
		}
		return undefined;
	};

	const formatTelemetrySummary = (ctx: ExtensionContext): string => {
		const u = usageTracker.read(ctx.sessionManager, subagents.getCostSnapshot());
		const parts: string[] = [];
		if (u.execution) {
			const e = u.execution;
			const eParts: string[] = [
				e.turnNumber > 0 ? `${e.turnNumber}t ${e.phase}` : e.phase,
				formatElapsed(e.startedAtMs, Date.now()),
			];
			if (e.primaryToolName) {
				const countSuffix = e.activeToolCount > 1 ? ` x${e.activeToolCount}` : "";
				eParts.push(`tool=${e.primaryToolName}${countSuffix}`);
			}
			if (e.completedToolCalls > 0 || e.toolErrorCount > 0) {
				const errSuffix = e.toolErrorCount > 0 ? ` (${e.toolErrorCount} err)` : "";
				eParts.push(`${e.completedToolCalls} tools${errSuffix}`);
			}
			if (e.retryCount > 0) {
				eParts.push(`${e.retryCount} retr${e.retryCount === 1 ? "y" : "ies"}`);
			}
			if (e.queuedSteerCount > 0 || e.queuedFollowUpCount > 0) {
				eParts.push(`queued=${e.queuedSteerCount}s/${e.queuedFollowUpCount}f`);
			}
			parts.push(`Run: ${eParts.join(" · ")}`);
		}
		if (u.lastRound) {
			const r = u.lastRound;
			const breakdown: string[] = [];
			if (r.inferenceMs && r.inferenceMs > 0) {
				breakdown.push(`${formatDurationCompact(r.inferenceMs)} llm`);
			}
			if (r.toolWallMs && r.toolWallMs > 0) {
				breakdown.push(`${formatDurationCompact(r.toolWallMs)} tool`);
			}
			if (r.waitMs && r.waitMs >= 500) {
				breakdown.push(`${formatDurationCompact(r.waitMs)} wait`);
			}
			const showBreakdown =
				breakdown.length > 1 ||
				(r.durationMs !== undefined && r.inferenceMs !== undefined && Math.abs(r.durationMs - r.inferenceMs) >= 500);
			const breakdownSuffix = showBreakdown && breakdown.length > 0 ? ` (${breakdown.join(", ")})` : "";
			const dur = r.durationMs ? ` ${formatDurationCompact(r.durationMs)}${breakdownSuffix}` : "";
			const turns = r.responses > 1 ? ` ${r.responses}t` : "";
			const promptTotal = r.input + r.cacheRead + r.cacheWrite;
			const cacheHit =
				promptTotal > 0 && r.cacheRead > 0 ? ` · cache ${Math.round((r.cacheRead / promptTotal) * 100)}%` : "";
			const extras: string[] = [];
			if (r.toolCalls && r.toolCalls > 0) {
				const toolPlural = r.toolCalls === 1 ? "" : "s";
				const errSuffix = r.toolErrors ? ` (${r.toolErrors} err)` : "";
				extras.push(`${r.toolCalls} tool${toolPlural}${errSuffix}`);
			} else if (r.toolErrors && r.toolErrors > 0) {
				extras.push(`${r.toolErrors} tool err`);
			}
			if (r.retryCount && r.retryCount > 0) {
				extras.push(`${r.retryCount} retr${r.retryCount === 1 ? "y" : "ies"}`);
			}
			if (r.outcome !== "completed" && r.outcome !== "running") {
				extras.push(r.outcome);
			}
			const extraSuffix = extras.length > 0 ? ` [${extras.join(", ")}]` : "";
			const hideZeroCost =
				r.outcome === "aborted" &&
				r.cost <= 0 &&
				r.input <= 0 &&
				r.output <= 0 &&
				r.cacheRead <= 0 &&
				r.cacheWrite <= 0;
			const lastCostPart = hideZeroCost ? "" : formatCostDisplay(r.cost, r.costEstimated);
			parts.push(`Last: ${`${lastCostPart}${dur}${turns}${cacheHit}${extraSuffix}`.trimStart()}`);
		}
		if (u.ttft) {
			const tParts = [formatTtft(u.ttft.ttftMs)];
			if (u.ttft.firstTextMs && u.ttft.firstTextMs > u.ttft.ttftMs) {
				tParts.push(`1st text ${formatTtft(u.ttft.firstTextMs)}`);
			}
			if (u.ttft.stallCount > 0) {
				tParts.push(
					`${u.ttft.stallCount} stall${u.ttft.stallCount === 1 ? "" : "s"} (${formatDurationCompact(u.ttft.stallDurationMs)})`,
				);
			}
			parts.push(`TTFT: ${tParts.join(", ")}`);
		}
		const tps = u.outputRate ? formatTokensPerSecond(u.outputRate.tokensPerSecond) : "n/a";
		parts.push(`Rate: ${tps}`);
		const sessMeta: string[] = [];
		if (u.sessionTotal.userRounds && u.sessionTotal.userRounds > 0) {
			sessMeta.push(`${u.sessionTotal.userRounds} round${u.sessionTotal.userRounds === 1 ? "" : "s"}`);
		}
		if (u.compactionCount > 0) {
			sessMeta.push(`${u.compactionCount} compaction${u.compactionCount === 1 ? "" : "s"}`);
		}
		const hasSubagentSpend =
			u.sessionTotal.subagentCost > 0 || u.sessionTotal.subagentTokens > 0 || u.sessionTotal.subagentRuns > 0;
		const hasBtwSpend =
			(u.sessionTotal.btwCost ?? 0) > 0 || (u.sessionTotal.btwTokens ?? 0) > 0 || (u.sessionTotal.btwTurns ?? 0) > 0;
		const splitBreakdown =
			hasSubagentSpend || hasBtwSpend
				? (() => {
						const btwCost = u.sessionTotal.btwCost ?? 0;
						const parentCost = Math.max(0, u.sessionTotal.cost - u.sessionTotal.subagentCost - btwCost);
						const segs: string[] = [`parent ${formatCost(parentCost)}`];
						if (hasBtwSpend) {
							const turns = Math.max(1, u.sessionTotal.btwTurns ?? 0);
							const btwTok =
								(u.sessionTotal.btwTokens ?? 0) > 0 ? ` / ${formatCompactNumber(u.sessionTotal.btwTokens ?? 0)}` : "";
							segs.push(`btw (${turns}t) ${formatCost(btwCost)}${btwTok}`);
						}
						if (hasSubagentSpend) {
							const subCount = Math.max(1, u.sessionTotal.subagentRuns);
							const tokSuffix =
								u.sessionTotal.subagentTokens > 0 ? ` / ${formatCompactNumber(u.sessionTotal.subagentTokens)}` : "";
							segs.push(
								`${subCount} subagent${subCount === 1 ? "" : "s"} ${formatCost(u.sessionTotal.subagentCost)}${tokSuffix}`,
							);
						}
						return segs.join(" + ");
					})()
				: undefined;
		const totalDetail = [sessMeta.join(", "), splitBreakdown].filter(Boolean).join(" · ");
		parts.push(
			`Total: ${formatCostDisplay(u.sessionTotal.cost, u.sessionTotal.costEstimated)}${totalDetail ? ` (${totalDetail})` : ""}`,
		);
		return parts.join(" | ");
	};

	const formatGitSummary = (): string => {
		const g = gitMonitor?.getSnapshot();
		if (!g?.isRepo) return "Git: not a git repo";
		const wtNote = g.isWorktree
			? ` [wt:${g.mainRepoName ?? g.worktreeName ?? "?"}${g.worktreeLocked ? ", locked" : ""}${g.linkedWorktreeCount > 1 ? `, ${g.linkedWorktreeCount} total` : ""}]`
			: g.linkedWorktreeCount > 0
				? ` [${g.linkedWorktreeCount} wt]`
				: "";
		const abSummary = g.aheadBehindTruncated ? "↑? ↓?" : `↑${g.ahead} ↓${g.behind}`;
		const accuracyNotes: string[] = [];
		if (g.scanTruncated) accuracyNotes.push("scan=partial");
		if ((g.unhashedLargeCount ?? 0) > 0) accuracyNotes.push(`unhashedLarge=${g.unhashedLargeCount}`);
		const accuracySuffix = accuracyNotes.length > 0 ? ` [${accuracyNotes.join(", ")}]` : "";
		return `Git: ${g.branch}${wtNote} (+${g.staged} ~${g.unstaged} ?${g.untracked} ${abSummary})${accuracySuffix}`;
	};

	const showInfoNotification = (ctx: ExtensionContext): void => {
		const nowMs = Date.now();
		const q = quotaManager?.getSnapshot();
		const quotaDiag = quotaManager?.getDiagnostics(nowMs);
		const diag = quotaDiag?.diagnostic;
		const gitDiag = gitMonitor?.getDiagnostics();
		const subDiag = subagents.getDiagnostics();
		const diagFlags: string[] = [];
		if (diag) {
			if (diag.circuitState === "open") {
				const rem = diag.circuitReopensAtMs ? formatResetCountdown(diag.circuitReopensAtMs, nowMs) : undefined;
				diagFlags.push(`cb=open${rem ? `(${rem})` : ""}`);
			}
			if (diag.negativeKind) {
				const rem = diag.negativeUntilMs ? formatResetCountdown(diag.negativeUntilMs, nowMs) : undefined;
				diagFlags.push(`neg=${diag.negativeKind}${rem ? `(${rem})` : ""}`);
			}
		}
		const diagSuffix = diagFlags.length > 0 ? ` [${diagFlags.join(", ")}]` : "";
		const qSummary = q
			? `${q.acquisition ?? q.source}:${q.providerLabel}${q.kind ? `(${q.kind})` : ""} ${q.windows.map((w) => `${w.label}=${Math.round(w.remainingPercent)}% left${w.resetsAtMs ? ` (${formatResetCountdown(w.resetsAtMs, nowMs)})` : ""}`).join(", ")}${q.balance ? ` bal=${q.balance}` : ""}${q.resetCards ? ` resets=${q.resetCards}${q.resetCardExpiresAtMs ? ` (${formatResetCountdown(q.resetCardExpiresAtMs, nowMs)})` : ""}` : ""}${diagSuffix}`
			: diag
				? `none (${diag.providerId}/${diag.authMode}: ${diag.capabilityAcquisition}${diag.note ? ` - ${diag.note}` : ""})${diagSuffix}`
				: "none";
		const gSummary = formatGitSummary().replace(/^Git: /, "");
		const telemetry = formatTelemetrySummary(ctx);
		const sub = subagents.getSnapshot(nowMs);
		let subSummary = "";
		if (sub.items.length > 0) {
			const retainedCount = sub.items.length - sub.activeCount;
			const parentModel = ctx.model
				? {
						provider: ctx.model.provider,
						id: ctx.model.id,
						reasoning: Boolean(ctx.model.reasoning),
						thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
						availableProviderCount: 1,
					}
				: undefined;
			const activeBrief = sub.items
				.filter((item) => isActiveSubagentState(item.state))
				.map((item) => {
					const diffModel = subagentUsesDifferentModel(item.model, parentModel) ? `@${item.model}` : "";
					return `${item.agent}${diffModel}(${item.state})`;
				})
				.join(", ");
			subSummary = ` | Subagents: ${sub.activeCount} active${retainedCount > 0 ? `, ${retainedCount} recent` : ""}${activeBrief ? ` [${activeBrief}]` : ""}`;
		}
		const sc = sub.schedules;
		const schedSummary = sc
			? ` | Schedules: ${sc.activeCount} active${sc.pausedCount > 0 ? `, ${sc.pausedCount} paused` : ""}${sc.nextRunAtMs ? ` (next: ${sc.nextName ?? "run"} in ${formatResetCountdown(sc.nextRunAtMs, nowMs)})` : ""}`
			: "";
		const fm = resolveFastModeSnapshot(ctx.model);
		const fastSummary = fm ? ` | Fast: ${fm.enabled ? "on" : "off"} (${fm.source})` : "";

		const gitWatchers = gitDiag?.activeWatchers ?? 0;
		const quotaWatchers = quotaDiag?.activeWatchers ?? 0;
		const subWatchers = subDiag.asyncWatchers;
		const schedWatcher = subDiag.scheduleWatcherActive ? 1 : 0;
		const totalWatchers = gitWatchers + quotaWatchers + subWatchers + schedWatcher;
		const localTimers =
			(executionTimer ? 1 : 0) +
			(subagentTimer ? 1 : 0) +
			(shimmerTimer ? 1 : 0) +
			(subagentExpiryTimer ? 1 : 0) +
			(countdownTimer ? 1 : 0) +
			(hoverClearTimer ? 1 : 0) +
			flashTimers.size;
		const activeTimers = localTimers + (quotaDiag?.activeTimers ?? 0) + (gitDiag?.activeTimers ?? 0);
		const agentDir = resolvePiAgentDir();

		const gitDiagParts: string[] = [];
		if (gitDiag) {
			gitDiagParts.push(`scan=${gitDiag.lastScanMs !== undefined ? `${gitDiag.lastScanMs.toFixed(1)}ms` : "n/a"}`);
			const accuracyFlags: string[] = [];
			if (gitDiag.scanTruncated) accuracyFlags.push("partial");
			if (gitDiag.unhashedLargeCount > 0) accuracyFlags.push(`unhashedLarge=${gitDiag.unhashedLargeCount}`);
			if (gitDiag.aheadBehindTruncated) accuracyFlags.push("ab=truncated");
			gitDiagParts.push(`accuracy=${accuracyFlags.length > 0 ? accuracyFlags.join(",") : "exact"}`);
			gitDiagParts.push(`cache=blobs:${gitDiag.blobHashCacheSize},commits:${gitDiag.commitHeaderCacheSize}`);
			if (gitDiag.aheadBehindCached) gitDiagParts.push("ab=cached");
			if (gitDiag.lastError) gitDiagParts.push(`err=${gitDiag.lastError}`);
		} else {
			gitDiagParts.push("disabled");
		}

		const quotaDiagParts: string[] = [];
		if (diag) {
			quotaDiagParts.push(`provider=${diag.providerId} (${diag.authMode})`);
			if (diag.partitionKey) quotaDiagParts.push(`partition=${diag.partitionKey}`);
			const source = diag.activeAcquisition ?? q?.acquisition ?? q?.source ?? diag.capabilityAcquisition;
			quotaDiagParts.push(`source=${source}`);
			const cbState = diag.circuitState ?? "closed";
			const cbRem =
				cbState === "open" && diag.circuitReopensAtMs
					? `(${formatResetCountdown(diag.circuitReopensAtMs, nowMs)})`
					: "";
			quotaDiagParts.push(`cb=${cbState}${cbRem}`);
			if (diag.negativeKind) {
				const negRem = diag.negativeUntilMs ? `(${formatResetCountdown(diag.negativeUntilMs, nowMs)})` : "";
				quotaDiagParts.push(`neg=${diag.negativeKind}${negRem}`);
			} else {
				quotaDiagParts.push("neg=none");
			}
			if (quotaDiag?.lastError) quotaDiagParts.push(`err=${quotaDiag.lastError}`);
		} else {
			quotaDiagParts.push("none");
			if (quotaDiag?.lastError) quotaDiagParts.push(`err=${quotaDiag.lastError}`);
		}

		const lines = [
			`Quota: ${qSummary}${fastSummary} | Git: ${gSummary} | ${telemetry}${subSummary}${schedSummary}`,
			`Runtime: pi ${getPiRuntimeVersion()} · node ${process.version}`,
			`Resources: watchers=${totalWatchers} (git=${gitWatchers} quota=${quotaWatchers} subagent=${subWatchers} sched=${schedWatcher}) · timers=${activeTimers} · agentDir=${agentDir}`,
			`Git diag: ${gitDiagParts.join(" · ")}`,
			`Quota diag: ${quotaDiagParts.join(" · ")}`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
	};

	const disableFocusReporting = () => {
		if (unsubInput) {
			try {
				unsubInput();
			} catch {
				// ignore
			}
			unsubInput = undefined;
		}
		if (focusReportingTui) {
			try {
				focusReportingTui.terminal.write("\x1b[?1004l");
			} catch {
				// ignore
			}
			focusReportingTui = undefined;
		}
	};

	const bumpAndRender = () => {
		stateVersion += 1;
		activeTui?.requestRender();
	};

	const subagents = new SubagentTracker(
		() => {
			syncSubagentTicker();
			const nextSchedAt =
				config.subagents.enabled && config.subagents.showSchedules
					? subagents.getSnapshot(Date.now()).schedules?.nextRunAtMs
					: undefined;
			if (nextSchedAt !== trackedScheduleNextAtMs) {
				trackedScheduleNextAtMs = nextSchedAt;
				scheduleCountdownTick();
			}
			bumpAndRender();
		},
		() => config.subagents.retainCompletedSec * 1000,
	);

	function clearSubagentExpiryTimer(): void {
		if (subagentExpiryTimer) {
			clearTimeout(subagentExpiryTimer);
			subagentExpiryTimer = undefined;
		}
	}

	function syncSubagentTicker(): void {
		if (!enabled || activeCtx?.mode !== "tui") {
			clearSubagentTicker();
			clearSubagentExpiryTimer();
			return;
		}
		if (subagents.hasActiveRuns()) {
			clearSubagentExpiryTimer();
			if (!subagentTimer) {
				subagentTimer = setInterval(() => {
					if (!subagents.hasActiveRuns()) {
						clearSubagentTicker();
						syncSubagentTicker();
						bumpAndRender();
						return;
					}
					bumpAndRender();
				}, 1_000);
				subagentTimer.unref?.();
			}
			return;
		}

		clearSubagentTicker();
		clearSubagentExpiryTimer();
		const snap = subagents.getSnapshot(Date.now());
		if (snap.nextExpiryAtMs !== undefined) {
			const delayMs = Math.max(50, snap.nextExpiryAtMs - Date.now() + 50);
			subagentExpiryTimer = setTimeout(() => {
				subagentExpiryTimer = undefined;
				subagents.pruneExpired(Date.now());
				syncSubagentTicker();
				bumpAndRender();
			}, delayMs);
			subagentExpiryTimer.unref?.();
		}
	}

	function clearExecutionTicker(): void {
		if (executionTimer) {
			clearInterval(executionTimer);
			executionTimer = undefined;
		}
	}

	function syncExecutionTicker(): void {
		if (!enabled || activeCtx?.mode !== "tui" || !usageTracker.isRunning()) {
			clearExecutionTicker();
			return;
		}
		if (!executionTimer) {
			executionTimer = setInterval(() => {
				if (!usageTracker.isRunning()) {
					clearExecutionTicker();
					return;
				}
				bumpAndRender();
			}, 1_000);
			executionTimer.unref?.();
		}
	}

	function clearSubagentTicker(): void {
		if (subagentTimer) {
			clearInterval(subagentTimer);
			subagentTimer = undefined;
		}
	}

	function clearShimmerTicker(): void {
		if (shimmerTimer) {
			clearInterval(shimmerTimer);
			shimmerTimer = undefined;
		}
	}

	function syncShimmerTicker(): void {
		if (
			resolveStaticShimmerPhaseMs() !== undefined ||
			!enabled ||
			activeCtx?.mode !== "tui" ||
			!activeTui ||
			!activeCtx.model ||
			!terminalFocused
		) {
			clearShimmerTicker();
			return;
		}
		if (!shimmerTimer) {
			shimmerTimer = setInterval(() => {
				if (
					resolveStaticShimmerPhaseMs() !== undefined ||
					!enabled ||
					!activeTui ||
					!activeCtx?.model ||
					!terminalFocused
				) {
					clearShimmerTicker();
					return;
				}
				bumpAndRender();
			}, MODEL_SHIMMER_FRAME_MS);
			shimmerTimer.unref?.();
		}
	}

	function clearCountdownTimer(): void {
		if (countdownTimer) {
			clearTimeout(countdownTimer);
			countdownTimer = undefined;
		}
	}

	function scheduleCountdownTick(): void {
		clearCountdownTimer();
		if (!enabled || activeCtx?.mode !== "tui") return;
		const nowMs = Date.now();
		const quota = quotaManager?.getSnapshot();
		const nextScheduleAtMs =
			config.subagents.enabled && config.subagents.showSchedules
				? subagents.getSnapshot(nowMs).schedules?.nextRunAtMs
				: undefined;
		trackedScheduleNextAtMs = nextScheduleAtMs;

		let soonestDeltaMs = Number.POSITIVE_INFINITY;
		if (quota) {
			for (const win of quota.windows) {
				if (win.resetsAtMs === undefined) continue;
				const delta = win.resetsAtMs - nowMs;
				if (delta < soonestDeltaMs) soonestDeltaMs = delta;
			}
			if (quota.resetCardExpiresAtMs !== undefined) {
				const delta = quota.resetCardExpiresAtMs - nowMs;
				if (delta < soonestDeltaMs) soonestDeltaMs = delta;
			}
		}
		if (nextScheduleAtMs !== undefined) {
			const delta = nextScheduleAtMs - nowMs;
			if (delta < soonestDeltaMs) soonestDeltaMs = delta;
		}
		if (!Number.isFinite(soonestDeltaMs)) return;

		// Adaptive cadence: 10s when <=2m away, 30s when <=1h away, 60s otherwise.
		const delayMs = soonestDeltaMs <= 120_000 ? 10_000 : soonestDeltaMs <= 3_600_000 ? 30_000 : 60_000;
		countdownTimer = setTimeout(() => {
			countdownTimer = undefined;
			quotaManager?.checkExpiredWindows(Date.now());
			bumpAndRender();
			scheduleCountdownTick();
		}, delayMs);
		countdownTimer.unref?.();
	}

	function teardownRuntime(): void {
		disableFocusReporting();
		clearInteractionTimers();
		clearExecutionTicker();
		clearSubagentTicker();
		clearShimmerTicker();
		clearSubagentExpiryTimer();
		clearCountdownTimer();
		trackedScheduleNextAtMs = undefined;
		terminalFocused = true;
		gitMonitor?.dispose();
		gitMonitor = undefined;
		quotaManager?.dispose();
		quotaManager = undefined;
		subagents.detach();
		activeTui = undefined;
	}

	function filterExtensionStatuses(raw: ReadonlyMap<string, string>): Array<readonly [string, string]> {
		const out: Array<readonly [string, string]> = [];
		for (const [key, value] of raw.entries()) {
			if (!value) continue;
			// Suppress duplicated legacy status keys superseded by our native modules
			if (key === "footer-last-round" && config.lastRound.enabled) continue;
			if (key === "usage" && config.quota.enabled && quotaManager?.getSnapshot()) continue;
			if ((key === "subagent-slash" || key === "subagent-slash-text") && config.subagents.enabled) continue;
			out.push([key, value]);
		}
		out.sort(([a], [b]) => a.localeCompare(b));
		return out;
	}

	function mountFooter(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;

		ctx.ui.setFooter(
			(
				tui: TUI,
				theme: Theme,
				footerData: ReadonlyFooterDataProvider,
			): Component & {
				dispose(): void;
			} => {
				activeTui = tui;
				terminalFocused = true;
				syncShimmerTicker();
				const isFullscreen = tui.mode === "fullscreen";
				let cachedWidth = -1;
				let cachedKey = "";
				let cachedLines: string[] = [];
				let cachedHitBoxes: FooterHitBox[] = [];
				let lastSeenEntryCount = ctx.sessionManager.getEntries().length;

				// Enable DECSET 1004 focus reporting ONLY in regular mode.
				// In fullscreen mode, Pi's AltScreenTUI owns DECSET 1004 and consumes \x1b[I/\x1b[O] directly;
				// emitting 1004l on dispose would disable Pi's own focus tracking.
				disableFocusReporting();
				clearInteractionTimers();
				lastInputAtMs = Date.now();
				if (!isFullscreen) {
					try {
						tui.terminal.write("\x1b[?1004h");
						focusReportingTui = tui;
						if (!exitFocusCleanupBound) {
							exitFocusCleanupBound = true;
							process.once("exit", disableFocusReporting);
						}
					} catch {
						// Terminal does not support direct writes; idle-resume input fallback still works
					}
				}
				unsubInput = tui.addInputListener((data) => {
					let sawFocusIn = false;
					let sawFocusOut = false;
					let stripped = data;
					if (!isFullscreen) {
						if (stripped.includes("\x1b[I")) {
							sawFocusIn = true;
							stripped = stripped.replaceAll("\x1b[I", "");
						}
						if (stripped.includes("\x1b[O")) {
							sawFocusOut = true;
							stripped = stripped.replaceAll("\x1b[O", "");
						}
						if (sawFocusIn) {
							lastInputAtMs = Date.now();
							terminalFocused = true;
							quotaManager?.setFocused(true);
							syncShimmerTicker();
						} else if (sawFocusOut) {
							terminalFocused = false;
							clearShimmerTicker();
							quotaManager?.setFocused(false);
						}
					}
					if (stripped.length > 0) {
						const now = Date.now();
						if (!terminalFocused) {
							terminalFocused = true;
							syncShimmerTicker();
						}
						if (now - lastInputAtMs >= 15_000) {
							quotaManager?.notifyFocusGained(now);
						}
						lastInputAtMs = now;
						// Clear any lingering hover signifier once the user types in the editor
						if (hoveredKey !== undefined) {
							hoveredKey = undefined;
							clearHoverTimer();
							bumpAndRender();
						}
					}
					if (sawFocusIn || sawFocusOut) {
						return stripped.length === 0 ? { consume: true } : { data: stripped };
					}
					return undefined;
				});

				const unsubBranch = footerData.onBranchChange(() => {
					gitMonitor?.scheduleRefresh(50);
					bumpAndRender();
				});

				const buildSnapshot = (): StatusSnapshot => {
					const nowMs = Date.now();
					const staticShimmerPhaseMs = resolveStaticShimmerPhaseMs();
					const usage = usageTracker.read(ctx.sessionManager, subagents.getCostSnapshot(nowMs));
					const contextUsage = ctx.getContextUsage();
					const model = ctx.model;
					const thinkingLevel = ctx.thinkingLevel ?? pi.getThinkingLevel();

					const effectiveCwd = ctx.sessionManager.getCwd() || ctx.cwd;
					gitMonitor?.setCwd(effectiveCwd);
					subagents.setCwd(effectiveCwd);
					subagents.setSessionId(ctx.sessionManager.getSessionId());
					const gitSnap = gitMonitor?.getSnapshot() ?? EMPTY_GIT_SNAPSHOT;
					// If gitMonitor hasn't resolved yet, fall back to footerData's immediate branch signal
					const effectiveGit =
						!gitSnap.isRepo && footerData.getGitBranch()
							? {
									...EMPTY_GIT_SNAPSHOT,
									isRepo: true,
									branch: footerData.getGitBranch(),
									detached: footerData.getGitBranch() === "detached",
								}
							: gitSnap;

					const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
					const baseTokens = contextUsage?.tokens ?? null;
					const liveStreamTokens = usage.liveStreamContextTokens;
					const effectiveTokens =
						liveStreamTokens !== undefined && (baseTokens === null || liveStreamTokens > baseTokens)
							? liveStreamTokens
							: baseTokens;
					const effectivePercent =
						effectiveTokens !== null && contextWindow > 0
							? (effectiveTokens / contextWindow) * 100
							: (contextUsage?.percent ?? null);

					return {
						nowMs,
						...(staticShimmerPhaseMs !== undefined ? { shimmerPhaseMs: staticShimmerPhaseMs } : {}),
						cwd: effectiveCwd,
						sessionName: ctx.sessionManager.getSessionName(),
						model: model
							? {
									provider: model.provider,
									id: model.id,
									reasoning: Boolean(model.reasoning),
									thinkingLevel,
									availableProviderCount: footerData.getAvailableProviderCount(),
								}
							: undefined,
						context:
							contextUsage || contextWindow > 0
								? {
										tokens: effectiveTokens,
										contextWindow,
										percent: effectivePercent,
										compactionCount: usage.compactionCount,
									}
								: undefined,
						fastMode: resolveFastModeSnapshot(model),
						quota: quotaManager?.getSnapshot(),
						outputRate: usage.outputRate,
						ttft: usage.ttft,
						execution: usage.execution,
						lastRound: usage.lastRound,
						sessionTotal: usage.sessionTotal,
						git: effectiveGit,
						subagents: subagents.getSnapshot(nowMs),
						extensionStatuses: filterExtensionStatuses(footerData.getExtensionStatuses()),
					};
				};

				const handleHitClick = (hit: FooterHitBox, event: TuiMouseEvent): void => {
					const liveCtx = activeCtx ?? ctx;
					const isRight = event.button === "right";
					const isShiftLeft = event.button === "left" && event.shift;

					switch (hit.id) {
						case "thinking": {
							if (isRight) {
								cycleThinking(-1);
							} else {
								cycleThinking(1);
							}
							bumpAndRender();
							break;
						}
						case "fast_mode": {
							const model = liveCtx.model;
							if (!model) break;
							const key = modelFastKey(model.provider, model.id);
							if (isRight) {
								fastModeOverrides.delete(key);
								refreshMagpieFastPicks();
								triggerFlash("fast_mode", "auto");
							} else {
								const current = resolveFastModeSnapshot(model);
								const nextEnabled = !(current?.enabled ?? false);
								fastModeOverrides.set(key, nextEnabled);
								triggerFlash("fast_mode", nextEnabled ? "fast" : "off");
							}
							break;
						}
						case "quota": {
							if (isRight || isShiftLeft) {
								triggerFlash("quota", "sync");
								void quotaManager?.refresh(true, true).then(() => bumpAndRender());
							} else {
								const nextMode: QuotaDisplayMode = config.quota.display === "remaining" ? "used" : "remaining";
								config = { ...config, quota: { ...config.quota, display: nextMode } };
								triggerFlash("quota", nextMode === "used" ? "used%" : "left%");
							}
							break;
						}
						case "git": {
							if (isRight) {
								liveCtx.ui.notify(formatGitSummary(), "info");
							} else {
								triggerFlash("git", "sync");
								void gitMonitor?.refresh().then(() => bumpAndRender());
							}
							break;
						}
						case "cwd": {
							const effectiveCwd = liveCtx.sessionManager.getCwd() || liveCtx.cwd;
							if (effectiveCwd && copyViaOsc52(tui, effectiveCwd)) {
								triggerFlash("cwd", "copied");
							} else if (effectiveCwd) {
								liveCtx.ui.notify(effectiveCwd, "info");
							}
							break;
						}
						case "execution": {
							liveCtx.ui.notify(formatTelemetrySummary(liveCtx), "info");
							break;
						}
						case "btw": {
							if (isRight) {
								liveCtx.ui.notify(formatTelemetrySummary(liveCtx), "info");
							} else {
								pi.events.emit(BTW_OPEN_EVENT, { version: 1 });
							}
							break;
						}
						case "last_round":
						case "rounds":
						case "ttft":
						case "tokens_per_second":
						case "session_total": {
							if (isRight) {
								liveCtx.ui.notify(formatTelemetrySummary(liveCtx), "info");
							} else {
								const curIdx = LAYOUT_CLICK_CYCLE.indexOf(config.layout);
								const nextMode = LAYOUT_CLICK_CYCLE[(curIdx + 1) % LAYOUT_CLICK_CYCLE.length]!;
								applyMode(liveCtx, nextMode);
							}
							break;
						}
						case "model": {
							if (isRight) {
								showInfoNotification(liveCtx);
								break;
							}
							void (async () => {
								const available = liveCtx.modelRegistry.getAvailable();
								if (available.length === 0) {
									liveCtx.ui.notify("No available models configured", "warning");
									return;
								}
								const currentKey = liveCtx.model ? `${liveCtx.model.provider}/${liveCtx.model.id}` : "";
								const labels = available.map((m) => {
									const key = `${m.provider}/${m.id}`;
									return key === currentKey ? `* ${key}` : `  ${key}`;
								});
								const chosen = await liveCtx.ui.select("Switch model", labels);
								if (!chosen) return;
								const idx = labels.indexOf(chosen);
								const target = idx >= 0 ? available[idx] : undefined;
								if (!target) return;
								const ok = await pi.setModel(target);
								if (!ok) {
									liveCtx.ui.notify(`Unable to switch to ${target.provider}/${target.id}`, "warning");
								}
							})();
							break;
						}
						case "context": {
							if (isRight) {
								showInfoNotification(liveCtx);
								break;
							}
							void (async () => {
								const choice = await liveCtx.ui.select("Context", ["Compact context now", "Show statusline info"]);
								if (!choice) return;
								if (choice.startsWith("Compact")) {
									if (!liveCtx.isIdle()) {
										liveCtx.ui.notify("Wait until the current turn finishes before compacting", "warning");
										return;
									}
									liveCtx.compact({
										onComplete: () => {
											usageTracker.invalidate();
											bumpAndRender();
											liveCtx.ui.notify("Context compacted", "info");
										},
										onError: (err) => {
											liveCtx.ui.notify(`Compaction failed: ${err.message}`, "error");
										},
									});
								} else {
									showInfoNotification(liveCtx);
								}
							})();
							break;
						}
						case "schedules": {
							subagents.refresh();
							const nowMs = Date.now();
							const sc = subagents.getSnapshot(nowMs).schedules;
							if (sc) {
								const nextInfo = sc.nextRunAtMs
									? ` · next: ${sc.nextName ?? "run"} in ${formatResetCountdown(sc.nextRunAtMs, nowMs)}`
									: "";
								liveCtx.ui.notify(
									`Schedules: ${sc.activeCount} active${sc.pausedCount > 0 ? `, ${sc.pausedCount} paused` : ""}${nextInfo}`,
									"info",
								);
							} else {
								liveCtx.ui.notify("Schedules: none configured", "info");
							}
							bumpAndRender();
							break;
						}
						case "subagent_row": {
							const nowMs = Date.now();
							const item = subagents.getSnapshot(nowMs).items.find((i) => i.id === hit.payloadId);
							if (!item) break;
							const parts: string[] = [
								`${item.agent}${item.label && item.label.toLowerCase() !== item.agent.toLowerCase() ? ` (${item.label})` : ""}`,
							];
							if (item.model) parts.push(`model=${item.model}`);
							parts.push(item.phase ? `${item.state} [${item.phase}]` : item.state);
							const counts = [
								item.turnCount !== undefined ? `${item.turnCount}t` : "",
								item.toolCount !== undefined ? `${item.toolCount} tool${item.toolCount === 1 ? "" : "s"}` : "",
							]
								.filter(Boolean)
								.join(" ");
							if (counts) parts.push(counts);
							if (
								item.task &&
								item.task.toLowerCase() !== item.agent.toLowerCase() &&
								item.task.toLowerCase() !== item.label?.toLowerCase()
							) {
								parts.push(item.task);
							}
							if (item.progressText) parts.push(item.progressText);
							if (item.currentTool) {
								parts.push(`tool: ${item.currentTool}${item.currentToolArgs ? ` ${item.currentToolArgs}` : ""}`);
							} else if (item.lastTool) {
								parts.push(`last: ${item.lastTool.tool}${item.lastTool.args ? ` ${item.lastTool.args}` : ""}`);
							}
							if (item.recentOutputTail) parts.push(`out: ${item.recentOutputTail}`);
							if (item.scheduleOrigin) parts.push(`sched: ${item.scheduleOrigin}`);
							if (item.budgetAlert) parts.push(item.budgetAlert.label);
							if (item.statusNote) parts.push(item.statusNote);
							liveCtx.ui.notify(
								parts.join(" · "),
								item.state === "failed" || item.state === "attention" ? "warning" : "info",
							);
							break;
						}
						case "subagents": {
							const sub = subagents.getSnapshot(Date.now());
							const brief = sub.items
								.slice(0, 5)
								.map((i) => `${i.label ?? i.agent}(${i.state}${i.model ? `@${i.model}` : ""})`)
								.join(", ");
							liveCtx.ui.notify(`Subagents (${sub.activeCount} active): ${brief || "none"}`, "info");
							break;
						}
						case "extensions": {
							const entries = filterExtensionStatuses(footerData.getExtensionStatuses());
							if (entries.length > 0) {
								liveCtx.ui.notify(entries.map(([k, v]) => `${k}: ${v}`).join(" | "), "info");
							}
							break;
						}
					}
				};

				const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
					if (!isFullscreen) return undefined;

					const now = Date.now();
					if (now - lastInputAtMs >= 15_000) {
						quotaManager?.notifyFocusGained(now);
					}
					lastInputAtMs = now;

					const hit = findHitBox(cachedHitBoxes, event.x, event.y);

					if (event.type === "move") {
						const nextKey = hit ? hitBoxKey(hit.id, hit.payloadId) : undefined;
						if (nextKey !== undefined) {
							clearHoverTimer();
							hoverClearTimer = setTimeout(() => {
								hoverClearTimer = undefined;
								if (hoveredKey !== undefined) {
									hoveredKey = undefined;
									bumpAndRender();
								}
							}, HOVER_IDLE_CLEAR_MS);
							hoverClearTimer.unref?.();
						} else {
							clearHoverTimer();
						}
						if (nextKey === hoveredKey) {
							return nextKey ? { handled: true, render: false } : undefined;
						}
						hoveredKey = nextKey;
						return { handled: true, render: true };
					}

					if (event.type === "wheel") {
						if (!hit) return undefined;
						if (hit.id === "thinking") {
							const delta: 1 | -1 = (event.wheelDelta ?? 1) < 0 ? 1 : -1;
							cycleThinking(delta);
							bumpAndRender();
							return { handled: true, render: true };
						}
						if (hit.id === "fast_mode") {
							const liveCtx = activeCtx ?? ctx;
							const model = liveCtx.model;
							if (model) {
								const key = modelFastKey(model.provider, model.id);
								const current = resolveFastModeSnapshot(model);
								const nextEnabled = !(current?.enabled ?? false);
								fastModeOverrides.set(key, nextEnabled);
								triggerFlash("fast_mode", nextEnabled ? "fast" : "off");
								return { handled: true, render: true };
							}
							return undefined;
						}
						if (hit.id === "quota") {
							const nextMode: QuotaDisplayMode = config.quota.display === "remaining" ? "used" : "remaining";
							config = { ...config, quota: { ...config.quota, display: nextMode } };
							triggerFlash("quota", nextMode === "used" ? "used%" : "left%");
							return { handled: true, render: true };
						}
						return undefined;
					}

					if (event.type === "press") {
						if (!hit || (event.button !== "left" && event.button !== "right")) return undefined;
						// Claim press over interactive hit-boxes so right-click does not trigger fallback paste
						// and Pi's AltScreenTUI synthesizes a matching `click` on release without stealing focus.
						return { handled: true, render: false };
					}

					if (event.type === "release") {
						return hit ? { handled: true, render: false } : undefined;
					}

					if (event.type === "click") {
						if (!hit || (event.button !== "left" && event.button !== "right")) return undefined;
						const clickedKey = hitBoxKey(hit.id, hit.payloadId);
						if (hoveredKey !== undefined && hoveredKey !== clickedKey) {
							hoveredKey = undefined;
							clearHoverTimer();
						}
						handleHitClick(hit, event);
						return { handled: true, render: true };
					}

					return undefined;
				};

				return {
					invalidate() {
						cachedWidth = -1;
						cachedKey = "";
						cachedLines = [];
						cachedHitBoxes = [];
					},
					render(width: number): string[] {
						const extStatuses = footerData.getExtensionStatuses();
						let extSig = "";
						for (const [k, v] of extStatuses) extSig += `${k}=${v};`;

						let flashSig = "";
						for (const [k, v] of activeFlashes) flashSig += `${k}=${v};`;

						const leafId = ctx.sessionManager.getLeafId() ?? "";
						const entries = ctx.sessionManager.getEntries();
						const entryCount = entries.length;
						if (entryCount !== lastSeenEntryCount) {
							if (entryCount > lastSeenEntryCount) {
								for (let i = lastSeenEntryCount; i < entryCount; i++) {
									const e = entries[i] as { type?: string; customType?: string } | undefined;
									if (e?.type === "custom_message" && e.customType === "subagent-notify") {
										subagents.refreshCost(80);
										break;
									}
								}
							}
							lastSeenEntryCount = entryCount;
						}
						const modelSig = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
						const thinkSig = ctx.thinkingLevel ?? pi.getThinkingLevel();
						const fm = resolveFastModeSnapshot(ctx.model);
						const fastSig = fm ? `${fm.enabled ? 1 : 0}:${fm.source}` : "";
						const branchSig = footerData.getGitBranch() ?? "";
						const hoverSig = isFullscreen ? (hoveredKey ?? "") : "";
						const renderKey = `${stateVersion}|${leafId}|${entryCount}|${modelSig}|${thinkSig}|${fastSig}|${branchSig}|${extSig}|${hoverSig}|${flashSig}`;

						if (cachedWidth === width && cachedKey === renderKey && cachedLines.length > 0) {
							return cachedLines;
						}

						const snap = buildSnapshot();
						const flashRecord: Record<string, string> | undefined =
							activeFlashes.size > 0 ? Object.fromEntries(activeFlashes) : undefined;
						const interaction: FooterInteractionState | undefined = isFullscreen
							? { interactive: true, hoveredKey, flash: flashRecord }
							: flashRecord
								? { interactive: false, flash: flashRecord }
								: undefined;

						const layout = renderStatuslineWithLayout(theme, snap, config, width, interaction);
						cachedWidth = width;
						cachedKey = renderKey;
						cachedLines = layout.lines;
						cachedHitBoxes = layout.hitBoxes;
						return cachedLines;
					},
					handleMouse,
					dispose() {
						unsubBranch();
						disableFocusReporting();
						clearInteractionTimers();
						clearShimmerTicker();
						if (activeTui === tui) activeTui = undefined;
					},
				};
			},
		);
	}

	function startMonitors(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;

		const effectiveCwd = ctx.sessionManager.getCwd() || ctx.cwd;
		subagents.attach(pi.events);
		subagents.setCwd(effectiveCwd);
		subagents.setSessionId(ctx.sessionManager.getSessionId());

		if (config.git.enabled) {
			gitMonitor = new GitStatusMonitor({
				cwd: effectiveCwd,
				showAheadBehind: () => config.git.showAheadBehind,
				showUntracked: () => config.git.showUntracked,
				refreshIntervalMs: () => config.git.refreshSec * 1000,
				onChange: () => bumpAndRender(),
			});
			gitMonitor.start();
		}

		quotaManager = new QuotaManager({
			getConfig: () => config.quota,
			onChange: () => {
				scheduleCountdownTick();
				bumpAndRender();
			},
			onMagpieMetaChange: () => {
				refreshMagpieFastPicks();
				bumpAndRender();
			},
		});
		quotaManager.start(() => ({
			model: activeCtx?.model,
			modelRegistry: activeCtx!.modelRegistry,
			latestResponseId,
		}));
		scheduleCountdownTick();
	}

	// -------------------------------------------------------------------------
	// Pi 1.8.0 Lifecycle Events
	// -------------------------------------------------------------------------

	pi.on("session_start", (_event, ctx) => {
		teardownRuntime();
		activeCtx = ctx;
		usageTracker.reset();
		subagents.reset();
		latestResponseId = extractLatestResponseId(ctx);

		config = loadStatuslineConfig(ctx.cwd, ctx.isProjectTrusted());
		refreshMagpieFastPicks();
		enabled = config.enabled;

		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		if (enabled) {
			startMonitors(ctx);
			mountFooter(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		teardownRuntime();
		usageTracker.reset();
		subagents.reset();
		activeCtx = undefined;
	});

	pi.on("model_select", (_event, ctx) => {
		activeCtx = ctx;
		usageTracker.invalidate();
		refreshMagpieFastPicks();
		quotaManager?.syncModel(false);
		syncShimmerTicker();
		bumpAndRender();
	});

	pi.on("before_provider_request", (event, ctx) => {
		activeCtx = ctx;
		const model = ctx.model;
		if (!model) return;
		if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return;
		const key = modelFastKey(model.provider, model.id);
		const override = fastModeOverrides.get(key);
		if (override === undefined) return;
		if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return;
		return {
			...(event.payload as Record<string, unknown>),
			service_tier: override ? "priority" : "default",
		};
	});

	pi.on("provider_stream_event", (event) => {
		if (event.api !== "openai-responses" && event.api !== "openai-codex-responses") return;
		const data = event.data as { type?: unknown; response?: { service_tier?: unknown } } | undefined;
		if (!data || (data.type !== "response.created" && data.type !== "response.completed")) return;
		const rawTier =
			typeof data.response?.service_tier === "string" ? data.response.service_tier.trim().toLowerCase() : undefined;
		if (!rawTier) return;
		const isFast = rawTier === "priority" || rawTier === "fast";
		if (!isFast && rawTier !== "default") return;
		const key = modelFastKey(event.provider, event.model);
		if (observedServiceTiers.get(key) !== isFast) {
			observedServiceTiers.set(key, isFast);
			bumpAndRender();
		}
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		activeCtx = ctx;
		bumpAndRender();
	});

	pi.on("agent_start", (_event, ctx) => {
		activeCtx = ctx;
		usageTracker.onAgentStart();
		syncExecutionTicker();
		subagents.clearAttention();
		bumpAndRender();
	});

	pi.on("turn_start", (event, ctx) => {
		activeCtx = ctx;
		usageTracker.onTurnStart(event.turnIndex);
		syncExecutionTicker();
		bumpAndRender();
	});

	pi.on("message_start", (event) => {
		usageTracker.onMessageStart(event.message.role);
	});

	pi.on("message_update", (event, ctx) => {
		activeCtx = ctx;
		if (usageTracker.onMessageUpdate(event.assistantMessageEvent)) {
			bumpAndRender();
		}
	});

	pi.on("message_end", (event, ctx) => {
		activeCtx = ctx;
		if (event.message.role === "assistant") {
			if (event.message.responseId) {
				latestResponseId = event.message.responseId;
				if (ctx.model?.id.startsWith("group/")) {
					// Magpie flushes usage.jsonl right as the response completes; re-project locally after a brief tick
					const t = setTimeout(() => quotaManager?.reprojectMagpieRoute(), 150);
					t.unref?.();
				}
			}
			if (event.message.stopReason === "error" && event.message.errorMessage) {
				quotaManager?.observeProviderError(ctx.model, event.message.errorMessage);
			}
		}
		if (usageTracker.onMessageEnd(event.message)) {
			bumpAndRender();
		}
	});

	pi.on("after_provider_response", (event, ctx) => {
		activeCtx = ctx;
		quotaManager?.observeProviderResponse(ctx.model, event.status, event.headers);
		if (usageTracker.onProviderResponse(event.status, event.headers)) {
			bumpAndRender();
		}
	});

	pi.on("turn_end", (event, ctx) => {
		activeCtx = ctx;
		usageTracker.onTurnEnd(event.context?.pendingMessages?.length ?? 0);
		bumpAndRender();
	});

	pi.on("agent_settled", (event, ctx) => {
		activeCtx = ctx;
		usageTracker.onAgentSettled(ctx.sessionManager.getBranch(), event.aborted);
		syncExecutionTicker();
		quotaManager?.notifyTurnSettled();
		const effectiveCwd = ctx.sessionManager.getCwd() || ctx.cwd;
		gitMonitor?.setCwd(effectiveCwd);
		subagents.setCwd(effectiveCwd);
		subagents.refreshCost(150);
		gitMonitor?.scheduleRefresh(300);
		bumpAndRender();
	});

	pi.on("ui_prompt_start", (event, ctx) => {
		activeCtx = ctx;
		if (usageTracker.onUiPromptStart(event.kind)) {
			bumpAndRender();
		}
	});

	pi.on("ui_prompt_end", (_event, ctx) => {
		activeCtx = ctx;
		if (usageTracker.onUiPromptEnd()) {
			bumpAndRender();
		}
	});

	pi.on("input", (event, ctx) => {
		activeCtx = ctx;
		if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
			if (usageTracker.onQueuedInput(event.streamingBehavior)) {
				bumpAndRender();
			}
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		activeCtx = ctx;
		latestResponseId = extractLatestResponseId(ctx);
		usageTracker.onSessionTree();
		syncExecutionTicker();
		subagents.refreshCost(80);
		quotaManager?.reprojectMagpieRoute();
		bumpAndRender();
	});

	pi.on("session_before_compact", (event, ctx) => {
		activeCtx = ctx;
		if (usageTracker.onCompactionStart(event.reason)) {
			syncExecutionTicker();
			bumpAndRender();
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		activeCtx = ctx;
		usageTracker.onCompactionEnd();
		syncExecutionTicker();
		bumpAndRender();
	});

	pi.on("session_compact_failed", (_event, ctx) => {
		activeCtx = ctx;
		usageTracker.onCompactionEnd();
		syncExecutionTicker();
		bumpAndRender();
	});

	pi.on("session_info_changed", (_event, ctx) => {
		activeCtx = ctx;
		bumpAndRender();
	});

	pi.on("tool_execution_start", (event) => {
		subagents.onToolStart(event.toolCallId, event.toolName, event.args);
		if (usageTracker.onToolStart(event.toolCallId, event.toolName, event.parentToolCallId)) {
			bumpAndRender();
		}
	});

	pi.on("tool_execution_update", (event) => {
		subagents.onToolUpdate(event.toolCallId, event.toolName, event.args, event.partialResult);
	});

	pi.on("tool_execution_end", (event) => {
		subagents.onToolEnd(event.toolCallId, event.toolName, event.result, event.isError);
		if (usageTracker.onToolEnd(event.toolCallId, event.isError, event.durationMs)) {
			bumpAndRender();
		}
		if (FILE_MUTATING_TOOLS.has(event.toolName)) {
			gitMonitor?.scheduleRefresh(350);
		}
	});

	// -------------------------------------------------------------------------
	// /statusline Slash Command
	// -------------------------------------------------------------------------

	function applyToggle(ctx: ExtensionContext, nextEnabled: boolean): void {
		enabled = nextEnabled;
		if (enabled) {
			if (!gitMonitor && !quotaManager) startMonitors(ctx);
			mountFooter(ctx);
			syncExecutionTicker();
			bumpAndRender();
			ctx.ui.notify("Statusline enabled", "info");
		} else {
			teardownRuntime();
			ctx.ui.setFooter(undefined);
			ctx.ui.notify("Default footer restored", "info");
		}
	}

	function applyMode(ctx: ExtensionContext, mode: LayoutMode): void {
		config = {
			...config,
			layout: mode,
			maxLines: mode === "compact" ? 1 : mode === "balanced" ? 2 : 3,
		};
		bumpAndRender();
		ctx.ui.notify(
			`Statusline layout: ${mode} (max ${config.maxLines} line${config.maxLines === 1 ? "" : "s"})`,
			"info",
		);
	}

	function applyQuotaDisplay(ctx: ExtensionContext, mode: QuotaDisplayMode): void {
		config = {
			...config,
			quota: { ...config.quota, display: mode },
		};
		bumpAndRender();
		ctx.ui.notify(`Quota display: ${mode}%`, "info");
	}

	pi.registerCommand("statusline", {
		description: "Configure statusline layout, quota display, or refresh",
		getArgumentCompletions: (prefix) => {
			const cmds = [
				"refresh",
				"toggle",
				"info",
				"fast on",
				"fast off",
				"fast toggle",
				"fast auto",
				"mode auto",
				"mode compact",
				"mode balanced",
				"mode detailed",
				"quota remaining",
				"quota used",
			];
			const lower = prefix.toLowerCase();
			return cmds.filter((c) => c.startsWith(lower)).map((c) => ({ value: c, label: c }));
		},
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0]?.toLowerCase();

			if (sub === "refresh") {
				subagents.refresh();
				refreshMagpieFastPicks();
				await Promise.all([gitMonitor?.refresh(), quotaManager?.refresh(true, true)]);
				bumpAndRender();
				ctx.ui.notify("Statusline refreshed", "info");
				return;
			}

			if (sub === "fast") {
				const model = ctx.model;
				const current = resolveFastModeSnapshot(model);
				if (!model || !current?.supported) {
					ctx.ui.notify("Current model does not support Fast Mode", "warning");
					return;
				}
				const mode = parts[1]?.toLowerCase() ?? "toggle";
				const key = modelFastKey(model.provider, model.id);
				if (mode === "on") {
					fastModeOverrides.set(key, true);
					bumpAndRender();
					ctx.ui.notify(`Fast Mode: on (${model.id})`, "info");
				} else if (mode === "off") {
					fastModeOverrides.set(key, false);
					bumpAndRender();
					ctx.ui.notify(`Fast Mode: off (${model.id})`, "info");
				} else if (mode === "toggle") {
					const nextEnabled = !current.enabled;
					fastModeOverrides.set(key, nextEnabled);
					bumpAndRender();
					ctx.ui.notify(`Fast Mode: ${nextEnabled ? "on" : "off"} (${model.id})`, "info");
				} else if (mode === "auto") {
					fastModeOverrides.delete(key);
					refreshMagpieFastPicks();
					bumpAndRender();
					const restored = resolveFastModeSnapshot(model);
					ctx.ui.notify(
						`Fast Mode: auto (${restored?.enabled ? "on" : "off"} via ${restored?.source ?? "default"})`,
						"info",
					);
				} else {
					ctx.ui.notify("Usage: /statusline fast <on|off|toggle|auto>", "warning");
				}
				return;
			}

			if (sub === "toggle") {
				applyToggle(ctx, !enabled);
				return;
			}

			if (sub === "mode") {
				const mode = parts[1]?.toLowerCase();
				if (mode === "auto" || mode === "compact" || mode === "balanced" || mode === "detailed") {
					applyMode(ctx, mode);
				} else {
					ctx.ui.notify("Usage: /statusline mode <auto|compact|balanced|detailed>", "warning");
				}
				return;
			}

			if (sub === "quota") {
				const mode = parts[1]?.toLowerCase();
				if (mode === "remaining" || mode === "used") {
					applyQuotaDisplay(ctx, mode);
				} else {
					ctx.ui.notify("Usage: /statusline quota <remaining|used>", "warning");
				}
				return;
			}

			if (sub === "info") {
				showInfoNotification(ctx);
				return;
			}

			if (!ctx.hasUI) return;
			const choice = await ctx.ui.select("Statusline", [
				"Refresh now (quota + git)",
				`Layout: auto (current: ${config.layout})`,
				"Layout: compact (1 line)",
				"Layout: balanced (2 lines)",
				"Layout: detailed (3 lines)",
				`Quota mode: ${config.quota.display === "remaining" ? "used%" : "remaining%"}`,
				enabled ? "Disable statusline (restore default)" : "Enable statusline",
			]);
			if (!choice) return;
			if (choice.startsWith("Refresh")) {
				subagents.refresh();
				await Promise.all([gitMonitor?.refresh(), quotaManager?.refresh(true, true)]);
				bumpAndRender();
				ctx.ui.notify("Statusline refreshed", "info");
			} else if (choice.startsWith("Layout: auto")) {
				applyMode(ctx, "auto");
			} else if (choice.startsWith("Layout: compact")) {
				applyMode(ctx, "compact");
			} else if (choice.startsWith("Layout: balanced")) {
				applyMode(ctx, "balanced");
			} else if (choice.startsWith("Layout: detailed")) {
				applyMode(ctx, "detailed");
			} else if (choice.startsWith("Quota mode:")) {
				applyQuotaDisplay(ctx, config.quota.display === "remaining" ? "used" : "remaining");
			} else if (choice.startsWith("Disable")) {
				applyToggle(ctx, false);
			} else if (choice.startsWith("Enable")) {
				applyToggle(ctx, true);
			}
		},
	});
}
