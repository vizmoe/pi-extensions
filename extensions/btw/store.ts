import { randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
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
	type BtwStoreDoctorReport,
	type BtwThreadLifecycle,
	type BtwThreadMode,
	type BtwThreadRecord,
	type BtwThreadSummary,
	type BtwUsageTotals,
	emptyBtwUsage,
	truncateAscii,
} from "./types.ts";

interface StoreIndexFile {
	version: 1;
	threads: Record<string, BtwThreadSummary>;
}

interface IndexLockPayload {
	pid: number;
	token: string;
	expiresAtMs: number;
}

interface FileStatSignature {
	sig: string;
	mtimeNs: bigint;
}

const INDEX_LOCK_TTL_MS = 5_000;
const INDEX_LOCK_ACQUIRE_TIMEOUT_MS = 6_500;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(delayMs: number): void {
	if (delayMs > 0) {
		Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, delayMs);
	}
}

function sanitizeSegment(raw: string): string {
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
	return cleaned.length > 0 ? cleaned.slice(0, 96) : "default";
}

function atomicWriteJson(filePath: string, data: unknown): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore cleanup failure
		}
		throw error;
	}
}

function readJsonSafe<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function readJsonResult(filePath: string): { ok: true; value: unknown } | { ok: false; reason: string } {
	try {
		return { ok: true, value: JSON.parse(readFileSync(filePath, "utf8")) };
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `invalid JSON: ${msg}` };
	}
}

function statSignature(filePath: string): FileStatSignature | undefined {
	try {
		const st = statSync(filePath, { bigint: true });
		return {
			sig: `${st.mtimeNs}:${st.size}:${st.ino}`,
			mtimeNs: st.mtimeNs,
		};
	} catch {
		return undefined;
	}
}

function collectSubdirMtimes(rootDir: string): Map<string, bigint> {
	const result = new Map<string, bigint>();
	try {
		for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const st = statSignature(join(rootDir, entry.name));
			if (st) result.set(entry.name, st.mtimeNs);
		}
	} catch {
		// Directory unreadable or absent
	}
	return result;
}

function isValidIndexFile(raw: unknown): raw is StoreIndexFile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const rec = raw as Record<string, unknown>;
	return rec.version === 1 && rec.threads !== null && typeof rec.threads === "object" && !Array.isArray(rec.threads);
}

function validateThreadRecord(raw: unknown): { ok: true; record: BtwThreadRecord } | { ok: false; reason: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, reason: "invalid schema: root is not an object" };
	}
	const rec = raw as Record<string, unknown>;
	if (rec.version !== 1) {
		return { ok: false, reason: `invalid schema: unsupported version ${String(rec.version)}` };
	}
	if (rec.schemaVersion !== undefined && rec.schemaVersion !== 1 && rec.schemaVersion !== 2) {
		return { ok: false, reason: `invalid schema: unsupported schemaVersion ${String(rec.schemaVersion)}` };
	}
	if (typeof rec.id !== "string" || rec.id.length === 0) {
		return { ok: false, reason: "invalid schema: missing or empty id" };
	}
	const anchor = rec.anchor as Record<string, unknown> | undefined;
	if (!anchor || typeof anchor !== "object" || Array.isArray(anchor) || typeof anchor.parentSessionId !== "string") {
		return { ok: false, reason: "invalid schema: missing anchor.parentSessionId" };
	}
	if (!Array.isArray(rec.exchanges)) {
		return { ok: false, reason: "invalid schema: exchanges is not an array" };
	}
	return { ok: true, record: raw as BtwThreadRecord };
}

function isValidThreadRecord(raw: unknown): raw is BtwThreadRecord {
	return validateThreadRecord(raw).ok;
}

