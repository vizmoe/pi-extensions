import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { balanceTone } from "../extensions/statusline/icons.ts";
import {
	fetchBuiltinProviderQuotaDetailed,
	parseAnthropicQuota,
	parseBasetenUsage,
	parseCodexQuota,
	parseDeepSeekBalance,
	parseGitHubCopilotQuota,
	parseKimiCodingQuota,
	parseMiniMaxQuota,
	parseMistralQuota,
	parseMoonshotBalance,
	parseOpenCodeGoQuota,
	parseOpenRouterKey,
	parseVercelGatewayCredits,
	parseXaiBilling,
	parseZaiQuota,
	resolveCopilotUserEndpoint,
	resolveOpenRouterKeyEndpoint,
} from "../extensions/statusline/quota/builtin.ts";
import {
	BUILTIN_PROVIDER_CAPABILITIES,
	resolveProviderModeCapability,
	supportsActiveBuiltinQuota,
} from "../extensions/statusline/quota/capabilities.ts";
import {
	parseHumanDurationMs,
	parsePassiveResponseQuota,
	parseResetHeaderMs,
	reconcileQuotaSnapshots,
} from "../extensions/statusline/quota/passive.ts";

const NOW = 1_796_493_600_000;

describe("Pi 1.9.0 built-in provider Capability Matrix", () => {
	it("covers every built-in provider in @earendil-works/pi-ai 1.9.0 plus google-ai-ultra and llama.cpp with zero stale entries", () => {
		const expectedIds = new Set([...builtinProviders().map((p) => p.id), "google-ai-ultra", "llama.cpp"]);
		const registeredIds = new Set(Object.keys(BUILTIN_PROVIDER_CAPABILITIES));

		const missing = [...expectedIds].filter((id) => !registeredIds.has(id));
		const extra = [...registeredIds].filter((id) => !expectedIds.has(id));

		assert.deepEqual(missing, [], `Missing built-in providers in Capability Matrix: ${missing.join(", ")}`);
		assert.deepEqual(extra, [], `Non-builtin providers must not remain in Capability Matrix: ${extra.join(", ")}`);
		assert.equal("command-code" in BUILTIN_PROVIDER_CAPABILITIES, false);

		// Auth-mode differentiation for dual-mode providers
		assert.equal(resolveProviderModeCapability("anthropic", "oauth").acquisition, "hybrid");
		assert.equal(resolveProviderModeCapability("anthropic", "api_key").acquisition, "passive_headers");
		assert.equal(resolveProviderModeCapability("xai", "oauth").acquisition, "hybrid");
		assert.equal(resolveProviderModeCapability("xai", "api_key").acquisition, "passive_headers");
		assert.equal(resolveProviderModeCapability("google-ai-ultra", "oauth").acquisition, "passive_error");
		assert.equal(resolveProviderModeCapability("amazon-bedrock", "ambient").acquisition, "unsupported");
		assert.equal(resolveProviderModeCapability("llama.cpp", "api_key").acquisition, "unsupported");

		// allowPrivateEndpoints=false disables private undocumented active endpoints while keeping public APIs active
		assert.equal(supportsActiveBuiltinQuota("openai-codex", "oauth", true), true);
		assert.equal(supportsActiveBuiltinQuota("openai-codex", "oauth", false), false);
		assert.equal(supportsActiveBuiltinQuota("anthropic", "oauth", false), false);
		assert.equal(supportsActiveBuiltinQuota("deepseek", "api_key", false), true);
		assert.equal(supportsActiveBuiltinQuota("openrouter", "api_key", false), true);
	});
});

