import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { OverlayOptions, TUI } from "@earendil-works/pi-tui";
import {
	BTW_LEDGER_CHANGED_EVENT,
	BTW_LEDGER_READY_EVENT,
	BTW_LEDGER_REPLY_PREFIX,
	BTW_LEDGER_REQUEST_EVENT,
	BTW_OPEN_EVENT,
	type BtwLedgerReply,
	type BtwLedgerRequest,
	type BtwLedgerSnapshot,
	type BtwLedgerThreadEntry,
	type BtwOpenRequest,
} from "../shared/btw-protocol.ts";
import { getPiRuntimeVersion, loadHostExtensionSettings } from "../shared/config.ts";
import { FileOverlapTracker } from "./capability-gate.ts";
import { loadBtwConfig } from "./config.ts";
import { buildDebateContextBrief, captureParentPrefixSnapshot, sameModelIdentity } from "./prefix-fork.ts";
import { BtwChildSessionRuntime, ParentCacheWarmthTracker } from "./session-runtime.ts";
import { BtwThreadStore, computeAnchorDrift, extractIncrementalParentUpdates, summarizeThread } from "./store.ts";
import {
	buildMultiModelDebateScript,
	type DirectDebateModel,
	formatSelectiveReintegration,
	promoteBtwToSubagent,
	readPromotedRunOutput,
	resolveDebateTransport,
	runDirectMultiModelDebate,
	SubagentRpcClient,
} from "./subagent-bridge.ts";
import {
	addBtwUsage,
	type BtwConfig,
	type BtwDebateTransport,
	type BtwExchangeEntry,
	type BtwLayoutMode,
	type BtwParentPrefixSnapshot,
	type BtwRecoveryMode,
	type BtwStoreDoctorReport,
	type BtwThreadRecord,
	type BtwThreadSummary,
	type BtwToolActivity,
	cloneBtwUsage,
	truncateAscii,
} from "./types.ts";
import { applyOverlayLayoutOptions, BtwWorkspacePane, type BtwWorkspaceViewState } from "./workspace-ui.ts";

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const LAYOUT_ORDER: readonly BtwLayoutMode[] = ["center", "full"];

function parseFlagTokens(raw: string): { flags: Map<string, string | boolean>; rest: string } {
	const flags = new Map<string, string | boolean>();
	const restParts: string[] = [];
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	let stopFlags = false;

	for (const tok of tokens) {
		if (stopFlags) {
			restParts.push(tok);
			continue;
		}
		if (tok === "--") {
			stopFlags = true;
			continue;
		}
		if (tok.startsWith("--") && tok.length > 2) {
			const eqIdx = tok.indexOf("=");
			if (eqIdx !== -1) {
				flags.set(tok.slice(2, eqIdx).toLowerCase(), tok.slice(eqIdx + 1));
			} else {
				flags.set(tok.slice(2).toLowerCase(), true);
			}
			continue;
		}
		restParts.push(tok);
	}

	return { flags, rest: restParts.join(" ").trim() };
}

function resolveModelSpec(ctx: ExtensionContext, spec: string): Model<Api> | undefined {
	const trimmed = spec.trim();
	if (!trimmed) return undefined;
	const slash = trimmed.indexOf("/");
	if (slash !== -1) {
		const provider = trimmed.slice(0, slash);
		const modelId = trimmed.slice(slash + 1);
		const exact = ctx.modelRegistry.find(provider, modelId);
		if (exact) return exact;
	}
	const all = ctx.modelRegistry.getAvailable();
	const exactId = all.find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
	if (exactId) return exactId;
	const lower = trimmed.toLowerCase();
	return all.find((m) => m.id.toLowerCase().includes(lower) || `${m.provider}/${m.id}`.toLowerCase().includes(lower));
}

class RuntimeInitCancelledError extends Error {
	constructor() {
		super("BTW runtime initialization cancelled.");
		this.name = "RuntimeInitCancelledError";
	}
}

interface QueuedFollowUp {
	exchangeId: string;
	text: string;
	behavior: "followUp" | "steer";
	resolve: () => void;
}

