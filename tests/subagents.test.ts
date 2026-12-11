import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { SubagentTracker } from "../extensions/statusline/subagents.ts";
import { triggerAndWaitForWatch } from "./helpers/fs-watch.ts";

function createFakeBus(): { bus: EventBus; emit: (channel: string, data: unknown) => void } {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const bus: EventBus = {
		on(channel, handler) {
			let set = listeners.get(channel);
			if (!set) {
				set = new Set();
				listeners.set(channel, set);
			}
			set.add(handler);
			return () => set!.delete(handler);
		},
		emit(channel, data) {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(data);
		},
	};
	return { bus, emit: (c, d) => bus.emit(c, d) };
}

describe("SubagentTracker", () => {
	it("tracks foreground tool_execution_start/update/end with live task, tool, progress, dedup, and 30s retention", () => {
		const tracker = new SubagentTracker(
			() => {},
			() => 30_000,
		);
		const { bus, emit } = createFakeBus();
		tracker.attach(bus);

		// Foreground launch via subagent tool
		tracker.onToolStart("tc-1", "subagent", {
			agent: "scout",
			task: "Audit OAuth token refresh and session boundaries",
		});

		// Lifecycle event from pi-subagents should enrich instead of duplicating
		emit("task:subagent:lifecycle", {
			id: "fg-1",
			status: "started",
			agent: "scout",
			description: "scout",
			mode: "foreground",
		});

		const snap1 = tracker.getSnapshot();
		assert.equal(snap1.activeCount, 1);
		assert.equal(snap1.items.length, 1);
		assert.equal(snap1.items[0]!.agent, "scout");
		assert.equal(snap1.items[0]!.task, "Audit OAuth token refresh and session boundaries");

		// Live streaming progress update from foreground executor
		tracker.onToolUpdate(
			"tc-1",
			"subagent",
			{},
			{
				details: {
					mode: "single",
					runId: "fg-1",
					progress: [
						{
							index: 0,
							agent: "scout",
							sessionName: "review-auth",
							status: "running",
							task: "Audit OAuth token refresh and session boundaries",
							currentTool: "read",
							currentToolArgs: "/repo/src/auth/token.ts",
							progressText: "Found race in refresh lock",
						},
					],
				},
			},
		);

		const snap2 = tracker.getSnapshot();
		assert.equal(snap2.activeCount, 1);
		assert.equal(snap2.items[0]!.label, "review-auth");
		assert.equal(snap2.items[0]!.currentTool, "read");
		assert.equal(snap2.items[0]!.currentToolArgs, "/repo/src/auth/token.ts");
		assert.equal(snap2.items[0]!.progressText, "Found race in refresh lock");

		// Complete -> retained for 30s with completed state and cleared currentTool
		emit("task:subagent:lifecycle", { id: "fg-1", status: "completed", agent: "scout", mode: "foreground" });
		tracker.onToolEnd("tc-1", "subagent", {}, false);

		const snapDone = tracker.getSnapshot();
		assert.equal(snapDone.activeCount, 0);
		assert.equal(snapDone.items.length, 1);
		assert.equal(snapDone.items[0]!.state, "completed");
		assert.equal(snapDone.items[0]!.currentTool, undefined);
		assert.ok(snapDone.nextExpiryAtMs !== undefined);

		// Auto-expires once retention window passes
		const snapExpired = tracker.getSnapshot(snapDone.nextExpiryAtMs! + 1);
		assert.equal(snapExpired.items.length, 0);
		assert.equal(snapExpired.nextExpiryAtMs, undefined);

		tracker.detach();
	});

	it("ingests async status.json, inherits unredacted task prompts, prioritizes attention, and handles jobs-changed", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-sub-"));
		try {
			const tracker = new SubagentTracker(
				() => {},
				() => 30_000,
			);
			const { bus, emit } = createFakeBus();
			tracker.attach(bus);

			// Coordinator shell should never surface as a task item
			emit("subagent:async-started", { id: "wf-1", mode: "workflow", agent: "workflow" });
			assert.equal(tracker.getSnapshot().items.length, 0);

			// Capture non-redacted task from tool call, then pi-subagents fires async-started with [REDACTED]
			tracker.onToolStart("tc-async", "subagent", {
				agent: "reviewer",
				task: "Check worktree concurrency and watcher races",
			});

			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
					runId: "run-async-1",
					mode: "single",
					state: "running",
					startedAt: Date.now() - 12_000,
					steps: [
						{
							childId: "child-rev-1",
							agent: "reviewer",
							label: "wt-audit",
							phase: "audit",
							status: "running",
							currentTool: "grep",
							currentToolArgs: "setupWatchers",
						},
					],
				}),
			);

			emit("subagent:async-started", {
				id: "run-async-1",
				toolCallId: "tc-async",
				asyncDir: dir,
				agent: "reviewer",
				task: "[REDACTED]",
			});
			tracker.onToolEnd("tc-async", "subagent", { details: { asyncId: "run-async-1", asyncDir: dir } }, false);

			const s1 = tracker.getSnapshot();
			assert.equal(s1.activeCount, 1);
			assert.equal(s1.items.length, 1);
			assert.equal(s1.items[0]!.agent, "reviewer");
			assert.equal(s1.items[0]!.label, "wt-audit");
			assert.equal(s1.items[0]!.phase, "audit");
			assert.equal(s1.items[0]!.task, "Check worktree concurrency and watcher races");
			assert.equal(s1.items[0]!.currentTool, "grep");
			assert.equal(s1.items[0]!.currentToolArgs, "setupWatchers");

			// Child updates status.json with progressText and pi-subagents emits jobs-changed
			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
					runId: "run-async-1",
					mode: "single",
					state: "running",
					startedAt: Date.now() - 20_000,
					steps: [
						{
							childId: "child-rev-1",
							agent: "reviewer",
							label: "wt-audit",
							phase: "audit",
							status: "running",
							progressText: "Verified 2 watcher races fixed",
							currentTool: "bash",
							currentToolArgs: "npm test",
						},
					],
				}),
			);
			emit("subagent:jobs-changed", { version: 1 });
			const s2 = tracker.getSnapshot();
			assert.equal(s2.items[0]!.progressText, "Verified 2 watcher races fixed");
			assert.equal(s2.items[0]!.currentTool, "bash");

			// Add a second running agent, then raise attention on it -> should sort #1 above reviewer
			emit("subagent:child-status", {
				type: "subagent.child-status",
				version: 1,
				runId: "wf-1",
				childId: "tester-1",
				status: "started",
				agent: "tester",
				label: "e2e-suite",
			});
			emit("subagent:control-event", {
				source: "async",
				event: { type: "needs_attention", runId: "wf-1", childId: "tester-1", reason: "bash waiting 2m" },
			});
			const s3 = tracker.getSnapshot();
			assert.equal(s3.activeCount, 2);
			assert.equal(s3.attentionCount, 1);
			assert.equal(s3.items[0]!.agent, "tester");
			assert.equal(s3.items[0]!.state, "attention");
			assert.equal(s3.items[0]!.statusNote, "bash waiting 2m");

			tracker.clearAttention();
			assert.equal(tracker.getSnapshot().attentionCount, 0);

			tracker.detach();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reconciles active runs via in-process RPC status snapshot on jobs-changed", async () => {
		const tracker = new SubagentTracker(
			() => {},
			() => 30_000,
		);
		const { bus, emit } = createFakeBus();

		// Mock pi-subagents RPC bridge answering `status`
		bus.on("subagents:rpc:v1:request", (raw) => {
			const req = raw as { requestId: string; method: string };
			if (req.method !== "status") return;
			emit(`subagents:rpc:v1:reply:${req.requestId}`, {
				version: 1,
				requestId: req.requestId,
				method: "status",
				success: true,
				data: {
					asyncSnapshot: {
						version: 1,
						runs: [
							{
								id: "wf-rpc",
								kind: "workflow",
								label: "workflow",
								state: "running",
								children: [
									{
										id: "lane-1",
										kind: "step",
										label: "security-audit",
										agent: "auditor",
										state: "running",
										startedAt: Date.now() - 8_000,
										progressText: "Scanning auth middleware",
										activity: { currentTool: "read" },
									},
								],
							},
						],
					},
				},
			});
		});

		tracker.attach(bus);
		emit("subagents:rpc:v1:ready", { version: 1 });
		await new Promise((r) => setTimeout(r, 120));

		const snap = tracker.getSnapshot();
		assert.equal(snap.activeCount, 1);
		assert.equal(snap.items.length, 1);
		assert.equal(snap.items[0]!.agent, "auditor");
		assert.equal(snap.items[0]!.label, "security-audit");
		assert.equal(snap.items[0]!.progressText, "Scanning auth middleware");
		assert.equal(snap.items[0]!.currentTool, "read");

		tracker.detach();
	});

	it("watches <asyncDir>/status.json directly without jobs-changed polling and extracts schedule/budget/deadline/long-tool alerts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-watch-"));
		try {
			let changes = 0;
			const tracker = new SubagentTracker(
				() => {
					changes += 1;
				},
				() => 30_000,
			);
			const { bus, emit } = createFakeBus();
			tracker.attach(bus);

			const startedAt = Date.now() - 180_000;
			const deadlineAt = Date.now() + 90_000;
			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
					runId: "run-watch-1",
					mode: "single",
					state: "running",
					startedAt,
					deadlineAt,
					scheduleOrigin: { id: "sched-nightly", name: "nightly-qa" },
					steps: [
						{
							childId: "c-watch-1",
							agent: "tester",
							description: "Run nightly regression suite",
							status: "running",
							currentTool: "read",
							currentToolArgs: "/repo/tests/e2e.test.ts",
							currentToolStartedAt: Date.now() - 4_000,
						},
					],
				}),
			);

			emit("subagent:async-started", { id: "run-watch-1", asyncDir: dir, agent: "tester" });
			const s1 = tracker.getSnapshot();
			assert.equal(s1.items.length, 1);
			assert.equal(s1.items[0]!.scheduleOrigin, "nightly-qa");
			assert.equal(s1.items[0]!.deadlineAtMs, deadlineAt);
			assert.equal(s1.items[0]!.currentTool, "read");
			assert.equal(s1.items[0]!.budgetAlert, undefined);

			const beforeChanges = changes;
			const updatedStatusPayload = JSON.stringify({
				runId: "run-watch-1",
				mode: "single",
				state: "running",
				startedAt,
				deadlineAt,
				wrapUpRequested: true,
				scheduleOrigin: { id: "sched-nightly", name: "nightly-qa" },
				steps: [
					{
						childId: "c-watch-1",
						agent: "tester",
						description: "Run nightly regression suite",
						status: "running",
						activityState: "active_long_running",
						currentTool: "bash",
						currentToolArgs: "npm run test:e2e",
						currentToolStartedAt: Date.now() - 134_000,
						toolBudget: { toolCount: 18, hard: 20, outcome: "soft-reached" },
					},
				],
			});
			// Write updated status.json directly (NO jobs-changed event) -> fs.watch should pick it up
			await triggerAndWaitForWatch({
				write: () => {
					writeFileSync(join(dir, "status.json"), updatedStatusPayload);
				},
				until: () => tracker.getSnapshot().items[0]?.currentTool === "bash",
				retryIntervalMs: 400,
				timeoutMs: 2_000,
			});

			const s2 = tracker.getSnapshot();
			assert.ok(changes > beforeChanges, "fs.watch should trigger onChange without jobs-changed");
			assert.equal(s2.items[0]!.currentTool, "bash");
			assert.equal(s2.items[0]!.currentToolArgs, "npm run test:e2e");
			assert.equal(s2.items[0]!.longRunningTool, true);
			assert.equal(s2.items[0]!.wrapUpRequested, true);
			assert.deepEqual(s2.items[0]!.budgetAlert, { label: "tools 18/20", severity: "amber" });

			tracker.detach();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("recovers missing asyncDir from PI_SUBAGENTS_TEMP_ROOT on reload and reconciles stale zombie runs against authoritative RPC", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-sl-root-"));
		const prevEnv = process.env.PI_SUBAGENTS_TEMP_ROOT;
		process.env.PI_SUBAGENTS_TEMP_ROOT = tempRoot;
		try {
			const runDir = join(tempRoot, "async-subagent-runs", "run-recovered-1");
			mkdirSync(runDir, { recursive: true });
			writeFileSync(
				join(runDir, "status.json"),
				JSON.stringify({
					runId: "run-recovered-1",
					mode: "single",
					state: "running",
					startedAt: Date.now() - 45_000,
					scheduleOrigin: { id: "daily", name: "daily-audit" },
					usageBudget: { costUsd: { used: 0.9, hard: 1.0, outcome: "soft-exceeded" } },
					steps: [
						{
							childId: "run-recovered-1",
							agent: "auditor",
							description: "Audit API auth tokens",
							status: "running",
							currentTool: "grep",
							currentToolArgs: "verifyJwt",
						},
					],
				}),
			);

			const tracker = new SubagentTracker(
				() => {},
				() => 30_000,
			);
			const { bus, emit } = createFakeBus();

			let rpcMode: "active" | "empty" = "active";
			bus.on("subagents:rpc:v1:request", (raw) => {
				const req = raw as { requestId: string; method: string };
				if (req.method !== "status") return;
				emit(`subagents:rpc:v1:reply:${req.requestId}`, {
					version: 1,
					requestId: req.requestId,
					method: "status",
					success: true,
					data: {
						asyncSnapshot: {
							version: 1,
							runs:
								rpcMode === "active"
									? [
											{
												id: "run-recovered-1",
												kind: "subagent",
												agent: "auditor",
												label: "auditor",
												state: "running",
												startedAt: Date.now() - 45_000,
												activity: { currentTool: "grep" },
											},
										]
									: [],
						},
					},
				});
			});

			tracker.attach(bus);
			emit("subagents:rpc:v1:ready", { version: 1 });
			await new Promise((r) => setTimeout(r, 150));

			// Recovered rich disk metadata (description, args, scheduleOrigin, usageBudget) even though async-started never fired!
			const recovered = tracker.getSnapshot();
			assert.equal(recovered.activeCount, 1);
			assert.equal(recovered.items[0]!.task, "Audit API auth tokens");
			assert.equal(recovered.items[0]!.currentToolArgs, "verifyJwt");
			assert.equal(recovered.items[0]!.scheduleOrigin, "daily-audit");
			assert.deepEqual(recovered.items[0]!.budgetAlert, { label: "cost 90%", severity: "amber" });

			// Add a brand-new async task (<2s grace window) and a foreground tool task
			emit("subagent:async-started", { id: "run-fresh-2", agent: "scout", startedAt: Date.now() });
			tracker.onToolStart("tc-fg-1", "subagent", { agent: "worker", task: "Foreground refactor" });

			// Now RPC returns empty asyncSnapshot: stale run-recovered-1 (>2s old) should retire,
			// while fresh run-fresh-2 (<2s) and foreground tc-fg-1 must survive!
			rpcMode = "empty";
			emit("subagent:jobs-changed", { version: 1 });
			await new Promise((r) => setTimeout(r, 320));

			const afterReconcile = tracker.getSnapshot();
			const recItem = afterReconcile.items.find((i) => i.id === "run-recovered-1");
			const freshItem = afterReconcile.items.find((i) => i.id === "run-fresh-2");
			const fgItem = afterReconcile.items.find((i) => i.id === "tc-fg-1:0");

			assert.equal(recItem?.state, "completed", "Zombie run older than grace window should retire cleanly");
			assert.equal(
				freshItem?.state,
				"running",
				"Fresh run inside 2s launch grace window must not be prematurely retired",
			);
			assert.equal(fgItem?.state, "running", "Foreground tool runs must not be retired by asyncSnapshot");

			tracker.detach();
		} finally {
			if (prevEnv === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
			else process.env.PI_SUBAGENTS_TEMP_ROOT = prevEnv;
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("loads project schedules from disk, watches updates, merges RPC schedule.list, and avoids partial-record wipe on schedule.pause", async () => {
		const projectDir = mkdtempSync(join(tmpdir(), "pi-sl-sched-"));
		try {
			const schedRoot = join(projectDir, ".pi", "subagents", "schedules");
			mkdirSync(join(schedRoot, "nightly-qa"), { recursive: true });
			mkdirSync(join(schedRoot, "dep-check"), { recursive: true });
			mkdirSync(join(schedRoot, "paused-job"), { recursive: true });

			const now = Date.now();
			const soonIso = new Date(now + 14 * 60_000).toISOString();
			const laterIso = new Date(now + 90 * 60_000).toISOString();

			writeFileSync(
				join(schedRoot, "nightly-qa", "schedule.json"),
				JSON.stringify({
					id: "nightly-qa",
					name: "nightly",
					paused: false,
					trigger: { kind: "interval", every: "6h", nextRunAt: soonIso },
				}),
			);
			writeFileSync(
				join(schedRoot, "dep-check", "schedule.json"),
				JSON.stringify({
					id: "dep-check",
					name: "deps",
					paused: false,
					trigger: { kind: "interval", every: "1d", nextRunAt: laterIso },
				}),
			);
			writeFileSync(
				join(schedRoot, "paused-job", "schedule.json"),
				JSON.stringify({
					id: "paused-job",
					name: "old-job",
					paused: true,
					trigger: { kind: "interval", every: "1h", nextRunAt: new Date(now + 2 * 60_000).toISOString() },
				}),
			);

			const tracker = new SubagentTracker(
				() => {},
				() => 30_000,
			);
			const { bus } = createFakeBus();
			tracker.attach(bus);
			tracker.setCwd(projectDir);

			const s1 = tracker.getSnapshot(now);
			assert.equal(s1.schedules?.activeCount, 2);
			assert.equal(s1.schedules?.pausedCount, 1);
			assert.equal(s1.schedules?.nextName, "nightly");
			assert.equal(s1.schedules?.nextRunAtMs, Date.parse(soonIso));

			// Running schedule.pause returns only [singleSchedule] in details; must NOT wipe sibling schedules!
			tracker.onToolStart("tc-sched-1", "subagent", { action: "schedule.pause", id: "nightly-qa" });
			assert.equal(tracker.getSnapshot(now).items.length, 0, "schedule.* management calls must not create task rows");
			tracker.onToolEnd(
				"tc-sched-1",
				"subagent",
				{ details: { schedules: { records: [{ id: "nightly-qa", name: "nightly", paused: true }] } } },
				false,
			);
			assert.equal(tracker.getSnapshot(now).schedules?.activeCount, 2, "disk truth still has 2 active schedules");

			// Update both active schedules on disk to paused -> fs.watch should pick up all-paused summary
			const pausedNightly = JSON.stringify({
				id: "nightly-qa",
				name: "nightly",
				paused: true,
				trigger: { kind: "interval" },
			});
			const pausedDeps = JSON.stringify({
				id: "dep-check",
				name: "deps",
				paused: true,
				trigger: { kind: "interval" },
			});
			await triggerAndWaitForWatch({
				write: () => {
					writeFileSync(join(schedRoot, "nightly-qa", "schedule.json"), pausedNightly);
					writeFileSync(join(schedRoot, "dep-check", "schedule.json"), pausedDeps);
				},
				until: () => tracker.getSnapshot(Date.now()).schedules?.activeCount === 0,
				retryIntervalMs: 450,
				timeoutMs: 2_000,
			});
			const s2 = tracker.getSnapshot(Date.now());
			assert.equal(s2.schedules?.activeCount, 0);
			assert.equal(s2.schedules?.pausedCount, 3);
			assert.equal(s2.schedules?.nextRunAtMs, undefined);

			tracker.detach();
		} finally {
			rmSync(projectDir, { recursive: true, force: true });
		}
	});

	it("captures subagent requested model and upgrades to effective model from status.json / progress without downgrading", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-model-"));
		try {
			const tracker = new SubagentTracker(
				() => {},
				() => 30_000,
			);
			const { bus, emit } = createFakeBus();
			tracker.attach(bus);

			// Requested model from tool launch
			tracker.onToolStart("tc-m1", "subagent", {
				agent: "scout",
				model: "group/auto-fast",
				task: "Inspect routing rules",
			});
			assert.equal(tracker.getSnapshot().items[0]!.model, "group/auto-fast");

			// Effective model from foreground progress update supersedes requested alias
			tracker.onToolUpdate(
				"tc-m1",
				"subagent",
				{},
				{
					details: {
						mode: "single",
						runId: "fg-m1",
						progress: [
							{
								index: 0,
								agent: "scout",
								status: "running",
								model: "anthropic/claude-sonnet-4-5",
								currentTool: "read",
							},
						],
					},
				},
			);
			assert.equal(tracker.getSnapshot().items[0]!.model, "anthropic/claude-sonnet-4-5");

			// Async status.json effective step.model supersedes requested tool arg model
			tracker.onToolStart("tc-m2", "subagent", {
				agent: "reviewer",
				model: "deepseek/deepseek-chat",
				task: "Audit auth diffs",
			});
			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
					runId: "run-m2",
					mode: "single",
					state: "running",
					startedAt: Date.now() - 5_000,
					steps: [
						{
							childId: "child-m2",
							agent: "reviewer",
							model: "deepseek/deepseek-reasoner",
							status: "running",
							description: "Audit auth diffs",
						},
					],
				}),
			);
			emit("subagent:async-started", { id: "run-m2", toolCallId: "tc-m2", asyncDir: dir, agent: "reviewer" });
			const asyncItem = tracker.getSnapshot().items.find((i) => i.id === "child-m2");
			assert.equal(asyncItem?.model, "deepseek/deepseek-reasoner");

			tracker.detach();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("tracks live foreground, slash, and async status.json usage and hands off cleanly to RPC method 'cost'", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-cost-"));
		try {
			const { bus, emit } = createFakeBus();
			let costRequests = 0;
			let costReplyPayload: Record<string, unknown> = {
				version: 1,
				children: [],
				childTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
			};
			bus.on("subagents:rpc:v1:request", (raw) => {
				const req = raw as { requestId: string; method: string };
				if (req.method === "cost") {
					costRequests += 1;
					emit(`subagents:rpc:v1:reply:${req.requestId}`, {
						success: true,
						data: costReplyPayload,
					});
				}
			});

			let changes = 0;
			const tracker = new SubagentTracker(
				() => {
					changes += 1;
				},
				() => 30_000,
			);
			tracker.attach(bus);

			// 1. Live foreground update: merges results[] and progress[] per index via max (zero double-count), skips detached
			tracker.onToolStart("tc-cost-1", "subagent", {
				tasks: [
					{ agent: "scout", task: "Check A" },
					{ agent: "worker", task: "Check B" },
				],
			});
			tracker.onToolUpdate(
				"tc-cost-1",
				"subagent",
				{},
				{
					details: {
						mode: "parallel",
						progress: [
							{ index: 0, agent: "scout", status: "running", inputTokens: 1_200, outputTokens: 300, cacheRead: 400 },
							{ index: 1, agent: "worker", status: "detached", inputTokens: 9_999, outputTokens: 999 },
						],
						results: [
							{
								index: 0,
								agent: "scout",
								usage: { input: 1_200, output: 300, cacheRead: 400, cacheWrite: 50, cost: 0.06 },
							},
							{
								index: 1,
								agent: "worker",
								usage: { input: 9_999, output: 999, cacheRead: 0, cacheWrite: 0, cost: 0.99 },
							},
						],
					},
				},
			);

			const fgSnap = tracker.getCostSnapshot();
			assert.equal(fgSnap.inFlightForeground?.input, 1_200);
			assert.equal(fgSnap.inFlightForeground?.output, 300);
			assert.equal(fgSnap.inFlightForeground?.cacheRead, 400);
			assert.equal(fgSnap.inFlightForeground?.cacheWrite, 50);
			assert.ok(Math.abs((fgSnap.inFlightForeground?.cost ?? 0) - 0.06) < 1e-9);
			assert.equal(fgSnap.inFlightForeground?.runs, 1, "Detached child must not be counted in foreground live usage");

			// Ending foreground tool immediately clears inFlightForeground (handed off to persisted toolResult.usage)
			tracker.onToolEnd("tc-cost-1", "subagent", { details: { mode: "parallel", results: [] } }, false);
			assert.equal(tracker.getCostSnapshot().inFlightForeground, undefined);

			// 2. Live slash update & cleanup
			emit("subagent:slash:started", { requestId: "sl-1", agent: "reviewer", task: "Review diff" });
			emit("subagent:slash:update", {
				requestId: "sl-1",
				progress: [{ index: 0, agent: "reviewer", status: "running", inputTokens: 600, outputTokens: 150 }],
			});
			assert.equal(tracker.getCostSnapshot().inFlightForeground?.input, 600);
			emit("subagent:slash:response", { requestId: "sl-1", success: true });
			assert.equal(tracker.getCostSnapshot().inFlightForeground, undefined);

			// 3. Live async usage from status.json (totalTokens + usageBudget costUsd)
			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
					runId: "run-async-cost",
					mode: "single",
					state: "running",
					startedAt: Date.now() - 2_000,
					totalTokens: { input: 4_000, output: 800, total: 4_800 },
					usageBudget: { costUsd: { used: 0.18, soft: 1, hard: 2, outcome: "within-budget" } },
					steps: [
						{
							childId: "child-cost",
							agent: "researcher",
							status: "running",
							tokens: { input: 4_000, output: 800, total: 4_800 },
						},
					],
				}),
			);
			emit("subagent:async-started", { id: "run-async-cost", asyncDir: dir, agent: "researcher" });

			const liveAsyncSnap = tracker.getCostSnapshot();
			assert.equal(liveAsyncSnap.inFlightAsync?.length, 1);
			assert.equal(liveAsyncSnap.inFlightAsync?.[0]?.runId, "run-async-cost");
			assert.equal(liveAsyncSnap.inFlightAsync?.[0]?.usage.input, 4_000);
			assert.equal(liveAsyncSnap.inFlightAsync?.[0]?.usage.output, 800);
			assert.ok(Math.abs((liveAsyncSnap.inFlightAsync?.[0]?.usage.cost ?? 0) - 0.18) < 1e-9);

			// 4. Async completion triggers RPC cost sync -> settledRunIds prunes liveAsyncUsage cleanly!
			costReplyPayload = {
				version: 1,
				children: [
					{
						label: "Child 1 (researcher)",
						agent: "researcher",
						runId: "run-async-cost",
						usage: { input: 4_500, output: 1_000, cacheRead: 2_000, cacheWrite: 0, cost: 0.24, turns: 3 },
					},
				],
				childTotal: { input: 4_500, output: 1_000, cacheRead: 2_000, cacheWrite: 0, cost: 0.24, turns: 3 },
			};
			const prevCostRequests = costRequests;
			emit("subagent:async-complete", { id: "run-async-cost", success: true });

			// Immediately after complete (before 120ms debounced RPC cost reply), live usage stays bridged (no flicker!)
			assert.equal(tracker.getCostSnapshot().inFlightAsync?.length, 1);

			// Wait for debounced RPC cost reply
			for (let i = 0; i < 15; i++) {
				await new Promise((r) => setTimeout(r, 30));
				if (costRequests > prevCostRequests) break;
			}
			assert.ok(costRequests > prevCostRequests, "Completion must trigger event-driven RPC method 'cost'");

			const settledSnap = tracker.getCostSnapshot();
			assert.equal(settledSnap.inFlightAsync, undefined, "Settled runId must be pruned from inFlightAsync");
			assert.equal(settledSnap.rpcSettled?.input, 4_500);
			assert.equal(settledSnap.rpcSettled?.output, 1_000);
			assert.equal(settledSnap.rpcSettled?.cacheRead, 2_000);
			assert.ok(Math.abs((settledSnap.rpcSettled?.cost ?? 0) - 0.24) < 1e-9);
			assert.equal(settledSnap.rpcSettled?.runs, 1);
			assert.equal(settledSnap.rpcSettled?.settledRunIds.has("run-async-cost"), true);
			assert.ok(changes > 0);

			// 5. bg_wait onToolEnd immediately drops completed async runIds from liveAsyncUsage
			const dir2 = mkdtempSync(join(tmpdir(), "pi-sl-cost2-"));
			try {
				writeFileSync(
					join(dir2, "status.json"),
					JSON.stringify({
						runId: "run-waited-live",
						mode: "single",
						state: "running",
						startedAt: Date.now() - 1_000,
						totalTokens: { input: 1_000, output: 200, total: 1_200 },
						steps: [{ agent: "tester", status: "running" }],
					}),
				);
				emit("subagent:async-started", { id: "run-waited-live", asyncDir: dir2, agent: "tester" });
				assert.equal(tracker.getCostSnapshot().inFlightAsync?.length, 1);

				tracker.onToolEnd(
					"tc-wait-1",
					"bg_wait",
					{ details: { mode: "management", results: [], completions: [{ runId: "run-waited-live", results: [] }] } },
					false,
				);
				assert.equal(
					tracker.getCostSnapshot().inFlightAsync,
					undefined,
					"bg_wait completion must prune liveAsyncUsage",
				);
			} finally {
				rmSync(dir2, { recursive: true, force: true });
			}

			tracker.detach();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deduplicates RPC step:0 & workflowKey nodes against status.json, preserves untruncated events.jsonl tool args, filters [prompt redacted], and clears finished tools", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-sl-dedup-"));
		const prevEnv = process.env.PI_SUBAGENTS_TEMP_ROOT;
		process.env.PI_SUBAGENTS_TEMP_ROOT = tempRoot;
		try {
			const singleId = "57c6c2e4-1111-4222-8333-444455556666";
			const singleDir = join(tempRoot, "async-subagent-runs", singleId);
			mkdirSync(singleDir, { recursive: true });

			const wfId = "wf-parent-1";
			const wfDir = join(tempRoot, "async-subagent-runs", wfId);
			mkdirSync(wfDir, { recursive: true });

			const wfChildId = "wf-child-run-2";
			const wfChildDir = join(tempRoot, "async-subagent-runs", wfChildId);
			mkdirSync(wfChildDir, { recursive: true });

			const now = Date.now();
			const fullCmd = "codesign --force --deep --sign - /opt/agentd/target/release/bundle/macos/Agentd.app";

			// 1. Single-step async run matching real pi-subagents v0.90.0 status.json + events.jsonl:
			//    - no `childId` in steps[0]
			//    - `description: "[prompt redacted]"`
			//    - `sessionName: "worker: Probe Godot surfaces…"` (with U+2026)
			//    - `currentToolArgs` truncated at 60 chars with U+2026 in status.json, full args in events.jsonl
			writeFileSync(
				join(singleDir, "events.jsonl"),
				`${JSON.stringify({
					type: "tool_execution_start",
					toolCallId: "call-cs-1",
					toolName: "bash",
					args: { command: fullCmd },
					subagentSource: "child",
					subagentRunId: singleId,
					subagentStepIndex: 0,
					subagentAgent: "worker",
					observedAt: now - 1_200,
				})}\n`,
			);
			writeFileSync(
				join(singleDir, "status.json"),
				JSON.stringify({
					runId: singleId,
					mode: "single",
					state: "running",
					startedAt: now - 142_000,
					steps: [
						{
							agent: "worker",
							sessionName: "worker: Probe Godot surfaces",
							description: "[prompt redacted]",
							status: "running",
							toolCount: 11,
							turnCount: 6,
							currentTool: "bash",
							currentToolArgs: `${fullCmd.slice(0, 59)}\u2026`,
							currentToolStartedAt: now - 1_200,
							recentTools: [{ tool: "read", args: "crates/agentd-pet/src/main.rs", endMs: now - 4_000 }],
							recentOutput: ["", "Verified bundle signature structure"],
						},
					],
				}),
			);

			// 2. Workflow parent status.json + materialized child status.json
			writeFileSync(
				join(wfDir, "status.json"),
				JSON.stringify({
					runId: wfId,
					mode: "workflow",
					state: "running",
					startedAt: now - 30_000,
					steps: [
						{
							agent: "reviewer",
							sessionName: "reviewer: Audit staged window type heuristic\u2026",
							label: "task-2",
							workflowKey: "task-2",
							parentWorkflowRunId: wfId,
							status: "running",
							async: true,
							runId: wfChildId,
						},
					],
				}),
			);
			writeFileSync(
				join(wfChildDir, "status.json"),
				JSON.stringify({
					runId: wfChildId,
					parentWorkflowRunId: wfId,
					workflowKey: "task-2",
					mode: "single",
					state: "running",
					startedAt: now - 28_000,
					steps: [
						{
							agent: "reviewer",
							sessionName: "reviewer: Audit staged window type heuristic\u2026",
							description: "[prompt redacted]",
							status: "running",
							currentTool: "read",
							currentToolArgs: "/repo/Sources/AppBundle/model/AxUiElementWindowT\u2026",
							currentPath: "/repo/Sources/AppBundle/model/AxUiElementWindowType.swift",
							currentToolStartedAt: now - 900,
						},
					],
				}),
			);

			let singleRpcTool: string | undefined = "bash";
			const tracker = new SubagentTracker(
				() => {},
				() => 30_000,
			);
			const { bus, emit } = createFakeBus();

			// Real pi-subagents RPC `asyncSnapshot` projects single-step runs with child `id: "step:0"`
			// (omitting `currentToolArgs`) and workflow children with `id: "task-2"`.
			bus.on("subagents:rpc:v1:request", (raw) => {
				const req = raw as { requestId: string; method: string };
				if (req.method !== "status") return;
				emit(`subagents:rpc:v1:reply:${req.requestId}`, {
					version: 1,
					requestId: req.requestId,
					method: "status",
					success: true,
					data: {
						asyncSnapshot: {
							version: 1,
							runs: [
								{
									id: singleId,
									kind: "subagent",
									label: "worker",
									state: "running",
									startedAt: now - 142_000,
									children: [
										{
											id: "step:0",
											kind: "step",
											label: "Probe Godot surfaces",
											agent: "worker",
											state: "running",
											startedAt: now - 142_000,
											activity: singleRpcTool ? { currentTool: singleRpcTool } : { toolCount: 11 },
										},
									],
								},
								{
									id: wfId,
									kind: "workflow",
									label: "workflow",
									state: "running",
									startedAt: now - 30_000,
									children: [
										{
											id: "task-2",
											kind: "step",
											label: "task-2",
											agent: "reviewer",
											state: "running",
											startedAt: now - 28_000,
											activity: { currentTool: "read" },
										},
									],
								},
							],
						},
					},
				});
			});

			tracker.attach(bus);
			emit("subagent:async-started", {
				id: singleId,
				asyncDir: singleDir,
				agent: "worker",
				description: "Probe Godot surfaces",
			});
			emit("subagent:async-started", { id: wfId, asyncDir: wfDir, mode: "workflow", agent: "workflow" });
			emit("subagent:child-status", {
				runId: wfId,
				childRunId: wfChildId,
				workflowKey: "task-2",
				asyncDir: wfDir,
				status: "started",
				agent: "reviewer",
				label: "task-2",
			});
			emit("subagents:rpc:v1:ready", { version: 1 });
			await new Promise((r) => setTimeout(r, 150));

			const snap = tracker.getSnapshot();
			assert.equal(
				snap.items.length,
				2,
				`Expected exactly 2 canonical rows (no duplicate step:0 or task-2), got: ${JSON.stringify(snap.items.map((i) => i.id))}`,
			);

			const workerItem = snap.items.find((i) => i.agent === "worker")!;
			assert.equal(workerItem.label, "Probe Godot surfaces");
			assert.equal(workerItem.task, "Probe Godot surfaces", "[prompt redacted] must never overwrite clean task");
			assert.equal(workerItem.currentTool, "bash");
			assert.equal(
				workerItem.currentToolArgs,
				fullCmd,
				"Full untruncated command from events.jsonl must survive RPC sync",
			);
			assert.equal(workerItem.toolCount, 11);
			assert.equal(workerItem.turnCount, 6);
			assert.equal(workerItem.recentOutputTail, "Verified bundle signature structure");

			const wfChildItem = snap.items.find((i) => i.agent === "reviewer")!;
			assert.equal(wfChildItem.label, "task-2");
			assert.equal(wfChildItem.task, "Audit staged window type heuristic...");
			assert.equal(wfChildItem.currentTool, "read");
			assert.equal(
				wfChildItem.currentToolArgs,
				"/repo/Sources/AppBundle/model/AxUiElementWindowType.swift",
				"Untruncated currentPath must be preferred over 60-char U+2026 preview",
			);

			// 3. Tool finishes (`currentTool` deleted from status.json & cleared in RPC) -> must NOT stick on `bash`!
			singleRpcTool = undefined;
			writeFileSync(
				join(singleDir, "status.json"),
				JSON.stringify({
					runId: singleId,
					mode: "single",
					state: "running",
					startedAt: now - 142_000,
					steps: [
						{
							agent: "worker",
							sessionName: "worker: Probe Godot surfaces",
							description: "[prompt redacted]",
							status: "running",
							toolCount: 11,
							turnCount: 6,
							recentTools: [{ tool: "bash", args: fullCmd, endMs: now }],
						},
					],
				}),
			);
			emit("subagent:jobs-changed", { version: 1 });
			await new Promise((r) => setTimeout(r, 320));

			const afterToolEnd = tracker.getSnapshot().items.find((i) => i.agent === "worker")!;
			assert.equal(afterToolEnd.currentTool, undefined, "Finished tool must clear cleanly while subagent thinks");
			assert.equal(afterToolEnd.currentToolArgs, undefined);
			assert.deepEqual(afterToolEnd.lastTool, { tool: "bash", args: fullCmd });

			// 4. Slash `/run` updates extract progress[0].currentToolArgs and clear between tools
			emit("subagent:slash:started", { requestId: "sl-args", agent: "worker", task: "Run cargo checks" });
			emit("subagent:slash:update", {
				requestId: "sl-args",
				currentTool: "bash",
				toolCount: 3,
				progress: [
					{
						index: 0,
						agent: "worker",
						status: "running",
						currentTool: "bash",
						currentToolArgs: "cargo test --workspace --all-targets",
						toolCount: 3,
					},
				],
			});
			const slashRunning = tracker.getSnapshot().items.find((i) => i.id === "slash:sl-args")!;
			assert.equal(slashRunning.currentTool, "bash");
			assert.equal(slashRunning.currentToolArgs, "cargo test --workspace --all-targets");
			assert.equal(slashRunning.toolCount, 3);

			emit("subagent:slash:update", {
				requestId: "sl-args",
				currentTool: undefined,
				toolCount: 3,
				progress: [{ index: 0, agent: "worker", status: "running", toolCount: 3 }],
			});
			const slashThinking = tracker.getSnapshot().items.find((i) => i.id === "slash:sl-args")!;
			assert.equal(slashThinking.currentTool, undefined);
			assert.equal(slashThinking.currentToolArgs, undefined);

			tracker.detach();
		} finally {
			if (prevEnv === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
			else process.env.PI_SUBAGENTS_TEMP_ROOT = prevEnv;
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});
