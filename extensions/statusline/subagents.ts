import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { ActiveSubagentRun, SubagentSnapshot } from "./types.ts";

const SUBAGENT_TOOL_NAME_RE = /^(subagent|delegate|spawn_agent)$/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractRunId(data: Record<string, unknown>): string | undefined {
	return asNonEmptyString(data.runId) ?? asNonEmptyString(data.id) ?? asNonEmptyString(data.requestId);
}

/**
 * Tracks active and completed subagents from:
 * 1. `pi-subagents` EventBus lifecycle channels (async runs, foreground tasks, slash runs, attention alerts)
 * 2. Generic Pi `tool_execution_start` / `tool_execution_end` fallback for other subagent extensions
 * 3. Session `UsageEntry` (`kind: "subagent"`) completed totals
 */
export class SubagentTracker {
	private readonly eventRuns = new Map<string, ActiveSubagentRun>();
	private readonly toolRuns = new Map<string, ActiveSubagentRun & { superseded?: boolean }>();
	private readonly unsubscribes: Array<() => void> = [];
	private localCompletedCount = 0;
	private readonly onChange: () => void;

	constructor(onChange: () => void) {
		this.onChange = onChange;
	}

	private markToolRunsSuperseded(): void {
		for (const run of this.toolRuns.values()) {
			run.superseded = true;
		}
	}

