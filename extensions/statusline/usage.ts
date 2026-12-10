import type { AssistantMessage, AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveUsageCost } from "./cost-estimate.ts";
import type {
	ActiveExecutionSnapshot,
	ExecutionPhase,
	OutputRateSnapshot,
	RoundOutcome,
	RoundUsageSnapshot,
	SessionUsageSnapshot,
	SubagentCostSnapshot,
	SubagentUsageLedger,
	TtftSnapshot,
} from "./types.ts";

type SessionReader = ExtensionContext["sessionManager"];

const MIN_DURATION_MS = 20;
const STALL_THRESHOLD_MS = 1_000;
const STREAM_CONTEXT_THROTTLE_MS = 400;
const MAX_SANE_ROUND_WALL_MS = 12 * 3_600_000;
const COMPLETED_STOP_REASONS = new Set<string>(["stop", "toolUse", "length"]);
const PI_SUBAGENT_TOOL_NAMES = new Set<string>(["subagent", "bg_wait", "subagent_wait"]);
const SLASH_RESULT_CUSTOM_TYPE = "subagent-slash-result";
const COST_EPSILON = 1e-12;

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

interface RawUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

function extractRawUsage(raw: unknown): RawUsageTotals | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const costRec = asRecord(rec.cost);
	const cost = costRec ? finiteNonNeg(costRec.total) : finiteNonNeg(rec.cost);
	const input = finiteNonNeg(rec.input);
	const output = finiteNonNeg(rec.output);
	const cacheRead = finiteNonNeg(rec.cacheRead);
	const cacheWrite = finiteNonNeg(rec.cacheWrite);
	if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && cost === 0) return undefined;
	return { input, output, cacheRead, cacheWrite, cost };
}

function isPiSubagentToolResult(msg: { role: string; toolName?: unknown; details?: unknown }): boolean {
	if (msg.role !== "toolResult") return false;
	const toolName = asNonEmptyString(msg.toolName);
	if (toolName && PI_SUBAGENT_TOOL_NAMES.has(toolName)) return true;
	const details = asRecord(msg.details);
	return Boolean(
		details &&
			typeof details.mode === "string" &&
			(Array.isArray(details.results) || Array.isArray(details.completions)),
	);
}

function inspectSubagentDetails(details: Record<string, unknown> | undefined): {
	runs: number;
	settledRunIds: string[];
	usage: RawUsageTotals;
} {
	const usage: RawUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const settledRunIds: string[] = [];
	let runs = 0;
	if (!details) return { runs, settledRunIds, usage };

	const addResult = (raw: unknown) => {
		const r = asRecord(raw);
		if (!r) return;
		const runId = asNonEmptyString(r.runId);
		if (runId) settledRunIds.push(runId);
		const u = extractRawUsage(r.usage);
		if (u) {
			usage.input += u.input;
			usage.output += u.output;
			usage.cacheRead += u.cacheRead;
			usage.cacheWrite += u.cacheWrite;
			usage.cost += u.cost;
			runs += 1;
		}
	};

	if (Array.isArray(details.results)) {
		for (const item of details.results) addResult(item);
	}
	if (Array.isArray(details.completions)) {
		for (const compRaw of details.completions) {
			const comp = asRecord(compRaw);
			if (!comp) continue;
			const compRunId = asNonEmptyString(comp.runId);
			if (compRunId) settledRunIds.push(compRunId);
			if (Array.isArray(comp.results)) {
				for (const item of comp.results) addResult(item);
			}
		}
	}
	return { runs, settledRunIds, usage };
}

function extractSlashSubagentUsage(
	entry: SessionEntry,
): (SubagentUsageLedger & { settledRunIds: string[] }) | undefined {
	if (entry.type !== "custom_message") return undefined;
	const rec = entry as unknown as Record<string, unknown>;
	if (rec.customType !== SLASH_RESULT_CUSTOM_TYPE) return undefined;
	const outer = asRecord(rec.details);
	const inner = asRecord(asRecord(outer?.result)?.details) ?? outer;
	const inspected = inspectSubagentDetails(inner);
	if (inspected.runs <= 0) return undefined;
	return {
		...inspected.usage,
		runs: inspected.runs,
		settledRunIds: inspected.settledRunIds,
	};
}

