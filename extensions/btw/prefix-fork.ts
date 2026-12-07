import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	getCurrentSystemMessage,
	getCurrentTools,
	type Model,
	type ProviderHeaders,
	type SystemMessage,
	type TextContent,
	type ThinkingContent,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { BtwExchangeEntry, BtwParentPrefixSnapshot } from "./types.ts";

export const FORKED_MID_EXECUTION_TEXT =
	"[forked mid-execution - the main session was still running this tool call when the BTW sidechain opened]";

const PROMPT_CACHE_KEY_APIS = new Set([
	"azure-openai-responses",
	"openai-codex-responses",
	"openai-completions",
	"openai-responses",
]);

export interface ModelIdentity {
	provider: string;
	api: string;
	model: string;
}

function isSystemMessage(message: AgentMessage): message is SystemMessage {
	return message.role === "system";
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant";
}

function isToolResultMessage(message: AgentMessage): message is ToolResultMessage {
	return message.role === "toolResult";
}

function hasToolCalls(message: AgentMessage): boolean {
	return (
		isAssistantMessage(message) && Array.isArray(message.content) && message.content.some((b) => b.type === "toolCall")
	);
}

function writtenBefore(message: AgentMessage, forkedAtMs: number): boolean {
	const ts = (message as { timestamp?: unknown }).timestamp;
	return typeof ts === "number" && ts < forkedAtMs;
}

export function sameModelIdentity(
	a: ModelIdentity | undefined,
	b: Pick<Model<Api>, "provider" | "api" | "id"> | ModelIdentity | undefined,
): boolean {
	if (!a || !b) return false;
	const bModel = "model" in b ? b.model : b.id;
	return a.provider === b.provider && a.api === b.api && a.model === bModel;
}

export function extractLastAssistantModel(messages: readonly AgentMessage[]): ModelIdentity | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || !isAssistantMessage(msg)) continue;
		if (typeof msg.provider === "string" && typeof msg.api === "string" && typeof msg.model === "string") {
			return { provider: msg.provider, api: msg.api, model: msg.model };
		}
	}
	return undefined;
}

/**
 * Capture the parent session's exact wire `SystemMessage` chain (`tools` + `system` sections)
 * from `context_with_system` so a forked BTW session can reproduce the exact byte-identical prefix.
 */
export function captureParentPrefixSnapshot(
	messages: readonly AgentMessage[],
	sessionId: string,
	leafId: string | null,
	model?: Pick<Model<Api>, "provider" | "api" | "id">,
	nowMs = Date.now(),
): BtwParentPrefixSnapshot {
	const systemMessages: SystemMessage[] = [];
	for (const msg of messages) {
		if (isSystemMessage(msg)) {
			systemMessages.push(structuredClone(msg));
		}
	}
	const lastModel = extractLastAssistantModel(messages);
	return {
		capturedAtMs: nowMs,
		sessionId,
		leafId,
		systemMessages,
		model: lastModel ?? (model ? { provider: model.provider, api: model.api, model: model.id } : undefined),
	};
}

/**
 * Mid-Execution Fork Surgery:
 * Repairs an in-flight parent transcript at the fork point so every `toolCall` is immediately
 * satisfied by a matching `toolResult`, while mutating NOTHING before the tail repair region
 * so the provider's cached prefix stays intact.
 */
