import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { getBuiltinModels, googleAiUltraProvider } from "@earendil-works/pi-ai/providers/all";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	resolveEffectiveUsageCost,
	resolveZeroCostReferenceModel,
	ZERO_COST_SUBSCRIPTION_PROVIDERS,
} from "../extensions/statusline/cost-estimate.ts";
import type { SubagentCostSnapshot } from "../extensions/statusline/types.ts";
import {
	applySubagentCostOverlay,
	computeLastRoundUsage,
	computeLatestOutputRate,
	computeSessionUsage,
	UsageTracker,
} from "../extensions/statusline/usage.ts";

function makeUsage(input: number, output: number, cacheRead: number, cacheWrite: number, totalCost: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totalCost },
	};
}

function userEntry(id: string, timestampMs = 1796493600000): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestampMs).toISOString(),
		message: { role: "user", content: "hi", timestamp: timestampMs },
	} as SessionEntry;
}

function assistantEntry(
	id: string,
	opts: {
		input: number;
		output: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost: number;
		stopReason?: "stop" | "toolUse" | "length" | "error" | "aborted";
		durationMs?: number;
		timestampMs?: number;
		model?: string;
	},
): SessionEntry {
	const ts = opts.timestampMs ?? 1796493601000;
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-completions",
			provider: "magpie",
			model: opts.model ?? "codex/gpt-6.2-astra",
			usage: makeUsage(opts.input, opts.output, opts.cacheRead ?? 0, opts.cacheWrite ?? 0, opts.cost),
			stopReason: opts.stopReason ?? "stop",
			timestamp: ts,
			...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
		},
	} as SessionEntry;
}