function subagentCostSignature(subagentCost: SubagentCostSnapshot | undefined): string {
	if (!subagentCost) return "";
	const parts: string[] = [];
	if (subagentCost.rpcSettled) {
		const r = subagentCost.rpcSettled;
		parts.push(
			`r:${r.input}:${r.output}:${r.cacheRead}:${r.cacheWrite}:${r.cost.toFixed(6)}:${r.runs}:${r.settledRunIds.size}`,
		);
	}
	if (subagentCost.inFlightForeground) {
		const f = subagentCost.inFlightForeground;
		parts.push(`f:${f.input}:${f.output}:${f.cacheRead}:${f.cacheWrite}:${f.cost.toFixed(6)}:${f.runs}`);
	}
	if (subagentCost.inFlightAsync && subagentCost.inFlightAsync.length > 0) {
		for (const a of subagentCost.inFlightAsync) {
			const u = a.usage;
			parts.push(`a:${a.runId}:${u.input}:${u.output}:${u.cacheRead}:${u.cacheWrite}:${u.cost.toFixed(6)}:${u.runs}`);
		}
	}
	if (subagentCost.btwLedger) {
		const bl = subagentCost.btwLedger;
		const tSig = bl.threads
			.map(
				(t) =>
					`${t.threadId}@${t.anchorLeafId ?? "r"}:${t.localUsage.input}:${t.localUsage.output}:${t.localUsage.cacheRead}:${t.localUsage.cacheWrite}:${t.localUsage.cost.toFixed(6)}:${t.localUsage.turns}:${t.streaming ? 1 : 0}:${t.unread ? 1 : 0}:${t.hasDraft ? 1 : 0}`,
			)
			.join(",");
		parts.push(`btw:${bl.sessionId}:${bl.minimized ? 1 : 0}:${tSig}`);
	}
	return parts.join(";");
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
	target: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		costEstimated?: boolean;
	},
	usage: Usage | undefined,
	providerId?: string,
	modelId?: string,
): number {
	if (!usage) return 0;
	target.input += finiteNonNeg(usage.input);
	target.output += finiteNonNeg(usage.output);
	target.cacheRead += finiteNonNeg(usage.cacheRead);
	target.cacheWrite += finiteNonNeg(usage.cacheWrite);
	const resolved = resolveEffectiveUsageCost(usage, providerId, modelId);
	target.cost += resolved.cost;
	if (resolved.estimated) {
		target.costEstimated = true;
	}
	return resolved.cost;
}

/**
 * Compute cumulative usage across ALL entries in the session (matching Pi 1.9.0's built-in footer:
 * assistant messages, toolResult usage, UsageEntry records, compaction & branch_summary usage),
 * plus persisted `pi-subagents` slash-command results (`custom_message` / `subagent-slash-result`).
 * For zero-priced built-in subscription catalogs (e.g. `google-ai-ultra`, `qwen-token-plan*`,
 * `xiaomi-token-plan*`), estimates API-equivalent value from Pi's built-in reference catalogs.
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
		subagentTokens: 0,
		subagentCost: 0,
	};

	let activeProvider: string | undefined;
	let activeModel: string | undefined;

	for (const entry of entries) {
		if (entry.type === "model_change") {
			activeProvider = entry.provider;
			activeModel = entry.modelId;
		} else if (entry.type === "usage") {
			const effCost = addUsage(totals, entry.usage, entry.provider, entry.model);
			if (entry.kind === "subagent") {
				const u = extractRawUsage(entry.usage);
				totals.subagentRuns += 1;
				if (u) {
					totals.subagentTokens += u.input + u.output + u.cacheRead + u.cacheWrite;
					totals.subagentCost += effCost;
				}
			}
		} else if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				activeProvider = entry.message.provider;
				activeModel = entry.message.model;
				addUsage(totals, entry.message.usage, entry.message.provider, entry.message.model);
			} else if (entry.message.role === "toolResult" && entry.message.usage) {
				const effCost = addUsage(totals, entry.message.usage);
				if (isPiSubagentToolResult(entry.message)) {
					const u = extractRawUsage(entry.message.usage);
					if (u) {
						const inspected = inspectSubagentDetails(asRecord(entry.message.details));
						totals.subagentRuns += inspected.runs > 0 ? inspected.runs : 1;
						totals.subagentTokens += u.input + u.output + u.cacheRead + u.cacheWrite;
						totals.subagentCost += effCost;
					}
				}
			}
		} else if (entry.type === "custom_message") {
			const slash = extractSlashSubagentUsage(entry);
			if (slash) {
				totals.input += slash.input;
				totals.output += slash.output;
				totals.cacheRead += slash.cacheRead;
				totals.cacheWrite += slash.cacheWrite;
				totals.cost += slash.cost;
				totals.subagentRuns += slash.runs;
				totals.subagentTokens += slash.input + slash.output + slash.cacheRead + slash.cacheWrite;
				totals.subagentCost += slash.cost;
			}
		} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
			addUsage(totals, entry.usage, activeProvider, activeModel);
		}
	}

	totals.totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	return totals;
}

/**
 * Sum ONLY `pi-subagents` persisted usage on the active branch (matching what `collectSubagentCost`
 * walks on `sessionManager.getBranch()`), excluding native Pi `type === "usage"` entries.
 */
function computeBranchPiSubagentPersisted(branchEntries: readonly SessionEntry[]): {
	ledger: SubagentUsageLedger;
	settledRunIds: Set<string>;
} {
	const ledger: SubagentUsageLedger = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, runs: 0 };
	const settledRunIds = new Set<string>();

	for (const entry of branchEntries) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			if (!isPiSubagentToolResult(entry.message)) continue;
			const u = extractRawUsage(entry.message.usage);
			if (!u) continue;
			const inspected = inspectSubagentDetails(asRecord(entry.message.details));
			ledger.input += u.input;
			ledger.output += u.output;
			ledger.cacheRead += u.cacheRead;
			ledger.cacheWrite += u.cacheWrite;
			ledger.cost += u.cost;
			ledger.runs += inspected.runs > 0 ? inspected.runs : 1;
			for (const id of inspected.settledRunIds) settledRunIds.add(id);
		} else if (entry.type === "custom_message") {
			const slash = extractSlashSubagentUsage(entry);
			if (!slash) continue;
			ledger.input += slash.input;
			ledger.output += slash.output;
			ledger.cacheRead += slash.cacheRead;
			ledger.cacheWrite += slash.cacheWrite;
			ledger.cost += slash.cost;
			ledger.runs += slash.runs;
			for (const id of slash.settledRunIds) settledRunIds.add(id);
		}
	}

	return { ledger, settledRunIds };
}

