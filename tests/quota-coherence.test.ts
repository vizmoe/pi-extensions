import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import { QuotaManager } from "../extensions/statusline/quota/index.ts";
import { SharedQuotaCache } from "../extensions/statusline/quota/shared-cache.ts";
import type { QuotaSnapshot } from "../extensions/statusline/types.ts";

function makeSnapshot(providerId: string, remaining: number, updatedAtMs: number): QuotaSnapshot {
	return {
		source: "builtin",
		providerId,
		providerLabel: providerId,
		windows: [{ label: "5h", usedPercent: 100 - remaining, remainingPercent: remaining }],
		updatedAtMs,
	};
}

describe("cross-process quota cache, singleflight lease, and focus revalidation", () => {
	it("merges atomic cross-process writes and enforces singleflight fetch leases with stale recovery", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qcache-"));
		try {
			const cacheA = new SharedQuotaCache(dir);
			const cacheB = new SharedQuotaCache(dir);
			const now = Date.now();

			// Independent writes for two providers must merge without clobbering each other
			cacheA.writeEntry("anthropic", makeSnapshot("anthropic", 82, now), now);
			cacheB.writeEntry("deepseek", makeSnapshot("deepseek", 100, now + 100), now + 100);

			assert.equal(cacheB.readEntry("anthropic", now + 200)?.snapshot.windows[0]?.remainingPercent, 82);
			assert.equal(cacheA.readEntry("deepseek", now + 200)?.snapshot.windows[0]?.remainingPercent, 100);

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

	it("propagates built-in quota updates from Session B to silent Session A via shared cache fs.watch and focus-in", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-qsync-"));
		try {
			const cacheWriter = new SharedQuotaCache(dir);
			const now = Date.now();
			// Seed initial quota as if fetched 60s ago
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

			// Session B burns heavy quota and writes 22% remaining to shared cache
			const freshTs = Date.now();
			cacheWriter.writeEntry("deepseek@api.deepseek.com", makeSnapshot("deepseek", 22, freshTs), freshTs);

			// Silent Session A should auto-update via fs.watch within ~600ms without any user action
			for (let i = 0; i < 20; i++) {
				await new Promise((r) => setTimeout(r, 50));
				if (silentSessionA.getSnapshot()?.windows[0]?.remainingPercent === 22) break;
			}
			assert.equal(
				silentSessionA.getSnapshot()?.windows[0]?.remainingPercent,
				22,
				"Silent Session A should reflect Session B's shared cache write automatically",
			);

			// Even if fs.watch hadn't fired, returning focus synchronously adopts fresher disk state
			const newerTs = Date.now() + 2_000;
			cacheWriter.writeEntry("deepseek@api.deepseek.com", makeSnapshot("deepseek", 11, newerTs), newerTs);
			silentSessionA.setFocused(true, newerTs + 500);
			assert.equal(silentSessionA.isFocused(), true);
			assert.equal(silentSessionA.getSnapshot()?.windows[0]?.remainingPercent, 11);

			silentSessionA.dispose();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
