import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	type FSWatcher,
	fstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	watch,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import {
	BTW_LEDGER_CHANGED_EVENT,
	BTW_LEDGER_READY_EVENT,
	BTW_LEDGER_REPLY_PREFIX,
	BTW_LEDGER_REQUEST_EVENT,
	type BtwLedgerReply,
	type BtwLedgerSnapshot,
	type BtwLedgerThreadEntry,
} from "../shared/btw-protocol.ts";
import type {
	ScheduleSummary,
	SubagentBudgetAlert,
	SubagentCostSnapshot,
	SubagentSnapshot,
	SubagentTaskItem,
	SubagentTaskState,
	SubagentUsageLedger,
} from "./types.ts";

const SUBAGENT_TOOL_NAME_RE = /^(subagent|delegate|spawn_agent)$/i;
const REDACTED_TEXT_RE = /^(\[(?:prompt\s+)?redacted\](?:;.*)?|prompt_redacted|\.{3})$/i;
const EVENTS_TAIL_MAX_BYTES = 16_384;
const MAX_TOOL_ARGS_CHARS = 180;
const RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
const RPC_READY_EVENT = "subagents:rpc:v1:ready";
const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
const RPC_DEBOUNCE_MS = 250;
const RPC_COST_DEBOUNCE_MS = 120;
const RPC_TIMEOUT_MS = 1_500;
const ASYNC_WATCH_DEBOUNCE_MS = 100;
const STALE_RECONCILE_GRACE_MS = 2_000;
const LIVE_ASYNC_HANDOFF_MS = 10_000;

interface ScheduleEntry {
	id: string;
	name: string;
	paused: boolean;
	activeRunId?: string;
	nextRunAtMs?: number;
}

interface ToolPromptSpec {
	agent?: string;
	model?: string;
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
	modelSource?: "effective" | "requested";
}

function mergeTaskModel(
	existing: TrackedTask | undefined,
	effectiveModel: string | undefined,
	requestedModel?: string,
): { model?: string; modelSource?: "effective" | "requested" } {
	if (effectiveModel) return { model: effectiveModel, modelSource: "effective" };
	if (existing?.modelSource === "effective" && existing.model) {
		return { model: existing.model, modelSource: "effective" };
	}
	if (requestedModel) return { model: requestedModel, modelSource: "requested" };
	if (existing?.model) return { model: existing.model, modelSource: existing.modelSource };
	return {};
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

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyUsageLedger(): SubagentUsageLedger {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, runs: 0 };
}

function ledgerHasValue(l: SubagentUsageLedger): boolean {
	return l.input > 0 || l.output > 0 || l.cacheRead > 0 || l.cacheWrite > 0 || l.cost > 0;
}

function ledgersEqual(a: SubagentUsageLedger | undefined, b: SubagentUsageLedger | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		a.input === b.input &&
		a.output === b.output &&
		a.cacheRead === b.cacheRead &&
		a.cacheWrite === b.cacheWrite &&
		a.cost === b.cost &&
		a.runs === b.runs
	);
}

function maxLedger(prev: SubagentUsageLedger | undefined, next: SubagentUsageLedger): SubagentUsageLedger {
	if (!prev) return { ...next };
	return {
		input: Math.max(prev.input, next.input),
		output: Math.max(prev.output, next.output),
		cacheRead: Math.max(prev.cacheRead, next.cacheRead),
		cacheWrite: Math.max(prev.cacheWrite, next.cacheWrite),
		cost: Math.max(prev.cost, next.cost),
		runs: Math.max(prev.runs, next.runs),
	};
}

function addLedger(target: SubagentUsageLedger, src: SubagentUsageLedger): void {
	target.input += src.input;
	target.output += src.output;
	target.cacheRead += src.cacheRead;
	target.cacheWrite += src.cacheWrite;
	target.cost += src.cost;
	target.runs += src.runs;
}

function parseUsageFields(raw: unknown): Omit<SubagentUsageLedger, "runs"> | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const costRec = asRecord(rec.cost);
	const cost = costRec ? finiteNonNeg(costRec.total) : finiteNonNeg(rec.cost);
	const input = finiteNonNeg(rec.input ?? rec.inputTokens);
	const output = finiteNonNeg(rec.output ?? rec.outputTokens);
	const cacheRead = finiteNonNeg(rec.cacheRead ?? rec.cacheReadTokens);
	const cacheWrite = finiteNonNeg(rec.cacheWrite ?? rec.cacheWriteTokens);
	if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && cost === 0) return undefined;
	return { input, output, cacheRead, cacheWrite, cost };
}

function parseCostSummaryFields(raw: unknown): Omit<SubagentUsageLedger, "runs"> | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const input = finiteNonNeg(rec.inputTokens);
	const output = finiteNonNeg(rec.outputTokens);
	const cost = finiteNonNeg(rec.costUsd);
	if (input === 0 && output === 0 && cost === 0) return undefined;
	return { input, output, cacheRead: 0, cacheWrite: 0, cost };
}

function parseTokenUsageFields(raw: unknown): Omit<SubagentUsageLedger, "runs"> | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	let input = finiteNonNeg(rec.input);
	const output = finiteNonNeg(rec.output);
	const total = finiteNonNeg(rec.total);
	if (input === 0 && output === 0 && total > 0) input = total;
	if (input === 0 && output === 0) return undefined;
	return { input, output, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function mergeUsageFields(
	a: Omit<SubagentUsageLedger, "runs"> | undefined,
	b: Omit<SubagentUsageLedger, "runs"> | undefined,
): Omit<SubagentUsageLedger, "runs"> | undefined {
	if (!a) return b ? { ...b } : undefined;
	if (!b) return { ...a };
	return {
		input: Math.max(a.input, b.input),
		output: Math.max(a.output, b.output),
		cacheRead: Math.max(a.cacheRead, b.cacheRead),
		cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
		cost: Math.max(a.cost, b.cost),
	};
}

/**
 * Extract live in-flight usage from a foreground `subagent` tool_execution_update or slash update payload.
 * Merges `details.results[]` and `details.progress[]` per child index via max (never double-counting the same child).
 */
function extractToolPartialUsage(details: Record<string, unknown>): SubagentUsageLedger | undefined {
	const byIndex = new Map<number, Omit<SubagentUsageLedger, "runs">>();
	const detachedIndices = new Set<number>();

	const progressList = Array.isArray(details.progress) ? details.progress : [];
	for (let i = 0; i < progressList.length; i++) {
		const p = asRecord(progressList[i]);
		if (!p) continue;
		const idx = asFiniteNumber(p.index) ?? i;
		if (asNonEmptyString(p.status) === "detached") {
			detachedIndices.add(idx);
			continue;
		}
		let input = finiteNonNeg(p.inputTokens);
		const output = finiteNonNeg(p.outputTokens);
		const cacheRead = finiteNonNeg(p.cacheRead);
		const cacheWrite = finiteNonNeg(p.cacheWrite);
		const cost = finiteNonNeg(p.cost);
		const rawTokens = finiteNonNeg(p.tokens);
		if (input === 0 && output === 0 && rawTokens > 0) input = rawTokens;
		if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0 || cost > 0) {
			byIndex.set(idx, mergeUsageFields(byIndex.get(idx), { input, output, cacheRead, cacheWrite, cost })!);
		}
	}

	const resultsList = Array.isArray(details.results) ? details.results : [];
	for (let i = 0; i < resultsList.length; i++) {
		const r = asRecord(resultsList[i]);
		if (!r) continue;
		const idx = asFiniteNumber(r.index) ?? i;
		if (detachedIndices.has(idx)) continue;
		const merged = mergeUsageFields(parseUsageFields(r.usage), parseCostSummaryFields(r.totalCost));
		if (merged) {
			byIndex.set(idx, mergeUsageFields(byIndex.get(idx), merged)!);
		}
	}

	const sum = emptyUsageLedger();
	for (const entry of byIndex.values()) {
		sum.input += entry.input;
		sum.output += entry.output;
		sum.cacheRead += entry.cacheRead;
		sum.cacheWrite += entry.cacheWrite;
		sum.cost += entry.cost;
		sum.runs += 1;
	}

	const topMerged = mergeUsageFields(
		parseUsageFields(details.totalChildUsage ?? details.usage),
		parseCostSummaryFields(details.totalCost),
	);
	if (topMerged) {
		sum.input = Math.max(sum.input, topMerged.input);
		sum.output = Math.max(sum.output, topMerged.output);
		sum.cacheRead = Math.max(sum.cacheRead, topMerged.cacheRead);
		sum.cacheWrite = Math.max(sum.cacheWrite, topMerged.cacheWrite);
		sum.cost = Math.max(sum.cost, topMerged.cost);
		if (sum.runs === 0 && ledgerHasValue(sum)) sum.runs = 1;
	}

	return ledgerHasValue(sum) ? sum : undefined;
}

/**
 * Extract live usage from `<asyncDir>/status.json` (combining top-level `usage` / `totalTokens` /
 * `totalCost` / `usageBudget` with per-step usage via per-field max, never double-counting).
 */
function extractStatusUsage(raw: Record<string, unknown>): SubagentUsageLedger | undefined {
	const budgetCostUsd = finiteNonNeg(asRecord(asRecord(raw.usageBudget)?.costUsd)?.used);
	let top = mergeUsageFields(parseUsageFields(raw.usage), parseTokenUsageFields(raw.totalTokens));
	top = mergeUsageFields(top, parseCostSummaryFields(raw.totalCost));
	if (budgetCostUsd > 0) {
		top = mergeUsageFields(top, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: budgetCostUsd });
	}

	const stepSum = emptyUsageLedger();
	const steps = Array.isArray(raw.steps) ? raw.steps : [];
	for (const stepRaw of steps) {
		const step = asRecord(stepRaw);
		if (!step) continue;
		let s = mergeUsageFields(parseUsageFields(step.usage), parseTokenUsageFields(step.tokens));
		s = mergeUsageFields(s, parseCostSummaryFields(step.totalCost));
		if (s) {
			stepSum.input += s.input;
			stepSum.output += s.output;
			stepSum.cacheRead += s.cacheRead;
			stepSum.cacheWrite += s.cacheWrite;
			stepSum.cost += s.cost;
			stepSum.runs += 1;
		}
	}

	const merged = mergeUsageFields(top, ledgerHasValue(stepSum) ? stepSum : undefined);
	if (!merged) return undefined;
	const runs = stepSum.runs > 0 ? stepSum.runs : 1;
	return { ...merged, runs };
}

