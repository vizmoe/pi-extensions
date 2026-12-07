import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, SystemMessage, TextContent, Usage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	buildSessionContext,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { evaluateBtwToolCall } from "./capability-gate.ts";
import {
	applyBtwSessionAffinity,
	forkSurgery,
	type ModelIdentity,
	projectBtwForkRequest,
	rewriteBtwPromptCacheKey,
	sameModelIdentity,
	sanitizeThinkingBlocksForModel,
} from "./prefix-fork.ts";
import {
	addBtwUsage,
	type BtwConfig,
	type BtwExchangeEntry,
	type BtwParentPrefixSnapshot,
	type BtwThreadRecord,
	type BtwToolActivity,
	type BtwUsageTotals,
	computeCacheHitRatio,
	emptyBtwUsage,
	truncateAscii,
} from "./types.ts";

export interface BtwRuntimeCallbacks {
	onStreamStart?: () => void;
	onStreamEnd?: () => void;
	onTextDelta?: (accumulatedText: string) => void;
	onThinkingDelta?: (accumulatedThinking: string) => void;
	onToolActivity?: (activities: readonly BtwToolActivity[]) => void;
	onTurnComplete?: (exchange: BtwExchangeEntry) => void;
	onError?: (message: string) => void;
}

export interface ParentCacheWarmthStatus {
	state: "warm" | "expiring" | "cold";
	remainingMs: number;
	label: string;
}

export class ParentCacheWarmthTracker {
	private lastParentActivityMs: number;
	private ttlMs: number;

	constructor(ttlMs: number, nowMs = Date.now()) {
		this.ttlMs = Math.max(30_000, ttlMs);
		this.lastParentActivityMs = nowMs;
	}

	setTtlMs(ttlMs: number): void {
		this.ttlMs = Math.max(30_000, ttlMs);
	}

	touchParent(nowMs = Date.now()): void {
		this.lastParentActivityMs = nowMs;
	}

	getStatus(nowMs = Date.now()): ParentCacheWarmthStatus {
		const elapsed = Math.max(0, nowMs - this.lastParentActivityMs);
		const remainingMs = Math.max(0, this.ttlMs - elapsed);
		if (remainingMs <= 0) {
			return { state: "cold", remainingMs: 0, label: "main cold" };
		}
		const mins = Math.ceil(remainingMs / 60_000);
		if (remainingMs <= 45_000) {
			return { state: "expiring", remainingMs, label: "main <1m" };
		}
		return { state: "warm", remainingMs, label: `main ${mins}m` };
	}
}

function usageFromAssistant(msg: AssistantMessage | undefined): BtwUsageTotals {
	const u: Usage | undefined = msg?.usage;
	if (!u) return emptyBtwUsage();
	return {
		input: Math.max(0, u.input ?? 0),
		output: Math.max(0, u.output ?? 0),
		cacheRead: Math.max(0, u.cacheRead ?? 0),
		cacheWrite: Math.max(0, u.cacheWrite ?? 0),
		cost: Math.max(0, u.cost?.total ?? 0),
		turns: 1,
	};
}

