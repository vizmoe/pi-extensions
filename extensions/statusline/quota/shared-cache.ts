import { randomBytes } from "node:crypto";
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

const CACHE_FILENAME = "statusline-quotas.json";
const MAX_CACHE_AGE_MS = 24 * 3_600_000;

export interface SharedQuotaRecord {
	snapshot: QuotaSnapshot;
	fetchedAtMs: number;
	pid: number;
}

interface SharedQuotaCacheFile {
	version: 1;
	entries: Record<string, SharedQuotaRecord>;
}

interface FetchLeasePayload {
	pid: number;
	expiresAtMs: number;
}

function sanitizeKey(key: string): string {
	return key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
}

function isValidRecord(value: unknown): value is SharedQuotaRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	if (typeof rec.fetchedAtMs !== "number" || !Number.isFinite(rec.fetchedAtMs)) return false;
	if (!rec.snapshot || typeof rec.snapshot !== "object") return false;
	const snap = rec.snapshot as Record<string, unknown>;
	return typeof snap.providerId === "string" && Array.isArray(snap.windows);
}

/**
 * Zero-subprocess cross-process quota cache + singleflight fetch lease for Pi built-in providers.
 * Prevents thundering-herd polling across multiple open Pi sessions and propagates fresh quota
 * readings across idle panes via atomic rename + `fs.watch`.
 */
export class SharedQuotaCache {
	private readonly cacheDir: string;
	private readonly cachePath: string;
	private readonly locksDir: string;

	constructor(cacheDir = join(getPiAgentDir(), "cache")) {
		this.cacheDir = cacheDir;
		this.cachePath = join(cacheDir, CACHE_FILENAME);
		this.locksDir = join(cacheDir, "locks");
	}

	readEntry(key: string, nowMs = Date.now()): SharedQuotaRecord | undefined {
		const entries = this.readAll(nowMs);
		return entries[key];
	}

	writeEntry(key: string, snapshot: QuotaSnapshot, fetchedAtMs = Date.now()): void {
		try {
			mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
			const entries = this.readAll(fetchedAtMs);
			entries[key] = {
				snapshot,
				fetchedAtMs,
				pid: process.pid,
			};
			const payload: SharedQuotaCacheFile = { version: 1, entries };
			const tmpPath = join(
				this.cacheDir,
				`.${CACHE_FILENAME}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
			);
			writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
			renameSync(tmpPath, this.cachePath);
		} catch {
			// Cache persistence is best-effort; never block statusline updates on unwritable dirs
		}
	}

	/**
	 * Cross-process singleflight lease using exclusive lock file creation (`O_EXCL`).
	 * Returns a release callback when acquired, or `undefined` if another active Pi process holds it.
	 */
	tryAcquireLease(key: string, leaseMs = 10_000, nowMs = Date.now()): (() => void) | undefined {
		const lockPath = join(this.locksDir, `${sanitizeKey(key)}.lock`);
		try {
			mkdirSync(this.locksDir, { recursive: true, mode: 0o700 });
		} catch {
			// If lock dir cannot be created, allow caller to proceed uncoordinated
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
				if (code !== "EEXIST") return true; // Non-contention FS error: do not block fetch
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
			mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
			const watcher = watch(this.cacheDir, { persistent: false }, (_event, filename) => {
				const name = filename ? String(filename) : undefined;
				if (name && name !== CACHE_FILENAME) return;
				onChange();
			});
			return watcher;
		} catch {
			return undefined;
		}
	}

	private readAll(nowMs: number): Record<string, SharedQuotaRecord> {
		if (!existsSync(this.cachePath)) return {};
		try {
			const raw = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<SharedQuotaCacheFile>;
			if (raw?.version !== 1 || !raw.entries || typeof raw.entries !== "object") return {};
			const out: Record<string, SharedQuotaRecord> = {};
			for (const [k, v] of Object.entries(raw.entries)) {
				if (isValidRecord(v) && nowMs - v.fetchedAtMs <= MAX_CACHE_AGE_MS) {
					out[k] = v;
				}
			}
			return out;
		} catch {
			return {};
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
