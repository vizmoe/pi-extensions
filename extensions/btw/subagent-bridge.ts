import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Context, Model, Usage } from "@earendil-works/pi-ai";
import type { EventBus, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	addBtwUsage,
	type BtwDebateTransport,
	type BtwExchangeEntry,
	type BtwThreadRecord,
	type BtwUsageTotals,
	emptyBtwUsage,
	truncateAscii,
} from "./types.ts";

export const SUBAGENT_RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
export const SUBAGENT_RPC_READY_EVENT = "subagents:rpc:v1:ready";
export const SUBAGENT_RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";

export interface SubagentRpcReply<T = Record<string, unknown>> {
	version: number;
	requestId: string;
	success: boolean;
	data?: T;
	error?: { code?: string; message?: string };
}

export interface SubagentLifecycleEvent {
	kind: "async-started" | "child-status" | "jobs-changed" | "async-complete" | "process-terminal";
	runId?: string;
	asyncDir?: string;
	state?: string;
	text?: string;
	raw: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractRunIdFromRecord(rec: Record<string, unknown> | undefined): string | undefined {
	if (!rec) return undefined;
	const direct =
		asNonEmptyString(rec.runId) ??
		asNonEmptyString(rec.asyncId) ??
		asNonEmptyString(rec.id) ??
		asNonEmptyString(rec.targetRunId);
	if (direct) return direct;
	const details = asRecord(rec.details);
	if (details) {
		return asNonEmptyString(details.runId) ?? asNonEmptyString(details.asyncId) ?? asNonEmptyString(details.id);
	}
	return undefined;
}

function extractAsyncDirFromRecord(rec: Record<string, unknown> | undefined): string | undefined {
	if (!rec) return undefined;
	const direct = asNonEmptyString(rec.asyncDir) ?? asNonEmptyString(rec.dir);
	if (direct) return direct;
	const details = asRecord(rec.details);
	return details ? (asNonEmptyString(details.asyncDir) ?? asNonEmptyString(details.dir)) : undefined;
}

function usageToTotals(usage: Usage | undefined): BtwUsageTotals {
	if (!usage) return emptyBtwUsage();
	return {
		input: Math.max(0, usage.input ?? 0),
		output: Math.max(0, usage.output ?? 0),
		cacheRead: Math.max(0, usage.cacheRead ?? 0),
		cacheWrite: Math.max(0, usage.cacheWrite ?? 0),
		cost: Math.max(0, usage.cost?.total ?? 0),
		turns: 1,
	};
}

/**
 * Zero-subprocess client for `pi-subagents` in-process EventBus RPC (`subagents:rpc:v1:*`).
 */
export class SubagentRpcClient {
	private readonly events: EventBus;
	private ready = false;
	private readonly unsubs: Array<() => void> = [];
	private readonly lifecycleListeners = new Set<(event: SubagentLifecycleEvent) => void>();

	constructor(events: EventBus) {
		this.events = events;
		const sub = (channel: string, handler: (raw: unknown) => void) => {
			const unsub = this.events.on(channel, handler);
			if (typeof unsub === "function") this.unsubs.push(unsub);
		};

		sub(SUBAGENT_RPC_READY_EVENT, () => {
			this.ready = true;
		});

		const forward = (kind: SubagentLifecycleEvent["kind"]) => (raw: unknown) => {
			const rec = asRecord(raw) ?? {};
			const ev: SubagentLifecycleEvent = {
				kind,
				runId: extractRunIdFromRecord(rec),
				asyncDir: extractAsyncDirFromRecord(rec),
				state: asNonEmptyString(rec.state) ?? asNonEmptyString(rec.status),
				text: asNonEmptyString(rec.output) ?? asNonEmptyString(rec.summary) ?? asNonEmptyString(rec.error),
				raw: rec,
			};
			for (const listener of this.lifecycleListeners) {
				try {
					listener(ev);
				} catch {
					// Keep EventBus listeners isolated
				}
			}
		};

		sub("subagent:async-started", forward("async-started"));
		sub("subagent:child-status", forward("child-status"));
		sub("subagent:jobs-changed", forward("jobs-changed"));
		sub("subagent:async-complete", forward("async-complete"));
		sub("subagent:process-terminal", forward("process-terminal"));
	}

