import type { AssistantMessage, AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { OutputRateSnapshot, RoundUsageSnapshot, SessionUsageSnapshot, TtftSnapshot } from "./types.ts";

type SessionReader = ExtensionContext["sessionManager"];

const MIN_DURATION_MS = 20;
const STALL_THRESHOLD_MS = 1_000;
const STREAM_CONTEXT_THROTTLE_MS = 400;
const MAX_SANE_ROUND_WALL_MS = 12 * 3_600_000;
const COMPLETED_STOP_REASONS = new Set<string>(["stop", "toolUse", "length"]);

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseEntryTimestampMs(entry: SessionEntry): number | undefined {
	if (entry.type === "message") {
		const msgTs = (entry.message as { timestamp?: unknown }).timestamp;
		if (typeof msgTs === "number" && Number.isFinite(msgTs) && msgTs > 0) return msgTs;
	}
	if (typeof entry.timestamp === "string" && entry.timestamp) {
		const parsed = Date.parse(entry.timestamp);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

function addUsage(
	target: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
	usage: Usage | undefined,
): void {
	if (!usage) return;
	target.input += finiteNonNeg(usage.input);
	target.output += finiteNonNeg(usage.output);
	target.cacheRead += finiteNonNeg(usage.cacheRead);
	target.cacheWrite += finiteNonNeg(usage.cacheWrite);
	target.cost += finiteNonNeg(usage.cost?.total);
}

/**
 * Compute cumulative usage across ALL entries in the session (matching Pi 1.8.0's built-in footer:
 * assistant messages, toolResult usage, UsageEntry records, compaction & branch_summary usage).
 */
export function computeSessionUsage(entries: readonly SessionEntry[]): SessionUsageSnapshot {
	const totals: SessionUsageSnapshot = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
		subagentRuns: 0,
		subagentCost: 0,
	};

	for (const entry of entries) {
		if (entry.type === "usage") {
			addUsage(totals, entry.usage);
			if (entry.kind === "subagent") {
				totals.subagentRuns += 1;
				totals.subagentCost += finiteNonNeg(entry.usage?.cost?.total);
			}
		} else if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				addUsage(totals, entry.message.usage);
			} else if (entry.message.role === "toolResult" && entry.message.usage) {
				addUsage(totals, entry.message.usage);
			}
		} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
			addUsage(totals, entry.usage);
		}
	}

	totals.totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	return totals;
}

interface RoundAccumulator extends RoundUsageSnapshot {
	startTs?: number;
	lastEndTs?: number;
	inferenceSumMs: number;
	userEntryId: string;
}

function finalizeRoundAccumulator(acc: RoundAccumulator | undefined): RoundUsageSnapshot | undefined {
	if (!acc || acc.responses <= 0) return undefined;
	const inferenceMs = acc.inferenceSumMs > 0 ? Math.round(acc.inferenceSumMs) : undefined;
	let wallMs: number | undefined;
	if (acc.startTs !== undefined && acc.lastEndTs !== undefined && acc.lastEndTs >= acc.startTs) {
		const delta = Math.round(acc.lastEndTs - acc.startTs);
		if (delta > 0 && delta <= MAX_SANE_ROUND_WALL_MS) {
			wallMs = delta;
		}
	}
	const durationMs =
		wallMs !== undefined && inferenceMs !== undefined
			? Math.max(wallMs, inferenceMs)
			: (wallMs ?? inferenceMs);

	return {
		input: acc.input,
		output: acc.output,
		cacheRead: acc.cacheRead,
		cacheWrite: acc.cacheWrite,
		cost: acc.cost,
		responses: acc.responses,
		partial: acc.partial,
		...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
		...(inferenceMs !== undefined && inferenceMs > 0 ? { inferenceMs } : {}),
	};
}

/**
 * Compute usage and critical-path duration for the latest round on the active branch
 * (a round starts with a user message).
 * Keeps showing the previous completed round until the new round receives its first assistant response.
 */
export function computeLastRoundUsage(branchEntries: readonly SessionEntry[]): RoundUsageSnapshot | undefined {
	const { round } = computeLastRoundWithId(branchEntries);
	return round;
}