/**
 * Overlay authoritative RPC `cost` deltas (async-notify / scheduled / workflow / RPC-spawn children)
 * and live in-flight subagent usage onto `computeSessionUsage(entries)` with zero double-counting.
 */
export function applySubagentCostOverlay(
	base: SessionUsageSnapshot,
	branchEntries: readonly SessionEntry[],
	subagentCost: SubagentCostSnapshot | undefined,
	activeSessionId?: string,
): SessionUsageSnapshot {
	if (!subagentCost) return base;
	const { ledger: branchPersisted, settledRunIds: branchSettledRunIds } =
		computeBranchPiSubagentPersisted(branchEntries);

	const out: SessionUsageSnapshot = { ...base };
	const addDelta = (
		input: number,
		output: number,
		cacheRead: number,
		cacheWrite: number,
		cost: number,
		runs: number,
	) => {
		const tokens = input + output + cacheRead + cacheWrite;
		if (tokens <= 0 && cost <= 0 && runs <= 0) return;
		out.input += input;
		out.output += output;
		out.cacheRead += cacheRead;
		out.cacheWrite += cacheWrite;
		out.cost += cost;
		out.subagentTokens += tokens;
		out.subagentCost += cost;
		out.subagentRuns += runs;
	};

	if (subagentCost.rpcSettled) {
		const rpc = subagentCost.rpcSettled;
		const dInput = Math.max(0, rpc.input - branchPersisted.input);
		const dOutput = Math.max(0, rpc.output - branchPersisted.output);
		const dCacheRead = Math.max(0, rpc.cacheRead - branchPersisted.cacheRead);
		const dCacheWrite = Math.max(0, rpc.cacheWrite - branchPersisted.cacheWrite);
		const rawCostDelta = rpc.cost - branchPersisted.cost;
		const dCost = rawCostDelta > COST_EPSILON ? rawCostDelta : 0;
		const dRuns = Math.max(0, rpc.runs - branchPersisted.runs);
		addDelta(dInput, dOutput, dCacheRead, dCacheWrite, dCost, dRuns);
	}

	if (subagentCost.inFlightForeground) {
		const fg = subagentCost.inFlightForeground;
		addDelta(fg.input, fg.output, fg.cacheRead, fg.cacheWrite, fg.cost, fg.runs);
	}

	if (subagentCost.inFlightAsync && subagentCost.inFlightAsync.length > 0) {
		const rpcRunIds = subagentCost.rpcSettled?.settledRunIds;
		for (const item of subagentCost.inFlightAsync) {
			if (rpcRunIds?.has(item.runId) || branchSettledRunIds.has(item.runId)) continue;
			const u = item.usage;
			addDelta(u.input, u.output, u.cacheRead, u.cacheWrite, u.cost, u.runs);
		}
	}

	if (subagentCost.btwLedger) {
		const ledger = subagentCost.btwLedger;
		// Enforce session isolation and branch-scoped provenance (only count BTW threads anchored on active branch)
		if (!activeSessionId || ledger.sessionId === activeSessionId) {
			const branchEntryIds = new Set<string>();
			for (const e of branchEntries) {
				if (e.id) branchEntryIds.add(e.id);
			}
			let btwInput = 0;
			let btwOutput = 0;
			let btwCacheRead = 0;
			let btwCacheWrite = 0;
			let btwCost = 0;
			let btwTurns = 0;
			let btwThreads = 0;
			let btwStreaming = 0;
			let btwUnread = 0;
			let btwHasDraft = false;

			for (const t of ledger.threads) {
				if (t.anchorLeafId !== null && !branchEntryIds.has(t.anchorLeafId)) continue;
				if (t.streaming) btwStreaming += 1;
				if (t.unread) btwUnread += 1;
				if (t.hasDraft) btwHasDraft = true;
				const u = t.localUsage;
				const tTok = u.input + u.output + u.cacheRead + u.cacheWrite;
				if (tTok > 0 || u.cost > 0 || u.turns > 0) {
					btwInput += u.input;
					btwOutput += u.output;
					btwCacheRead += u.cacheRead;
					btwCacheWrite += u.cacheWrite;
					btwCost += u.cost;
					btwTurns += u.turns;
					btwThreads += 1;
				}
			}

			const btwTotalTokens = btwInput + btwOutput + btwCacheRead + btwCacheWrite;
			if (btwTotalTokens > 0 || btwCost > 0 || btwTurns > 0) {
				out.input += btwInput;
				out.output += btwOutput;
				out.cacheRead += btwCacheRead;
				out.cacheWrite += btwCacheWrite;
				out.cost += btwCost;
				out.btwTokens = (out.btwTokens ?? 0) + btwTotalTokens;
				out.btwCost = (out.btwCost ?? 0) + btwCost;
				out.btwTurns = (out.btwTurns ?? 0) + btwTurns;
				out.btwThreads = (out.btwThreads ?? 0) + btwThreads;
			}
			if (btwStreaming > 0) {
				out.btwStreaming = btwStreaming;
			}
			if (btwUnread > 0) {
				out.btwUnread = btwUnread;
			}
			if (btwHasDraft) {
				out.btwHasDraft = true;
			}
		}
	}

	out.totalTokens = out.input + out.output + out.cacheRead + out.cacheWrite;
	return out;
}