function cleanSingleLine(value: unknown, maxLen = 140): string | undefined {
	const raw = asNonEmptyString(value);
	if (!raw) return undefined;
	const firstLine = raw.split(/\r?\n/)[0]?.replaceAll("\u2026", "...").replace(/\s+/g, " ").trim() ?? "";
	if (!firstLine || REDACTED_TEXT_RE.test(firstLine)) return undefined;
	return firstLine.length > maxLen ? `${firstLine.slice(0, maxLen - 3)}...` : firstLine;
}

function stripRepeatedAgentPrefix(text: string | undefined, agent: string | undefined): string | undefined {
	if (!text) return undefined;
	const cleanAgent = agent?.trim();
	if (!cleanAgent) return text;
	const lowerText = text.toLowerCase();
	const lowerAgent = cleanAgent.toLowerCase();
	if (lowerText.startsWith(`${lowerAgent}:`)) {
		const rest = text.slice(cleanAgent.length + 1).trim();
		return rest.length > 0 && rest.toLowerCase() !== lowerAgent ? rest : undefined;
	}
	return lowerText !== lowerAgent ? text : undefined;
}

function shortenHomeInText(text: string): string {
	const home = homedir()?.trim().replace(/\/+$/, "");
	if (!home || home.length <= 1 || !text.includes(home)) return text;
	const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`(^|[\\s="'(:])${escaped}(?=\\/|$)`, "g");
	return text.replace(re, "$1~");
}

function previewScalarOrFirstItem(value: unknown): { text: string; extraCount: number } | undefined {
	if (typeof value === "string" && value.trim().length > 0) {
		return { text: value.trim(), extraCount: 0 };
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return { text: String(value), extraCount: 0 };
	}
	if (Array.isArray(value) && value.length > 0) {
		const first = previewScalarOrFirstItem(value[0]);
		if (first) return { text: first.text, extraCount: value.length - 1 };
	}
	return undefined;
}

function extractArgsRecordPreview(args: Record<string, unknown>): string | undefined {
	if (typeof args.tool === "string" && args.tool.trim().length > 0) {
		const server = typeof args.server === "string" && args.server.trim().length > 0 ? `${args.server.trim()}/` : "";
		const nested = typeof args.args === "string" && args.args.trim().length > 0 ? ` ${args.args.trim()}` : "";
		return `${server}${args.tool.trim()}${nested}`;
	}
	for (const listKey of ["queries", "urls"] as const) {
		const arr = previewScalarOrFirstItem(args[listKey]);
		if (arr) return arr.extraCount > 0 ? `${arr.text} (+${arr.extraCount} more)` : arr.text;
	}
	if (typeof args.workflow === "string" && args.workflow.trim().length > 0) {
		return `workflow=${args.workflow.trim()}`;
	}
	const priorityKeys = [
		"command",
		"cmd",
		"path",
		"file_path",
		"pattern",
		"query",
		"url",
		"prompt",
		"task",
		"describe",
		"search",
	];
	for (const key of priorityKeys) {
		const val = asNonEmptyString(args[key]);
		if (val) return val;
	}
	for (const [key, value] of Object.entries(args)) {
		const item = previewScalarOrFirstItem(value);
		if (item) {
			const formatted = item.extraCount > 0 ? `${item.text} (+${item.extraCount} more)` : item.text;
			return `${key}=${formatted}`;
		}
	}
	return undefined;
}

const SINGLE_PATH_TOOLS = new Set(["read", "write", "edit", "ls", "find"]);

function normalizeToolArgs(toolName: string | undefined, rawArgs: unknown, rawPath?: unknown): string | undefined {
	const rec = asRecord(rawArgs);
	let candidate = rec ? extractArgsRecordPreview(rec) : asNonEmptyString(rawArgs);
	const pathStr = asNonEmptyString(rawPath);
	if (pathStr) {
		if (!candidate) {
			candidate = pathStr;
		} else if (candidate.endsWith("\u2026") || candidate.endsWith("...")) {
			const stem = candidate.replace(/(?:\u2026|\.{3})+$/, "");
			if (stem.length > 0 && pathStr.startsWith(stem)) {
				candidate = pathStr;
			}
		}
	}
	if (!candidate) return undefined;
	const lowerTool = toolName?.toLowerCase() ?? "";
	let unquoted = candidate.trim();
	if (
		SINGLE_PATH_TOOLS.has(lowerTool) &&
		unquoted.length >= 2 &&
		((unquoted.startsWith('"') && unquoted.endsWith('"')) || (unquoted.startsWith("'") && unquoted.endsWith("'")))
	) {
		unquoted = unquoted.slice(1, -1);
	}
	return cleanSingleLine(shortenHomeInText(unquoted), MAX_TOOL_ARGS_CHARS);
}

function readLiveToolArgsFromEventsTail(asyncDir: string, toolName: string, stepIndex: number): string | undefined {
	const eventsPath = join(asyncDir, "events.jsonl");
	if (!existsSync(eventsPath)) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(eventsPath, "r");
		const size = fstatSync(fd).size;
		if (size <= 0) return undefined;
		const readLen = Math.min(size, EVENTS_TAIL_MAX_BYTES);
		const offset = size - readLen;
		const buf = Buffer.allocUnsafe(readLen);
		const bytesRead = readSync(fd, buf, 0, readLen, offset);
		if (bytesRead <= 0) return undefined;
		const chunk = buf.toString("utf8", 0, bytesRead);
		const lines = chunk.split("\n");
		const startIdx = offset > 0 ? 1 : 0;
		for (let idx = lines.length - 1; idx >= startIdx; idx--) {
			const line = lines[idx]?.trim();
			if (!line?.startsWith("{")) continue;
			let rec: Record<string, unknown> | undefined;
			try {
				rec = asRecord(JSON.parse(line));
			} catch {
				continue;
			}
			if (!rec) continue;
			const evStep = asFiniteNumber(rec.subagentStepIndex);
			if (evStep !== undefined && evStep !== stepIndex) continue;
			const evType = asNonEmptyString(rec.type);
			const evTool = asNonEmptyString(rec.toolName);
			if (evTool !== toolName) continue;
			if (evType === "tool_execution_end") return undefined;
			if (evType === "tool_execution_start") {
				return normalizeToolArgs(toolName, rec.args);
			}
		}
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
	return undefined;
}

function extractLastRecentTool(rawList: unknown): { tool: string; args?: string } | undefined {
	if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
	for (let i = rawList.length - 1; i >= 0; i--) {
		const entry = asRecord(rawList[i]);
		const tool = asNonEmptyString(entry?.tool);
		if (!tool) continue;
		const args = normalizeToolArgs(tool, entry?.args);
		return args ? { tool, args } : { tool };
	}
	return undefined;
}

function extractRecentOutputTail(rawLines: unknown): string | undefined {
	if (!Array.isArray(rawLines) || rawLines.length === 0) return undefined;
	for (let i = rawLines.length - 1; i >= 0; i--) {
		const cleaned = cleanSingleLine(rawLines[i], 120);
		if (cleaned) return cleaned;
	}
	return undefined;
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
				model: asNonEmptyString(t.model),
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
				model: asNonEmptyString(first.model),
				label: cleanSingleLine(first.label, 40),
				task: cleanSingleLine(first.task ?? first.description ?? first.goal, 120),
				stepIndex: 1,
				stepTotal: args.chain.length,
			});
		}
		return specs;
	}

	const agent = asNonEmptyString(args.agent) ?? asNonEmptyString(args.workflow);
	const model = asNonEmptyString(args.model);
	const task = cleanSingleLine(args.task ?? args.description ?? args.goal ?? args.prompt, 120);
	const label = cleanSingleLine(args.label, 40);
	if (agent || task || label) {
		specs.push({ agent, model, label, task });
	}
	return specs;
}

function resolveToolStartedAtMs(
	tool: string | undefined,
	explicitStartedAt: number | undefined,
	existing: { currentTool?: string; currentToolStartedAtMs?: number } | undefined,
	nowMs: number,
): number | undefined {
	if (!tool) return undefined;
	if (explicitStartedAt !== undefined) return explicitStartedAt;
	return tool === existing?.currentTool ? existing.currentToolStartedAtMs : nowMs;
}

function extractBudgetAlert(
	step: Record<string, unknown> | undefined,
	run: Record<string, unknown> | undefined,
): SubagentBudgetAlert | undefined {
	// 1. Tool budget (step overrides run)
	const toolBudget = asRecord(step?.toolBudget) ?? asRecord(run?.toolBudget);
	if (toolBudget) {
		const outcome = asNonEmptyString(toolBudget.outcome)?.toLowerCase();
		const count = asFiniteNumber(toolBudget.toolCount) ?? 0;
		const hard = asFiniteNumber(toolBudget.hard);
		if (outcome === "hard-blocked" || outcome === "hard-reached" || (hard !== undefined && hard > 0 && count >= hard)) {
			return { label: hard ? `tools ${count}/${hard}` : "tool limit", severity: "error" };
		}
		if (outcome === "soft-reached" || (hard !== undefined && hard > 0 && count / hard >= 0.8)) {
			return { label: hard ? `tools ${count}/${hard}` : "tool soft", severity: "amber" };
		}
	}

	// 2. Usage budget (tokens / costUsd)
	const usageBudget = asRecord(step?.usageBudget) ?? asRecord(run?.usageBudget);
	if (usageBudget) {
		const cost = asRecord(usageBudget.costUsd);
		const tokens = asRecord(usageBudget.tokens);
		if (usageBudget.exhausted === true) {
			const reason = asNonEmptyString(usageBudget.reason);
			let label = "budget hit";
			if (reason === "costUsd") label = "cost limit";
			else if (reason === "tokens") label = "tok limit";
			return { label, severity: "error" };
		}
		if (cost) {
			const used = asFiniteNumber(cost.used) ?? 0;
			const hard = asFiniteNumber(cost.hard);
			const out = asNonEmptyString(cost.outcome);
			if (out === "hard-exceeded" || (hard !== undefined && hard > 0 && used >= hard)) {
				return { label: "cost limit", severity: "error" };
			}
			if (out === "soft-exceeded" || (hard !== undefined && hard > 0 && used / hard >= 0.8)) {
				const pct = hard ? Math.min(99, Math.round((used / hard) * 100)) : 80;
				return { label: `cost ${pct}%`, severity: "amber" };
			}
		}
		if (tokens) {
			const used = asFiniteNumber(tokens.used) ?? 0;
			const hard = asFiniteNumber(tokens.hard);
			const out = asNonEmptyString(tokens.outcome);
			if (out === "hard-exceeded" || (hard !== undefined && hard > 0 && used >= hard)) {
				return { label: "tok limit", severity: "error" };
			}
			if (out === "soft-exceeded" || (hard !== undefined && hard > 0 && used / hard >= 0.8)) {
				const pct = hard ? Math.min(99, Math.round((used / hard) * 100)) : 80;
				return { label: `tok ${pct}%`, severity: "amber" };
			}
		}
	}

	// 3. Legacy turn budget (historical persisted runs)
	const turnBudget = asRecord(step?.turnBudget) ?? asRecord(run?.turnBudget);
	if (turnBudget) {
		const outcome = asNonEmptyString(turnBudget.outcome)?.toLowerCase();
		const count = asFiniteNumber(turnBudget.turnCount) ?? 0;
		const maxTurns = asFiniteNumber(turnBudget.maxTurns);
		if (outcome === "exceeded" || (maxTurns !== undefined && maxTurns > 0 && count >= maxTurns)) {
			return { label: maxTurns ? `turns ${count}/${maxTurns}` : "turn limit", severity: "error" };
		}
		if (outcome === "wrap-up-requested" || (maxTurns !== undefined && maxTurns > 0 && count / maxTurns >= 0.8)) {
			return { label: maxTurns ? `turns ${count}/${maxTurns}` : "turn soft", severity: "amber" };
		}
	}

	return undefined;
}

