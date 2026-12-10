import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	fetchMagpieFastCapableModelsHttp,
	fetchMagpieQuotasHttp,
	type MagpieQuotaEntryRaw,
	type MagpieRoutingGroup,
	readMagpieFastPicks,
	readMagpieQuotasFromDisk,
	readMagpieRoutingGroups,
	readRecentMagpieRoute,
	resolveMagpieModelsEndpoint,
	resolveModelFastModeCapability,
	selectMagpieQuota,
} from "../extensions/statusline/quota/magpie.ts";

const SAMPLE_ENTRIES: MagpieQuotaEntryRaw[] = [
	{
		provider: "codex",
		name: "ChatGPT",
		kind: "subscription",
		plan: "prolite",
		windows: [{ name: "7 days", used: 88, remaining: 12, resetsAt: "2026-12-10T07:38:49Z", credits: true }],
		balance: "39322.77 credits",
		readAt: "2026-12-05T18:18:10Z",
		resets: {
			count: 2,
			until: "2026-12-12T22:57:46Z",
			each: [
				{ until: "2026-12-26T06:27:33Z", id: "r2" },
				{ until: "2026-12-12T22:57:46Z", id: "r1" },
			],
		},
		lastServedAt: "2026-12-05T19:41:39Z",
		last: true,
	},
	{
		provider: "opencode-go",
		name: "OpenCode Go",
		kind: "plan",
		windows: [
			{ name: "5 hours", used: 0, remaining: 100 },
			{ name: "7 days", used: 6, remaining: 94, resetsAt: "2026-12-07T00:00:00Z" },
			{ name: "Month", used: 3, remaining: 97, resetsAt: "2027-01-04T03:28:00Z" },
		],
		readAt: "2026-12-05T18:18:09Z",
		lastServedAt: "2026-12-05T18:16:19Z",
	},
	{
		provider: "deepseek",
		name: "DeepSeek",
		kind: "balance",
		windows: [],
		balance: "¥174.96",
		readAt: "2026-12-05T18:18:09Z",
	},
	{
		provider: "agy-cli",
		name: "Antigravity",
		kind: "subscription",
		windows: [
			{
				name: "Gemini · 7 days",
				used: 86,
				remaining: 14,
				resetsAt: "2026-12-10T08:34:02Z",
				pool: "Gemini",
				aside: true,
			},
			{
				name: "Gemini · 5 hours",
				used: 80,
				remaining: 20,
				resetsAt: "2026-12-05T18:29:06Z",
				pool: "Gemini",
				aside: true,
			},
			{
				name: "Claude & GPT · 7 days",
				used: 10,
				remaining: 90,
				resetsAt: "2026-12-10T09:42:37Z",
				pool: "Claude & GPT",
				aside: true,
			},
			{ name: "Claude & GPT · 5 hours", used: 0, remaining: 100, pool: "Claude & GPT", aside: true },
		],
		readAt: "2026-12-05T18:18:13Z",
	},
];

