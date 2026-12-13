import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
	type FileEntry,
	getAgentDir,
	ModelRuntime,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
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
	type BtwRetryState,
	type BtwThreadRecord,
	type BtwToolActivity,
	type BtwUsageTotals,
	computeCacheHitRatio,
	emptyBtwUsage,
	truncateAscii,
} from "./types.ts";

export type BtwHydrationSource = "live" | "snapshot" | "legacy_text" | "orphan_parent";

export interface BtwRuntimeCallbacks {
	onStreamStart?: () => void;
	onStreamEnd?: () => void;
	onTextDelta?: (accumulatedText: string) => void;
	onThinkingDelta?: (accumulatedThinking: string) => void;
	onToolActivity?: (activities: readonly BtwToolActivity[]) => void;
	onRuntimeStateChange?: () => void;
	onTurnComplete?: (exchange: BtwExchangeEntry) => void;
	onSessionEntriesChange?: (entries: FileEntry[]) => void;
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
 * Create a child `ModelRuntime` inheriting all extension-registered providers, in-memory runtime API keys,
 * and request-time streaming/auth delegation from the parent `ExtensionContext.modelRegistry`,
 * without making any network calls or mutating `session.agent.streamFunction`.
 */
export async function createInheritedModelRuntime(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	agentDir = getAgentDir(),
	options?: {
		targetProvider?: string;
		childCacheRetention?: "short" | "inherit";
	},
): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});

	const parentRegistry = ctx.modelRegistry;
	const providerIds = new Set<string>();
	if (options?.targetProvider) {
		providerIds.add(options.targetProvider);
	}

	try {
		const registeredIds = parentRegistry?.getRegisteredProviderIds?.() ?? [];
		for (const providerId of new Set(registeredIds)) {
			providerIds.add(providerId);
			const native = parentRegistry.getRegisteredNativeProvider?.(providerId);
			if (native) {
				runtime.registerNativeProvider(native);
				continue;
			}
			const cfg = parentRegistry.getRegisteredProviderConfig?.(providerId);
			if (cfg) {
				runtime.registerProvider(providerId, cfg);
			}
		}
	} catch {
		// Fallback gracefully to static/configured providers if enumeration fails
	}

	try {
		for (const m of parentRegistry?.getAll?.() ?? []) {
			if (m?.provider) providerIds.add(m.provider);
		}
	} catch {
		// Ignore enumeration failure
	}
	try {
		for (const m of parentRegistry?.getAvailable?.() ?? []) {
			if (m?.provider) providerIds.add(m.provider);
		}
	} catch {
		// Ignore enumeration failure
	}

	// Always refresh offline catalog/models.json/stored credentials before installing runtime overrides
	await runtime.refresh({ allowNetwork: false });

	// Inherit in-memory runtime API keys (e.g. --api-key) strictly in memory without touching auth.json
	for (const pid of providerIds) {
		try {
			const status = parentRegistry?.getProviderAuthStatus?.(pid);
			if (status?.source === "runtime") {
				const key = await parentRegistry.getApiKeyForProvider?.(pid);
				if (typeof key === "string" && key.length > 0) {
					await runtime.setRuntimeApiKey(pid, key);
				}
			}
		} catch {
			// Continue inheriting remaining providers if one fails
		}
	}

	const findParentSampleModel = (providerId: string): Model<Api> | undefined => {
		try {
			const fromAll = parentRegistry?.getAll?.().find((m) => m.provider === providerId);
			if (fromAll) return fromAll;
		} catch {
			// Ignore
		}
		try {
			return parentRegistry?.getAvailable?.().find((m) => m.provider === providerId);
		} catch {
			return undefined;
		}
	};

	// Delegate auth checks to parent registry when parent has auth that disk lacks
	const baseHasConfiguredAuth = runtime.hasConfiguredAuth.bind(runtime);
	runtime.hasConfiguredAuth = (providerId: string): boolean => {
		if (baseHasConfiguredAuth(providerId)) return true;
		try {
			const status = parentRegistry?.getProviderAuthStatus?.(providerId);
			if (status?.configured) return true;
			const sample = findParentSampleModel(providerId);
			if (sample && typeof parentRegistry?.hasConfiguredAuth === "function") {
				return parentRegistry.hasConfiguredAuth(sample);
			}
		} catch {
			// Fall through
		}
		return false;
	};

	const baseCheckAuth = runtime.checkAuth.bind(runtime);
	runtime.checkAuth = async (providerId, authOptions) => {
		const local = await baseCheckAuth(providerId, authOptions);
		if (local !== undefined) return local;
		try {
			const status = parentRegistry?.getProviderAuthStatus?.(providerId);
			if (status?.configured) {
				const sample = findParentSampleModel(providerId);
				const isOAuth =
					sample && typeof parentRegistry?.isUsingOAuth === "function" ? parentRegistry.isUsingOAuth(sample) : false;
				return {
					type: isOAuth ? "oauth" : "api_key",
					source: status.source === "environment" && status.label ? status.label : (status.source ?? "runtime"),
				};
			}
			const parentAuth = await parentRegistry?.getProviderAuth?.(providerId);
			if (parentAuth) {
				return {
					type: "api_key",
					source: parentAuth.source ?? "runtime",
				};
			}
		} catch {
			// Fall through
		}
		return undefined;
	};

	const baseIsUsingOAuth = runtime.isUsingOAuth.bind(runtime);
	runtime.isUsingOAuth = (providerId: string): boolean => {
		if (baseIsUsingOAuth(providerId)) return true;
		try {
			const sample = findParentSampleModel(providerId);
			if (sample && typeof parentRegistry?.isUsingOAuth === "function") {
				return parentRegistry.isUsingOAuth(sample);
			}
		} catch {
			// Fall through
		}
		return false;
	};

	// Wrap runtime.streamSimple BEFORE createAgentSession so session.agent.streamFunction preserves its SDK WeakMap identity
	const baseStreamSimple = runtime.streamSimple.bind(runtime);
	const parentStreamSimple =
		typeof parentRegistry?.streamSimple === "function" ? parentRegistry.streamSimple.bind(parentRegistry) : undefined;
	const childCacheRetention = options?.childCacheRetention ?? "inherit";

	runtime.streamSimple = (streamModel, context, streamOpts) => {
		const nextOpts =
			childCacheRetention === "short"
				? {
						...streamOpts,
						cacheRetention: streamOpts?.cacheRetention ?? "short",
						env: { ...streamOpts?.env, PI_CACHE_RETENTION: "short" },
					}
				: streamOpts;
		if (parentStreamSimple) {
			return parentStreamSimple(streamModel, context, nextOpts);
		}
		return baseStreamSimple(streamModel, context, nextOpts);
	};

	return runtime;
}