function assistantPlainText(msg: AssistantMessage): string {
	return msg.content
		.filter((b): b is TextContent => b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

function summarizeToolArgs(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const rec = args as Record<string, unknown>;
	for (const key of ["path", "file_path", "pattern", "query", "command", "dir"]) {
		const val = rec[key];
		if (typeof val === "string" && val.trim().length > 0) {
			return truncateAscii(val.replace(/\s+/g, " ").trim(), 40);
		}
	}
	return undefined;
}

/**
 * Create a child `ModelRuntime` inheriting all extension-registered providers (such as Magpie)
 * from the parent `ExtensionContext.modelRegistry`, without making any network calls.
 */
export async function createInheritedModelRuntime(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	agentDir = getAgentDir(),
): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	let registeredAny = false;
	try {
		const providerIds = ctx.modelRegistry.getRegisteredProviderIds();
		for (const providerId of new Set(providerIds)) {
			const native = ctx.modelRegistry.getRegisteredNativeProvider(providerId);
			if (native) {
				runtime.registerNativeProvider(native);
				registeredAny = true;
				continue;
			}
			const cfg = ctx.modelRegistry.getRegisteredProviderConfig(providerId);
			if (cfg) {
				runtime.registerProvider(providerId, cfg);
				registeredAny = true;
			}
		}
	} catch {
		// Fallback gracefully to static/configured providers if enumeration fails
	}

	if (registeredAny) {
		await runtime.refresh({ allowNetwork: false });
	}
	return runtime;
}

function pinChildCacheRetention(session: AgentSession, retention: "short" | "inherit"): void {
	if (retention !== "short") return;
	const agent = session.agent as { streamFunction?: (...args: unknown[]) => unknown } | undefined;
	if (!agent?.streamFunction) return;
	const base = agent.streamFunction;
	agent.streamFunction = (model: unknown, context: unknown, options: unknown) => {
		const optRec = options && typeof options === "object" ? (options as Record<string, unknown>) : {};
		const prevEnv = optRec.env && typeof optRec.env === "object" ? (optRec.env as Record<string, string>) : {};
		return base(model, context, {
			...optRec,
			env: { ...prevEnv, PI_CACHE_RETENTION: "short" },
		});
	};
}

function buildSeedMessagesForThread(ctx: ExtensionContext, thread: BtwThreadRecord): AgentMessage[] {
	const entries = ctx.sessionManager.getEntries();
	const anchorId = thread.anchor.anchorLeafId;
	let parentMessages: AgentMessage[] = [];

	if (anchorId !== null && ctx.sessionManager.getEntry(anchorId)) {
		parentMessages = buildSessionContext(entries, anchorId).messages;
	} else if (thread.anchor.parentSessionId === ctx.sessionManager.getSessionId()) {
		parentMessages = buildSessionContext(entries, ctx.sessionManager.getLeafId()).messages;
	}

	// Ensure all inherited parent messages have timestamps strictly before `forkedAtMs`
	const forkedAtMs = thread.anchor.forkedAtMs;
	const normalizedParent = parentMessages.map((msg, idx) => {
		const rawTs = (msg as { timestamp?: unknown }).timestamp;
		if (typeof rawTs === "number" && rawTs < forkedAtMs) return msg;
		return { ...msg, timestamp: Math.max(1, forkedAtMs - (parentMessages.length - idx) - 1) };
	});

	// Apply tail-only Fork Surgery in case the parent anchor was mid-tool-execution
	const repaired = forkSurgery(normalizedParent, Math.max(1, forkedAtMs - 1));

	// Re-hydrate prior BTW exchanges (for /btw:resume) strictly AFTER `forkedAtMs`
	const ownMessages: AgentMessage[] = [];
	const targetModel = thread.modelOverride;
	for (let i = 0; i < thread.exchanges.length; i++) {
		const ex = thread.exchanges[i]!;
		const ts = Math.max(forkedAtMs + i + 1, ex.timestamp);
		if (ex.role === "user" || ex.role === "system_note") {
			ownMessages.push({ role: "user", content: ex.text, timestamp: ts });
		} else if (ex.role === "assistant" || ex.role === "debate_round") {
			const header = ex.debateSpeaker ? `[${ex.debateSpeaker}]\n` : "";
			ownMessages.push({
				role: "assistant",
				content: [{ type: "text", text: `${header}${ex.text}` }],
				api: (targetModel?.api ?? ctx.model?.api ?? "openai-responses") as Api,
				provider: ex.provider ?? targetModel?.provider ?? ctx.model?.provider ?? "unknown",
				model: ex.model ?? targetModel?.id ?? ctx.model?.id ?? "unknown",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: ts,
			});
		}
	}

	return [...repaired, ...ownMessages];
}

/**
 * Live in-process forked `AgentSession` runtime for a BTW thread.
 * Preserves parent prompt cache prefix invariance, enforces execution-boundary read-only gating,
 * routes same-model session affinity & prompt_cache_key, and streams replies live.
 */
export class BtwChildSessionRuntime {
	readonly thread: BtwThreadRecord;
	private readonly session: AgentSession;
	private readonly unsubEvents: () => void;
	private streaming = false;
	private currentText = "";
	private currentThinking = "";
	private currentTools: BtwToolActivity[] = [];
	private callbacks: BtwRuntimeCallbacks;
	private disposed = false;

	private constructor(thread: BtwThreadRecord, session: AgentSession, callbacks: BtwRuntimeCallbacks) {
		this.thread = thread;
		this.session = session;
		this.callbacks = callbacks;
		this.unsubEvents = session.subscribe((ev) => this.handleSessionEvent(ev));
	}

	static async create(options: {
		ctx: ExtensionContext;
		thread: BtwThreadRecord;
		config: BtwConfig;
		parentPrefix: BtwParentPrefixSnapshot | undefined;
		model: Model<Api>;
		thinkingLevel: ThinkingLevel;
		callbacks: BtwRuntimeCallbacks;
	}): Promise<BtwChildSessionRuntime> {
		const { ctx, thread, config, parentPrefix, model, thinkingLevel, callbacks } = options;
		const agentDir = getAgentDir();
		const modelRuntime = await createInheritedModelRuntime(ctx, agentDir);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true },
			retry: { enabled: true },
		});

		const inheritedSystemMessages: SystemMessage[] = parentPrefix?.systemMessages
			? structuredClone(parentPrefix.systemMessages)
			: [];
		const parentModel: ModelIdentity | undefined = thread.anchor.parentModel ?? parentPrefix?.model;
		const forkedAtMs = thread.anchor.forkedAtMs;

		const btwHookExtension = (childPi: ExtensionAPI) => {
			// 1. Prefix Invariance + Signed Thinking Portability on wire transcript
			childPi.on("context_with_system", (event, childCtx) => {
				const projected = projectBtwForkRequest(
					event.messages,
					inheritedSystemMessages,
					forkedAtMs,
					config.readonlyTools,
				);
				const sanitized = sanitizeThinkingBlocksForModel(projected, childCtx.model ?? model);
				return { messages: sanitized };
			});

			// 2. Session-Affinity header routing on same-model Anthropic-style endpoints
			childPi.on("before_provider_headers", (event, childCtx) => {
				applyBtwSessionAffinity(event.headers, childCtx.model ?? model, thread.anchor.parentSessionId, parentModel);
			});

			// 3. OpenAI / Codex / Azure prompt_cache_key routing
			childPi.on("before_provider_request", (event, childCtx) => {
				return rewriteBtwPromptCacheKey(
					event.payload,
					childCtx.model ?? model,
					thread.anchor.parentSessionId,
					parentModel,
					thread.id,
				);
			});

			// 4. Execution-Boundary Capability Attenuation (blocks mutating tools without altering declared `tools`)
			childPi.on("tool_call", (event) => {
				const decision = evaluateBtwToolCall(event.toolName, thread.mode, config.readonlyTools);
				if (!decision.allowed) {
					return { block: true, reason: decision.reason };
				}
				return undefined;
			});
		};

		const loader = new DefaultResourceLoader({
			cwd: thread.cwd || ctx.cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [{ name: "pi-btw:fork-runtime", factory: btwHookExtension }],
		});
		await loader.reload();

		const sessionManager = SessionManager.inMemory(thread.cwd || ctx.cwd);
		const seedMessages = buildSeedMessagesForThread(ctx, thread);
		for (const msg of seedMessages) {
			if (
				msg.role === "user" ||
				msg.role === "assistant" ||
				msg.role === "toolResult" ||
				msg.role === "custom" ||
				msg.role === "bashExecution"
			) {
				sessionManager.appendMessage(msg);
			} else if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
				const summary = (msg as { summary?: string }).summary;
				if (summary) {
					sessionManager.appendMessage({
						role: "user",
						content: summary,
						timestamp: msg.timestamp,
					});
				}
			}
		}

		// Register read-only tools cleanly in the child executor; declared tools stay parent-identical via context_with_system
		const { session } = await createAgentSession({
			cwd: thread.cwd || ctx.cwd,
			agentDir,
			modelRuntime,
			model,
			thinkingLevel,
			tools: [...config.readonlyTools],
			resourceLoader: loader,
			sessionManager,
			settingsManager,
			sessionStartEvent: { type: "session_start", reason: "startup" },
		});

		pinChildCacheRetention(session, config.childCacheRetention);

		return new BtwChildSessionRuntime(thread, session, callbacks);
	}

	isStreaming(): boolean {
		return this.streaming;
	}

	getStreamingPreview(): { text: string; thinking: string; tools: readonly BtwToolActivity[] } {
		return {
			text: this.currentText,
			thinking: this.currentThinking,
			tools: this.currentTools,
		};
	}

	isSameModelAsParent(): boolean {
		const m = this.session.model;
		return sameModelIdentity(this.thread.anchor.parentModel, m);
	}

	async setModel(model: Model<Api>): Promise<void> {
		await this.session.setModel(model);
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.session.setThinkingLevel(level);
	}

	private finishStreaming(): void {
		const wasStreaming = this.streaming;
		this.streaming = false;
		this.currentText = "";
		this.currentThinking = "";
		this.currentTools = [];
		if (wasStreaming) {
			this.callbacks.onStreamEnd?.();
		}
	}

	async prompt(text: string): Promise<void> {
		if (this.disposed) throw new Error("BTW runtime has been disposed.");
		this.streaming = true;
		this.currentText = "";
		this.currentThinking = "";
		this.currentTools = [];
		this.callbacks.onStreamStart?.();
		try {
			await this.session.prompt(text);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.callbacks.onError?.(msg);
		} finally {
			this.finishStreaming();
		}
	}

	async abort(): Promise<void> {
		if (!this.streaming) return;
		try {
			await this.session.abort();
		} catch {
			// Ignore abort error
		}
	}

	private handleSessionEvent(ev: AgentSessionEvent): void {
		if (this.disposed) return;

		if (ev.type === "message_update") {
			const ame = ev.assistantMessageEvent;
			if (ame.type === "text_delta") {
				this.currentText += ame.delta;
				this.callbacks.onTextDelta?.(this.currentText);
			} else if (ame.type === "thinking_delta") {
				this.currentThinking += ame.delta;
				this.callbacks.onThinkingDelta?.(this.currentThinking);
			}
			return;
		}

		if (ev.type === "tool_execution_start") {
			const act: BtwToolActivity = {
				id: ev.toolCallId,
				name: ev.toolName,
				status: "running",
				summary: summarizeToolArgs(ev.args),
			};
			this.currentTools = [...this.currentTools, act];
			this.callbacks.onToolActivity?.(this.currentTools);
			return;
		}

		if (ev.type === "tool_execution_end") {
			const resultText =
				ev.result && typeof ev.result === "object" && Array.isArray((ev.result as { content?: unknown }).content)
					? (ev.result as { content: Array<{ type?: string; text?: string }> }).content
							.filter((c) => c.type === "text" && typeof c.text === "string")
							.map((c) => c.text)
							.join(" ")
					: "";
			const isBlocked = /Blocked by BTW read-only capability gate/i.test(resultText);
			let nextStatus: "blocked" | "error" | "ok" = "ok";
			if (isBlocked) {
				nextStatus = "blocked";
			} else if (ev.isError) {
				nextStatus = "error";
			}
			this.currentTools = this.currentTools.map((t) => (t.id === ev.toolCallId ? { ...t, status: nextStatus } : t));
			this.callbacks.onToolActivity?.(this.currentTools);
			return;
		}

		if (ev.type === "message_end" && ev.message.role === "assistant") {
			const assistant = ev.message as AssistantMessage;
			const usage = usageFromAssistant(assistant);
			const ratio = computeCacheHitRatio(usage);
			addBtwUsage(this.thread.localUsage, usage);
			if (ratio !== undefined) {
				this.thread.lastCacheHitRatio = ratio;
			}
			const text = assistantPlainText(assistant) || this.currentText.trim();
			// Skip emitting pure intermediate tool-call-only assistant turns as final text replies unless they carry text
			if (assistant.stopReason === "toolUse" && !text) {
				return;
			}
			const exchange: BtwExchangeEntry = {
				id: `btw-a-${randomUUID().slice(0, 8)}`,
				timestamp: assistant.timestamp || Date.now(),
				role: "assistant",
				text: text || (assistant.stopReason === "aborted" ? "[aborted]" : "(empty response)"),
				...(this.currentThinking.trim() ? { thinking: this.currentThinking.trim() } : {}),
				model: assistant.model,
				provider: assistant.provider,
				usage,
				...(ratio !== undefined ? { cacheHitRatio: ratio } : {}),
				...(this.currentTools.length > 0 ? { toolCalls: [...this.currentTools] } : {}),
			};
			// Clear streaming buffers before notifying listeners so the committed reply never duplicates the preview
			this.currentText = "";
			this.currentThinking = "";
			this.currentTools = [];
			this.callbacks.onTurnComplete?.(exchange);
			return;
		}

		if (ev.type === "agent_end") {
			this.finishStreaming();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		try {
			this.unsubEvents();
		} catch {
			// Ignore
		}
		try {
			this.session.dispose();
		} catch {
			// Ignore
		}
	}
}