function parseScheduleRecord(raw: unknown): ScheduleEntry | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const id = asNonEmptyString(rec.id);
	if (!id) return undefined;
	const name = cleanSingleLine(rec.name, 36) ?? id;
	const paused = rec.paused === true;
	const activeRunId = asNonEmptyString(rec.activeRunId);
	const trigger = asRecord(rec.trigger);
	const nextStr = asNonEmptyString(trigger?.nextRunAt);
	const parsedNext = nextStr ? Date.parse(nextStr) : Number.NaN;
	const nextRunAtMs = Number.isFinite(parsedNext) ? parsedNext : undefined;
	return { id, name, paused, activeRunId, nextRunAtMs };
}

function findAsyncDirOnDisk(runId: string): string | undefined {
	if (!runId || runId.includes("/") || runId.includes("\\") || runId.includes("..")) return undefined;
	const configuredRoot = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
	const candidateRoots: string[] = [];
	if (configuredRoot) {
		candidateRoots.push(resolve(configuredRoot));
	} else {
		const tmp = tmpdir();
		try {
			for (const entry of readdirSync(tmp, { withFileTypes: true })) {
				if (entry.isDirectory() && entry.name.startsWith("pi-subagents-")) {
					candidateRoots.push(join(tmp, entry.name));
				}
			}
		} catch {
			// Ignore unreadable tmpdir
		}
	}
	for (const root of candidateRoots) {
		const candidate = join(root, "async-subagent-runs", runId);
		if (existsSync(join(candidate, "status.json"))) return candidate;
	}
	return undefined;
}

/**
 * Tracks active and recently completed subagents plus project schedules with rich naming,
 * task objectives, live tool activity, supervisor progress updates, tool-hang durations,
 * and deadline/wrap-up/budget pressure alerts.
 *
 * Zero subprocesses & zero timer polling:
 * 1. Foreground: Pi `tool_execution_start` / `tool_execution_update` / `tool_execution_end` + `task:subagent:lifecycle`
 * 2. Background & workflows: `pi-subagents` EventBus, direct `<asyncDir>/status.json` `fs.watch`,
 *    reload recovery via `PI_SUBAGENTS_TEMP_ROOT` / `tmpdir()`, and authoritative RPC `status` reconciliation.
 * 3. Scheduled runs: `<cwd>/.pi/subagents/schedules/<id>/schedule.json` + `fs.watch` + RPC `manage` (`schedule.list`).
 */
export interface SubagentTrackerDiagnostics {
	asyncWatchers: number;
	scheduleWatcherActive: boolean;
	activeTasks: number;
	totalTasks: number;
	schedulesCount: number;
}

export class SubagentTracker {
	private readonly tasks = new Map<string, TrackedTask>();
	private readonly asyncDirs = new Map<string, string>();
	private readonly asyncWatchers = new Map<string, FSWatcher>();
	private readonly asyncWatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly toolPrompts = new Map<string, ToolPromptSpec[]>();
	private readonly toolToRunId = new Map<string, string>();
	private readonly asyncToolCallIds = new Set<string>();
	private readonly scheduleToolCallActions = new Map<string, string>();
	private readonly schedules = new Map<string, ScheduleEntry>();
	private readonly liveToolUsage = new Map<string, SubagentUsageLedger>();
	private readonly liveAsyncUsage = new Map<
		string,
		{ runId: string; usage: SubagentUsageLedger; completedAtMs?: number }
	>();
	private readonly stepKeyByRunAndIndex = new Map<string, string>();
	private readonly workflowKeyToChildId = new Map<string, string>();
	private readonly eventsToolArgsCache = new Map<string, string>();
	private readonly unsubscribes: Array<() => void> = [];

	private cwd: string | undefined;
	private scheduleWatcher: FSWatcher | undefined;
	private scheduleWatchTimer: ReturnType<typeof setTimeout> | undefined;
	private events: EventBus | undefined;
	private rpcDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	private rpcInFlight = false;
	private rpcResyncNeeded = false;
	private rpcSchedulesInFlight = false;
	private rpcCostDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	private rpcCostInFlight = false;
	private rpcCostResyncNeeded = false;
	private rpcCost: (SubagentUsageLedger & { settledRunIds: Set<string> }) | undefined;
	private btwLedger: BtwLedgerSnapshot | undefined;
	private activeSessionId: string | undefined;

	private readonly onChange: () => void;
	private readonly getRetainMs: () => number;

	constructor(onChange: () => void, getRetainMs: () => number = () => 30_000) {
		this.onChange = onChange;
		this.getRetainMs = getRetainMs;
	}

	/** Bind active session ID so BTW ledger pull-on-ready & filtering stay session-scoped. */
	setSessionId(sessionId: string | undefined): void {
		const norm = sessionId?.trim() || undefined;
		if (norm === this.activeSessionId) return;
		this.activeSessionId = norm;
		if (this.btwLedger && norm && this.btwLedger.sessionId !== norm) {
			this.btwLedger = undefined;
		}
		if (norm) {
			this.requestBtwLedgerSync(norm);
		}
	}

