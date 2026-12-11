import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import { QuotaManager } from "../extensions/statusline/quota/index.ts";
import {
	buildPartitionKey,
	fingerprintSecret,
	QuotaCircuitBreaker,
} from "../extensions/statusline/quota/resilience.ts";
import { SharedQuotaCache, shouldAcceptQuotaWrite } from "../extensions/statusline/quota/shared-cache.ts";
import type { QuotaSnapshot } from "../extensions/statusline/types.ts";
import { triggerAndWaitForWatch } from "./helpers/fs-watch.ts";

function makeSnapshot(providerId: string, remaining: number, updatedAtMs: number, resetsAtMs?: number): QuotaSnapshot {
	return {
		source: "builtin",
		providerId,
		providerLabel: providerId,
		kind: "window_allowance",
		acquisition: "active_poll",
		windows: [
			{
				label: "5h",
				usedPercent: 100 - remaining,
				remainingPercent: remaining,
				discipline: "rolling",
				...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
			},
		],
		updatedAtMs,
	};
}

describe("cross-process quota cache, Partition Keys, monotonic guards, and resilience", () => {
	it("isolates Partition Keys per provider, host, authMode, and credential hash with zero plaintext leakage", () => {
		const secretA = "sk-live-secret-account-alpha-99999";
		const secretB = "sk-live-secret-account-beta-88888";
		const fpA = fingerprintSecret(secretA);
		const fpB = fingerprintSecret(secretB);
		assert.ok(fpA && fpB);
		assert.notEqual(fpA, fpB);

		const keyOAuth = buildPartitionKey({
			providerId: "openai",
			baseUrl: "https://api.openai.com/v1",
			authMode: "oauth",
			credentialFingerprint: fpA,
		});
		const keyApiA = buildPartitionKey({
			providerId: "openai",
			baseUrl: "https://api.openai.com/v1",
			authMode: "api_key",
			credentialFingerprint: fpA,
		});
		const keyApiB = buildPartitionKey({
			providerId: "openai",
			baseUrl: "https://api.openai.com/v1",
			authMode: "api_key",
			credentialFingerprint: fpB,
		});

		assert.notEqual(keyOAuth, keyApiA);
		assert.notEqual(keyApiA, keyApiB);
		assert.equal(keyApiA.includes(secretA), false);
		assert.equal(keyApiB.includes(secretB), false);
	});

	it("isolates per-key atomic cache files (zero Lost Update) and enforces singleflight fetch leases with stale recovery", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qcache-"));
		try {
			const cacheA = new SharedQuotaCache(dir);
			const cacheB = new SharedQuotaCache(dir);
			const now = Date.now();

			// Independent writes for two providers land in disjoint atomic files -> zero cross-provider Lost Update
			assert.equal(
				cacheA.writeEntry("anthropic@api.anthropic.com#oauth:aaa", makeSnapshot("anthropic", 82, now), now),
				true,
			);
			assert.equal(
				cacheB.writeEntry("deepseek@api.deepseek.com#api_key:bbb", makeSnapshot("deepseek", 100, now + 100), now + 100),
				true,
			);

			const files = readdirSync(join(dir, "quotas")).filter((f) => f.endsWith(".json"));
			assert.equal(files.length, 2, "Each Partition Key must persist to its own atomic file");

			assert.equal(
				cacheB.readEntry("anthropic@api.anthropic.com#oauth:aaa", now + 200)?.snapshot.windows[0]?.remainingPercent,
				82,
			);
			assert.equal(
				cacheA.readEntry("deepseek@api.deepseek.com#api_key:bbb", now + 200)?.snapshot.windows[0]?.remainingPercent,
				100,
			);

			// Singleflight lease: first holder acquires, second concurrent process is suppressed
			const release1 = cacheA.tryAcquireLease("anthropic", 10_000, now);
			assert.ok(release1, "First caller should acquire lease");
			const release2 = cacheB.tryAcquireLease("anthropic", 10_000, now + 500);
			assert.equal(release2, undefined, "Second concurrent caller should be coalesced while lease is active");

			// After lease expires (simulating crashed holder), next caller reclaims cleanly
			const release3 = cacheB.tryAcquireLease("anthropic", 10_000, now + 12_000);
			assert.ok(release3, "Expired lease should be reclaimed automatically");
			release3();

			// After explicit release, re-acquire works immediately
			const release4 = cacheA.tryAcquireLease("anthropic", 10_000, now + 12_100);
			assert.ok(release4);
			release4();
			release1(); // idempotent double-release must not throw
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prevents stale pre-reset sessions from overwriting freshly reset quota windows (monotonic epoch guard)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qmono-"));
		try {
			const cache = new SharedQuotaCache(dir);
			const key = "openai-codex@chatgpt.com#oauth:acct1";
			const oldReset = 1_796_500_000_000;
			const newReset = oldReset + 5 * 3_600_000;

			// Session B fetches right after 5h window resets: 100% remaining, newReset epoch
			const freshSnap = makeSnapshot("openai-codex", 100, oldReset + 5_000, newReset);
			assert.equal(cache.writeEntry(key, freshSnap, oldReset + 5_000), true);

			// Session A's delayed/stale response from the old 5h epoch arrives with a later wall clock timestamp -> REJECTED
			const staleOldEpoch = makeSnapshot("openai-codex", 12, oldReset + 10_000, oldReset);
			assert.equal(cache.writeEntry(key, staleOldEpoch, oldReset + 10_000), false);
			assert.equal(cache.readEntry(key, oldReset + 15_000)?.snapshot.windows[0]?.remainingPercent, 100);

			// Out-of-order older fetchedAtMs within the same epoch -> REJECTED
			const outOfOrder = makeSnapshot("openai-codex", 55, oldReset + 2_000, newReset);
			assert.equal(
				shouldAcceptQuotaWrite(cache.readEntry(key, oldReset + 15_000), {
					snapshot: outOfOrder,
					fetchedAtMs: oldReset + 2_000,
				}),
				false,
			);

			// Live 429 passive_error exhaustion ALWAYS overrides stale optimistic readings
			const liveExhausted: QuotaSnapshot = {
				...makeSnapshot("openai-codex", 0, oldReset + 20_000, newReset),
				acquisition: "passive_error",
				exhausted: true,
			};
			assert.equal(cache.writeEntry(key, liveExhausted, oldReset + 20_000), true);
			assert.equal(cache.readEntry(key, oldReset + 25_000)?.snapshot.windows[0]?.remainingPercent, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("propagates built-in quota updates from Session B to silent Session A via shared cache fs.watch and focus-in", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qsync-"));
		try {
			const cacheWriter = new SharedQuotaCache(dir);
			const now = Date.now();
			cacheWriter.writeEntry("deepseek@api.deepseek.com", makeSnapshot("deepseek", 90, now - 60_000), now - 60_000);

			const updates: Array<QuotaSnapshot | undefined> = [];
			const silentSessionA = new QuotaManager({
				getConfig: () => DEFAULT_CONFIG.quota,
				onChange: (snap) => updates.push(snap),
				sharedCacheDir: dir,
			});

			const fakeModel = {
				provider: "deepseek",
				id: "deepseek-chat",
				baseUrl: "https://api.deepseek.com/v1",
			} as unknown as Model<Api>;
			const fakeRegistry = {
				getApiKeyAndHeaders: async () => ({ ok: false as const }),
			} as unknown as ModelRegistry;

			// Session A starts and immediately paints stale-while-revalidate cached snapshot (90%)
			silentSessionA.start(() => ({ model: fakeModel, modelRegistry: fakeRegistry }));
			assert.equal(silentSessionA.getSnapshot()?.windows[0]?.remainingPercent, 90);

			// User blurs Session A and goes to Session B
			silentSessionA.setFocused(false);
			assert.equal(silentSessionA.isFocused(), false);

			// Session B burns heavy quota and writes 22% remaining to shared cache.
			// Silent Session A should auto-update via fs.watch without any user action.
			let writeTs = Date.now();
			await triggerAndWaitForWatch({
				write: () => {
					writeTs = Math.max(Date.now(), writeTs + 1);
					cacheWriter.writeEntry("deepseek@api.deepseek.com", makeSnapshot("deepseek", 22, writeTs), writeTs);
				},
				until: () => silentSessionA.getSnapshot()?.windows[0]?.remainingPercent === 22,
				retryIntervalMs: 600,
				timeoutMs: 2_500,
			});
			assert.equal(
				silentSessionA.getSnapshot()?.windows[0]?.remainingPercent,
				22,
				"Silent Session A should reflect Session B's shared cache write automatically",
			);

			// Even if fs.watch hadn't fired, returning focus synchronously adopts fresher disk state
			const newerTs = Math.max(Date.now(), writeTs) + 2_000;
			cacheWriter.writeEntry("deepseek@api.deepseek.com", makeSnapshot("deepseek", 11, newerTs), newerTs);
			silentSessionA.setFocused(true, newerTs + 500);
			assert.equal(silentSessionA.isFocused(), true);
			assert.equal(silentSessionA.getSnapshot()?.windows[0]?.remainingPercent, 11);

			silentSessionA.dispose();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("applies Negative Caching, trips Circuit Breaker to Passive fallback, and handles google-ai-ultra 429 & token-bucket lifecycle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qresil-"));
		const origFetch = globalThis.fetch;
		try {
			const breaker = new QuotaCircuitBreaker(2);
			let fetchCalls = 0;
			globalThis.fetch = (async () => {
				fetchCalls += 1;
				return new Response("forbidden", { status: 403 });
			}) as typeof fetch;

			const anthModel = {
				provider: "anthropic",
				id: "claude-opus-5-5",
				baseUrl: "https://api.anthropic.com",
			} as unknown as Model<Api>;
			const anthOAuthReg = {
				isUsingOAuth: () => true,
				getApiKeyAndHeaders: async () => ({
					ok: true as const,
					apiKey: "oauth-secret-1",
					headers: {},
					baseUrl: anthModel.baseUrl,
				}),
			} as unknown as ModelRegistry;

			const mgr = new QuotaManager({
				getConfig: () => DEFAULT_CONFIG.quota,
				onChange: () => {},
				sharedCacheDir: dir,
				circuitBreaker: breaker,
			});

			mgr.start(() => ({ model: anthModel, modelRegistry: anthOAuthReg }));
			// Wait for initial syncModel-triggered refresh to settle
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(fetchCalls, 1);

			// Second non-forced refresh is suppressed immediately by Negative Caching (403 -> 30m TTL)
			await mgr.refresh(true, false);
			assert.equal(fetchCalls, 1, "Negative cache must suppress repeated 403 active polls");
			assert.equal(mgr.getDiagnostic()?.negativeKind, "forbidden");

			// Force-probe bypasses negative cache once, fails a 2nd time, and trips Circuit Breaker OPEN (threshold=2)
			await mgr.refresh(true, true);
			assert.equal(fetchCalls, 2);
			assert.equal(mgr.getDiagnostic()?.circuitState, "open");

			// With active endpoint tripped OPEN, passive response headers degrade gracefully into the statusline
			const nowMs = Date.now();
			mgr.observeProviderResponse(
				anthModel,
				200,
				{
					"anthropic-ratelimit-tokens-limit": "100000",
					"anthropic-ratelimit-tokens-remaining": "40000",
					"anthropic-ratelimit-tokens-reset": String(Math.floor((nowMs + 30_000) / 1000)),
				},
				nowMs,
			);
			assert.equal(mgr.getSnapshot()?.acquisition, "passive_headers");
			assert.equal(mgr.getSnapshot()?.kind, "rate_limit");
			assert.equal(mgr.getSnapshot()?.windows[0]?.remainingPercent, 40);

			// Once token_bucket refills past grace window, checkExpiredWindows clears it quietly without polling
			const callsBeforeExpiry = fetchCalls;
			mgr.checkExpiredWindows(nowMs + 60_000);
			assert.equal(mgr.getSnapshot(), undefined);
			assert.equal(fetchCalls, callsBeforeExpiry);
			mgr.dispose();

			// Google AI Ultra passive 429 exhaustion -> auto-clears on subsequent 2xx response
			const ultraModel = {
				provider: "google-ai-ultra",
				id: "gemini-4-carbon",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			} as unknown as Model<Api>;
			const ultraReg = {
				isUsingOAuth: () => true,
				getApiKeyAndHeaders: async () => ({
					ok: true as const,
					apiKey: "ultra-oauth",
					headers: {},
					baseUrl: ultraModel.baseUrl,
				}),
			} as unknown as ModelRegistry;

			const ultraMgr = new QuotaManager({
				getConfig: () => DEFAULT_CONFIG.quota,
				onChange: () => {},
				sharedCacheDir: dir,
			});
			ultraMgr.start(() => ({ model: ultraModel, modelRegistry: ultraReg }));
			ultraMgr.observeProviderError(
				ultraModel,
				"429 Monthly Google AI Ultra allowance reached (resets in 3d 2h).",
				nowMs,
			);
			assert.equal(ultraMgr.getSnapshot()?.providerLabel, "gemini-u");
			assert.equal(ultraMgr.getSnapshot()?.exhausted, true);
			assert.equal(ultraMgr.getSnapshot()?.windows[0]?.remainingPercent, 0);

			// Subsequent 2xx response clears exhaustion cleanly
			ultraMgr.observeProviderResponse(ultraModel, 200, {}, nowMs + 1_000);
			assert.equal(ultraMgr.getSnapshot(), undefined);
			ultraMgr.dispose();
		} finally {
			globalThis.fetch = origFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
