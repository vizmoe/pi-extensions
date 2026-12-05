import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { OutputRateSnapshot, RoundUsageSnapshot, SessionUsageSnapshot } from "./types.ts";

type SessionReader = ExtensionContext["sessionManager"];

const MIN_DURATION_MS = 20;
const COMPLETED_STOP_REASONS = new Set<string>(["stop", "toolUse", "length"]);

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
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

/**
 * Compute usage for the latest round on the active branch (a round starts with a user message).
 * Keeps showing the previous completed round until the new round receives its first assistant response.
 */
export function computeLastRoundUsage(branchEntries: readonly SessionEntry[]): RoundUsageSnapshot | undefined {
	let previous: RoundUsageSnapshot | undefined;
	let current: RoundUsageSnapshot | undefined;

	for (const entry of branchEntries) {
		if (entry.type === "usage") {
			if (current) addUsage(current, entry.usage);
			continue;
		}
		if (entry.type !== "message") continue;

		const msg = entry.message;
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
			};
		} else if (msg.role === "assistant" && current) {
			current.responses += 1;
			addUsage(current, msg.usage);
			current.partial =
				msg.stopReason === "toolUse" || msg.stopReason === "error" || msg.stopReason === "aborted";
		} else if (msg.role === "toolResult" && msg.usage && current) {
			addUsage(current, msg.usage);
		}
	}

	return current && current.responses > 0 ? current : previous;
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
	private liveRate: OutputRateSnapshot | undefined;
	private cachedKey: string | undefined;
	private cachedResult:
		| {
				sessionTotal: SessionUsageSnapshot;
				lastRound: RoundUsageSnapshot | undefined;
				outputRate: OutputRateSnapshot | undefined;
		  }
		| undefined;

	reset(): void {
		this.activeStartMs = undefined;
		this.liveRate = undefined;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedKey = undefined;
		this.cachedResult = undefined;
	}

	onMessageStart(role: string, nowMs = performance.now()): void {
		if (role === "assistant") {
			this.activeStartMs = nowMs;
		}
	}

	onMessageEnd(message: { role: string }, nowMs = performance.now()): boolean {
		if (message.role !== "assistant") return false;
		const assistant = message as AssistantMessage;
		const measuredDuration =
			this.activeStartMs !== undefined ? Math.max(0, Math.round(nowMs - this.activeStartMs)) : undefined;
		this.activeStartMs = undefined;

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
	} {
		const entries = sessionManager.getEntries();
		const sessionId = sessionManager.getSessionId();
		const leafId = sessionManager.getLeafId() ?? "";
		const key = `${sessionId}|${leafId}|${entries.length}|${this.liveRate?.durationMs ?? 0}`;

		if (this.cachedResult && this.cachedKey === key) {
			return this.cachedResult;
		}

		const branch = sessionManager.getBranch();
		const result = {
			sessionTotal: computeSessionUsage(entries),
			lastRound: computeLastRoundUsage(branch),
			outputRate: computeLatestOutputRate(branch, this.liveRate),
		};
		this.cachedKey = key;
		this.cachedResult = result;
		return result;
	}
}