	/** Level-triggered pull reconciliation against `pi-btw` (recovers cleanly after `/reload` or session switch). */
	requestBtwLedgerSync(sessionId = this.activeSessionId): void {
		if (!this.events) return;
		const requestId = randomUUID();
		const replyChannel = `${BTW_LEDGER_REPLY_PREFIX}${requestId}`;
		let settled = false;
		let unsub: (() => void) | undefined;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			unsub?.();
		}, 600);
		timer.unref?.();

		unsub = this.events.on(replyChannel, (raw) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsub?.();
			const reply = raw as Partial<BtwLedgerReply> | undefined;
			if (reply?.snapshot) {
				this.ingestBtwLedger(reply.snapshot);
			}
		});

		this.events.emit(BTW_LEDGER_REQUEST_EVENT, {
			version: 1,
			requestId,
			...(sessionId ? { sessionId } : {}),
		});
	}

	private ingestBtwLedger(raw: unknown): void {
		const rec = asRecord(raw);
		if (rec?.version !== 1) return;
		const sessionId = asNonEmptyString(rec.sessionId);
		if (!sessionId) return;
		if (this.activeSessionId && sessionId !== this.activeSessionId) return;
		if (!Array.isArray(rec.threads)) return;

		const threads: BtwLedgerThreadEntry[] = [];
		for (const item of rec.threads) {
			const t = asRecord(item);
			const threadId = asNonEmptyString(t?.threadId);
			const usageRec = asRecord(t?.localUsage);
			if (!t || !threadId || !usageRec) continue;
			const mode = t.mode === "promoted" || t.mode === "debate" ? t.mode : "readonly";
			const anchorLeafId = typeof t.anchorLeafId === "string" && t.anchorLeafId.length > 0 ? t.anchorLeafId : null;
			threads.push({
				threadId,
				...(asNonEmptyString(t.title) ? { title: asNonEmptyString(t.title) } : {}),
				anchorLeafId,
				mode,
				streaming: t.streaming === true,
				...(asNonEmptyString(t.streamingLabel) ? { streamingLabel: asNonEmptyString(t.streamingLabel) } : {}),
				...(t.unread === true ? { unread: true } : {}),
				...(t.hasDraft === true ? { hasDraft: true } : {}),
				...(asNonEmptyString(t.promotedRunId) ? { promotedRunId: asNonEmptyString(t.promotedRunId) } : {}),
				localUsage: {
					input: finiteNonNeg(usageRec.input),
					output: finiteNonNeg(usageRec.output),
					cacheRead: finiteNonNeg(usageRec.cacheRead),
					cacheWrite: finiteNonNeg(usageRec.cacheWrite),
					cost: finiteNonNeg(usageRec.cost),
					turns: Math.max(0, Math.round(finiteNonNeg(usageRec.turns))),
				},
				...(asFiniteNumber(t.lastCacheHitRatio) !== undefined
					? { lastCacheHitRatio: asFiniteNumber(t.lastCacheHitRatio) }
					: {}),
			});
		}

		const next: BtwLedgerSnapshot = {
			version: 1,
			sessionId,
			...(rec.minimized === true ? { minimized: true } : {}),
			threads,
		};
		if (JSON.stringify(this.btwLedger) !== JSON.stringify(next)) {
			this.btwLedger = next;
			this.onChange();
		}
	}

	/** Bind workspace directory so project schedules under `<cwd>/.pi/subagents/schedules` are watched live. */
	setCwd(cwd: string): void {
		if (!cwd || cwd === this.cwd) return;
		this.cwd = cwd;
		this.closeScheduleWatcher();
		this.readSchedulesFromDisk();
		this.setupScheduleWatcher();
		this.requestRpcSchedules();
	}

	attach(events: EventBus): void {
		this.detach();
		this.events = events;

		const sub = (channel: string, handler: (data: unknown) => void) => {
			const unsub = events.on(channel, handler);
			if (typeof unsub === "function") this.unsubscribes.push(unsub);
		};

		// Trigger initial RPC snapshot, schedule list, and settled cost summary once pi-subagents RPC bridge signals ready
		sub(RPC_READY_EVENT, () => {
			this.scheduleRpcSync(50);
			this.requestRpcSchedules();
			this.scheduleRpcCost(80);
		});

		// Level-triggered branch-scoped BTW ledger reconciliation (supports pull-on-ready & /reload recovery)
		sub(BTW_LEDGER_READY_EVENT, () => {
			this.requestBtwLedgerSync();
		});
		sub(BTW_LEDGER_CHANGED_EVENT, (raw) => {
			this.ingestBtwLedger(raw);
		});
		this.requestBtwLedgerSync();

		// Background async run launched
		sub("subagent:async-started", (raw) => {
			const data = asRecord(raw);
			const runId = data ? extractRunId(data) : undefined;
			if (!data || !runId) return;

			const now = Date.now();
			const asyncDir = asNonEmptyString(data.asyncDir);
			if (asyncDir) this.registerAsyncDir(runId, asyncDir);

			const toolCallId = asNonEmptyString(data.toolCallId);
			let inheritedSpecs: ToolPromptSpec[] | undefined;
			if (toolCallId) {
				this.asyncToolCallIds.add(toolCallId);
				inheritedSpecs = this.toolPrompts.get(toolCallId);
				this.removeToolPlaceholders(toolCallId);
			} else {
				const targetAgent =
					asNonEmptyString(data.agent) ?? (Array.isArray(data.agents) ? asNonEmptyString(data.agents[0]) : undefined);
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
			const eventAgent = asNonEmptyString(data.agent);
			const rawEventDesc = cleanSingleLine(data.taskLabel ?? data.description, 120);
			const eventDesc =
				rawEventDesc && (!eventAgent || rawEventDesc.toLowerCase() !== eventAgent.toLowerCase())
					? rawEventDesc
					: undefined;
			const eventLabel = cleanSingleLine(data.label, 40);
			const eventModel = asNonEmptyString(data.model);
			const seedSpecs: ToolPromptSpec[] | undefined =
				inheritedSpecs && inheritedSpecs.length > 0
					? inheritedSpecs.map((s, idx) =>
							idx === 0
								? {
										...s,
										agent: s.agent ?? eventAgent,
										model: s.model ?? eventModel,
										label: s.label ?? eventLabel,
										task: s.task ?? eventDesc,
									}
								: s,
						)
					: eventAgent || eventDesc || eventLabel || eventModel
						? [{ agent: eventAgent, model: eventModel, label: eventLabel, task: eventDesc }]
						: undefined;

			// Try reading <asyncDir>/status.json immediately for step labels, descriptions, and tools
			const ingestedFromDisk = asyncDir ? this.ingestStatusFile(runId, asyncDir, seedSpecs, now) : false;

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
							spec?.task ??
							(fallbackDesc && fallbackDesc.toLowerCase() !== agentName.toLowerCase() ? fallbackDesc : undefined);
						const modelInfo = mergeTaskModel(undefined, asNonEmptyString(data.model), spec?.model);
						this.upsertTask(itemId, {
							id: itemId,
							runId,
							toolCallId,
							asyncDir,
							agent: agentName,
							...modelInfo,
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
			const childRunId = asNonEmptyString(data.childRunId);
			const wfKey = asNonEmptyString(data.workflowKey);
			const childId = childRunId ?? asNonEmptyString(data.childId) ?? wfKey;
			const status = asNonEmptyString(data.status);
			if (!childId || !status) return;

			const now = Date.now();
			const asyncDir = asNonEmptyString(data.asyncDir);
			if (asyncDir && runId) this.registerAsyncDir(runId, asyncDir);
			if (runId && wfKey) {
				this.workflowKeyToChildId.set(`${runId}:${wfKey}`, childId);
				if (wfKey !== childId) this.migratePlaceholderTask(wfKey, childId);
				this.migratePlaceholderTask(`${runId}:${wfKey}`, childId);
			}
			const childOwnDir =
				childRunId && childRunId !== runId
					? (this.asyncDirs.get(childRunId) ?? findAsyncDirOnDisk(childRunId))
					: !runId
						? asyncDir
						: undefined;
			if (childOwnDir) this.registerAsyncDir(childId, childOwnDir);

			if (status === "started") {
				const stepIndex = asFiniteNumber(data.stepIndex);
				const existing = this.tasks.get(childId);
				const modelInfo = mergeTaskModel(existing, asNonEmptyString(data.model));
				this.upsertTask(childId, {
					...(existing ?? {}),
					id: childId,
					runId: childRunId ?? runId ?? existing?.runId,
					asyncDir: childOwnDir ?? existing?.asyncDir,
					agent: asNonEmptyString(data.agent) ?? existing?.agent ?? "subagent",
					...modelInfo,
					label: cleanSingleLine(data.label, 40) ?? existing?.label,
					phase: cleanSingleLine(data.phase, 28) ?? existing?.phase,
					stepIndex: stepIndex !== undefined ? stepIndex + 1 : existing?.stepIndex,
					state: "running",
					startedAtMs: existing?.startedAtMs ?? asFiniteNumber(data.ts) ?? now,
					source: existing?.source === "status_file" ? "status_file" : "events",
				});
				if (asyncDir && runId) this.ingestStatusFile(runId, asyncDir, undefined, now);
				if (childOwnDir) this.ingestStatusFile(childId, childOwnDir, undefined, now);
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
			this.scheduleRpcCost(RPC_DEBOUNCE_MS);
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

			// Refresh status.json one final time before transitioning to preserve final task/label & live usage metadata
			const asyncDir = this.asyncDirs.get(runId);
			if (asyncDir) this.ingestStatusFile(runId, asyncDir, undefined, now);

			const liveEntry = this.liveAsyncUsage.get(runId);
			if (liveEntry && liveEntry.completedAtMs === undefined) {
				liveEntry.completedAtMs = now;
			}
			// Always trigger an event-driven RPC cost sync on completion (handles RPC-spawned & scheduled runs too)
			this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);

			if (this.finalizeByRunId(runId, terminal, note, now)) {
				this.unregisterAsyncDir(runId);
				this.requestRpcSchedules();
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
				cleanSingleLine(ev.reason ?? ev.summary ?? ev.message, 48) ?? (tool ? `${tool} waiting` : "needs attention");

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
			const slashKey = `slash:${id}`;
			let changed = false;
			const task = this.tasks.get(slashKey);
			if (task) {
				const now = Date.now();
				const firstProgress = Array.isArray(data?.progress) ? asRecord(data.progress[0]) : undefined;
				const hasAuthoritativeTool =
					firstProgress !== undefined || (data !== undefined && Object.hasOwn(data, "currentTool"));
				const tool = asNonEmptyString(firstProgress?.currentTool ?? data?.currentTool);
				const toolArgs = tool
					? normalizeToolArgs(
							tool,
							firstProgress?.currentToolArgs ?? data?.currentToolArgs,
							firstProgress?.currentPath ?? data?.currentPath,
						)
					: undefined;
				if (hasAuthoritativeTool) {
					const nextStartedAt = resolveToolStartedAtMs(
						tool,
						asFiniteNumber(firstProgress?.currentToolStartedAt ?? data?.currentToolStartedAt),
						task,
						now,
					);
					const nextLong = tool
						? asNonEmptyString(firstProgress?.activityState ?? data?.activityState) === "active_long_running"
						: false;
					if (
						task.currentTool !== tool ||
						task.currentToolArgs !== toolArgs ||
						task.currentToolStartedAtMs !== nextStartedAt ||
						Boolean(task.longRunningTool) !== nextLong
					) {
						task.currentTool = tool;
						task.currentToolArgs = toolArgs;
						task.currentToolStartedAtMs = nextStartedAt;
						task.longRunningTool = nextLong;
						changed = true;
					}
				}
				const toolCount = asFiniteNumber(firstProgress?.toolCount ?? data?.toolCount);
				if (toolCount !== undefined && task.toolCount !== toolCount) {
					task.toolCount = toolCount;
					changed = true;
				}
				const turnCount = asFiniteNumber(firstProgress?.turnCount ?? data?.turnCount);
				if (turnCount !== undefined && task.turnCount !== turnCount) {
					task.turnCount = turnCount;
					changed = true;
				}
				const lastTool = extractLastRecentTool(firstProgress?.recentTools);
				if (lastTool) {
					task.lastTool = lastTool;
					changed = true;
				}
				const outTail = extractRecentOutputTail(firstProgress?.recentOutput);
				if (outTail && task.recentOutputTail !== outTail) {
					task.recentOutputTail = outTail;
					changed = true;
				}
				const progress = cleanSingleLine(firstProgress?.progressText ?? data?.progressText, 96);
				if (progress && task.progressText !== progress) {
					task.progressText = progress;
					task.progressUpdatedAtMs = now;
					changed = true;
				}
			}
			const partialUsage = data ? extractToolPartialUsage(data) : undefined;
			if (partialUsage) {
				const prev = this.liveToolUsage.get(slashKey);
				const next = maxLedger(prev, partialUsage);
				if (!ledgersEqual(prev, next)) {
					this.liveToolUsage.set(slashKey, next);
					changed = true;
				}
			}
			if (changed) this.onChange();
		});

		const handleSlashEnd = (raw: unknown) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const slashKey = `slash:${id}`;
			const clearedUsage = this.liveToolUsage.delete(slashKey);
			const terminal: SubagentTaskState = data?.isError === true || data?.success === false ? "failed" : "completed";
			const finalized = this.finalizeTask(slashKey, terminal, undefined, Date.now());
			this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			if (finalized || clearedUsage) {
				this.onChange();
			}
		};
		sub("subagent:slash:response", handleSlashEnd);
		sub("subagent:slash:cancel", (raw) => {
			const data = asRecord(raw);
			const id = data ? extractRunId(data) : undefined;
			if (!id) return;
			const slashKey = `slash:${id}`;
			const clearedUsage = this.liveToolUsage.delete(slashKey);
			const finalized = this.finalizeTask(slashKey, "stopped", undefined, Date.now());
			this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			if (finalized || clearedUsage) {
				this.onChange();
			}
		});

		// One-shot initial status, schedules, and cost query so resumed sessions reflect async/scheduled subagent usage immediately
		this.scheduleRpcSync(100);
		this.requestRpcSchedules();
		this.scheduleRpcCost(120);
		if (this.cwd) {
			this.readSchedulesFromDisk();
			this.setupScheduleWatcher();
		}
	}

	onToolStart(toolCallId: string, toolName: string, args: unknown): void {
		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;
		const rec = asRecord(args);
		const action = asNonEmptyString(rec?.action);
		if (action?.startsWith("schedule.")) {
			this.scheduleToolCallActions.set(toolCallId, action);
			return;
		}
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
					...(spec.model ? { model: spec.model, modelSource: "requested" as const } : {}),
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

		let changed = false;
		const partialUsage = extractToolPartialUsage(details);
		if (partialUsage) {
			const prev = this.liveToolUsage.get(toolCallId);
			const next = maxLedger(prev, partialUsage);
			if (!ledgersEqual(prev, next)) {
				this.liveToolUsage.set(toolCallId, next);
				changed = true;
			}
		}

		const progressList = Array.isArray(details.progress) ? details.progress : [];
		if (progressList.length === 0) {
			if (changed) this.onChange();
			return;
		}

		const now = Date.now();
		const isChain = details.mode === "chain";
		const stepTotal = isChain && progressList.length > 1 ? progressList.length : undefined;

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
			const agent = asNonEmptyString(p.agent) ?? existing?.agent ?? "subagent";
			const tool = asNonEmptyString(p.currentTool);
			const toolArgs = tool ? normalizeToolArgs(tool, p.currentToolArgs, p.currentPath) : undefined;
			const progressText = cleanSingleLine(p.progressText, 96);
			const rawSessionName = cleanSingleLine(p.sessionName, 140);
			const strippedSession = stripRepeatedAgentPrefix(rawSessionName, agent);
			const label = cleanSingleLine(p.label, 40) ?? cleanSingleLine(strippedSession, 40);
			const task = cleanSingleLine(p.task, 120);
			const modelInfo = mergeTaskModel(existing, asNonEmptyString(p.model));
			const longRunningTool = asNonEmptyString(p.activityState) === "active_long_running";
			const toolCount = asFiniteNumber(p.toolCount) ?? existing?.toolCount;
			const turnCount = asFiniteNumber(p.turnCount) ?? existing?.turnCount;
			const lastTool = extractLastRecentTool(p.recentTools) ?? existing?.lastTool;
			const recentOutputTail = extractRecentOutputTail(p.recentOutput) ?? existing?.recentOutputTail;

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
				agent,
				...modelInfo,
				label: label ?? existing?.label,
				task: task ?? existing?.task,
				stepIndex: stepTotal ? idx + 1 : existing?.stepIndex,
				stepTotal: stepTotal ?? existing?.stepTotal,
				progressText: progressText ?? existing?.progressText,
				progressUpdatedAtMs: asFiniteNumber(p.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: tool,
				currentToolArgs: tool ? toolArgs : undefined,
				currentToolStartedAtMs: resolveToolStartedAtMs(tool, asFiniteNumber(p.currentToolStartedAt), existing, now),
				longRunningTool: tool ? longRunningTool : false,
				...(toolCount !== undefined ? { toolCount } : {}),
				...(turnCount !== undefined ? { turnCount } : {}),
				...(lastTool ? { lastTool } : {}),
				...(recentOutputTail ? { recentOutputTail } : {}),
				state: existing?.state === "attention" ? "attention" : state,
				startedAtMs: existing?.startedAtMs ?? now,
				source: "tool",
			});
			changed = true;
		}

		if (changed) this.onChange();
	}

	onToolEnd(toolCallId: string, toolName: string, result: unknown, isError: boolean): void {
		const res = asRecord(result);
		const details = asRecord(res?.details);

		// Wait tools (`bg_wait` / `subagent_wait` / custom rename) settle async runs into `toolResult.usage`;
		// drop those runIds from `liveAsyncUsage` immediately to prevent any handoff double-count.
		if (Array.isArray(details?.completions) && details.completions.length > 0) {
			let settledLive = false;
			for (const compRaw of details.completions) {
				const comp = asRecord(compRaw);
				const compRunId = asNonEmptyString(comp?.runId);
				if (compRunId && this.liveAsyncUsage.delete(compRunId)) {
					settledLive = true;
				}
			}
			this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) {
				if (settledLive) this.onChange();
				return;
			}
		}

		if (!SUBAGENT_TOOL_NAME_RE.test(toolName)) return;

		const scheduleAction = this.scheduleToolCallActions.get(toolCallId);
		if (scheduleAction) {
			this.scheduleToolCallActions.delete(toolCallId);
			let changed = false;
			if (scheduleAction === "schedule.list") {
				const schedulesRec = asRecord(asRecord(details)?.schedules);
				if (Array.isArray(schedulesRec?.records)) {
					changed = this.ingestScheduleRecords(schedulesRec.records);
				}
			}
			if (this.readSchedulesFromDisk()) changed = true;
			if (!this.scheduleWatcher) this.setupScheduleWatcher();
			this.requestRpcSchedules();
			if (changed) this.onChange();
			return;
		}

		const clearedLiveUsage = this.liveToolUsage.delete(toolCallId);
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
			const removedPlaceholders = this.removeToolPlaceholders(toolCallId);
			if (removedPlaceholders || clearedLiveUsage) this.onChange();
			return;
		}

		const now = Date.now();
		const terminal: SubagentTaskState = isError ? "failed" : "completed";
		let changed = clearedLiveUsage;

		for (const [key, item] of this.tasks) {
			if (
				(item.toolCallId === toolCallId || (linkedRunId && item.runId === linkedRunId)) &&
				isActiveSubagentState(item.state)
			) {
				if (this.finalizeTask(key, terminal, undefined, now)) changed = true;
			}
		}

		this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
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

	/** Trigger an immediate refresh of schedules, background run status, and settled subagent cost (used by `/statusline refresh`). */
	refresh(): void {
		const changed = this.readSchedulesFromDisk();
		if (!this.scheduleWatcher) this.setupScheduleWatcher();
		this.scheduleRpcSync(0);
		this.requestRpcSchedules();
		this.scheduleRpcCost(0);
		if (changed) this.onChange();
	}

	/** Event-driven RPC `method: "cost"` refresh (turn settlement, branch switch, newly persisted subagent-notify). */
	refreshCost(delayMs = RPC_COST_DEBOUNCE_MS): void {
		this.scheduleRpcCost(delayMs);
	}

	/** Return settled RPC cost plus live in-flight subagent usage for deduped session accounting. */
	getCostSnapshot(nowMs = Date.now()): SubagentCostSnapshot {
		const settledRunIds = this.rpcCost?.settledRunIds;
		for (const [runId, entry] of this.liveAsyncUsage) {
			if (settledRunIds?.has(runId)) {
				this.liveAsyncUsage.delete(runId);
				continue;
			}
			if (entry.completedAtMs !== undefined && nowMs - entry.completedAtMs >= LIVE_ASYNC_HANDOFF_MS) {
				this.liveAsyncUsage.delete(runId);
			}
		}

		const fgSum = emptyUsageLedger();
		for (const ledger of this.liveToolUsage.values()) {
			addLedger(fgSum, ledger);
		}
		const inFlightAsync: Array<{ runId: string; usage: SubagentUsageLedger }> = [];
		for (const entry of this.liveAsyncUsage.values()) {
			if (ledgerHasValue(entry.usage)) {
				inFlightAsync.push({ runId: entry.runId, usage: { ...entry.usage } });
			}
		}

		return {
			...(this.rpcCost
				? {
						rpcSettled: {
							input: this.rpcCost.input,
							output: this.rpcCost.output,
							cacheRead: this.rpcCost.cacheRead,
							cacheWrite: this.rpcCost.cacheWrite,
							cost: this.rpcCost.cost,
							runs: this.rpcCost.runs,
							settledRunIds: new Set(this.rpcCost.settledRunIds),
						},
					}
				: {}),
			...(ledgerHasValue(fgSum) ? { inFlightForeground: fgSum } : {}),
			...(inFlightAsync.length > 0 ? { inFlightAsync } : {}),
			...(this.btwLedger && (!this.activeSessionId || this.btwLedger.sessionId === this.activeSessionId)
				? { btwLedger: this.btwLedger }
				: {}),
		};
	}

	reset(): void {
		this.tasks.clear();
		this.closeAllAsyncWatchers();
		this.closeScheduleWatcher();
		this.asyncDirs.clear();
		this.toolPrompts.clear();
		this.toolToRunId.clear();
		this.asyncToolCallIds.clear();
		this.scheduleToolCallActions.clear();
		this.schedules.clear();
		this.liveToolUsage.clear();
		this.liveAsyncUsage.clear();
		this.stepKeyByRunAndIndex.clear();
		this.workflowKeyToChildId.clear();
		this.eventsToolArgsCache.clear();
		this.rpcCost = undefined;
		this.btwLedger = undefined;
		this.activeSessionId = undefined;
		this.cwd = undefined;
		if (this.rpcDebounceTimer) {
			clearTimeout(this.rpcDebounceTimer);
			this.rpcDebounceTimer = undefined;
		}
		if (this.rpcCostDebounceTimer) {
			clearTimeout(this.rpcCostDebounceTimer);
			this.rpcCostDebounceTimer = undefined;
		}
		this.rpcInFlight = false;
		this.rpcResyncNeeded = false;
		this.rpcSchedulesInFlight = false;
		this.rpcCostInFlight = false;
		this.rpcCostResyncNeeded = false;
	}

	detach(): void {
		if (this.rpcDebounceTimer) {
			clearTimeout(this.rpcDebounceTimer);
			this.rpcDebounceTimer = undefined;
		}
		if (this.rpcCostDebounceTimer) {
			clearTimeout(this.rpcCostDebounceTimer);
			this.rpcCostDebounceTimer = undefined;
		}
		this.rpcCostInFlight = false;
		this.rpcCostResyncNeeded = false;
		this.closeAllAsyncWatchers();
		this.closeScheduleWatcher();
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

	getDiagnostics(): SubagentTrackerDiagnostics {
		let activeTasks = 0;
		let totalTasks = 0;
		for (const item of this.tasks.values()) {
			if (item.coordinator) continue;
			totalTasks += 1;
			if (isActiveSubagentState(item.state)) activeTasks += 1;
		}
		return {
			asyncWatchers: this.asyncWatchers.size,
			scheduleWatcherActive: this.scheduleWatcher !== undefined,
			activeTasks,
			totalTasks,
			schedulesCount: this.schedules.size,
		};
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
				...(item.model ? { model: item.model } : {}),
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
				...(item.longRunningTool ? { longRunningTool: true } : {}),
				...(item.toolCount !== undefined ? { toolCount: item.toolCount } : {}),
				...(item.turnCount !== undefined ? { turnCount: item.turnCount } : {}),
				...(item.lastTool ? { lastTool: item.lastTool } : {}),
				...(item.recentOutputTail ? { recentOutputTail: item.recentOutputTail } : {}),
				...(item.scheduleOrigin ? { scheduleOrigin: item.scheduleOrigin } : {}),
				...(item.deadlineAtMs !== undefined ? { deadlineAtMs: item.deadlineAtMs } : {}),
				...(item.wrapUpRequested ? { wrapUpRequested: true } : {}),
				...(item.budgetAlert ? { budgetAlert: item.budgetAlert } : {}),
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

		const schedules = this.buildScheduleSummary(nowMs);

		return {
			activeCount,
			attentionCount,
			items: visible,
			...(nextExpiryAtMs !== undefined ? { nextExpiryAtMs } : {}),
			...(schedules ? { schedules } : {}),
		};
	}

	// -------------------------------------------------------------------------
	// Internal Reconciliation Helpers
	// -------------------------------------------------------------------------

	private upsertTask(id: string, task: TrackedTask): void {
		this.tasks.set(id, task);
	}

	private migratePlaceholderTask(fromKey: string, toKey: string): void {
		if (!fromKey || fromKey === toKey) return;
		const old = this.tasks.get(fromKey);
		if (!old) return;
		const existingTarget = this.tasks.get(toKey);
		if (existingTarget) {
			if (!existingTarget.label && old.label) existingTarget.label = old.label;
			if (!existingTarget.phase && old.phase) existingTarget.phase = old.phase;
			if (!existingTarget.task && old.task) existingTarget.task = old.task;
		} else {
			this.tasks.set(toKey, { ...old, id: toKey });
		}
		this.tasks.delete(fromKey);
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
		item.longRunningTool = undefined;
		item.wrapUpRequested = undefined;
		item.budgetAlert = undefined;
		if (note) item.statusNote = note;
		item.endedAtMs = item.endedAtMs ?? nowMs;
		item.expiresAtMs = item.endedAtMs + retainMs;
		return true;
	}

	private finalizeByRunId(
		runId: string,
		terminal: SubagentTaskState,
		note: string | undefined,
		nowMs: number,
	): boolean {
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

		const runState = normalizeTaskState(raw.state);
		const runIsTerminal = !isActiveSubagentState(runState);
		let changed = false;

		const statusUsage = extractStatusUsage(raw);
		if (statusUsage && !this.rpcCost?.settledRunIds.has(runId)) {
			const prevEntry = this.liveAsyncUsage.get(runId);
			const nextUsage = maxLedger(prevEntry?.usage, statusUsage);
			const nextCompletedAt = runIsTerminal ? (prevEntry?.completedAtMs ?? nowMs) : prevEntry?.completedAtMs;
			if (!ledgersEqual(prevEntry?.usage, nextUsage) || prevEntry?.completedAtMs !== nextCompletedAt) {
				this.liveAsyncUsage.set(runId, {
					runId,
					usage: nextUsage,
					...(nextCompletedAt !== undefined ? { completedAtMs: nextCompletedAt } : {}),
				});
				changed = true;
			}
		} else if (runIsTerminal) {
			const prevEntry = this.liveAsyncUsage.get(runId);
			if (prevEntry && prevEntry.completedAtMs === undefined) {
				prevEntry.completedAtMs = nowMs;
			}
		}

		const steps = Array.isArray(raw.steps) ? raw.steps : [];
		if (steps.length === 0) {
			if (runIsTerminal) {
				this.unregisterAsyncDir(runId);
				this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			}
			return changed;
		}

		const isWorkflow = raw.mode === "workflow";
		const isChain = raw.mode === "chain";
		const stepTotal = isChain && steps.length > 1 ? steps.length : asFiniteNumber(raw.chainStepCount);
		const scheduleOriginRec = asRecord(raw.scheduleOrigin);
		const scheduleOrigin = cleanSingleLine(scheduleOriginRec?.name ?? scheduleOriginRec?.id, 32);
		const runStartedAt = asFiniteNumber(raw.startedAt);
		const runTimeoutMs = asFiniteNumber(raw.timeoutMs);
		const deadlineAtMs =
			asFiniteNumber(raw.deadlineAt) ??
			(runStartedAt !== undefined && runTimeoutMs !== undefined && runTimeoutMs > 0
				? runStartedAt + runTimeoutMs
				: undefined);
		const runWrapUp = raw.wrapUpRequested === true;
		const runActivityLong = asNonEmptyString(raw.activityState) === "active_long_running";

		for (let i = 0; i < steps.length; i++) {
			const step = asRecord(steps[i]);
			if (!step) continue;

			const stepRunId = asNonEmptyString(step.runId);
			const wfKey = asNonEmptyString(step.workflowKey);
			if (wfKey && stepRunId && stepRunId !== runId) {
				this.workflowKeyToChildId.set(`${runId}:${wfKey}`, stepRunId);
				this.migratePlaceholderTask(wfKey, stepRunId);
				this.migratePlaceholderTask(`${runId}:${wfKey}`, stepRunId);
			}

			const spec = inheritedSpecs?.[i] ?? inheritedSpecs?.[0];

			// Materialized async workflow children maintain their own `<childRunId>/status.json` with live tool activity
			if (isWorkflow && step.async === true && stepRunId && stepRunId !== runId) {
				this.stepKeyByRunAndIndex.set(`${runId}:${i}`, stepRunId);
				const wfLabel = cleanSingleLine(step.label, 40);
				const wfPhase = cleanSingleLine(step.phase, 28);
				const curChild = this.tasks.get(stepRunId);
				if (curChild) {
					if (!curChild.label && wfLabel) curChild.label = wfLabel;
					if (!curChild.phase && wfPhase) curChild.phase = wfPhase;
				}
				const childDir = this.asyncDirs.get(stepRunId) ?? findAsyncDirOnDisk(stepRunId);
				if (childDir) {
					this.registerAsyncDir(stepRunId, childDir);
					const childSeedSpec: ToolPromptSpec = {
						agent: asNonEmptyString(step.agent) ?? spec?.agent,
						model: asNonEmptyString(step.model) ?? spec?.model,
						label: wfLabel ?? spec?.label,
						task: spec?.task,
					};
					if (this.ingestStatusFile(stepRunId, childDir, [childSeedSpec], nowMs)) {
						changed = true;
					}
					continue;
				}
			}

			const childKey =
				(stepRunId && stepRunId !== runId ? stepRunId : undefined) ??
				asNonEmptyString(step.childId) ??
				wfKey ??
				(steps.length === 1 ? runId : `${runId}:step:${i}`);
			this.stepKeyByRunAndIndex.set(`${runId}:${i}`, childKey);
			if (childKey !== runId && steps.length === 1 && this.tasks.get(runId)?.source === "events") {
				this.migratePlaceholderTask(runId, childKey);
			}

			const state = normalizeTaskState(step.status);
			const existing = this.tasks.get(childKey);

			// Skip queued future chain steps that haven't started yet to keep the list focused on active work
			if (isChain && state === "queued" && i > (asFiniteNumber(raw.currentStep) ?? 0)) {
				continue;
			}

			const agent = asNonEmptyString(step.agent) ?? existing?.agent ?? spec?.agent ?? "subagent";
			const modelInfo = mergeTaskModel(
				existing,
				asNonEmptyString(step.model) ?? asNonEmptyString(raw.model),
				spec?.model,
			);
			const rawSessionName = cleanSingleLine(step.sessionName, 140);
			const strippedSession = stripRepeatedAgentPrefix(rawSessionName, agent);
			const explicitLabel = cleanSingleLine(step.label, 40);
			const label = explicitLabel ?? existing?.label ?? spec?.label ?? cleanSingleLine(strippedSession, 40);
			const phase = cleanSingleLine(step.phase, 28) ?? existing?.phase;
			const rawDesc = cleanSingleLine(step.description, 120);
			const sessionTaskFallback =
				strippedSession && (!label || strippedSession.toLowerCase() !== label.toLowerCase())
					? cleanSingleLine(strippedSession, 120)
					: undefined;
			const task =
				(rawDesc && rawDesc.toLowerCase() !== agent.toLowerCase() ? rawDesc : undefined) ??
				existing?.task ??
				spec?.task ??
				sessionTaskFallback;
			const tool = asNonEmptyString(step.currentTool);
			const toolStartedAtMs = resolveToolStartedAtMs(tool, asFiniteNumber(step.currentToolStartedAt), existing, nowMs);
			let toolArgs = tool ? normalizeToolArgs(tool, step.currentToolArgs, step.currentPath) : undefined;
			const rawPreviewStr = asNonEmptyString(step.currentToolArgs);
			const previewTruncated = !rawPreviewStr || rawPreviewStr.endsWith("\u2026") || rawPreviewStr.endsWith("...");
			if (tool && previewTruncated && !asNonEmptyString(step.currentPath)) {
				const cacheKey = `${runId}:${i}:${tool}:${toolStartedAtMs ?? 0}`;
				let enriched = this.eventsToolArgsCache.get(cacheKey);
				if (enriched === undefined) {
					enriched = readLiveToolArgsFromEventsTail(asyncDir, tool, i) ?? "";
					this.eventsToolArgsCache.set(cacheKey, enriched);
				}
				if (enriched.length > (toolArgs?.length ?? 0)) {
					toolArgs = enriched;
				}
			}
			const progressText = cleanSingleLine(step.progressText, 96) ?? existing?.progressText;
			const startedAtMs = asFiniteNumber(step.startedAt) ?? existing?.startedAtMs ?? runStartedAt ?? nowMs;
			const stepActivityLong = asNonEmptyString(step.activityState) === "active_long_running" || runActivityLong;
			const wrapUpRequested = step.wrapUpRequested === true || runWrapUp;
			const budgetAlert = extractBudgetAlert(step, raw);
			const resolvedScheduleOrigin = scheduleOrigin ?? existing?.scheduleOrigin;
			const resolvedDeadline = deadlineAtMs ?? existing?.deadlineAtMs;
			const toolCount = asFiniteNumber(step.toolCount ?? raw.toolCount) ?? existing?.toolCount;
			const turnCount = asFiniteNumber(step.turnCount ?? raw.turnCount) ?? existing?.turnCount;
			const lastTool = extractLastRecentTool(step.recentTools) ?? existing?.lastTool;
			const recentOutputTail = extractRecentOutputTail(step.recentOutput) ?? existing?.recentOutputTail;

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
						...modelInfo,
						label,
						phase,
						stepIndex: stepTotal && stepTotal > 1 ? i + 1 : existing?.stepIndex,
						stepTotal: stepTotal && stepTotal > 1 ? stepTotal : existing?.stepTotal,
						task,
						progressText,
						currentTool: undefined,
						currentToolArgs: undefined,
						currentToolStartedAtMs: undefined,
						longRunningTool: undefined,
						...(toolCount !== undefined ? { toolCount } : {}),
						...(turnCount !== undefined ? { turnCount } : {}),
						...(lastTool ? { lastTool } : {}),
						...(recentOutputTail ? { recentOutputTail } : {}),
						scheduleOrigin: resolvedScheduleOrigin,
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
				...modelInfo,
				label,
				phase,
				stepIndex: stepTotal && stepTotal > 1 ? i + 1 : existing?.stepIndex,
				stepTotal: stepTotal && stepTotal > 1 ? stepTotal : existing?.stepTotal,
				task,
				progressText,
				progressUpdatedAtMs: asFiniteNumber(step.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: tool,
				currentToolArgs: tool ? toolArgs : undefined,
				currentToolStartedAtMs: toolStartedAtMs,
				longRunningTool: tool ? stepActivityLong : false,
				...(toolCount !== undefined ? { toolCount } : {}),
				...(turnCount !== undefined ? { turnCount } : {}),
				...(lastTool ? { lastTool } : {}),
				...(recentOutputTail ? { recentOutputTail } : {}),
				scheduleOrigin: resolvedScheduleOrigin,
				deadlineAtMs: resolvedDeadline,
				wrapUpRequested: wrapUpRequested || undefined,
				budgetAlert,
				state: existing?.state === "attention" ? "attention" : state,
				statusNote: existing?.statusNote,
				startedAtMs,
				source: "status_file",
			});
			changed = true;
		}

		// Drop placeholder parent coordinator if we now have concrete step children
		if ((isWorkflow || steps.length > 1) && this.tasks.get(runId)?.coordinator) {
			this.tasks.delete(runId);
		}
		// Close watcher once the run itself reaches a terminal state
		if (runIsTerminal) {
			this.unregisterAsyncDir(runId);
			this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			if (scheduleOrigin) {
				this.readSchedulesFromDisk();
				this.requestRpcSchedules();
			}
		}
		return changed;
	}

	// -------------------------------------------------------------------------
	// Direct <asyncDir> fs.watch (<200ms refresh) & Project Schedule Watching
	// -------------------------------------------------------------------------

	private registerAsyncDir(runId: string, asyncDir: string): void {
		this.asyncDirs.set(runId, asyncDir);
		if (this.asyncWatchers.has(asyncDir) || !existsSync(asyncDir)) return;
		try {
			const watcher = watch(asyncDir, { persistent: false }, (_event, filename) => {
				const name = filename ? String(filename) : undefined;
				if (name && (name.endsWith(".lock") || name.endsWith(".tmp"))) return;
				if (name && name !== "status.json" && name !== "events.jsonl") return;
				const prev = this.asyncWatchTimers.get(asyncDir);
				if (prev) clearTimeout(prev);
				const timer = setTimeout(() => {
					this.asyncWatchTimers.delete(asyncDir);
					if (this.ingestStatusFile(runId, asyncDir, undefined, Date.now())) {
						this.onChange();
					}
				}, ASYNC_WATCH_DEBOUNCE_MS);
				timer.unref?.();
				this.asyncWatchTimers.set(asyncDir, timer);
			});
			watcher.on("error", () => {
				this.unwatchDir(asyncDir);
			});
			this.asyncWatchers.set(asyncDir, watcher);
		} catch {
			// Non-fatal on filesystems without fs.watch support
		}
	}

	private unregisterAsyncDir(runId: string): void {
		const asyncDir = this.asyncDirs.get(runId);
		this.asyncDirs.delete(runId);
		for (const key of this.eventsToolArgsCache.keys()) {
			if (key.startsWith(`${runId}:`)) this.eventsToolArgsCache.delete(key);
		}
		if (!asyncDir) return;
		// Keep watcher only if another active runId still points to the same asyncDir
		for (const dir of this.asyncDirs.values()) {
			if (dir === asyncDir) return;
		}
		this.unwatchDir(asyncDir);
	}

	private unwatchDir(asyncDir: string): void {
		const timer = this.asyncWatchTimers.get(asyncDir);
		if (timer) {
			clearTimeout(timer);
			this.asyncWatchTimers.delete(asyncDir);
		}
		const watcher = this.asyncWatchers.get(asyncDir);
		if (watcher) {
			this.asyncWatchers.delete(asyncDir);
			try {
				watcher.close();
			} catch {
				// ignore
			}
		}
	}

	private closeAllAsyncWatchers(): void {
		for (const timer of this.asyncWatchTimers.values()) clearTimeout(timer);
		this.asyncWatchTimers.clear();
		for (const watcher of this.asyncWatchers.values()) {
			try {
				watcher.close();
			} catch {
				// ignore
			}
		}
		this.asyncWatchers.clear();
	}

	private readSchedulesFromDisk(): boolean {
		if (!this.cwd) return false;
		const schedulesDir = join(resolve(this.cwd), ".pi", "subagents", "schedules");
		if (!existsSync(schedulesDir)) {
			if (this.schedules.size > 0) {
				this.schedules.clear();
				return true;
			}
			return false;
		}
		const found: unknown[] = [];
		try {
			for (const entry of readdirSync(schedulesDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const file = join(schedulesDir, entry.name, "schedule.json");
				if (!existsSync(file)) continue;
				try {
					found.push(JSON.parse(readFileSync(file, "utf8")));
				} catch {
					// Skip malformed/mid-write schedule file
				}
			}
		} catch {
			return false;
		}
		return this.ingestScheduleRecords(found);
	}

	private setupScheduleWatcher(): void {
		this.closeScheduleWatcher();
		if (!this.cwd) return;
		const schedulesDir = join(resolve(this.cwd), ".pi", "subagents", "schedules");
		if (!existsSync(schedulesDir)) return;
		const onFsEvent = (_event: string, filename: string | Buffer | null) => {
			const name = typeof filename === "string" ? filename : filename?.toString("utf8");
			if (name && (name.endsWith(".lock") || name.endsWith(".tmp"))) return;
			if (this.scheduleWatchTimer) clearTimeout(this.scheduleWatchTimer);
			this.scheduleWatchTimer = setTimeout(() => {
				this.scheduleWatchTimer = undefined;
				if (this.readSchedulesFromDisk()) this.onChange();
			}, 150);
			this.scheduleWatchTimer.unref?.();
		};
		try {
			this.scheduleWatcher = watch(schedulesDir, { persistent: false, recursive: true }, onFsEvent);
			this.scheduleWatcher.on("error", () => this.closeScheduleWatcher());
		} catch {
			try {
				this.scheduleWatcher = watch(schedulesDir, { persistent: false }, onFsEvent);
				this.scheduleWatcher.on("error", () => this.closeScheduleWatcher());
			} catch {
				// Non-fatal
			}
		}
	}

	private closeScheduleWatcher(): void {
		if (this.scheduleWatchTimer) {
			clearTimeout(this.scheduleWatchTimer);
			this.scheduleWatchTimer = undefined;
		}
		if (this.scheduleWatcher) {
			try {
				this.scheduleWatcher.close();
			} catch {
				// ignore
			}
			this.scheduleWatcher = undefined;
		}
	}

	private ingestScheduleRecords(records: readonly unknown[]): boolean {
		const nextMap = new Map<string, ScheduleEntry>();
		for (const raw of records) {
			const parsed = parseScheduleRecord(raw);
			if (parsed) nextMap.set(parsed.id, parsed);
		}
		let changed = nextMap.size !== this.schedules.size;
		if (!changed) {
			for (const [id, entry] of nextMap) {
				const prev = this.schedules.get(id);
				if (
					!prev ||
					prev.name !== entry.name ||
					prev.paused !== entry.paused ||
					prev.activeRunId !== entry.activeRunId ||
					prev.nextRunAtMs !== entry.nextRunAtMs
				) {
					changed = true;
					break;
				}
			}
		}
		if (changed) {
			this.schedules.clear();
			for (const [id, entry] of nextMap) this.schedules.set(id, entry);
		}
		return changed;
	}

	private buildScheduleSummary(nowMs: number): ScheduleSummary | undefined {
		if (this.schedules.size === 0) return undefined;
		let activeCount = 0;
		let pausedCount = 0;
		let runningCount = 0;
		let nextName: string | undefined;
		let nextRunAtMs: number | undefined;

		for (const sched of this.schedules.values()) {
			if (sched.paused) {
				pausedCount += 1;
				continue;
			}
			activeCount += 1;
			if (sched.activeRunId) runningCount += 1;
			if (sched.nextRunAtMs !== undefined && sched.nextRunAtMs > nowMs - 60_000) {
				if (nextRunAtMs === undefined || sched.nextRunAtMs < nextRunAtMs) {
					nextRunAtMs = sched.nextRunAtMs;
					nextName = sched.name;
				}
			}
		}

		if (activeCount === 0 && pausedCount === 0) return undefined;
		return {
			activeCount,
			pausedCount,
			runningCount,
			...(nextName ? { nextName } : {}),
			...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
		};
	}

	private requestRpcSchedules(): void {
		const events = this.events;
		if (!events || this.rpcSchedulesInFlight) return;
		this.rpcSchedulesInFlight = true;

		const requestId = `sl-sched-${randomUUID()}`;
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
			this.rpcSchedulesInFlight = false;
		};

		const maybeUnsub = events.on(replyChannel, (raw) => {
			const reply = asRecord(raw);
			if (reply?.success === true) {
				const schedulesRec = asRecord(asRecord(asRecord(reply.data)?.details)?.schedules);
				if (Array.isArray(schedulesRec?.records)) {
					if (!this.scheduleWatcher) this.setupScheduleWatcher();
					if (this.ingestScheduleRecords(schedulesRec.records)) {
						this.onChange();
					}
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
				method: "manage",
				params: { action: "schedule.list" },
				source: { extension: "statusline" },
			});
		} catch {
			finish();
		}
	}

	/** Coalesced in-process RPC `cost` fetch (strictly event-driven; never called on a polling timer). */
	private scheduleRpcCost(delayMs: number): void {
		if (!this.events) return;
		if (this.rpcCostInFlight) {
			this.rpcCostResyncNeeded = true;
			return;
		}
		if (this.rpcCostDebounceTimer) clearTimeout(this.rpcCostDebounceTimer);
		if (delayMs <= 0) {
			this.rpcCostDebounceTimer = undefined;
			this.requestRpcCost();
			return;
		}
		this.rpcCostDebounceTimer = setTimeout(() => {
			this.rpcCostDebounceTimer = undefined;
			this.requestRpcCost();
		}, delayMs);
		this.rpcCostDebounceTimer.unref?.();
	}

	private requestRpcCost(): void {
		const events = this.events;
		if (!events || this.rpcCostInFlight) return;
		this.rpcCostInFlight = true;

		const requestId = `sl-cost-${randomUUID()}`;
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
			this.rpcCostInFlight = false;
			if (this.rpcCostResyncNeeded && this.events) {
				this.rpcCostResyncNeeded = false;
				this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
			}
		};

		const maybeUnsub = events.on(replyChannel, (raw) => {
			const reply = asRecord(raw);
			if (reply?.success === true) {
				const data = asRecord(reply.data);
				if (data && this.ingestRpcCost(data)) {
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
				method: "cost",
				params: {},
				source: { extension: "statusline" },
			});
		} catch {
			finish();
		}
	}

	private ingestRpcCost(data: Record<string, unknown>): boolean {
		const childTotal = parseUsageFields(data.childTotal);
		const children = Array.isArray(data.children) ? data.children : [];
		const settledRunIds = new Set<string>();
		for (const childRaw of children) {
			const child = asRecord(childRaw);
			const runId = asNonEmptyString(child?.runId);
			if (runId) settledRunIds.add(runId);
		}

		let prunedLive = false;
		for (const runId of settledRunIds) {
			if (this.liveAsyncUsage.delete(runId)) prunedLive = true;
		}

		const next: (SubagentUsageLedger & { settledRunIds: Set<string> }) | undefined = childTotal
			? {
					...childTotal,
					runs: children.length > 0 ? children.length : 1,
					settledRunIds,
				}
			: settledRunIds.size > 0
				? { ...emptyUsageLedger(), runs: children.length, settledRunIds }
				: undefined;

		const prev = this.rpcCost;
		const sameLedger = ledgersEqual(prev, next);
		let sameRunIds = (prev?.settledRunIds.size ?? 0) === (next?.settledRunIds.size ?? 0);
		if (sameRunIds && prev && next) {
			for (const id of next.settledRunIds) {
				if (!prev.settledRunIds.has(id)) {
					sameRunIds = false;
					break;
				}
			}
		}

		if (sameLedger && sameRunIds) {
			return prunedLive;
		}
		this.rpcCost = next;
		return true;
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
		const hasAuthoritativeSnapshot = snapshot !== undefined && Array.isArray(snapshot.runs);
		const runs = hasAuthoritativeSnapshot ? (snapshot.runs as unknown[]) : [];
		const seenActiveIds = new Set<string>();
		const seenActiveRunIds = new Set<string>();
		let changed = false;

		const resolveCanonicalRpcId = (
			rawId: string,
			parentCtx?: { runId: string; kind?: string; siblingCount: number },
		): string => {
			if (!parentCtx) return rawId;
			const stepMatch = /^step:(\d+)$/.exec(rawId);
			if (stepMatch) {
				const stepIdx = Number(stepMatch[1]);
				return (
					this.stepKeyByRunAndIndex.get(`${parentCtx.runId}:${stepIdx}`) ??
					(parentCtx.kind === "subagent" && parentCtx.siblingCount === 1 && stepIdx === 0
						? parentCtx.runId
						: `${parentCtx.runId}:step:${stepIdx}`)
				);
			}
			if (parentCtx.kind === "workflow") {
				const mapped = this.workflowKeyToChildId.get(`${parentCtx.runId}:${rawId}`);
				if (mapped) return mapped;
			}
			return rawId;
		};

		const syncDiskForRun = (candidateRunId: string): void => {
			const knownDir = this.asyncDirs.get(candidateRunId);
			if (knownDir) {
				if (this.ingestStatusFile(candidateRunId, knownDir, undefined, nowMs)) {
					changed = true;
				}
				return;
			}
			const discoveredDir = findAsyncDirOnDisk(candidateRunId);
			if (discoveredDir) {
				this.registerAsyncDir(candidateRunId, discoveredDir);
				if (this.ingestStatusFile(candidateRunId, discoveredDir, undefined, nowMs)) {
					changed = true;
				}
			}
		};

		const walkNode = (nodeRaw: unknown, parentCtx?: { runId: string; kind?: string; siblingCount: number }): void => {
			const node = asRecord(nodeRaw);
			if (!node) return;
			const rawId = asNonEmptyString(node.id);
			if (!rawId) return;

			const kind = asNonEmptyString(node.kind);
			const children = Array.isArray(node.children) ? node.children : [];
			const parentRunId = parentCtx?.runId;
			if (parentRunId && !this.asyncDirs.has(parentRunId)) {
				syncDiskForRun(parentRunId);
			}

			const id = resolveCanonicalRpcId(rawId, parentCtx);
			const runId = parentRunId ?? id;

			// Reload recovery & disk refresh: prefer authoritative `<asyncDir>/status.json` whenever available on disk
			if (!rawId.startsWith("step:")) {
				syncDiskForRun(id);
			}

			// Recurse into child step/nested nodes; skip container workflow/subagent shells that have children
			if (children.length > 0 && (kind === "workflow" || kind === "subagent")) {
				seenActiveRunIds.add(runId);
				for (const child of children) {
					walkNode(child, { runId, kind, siblingCount: children.length });
				}
				if (this.tasks.get(id)?.coordinator) this.tasks.delete(id);
				return;
			}
			if (kind === "workflow") {
				seenActiveRunIds.add(runId);
				return;
			}

			const state = normalizeTaskState(node.state);
			const existing = this.tasks.get(id);
			const fromStatusFile = existing?.source === "status_file";
			const activity = asRecord(node.activity);
			const tool = asNonEmptyString(activity?.currentTool);
			const longRunningTool = asNonEmptyString(activity?.state) === "active_long_running";
			const toolCount = asFiniteNumber(activity?.toolCount) ?? existing?.toolCount;
			const turnCount = asFiniteNumber(activity?.turnCount) ?? existing?.turnCount;
			const progressText = cleanSingleLine(node.progressText, 96) ?? existing?.progressText;
			const agent = asNonEmptyString(node.agent) ?? existing?.agent ?? cleanSingleLine(node.label, 40) ?? "subagent";
			const modelInfo = mergeTaskModel(existing, asNonEmptyString(node.model));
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
						runId: existing?.runId ?? runId,
						agent,
						...modelInfo,
						label,
						progressText,
						currentTool: undefined,
						currentToolArgs: undefined,
						currentToolStartedAtMs: undefined,
						longRunningTool: undefined,
						...(toolCount !== undefined ? { toolCount } : {}),
						...(turnCount !== undefined ? { turnCount } : {}),
						state,
						startedAtMs,
						endedAtMs,
						expiresAtMs: endedAtMs + retainMs,
						source: fromStatusFile ? "status_file" : "rpc",
					});
					changed = true;
				} else if (existing) {
					this.tasks.delete(id);
					changed = true;
				}
				return;
			}

			seenActiveIds.add(id);
			seenActiveRunIds.add(runId);
			if (existing?.runId) seenActiveRunIds.add(existing.runId);

			// `asyncSnapshot` omits `currentToolArgs`; when `<asyncDir>/status.json` owns this item, keep its rich tool state.
			const resolvedTool = fromStatusFile ? existing.currentTool : tool;
			const resolvedToolArgs = fromStatusFile
				? existing.currentToolArgs
				: tool && tool === existing?.currentTool
					? existing.currentToolArgs
					: undefined;
			const resolvedToolStartedAt = fromStatusFile
				? existing.currentToolStartedAtMs
				: resolveToolStartedAtMs(tool, asFiniteNumber(activity?.currentToolStartedAt), existing, nowMs);
			const resolvedLongRunning = fromStatusFile ? Boolean(existing.longRunningTool) : tool ? longRunningTool : false;

			this.upsertTask(id, {
				...(existing ?? {}),
				id,
				runId: existing?.runId ?? runId,
				agent,
				...modelInfo,
				label,
				progressText,
				progressUpdatedAtMs: asFiniteNumber(node.progressUpdatedAt) ?? existing?.progressUpdatedAtMs,
				currentTool: resolvedTool,
				currentToolArgs: resolvedTool ? resolvedToolArgs : undefined,
				currentToolStartedAtMs: resolvedTool ? resolvedToolStartedAt : undefined,
				longRunningTool: resolvedTool ? resolvedLongRunning : false,
				...(toolCount !== undefined ? { toolCount } : {}),
				...(turnCount !== undefined ? { turnCount } : {}),
				state: existing?.state === "attention" ? "attention" : state,
				startedAtMs,
				source: fromStatusFile ? "status_file" : "rpc",
			});
			changed = true;

			for (const child of children) {
				walkNode(child, { runId, kind, siblingCount: children.length });
			}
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
				seenActiveIds.add(key);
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

		// Authoritative stale reconciliation: retire zombie async tasks missing from snapshot after launch grace window
		if (hasAuthoritativeSnapshot) {
			for (const [key, item] of [...this.tasks.entries()]) {
				if (item.source === "tool" || item.source === "slash") continue;
				if (!isActiveSubagentState(item.state)) continue;
				if (seenActiveIds.has(item.id) || (item.runId && seenActiveRunIds.has(item.runId))) continue;
				if (nowMs - item.startedAtMs < STALE_RECONCILE_GRACE_MS) continue;

				// Re-check disk status.json once before retiring so we preserve final failed/completed status
				const asyncDir = item.asyncDir ?? (item.runId ? this.asyncDirs.get(item.runId) : undefined);
				if (asyncDir && item.runId) {
					this.ingestStatusFile(item.runId, asyncDir, undefined, nowMs);
					const refreshed = this.tasks.get(key);
					if (!refreshed || !isActiveSubagentState(refreshed.state)) {
						changed = true;
						continue;
					}
				}
				if (this.finalizeTask(key, "completed", undefined, nowMs)) {
					if (item.runId) {
						this.unregisterAsyncDir(item.runId);
						const liveEntry = this.liveAsyncUsage.get(item.runId);
						if (liveEntry && liveEntry.completedAtMs === undefined) {
							liveEntry.completedAtMs = nowMs;
						}
						this.scheduleRpcCost(RPC_COST_DEBOUNCE_MS);
					}
					changed = true;
				}
			}
		}

		return changed;
	}
}