function normalizeUsageTotals(raw: unknown): { usage: BtwUsageTotals; changed: boolean } {
	const base = emptyBtwUsage();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { usage: base, changed: true };
	}
	const rec = raw as Record<string, unknown>;
	let changed = false;
	const pick = (key: keyof BtwUsageTotals): number => {
		const val = rec[key];
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
		changed = true;
		return 0;
	};
	const usage: BtwUsageTotals = {
		input: pick("input"),
		output: pick("output"),
		cacheRead: pick("cacheRead"),
		cacheWrite: pick("cacheWrite"),
		cost: pick("cost"),
		turns: pick("turns"),
	};
	return { usage, changed };
}

function normalizeThreadRecord(
	record: BtwThreadRecord,
	options: { upgradeSchemaVersion?: boolean } = {},
): { normalized: BtwThreadRecord; migrated: boolean } {
	const upgradeSchemaVersion = options.upgradeSchemaVersion ?? true;
	let migrated = false;

	const raw = record as unknown as Record<string, unknown>;
	const rawAnchor = record.anchor as unknown as Record<string, unknown>;
	const { usage: localUsage, changed: usageChanged } = normalizeUsageTotals(raw.localUsage);
	if (usageChanged) migrated = true;

	const validLifecycle = raw.lifecycle === "ephemeral" || raw.lifecycle === "saved" || raw.lifecycle === "promoted";
	const lifecycle: BtwThreadLifecycle = validLifecycle
		? (raw.lifecycle as BtwThreadLifecycle)
		: record.promotedRunId
			? "promoted"
			: "saved";
	if (!validLifecycle) migrated = true;

	const validMode = raw.mode === "readonly" || raw.mode === "promoted" || raw.mode === "debate";
	const mode: BtwThreadMode = validMode ? (raw.mode as BtwThreadMode) : record.promotedRunId ? "promoted" : "readonly";
	if (!validMode) migrated = true;

	const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
	if (typeof raw.cwd !== "string") migrated = true;

	const fallbackTs =
		typeof rawAnchor.forkedAtMs === "number" && Number.isFinite(rawAnchor.forkedAtMs)
			? rawAnchor.forkedAtMs
			: Date.now();
	const createdAtMs =
		typeof raw.createdAtMs === "number" && Number.isFinite(raw.createdAtMs) ? raw.createdAtMs : fallbackTs;
	if (createdAtMs !== raw.createdAtMs) migrated = true;

	const updatedAtMs =
		typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : createdAtMs;
	if (updatedAtMs !== raw.updatedAtMs) migrated = true;

	const parentSessionFile =
		typeof rawAnchor.parentSessionFile === "string" || rawAnchor.parentSessionFile === null
			? rawAnchor.parentSessionFile
			: null;
	if (parentSessionFile !== rawAnchor.parentSessionFile) migrated = true;

	const anchorLeafId =
		typeof rawAnchor.anchorLeafId === "string" || rawAnchor.anchorLeafId === null ? rawAnchor.anchorLeafId : null;
	if (anchorLeafId !== rawAnchor.anchorLeafId) migrated = true;

	const forkedAtMs =
		typeof rawAnchor.forkedAtMs === "number" && Number.isFinite(rawAnchor.forkedAtMs)
			? rawAnchor.forkedAtMs
			: createdAtMs;
	if (forkedAtMs !== rawAnchor.forkedAtMs) migrated = true;

	const parentMessageCount =
		typeof rawAnchor.parentMessageCount === "number" && Number.isFinite(rawAnchor.parentMessageCount)
			? rawAnchor.parentMessageCount
			: 0;
	if (parentMessageCount !== rawAnchor.parentMessageCount) migrated = true;

	if (upgradeSchemaVersion && record.schemaVersion !== 2) {
		migrated = true;
	}

	if (!migrated) {
		return { normalized: record, migrated: false };
	}

	const normalized: BtwThreadRecord = {
		...record,
		version: 1,
		...(upgradeSchemaVersion ? { schemaVersion: 2 as const } : {}),
		lifecycle,
		mode,
		cwd,
		createdAtMs,
		updatedAtMs,
		anchor: {
			...record.anchor,
			parentSessionFile,
			anchorLeafId,
			forkedAtMs,
			parentMessageCount,
		},
		localUsage,
	};
	return { normalized, migrated: true };
}