describe("Pi 1.9.0 built-in provider ACL active parsers", () => {
	it("parses openai-codex primary/secondary windows, structured credits, and reset cards", () => {
		const snap = parseCodexQuota(
			{
				plan_type: "plus",
				rate_limit: {
					primary_window: { used_percent: 32, limit_window_seconds: 18_000, reset_at: 1_796_500_000 },
					secondary_window: { used_percent: 78, limit_window_seconds: 604_800, reset_at: 1_796_900_000 },
				},
				credits: { balance: 1500 },
				rate_limit_reset_credits: {
					available_count: 2,
					credits: [
						{ id: "c2", expires_at: "2026-12-26T00:00:00Z" },
						{ id: "c1", expires_at: "2026-12-12T12:00:00Z" },
					],
				},
			},
			NOW,
		);
		assert.ok(snap);
		assert.equal(snap.providerLabel, "codex");
		assert.equal(snap.kind, "hybrid");
		assert.equal(snap.acquisition, "active_poll");
		assert.equal(snap.stability, "private_undocumented");
		assert.deepEqual(
			snap.windows.map((w) => [w.label, w.remainingPercent, w.discipline]),
			[
				["5h", 68, "rolling"],
				["7d", 22, "rolling"],
			],
		);
		assert.equal(snap.windows[0]!.resetsAtMs, 1_796_500_000_000);
		assert.equal(snap.balance, "1.5k");
		assert.deepEqual(snap.balanceAmount, { amount: 1500, currency: "CREDITS", kind: "balance" });
		assert.equal(snap.resetCards, 2);
		assert.equal(snap.resetCardExpiresAtMs, Date.parse("2026-12-12T12:00:00Z"));
	});

	it("parses anthropic OAuth five_hour/seven_day windows and structured extra_usage spend cap", () => {
		const snap = parseAnthropicQuota(
			{
				five_hour: { utilization: 45, resets_at: "2026-12-05T22:00:00Z" },
				seven_day: { utilization: 20, resets_at: "2026-12-10T00:00:00Z" },
				extra_usage: { is_enabled: true, currency: "USD", decimal_places: 2, used_credits: 450, monthly_limit: 5000 },
			},
			NOW,
		);
		assert.ok(snap);
		assert.equal(snap.windows.length, 2);
		assert.equal(snap.windows[0]!.remainingPercent, 55);
		assert.equal(snap.windows[1]!.remainingPercent, 80);
		assert.equal(snap.balance, "$4.50/$50.00");
		assert.deepEqual(snap.balanceAmount, { amount: 4.5, limit: 50, currency: "USD", kind: "spend" });
		// Structured extra_usage evaluates remaining headroom (91% remaining -> success, not amber)
		assert.equal(balanceTone(snap.balanceAmount), "success");
		assert.equal(balanceTone({ amount: 46, limit: 50, currency: "USD", kind: "spend" }), "error");
	});

	it("parses github-copilot, opencode-go, kimi-coding, zai, minimax, deepseek, openrouter, moonshot, xai, vercel, mistral, baseten", () => {
		const copilot = parseGitHubCopilotQuota(
			{
				copilot_plan: "pro",
				quota_reset_date_utc: "2027-01-01T00:00:00Z",
				quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 180 } },
			},
			NOW,
		);
		assert.equal(copilot?.windows[0]?.remainingPercent, 60);
		assert.equal(copilot?.windows[0]?.discipline, "fixed");

		const oc = parseOpenCodeGoQuota(
			{ usage: { rolling: { percent: 15, resetsAt: 1_796_510_000 }, weekly: { percent: 40 } } },
			NOW,
		);
		assert.deepEqual(
			oc?.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["5h", 85],
				["7d", 60],
			],
		);

		const kimi = parseKimiCodingQuota(
			{
				limits: [
					{
						window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
						detail: { limit: "100", remaining: "75", resetTime: "2026-12-05T21:00:00Z" },
					},
				],
			},
			NOW,
		);
		assert.equal(kimi?.windows[0]?.label, "5h");
		assert.equal(kimi?.windows[0]?.remainingPercent, 75);

		const zai = parseZaiQuota(
			"zai",
			{
				data: {
					level: "pro",
					limits: [
						{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: 1_796_510_000_000 },
						{ type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 50, nextResetTime: 1_796_900_000_000 },
					],
				},
			},
			NOW,
		);
		assert.deepEqual(
			zai?.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["5h", 75],
				["7d", 50],
			],
		);

		const mmPlan = parseMiniMaxQuota(
			"minimax",
			"token-plan",
			{ model_remains: [{ current_interval_remaining_percent: 82, end_time: 1_796_510_000_000 }] },
			NOW,
		);
		assert.equal(mmPlan?.windows[0]?.remainingPercent, 82);

		const mmBal = parseMiniMaxQuota("minimax-cn", "account-balance", { available_amount: 42.5 }, NOW);
		assert.equal(mmBal?.balance, "¥42.50");
		assert.equal(mmBal?.providerLabel, "mm-cn");
		assert.equal(balanceTone(mmBal?.balanceAmount), "amber");

		const ds = parseDeepSeekBalance(
			{ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "174.96" }] },
			NOW,
		);
		assert.equal(ds?.balance, "¥174.96");
		assert.equal(ds?.kind, "prepaid_balance");

		const or = parseOpenRouterKey({ data: { limit: 20, limit_remaining: 11.55, limit_reset: "monthly" } }, NOW);
		assert.equal(or?.balance, "$11.55");
		assert.equal(or?.windows[0]?.label, "1M");
		assert.equal(or?.windows[0]?.discipline, "fixed");

		// Spend accrual without cap (OpenRouter daily spend & Baseten 30d) must stay neutral text tone
		const orSpend = parseOpenRouterKey({ data: { usage_daily: 0.42 } }, NOW);
		assert.equal(orSpend?.kind, "spend_accrual");
		assert.equal(orSpend?.balance, "$0.42/d");
		assert.equal(balanceTone(orSpend?.balanceAmount), "text");

		const baseten = parseBasetenUsage({ credits_used: 45 }, NOW);
		assert.equal(baseten?.kind, "spend_accrual");
		assert.equal(baseten?.balance, "45/30d");
		assert.equal(balanceTone(baseten?.balanceAmount), "text");

		const moon = parseMoonshotBalance("moonshotai", { code: 0, status: true, data: { available_balance: 9.25 } }, NOW);
		assert.equal(moon?.balance, "$9.25");

		const xai = parseXaiBilling(
			{ config: { creditUsagePercent: 30, billingPeriodEnd: "2027-01-01T00:00:00Z" } },
			"SuperGrok",
			NOW,
		);
		assert.equal(xai?.windows[0]?.remainingPercent, 70);

		const vercel = parseVercelGatewayCredits({ balance: 14.2 }, NOW);
		assert.equal(vercel?.balance, "$14.20");
		assert.equal(vercel?.kind, "prepaid_balance");

		const mistral = parseMistralQuota(
			{ current_period_end: "2027-01-01T00:00:00Z" },
			{ monthly_limit: 50, current_usage: 12 },
			NOW,
		);
		assert.equal(mistral?.windows[0]?.remainingPercent, 76);
		assert.equal(mistral?.balance, "$38.00");
	});

	it("resolves GitHub Copilot Enterprise and regional OpenRouter endpoints safely", () => {
		assert.equal(
			resolveCopilotUserEndpoint("https://api.individual.githubcopilot.com"),
			"https://api.github.com/copilot_internal/user",
		);
		assert.equal(
			resolveCopilotUserEndpoint("https://copilot.acme.ghe.com"),
			"https://api.copilot.acme.ghe.com/copilot_internal/user",
		);
		assert.equal(
			resolveOpenRouterKeyEndpoint("https://us.openrouter.ai/api/v1"),
			"https://us.openrouter.ai/api/v1/key",
		);
		assert.equal(resolveOpenRouterKeyEndpoint("https://custom-proxy.internal/v1"), "https://openrouter.ai/api/v1/key");
	});

	it("classifies HTTP 200 schema drift, HTTP 403/404/429 errors, and allowPrivateEndpoints policy in fetchBuiltinProviderQuotaDetailed", async () => {
		const origFetch = globalThis.fetch;
		const model = {
			provider: "deepseek",
			id: "deepseek-chat",
			baseUrl: "https://api.deepseek.com",
		} as unknown as Model<Api>;
		const registry = {
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				apiKey: "sk-test-1234",
				headers: {},
				baseUrl: model.baseUrl,
			}),
		} as unknown as ModelRegistry;

		try {
			// HTTP 200 with unrecognized schema -> schema_drift
			globalThis.fetch = (async () =>
				new Response(JSON.stringify({ unexpected_v2_field: true }), { status: 200 })) as typeof fetch;
			const drift = await fetchBuiltinProviderQuotaDetailed(registry, model, AbortSignal.timeout(2_000), {
				nowMs: NOW,
			});
			assert.equal(drift.status, "schema_drift");

			// HTTP 429 with Retry-After -> rate_limited + retryAfterMs
			globalThis.fetch = (async () =>
				new Response("slow down", { status: 429, headers: { "retry-after": "120" } })) as typeof fetch;
			const rl = await fetchBuiltinProviderQuotaDetailed(registry, model, AbortSignal.timeout(2_000), { nowMs: NOW });
			assert.equal(rl.status, "error");
			if (rl.status === "error") {
				assert.equal(rl.kind, "rate_limited");
				assert.equal(rl.retryAfterMs, 120_000);
			}

			// HTTP 403 -> forbidden
			globalThis.fetch = (async () => new Response("denied", { status: 403 })) as typeof fetch;
			const forb = await fetchBuiltinProviderQuotaDetailed(registry, model, AbortSignal.timeout(2_000), { nowMs: NOW });
			assert.equal(forb.status, "error");
			if (forb.status === "error") assert.equal(forb.kind, "forbidden");

			// Private endpoint skipped when allowPrivateEndpoints=false
			const codexModel = {
				provider: "openai-codex",
				id: "gpt-6.2-sol",
				baseUrl: "https://chatgpt.com/backend-api",
			} as unknown as Model<Api>;
			const oauthReg = {
				isUsingOAuth: () => true,
				getApiKeyAndHeaders: async () => ({
					ok: true as const,
					apiKey: "oauth-tok",
					headers: {},
					baseUrl: codexModel.baseUrl,
				}),
			} as unknown as ModelRegistry;
			let called = false;
			globalThis.fetch = (async () => {
				called = true;
				return new Response("{}", { status: 200 });
			}) as typeof fetch;
			const skipped = await fetchBuiltinProviderQuotaDetailed(oauthReg, codexModel, AbortSignal.timeout(2_000), {
				nowMs: NOW,
				allowPrivateEndpoints: false,
			});
			assert.equal(skipped.status, "unsupported");
			assert.equal(called, false);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("parallelizes mistral subscription and optional budget fetches via Promise.all", async () => {
		const origFetch = globalThis.fetch;
		const mistralModel = {
			provider: "mistral",
			id: "mistral-large-latest",
			baseUrl: "https://api.mistral.ai/v1",
		} as unknown as Model<Api>;
		const mistralReg = {
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				apiKey: "mistral-test-key",
				headers: {},
				baseUrl: mistralModel.baseUrl,
			}),
		} as unknown as ModelRegistry;

		try {
			// Verify both requests are dispatched concurrently BEFORE either resolves
			const seenUrls: string[] = [];
			const pendingResolvers: Array<(res: Response) => void> = [];
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = String(input);
				seenUrls.push(url);
				return await new Promise<Response>((resolve) => {
					pendingResolvers.push(resolve);
					if (pendingResolvers.length === 2) {
						pendingResolvers[0]!(
							new Response(JSON.stringify({ current_period_end: "2027-01-01T00:00:00Z" }), { status: 200 }),
						);
						pendingResolvers[1]!(
							new Response(JSON.stringify({ monthly_limit: 50, current_usage: 10 }), { status: 200 }),
						);
					}
				});
			}) as typeof fetch;

			const outcome = await fetchBuiltinProviderQuotaDetailed(mistralReg, mistralModel, AbortSignal.timeout(2_000), {
				nowMs: NOW,
			});
			assert.equal(seenUrls.length, 2, "Both mistral endpoints must be started concurrently");
			assert.equal(outcome.status, "ok");
			if (outcome.status === "ok") {
				assert.equal(outcome.snapshot.windows[0]?.remainingPercent, 80);
				assert.equal(outcome.snapshot.balance, "$40.00");
			}

			// Optional budget failure (404) is absorbed cleanly without unhandled rejection
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = String(input);
				if (url.endsWith("/budget")) return new Response("not found", { status: 404 });
				return new Response(JSON.stringify({ current_period_end: "2027-01-01T00:00:00Z" }), { status: 200 });
			}) as typeof fetch;
			const noBudget = await fetchBuiltinProviderQuotaDetailed(mistralReg, mistralModel, AbortSignal.timeout(2_000), {
				nowMs: NOW,
			});
			assert.equal(noBudget.status, "schema_drift");
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});