function exchangeToSeedMessage(
	ex: BtwExchangeEntry,
	index: number,
	thread: BtwThreadRecord,
	ctx: Pick<ExtensionContext, "model">,
): AgentMessage | undefined {
	const forkedAtMs = thread.anchor.forkedAtMs;
	const targetModel = thread.modelOverride;
	const ts = Math.max(forkedAtMs + index + 1, ex.timestamp);
	if (ex.role === "user" || ex.role === "system_note") {
		return { role: "user", content: ex.text, timestamp: ts };
	}
	if (ex.role === "assistant" || ex.role === "debate_round") {
		const header = ex.debateSpeaker ? `[${ex.debateSpeaker}]\n` : "";
		return {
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
		};
	}
	return undefined;
}

function appendSeedMessage(sessionManager: SessionManager, msg: AgentMessage): void {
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

function loadOriginalParentMessagesFromFile(parentSessionFile: string | null, anchorId: string | null): AgentMessage[] {
	if (!parentSessionFile || !existsSync(parentSessionFile)) return [];
	try {
		const raw = readFileSync(parentSessionFile, "utf8");
		const parsed = parseSessionEntries(raw);
		if (parsed.length === 0) return [];
		migrateSessionEntries(parsed);
		const sessionEntries = parsed.filter((e): e is SessionEntry => e.type !== "session");
		if (sessionEntries.length === 0) return [];
		if (anchorId !== null) {
			if (!sessionEntries.some((e) => e.id === anchorId)) return [];
			return buildSessionContext(sessionEntries, anchorId).messages;
		}
		return [];
	} catch {
		return [];
	}
}

function extractEntryRoleAndText(entry: FileEntry): { role: "user" | "assistant"; text: string } | undefined {
	if (entry.type !== "message") return undefined;
	const msg = entry.message;
	if (msg.role === "user") {
		if (typeof msg.content === "string") return { role: "user", text: msg.content.trim() };
		if (Array.isArray(msg.content)) {
			const text = msg.content
				.filter((b): b is TextContent => b.type === "text")
				.map((b) => b.text)
				.join("\n")
				.trim();
			return { role: "user", text };
		}
		return undefined;
	}
	if (msg.role === "assistant" && Array.isArray(msg.content)) {
		return { role: "assistant", text: assistantPlainText(msg as AssistantMessage) };
	}
	return undefined;
}

function buildOutOfBandExchangeMessages(
	ctx: Pick<ExtensionContext, "model">,
	thread: BtwThreadRecord,
	sessionEntries: readonly FileEntry[],
	excludeExchangeIds?: ReadonlySet<string>,
): AgentMessage[] {
	const forkedAtMs = thread.anchor.forkedAtMs;
	const sessionOwnMsgs: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (const entry of sessionEntries) {
		if (entry.type !== "message") continue;
		const ts = (entry.message as { timestamp?: unknown }).timestamp;
		if (typeof ts === "number" && ts < forkedAtMs) continue;
		const extracted = extractEntryRoleAndText(entry);
		if (extracted) sessionOwnMsgs.push(extracted);
	}

	const outOfBand: AgentMessage[] = [];
	let cursor = 0;
	for (let i = 0; i < thread.exchanges.length; i++) {
		const ex = thread.exchanges[i]!;
		if (excludeExchangeIds?.has(ex.id)) continue;
		if (ex.role === "system_note" && ex.id.startsWith("btw-err-")) continue;

		const expectedRole: "user" | "assistant" = ex.role === "user" || ex.role === "system_note" ? "user" : "assistant";
		const expectedText =
			ex.role === "debate_round"
				? `${ex.debateSpeaker ? `[${ex.debateSpeaker}]\n` : ""}${ex.text}`.trim()
				: ex.text.trim();

		let matchedIdx = -1;
		for (let k = cursor; k < sessionOwnMsgs.length; k++) {
			const candidate = sessionOwnMsgs[k]!;
			if (candidate.role !== expectedRole) continue;
			if (
				candidate.text === expectedText ||
				(expectedRole === "assistant" &&
					candidate.text === "" &&
					(ex.text === "(empty response)" || ex.text === "[aborted]" || ex.text.startsWith("Error: ")))
			) {
				matchedIdx = k;
				break;
			}
		}
		if (matchedIdx !== -1) {
			cursor = matchedIdx + 1;
			continue;
		}
		const seed = exchangeToSeedMessage(ex, i, thread, ctx);
		if (seed) outOfBand.push(seed);
	}
	return outOfBand;
}

export function buildSeedMessagesForThread(
	ctx: Pick<ExtensionContext, "sessionManager" | "model">,
	thread: BtwThreadRecord,
	excludeExchangeIds?: ReadonlySet<string>,
): AgentMessage[] {
	const isSameParentSession = thread.anchor.parentSessionId === ctx.sessionManager.getSessionId();
	const anchorId = thread.anchor.anchorLeafId;
	let parentMessages: AgentMessage[] = [];

	if (isSameParentSession) {
		const entries = ctx.sessionManager.getEntries();
		if (anchorId !== null && ctx.sessionManager.getEntry(anchorId)) {
			parentMessages = buildSessionContext(entries, anchorId).messages;
		} else {
			parentMessages = buildSessionContext(entries, ctx.sessionManager.getLeafId()).messages;
		}
	} else {
		parentMessages = loadOriginalParentMessagesFromFile(thread.anchor.parentSessionFile, anchorId);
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

	// Re-hydrate prior committed BTW exchanges strictly AFTER `forkedAtMs`, excluding pending input by ID
	const ownMessages: AgentMessage[] = [];
	for (let i = 0; i < thread.exchanges.length; i++) {
		const ex = thread.exchanges[i]!;
		if (excludeExchangeIds?.has(ex.id)) continue;
		const seed = exchangeToSeedMessage(ex, i, thread, ctx);
		if (seed) ownMessages.push(seed);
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
	private readonly hydrationSource: BtwHydrationSource;
	private readonly unsubEvents: () => void;
	private streaming = false;
	private startingRun = false;
	private currentText = "";
	private currentThinking = "";
	private currentTools: BtwToolActivity[] = [];
	private retryState: BtwRetryState | undefined;
	private compacting = false;
	private pendingPrompts: Array<{ text: string; behavior: "followUp" | "steer" }> = [];
	private pendingErrorExchange: BtwExchangeEntry | undefined;
	private callbacks: BtwRuntimeCallbacks;
	private disposed = false;

	private constructor(
		thread: BtwThreadRecord,
		session: AgentSession,
		hydrationSource: BtwHydrationSource,
		callbacks: BtwRuntimeCallbacks,
	) {
		this.thread = thread;
		this.session = session;
		this.hydrationSource = hydrationSource;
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
		excludeExchangeIds?: ReadonlySet<string>;
	}): Promise<BtwChildSessionRuntime> {
		const { ctx, thread, config, parentPrefix, model, thinkingLevel, callbacks, excludeExchangeIds } = options;
		const cwd = thread.cwd || ctx.cwd;
		const agentDir = getAgentDir();
		const modelRuntime = await createInheritedModelRuntime(ctx, agentDir, {
			targetProvider: model.provider,
			childCacheRetention: config.childCacheRetention,
		});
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
			cwd,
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

		let sessionManager: SessionManager;
		let hydrationSource: BtwHydrationSource;
		if (thread.sessionEntries && thread.sessionEntries.length > 0) {
			hydrationSource = "snapshot";
			// Clone before passing to SessionManager.inMemory because Pi 1.9.0 assigns the array without copying
			sessionManager = SessionManager.inMemory(cwd, undefined, structuredClone(thread.sessionEntries));
			const outOfBand = buildOutOfBandExchangeMessages(ctx, thread, thread.sessionEntries, excludeExchangeIds);
			for (const msg of outOfBand) {
				appendSeedMessage(sessionManager, msg);
			}
		} else {
			const isSameParentSession = thread.anchor.parentSessionId === ctx.sessionManager.getSessionId();
			if (!isSameParentSession) {
				const hasParentFile = Boolean(thread.anchor.parentSessionFile && existsSync(thread.anchor.parentSessionFile));
				hydrationSource = hasParentFile ? "legacy_text" : "orphan_parent";
			} else {
				const hasPriorCommittedExchanges = thread.exchanges.some((ex) => !excludeExchangeIds?.has(ex.id));
				hydrationSource = hasPriorCommittedExchanges ? "legacy_text" : "live";
			}
			sessionManager = SessionManager.inMemory(cwd);
			const seedMessages = buildSeedMessagesForThread(ctx, thread, excludeExchangeIds);
			for (const msg of seedMessages) {
				appendSeedMessage(sessionManager, msg);
			}
		}

		// Register read-only tools cleanly in the child executor; declared tools stay parent-identical via context_with_system
		const { session } = await createAgentSession({
			cwd,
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

		return new BtwChildSessionRuntime(thread, session, hydrationSource, callbacks);
	}

	getSession(): AgentSession {
		return this.session;
	}

	getHydrationSource(): BtwHydrationSource {
		return this.hydrationSource;
	}

	getQueuedCount(): number {
		if (this.disposed) return 0;
		const sdkPending = typeof this.session.pendingMessageCount === "number" ? this.session.pendingMessageCount : 0;
		return this.pendingPrompts.length + Math.max(0, sdkPending);
	}

	getRetryState(): BtwRetryState | undefined {
		return this.retryState ? { ...this.retryState } : undefined;
	}

	isCompacting(): boolean {
		return !this.disposed && (this.compacting || Boolean(this.session.isCompacting));
	}

	exportSessionEntries(): FileEntry[] {
		const header = this.session.sessionManager.getHeader();
		const entries = this.session.sessionManager.getEntries();
		return structuredClone([...(header ? [header] : []), ...entries]);
	}

	private syncSessionEntries(): void {
		const entries = this.exportSessionEntries();
		this.thread.sessionEntries = entries;
		this.callbacks.onSessionEntriesChange?.(entries);
	}

	isStreaming(): boolean {
		return !this.disposed && (this.streaming || this.session.isStreaming || !this.session.isIdle);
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
		const hadRuntimeState = this.retryState !== undefined || this.compacting;
		this.streaming = false;
		this.startingRun = false;
		this.currentText = "";
		this.currentThinking = "";
		this.currentTools = [];
		this.retryState = undefined;
		this.compacting = false;
		this.pendingErrorExchange = undefined;
		if (hadRuntimeState) {
			this.callbacks.onRuntimeStateChange?.();
		}
		if (wasStreaming) {
			this.callbacks.onStreamEnd?.();
		}
	}

	private async drainPendingPromptsToActiveRun(): Promise<void> {
		while (!this.disposed && this.session.isStreaming && this.pendingPrompts.length > 0) {
			const next = this.pendingPrompts.shift()!;
			this.callbacks.onRuntimeStateChange?.();
			try {
				await this.session.prompt(next.text, { streamingBehavior: next.behavior });
				this.callbacks.onRuntimeStateChange?.();
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				this.callbacks.onError?.(msg);
				if (!this.disposed && this.session.isIdle && !this.session.isStreaming && !this.startingRun) {
					this.finishStreaming();
				}
				return;
			}
		}
	}

	private async startIdlePrompt(text: string, emitStart: boolean): Promise<void> {
		if (this.disposed) return;
		this.streaming = true;
		this.startingRun = true;
		this.currentText = "";
		this.currentThinking = "";
		this.currentTools = [];
		this.pendingErrorExchange = undefined;
		if (emitStart) {
			this.callbacks.onStreamStart?.();
		}
		let started = false;
		try {
			await this.session.prompt(text, {
				streamingBehavior: "followUp",
				preflightResult: (disposition) => {
					this.startingRun = false;
					if (disposition === "started") {
						started = true;
						void this.drainPendingPromptsToActiveRun();
					}
				},
			});
		} catch (error) {
			this.startingRun = false;
			const msg = error instanceof Error ? error.message : String(error);
			this.callbacks.onError?.(msg);
			if (!this.disposed && this.session.isIdle && !this.session.isStreaming) {
				if (!started) {
					this.pendingPrompts = [];
				}
				this.finishStreaming();
			}
			return;
		}
		this.startingRun = false;
		if (!started && !this.disposed && this.session.isIdle && !this.session.isStreaming) {
			this.finishStreaming();
		}
	}

	async prompt(text: string): Promise<void> {
		if (this.disposed) throw new Error("BTW runtime has been disposed.");

		// Active run in Pi: queue cleanly as followUp without disturbing live streaming state/preview
		if (this.session.isStreaming) {
			try {
				await this.session.prompt(text, { streamingBehavior: "followUp" });
				this.callbacks.onRuntimeStateChange?.();
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				this.callbacks.onError?.(msg);
				if (!this.disposed && this.session.isIdle && !this.session.isStreaming && !this.startingRun) {
					this.finishStreaming();
				}
			}
			return;
		}

		// Preflight in progress or non-idle session (e.g. manual compaction): buffer locally and drain on settlement
		if (this.startingRun || !this.session.isIdle) {
			this.pendingPrompts.push({ text, behavior: "followUp" });
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		await this.startIdlePrompt(text, true);
	}

	async steer(text: string): Promise<void> {
		if (this.disposed) throw new Error("BTW runtime has been disposed.");

		// Active run in Pi: steer immediately via Pi SDK streamingBehavior: "steer"
		if (this.session.isStreaming) {
			try {
				await this.session.prompt(text, { streamingBehavior: "steer" });
				this.callbacks.onRuntimeStateChange?.();
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				this.callbacks.onError?.(msg);
				if (!this.disposed && this.session.isIdle && !this.session.isStreaming && !this.startingRun) {
					this.finishStreaming();
				}
			}
			return;
		}

		// Preflight in progress or non-idle session: buffer as steer so it preempts once active
		if (this.startingRun || !this.session.isIdle) {
			this.pendingPrompts.push({ text, behavior: "steer" });
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		// Idle session: fall back cleanly to normal prompt
		await this.prompt(text);
	}

	async abort(): Promise<void> {
		if (this.disposed) return;
		this.pendingPrompts = [];
		this.retryState = undefined;
		this.compacting = false;
		this.callbacks.onRuntimeStateChange?.();
		try {
			await this.session.abort();
		} catch {
			// Ignore abort error
		} finally {
			if (!this.disposed && this.session.isIdle && !this.session.isStreaming) {
				this.finishStreaming();
			}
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
			const text = assistantPlainText(assistant) || this.currentText.trim();

			// Defer committing error assistant messages until agent_settled so auto-retry / overflow compaction can recover cleanly
			if (assistant.stopReason === "error") {
				const errText = text || (assistant.errorMessage ? `Error: ${assistant.errorMessage}` : "(error)");
				this.pendingErrorExchange = {
					id: `btw-a-${randomUUID().slice(0, 8)}`,
					timestamp: assistant.timestamp || Date.now(),
					role: "assistant",
					text: errText,
					...(this.currentThinking.trim() ? { thinking: this.currentThinking.trim() } : {}),
					model: assistant.model,
					provider: assistant.provider,
					usage,
					...(ratio !== undefined ? { cacheHitRatio: ratio } : {}),
					...(this.currentTools.length > 0 ? { toolCalls: [...this.currentTools] } : {}),
				};
				this.currentText = "";
				this.currentThinking = "";
				this.currentTools = [];
				return;
			}

			this.pendingErrorExchange = undefined;
			addBtwUsage(this.thread.localUsage, usage);
			if (ratio !== undefined) {
				this.thread.lastCacheHitRatio = ratio;
			}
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

		if (ev.type === "queue_update") {
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		if (ev.type === "auto_retry_start") {
			this.retryState = {
				attempt: ev.attempt,
				maxAttempts: ev.maxAttempts,
				delayMs: ev.delayMs,
				...(ev.errorMessage ? { errorMessage: ev.errorMessage } : {}),
			};
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		if (ev.type === "auto_retry_end") {
			this.retryState = undefined;
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		if (ev.type === "compaction_start") {
			this.compacting = true;
			this.callbacks.onRuntimeStateChange?.();
			return;
		}

		if (ev.type === "turn_end") {
			this.syncSessionEntries();
			return;
		}

		if (ev.type === "compaction_end") {
			this.compacting = false;
			this.callbacks.onRuntimeStateChange?.();
			this.syncSessionEntries();
			if (
				!this.disposed &&
				!ev.aborted &&
				!ev.willRetry &&
				this.session.isIdle &&
				!this.session.isStreaming &&
				this.pendingPrompts.length > 0
			) {
				const next = this.pendingPrompts.shift()!;
				this.callbacks.onRuntimeStateChange?.();
				queueMicrotask(() => {
					if (this.disposed) return;
					void this.startIdlePrompt(next.text, !this.streaming);
				});
			}
			return;
		}

		if (ev.type === "agent_settled") {
			if (this.retryState !== undefined || this.compacting) {
				this.retryState = undefined;
				this.compacting = false;
				this.callbacks.onRuntimeStateChange?.();
			}
			if (this.pendingErrorExchange) {
				const errEx = this.pendingErrorExchange;
				this.pendingErrorExchange = undefined;
				if (errEx.usage) {
					addBtwUsage(this.thread.localUsage, errEx.usage);
				}
				if (errEx.cacheHitRatio !== undefined) {
					this.thread.lastCacheHitRatio = errEx.cacheHitRatio;
				}
				this.callbacks.onTurnComplete?.(errEx);
			}
			this.syncSessionEntries();
			if (ev.aborted) {
				this.pendingPrompts = [];
				this.finishStreaming();
				return;
			}
			if (!this.disposed && this.pendingPrompts.length > 0) {
				const next = this.pendingPrompts.shift()!;
				this.callbacks.onRuntimeStateChange?.();
				queueMicrotask(() => {
					if (this.disposed) return;
					void this.startIdlePrompt(next.text, false);
				});
				return;
			}
			this.finishStreaming();
		}
	}

	dispose(options?: { skipSnapshot?: boolean }): void {
		if (this.disposed) return;
		if (!options?.skipSnapshot) {
			try {
				this.syncSessionEntries();
			} catch {
				// Ignore snapshot error on disposal
			}
		}
		this.disposed = true;
		this.pendingPrompts = [];
		this.retryState = undefined;
		this.compacting = false;
		this.pendingErrorExchange = undefined;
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
