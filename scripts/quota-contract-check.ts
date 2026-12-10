#!/usr/bin/env node
/**
 * Quota Adapter Contract Test Probe.
 *
 * Usage:
 *   node scripts/quota-contract-check.ts --fixtures   # Offline golden contract verification (CI-safe)
 *   node scripts/quota-contract-check.ts --live       # Opt-in live probe against locally configured Pi credentials (redacted)
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getPiAgentDir } from "../extensions/statusline/config.ts";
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
} from "../extensions/statusline/quota/builtin.ts";
import { BUILTIN_PROVIDER_CAPABILITIES } from "../extensions/statusline/quota/capabilities.ts";
import { parsePassiveResponseQuota } from "../extensions/statusline/quota/passive.ts";
import type { QuotaSnapshot } from "../extensions/statusline/types.ts";

const NOW = 1_796_493_600_000;

interface ContractCase {
	name: string;
	run: () => QuotaSnapshot | undefined;
	expectProvider: string;
	expectKind: string;
}

const GOLDEN_FIXTURES: readonly ContractCase[] = [
	{
		name: "active:openai-codex",
		expectProvider: "openai-codex",
		expectKind: "hybrid",
		run: () =>
			parseCodexQuota(
				{
					plan_type: "plus",
					rate_limit: {
						primary_window: { used_percent: 25, limit_window_seconds: 18_000, reset_at: 1_796_500_000 },
						secondary_window: { used_percent: 60, limit_window_seconds: 604_800, reset_at: 1_796_900_000 },
					},
					credits: { balance: 1200 },
				},
				NOW,
			),
	},
	{
		name: "active:anthropic-oauth",
		expectProvider: "anthropic",
		expectKind: "hybrid",
		run: () =>
			parseAnthropicQuota(
				{
					five_hour: { utilization: 35, resets_at: "2026-12-10T12:00:00Z" },
					seven_day: { utilization: 50, resets_at: "2026-12-15T00:00:00Z" },
					extra_usage: { is_enabled: true, currency: "USD", decimal_places: 2, used_credits: 500, monthly_limit: 5000 },
				},
				NOW,
			),
	},
	{
		name: "active:github-copilot",
		expectProvider: "github-copilot",
		expectKind: "window_allowance",
		run: () =>
			parseGitHubCopilotQuota(
				{
					copilot_plan: "pro",
					quota_reset_date_utc: "2027-01-01T00:00:00Z",
					quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 210 } },
				},
				NOW,
			),
	},
	{
		name: "active:opencode-go",
		expectProvider: "opencode-go",
		expectKind: "window_allowance",
		run: () => parseOpenCodeGoQuota({ usage: { rolling: { percent: 10 }, weekly: { percent: 40 } } }, NOW),
	},
	{
		name: "active:kimi-coding",
		expectProvider: "kimi-coding",
		expectKind: "window_allowance",
		run: () =>
			parseKimiCodingQuota(
				{ limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 100, remaining: 80 } }] },
				NOW,
			),
	},
	{
		name: "active:zai",
		expectProvider: "zai",
		expectKind: "window_allowance",
		run: () => parseZaiQuota("zai", { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 20 }] } }, NOW),
	},
	{
		name: "active:minimax-plan",
		expectProvider: "minimax",
		expectKind: "window_allowance",
		run: () =>
			parseMiniMaxQuota("minimax", "token-plan", { model_remains: [{ current_interval_remaining_percent: 70 }] }, NOW),
	},
	{
		name: "active:minimax-cn-balance",
		expectProvider: "minimax-cn",
		expectKind: "prepaid_balance",
		run: () => parseMiniMaxQuota("minimax-cn", "account-balance", { available_amount: 88.5 }, NOW),
	},
	{
		name: "active:deepseek",
		expectProvider: "deepseek",
		expectKind: "prepaid_balance",
		run: () => parseDeepSeekBalance({ balance_infos: [{ currency: "CNY", total_balance: "120.00" }] }, NOW),
	},
	{
		name: "active:openrouter",
		expectProvider: "openrouter",
		expectKind: "hybrid",
		run: () => parseOpenRouterKey({ data: { limit: 50, limit_remaining: 32.5, limit_reset: "monthly" } }, NOW),
	},
	{
		name: "active:moonshotai",
		expectProvider: "moonshotai",
		expectKind: "prepaid_balance",
		run: () => parseMoonshotBalance("moonshotai", { data: { available_balance: 18.2 } }, NOW),
	},
	{
		name: "active:xai-oauth",
		expectProvider: "xai",
		expectKind: "hybrid",
		run: () =>
			parseXaiBilling(
				{ config: { creditUsagePercent: 22, prepaidBalance: 2500, billingPeriodEnd: "2027-01-01T00:00:00Z" } },
				"SuperGrok",
				NOW,
			),
	},
	{
		name: "active:vercel-ai-gateway",
		expectProvider: "vercel-ai-gateway",
		expectKind: "prepaid_balance",
		run: () => parseVercelGatewayCredits({ balance: 42.1 }, NOW),
	},
	{
		name: "active:mistral",
		expectProvider: "mistral",
		expectKind: "hybrid",
		run: () => parseMistralQuota({ current_period_end: "2027-01-01T00:00:00Z" }, { monthly_limit: 100, current_usage: 15 }, NOW),
	},
	{
		name: "active:baseten",
		expectProvider: "baseten",
		expectKind: "spend_accrual",
		run: () => parseBasetenUsage({ credits_used: 1450 }, NOW),
	},
	{
		name: "passive:anthropic-api-headers",
		expectProvider: "anthropic",
		expectKind: "rate_limit",
		run: () =>
			parsePassiveResponseQuota({
				providerId: "anthropic",
				authMode: "api_key",
				status: 200,
				headers: {
					"anthropic-ratelimit-tokens-limit": "80000",
					"anthropic-ratelimit-tokens-remaining": "60000",
					"anthropic-ratelimit-tokens-reset": "2026-12-10T12:01:00Z",
				},
				nowMs: NOW,
			})?.snapshot,
	},
	{
		name: "passive:ietf-ratelimit-sf",
		expectProvider: "radius",
		expectKind: "rate_limit",
		run: () =>
			parsePassiveResponseQuota({
				providerId: "radius",
				status: 200,
				headers: {
					"RateLimit-Policy": '"burst";q=100;w=60;qu="requests";pk=:dGVuYW50MQ==:',
					RateLimit: '"burst";r=75;t=22',
				},
				nowMs: NOW,
			})?.snapshot,
	},
	{
		name: "passive:groq-x-ratelimit",
		expectProvider: "groq",
		expectKind: "window_allowance",
		run: () =>
			parsePassiveResponseQuota({
				providerId: "groq",
				status: 200,
				headers: {
					"x-ratelimit-limit-requests": "14400",
					"x-ratelimit-remaining-requests": "12000",
					"x-ratelimit-reset-requests": "6h12m0s",
					"x-ratelimit-limit-tokens": "18000",
					"x-ratelimit-remaining-tokens": "15000",
					"x-ratelimit-reset-tokens": "12s",
				},
				nowMs: NOW,
			})?.snapshot,
	},
	{
		name: "passive:google-ai-ultra-429",
		expectProvider: "google-ai-ultra",
		expectKind: "window_allowance",
		run: () =>
			parsePassiveResponseQuota({
				providerId: "google-ai-ultra",
				authMode: "oauth",
				status: 429,
				headers: { "retry-after": "86400" },
				nowMs: NOW,
			})?.snapshot,
	},
];

function runFixtures(): number {
	let failures = 0;

	// 1. Exhaustive Pi 1.9.0 built-in provider registry parity check
	const expectedBuiltinIds = new Set([...builtinProviders().map((p) => p.id), "google-ai-ultra", "llama.cpp"]);
	for (const id of expectedBuiltinIds) {
		if (!(id in BUILTIN_PROVIDER_CAPABILITIES)) {
			console.error(`FAIL capability-matrix: missing built-in provider '${id}'`);
			failures += 1;
		}
	}
	for (const id of Object.keys(BUILTIN_PROVIDER_CAPABILITIES)) {
		if (!expectedBuiltinIds.has(id)) {
			console.error(`FAIL capability-matrix: non-builtin provider '${id}' registered`);
			failures += 1;
		}
	}

	// 2. Golden payload contract checks
	for (const c of GOLDEN_FIXTURES) {
		const snap = c.run();
		if (!snap || snap.providerId !== c.expectProvider || snap.kind !== c.expectKind) {
			console.error(`FAIL ${c.name}: got ${JSON.stringify(snap)}`);
			failures += 1;
		} else {
			console.log(`PASS ${c.name} -> ${snap.providerLabel} (${snap.kind}, ${snap.windows.length}w${snap.balance ? `, ${snap.balance}` : ""})`);
		}
	}

	console.log(`\nContract fixtures summary: ${GOLDEN_FIXTURES.length} cases, ${expectedBuiltinIds.size} built-in providers, ${failures} failures`);
	return failures === 0 ? 0 : 1;
}

async function runLive(): Promise<number> {
	const authPath = join(getPiAgentDir(), "auth.json");
	const authStore: Record<string, { type?: string; key?: string; access?: string }> = existsSync(authPath)
		? (JSON.parse(readFileSync(authPath, "utf8")) as Record<string, { type?: string; key?: string; access?: string }>)
		: {};

	let driftCount = 0;
	for (const provider of builtinProviders()) {
		const stored = authStore[provider.id];
		if (!stored) continue;
		const isOAuth = stored.type === "oauth";
		const token = isOAuth ? stored.access : stored.key;
		if (!token || token.startsWith("!")) continue;

		const sampleModel = provider.getModels()[0];
		if (!sampleModel) continue;

		const fakeRegistry = {
			isUsingOAuth: () => isOAuth,
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				apiKey: token,
				headers: {},
				baseUrl: sampleModel.baseUrl,
			}),
			getProviderAuth: async () => undefined,
		};

		const outcome = await fetchBuiltinProviderQuotaDetailed(
			fakeRegistry as never,
			sampleModel,
			AbortSignal.timeout(8_000),
		);
		if (outcome.status === "schema_drift") {
			driftCount += 1;
			console.error(`DRIFT ${provider.id} (${outcome.authMode}): ${outcome.reason}`);
		} else if (outcome.status === "ok") {
			console.log(
				`OK    ${provider.id} (${outcome.authMode}): ${outcome.snapshot.kind} windows=${outcome.snapshot.windows.length} bal=${outcome.snapshot.balance ?? "-"}`,
			);
		} else if (outcome.status === "error") {
			console.warn(`ERR   ${provider.id} (${outcome.authMode}): ${outcome.kind} (${outcome.message})`);
		} else {
			console.log(`SKIP  ${provider.id} (${outcome.authMode}): ${outcome.reason}`);
		}
	}
	return driftCount > 0 ? 2 : 0;
}

const mode = process.argv.includes("--live") ? "live" : "fixtures";
if (mode === "live") {
	process.exitCode = await runLive();
} else {
	process.exitCode = runFixtures();
}