	isReadyHint(): boolean {
		return this.ready;
	}

	onLifecycle(listener: (event: SubagentLifecycleEvent) => void): () => void {
		this.lifecycleListeners.add(listener);
		return () => {
			this.lifecycleListeners.delete(listener);
		};
	}

	request<T = Record<string, unknown>>(
		method: "ping" | "status" | "spawn" | "steer" | "interrupt" | "stop" | "resume" | "cost",
		params?: Record<string, unknown>,
		timeoutMs = 2_500,
	): Promise<SubagentRpcReply<T>> {
		return new Promise<SubagentRpcReply<T>>((resolve) => {
			const requestId = randomUUID();
			const replyChannel = `${SUBAGENT_RPC_REPLY_PREFIX}${requestId}`;
			let settled = false;
			let unsub: (() => void) | undefined;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				unsub?.();
				resolve({
					version: 1,
					requestId,
					success: false,
					error: {
						code: "timeout",
						message: `pi-subagents RPC "${method}" timed out after ${timeoutMs}ms (is pi-subagents installed and loaded?)`,
					},
				});
			}, timeoutMs);
			timer.unref?.();

			unsub = this.events.on(replyChannel, (raw: unknown) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				unsub?.();
				const rec = asRecord(raw);
				if (!rec) {
					resolve({
						version: 1,
						requestId,
						success: false,
						error: { code: "malformed_reply", message: "Malformed pi-subagents RPC reply." },
					});
					return;
				}
				this.ready = true;
				resolve({
					version: typeof rec.version === "number" ? rec.version : 1,
					requestId: asNonEmptyString(rec.requestId) ?? requestId,
					success: rec.success === true,
					...(rec.data !== undefined ? { data: rec.data as T } : {}),
					...(asRecord(rec.error) ? { error: rec.error as { code?: string; message?: string } } : {}),
				});
			});

			this.events.emit(SUBAGENT_RPC_REQUEST_EVENT, {
				version: 1,
				requestId,
				method,
				...(params ? { params } : {}),
			});
		});
	}

	async isAvailable(timeoutMs = 800): Promise<boolean> {
		const res = await this.request("ping", undefined, timeoutMs);
		return res.success;
	}

	async spawn(
		params: Record<string, unknown>,
		timeoutMs = 6_000,
	): Promise<{
		ok: boolean;
		runId?: string;
		asyncDir?: string;
		text?: string;
		error?: string;
	}> {
		const res = await this.request("spawn", params, timeoutMs);
		if (!res.success) {
			return { ok: false, error: res.error?.message ?? "Subagent RPC spawn failed." };
		}
		const data = asRecord(res.data);
		return {
			ok: true,
			runId: extractRunIdFromRecord(data),
			asyncDir: extractAsyncDirFromRecord(data),
			text: asNonEmptyString(data?.text),
		};
	}

	async steer(
		runId: string,
		message: string,
		mode: "steer" | "follow_up" | "auto" = "auto",
	): Promise<{
		ok: boolean;
		text?: string;
		error?: string;
	}> {
		const res = await this.request("steer", { id: runId, message, mode }, 4_000);
		if (!res.success) {
			return { ok: false, error: res.error?.message ?? "Subagent RPC steer failed." };
		}
		return { ok: true, text: asNonEmptyString(asRecord(res.data)?.text) };
	}

	async resume(
		runId: string,
		message: string,
	): Promise<{
		ok: boolean;
		runId?: string;
		asyncDir?: string;
		text?: string;
		error?: string;
	}> {
		const res = await this.request("resume", { id: runId, message }, 6_000);
		if (!res.success) {
			return { ok: false, error: res.error?.message ?? "Subagent RPC resume failed." };
		}
		const data = asRecord(res.data);
		return {
			ok: true,
			runId: extractRunIdFromRecord(data) ?? runId,
			asyncDir: extractAsyncDirFromRecord(data),
			text: asNonEmptyString(data?.text),
		};
	}

	async stop(runId: string): Promise<{ ok: boolean; error?: string }> {
		const res = await this.request("stop", { id: runId }, 4_000);
		if (!res.success) {
			return { ok: false, error: res.error?.message ?? "Subagent RPC stop failed." };
		}
		return { ok: true };
	}

	async status(
		runId: string,
		lines = 40,
	): Promise<{ ok: boolean; text?: string; details?: Record<string, unknown>; error?: string }> {
		const res = await this.request("status", { id: runId, lines }, 3_000);
		if (!res.success) {
			return { ok: false, error: res.error?.message ?? "Subagent RPC status failed." };
		}
		const data = asRecord(res.data);
		return {
			ok: true,
			text: asNonEmptyString(data?.text),
			details: asRecord(data?.details),
		};
	}

	dispose(): void {
		for (const unsub of this.unsubs) {
			try {
				unsub();
			} catch {
				// Ignore cleanup errors
			}
		}
		this.unsubs.length = 0;
		this.lifecycleListeners.clear();
	}
}