function computeLastRoundWithId(branchEntries: readonly SessionEntry[]): {
	round: RoundUsageSnapshot | undefined;
	userEntryId: string | undefined;
} {
	let previous: RoundAccumulator | undefined;
	let current: RoundAccumulator | undefined;

	for (const entry of branchEntries) {
		if (entry.type === "usage") {
			if (current) addUsage(current, entry.usage);
			continue;
		}
		if (entry.type !== "message") continue;

		const msg = entry.message;
		const entryTs = parseEntryTimestampMs(entry);
		if (msg.role === "user") {
			if (current && current.responses > 0) previous = current;
			current = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				responses: 0,
				partial: false,
				startTs: entryTs,
				lastEndTs: undefined,
				inferenceSumMs: 0,
				userEntryId: entry.id,
			};
		} else if (msg.role === "assistant" && current) {
			current.responses += 1;
			addUsage(current, msg.usage);
			const dur = finiteNonNeg(msg.durationMs);
			current.inferenceSumMs += dur;
			if (entryTs !== undefined) {
				current.lastEndTs = entryTs;
			}
			current.partial =
				msg.stopReason === "toolUse" || msg.stopReason === "error" || msg.stopReason === "aborted";
		} else if (msg.role === "toolResult" && current) {
			if (msg.usage) addUsage(current, msg.usage);
			if (entryTs !== undefined) current.lastEndTs = entryTs;
		}
	}

	const chosen = current && current.responses > 0 ? current : previous;
	return {
		round: finalizeRoundAccumulator(chosen),
		userEntryId: chosen?.userEntryId,
	};
}

function outputRateFromAssistantMessage(
	message: AssistantMessage,
	fallbackDurationMs?: number,
): OutputRateSnapshot | undefined {
	if (!COMPLETED_STOP_REASONS.has(message.stopReason)) return undefined;
	const outputTokens = finiteNonNeg(message.usage?.output);
	if (outputTokens <= 0) return undefined;

	const rawDuration =
		typeof message.durationMs === "number" && Number.isFinite(message.durationMs)
			? message.durationMs
			: fallbackDurationMs;
	if (rawDuration === undefined || !Number.isFinite(rawDuration) || rawDuration < MIN_DURATION_MS) {
		return undefined;
	}

	return {
		tokensPerSecond: (outputTokens * 1000) / rawDuration,
		outputTokens,
		durationMs: rawDuration,
		modelId: message.model,
	};
}

/**
 * Extract the latest completed assistant response's average output rate (tokens/sec) from the active branch.
 * Relies on Pi 1.8.0's native monotonic `AssistantMessage.durationMs`, with an optional live-measured fallback.
 */
export function computeLatestOutputRate(
	branchEntries: readonly SessionEntry[],
	liveRate?: OutputRateSnapshot,
): OutputRateSnapshot | undefined {
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i];
		if (!entry || entry.type !== "message" || entry.message.role !== "assistant") continue;
		const msg = entry.message;
		if (!COMPLETED_STOP_REASONS.has(msg.stopReason)) continue;

		const fromEntry = outputRateFromAssistantMessage(msg);
		if (fromEntry) return fromEntry;

		// If the latest completed message had no durationMs recorded (custom/legacy provider),
		// use the live monotonic measurement captured when this message ended.
		if (liveRate && liveRate.outputTokens === finiteNonNeg(msg.usage?.output)) {
			return liveRate;
		}
		// Keep scanning? No — we strictly report the *latest* completed response's rate.
		return undefined;
	}
	return liveRate;
}

/**
 * Tracks monotonic response timing for live assistant messages as a fallback if a provider
 * does not attach `AssistantMessage.durationMs`, and caches computed session/round/rate stats.
 */
export class UsageTracker {
	private activeStartMs: number | undefined;
	private activeTurnStartMs: number | undefined;
	private firstAnyTokenMs: number | undefined;
	private firstVisibleTokenMs: number | undefined;
	private lastDeltaMs: number | undefined;
	private activeStallCount = 0;
	private activeStallDurationMs = 0;
	private liveTtft: TtftSnapshot | undefined;
	private liveStreamContextTokens: number | undefined;
	private lastStreamContextEmitMs = 0;
	private liveRoundStartMs: number | undefined;
	private liveRoundActiveUserId: string | undefined;
	private readonly liveRoundDurations = new Map<string, number>();
	private liveRate: OutputRateSnapshot | undefined;
	private cachedKey: string | undefined;
	private cachedResult:
		| {
				sessionTotal: SessionUsageSnapshot;
				lastRound: RoundUsageSnapshot | undefined;
				outputRate: OutputRateSnapshot | undefined;
				ttft: TtftSnapshot | undefined;
				liveStreamContextTokens: number | undefined;
		  }
		| undefined;

	reset(): void {
		this.activeStartMs = undefined;
		this.activeTurnStartMs = undefined;
		this.resetActiveStream();
		this.liveTtft = undefined;
		this.liveRoundStartMs = undefined;
		this.liveRoundActiveUserId = undefined;
		this.liveRoundDurations.clear();
		this.liveRate = undefined;
		this.invalidate();
	}

