import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolvePiAgentDir } from "./config.ts";

type SessionReader = ExtensionContext["sessionManager"];

import {
	type BtwAnchorSnapshot,
	type BtwDriftStatus,
	type BtwExchangeEntry,
	type BtwModelRef,
	type BtwSearchResult,
	type BtwThreadLifecycle,
	type BtwThreadMode,
	type BtwThreadRecord,
	type BtwThreadSummary,
	emptyBtwUsage,
	truncateAscii,
} from "./types.ts";

interface StoreIndexFile {
	version: 1;
	threads: Record<string, BtwThreadSummary>;
}

function sanitizeSegment(raw: string): string {
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
	return cleaned.length > 0 ? cleaned.slice(0, 96) : "default";
}

function atomicWriteJson(filePath: string, data: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function summarizeThread(thread: BtwThreadRecord): BtwThreadSummary {
	let preview = "";
	for (let i = thread.exchanges.length - 1; i >= 0; i--) {
		const ex = thread.exchanges[i];
		if (!ex) continue;
		const single = ex.text.replace(/\s+/g, " ").trim();
		if (single) {
			preview = truncateAscii(single, 120);
			break;
		}
	}
	return {
		id: thread.id,
		...(thread.title ? { title: thread.title } : {}),
		lifecycle: thread.lifecycle,
		mode: thread.mode,
		cwd: thread.cwd,
		parentSessionId: thread.anchor.parentSessionId,
		anchorLeafId: thread.anchor.anchorLeafId,
		...(thread.promotedRunId ? { promotedRunId: thread.promotedRunId } : {}),
		createdAtMs: thread.createdAtMs,
		updatedAtMs: thread.updatedAtMs,
		exchangeCount: thread.exchanges.length,
		preview,
		...(thread.lastCacheHitRatio !== undefined ? { lastCacheHitRatio: thread.lastCacheHitRatio } : {}),
	};
}

export class BtwThreadStore {
	readonly rootDir: string;
	private readonly persistEphemeral: boolean;
	private readonly memory = new Map<string, BtwThreadRecord>();
	private indexCache: StoreIndexFile | undefined;
	private lastCreatedAtMs = 0;

	constructor(options: { rootDir?: string; persistEphemeral?: boolean } = {}) {
		this.rootDir = options.rootDir?.trim() || join(resolvePiAgentDir(), "btw-threads");
		this.persistEphemeral = options.persistEphemeral ?? false;
	}

	private indexPath(): string {
		return join(this.rootDir, "index.json");
	}

	private threadFilePath(parentSessionId: string, threadId: string): string {
		return join(this.rootDir, sanitizeSegment(parentSessionId), `${sanitizeSegment(threadId)}.json`);
	}

	private loadIndex(): StoreIndexFile {
		if (this.indexCache) return this.indexCache;
		const raw = readJsonSafe<StoreIndexFile>(this.indexPath());
		if (raw && raw.version === 1 && raw.threads && typeof raw.threads === "object") {
			this.indexCache = { version: 1, threads: { ...raw.threads } };
		} else {
			this.indexCache = { version: 1, threads: {} };
		}
		return this.indexCache;
	}

	private flushIndex(index: StoreIndexFile): void {
		this.indexCache = index;
		atomicWriteJson(this.indexPath(), index);
	}

	private shouldPersist(thread: BtwThreadRecord): boolean {
		return this.persistEphemeral || thread.lifecycle !== "ephemeral";
	}

	createThread(input: {
		id?: string;
		title?: string;
		cwd: string;
		anchor: BtwAnchorSnapshot;
		mode?: BtwThreadMode;
		lifecycle?: BtwThreadLifecycle;
		modelOverride?: BtwModelRef;
		nowMs?: number;
	}): BtwThreadRecord {
		const rawNow = input.nowMs ?? Date.now();
		const now = input.nowMs !== undefined ? rawNow : Math.max(rawNow, this.lastCreatedAtMs + 1);
		this.lastCreatedAtMs = Math.max(this.lastCreatedAtMs, now);
		const id = input.id?.trim() || `btw-${randomUUID().slice(0, 8)}`;
		const lifecycle: BtwThreadLifecycle = input.lifecycle ?? (input.title?.trim() ? "saved" : "ephemeral");
		const record: BtwThreadRecord = {
			version: 1,
			id,
			...(input.title?.trim() ? { title: input.title.trim() } : {}),
			lifecycle,
			mode: input.mode ?? "readonly",
			cwd: input.cwd,
			createdAtMs: now,
			updatedAtMs: now,
			anchor: { ...input.anchor },
			...(input.modelOverride ? { modelOverride: { ...input.modelOverride } } : {}),
			localUsage: emptyBtwUsage(),
			exchanges: [],
		};
		this.memory.set(record.id, record);
		if (this.shouldPersist(record)) {
			this.persistThread(record);
		}
		return record;
	}

	persistThread(thread: BtwThreadRecord): void {
		this.memory.set(thread.id, thread);
		if (!this.shouldPersist(thread)) return;
		const filePath = this.threadFilePath(thread.anchor.parentSessionId, thread.id);
		atomicWriteJson(filePath, thread);
		const index = this.loadIndex();
		index.threads[thread.id] = summarizeThread(thread);
		this.flushIndex(index);
	}

	saveThread(threadId: string): BtwThreadRecord | undefined {
		const thread = this.getThread(threadId);
		if (!thread) return undefined;
		if (thread.lifecycle === "ephemeral") {
			thread.lifecycle = "saved";
		}
		thread.updatedAtMs = Date.now();
		this.persistThread(thread);
		return thread;
	}

	renameThread(threadId: string, title: string): BtwThreadRecord | undefined {
		const cleaned = title.trim();
		if (!cleaned) return undefined;
		const thread = this.getThread(threadId);
		if (!thread) return undefined;
		thread.title = cleaned;
		if (thread.lifecycle === "ephemeral") {
			thread.lifecycle = "saved";
		}
		thread.updatedAtMs = Date.now();
		this.persistThread(thread);
		return thread;
	}

	markPromoted(
		threadId: string,
		promotion: { runId: string; agent: string; worktree?: boolean; asyncDir?: string },
	): BtwThreadRecord | undefined {
		const thread = this.getThread(threadId);
		if (!thread) return undefined;
		thread.lifecycle = "promoted";
		thread.mode = "promoted";
		thread.promotedRunId = promotion.runId;
		thread.promotedAgent = promotion.agent;
		thread.promotedWorktree = promotion.worktree;
		if (promotion.asyncDir) thread.promotedAsyncDir = promotion.asyncDir;
		thread.updatedAtMs = Date.now();
		this.persistThread(thread);
		return thread;
	}

	appendExchange(threadId: string, exchange: BtwExchangeEntry): BtwThreadRecord | undefined {
		const thread = this.getThread(threadId);
		if (!thread) return undefined;
		thread.exchanges.push(exchange);
		thread.updatedAtMs = exchange.timestamp || Date.now();
		if (exchange.cacheHitRatio !== undefined) {
			thread.lastCacheHitRatio = exchange.cacheHitRatio;
		}
		this.persistThread(thread);
		return thread;
	}

	getThread(threadId: string): BtwThreadRecord | undefined {
		const inMem = this.memory.get(threadId);
		if (inMem) return inMem;
		const index = this.loadIndex();
		const summary = index.threads[threadId];
		if (!summary) return undefined;
		const loaded = readJsonSafe<BtwThreadRecord>(this.threadFilePath(summary.parentSessionId, threadId));
		if (loaded && loaded.version === 1) {
			this.memory.set(loaded.id, loaded);
			return loaded;
		}
		return undefined;
	}

	findThread(query: string, parentSessionId?: string): BtwThreadRecord | undefined {
		const q = query.trim();
		if (!q) return undefined;
		const exact = this.getThread(q);
		if (exact) return exact;

		const candidates = this.listThreads({
			parentSessionId,
			includeAllSessions: !parentSessionId,
			includeEphemeral: true,
		});
		const lower = q.toLowerCase();

		// 1. Exact title match
		const byExactTitle = candidates.find((c) => c.title?.toLowerCase() === lower);
		if (byExactTitle) return this.getThread(byExactTitle.id);

		// 2. ID prefix match
		const byIdPrefix = candidates.find((c) => c.id.toLowerCase().startsWith(lower));
		if (byIdPrefix) return this.getThread(byIdPrefix.id);

		// 3. Substring match on title or preview
		const bySub = candidates.find(
			(c) => c.title?.toLowerCase().includes(lower) || c.preview.toLowerCase().includes(lower),
		);
		if (bySub) return this.getThread(bySub.id);

		// 4. Fallback across all sessions if scoped search missed
		if (parentSessionId) {
			return this.findThread(query, undefined);
		}
		return undefined;
	}

	listThreads(
		options: { parentSessionId?: string; includeAllSessions?: boolean; includeEphemeral?: boolean } = {},
	): BtwThreadSummary[] {
		const includeAll = options.includeAllSessions === true || !options.parentSessionId;
		const includeEphemeral = options.includeEphemeral !== false;
		const merged = new Map<string, BtwThreadSummary>();

		const index = this.loadIndex();
		for (const summary of Object.values(index.threads)) {
			if (!includeAll && summary.parentSessionId !== options.parentSessionId) continue;
			if (!includeEphemeral && summary.lifecycle === "ephemeral") continue;
			merged.set(summary.id, summary);
		}

		for (const thread of this.memory.values()) {
			if (!includeAll && thread.anchor.parentSessionId !== options.parentSessionId) continue;
			if (!includeEphemeral && thread.lifecycle === "ephemeral") continue;
			merged.set(thread.id, summarizeThread(thread));
		}

		return [...merged.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
	}

	/**
	 * List all BTW threads belonging to `parentSessionId` (including ephemeral) in chronological
	 * creation order (`oldest -> newest`) for `<-` / `->` session history navigation.
	 */
	listSessionThreadsChronological(parentSessionId: string): BtwThreadSummary[] {
		if (!parentSessionId) return [];
		return this.listThreads({
			parentSessionId,
			includeAllSessions: false,
			includeEphemeral: true,
		}).sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
	}

	searchThreads(
		query: string,
		options: {
			parentSessionId?: string;
			includeAllSessions?: boolean;
			limit?: number;
		} = {},
	): BtwSearchResult[] {
		const trimmed = query.trim();
		const limit = options.limit ?? 20;
		const summaries = this.listThreads({
			parentSessionId: options.parentSessionId,
			includeAllSessions: options.includeAllSessions,
			includeEphemeral: true,
		});

		if (!trimmed) {
			return summaries.slice(0, limit).map((summary) => ({
				summary,
				score: 1,
				snippet: summary.preview || "(empty thread)",
			}));
		}

		const terms = trimmed
			.toLowerCase()
			.split(/\s+/)
			.filter((t) => t.length > 0);

		const results: BtwSearchResult[] = [];
		for (const summary of summaries) {
			const full = this.getThread(summary.id);
			let score = 0;
			let bestSnippet = summary.preview;

			const titleLower = (summary.title ?? "").toLowerCase();
			const idLower = summary.id.toLowerCase();
			const leafLower = (summary.anchorLeafId ?? "").toLowerCase();
			const modeLower = summary.mode.toLowerCase();

			for (const term of terms) {
				if (idLower === term) score += 20;
				else if (idLower.includes(term)) score += 8;

				if (titleLower === term) score += 18;
				else if (titleLower.includes(term)) score += 10;

				if (leafLower.includes(term)) score += 5;
				if (modeLower === term) score += 4;
			}

			if (full) {
				for (const ex of full.exchanges) {
					const text = ex.text;
					const lower = text.toLowerCase();
					let matchedTermIdx = -1;
					let exchangeHits = 0;
					for (const term of terms) {
						const idx = lower.indexOf(term);
						if (idx !== -1) {
							exchangeHits += 1;
							if (matchedTermIdx === -1) matchedTermIdx = idx;
						}
					}
					if (exchangeHits > 0) {
						score += exchangeHits * 3;
						if (matchedTermIdx !== -1) {
							const start = Math.max(0, matchedTermIdx - 32);
							const rawSlice = text
								.slice(start, start + 110)
								.replace(/\s+/g, " ")
								.trim();
							bestSnippet = `${start > 0 ? "..." : ""}${truncateAscii(rawSlice, 108)}`;
						}
					}
				}
			}

			if (score > 0) {
				results.push({ summary, score, snippet: bestSnippet || "(match in metadata)" });
			}
		}

		results.sort((a, b) => b.score - a.score || b.summary.updatedAtMs - a.summary.updatedAtMs);
		return results.slice(0, limit);
	}

	deleteThread(threadId: string): boolean {
		const existingMem = this.memory.get(threadId);
		const index = this.loadIndex();
		const existingIdx = index.threads[threadId];
		if (!existingMem && !existingIdx) return false;

		const parentSessionId = existingMem?.anchor.parentSessionId ?? existingIdx?.parentSessionId;
		this.memory.delete(threadId);

		if (parentSessionId) {
			const filePath = this.threadFilePath(parentSessionId, threadId);
			try {
				if (existsSync(filePath)) unlinkSync(filePath);
			} catch {
				// Ignore unlink error
			}
		}

		if (existingIdx) {
			delete index.threads[threadId];
			this.flushIndex(index);
		}
		return true;
	}

	pruneEphemeral(maxAgeMs: number, nowMs = Date.now()): number {
		let removed = 0;
		for (const thread of [...this.memory.values()]) {
			if (thread.lifecycle === "ephemeral" && nowMs - thread.updatedAtMs > maxAgeMs) {
				if (this.deleteThread(thread.id)) removed += 1;
			}
		}
		const index = this.loadIndex();
		for (const summary of Object.values(index.threads)) {
			if (summary.lifecycle === "ephemeral" && nowMs - summary.updatedAtMs > maxAgeMs) {
				if (this.deleteThread(summary.id)) removed += 1;
			}
		}
		return removed;
	}

	clearInMemoryEphemeralForSession(parentSessionId: string): number {
		let cleared = 0;
		for (const thread of [...this.memory.values()]) {
			if (
				thread.anchor.parentSessionId === parentSessionId &&
				thread.lifecycle === "ephemeral" &&
				!this.persistEphemeral
			) {
				this.memory.delete(thread.id);
				cleared += 1;
			}
		}
		return cleared;
	}

	/** Remove entire store directory (intended for isolated test cleanup). */
	disposeForTests(): void {
		this.memory.clear();
		this.indexCache = undefined;
		rmSync(this.rootDir, { recursive: true, force: true });
	}
}

function entryMessageText(entry: SessionEntry): string | undefined {
	if (entry.type !== "message") return undefined;
	const msg = entry.message;
	if (msg.role === "user") {
		if (typeof msg.content === "string") return msg.content.trim();
		if (Array.isArray(msg.content)) {
			return msg.content
				.filter((b): b is TextContent => b.type === "text")
				.map((b) => b.text)
				.join("\n")
				.trim();
		}
	} else if (msg.role === "assistant" && Array.isArray(msg.content)) {
		return msg.content
			.filter((b): b is TextContent => b.type === "text")
			.map((b) => b.text)
			.join("\n")
			.trim();
	}
	return undefined;
}

/**
 * Compute Snapshot Isolation drift & orphan status for a BTW thread relative to the live parent SessionManager.
 */
export function computeAnchorDrift(
	thread: Pick<BtwThreadRecord, "anchor">,
	sessionManager: Pick<SessionReader, "getSessionId" | "getLeafId" | "getBranch" | "getEntries">,
	parentTouchedFiles: readonly string[] = [],
): BtwDriftStatus {
	const currentSessionId = sessionManager.getSessionId();
	const currentLeafId = sessionManager.getLeafId();
	const anchorLeafId = thread.anchor.anchorLeafId;

	if (thread.anchor.parentSessionId !== currentSessionId) {
		return {
			state: "orphaned",
			driftTurns: 0,
			currentLeafId,
			compactedAfterAnchor: false,
			parentTouchedFiles: [...parentTouchedFiles],
		};
	}

	const branch = sessionManager.getBranch();
	if (anchorLeafId === null) {
		if (branch.length === 0) {
			return {
				state: "aligned",
				driftTurns: 0,
				currentLeafId,
				compactedAfterAnchor: false,
				parentTouchedFiles: [...parentTouchedFiles],
			};
		}
		let turns = 0;
		let compacted = false;
		for (const entry of branch) {
			if (entry.type === "compaction") compacted = true;
			if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
				turns += 1;
			}
		}
		return {
			state: compacted ? "compacted" : turns > 0 ? "drifted" : "aligned",
			driftTurns: turns,
			currentLeafId,
			compactedAfterAnchor: compacted,
			parentTouchedFiles: [...parentTouchedFiles],
		};
	}

	if (currentLeafId === anchorLeafId) {
		return {
			state: "aligned",
			driftTurns: 0,
			currentLeafId,
			compactedAfterAnchor: false,
			parentTouchedFiles: [...parentTouchedFiles],
		};
	}

	const anchorIdx = branch.findIndex((e) => e.id === anchorLeafId);
	if (anchorIdx === -1) {
		// Anchor is no longer on the active branch (user navigated via /tree or session compacted away from it)
		return {
			state: "orphaned",
			driftTurns: 0,
			currentLeafId,
			compactedAfterAnchor: false,
			parentTouchedFiles: [...parentTouchedFiles],
		};
	}

	let driftTurns = 0;
	let compactedAfterAnchor = false;
	for (let i = anchorIdx + 1; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type === "compaction") compactedAfterAnchor = true;
		if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
			driftTurns += 1;
		}
	}

	return {
		state: compactedAfterAnchor ? "compacted" : driftTurns > 0 ? "drifted" : "aligned",
		driftTurns,
		currentLeafId,
		compactedAfterAnchor,
		parentTouchedFiles: [...parentTouchedFiles],
	};
}

