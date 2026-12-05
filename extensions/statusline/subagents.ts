import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { SubagentSnapshot, SubagentTaskItem, SubagentTaskState } from "./types.ts";

const SUBAGENT_TOOL_NAME_RE = /^(subagent|delegate|spawn_agent)$/i;
const REDACTED_TEXT_RE = /^(\[redacted\]|prompt_redacted|\.{3})$/i;
const RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
const RPC_READY_EVENT = "subagents:rpc:v1:ready";
const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
const RPC_DEBOUNCE_MS = 250;
const RPC_TIMEOUT_MS = 1_500;

interface ToolPromptSpec {
	agent?: string;
	label?: string;
	task?: string;
	stepIndex?: number;
	stepTotal?: number;
}

interface TrackedTask extends SubagentTaskItem {
	runId?: string;
	toolCallId?: string;
	asyncDir?: string;
	coordinator?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cleanSingleLine(value: unknown, maxLen = 140): string | undefined {
	const raw = asNonEmptyString(value);
	if (!raw) return undefined;
	const firstLine = raw.split(/\r?\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
	if (!firstLine || REDACTED_TEXT_RE.test(firstLine)) return undefined;
	return firstLine.length > maxLen ? `${firstLine.slice(0, maxLen - 3)}...` : firstLine;
}

function compactToolArgs(toolName: string | undefined, rawArgs: unknown): string | undefined {
	const cleaned = cleanSingleLine(rawArgs, 80);
	if (!cleaned) return undefined;
	const lowerTool = toolName?.toLowerCase() ?? "";
	if (lowerTool === "read" || lowerTool === "write" || lowerTool === "edit") {
		// Show concise trailing path segments (e.g. `src/auth.ts`)
		const parts = cleaned.replace(/^["']|["']$/g, "").split("/").filter(Boolean);
		if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
		return basename(cleaned) || cleaned;
	}
	return cleaned.length > 42 ? `${cleaned.slice(0, 39)}...` : cleaned;
}

function extractRunId(data: Record<string, unknown>): string | undefined {
	return (
		asNonEmptyString(data.runId) ??
		asNonEmptyString(data.asyncId) ??
		asNonEmptyString(data.id) ??
		asNonEmptyString(data.requestId)
	);
}

function normalizeTaskState(raw: unknown): SubagentTaskState {
	const val = asNonEmptyString(raw)?.toLowerCase();
	switch (val) {
		case "running":
			return "running";
		case "pending":
		case "queued":
			return "queued";
		case "paused":
			return "paused";
		case "attention":
		case "needs_attention":
			return "attention";
		case "complete":
		case "completed":
			return "completed";
		case "failed":
		case "rejected":
		case "error":
			return "failed";
		case "stopped":
		case "aborted":
		case "cancelled":
			return "stopped";
		default:
			return "running";
	}
}

export function isActiveSubagentState(state: SubagentTaskState): boolean {
	return state === "running" || state === "queued" || state === "attention" || state === "paused";
}

function stateSortRank(item: SubagentTaskItem): number {
	switch (item.state) {
		case "attention":
			return 0;
		case "paused":
			return 1;
		case "running":
			return item.progressText || item.currentTool ? 2 : 3;
		case "queued":
			return 4;
		case "failed":
			return 5;
		case "stopped":
			return 6;
		case "completed":
			return 7;
	}
}

function extractToolSpecs(args: Record<string, unknown>): ToolPromptSpec[] {
	const specs: ToolPromptSpec[] = [];
	if (Array.isArray(args.tasks) && args.tasks.length > 0) {
		for (let i = 0; i < args.tasks.length; i++) {
			const t = asRecord(args.tasks[i]);
			if (!t) continue;
			specs.push({
				agent: asNonEmptyString(t.agent),
				label: cleanSingleLine(t.label, 40),
				task: cleanSingleLine(t.task ?? t.description ?? t.goal, 120),
			});
		}
		return specs;
	}

	if (Array.isArray(args.chain) && args.chain.length > 0) {
		const first = asRecord(args.chain[0]);
		if (first) {
			specs.push({
				agent: asNonEmptyString(first.agent),
				label: cleanSingleLine(first.label, 40),
				task: cleanSingleLine(first.task ?? first.description ?? first.goal, 120),
				stepIndex: 1,
				stepTotal: args.chain.length,
			});
		}
		return specs;
	}

	const agent = asNonEmptyString(args.agent) ?? asNonEmptyString(args.workflow);
	const task = cleanSingleLine(args.task ?? args.description ?? args.goal ?? args.prompt, 120);
	const label = cleanSingleLine(args.label, 40);
	if (agent || task || label) {
		specs.push({ agent, label, task });
	}
	return specs;
}

/**
 * Tracks active and recently completed subagents with rich naming, task objectives,
 * live tool activity, supervisor progress updates, workflow steps, and attention alerts.
 *
 * Zero subprocesses & zero timer polling:
 * 1. Foreground: Pi `tool_execution_start` / `tool_execution_update` / `tool_execution_end` + `task:subagent:lifecycle`
 * 2. Background & workflows: `pi-subagents` EventBus (`subagent:async-started`, `subagent:child-status`,
 *    `subagent:jobs-changed`, `subagent:control-event`, completion channels), `<asyncDir>/status.json`,
 *    and coalesced in-process RPC `subagents:rpc:v1:request` (`status`).
 */
export class SubagentTracker {
	private readonly tasks = new Map<string, TrackedTask>();
	private readonly asyncDirs = new Map<string, string>();
	private readonly toolPrompts = new Map<string, ToolPromptSpec[]>();
	private readonly toolToRunId = new Map<string, string>();
	private readonly asyncToolCallIds = new Set<string>();
	private readonly unsubscribes: Array<() => void> = [];

	private events: EventBus | undefined;
	private rpcDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	private rpcInFlight = false;
	private rpcResyncNeeded = false;

	private readonly onChange: () => void;
	private readonly getRetainMs: () => number;

	constructor(onChange: () => void, getRetainMs: () => number = () => 30_000) {
		this.onChange = onChange;
		this.getRetainMs = getRetainMs;
	}

	attach(events: EventBus): void {
		this.detach();
		this.events = events;

		const sub = (channel: string, handler: (data: unknown) => void) => {
			const unsub = events.on(channel, handler);
			if (typeof unsub === "function") this.unsubscribes.push(unsub);
		};

		// Trigger initial RPC snapshot once pi-subagents RPC bridge signals ready
		sub(RPC_READY_EVENT, () => {
			this.scheduleRpcSync(50);
		});

		// Background async run launched
		sub("subagent:async-started", (raw) => {
			const data = asRecord(raw);
			const runId = data ? extractRunId(data) : undefined;
			if (!data || !runId) return;

			const now = Date.now();
			const asyncDir = asNonEmptyString(data.asyncDir);
			if (asyncDir) this.asyncDirs.set(runId, asyncDir);

			const toolCallId = asNonEmptyString(data.toolCallId);
			let inheritedSpecs: ToolPromptSpec[] | undefined;
			if (toolCallId) {
				this.asyncToolCallIds.add(toolCallId);
				inheritedSpecs = this.toolPrompts.get(toolCallId);
				this.removeToolPlaceholders(toolCallId);
			} else {
				const targetAgent =
					asNonEmptyString(data.agent) ??
					(Array.isArray(data.agents) ? asNonEmptyString(data.agents[0]) : undefined);
				for (const [tcId, specs] of this.toolPrompts) {
					if (!targetAgent || specs.some((s) => s.agent === targetAgent)) {
						inheritedSpecs = specs;
						this.asyncToolCallIds.add(tcId);
						this.removeToolPlaceholders(tcId);
						break;
					}
				}
			}

			const isWorkflowCoordinator = data.mode === "workflow";
			const startedAtMs = asFiniteNumber(data.startedAt) ?? now;

			// Try reading <asyncDir>/status.json immediately for step labels, descriptions, and tools
			const ingestedFromDisk = asyncDir ? this.ingestStatusFile(runId, asyncDir, inheritedSpecs, now) : false;

			if (!ingestedFromDisk) {
				if (isWorkflowCoordinator) {
					this.upsertTask(runId, {
						id: runId,
						runId,
						toolCallId,
						asyncDir,
						coordinator: true,
						agent: "workflow",
						label: cleanSingleLine(data.label, 40),
						task: cleanSingleLine(data.taskLabel ?? data.description ?? inheritedSpecs?.[0]?.task, 120),
						state: "running",
						startedAtMs,
						source: "events",
					});
				} else {
					const rawAgents = Array.isArray(data.agents)
						? data.agents.map((a) => asNonEmptyString(a)).filter((a): a is string => Boolean(a))
						: [];
					const agentList =
						rawAgents.length > 0
							? rawAgents
							: [asNonEmptyString(data.agent) ?? inheritedSpecs?.[0]?.agent ?? "subagent"];
					const fallbackDesc = cleanSingleLine(data.taskLabel ?? data.description, 120);

					for (let i = 0; i < agentList.length; i++) {
						const spec = inheritedSpecs?.[i] ?? inheritedSpecs?.[0];
						const itemId = agentList.length > 1 ? `${runId}:step:${i}` : runId;
						const agentName = agentList[i]!;
						// Avoid setting `task` to the bare agent name when pi-subagents falls back description -> agent name
						const resolvedTask =
							spec?.task ?? (fallbackDesc && fallbackDesc.toLowerCase() !== agentName.toLowerCase() ? fallbackDesc : undefined);
						this.upsertTask(itemId, {
							id: itemId,
							runId,
							toolCallId,
							asyncDir,
							agent: agentName,
							label: spec?.label ?? cleanSingleLine(data.label, 40),
							task: resolvedTask,
							stepIndex: spec?.stepIndex,
							stepTotal: spec?.stepTotal,
							state: "running",
							startedAtMs,
							source: "events",
						});
					}
				}
			}

			this.scheduleRpcSync(RPC_DEBOUNCE_MS);
			this.onChange();
		});

		// Dynamic workflow child lifecycle announcements
		sub("subagent:child-status", (raw) => {
			const data = asRecord(raw);
			if (!data) return;
			const runId = asNonEmptyString(data.runId);
			const childId = asNonEmptyString(data.childRunId) ?? asNonEmptyString(data.childId) ?? asNonEmptyString(data.workflowKey);
			const status = asNonEmptyString(data.status);
			if (!childId || !status) return;

			const now = Date.now();
			const asyncDir = asNonEmptyString(data.asyncDir);
			if (asyncDir && runId) this.asyncDirs.set(runId, asyncDir);
			if (asyncDir) this.asyncDirs.set(childId, asyncDir);

			if (status === "started") {
				const stepIndex = asFiniteNumber(data.stepIndex);
				const existing = this.tasks.get(childId);
				this.upsertTask(childId, {
					...(existing ?? {}),
					id: childId,
					runId: runId ?? existing?.runId,
					asyncDir: asyncDir ?? existing?.asyncDir,
					agent: asNonEmptyString(data.agent) ?? existing?.agent ?? "subagent",
					label: cleanSingleLine(data.label, 40) ?? existing?.label,
					phase: cleanSingleLine(data.phase, 28) ?? existing?.phase,
					stepIndex: stepIndex !== undefined ? stepIndex + 1 : existing?.stepIndex,
					state: "running",
					startedAtMs: existing?.startedAtMs ?? asFiniteNumber(data.ts) ?? now,
					source: "events",
				});
				if (asyncDir) this.ingestStatusFile(runId ?? childId, asyncDir, undefined, now);
				this.scheduleRpcSync(RPC_DEBOUNCE_MS);
				this.onChange();
			} else if (status === "stopped") {
				const reason = cleanSingleLine(data.reason, 48);
				const terminalState: SubagentTaskState = reason && /fail|error/i.test(reason) ? "failed" : "completed";
				if (this.finalizeTask(childId, terminalState, reason && terminalState === "failed" ? reason : undefined, now)) {
					this.onChange();
				}
			}
		});

		// Zero-polling change hint from pi-subagents whenever tools, steps, progress, or completions change
		sub("subagent:jobs-changed", () => {
			const now = Date.now();
			let changed = false;
			for (const [runId, asyncDir] of this.asyncDirs) {
				if (this.ingestStatusFile(runId, asyncDir, undefined, now)) {
					changed = true;
				}
			}
			this.scheduleRpcSync(RPC_DEBOUNCE_MS);
			if (changed) this.onChange();
		});

		// Run completion events
		const handleComplete = (raw: unknown) => {
			const data = asRecord(raw);
			const runId = data ? extractRunId(data) : undefined;
			if (!runId) return;

			const now = Date.now();
			const rawState = asNonEmptyString(data?.state)?.toLowerCase();
			const ok = data?.success;
			let terminal: SubagentTaskState = "completed";
			if (ok === false || rawState === "failed" || rawState === "rejected") terminal = "failed";
			else if (rawState === "stopped" || rawState === "aborted") terminal = "stopped";
			const note = terminal === "failed" ? cleanSingleLine(data?.error ?? data?.reason, 48) : undefined;

			// Refresh status.json one final time before transitioning to preserve final task/label metadata
			const asyncDir = this.asyncDirs.get(runId);
			if (asyncDir) this.ingestStatusFile(runId, asyncDir, undefined, now);

			if (this.finalizeByRunId(runId, terminal, note, now)) {
				this.asyncDirs.delete(runId);
				this.onChange();
			}
		};
		sub("subagent:async-complete", handleComplete);
		sub("subagent:foreground-complete", handleComplete);
		sub("subagent:process-terminal", handleComplete);

		// Foreground lifecycle fallback
		sub("task:subagent:lifecycle", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			const status = data ? asNonEmptyString(data.status) : undefined;
			if (!data || !id || !status) return;

			const now = Date.now();
			const agent = asNonEmptyString(data.agent) ?? "subagent";
			const rawDesc = cleanSingleLine(data.description, 120);
			const desc = rawDesc && rawDesc.toLowerCase() !== agent.toLowerCase() ? rawDesc : undefined;

			if (status === "started") {
				// Avoid duplicating a foreground item already created via onToolStart
				const matchedKey = this.findMatchingToolTaskKey(agent, id);
				if (matchedKey) {
					const existing = this.tasks.get(matchedKey)!;
					existing.runId = id;
					if (!existing.task && desc) existing.task = desc;
					this.onChange();
					return;
				}
				this.upsertTask(id, {
					id,
					runId: id,
					agent,
					task: desc,
					state: "running",
					startedAtMs: now,
					source: "events",
				});
				this.onChange();
			} else if (status === "completed" || status === "failed" || status === "aborted") {
				const terminal: SubagentTaskState =
					status === "failed" ? "failed" : status === "aborted" ? "stopped" : "completed";
				if (this.finalizeByRunId(id, terminal, undefined, now)) {
					this.onChange();
				}
			}
		});

		// Attention / intervention alerts (long-running bash, waiting for guidance, etc.)
		const handleControl = (raw: unknown) => {
			const data = asRecord(raw);
			const ev = asRecord(data?.event) ?? data;
			if (!ev) return;
			const evType = asNonEmptyString(ev.type)?.toLowerCase();
			if (evType && !evType.includes("attention") && !evType.includes("question") && !evType.includes("wait")) {
				return;
			}
			const runId = asNonEmptyString(ev.runId) ?? asNonEmptyString(data?.runId);
			const childId = asNonEmptyString(ev.childId) ?? asNonEmptyString(ev.childRunId);
			const tool = asNonEmptyString(ev.currentTool);
			const note =
				cleanSingleLine(ev.reason ?? ev.summary ?? ev.message, 48) ??
				(tool ? `${tool} waiting` : "needs attention");

			let changed = false;
			if (childId && this.tasks.has(childId)) {
				const t = this.tasks.get(childId)!;
				if (isActiveSubagentState(t.state)) {
					t.state = "attention";
					t.statusNote = note;
					if (tool) t.currentTool = tool;
					changed = true;
				}
			} else if (runId) {
				for (const t of this.tasks.values()) {
					if ((t.id === runId || t.runId === runId) && !t.coordinator && isActiveSubagentState(t.state)) {
						t.state = "attention";
						t.statusNote = note;
						if (tool) t.currentTool = tool;
						changed = true;
					}
				}
			}
			if (changed) this.onChange();
		};
		sub("subagent:control-event", handleControl);
		sub("subagent:control-intercom", handleControl);

		// /subagent slash commands
		sub("subagent:slash:started", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			this.upsertTask(`slash:${id}`, {
				id: `slash:${id}`,
				runId: `slash:${id}`,
				agent: asNonEmptyString(data?.agent) ?? "subagent",
				task: cleanSingleLine(data?.task ?? data?.description, 120),
				state: "running",
				startedAtMs: Date.now(),
				source: "slash",
			});
			this.onChange();
		});

		sub("subagent:slash:update", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const task = this.tasks.get(`slash:${id}`);
			if (!task) return;
			const tool = asNonEmptyString(data?.currentTool);
			const progress = cleanSingleLine(data?.progressText, 96);
			if (tool) task.currentTool = tool;
			if (progress) {
				task.progressText = progress;
				task.progressUpdatedAtMs = Date.now();
			}
			this.onChange();
		});

		const handleSlashEnd = (raw: unknown) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const terminal: SubagentTaskState = data?.isError === true || data?.success === false ? "failed" : "completed";
			if (this.finalizeTask(`slash:${id}`, terminal, undefined, Date.now())) {
				this.onChange();
			}
		};
		sub("subagent:slash:response", handleSlashEnd);
		sub("subagent:slash:cancel", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			if (this.finalizeTask(`slash:${id}`, "stopped", undefined, Date.now())) {
				this.onChange();
			}
		});

