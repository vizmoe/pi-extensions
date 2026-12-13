import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	type Api,
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	type FileEntry,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_BTW_CONFIG } from "../extensions/btw/config.ts";
import btwExtension from "../extensions/btw/index.ts";
import {
	BtwChildSessionRuntime,
	buildSeedMessagesForThread,
	createInheritedModelRuntime,
} from "../extensions/btw/session-runtime.ts";
import { BtwThreadStore } from "../extensions/btw/store.ts";
import type { BtwExchangeEntry, BtwThreadRecord } from "../extensions/btw/types.ts";

function makeTestModel(provider = "openai", id = "gpt-5-mini", api: Api = "openai-responses"): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

function makeAssistantMessage(
	model: Model<Api>,
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 100,
			output: 25,
			cacheRead: 80,
			cacheWrite: 0,
			totalTokens: 205,
			cost: { input: 0.001, output: 0.001, cacheRead: 0.0001, cacheWrite: 0, total: 0.0021 },
		},
		...overrides,
	};
}

function extractUserTexts(context: Context): string[] {
	const out: string[] = [];
	for (const msg of context.messages) {
		if (msg.role !== "user") continue;
		if (typeof msg.content === "string") {
			out.push(msg.content);
		} else if (Array.isArray(msg.content)) {
			out.push(
				msg.content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join("\n"),
			);
		}
	}
	return out;
}

function createFakeParentContext(options: {
	cwd: string;
	model: Model<Api>;
	sessionManager?: SessionManager;
	streamSimple: (
		model: Model<Api>,
		context: Context,
		opts?: ModelsSimpleStreamOptions,
	) => ReturnType<typeof createAssistantMessageEventStream>;
	getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
}): ExtensionContext {
	const sm = options.sessionManager ?? SessionManager.inMemory(options.cwd);
	return {
		mode: "print",
		hasUI: false,
		cwd: options.cwd,
		isProjectTrusted: () => false,
		isIdle: () => true,
		thinkingLevel: "off",
		model: options.model,
		modelRegistry: {
			getAll: () => [options.model],
			getAvailable: () => [options.model],
			find: (p: string, id: string) =>
				p === options.model.provider && id === options.model.id ? options.model : undefined,
			getRegisteredProviderIds: () => [],
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: () => undefined,
			getProviderAuthStatus: (p: string) =>
				p === options.model.provider ? { configured: true, source: "runtime" as const } : { configured: false },
			getApiKeyForProvider:
				options.getApiKeyForProvider ??
				(async (p: string) => (p === options.model.provider ? "sk-test-key" : undefined)),
			hasConfiguredAuth: (m: Model<Api>) => m.provider === options.model.provider,
			isUsingOAuth: () => false,
			streamSimple: options.streamSimple,
		},
		sessionManager: sm,
		ui: {
			notify: () => {},
			onTerminalInput: () => () => {},
			getEditorText: () => "",
			setEditorText: () => {},
			setFooter: () => {},
			custom: async () => undefined,
		},
	} as unknown as ExtensionContext;
}

function makeThread(cwd: string, sm: SessionManager, model: Model<Api>): BtwThreadRecord {
	const store = new BtwThreadStore({ rootDir: join(cwd, ".btw-store"), persistEphemeral: false });
	return store.createThread({
		cwd,
		anchor: {
			parentSessionId: sm.getSessionId(),
			parentSessionFile: sm.getSessionFile() ?? null,
			anchorLeafId: sm.getLeafId(),
			forkedAtMs: Date.now(),
			parentMessageCount: sm.getBranch().length,
			parentModel: { provider: model.provider, api: model.api, model: model.id },
		},
	});
}