interface RoundAccumulator extends RoundUsageSnapshot {
	startTs?: number;
	lastEndTs?: number;
	inferenceSumMs: number;
	toolCallCount: number;
	toolErrorCount: number;
	userEntryId: string;
}

function outcomeFromStopReason(stopReason: string): RoundOutcome {
	switch (stopReason) {
		case "length":
			return "truncated";
		case "aborted":
			return "aborted";
		case "error":
			return "error";
		case "toolUse":
			return "running";
		default:
			return "completed";
	}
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
		wallMs !== undefined && inferenceMs !== undefined ? Math.max(wallMs, inferenceMs) : (wallMs ?? inferenceMs);

	return {
		input: acc.input,
		output: acc.output,
		cacheRead: acc.cacheRead,
		cacheWrite: acc.cacheWrite,
		cost: acc.cost,
		...(acc.costEstimated ? { costEstimated: true } : {}),
		responses: acc.responses,
		outcome: acc.outcome,
		...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
		...(inferenceMs !== undefined && inferenceMs > 0 ? { inferenceMs } : {}),
		...(acc.toolCallCount > 0 ? { toolCalls: acc.toolCallCount } : {}),
		...(acc.toolErrorCount > 0 ? { toolErrors: acc.toolErrorCount } : {}),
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
	userRounds: number;
	compactionCount: number;
} {
	let previous: RoundAccumulator | undefined;
	let current: RoundAccumulator | undefined;
	let userRounds = 0;
	let compactionCount = 0;

	for (const entry of branchEntries) {
		if (entry.type === "compaction") {
			compactionCount += 1;
			continue;
		}
		if (entry.type === "usage") {
			if (current) addUsage(current, entry.usage, entry.provider, entry.model);
			continue;
		}
		if (entry.type !== "message") continue;

		const msg = entry.message;
		const entryTs = parseEntryTimestampMs(entry);
		if (msg.role === "user") {
			userRounds += 1;
			if (current && current.responses > 0) previous = current;
			current = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				responses: 0,
				outcome: "completed",
				startTs: entryTs,
				lastEndTs: undefined,
				inferenceSumMs: 0,
				toolCallCount: 0,
				toolErrorCount: 0,
				userEntryId: entry.id,
			};
		} else if (msg.role === "assistant" && current) {
			current.responses += 1;
			addUsage(current, msg.usage, msg.provider, msg.model);
			const dur = finiteNonNeg(msg.durationMs);
			current.inferenceSumMs += dur;
			if (entryTs !== undefined) {
				current.lastEndTs = entryTs;
			}
			current.outcome = outcomeFromStopReason(msg.stopReason);
		} else if (msg.role === "toolResult" && current) {
			current.toolCallCount += 1;
			if (msg.isError) current.toolErrorCount += 1;
			if (msg.usage) addUsage(current, msg.usage);
			if (entryTs !== undefined) current.lastEndTs = entryTs;
		}
	}

	const chosen = current && current.responses > 0 ? current : previous;
	return {
		round: finalizeRoundAccumulator(chosen),
		userEntryId: chosen?.userEntryId,
		userRounds,
		compactionCount,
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
		if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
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
interface ActiveToolState {
	toolName: string;
	startedAtEpochMs: number;
	startedAtMonoMs: number;
	isNested: boolean;
}

interface SettledRoundMeta {
	durationMs: number;
	toolWallMs: number;
	waitMs: number;
	toolCalls: number;
	toolErrors: number;
	retryCount: number;
	aborted: boolean;
}

interface ActiveRunState {
	phase: ExecutionPhase;
	turnNumber: number;
	startedAtEpochMs: number;
	startedAtMonoMs: number;
	activeTools: Map<string, ActiveToolState>;
	toolBurstStartMonoMs?: number;
	toolWallMs: number;
	completedToolCalls: number;
	toolErrorCount: number;
	retryHttpStatus?: number;
	retryCount: number;
	retryAfterAtMs?: number;
	retryWaitStartMonoMs?: number;
	humanWaitStartMonoMs?: number;
	waitMs: number;
	phaseBeforeCompaction?: ExecutionPhase;
	compactionReason?: "manual" | "threshold" | "overflow";
	phaseBeforePrompt?: ExecutionPhase;
	promptKind?: string;
	queuedSteerCount: number;
	queuedFollowUpCount: number;
	standaloneCompaction?: boolean;
}

function parseRetryAfterMs(headers: Record<string, string> | undefined, nowEpochMs: number): number | undefined {
	if (!headers) return undefined;
	let raw: string | undefined;
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === "retry-after") {
			raw = v;
			break;
		}
	}
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const sec = Number(trimmed);
		if (Number.isFinite(sec) && sec > 0) return nowEpochMs + Math.round(sec * 1000);
		return undefined;
	}
	const parsed = Date.parse(trimmed);
	if (Number.isFinite(parsed) && parsed > nowEpochMs) return parsed;
	return undefined;
}

