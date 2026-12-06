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
		assert.equal(round.partial, false);

		// Once round 2 responds with toolUse, switch to round 2 and mark partial
		entries.push(assistantEntry("a3", { input: 900, output: 80, cost: 0.03, stopReason: "toolUse" }));
		const round2 = computeLastRoundUsage(entries);
		assert.ok(round2);
		assert.equal(round2.responses, 1);
		assert.equal(round2.input, 900);
		assert.equal(round2.output, 80);
		assert.equal(round2.partial, true);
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

		tracker.onAgentStart(10_000);
		tracker.onAgentSettled(entries, 34_200);
		const liveStats = tracker.read(fakeSm);
		assert.equal(liveStats.lastRound?.durationMs, 24_200);
		assert.equal(liveStats.lastRound?.inferenceMs, 6_000);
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

		tracker.onTurnStart(1_000);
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
		tracker.onTurnStart(5_000);
		tracker.onMessageStart("assistant", 5_010);
		const abortedMsg = makePartial(0);
		abortedMsg.stopReason = "aborted";
		tracker.onMessageEnd(abortedMsg, 5_500);
		assert.equal(tracker.read(fakeSm).ttft?.ttftMs, 420);

		// Non-streaming completed reply falls back to message duration for TTFT
		tracker.onTurnStart(6_000);
		tracker.onMessageStart("assistant", 6_000);
		const nonStreamMsg = makePartial(100);
		nonStreamMsg.usage = makeUsage(100, 50, 0, 0, 0.01);
		tracker.onMessageEnd(nonStreamMsg, 6_850);
		assert.equal(tracker.read(fakeSm).ttft?.ttftMs, 850);
		assert.equal(tracker.read(fakeSm).ttft?.stallCount, 0);
	});
});
