import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	parseAnthropicQuota,
	parseCodexQuota,
	parseDeepSeekBalance,
	parseGitHubCopilotQuota,
	parseKimiCodingQuota,
	parseMiniMaxQuota,
	parseMoonshotBalance,
	parseOpenCodeGoQuota,
	parseOpenRouterKey,
	parseXaiBilling,
	parseZaiQuota,
} from "../extensions/statusline/quota/builtin.ts";

const NOW = 1_796_493_600_000;

describe("Pi 1.8.0 built-in provider quota parsers", () => {
	it("parses openai-codex primary/secondary windows, credits, and reset cards", () => {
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
		assert.deepEqual(
			snap.windows.map((w) => [w.label, w.remainingPercent]),
			[
				["5h", 68],
				["7d", 22],
			],
		);
		assert.equal(snap.windows[0]!.resetsAtMs, 1_796_500_000_000);
		assert.equal(snap.balance, "1.5k");
		assert.equal(snap.resetCards, 2);
		assert.equal(snap.resetCardExpiresAtMs, Date.parse("2026-12-12T12:00:00Z"));
	});

	it("parses anthropic OAuth five_hour/seven_day windows and extra_usage", () => {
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
	});

	it("parses github-copilot, opencode-go, kimi-coding, zai, minimax, deepseek, openrouter, moonshot, xai", () => {
		const copilot = parseGitHubCopilotQuota(
			{
				copilot_plan: "pro",
				quota_reset_date_utc: "2027-01-01T00:00:00Z",
				quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 180 } },
			},
			NOW,
		);
		assert.equal(copilot?.windows[0]?.remainingPercent, 60);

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

		const ds = parseDeepSeekBalance(
			{ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "174.96" }] },
			NOW,
		);
		assert.equal(ds?.balance, "¥174.96");

		const or = parseOpenRouterKey({ data: { limit: 20, limit_remaining: 11.55, limit_reset: "monthly" } }, NOW);
		assert.equal(or?.balance, "$11.55");
		assert.equal(or?.windows[0]?.label, "1M");

		const moon = parseMoonshotBalance("moonshotai", { code: 0, status: true, data: { available_balance: 9.25 } }, NOW);
		assert.equal(moon?.balance, "$9.25");

		const xai = parseXaiBilling(
			{ config: { creditUsagePercent: 30, billingPeriodEnd: "2027-01-01T00:00:00Z" } },
			"SuperGrok",
			NOW,
		);
		assert.equal(xai?.windows[0]?.remainingPercent, 70);
	});
});
