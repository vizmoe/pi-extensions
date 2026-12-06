import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { SubagentTracker } from "../extensions/statusline/subagents.ts";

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
		const tracker = new SubagentTracker(() => {}, () => 30_000);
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
		tracker.onToolUpdate("tc-1", "subagent", {}, {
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
		});

		const snap2 = tracker.getSnapshot();
		assert.equal(snap2.activeCount, 1);
		assert.equal(snap2.items[0]!.label, "review-auth");
		assert.equal(snap2.items[0]!.currentTool, "read");
		assert.equal(snap2.items[0]!.currentToolArgs, "auth/token.ts");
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
			const tracker = new SubagentTracker(() => {}, () => 30_000);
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
		const tracker = new SubagentTracker(() => {}, () => 30_000);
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
			const tracker = new SubagentTracker(() => {
				changes += 1;
			}, () => 30_000);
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
			// Write updated status.json directly (NO jobs-changed event) -> fs.watch should pick it up in <500ms
			writeFileSync(
				join(dir, "status.json"),
				JSON.stringify({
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
				}),
			);

			// Wait up to 800ms for fs.watch debounce + delivery
			for (let i = 0; i < 16; i++) {
				await new Promise((r) => setTimeout(r, 50));
				if (tracker.getSnapshot().items[0]?.currentTool === "bash") break;
			}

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

			const tracker = new SubagentTracker(() => {}, () => 30_000);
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
			assert.equal(freshItem?.state, "running", "Fresh run inside 2s launch grace window must not be prematurely retired");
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

			const tracker = new SubagentTracker(() => {}, () => 30_000);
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
			writeFileSync(
				join(schedRoot, "nightly-qa", "schedule.json"),
				JSON.stringify({ id: "nightly-qa", name: "nightly", paused: true, trigger: { kind: "interval" } }),
			);
			writeFileSync(
				join(schedRoot, "dep-check", "schedule.json"),
				JSON.stringify({ id: "dep-check", name: "deps", paused: true, trigger: { kind: "interval" } }),
			);

			for (let i = 0; i < 16; i++) {
				await new Promise((r) => setTimeout(r, 50));
				if (tracker.getSnapshot(Date.now()).schedules?.activeCount === 0) break;
			}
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
			const tracker = new SubagentTracker(() => {}, () => 30_000);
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
			tracker.onToolUpdate("tc-m1", "subagent", {}, {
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
			});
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
});
