import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	type FSWatcher,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getPiAgentDir } from "../config.ts";
import type { QuotaSnapshot } from "../types.ts";
import { isNegativeCacheActive, type NegativeCacheEntry } from "./resilience.ts";

const QUOTAS_SUBDIR = "quotas";
const MAX_CACHE_AGE_MS = 24 * 3_600_000;
const RESET_EPOCH_TOLERANCE_MS = 60_000;
export const DEFAULT_FETCH_LEASE_TTL_MS = 18_000;
const WRITE_LOCK_TTL_MS = 2_000;
const RECLAIM_LOCK_TTL_MS = 2_000;
const WRITE_LOCK_RETRY_DELAYS_MS = [2, 5, 10, 15, 25, 40] as const;

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export interface SharedQuotaRecord {
	snapshot: QuotaSnapshot;
	fetchedAtMs: number;
	pid: number;
}

interface PartitionCacheFile {
	version: 2;
	key: string;
	entry?: SharedQuotaRecord;
	negative?: NegativeCacheEntry;
}

interface FetchLeasePayload {
	pid: number;
	token: string;
	expiresAtMs: number;
}

type LockCreateOutcome = "acquired" | "contended" | "unavailable";
type LockAcquireResult =
	| { status: "acquired"; release: () => void }
	| { status: "contended" }
	| { status: "unavailable" };

/**
 * Derive a filesystem-safe, collision-resistant filename stem for a Partition Key.
 * Combines a human-readable prefix with an 8-hex SHA-256 suffix so distinct long keys never collide.
 */
function partitionFileStem(key: string): string {
	const prefix = key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
	return `${prefix}.${hash}`;
}

function isValidRecord(value: unknown): value is SharedQuotaRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	if (typeof rec.fetchedAtMs !== "number" || !Number.isFinite(rec.fetchedAtMs)) return false;
	if (!rec.snapshot || typeof rec.snapshot !== "object") return false;
	const snap = rec.snapshot as Record<string, unknown>;
	return typeof snap.providerId === "string" && Array.isArray(snap.windows);
}

function isValidNegative(value: unknown): value is NegativeCacheEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	return (
		typeof rec.kind === "string" &&
		typeof rec.untilMs === "number" &&
		Number.isFinite(rec.untilMs) &&
		typeof rec.recordedAtMs === "number" &&
		Number.isFinite(rec.recordedAtMs)
	);
}

/**
 * Monotonic write precondition guard (preventing stale sessions and out-of-order responses
 * from regressing a freshly reset quota window or overwriting newer observations).
 */
export function shouldAcceptQuotaWrite(
	prev: SharedQuotaRecord | undefined,
	next: Pick<SharedQuotaRecord, "snapshot" | "fetchedAtMs">,
): boolean {
	if (!prev) return true;

	// Confirmed 429 exhaustion proves the provider rejected a live request right now
	if (next.snapshot.acquisition === "passive_error") {
		return next.fetchedAtMs >= prev.fetchedAtMs - 5_000;
	}

	// Never regress to an older fetch timestamp
	if (next.fetchedAtMs < prev.fetchedAtMs) {
		return false;
	}

	// Window reset-epoch monotonicity: reject a snapshot whose matching window belongs
	// to an earlier reset cycle than the record already persisted on disk.
	const prevByLabel = new Map(prev.snapshot.windows.map((w) => [w.label, w]));
	for (const nextWin of next.snapshot.windows) {
		const prevWin = prevByLabel.get(nextWin.label);
		if (!prevWin) continue;
		if (
			prevWin.resetsAtMs !== undefined &&
			nextWin.resetsAtMs !== undefined &&
			prevWin.resetsAtMs > nextWin.resetsAtMs + RESET_EPOCH_TOLERANCE_MS
		) {
			return false;
		}
		// If the incoming window's reset timestamp already lies in the past while disk holds
		// a post-reset healthy window (future reset or refreshed capacity after that reset), reject.
		if (
			nextWin.resetsAtMs !== undefined &&
			nextWin.resetsAtMs <= next.fetchedAtMs &&
			prev.fetchedAtMs >= nextWin.resetsAtMs &&
			(prevWin.resetsAtMs === undefined || prevWin.resetsAtMs > nextWin.resetsAtMs + RESET_EPOCH_TOLERANCE_MS)
		) {
			return false;
		}
	}

	return true;
}