describe("Magpie native quota provider", () => {
	it("matches direct vendor models, compacts credit balance, and preserves reset cards", () => {
		const snap = selectMagpieQuota(SAMPLE_ENTRIES, "codex/gpt-6.2-astra");
		assert.ok(snap);
		assert.equal(snap.source, "magpie");
		assert.equal(snap.providerId, "codex");
		assert.equal(snap.windows.length, 1);
		assert.equal(snap.windows[0]!.label, "7d");
		assert.equal(snap.windows[0]!.remainingPercent, 12);
		assert.equal(snap.windows[0]!.usedPercent, 88);
		assert.equal(snap.windows[0]!.resetsAtMs, Date.parse("2026-12-10T07:38:49Z"));
		assert.equal(snap.balance, "39k");
		assert.equal(snap.resetCards, 2);
		assert.equal(snap.resetCardExpiresAtMs, Date.parse("2026-12-12T22:57:46Z"));
		assert.equal(snap.viaLastServed, undefined);
	});

	it("handles balance-only providers like deepseek", () => {
		const snap = selectMagpieQuota(SAMPLE_ENTRIES, "deepseek/deepseek-v4-pro");
		assert.ok(snap);
		assert.equal(snap.providerId, "deepseek");
		assert.equal(snap.windows.length, 0);
		assert.equal(snap.balance, "¥174.96");
	});

	it("filters multi-pool providers (agy-cli) to the active model's pool", () => {
		const gemini = selectMagpieQuota(SAMPLE_ENTRIES, "agy-cli/gemini-4-carbon");
		assert.ok(gemini);
		assert.deepEqual(
			gemini.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["5h", 20],
				["7d", 14],
			],
		);

		const claude = selectMagpieQuota(SAMPLE_ENTRIES, "agy-cli/claude-opus-5-5");
		assert.ok(claude);
		assert.deepEqual(
			claude.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["5h", 100],
				["7d", 90],
			],
		);
	});

	it("resolves Magpie routing groups dynamically via route attribution, manual pick, nested groups, and attaches peers", () => {
		const groups = new Map<string, MagpieRoutingGroup>([
			[
				"auto-deepseek-flash",
				{
					id: "auto-deepseek-flash",
					name: "DeepSeek Flash",
					routing: "smart",
					members: ["opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-flash"],
				},
			],
			[
				"manual-group",
				{
					id: "manual-group",
					routing: "manual",
					pick: "deepseek/deepseek-flash",
					members: ["opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-flash"],
				},
			],
			[
				"nested-outer",
				{
					id: "nested-outer",
					routing: "order",
					members: ["group/auto-deepseek-flash", "group/nested-outer"],
				},
			],
		]);

		// When route attribution says Magpie actually routed this call to deepseek (2nd member!),
		// deepseek becomes primary and opencode-go is attached as a group peer
		const snapDeepseek = selectMagpieQuota(SAMPLE_ENTRIES, "group/auto-deepseek-flash", {
			groups,
			routeAttribution: { provider: "deepseek", servedModel: "deepseek-flash", matchedBy: "response_id" },
		});
		assert.ok(snapDeepseek);
		assert.equal(snapDeepseek.providerId, "deepseek");
		assert.equal(snapDeepseek.balance, "¥174.96");
		assert.equal(snapDeepseek.viaLastServed, true);
		assert.equal(snapDeepseek.groupPeers?.length, 1);
		assert.equal(snapDeepseek.groupPeers![0]!.providerId, "opencode-go");

		// When no route attribution exists, picks most-recently-served non-exhausted member in group (opencode-go) + peer deepseek
		const snapOpencode = selectMagpieQuota(SAMPLE_ENTRIES, "group/auto-deepseek-flash", {
			groups,
			routeAttribution: null,
		});
		assert.ok(snapOpencode);
		assert.equal(snapOpencode.providerId, "opencode-go");
		assert.equal(snapOpencode.groupPeers?.length, 1);
		assert.equal(snapOpencode.groupPeers![0]!.providerId, "deepseek");

		// Manual pick shows ONLY the picked member (no peers, viaLastServed = false)
		const snapManual = selectMagpieQuota(SAMPLE_ENTRIES, "group/manual-group", {
			groups,
			routeAttribution: null,
		});
		assert.ok(snapManual);
		assert.equal(snapManual.providerId, "deepseek");
		assert.equal(snapManual.groupPeers, undefined);

		// Nested group expands cleanly without infinite loop
		const snapNested = selectMagpieQuota(SAMPLE_ENTRIES, "group/nested-outer", {
			groups,
			routeAttribution: null,
		});
		assert.ok(snapNested);
		assert.equal(snapNested.providerId, "opencode-go");
		assert.equal(snapNested.groupPeers?.[0]?.providerId, "deepseek");

		// When providers.json is absent, name-token matching still resolves deepseek rather than leaking codex
		const snapNoFile = selectMagpieQuota(SAMPLE_ENTRIES, "group/auto-deepseek-flash", {
			groups: new Map(),
			routeAttribution: null,
		});
		assert.ok(snapNoFile);
		assert.equal(snapNoFile.providerId, "deepseek");

		// O(1) usage.jsonl tail reader matches exact response_id first, then latest pi group req
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-groups-"));
		try {
			writeFileSync(
				join(dir, "providers.json"),
				JSON.stringify({
					groups: [
						{
							id: "auto-deepseek-flash",
							name: "DeepSeek Flash",
							routing: "smart",
							members: ["opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-flash"],
						},
					],
				}),
			);
			writeFileSync(
				join(dir, "usage.jsonl"),
				`${[
					JSON.stringify({
						agent: "pi",
						req: "group/auto-deepseek-flash",
						provider: "deepseek",
						response_id: "resp-1",
					}),
					JSON.stringify({
						agent: "other",
						req: "group/auto-deepseek-flash",
						provider: "opencode-go",
						response_id: "resp-2",
					}),
				].join("\n")}\n`,
			);

			const parsed = readMagpieRoutingGroups(dir);
			assert.equal(parsed.get("auto-deepseek-flash")?.routing, "smart");
			assert.equal(readRecentMagpieRoute("group/auto-deepseek-flash", "resp-1", dir)?.provider, "deepseek");
			assert.equal(readRecentMagpieRoute("group/auto-deepseek-flash", "resp-2", dir)?.provider, "opencode-go");
			// Without response_id, prefers agent === "pi" over other agents
			assert.equal(readRecentMagpieRoute("group/auto-deepseek-flash", undefined, dir)?.provider, "deepseek");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads ~/.config/magpie/quotas.json + served.json as a disk fallback", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-magpie-"));
		try {
			writeFileSync(
				join(dir, "quotas.json"),
				JSON.stringify({
					"codex/user@example.com": {
						at: "2026-12-05T18:10:00Z",
						quota: {
							provider: "codex",
							user: "user@example.com",
							windows: [{ name: "7 days", used: 40, resetsAt: "2026-12-10T00:00:00Z" }],
						},
					},
				}),
			);
			writeFileSync(join(dir, "served.json"), JSON.stringify({ "codex@user@example.com": "2026-12-05T18:15:00Z" }));

			const entries = readMagpieQuotasFromDisk(dir);
			assert.equal(entries.length, 1);
			assert.equal(entries[0]!.last, true);
			const snap = selectMagpieQuota(entries, "codex/gpt-6.2-astra");
			assert.ok(snap);
			assert.equal(snap.windows[0]!.remainingPercent, 60);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fetches /v1/magpie/quotas over HTTP without spawning external processes", async () => {
		const server = createServer((req, res) => {
			assert.equal(req.url, "/v1/magpie/quotas");
			assert.equal(req.headers.authorization, "Bearer test-key");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ object: "list", data: SAMPLE_ENTRIES }));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");

		try {
			const entries = await fetchMagpieQuotasHttp(
				`http://127.0.0.1:${addr.port}/v1/magpie/quotas`,
				"test-key",
				AbortSignal.timeout(2_000),
			);
			assert.equal(entries.length, SAMPLE_ENTRIES.length);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("detects Fast Mode capability & active state from Magpie /v1/models, settings.json fastPicks, and direct providers", async () => {
		assert.equal(resolveMagpieModelsEndpoint("http://127.0.0.1:3425/v1", null), "http://127.0.0.1:3425/v1/models");
		assert.equal(
			resolveMagpieModelsEndpoint(undefined, "http://127.0.0.1:3425/v1/magpie/quotas"),
			"http://127.0.0.1:3425/v1/models",
		);

		const dir = mkdtempSync(join(tmpdir(), "pi-sl-fast-"));
		const server = createServer((req, res) => {
			assert.equal(req.url, "/v1/models");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					data: [
						{ id: "codex/gpt-6.2-astra", service_tiers: [{ id: "priority", name: "Fast" }] },
						{ id: "codex/gpt-6-luna", service_tiers: [{ id: "priority", name: "Fast" }] },
						{ id: "grok/grok-4.7" },
						{ id: "group/auto-deepseek-flash", service_tiers: [] },
					],
				}),
			);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");

		try {
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify({
					fastPicks: {
						pi: ["codex/gpt-6.2-astra"],
					},
				}),
			);
			const picks = readMagpieFastPicks(dir, "pi");
			assert.equal(picks.has("codex/gpt-6.2-astra"), true);
			assert.equal(picks.has("codex/gpt-6-luna"), false);

			const capable = await fetchMagpieFastCapableModelsHttp(
				`http://127.0.0.1:${addr.port}/v1/models`,
				"magpie",
				AbortSignal.timeout(2_000),
			);
			assert.equal(capable.has("codex/gpt-6.2-astra"), true);
			assert.equal(capable.has("codex/gpt-6-luna"), true);
			assert.equal(capable.has("grok/grok-4.7"), false);

			// Magpie Codex with fastPicks enabled -> supported & enabled
			assert.deepEqual(
				resolveModelFastModeCapability({ provider: "magpie", id: "codex/gpt-6.2-astra" }, capable, picks),
				{ supported: true, enabled: true, source: "magpie" },
			);
			// Magpie Codex without fastPicks -> supported & disabled
			assert.deepEqual(resolveModelFastModeCapability({ provider: "magpie", id: "codex/gpt-6-luna" }, capable, picks), {
				supported: true,
				enabled: false,
				source: "magpie",
			});
			// Magpie non-Codex model without service_tiers -> unsupported (hidden)
			assert.deepEqual(resolveModelFastModeCapability({ provider: "magpie", id: "grok/grok-4.7" }, capable, picks), {
				supported: false,
				enabled: false,
				source: "magpie",
			});
			assert.deepEqual(
				resolveModelFastModeCapability({ provider: "magpie", id: "group/auto-deepseek-flash" }, capable, picks),
				{ supported: false, enabled: false, source: "magpie" },
			);
			// Direct openai-codex provider -> supported
			assert.deepEqual(
				resolveModelFastModeCapability(
					{ provider: "openai-codex", id: "gpt-6.2-astra", api: "openai-codex-responses" },
					undefined,
					new Set(),
				),
				{ supported: true, enabled: false, source: "default" },
			);
			// Direct openai Responses API -> supported
			assert.deepEqual(
				resolveModelFastModeCapability(
					{ provider: "openai", id: "gpt-6.2-sol", api: "openai-responses" },
					undefined,
					new Set(),
				),
				{ supported: true, enabled: false, source: "default" },
			);
			// Direct anthropic provider -> unsupported (hidden)
			assert.deepEqual(
				resolveModelFastModeCapability(
					{ provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" },
					undefined,
					new Set(),
				),
				{ supported: false, enabled: false, source: "default" },
			);
			// Explicit samplingParams.service_tier = "priority" -> supported & enabled
			assert.deepEqual(
				resolveModelFastModeCapability(
					{
						provider: "openai",
						id: "gpt-6.2-astra",
						api: "openai-responses",
						samplingParams: { service_tier: "priority" },
					},
					undefined,
					new Set(),
				),
				{ supported: true, enabled: true, source: "model" },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			await new Promise<void>((r) => server.close(() => r()));
		}
	});
});
