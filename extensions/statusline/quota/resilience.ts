import { createHash } from "node:crypto";
import type { QuotaAuthMode, QuotaFailureKind } from "../types.ts";

export interface PartitionKeyInput {
	providerId: string;
	baseUrl?: string;
	authMode?: QuotaAuthMode;
	/** Short non-secret credential fingerprint (e.g. from `fingerprintSecret`). */
	credentialFingerprint?: string;
	/** Optional server-provided partition key (`RateLimit` `pk` parameter). */
	serverPartitionHint?: string;
}

/**
 * Derive a short non-reversible SHA-256 fingerprint from a token/key/account identifier.
 * Never returns or persists raw credential bytes.
 */
export function fingerprintSecret(secret: string | undefined): string | undefined {
	if (!secret) return undefined;
	const trimmed = secret.trim();
	if (!trimmed) return undefined;
	return createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
}

/**
 * Build a tenant- and principal-scoped Partition Key for quota caching, singleflight leases,
 * negative caching, and circuit breaking.
 * Preserves `provider@host` compatibility when authMode is default and no credential fingerprint is known.
 */
export function buildPartitionKey(input: PartitionKeyInput): string {
	let base = input.providerId;
	if (input.baseUrl) {
		try {
			const host = new URL(input.baseUrl).host;
			if (host) base = `${input.providerId}@${host}`;
		} catch {
			// Ignore malformed baseUrl
		}
	}

	const parts: string[] = [];
	if (input.credentialFingerprint) {
		parts.push(`${input.authMode ?? "api_key"}:${input.credentialFingerprint}`);
	} else if (input.authMode && input.authMode !== "api_key") {
		parts.push(input.authMode);
	}
	if (input.serverPartitionHint) {
		const hint = fingerprintSecret(input.serverPartitionHint);
		if (hint) parts.push(`pk:${hint}`);
	}

	return parts.length > 0 ? `${base}#${parts.join("#")}` : base;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export interface NegativeCacheEntry {
	kind: QuotaFailureKind;
	untilMs: number;
	recordedAtMs: number;
	httpStatus?: number;
	message?: string;
}

/** Status-aware Negative Caching TTLs (RFC 2308 style) to prevent hammering failing upstream endpoints. */
export function computeNegativeCacheTtlMs(kind: QuotaFailureKind, retryAfterMs?: number): number {
	switch (kind) {
		case "auth_error":
		case "forbidden":
			return 30 * MINUTE_MS;
		case "not_found":
			return 6 * HOUR_MS;
		case "schema_drift":
			return HOUR_MS;
		case "rate_limited": {
			if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
				return Math.max(30_000, Math.min(HOUR_MS, Math.round(retryAfterMs)));
			}
			return 5 * MINUTE_MS;
		}
		case "transient":
		case "network":
			return 30_000;
	}
}

export function isNegativeCacheActive(entry: NegativeCacheEntry | undefined, nowMs: number): boolean {
	return entry !== undefined && Number.isFinite(entry.untilMs) && entry.untilMs > nowMs;
}

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerSnapshot {
	state: CircuitState;
	consecutiveFailures: number;
	reopensAtMs?: number;
	lastFailureKind?: QuotaFailureKind;
}

interface BreakerRecord {
	consecutiveFailures: number;
	openCount: number;
	reopensAtMs: number;
	halfOpenInFlight: boolean;
	halfOpenToken: number;
	lastFailureKind?: QuotaFailureKind;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const COOLDOWN_STEPS_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS] as const;

/**
 * Per-partition Circuit Breaker protecting active quota probes (especially `private_undocumented` endpoints).
 * Trips open after consecutive failures and cools down exponentially so `QuotaManager` can fail fast
 * and degrade cleanly to passive response-header observation.
 */
export class QuotaCircuitBreaker {
	private readonly records = new Map<string, BreakerRecord>();
	private readonly failureThreshold: number;

	constructor(failureThreshold = DEFAULT_FAILURE_THRESHOLD) {
		this.failureThreshold = Math.max(1, failureThreshold);
	}

