import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	getCurrentTools,
	type Model,
	type SystemMessage,
	type Tool,
} from "@earendil-works/pi-ai";
import {
	evaluateBtwToolCall,
	extractShellMutatedPaths,
	FileOverlapTracker,
} from "../extensions/btw/capability-gate.ts";
import {
	applyBtwSessionAffinity,
	captureParentPrefixSnapshot,
	FORKED_MID_EXECUTION_TEXT,
	forkSurgery,
	projectBtwForkRequest,
	rewriteBtwPromptCacheKey,
	sanitizeThinkingBlocksForModel,
} from "../extensions/btw/prefix-fork.ts";

function makeTool(name: string): Tool {
	return {
		name,
		description: `Tool ${name}`,
		parameters: { type: "object", properties: {} },
	} as unknown as Tool;
}

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1000,
		...overrides,
	};
}

describe("BTW prefix invariance, fork surgery, thinking portability, and affinity routing", () => {
	it("preserves parent tools -> system -> messages byte-identically and injects btw instructions only at first own user turn", () => {
		const parentTools = [makeTool("read"), makeTool("edit"), makeTool("write"), makeTool("bash")];
		const parentSystem: SystemMessage = {
			role: "system",
			content: "Parent base system prompt.",
			toolsAdded: parentTools,
			timestamp: 100,
		};
		const childSystem: SystemMessage = {
			role: "system",
			content: "Child own system prompt that would bust cache if sent.",
			toolsAdded: [makeTool("read")],
			timestamp: 2000,
		};
		const parentUser: AgentMessage = { role: "user", content: "Inspect auth.ts", timestamp: 500 };
		const parentReply: AgentMessage = makeAssistant({ timestamp: 600 });
		const btwUser1: AgentMessage = { role: "user", content: "Why is token expiry 15m?", timestamp: 2100 };
		const btwReply1: AgentMessage = makeAssistant({ timestamp: 2200, content: [{ type: "text", text: "Because..." }] });
		const btwUser2: AgentMessage = { role: "user", content: "What about refresh rotation?", timestamp: 2300 };

		const snapshot = captureParentPrefixSnapshot([parentSystem, parentUser, parentReply], "sess-parent", "leaf-1");
		assert.equal(snapshot.systemMessages.length, 1);

		const projected = projectBtwForkRequest(
			[childSystem, parentUser, parentReply, btwUser1, btwReply1, btwUser2],
			snapshot.systemMessages,
			2000,
			["read", "grep", "find", "ls"],
		);

		// Leading system message must equal parentSystem byte-for-byte
		assert.deepEqual(projected[0], parentSystem);
		// Child system message must be dropped so tools/system prefix stays identical
		assert.equal(projected.filter((m) => m.role === "system").length, 1);
		// All 4 parent tools stay declared on wire even though BTW only executes read-only tools
		const declaredNames = getCurrentTools(projected).map((t) => t.name);
		assert.deepEqual(declaredNames, ["read", "edit", "write", "bash"]);
		// Parent messages remain completely untouched
		assert.equal(projected[1], parentUser);
		assert.equal(projected[2], parentReply);
		// Only the first own BTW user message gets <btw_instructions> prepended
		const firstOwn = projected[3] as { role: string; content: string };
		assert.equal(firstOwn.role, "user");
		assert.match(firstOwn.content, /<btw_instructions>/);
		assert.match(firstOwn.content, /Why is token expiry 15m\?/);
		// Second BTW follow-up is untouched
		assert.equal(projected[5], btwUser2);
	});

	it("repairs dangling mid-execution tool calls at the tail without mutating earlier cached messages", () => {
		const u1: AgentMessage = { role: "user", content: "Run tests", timestamp: 100 };
		const a1: AgentMessage = makeAssistant({
			timestamp: 200,
			stopReason: "toolUse",
			content: [
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "npm test" } },
			],
		});
		const tr1: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: 250,
		};
		const orphanTr: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-nonexistent",
			toolName: "read",
			content: [{ type: "text", text: "orphan" }],
			isError: false,
			timestamp: 260,
		};
		const trailingPendingUser: AgentMessage = { role: "user", content: "Pending steer", timestamp: 280 };

		const repaired = forkSurgery([u1, a1, tr1, orphanTr, trailingPendingUser], 300);
		assert.equal(repaired[0], u1);
		assert.equal(repaired[1], a1);
		assert.equal(repaired[2], tr1);
		// Orphaned toolResult removed; synthetic toolResult appended strictly for call-2
		assert.equal(repaired.length, 4);
		const synth = repaired[3] as {
			role: string;
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: Array<{ text: string }>;
		};
		assert.equal(synth.role, "toolResult");
		assert.equal(synth.toolCallId, "call-2");
		assert.equal(synth.toolName, "bash");
		assert.equal(synth.isError, false);
		assert.equal(synth.content[0]?.text, FORKED_MID_EXECUTION_TEXT);
	});

	it("preserves signed/redacted thinking blocks for same-model and strips/downgrades them cross-model", () => {
		const signedMsg = makeAssistant({
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-sonnet-4-6",
			content: [
				{ type: "thinking", thinking: "Internal trace", thinkingSignature: "sig-xyz" },
				{ type: "thinking", thinking: "", thinkingSignature: "opaque-redacted", redacted: true },
				{ type: "text", text: "Answer" },
			],
		});

		const sameTarget = { provider: "anthropic", api: "anthropic-messages" as Api, id: "claude-sonnet-4-6" };
		const sameOut = sanitizeThinkingBlocksForModel([signedMsg], sameTarget);
		assert.equal(sameOut[0], signedMsg);

		const otherTarget = { provider: "openai", api: "openai-responses" as Api, id: "gpt-5" };
		const crossOut = sanitizeThinkingBlocksForModel([signedMsg], otherTarget);
		const converted = crossOut[0] as AssistantMessage;
		assert.equal(
			converted.content.some((b) => b.type === "thinking"),
			false,
		);
		assert.equal(converted.content.length, 2);
		assert.match((converted.content[0] as { text: string }).text, /Internal trace/);
		assert.equal((converted.content[1] as { text: string }).text, "Answer");
	});

	it("routes session-affinity headers and prompt_cache_key to parent only on same model", () => {
		const parentModel = { provider: "anthropic", api: "anthropic-messages", model: "claude-sonnet-4-6" };
		const sameModel = {
			provider: "anthropic",
			api: "anthropic-messages",
			id: "claude-sonnet-4-6",
			compat: { sendSessionAffinityHeaders: true },
		} as unknown as Model<Api>;
		const diffModel = {
			provider: "anthropic",
			api: "anthropic-messages",
			id: "claude-haiku-4-5",
			compat: { sendSessionAffinityHeaders: true },
		} as unknown as Model<Api>;

		const hSame: Record<string, string> = {};
		assert.equal(applyBtwSessionAffinity(hSame, sameModel, "sess-parent-1", parentModel), true);
		assert.equal(hSame["x-session-affinity"], "sess-parent-1");

		const hDiff: Record<string, string> = {};
		assert.equal(applyBtwSessionAffinity(hDiff, diffModel, "sess-parent-1", parentModel), false);
		assert.equal(hDiff["x-session-affinity"], undefined);

		const oaiParent = { provider: "openai", api: "openai-responses", model: "gpt-5" };
		const oaiSame = { provider: "openai", api: "openai-responses" as Api, id: "gpt-5" };
		const oaiOther = { provider: "openai", api: "openai-responses" as Api, id: "gpt-5-mini" };

		const pSame = rewriteBtwPromptCacheKey(
			{ prompt_cache_key: "child-random" },
			oaiSame,
			"sess-oai-1",
			oaiParent,
			"btw-abc",
		) as Record<string, unknown>;
		assert.equal(pSame.prompt_cache_key, "sess-oai-1");

		const pOther = rewriteBtwPromptCacheKey(
			{ prompt_cache_key: "child-random" },
			oaiOther,
			"sess-oai-1",
			oaiParent,
			"btw-abc",
		) as Record<string, unknown>;
		assert.equal(pOther.prompt_cache_key, "btw:btw-abc");
	});
});