describe("usage accounting & tokens_per_second", () => {
	it("sums all session usage sources including subagent usage, toolResult usage, and compaction", () => {
		const entries: SessionEntry[] = [
			userEntry("u1"),
			assistantEntry("a1", { input: 1000, output: 200, cacheRead: 500, cost: 0.12 }),
			{
				type: "usage",
				id: "us1",
				parentId: "a1",
				timestamp: "2026-12-05T18:00:02Z",
				kind: "subagent",
				provider: "magpie",
				model: "codex/gpt-6.2-astra",
				usage: makeUsage(400, 100, 0, 0, 0.05),
			} as SessionEntry,
			{
				type: "compaction",
				id: "c1",
				parentId: "us1",
				timestamp: "2026-12-05T18:00:03Z",
				summary: "sum",
				firstKeptEntryId: "a1",
				tokensBefore: 1700,
				usage: makeUsage(300, 50, 0, 0, 0.02),
			} as SessionEntry,
			{
				type: "message",
				id: "tr1",
				parentId: "c1",
				timestamp: "2026-12-05T18:00:04Z",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "read",
					content: [{ type: "text", text: "data" }],
					isError: false,
					timestamp: 1796493604000,
					usage: makeUsage(50, 10, 0, 0, 0.01),
				},
			} as SessionEntry,
		];

		const totals = computeSessionUsage(entries);
		assert.equal(totals.input, 1750);
		assert.equal(totals.output, 360);
		assert.equal(totals.cacheRead, 500);
		assert.equal(totals.totalTokens, 2610);
		assert.ok(Math.abs(totals.cost - 0.2) < 1e-9);
		assert.equal(totals.subagentRuns, 1);
		assert.ok(Math.abs(totals.subagentCost - 0.05) < 1e-9);
	});

	it("computes last round usage and retains previous completed round until the new round responds", () => {
		const entries: SessionEntry[] = [
			userEntry("u1"),
			assistantEntry("a1", { input: 2000, output: 300, cacheRead: 1000, cost: 0.1, stopReason: "toolUse" }),
			assistantEntry("a2", { input: 500, output: 150, cacheRead: 2500, cost: 0.04, stopReason: "stop" }),
			userEntry("u2"), // user just sent a new prompt; no assistant reply yet
		];

		const round = computeLastRoundUsage(entries);
		assert.ok(round);
		assert.equal(round.responses, 2);
		assert.equal(round.input, 2500);
		assert.equal(round.output, 450);
		assert.equal(round.cacheRead, 3500);
		assert.ok(Math.abs(round.cost - 0.14) < 1e-9);
		assert.equal(round.outcome, "completed");

		// Once round 2 responds with toolUse, switch to round 2 and mark running
		entries.push(assistantEntry("a3", { input: 900, output: 80, cost: 0.03, stopReason: "toolUse" }));
		const round2 = computeLastRoundUsage(entries);
		assert.ok(round2);
		assert.equal(round2.responses, 1);
		assert.equal(round2.input, 900);
		assert.equal(round2.output, 80);
		assert.equal(round2.outcome, "running");

		// Truncated response (`stopReason: "length"`) surfaces exact `truncated` outcome
		entries.push(assistantEntry("a4", { input: 200, output: 400, cost: 0.02, stopReason: "length" }));
		const roundTrunc = computeLastRoundUsage(entries);
		assert.equal(roundTrunc?.outcome, "truncated");
		assert.equal(roundTrunc?.responses, 2);
	});

	it("computes tokens_per_second from latest completed response durationMs and ignores aborted/error responses", () => {
		const entries: SessionEntry[] = [
			userEntry("u1"),
			assistantEntry("a1", { input: 1000, output: 250, cost: 0.05, stopReason: "stop", durationMs: 5_000 }),
			userEntry("u2"),
			assistantEntry("a2", { input: 1000, output: 40, cost: 0.01, stopReason: "aborted", durationMs: 1_000 }),
			assistantEntry("a3", { input: 1000, output: 0, cost: 0, stopReason: "error", durationMs: 500 }),
		];

		const rate = computeLatestOutputRate(entries);
		assert.ok(rate);
		assert.equal(rate.outputTokens, 250);
		assert.equal(rate.durationMs, 5_000);
		assert.equal(rate.tokensPerSecond, 50);
	});

	it("falls back to monotonic live duration when a provider omits AssistantMessage.durationMs", () => {
		const tracker = new UsageTracker();
		tracker.onMessageStart("assistant", 1_000);
		const msg = {
			role: "assistant",
			content: [],
			api: "openai-completions",
			provider: "custom",
			model: "local-llm",
			usage: makeUsage(100, 180, 0, 0, 0),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		assert.equal(tracker.onMessageEnd(msg, 3_000), true);

		const branch: SessionEntry[] = [
			userEntry("u1"),
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-05T18:00:01Z",
				message: msg,
			} as SessionEntry,
		];
		const fakeSessionManager = {
			getEntries: () => branch,
			getBranch: () => branch,
			getSessionId: () => "sess-1",
			getLeafId: () => "a1",
		} as unknown as Parameters<UsageTracker["read"]>[0];

		const stats = tracker.read(fakeSessionManager);
		assert.ok(stats.outputRate);
		assert.equal(stats.outputRate.tokensPerSecond, 90);
		assert.equal(stats.outputRate.durationMs, 2_000);
	});

	it("tracks last-round wall-clock duration and summed active inference time across multi-turn rounds and live monotonic runs", () => {
		const t0 = 1796493600000;
		const entries: SessionEntry[] = [
			userEntry("u1", t0),
			assistantEntry("a1", {
				input: 1000,
				output: 200,
				cost: 0.05,
				stopReason: "toolUse",
				durationMs: 2_400,
				timestampMs: t0 + 3_000,
			}),
			assistantEntry("a2", {
				input: 600,
				output: 150,
				cost: 0.03,
				stopReason: "stop",
				durationMs: 3_600,
				timestampMs: t0 + 18_000,
			}),
		];

		const round = computeLastRoundUsage(entries);
		assert.ok(round);
		assert.equal(round.durationMs, 18_000, "Wall-clock duration spans user prompt to final assistant reply");
		assert.equal(round.inferenceMs, 6_000, "Active inference sums AssistantMessage.durationMs across turns");

		// Live monotonic tracking overrides wall-clock timestamp skew for the just-settled round
		const tracker = new UsageTracker();
		const fakeSm = {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-dur",
			getLeafId: () => "a2",
		} as unknown as Parameters<UsageTracker["read"]>[0];

		tracker.onAgentStart(10_000, 1_700_000_010_000);
		tracker.onAgentSettled(entries, false, 34_200);
		const liveStats = tracker.read(fakeSm);
		assert.equal(liveStats.lastRound?.durationMs, 24_200);
		assert.equal(liveStats.lastRound?.inferenceMs, 6_000);
	});

	it("tracks in-flight ExecutionPhase transitions, parallel tool critical-path union, retries, HITL prompts, compaction, mailbox, and branch topology", () => {
		const tracker = new UsageTracker();
		const t0 = 1796493600000;
		const branch: SessionEntry[] = [
			userEntry("u1", t0),
			assistantEntry("a1", { input: 1000, output: 100, cost: 0.02, durationMs: 1_200, timestampMs: t0 + 1_200 }),
			{
				type: "compaction",
				id: "cmp1",
				parentId: "a1",
				timestamp: new Date(t0 + 2_000).toISOString(),
				summary: "summary",
				firstKeptEntryId: "a1",
				tokensBefore: 1100,
			} as SessionEntry,
			userEntry("u2", t0 + 5_000),
			assistantEntry("a2", { input: 2000, output: 300, cost: 0.05, durationMs: 2_000, timestampMs: t0 + 17_000 }),
		];
		// Include an abandoned off-branch user round & compaction in getEntries() to prove branch scoping
		const allEntries: SessionEntry[] = [
			...branch,
			userEntry("u-abandoned", t0 + 20_000),
			{
				type: "compaction",
				id: "cmp-abandoned",
				parentId: "u-abandoned",
				timestamp: new Date(t0 + 21_000).toISOString(),
				summary: "abandoned",
				firstKeptEntryId: "u-abandoned",
				tokensBefore: 500,
			} as SessionEntry,
		];
		const fakeSm = {
			getEntries: () => allEntries,
			getBranch: () => branch,
			getSessionId: () => "sess-exec",
			getLeafId: () => "a2",
		} as unknown as Parameters<UsageTracker["read"]>[0];

		const makePartial = (): AssistantMessage =>
			({
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "magpie",
				model: "codex/gpt-6.2-astra",
				usage: makeUsage(1000, 50, 0, 0, 0.01),
				stopReason: "stop",
				timestamp: t0,
			}) as AssistantMessage;

		// Idle UI prompt must NOT trigger awaiting_input
		assert.equal(tracker.onUiPromptStart("select", 500), false);
		assert.equal(tracker.isRunning(), false);

		// Standalone idle compaction DOES surface compacting phase and clears on end
		assert.equal(tracker.onCompactionStart("manual", 600, t0), true);
		assert.equal(tracker.read(fakeSm).execution?.phase, "compacting");
		assert.equal(tracker.read(fakeSm).execution?.turnNumber, 0);
		tracker.onCompactionEnd();
		assert.equal(tracker.read(fakeSm).execution, undefined);

		// Start real agent run
		tracker.onAgentStart(1_000, t0);
		assert.equal(tracker.isRunning(), true);
		tracker.onTurnStart(0, 1_000, t0);
		assert.equal(tracker.read(fakeSm).execution?.phase, "prefill");
		assert.equal(tracker.read(fakeSm).execution?.turnNumber, 1);

		// HTTP 429 with Retry-After -> retrying phase
		assert.equal(tracker.onProviderResponse(429, { "Retry-After": "12" }, 1_200, t0 + 200), true);
		let exec = tracker.read(fakeSm).execution!;
		assert.equal(exec.phase, "retrying");
		assert.equal(exec.retryHttpStatus, 429);
		assert.equal(exec.retryCount, 1);
		assert.equal(exec.retryAfterAtMs, t0 + 12_200);

		// HTTP 200 closes retry wait (1_200 -> 2_200 = 1000ms wait) and returns to prefill
		assert.equal(tracker.onProviderResponse(200, {}, 2_200, t0 + 1_200), true);
		assert.equal(tracker.read(fakeSm).execution?.phase, "prefill");

		// Thinking -> Streaming transitions
		tracker.onMessageStart("assistant", 2_200);
		tracker.onMessageUpdate({ type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: makePartial() }, 2_500);
		assert.equal(tracker.read(fakeSm).execution?.phase, "thinking");
		tracker.onMessageUpdate({ type: "text_delta", contentIndex: 1, delta: "ok", partial: makePartial() }, 2_900);
		assert.equal(tracker.read(fakeSm).execution?.phase, "streaming");

		// Parallel tools: [3_000, 6_000] and [3_500, 8_000] + nested tool [4_000, 5_000]
		// True interval union = 8_000 - 3_000 = 5_000ms (NOT 3_000 + 4_500 + 1_000 = 8_500ms!)
		tracker.onToolStart("tc1", "bash", undefined, 3_000, t0 + 2_000);
		tracker.onToolStart("tc2", "read", undefined, 3_500, t0 + 2_500);
		tracker.onToolStart("tc1/1", "grep", "tc1", 4_000, t0 + 3_000);
		exec = tracker.read(fakeSm).execution!;
		assert.equal(exec.phase, "tool_exec");
		assert.equal(exec.activeToolCount, 2, "Nested tool should not inflate top-level fan-out");
		assert.equal(exec.primaryToolName, "bash");

		// HITL UI prompt during tool execution suspends phase & records human wait (500ms)
		assert.equal(tracker.onUiPromptStart("confirm", 4_200), true);
		assert.equal(tracker.read(fakeSm).execution?.phase, "awaiting_input");
		assert.equal(tracker.onUiPromptEnd(4_700), true);
		assert.equal(tracker.read(fakeSm).execution?.phase, "tool_exec");

		// Queued steering & follow-up inputs
		tracker.onQueuedInput("steer");
		tracker.onQueuedInput("followUp");
		assert.equal(tracker.read(fakeSm).execution?.queuedSteerCount, 1);
		assert.equal(tracker.read(fakeSm).execution?.queuedFollowUpCount, 1);

		tracker.onToolEnd("tc1/1", false, 1_000, 5_000);
		tracker.onToolEnd("tc1", true, 3_000, 6_000); // error
		tracker.onToolEnd("tc2", false, 4_500, 8_000);
		assert.equal(tracker.read(fakeSm).execution?.phase, "prefill");
		assert.equal(tracker.read(fakeSm).execution?.completedToolCalls, 2);
		assert.equal(tracker.read(fakeSm).execution?.toolErrorCount, 1);

		// Turn 2 clears consumed steer count; turn_end reconciles remaining pending messages
		tracker.onTurnStart(1, 8_100, t0 + 7_100);
		assert.equal(tracker.read(fakeSm).execution?.turnNumber, 2);
		assert.equal(tracker.read(fakeSm).execution?.queuedSteerCount, 0);
		tracker.onTurnEnd(0);
		assert.equal(tracker.read(fakeSm).execution?.queuedFollowUpCount, 0);

		// Settle run (aborted = false) at 13_000ms (total wall = 12_000ms)
		tracker.onAgentSettled(branch, false, 13_000);
		assert.equal(tracker.isRunning(), false);

		const settled = tracker.read(fakeSm);
		assert.equal(settled.execution, undefined);
		assert.equal(settled.compactionCount, 1, "Branch compaction count excludes abandoned branch");
		assert.equal(settled.sessionTotal.userRounds, 2, "Branch userRounds excludes abandoned branch");
		assert.equal(settled.lastRound?.durationMs, 12_000);
		assert.equal(settled.lastRound?.toolWallMs, 5_000, "Parallel tools use interval union, not sum");
		assert.equal(settled.lastRound?.waitMs, 1_500, "1000ms retry wait + 500ms human prompt wait");
		assert.equal(settled.lastRound?.toolCalls, 2);
		assert.equal(settled.lastRound?.toolErrors, 1);
		assert.equal(settled.lastRound?.retryCount, 1);
	});

	it("tracks streaming TTFT, first visible text latency after thinking, mid-stream stalls (>=1s), and throttled streaming context tokens", () => {
		const tracker = new UsageTracker();
		const entries: SessionEntry[] = [userEntry("u1")];
		const fakeSm = {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-ttft",
			getLeafId: () => "u1",
		} as unknown as Parameters<UsageTracker["read"]>[0];

		const makePartial = (tokens: number): AssistantMessage =>
			({
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "magpie",
				model: "codex/gpt-6.2-astra",
				usage: makeUsage(tokens, 0, 0, 0, 0),
				stopReason: "stop",
				timestamp: Date.now(),
			}) as AssistantMessage;

		tracker.onTurnStart(0, 1_000);
		tracker.onMessageStart("assistant", 1_050);

		// Empty delta must not trigger TTFT
		const emptyDelta: AssistantMessageEvent = {
			type: "thinking_delta",
			contentIndex: 0,
			delta: "",
			partial: makePartial(0),
		};
		assert.equal(tracker.onMessageUpdate(emptyDelta, 1_200), false);
		assert.equal(tracker.read(fakeSm).ttft, undefined);

		// First non-empty thinking delta at +420ms -> sets TTFT and live streaming context
		const thinkDelta: AssistantMessageEvent = {
			type: "thinking_delta",
			contentIndex: 0,
			delta: "Analyzing",
			partial: makePartial(42_000),
		};
		assert.equal(tracker.onMessageUpdate(thinkDelta, 1_420), true);
		const afterFirst = tracker.read(fakeSm);
		assert.equal(afterFirst.ttft?.ttftMs, 420);
		assert.equal(afterFirst.ttft?.firstTextMs, undefined);
		assert.equal(afterFirst.ttft?.stallCount, 0);
		assert.equal(afterFirst.liveStreamContextTokens, 42_000);

		// Rapid next token (+100ms, within throttle) -> no stall, throttled context update returns false
		assert.equal(
			tracker.onMessageUpdate(
				{ type: "thinking_delta", contentIndex: 0, delta: " more", partial: makePartial(42_100) },
				1_520,
			),
			false,
		);

		// Visible text delta arrives after a 1.6s silent stall -> records stall AND firstTextMs
		assert.equal(
			tracker.onMessageUpdate(
				{ type: "text_delta", contentIndex: 1, delta: "Done.", partial: makePartial(43_000) },
				3_120,
			),
			true,
		);
		const afterStall = tracker.read(fakeSm);
		assert.equal(afterStall.ttft?.ttftMs, 420);
		assert.equal(afterStall.ttft?.firstTextMs, 2_120);
		assert.equal(afterStall.ttft?.stallCount, 1);
		assert.equal(afterStall.ttft?.stallDurationMs, 1_600);
		assert.equal(afterStall.liveStreamContextTokens, 43_000);

		// Completing message clears liveStreamContextTokens while retaining TTFT snapshot
		const finalMsg = makePartial(43_500);
		finalMsg.usage = makeUsage(43_000, 500, 0, 0, 0.04);
		assert.equal(tracker.onMessageEnd(finalMsg, 4_000), true);
		const afterEnd = tracker.read(fakeSm);
		assert.equal(afterEnd.ttft?.ttftMs, 420);
		assert.equal(afterEnd.ttft?.stallCount, 1);
		assert.equal(afterEnd.liveStreamContextTokens, undefined);

		// Aborted turn with no deltas does not wipe prior TTFT
		tracker.onTurnStart(0, 5_000);
		tracker.onMessageStart("assistant", 5_010);
		const abortedMsg = makePartial(0);
		abortedMsg.stopReason = "aborted";
		tracker.onMessageEnd(abortedMsg, 5_500);
		assert.equal(tracker.read(fakeSm).ttft?.ttftMs, 420);

		// Non-streaming completed reply falls back to message duration for TTFT
		tracker.onTurnStart(0, 6_000);
		tracker.onMessageStart("assistant", 6_000);
		const nonStreamMsg = makePartial(100);
		nonStreamMsg.usage = makeUsage(100, 50, 0, 0, 0.01);
		tracker.onMessageEnd(nonStreamMsg, 6_850);
		assert.equal(tracker.read(fakeSm).ttft?.ttftMs, 850);
		assert.equal(tracker.read(fakeSm).ttft?.stallCount, 0);
	});

	it("parses persisted pi-subagents slash-result entries without RPC and attributes pi-subagents toolResult usage", () => {
		const entries: SessionEntry[] = [
			userEntry("u1"),
			assistantEntry("a1", { input: 2_000, output: 400, cacheRead: 1_000, cost: 0.2 }),
			// Foreground pi-subagents toolResult with 2 parallel children
			{
				type: "message",
				id: "tr-fg",
				parentId: "a1",
				timestamp: "2026-12-05T18:00:05Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-sub-1",
					toolName: "subagent",
					content: [{ type: "text", text: "done" }],
					isError: false,
					timestamp: 1796493605000,
					usage: makeUsage(3_000, 600, 4_000, 100, 0.15),
					details: {
						mode: "parallel",
						results: [
							{ agent: "scout", usage: { input: 1_000, output: 200, cacheRead: 2_000, cacheWrite: 0, cost: 0.05 } },
							{ agent: "worker", usage: { input: 2_000, output: 400, cacheRead: 2_000, cacheWrite: 100, cost: 0.1 } },
						],
					},
				},
			} as unknown as SessionEntry,
			// Persisted /run or /parallel slash command custom_message (`subagent-slash-result`)
			{
				type: "custom_message",
				id: "cm-slash-1",
				parentId: "tr-fg",
				timestamp: "2026-12-05T18:00:10Z",
				customType: "subagent-slash-result",
				content: "done",
				display: true,
				details: {
					requestId: "req-1",
					result: {
						content: [{ type: "text", text: "done" }],
						details: {
							mode: "single",
							results: [
								{
									agent: "reviewer",
									usage: { input: 1_500, output: 300, cacheRead: 500, cacheWrite: 0, cost: 0.08, turns: 2 },
								},
							],
						},
					},
				},
			} as unknown as SessionEntry,
		];

		const totals = computeSessionUsage(entries);
		assert.equal(totals.input, 6_500);
		assert.equal(totals.output, 1_300);
		assert.equal(totals.cacheRead, 5_500);
		assert.equal(totals.cacheWrite, 100);
		assert.equal(totals.totalTokens, 13_400);
		assert.ok(Math.abs(totals.cost - 0.43) < 1e-9);
		assert.equal(totals.subagentRuns, 3);
		assert.equal(totals.subagentTokens, 7_700 + 2_300);
		assert.ok(Math.abs(totals.subagentCost - 0.23) < 1e-9);
	});

	it("overlays RPC settled cost deltas and live in-flight usage with zero double-counting across branches", () => {
		// Branch A (older non-active branch) had a foreground subagent costing $1.00
		const branchAForeground = {
			type: "message",
			id: "tr-branch-a",
			parentId: "u1",
			timestamp: "2026-12-05T18:00:02Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-a",
				toolName: "subagent",
				content: [{ type: "text", text: "branch a" }],
				isError: false,
				timestamp: 1796493602000,
				usage: makeUsage(10_000, 2_000, 0, 0, 1.0),
				details: {
					mode: "single",
					results: [
						{ agent: "worker", usage: { input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: 1.0 } },
					],
				},
			},
		} as unknown as SessionEntry;

		// Active Branch B has: parent ($0.20), native Pi usage entry ($0.05), foreground ($0.30),
		// bg_wait completion for run-waited ($0.12), and an async-notify entry (no usage on entry; $0.50 via RPC).
		const u1 = userEntry("u1");
		const a1 = assistantEntry("a1", { input: 2_000, output: 500, cost: 0.2 });
		const nativeUsage = {
			type: "usage",
			id: "us-native",
			parentId: "a1",
			timestamp: "2026-12-05T18:00:03Z",
			kind: "subagent",
			provider: "magpie",
			model: "codex/gpt-6.2-astra",
			usage: makeUsage(500, 100, 0, 0, 0.05),
		} as SessionEntry;
		const branchBForeground = {
			type: "message",
			id: "tr-branch-b",
			parentId: "us-native",
			timestamp: "2026-12-05T18:00:05Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-b",
				toolName: "subagent",
				content: [{ type: "text", text: "branch b" }],
				isError: false,
				timestamp: 1796493605000,
				usage: makeUsage(3_000, 600, 0, 0, 0.3),
				details: {
					mode: "single",
					results: [
						{
							agent: "scout",
							runId: "run-fg-b",
							usage: { input: 3_000, output: 600, cacheRead: 0, cacheWrite: 0, cost: 0.3 },
						},
					],
				},
			},
		} as unknown as SessionEntry;
		const bgWaitEntry = {
			type: "message",
			id: "tr-wait",
			parentId: "tr-branch-b",
			timestamp: "2026-12-05T18:00:07Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-wait",
				toolName: "bg_wait",
				content: [{ type: "text", text: "waited" }],
				isError: false,
				timestamp: 1796493607000,
				usage: makeUsage(1_200, 300, 0, 0, 0.12),
				details: {
					mode: "management",
					results: [],
					completions: [
						{
							runId: "run-waited",
							results: [
								{ agent: "tester", usage: { input: 1_200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.12 } },
							],
						},
					],
				},
			},
		} as unknown as SessionEntry;

		const allEntries: SessionEntry[] = [u1, branchAForeground, a1, nativeUsage, branchBForeground, bgWaitEntry];
		const activeBranch: SessionEntry[] = [u1, a1, nativeUsage, branchBForeground, bgWaitEntry];

		// RPC cost for activeBranch reports: branchBForeground ($0.30) + bgWaitEntry ($0.12) + async-notify run-async-1 ($0.50)
		// Notice nativeUsage ($0.05) and branchAForeground ($1.00) are NOT in RPC cost (matching real collectSubagentCost!).
		// Meanwhile inFlightAsync contains:
		//   - run-async-1 (already in rpcSettled.settledRunIds -> MUST BE SKIPPED)
		//   - run-waited (already in bg_wait completions on branch -> MUST BE SKIPPED even though absent from rpcSettled.settledRunIds!)
		//   - run-live-2 (genuinely still running -> MUST BE INCLUDED!)
		const subagentCost: SubagentCostSnapshot = {
			rpcSettled: {
				input: 3_000 + 1_200 + 5_000,
				output: 600 + 300 + 1_000,
				cacheRead: 2_000,
				cacheWrite: 0,
				cost: 0.3 + 0.12 + 0.5,
				runs: 3,
				settledRunIds: new Set(["run-fg-b", "run-async-1"]),
			},
			inFlightForeground: {
				input: 400,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.02,
				runs: 1,
			},
			inFlightAsync: [
				{
					runId: "run-async-1",
					usage: { input: 5_000, output: 1_000, cacheRead: 0, cacheWrite: 0, cost: 0.5, runs: 1 },
				},
				{ runId: "run-waited", usage: { input: 1_200, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.12, runs: 1 } },
				{ runId: "run-live-2", usage: { input: 800, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.04, runs: 1 } },
			],
		};

		const base = computeSessionUsage(allEntries);
		const overlaid = applySubagentCostOverlay(base, activeBranch, subagentCost);

		// Expected total cost:
		// parent (0.20) + branchA fg (1.00) + native (0.05) + branchB fg (0.30) + bg_wait (0.12)
		// + rpcDelta async-1 (0.50) + live fg (0.02) + live async-2 (0.04) = 2.23
		assert.ok(Math.abs(overlaid.cost - 2.23) < 1e-9, `Expected cost 2.23, got ${overlaid.cost}`);
		// Expected subagent cost: 2.23 - 0.20 (parent) = 2.03
		assert.ok(
			Math.abs(overlaid.subagentCost - 2.03) < 1e-9,
			`Expected subagentCost 2.03, got ${overlaid.subagentCost}`,
		);
		// Expected subagent runs: branchA(1) + native(1) + branchB(1) + bg_wait(1) + rpcDelta(1) + liveFg(1) + liveAsync2(1) = 7
		assert.equal(overlaid.subagentRuns, 7);
		// Expected input: 2000(parent) + 10000(A) + 500(native) + 3000(B) + 1200(wait) + 5000(async1) + 400(fg) + 800(live2) = 22900
		assert.equal(overlaid.input, 22_900);
		assert.equal(overlaid.cacheRead, 2_000);
		assert.equal(overlaid.totalTokens, overlaid.input + overlaid.output + overlaid.cacheRead + overlaid.cacheWrite);

		// Verify UsageTracker.read invalidates its cache immediately when live subagentCost increases
		const tracker = new UsageTracker();
		const fakeSm = {
			getEntries: () => allEntries,
			getBranch: () => activeBranch,
			getSessionId: () => "sess-sub-cache",
			getLeafId: () => "tr-wait",
		} as unknown as Parameters<UsageTracker["read"]>[0];

		const r1 = tracker.read(fakeSm, subagentCost);
		assert.ok(Math.abs(r1.sessionTotal.cost - 2.23) < 1e-9);

		const updatedCost: SubagentCostSnapshot = {
			...subagentCost,
			inFlightForeground: { input: 900, output: 250, cacheRead: 0, cacheWrite: 0, cost: 0.07, runs: 1 },
		};
		const r2 = tracker.read(fakeSm, updatedCost);
		assert.ok(Math.abs(r2.sessionTotal.cost - 2.28) < 1e-9, "Cache must invalidate on live subagent cost updates");
	});

	it("estimates API-equivalent cost from Pi built-in reference catalogs for every model in zero-priced subscription catalogs without mutating usage", () => {
		// 100% coverage of google-ai-ultra, qwen-token-plan*, and xiaomi-token-plan* models in Pi 1.9.0
		const ultraModels = googleAiUltraProvider({ clientId: "test", clientSecret: "test" }).getModels();
		assert.ok(ultraModels.length >= 4);
		for (const m of ultraModels) {
			const ref = resolveZeroCostReferenceModel("google-ai-ultra", m.id);
			assert.ok(ref, `Expected non-zero Pi built-in reference model for google-ai-ultra/${m.id}`);
		}

		for (const providerId of ZERO_COST_SUBSCRIPTION_PROVIDERS) {
			if (providerId === "google-ai-ultra") continue;
			const models = getBuiltinModels(providerId as Parameters<typeof getBuiltinModels>[0]);
			assert.ok(models.length > 0, `Expected built-in models for ${providerId}`);
			for (const m of models) {
				const ref = resolveZeroCostReferenceModel(providerId, m.id);
				assert.ok(ref, `Expected non-zero Pi built-in reference model for ${providerId}/${m.id}`);
			}
		}

		// Independent expected value check for google-ai-ultra/gemini-4-neon:
		// google catalog rates: $3/1M input, $15/1M output, $0.15/1M cacheRead
		// 100k input ($0.30) + 20k output ($0.30) + 1M cacheRead ($0.15) = $0.75
		const rawUsage = makeUsage(100_000, 20_000, 1_000_000, 0, 0);
		const resolved = resolveEffectiveUsageCost(rawUsage, "google-ai-ultra", "gemini-4-neon");
		assert.equal(resolved.estimated, true);
		assert.ok(Math.abs(resolved.cost - 0.75) < 1e-9, `Expected $0.75, got ${resolved.cost}`);
		// Caller's usage object must remain unmutated
		assert.equal(rawUsage.cost.total, 0);

		// Local models and explicit free models must stay $0 (never estimated)
		assert.deepEqual(resolveEffectiveUsageCost(makeUsage(50_000, 5_000, 0, 0, 0), "llama.cpp", "qwen3"), {
			cost: 0,
			estimated: false,
		});
		assert.deepEqual(
			resolveEffectiveUsageCost(makeUsage(50_000, 5_000, 0, 0, 0), "opencode-go", "muse-ember-1.1-free"),
			{ cost: 0, estimated: false },
		);

		// End-to-end session & last-round integration (including compaction on active zero-cost model + empty aborted turn)
		const entries: SessionEntry[] = [
			{
				type: "model_change",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-10T05:00:00Z",
				provider: "google-ai-ultra",
				modelId: "gemini-4-neon",
			} as SessionEntry,
			userEntry("u1", 1796500000000),
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-10T05:00:02Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					api: "google-interactions",
					provider: "google-ai-ultra",
					model: "gemini-4-neon",
					usage: makeUsage(100_000, 20_000, 1_000_000, 0, 0),
					stopReason: "stop",
					timestamp: 1796500002000,
				},
			} as SessionEntry,
			{
				type: "compaction",
				id: "c1",
				parentId: "a1",
				timestamp: "2026-12-10T05:00:04Z",
				summary: "compact",
				firstKeptEntryId: "a1",
				tokensBefore: 1_120_000,
				usage: makeUsage(100_000, 10_000, 0, 0, 0), // $0.30 + $0.15 = $0.45
			} as SessionEntry,
			userEntry("u2", 1796500010000),
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: "2026-12-10T05:00:11Z",
				message: {
					role: "assistant",
					content: [],
					api: "google-interactions",
					provider: "google-ai-ultra",
					model: "gemini-4-neon",
					usage: makeUsage(0, 0, 0, 0, 0),
					stopReason: "aborted",
					durationMs: 1_100,
					timestamp: 1796500011000,
				},
			} as SessionEntry,
		];

		const session = computeSessionUsage(entries);
		assert.equal(session.costEstimated, true);
		assert.ok(Math.abs(session.cost - 1.2) < 1e-9, `Expected $1.20 ($0.75 + $0.45), got ${session.cost}`);

		const lastAborted = computeLastRoundUsage(entries);
		assert.equal(lastAborted?.outcome, "aborted");
		assert.equal(lastAborted?.cost, 0);
		assert.equal(lastAborted?.costEstimated, undefined);

		const priorCompleted = computeLastRoundUsage(entries.slice(0, 3));
		assert.equal(priorCompleted?.costEstimated, true);
		assert.ok(Math.abs((priorCompleted?.cost ?? 0) - 0.75) < 1e-9);
	});

	it("reuses cached historical usage during active streaming runs and live ticks while keeping live overlays fresh", () => {
		const tracker = new UsageTracker();
		const t0 = 1796493600000;
		const entries: SessionEntry[] = [
			userEntry("u1", t0),
			assistantEntry("a1", { input: 1_000, output: 200, cost: 0.04, durationMs: 1_500, timestampMs: t0 + 1_500 }),
			userEntry("u2", t0 + 5_000),
			assistantEntry("a2", {
				input: 1_500,
				output: 120,
				cost: 0.03,
				stopReason: "toolUse",
				durationMs: 600,
				timestampMs: t0 + 5_600,
			}),
		];
		let leafId = "a2";
		let branchCalls = 0;
		const fakeSm = {
			getEntries: () => entries,
			getBranch: () => {
				branchCalls += 1;
				return entries;
			},
			getSessionId: () => "sess-live-cache",
			getLeafId: () => leafId,
		} as unknown as Parameters<UsageTracker["read"]>[0];

		const makePartial = (tokens: number): AssistantMessage =>
			({
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "magpie",
				model: "codex/gpt-6.2-astra",
				usage: makeUsage(tokens, 0, 0, 0, 0),
				stopReason: "stop",
				timestamp: t0 + 6_000,
			}) as AssistantMessage;

		const runStartMono = performance.now() - 4_000;
		tracker.onAgentStart(runStartMono, t0 + 5_000);
		tracker.onTurnStart(0, 1_000, t0 + 5_000);

		const r0 = tracker.read(fakeSm);
		assert.equal(branchCalls, 1, "Initial read populates durable history cache");
		assert.equal(r0.execution?.phase, "prefill");
		assert.ok((r0.lastRound?.durationMs ?? 0) >= 3_900, "Live elapsed overlays onto active round duration");

		// Stream deltas, stalls, tool calls, HITL prompts, retries, queued inputs, and 20 Hz ticks must NOT rescan history
		tracker.onMessageStart("assistant", 1_050);
		assert.equal(
			tracker.onMessageUpdate(
				{ type: "thinking_delta", contentIndex: 0, delta: "plan", partial: makePartial(50_000) },
				1_450,
			),
			true,
		);
		const rThink = tracker.read(fakeSm);
		assert.equal(branchCalls, 1);
		assert.equal(rThink.execution?.phase, "thinking");
		assert.equal(rThink.ttft?.ttftMs, 450);
		assert.equal(rThink.liveStreamContextTokens, 50_000);

		assert.equal(
			tracker.onMessageUpdate(
				{ type: "text_delta", contentIndex: 1, delta: "ans", partial: makePartial(51_200) },
				2_800,
			),
			true,
		);
		const rStream = tracker.read(fakeSm);
		assert.equal(branchCalls, 1);
		assert.equal(rStream.execution?.phase, "streaming");
		assert.equal(rStream.ttft?.stallCount, 1);
		assert.equal(rStream.ttft?.firstTextMs, 1_800);
		assert.equal(rStream.liveStreamContextTokens, 51_200);

		tracker.onToolStart("tc1", "bash", undefined, 3_000, t0 + 8_000);
		tracker.onUiPromptStart("confirm", 3_100);
		assert.equal(tracker.read(fakeSm).execution?.phase, "awaiting_input");
		tracker.onUiPromptEnd(3_300);
		tracker.onQueuedInput("steer");
		tracker.onToolEnd("tc1", false, 500, 3_500);
		tracker.onProviderResponse(429, { "Retry-After": "4" }, 3_600, t0 + 8_600);
		assert.equal(tracker.read(fakeSm).execution?.phase, "retrying");
		tracker.onProviderResponse(200, {}, 3_900, t0 + 8_900);

		for (let tick = 0; tick < 20; tick++) {
			const snap = tracker.read(fakeSm);
			assert.equal(snap.execution?.phase, "prefill");
			assert.equal(snap.execution?.completedToolCalls, 1);
			assert.equal(snap.execution?.retryCount, 1);
			assert.equal(snap.execution?.queuedSteerCount, 1);
		}
		assert.equal(branchCalls, 1, "All live transitions and 20 Hz ticks must hit durable history cache");

		// Appending a new durable session entry invalidates via entries.length / leafId
		entries.push(
			assistantEntry("a3", {
				input: 800,
				output: 200,
				cost: 0.02,
				stopReason: "stop",
				durationMs: 1_200,
				timestampMs: t0 + 9_500,
			}),
		);
		leafId = "a3";
		const rAfterAppend = tracker.read(fakeSm);
		assert.equal(branchCalls, 2);
		assert.equal(rAfterAppend.lastRound?.responses, 2);

		// Settling updates settledMetaVersion and refreshes durable baseRound cleanly
		tracker.onAgentSettled(entries, false, runStartMono + 9_200);
		const rSettled = tracker.read(fakeSm);
		assert.equal(branchCalls, 3);
		assert.equal(rSettled.execution, undefined);
		assert.equal(rSettled.lastRound?.durationMs, 9_200);
		assert.equal(rSettled.lastRound?.toolCalls, 1);
		assert.equal(rSettled.lastRound?.retryCount, 1);

		// Idle reads remain cached
		tracker.read(fakeSm);
		assert.equal(branchCalls, 3);
	});

	it("invalidates settled metadata cache key past 32 rounds using monotonic settledMetaVersion", () => {
		const tracker = new UsageTracker();
		const t0 = 1796493600000;
		const entries: SessionEntry[] = [];
		let leafId = "";
		const fakeSm = {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-lru32",
			getLeafId: () => leafId,
		} as unknown as Parameters<UsageTracker["read"]>[0];

		for (let i = 1; i <= 35; i++) {
			const uId = `u${i}`;
			const aId = `a${i}`;
			const baseTs = t0 + i * 20_000;
			entries.push(userEntry(uId, baseTs));
			entries.push(
				assistantEntry(aId, {
					input: 500,
					output: 100,
					cost: 0.01,
					durationMs: 1_000,
					timestampMs: baseTs + 1_000,
				}),
			);
			leafId = aId;

			const startMono = i * 100_000;
			tracker.onAgentStart(startMono, baseTs);
			if (i >= 33) {
				tracker.onProviderResponse(429, undefined, startMono + 100, baseTs + 100);
				tracker.onProviderResponse(200, undefined, startMono + 600, baseTs + 600);
			}
			// Populate history cache BEFORE settling while entries.length and leafId already match post-settle state
			tracker.read(fakeSm);

			const settledDuration = 5_000 + i * 100;
			tracker.onAgentSettled(entries, false, startMono + settledDuration);

			const afterSettle = tracker.read(fakeSm);
			assert.equal(
				afterSettle.lastRound?.durationMs,
				settledDuration,
				`Round ${i} must reflect settled duration even after 32-entry LRU cap`,
			);
			if (i >= 33) {
				assert.equal(afterSettle.lastRound?.retryCount, 1, `Round ${i} must reflect settled retryCount`);
			}
		}
	});
});