/**
 * Tracks monotonic response timing, live TTFT/stalls, streaming context tokens,
 * and active agent-loop supervisory execution state (phases, turns, tool fan-out,
 * HTTP retry backpressure, HITL prompts, compaction, and critical-path intervals).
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
	private activeRun: ActiveRunState | undefined;
	private liveRoundActiveUserId: string | undefined;
	private readonly settledRoundMeta = new Map<string, SettledRoundMeta>();
	private liveRate: OutputRateSnapshot | undefined;
	private cachedKey: string | undefined;
	private cachedResult:
		| {
				sessionTotal: SessionUsageSnapshot;
				lastRound: RoundUsageSnapshot | undefined;
				outputRate: OutputRateSnapshot | undefined;
				ttft: TtftSnapshot | undefined;
				execution: ActiveExecutionSnapshot | undefined;
				compactionCount: number;
				liveStreamContextTokens: number | undefined;
		  }
		| undefined;

	reset(): void {
		this.activeStartMs = undefined;
		this.activeTurnStartMs = undefined;
		this.resetActiveStream();
		this.liveTtft = undefined;
		this.activeRun = undefined;
		this.liveRoundActiveUserId = undefined;
		this.settledRoundMeta.clear();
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

	isRunning(): boolean {
		return this.activeRun !== undefined;
	}

	onSessionTree(): void {
		// Switching branches invalidates branch-scoped counts and clears any stale transient run overlay
		if (this.activeRun?.standaloneCompaction) {
			this.activeRun = undefined;
		}
		this.invalidate();
	}

	onAgentStart(nowMonoMs = performance.now(), nowEpochMs = Date.now()): void {
		this.activeRun = {
			phase: "prefill",
			turnNumber: 1,
			startedAtEpochMs: nowEpochMs,
			startedAtMonoMs: nowMonoMs,
			activeTools: new Map(),
			toolWallMs: 0,
			completedToolCalls: 0,
			toolErrorCount: 0,
			retryCount: 0,
			waitMs: 0,
			queuedSteerCount: 0,
			queuedFollowUpCount: 0,
		};
		this.liveRoundActiveUserId = undefined;
		this.invalidate();
	}

	onTurnStart(turnIndex = 0, nowMonoMs = performance.now(), nowEpochMs = Date.now()): void {
		this.activeTurnStartMs = nowMonoMs;
		this.resetActiveStream();
		if (!this.activeRun || this.activeRun.standaloneCompaction) {
			this.onAgentStart(nowMonoMs, nowEpochMs);
		}
		if (this.activeRun) {
			this.activeRun.turnNumber = Math.max(1, turnIndex + 1);
			// Steer messages are delivered at the turn boundary
			if (turnIndex > 0) {
				this.activeRun.queuedSteerCount = 0;
			}
			this.closeRetryWait(this.activeRun, nowMonoMs);
			if (this.activeRun.phase !== "compacting" && this.activeRun.phase !== "awaiting_input") {
				this.activeRun.phase = "prefill";
			}
		}
		this.invalidate();
	}

	onTurnEnd(pendingMessageCount: number): void {
		if (!this.activeRun) return;
		if (pendingMessageCount <= 0) {
			this.activeRun.queuedSteerCount = 0;
			this.activeRun.queuedFollowUpCount = 0;
		} else {
			// Cap local counters against authoritative pendingMessages count
			const totalLocal = this.activeRun.queuedSteerCount + this.activeRun.queuedFollowUpCount;
			if (totalLocal > pendingMessageCount) {
				const excess = totalLocal - pendingMessageCount;
				const dropSteer = Math.min(this.activeRun.queuedSteerCount, excess);
				this.activeRun.queuedSteerCount -= dropSteer;
				this.activeRun.queuedFollowUpCount = Math.max(0, this.activeRun.queuedFollowUpCount - (excess - dropSteer));
			} else if (totalLocal === 0) {
				this.activeRun.queuedFollowUpCount = pendingMessageCount;
			}
		}
		this.invalidate();
	}

	onQueuedInput(behavior: "steer" | "followUp"): boolean {
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		if (behavior === "steer") {
			this.activeRun.queuedSteerCount += 1;
		} else {
			this.activeRun.queuedFollowUpCount += 1;
		}
		this.invalidate();
		return true;
	}

	onToolStart(
		toolCallId: string,
		toolName: string,
		parentToolCallId?: string,
		nowMonoMs = performance.now(),
		nowEpochMs = Date.now(),
	): boolean {
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		const isNested = Boolean(parentToolCallId);
		const hadTopLevel = this.countTopLevelTools(this.activeRun) > 0;
		this.activeRun.activeTools.set(toolCallId, {
			toolName,
			startedAtEpochMs: nowEpochMs,
			startedAtMonoMs: nowMonoMs,
			isNested,
		});
		if (!isNested && !hadTopLevel) {
			this.activeRun.toolBurstStartMonoMs = nowMonoMs;
		}
		if (this.activeRun.phase !== "compacting" && this.activeRun.phase !== "awaiting_input") {
			this.activeRun.phase = "tool_exec";
		}
		this.invalidate();
		return true;
	}

	onToolEnd(toolCallId: string, isError: boolean, reportedDurationMs?: number, nowMonoMs = performance.now()): boolean {
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		const state = this.activeRun.activeTools.get(toolCallId);
		this.activeRun.activeTools.delete(toolCallId);

		// Only count top-level tools in critical-path wall union & user-visible tool tally
		if (!state?.isNested) {
			this.activeRun.completedToolCalls += 1;
			if (isError) this.activeRun.toolErrorCount += 1;

			if (this.countTopLevelTools(this.activeRun) === 0 && this.activeRun.toolBurstStartMonoMs !== undefined) {
				const burstWall = Math.max(0, Math.round(nowMonoMs - this.activeRun.toolBurstStartMonoMs));
				const fallback = finiteNonNeg(reportedDurationMs);
				this.activeRun.toolWallMs += burstWall > 0 ? burstWall : Math.round(fallback);
				this.activeRun.toolBurstStartMonoMs = undefined;
				if (this.activeRun.phase === "tool_exec") {
					this.activeRun.phase = "prefill";
				}
			}
		} else if (isError) {
			this.activeRun.toolErrorCount += 1;
		}

		this.invalidate();
		return true;
	}

	onProviderResponse(
		status: number,
		headers: Record<string, string> | undefined,
		nowMonoMs = performance.now(),
		nowEpochMs = Date.now(),
	): boolean {
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		if (status === 429 || status >= 500) {
			this.activeRun.retryCount += 1;
			this.activeRun.retryHttpStatus = status;
			this.activeRun.retryAfterAtMs = parseRetryAfterMs(headers, nowEpochMs);
			if (this.activeRun.retryWaitStartMonoMs === undefined) {
				this.activeRun.retryWaitStartMonoMs = nowMonoMs;
			}
			if (this.activeRun.phase !== "compacting" && this.activeRun.phase !== "awaiting_input") {
				this.activeRun.phase = "retrying";
			}
			this.invalidate();
			return true;
		}
		if (status >= 200 && status < 300) {
			const wasRetrying = this.activeRun.phase === "retrying" || this.activeRun.retryWaitStartMonoMs !== undefined;
			this.closeRetryWait(this.activeRun, nowMonoMs);
			this.activeRun.retryHttpStatus = undefined;
			this.activeRun.retryAfterAtMs = undefined;
			if (this.activeRun.phase === "retrying") {
				this.activeRun.phase = "prefill";
			}
			if (wasRetrying) {
				this.invalidate();
				return true;
			}
		}
		return false;
	}

	onCompactionStart(
		reason: "manual" | "threshold" | "overflow",
		nowMonoMs = performance.now(),
		nowEpochMs = Date.now(),
	): boolean {
		if (this.activeRun && !this.activeRun.standaloneCompaction) {
			if (this.activeRun.phase !== "compacting") {
				this.activeRun.phaseBeforeCompaction = this.activeRun.phase;
			}
			this.activeRun.phase = "compacting";
			this.activeRun.compactionReason = reason;
		} else {
			this.activeRun = {
				phase: "compacting",
				turnNumber: 0,
				startedAtEpochMs: nowEpochMs,
				startedAtMonoMs: nowMonoMs,
				activeTools: new Map(),
				toolWallMs: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				waitMs: 0,
				compactionReason: reason,
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
				standaloneCompaction: true,
			};
		}
		this.invalidate();
		return true;
	}

	onCompactionEnd(): boolean {
		if (!this.activeRun) {
			this.invalidate();
			return false;
		}
		if (this.activeRun.standaloneCompaction) {
			this.activeRun = undefined;
		} else if (this.activeRun.phase === "compacting") {
			this.activeRun.phase = this.activeRun.phaseBeforeCompaction ?? "prefill";
			this.activeRun.phaseBeforeCompaction = undefined;
			this.activeRun.compactionReason = undefined;
		}
		this.invalidate();
		return true;
	}

	onUiPromptStart(kind: string, nowMonoMs = performance.now()): boolean {
		// Only surface awaiting_input during an active agent run (never for idle user dialogs like model picker)
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		if (this.activeRun.phase !== "awaiting_input") {
			this.activeRun.phaseBeforePrompt = this.activeRun.phase;
		}
		this.activeRun.phase = "awaiting_input";
		this.activeRun.promptKind = kind;
		if (this.activeRun.humanWaitStartMonoMs === undefined) {
			this.activeRun.humanWaitStartMonoMs = nowMonoMs;
		}
		this.invalidate();
		return true;
	}

	onUiPromptEnd(nowMonoMs = performance.now()): boolean {
		if (!this.activeRun || this.activeRun.standaloneCompaction) return false;
		this.closeHumanWait(this.activeRun, nowMonoMs);
		if (this.activeRun.phase === "awaiting_input") {
			this.activeRun.phase =
				this.activeRun.phaseBeforePrompt ?? (this.countTopLevelTools(this.activeRun) > 0 ? "tool_exec" : "prefill");
			this.activeRun.phaseBeforePrompt = undefined;
			this.activeRun.promptKind = undefined;
		}
		this.invalidate();
		return true;
	}

	onAgentSettled(branchEntries: readonly SessionEntry[], aborted = false, nowMonoMs = performance.now()): void {
		this.activeTurnStartMs = undefined;
		this.liveStreamContextTokens = undefined;
		const run = this.activeRun;
		this.activeRun = undefined;
		if (!run || run.standaloneCompaction) {
			this.invalidate();
			return;
		}

		// Close any open intervals cleanly
		if (run.toolBurstStartMonoMs !== undefined) {
			run.toolWallMs += Math.max(0, Math.round(nowMonoMs - run.toolBurstStartMonoMs));
			run.toolBurstStartMonoMs = undefined;
		}
		this.closeRetryWait(run, nowMonoMs);
		this.closeHumanWait(run, nowMonoMs);

		const elapsedMs = Math.max(0, Math.round(nowMonoMs - run.startedAtMonoMs));
		const latestUserId = this.findLatestUserEntryId(branchEntries) ?? this.liveRoundActiveUserId;
		this.liveRoundActiveUserId = undefined;
		if (latestUserId) {
			this.recordSettledRoundMeta(latestUserId, {
				durationMs: elapsedMs,
				toolWallMs: Math.round(run.toolWallMs),
				waitMs: Math.round(run.waitMs),
				toolCalls: run.completedToolCalls,
				toolErrors: run.toolErrorCount,
				retryCount: run.retryCount,
				aborted,
			});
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
			if (this.activeRun && !this.activeRun.standaloneCompaction) {
				if (this.activeRun.phase !== "compacting" && this.activeRun.phase !== "awaiting_input") {
					this.activeRun.phase = "prefill";
				}
			}
		}
	}

	/**
	 * Track live TTFT, first visible text latency, mid-stream stalls (>=1s gaps),
	 * execution phase transitions (prefill -> thinking -> streaming),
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
			if (this.activeRun && !this.activeRun.standaloneCompaction) {
				this.closeRetryWait(this.activeRun, nowMs);
				this.activeRun.retryHttpStatus = undefined;
				this.activeRun.retryAfterAtMs = undefined;
				const nextPhase: ExecutionPhase = event.type === "thinking_delta" ? "thinking" : "streaming";
				if (
					this.activeRun.phase !== "compacting" &&
					this.activeRun.phase !== "awaiting_input" &&
					this.activeRun.phase !== nextPhase
				) {
					this.activeRun.phase = nextPhase;
					changed = true;
				}
			}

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

	read(
		sessionManager: SessionReader,
		subagentCost?: SubagentCostSnapshot,
	): {
		sessionTotal: SessionUsageSnapshot;
		lastRound: RoundUsageSnapshot | undefined;
		outputRate: OutputRateSnapshot | undefined;
		ttft: TtftSnapshot | undefined;
		execution: ActiveExecutionSnapshot | undefined;
		compactionCount: number;
		liveStreamContextTokens: number | undefined;
	} {
		const entries = sessionManager.getEntries();
		const sessionId = sessionManager.getSessionId();
		const leafId = sessionManager.getLeafId() ?? "";
		const liveSig = this.activeRun
			? `run:${this.activeRun.phase}:${this.activeRun.turnNumber}:${this.activeRun.activeTools.size}:${this.activeRun.retryCount}:${this.activeRun.queuedSteerCount}:${this.activeRun.queuedFollowUpCount}`
			: `settled:${this.settledRoundMeta.size}`;
		const ttftSig = this.liveTtft
			? `${this.liveTtft.ttftMs}:${this.liveTtft.stallCount}:${this.liveTtft.stallDurationMs}`
			: "";
		const streamCtxSig = this.liveStreamContextTokens ?? 0;
		const subCostSig = subagentCostSignature(subagentCost);
		const key = `${sessionId}|${leafId}|${entries.length}|${this.liveRate?.durationMs ?? 0}|${liveSig}|${ttftSig}|${streamCtxSig}|${subCostSig}`;

		if (this.cachedResult && this.cachedKey === key && this.activeRun === undefined) {
			return this.cachedResult;
		}

		const branch = sessionManager.getBranch();
		const { round: baseRound, userEntryId, userRounds, compactionCount } = computeLastRoundWithId(branch);
		let lastRound = baseRound;
		if (lastRound && userEntryId) {
			const meta = this.settledRoundMeta.get(userEntryId);
			if (meta) {
				const dur =
					meta.durationMs > 0
						? lastRound.inferenceMs !== undefined
							? Math.max(meta.durationMs, lastRound.inferenceMs)
							: meta.durationMs
						: lastRound.durationMs;
				lastRound = {
					...lastRound,
					...(dur !== undefined && dur > 0 ? { durationMs: dur } : {}),
					...(meta.toolWallMs > 0 ? { toolWallMs: meta.toolWallMs } : {}),
					...(meta.waitMs > 0 ? { waitMs: meta.waitMs } : {}),
					...(meta.toolCalls > 0 ? { toolCalls: Math.max(meta.toolCalls, lastRound.toolCalls ?? 0) } : {}),
					...(meta.toolErrors > 0 ? { toolErrors: Math.max(meta.toolErrors, lastRound.toolErrors ?? 0) } : {}),
					...(meta.retryCount > 0 ? { retryCount: meta.retryCount } : {}),
					...(meta.aborted ? { outcome: "aborted" } : {}),
				};
			} else if (
				this.activeRun &&
				!this.activeRun.standaloneCompaction &&
				userEntryId === this.findLatestUserEntryId(branch)
			) {
				this.liveRoundActiveUserId = userEntryId;
				const liveElapsed = Math.max(0, Math.round(performance.now() - this.activeRun.startedAtMonoMs));
				if (liveElapsed > 0) {
					const dur = lastRound.inferenceMs !== undefined ? Math.max(liveElapsed, lastRound.inferenceMs) : liveElapsed;
					lastRound = { ...lastRound, durationMs: dur };
				}
			}
		}

		const baseSessionTotal = computeSessionUsage(entries);
		const sessionTotal: SessionUsageSnapshot = {
			...applySubagentCostOverlay(baseSessionTotal, branch, subagentCost, sessionId),
			userRounds,
		};

		const result = {
			sessionTotal,
			lastRound,
			outputRate: computeLatestOutputRate(branch, this.liveRate),
			ttft: this.liveTtft,
			execution: this.buildExecutionSnapshot(),
			compactionCount,
			liveStreamContextTokens: this.liveStreamContextTokens,
		};
		this.cachedKey = key;
		this.cachedResult = result;
		return result;
	}

	private buildExecutionSnapshot(): ActiveExecutionSnapshot | undefined {
		const run = this.activeRun;
		if (!run) return undefined;

		let topCount = 0;
		let primaryTool: ActiveToolState | undefined;
		for (const t of run.activeTools.values()) {
			if (t.isNested) continue;
			topCount += 1;
			if (!primaryTool || t.startedAtEpochMs < primaryTool.startedAtEpochMs) {
				primaryTool = t;
			}
		}
		// Fallback to any active nested tool if a nested call outlived its parent
		if (!primaryTool && run.activeTools.size > 0) {
			for (const t of run.activeTools.values()) {
				if (!primaryTool || t.startedAtEpochMs < primaryTool.startedAtEpochMs) {
					primaryTool = t;
				}
			}
			topCount = run.activeTools.size;
		}

		return {
			phase: run.phase,
			turnNumber: run.turnNumber,
			startedAtMs: run.startedAtEpochMs,
			activeToolCount: topCount,
			...(primaryTool
				? { primaryToolName: primaryTool.toolName, primaryToolStartedAtMs: primaryTool.startedAtEpochMs }
				: {}),
			completedToolCalls: run.completedToolCalls,
			toolErrorCount: run.toolErrorCount,
			...(run.retryHttpStatus !== undefined ? { retryHttpStatus: run.retryHttpStatus } : {}),
			retryCount: run.retryCount,
			...(run.retryAfterAtMs !== undefined ? { retryAfterAtMs: run.retryAfterAtMs } : {}),
			...(run.compactionReason !== undefined ? { compactionReason: run.compactionReason } : {}),
			...(run.promptKind !== undefined ? { promptKind: run.promptKind } : {}),
			queuedSteerCount: run.queuedSteerCount,
			queuedFollowUpCount: run.queuedFollowUpCount,
		};
	}

	private countTopLevelTools(run: ActiveRunState): number {
		let count = 0;
		for (const t of run.activeTools.values()) {
			if (!t.isNested) count += 1;
		}
		return count;
	}

	private closeRetryWait(run: ActiveRunState, nowMonoMs: number): void {
		if (run.retryWaitStartMonoMs !== undefined) {
			run.waitMs += Math.max(0, Math.round(nowMonoMs - run.retryWaitStartMonoMs));
			run.retryWaitStartMonoMs = undefined;
		}
	}

	private closeHumanWait(run: ActiveRunState, nowMonoMs: number): void {
		if (run.humanWaitStartMonoMs !== undefined) {
			run.waitMs += Math.max(0, Math.round(nowMonoMs - run.humanWaitStartMonoMs));
			run.humanWaitStartMonoMs = undefined;
		}
	}

	private findLatestUserEntryId(branchEntries: readonly SessionEntry[]): string | undefined {
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const e = branchEntries[i];
			if (e?.type === "message" && e.message.role === "user") return e.id;
		}
		return undefined;
	}

	private recordSettledRoundMeta(userEntryId: string, meta: SettledRoundMeta): void {
		this.settledRoundMeta.set(userEntryId, meta);
		if (this.settledRoundMeta.size > 32) {
			const oldest = this.settledRoundMeta.keys().next().value;
			if (oldest !== undefined) this.settledRoundMeta.delete(oldest);
		}
	}
}