	private resetActiveStream(): void {
		this.firstAnyTokenMs = undefined;
		this.firstVisibleTokenMs = undefined;
		this.lastDeltaMs = undefined;
		this.activeStallCount = 0;
		this.activeStallDurationMs = 0;
		this.liveStreamContextTokens = undefined;
		this.lastStreamContextEmitMs = 0;
	}

	invalidate(): void {
		this.cachedKey = undefined;
		this.cachedResult = undefined;
	}

	onAgentStart(nowMs = performance.now()): void {
		this.liveRoundStartMs = nowMs;
		this.liveRoundActiveUserId = undefined;
		this.invalidate();
	}

	onTurnStart(nowMs = performance.now()): void {
		this.activeTurnStartMs = nowMs;
		this.resetActiveStream();
	}

	onAgentSettled(branchEntries: readonly SessionEntry[], nowMs = performance.now()): void {
		this.activeTurnStartMs = undefined;
		this.liveStreamContextTokens = undefined;
		if (this.liveRoundStartMs === undefined) return;
		const elapsedMs = Math.max(0, Math.round(nowMs - this.liveRoundStartMs));
		this.liveRoundStartMs = undefined;

		const latestUserId = this.findLatestUserEntryId(branchEntries) ?? this.liveRoundActiveUserId;
		this.liveRoundActiveUserId = undefined;
		if (latestUserId && elapsedMs > 0) {
			this.recordLiveRoundDuration(latestUserId, elapsedMs);
		}
		this.invalidate();
	}

	onMessageStart(role: string, nowMs = performance.now()): void {
		if (role === "assistant") {
			this.activeStartMs = nowMs;
			if (this.activeTurnStartMs === undefined) {
				this.activeTurnStartMs = nowMs;
			}
			this.resetActiveStream();
		}
	}