describe("BtwChildSessionRuntime real Pi 1.9.0 SDK contracts (B01, B02, B03, B05, B06, B07, B08)", () => {
	it("B01: sends the current user question exactly once on Turn 1, post-dispose Turn N, and identical-text follow-ups", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b01-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const model = makeTestModel();
			const seenContexts: Context[] = [];
			const streamSimple = (m: Model<Api>, ctx: Context) => {
				seenContexts.push(structuredClone(ctx));
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const reply = `Answer #${seenContexts.length}`;
					const msg = makeAssistantMessage(m, [{ type: "text", text: reply }]);
					stream.push({ type: "start", partial: { ...msg, content: [] } });
					stream.push({
						type: "text_start",
						contentIndex: 0,
						partial: { ...msg, content: [{ type: "text", text: "" }] },
					});
					stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: msg });
					stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			};

			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
			const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const busMap = new Map<string, Set<(data: unknown) => void>>();
			const fakePi = {
				events: {
					on(ch: string, fn: (data: unknown) => void) {
						let s = busMap.get(ch);
						if (!s) {
							s = new Set();
							busMap.set(ch, s);
						}
						s.add(fn);
						return () => s?.delete(fn);
					},
					emit(ch: string, data: unknown) {
						for (const fn of [...(busMap.get(ch) ?? [])]) fn(data);
					},
				},
				on(ev: string, fn: (...args: unknown[]) => unknown) {
					const arr = hooks.get(ev) ?? [];
					arr.push(fn);
					hooks.set(ev, arr);
					return () => {};
				},
				registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
					commands.set(name, def);
				},
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};

			btwExtension(fakePi as never);
			const parentSm = SessionManager.inMemory(dir);
			parentSm.appendMessage({ role: "user", content: "Parent context message", timestamp: Date.now() - 5_000 });
			const ctx = createFakeParentContext({ cwd: dir, model, sessionManager: parentSm, streamSimple });

			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, ctx);

			// Turn 1: fresh thread -> provider must receive question EXACTLY ONCE
			await commands.get("btw")!.handler("Explain cache retention", ctx);
			assert.equal(seenContexts.length, 1);
			const turn1Matches = extractUserTexts(seenContexts[0]!).filter((t) => t.includes("Explain cache retention"));
			assert.equal(turn1Matches.length, 1, `Turn 1 duplicated user question: ${JSON.stringify(turn1Matches)}`);

			// Dispose runtime via /btw:model reset, then send IDENTICAL text -> must receive Turn 1 + Turn 2 = 2 (NOT 3!)
			await commands.get("btw:model")!.handler("reset", ctx);
			await commands.get("btw")!.handler("Explain cache retention", ctx);
			assert.equal(seenContexts.length, 2);
			const turn2Matches = extractUserTexts(seenContexts[1]!).filter((t) => t.includes("Explain cache retention"));
			assert.equal(
				turn2Matches.length,
				2,
				`Post-dispose Turn 2 must have 1 historical + 1 current prompt, got ${turn2Matches.length}`,
			);

			// Direct legacy-seeding check (without sessionEntries): excludeExchangeIds skips ONLY the pending exchange by ID
			const legacyThread = makeThread(dir, parentSm, model);
			legacyThread.exchanges.push(
				{ id: "u-old", timestamp: Date.now() + 10, role: "user", text: "Same text" },
				{ id: "a-old", timestamp: Date.now() + 20, role: "assistant", text: "Old reply" },
				{ id: "u-pending", timestamp: Date.now() + 30, role: "user", text: "Same text" },
			);
			const seeded = buildSeedMessagesForThread(ctx, legacyThread, new Set(["u-pending"]));
			const sameTextSeeded = seeded.filter((m) => m.role === "user" && m.content === "Same text");
			assert.equal(
				sameTextSeeded.length,
				1,
				"ID-based exclusion must keep historical identical text and skip pending ID",
			);

			for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, ctx);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B02: enforces per-thread init singleflight, disposal generation guard, and safe followUp queueing while streaming", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b02-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const model = makeTestModel();

			// Part 1: Concurrent submits during async init via btwExtension only create ONE runtime & queue FIFO
			let releaseInitGate!: () => void;
			let initGateCalls = 0;
			let initGate = new Promise<void>((resolve) => {
				releaseInitGate = resolve;
			});
			const seenUserTurnPrompts: string[] = [];

			const streamSimpleInit = (m: Model<Api>, ctx: Context) => {
				const users = extractUserTexts(ctx);
				seenUserTurnPrompts.push(users[users.length - 1] ?? "");
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const reply = `Reply to ${seenUserTurnPrompts.length}`;
					const msg = makeAssistantMessage(m, [{ type: "text", text: reply }]);
					stream.push({ type: "start", partial: { ...msg, content: [] } });
					stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			};

			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
			const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const fakePi = {
				events: { on: () => () => {}, emit: () => {} },
				on(ev: string, fn: (...args: unknown[]) => unknown) {
					const arr = hooks.get(ev) ?? [];
					arr.push(fn);
					hooks.set(ev, arr);
					return () => {};
				},
				registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
					commands.set(name, def);
				},
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};

			btwExtension(fakePi as never);
			const parentSm = SessionManager.inMemory(dir);
			const ctx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: streamSimpleInit,
				getApiKeyForProvider: async () => {
					initGateCalls += 1;
					await initGate;
					return "sk-test-key";
				},
			});

			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, ctx);

			const p1 = commands.get("btw")!.handler("First queued question", ctx);
			const p2 = commands.get("btw")!.handler("Second queued question", ctx);
			await new Promise((r) => setTimeout(r, 25));
			releaseInitGate();
			await Promise.all([p1, p2]);

			assert.equal(initGateCalls, 1, "Concurrent submits during init must create ONLY ONE child runtime");
			assert.equal(seenUserTurnPrompts.length, 2, "Both queued questions must execute in order");
			assert.match(seenUserTurnPrompts[0]!, /First queued question/);
			assert.match(seenUserTurnPrompts[1]!, /Second queued question/);

			// Part 2: Disposal generation guard cancels stale in-flight init when disposed mid-create
			seenUserTurnPrompts.length = 0;
			let releaseGenGate!: () => void;
			initGate = new Promise<void>((resolve) => {
				releaseGenGate = resolve;
			});
			await commands.get("btw:new")!.handler("", ctx);
			const cancelledPrompt = commands.get("btw")!.handler("Cancelled before init finishes", ctx);
			await new Promise((r) => setTimeout(r, 20));
			// Dispose/reset before init finishes
			await commands.get("btw:model")!.handler("reset", ctx);
			releaseGenGate();
			await cancelledPrompt;
			assert.equal(
				seenUserTurnPrompts.length,
				0,
				"Stale init after disposal must be discarded without calling provider",
			);

			for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, ctx);

			// Part 3: Submitting while BtwChildSessionRuntime is streaming queues via followUp without clearing preview
			let releaseTurn1!: () => void;
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});
			let turn1StartedResolve!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1StartedResolve = resolve;
			});

			let callCount = 0;
			const receivedByProvider: string[] = [];
			const streamingCtx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m, streamCtx) => {
					callCount += 1;
					const num = callCount;
					receivedByProvider.push(extractUserTexts(streamCtx).at(-1) ?? "");
					const stream = createAssistantMessageEventStream();
					void (async () => {
						if (num === 1) {
							const partial = makeAssistantMessage(m, [{ type: "text", text: "partial turn 1 " }]);
							stream.push({ type: "start", partial: { ...partial, content: [] } });
							stream.push({ type: "text_delta", contentIndex: 0, delta: "partial turn 1 ", partial });
							await turn1Gate;
							const finalMsg = makeAssistantMessage(m, [{ type: "text", text: "partial turn 1 done" }]);
							stream.push({ type: "text_delta", contentIndex: 0, delta: "done", partial: finalMsg });
							stream.push({ type: "done", reason: "stop", message: finalMsg });
							stream.end(finalMsg);
						} else {
							const finalMsg = makeAssistantMessage(m, [{ type: "text", text: "turn 2 answer" }]);
							stream.push({ type: "start", partial: { ...finalMsg, content: [] } });
							stream.push({ type: "text_delta", contentIndex: 0, delta: "turn 2 answer", partial: finalMsg });
							stream.push({ type: "done", reason: "stop", message: finalMsg });
							stream.end(finalMsg);
						}
					})();
					return stream;
				},
			});

			const thread = makeThread(dir, parentSm, model);
			const completed: BtwExchangeEntry[] = [];
			const errors: string[] = [];
			let streamEnds = 0;
			const runtime = await BtwChildSessionRuntime.create({
				ctx: streamingCtx,
				thread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {
					onTextDelta: (acc) => {
						if (acc === "partial turn 1 ") turn1StartedResolve();
					},
					onTurnComplete: (ex) => completed.push(ex),
					onError: (err) => errors.push(err),
					onStreamEnd: () => {
						streamEnds += 1;
					},
				},
			});
			try {
				const run1 = runtime.prompt("first live prompt");
				await turn1Started;
				assert.equal(runtime.isStreaming(), true);
				assert.equal(runtime.getStreamingPreview().text, "partial turn 1 ");

				// Submit while actively streaming: must queue via followUp without clearing Turn 1 preview or firing onStreamEnd
				await runtime.prompt("queued follow-up prompt");
				assert.equal(errors.length, 0);
				assert.equal(streamEnds, 0);
				assert.equal(runtime.isStreaming(), true);
				assert.equal(
					runtime.getStreamingPreview().text,
					"partial turn 1 ",
					"Queued followUp must not clear Turn 1 live streaming preview",
				);

				releaseTurn1();
				await run1;

				assert.equal(errors.length, 0);
				assert.equal(streamEnds, 1);
				assert.equal(runtime.isStreaming(), false);
				assert.equal(completed.length, 2);
				assert.equal(completed[0]!.text, "partial turn 1 done");
				assert.equal(completed[1]!.text, "turn 2 answer");
				assert.equal(receivedByProvider.length, 2);
				assert.match(receivedByProvider[1]!, /queued follow-up prompt/);
			} finally {
				runtime.dispose();
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B03: settles on agent_settled (not agent_end), suppresses transient retry errors, and allows unconditional abort()", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b03-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const model = makeTestModel();
			const parentSm = SessionManager.inMemory(dir);

			// Part 1: Retryable 429 error emits agent_end before retry -> runtime stays streaming & commits only final recovery
			let attempt = 0;
			let streamingDuringRetry: boolean | undefined;
			let streamEndsDuringRetry: number | undefined;
			let completedDuringRetry: number | undefined;
			let streamEnds = 0;
			const completed: BtwExchangeEntry[] = [];

			const retryCtx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m) => {
					attempt += 1;
					const current = attempt;
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						if (current === 1) {
							const errMsg = makeAssistantMessage(m, [], {
								stopReason: "error",
								errorMessage: "429 rate limit exceeded",
							});
							stream.push({ type: "start", partial: errMsg });
							stream.push({ type: "error", reason: "error", error: errMsg });
							stream.end(errMsg);
						} else {
							const okMsg = makeAssistantMessage(m, [{ type: "text", text: "Recovered cleanly!" }]);
							stream.push({ type: "start", partial: { ...okMsg, content: [] } });
							stream.push({ type: "text_delta", contentIndex: 0, delta: "Recovered cleanly!", partial: okMsg });
							stream.push({ type: "done", reason: "stop", message: okMsg });
							stream.end(okMsg);
						}
					});
					return stream;
				},
			});

			const thread1 = makeThread(dir, parentSm, model);
			const runtime1 = await BtwChildSessionRuntime.create({
				ctx: retryCtx,
				thread: thread1,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {
					onTurnComplete: (ex) => completed.push(ex),
					onStreamEnd: () => {
						streamEnds += 1;
					},
				},
			});
			try {
				// Use tiny retry delay so test finishes fast
				runtime1
					.getSession()
					.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 25 } });
				runtime1.getSession().subscribe((ev) => {
					if (ev.type === "agent_end" && ev.willRetry) {
						streamingDuringRetry = runtime1.isStreaming();
						streamEndsDuringRetry = streamEnds;
						completedDuringRetry = completed.length;
					}
				});

				await runtime1.prompt("trigger transient retry");
				assert.equal(attempt, 2);
				assert.equal(streamingDuringRetry, true, "Runtime must stay streaming after agent_end when retry follows");
				assert.equal(streamEndsDuringRetry, 0, "onStreamEnd must NOT fire on agent_end before agent_settled");
				assert.equal(completedDuringRetry, 0, "Transient error must NOT commit a premature error exchange");
				assert.equal(completed.length, 1);
				assert.equal(completed[0]!.text, "Recovered cleanly!");
				assert.equal(streamEnds, 1);
				assert.equal(runtime1.isStreaming(), false);
			} finally {
				runtime1.dispose();
			}

			// Part 2: abort() works unconditionally during auto-retry backoff (after agent_end, before retry attempt 2)
			let retryBackoffAttempts = 0;
			let retryStartedResolve!: () => void;
			const retryStarted = new Promise<void>((resolve) => {
				retryStartedResolve = resolve;
			});

			const abortCtx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m) => {
					retryBackoffAttempts += 1;
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeAssistantMessage(m, [], {
							stopReason: "error",
							errorMessage: "429 rate limit exceeded",
						});
						stream.push({ type: "start", partial: errMsg });
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});

			const thread2 = makeThread(dir, parentSm, model);
			let abortStreamEnds = 0;
			const runtime2 = await BtwChildSessionRuntime.create({
				ctx: abortCtx,
				thread: thread2,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {
					onStreamEnd: () => {
						abortStreamEnds += 1;
					},
				},
			});
			try {
				runtime2
					.getSession()
					.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 5_000 } });
				runtime2.getSession().subscribe((ev) => {
					if (ev.type === "auto_retry_start") {
						retryStartedResolve();
					}
				});

				const runPromise = runtime2.prompt("abort during retry backoff");
				await retryStarted;
				assert.equal(runtime2.isStreaming(), true, "Runtime must report streaming while waiting on retry backoff");
				await runtime2.abort();
				await runPromise;

				assert.equal(retryBackoffAttempts, 1, "Abort during retry backoff must prevent attempt 2");
				assert.equal(runtime2.isStreaming(), false);
				assert.equal(abortStreamEnds, 1);
			} finally {
				runtime2.dispose();
			}

			// Part 3: Terminal non-retryable error commits cleanly on agent_settled (not dropped)
			const terminalCompleted: BtwExchangeEntry[] = [];
			let terminalStreamEnds = 0;
			const terminalCtx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m) => {
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeAssistantMessage(m, [], {
							stopReason: "error",
							errorMessage: "Invalid model parameter",
						});
						stream.push({ type: "start", partial: errMsg });
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});
			const thread3 = makeThread(dir, parentSm, model);
			const runtime3 = await BtwChildSessionRuntime.create({
				ctx: terminalCtx,
				thread: thread3,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {
					onTurnComplete: (ex) => terminalCompleted.push(ex),
					onStreamEnd: () => {
						terminalStreamEnds += 1;
					},
				},
			});
			try {
				runtime3.getSession().settingsManager.applyOverrides({ retry: { enabled: false } });
				await runtime3.prompt("trigger non-retryable error");
				assert.equal(terminalCompleted.length, 1);
				assert.match(terminalCompleted[0]!.text, /Invalid model parameter/);
				assert.equal(terminalStreamEnds, 1);
				assert.equal(runtime3.isStreaming(), false);
			} finally {
				runtime3.dispose();
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B06: preserves canonical toolCall, toolResult, thinkingSignature, and out-of-band sync exchanges across dispose and re-hydration", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b06-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const sampleFile = join(dir, "sample.txt");
			writeFileSync(sampleFile, "hello from sample file\n", "utf8");

			const model = makeTestModel("anthropic", "claude-sonnet-4-6", "anthropic-messages");
			const parentSm = SessionManager.inMemory(dir);
			const store = new BtwThreadStore({ rootDir: join(dir, "store"), persistEphemeral: true });
			const thread = store.createThread({
				title: "tool-hydration",
				cwd: dir,
				anchor: {
					parentSessionId: parentSm.getSessionId(),
					parentSessionFile: null,
					anchorLeafId: parentSm.getLeafId(),
					forkedAtMs: Date.now(),
					parentMessageCount: 0,
					parentModel: { provider: model.provider, api: model.api, model: model.id },
				},
			});

			let callIdx = 0;
			const capturedContexts: Context[] = [];
			const ctx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m, streamCtx) => {
					callIdx += 1;
					const n = callIdx;
					capturedContexts.push(structuredClone(streamCtx));
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						if (n === 1) {
							const toolCallMsg = makeAssistantMessage(
								m,
								[
									{ type: "thinking", thinking: "Need to inspect sample.txt", thinkingSignature: "sig-canonical-1" },
									{ type: "toolCall", id: "call-read-1", name: "read", arguments: { path: sampleFile } },
								],
								{ stopReason: "toolUse" },
							);
							stream.push({ type: "start", partial: { ...toolCallMsg, content: [] } });
							stream.push({ type: "done", reason: "toolUse", message: toolCallMsg });
							stream.end(toolCallMsg);
						} else if (n === 2) {
							const finalMsg = makeAssistantMessage(m, [{ type: "text", text: "Read sample.txt successfully." }]);
							stream.push({ type: "start", partial: { ...finalMsg, content: [] } });
							stream.push({
								type: "text_delta",
								contentIndex: 0,
								delta: "Read sample.txt successfully.",
								partial: finalMsg,
							});
							stream.push({ type: "done", reason: "stop", message: finalMsg });
							stream.end(finalMsg);
						} else {
							const reply = `Follow-up answer #${n}`;
							const finalMsg = makeAssistantMessage(m, [{ type: "text", text: reply }]);
							stream.push({ type: "start", partial: { ...finalMsg, content: [] } });
							stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: finalMsg });
							stream.push({ type: "done", reason: "stop", message: finalMsg });
							stream.end(finalMsg);
						}
					});
					return stream;
				},
			});

			// Turn 1: user prompt -> toolCall(read) -> toolResult -> final assistant reply
			const u1: BtwExchangeEntry = { id: "u1", timestamp: Date.now() + 1, role: "user", text: "Read sample.txt" };
			store.appendExchange(thread.id, u1);
			const rt1 = await BtwChildSessionRuntime.create({
				ctx,
				thread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				excludeExchangeIds: new Set([u1.id]),
				callbacks: {
					onTurnComplete: (ex) => store.appendExchange(thread.id, ex),
					onSessionEntriesChange: (entries: FileEntry[]) => {
						thread.sessionEntries = entries;
						store.persistThread(thread);
					},
				},
			});
			await rt1.prompt(u1.text);
			const exported = rt1.exportSessionEntries();
			assert.ok(
				exported.some((e) => e.type === "session"),
				"Export must include session header",
			);
			assert.ok(
				exported.some((e) => e.type === "message" && e.message.role === "toolResult"),
				"Export must include toolResult entry",
			);
			rt1.dispose();

			// Verify index.json NEVER stores sessionEntries
			const rawIndex = JSON.parse(readFileSync(join(dir, "store", "index.json"), "utf8")) as {
				threads: Record<string, Record<string, unknown>>;
			};
			assert.equal(
				"sessionEntries" in rawIndex.threads[thread.id]!,
				false,
				"index.json must never store sessionEntries",
			);

			// Reload from fresh store, append an out-of-band /btw:sync system_note, then recreate runtime for Turn 2
			const store2 = new BtwThreadStore({ rootDir: join(dir, "store"), persistEphemeral: true });
			const reloaded = store2.getThread(thread.id)!;
			assert.ok(reloaded.sessionEntries && reloaded.sessionEntries.length > 0);
			store2.appendExchange(reloaded.id, {
				id: "btw-sync-1",
				timestamp: Date.now() + 10,
				role: "system_note",
				text: "<main_session_updates>out-of-band sync note</main_session_updates>",
			});
			const u2: BtwExchangeEntry = {
				id: "u2",
				timestamp: Date.now() + 20,
				role: "user",
				text: "Summarize what we read",
			};
			store2.appendExchange(reloaded.id, u2);

			const rt2 = await BtwChildSessionRuntime.create({
				ctx,
				thread: reloaded,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				excludeExchangeIds: new Set([u2.id]),
				callbacks: {
					onTurnComplete: (ex) => store2.appendExchange(reloaded.id, ex),
					onSessionEntriesChange: (entries: FileEntry[]) => {
						reloaded.sessionEntries = entries;
						store2.persistThread(reloaded);
					},
				},
			});
			await rt2.prompt(u2.text);
			rt2.dispose();

			// Verify Turn 2 provider context retained original toolCall, toolResult, thinkingSignature, out-of-band sync, and exact-once u2!
			const turn2Ctx = capturedContexts[2]!;
			const hasToolCall = turn2Ctx.messages.some(
				(m) =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					m.content.some((b) => b.type === "toolCall" && b.id === "call-read-1" && b.name === "read"),
			);
			const hasThinkingSig = turn2Ctx.messages.some(
				(m) =>
					m.role === "assistant" &&
					Array.isArray(m.content) &&
					m.content.some((b) => b.type === "thinking" && b.thinkingSignature === "sig-canonical-1"),
			);
			const hasToolResult = turn2Ctx.messages.some(
				(m) =>
					m.role === "toolResult" &&
					m.toolCallId === "call-read-1" &&
					m.content.some((b) => b.type === "text" && b.text.includes("hello from sample file")),
			);
			assert.equal(hasToolCall, true, "Hydrated Turn 2 must preserve original toolCall block");
			assert.equal(hasThinkingSig, true, "Hydrated Turn 2 must preserve original thinkingSignature");
			assert.equal(hasToolResult, true, "Hydrated Turn 2 must preserve original toolResult content");

			const turn2UserTexts = extractUserTexts(turn2Ctx);
			assert.equal(
				turn2UserTexts.filter((t) => t.includes("out-of-band sync note")).length,
				1,
				"Out-of-band /btw:sync note must be appended once",
			);
			assert.equal(
				turn2UserTexts.filter((t) => t.includes("Summarize what we read")).length,
				1,
				"Turn 2 user prompt must be sent once",
			);

			// Turn 3 after another dispose/hydrate must NOT duplicate the out-of-band sync note!
			const u3: BtwExchangeEntry = { id: "u3", timestamp: Date.now() + 30, role: "user", text: "Third turn" };
			store2.appendExchange(reloaded.id, u3);
			const rt3 = await BtwChildSessionRuntime.create({
				ctx,
				thread: reloaded,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				excludeExchangeIds: new Set([u3.id]),
				callbacks: {
					onTurnComplete: (ex) => store2.appendExchange(reloaded.id, ex),
					onSessionEntriesChange: (entries: FileEntry[]) => {
						reloaded.sessionEntries = entries;
						store2.persistThread(reloaded);
					},
				},
			});
			await rt3.prompt(u3.text);
			rt3.dispose();

			const turn3UserTexts = extractUserTexts(capturedContexts[3]!);
			assert.equal(
				turn3UserTexts.filter((t) => t.includes("out-of-band sync note")).length,
				1,
				"Out-of-band sync note must NOT duplicate on subsequent re-hydrations",
			);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B07 & B08: inherits parent runtime API key without touching auth.json, preserves agent.streamFunction identity, and respects cacheRetention: none", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b07-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const parentRuntime = await ModelRuntime.create({
				authPath: join(dir, "auth.json"),
				modelsPath: join(dir, "models.json"),
				allowModelNetwork: false,
				refreshOnCreate: true,
			});
			await parentRuntime.setRuntimeApiKey("openai", "sk-runtime-parent-key");
			const parentRegistry = new ModelRegistry(parentRuntime);
			const targetModel = parentRegistry.find("openai", "gpt-5-mini") ?? parentRegistry.getAvailable()[0]!;
			assert.ok(targetModel, "Expected a builtin OpenAI model");
			const authPath = join(dir, "auth.json");
			const initialAuthContent = existsSync(authPath) ? readFileSync(authPath, "utf8") : "";
			assert.equal(
				initialAuthContent.includes("sk-runtime-parent-key"),
				false,
				"Runtime API key must not be persisted to auth.json",
			);

			const observedOpts: Array<ModelsSimpleStreamOptions | undefined> = [];
			parentRegistry.streamSimple = (m, _ctx, opts) => {
				observedOpts.push(opts ? { ...opts, env: opts.env ? { ...opts.env } : undefined } : undefined);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const msg = makeAssistantMessage(m, [{ type: "text", text: "ok" }]);
					stream.push({ type: "start", partial: { ...msg, content: [] } });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			};

			// 1. Direct createInheritedModelRuntime check
			const childModelRuntime = await createInheritedModelRuntime(
				{ modelRegistry: parentRegistry } as Pick<ExtensionContext, "modelRegistry">,
				dir,
				{ targetProvider: targetModel.provider, childCacheRetention: "short" },
			);
			const authAfterChild = existsSync(authPath) ? readFileSync(authPath, "utf8") : "";
			assert.equal(authAfterChild, initialAuthContent, "Child runtime must NEVER modify auth.json");
			assert.equal(
				authAfterChild.includes("sk-runtime-parent-key"),
				false,
				"Runtime API key must never leak into auth.json",
			);
			assert.equal(childModelRuntime.getProviderAuthStatus(targetModel.provider).source, "runtime");
			assert.equal(childModelRuntime.hasConfiguredAuth(targetModel.provider), true);

			// Normal call injects cacheRetention: "short" + PI_CACHE_RETENTION: "short"
			await childModelRuntime.streamSimple(targetModel, { messages: [] }, {}).result();
			assert.equal(observedOpts[0]?.cacheRetention, "short");
			assert.equal(observedOpts[0]?.env?.PI_CACHE_RETENTION, "short");

			// Explicit cacheRetention: "none" (e.g. from compaction) MUST be respected!
			await childModelRuntime.streamSimple(targetModel, { messages: [] }, { cacheRetention: "none" }).result();
			assert.equal(observedOpts[1]?.cacheRetention, "none");

			// 2. Full BtwChildSessionRuntime check: agent.streamFunction untouched + normal turn + real compact()
			observedOpts.length = 0;
			const parentSm = SessionManager.inMemory(dir);
			const extCtx = {
				mode: "print",
				hasUI: false,
				cwd: dir,
				isProjectTrusted: () => false,
				isIdle: () => true,
				thinkingLevel: "off",
				model: targetModel,
				modelRegistry: parentRegistry,
				sessionManager: parentSm,
				ui: {
					notify: () => {},
					onTerminalInput: () => () => {},
					getEditorText: () => "",
					setEditorText: () => {},
					setFooter: () => {},
					custom: async () => undefined,
				},
			} as unknown as ExtensionContext;

			const thread = makeThread(dir, parentSm, targetModel);
			const runtime = await BtwChildSessionRuntime.create({
				ctx: extCtx,
				thread,
				config: { ...DEFAULT_BTW_CONFIG, childCacheRetention: "short" },
				parentPrefix: undefined,
				model: targetModel,
				thinkingLevel: "off",
				callbacks: {},
			});
			try {
				await runtime.prompt("Turn with short retention");
				assert.equal(observedOpts.length, 1);
				assert.equal(observedOpts[0]?.cacheRetention, "short");
				assert.equal(observedOpts[0]?.env?.PI_CACHE_RETENTION, "short");

				// Add a second turn and configure small keepRecentTokens so real Pi compact() runs end-to-end
				await runtime.prompt("Second turn with enough text to allow compaction to select an older cut point.");
				runtime.getSession().settingsManager.applyOverrides({
					compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
				});
				// Verify agent.streamFunction was NOT overwritten (SDK's built-in streamFn delegates straight to modelRuntime.streamSimple
				// and stays registered in Pi's internal runtimeStreamFunctions WeakMap so compact() never pre-resolves raw apiKey!)
				await runtime.getSession().compact("Summarize");
				const compactOpts = observedOpts.at(-1);
				assert.equal(compactOpts?.cacheRetention, "none", "Compaction must preserve explicit cacheRetention: none");
				assert.equal(
					compactOpts?.apiKey,
					undefined,
					"SDK WeakMap identity must remain intact so compact() delegates auth through modelRuntime instead of pre-resolving apiKey",
				);
				assert.equal(readFileSync(authPath, "utf8"), initialAuthContent);
			} finally {
				runtime.dispose();
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B05: loads legacy cross-session parent context read-only from parentSessionFile without leaking Session B", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b05-seed-"));
		try {
			const sessionAFile = join(dir, "session-a.jsonl");
			const jsonl = [
				JSON.stringify({ type: "session", version: 3, id: "sess-A", timestamp: "2026-12-06T00:00:00Z", cwd: dir }),
				JSON.stringify({
					type: "message",
					id: "uA1",
					parentId: null,
					timestamp: "2026-12-06T00:00:01Z",
					message: { role: "user", content: "Original Session A question", timestamp: 100 },
				}),
				JSON.stringify({
					type: "message",
					id: "aA1",
					parentId: "uA1",
					timestamp: "2026-12-06T00:00:02Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Original Session A answer" }],
						api: "openai-responses",
						provider: "openai",
						model: "gpt-5",
						stopReason: "stop",
						timestamp: 200,
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				}),
			].join("\n");
			writeFileSync(sessionAFile, `${jsonl}\n`, "utf8");

			const sessionB = SessionManager.inMemory(dir, { id: "sess-B" });
			sessionB.appendMessage({ role: "user", content: "SESSION B UNRELATED SECRET", timestamp: 500 });

			const legacyThread: BtwThreadRecord = {
				version: 1,
				id: "btw-cross-1",
				lifecycle: "saved",
				mode: "readonly",
				cwd: dir,
				createdAtMs: 1_000,
				updatedAtMs: 1_200,
				anchor: {
					parentSessionId: "sess-A",
					parentSessionFile: sessionAFile,
					anchorLeafId: "aA1",
					forkedAtMs: 1_000,
					parentMessageCount: 2,
				},
				localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				exchanges: [{ id: "e1", timestamp: 1_100, role: "user", text: "Prior BTW note" }],
			};

			const ctxB = { sessionManager: sessionB, model: makeTestModel() } as Pick<
				ExtensionContext,
				"sessionManager" | "model"
			>;
			const seeded = buildSeedMessagesForThread(ctxB, legacyThread);
			const serialized = JSON.stringify(seeded);
			assert.match(serialized, /Original Session A question/);
			assert.match(serialized, /Original Session A answer/);
			assert.match(serialized, /Prior BTW note/);
			assert.doesNotMatch(serialized, /SESSION B UNRELATED SECRET/);

			// Missing parentSessionFile must fall back cleanly without throwing
			const missingFileThread: BtwThreadRecord = {
				...legacyThread,
				anchor: { ...legacyThread.anchor, parentSessionFile: join(dir, "deleted.jsonl") },
			};
			const fallbackSeeded = buildSeedMessagesForThread(ctxB, missingFileThread);
			assert.equal(fallbackSeeded.length, 1);
			assert.match(JSON.stringify(fallbackSeeded), /Prior BTW note/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("tracks auto-retry, compaction, queued count, steer() (streaming + idle), and onRuntimeStateChange via real Pi SDK", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-telemetry-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const model = makeTestModel();
			const parentSm = SessionManager.inMemory(dir);

			// 1. Real auto-retry start/end + abort cleanup + compaction start/end
			let retryAttempts = 0;
			const observedRetryStates: Array<ReturnType<BtwChildSessionRuntime["getRetryState"]>> = [];
			const observedCompactingStates: boolean[] = [];
			let runtimeStateChanges = 0;

			let runtimeRef: BtwChildSessionRuntime | undefined;
			const ctx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m) => {
					retryAttempts += 1;
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						if (retryAttempts === 1) {
							const errMsg = makeAssistantMessage(m, [], {
								stopReason: "error",
								errorMessage: "429 rate limit exceeded",
							});
							stream.push({ type: "start", partial: errMsg });
							stream.push({ type: "error", reason: "error", error: errMsg });
							stream.end(errMsg);
							return;
						}
						const text = `Reply #${retryAttempts}`;
						const msg = makeAssistantMessage(m, [{ type: "text", text }]);
						stream.push({ type: "start", partial: { ...msg, content: [] } });
						stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
						stream.end(msg);
					});
					return stream;
				},
			});

			const thread = makeThread(dir, parentSm, model);
			const runtime = await BtwChildSessionRuntime.create({
				ctx,
				thread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {
					onRuntimeStateChange: () => {
						runtimeStateChanges += 1;
						if (runtimeRef) {
							observedRetryStates.push(runtimeRef.getRetryState());
							observedCompactingStates.push(runtimeRef.isCompacting());
						}
					},
				},
			});
			runtimeRef = runtime;

			try {
				runtime.getSession().settingsManager.applyOverrides({
					retry: { enabled: true, maxRetries: 3, baseDelayMs: 25 },
					compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
				});

				// Auto-retry lifecycle: attempt 1/3 captured during backoff, cleared on recovery/settlement
				await runtime.prompt("Trigger retry telemetry");
				assert.equal(retryAttempts, 2);
				assert.ok(runtimeStateChanges >= 2, "onRuntimeStateChange must fire on auto_retry_start/end");
				const activeRetry = observedRetryStates.find((s) => s !== undefined);
				assert.ok(activeRetry, "Expected retryState snapshot during auto_retry_start");
				assert.equal(activeRetry.attempt, 1);
				assert.equal(activeRetry.maxAttempts, 3);
				assert.ok(activeRetry.delayMs >= 1);
				assert.match(activeRetry.errorMessage ?? "", /429/);
				assert.equal(runtime.getRetryState(), undefined, "retryState must clear after auto_retry_end / settlement");

				// Add second turn and run real compact() -> compaction_start sets isCompacting=true, compaction_end clears it
				await runtime.prompt("Second turn with enough text so compaction selects a valid cut point cleanly.");
				observedCompactingStates.length = 0;
				await runtime.getSession().compact("Summarize");
				assert.equal(
					observedCompactingStates.includes(true),
					true,
					"isCompacting() must become true on compaction_start",
				);
				assert.equal(runtime.isCompacting(), false, "isCompacting() must reset to false on compaction_end");
			} finally {
				runtime.dispose();
			}

			// 2. Steer while streaming vs steer when idle + getQueuedCount()
			let releaseTurn1!: () => void;
			const turn1Gate = new Promise<void>((resolve) => {
				releaseTurn1 = resolve;
			});
			let turn1StartedResolve!: () => void;
			const turn1Started = new Promise<void>((resolve) => {
				turn1StartedResolve = resolve;
			});

			let streamCallCount = 0;
			const seenPromptLastUsers: string[] = [];
			const steerCtx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m, reqCtx) => {
					streamCallCount += 1;
					const users = extractUserTexts(reqCtx);
					seenPromptLastUsers.push(users[users.length - 1] ?? "");
					const stream = createAssistantMessageEventStream();
					const callIdx = streamCallCount;
					void (async () => {
						const partial = makeAssistantMessage(m, [{ type: "text", text: "" }]);
						stream.push({ type: "start", partial });
						if (callIdx === 1) {
							turn1StartedResolve();
							await turn1Gate;
						}
						const text = `Steer reply #${callIdx}`;
						const doneMsg = makeAssistantMessage(m, [{ type: "text", text }]);
						stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: doneMsg });
						stream.push({ type: "done", reason: "stop", message: doneMsg });
						stream.end(doneMsg);
					})();
					return stream;
				},
			});

			const steerThread = makeThread(dir, parentSm, model);
			const steerRuntime = await BtwChildSessionRuntime.create({
				ctx: steerCtx,
				thread: steerThread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {},
			});
			try {
				const turn1Done = steerRuntime.prompt("First streaming turn");
				await turn1Started;

				// Queue one follow-up and one steer while Turn 1 is actively streaming
				await steerRuntime.prompt("Follow-up after turn 1");
				await steerRuntime.steer("Urgent steer redirect");
				assert.equal(steerRuntime.getQueuedCount(), 2, "getQueuedCount() must report queued followUp + steer messages");
				assert.deepEqual([...steerRuntime.getSession().getSteeringMessages()], ["Urgent steer redirect"]);
				assert.deepEqual([...steerRuntime.getSession().getFollowUpMessages()], ["Follow-up after turn 1"]);

				releaseTurn1();
				await turn1Done;
				assert.equal(steerRuntime.getQueuedCount(), 0, "getQueuedCount() must drop to 0 after settlement");
				// Steer must be delivered BEFORE follow-up!
				assert.equal(seenPromptLastUsers[0], "First streaming turn");
				assert.equal(seenPromptLastUsers[1], "Urgent steer redirect");
				assert.equal(seenPromptLastUsers[2], "Follow-up after turn 1");

				// Calling steer() while idle must fall back cleanly to starting a normal turn
				await steerRuntime.steer("Idle steer fallback");
				assert.equal(seenPromptLastUsers[3], "Idle steer fallback");
				assert.equal(steerRuntime.getQueuedCount(), 0);
			} finally {
				steerRuntime.dispose();
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports accurate getHydrationSource() for live, snapshot, legacy_text, and orphan_parent threads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-hydration-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const model = makeTestModel();
			const parentSm = SessionManager.inMemory(dir, { id: "sess-current" });
			const ctx = createFakeParentContext({
				cwd: dir,
				model,
				sessionManager: parentSm,
				streamSimple: (m) => {
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const msg = makeAssistantMessage(m, [{ type: "text", text: "ok" }]);
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
						stream.end(msg);
					});
					return stream;
				},
			});

			// 1. Fresh same-session thread (pending Turn 1 excluded by ID) -> "live"
			const liveThread = makeThread(dir, parentSm, model);
			liveThread.exchanges.push({ id: "u-pending-1", timestamp: Date.now(), role: "user", text: "Hello" });
			const rtLive = await BtwChildSessionRuntime.create({
				ctx,
				thread: liveThread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				excludeExchangeIds: new Set(["u-pending-1"]),
				callbacks: {},
			});
			assert.equal(rtLive.getHydrationSource(), "live");
			const snapshotEntries = rtLive.exportSessionEntries();
			rtLive.dispose();

			// 2. Thread with canonical sessionEntries -> "snapshot"
			const snapshotThread: BtwThreadRecord = {
				...liveThread,
				id: "btw-snapshot-src",
				sessionEntries: snapshotEntries,
			};
			const rtSnap = await BtwChildSessionRuntime.create({
				ctx,
				thread: snapshotThread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {},
			});
			assert.equal(rtSnap.getHydrationSource(), "snapshot");
			rtSnap.dispose();

			// 3. Same-session legacy thread with prior committed exchanges and no sessionEntries -> "legacy_text"
			const legacySameThread = makeThread(dir, parentSm, model);
			legacySameThread.exchanges.push(
				{ id: "u-old", timestamp: Date.now() - 500, role: "user", text: "Older question" },
				{ id: "a-old", timestamp: Date.now() - 400, role: "assistant", text: "Older answer" },
			);
			const rtLegacySame = await BtwChildSessionRuntime.create({
				ctx,
				thread: legacySameThread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {},
			});
			assert.equal(rtLegacySame.getHydrationSource(), "legacy_text");
			rtLegacySame.dispose();

			// 4. Cross-session thread without sessionEntries + existing parentSessionFile -> "legacy_text"
			const foreignParentFile = join(dir, "foreign-parent.jsonl");
			writeFileSync(
				foreignParentFile,
				`${JSON.stringify({ type: "session", version: 3, id: "sess-old", timestamp: "2026-12-06T00:00:00Z", cwd: dir })}\n`,
				"utf8",
			);
			const crossWithParent: BtwThreadRecord = {
				version: 1,
				schemaVersion: 2,
				id: "btw-cross-legacy",
				lifecycle: "saved",
				mode: "readonly",
				cwd: dir,
				createdAtMs: 1_000,
				updatedAtMs: 1_100,
				anchor: {
					parentSessionId: "sess-old",
					parentSessionFile: foreignParentFile,
					anchorLeafId: null,
					forkedAtMs: 1_000,
					parentMessageCount: 0,
				},
				localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				exchanges: [{ id: "u-x1", timestamp: 1_050, role: "user", text: "Old thread" }],
			};
			const rtCrossLegacy = await BtwChildSessionRuntime.create({
				ctx,
				thread: crossWithParent,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {},
			});
			assert.equal(rtCrossLegacy.getHydrationSource(), "legacy_text");
			rtCrossLegacy.dispose();

			// 5. Cross-session thread without sessionEntries + missing parentSessionFile -> "orphan_parent"
			const orphanParentThread: BtwThreadRecord = {
				...crossWithParent,
				id: "btw-orphan-parent",
				sessionEntries: undefined,
				anchor: {
					...crossWithParent.anchor,
					parentSessionFile: join(dir, "nonexistent-parent.jsonl"),
				},
			};
			const rtOrphan = await BtwChildSessionRuntime.create({
				ctx,
				thread: orphanParentThread,
				config: DEFAULT_BTW_CONFIG,
				parentPrefix: undefined,
				model,
				thinkingLevel: "off",
				callbacks: {},
			});
			assert.equal(rtOrphan.getHydrationSource(), "orphan_parent");
			rtOrphan.dispose();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