	/** Non-mutating check indicating whether a probe is currently permitted for `partitionKey`. */
	isAttemptAllowed(partitionKey: string, nowMs = Date.now(), forceProbe = false): boolean {
		const rec = this.records.get(partitionKey);
		if (!rec || rec.reopensAtMs <= 0) return true;
		if (forceProbe) return true;
		if (nowMs < rec.reopensAtMs) return false;
		return !rec.halfOpenInFlight;
	}

	/**
	 * Claim an active probe slot for `partitionKey`.
	 * Returns an idempotent `cancel()` callback that releases `halfOpenInFlight` if the probe exits
	 * without calling `recordSuccess` or `recordFailure`, guarded by a monotonic token so an aborted
	 * probe's `finally` cannot clear a newer force-probe's in-flight flag.
	 */
	acquireAttempt(partitionKey: string, nowMs = Date.now(), forceProbe = false): (() => void) | undefined {
		const rec = this.records.get(partitionKey);
		if (!rec || rec.reopensAtMs <= 0) return () => {};
		if (!forceProbe && (nowMs < rec.reopensAtMs || rec.halfOpenInFlight)) {
			return undefined;
		}
		rec.halfOpenInFlight = true;
		rec.halfOpenToken += 1;
		const myToken = rec.halfOpenToken;
		let cancelled = false;
		return () => {
			if (cancelled) return;
			cancelled = true;
			const current = this.records.get(partitionKey);
			if (current && current.reopensAtMs > 0 && current.halfOpenToken === myToken) {
				current.halfOpenInFlight = false;
			}
		};
	}

	canAttempt(partitionKey: string, nowMs = Date.now(), forceProbe = false): boolean {
		return this.acquireAttempt(partitionKey, nowMs, forceProbe) !== undefined;
	}

	recordSuccess(partitionKey: string): void {
		this.records.delete(partitionKey);
	}

	recordFailure(partitionKey: string, kind: QuotaFailureKind, nowMs = Date.now()): CircuitBreakerSnapshot {
		const existing = this.records.get(partitionKey) ?? {
			consecutiveFailures: 0,
			openCount: 0,
			reopensAtMs: 0,
			halfOpenInFlight: false,
			halfOpenToken: 0,
		};

		const wasHalfOpen = existing.halfOpenInFlight && existing.reopensAtMs > 0;
		existing.halfOpenInFlight = false;
		existing.halfOpenToken += 1;
		existing.consecutiveFailures += 1;
		existing.lastFailureKind = kind;

		// Authoritative 404 or repeated failures trip immediately or at threshold
		const immediateTrip = kind === "not_found" && existing.consecutiveFailures >= 2;
		if (wasHalfOpen || immediateTrip || existing.consecutiveFailures >= this.failureThreshold) {
			const stepIdx = Math.min(existing.openCount, COOLDOWN_STEPS_MS.length - 1);
			const cooldownMs = COOLDOWN_STEPS_MS[stepIdx]!;
			existing.openCount += 1;
			existing.reopensAtMs = nowMs + cooldownMs;
		}

		this.records.set(partitionKey, existing);
		return this.getState(partitionKey, nowMs);
	}

	getState(partitionKey: string, nowMs = Date.now()): CircuitBreakerSnapshot {
		const rec = this.records.get(partitionKey);
		if (!rec) return { state: "closed", consecutiveFailures: 0 };
		if (rec.reopensAtMs <= 0) {
			return {
				state: "closed",
				consecutiveFailures: rec.consecutiveFailures,
				...(rec.lastFailureKind ? { lastFailureKind: rec.lastFailureKind } : {}),
			};
		}
		if (nowMs < rec.reopensAtMs) {
			return {
				state: "open",
				consecutiveFailures: rec.consecutiveFailures,
				reopensAtMs: rec.reopensAtMs,
				...(rec.lastFailureKind ? { lastFailureKind: rec.lastFailureKind } : {}),
			};
		}
		return {
			state: "half_open",
			consecutiveFailures: rec.consecutiveFailures,
			reopensAtMs: rec.reopensAtMs,
			...(rec.lastFailureKind ? { lastFailureKind: rec.lastFailureKind } : {}),
		};
	}

	reset(partitionKey?: string): void {
		if (partitionKey) this.records.delete(partitionKey);
		else this.records.clear();
	}
}
