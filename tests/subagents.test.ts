import assert from "node:assert/strict";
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
			for (const fn of listeners.get(channel) ?? []) fn(data);
		},
	};
	return { bus, emit: (c, d) => bus.emit(c, d) };
}

describe("SubagentTracker", () => {
	it("tracks pi-subagents async & workflow runs without double-counting workflow coordinators", () => {
		let changes = 0;
		const tracker = new SubagentTracker(() => {
			changes += 1;
		});
		const { bus, emit } = createFakeBus();
		tracker.attach(bus);

		// Workflow coordinator starts (should contribute 0 to leaf count)
		emit("subagent:async-started", { id: "wf-1", mode: "workflow", agent: "workflow" });
		assert.equal(tracker.getSnapshot(0, 0).activeCount, 0);

		// Two leaf subagents start
		emit("subagent:async-started", { id: "run-1", agent: "explorer", taskLabel: "scan repo" });
		emit("subagent:async-started", { id: "run-2", agent: "reviewer" });
		const snap1 = tracker.getSnapshot(0, 0);
		assert.equal(snap1.activeCount, 2);
		assert.deepEqual(snap1.activeNames, ["explorer", "reviewer"]);
		assert.equal(snap1.attentionCount, 0);

		// Attention signal
		emit("subagent:control-event", { source: "async", event: { type: "needs_attention", runId: "run-2" } });
		assert.equal(tracker.getSnapshot(0, 0).attentionCount, 1);

		// Clear attention on agent start
		tracker.clearAttention();
		assert.equal(tracker.getSnapshot(0, 0).attentionCount, 0);

		// Complete both leaf runs + workflow
		emit("subagent:async-complete", { runId: "run-1" });
		emit("subagent:async-complete", { id: "run-2" });
		emit("subagent:async-complete", { id: "wf-1" });
		const snap2 = tracker.getSnapshot(1, 0.08);
		assert.equal(snap2.activeCount, 0);
		assert.equal(snap2.completedCount, 3);
		assert.equal(snap2.completedCost, 0.08);
		assert.ok(changes >= 5);

		tracker.detach();
	});

	it("tracks foreground tool fallback and avoids double-counting when EventBus is active", () => {
		const tracker = new SubagentTracker(() => {});
		const { bus, emit } = createFakeBus();
		tracker.attach(bus);

		// Generic subagent tool without EventBus emission
		tracker.onToolStart("tc-1", "subagent", { agent: "researcher" });
		assert.equal(tracker.getSnapshot(0, 0).activeCount, 1);
		assert.deepEqual(tracker.getSnapshot(0, 0).activeNames, ["researcher"]);

		// When pi-subagents also emits task:subagent:lifecycle, prefer EventBus (count stays 1, not 2!)
		emit("task:subagent:lifecycle", { id: "fg-1", status: "started", agent: "researcher", mode: "foreground" });
		assert.equal(tracker.getSnapshot(0, 0).activeCount, 1);

		emit("task:subagent:lifecycle", { id: "fg-1", status: "completed", agent: "researcher", mode: "foreground" });
		tracker.onToolEnd("tc-1", false);
		assert.equal(tracker.getSnapshot(0, 0).activeCount, 0);
		assert.equal(tracker.getSnapshot(0, 0).completedCount, 1);

		tracker.detach();
	});
});