/**
 * Zero-subprocess cross-process quota cache + singleflight fetch lease for Pi built-in providers.
 * Uses one atomic file per Partition Key (`<cacheDir>/quotas/<stem>.json`) to eliminate cross-provider
 * Lost Updates, enforces monotonic `(resetsAtMs, fetchedAtMs)` write preconditions, and shares
 * status-aware Negative Cache records across sessions.
 */
export class SharedQuotaCache {
	private readonly cacheDir: string;
	private readonly quotasDir: string;
	private readonly locksDir: string;

	constructor(cacheDir = join(getPiAgentDir(), "cache")) {
		this.cacheDir = cacheDir;
		this.quotasDir = join(cacheDir, QUOTAS_SUBDIR);
		this.locksDir = join(cacheDir, "locks");
	}

	getCacheDir(): string {
		return this.cacheDir;
	}

	private partitionPath(key: string): string {
		return join(this.quotasDir, `${partitionFileStem(key)}.json`);
	}

	readEntry(key: string, nowMs = Date.now()): SharedQuotaRecord | undefined {
		const file = this.readPartitionFile(key);
		const entry = file?.entry;
		if (!entry || nowMs - entry.fetchedAtMs > MAX_CACHE_AGE_MS) return undefined;
		return entry;
	}

	readNegative(key: string, nowMs = Date.now()): NegativeCacheEntry | undefined {
		const file = this.readPartitionFile(key);
		if (!file?.negative || !isNegativeCacheActive(file.negative, nowMs)) return undefined;
		return file.negative;
	}

	/**
	 * Persist a quota snapshot for `key` if it passes the monotonic write guard.
	 * Returns `true` when accepted and written, or `false` when disk already holds a newer/higher-epoch record
	 * or when the per-partition write lock could not be acquired in time.
	 */
	writeEntry(key: string, snapshot: QuotaSnapshot, fetchedAtMs = Date.now(), clearNegative = true): boolean {
		const res = this.withPartitionWriteLock(key, Date.now(), () => {
			const existing = this.readPartitionFile(key);
			const prevEntry =
				existing?.entry && fetchedAtMs - existing.entry.fetchedAtMs <= MAX_CACHE_AGE_MS ? existing.entry : undefined;

			const candidate: SharedQuotaRecord = {
				snapshot,
				fetchedAtMs,
				pid: process.pid,
			};

			if (!shouldAcceptQuotaWrite(prevEntry, candidate)) {
				return false;
			}

			const nextFile: PartitionCacheFile = {
				version: 2,
				key,
				entry: candidate,
				...(!clearNegative && existing?.negative ? { negative: existing.negative } : {}),
			};
			this.writePartitionFile(key, nextFile);
			return true;
		});
		return res.acquired ? res.value : false;
	}

	writeNegative(key: string, negative: NegativeCacheEntry): void {
		this.withPartitionWriteLock(key, Date.now(), () => {
			const existing = this.readPartitionFile(key);
			if (existing?.negative && existing.negative.recordedAtMs > negative.recordedAtMs) {
				return;
			}
			const nextFile: PartitionCacheFile = {
				version: 2,
				key,
				...(existing?.entry ? { entry: existing.entry } : {}),
				negative,
			};
			this.writePartitionFile(key, nextFile);
		});
	}

	clearNegative(key: string): void {
		this.withPartitionWriteLock(key, Date.now(), () => {
			const existing = this.readPartitionFile(key);
			if (!existing?.negative) return;
			const nextFile: PartitionCacheFile = {
				version: 2,
				key,
				...(existing.entry ? { entry: existing.entry } : {}),
			};
			this.writePartitionFile(key, nextFile);
		});
	}