describe("BTW execution-boundary capability gate and file overlap tracker", () => {
	it("enforces read-only allowlist at tool execution time while allowing promoted mode", () => {
		assert.equal(evaluateBtwToolCall("read", "readonly", ["read", "grep", "find", "ls"]).allowed, true);
		assert.equal(evaluateBtwToolCall("grep", "readonly", ["read", "grep", "find", "ls"]).allowed, true);

		const blockedEdit = evaluateBtwToolCall("edit", "readonly", ["read", "grep", "find", "ls"]);
		assert.equal(blockedEdit.allowed, false);
		assert.match(blockedEdit.reason ?? "", /\/btw:promote/);

		const blockedBash = evaluateBtwToolCall("bash", "readonly", ["read", "grep", "find", "ls"]);
		assert.equal(blockedBash.allowed, false);

		assert.equal(evaluateBtwToolCall("edit", "promoted", ["read", "grep", "find", "ls"]).allowed, true);
	});

	it("tracks direct and shell file mutations and triggers worktree isolation on concurrent overlap", () => {
		const tracker = new FileOverlapTracker();
		const cwd = "/repo";

		assert.deepEqual(
			extractShellMutatedPaths("echo hi > src/a.ts && cp src/a.ts src/b.ts && rm -f tmp/old.log", cwd).sort(),
			["src/a.ts", "src/b.ts", "tmp/old.log"],
		);

		tracker.onParentToolStart("tc-1", "edit", { path: "src/auth.ts" }, cwd, 1_000);
		assert.equal(tracker.hasActiveParentMutations(), true);
		const during = tracker.shouldIsolateWorktree(1_500);
		assert.equal(during.isolate, true);
		assert.match(during.reason ?? "", /actively executing/);

		tracker.onParentToolEnd("tc-1", 1_200);
		assert.equal(tracker.hasActiveParentMutations(), false);
		assert.equal(tracker.shouldIsolateWorktree(1_500).isolate, false);
		assert.equal(tracker.shouldIsolateWorktree(1_100).isolate, true);
		assert.deepEqual(tracker.getTouchedFilesSince(1_100), ["src/auth.ts"]);
	});
});
