import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import { QuotaManager } from "../extensions/statusline/quota/index.ts";
import {
	buildPartitionKey,
	fingerprintSecret,
	QuotaCircuitBreaker,
} from "../extensions/statusline/quota/resilience.ts";
import {
	DEFAULT_FETCH_LEASE_TTL_MS,
	SharedQuotaCache,
	shouldAcceptQuotaWrite,
} from "../extensions/statusline/quota/shared-cache.ts";
import type { QuotaSnapshot } from "../extensions/statusline/types.ts";
import { triggerAndWaitForWatch } from "./helpers/fs-watch.ts";

const SHARED_CACHE_MODULE_URL = pathToFileURL(join(process.cwd(), "extensions/statusline/quota/shared-cache.ts")).href;

async function runBarrierWorkers<T>(
	count: number,
	workerScript: string,
	makeData: (index: number) => unknown,
): Promise<T[]> {
	const sab = new SharedArrayBuffer(8);
	const sync = new Int32Array(sab);
	const workers: Worker[] = [];
	const promises: Array<Promise<T>> = [];

	for (let i = 0; i < count; i += 1) {
		const w = new Worker(workerScript, {
			eval: true,
			workerData: {
				sab,
				modUrl: SHARED_CACHE_MODULE_URL,
				index: i,
				payload: makeData(i),
			},
		});
		workers.push(w);
		promises.push(
			new Promise<T>((resolve, reject) => {
				let settled = false;
				w.once("message", (msg: T) => {
					settled = true;
					resolve(msg);
				});
				w.once("error", (err) => {
					if (!settled) {
						settled = true;
						reject(err);
					}
				});
				w.once("exit", (code) => {
					if (!settled) {
						settled = true;
						reject(new Error(`Worker ${i} exited early with code ${code}`));
					}
				});
			}),
		);
	}

	const deadline = Date.now() + 5_000;
	while (Atomics.load(sync, 0) < count) {
		if (Date.now() > deadline) {
			await Promise.allSettled(workers.map((w) => w.terminate()));
			throw new Error(`Timed out waiting for ${count} workers to reach barrier`);
		}
		await new Promise((r) => setTimeout(r, 5));
	}

	Atomics.store(sync, 1, 1);
	Atomics.notify(sync, 1);

	const results = await Promise.all(promises);
	await Promise.allSettled(workers.map((w) => w.terminate()));
	return results;
}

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

			// Singleflight lease: default TTL is 18s (aligned with multi-step provider timeouts)
			assert.equal(DEFAULT_FETCH_LEASE_TTL_MS, 18_000);
			const release1 = cacheA.tryAcquireLease("anthropic", undefined, now);
			assert.ok(release1, "First caller should acquire lease");

			const locksDir = join(dir, "locks");
			const lockFiles = readdirSync(locksDir);
			assert.equal(lockFiles.length, 1, "Only the active .lock file should exist (no leftover .tmp or .reclaim)");
			const lockFilePath = join(locksDir, lockFiles[0]!);
			const lockPayloadA = JSON.parse(readFileSync(lockFilePath, "utf8")) as {
				pid: number;
				token: string;
				expiresAtMs: number;
			};
			assert.equal(lockPayloadA.pid, process.pid);
			assert.match(lockPayloadA.token, /^[0-9a-f]{16}$/);
			assert.equal(lockPayloadA.expiresAtMs, now + DEFAULT_FETCH_LEASE_TTL_MS);

			// Still coalesced at +12s (within 18s TTL)
			const release2 = cacheB.tryAcquireLease("anthropic", undefined, now + 12_000);
			assert.equal(release2, undefined, "Second concurrent caller should be coalesced while 18s lease is active");

			// After lease expires, Holder B reclaims cleanly with a new ownership token
			const releaseB = cacheB.tryAcquireLease("anthropic", undefined, now + 19_000);
			assert.ok(releaseB, "Expired lease should be reclaimed automatically");
			const lockPayloadB = JSON.parse(readFileSync(lockFilePath, "utf8")) as {
				pid: number;
				token: string;
				expiresAtMs: number;
			};
			assert.notEqual(lockPayloadB.token, lockPayloadA.token, "Reclaimed lease must mint a distinct ownership token");

			// CRITICAL ownership check: stale Holder A calls release1() WHILE Holder B still holds the lease.
			// Token verification must prevent A from deleting B's lock, so Holder C stays coalesced!
			release1();
			release1(); // idempotent double-release must not throw
			const lockPayloadAfterStaleRelease = JSON.parse(readFileSync(lockFilePath, "utf8")) as { token: string };
			assert.equal(lockPayloadAfterStaleRelease.token, lockPayloadB.token, "Stale holder must not delete B's lock");

			const cacheC = new SharedQuotaCache(dir);
			const releaseCBlocked = cacheC.tryAcquireLease("anthropic", undefined, now + 19_500);
			assert.equal(releaseCBlocked, undefined, "Holder C must remain coalesced because B still owns the lease");

			// Once Holder B releases its own lease, re-acquire works immediately
			releaseB();
			assert.deepEqual(readdirSync(locksDir), [], "Releasing owned lock must leave locksDir clean");

			const release4 = cacheC.tryAcquireLease("anthropic", undefined, now + 19_600);
			assert.ok(release4);
			release4();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("serializes concurrent stale-lease reclaim via .reclaim lock and recovers crashed .reclaim locks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qreclaim-"));
		try {
			const cache = new SharedQuotaCache(dir);
			const key = "openai-codex@chatgpt.com#oauth:reclaim";
			const now = Date.now();

			// Acquire once to obtain the exact lock filename, then replace with an expired lock
			const seedRelease = cache.tryAcquireLease(key, 10_000, now - 30_000);
			assert.ok(seedRelease);
			const locksDir = join(dir, "locks");
			const lockName = readdirSync(locksDir).find((f) => f.endsWith(".lock"));
			assert.ok(lockName);
			const lockPath = join(locksDir, lockName);
			const reclaimPath = `${lockPath}.reclaim`;

			// 1. Active .reclaim lock suppresses a competing reclaimer without touching either lock file
			writeFileSync(
				reclaimPath,
				JSON.stringify({ pid: 999_999, token: "active-reclaimer", expiresAtMs: now + 1_500 }),
				"utf8",
			);
			assert.equal(
				cache.tryAcquireLease(key, DEFAULT_FETCH_LEASE_TTL_MS, now),
				undefined,
				"Competing reclaimer must back off while another process holds active .reclaim",
			);
			assert.equal(
				(JSON.parse(readFileSync(reclaimPath, "utf8")) as { token: string }).token,
				"active-reclaimer",
				"Active .reclaim lock must remain untouched",
			);

			// 2. Stale (crashed) .reclaim lock is recovered cleanly so stale .lock can be reclaimed
			writeFileSync(
				reclaimPath,
				JSON.stringify({ pid: 999_999, token: "dead-reclaimer", expiresAtMs: now - 5_000 }),
				"utf8",
			);
			const recovered = cache.tryAcquireLease(key, DEFAULT_FETCH_LEASE_TTL_MS, now);
			assert.ok(recovered, "Stale .reclaim lock must be recovered cleanly");
			assert.deepEqual(readdirSync(locksDir), [lockName], "Only the reclaimed .lock file should remain after recovery");
			recovered();

			// 3. True parallel barrier race: 6 worker threads simultaneously reclaim the SAME expired .lock
			writeFileSync(
				lockPath,
				JSON.stringify({ pid: 999_998, token: "expired-before-race", expiresAtMs: now - 5_000 }),
				"utf8",
			);
			const reclaimTime = now + 1_000;
			const workerScript = `
				import { parentPort, workerData } from "node:worker_threads";
				const { SharedQuotaCache } = await import(workerData.modUrl);
				const sync = new Int32Array(workerData.sab);
				const cache = new SharedQuotaCache(workerData.payload.dir);
				Atomics.add(sync, 0, 1);
				Atomics.notify(sync, 0);
				while (Atomics.load(sync, 1) === 0) {
					Atomics.wait(sync, 1, 0, 50);
				}
				const release = cache.tryAcquireLease(
					workerData.payload.key,
					workerData.payload.leaseMs,
					workerData.payload.nowMs,
				);
				parentPort.postMessage({ acquired: release !== undefined });
			`;

			const results = await runBarrierWorkers<{ acquired: boolean }>(6, workerScript, () => ({
				dir,
				key,
				leaseMs: DEFAULT_FETCH_LEASE_TTL_MS,
				nowMs: reclaimTime,
			}));
			const winners = results.filter((r) => r.acquired).length;
			assert.equal(winners, 1, `Exactly one concurrent reclaimer must win the stale lease (got ${winners})`);

			const remainingFiles = readdirSync(locksDir);
			assert.deepEqual(remainingFiles, [lockName], "Zero leftover .reclaim or .tmp files may remain after race");
			const winnerPayload = JSON.parse(readFileSync(lockPath, "utf8")) as {
				pid: number;
				token: string;
				expiresAtMs: number;
			};
			assert.match(winnerPayload.token, /^[0-9a-f]{16}$/);
			assert.equal(winnerPayload.expiresAtMs, reclaimTime + DEFAULT_FETCH_LEASE_TTL_MS);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("serializes per-partition writes via .wlock, avoids clobbering on timeout, recovers stale .wlock, and cleans failed .tmp files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qwlock-"));
		try {
			const cache = new SharedQuotaCache(dir);
			const key = "anthropic@api.anthropic.com#oauth:wlock";
			const now = Date.now();

			// Seed initial entry + negative cache record
			assert.equal(cache.writeEntry(key, makeSnapshot("anthropic", 80, now), now), true);
			cache.writeNegative(key, {
				kind: "transient",
				recordedAtMs: now + 10,
				untilMs: now + 60_000,
			});
			const quotasDir = join(dir, "quotas");
			const locksDir = join(dir, "locks");
			const jsonName = readdirSync(quotasDir).find((f) => f.endsWith(".json"));
			assert.ok(jsonName);
			const stem = jsonName.slice(0, -".json".length);
			const wlockPath = join(locksDir, `${stem}.wlock`);

			// 1. Active .wlock held by external process -> bounded retry times out without clobbering disk
			writeFileSync(
				wlockPath,
				JSON.stringify({ pid: 999_997, token: "ext-active-wlock", expiresAtMs: Date.now() + 60_000 }),
				"utf8",
			);
			assert.equal(
				cache.writeEntry(key, makeSnapshot("anthropic", 25, now + 5_000), now + 5_000),
				false,
				"writeEntry must return false without clobbering disk when .wlock acquisition times out",
			);
			assert.equal(cache.readEntry(key, now + 5_000)?.snapshot.windows[0]?.remainingPercent, 80);

			cache.writeNegative(key, {
				kind: "forbidden",
				recordedAtMs: now + 5_000,
				untilMs: now + 120_000,
			});
			assert.equal(
				cache.readNegative(key, now + 5_000)?.kind,
				"transient",
				"writeNegative must no-op safely when .wlock acquisition times out",
			);

			cache.clearNegative(key);
			assert.equal(
				cache.readNegative(key, now + 5_000)?.kind,
				"transient",
				"clearNegative must no-op safely when .wlock acquisition times out",
			);

			// 2. Stale .wlock (crashed writer) -> reclaimed cleanly and write succeeds with zero leftover lock files
			writeFileSync(
				wlockPath,
				JSON.stringify({ pid: 999_996, token: "crashed-wlock", expiresAtMs: Date.now() - 5_000 }),
				"utf8",
			);
			assert.equal(
				cache.writeEntry(key, makeSnapshot("anthropic", 65, now + 6_000), now + 6_000, true),
				true,
				"Stale .wlock must be reclaimed automatically",
			);
			assert.equal(cache.readEntry(key, now + 6_500)?.snapshot.windows[0]?.remainingPercent, 65);
			assert.equal(cache.readNegative(key, now + 6_500), undefined);
			assert.deepEqual(readdirSync(locksDir), [], "locksDir must be clean after write completes");

			// 3. Real parallel worker contention on the same partition key: stale concurrent writers must never clobber fresher record
			const baseTs = now + 20_000;
			const workerScript = `
				import { parentPort, workerData } from "node:worker_threads";
				const { SharedQuotaCache } = await import(workerData.modUrl);
				const sync = new Int32Array(workerData.sab);
				const cache = new SharedQuotaCache(workerData.payload.dir);
				const makeSnap = (remaining, ts) => ({
					source: "builtin",
					providerId: "anthropic",
					providerLabel: "anthropic",
					kind: "window_allowance",
					acquisition: "active_poll",
					windows: [{ label: "5h", usedPercent: 100 - remaining, remainingPercent: remaining, discipline: "rolling" }],
					updatedAtMs: ts,
				});
				Atomics.add(sync, 0, 1);
				Atomics.notify(sync, 0);
				while (Atomics.load(sync, 1) === 0) {
					Atomics.wait(sync, 1, 0, 50);
				}
				let accepted = 0;
				for (const item of workerData.payload.writes) {
					if (cache.writeEntry(workerData.payload.key, makeSnap(item.remaining, item.ts), item.ts, false)) {
						accepted += 1;
					}
				}
				parentPort.postMessage({ accepted });
			`;

			// Worker 0 writes the freshest timestamp (remaining = 99, ts = baseTs + 10_000) alongside 5 concurrent stale writers
			await runBarrierWorkers<{ accepted: number }>(6, workerScript, (idx) => ({
				dir,
				key,
				writes:
					idx === 0
						? [
								{ remaining: 99, ts: baseTs + 10_000 },
								{ remaining: 99, ts: baseTs + 10_000 },
							]
						: Array.from({ length: 8 }, (_, step) => ({
								remaining: 10 + idx,
								ts: baseTs + idx * 100 + step,
							})),
			}));

			const finalRecord = cache.readEntry(key, baseTs + 11_000);
			assert.equal(finalRecord?.fetchedAtMs, baseTs + 10_000, "Freshest write must survive concurrent stale writers");
			assert.equal(finalRecord?.snapshot.windows[0]?.remainingPercent, 99);
			assert.deepEqual(readdirSync(locksDir), [], "Zero .wlock/.reclaim/.tmp files after concurrent writes");

			// 4. Failed renameSync in writePartitionFile cleans up its .tmp file instead of leaking it
			const badKey = "deepseek@api.deepseek.com#rename-fail";
			assert.equal(cache.writeEntry(badKey, makeSnapshot("deepseek", 50, now), now), true);
			const badJsonName = readdirSync(quotasDir).find((f) => f.startsWith("deepseek") && f.endsWith(".json"));
			assert.ok(badJsonName);
			const badTargetPath = join(quotasDir, badJsonName);
			rmSync(badTargetPath, { force: true });
			mkdirSync(badTargetPath); // Replacing target file with a directory forces renameSync -> EISDIR
			cache.writeEntry(badKey, makeSnapshot("deepseek", 40, now + 1_000), now + 1_000);
			const leakedTmps = readdirSync(quotasDir).filter((f) => f.endsWith(".tmp"));
			assert.deepEqual(leakedTmps, [], "writePartitionFile must unlink its .tmp file when renameSync throws");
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

	it("guards QuotaCircuitBreaker half-open cancellation with monotonic tokens and non-mutating isAttemptAllowed", () => {
		const breaker = new QuotaCircuitBreaker(2);
		const key = "anthropic@api.anthropic.com#oauth:unit";
		const t0 = 1_796_500_000_000;

		breaker.recordFailure(key, "transient", t0);
		breaker.recordFailure(key, "transient", t0 + 10);
		const openState = breaker.getState(key, t0 + 1_000);
		assert.equal(openState.state, "open");
		assert.ok(openState.reopensAtMs);

		// While open, non-forced attempts are rejected and isAttemptAllowed stays non-mutating
		assert.equal(breaker.isAttemptAllowed(key, t0 + 1_000, false), false);
		assert.equal(breaker.acquireAttempt(key, t0 + 1_000, false), undefined);

		// Force-probe while open, then cancel -> must NOT leave halfOpenInFlight stuck when cooldown expires
		const cancelOpenForce = breaker.acquireAttempt(key, t0 + 1_000, true);
		assert.ok(cancelOpenForce);
		cancelOpenForce();

		const halfOpenNow = openState.reopensAtMs + 1;
		assert.equal(breaker.getState(key, halfOpenNow).state, "half_open");
		// Non-mutating check can be called repeatedly without locking out the probe
		assert.equal(breaker.isAttemptAllowed(key, halfOpenNow, false), true);
		assert.equal(breaker.isAttemptAllowed(key, halfOpenNow, false), true);

		// Acquire probe 1 (token 1), then supersede with force-probe 2 (token 2)
		const cancel1 = breaker.acquireAttempt(key, halfOpenNow, false);
		assert.ok(cancel1);
		assert.equal(breaker.isAttemptAllowed(key, halfOpenNow, false), false);
		assert.equal(breaker.acquireAttempt(key, halfOpenNow, false), undefined);

		const cancel2 = breaker.acquireAttempt(key, halfOpenNow, true);
		assert.ok(cancel2);

		// Stale probe 1's finally calling cancel1() MUST NOT clear probe 2's halfOpenInFlight
		cancel1();
		assert.equal(breaker.isAttemptAllowed(key, halfOpenNow, false), false);

		// Probe 2's cancel2() restores halfOpenInFlight cleanly (and double-cancel is idempotent)
		cancel2();
		cancel2();
		assert.equal(breaker.isAttemptAllowed(key, halfOpenNow, false), true);
	});

	it("never stalls QuotaCircuitBreaker halfOpenInFlight on lease contention, unsupported, abort/dispose, or thrown errors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qhalfopen-"));
		const origFetch = globalThis.fetch;
		try {
			const dsModel = {
				provider: "deepseek",
				id: "deepseek-chat",
				baseUrl: "https://api.deepseek.com",
			} as unknown as Model<Api>;
			const pKey = buildPartitionKey({
				providerId: dsModel.provider,
				baseUrl: dsModel.baseUrl,
				authMode: "api_key",
			});

			const tripToHalfOpen = (breaker: QuotaCircuitBreaker) => {
				breaker.reset();
				const pastMs = Date.now() - 10 * 60_000; // Past 5m cooldown -> half_open now
				breaker.recordFailure(pKey, "transient", pastMs);
				breaker.recordFailure(pKey, "transient", pastMs + 1);
				assert.equal(breaker.getState(pKey).state, "half_open");
			};

			const okBalanceBody = JSON.stringify({
				is_available: true,
				balance_infos: [{ currency: "USD", total_balance: "18.50" }],
			});

			// --- Scenario 1: External fetch lease contention during half-open must NOT set halfOpenInFlight ---
			{
				const breaker = new QuotaCircuitBreaker(2);
				tripToHalfOpen(breaker);
				const externalCache = new SharedQuotaCache(dir);
				const releaseExtLease = externalCache.tryAcquireLease(pKey, DEFAULT_FETCH_LEASE_TTL_MS);
				assert.ok(releaseExtLease);

				let fetchCalls = 0;
				globalThis.fetch = (async () => {
					fetchCalls += 1;
					return new Response(okBalanceBody, { status: 200 });
				}) as typeof fetch;

				const reg = {
					isUsingOAuth: () => false,
					getApiKeyAndHeaders: async () => ({
						ok: true as const,
						apiKey: undefined,
						headers: {},
						baseUrl: dsModel.baseUrl,
					}),
				} as unknown as ModelRegistry;

				const mgr = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: dir,
					circuitBreaker: breaker,
				});
				// Start with external lease held: initial syncModel-triggered refresh is coalesced
				mgr.start(() => ({ model: dsModel, modelRegistry: reg }));
				await new Promise((r) => setTimeout(r, 30));
				await mgr.refresh(true, false);
				assert.equal(fetchCalls, 0, "Active external lease must coalesce half-open refresh");
				assert.equal(
					breaker.isAttemptAllowed(pKey, Date.now(), false),
					true,
					"Lease contention must NEVER stall halfOpenInFlight",
				);

				// Release external lease -> the very next automatic refresh runs a real fetch and closes the breaker
				releaseExtLease();
				await mgr.refresh(true, false);
				assert.equal(fetchCalls, 1, "Next automatic refresh after lease release must execute real fetch");
				assert.equal(breaker.getState(pKey).state, "closed");
				assert.equal(mgr.getSnapshot()?.balance, "$18.50");
				mgr.dispose();
			}

			// --- Scenario 2: Half-open probe exiting via `unsupported` cancels halfOpenInFlight ---
			{
				const subDir = mkdtempSync(join(dir, "unsupported-"));
				const breaker = new QuotaCircuitBreaker(2);
				tripToHalfOpen(breaker);

				let authAvailable = false;
				let fetchCalls = 0;
				globalThis.fetch = (async () => {
					fetchCalls += 1;
					return new Response(okBalanceBody, { status: 200 });
				}) as typeof fetch;

				const reg = {
					isUsingOAuth: () => false,
					getApiKeyAndHeaders: async () =>
						authAvailable
							? { ok: true as const, apiKey: undefined, headers: {}, baseUrl: dsModel.baseUrl }
							: { ok: false as const },
				} as unknown as ModelRegistry;

				const mgr = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: subDir,
					circuitBreaker: breaker,
				});
				mgr.start(() => ({ model: dsModel, modelRegistry: reg }));
				await new Promise((r) => setTimeout(r, 30));
				await mgr.refresh(true, false);
				assert.equal(fetchCalls, 0);
				assert.equal(
					breaker.isAttemptAllowed(pKey, Date.now(), false),
					true,
					"outcome.status === 'unsupported' must release halfOpenInFlight",
				);

				// Once auth is available, next automatic probe succeeds and closes breaker
				authAvailable = true;
				await mgr.refresh(true, false);
				assert.equal(fetchCalls, 1);
				assert.equal(breaker.getState(pKey).state, "closed");
				mgr.dispose();
			}

			// --- Scenario 3: Half-open probe aborted mid-flight by dispose() cancels halfOpenInFlight ---
			{
				const subDir = mkdtempSync(join(dir, "abort-"));
				const subCache = new SharedQuotaCache(subDir);
				const breaker = new QuotaCircuitBreaker(2);
				tripToHalfOpen(breaker);

				let fetchStartedResolve: (() => void) | undefined;
				const fetchStarted = new Promise<void>((r) => {
					fetchStartedResolve = r;
				});
				let fetchCalls = 0;
				globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
					fetchCalls += 1;
					if (fetchCalls === 1) {
						fetchStartedResolve?.();
						return await new Promise<Response>((_resolve, reject) => {
							const sig = init?.signal;
							if (sig?.aborted) {
								reject(sig.reason ?? new Error("aborted"));
								return;
							}
							sig?.addEventListener("abort", () => reject(sig.reason ?? new Error("aborted")), { once: true });
						});
					}
					return new Response(okBalanceBody, { status: 200 });
				}) as typeof fetch;

				const reg = {
					isUsingOAuth: () => false,
					getApiKeyAndHeaders: async () => ({
						ok: true as const,
						apiKey: undefined,
						headers: {},
						baseUrl: dsModel.baseUrl,
					}),
				} as unknown as ModelRegistry;

				// Suppress initial syncModel auto-fetch with a temporary negative cache entry so we await our explicit refresh
				subCache.writeNegative(pKey, {
					kind: "transient",
					recordedAtMs: Date.now(),
					untilMs: Date.now() + 60_000,
				});
				const mgrAbort = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: subDir,
					circuitBreaker: breaker,
				});
				mgrAbort.start(() => ({ model: dsModel, modelRegistry: reg }));
				await new Promise((r) => setTimeout(r, 20));
				subCache.clearNegative(pKey);

				const pendingRefresh = mgrAbort.refresh(true, false);
				await fetchStarted;
				assert.equal(breaker.isAttemptAllowed(pKey, Date.now(), false), false, "Probe should be in flight");

				// Dispose aborts the in-flight half-open probe
				mgrAbort.dispose();
				await pendingRefresh;
				assert.equal(
					breaker.isAttemptAllowed(pKey, Date.now(), false),
					true,
					"Aborted/disposed half-open probe must release halfOpenInFlight",
				);

				// Next automatic refresh on a live manager succeeds and closes the breaker
				subCache.writeNegative(pKey, {
					kind: "transient",
					recordedAtMs: Date.now(),
					untilMs: Date.now() + 60_000,
				});
				const mgr2 = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: subDir,
					circuitBreaker: breaker,
				});
				mgr2.start(() => ({ model: dsModel, modelRegistry: reg }));
				await new Promise((r) => setTimeout(r, 20));
				subCache.clearNegative(pKey);

				await mgr2.refresh(true, false);
				assert.equal(fetchCalls, 2);
				assert.equal(breaker.getState(pKey).state, "closed");
				mgr2.dispose();
			}

			// --- Scenario 4: Half-open probe throwing an unexpected exception cancels halfOpenInFlight ---
			{
				const subDir = mkdtempSync(join(dir, "throw-"));
				const subCache = new SharedQuotaCache(subDir);
				const breaker = new QuotaCircuitBreaker(2);
				tripToHalfOpen(breaker);

				let mode: "idle" | "throw_second" | "ok" = "idle";
				let throwStep = 0;
				let fetchCalls = 0;
				globalThis.fetch = (async () => {
					fetchCalls += 1;
					return new Response(okBalanceBody, { status: 200 });
				}) as typeof fetch;

				// In `throw_second` mode: Call 1 (preAuth) returns { ok: false }; Call 2 (inside fetchBuiltinProviderQuotaDetailed)
				// throws directly into refreshBuiltin's catch block.
				const reg = {
					isUsingOAuth: () => false,
					getApiKeyAndHeaders: async () => {
						if (mode === "idle") return { ok: false as const };
						if (mode === "throw_second") {
							throwStep += 1;
							if (throwStep === 1) return { ok: false as const };
							throw new Error("auth-store-boom");
						}
						return { ok: true as const, apiKey: undefined, headers: {}, baseUrl: dsModel.baseUrl };
					},
				} as unknown as ModelRegistry;

				subCache.writeNegative(pKey, {
					kind: "transient",
					recordedAtMs: Date.now(),
					untilMs: Date.now() + 60_000,
				});
				const mgr = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: subDir,
					circuitBreaker: breaker,
				});
				mgr.start(() => ({ model: dsModel, modelRegistry: reg }));
				await new Promise((r) => setTimeout(r, 20));
				subCache.clearNegative(pKey);

				mode = "throw_second";
				await mgr.refresh(true, false);
				assert.equal(throwStep, 2, "Second auth lookup inside fetchBuiltinProviderQuotaDetailed must have thrown");
				assert.equal(fetchCalls, 0);
				assert.equal(
					breaker.isAttemptAllowed(pKey, Date.now(), false),
					true,
					"Thrown exception during half-open probe must release halfOpenInFlight",
				);

				// Next automatic refresh succeeds and closes breaker
				mode = "ok";
				await mgr.refresh(true, false);
				assert.equal(fetchCalls, 1);
				assert.equal(breaker.getState(pKey).state, "closed");
				mgr.dispose();
			}
		} finally {
			globalThis.fetch = origFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