export function forkSurgery(messages: readonly AgentMessage[], forkTimestamp = Date.now()): AgentMessage[] {
	if (messages.length === 0) return [];

	// Drop trailing user turns that have no assistant response yet (e.g. parent just submitted a turn)
	let end = messages.length;
	while (end > 0 && messages[end - 1]?.role === "user") {
		end--;
	}

	// Collect all declared toolCall IDs and satisfied toolResult IDs in the prefix up to `end`
	const callNames = new Map<string, string>();
	const resultIds = new Set<string>();
	for (let i = 0; i < end; i++) {
		const msg = messages[i]!;
		if (isAssistantMessage(msg) && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall") callNames.set(block.id, block.name);
			}
		} else if (isToolResultMessage(msg)) {
			resultIds.add(msg.toolCallId);
		}
	}

	// Scan the active trailing tool-execution region (assistant toolCall + interleaved toolResults)
	let regionStart = end;
	while (regionStart > 0) {
		const prev = messages[regionStart - 1]!;
		if (isToolResultMessage(prev) || hasToolCalls(prev)) {
			regionStart--;
			continue;
		}
		break;
	}

	const region = messages.slice(regionStart, end);
	const regionCallIds: string[] = [];
	const seenRegionCalls = new Set<string>();
	for (const msg of region) {
		if (!isAssistantMessage(msg) || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (block.type === "toolCall" && !seenRegionCalls.has(block.id)) {
				seenRegionCalls.add(block.id);
				regionCallIds.push(block.id);
			}
		}
	}

	// Filter any orphaned toolResults inside the tail region whose toolCall does not exist
	const keptRegion = region.filter((msg) => !isToolResultMessage(msg) || callNames.has(msg.toolCallId));

	const synthesized: ToolResultMessage[] = [];
	for (const id of regionCallIds) {
		if (resultIds.has(id)) continue;
		synthesized.push({
			role: "toolResult",
			toolCallId: id,
			toolName: callNames.get(id) ?? "unknown",
			content: [{ type: "text", text: FORKED_MID_EXECUTION_TEXT }],
			isError: false,
			timestamp: forkTimestamp,
		});
	}

	const cut = end < messages.length;
	if (!cut && keptRegion.length === region.length && synthesized.length === 0) {
		return [...messages];
	}
	return [...messages.slice(0, regionStart), ...keptRegion, ...synthesized];
}

/**
 * Signed Thinking Portability:
 * - Same model: keep signed & redacted thinking blocks verbatim to preserve cryptographic signatures and prefix cache.
 * - Different model: drop redacted thinking blocks and downgrade readable thinking blocks into plain text without signatures.
 */
export function sanitizeThinkingBlocksForModel(
	messages: readonly AgentMessage[],
	targetModel: Pick<Model<Api>, "provider" | "api" | "id"> | undefined,
): AgentMessage[] {
	if (!targetModel) return [...messages];

	let changedAny = false;
	const out: AgentMessage[] = [];
	for (const msg of messages) {
		if (!isAssistantMessage(msg) || !Array.isArray(msg.content)) {
			out.push(msg);
			continue;
		}
		const msgModel: ModelIdentity | undefined =
			typeof msg.provider === "string" && typeof msg.api === "string" && typeof msg.model === "string"
				? { provider: msg.provider, api: msg.api, model: msg.model }
				: undefined;
		if (sameModelIdentity(msgModel, targetModel)) {
			out.push(msg);
			continue;
		}

		let msgChanged = false;
		const nextContent: AssistantMessage["content"] = [];
		for (const block of msg.content) {
			if (block.type === "thinking") {
				const tb = block as ThinkingContent;
				msgChanged = true;
				if (tb.redacted) {
					// Redacted Anthropic thinking payloads are opaque and bound to the signing model; drop cross-model.
					continue;
				}
				const trimmed = tb.thinking?.trim();
				if (trimmed) {
					const textBlock: TextContent = { type: "text", text: `[Inherited reasoning]\n${trimmed}` };
					nextContent.push(textBlock);
				}
				continue;
			}
			nextContent.push(block);
		}
		if (!msgChanged) {
			out.push(msg);
			continue;
		}
		changedAny = true;
		if (nextContent.length === 0) {
			nextContent.push({ type: "text", text: "" });
		}
		out.push({ ...msg, content: nextContent });
	}

	return changedAny ? out : [...messages];
}

export function buildBtwInstructionsBlock(readonlyTools: readonly string[], extraNote?: string): string {
	const toolsText = readonlyTools.length > 0 ? readonlyTools.join(", ") : "none";
	const lines = [
		"<btw_instructions>",
		"You are running inside a temporary read-only BTW sidechain forked from the parent session.",
		"The system prompt and tool declarations above belong to the parent session and are preserved verbatim so this request reuses the parent's prompt cache.",
		`Executable tools in this BTW sidechain: ${toolsText}. Any other declared tool is blocked at the execution boundary.`,
		"Do not attempt to edit files, run shell commands, or continue the main session's pending mutations.",
		"Answer concisely from inherited context and read-only inspection. If the user asks for edits or execution, suggest promoting this thread with /btw:promote.",
	];
	if (extraNote?.trim()) {
		lines.push(extraNote.trim());
	}
	lines.push("</btw_instructions>");
	return lines.join("\n");
}