function isStaleLockFile(lockPath: string, nowMs: number): boolean {
	if (lockPath.endsWith(".reclaim")) {
		try {
			const st = statSync(lockPath);
			return nowMs - st.mtimeMs > INDEX_LOCK_TTL_MS;
		} catch {
			return false;
		}
	}
	const payload = readLockPayload(lockPath);
	if (payload) {
		return nowMs > payload.expiresAtMs;
	}
	try {
		const st = statSync(lockPath);
		return nowMs - st.mtimeMs > INDEX_LOCK_TTL_MS;
	} catch {
		return false;
	}
}

function isStaleTempFile(filePath: string, nowMs: number): boolean {
	try {
		const st = statSync(filePath);
		return nowMs - st.mtimeMs > INDEX_LOCK_TTL_MS;
	} catch {
		return false;
	}
}

function readLockPayload(lockPath: string): IndexLockPayload | undefined {
	const parsed = readJsonSafe<Partial<IndexLockPayload>>(lockPath);
	if (
		parsed &&
		typeof parsed.pid === "number" &&
		typeof parsed.token === "string" &&
		parsed.token.length > 0 &&
		typeof parsed.expiresAtMs === "number" &&
		Number.isFinite(parsed.expiresAtMs)
	) {
		return parsed as IndexLockPayload;
	}
	return undefined;
}

function getErrnoCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

function tryAcquireLockFile(lockPath: string, payload: IndexLockPayload): boolean {
	const serialized = `${JSON.stringify(payload)}\n`;
	const tmpPath = `${lockPath}.${process.pid}.${payload.token}.tmp`;
	let fallbackToExclusiveOpen = false;
	try {
		writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
		linkSync(tmpPath, lockPath);
		return true;
	} catch (error) {
		const code = getErrnoCode(error);
		if (code === "EEXIST") return false;
		if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS" || code === "EACCES") {
			fallbackToExclusiveOpen = true;
		} else {
			throw error;
		}
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {
			// Ignore tmp cleanup error
		}
	}

	if (!fallbackToExclusiveOpen) return false;
	let fd: number | undefined;
	try {
		fd = openSync(lockPath, "wx", 0o600);
		writeFileSync(fd, serialized, "utf8");
		return true;
	} catch (error) {
		if (getErrnoCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}
}

function tryReclaimStaleLock(lockPath: string, nowMs: number): boolean {
	const observed = readLockPayload(lockPath);
	let observedIno: bigint | undefined;
	let observedMtimeNs: bigint | undefined;
	if (observed) {
		if (nowMs <= observed.expiresAtMs) return false;
	} else {
		try {
			const st = statSync(lockPath, { bigint: true });
			const mtimeMs = Number(st.mtimeNs / 1_000_000n);
			if (nowMs - mtimeMs <= INDEX_LOCK_TTL_MS) return false;
			observedIno = st.ino;
			observedMtimeNs = st.mtimeNs;
		} catch {
			// Lock file disappeared between attempts
			return true;
		}
	}

	const reclaimPath = `${lockPath}.reclaim`;
	let reclaimFd: number | undefined;
	try {
		reclaimFd = openSync(reclaimPath, "wx", 0o600);
		writeFileSync(reclaimFd, `${process.pid}\n`, "utf8");
	} catch (error) {
		if (getErrnoCode(error) === "EEXIST") {
			try {
				const st = statSync(reclaimPath);
				if (nowMs - st.mtimeMs > INDEX_LOCK_TTL_MS) {
					unlinkSync(reclaimPath);
				}
			} catch {
				// Ignore race on reclaim lock
			}
		}
		return false;
	} finally {
		if (reclaimFd !== undefined) {
			try {
				closeSync(reclaimFd);
			} catch {
				// Ignore close error
			}
		}
	}

	try {
		const current = readLockPayload(lockPath);
		if (observed) {
			if (current && current.token === observed.token && Date.now() > current.expiresAtMs) {
				try {
					unlinkSync(lockPath);
				} catch {
					// Already unlinked
				}
				return true;
			}
			return false;
		}
		if (!current && observedIno !== undefined && observedMtimeNs !== undefined) {
			try {
				const st = statSync(lockPath, { bigint: true });
				const mtimeMs = Number(st.mtimeNs / 1_000_000n);
				if (st.ino === observedIno && st.mtimeNs === observedMtimeNs && Date.now() - mtimeMs > INDEX_LOCK_TTL_MS) {
					unlinkSync(lockPath);
					return true;
				}
			} catch {
				return true;
			}
		}
		return false;
	} finally {
		try {
			unlinkSync(reclaimPath);
		} catch {
			// Ignore reclaim cleanup error
		}
	}
}