	/**
	 * Track live TTFT, first visible text latency, mid-stream stalls (>=1s gaps),
	 * and throttled streaming context token estimates during assistant streaming.
	 * Returns `true` only when a statusline-visible metric changed.
	 */
	onMessageUpdate(event: AssistantMessageEvent, nowMs = performance.now()): boolean {
		let changed = false;

		if (
			(event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") &&
			typeof event.delta === "string" &&
			event.delta.length > 0
		) {
			const startRef = this.activeTurnStartMs ?? this.activeStartMs;
			if (this.firstAnyTokenMs === undefined && startRef !== undefined) {
				this.firstAnyTokenMs = nowMs;
				const ttftMs = Math.max(1, Math.round(nowMs - startRef));
				this.liveTtft = {
					ttftMs,
					stallCount: 0,
					stallDurationMs: 0,
					modelId: event.partial?.model,
				};
				changed = true;
			} else if (this.lastDeltaMs !== undefined) {
				const gap = nowMs - this.lastDeltaMs;
				if (gap >= STALL_THRESHOLD_MS) {
					this.activeStallCount += 1;
					this.activeStallDurationMs += Math.round(gap);
					if (this.liveTtft) {
						this.liveTtft = {
							...this.liveTtft,
							stallCount: this.activeStallCount,
							stallDurationMs: this.activeStallDurationMs,
						};
						changed = true;
					}
				}
			}

			if (
				(event.type === "text_delta" || event.type === "toolcall_delta") &&
				this.firstVisibleTokenMs === undefined &&
				startRef !== undefined
			) {
				this.firstVisibleTokenMs = nowMs;
				if (this.firstAnyTokenMs !== undefined && nowMs > this.firstAnyTokenMs && this.liveTtft) {
					const firstTextMs = Math.max(this.liveTtft.ttftMs + 1, Math.round(nowMs - startRef));
					this.liveTtft = {
						...this.liveTtft,
						firstTextMs,
					};
				}
			}

			this.lastDeltaMs = nowMs;
		}

		// Absorb streaming context token estimates cleanly (throttled to avoid per-token churn)
		const partialUsage = "partial" in event ? event.partial?.usage : undefined;
		if (partialUsage) {
			const total =
				finiteNonNeg(partialUsage.totalTokens) ||
				finiteNonNeg(partialUsage.input) +
					finiteNonNeg(partialUsage.output) +
					finiteNonNeg(partialUsage.cacheRead) +
					finiteNonNeg(partialUsage.cacheWrite);
			if (total > 0 && total !== this.liveStreamContextTokens) {
				const isFirst = this.liveStreamContextTokens === undefined;
				this.liveStreamContextTokens = total;
				if (isFirst || nowMs - this.lastStreamContextEmitMs >= STREAM_CONTEXT_THROTTLE_MS) {
					this.lastStreamContextEmitMs = nowMs;
					changed = true;
				}
			}
		}

		if (changed) {
			this.invalidate();
		}
		return changed;
	}

	onMessageEnd(message: { role: string }, nowMs = performance.now()): boolean {
		if (message.role !== "assistant") return false;
		const assistant = message as AssistantMessage;
		const startRef = this.activeTurnStartMs ?? this.activeStartMs;
		const measuredDuration =
			this.activeStartMs !== undefined ? Math.max(0, Math.round(nowMs - this.activeStartMs)) : undefined;

		// Non-streaming provider fallback: if no deltas arrived before message_end on a completed reply
		if (this.firstAnyTokenMs === undefined && COMPLETED_STOP_REASONS.has(assistant.stopReason)) {
			const fallbackTtft =
				startRef !== undefined
					? Math.max(1, Math.round(nowMs - startRef))
					: finiteNonNeg(assistant.durationMs) > 0
						? Math.round(finiteNonNeg(assistant.durationMs))
						: undefined;
			if (fallbackTtft !== undefined && fallbackTtft > 0) {
				this.liveTtft = {
					ttftMs: fallbackTtft,
					stallCount: 0,
					stallDurationMs: 0,
					modelId: assistant.model,
				};
			}
		}

		this.activeStartMs = undefined;
		this.activeTurnStartMs = undefined;
		this.resetActiveStream();

		const rate = outputRateFromAssistantMessage(assistant, measuredDuration);
		if (rate) {
			this.liveRate = rate;
		}
		this.invalidate();
		return true;
	}

	read(sessionManager: SessionReader): {
		sessionTotal: SessionUsageSnapshot;
		lastRound: RoundUsageSnapshot | undefined;
		outputRate: OutputRateSnapshot | undefined;
		ttft: TtftSnapshot | undefined;
		liveStreamContextTokens: number | undefined;
	} {
		const entries = sessionManager.getEntries();
		const sessionId = sessionManager.getSessionId();
		const leafId = sessionManager.getLeafId() ?? "";
		const liveDurSig = this.liveRoundStartMs !== undefined ? `live` : `${this.liveRoundDurations.size}`;
		const ttftSig = this.liveTtft
			? `${this.liveTtft.ttftMs}:${this.liveTtft.stallCount}:${this.liveTtft.stallDurationMs}`
			: "";
		const streamCtxSig = this.liveStreamContextTokens ?? 0;
		const key = `${sessionId}|${leafId}|${entries.length}|${this.liveRate?.durationMs ?? 0}|${liveDurSig}|${ttftSig}|${streamCtxSig}`;

		if (this.cachedResult && this.cachedKey === key && this.liveRoundStartMs === undefined) {
			return this.cachedResult;
		}

		const branch = sessionManager.getBranch();
		const { round: baseRound, userEntryId } = computeLastRoundWithId(branch);
		let lastRound = baseRound;
		if (lastRound && userEntryId) {
			const settledMs = this.liveRoundDurations.get(userEntryId);
			if (settledMs !== undefined) {
				const dur = lastRound.inferenceMs !== undefined ? Math.max(settledMs, lastRound.inferenceMs) : settledMs;
				lastRound = { ...lastRound, durationMs: dur };
			} else if (this.liveRoundStartMs !== undefined && userEntryId === this.findLatestUserEntryId(branch)) {
				this.liveRoundActiveUserId = userEntryId;
				const liveElapsed = Math.max(0, Math.round(performance.now() - this.liveRoundStartMs));
				if (liveElapsed > 0) {
					const dur = lastRound.inferenceMs !== undefined ? Math.max(liveElapsed, lastRound.inferenceMs) : liveElapsed;
					lastRound = { ...lastRound, durationMs: dur };
				}
			}
		}

		const result = {
			sessionTotal: computeSessionUsage(entries),
			lastRound,
			outputRate: computeLatestOutputRate(branch, this.liveRate),
			ttft: this.liveTtft,
			liveStreamContextTokens: this.liveStreamContextTokens,
		};
		this.cachedKey = key;
		this.cachedResult = result;
		return result;
	}

	private findLatestUserEntryId(branchEntries: readonly SessionEntry[]): string | undefined {
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const e = branchEntries[i];
			if (e?.type === "message" && e.message.role === "user") return e.id;
		}
		return undefined;
	}

	private recordLiveRoundDuration(userEntryId: string, durationMs: number): void {
		this.liveRoundDurations.set(userEntryId, durationMs);
		if (this.liveRoundDurations.size > 32) {
			const oldest = this.liveRoundDurations.keys().next().value;
			if (oldest !== undefined) this.liveRoundDurations.delete(oldest);
		}
	}
}