function prependTextToUserMessage(message: AgentMessage, prefixText: string): AgentMessage {
	if (message.role !== "user") return message;
	const content = message.content;
	if (typeof content === "string") {
		if (content.includes("<btw_instructions>")) return message;
		return { ...message, content: `${prefixText}\n\n${content}` };
	}
	if (Array.isArray(content)) {
		const first = content[0];
		if (first && first.type === "text" && first.text.includes("<btw_instructions>")) return message;
		return { ...message, content: [{ type: "text", text: prefixText }, ...content] };
	}
	return message;
}

/**
 * Prefix Invariance Projection for BTW `context_with_system`:
 * - Keeps the parent's exact `inheritedSystemMessages` (including declared parent `tools` and `system` sections).
 * - Drops child-generated `SystemMessage` entries so `tools -> system` stays byte-identical to the parent.
 * - Injects `<btw_instructions>` at the start of the first BTW user message (after the entire inherited prefix).
 * - If no inherited non-system messages remain (e.g. post-compaction), appends a standalone `<btw_boundary>` system message.
 */
export function projectBtwForkRequest(
	messages: readonly AgentMessage[],
	inheritedSystemMessages: readonly SystemMessage[],
	forkedAtMs: number,
	readonlyTools: readonly string[],
	options: { extraNote?: string } = {},
): AgentMessage[] {
	const instructions = buildBtwInstructionsBlock(readonlyTools, options.extraNote);
	const isOwn = (m: AgentMessage) => !writtenBefore(m, forkedAtMs);
	const hasInheritedConversation = messages.some((m) => !isSystemMessage(m) && !isOwn(m));

	if (inheritedSystemMessages.length === 0 || !hasInheritedConversation) {
		// No parent prefix left to match (e.g. blank session or compacted BTW); inject a clean boundary section.
		const firstNonSystem = messages.findIndex((m) => !isSystemMessage(m));
		const boundaryMsg: SystemMessage = {
			role: "system",
			content: "",
			sections: { btw_boundary: instructions },
			timestamp: forkedAtMs,
		};
		return firstNonSystem === -1
			? [...messages, boundaryMsg]
			: [...messages.slice(0, firstNonSystem), boundaryMsg, ...messages.slice(firstNonSystem)];
	}

	const sentInheritedSystems = messages.filter((m): m is SystemMessage => isSystemMessage(m) && !isOwn(m));
	const uncollapsed =
		sentInheritedSystems.length === inheritedSystemMessages.length &&
		sentInheritedSystems.every((m, idx) => JSON.stringify(m) === JSON.stringify(inheritedSystemMessages[idx]));

	const conversation = messages.filter((m) => !isSystemMessage(m));
	const headSystem = getCurrentSystemMessage(inheritedSystemMessages);

	const next: AgentMessage[] = uncollapsed
		? messages.filter((m) => !isSystemMessage(m) || !isOwn(m))
		: [...(headSystem ? [headSystem] : []), ...conversation];

	const firstOwnUserIndex = next.findIndex((m) => m.role === "user" && isOwn(m));
	if (firstOwnUserIndex !== -1) {
		next[firstOwnUserIndex] = prependTextToUserMessage(next[firstOwnUserIndex]!, instructions);
		return next;
	}

	// Fallback if no own user message yet
	const firstOwnIndex = next.findIndex((m) => !isSystemMessage(m) && isOwn(m));
	const sectionMsg: SystemMessage = {
		role: "system",
		content: "",
		sections: { btw_instructions: instructions },
		timestamp: forkedAtMs,
	};
	const insertAt = firstOwnIndex === -1 ? next.length : firstOwnIndex;
	return [...next.slice(0, insertAt), sectionMsg, ...next.slice(insertAt)];
}

/**
 * Session-Affinity Header Routing:
 * Same-model BTW forks reuse the parent's session ID on Anthropic-style routers so the request
 * hits the backend replica holding the parent's KV cache. Different models keep their own ID.
 */
