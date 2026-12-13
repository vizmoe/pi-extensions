import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { EventBus, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BtwThreadStore, computeAnchorDrift, extractIncrementalParentUpdates } from "../extensions/btw/store.ts";
import {
	buildMultiModelDebateScript,
	formatSelectiveReintegration,
	promoteBtwToSubagent,
	runDirectMultiModelDebate,
	SUBAGENT_RPC_REPLY_PREFIX,
	SUBAGENT_RPC_REQUEST_EVENT,
	SubagentRpcClient,
} from "../extensions/btw/subagent-bridge.ts";
import {
	BTW_LEDGER_CHANGED_EVENT,
	BTW_LEDGER_REPLY_PREFIX,
	BTW_LEDGER_REQUEST_EVENT,
	type BtwLedgerRequest,
	type BtwLedgerSnapshot,
} from "../extensions/shared/btw-protocol.ts";
import { totalUsageTokens } from "../extensions/shared/format.ts";
import { SubagentTracker } from "../extensions/statusline/subagents.ts";
import { applySubagentCostOverlay, computeSessionUsage } from "../extensions/statusline/usage.ts";

function createEventBus(): EventBus {
	const map = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(channel: string, handler: (data: unknown) => void) {
			let set = map.get(channel);
			if (!set) {
				set = new Set();
				map.set(channel, set);
			}
			set.add(handler);
			return () => {
				set?.delete(handler);
			};
		},
		emit(channel: string, data: unknown) {
			const set = map.get(channel);
			if (!set) return;
			for (const fn of [...set]) fn(data);
		},
	} as unknown as EventBus;
}