/**
 * Tail-only incremental import from main session (appends new main turns without rebasing BTW's prefix cache).
 */
export function extractIncrementalParentUpdates(
	thread: Pick<BtwThreadRecord, "anchor">,
	sessionManager: Pick<SessionReader, "getLeafId" | "getBranch">,
	maxChars = 8_000,
): { text: string; fromLeafId: string | null; toLeafId: string | null; count: number } | undefined {
	const toLeafId = sessionManager.getLeafId();
	const fromLeafId = thread.anchor.lastImportedLeafId ?? thread.anchor.anchorLeafId;
	if (toLeafId === fromLeafId) return undefined;

	const branch = sessionManager.getBranch();
	const startIdx = fromLeafId === null ? 0 : branch.findIndex((e) => e.id === fromLeafId) + 1;
	if (fromLeafId !== null && startIdx === 0) {
		// Anchor is orphaned from active branch; cannot extract linear delta
		return undefined;
	}

	const lines: string[] = [];
	let count = 0;
	for (let i = startIdx; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type === "compaction") {
			lines.push(`[compaction summary]: ${truncateAscii(entry.summary.replace(/\s+/g, " ").trim(), 1_200)}`);
			count += 1;
			continue;
		}
		const text = entryMessageText(entry);
		if (!text || entry.type !== "message") continue;
		const role = entry.message.role;
		lines.push(`[${role}]: ${truncateAscii(text, 1_400)}`);
		count += 1;
	}

	if (count === 0) return undefined;
	const body = truncateAscii(lines.join("\n\n"), maxChars);
	const wrapped = [
		`<main_session_updates from_leaf="${fromLeafId ?? "root"}" to_leaf="${toLeafId ?? "none"}" count="${count}">`,
		body,
		"</main_session_updates>",
	].join("\n");
	return { text: wrapped, fromLeafId, toLeafId, count };
}