export function applyBtwSessionAffinity(
	headers: ProviderHeaders,
	model: Model<Api> | undefined,
	parentSessionId: string | undefined,
	parentModel: ModelIdentity | undefined,
): boolean {
	const parent = parentSessionId?.trim();
	if (!headers || !parent || !model || model.api !== "anthropic-messages") return false;
	if (!sameModelIdentity(parentModel, model)) return false;
	const compat = (model as { compat?: { sendSessionAffinityHeaders?: boolean; sessionAffinityFormat?: string } })
		.compat;
	if (!compat?.sendSessionAffinityHeaders) return false;
	const headerName = compat.sessionAffinityFormat === "openrouter" ? "x-session-id" : "x-session-affinity";
	headers[headerName] = parent;
	return true;
}

/**
 * OpenAI / Codex / Azure `prompt_cache_key` Routing:
 * Same-model BTW forks pin `prompt_cache_key` to `parentSessionId`; different models get a
 * thread-scoped key so they never collide with the parent's cache shard.
 */
export function rewriteBtwPromptCacheKey(
	payload: unknown,
	model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined,
	parentSessionId: string | undefined,
	parentModel: ModelIdentity | undefined,
	threadId: string,
): unknown {
	if (!model || !PROMPT_CACHE_KEY_APIS.has(model.api)) return undefined;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	const rec = payload as Record<string, unknown>;
	if (typeof rec.prompt_cache_key !== "string") return undefined;

	const sameModel = sameModelIdentity(parentModel, model);
	const desiredKey = sameModel && parentSessionId?.trim() ? parentSessionId.trim() : `btw:${threadId}`;
	if (rec.prompt_cache_key === desiredKey) return undefined;
	return { ...rec, prompt_cache_key: desiredKey };
}

/**
 * Inspect whether a projected request kept the parent's declared tool set intact.
 */
export function countDeclaredTools(messages: readonly AgentMessage[]): number {
	return getCurrentTools(messages).length;
}

/**
 * Build a compact, signature-free context brief for cross-model Multi-Agent Debate so external
 * models get high-signal background without cold-reading the parent's entire 100k+ token history.
 */
export function buildDebateContextBrief(
	topic: string,
	exchanges: readonly BtwExchangeEntry[],
	recentParentMessages: readonly AgentMessage[],
	maxChars = 12_000,
): string {
	const parts: string[] = [];
	parts.push(`# Deliberation Topic\n${topic.trim()}`);

	if (exchanges.length > 0) {
		const sideLines: string[] = [];
		for (const ex of exchanges.slice(-8)) {
			const speaker = ex.debateSpeaker ? `${ex.role}:${ex.debateSpeaker}` : ex.role;
			const snippet = ex.text.trim().slice(0, 1_500);
			if (snippet) sideLines.push(`- [${speaker}] ${snippet}`);
		}
		if (sideLines.length > 0) {
			parts.push(`# Prior BTW Sidechain Context\n${sideLines.join("\n")}`);
		}
	}

	if (recentParentMessages.length > 0) {
		const parentLines: string[] = [];
		for (const msg of recentParentMessages.slice(-8)) {
			if (msg.role === "user") {
				const text =
					typeof msg.content === "string"
						? msg.content
						: msg.content
								.filter((b): b is TextContent => b.type === "text")
								.map((b) => b.text)
								.join("\n");
				const clean = text.trim().slice(0, 800);
				if (clean) parentLines.push(`- [parent user] ${clean}`);
			} else if (isAssistantMessage(msg)) {
				const text = msg.content
					.filter((b): b is TextContent => b.type === "text")
					.map((b) => b.text)
					.join("\n")
					.trim()
					.slice(0, 800);
				if (text) parentLines.push(`- [parent assistant] ${text}`);
			}
		}
		if (parentLines.length > 0) {
			parts.push(`# Recent Main Session Context (Distilled)\n${parentLines.join("\n")}`);
		}
	}

	const joined = parts.join("\n\n");
	return joined.length > maxChars ? `${joined.slice(0, maxChars - 3)}...` : joined;
}
