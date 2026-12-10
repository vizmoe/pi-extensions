import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	type FSWatcher,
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
	expiresAtMs: number;
}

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
	private readonly quotasDir: string;
	private readonly locksDir: string;

	constructor(cacheDir = join(getPiAgentDir(), "cache")) {
		this.quotasDir = join(cacheDir, QUOTAS_SUBDIR);
		this.locksDir = join(cacheDir, "locks");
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
	 * Returns `true` when accepted and written, or `false` when disk already holds a newer/higher-epoch record.
	 */
	writeEntry(key: string, snapshot: QuotaSnapshot, fetchedAtMs = Date.now(), clearNegative = true): boolean {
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
	}

	writeNegative(key: string, negative: NegativeCacheEntry): void {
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
	}

	clearNegative(key: string): void {
		const existing = this.readPartitionFile(key);
		if (!existing?.negative) return;
		const nextFile: PartitionCacheFile = {
			version: 2,
			key,
			...(existing.entry ? { entry: existing.entry } : {}),
		};
		this.writePartitionFile(key, nextFile);
	}

	/**
	 * Cross-process singleflight lease using exclusive lock file creation (`O_EXCL`).
	 * Returns a release callback when acquired, or `undefined` if another active Pi process holds it.
	 */
	tryAcquireLease(key: string, leaseMs = 10_000, nowMs = Date.now()): (() => void) | undefined {
		const lockPath = join(this.locksDir, `${partitionFileStem(key)}.lock`);
		try {
			mkdirSync(this.locksDir, { recursive: true, mode: 0o700 });
		} catch {
			return () => {};
		}

		const attemptCreate = (): boolean => {
			let fd: number | undefined;
			try {
				fd = openSync(lockPath, "wx", 0o600);
				const payload: FetchLeasePayload = { pid: process.pid, expiresAtMs: nowMs + leaseMs };
				writeFileSync(fd, JSON.stringify(payload), "utf8");
				return true;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code !== "EEXIST") return true;
				return false;
			} finally {
				if (fd !== undefined) {
					try {
						closeSync(fd);
					} catch {
						// ignore
					}
				}
			}
		};

		let acquired = attemptCreate();
		if (!acquired && this.isLockStale(lockPath, leaseMs, nowMs)) {
			try {
				unlinkSync(lockPath);
			} catch {
				// Another process may have already replaced it
			}
			acquired = attemptCreate();
		}

		if (!acquired) return undefined;

		let released = false;
		return () => {
			if (released) return;
			released = true;
			try {
				unlinkSync(lockPath);
			} catch {
				// ignore
			}
		};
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
		try {
			mkdirSync(this.quotasDir, { recursive: true, mode: 0o700 });
			const targetPath = this.partitionPath(key);
			const tmpPath = join(
				this.quotasDir,
				`.${partitionFileStem(key)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
			);
			writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
			renameSync(tmpPath, targetPath);
		} catch {
			// Cache persistence is best-effort; never block statusline updates on unwritable dirs
		}
	}

	private isLockStale(lockPath: string, leaseMs: number, nowMs: number): boolean {
		try {
			const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<FetchLeasePayload>;
			if (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)) {
				return parsed.expiresAtMs <= nowMs;
			}
		} catch {
			// Fall back to mtime when lock was truncated mid-write or crashed
		}
		try {
			return nowMs - statSync(lockPath).mtimeMs >= leaseMs;
		} catch {
			return true;
		}
	}
}