export interface PromotionOptions {
	agent: string;
	goal?: string;
	worktree: boolean;
	overlapReason?: string;
	overlapFiles?: readonly string[];
	modelSpec?: string;
	preferForkContext: boolean;
}

/**
 * Construct a Stateful Handoff payload transferring the BTW sidechain's accumulated context,
 * anchor provenance, and operator objective to a write-capable `pi-subagents` run.
 */
export function buildPromotionHandoffTask(thread: BtwThreadRecord, options: PromotionOptions): string {
	const sections: string[] = [
		`Promoted from read-only BTW sidechain "${thread.title ?? thread.id}" (thread=${thread.id}, parentSession=${thread.anchor.parentSessionId}, anchorLeaf=${thread.anchor.anchorLeafId ?? "root"}).`,
	];

	if (options.goal?.trim()) {
		sections.push(`## Objective\n${options.goal.trim()}`);
	}

	if (options.worktree) {
		const detail = options.overlapReason ? ` (${options.overlapReason})` : "";
		sections.push(
			`## Workspace Isolation\nRunning in a managed git worktree${detail}. Keep changes clean and report modified paths.`,
		);
	} else if (options.overlapFiles && options.overlapFiles.length > 0) {
		sections.push(
			`## Concurrency Warning\nMain session recently touched: ${options.overlapFiles.join(", ")}. Avoid clobbering concurrent edits.`,
		);
	}

	const transcriptLines: string[] = [];
	for (const ex of thread.exchanges) {
		const label = ex.debateSpeaker ? `${ex.role}(${ex.debateSpeaker})` : ex.role;
		transcriptLines.push(`### ${label}\n${ex.text.trim()}`);
	}
	if (transcriptLines.length > 0) {
		sections.push(`## Inherited BTW Sidechain Transcript\n${truncateAscii(transcriptLines.join("\n\n"), 16_000)}`);
	}

	return sections.join("\n\n");
}

export async function promoteBtwToSubagent(
	rpc: SubagentRpcClient,
	thread: BtwThreadRecord,
	options: PromotionOptions,
): Promise<{
	ok: boolean;
	runId?: string;
	asyncDir?: string;
	text?: string;
	error?: string;
}> {
	const task = buildPromotionHandoffTask(thread, options);
	const label = truncateAscii(thread.title ?? `btw-${thread.id.slice(-6)}`, 64);

	const params: Record<string, unknown> = {
		agent: options.agent,
		task,
		label,
		context: options.preferForkContext && thread.anchor.parentSessionFile ? "fork" : "fresh",
		...(options.worktree ? { worktree: true } : {}),
		...(options.modelSpec ? { model: options.modelSpec } : {}),
	};

	return rpc.spawn(params);
}

/**
 * Read final output text from a `pi-subagents` async run directory (`status.json`) without spawning any process.
 */