	attach(events: EventBus): void {
		this.detach();

		const sub = (channel: string, handler: (data: unknown) => void) => {
			const unsub = events.on(channel, handler);
			if (typeof unsub === "function") this.unsubscribes.push(unsub);
		};

		// pi-subagents async start
		sub("subagent:async-started", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!data || !id) return;

			// Mirror pi-subagents' herdr-status rule: workflow coordinators publish their leaf children separately.
			const isWorkflowCoordinator = data.mode === "workflow";
			const agents: string[] = [];
			if (!isWorkflowCoordinator) {
				if (Array.isArray(data.agents)) {
					for (const a of data.agents) {
						const name = asNonEmptyString(a);
						if (name) agents.push(name);
					}
				} else {
					const single = asNonEmptyString(data.agent);
					if (single) agents.push(single);
				}
			}

			this.markToolRunsSuperseded();
			this.eventRuns.set(id, {
				id,
				agents,
				coordinator: isWorkflowCoordinator,
				taskLabel: asNonEmptyString(data.taskLabel),
				startedAtMs: Date.now(),
				needsAttention: false,
				source: "events",
			});
			this.onChange();
		});

		// pi-subagents completion events
		const handleComplete = (raw: unknown) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const removed = this.eventRuns.delete(id);
			if (removed) {
				this.localCompletedCount += 1;
				this.onChange();
			}
		};
		sub("subagent:async-complete", handleComplete);
		sub("subagent:foreground-complete", handleComplete);
		sub("subagent:process-terminal", handleComplete);

		// pi-subagents foreground task lifecycle
		sub("task:subagent:lifecycle", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			const status = data ? asNonEmptyString(data.status) : undefined;
			if (!data || !id || !status) return;

			if (status === "started") {
				this.markToolRunsSuperseded();
				const agent = asNonEmptyString(data.agent);
				this.eventRuns.set(id, {
					id,
					agents: agent ? [agent] : [],
					taskLabel: asNonEmptyString(data.description),
					startedAtMs: Date.now(),
					needsAttention: false,
					source: "events",
				});
				this.onChange();
			} else if (status === "completed" || status === "failed" || status === "aborted") {
				if (this.eventRuns.delete(id)) {
					if (status === "completed") this.localCompletedCount += 1;
					this.onChange();
				}
			}
		});

		// pi-subagents child status updates
		sub("subagent:child-status", (raw) => {
			const data = asRecord(raw);
			if (!data) return;
			const childId = asNonEmptyString(data.childRunId) ?? asNonEmptyString(data.childId);
			const status = asNonEmptyString(data.status);
			if (!childId || !status) return;

			if (status === "started") {
				if (!this.eventRuns.has(childId)) {
					const agent = asNonEmptyString(data.agent);
					this.eventRuns.set(childId, {
						id: childId,
						agents: agent ? [agent] : [],
						taskLabel: asNonEmptyString(data.label),
						startedAtMs: Date.now(),
						needsAttention: false,
						source: "events",
					});
					this.onChange();
				}
			} else if (status === "stopped") {
				if (this.eventRuns.delete(childId)) {
					this.localCompletedCount += 1;
					this.onChange();
				}
			}
		});

		// pi-subagents attention signal
		sub("subagent:control-event", (raw) => {
			const data = asRecord(raw);
			const ev = data ? asRecord(data.event) : undefined;
			if (!ev || ev.type !== "needs_attention") return;
			const runId = asNonEmptyString(ev.runId);
			if (!runId) return;
			const existing = this.eventRuns.get(runId);
			if (existing && !existing.needsAttention) {
				existing.needsAttention = true;
				this.onChange();
			}
		});

		// pi-subagents /subagent slash commands
		sub("subagent:slash:started", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const agent = data ? asNonEmptyString(data.agent) : undefined;
			this.eventRuns.set(`slash:${id}`, {
				id: `slash:${id}`,
				agents: agent ? [agent] : [],
				startedAtMs: Date.now(),
				needsAttention: false,
				source: "slash",
			});
			this.onChange();
		});

		sub("subagent:slash:response", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			if (this.eventRuns.delete(`slash:${id}`)) {
				this.localCompletedCount += 1;
				this.onChange();
			}
		});
	}

	onToolStart(toolCallId: string, toolName: string, args: unknown): void {
		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;
		const rec = asRecord(args);
		const action = asNonEmptyString(rec?.action);
		// Ignore status/management queries that aren't launching work
		if (action && !["run", "spawn", "resume", "chain", "parallel", "workflow"].includes(action)) {
			return;
		}
		const agents: string[] = [];
		const single = asNonEmptyString(rec?.agent);
		if (single) agents.push(single);
		if (Array.isArray(rec?.tasks)) {
			for (const task of rec.tasks) {
				const a = asNonEmptyString(asRecord(task)?.agent);
				if (a) agents.push(a);
			}
		}

		this.toolRuns.set(toolCallId, {
			id: toolCallId,
			agents,
			startedAtMs: Date.now(),
			needsAttention: false,
			source: "tool",
		});
		this.onChange();
	}

	onToolEnd(toolCallId: string, isError: boolean): void {
		const existing = this.toolRuns.get(toolCallId);
		if (!existing) return;
		this.toolRuns.delete(toolCallId);
		if (!isError && !existing.superseded && this.eventRuns.size === 0) {
			this.localCompletedCount += 1;
		}
		this.onChange();
	}

	/** Clear attention flags when the parent agent starts handling them. */
	clearAttention(): void {
		let changed = false;
		for (const run of this.eventRuns.values()) {
			if (run.needsAttention) {
				run.needsAttention = false;
				changed = true;
			}
		}
		if (changed) this.onChange();
	}

	reset(): void {
		this.eventRuns.clear();
		this.toolRuns.clear();
		this.localCompletedCount = 0;
	}

	detach(): void {
		for (const unsub of this.unsubscribes) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.unsubscribes.length = 0;
	}

	hasActiveRuns(): boolean {
		return this.eventRuns.size > 0 || this.toolRuns.size > 0;
	}

	getSnapshot(sessionCompletedRuns: number, sessionSubagentCost: number): SubagentSnapshot {
		// Prefer EventBus runs when present to avoid double-counting foreground tool wrappers.
		const sourceRuns = this.eventRuns.size > 0 ? this.eventRuns.values() : this.toolRuns.values();

		let activeCount = 0;
		let attentionCount = 0;
		let oldestStartedAtMs: number | undefined;
		const names: string[] = [];
		const seenNames = new Set<string>();

		for (const run of sourceRuns) {
			const count = run.coordinator && run.agents.length === 0 ? 0 : Math.max(1, run.agents.length);
			activeCount += count;
			if (run.needsAttention) attentionCount += 1;
			if (count > 0 && (oldestStartedAtMs === undefined || run.startedAtMs < oldestStartedAtMs)) {
				oldestStartedAtMs = run.startedAtMs;
			}
			for (const name of run.agents) {
				if (!seenNames.has(name)) {
					seenNames.add(name);
					names.push(name);
				}
			}
		}

		return {
			activeCount,
			activeNames: names,
			attentionCount,
			...(oldestStartedAtMs !== undefined ? { oldestStartedAtMs } : {}),
			completedCount: Math.max(sessionCompletedRuns, this.localCompletedCount),
			completedCost: sessionSubagentCost,
		};
	}
}