		// One-shot initial status query so already-running background work appears immediately on session reload
		this.scheduleRpcSync(100);
	}

	onToolStart(toolCallId: string, toolName: string, args: unknown): void {
		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;
		const rec = asRecord(args);
		const action = asNonEmptyString(rec?.action);
		// Ignore status/management queries that aren't launching work
		if (action && !["run", "spawn", "resume", "chain", "parallel", "workflow"].includes(action)) {
			return;
		}
		const specs = rec ? extractToolSpecs(rec) : [];
		if (specs.length > 0) this.toolPrompts.set(toolCallId, specs);

		const now = Date.now();
		if (specs.length === 0) {
			this.upsertTask(`${toolCallId}:0`, {
				id: `${toolCallId}:0`,
				toolCallId,
				agent: "subagent",
				state: "running",
				startedAtMs: now,
				source: "tool",
			});
		} else {
			for (let i = 0; i < specs.length; i++) {
				const spec = specs[i]!;
				this.upsertTask(`${toolCallId}:${i}`, {
					id: `${toolCallId}:${i}`,
					toolCallId,
					agent: spec.agent ?? "subagent",
					label: spec.label,
					task: spec.task,
					stepIndex: spec.stepIndex,
					stepTotal: spec.stepTotal,
					state: "running",
					startedAtMs: now,
					source: "tool",
				});
			}
		}
		this.onChange();
	}

	onToolUpdate(toolCallId: string, toolName: string, _args: unknown, partialResult: unknown): void {
		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;
		const res = asRecord(partialResult);
		const details = asRecord(res?.details);
		if (!details) return;

		const runId = asNonEmptyString(details.runId);
		if (runId) this.toolToRunId.set(toolCallId, runId);

		const progressList = Array.isArray(details.progress) ? details.progress : [];
		if (progressList.length === 0) return;

		const now = Date.now();
		const isChain = details.mode === "chain";
		const stepTotal = isChain && progressList.length > 1 ? progressList.length : undefined;
		let changed = false;

		for (let i = 0; i < progressList.length; i++) {
			const p = asRecord(progressList[i]);
			if (!p) continue;
			const idx = asFiniteNumber(p.index) ?? i;
			const itemId = `${toolCallId}:${idx}`;
			const rawStatus = asNonEmptyString(p.status);
			// Detached foreground child hands off lifecycle to async events
			if (rawStatus === "detached") {
				this.asyncToolCallIds.add(toolCallId);
				continue;
			}
			const existing = this.tasks.get(itemId);
			const state = normalizeTaskState(rawStatus);
			const tool = asNonEmptyString(p.currentTool);
			const toolArgs = compactToolArgs(tool, p.currentToolArgs ?? p.currentPath);
			const progressText = cleanSingleLine(p.progressText, 96);
			const label = cleanSingleLine(p.sessionName ?? p.label, 40);
			const task = cleanSingleLine(p.task, 120);

			if (!isActiveSubagentState(state)) {
				if (existing && isActiveSubagentState(existing.state)) {
					this.finalizeTask(itemId, state, undefined, now);
					changed = true;
				}
				continue;
			}

			this.upsertTask(itemId, {
				...(existing ?? {}),
				id: itemId,
				toolCallId,
				runId: runId ?? existing?.runId,
				agent: asNonEmptyString(p.agent) ?? existing?.agent ?? "subagent",
				label: label ?? existing?.label,
				task: task ?? existing?.task,
				stepIndex: stepTotal ? idx + 1 : existing?.stepIndex,
				stepTotal: stepTotal ?? existing?.stepTotal,
				progressText: progressText ?? existing?.progressText,
				progressUpdatedAtMs: asFiniteNumber(p.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: tool,
				currentToolArgs: tool ? toolArgs : undefined,
				currentToolStartedAtMs: tool ? (asFiniteNumber(p.currentToolStartedAt) ?? existing?.currentToolStartedAtMs) : undefined,
				state: existing?.state === "attention" ? "attention" : state,
				startedAtMs: existing?.startedAtMs ?? now,
				source: "tool",
			});
			changed = true;
		}

		if (changed) this.onChange();
	}

	onToolEnd(toolCallId: string, toolName: string, result: unknown, isError: boolean): void {
		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;

		const res = asRecord(result);
		const details = asRecord(res?.details);
		const isAsyncLaunch =
			this.asyncToolCallIds.has(toolCallId) ||
			Boolean(asNonEmptyString(details?.asyncId)) ||
			Boolean(asNonEmptyString(details?.asyncDir));

		this.toolPrompts.delete(toolCallId);
		const linkedRunId = this.toolToRunId.get(toolCallId);
		this.toolToRunId.delete(toolCallId);

		if (isAsyncLaunch) {
			// Background job is now tracked via async events / RPC; drop tool placeholders only.
			this.asyncToolCallIds.delete(toolCallId);
			if (this.removeToolPlaceholders(toolCallId)) this.onChange();
			return;
		}

		const now = Date.now();
		const terminal: SubagentTaskState = isError ? "failed" : "completed";
		let changed = false;

		for (const [key, item] of this.tasks) {
			if (
				(item.toolCallId === toolCallId || (linkedRunId && item.runId === linkedRunId)) &&
				isActiveSubagentState(item.state)
			) {
				if (this.finalizeTask(key, terminal, undefined, now)) changed = true;
			}
		}

		if (changed) this.onChange();
	}

	/** Clear attention flags once the parent agent starts responding to them. */
	clearAttention(): void {
		let changed = false;
		for (const item of this.tasks.values()) {
			if (item.state === "attention") {
				item.state = "running";
				item.statusNote = undefined;
				changed = true;
			}
		}
		if (changed) this.onChange();
	}

	/** Prune expired completed/failed items; returns true if anything was removed. */
	pruneExpired(nowMs = Date.now()): boolean {
		let removed = false;
		for (const [key, item] of this.tasks) {
			if (item.expiresAtMs !== undefined && item.expiresAtMs <= nowMs) {
				this.tasks.delete(key);
				removed = true;
			}
		}
		return removed;
	}

	reset(): void {
		this.tasks.clear();
		this.asyncDirs.clear();
		this.toolPrompts.clear();
		this.toolToRunId.clear();
		this.asyncToolCallIds.clear();
		if (this.rpcDebounceTimer) {
			clearTimeout(this.rpcDebounceTimer);
			this.rpcDebounceTimer = undefined;
		}
		this.rpcInFlight = false;
		this.rpcResyncNeeded = false;
	}

	detach(): void {
		if (this.rpcDebounceTimer) {
			clearTimeout(this.rpcDebounceTimer);
			this.rpcDebounceTimer = undefined;
		}
		for (const unsub of this.unsubscribes) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.unsubscribes.length = 0;
		this.events = undefined;
	}

	hasActiveRuns(): boolean {
		for (const item of this.tasks.values()) {
			if (!item.coordinator && isActiveSubagentState(item.state)) return true;
		}
		return false;
	}

	getSnapshot(nowMs = Date.now()): SubagentSnapshot {
		this.pruneExpired(nowMs);

		const visible: SubagentTaskItem[] = [];
		let activeCount = 0;
		let attentionCount = 0;
		let nextExpiryAtMs: number | undefined;

		for (const item of this.tasks.values()) {
			if (item.coordinator) continue;
			if (isActiveSubagentState(item.state)) {
				activeCount += 1;
				if (item.state === "attention") attentionCount += 1;
			} else if (item.expiresAtMs !== undefined) {
				if (nextExpiryAtMs === undefined || item.expiresAtMs < nextExpiryAtMs) {
					nextExpiryAtMs = item.expiresAtMs;
				}
			}
			visible.push({
				id: item.id,
				agent: item.agent,
				...(item.label ? { label: item.label } : {}),
				...(item.phase ? { phase: item.phase } : {}),
				...(item.stepIndex !== undefined ? { stepIndex: item.stepIndex } : {}),
				...(item.stepTotal !== undefined ? { stepTotal: item.stepTotal } : {}),
				...(item.task ? { task: item.task } : {}),
				...(item.progressText ? { progressText: item.progressText } : {}),
				...(item.progressUpdatedAtMs !== undefined ? { progressUpdatedAtMs: item.progressUpdatedAtMs } : {}),
				...(item.currentTool ? { currentTool: item.currentTool } : {}),
				...(item.currentToolArgs ? { currentToolArgs: item.currentToolArgs } : {}),
				...(item.currentToolStartedAtMs !== undefined ? { currentToolStartedAtMs: item.currentToolStartedAtMs } : {}),
				state: item.state,
				...(item.statusNote ? { statusNote: item.statusNote } : {}),
				startedAtMs: item.startedAtMs,
				...(item.endedAtMs !== undefined ? { endedAtMs: item.endedAtMs } : {}),
				...(item.expiresAtMs !== undefined ? { expiresAtMs: item.expiresAtMs } : {}),
				source: item.source,
			});
		}

		visible.sort((a, b) => {
			const rankDiff = stateSortRank(a) - stateSortRank(b);
			if (rankDiff !== 0) return rankDiff;
			// Recently finished: newest completion first; active: earliest start first for visual stability
			if (!isActiveSubagentState(a.state) && !isActiveSubagentState(b.state)) {
				return (b.endedAtMs ?? 0) - (a.endedAtMs ?? 0) || a.id.localeCompare(b.id);
			}
			return a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id);
		});

		return {
			activeCount,
			attentionCount,
			items: visible,
			...(nextExpiryAtMs !== undefined ? { nextExpiryAtMs } : {}),
		};
	}

	// -------------------------------------------------------------------------
	// Internal Reconciliation Helpers
	// -------------------------------------------------------------------------

	private upsertTask(id: string, task: TrackedTask): void {
		this.tasks.set(id, task);
	}

	private removeToolPlaceholders(toolCallId: string): boolean {
		let removed = false;
		for (const [key, item] of this.tasks) {
			if (item.toolCallId === toolCallId && item.source === "tool") {
				this.tasks.delete(key);
				removed = true;
			}
		}
		return removed;
	}

	private findMatchingToolTaskKey(agent: string, runId: string): string | undefined {
		for (const [key, item] of this.tasks) {
			if (item.source === "tool" && isActiveSubagentState(item.state)) {
				if (item.runId === runId || item.agent === agent) return key;
			}
		}
		return undefined;
	}

	private finalizeTask(id: string, terminal: SubagentTaskState, note: string | undefined, nowMs: number): boolean {
		const item = this.tasks.get(id);
		if (!item) return false;
		if (item.coordinator) {
			this.tasks.delete(id);
			return true;
		}
		const retainMs = Math.max(0, this.getRetainMs());
		if (retainMs <= 0) {
			this.tasks.delete(id);
			return true;
		}
		item.state = terminal;
		item.currentTool = undefined;
		item.currentToolArgs = undefined;
		item.currentToolStartedAtMs = undefined;
		if (note) item.statusNote = note;
		item.endedAtMs = item.endedAtMs ?? nowMs;
		item.expiresAtMs = item.endedAtMs + retainMs;
		return true;
	}

	private finalizeByRunId(runId: string, terminal: SubagentTaskState, note: string | undefined, nowMs: number): boolean {
		let changed = false;
		for (const [key, item] of [...this.tasks.entries()]) {
			if (item.id === runId || item.runId === runId) {
				if (isActiveSubagentState(item.state) || item.coordinator) {
					if (this.finalizeTask(key, terminal, note, nowMs)) changed = true;
				}
			}
		}
		return changed;
	}

	/** Read `<asyncDir>/status.json` for rich unredacted step descriptions, labels, tools, and progressText. */
	private ingestStatusFile(
		runId: string,
		asyncDir: string,
		inheritedSpecs: readonly ToolPromptSpec[] | undefined,
		nowMs: number,
	): boolean {
		const statusPath = join(asyncDir, "status.json");
		if (!existsSync(statusPath)) return false;

		let raw: Record<string, unknown>;
		try {
			raw = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
		} catch {
			return false;
		}

		const steps = Array.isArray(raw.steps) ? raw.steps : [];
		if (steps.length === 0) return false;

		const isChain = raw.mode === "chain";
		const stepTotal = isChain && steps.length > 1 ? steps.length : asFiniteNumber(raw.chainStepCount);
		let changed = false;

		for (let i = 0; i < steps.length; i++) {
			const step = asRecord(steps[i]);
			if (!step) continue;

			const childKey =
				asNonEmptyString(step.runId) ??
				asNonEmptyString(step.childId) ??
				asNonEmptyString(step.workflowKey) ??
				(steps.length === 1 ? runId : `${runId}:step:${i}`);

			const state = normalizeTaskState(step.status);
			const existing = this.tasks.get(childKey);
			const spec = inheritedSpecs?.[i] ?? inheritedSpecs?.[0];

			// Skip queued future chain steps that haven't started yet to keep the list focused on active work
			if (isChain && state === "queued" && i > (asFiniteNumber(raw.currentStep) ?? 0)) {
				continue;
			}

			const agent = asNonEmptyString(step.agent) ?? existing?.agent ?? spec?.agent ?? "subagent";
			const label = cleanSingleLine(step.label ?? step.sessionName, 40) ?? existing?.label ?? spec?.label;
			const phase = cleanSingleLine(step.phase, 28) ?? existing?.phase;
			const rawDesc = cleanSingleLine(step.description, 120);
			const task =
				(rawDesc && rawDesc.toLowerCase() !== agent.toLowerCase() ? rawDesc : undefined) ??
				existing?.task ??
				spec?.task;
			const tool = asNonEmptyString(step.currentTool);
			const toolArgs = compactToolArgs(tool, step.currentToolArgs ?? step.currentPath);
			const progressText = cleanSingleLine(step.progressText, 96) ?? existing?.progressText;
			const startedAtMs = asFiniteNumber(step.startedAt) ?? existing?.startedAtMs ?? asFiniteNumber(raw.startedAt) ?? nowMs;

			if (!isActiveSubagentState(state)) {
				const endedAtMs = asFiniteNumber(step.endedAt) ?? existing?.endedAtMs ?? nowMs;
				const retainMs = Math.max(0, this.getRetainMs());
				if (retainMs > 0 && endedAtMs + retainMs > nowMs) {
					this.upsertTask(childKey, {
						...(existing ?? {}),
						id: childKey,
						runId,
						asyncDir,
						agent,
						label,
						phase,
						stepIndex: stepTotal && stepTotal > 1 ? i + 1 : existing?.stepIndex,
						stepTotal: stepTotal && stepTotal > 1 ? stepTotal : existing?.stepTotal,
						task,
						progressText,
						state,
						startedAtMs,
						endedAtMs,
						expiresAtMs: endedAtMs + retainMs,
						source: "status_file",
					});
					changed = true;
				} else if (existing) {
					this.tasks.delete(childKey);
					changed = true;
				}
				continue;
			}

			this.upsertTask(childKey, {
				...(existing ?? {}),
				id: childKey,
				runId,
				asyncDir,
				agent,
				label,
				phase,
				stepIndex: stepTotal && stepTotal > 1 ? i + 1 : existing?.stepIndex,
				stepTotal: stepTotal && stepTotal > 1 ? stepTotal : existing?.stepTotal,
				task,
				progressText,
				progressUpdatedAtMs: asFiniteNumber(step.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: tool,
				currentToolArgs: tool ? toolArgs : undefined,
				currentToolStartedAtMs: tool ? (asFiniteNumber(step.currentToolStartedAt) ?? existing?.currentToolStartedAtMs) : undefined,
				state: existing?.state === "attention" ? "attention" : state,
				statusNote: existing?.statusNote,
				startedAtMs,
				source: "status_file",
			});
			changed = true;
		}

		// Drop placeholder parent coordinator if we now have concrete step children
		if (steps.length > 1 && this.tasks.get(runId)?.coordinator) {
			this.tasks.delete(runId);
		}
		return changed;
	}

	/** Coalesced in-process RPC `status` fetch (no polling timer; follows pi-subagents host guidance). */
	private scheduleRpcSync(delayMs: number): void {
		if (!this.events) return;
		if (this.rpcInFlight) {
			this.rpcResyncNeeded = true;
			return;
		}
		if (this.rpcDebounceTimer) clearTimeout(this.rpcDebounceTimer);
		this.rpcDebounceTimer = setTimeout(() => {
			this.rpcDebounceTimer = undefined;
			this.requestRpcStatus();
		}, delayMs);
		this.rpcDebounceTimer.unref?.();
	}

	private requestRpcStatus(): void {
		const events = this.events;
		if (!events || this.rpcInFlight) return;
		this.rpcInFlight = true;

		const requestId = `sl-${randomUUID()}`;
		const replyChannel = `${RPC_REPLY_PREFIX}${requestId}`;
		let settled = false;
		let unsub: (() => void) | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;

		const finish = () => {
			if (settled) return;
			settled = true;
			if (timeout) clearTimeout(timeout);
			try {
				unsub?.();
			} catch {
				// ignore
			}
			this.rpcInFlight = false;
			if (this.rpcResyncNeeded && this.events) {
				this.rpcResyncNeeded = false;
				this.scheduleRpcSync(RPC_DEBOUNCE_MS);
			}
		};

		const maybeUnsub = events.on(replyChannel, (raw) => {
			const reply = asRecord(raw);
			if (reply?.success === true) {
				const data = asRecord(reply.data);
				if (data && this.ingestRpcStatus(data, Date.now())) {
					this.onChange();
				}
			}
			finish();
		});
		if (typeof maybeUnsub === "function") unsub = maybeUnsub;

		timeout = setTimeout(finish, RPC_TIMEOUT_MS);
		timeout.unref?.();

		try {
			events.emit(RPC_REQUEST_EVENT, {
				version: 1,
				requestId,
				method: "status",
				params: {},
				source: { extension: "statusline" },
			});
		} catch {
			finish();
		}
	}

	private ingestRpcStatus(data: Record<string, unknown>, nowMs: number): boolean {
		const snapshot = asRecord(data.asyncSnapshot);
		const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
		let changed = false;

		const walkNode = (nodeRaw: unknown, parentRunId?: string): void => {
			const node = asRecord(nodeRaw);
			if (!node) return;
			const id = asNonEmptyString(node.id);
			if (!id) return;

			const kind = asNonEmptyString(node.kind);
			const children = Array.isArray(node.children) ? node.children : [];
			const runId = parentRunId ?? id;

			// Recurse into child step/nested nodes; skip container workflow shells that have children
			if (children.length > 0 && (kind === "workflow" || kind === "subagent")) {
				for (const child of children) walkNode(child, runId);
				if (this.tasks.get(id)?.coordinator) this.tasks.delete(id);
				return;
			}
			if (kind === "workflow") return;

			const state = normalizeTaskState(node.state);
			const existing = this.tasks.get(id);
			const activity = asRecord(node.activity);
			const tool = asNonEmptyString(activity?.currentTool);
			const progressText = cleanSingleLine(node.progressText, 96) ?? existing?.progressText;
			const agent = asNonEmptyString(node.agent) ?? existing?.agent ?? cleanSingleLine(node.label, 40) ?? "subagent";
			const rawLabel = cleanSingleLine(node.label, 40);
			const label = rawLabel && rawLabel.toLowerCase() !== agent.toLowerCase() ? rawLabel : existing?.label;
			const startedAtMs = asFiniteNumber(node.startedAt) ?? existing?.startedAtMs ?? nowMs;

			if (!isActiveSubagentState(state)) {
				const endedAtMs = asFiniteNumber(node.endedAt) ?? existing?.endedAtMs ?? nowMs;
				const retainMs = Math.max(0, this.getRetainMs());
				if (retainMs > 0 && endedAtMs + retainMs > nowMs) {
					this.upsertTask(id, {
						...(existing ?? {}),
						id,
						runId,
						agent,
						label,
						progressText,
						state,
						startedAtMs,
						endedAtMs,
						expiresAtMs: endedAtMs + retainMs,
						source: existing?.source === "status_file" ? "status_file" : "rpc",
					});
					changed = true;
				} else if (existing) {
					this.tasks.delete(id);
					changed = true;
				}
				return;
			}

			this.upsertTask(id, {
				...(existing ?? {}),
				id,
				runId,
				agent,
				label,
				progressText,
				progressUpdatedAtMs: asFiniteNumber(node.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: tool ?? existing?.currentTool,
				currentToolArgs: tool ? (tool === existing?.currentTool ? existing?.currentToolArgs : undefined) : undefined,
				currentToolStartedAtMs: asFiniteNumber(activity?.currentToolStartedAt) ?? existing?.currentToolStartedAtMs,
				state: existing?.state === "attention" ? "attention" : state,
				startedAtMs,
				source: existing?.source === "status_file" ? "status_file" : "rpc",
			});
			changed = true;

			for (const child of children) walkNode(child, runId);
		};

		for (const run of runs) walkNode(run);

		// Fallback to FleetStatus DTO when asyncSnapshot has no entries (e.g., foreground-only runs)
		if (runs.length === 0) {
			const fleet = asRecord(data.fleet);
			const entries = Array.isArray(fleet?.entries) ? fleet.entries : [];
			for (const rawEntry of entries) {
				const entry = asRecord(rawEntry);
				if (!entry) continue;
				const key = asNonEmptyString(entry.key);
				const agent = asNonEmptyString(entry.agent);
				if (!key || !agent || agent === "workflow") continue;
				// Don't duplicate an already-tracked active item for the same agent from tool/events
				const alreadyTracked = [...this.tasks.values()].some(
					(t) => isActiveSubagentState(t.state) && t.agent === agent && t.source !== "rpc",
				);
				if (alreadyTracked) continue;
				const existing = this.tasks.get(key);
				this.upsertTask(key, {
					...(existing ?? {}),
					id: key,
					agent,
					label: cleanSingleLine(entry.role, 40) ?? existing?.label,
					task: cleanSingleLine(entry.goal, 120) ?? existing?.task,
					state: existing?.state === "attention" ? "attention" : "running",
					startedAtMs: asFiniteNumber(entry.startedAt) ?? existing?.startedAtMs ?? nowMs,
					source: "rpc",
				});
				changed = true;
			}
		}

		return changed;
	}
}