export function readPromotedRunOutput(asyncDir: string | undefined):
	| {
			state?: string;
			output?: string;
			error?: string;
	  }
	| undefined {
	if (!asyncDir) return undefined;
	const statusPath = join(asyncDir, "status.json");
	if (!existsSync(statusPath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
		const state = asNonEmptyString(raw.state) ?? asNonEmptyString(raw.status);
		let output = asNonEmptyString(raw.output) ?? asNonEmptyString(raw.finalOutput);
		if (!output && Array.isArray(raw.steps)) {
			for (let i = raw.steps.length - 1; i >= 0; i--) {
				const step = asRecord(raw.steps[i]);
				const stepOut = asNonEmptyString(step?.output) ?? asNonEmptyString(step?.finalOutput);
				if (stepOut) {
					output = stepOut;
					break;
				}
			}
		}
		const error = asNonEmptyString(raw.error);
		return { state, output, error };
	} catch {
		return undefined;
	}
}

export interface MultiModelDebateScriptOptions {
	topic: string;
	contextBrief: string;
	models: readonly string[];
	rounds: number;
	agent?: string;
	synthesizerModel?: string;
}

/**
 * Generate a bounded `pi-subagents` rolling workflow script for Multi-Agent Debate across
 * heterogeneous models (`runs.all` Round 1 independent positions -> Round 2..N cross-critique -> synthesis).
 */
export function buildMultiModelDebateScript(options: MultiModelDebateScriptOptions): string {
	const models = options.models.filter((m) => m.trim().length > 0);
	const rounds = Math.max(1, Math.min(5, Math.round(options.rounds)));
	const agent = options.agent?.trim() || "oracle";
	const synthModel = options.synthesizerModel?.trim() || models[0];

	return [
		`const topic = ${JSON.stringify(options.topic)};`,
		`const brief = ${JSON.stringify(options.contextBrief)};`,
		`const models = ${JSON.stringify(models)};`,
		`const rounds = ${JSON.stringify(rounds)};`,
		`const agentName = ${JSON.stringify(agent)};`,
		`const synthModel = ${JSON.stringify(synthModel)};`,
		`const transcript = [];`,
		`let latestByModel = {};`,
		`for (let r = 1; r <= rounds; r++) {`,
		`  const specs = models.map((model, idx) => {`,
		`    const peerSummary = r === 1 ? "" : "\\n\\n## Peer Positions From Round " + (r - 1) + "\\n" + models.filter((m) => m !== model).map((m) => "### " + m + "\\n" + (latestByModel[m] || "(no response)")).join("\\n\\n");`,
		`    const prompt = r === 1`,
		`      ? "You are participant #" + (idx + 1) + " (" + model + ") in a read-only multi-model technical debate.\\nProvide a concise, evidence-grounded position, key risks, and explicit recommendation.\\n\\n" + brief`,
		`      : "Round " + r + " cross-examination (" + model + "). Critique peer positions directly: name concrete flaws, hidden assumptions, where you agree, and whether you revise your recommendation.\\n\\nTopic: " + topic + peerSummary;`,
		`    return { key: "r" + r + "-m" + idx, agent: agentName, model, context: "fresh", task: prompt };`,
		`  });`,
		`  const results = await runs.all(specs);`,
		`  const roundEntries = [];`,
		`  for (let idx = 0; idx < models.length; idx++) {`,
		`    const model = models[idx];`,
		`    const res = results[idx];`,
		`    const text = res && res.output ? String(res.output).trim() : (res && res.error ? "[error: " + res.error + "]" : "(empty)");`,
		`    latestByModel[model] = text;`,
		`    roundEntries.push({ round: r, model, ok: Boolean(res && res.ok), output: text });`,
		`  }`,
		`  transcript.push(...roundEntries);`,
		`}`,
		`const synthTask = "Synthesize this multi-model debate into: 1) Consensus, 2) Unresolved Disagreements, 3) Recommended Decision & Next Step.\\n\\nTopic: " + topic + "\\n\\n" + transcript.map((e) => "[Round " + e.round + " | " + e.model + "]\\n" + e.output).join("\\n\\n");`,
		`const synthesis = await runs.run("synthesis", { agent: agentName, model: synthModel, context: "fresh", task: synthTask });`,
		`return { topic, models, rounds, transcript, synthesis: synthesis && synthesis.output ? synthesis.output : "" };`,
	].join("\n");
}

export interface DirectDebateModel {
	label: string;
	model: Model<Api>;
}

export interface DirectDebateResult {
	entries: BtwExchangeEntry[];
	synthesis: BtwExchangeEntry | undefined;
	usage: BtwUsageTotals;
}

export interface DirectDebateCallbacks {
	onSpeakerStart?: (round: number, speaker: string) => void;
	onSpeakerDelta?: (round: number, speaker: string, text: string) => void;
	onSpeakerDone?: (entry: BtwExchangeEntry) => void;
}

/**
 * Direct in-process streaming Multi-Model Debate via `ModelRegistry.streamSimple`.
 * Zero subprocesses, streams every round live into the BTW dual-workspace pane, and tracks exact per-model usage.
 */
export async function runDirectMultiModelDebate(options: {
	modelRegistry: Pick<ModelRegistry, "streamSimple">;
	models: readonly DirectDebateModel[];
	topic: string;
	contextBrief: string;
	rounds: number;
	signal?: AbortSignal;
	callbacks?: DirectDebateCallbacks;
}): Promise<DirectDebateResult> {
	const totalUsage = emptyBtwUsage();
	const entries: BtwExchangeEntry[] = [];
	const latestBySpeaker = new Map<string, string>();
	const rounds = Math.max(1, Math.min(5, Math.round(options.rounds)));

	const runSpeaker = async (
		round: number,
		speaker: DirectDebateModel,
		systemPrompt: string,
		userPrompt: string,
	): Promise<BtwExchangeEntry> => {
		options.callbacks?.onSpeakerStart?.(round, speaker.label);
		const context: Context = {
			systemPrompt,
			messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
		};

		let accumulated = "";
		let finalUsage: Usage | undefined;

		try {
			const stream = options.modelRegistry.streamSimple(speaker.model, context, {
				signal: options.signal,
			});
			for await (const ev of stream) {
				if (options.signal?.aborted) break;
				if (ev.type === "text_delta") {
					accumulated += ev.delta;
					options.callbacks?.onSpeakerDelta?.(round, speaker.label, accumulated);
				} else if (ev.type === "done") {
					finalUsage = ev.message.usage;
					if (!accumulated) {
						accumulated = ev.message.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map((b) => b.text)
							.join("\n");
					}
				} else if (ev.type === "error") {
					finalUsage = ev.error.usage;
					const errMsg = ev.error.errorMessage || "stream error";
					accumulated = accumulated ? `${accumulated}\n[error: ${errMsg}]` : `[error: ${errMsg}]`;
				}
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			accumulated = accumulated ? `${accumulated}\n[error: ${msg}]` : `[error: ${msg}]`;
		}

		const turnUsage = usageToTotals(finalUsage);
		addBtwUsage(totalUsage, turnUsage);

		const entry: BtwExchangeEntry = {
			id: `deb-${randomUUID().slice(0, 8)}`,
			timestamp: Date.now(),
			role: "debate_round",
			debateSpeaker: speaker.label,
			debateRound: round,
			model: speaker.model.id,
			provider: speaker.model.provider,
			text: accumulated.trim() || "(empty response)",
			usage: turnUsage,
		};
		options.callbacks?.onSpeakerDone?.(entry);
		return entry;
	};

	for (let round = 1; round <= rounds; round++) {
		if (options.signal?.aborted) break;
		const roundPromises = options.models.map((speaker) => {
			const systemPrompt =
				"You are participating in a concise, rigorous multi-model technical debate inside Pi BTW. " +
				"Be direct, state concrete tradeoffs, challenge weak assumptions, and avoid filler.";
			let userPrompt: string;
			if (round === 1) {
				userPrompt = `${options.contextBrief}\n\nProvide your independent analysis, key risks, and concrete recommendation.`;
			} else {
				const peerBlocks: string[] = [];
				for (const other of options.models) {
					if (other.label === speaker.label) continue;
					peerBlocks.push(`### ${other.label}\n${latestBySpeaker.get(other.label) ?? "(no response)"}`);
				}
				const selfPrior = latestBySpeaker.get(speaker.label) ?? "";
				userPrompt = [
					`Topic: ${options.topic}`,
					`## Your Round ${round - 1} Position\n${selfPrior}`,
					`## Peer Positions (Round ${round - 1})\n${peerBlocks.join("\n\n")}`,
					`Round ${round} Cross-Examination: pinpoint concrete errors or blind spots in peer positions, note where they persuaded you, and state your updated recommendation.`,
				].join("\n\n");
			}
			return runSpeaker(round, speaker, systemPrompt, userPrompt);
		});

		const roundResults = await Promise.all(roundPromises);
		for (const entry of roundResults) {
			entries.push(entry);
			if (entry.debateSpeaker) {
				latestBySpeaker.set(entry.debateSpeaker, entry.text);
			}
		}
	}

	let synthesis: BtwExchangeEntry | undefined;
	const synthTarget = options.models[0];
	if (synthTarget && entries.length > 0 && !options.signal?.aborted) {
		const synthSystem =
			"You are the neutral synthesizer of a multi-model engineering debate. " +
			"Produce a crisp summary with three sections: Consensus, Key Disagreements, and Recommended Decision.";
		const synthPrompt = [
			`Topic: ${options.topic}`,
			entries
				.map((e) => `[Round ${e.debateRound ?? 1} | ${e.debateSpeaker ?? e.model ?? "model"}]\n${e.text}`)
				.join("\n\n"),
		].join("\n\n");
		synthesis = await runSpeaker(
			rounds + 1,
			{ label: `synthesis (${synthTarget.label})`, model: synthTarget.model },
			synthSystem,
			synthPrompt,
		);
		entries.push(synthesis);
	}

	return { entries, synthesis, usage: totalUsage };
}

/**
 * Resolve which transport a multi-model debate should use (`subagents` vs `direct`).
 */
export function resolveDebateTransport(
	requested: BtwDebateTransport,
	subagentsAvailable: boolean,
): "subagents" | "direct" {
	if (requested === "direct") return "direct";
	if (requested === "subagents") return subagentsAvailable ? "subagents" : "direct";
	// Default `auto`: stream directly in-pane when multiple local/registry models are available;
	// explicit `--via=subagents` runs detached tool-capable council via `pi-subagents`.
	return "direct";
}

/**
 * Selective Reintegration:
 * Formats conclusions from the BTW sidechain for clean tail-only injection back into the main
 * editor or main session without mutating earlier main history (preserving main's prompt cache).
 */
export function formatSelectiveReintegration(
	thread: BtwThreadRecord,
	scope: "last" | "all" | "summary" = "last",
): string | undefined {
	if (thread.exchanges.length === 0) return undefined;
	const header = `[BTW handoff: ${thread.title ?? thread.id} @ ${thread.anchor.anchorLeafId ?? "root"}]`;

	if (scope === "last") {
		for (let i = thread.exchanges.length - 1; i >= 0; i--) {
			const ex = thread.exchanges[i];
			if (ex && (ex.role === "assistant" || ex.role === "debate_round")) {
				return `${header}\n${ex.text.trim()}`;
			}
		}
		const tail = thread.exchanges[thread.exchanges.length - 1]!;
		return `${header}\n${tail.text.trim()}`;
	}

	if (scope === "summary") {
		const picks: string[] = [];
		const userTurns = thread.exchanges.filter((e) => e.role === "user");
		const lastReply = [...thread.exchanges].reverse().find((e) => e.role === "assistant" || e.role === "debate_round");
		if (userTurns.length > 0) {
			picks.push(
				`Questions (${userTurns.length}): ${userTurns.map((u) => truncateAscii(u.text.replace(/\s+/g, " ").trim(), 120)).join(" | ")}`,
			);
		}
		if (lastReply) {
			picks.push(`Conclusion:\n${lastReply.text.trim()}`);
		}
		return `${header}\n${picks.join("\n\n")}`;
	}

	const lines = thread.exchanges.map((ex) => {
		const tag = ex.debateSpeaker ? `${ex.role}:${ex.debateSpeaker}` : ex.role;
		return `**${tag}**: ${ex.text.trim()}`;
	});
	return `${header}\n\n${lines.join("\n\n")}`;
}
