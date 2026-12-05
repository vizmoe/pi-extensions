import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