	/**
	 * Cross-process singleflight lease using atomic hard-link publication (`linkSync`) with `O_EXCL` fallback,
	 * token-verified ownership release, and `.reclaim`-serialized stale recovery.
	 * Returns a release callback when acquired, or `undefined` if another active Pi process holds it.
	 */
	tryAcquireLease(key: string, leaseMs = DEFAULT_FETCH_LEASE_TTL_MS, nowMs = Date.now()): (() => void) | undefined {
		const lockPath = join(this.locksDir, `${partitionFileStem(key)}.lock`);
		const result = this.tryAcquireLockFile(lockPath, leaseMs, nowMs);
		if (result.status === "acquired") return result.release;
		if (result.status === "unavailable") return () => {};
		return undefined;
	}

	watchUpdates(onChange: () => void): FSWatcher | undefined {
		try {
			mkdirSync(this.quotasDir, { recursive: true, mode: 0o700 });
			// Do not filter by `filename`: on macOS kqueue, atomic tmp->target renames can emit
			// a coalesced event carrying the `.tmp` name; callers already debounce and check fetchedAtMs.
			const watcher = watch(this.quotasDir, { persistent: false }, () => {
				onChange();
			});
			return watcher;
		} catch {
			return undefined;
		}
	}

	private withPartitionWriteLock<T>(
		key: string,
		nowMs: number,
		fn: () => T,
	): { acquired: true; value: T } | { acquired: false } {
		const lockPath = join(this.locksDir, `${partitionFileStem(key)}.wlock`);
		const startRealMs = Date.now();
		let attemptNowMs = nowMs;

		for (let attempt = 0; ; attempt += 1) {
			const result = this.tryAcquireLockFile(lockPath, WRITE_LOCK_TTL_MS, attemptNowMs);
			if (result.status === "acquired") {
				try {
					return { acquired: true, value: fn() };
				} finally {
					result.release();
				}
			}
			if (result.status === "unavailable") {
				return { acquired: true, value: fn() };
			}
			const delayMs = WRITE_LOCK_RETRY_DELAYS_MS[attempt];
			if (delayMs === undefined) {
				return { acquired: false };
			}
			sleepSync(delayMs);
			attemptNowMs = nowMs + (Date.now() - startRealMs);
		}
	}

	private tryAcquireLockFile(lockPath: string, ttlMs: number, nowMs: number): LockAcquireResult {
		try {
			mkdirSync(this.locksDir, { recursive: true, mode: 0o700 });
		} catch {
			return { status: "unavailable" };
		}

		const token = randomBytes(8).toString("hex");
		const payload: FetchLeasePayload = { pid: process.pid, token, expiresAtMs: nowMs + ttlMs };

		const first = this.tryCreateLockFile(lockPath, payload);
		if (first === "acquired") {
			return { status: "acquired", release: this.makeReleaseCallback(lockPath, token) };
		}
		if (first === "unavailable") {
			return { status: "unavailable" };
		}

		const state = this.inspectLockState(lockPath, ttlMs, nowMs);
		if (state === "active") {
			return { status: "contended" };
		}
		if (state === "missing") {
			const retry = this.tryCreateLockFile(lockPath, payload);
			if (retry === "acquired") {
				return { status: "acquired", release: this.makeReleaseCallback(lockPath, token) };
			}
			return retry === "unavailable" ? { status: "unavailable" } : { status: "contended" };
		}

		// Serialize stale reclaim via `<lockPath>.reclaim` so concurrent reclaimers cannot delete a fresh lock.
		const reclaimPath = `${lockPath}.reclaim`;
		const releaseReclaim = this.tryAcquireReclaimLock(reclaimPath, nowMs);
		if (!releaseReclaim) {
			return { status: "contended" };
		}

		try {
			const rechecked = this.inspectLockState(lockPath, ttlMs, nowMs);
			if (rechecked === "active") {
				return { status: "contended" };
			}
			if (rechecked === "stale") {
				try {
					unlinkSync(lockPath);
				} catch {
					// Already removed by previous owner or another process
				}
			}
			const retried = this.tryCreateLockFile(lockPath, payload);
			if (retried === "acquired") {
				return { status: "acquired", release: this.makeReleaseCallback(lockPath, token) };
			}
			return retried === "unavailable" ? { status: "unavailable" } : { status: "contended" };
		} finally {
			releaseReclaim();
		}
	}