describe("BtwThreadStore tree anchoring, search, drift, and incremental updates", () => {
	it("manages ephemeral vs durable lifecycle, full-text search, persistence, resume, and delete", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-store-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir, persistEphemeral: false });
			const t1 = store.createThread({
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-1",
					parentSessionFile: "/tmp/sess-1.jsonl",
					anchorLeafId: "leaf-a",
					forkedAtMs: 1_000,
					parentMessageCount: 4,
				},
				nowMs: 1_000,
			});
			assert.equal(t1.lifecycle, "ephemeral");
			store.appendExchange(t1.id, {
				id: "e1",
				timestamp: 1_100,
				role: "user",
				text: "How does token rotation interact with Redis cluster failover?",
			});
			store.appendExchange(t1.id, {
				id: "e2",
				timestamp: 1_200,
				role: "assistant",
				text: "Refresh tokens use atomic Lua CAS scripts so failover never double-issues.",
			});

			// Ephemeral stays in-memory only (not persisted to disk yet)
			const storeReload1 = new BtwThreadStore({ rootDir: dir, persistEphemeral: false });
			assert.equal(storeReload1.getThread(t1.id), undefined);

			// Naming promotes ephemeral -> saved and writes atomically to disk + index
			store.renameThread(t1.id, "redis-token-rotation");
			assert.equal(store.getThread(t1.id)?.lifecycle, "saved");

			const storeReload2 = new BtwThreadStore({ rootDir: dir, persistEphemeral: false });
			const resumed = storeReload2.findThread("redis-token-rotation", "sess-1");
			assert.ok(resumed);
			assert.equal(resumed.id, t1.id);
			assert.equal(resumed.anchor.anchorLeafId, "leaf-a");
			assert.equal(resumed.exchanges.length, 2);

			// Full-text search matches transcript body and returns ASCII-truncated snippet
			const hits = storeReload2.searchThreads("Lua CAS", { parentSessionId: "sess-1" });
			assert.equal(hits.length, 1);
			assert.equal(hits[0]!.summary.id, t1.id);
			assert.match(hits[0]!.snippet, /Lua CAS/);

			// Delete removes thread from memory, disk, and index
			assert.equal(storeReload2.deleteThread(t1.id), true);
			assert.equal(storeReload2.getThread(t1.id), undefined);
			assert.equal(storeReload2.listThreads({ parentSessionId: "sess-1" }).length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("detects aligned, drifted, compacted, and orphaned anchor states and extracts tail-only updates", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-06T00:00:00Z",
				message: { role: "user", content: "initial", timestamp: 100 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-06T00:00:05Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "first reply" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					stopReason: "stop",
					timestamp: 200,
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			},
			{
				type: "message",
				id: "u2",
				parentId: "a1",
				timestamp: "2026-12-06T00:01:00Z",
				message: { role: "user", content: "follow-up on main", timestamp: 300 },
			},
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: "2026-12-06T00:01:05Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "updated parser.ts" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					stopReason: "stop",
					timestamp: 400,
					usage: {
						input: 20,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 30,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			},
		];

		const makeSm = (leafId: string | null, branch: SessionEntry[]) => ({
			getSessionId: () => "sess-1",
			getLeafId: () => leafId,
			getBranch: () => branch,
			getEntries: () => entries,
		});

		const thread = {
			anchor: {
				parentSessionId: "sess-1",
				parentSessionFile: null,
				anchorLeafId: "a1",
				forkedAtMs: 250,
				parentMessageCount: 2,
			},
		};

		// Aligned at a1
		const aligned = computeAnchorDrift(thread, makeSm("a1", entries.slice(0, 2)));
		assert.equal(aligned.state, "aligned");
		assert.equal(aligned.driftTurns, 0);

		// Drifted by 2 turns (u2, a2)
		const drifted = computeAnchorDrift(thread, makeSm("a2", entries));
		assert.equal(drifted.state, "drifted");
		assert.equal(drifted.driftTurns, 2);

		// Tail-only incremental update contains ONLY u2 & a2
		const delta = extractIncrementalParentUpdates(thread, makeSm("a2", entries));
		assert.ok(delta);
		assert.equal(delta.count, 2);
		assert.match(delta.text, /follow-up on main/);
		assert.match(delta.text, /updated parser\.ts/);
		assert.doesNotMatch(delta.text, /first reply/);

		// Compacted after anchor
		const withCompaction: SessionEntry[] = [
			...entries,
			{
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: "2026-12-06T00:02:00Z",
				summary: "Compacted",
				firstKeptEntryId: "u2",
				tokensBefore: 1000,
			},
		];
		const compacted = computeAnchorDrift(thread, makeSm("c1", withCompaction));
		assert.equal(compacted.state, "compacted");
		assert.equal(compacted.compactedAfterAnchor, true);

		// Orphaned after /tree jump to alternate branch without a1
		const orphaned = computeAnchorDrift(thread, makeSm("alt-leaf", [entries[0]!]));
		assert.equal(orphaned.state, "orphaned");

		// Cross-session extractIncrementalParentUpdates must refuse to import another session's turns
		const crossSessionThread = {
			anchor: {
				parentSessionId: "sess-other",
				parentSessionFile: null,
				anchorLeafId: null,
				forkedAtMs: 10,
				parentMessageCount: 0,
			},
		};
		assert.equal(extractIncrementalParentUpdates(crossSessionThread, makeSm("a2", entries)), undefined);
	});

	it("B04: preserves cross-instance index updates via lock-protected merge, reclaims stale locks, and reconciles orphaned/corrupt indexes", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-store-b04-"));
		try {
			const storeA = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			const storeB = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });

			const tA = storeA.createThread({
				id: "btw-alpha",
				title: "alpha",
				cwd: "/repo",
				nowMs: 1_000,
				anchor: {
					parentSessionId: "sess-a",
					parentSessionFile: null,
					anchorLeafId: "leaf-a",
					forkedAtMs: 1_000,
					parentMessageCount: 1,
				},
			});
			// Populate storeB's index cache, then persist thread B
			assert.equal(storeB.listThreads({ includeAllSessions: true }).length, 1);
			const tB = storeB.createThread({
				id: "btw-beta",
				title: "beta",
				cwd: "/repo",
				nowMs: 2_000,
				anchor: {
					parentSessionId: "sess-b",
					parentSessionFile: null,
					anchorLeafId: "leaf-b",
					forkedAtMs: 2_000,
					parentMessageCount: 2,
				},
			});

			// Now storeA (whose cache only had alpha) persists a new thread gamma -> must NOT clobber beta!
			const tC = storeA.createThread({
				id: "btw-gamma",
				title: "gamma",
				cwd: "/repo",
				nowMs: 3_000,
				anchor: {
					parentSessionId: "sess-a",
					parentSessionFile: null,
					anchorLeafId: "leaf-c",
					forkedAtMs: 3_000,
					parentMessageCount: 3,
				},
			});

			// Both storeA (invalidated by stat signature) and a fresh store see alpha, beta, AND gamma
			const idsFromA = new Set(storeA.listThreads({ includeAllSessions: true }).map((s) => s.id));
			assert.deepEqual(idsFromA, new Set([tA.id, tB.id, tC.id]));
			const freshStore1 = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			const idsFromFresh = new Set(freshStore1.listThreads({ includeAllSessions: true }).map((s) => s.id));
			assert.deepEqual(idsFromFresh, new Set([tA.id, tB.id, tC.id]));

			// Stale expired index.lock is reclaimed cleanly and unlinked on release
			const lockPath = join(dir, "index.lock");
			writeFileSync(
				lockPath,
				JSON.stringify({ pid: 999_999, token: "deadbeef12345678", expiresAtMs: Date.now() - 1_000 }),
				"utf8",
			);
			storeA.appendExchange(tA.id, { id: "u-stale-lock", timestamp: 3_500, role: "user", text: "after stale lock" });
			assert.equal(existsSync(lockPath), false, "index.lock must be released after mutation");

			// Missing index.json triggers automatic orphan reconciliation
			const indexPath = join(dir, "index.json");
			unlinkSync(indexPath);
			const freshStore2 = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			assert.deepEqual(
				new Set(freshStore2.listThreads({ includeAllSessions: true }).map((s) => s.id)),
				new Set([tA.id, tB.id, tC.id]),
			);
			assert.equal(existsSync(indexPath), true, "Reconciliation must rebuild index.json");

			// Corrupt index.json triggers automatic reconciliation
			writeFileSync(indexPath, "{corrupt json", "utf8");
			const freshStore3 = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			assert.deepEqual(
				new Set(freshStore3.listThreads({ includeAllSessions: true }).map((s) => s.id)),
				new Set([tA.id, tB.id, tC.id]),
			);

			// Orphaned thread file on disk (plus an ignored *.tmp file) is discovered via getThread miss & listThreads
			const orphanDir = join(dir, "sess-orphan");
			mkdirSync(orphanDir, { recursive: true });
			writeFileSync(
				join(orphanDir, "btw-orphan.json"),
				JSON.stringify({
					version: 1,
					id: "btw-orphan",
					title: "recovered-orphan",
					lifecycle: "saved",
					mode: "readonly",
					cwd: "/repo",
					createdAtMs: 4_000,
					updatedAtMs: 4_000,
					anchor: {
						parentSessionId: "sess-orphan",
						parentSessionFile: null,
						anchorLeafId: "leaf-o",
						forkedAtMs: 4_000,
						parentMessageCount: 1,
					},
					localUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
					exchanges: [{ id: "eo1", timestamp: 4_100, role: "user", text: "orphan prompt" }],
					sessionEntries: [
						{ type: "session", version: 3, id: "orphan-sm", timestamp: "2026-12-06T00:00:00Z", cwd: "/repo" },
					],
				}),
				"utf8",
			);
			writeFileSync(join(orphanDir, "btw-temp.json.123.tmp"), "{not-committed", "utf8");

			// Stale index.json overwritten without orphan -> getThread(id) miss must still reconcile and find it
			writeFileSync(indexPath, JSON.stringify({ version: 1, threads: {} }), "utf8");
			const recovered = freshStore3.getThread("btw-orphan");
			assert.ok(recovered, "getThread miss must reconcile orphaned thread file from disk");
			assert.equal(recovered.title, "recovered-orphan");

			const allIds = new Set(freshStore3.listThreads({ includeAllSessions: true }).map((s) => s.id));
			assert.deepEqual(allIds, new Set([tA.id, tB.id, tC.id, "btw-orphan"]));

			// Verify index.json summaries NEVER include sessionEntries
			const rawIndex = JSON.parse(readFileSync(indexPath, "utf8")) as {
				threads: Record<string, Record<string, unknown>>;
			};
			assert.equal("sessionEntries" in rawIndex.threads["btw-orphan"]!, false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("doctor() diagnoses and repairs orphans, v1->v2 migration, stale locks/temps, and reports corrupt files without deleting user data", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-doctor-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			// 1. Create a normal v2 thread first
			const clean = store.createThread({
				id: "btw-clean-v2",
				title: "clean-v2",
				cwd: "/repo",
				nowMs: 1_000,
				anchor: {
					parentSessionId: "sess-doc",
					parentSessionFile: null,
					anchorLeafId: "leaf-1",
					forkedAtMs: 1_000,
					parentMessageCount: 1,
				},
			});
			assert.equal(clean.version, 1);
			assert.equal(clean.schemaVersion, 2);

			// Clean store check reports zero issues and does not rebuild index
			const cleanReport = store.doctor({ repair: true });
			assert.equal(cleanReport.validThreads, 1);
			assert.deepEqual(cleanReport.repairedOrphans, []);
			assert.deepEqual(cleanReport.migratedThreads, []);
			assert.deepEqual(cleanReport.corruptedFiles, []);
			assert.deepEqual(cleanReport.cleanedStaleLocks, []);
			assert.deepEqual(cleanReport.cleanedTempFiles, []);
			assert.equal(cleanReport.indexRebuilt, false);

			// 2. Inject:
			//    - legacy v1 thread missing schemaVersion & localUsage (orphan: not in index.json)
			//    - malformed JSON file (must never be deleted!)
			//    - invalid schema JSON file (must never be deleted!)
			//    - stale index.lock + stale index.lock.reclaim
			//    - stale root .tmp + stale subdir .tmp + fresh subdir .tmp (must stay untouched!)
			const legacyDir = join(dir, "sess-legacy");
			mkdirSync(legacyDir, { recursive: true });
			const legacyPath = join(legacyDir, "btw-legacy-v1.json");
			writeFileSync(
				legacyPath,
				JSON.stringify({
					version: 1,
					id: "btw-legacy-v1",
					title: "legacy-v1-thread",
					lifecycle: "saved",
					mode: "readonly",
					cwd: "/repo",
					createdAtMs: 2_000,
					updatedAtMs: 2_100,
					anchor: {
						parentSessionId: "sess-legacy",
						parentSessionFile: null,
						anchorLeafId: "leaf-old",
						forkedAtMs: 2_000,
						parentMessageCount: 2,
					},
					exchanges: [{ id: "ex-1", timestamp: 2_050, role: "user", text: "Legacy v1 prompt" }],
				}),
				"utf8",
			);

			const badJsonPath = join(legacyDir, "btw-corrupt-syntax.json");
			writeFileSync(badJsonPath, "{broken-json", "utf8");

			const badSchemaPath = join(legacyDir, "btw-corrupt-schema.json");
			writeFileSync(badSchemaPath, JSON.stringify({ version: 1, id: "", exchanges: "nope" }), "utf8");

			const staleLockPath = join(dir, "index.lock");
			writeFileSync(
				staleLockPath,
				JSON.stringify({ pid: 999_999, token: "stale001", expiresAtMs: Date.now() - 10_000 }),
				"utf8",
			);
			const staleReclaimPath = join(dir, "index.lock.reclaim");
			writeFileSync(staleReclaimPath, "999999\n", "utf8");

			const staleRootTmp = join(dir, "index.json.999.stale.tmp");
			writeFileSync(staleRootTmp, "{partial", "utf8");
			const staleSubTmp = join(legacyDir, "btw-x.json.999.stale.tmp");
			writeFileSync(staleSubTmp, "{partial", "utf8");
			const freshSubTmp = join(legacyDir, "btw-active.json.1.fresh.tmp");
			writeFileSync(freshSubTmp, "{in-progress", "utf8");

			const oldTime = new Date(Date.now() - 60_000);
			utimesSync(staleReclaimPath, oldTime, oldTime);
			utimesSync(staleRootTmp, oldTime, oldTime);
			utimesSync(staleSubTmp, oldTime, oldTime);

			// 3. Dry-run doctor({ repair: false }): detects EVERY issue without mutating disk!
			const dryReport = store.doctor({ repair: false });
			assert.equal(dryReport.rootDir, dir);
			assert.equal(dryReport.validThreads, 2);
			assert.deepEqual(dryReport.repairedOrphans, ["btw-legacy-v1"]);
			assert.deepEqual(dryReport.migratedThreads, ["btw-legacy-v1"]);
			assert.equal(dryReport.corruptedFiles.length, 2);
			assert.ok(dryReport.corruptedFiles.some((c) => c.path === badJsonPath && /invalid JSON/i.test(c.reason)));
			assert.ok(dryReport.corruptedFiles.some((c) => c.path === badSchemaPath && /invalid schema/i.test(c.reason)));
			assert.deepEqual(new Set(dryReport.cleanedStaleLocks), new Set([staleLockPath, staleReclaimPath]));
			assert.deepEqual(new Set(dryReport.cleanedTempFiles), new Set([staleRootTmp, staleSubTmp]));
			assert.equal(dryReport.indexRebuilt, false);

			// Confirm zero disk mutations during dry-run
			assert.equal(existsSync(staleLockPath), true);
			assert.equal(existsSync(staleReclaimPath), true);
			assert.equal(existsSync(staleRootTmp), true);
			assert.equal(existsSync(staleSubTmp), true);
			assert.equal(existsSync(freshSubTmp), true);
			const legacyBefore = JSON.parse(readFileSync(legacyPath, "utf8")) as Record<string, unknown>;
			assert.equal(legacyBefore.schemaVersion, undefined);
			assert.equal(legacyBefore.localUsage, undefined);

			// 4. Repair run doctor({ repair: true }): cleans stale files, migrates v1->v2, rebuilds index, preserves corrupt files!
			const repairReport = store.doctor({ repair: true });
			assert.equal(repairReport.validThreads, 2);
			assert.deepEqual(repairReport.repairedOrphans, ["btw-legacy-v1"]);
			assert.deepEqual(repairReport.migratedThreads, ["btw-legacy-v1"]);
			assert.equal(repairReport.corruptedFiles.length, 2);
			assert.deepEqual(new Set(repairReport.cleanedStaleLocks), new Set([staleLockPath, staleReclaimPath]));
			assert.deepEqual(new Set(repairReport.cleanedTempFiles), new Set([staleRootTmp, staleSubTmp]));
			assert.equal(repairReport.indexRebuilt, true);

			// Verify disk mutations & safety invariants
			assert.equal(existsSync(staleLockPath), false, "Stale index.lock must be cleaned");
			assert.equal(existsSync(staleReclaimPath), false, "Stale index.lock.reclaim must be cleaned");
			assert.equal(existsSync(staleRootTmp), false, "Stale root .tmp must be cleaned");
			assert.equal(existsSync(staleSubTmp), false, "Stale subdir .tmp must be cleaned");
			assert.equal(existsSync(freshSubTmp), true, "Fresh .tmp file must NOT be deleted");
			assert.equal(existsSync(badJsonPath), true, "Corrupted user JSON file must NEVER be deleted");
			assert.equal(existsSync(badSchemaPath), true, "Invalid schema user JSON file must NEVER be deleted");

			const legacyAfter = JSON.parse(readFileSync(legacyPath, "utf8")) as Record<string, unknown>;
			assert.equal(legacyAfter.version, 1, "Must keep version: 1 for backward compatibility");
			assert.equal(legacyAfter.schemaVersion, 2, "Must migrate legacy file to schemaVersion: 2");
			assert.deepEqual(legacyAfter.localUsage, {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				turns: 0,
			});

			// Fresh store immediately finds migrated orphan in rebuilt index.json
			const freshStore = new BtwThreadStore({ rootDir: dir, persistEphemeral: true });
			const loadedLegacy = freshStore.getThread("btw-legacy-v1");
			assert.ok(loadedLegacy);
			assert.equal(loadedLegacy.schemaVersion, 2);
			assert.equal(loadedLegacy.title, "legacy-v1-thread");

			// Follow-up check sees zero orphans, zero migrations, zero stale locks/temps (still reports preserved corrupt files)
			const afterReport = freshStore.doctor({ repair: false });
			assert.equal(afterReport.validThreads, 2);
			assert.deepEqual(afterReport.repairedOrphans, []);
			assert.deepEqual(afterReport.migratedThreads, []);
			assert.deepEqual(afterReport.cleanedStaleLocks, []);
			assert.deepEqual(afterReport.cleanedTempFiles, []);
			assert.equal(afterReport.corruptedFiles.length, 2);
			assert.equal(afterReport.indexRebuilt, false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pi-subagents RPC promotion, multi-model debate, and unified statusline accounting", () => {
	it("promotes BTW via subagents:rpc:v1:request with fork context + worktree isolation and supports steer/resume", async () => {
		const bus = createEventBus();
		const capturedSpawns: Array<Record<string, unknown>> = [];
		const capturedSteers: Array<Record<string, unknown>> = [];

		bus.on(SUBAGENT_RPC_REQUEST_EVENT, (raw) => {
			const req = raw as { requestId: string; method: string; params?: Record<string, unknown> };
			const replyCh = `${SUBAGENT_RPC_REPLY_PREFIX}${req.requestId}`;
			if (req.method === "ping") {
				bus.emit(replyCh, { version: 1, requestId: req.requestId, success: true, data: { version: 1 } });
			} else if (req.method === "spawn") {
				capturedSpawns.push(req.params ?? {});
				bus.emit(replyCh, {
					version: 1,
					requestId: req.requestId,
					success: true,
					data: { text: "Spawned", details: { runId: "run-promo-42", asyncDir: "/tmp/async-42" } },
				});
			} else if (req.method === "steer") {
				capturedSteers.push(req.params ?? {});
				bus.emit(replyCh, {
					version: 1,
					requestId: req.requestId,
					success: true,
					data: { text: "Delivered steer" },
				});
			}
		});

		const rpc = new SubagentRpcClient(bus);
		assert.equal(await rpc.isAvailable(500), true);

		const store = new BtwThreadStore({ rootDir: mkdtempSync(join(tmpdir(), "pi-btw-promo-")) });
		try {
			const thread = store.createThread({
				title: "auth-fix",
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-1",
					parentSessionFile: "/tmp/sess-1.jsonl",
					anchorLeafId: "leaf-7",
					forkedAtMs: 1000,
					parentMessageCount: 5,
				},
			});
			store.appendExchange(thread.id, { id: "u1", timestamp: 1100, role: "user", text: "Fix cookie flags" });
			store.appendExchange(thread.id, {
				id: "a1",
				timestamp: 1200,
				role: "assistant",
				text: "Need HttpOnly + SameSite=Lax",
			});

			const res = await promoteBtwToSubagent(rpc, thread, {
				agent: "worker",
				goal: "Implement the cookie hardening and tests",
				worktree: true,
				overlapReason: "main session is actively executing mutating tools",
				preferForkContext: true,
			});

			assert.equal(res.ok, true);
			assert.equal(res.runId, "run-promo-42");
			assert.equal(res.asyncDir, "/tmp/async-42");
			assert.equal(capturedSpawns.length, 1);
			assert.equal(capturedSpawns[0]!.agent, "worker");
			assert.equal(capturedSpawns[0]!.context, "fork");
			assert.equal(capturedSpawns[0]!.worktree, true);
			assert.match(String(capturedSpawns[0]!.task), /Need HttpOnly \+ SameSite=Lax/);

			const steered = await rpc.steer("run-promo-42", "Also add regression test");
			assert.equal(steered.ok, true);
			assert.equal(capturedSteers[0]!.id, "run-promo-42");
		} finally {
			rpc.dispose();
			store.disposeForTests();
		}
	});

	it("generates syntactically valid pi-subagents multi-model debate workflow scripts and runs direct streaming debate", async () => {
		const script = buildMultiModelDebateScript({
			topic: "SQLite vs Postgres for edge cache?",
			contextBrief: "We need <5ms reads and single-node durability.",
			models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"],
			rounds: 2,
		});
		// Ensure valid async JavaScript body for pi-subagents workflow worker
		assert.doesNotThrow(() => new Function("runs", `return (async () => {\n${script}\n})();`));
		assert.match(script, /runs\.all/);
		assert.match(script, /synthesis/);

		// Direct streaming 2-model x 2-round debate + synthesis
		const seenPrompts: Array<{ model: string; prompt: string }> = [];
		const fakeRegistry = {
			streamSimple(model: Model<Api>, context: { messages: Array<{ content: unknown }> }) {
				const userText = String(context.messages[0]?.content ?? "");
				seenPrompts.push({ model: model.id, prompt: userText });
				const replyText =
					model.id === "model-a"
						? `Position from model-a (len=${userText.length})`
						: `Critique from model-b (len=${userText.length})`;
				const msg: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: replyText }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					timestamp: Date.now(),
					usage: {
						input: 500,
						output: 120,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 620,
						cost: { input: 0.005, output: 0.004, cacheRead: 0, cacheWrite: 0, total: 0.009 },
					},
				};
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta", delta: replyText };
						yield { type: "done", message: msg };
					},
				};
			},
		};

		const result = await runDirectMultiModelDebate({
			modelRegistry: fakeRegistry as never,
			models: [
				{ label: "p/model-a", model: { provider: "p", id: "model-a", api: "openai-responses" } as Model<Api> },
				{ label: "p/model-b", model: { provider: "p", id: "model-b", api: "openai-responses" } as Model<Api> },
			],
			topic: "Choose IPC protocol",
			contextBrief: "Low latency local IPC",
			rounds: 2,
		});

		// 2 models * 2 rounds + 1 synthesis = 5 entries
		assert.equal(result.entries.length, 5);
		assert.ok(result.synthesis);
		assert.equal(result.usage.turns, 5);
		assert.equal(result.usage.input, 2_500);
		assert.ok(Math.abs(result.usage.cost - 0.045) < 1e-9);
		// Round 2 prompts must carry peer responses from Round 1
		assert.match(seenPrompts[2]!.prompt, /Critique from model-b/);
		assert.match(seenPrompts[3]!.prompt, /Position from model-a/);
	});

	it("reconciles level-triggered branch-scoped BTW ledger with 3-way attribution, session isolation, cacheWrite parity, and reload recovery", () => {
		const bus = createEventBus();
		const activeSnapshot: BtwLedgerSnapshot = {
			version: 1,
			sessionId: "sess-1",
			threads: [
				{
					threadId: "btw-active-branch",
					title: "auth-audit",
					anchorLeafId: "a1",
					mode: "readonly",
					streaming: true,
					localUsage: { input: 1_000, output: 250, cacheRead: 8_000, cacheWrite: 500, cost: 0.032, turns: 2 },
					lastCacheHitRatio: 0.84,
				},
				{
					threadId: "btw-other-branch",
					title: "abandoned-branch-note",
					anchorLeafId: "abandoned-leaf",
					mode: "readonly",
					streaming: false,
					localUsage: { input: 9_000, output: 1_000, cacheRead: 0, cacheWrite: 0, cost: 0.5, turns: 4 },
				},
			],
		};

		// Respond to pull-on-ready reconciliation requests (simulates /reload or late statusline load)
		bus.on(BTW_LEDGER_REQUEST_EVENT, (raw) => {
			const req = raw as BtwLedgerRequest;
			bus.emit(`${BTW_LEDGER_REPLY_PREFIX}${req.requestId}`, {
				version: 1,
				requestId: req.requestId,
				snapshot: activeSnapshot,
			});
		});

		let changes = 0;
		const tracker = new SubagentTracker(() => {
			changes += 1;
		});
		tracker.setSessionId("sess-1");
		tracker.attach(bus);

		// Pull-on-ready hydrated the ledger immediately without needing a new push turn
		assert.ok(changes >= 1);
		const snap = tracker.getCostSnapshot();
		assert.ok(snap.btwLedger);
		assert.equal(snap.btwLedger.threads.length, 2);

		// Cross-session push event must be ignored (session isolation)
		bus.emit(BTW_LEDGER_CHANGED_EVENT, {
			version: 1,
			sessionId: "sess-other",
			threads: [
				{
					threadId: "btw-foreign",
					anchorLeafId: "a1",
					mode: "readonly",
					streaming: false,
					localUsage: { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0, cost: 9.99, turns: 1 },
				},
			],
		});
		assert.equal(tracker.getCostSnapshot().btwLedger?.sessionId, "sess-1");

		const parentEntries: SessionEntry[] = [
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-12-06T00:00:00Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "main" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					stopReason: "stop",
					timestamp: 100,
					usage: {
						input: 2_000,
						output: 500,
						cacheRead: 10_000,
						cacheWrite: 0,
						totalTokens: 12_500,
						cost: { input: 0.05, output: 0.02, cacheRead: 0.01, cacheWrite: 0, total: 0.08 },
					},
				},
			},
		];

		const base = computeSessionUsage(parentEntries);
		const combined = applySubagentCostOverlay(base, parentEntries, snap, "sess-1");

		// Only `btw-active-branch` (anchored at a1) counts; `btw-other-branch` (abandoned-leaf) is excluded!
		const expectedBtwTokens = totalUsageTokens(activeSnapshot.threads[0]!.localUsage);
		assert.equal(expectedBtwTokens, 9_750); // includes cacheWrite=500!
		assert.ok(Math.abs(combined.cost - 0.112) < 1e-9);
		assert.equal(combined.totalTokens, 12_500 + expectedBtwTokens);
		// Dedicated 3-way BTW attribution; subagent counters stay 0!
		assert.ok(Math.abs((combined.btwCost ?? 0) - 0.032) < 1e-9);
		assert.equal(combined.btwTokens, expectedBtwTokens);
		assert.equal(combined.btwTurns, 2);
		assert.equal(combined.btwStreaming, 1);
		assert.equal(combined.subagentCost, 0);
		assert.equal(combined.subagentRuns, 0);

		// Deletion reconciliation immediately clears BTW spend
		bus.emit(BTW_LEDGER_CHANGED_EVENT, { version: 1, sessionId: "sess-1", threads: [] });
		const afterDelete = applySubagentCostOverlay(base, parentEntries, tracker.getCostSnapshot(), "sess-1");
		assert.ok(Math.abs(afterDelete.cost - 0.08) < 1e-9);
		assert.equal(afterDelete.btwCost, undefined);

		// Verify Selective Reintegration formatting
		const store = new BtwThreadStore({ rootDir: mkdtempSync(join(tmpdir(), "pi-btw-reint-")) });
		try {
			const thread = store.createThread({
				title: "cache-plan",
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-1",
					parentSessionFile: null,
					anchorLeafId: "a1",
					forkedAtMs: 500,
					parentMessageCount: 1,
				},
			});
			store.appendExchange(thread.id, { id: "u1", timestamp: 600, role: "user", text: "Check TTL" });
			store.appendExchange(thread.id, {
				id: "a2",
				timestamp: 700,
				role: "assistant",
				text: "Use 5m short retention on child.",
			});

			const last = formatSelectiveReintegration(thread, "last");
			assert.match(last ?? "", /\[BTW handoff: cache-plan @ a1\]/);
			assert.match(last ?? "", /Use 5m short retention on child\./);

			const summary = formatSelectiveReintegration(thread, "summary");
			assert.match(summary ?? "", /Questions \(1\)/);
		} finally {
			store.disposeForTests();
			tracker.detach();
		}
	});
});
