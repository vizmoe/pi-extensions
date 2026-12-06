import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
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
});