	private tryAcquireReclaimLock(reclaimPath: string, nowMs: number): (() => void) | undefined {
		const token = randomBytes(8).toString("hex");
		const payload: FetchLeasePayload = { pid: process.pid, token, expiresAtMs: nowMs + RECLAIM_LOCK_TTL_MS };

		let outcome = this.tryCreateLockFile(reclaimPath, payload);
		if (outcome === "contended") {
			const state = this.inspectLockState(reclaimPath, RECLAIM_LOCK_TTL_MS, nowMs);
			if (state === "stale") {
				try {
					unlinkSync(reclaimPath);
				} catch {
					// Another reclaimer may have already replaced it
				}
				outcome = this.tryCreateLockFile(reclaimPath, payload);
			} else if (state === "missing") {
				outcome = this.tryCreateLockFile(reclaimPath, payload);
			}
		}

		if (outcome !== "acquired") return undefined;
		return this.makeReleaseCallback(reclaimPath, token);
	}

	private tryCreateLockFile(lockPath: string, payload: FetchLeasePayload): LockCreateOutcome {
		const serialized = JSON.stringify(payload);
		const tmpPath = `${lockPath}.${payload.pid}.${payload.token}.tmp`;
		let fallbackToExcl = false;

		try {
			writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
			try {
				linkSync(tmpPath, lockPath);
				return "acquired";
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code === "EEXIST") return "contended";
				if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") {
					fallbackToExcl = true;
				} else {
					return "unavailable";
				}
			}
		} catch {
			return "unavailable";
		} finally {
			try {
				unlinkSync(tmpPath);
			} catch {
				// ignore
			}
		}

		if (!fallbackToExcl) return "unavailable";

		let fd: number | undefined;
		let created = false;
		try {
			fd = openSync(lockPath, "wx", 0o600);
			created = true;
			writeFileSync(fd, serialized, "utf8");
			return "acquired";
		} catch (err) {
			if (created) {
				try {
					unlinkSync(lockPath);
				} catch {
					// ignore
				}
			}
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "EEXIST") return "contended";
			return "unavailable";
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// ignore
				}
			}
		}
	}

	private makeReleaseCallback(lockPath: string, token: string): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			try {
				const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<FetchLeasePayload>;
				if (parsed.token !== token) return;
				unlinkSync(lockPath);
			} catch {
				// Lock already removed, unreadable, or reclaimed by another holder
			}
		};
	}

	private readPartitionFile(key: string): PartitionCacheFile | undefined {
		const filePath = this.partitionPath(key);
		if (!existsSync(filePath)) return undefined;
		try {
			const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PartitionCacheFile>;
			if (raw?.version !== 2) return undefined;
			const entry = isValidRecord(raw.entry) ? raw.entry : undefined;
			const negative = isValidNegative(raw.negative) ? raw.negative : undefined;
			if (!entry && !negative) return undefined;
			return {
				version: 2,
				key: typeof raw.key === "string" ? raw.key : key,
				...(entry ? { entry } : {}),
				...(negative ? { negative } : {}),
			};
		} catch {
			return undefined;
		}
	}

	private writePartitionFile(key: string, payload: PartitionCacheFile): void {
		let tmpPath: string | undefined;
		try {
			mkdirSync(this.quotasDir, { recursive: true, mode: 0o700 });
			const targetPath = this.partitionPath(key);
			tmpPath = join(this.quotasDir, `.${partitionFileStem(key)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
			writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
			renameSync(tmpPath, targetPath);
			tmpPath = undefined;
		} catch {
			if (tmpPath) {
				try {
					unlinkSync(tmpPath);
				} catch {
					// ignore
				}
			}
			// Cache persistence is best-effort; never block statusline updates on unwritable dirs
		}
	}

	private inspectLockState(lockPath: string, leaseMs: number, nowMs: number): "active" | "stale" | "missing" {
		let raw = "";
		try {
			raw = readFileSync(lockPath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
		}
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as Partial<FetchLeasePayload>;
				if (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)) {
					return parsed.expiresAtMs <= nowMs ? "stale" : "active";
				}
			} catch {
				// Fall back to mtime when lock was truncated mid-write or crashed
			}
		}
		try {
			return nowMs - statSync(lockPath).mtimeMs >= leaseMs ? "stale" : "active";
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
			return "stale";
		}
	}
}