export default function btwExtension(pi: ExtensionAPI): void {
	let activeCtx: ExtensionContext | undefined;
	let config: BtwConfig = loadBtwConfig(process.cwd(), false);
	let store = new BtwThreadStore({ rootDir: config.storageDir, persistEphemeral: config.persistEphemeral });
	const overlapTracker = new FileOverlapTracker();
	const parentCacheTracker = new ParentCacheWarmthTracker(config.parentCacheTtlMs);
	const rpc = new SubagentRpcClient(pi.events);

	let parentPrefixSnapshot: BtwParentPrefixSnapshot | undefined;
	let activeThread: BtwThreadRecord | undefined;
	const runtimesByThreadId = new Map<string, BtwChildSessionRuntime>();
	const pendingRuntimeInits = new Map<string, Promise<BtwChildSessionRuntime>>();
	const runtimeGeneration = new Map<string, number>();
	let globalRuntimeGeneration = 0;
	const pendingFollowUpsByThreadId = new Map<string, QueuedFollowUp[]>();
	const pendingSubmitExchangeIds = new Map<string, Set<string>>();
	const draftsByThreadId = new Map<string, string>();
	let activeDebate:
		| {
				threadId: string;
				controller: AbortController;
				streamingText: string;
		  }
		| undefined;
	let activePane: BtwWorkspacePane | undefined;
	let activeTui: TUI | undefined;
	let closeOverlayDone: (() => void) | undefined;
	let layoutMode: BtwLayoutMode = config.defaultLayout;
	let statusMessage: string | undefined;
	let statusTimer: ReturnType<typeof setTimeout> | undefined;
	let lastError: string | undefined;
	const unreadThreadIds = new Set<string>();

	const ensureEnabled = (ctx: ExtensionContext): boolean => {
		if (config.enabled) return true;
		ctx.ui.notify("pi-btw is disabled by configuration.", "warning");
		return false;
	};

	const getRuntimeGeneration = (threadId: string): number => runtimeGeneration.get(threadId) ?? 0;

	const bumpRuntimeGeneration = (threadId: string): number => {
		const next = (runtimeGeneration.get(threadId) ?? 0) + 1;
		runtimeGeneration.set(threadId, next);
		return next;
	};

	const clearPendingFollowUps = (threadId: string): void => {
		const queued = pendingFollowUpsByThreadId.get(threadId);
		if (queued) {
			pendingFollowUpsByThreadId.delete(threadId);
			for (const item of queued) {
				item.resolve();
			}
		}
		pendingSubmitExchangeIds.delete(threadId);
	};

	const getThreadDraft = (threadId: string | undefined): string => {
		return threadId ? (draftsByThreadId.get(threadId) ?? "") : "";
	};

	const setThreadDraft = (threadId: string | undefined, draft: string): void => {
		if (!threadId) return;
		if (draft.length > 0) {
			draftsByThreadId.set(threadId, draft);
		} else {
			draftsByThreadId.delete(threadId);
		}
	};

	const captureActivePaneDraft = (): void => {
		if (activePane && activeThread) {
			setThreadDraft(activeThread.id, activePane.getDraft());
		}
	};

	const isPaneVisible = (): boolean => {
		const handle = activePane?.getHandle();
		return Boolean(activePane && handle && !handle.isHidden());
	};

	const buildLedgerSnapshot = (sessionId: string): BtwLedgerSnapshot => {
		const visible = isPaneVisible();
		const summaries = store.listThreads({ parentSessionId: sessionId, includeEphemeral: true });
		const threads: BtwLedgerThreadEntry[] = [];
		let anyMinimizedDraft = false;
		for (const summary of summaries) {
			const rec = store.getThread(summary.id);
			if (!rec) continue;
			const threadRuntime = runtimesByThreadId.get(rec.id);
			const isThreadDebating = activeDebate?.threadId === rec.id;
			const isActiveStreaming =
				Boolean(threadRuntime?.isStreaming()) || pendingRuntimeInits.has(rec.id) || isThreadDebating;
			const isUnread = (!visible || activeThread?.id !== rec.id) && unreadThreadIds.has(rec.id);
			const draftText =
				visible && activeThread?.id === rec.id && activePane ? activePane.getDraft() : getThreadDraft(rec.id);
			const hasDraft = !visible && draftText.trim().length > 0;
			if (hasDraft) anyMinimizedDraft = true;
			threads.push({
				threadId: rec.id,
				...(rec.title ? { title: rec.title } : {}),
				anchorLeafId: rec.anchor.anchorLeafId,
				mode: rec.mode,
				streaming: isActiveStreaming,
				...(isActiveStreaming ? { streamingLabel: isThreadDebating ? "debate" : "streaming" } : {}),
				...(isUnread ? { unread: true } : {}),
				...(hasDraft ? { hasDraft: true } : {}),
				...(rec.promotedRunId ? { promotedRunId: rec.promotedRunId } : {}),
				localUsage: cloneBtwUsage(rec.localUsage),
				...(rec.lastCacheHitRatio !== undefined ? { lastCacheHitRatio: rec.lastCacheHitRatio } : {}),
			});
		}
		return {
			version: 1,
			sessionId,
			...(!visible && (anyMinimizedDraft || unreadThreadIds.size > 0) ? { minimized: true } : {}),
			threads,
		};
	};

	const emitLedgerChanged = (ctx: ExtensionContext | undefined = activeCtx): void => {
		if (!config.enabled || !ctx) return;
		const snapshot = buildLedgerSnapshot(ctx.sessionManager.getSessionId());
		pi.events.emit(BTW_LEDGER_CHANGED_EVENT, snapshot);
	};

	const setTransientStatus = (msg: string | undefined, clearAfterMs = 4_000): void => {
		if (statusTimer) {
			clearTimeout(statusTimer);
			statusTimer = undefined;
		}
		statusMessage = msg;
		refreshPane();
		if (msg && clearAfterMs > 0) {
			statusTimer = setTimeout(() => {
				statusMessage = undefined;
				statusTimer = undefined;
				refreshPane();
			}, clearAfterMs);
			statusTimer.unref?.();
		}
	};

	const emitSessionUsage = (ctx: ExtensionContext, _thread?: BtwThreadRecord): void => {
		emitLedgerChanged(ctx);
	};

	const resolveThreadModel = (ctx: ExtensionContext, thread: BtwThreadRecord): Model<Api> | undefined => {
		if (thread.modelOverride) {
			const found = ctx.modelRegistry.find(thread.modelOverride.provider, thread.modelOverride.id);
			if (found) return found;
		}
		return ctx.model;
	};

	const resolveThreadThinking = (ctx: ExtensionContext, thread: BtwThreadRecord): ThinkingLevel => {
		return thread.thinkingOverride ?? ctx.thinkingLevel ?? pi.getThinkingLevel();
	};

	const resolveSessionThreadOrdering = (ctx: ExtensionContext, currentThread?: BtwThreadRecord): BtwThreadSummary[] => {
		const ordered = store.listSessionThreadsChronological(ctx.sessionManager.getSessionId());
		if (currentThread && !ordered.some((s) => s.id === currentThread.id)) {
			ordered.push(summarizeThread(currentThread));
		}
		return ordered;
	};

	const getThreadRuntimeTelemetry = (threadId: string) => {
		const runtime = runtimesByThreadId.get(threadId);
		const initQueued = pendingFollowUpsByThreadId.get(threadId)?.length ?? 0;
		const runtimeQueued = runtime?.getQueuedCount() ?? 0;
		return {
			queuedCount: initQueued + runtimeQueued,
			retryState: runtime?.getRetryState(),
			compacting: runtime?.isCompacting() ?? false,
		};
	};

	const computeRecoveryMode = (
		ctx: ExtensionContext,
		thread: BtwThreadRecord,
		runtime: BtwChildSessionRuntime | undefined,
	): BtwRecoveryMode => {
		const currentSessionId = ctx.sessionManager.getSessionId();
		const isCrossSession = thread.anchor.parentSessionId !== currentSessionId;
		const hasSnapshot = Boolean(thread.sessionEntries && thread.sessionEntries.length > 0);
		if (isCrossSession) {
			const hasParentFile = Boolean(thread.anchor.parentSessionFile && existsSync(thread.anchor.parentSessionFile));
			if (!hasSnapshot && !hasParentFile) {
				return "orphan_parent";
			}
			return "cross_session";
		}
		if (runtime) {
			return runtime.getHydrationSource();
		}
		if (hasSnapshot) {
			return "snapshot";
		}
		if (thread.exchanges.length > 0) {
			return "legacy_text";
		}
		return "live";
	};

	const buildViewState = (ctx: ExtensionContext, thread: BtwThreadRecord): BtwWorkspaceViewState => {
		const touchedSinceFork = overlapTracker.getTouchedFilesSince(thread.anchor.forkedAtMs);
		const drift = computeAnchorDrift(thread, ctx.sessionManager, touchedSinceFork);
		const model = resolveThreadModel(ctx, thread);
		const sameModelCache = !thread.modelOverride || sameModelIdentity(thread.anchor.parentModel, model);
		const threadRuntime = runtimesByThreadId.get(thread.id);
		const threadDebate = activeDebate?.threadId === thread.id ? activeDebate : undefined;
		const preview = threadRuntime?.getStreamingPreview();
		const telemetry = getThreadRuntimeTelemetry(thread.id);
		const recoveryMode = computeRecoveryMode(ctx, thread, threadRuntime);
		const streaming =
			Boolean(threadDebate) || Boolean(threadRuntime?.isStreaming()) || pendingRuntimeInits.has(thread.id);
		const streamingText = threadDebate ? threadDebate.streamingText : (preview?.text ?? "");
		const streamingTools: readonly BtwToolActivity[] = threadDebate ? [] : (preview?.tools ?? []);
		const orderedThreads = resolveSessionThreadOrdering(ctx, thread);
		const idx0 = orderedThreads.findIndex((s) => s.id === thread.id);
		const sessionThreadCount = orderedThreads.length;
		const sessionThreadIndex = idx0 >= 0 ? idx0 + 1 : Math.max(1, sessionThreadCount);
		const availableModels = ctx.modelRegistry.getAvailable();
		const availableProviderCount =
			availableModels.length > 0 ? new Set(availableModels.map((m) => m.provider)).size : 1;

		return {
			thread,
			drift,
			parentCache: parentCacheTracker.getStatus(),
			streaming,
			streamingText,
			streamingTools,
			queuedCount: telemetry.queuedCount,
			retryState: telemetry.retryState,
			compacting: telemetry.compacting,
			recoveryMode,
			statusMessage,
			layoutMode,
			modelProvider: model?.provider ?? "",
			modelId: model?.id ?? "no model",
			availableProviderCount,
			sameModelCache,
			sessionThreadIndex,
			sessionThreadCount,
		};
	};

	const refreshPane = (): void => {
		if (!activePane || !activeCtx || !activeThread) return;
		activePane.setState(buildViewState(activeCtx, activeThread));
	};

	const refreshStreamingPreview = (threadId: string): void => {
		if (!activePane || activeThread?.id !== threadId) return;
		const threadDebate = activeDebate?.threadId === threadId ? activeDebate : undefined;
		const threadRuntime = runtimesByThreadId.get(threadId);
		const preview = threadRuntime?.getStreamingPreview();
		const telemetry = getThreadRuntimeTelemetry(threadId);
		activePane.updateStreamingPreview({
			streaming: Boolean(threadDebate) || Boolean(threadRuntime?.isStreaming()) || pendingRuntimeInits.has(threadId),
			streamingText: threadDebate ? threadDebate.streamingText : (preview?.text ?? ""),
			streamingTools: threadDebate ? [] : (preview?.tools ?? []),
			queuedCount: telemetry.queuedCount,
			retryState: telemetry.retryState,
			compacting: telemetry.compacting,
		});
	};

	const disposeThreadRuntime = (threadId: string | undefined): void => {
		if (!threadId) return;
		bumpRuntimeGeneration(threadId);
		pendingRuntimeInits.delete(threadId);
		clearPendingFollowUps(threadId);
		const rt = runtimesByThreadId.get(threadId);
		if (rt) {
			runtimesByThreadId.delete(threadId);
			rt.dispose();
		}
	};

	const pruneIdleRuntimes = (keepThreadId?: string): void => {
		for (const [id, rt] of [...runtimesByThreadId.entries()]) {
			if (
				id !== keepThreadId &&
				!rt.isStreaming() &&
				!pendingRuntimeInits.has(id) &&
				!pendingFollowUpsByThreadId.has(id)
			) {
				disposeThreadRuntime(id);
			}
		}
	};

	const disposeAllRuntimes = (): void => {
		globalRuntimeGeneration += 1;
		for (const id of new Set([
			...runtimesByThreadId.keys(),
			...pendingRuntimeInits.keys(),
			...pendingFollowUpsByThreadId.keys(),
		])) {
			bumpRuntimeGeneration(id);
			clearPendingFollowUps(id);
		}
		pendingRuntimeInits.clear();
		pendingFollowUpsByThreadId.clear();
		pendingSubmitExchangeIds.clear();
		for (const rt of runtimesByThreadId.values()) {
			rt.dispose();
		}
		runtimesByThreadId.clear();
	};

	const activateThread = (
		ctx: ExtensionContext | undefined,
		nextThread: BtwThreadRecord,
		options: { status?: string; statusMs?: number } = {},
	): void => {
		captureActivePaneDraft();
		if (activeThread && activeThread.id !== nextThread.id) {
			pruneIdleRuntimes(nextThread.id);
		}
		activeThread = nextThread;
		unreadThreadIds.delete(nextThread.id);
		if (activePane) {
			activePane.setDraft(getThreadDraft(nextThread.id));
		}
		if (options.status !== undefined) {
			setTransientStatus(options.status, options.statusMs ?? 3_000);
		} else {
			refreshPane();
		}
		emitLedgerChanged(ctx);
	};

	const cycleSessionThread = (delta: -1 | 1): void => {
		if (!activeCtx) return;
		const ordered = resolveSessionThreadOrdering(activeCtx, activeThread);
		if (ordered.length <= 1) return;
		const currentId = activeThread?.id;
		const currIdx = currentId ? ordered.findIndex((s) => s.id === currentId) : -1;
		const nextIdx =
			currIdx === -1 ? (delta < 0 ? ordered.length - 1 : 0) : (currIdx + delta + ordered.length) % ordered.length;
		const targetSummary = ordered[nextIdx];
		if (!targetSummary || targetSummary.id === activeThread?.id) return;
		const loaded = store.getThread(targetSummary.id);
		if (!loaded) return;
		if (statusTimer) {
			clearTimeout(statusTimer);
			statusTimer = undefined;
		}
		statusMessage = undefined;
		activateThread(activeCtx, loaded);
	};

	/**
	 * Truly close the centered overlay (`done()` -> `overlayHandle.hide()`), removing it from
	 * Pi's `overlayStack` so keyboard focus, mouse scrollbars, text selection, and `switchTuiMode`
	 * return 100% natively to the main session while preserving per-thread unsent drafts.
	 */
	const closePane = (clearDraft = false): void => {
		if (clearDraft) {
			if (activeThread) draftsByThreadId.delete(activeThread.id);
		} else {
			captureActivePaneDraft();
		}
		if (closeOverlayDone) {
			const done = closeOverlayDone;
			closeOverlayDone = undefined;
			activePane = undefined;
			activeTui = undefined;
			done();
		}
		emitLedgerChanged(activeCtx);
	};

	const ensureThread = (ctx: ExtensionContext, forceNew = false): BtwThreadRecord => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!forceNew && activeThread) {
			return activeThread;
		}
		captureActivePaneDraft();
		const now = Date.now();
		const leafId = ctx.sessionManager.getLeafId();
		const branchEntries = ctx.sessionManager.getBranch();
		const parentModel =
			parentPrefixSnapshot?.sessionId === sessionId && parentPrefixSnapshot.model
				? parentPrefixSnapshot.model
				: ctx.model
					? { provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id }
					: undefined;

		const created = store.createThread({
			cwd: ctx.sessionManager.getCwd() || ctx.cwd,
			anchor: {
				parentSessionId: sessionId,
				parentSessionFile: ctx.sessionManager.getSessionFile() ?? null,
				anchorLeafId: leafId,
				forkedAtMs: now,
				parentMessageCount: branchEntries.length,
				parentModel,
			},
		});
		pruneIdleRuntimes(created.id);
		activeThread = created;
		if (activePane) {
			activePane.setDraft(getThreadDraft(created.id));
		}
		emitLedgerChanged(ctx);
		refreshPane();
		return created;
	};

	const ensureChildRuntime = async (
		ctx: ExtensionContext,
		thread: BtwThreadRecord,
		excludeExchangeIds?: ReadonlySet<string>,
	): Promise<BtwChildSessionRuntime> => {
		const existing = runtimesByThreadId.get(thread.id);
		if (existing) {
			return existing;
		}
		const inFlight = pendingRuntimeInits.get(thread.id);
		if (inFlight) {
			return inFlight;
		}

		const startThreadGen = getRuntimeGeneration(thread.id);
		const startGlobalGen = globalRuntimeGeneration;

		const initPromise = (async () => {
			pruneIdleRuntimes(thread.id);
			const model = resolveThreadModel(ctx, thread);
			if (!model) {
				throw new Error("No active model available for BTW. Configure a model first.");
			}
			const thinkingLevel = resolveThreadThinking(ctx, thread);
			const prefixForSession =
				parentPrefixSnapshot && parentPrefixSnapshot.sessionId === thread.anchor.parentSessionId
					? parentPrefixSnapshot
					: undefined;

			const runtime = await BtwChildSessionRuntime.create({
				ctx,
				thread,
				config,
				parentPrefix: prefixForSession,
				model,
				thinkingLevel,
				excludeExchangeIds: excludeExchangeIds ?? pendingSubmitExchangeIds.get(thread.id),
				callbacks: {
					onStreamStart: () => {
						emitLedgerChanged(ctx);
						refreshPane();
					},
					onStreamEnd: () => {
						if (activeThread?.id !== thread.id && !pendingFollowUpsByThreadId.has(thread.id)) {
							disposeThreadRuntime(thread.id);
						}
						emitLedgerChanged(ctx);
						refreshPane();
					},
					onTextDelta: () => {
						refreshStreamingPreview(thread.id);
					},
					onThinkingDelta: () => {
						refreshStreamingPreview(thread.id);
					},
					onToolActivity: () => {
						refreshStreamingPreview(thread.id);
					},
					onRuntimeStateChange: () => {
						refreshStreamingPreview(thread.id);
					},
					onTurnComplete: (exchange) => {
						store.appendExchange(thread.id, exchange);
						if (!isPaneVisible() || activeThread?.id !== thread.id) {
							unreadThreadIds.add(thread.id);
						}
						emitSessionUsage(ctx, thread);
						refreshPane();
					},
					onSessionEntriesChange: (entries) => {
						thread.sessionEntries = entries;
						store.persistThread(thread);
					},
					onError: (errMsg) => {
						lastError = errMsg;
						store.appendExchange(thread.id, {
							id: `btw-err-${randomUUID().slice(0, 8)}`,
							timestamp: Date.now(),
							role: "system_note",
							text: `BTW error: ${errMsg}`,
						});
						emitLedgerChanged(ctx);
						setTransientStatus(`Error: ${errMsg}`, 6_000);
						refreshPane();
					},
				},
			});

			if (
				getRuntimeGeneration(thread.id) !== startThreadGen ||
				globalRuntimeGeneration !== startGlobalGen ||
				!config.enabled
			) {
				runtime.dispose({ skipSnapshot: true });
				throw new RuntimeInitCancelledError();
			}

			runtimesByThreadId.set(thread.id, runtime);
			if (activePane && activeThread?.id === thread.id) {
				const hydration = runtime.getHydrationSource();
				if (hydration === "snapshot") {
					setTransientStatus("Restored lossless BTW session snapshot.", 3_500);
				} else if (hydration === "legacy_text") {
					setTransientStatus("Restored legacy BTW text transcript.", 3_500);
				} else if (hydration === "orphan_parent") {
					setTransientStatus("Parent session missing; restored BTW text only (/btw:refork).", 4_000);
				}
			}
			return runtime;
		})();

		pendingRuntimeInits.set(thread.id, initPromise);
		void initPromise
			.catch(() => {})
			.finally(() => {
				if (pendingRuntimeInits.get(thread.id) === initPromise) {
					pendingRuntimeInits.delete(thread.id);
				}
			});
		return initPromise;
	};

	const drainPendingFollowUps = (thread: BtwThreadRecord, runtime: BtwChildSessionRuntime): void => {
		while (true) {
			const queue = pendingFollowUpsByThreadId.get(thread.id);
			const item = queue?.shift();
			if (!item) {
				if (queue && queue.length === 0) pendingFollowUpsByThreadId.delete(thread.id);
				refreshStreamingPreview(thread.id);
				return;
			}
			const pendingIds = pendingSubmitExchangeIds.get(thread.id);
			pendingIds?.delete(item.exchangeId);
			if (pendingIds && pendingIds.size === 0) {
				pendingSubmitExchangeIds.delete(thread.id);
			}
			if (runtimesByThreadId.get(thread.id) !== runtime) {
				item.resolve();
				continue;
			}
			const runner = item.behavior === "steer" ? runtime.steer(item.text) : runtime.prompt(item.text);
			void runner.finally(() => {
				refreshStreamingPreview(thread.id);
				item.resolve();
			});
		}
	};

	const sendFollowUp = async (
		ctx: ExtensionContext,
		text: string,
		options: { behavior?: "followUp" | "steer" } = {},
	): Promise<void> => {
		const trimmed = text.trim();
		if (!trimmed) return;
		const behavior = options.behavior ?? "followUp";

		// Support inline `/btw:*` commands typed directly inside the BTW composer
		if (behavior === "followUp" && (trimmed.startsWith("/btw:") || trimmed.startsWith("/btw "))) {
			await dispatchInlineBtwCommand(ctx, trimmed);
			return;
		}

		if (!ensureEnabled(ctx)) return;

		const thread = ensureThread(ctx);
		const userEntry: BtwExchangeEntry = {
			id: `btw-u-${randomUUID().slice(0, 8)}`,
			timestamp: Date.now(),
			role: "user",
			text: trimmed,
		};
		store.appendExchange(thread.id, userEntry);
		refreshPane();

		// If this thread was promoted to a live `pi-subagents` run, steer/resume it over EventBus RPC!
		if (thread.mode === "promoted" && thread.promotedRunId) {
			setTransientStatus(`Steering promoted subagent ${thread.promotedRunId.slice(0, 8)}...`, 3_000);
			const steered = await rpc.steer(thread.promotedRunId, trimmed, "auto");
			if (steered.ok) {
				store.appendExchange(thread.id, {
					id: `btw-s-${randomUUID().slice(0, 8)}`,
					timestamp: Date.now(),
					role: "system_note",
					text: steered.text || `Steered promoted subagent ${thread.promotedRunId}.`,
					viaSubagentRunId: thread.promotedRunId,
				});
				refreshPane();
				return;
			}
			// If the promoted run already settled, revive it cleanly via RPC `resume`
			const resumed = await rpc.resume(thread.promotedRunId, trimmed);
			if (resumed.ok) {
				if (resumed.runId) thread.promotedRunId = resumed.runId;
				if (resumed.asyncDir) thread.promotedAsyncDir = resumed.asyncDir;
				store.persistThread(thread);
				store.appendExchange(thread.id, {
					id: `btw-r-${randomUUID().slice(0, 8)}`,
					timestamp: Date.now(),
					role: "system_note",
					text: resumed.text || `Resumed promoted subagent ${thread.promotedRunId}.`,
					viaSubagentRunId: thread.promotedRunId,
				});
				refreshPane();
				return;
			}
			const errMsg = `Promoted subagent steer/resume failed: ${resumed.error ?? steered.error}`;
			lastError = errMsg;
			setTransientStatus(errMsg, 6_000);
			return;
		}

		const existingRuntime = runtimesByThreadId.get(thread.id);
		if (existingRuntime) {
			if (behavior === "steer") {
				await existingRuntime.steer(trimmed);
			} else {
				await existingRuntime.prompt(trimmed);
			}
			refreshStreamingPreview(thread.id);
			return;
		}

		let pendingIds = pendingSubmitExchangeIds.get(thread.id);
		if (!pendingIds) {
			pendingIds = new Set<string>();
			pendingSubmitExchangeIds.set(thread.id, pendingIds);
		}
		pendingIds.add(userEntry.id);

		let resolveItem!: () => void;
		const itemDone = new Promise<void>((resolve) => {
			resolveItem = resolve;
		});
		let queue = pendingFollowUpsByThreadId.get(thread.id);
		if (!queue) {
			queue = [];
			pendingFollowUpsByThreadId.set(thread.id, queue);
		}
		queue.push({ exchangeId: userEntry.id, text: trimmed, behavior, resolve: resolveItem });

		if (pendingRuntimeInits.has(thread.id)) {
			refreshStreamingPreview(thread.id);
			await itemDone;
			return;
		}

		const initPromise = ensureChildRuntime(ctx, thread, pendingIds);
		emitLedgerChanged(ctx);
		refreshPane();

		try {
			const runtime = await initPromise;
			drainPendingFollowUps(thread, runtime);
		} catch (error) {
			clearPendingFollowUps(thread.id);
			if (!(error instanceof RuntimeInitCancelledError)) {
				const errMsg = error instanceof Error ? error.message : String(error);
				lastError = errMsg;
				store.appendExchange(thread.id, {
					id: `btw-err-${randomUUID().slice(0, 8)}`,
					timestamp: Date.now(),
					role: "system_note",
					text: `BTW error: ${errMsg}`,
				});
				setTransientStatus(`Error: ${errMsg}`, 6_000);
			}
			emitLedgerChanged(ctx);
			refreshPane();
		}
		await itemDone;
	};

	const runPromotion = async (ctx: ExtensionContext, rawArgs = ""): Promise<void> => {
		const thread = ensureThread(ctx);
		const { flags, rest } = parseFlagTokens(rawArgs);
		const agent =
			(typeof flags.get("agent") === "string" ? (flags.get("agent") as string) : undefined) ||
			config.defaultPromoteAgent;
		const explicitWorktree = flags.get("worktree") === true;
		const disableWorktree = flags.get("no-worktree") === true;

		const available = await rpc.isAvailable(1_000);
		if (!available) {
			const msg = "pi-subagents RPC is unavailable. Install/enable npm:pi-subagents to promote BTW threads.";
			lastError = msg;
			setTransientStatus(msg, 6_000);
			ctx.ui.notify(msg, "warning");
			return;
		}

		const overlap = overlapTracker.shouldIsolateWorktree(thread.anchor.forkedAtMs);
		const useWorktree = explicitWorktree || (!disableWorktree && config.autoWorktreeOnOverlap && overlap.isolate);
		const targetModel = resolveThreadModel(ctx, thread);
		const sameModel = sameModelIdentity(thread.anchor.parentModel, targetModel);
		const modelSpec = thread.modelOverride ? `${thread.modelOverride.provider}/${thread.modelOverride.id}` : undefined;

		setTransientStatus(`Promoting to pi-subagents (${agent}${useWorktree ? ", worktree" : ""})...`, 5_000);
		const res = await promoteBtwToSubagent(rpc, thread, {
			agent,
			goal: rest || undefined,
			worktree: useWorktree,
			overlapReason: overlap.reason,
			overlapFiles: overlap.touchedFiles,
			modelSpec,
			preferForkContext: sameModel,
		});

		if (!res.ok) {
			const msg = `Promotion failed: ${res.error ?? "unknown error"}`;
			lastError = msg;
			setTransientStatus(msg, 6_000);
			ctx.ui.notify(msg, "error");
			return;
		}

		disposeThreadRuntime(thread.id);
		const runId = res.runId ?? `sub-${randomUUID().slice(0, 8)}`;
		store.markPromoted(thread.id, {
			runId,
			agent,
			worktree: useWorktree,
			asyncDir: res.asyncDir,
		});
		emitLedgerChanged(ctx);
		store.appendExchange(thread.id, {
			id: `btw-p-${randomUUID().slice(0, 8)}`,
			timestamp: Date.now(),
			role: "system_note",
			text:
				`Promoted to pi-subagents run ${runId} (agent=${agent}, context=${sameModel && thread.anchor.parentSessionFile ? "fork" : "fresh"}${useWorktree ? `, worktree=true: ${overlap.reason ?? "requested"}` : ""}). ` +
				`Further messages in this pane will steer/resume the promoted subagent directly.`,
			viaSubagentRunId: runId,
		});
		setTransientStatus(`Promoted -> ${runId.slice(0, 8)} (${agent})`, 5_000);
		refreshPane();
	};

	const runDebate = async (ctx: ExtensionContext, rawArgs: string): Promise<void> => {
		const thread = ensureThread(ctx);
		const { flags, rest } = parseFlagTokens(rawArgs);
		const topic = rest || thread.exchanges.at(-1)?.text || "Evaluate the current approach and risks.";
		const roundsRaw = flags.get("rounds");
		const rounds =
			typeof roundsRaw === "string" && Number.isFinite(Number(roundsRaw))
				? Math.max(1, Math.min(5, Math.round(Number(roundsRaw))))
				: config.debateDefaultRounds;
		const viaRaw = flags.get("via");
		const requestedTransport: BtwDebateTransport =
			viaRaw === "subagents" || viaRaw === "direct" || viaRaw === "auto" ? viaRaw : config.debateTransport;

		const modelsCsv = typeof flags.get("models") === "string" ? (flags.get("models") as string) : "";
		const requestedSpecs = modelsCsv
			? modelsCsv
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: [...config.debateDefaultModels];

		const resolvedModels: DirectDebateModel[] = [];
		const seenKeys = new Set<string>();
		const addModel = (m: Model<Api> | undefined) => {
			if (!m) return;
			const key = `${m.provider}/${m.id}`;
			if (seenKeys.has(key)) return;
			seenKeys.add(key);
			resolvedModels.push({ label: key, model: m });
		};

		for (const spec of requestedSpecs) {
			addModel(resolveModelSpec(ctx, spec));
		}
		if (resolvedModels.length < 2) {
			addModel(resolveThreadModel(ctx, thread));
			for (const avail of ctx.modelRegistry.getAvailable()) {
				addModel(avail);
				if (resolvedModels.length >= 2) break;
			}
		}

		if (resolvedModels.length === 0) {
			const msg = "No available models for debate.";
			lastError = msg;
			setTransientStatus(msg, 5_000);
			return;
		}

		thread.mode = "debate";
		thread.debateConfig = {
			models: resolvedModels.map((m) => m.label),
			rounds,
			transport: requestedTransport,
		};
		store.persistThread(thread);

		const parentMessages = buildSessionContext(
			ctx.sessionManager.getEntries(),
			ctx.sessionManager.getLeafId(),
		).messages;
		const brief = buildDebateContextBrief(topic, thread.exchanges, parentMessages);

		store.appendExchange(thread.id, {
			id: `btw-du-${randomUUID().slice(0, 8)}`,
			timestamp: Date.now(),
			role: "user",
			text: `[Multi-Model Debate | ${resolvedModels.map((m) => m.label).join(" vs ")} | ${rounds}r]\n${topic}`,
		});
		refreshPane();

		const subagentsAvailable = requestedTransport !== "direct" ? await rpc.isAvailable(800) : false;
		const transport = resolveDebateTransport(requestedTransport, subagentsAvailable);

		if (transport === "subagents") {
			const script = buildMultiModelDebateScript({
				topic,
				contextBrief: brief,
				models: resolvedModels.map((m) => m.label),
				rounds,
			});
			setTransientStatus(`Dispatching multi-model debate via pi-subagents (${resolvedModels.length} models)...`, 5_000);
			const spawned = await rpc.spawn({ script, context: "fresh" });
			if (!spawned.ok) {
				const msg = `Subagent debate failed: ${spawned.error}`;
				lastError = msg;
				setTransientStatus(msg, 6_000);
				return;
			}
			const runId = spawned.runId ?? `deb-${randomUUID().slice(0, 8)}`;
			thread.promotedRunId = runId;
			if (spawned.asyncDir) thread.promotedAsyncDir = spawned.asyncDir;
			store.persistThread(thread);
			store.appendExchange(thread.id, {
				id: `btw-ds-${randomUUID().slice(0, 8)}`,
				timestamp: Date.now(),
				role: "system_note",
				text: `Multi-model debate workflow launched via pi-subagents (run=${runId}, models=${resolvedModels.map((m) => m.label).join(", ")}).`,
				viaSubagentRunId: runId,
			});
			refreshPane();
			return;
		}

		// Direct in-process streaming Multi-Model Debate
		activeDebate?.controller.abort();
		const controller = new AbortController();
		const debateState = {
			threadId: thread.id,
			controller,
			streamingText: "",
		};
		activeDebate = debateState;
		emitLedgerChanged(ctx);
		setTransientStatus(`Debating across ${resolvedModels.length} models (${rounds} rounds)...`, 0);

		try {
			const result = await runDirectMultiModelDebate({
				modelRegistry: ctx.modelRegistry,
				models: resolvedModels,
				topic,
				contextBrief: brief,
				rounds,
				signal: controller.signal,
				callbacks: {
					onSpeakerStart: (round, speaker) => {
						debateState.streamingText = `[R${round} ${speaker}] thinking...`;
						refreshStreamingPreview(thread.id);
					},
					onSpeakerDelta: (round, speaker, text) => {
						debateState.streamingText = `[R${round} ${speaker}]\n${text}`;
						refreshStreamingPreview(thread.id);
					},
					onSpeakerDone: (entry) => {
						store.appendExchange(thread.id, entry);
						refreshPane();
					},
				},
			});
			addBtwUsage(thread.localUsage, result.usage);
			store.persistThread(thread);
			if (!isPaneVisible() || activeThread?.id !== thread.id) {
				unreadThreadIds.add(thread.id);
			}
			emitSessionUsage(ctx, thread);
			setTransientStatus(`Debate settled (${result.entries.length} turns).`, 4_000);
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			lastError = errMsg;
			setTransientStatus(`Debate error: ${errMsg}`, 6_000);
		} finally {
			if (activeDebate === debateState) activeDebate = undefined;
			emitLedgerChanged(ctx);
			refreshPane();
		}
	};

	const syncDriftIncremental = async (ctx: ExtensionContext): Promise<void> => {
		const thread = ensureThread(ctx);
		if (thread.anchor.parentSessionId !== ctx.sessionManager.getSessionId()) {
			setTransientStatus(
				"This BTW thread belongs to another session; run /btw:refork to anchor to the current session.",
				5_000,
			);
			return;
		}
		const delta = extractIncrementalParentUpdates(thread, ctx.sessionManager);
		if (!delta) {
			setTransientStatus("No linear main-session updates to import (or anchor is orphaned; use /btw:refork).", 4_000);
			return;
		}
		if (runtimesByThreadId.has(thread.id) || pendingRuntimeInits.has(thread.id)) {
			// Dispose first so pre-sync sessionEntries snapshot is persisted and next turn appends the sync delta at tail
			disposeThreadRuntime(thread.id);
		}
		thread.anchor.lastImportedLeafId = delta.toLeafId;
		store.appendExchange(thread.id, {
			id: `btw-sync-${randomUUID().slice(0, 8)}`,
			timestamp: Date.now(),
			role: "system_note",
			text: delta.text,
		});
		setTransientStatus(`Imported ${delta.count} main update(s) at tail (BTW prefix kept).`, 4_000);
		refreshPane();
	};

	const injectToMainEditor = (ctx: ExtensionContext, scope: "last" | "summary" | "all" = "last"): void => {
		const thread = activeThread;
		if (!thread) {
			ctx.ui.notify("No active BTW thread to inject.", "warning");
			return;
		}
		const formatted = formatSelectiveReintegration(thread, scope);
		if (!formatted) {
			setTransientStatus("No BTW output to inject yet.", 3_000);
			return;
		}
		const existing = ctx.ui.getEditorText().trim();
		const nextText = existing ? `${existing}\n\n${formatted}` : formatted;
		ctx.ui.setEditorText(nextText);
		// Close the centered modal cleanly so the main editor is immediately unobstructed & focused
		closePane();
		ctx.ui.notify(`Injected BTW (${scope}) into main editor.`, "info");
	};

	const copyLastReply = (ctx: ExtensionContext, scope: "last" | "summary" | "all" = "last"): void => {
		const thread = activeThread;
		if (!thread) {
			setTransientStatus("No active BTW thread to copy.", 3_000);
			return;
		}
		const formatted = formatSelectiveReintegration(thread, scope);
		if (!formatted) {
			setTransientStatus("No BTW output to copy yet.", 3_000);
			return;
		}
		let copied = false;
		if (activeTui) {
			try {
				const b64 = Buffer.from(formatted, "utf8").toString("base64");
				activeTui.terminal.write(`\x1b]52;c;${b64}\x07`);
				copied = true;
			} catch {
				copied = false;
			}
		}
		if (copied) {
			setTransientStatus(`Copied BTW (${scope}) to clipboard.`, 3_000);
		} else {
			ctx.ui.notify(`BTW (${scope}):\n${truncateAscii(formatted, 400)}`, "info");
		}
	};

	const cycleLayout = (): void => {
		const idx = LAYOUT_ORDER.indexOf(layoutMode);
		layoutMode = LAYOUT_ORDER[(idx + 1) % LAYOUT_ORDER.length]!;
		setTransientStatus(`View -> ${layoutMode}`, 2_000);
		refreshPane();
	};

	const openOrFocusPane = async (
		ctx: ExtensionContext,
		options: { focus?: boolean; openDrawer?: boolean; drawerQuery?: string; drawerAll?: boolean } = {},
	): Promise<void> => {
		activeCtx = ctx;
		const thread = ensureThread(ctx);
		unreadThreadIds.delete(thread.id);

		if (ctx.mode !== "tui" || !ctx.hasUI) return;

		if (activePane) {
			const handle = activePane.getHandle();
			handle?.setHidden(false);
			if (options.openDrawer) {
				activePane.openThreadsDrawer(options.drawerQuery ?? "", Boolean(options.drawerAll));
			}
			refreshPane();
			if (options.focus !== false) {
				handle?.focus();
			}
			emitLedgerChanged(ctx);
			return;
		}

		// Capturing centered modal sheet (no `nonCapturing`): owns keyboard exclusively while visible
		const overlayOpts: OverlayOptions = {};

		void ctx.ui.custom<void>(
			(tui, theme, _keybindings, done) => {
				activeTui = tui;
				closeOverlayDone = done;
				applyOverlayLayoutOptions(overlayOpts, layoutMode, tui.terminal.columns || 120, tui.terminal.rows || 32);

				const pane = new BtwWorkspacePane({
					tui,
					theme,
					config,
					overlayOptions: overlayOpts,
					initialState: buildViewState(ctx, thread),
					callbacks: {
						onSubmit: (text) => {
							if (!activeCtx) return;
							void sendFollowUp(activeCtx, text);
						},
						onAbort: () => {
							if (activeDebate && activeDebate.threadId === activeThread?.id) {
								activeDebate.controller.abort();
								setTransientStatus("Debate aborted.", 3_000);
								return;
							}
							if (activeThread && pendingRuntimeInits.has(activeThread.id)) {
								disposeThreadRuntime(activeThread.id);
								emitLedgerChanged(activeCtx);
								setTransientStatus("BTW stream aborted.", 3_000);
								refreshPane();
								return;
							}
							const rt = activeThread ? runtimesByThreadId.get(activeThread.id) : undefined;
							if (rt && (rt.isStreaming() || (activeThread && pendingFollowUpsByThreadId.has(activeThread.id)))) {
								if (activeThread) clearPendingFollowUps(activeThread.id);
								void rt.abort();
								setTransientStatus("BTW stream aborted.", 3_000);
							}
						},
						onClose: () => {
							closePane();
						},
						onLayoutCycle: () => cycleLayout(),
						onPromote: () => {
							if (!activeCtx) return;
							void runPromotion(activeCtx);
						},
						onDebatePrompt: () => {
							if (!activePane) return;
							activePane.setDraft("/btw:debate ");
							activePane.getHandle()?.focus();
						},
						onSyncDrift: () => {
							if (!activeCtx) return;
							void syncDriftIncremental(activeCtx);
						},
						onInject: () => {
							if (!activeCtx) return;
							injectToMainEditor(activeCtx, "last");
						},
						onCopy: () => {
							if (!activeCtx) return;
							copyLastReply(activeCtx, "last");
						},
						onNewThread: () => {
							if (!activeCtx) return;
							ensureThread(activeCtx, true);
							setTransientStatus("Started new BTW fork.", 2_500);
						},
						onSelectThread: (threadId) => {
							const loaded = store.getThread(threadId);
							if (!loaded) return;
							activateThread(activeCtx, loaded, { status: `Resumed ${loaded.title ?? loaded.id}`, statusMs: 3_000 });
						},
						onCycleThread: (delta) => {
							cycleSessionThread(delta);
						},
						onRenameThread: (threadId, newTitle) => {
							const renamed = store.renameThread(threadId, newTitle);
							if (renamed) {
								if (activeThread?.id === renamed.id) activeThread = renamed;
								setTransientStatus(`Renamed -> ${newTitle}`, 3_000);
								refreshPane();
							}
						},
						onDeleteThread: (threadId) => {
							const deletingActive = activeThread?.id === threadId;
							unreadThreadIds.delete(threadId);
							draftsByThreadId.delete(threadId);
							disposeThreadRuntime(threadId);
							if (store.deleteThread(threadId)) {
								if (deletingActive && activeCtx) {
									activeThread = undefined;
									const remaining = store.listSessionThreadsChronological(activeCtx.sessionManager.getSessionId());
									const fallback =
										remaining.length > 0 ? store.getThread(remaining[remaining.length - 1]!.id) : undefined;
									if (fallback) {
										activateThread(activeCtx, fallback);
									} else {
										ensureThread(activeCtx, true);
									}
								}
								emitLedgerChanged(activeCtx);
								setTransientStatus(`Deleted thread ${threadId}`, 3_000);
								refreshPane();
							}
						},
						onDraftChange: () => {
							captureActivePaneDraft();
							emitLedgerChanged(activeCtx);
						},
						searchThreads: (query, allSessions) =>
							store.searchThreads(query, {
								parentSessionId: activeCtx?.sessionManager.getSessionId(),
								includeAllSessions: allSessions,
							}),
					},
				});

				activePane = pane;
				const restoredDraft = getThreadDraft(thread.id);
				if (restoredDraft) {
					pane.setDraft(restoredDraft);
				}
				if (options.openDrawer) {
					pane.openThreadsDrawer(options.drawerQuery ?? "", Boolean(options.drawerAll));
				}
				return pane;
			},
			{
				overlay: true,
				overlayOptions: overlayOpts,
				onHandle: (handle) => {
					activePane?.attachHandle(handle);
					if (options.focus !== false) {
						handle.focus();
					}
					emitLedgerChanged(activeCtx);
				},
			},
		);
	};

	const formatDoctorSummary = (report: BtwStoreDoctorReport, repair: boolean): { short: string; full: string } => {
		const mode = repair ? "repair" : "check";
		const short =
			`BTW doctor (${mode}): scanned=${report.scannedFiles} valid=${report.validThreads} ` +
			`orphans=${report.repairedOrphans.length} migrated=${report.migratedThreads.length} ` +
			`corrupt=${report.corruptedFiles.length} locks=${report.cleanedStaleLocks.length} ` +
			`tmp=${report.cleanedTempFiles.length} indexRebuilt=${report.indexRebuilt}`;
		if (report.corruptedFiles.length === 0) {
			return { short, full: short };
		}
		const details = report.corruptedFiles
			.slice(0, 5)
			.map((c) => `  corrupt: ${c.path} (${c.reason})`)
			.join("\n");
		return { short, full: `${short}\n${details}` };
	};

	const runDoctor = (ctx: ExtensionContext, rawArgs = ""): BtwStoreDoctorReport => {
		const { flags } = parseFlagTokens(rawArgs);
		const repair = flags.get("dry-run") !== true && flags.get("check") !== true && flags.get("no-repair") !== true;
		const report = store.doctor({ repair });
		const formatted = formatDoctorSummary(report, repair);
		ctx.ui.notify(formatted.full, report.corruptedFiles.length > 0 ? "warning" : "info");
		if (activePane) {
			setTransientStatus(formatted.short, 6_000);
		}
		return report;
	};

	const runStatus = (ctx: ExtensionContext): string => {
		const settings = loadHostExtensionSettings({
			section: "btw",
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
			standaloneFile: "pi-btw.json",
		});
		const doctor = store.doctor({ repair: false });
		const thread = activeThread;
		const runtime = thread ? runtimesByThreadId.get(thread.id) : undefined;
		const telemetry = thread
			? getThreadRuntimeTelemetry(thread.id)
			: { queuedCount: 0, retryState: undefined, compacting: false };
		const recovery = thread ? computeRecoveryMode(ctx, thread, runtime) : "none";
		const retryLabel = telemetry.retryState
			? `${telemetry.retryState.attempt}/${telemetry.retryState.maxAttempts}`
			: "none";
		const report = [
			`Runtime: pi=${getPiRuntimeVersion()} node=${process.version}`,
			`Config: enabled=${config.enabled} layout=${layoutMode} childCacheRetention=${config.childCacheRetention} sources=${settings.sources.length}`,
			`Active: activeThread=${thread?.id ?? "none"} mode=${thread?.mode ?? "none"} recovery=${recovery} runtimes=${runtimesByThreadId.size} inFlightInits=${pendingRuntimeInits.size} queued=${telemetry.queuedCount} compacting=${telemetry.compacting} retrying=${retryLabel}`,
			`Store: store=${doctor.rootDir} threads=${doctor.validThreads} orphans=${doctor.repairedOrphans.length} corrupt=${doctor.corruptedFiles.length}`,
			`LastError: lastError=${lastError ?? "none"}`,
		].join("\n");
		ctx.ui.notify(report, "info");
		if (activePane) {
			setTransientStatus(
				`BTW status: threads=${doctor.validThreads} runtimes=${runtimesByThreadId.size} recovery=${recovery} queued=${telemetry.queuedCount}`,
				5_000,
			);
		}
		return report;
	};

	const dispatchInlineBtwCommand = async (ctx: ExtensionContext, raw: string): Promise<void> => {
		const spaceIdx = raw.indexOf(" ");
		const cmd = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).trim().toLowerCase();
		const args = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

		if (cmd === "/btw:close") {
			closePane();
			return;
		}
		if (cmd === "/btw:doctor") {
			runDoctor(ctx, args);
			return;
		}
		if (cmd === "/btw:status") {
			runStatus(ctx);
			return;
		}
		if (!ensureEnabled(ctx)) return;

		switch (cmd) {
			case "/btw:steer":
				if (!args) {
					setTransientStatus("Usage: /btw:steer <message>", 3_500);
					return;
				}
				await sendFollowUp(ctx, args, { behavior: "steer" });
				return;
			case "/btw:new":
				ensureThread(ctx, true);
				if (args) await sendFollowUp(ctx, args);
				return;
			case "/btw:name":
				if (args && activeThread) {
					store.renameThread(activeThread.id, args);
					setTransientStatus(`Named -> ${args}`, 3_000);
					refreshPane();
				}
				return;
			case "/btw:save":
				if (activeThread) {
					store.saveThread(activeThread.id);
					setTransientStatus(`Saved ${activeThread.id}`, 3_000);
					refreshPane();
				}
				return;
			case "/btw:promote":
				await runPromotion(ctx, args);
				return;
			case "/btw:debate":
				await runDebate(ctx, args);
				return;
			case "/btw:sync":
				await syncDriftIncremental(ctx);
				return;
			case "/btw:refork":
				ensureThread(ctx, true);
				setTransientStatus("Re-forked from current main leaf.", 3_000);
				return;
			case "/btw:inject": {
				const scope = args === "all" || args === "summary" || args === "last" ? args : "last";
				injectToMainEditor(ctx, scope);
				return;
			}
			case "/btw:copy": {
				const scope = args === "all" || args === "summary" || args === "last" ? args : "last";
				copyLastReply(ctx, scope);
				return;
			}
			case "/btw:layout":
				if (args === "center" || args === "full") {
					layoutMode = args;
					refreshPane();
				} else if (args === "split" || args === "float") {
					layoutMode = "center";
					refreshPane();
				} else {
					cycleLayout();
				}
				return;
			case "/btw:list":
			case "/btw:search": {
				const parsed = parseFlagTokens(args);
				await openOrFocusPane(ctx, {
					focus: true,
					openDrawer: true,
					drawerQuery: parsed.rest,
					drawerAll: parsed.flags.get("all") === true,
				});
				return;
			}
			case "/btw:resume": {
				if (!args) {
					await openOrFocusPane(ctx, { focus: true, openDrawer: true });
					return;
				}
				const found = store.findThread(args, ctx.sessionManager.getSessionId());
				if (!found) {
					setTransientStatus(`BTW thread not found: ${args}`, 3_500);
					return;
				}
				activateThread(ctx, found, { status: `Resumed ${found.title ?? found.id}`, statusMs: 3_000 });
				return;
			}
			case "/btw:delete": {
				const target = args ? store.findThread(args, ctx.sessionManager.getSessionId()) : activeThread;
				if (!target) {
					setTransientStatus("No matching BTW thread to delete.", 3_500);
					return;
				}
				const wasActive = activeThread?.id === target.id;
				unreadThreadIds.delete(target.id);
				draftsByThreadId.delete(target.id);
				disposeThreadRuntime(target.id);
				store.deleteThread(target.id);
				if (wasActive) {
					activeThread = undefined;
					closePane(true);
				} else {
					emitLedgerChanged(ctx);
					setTransientStatus(`Deleted ${target.title ?? target.id}`, 3_000);
					refreshPane();
				}
				return;
			}
			case "/btw:model": {
				const thread = ensureThread(ctx);
				if (!args || args === "reset") {
					thread.modelOverride = undefined;
					disposeThreadRuntime(thread.id);
					store.persistThread(thread);
					setTransientStatus("BTW model reset to parent model.", 3_500);
					refreshPane();
					return;
				}
				const model = resolveModelSpec(ctx, args);
				if (!model) {
					setTransientStatus(`Model not found: ${args}`, 3_500);
					return;
				}
				thread.modelOverride = { provider: model.provider, id: model.id, api: model.api };
				disposeThreadRuntime(thread.id);
				store.persistThread(thread);
				const same = sameModelIdentity(thread.anchor.parentModel, model);
				setTransientStatus(
					same
						? `BTW model -> ${model.provider}/${model.id} (cache warm)`
						: `BTW model -> ${model.provider}/${model.id} (cross-model cold cache)`,
					4_000,
				);
				refreshPane();
				return;
			}
			case "/btw:thinking": {
				const thread = ensureThread(ctx);
				const val = args.toLowerCase();
				if (!val || val === "reset") {
					thread.thinkingOverride = undefined;
					disposeThreadRuntime(thread.id);
					store.persistThread(thread);
					setTransientStatus("BTW thinking reset to parent setting.", 3_000);
					refreshPane();
					return;
				}
				if (!VALID_THINKING_LEVELS.has(val as ThinkingLevel)) {
					setTransientStatus("Thinking must be: off|minimal|low|medium|high|xhigh|max|reset", 4_000);
					return;
				}
				thread.thinkingOverride = val as ThinkingLevel;
				runtimesByThreadId.get(thread.id)?.setThinkingLevel(thread.thinkingOverride);
				store.persistThread(thread);
				setTransientStatus(`BTW thinking -> ${val}`, 3_000);
				refreshPane();
				return;
			}
			case "/btw:close":
				closePane();
				return;
			default:
				setTransientStatus(`Unknown inline command: ${cmd}`, 3_500);
		}
	};

	const handleBtwEntry = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		activeCtx = ctx;
		if (!ensureEnabled(ctx)) return;
		const trimmed = args.trim();
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			if (!trimmed) {
				ctx.ui.notify("Pass a question inline when running /btw outside TUI mode.", "info");
				return;
			}
			await sendFollowUp(ctx, trimmed);
			const last = activeThread?.exchanges[activeThread.exchanges.length - 1];
			if (last) {
				pi.sendMessage({
					customType: "pi-btw-note",
					content: last.text,
					display: true,
					details: { threadId: activeThread?.id },
				});
			}
			return;
		}

		await openOrFocusPane(ctx, { focus: true });
		if (trimmed) {
			// Run asynchronously so the main editor remains free while BTW streams
			void sendFollowUp(ctx, trimmed);
		}
	};

	// --- Slash Commands ---

	pi.registerCommand("btw", {
		description: "Open centered read-only BTW sidechain sheet (prefix-cache reusing fork). Usage: /btw [question]",
		handler: handleBtwEntry,
	});

	pi.registerCommand("side", {
		description: "Alias for /btw centered sidechain sheet. Usage: /side [question]",
		handler: handleBtwEntry,
	});

	pi.registerCommand("btw:new", {
		description: "Start a fresh BTW sidechain anchored at the current parent session leaf.",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			ensureThread(ctx, true);
			await openOrFocusPane(ctx, { focus: true });
			if (args.trim()) void sendFollowUp(ctx, args.trim());
		},
	});

	pi.registerCommand("btw:name", {
		description: "Name and persist the current BTW thread. Usage: /btw:name <title>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const title = args.trim();
			if (!title) {
				ctx.ui.notify("Usage: /btw:name <title>", "warning");
				return;
			}
			const thread = ensureThread(ctx);
			store.renameThread(thread.id, title);
			setTransientStatus(`Saved thread as "${title}"`, 3_000);
			ctx.ui.notify(`BTW thread ${thread.id} saved as "${title}".`, "info");
		},
	});

	pi.registerCommand("btw:save", {
		description: "Persist the current ephemeral BTW thread.",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const thread = ensureThread(ctx);
			store.saveThread(thread.id);
			setTransientStatus(`Saved ${thread.title ?? thread.id}`, 3_000);
			ctx.ui.notify(`BTW thread ${thread.id} saved.`, "info");
		},
	});

	pi.registerCommand("btw:list", {
		description: "List BTW threads bound to this session (pass --all for all sessions).",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const { flags, rest } = parseFlagTokens(args);
			const all = flags.get("all") === true;
			if (ctx.mode === "tui" && ctx.hasUI) {
				await openOrFocusPane(ctx, { focus: true, openDrawer: true, drawerQuery: rest, drawerAll: all });
				return;
			}
			const items = store.listThreads({ parentSessionId: ctx.sessionManager.getSessionId(), includeAllSessions: all });
			const lines = items.map(
				(s) =>
					`${s.id} [${s.mode}/${s.lifecycle}] ${s.title ?? "(untitled)"} @${s.anchorLeafId?.slice(0, 6) ?? "root"} - ${s.preview}`,
			);
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No BTW threads found.", "info");
		},
	});

	pi.registerCommand("btw:search", {
		description: "Search BTW threads by title, anchor, or transcript content. Usage: /btw:search [--all] <query>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const { flags, rest } = parseFlagTokens(args);
			const all = flags.get("all") === true;
			if (ctx.mode === "tui" && ctx.hasUI) {
				await openOrFocusPane(ctx, { focus: true, openDrawer: true, drawerQuery: rest, drawerAll: all });
				return;
			}
			const hits = store.searchThreads(rest, {
				parentSessionId: ctx.sessionManager.getSessionId(),
				includeAllSessions: all,
			});
			const lines = hits.map((h) => `${h.summary.id} (${h.summary.title ?? "untitled"}): ${h.snippet}`);
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "No matching BTW threads.", "info");
		},
	});

	pi.registerCommand("btw:resume", {
		description: "Resume a BTW thread by ID or title. Usage: /btw:resume <id-or-name>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const query = args.trim();
			if (!query) {
				await openOrFocusPane(ctx, { focus: true, openDrawer: true });
				return;
			}
			const found = store.findThread(query, ctx.sessionManager.getSessionId());
			if (!found) {
				ctx.ui.notify(`BTW thread not found: ${query}`, "warning");
				return;
			}
			activateThread(ctx, found);
			await openOrFocusPane(ctx, { focus: true });
			setTransientStatus(`Resumed ${found.title ?? found.id}`, 3_500);
		},
	});

	pi.registerCommand("btw:delete", {
		description: "Delete a BTW thread without touching parent session history. Usage: /btw:delete <id-or-name>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const query = args.trim();
			const target = query ? store.findThread(query, ctx.sessionManager.getSessionId()) : activeThread;
			if (!target) {
				ctx.ui.notify("No matching BTW thread to delete.", "warning");
				return;
			}
			const wasActive = activeThread?.id === target.id;
			unreadThreadIds.delete(target.id);
			draftsByThreadId.delete(target.id);
			disposeThreadRuntime(target.id);
			store.deleteThread(target.id);
			if (wasActive) {
				activeThread = undefined;
				closePane(true);
			}
			emitLedgerChanged(ctx);
			ctx.ui.notify(`Deleted BTW thread ${target.title ?? target.id}.`, "info");
		},
	});

	pi.registerCommand("btw:promote", {
		description:
			"Promote current read-only BTW thread to a write-capable pi-subagents run. Usage: /btw:promote [--worktree] [--agent=worker] [goal]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			await openOrFocusPane(ctx, { focus: true });
			void runPromotion(ctx, args);
		},
	});

	pi.registerCommand("btw:debate", {
		description:
			"Run multi-model cross-examination debate. Usage: /btw:debate [--models=m1,m2] [--rounds=2] [--via=direct|subagents] <topic>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			await openOrFocusPane(ctx, { focus: true });
			void runDebate(ctx, args);
		},
	});

	pi.registerCommand("btw:sync", {
		description: "Import incremental main-session updates at the tail of the BTW thread (preserves BTW prefix cache).",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			await syncDriftIncremental(ctx);
		},
	});

	pi.registerCommand("btw:refork", {
		description: "Re-anchor a fresh BTW thread from the current main session leaf.",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			ensureThread(ctx, true);
			await openOrFocusPane(ctx, { focus: true });
			setTransientStatus("Re-forked from latest main leaf.", 3_000);
		},
	});

	pi.registerCommand("btw:inject", {
		description:
			"Selectively reintegrate BTW output into the main editor and minimize. Usage: /btw:inject [last|summary|all]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const scope = args.trim() === "all" || args.trim() === "summary" ? (args.trim() as "all" | "summary") : "last";
			injectToMainEditor(ctx, scope);
		},
	});

	pi.registerCommand("btw:copy", {
		description: "Copy BTW output to clipboard via OSC 52. Usage: /btw:copy [last|summary|all]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const scope = args.trim() === "all" || args.trim() === "summary" ? (args.trim() as "all" | "summary") : "last";
			copyLastReply(ctx, scope);
		},
	});

	pi.registerCommand("btw:model", {
		description:
			"Override the BTW-only model (cross-model crosses cache boundary). Usage: /btw:model [provider/id | reset]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const thread = ensureThread(ctx);
			const spec = args.trim();
			if (!spec || spec === "reset") {
				thread.modelOverride = undefined;
				disposeThreadRuntime(thread.id);
				store.persistThread(thread);
				setTransientStatus("BTW model reset to parent model (prefix cache eligible).", 4_000);
				refreshPane();
				return;
			}
			const model = resolveModelSpec(ctx, spec);
			if (!model) {
				ctx.ui.notify(`Model not found: ${spec}`, "warning");
				return;
			}
			thread.modelOverride = { provider: model.provider, id: model.id, api: model.api };
			disposeThreadRuntime(thread.id);
			store.persistThread(thread);
			const same = sameModelIdentity(thread.anchor.parentModel, model);
			setTransientStatus(
				same
					? `BTW model -> ${model.provider}/${model.id} (cache warm)`
					: `BTW model -> ${model.provider}/${model.id} (cross-model cold cache)`,
				4_500,
			);
			refreshPane();
		},
	});

	pi.registerCommand("btw:thinking", {
		description:
			"Override BTW-only thinking effort. Usage: /btw:thinking [off|minimal|low|medium|high|xhigh|max|reset]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const thread = ensureThread(ctx);
			const val = args.trim().toLowerCase();
			if (!val || val === "reset") {
				thread.thinkingOverride = undefined;
				disposeThreadRuntime(thread.id);
				store.persistThread(thread);
				setTransientStatus("BTW thinking reset to parent setting.", 3_000);
				refreshPane();
				return;
			}
			if (!VALID_THINKING_LEVELS.has(val as ThinkingLevel)) {
				ctx.ui.notify("Thinking level must be one of: off, minimal, low, medium, high, xhigh, max, reset.", "warning");
				return;
			}
			thread.thinkingOverride = val as ThinkingLevel;
			runtimesByThreadId.get(thread.id)?.setThinkingLevel(thread.thinkingOverride);
			store.persistThread(thread);
			setTransientStatus(`BTW thinking -> ${val}`, 3_000);
			refreshPane();
		},
	});

	pi.registerCommand("btw:close", {
		description: "Close the BTW modal and return focus cleanly to the main conversation (preserves thread & draft).",
		handler: async () => {
			closePane();
		},
	});

	pi.registerCommand("btw:layout", {
		description: "Switch BTW sheet layout. Usage: /btw:layout [center|full]",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const val = args.trim().toLowerCase();
			if (val === "center" || val === "full") {
				layoutMode = val;
			} else if (val === "split" || val === "float") {
				layoutMode = "center";
			} else {
				cycleLayout();
			}
			if (activePane) {
				setTransientStatus(`View -> ${layoutMode}`, 2_000);
				refreshPane();
			} else {
				await openOrFocusPane(ctx, { focus: true });
			}
		},
	});

	pi.registerCommand("btw:steer", {
		description: "Steer an active BTW stream (or start a turn if idle). Usage: /btw:steer <message>",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			if (!ensureEnabled(ctx)) return;
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify("Usage: /btw:steer <message>", "warning");
				return;
			}
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				await sendFollowUp(ctx, trimmed, { behavior: "steer" });
				const last = activeThread?.exchanges[activeThread.exchanges.length - 1];
				if (last) {
					pi.sendMessage({
						customType: "pi-btw-note",
						content: last.text,
						display: true,
						details: { threadId: activeThread?.id },
					});
				}
				return;
			}
			await openOrFocusPane(ctx, { focus: true });
			void sendFollowUp(ctx, trimmed, { behavior: "steer" });
		},
	});

	pi.registerCommand("btw:doctor", {
		description: "Check and repair BTW thread store integrity, orphans, locks, and schema v2 migration.",
		handler: async (args, ctx) => {
			activeCtx = ctx;
			runDoctor(ctx, args);
		},
	});

	pi.registerCommand("btw:status", {
		description: "Print structured pi-btw runtime, config, active thread, recovery, and store health diagnostics.",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			runStatus(ctx);
		},
	});

	// --- Promoted Subagent Live Lifecycle Feed ---

	const unsubRpcLifecycle = rpc.onLifecycle((ev) => {
		if (!config.enabled) return;
		let targetThread: BtwThreadRecord | undefined;
		if (ev.runId) {
			if (activeThread?.promotedRunId === ev.runId) {
				targetThread = activeThread;
			} else {
				const match = store
					.listThreads({ includeAllSessions: true, includeEphemeral: true })
					.find((s) => s.promotedRunId === ev.runId);
				if (match) targetThread = store.getThread(match.id);
			}
		} else if (activeThread?.promotedRunId) {
			targetThread = activeThread;
		}
		if (!targetThread?.promotedRunId) return;

		if (ev.asyncDir && !targetThread.promotedAsyncDir) {
			targetThread.promotedAsyncDir = ev.asyncDir;
			store.persistThread(targetThread);
		}

		if (ev.kind === "async-complete" || ev.kind === "process-terminal") {
			const disk = readPromotedRunOutput(ev.asyncDir ?? targetThread.promotedAsyncDir);
			const outputText =
				disk?.output || ev.text || `Promoted subagent ${targetThread.promotedRunId} finished (${ev.state ?? "done"}).`;
			store.appendExchange(targetThread.id, {
				id: `btw-subdone-${randomUUID().slice(0, 8)}`,
				timestamp: Date.now(),
				role: "assistant",
				text: truncateAscii(outputText, 8_000),
				viaSubagentRunId: targetThread.promotedRunId,
			});
			if (!isPaneVisible() || activeThread?.id !== targetThread.id) {
				unreadThreadIds.add(targetThread.id);
				emitLedgerChanged(activeCtx);
			}
			if (activeThread?.id === targetThread.id) {
				setTransientStatus(`Promoted run ${targetThread.promotedRunId.slice(0, 8)} settled.`, 4_000);
			}
			refreshPane();
		} else if (ev.kind === "jobs-changed" || ev.kind === "child-status") {
			if (ev.state && activeThread?.id === targetThread.id) {
				setTransientStatus(`Subagent ${targetThread.promotedRunId.slice(0, 8)}: ${ev.state}`, 3_000);
			}
			refreshPane();
		}
	});

	// --- Level-Triggered Ledger & Statusline Ambient Re-Entry Bus ---

	const unsubLedgerReq = pi.events.on(BTW_LEDGER_REQUEST_EVENT, (raw: unknown) => {
		const req = raw as Partial<BtwLedgerRequest> | undefined;
		if (!req || typeof req.requestId !== "string" || !req.requestId.trim()) return;
		const sessionId =
			typeof req.sessionId === "string" && req.sessionId.trim().length > 0
				? req.sessionId.trim()
				: (activeCtx?.sessionManager.getSessionId() ?? "");
		const reply: BtwLedgerReply = {
			version: 1,
			requestId: req.requestId,
			snapshot: config.enabled ? buildLedgerSnapshot(sessionId) : { version: 1, sessionId, threads: [] },
		};
		pi.events.emit(`${BTW_LEDGER_REPLY_PREFIX}${req.requestId}`, reply);
	});

	const unsubBtwOpen = pi.events.on(BTW_OPEN_EVENT, (raw: unknown) => {
		if (!config.enabled || !activeCtx) return;
		const req = raw as Partial<BtwOpenRequest> | undefined;
		if (req?.threadId) {
			const loaded = store.getThread(req.threadId);
			if (loaded) {
				activateThread(activeCtx, loaded);
			}
		}
		void openOrFocusPane(activeCtx, { focus: true });
	});

	// --- Parent Lifecycle Hooks ---

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		config = loadBtwConfig(ctx.cwd, ctx.isProjectTrusted());
		activeDebate?.controller.abort();
		activeDebate = undefined;
		disposeAllRuntimes();
		overlapTracker.reset();
		parentPrefixSnapshot = undefined;
		unreadThreadIds.clear();
		draftsByThreadId.clear();
		activeThread = undefined;
		lastError = undefined;
		if (!config.enabled) {
			closePane(true);
			return;
		}
		store = new BtwThreadStore({ rootDir: config.storageDir, persistEphemeral: config.persistEphemeral });
		store.pruneEphemeral(config.ephemeralMaxAgeMs);
		layoutMode = config.defaultLayout;
		parentCacheTracker.setTtlMs(config.parentCacheTtlMs);
		parentCacheTracker.touchParent();
		pi.events.emit(BTW_LEDGER_READY_EVENT, { version: 1, sessionId: ctx.sessionManager.getSessionId() });
		emitLedgerChanged(ctx);
	});

	pi.on("context_with_system", (event, ctx) => {
		if (!config.enabled) return undefined;
		activeCtx = ctx;
		parentPrefixSnapshot = captureParentPrefixSnapshot(
			event.messages,
			ctx.sessionManager.getSessionId(),
			ctx.sessionManager.getLeafId(),
			ctx.model,
		);
		parentCacheTracker.touchParent();
		return undefined;
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		parentCacheTracker.touchParent();
		refreshPane();
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		parentCacheTracker.touchParent();
		refreshPane();
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		overlapTracker.onParentToolStart(event.toolCallId, event.toolName, event.args, ctx.cwd);
		refreshPane();
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		overlapTracker.onParentToolEnd(event.toolCallId);
		refreshPane();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		emitLedgerChanged(ctx);
		refreshPane();
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!config.enabled) return;
		activeCtx = ctx;
		parentCacheTracker.touchParent();
		refreshPane();
	});

	pi.on("cache_warming_decision", (event) => {
		if (!config.enabled) return undefined;
		// Keep the parent prompt cache warm while the operator is active in BTW or a BTW stream runs in background
		const anyStreaming =
			[...runtimesByThreadId.values()].some((rt) => rt.isStreaming()) ||
			pendingRuntimeInits.size > 0 ||
			Boolean(activeDebate);
		const btwBusy = isPaneVisible() || anyStreaming;
		if (config.keepParentCacheWarm && btwBusy && event.action === "stop") {
			return { action: "warm" };
		}
		return undefined;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		activeDebate?.controller.abort();
		activeDebate = undefined;
		disposeAllRuntimes();
		closePane(true);
		draftsByThreadId.clear();
		unreadThreadIds.clear();
		unsubRpcLifecycle();
		unsubLedgerReq();
		unsubBtwOpen();
		rpc.dispose();
		if (statusTimer) {
			clearTimeout(statusTimer);
			statusTimer = undefined;
		}
		store.clearInMemoryEphemeralForSession(ctx.sessionManager.getSessionId());
	});
}