function releaseLockFile(lockPath: string, expectedToken: string): void {
	try {
		const current = readLockPayload(lockPath);
		if (current?.token === expectedToken) {
			unlinkSync(lockPath);
		}
	} catch {
		// Ignore release error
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
	private indexStatSig: string | undefined;
	private lastReconciledSubdirMtimes: Map<string, bigint> | undefined;
	private lastCreatedAtMs = 0;

	constructor(options: { rootDir?: string; persistEphemeral?: boolean } = {}) {
		this.rootDir = options.rootDir?.trim() || join(resolvePiAgentDir(), "btw-threads");
		this.persistEphemeral = options.persistEphemeral ?? false;
	}

	private indexPath(): string {
		return join(this.rootDir, "index.json");
	}

	private indexLockPath(): string {
		return join(this.rootDir, "index.lock");
	}

	private threadFilePath(parentSessionId: string, threadId: string): string {
		return join(this.rootDir, sanitizeSegment(parentSessionId), `${sanitizeSegment(threadId)}.json`);
	}

	private withIndexLock<T>(fn: () => T): T {
		mkdirSync(this.rootDir, { recursive: true });
		const lockPath = this.indexLockPath();
		const token = randomBytes(8).toString("hex");
		const deadline = Date.now() + INDEX_LOCK_ACQUIRE_TIMEOUT_MS;
		let delayMs = 5;

		while (true) {
			const now = Date.now();
			const payload: IndexLockPayload = {
				pid: process.pid,
				token,
				expiresAtMs: now + INDEX_LOCK_TTL_MS,
			};
			if (tryAcquireLockFile(lockPath, payload)) {
				break;
			}
			if (tryReclaimStaleLock(lockPath, now)) {
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring BTW store index lock: ${lockPath}`);
			}
			sleepSync(Math.min(delayMs, Math.max(1, deadline - Date.now())));
			delayMs = Math.min(80, Math.round(delayMs * 1.5) + 2);
		}

		try {
			return fn();
		} finally {
			releaseLockFile(lockPath, token);
		}
	}

	private scanDiskThreads(): StoreIndexFile {
		const threads: Record<string, BtwThreadSummary> = {};
		if (!existsSync(this.rootDir)) {
			return { version: 1, threads };
		}
		try {
			for (const sessionEntry of readdirSync(this.rootDir, { withFileTypes: true })) {
				if (!sessionEntry.isDirectory()) continue;
				const sessionDir = join(this.rootDir, sessionEntry.name);
				let files: Array<{ isFile(): boolean; name: string }>;
				try {
					files = readdirSync(sessionDir, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const fileEntry of files) {
					if (!fileEntry.isFile()) continue;
					const name = fileEntry.name;
					if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
					const loaded = readJsonSafe<unknown>(join(sessionDir, name));
					if (isValidThreadRecord(loaded)) {
						threads[loaded.id] = summarizeThread(loaded);
					}
				}
			}
		} catch {
			// Ignore scan errors if directory disappears
		}
		return { version: 1, threads };
	}

	private readFreshIndexFromDisk(): StoreIndexFile {
		const raw = readJsonSafe<unknown>(this.indexPath());
		if (isValidIndexFile(raw)) {
			return { version: 1, threads: { ...raw.threads } };
		}
		return this.scanDiskThreads();
	}

	private updateCacheState(index: StoreIndexFile): void {
		this.indexCache = index;
		this.indexStatSig = statSignature(this.indexPath())?.sig;
		this.lastReconciledSubdirMtimes = collectSubdirMtimes(this.rootDir);
	}

	reconcileIndex(): BtwThreadSummary[] {
		if (!existsSync(this.rootDir)) {
			this.indexCache = undefined;
			this.indexStatSig = undefined;
			this.lastReconciledSubdirMtimes = undefined;
			return [];
		}
		return this.withIndexLock(() => {
			const rebuilt = this.scanDiskThreads();
			if (Object.keys(rebuilt.threads).length > 0 || existsSync(this.indexPath())) {
				atomicWriteJson(this.indexPath(), rebuilt);
			}
			this.updateCacheState(rebuilt);
			return Object.values(rebuilt.threads);
		});
	}

	private hasSubdirNewerThanIndex(subdirMtimes: Map<string, bigint>, indexMtimeNs: bigint): boolean {
		for (const [dirName, mtimeNs] of subdirMtimes) {
			const lastKnown = this.lastReconciledSubdirMtimes?.get(dirName);
			if (mtimeNs > indexMtimeNs && (lastKnown === undefined || mtimeNs > lastKnown)) {
				return true;
			}
		}
		return false;
	}

	private loadIndex(): StoreIndexFile {
		if (!existsSync(this.rootDir)) {
			this.indexCache = undefined;
			this.indexStatSig = undefined;
			this.lastReconciledSubdirMtimes = undefined;
			return { version: 1, threads: {} };
		}

		const idxPath = this.indexPath();
		const idxStat = statSignature(idxPath);
		const subdirMtimes = collectSubdirMtimes(this.rootDir);

		if (!idxStat) {
			if (subdirMtimes.size > 0) {
				this.reconcileIndex();
				return this.indexCache ?? { version: 1, threads: {} };
			}
			const empty: StoreIndexFile = { version: 1, threads: {} };
			this.indexCache = empty;
			this.indexStatSig = undefined;
			this.lastReconciledSubdirMtimes = subdirMtimes;
			return empty;
		}

		if (this.hasSubdirNewerThanIndex(subdirMtimes, idxStat.mtimeNs)) {
			this.reconcileIndex();
			return this.indexCache ?? { version: 1, threads: {} };
		}

		if (this.indexCache && this.indexStatSig === idxStat.sig) {
			return this.indexCache;
		}

		const raw = readJsonSafe<unknown>(idxPath);
		if (isValidIndexFile(raw)) {
			const loaded: StoreIndexFile = { version: 1, threads: { ...raw.threads } };
			this.indexCache = loaded;
			this.indexStatSig = idxStat.sig;
			this.lastReconciledSubdirMtimes = subdirMtimes;
			return loaded;
		}

		this.reconcileIndex();
		return this.indexCache ?? { version: 1, threads: {} };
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
			schemaVersion: 2,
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
		thread.schemaVersion = 2;
		const { usage } = normalizeUsageTotals(thread.localUsage);
		thread.localUsage = usage;
		this.memory.set(thread.id, thread);
		if (!this.shouldPersist(thread)) return;
		const filePath = this.threadFilePath(thread.anchor.parentSessionId, thread.id);
		atomicWriteJson(filePath, thread);
		this.withIndexLock(() => {
			const index = this.readFreshIndexFromDisk();
			index.threads[thread.id] = summarizeThread(thread);
			atomicWriteJson(this.indexPath(), index);
			this.updateCacheState(index);
		});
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
		let index = this.loadIndex();
		let summary = index.threads[threadId];
		if (!summary && existsSync(this.rootDir)) {
			this.reconcileIndex();
			index = this.indexCache ?? { version: 1, threads: {} };
			summary = index.threads[threadId];
		}
		if (!summary) return undefined;
		const loaded = readJsonSafe<unknown>(this.threadFilePath(summary.parentSessionId, threadId));
		if (isValidThreadRecord(loaded)) {
			const { normalized } = normalizeThreadRecord(loaded, { upgradeSchemaVersion: false });
			this.memory.set(normalized.id, normalized);
			return normalized;
		}
		// Thread file vanished or corrupted on disk; reconcile index so stale entry is pruned
		this.reconcileIndex();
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
		this.memory.delete(threadId);
		if (!existsSync(this.rootDir)) {
			return Boolean(existingMem);
		}
		return this.withIndexLock(() => {
			let index = this.readFreshIndexFromDisk();
			let existingIdx = index.threads[threadId];
			if (!existingIdx && !existingMem) {
				index = this.scanDiskThreads();
				existingIdx = index.threads[threadId];
			}
			if (!existingMem && !existingIdx) return false;

			const parentSessionId = existingMem?.anchor.parentSessionId ?? existingIdx?.parentSessionId;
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
				atomicWriteJson(this.indexPath(), index);
				this.updateCacheState(index);
			}
			return true;
		});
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

	/**
	 * Scan the store directory for stale locks/temp files, corrupted thread/index JSON,
	 * v1 records needing schemaVersion 2 migration, and orphaned thread files missing from `index.json`.
	 * Never deletes corrupted user thread files.
	 */
	doctor(options: { repair?: boolean; nowMs?: number } = {}): BtwStoreDoctorReport {
		const repair = options.repair ?? true;
		const nowMs = options.nowMs ?? Date.now();
		const report: BtwStoreDoctorReport = {
			rootDir: this.rootDir,
			scannedFiles: 0,
			validThreads: 0,
			repairedOrphans: [],
			migratedThreads: [],
			corruptedFiles: [],
			cleanedStaleLocks: [],
			cleanedTempFiles: [],
			indexRebuilt: false,
		};
		if (!existsSync(this.rootDir)) {
			return report;
		}

		let rootEntries: Array<{ isDirectory(): boolean; isFile(): boolean; name: string }>;
		try {
			rootEntries = readdirSync(this.rootDir, { withFileTypes: true });
		} catch {
			return report;
		}

		// 1. Inspect root-level lock & temp files first so stale locks never block index repair
		const sessionDirs: string[] = [];
		for (const entry of rootEntries) {
			const fullPath = join(this.rootDir, entry.name);
			if (entry.isDirectory()) {
				sessionDirs.push(entry.name);
				continue;
			}
			if (!entry.isFile()) continue;

			if (entry.name === "index.lock" || entry.name === "index.lock.reclaim") {
				report.scannedFiles += 1;
				if (isStaleLockFile(fullPath, nowMs)) {
					report.cleanedStaleLocks.push(fullPath);
					if (repair && isStaleLockFile(fullPath, nowMs)) {
						try {
							unlinkSync(fullPath);
						} catch {
							// Ignore race on lock cleanup
						}
					}
				}
				continue;
			}

			if (entry.name.endsWith(".tmp")) {
				report.scannedFiles += 1;
				if (isStaleTempFile(fullPath, nowMs)) {
					report.cleanedTempFiles.push(fullPath);
					if (repair) {
						try {
							unlinkSync(fullPath);
						} catch {
							// Ignore race on temp cleanup
						}
					}
				}
			}
		}

		// 2. Inspect existing index.json
		const idxPath = this.indexPath();
		let existingIndex: StoreIndexFile | undefined;
		let indexCorrupt = false;
		if (existsSync(idxPath)) {
			report.scannedFiles += 1;
			const parsedIdx = readJsonResult(idxPath);
			if (!parsedIdx.ok) {
				indexCorrupt = true;
				report.corruptedFiles.push({ path: idxPath, reason: parsedIdx.reason });
			} else if (!isValidIndexFile(parsedIdx.value)) {
				indexCorrupt = true;
				report.corruptedFiles.push({ path: idxPath, reason: "invalid index schema" });
			} else {
				existingIndex = { version: 1, threads: { ...parsedIdx.value.threads } };
			}
		}

		// 3. Scan every session subdirectory for thread JSONs & leftover temp files
		const diskThreads: Record<string, BtwThreadSummary> = {};
		for (const dirName of sessionDirs) {
			const sessionDir = join(this.rootDir, dirName);
			let files: Array<{ isFile(): boolean; name: string }>;
			try {
				files = readdirSync(sessionDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const fileEntry of files) {
				if (!fileEntry.isFile()) continue;
				const name = fileEntry.name;
				const filePath = join(sessionDir, name);

				if (name.endsWith(".tmp")) {
					report.scannedFiles += 1;
					if (isStaleTempFile(filePath, nowMs)) {
						report.cleanedTempFiles.push(filePath);
						if (repair) {
							try {
								unlinkSync(filePath);
							} catch {
								// Ignore race on temp cleanup
							}
						}
					}
					continue;
				}

				if (!name.endsWith(".json")) continue;
				report.scannedFiles += 1;

				const parsed = readJsonResult(filePath);
				if (!parsed.ok) {
					report.corruptedFiles.push({ path: filePath, reason: parsed.reason });
					continue;
				}
				const validated = validateThreadRecord(parsed.value);
				if (!validated.ok) {
					report.corruptedFiles.push({ path: filePath, reason: validated.reason });
					continue;
				}

				report.validThreads += 1;
				const { normalized, migrated } = normalizeThreadRecord(validated.record, { upgradeSchemaVersion: true });
				if (migrated) {
					report.migratedThreads.push(normalized.id);
					if (repair) {
						atomicWriteJson(filePath, normalized);
						if (this.memory.has(normalized.id)) {
							this.memory.set(normalized.id, normalized);
						}
					}
				}

				diskThreads[normalized.id] = summarizeThread(normalized);
				if (!existingIndex || !(normalized.id in existingIndex.threads)) {
					report.repairedOrphans.push(normalized.id);
				}
			}
		}

		// 4. Rebuild index.json atomically under index.lock when repair is true and any repair/corruption/orphan occurred
		const hasStaleIndexEntries = existingIndex
			? Object.keys(existingIndex.threads).some((id) => !(id in diskThreads))
			: false;
		const needsIndexRebuild =
			indexCorrupt ||
			(!existingIndex && Object.keys(diskThreads).length > 0) ||
			report.repairedOrphans.length > 0 ||
			report.migratedThreads.length > 0 ||
			report.corruptedFiles.length > 0 ||
			hasStaleIndexEntries;

		if (repair && needsIndexRebuild) {
			this.withIndexLock(() => {
				const rebuilt = this.scanDiskThreads();
				atomicWriteJson(this.indexPath(), rebuilt);
				this.updateCacheState(rebuilt);
			});
			report.indexRebuilt = true;
		}

		return report;
	}

	/** Remove entire store directory (intended for isolated test cleanup). */
	disposeForTests(): void {
		this.memory.clear();
		this.indexCache = undefined;
		this.indexStatSig = undefined;
		this.lastReconciledSubdirMtimes = undefined;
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
	sessionManager: Pick<SessionReader, "getLeafId" | "getBranch"> & Partial<Pick<SessionReader, "getSessionId">>,
	maxChars = 8_000,
): { text: string; fromLeafId: string | null; toLeafId: string | null; count: number } | undefined {
	if (sessionManager.getSessionId && thread.anchor.parentSessionId !== sessionManager.getSessionId()) {
		return undefined;
	}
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