describe("Passive in-band telemetry parser & Active/Passive reconciliation", () => {
	it("parses human durations and heterogeneous reset headers accurately", () => {
		assert.equal(parseHumanDurationMs("1d2h3m4s"), 93_784_000);
		assert.equal(parseHumanDurationMs("6m0s"), 360_000);
		assert.equal(parseHumanDurationMs("250ms"), 250);
		assert.equal(parseHumanDurationMs("12d 4h"), (12 * 24 + 4) * 3_600_000);
		assert.equal(parseResetHeaderMs("45", NOW), NOW + 45_000);
		assert.equal(parseResetHeaderMs("1796500000", NOW), 1_796_500_000_000);
		assert.equal(parseResetHeaderMs("2026-12-10T12:00:00Z", NOW), Date.parse("2026-12-10T12:00:00Z"));
	});

	it("extracts x-codex-*, anthropic-ratelimit-* (unified & API key), IETF RateLimit/RateLimit-Policy, Groq, Cerebras, and Mistral headers", () => {
		const codex = parsePassiveResponseQuota({
			providerId: "openai",
			authMode: "oauth",
			status: 200,
			headers: {
				"x-codex-primary-used-percent": "24",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-after-seconds": "7200",
				"x-codex-credits-balance": "2400",
			},
			nowMs: NOW,
		});
		assert.equal(codex?.snapshot.kind, "window_allowance");
		assert.equal(codex?.snapshot.windows[0]?.label, "5h");
		assert.equal(codex?.snapshot.windows[0]?.remainingPercent, 76);
		assert.equal(codex?.snapshot.balance, "2.4k");

		const anthOAuth = parsePassiveResponseQuota({
			providerId: "anthropic",
			authMode: "oauth",
			status: 200,
			headers: {
				"anthropic-ratelimit-unified-5h-utilization": "0.38",
				"anthropic-ratelimit-unified-5h-reset": "1796505000",
				"anthropic-ratelimit-unified-7d-utilization": "0.12",
			},
			nowMs: NOW,
		});
		assert.equal(anthOAuth?.snapshot.kind, "window_allowance");
		assert.equal(anthOAuth?.snapshot.windows[0]?.remainingPercent, 62);
		assert.equal(anthOAuth?.snapshot.windows[1]?.remainingPercent, 88);

		const anthKey = parsePassiveResponseQuota({
			providerId: "anthropic",
			authMode: "api_key",
			status: 200,
			headers: {
				"anthropic-ratelimit-requests-limit": "1000",
				"anthropic-ratelimit-requests-remaining": "900",
				"anthropic-ratelimit-tokens-limit": "80000",
				"anthropic-ratelimit-tokens-remaining": "20000",
				"anthropic-ratelimit-tokens-reset": "2026-12-05T18:01:00Z",
			},
			nowMs: NOW,
		});
		assert.equal(anthKey?.snapshot.kind, "rate_limit");
		assert.equal(anthKey?.snapshot.windows[0]?.label, "tok");
		assert.equal(anthKey?.snapshot.windows[0]?.remainingPercent, 25);
		assert.equal(anthKey?.snapshot.windows[0]?.discipline, "token_bucket");

		const ietf = parsePassiveResponseQuota({
			providerId: "radius",
			status: 200,
			headers: {
				"RateLimit-Policy": '"burst";q=60;w=60;qu="requests";pk=:b3JnLTE=:, "daily";q=10000;w=86400;qu="tokens"',
				RateLimit: '"burst";r=48;t=20, "daily";r=2500;t=43200',
			},
			nowMs: NOW,
		});
		assert.equal(ietf?.serverPartitionHint, "b3JnLTE=");
		assert.equal(ietf?.snapshot.windows[0]?.label, "1d");
		assert.equal(ietf?.snapshot.windows[0]?.remainingPercent, 25);
		assert.equal(ietf?.snapshot.windows[0]?.discipline, "fixed");

		const groq = parsePassiveResponseQuota({
			providerId: "groq",
			status: 200,
			headers: {
				"x-ratelimit-limit-requests": "14400",
				"x-ratelimit-remaining-requests": "7200",
				"x-ratelimit-reset-requests": "6h0m0s",
				"x-ratelimit-limit-tokens": "18000",
				"x-ratelimit-remaining-tokens": "9000",
				"x-ratelimit-reset-tokens": "15s",
			},
			nowMs: NOW,
		});
		assert.equal(
			groq?.snapshot.windows.some((w) => w.label === "1d" && w.remainingPercent === 50),
			true,
		);

		const cerebras = parsePassiveResponseQuota({
			providerId: "cerebras",
			status: 200,
			headers: {
				"x-ratelimit-limit-requests-day": "14400",
				"x-ratelimit-remaining-requests-day": "10800",
				"x-ratelimit-reset-requests-day": "36000",
				"x-ratelimit-limit-tokens-minute": "60000",
				"x-ratelimit-remaining-tokens-minute": "30000",
				"x-ratelimit-reset-tokens-minute": "20",
			},
			nowMs: NOW,
		});
		assert.deepEqual(
			cerebras?.snapshot.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["tok", 50],
				["1d", 75],
			],
		);
	});

	it("captures google-ai-ultra 429 monthly exhaustion and anthropic spend-cap 429 while ignoring short per-minute 429s", () => {
		// Short 30s per-minute 429 on google-ai-ultra must NOT claim monthly allowance exhausted
		const short429 = parsePassiveResponseQuota({
			providerId: "google-ai-ultra",
			authMode: "oauth",
			status: 429,
			headers: { "retry-after": "30" },
			nowMs: NOW,
		});
		assert.equal(short429, undefined);

		// Long retry-after >= 300s -> monthly allowance exhausted with countdown
		const long429 = parsePassiveResponseQuota({
			providerId: "google-ai-ultra",
			authMode: "oauth",
			status: 429,
			headers: { "retry-after": "86400" },
			nowMs: NOW,
		});
		assert.equal(long429?.snapshot.exhausted, true);
		assert.equal(long429?.snapshot.providerLabel, "gemini-u");
		assert.equal(long429?.snapshot.windows[0]?.label, "1M");
		assert.equal(long429?.snapshot.windows[0]?.remainingPercent, 0);
		assert.equal(long429?.snapshot.windows[0]?.resetsAtMs, NOW + 86_400_000);

		// Error text fallback when Pi surfaces formatted Google AI Ultra message
		const textErr = parsePassiveResponseQuota({
			providerId: "google-ai-ultra",
			authMode: "oauth",
			errorMessage:
				"429 Monthly Google AI Ultra allowance reached (resets in 12d 4h). Use a Gemini API key until then.",
			nowMs: NOW,
		});
		assert.equal(textErr?.snapshot.exhausted, true);
		assert.equal(textErr?.snapshot.windows[0]?.resetsAtMs, NOW + (12 * 24 + 4) * 3_600_000);

		// Anthropic spend-cap 429 without retry-after
		const spendCap = parsePassiveResponseQuota({
			providerId: "anthropic",
			authMode: "api_key",
			status: 429,
			errorMessage: "You have reached your monthly spend cap.",
			nowMs: NOW,
		});
		assert.equal(spendCap?.snapshot.exhausted, true);
		assert.equal(spendCap?.snapshot.resetNote, "cap");
		assert.equal(spendCap?.snapshot.windows[0]?.remainingPercent, 0);
	});

	it("reconciles active and passive snapshots by explicit precedence", () => {
		const activeSnap = parseAnthropicQuota(
			{
				five_hour: { utilization: 30, resets_at: "2026-12-05T22:00:00Z" },
				extra_usage: { is_enabled: true, currency: "USD", decimal_places: 2, used_credits: 500, monthly_limit: 5000 },
			},
			NOW,
		)!;
		const passiveRateLimit = parsePassiveResponseQuota({
			providerId: "anthropic",
			status: 200,
			headers: { "anthropic-ratelimit-tokens-limit": "80000", "anthropic-ratelimit-tokens-remaining": "70000" },
			nowMs: NOW + 5_000,
		})!.snapshot;

		// When active polling is healthy, short-horizon rate_limit headers do NOT clobber active allowance
		assert.equal(reconcileQuotaSnapshots(activeSnap, passiveRateLimit, { activeUnavailable: false }), activeSnap);
		// When active endpoint tripped open (activeUnavailable=true), passive rate_limit takes over
		assert.equal(reconcileQuotaSnapshots(activeSnap, passiveRateLimit, { activeUnavailable: true }), passiveRateLimit);

		// Rich passive unified allowance refreshes windows while preserving active extra_usage balance
		const passiveUnified = parsePassiveResponseQuota({
			providerId: "anthropic",
			status: 200,
			headers: { "anthropic-ratelimit-unified-5h-utilization": "0.60" },
			nowMs: NOW + 10_000,
		})!.snapshot;
		const merged = reconcileQuotaSnapshots(activeSnap, passiveUnified);
		assert.equal(merged.windows[0]?.remainingPercent, 40);
		assert.equal(merged.balance, "$5.00/$50.00");

		// Confirmed 429 exhaustion immediately overrides stale active snapshot
		const exhaustion = parsePassiveResponseQuota({
			providerId: "anthropic",
			status: 429,
			errorMessage: "Monthly spend cap exceeded",
			nowMs: NOW + 15_000,
		})!.snapshot;
		const exhausted = reconcileQuotaSnapshots(activeSnap, exhaustion);
		assert.equal(exhausted.exhausted, true);
		assert.equal(exhausted.windows[0]?.remainingPercent, 0);
		assert.equal(exhausted.balance, "$5.00/$50.00");
	});
});
