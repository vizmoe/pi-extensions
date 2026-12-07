import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { formatCompactNumber } from "../format.ts";
import type { QuotaSnapshot, QuotaWindow } from "../types.ts";

interface BuiltinRequestAuth {
	apiKey?: string;
	headers: Record<string, string>;
	baseUrl?: string;
}

const DEFAULT_TIMEOUT_MS = 6_000;

const XAI_CLIENT_HEADERS: Readonly<Record<string, string>> = {
	"X-XAI-Token-Auth": "xai-grok-cli",
	"x-grok-client-version": "1.0.10",
	"x-grok-client-mode": "interactive",
};

const SUPPORTED_BUILTIN_PROVIDERS = new Set<string>([
	"openai-codex",
	"anthropic",
	"github-copilot",
	"opencode-go",
	"kimi-coding",
	"zai",
	"zai-coding-cn",
	"minimax",
	"minimax-cn",
	"xai",
	"deepseek",
	"openrouter",
	"moonshotai",
	"moonshotai-cn",
	"mistral",
	"vercel-ai-gateway",
	"command-code",
	"baseten",
]);

export function supportsBuiltinQuota(providerId: string | undefined): boolean {
	return providerId !== undefined && SUPPORTED_BUILTIN_PROVIDERS.has(providerId);
}

function asObj(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNum(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		if (Number.isFinite(n)) return n;
	}
	return undefined;
}

function asStr(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function clampPct(value: number): number {
	return Math.max(0, Math.min(100, value));
}

function parseTimestampMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value > 1e12 ? value : value * 1000;
	}
	if (typeof value === "string" && value.trim()) {
		const numeric = Number(value);
		if (Number.isFinite(numeric) && numeric > 0) {
			return numeric > 1e12 ? numeric : numeric * 1000;
		}
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function windowLabelFromSeconds(seconds: number | undefined, fallback: string): string {
	if (seconds === undefined || seconds <= 0) return fallback;
	const hours = Math.round(seconds / 3600);
	if (hours < 24) return `${hours}h`;
	const days = Math.round(hours / 24);
	if (days >= 28 && days <= 31) return "1M";
	return `${days}d`;
}

function makeWindow(label: string, usedPercent: number, resetsAtMs?: number): QuotaWindow {
	const used = clampPct(usedPercent);
	return {
		label,
		usedPercent: used,
		remainingPercent: clampPct(100 - used),
		...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
	};
}

function formatMoney(amount: number, currency: string): string {
	const symbol = currency === "CNY" ? "¥" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$";
	return `${symbol}${amount.toFixed(2)}`;
}

async function fetchJson(
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
	const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const res = await fetch(url, {
		method: "GET",
		headers: { accept: "application/json", ...headers },
		signal: combined,
		redirect: "error",
	});
	if (!res.ok) {
		throw new Error(`HTTP ${res.status}`);
	}
	return res.json();
}

function extractBearer(auth: BuiltinRequestAuth): string | undefined {
	for (const [k, v] of Object.entries(auth.headers)) {
		if (k.toLowerCase() === "authorization") {
			const m = /^Bearer\s+(.+)$/i.exec(v);
			return m?.[1] ?? v;
		}
	}
	return auth.apiKey;
}

function bearerHeaders(auth: BuiltinRequestAuth, extra?: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = { ...auth.headers, ...extra };
	const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
	if (!hasAuth && auth.apiKey) {
		headers.Authorization = `Bearer ${auth.apiKey}`;
	}
	return headers;
}

async function resolveAuth(registry: ModelRegistry, model: Model<Api>): Promise<BuiltinRequestAuth | undefined> {
	const result = await registry.getApiKeyAndHeaders(model);
	if (result.ok) {
		const cleanHeaders: Record<string, string> = {};
		for (const [k, v] of Object.entries(result.headers ?? {})) {
			if (typeof v === "string") cleanHeaders[k] = v;
		}
		return {
			apiKey: result.apiKey,
			headers: cleanHeaders,
			baseUrl: result.baseUrl ?? model.baseUrl,
		};
	}

	const providerAuth = await registry.getProviderAuth(model.provider);
	if (!providerAuth) return undefined;
	const cleanHeaders: Record<string, string> = {};
	for (const [k, v] of Object.entries(providerAuth.auth.headers ?? {})) {
		if (typeof v === "string") cleanHeaders[k] = v;
	}
	return {
		apiKey: providerAuth.auth.apiKey,
		headers: cleanHeaders,
		baseUrl: providerAuth.auth.baseUrl ?? model.baseUrl,
	};
}

// ---------------------------------------------------------------------------
// Pure payload parsers (exported for deterministic unit testing)
// ---------------------------------------------------------------------------

export function parseCodexQuota(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;

	const windows: QuotaWindow[] = [];
	const rateLimit = asObj(root.rate_limit);
	const addSlot = (raw: unknown, fallback: string) => {
		const win = asObj(raw);
		const used = asNum(win?.used_percent);
		if (used === undefined) return;
		const label = windowLabelFromSeconds(asNum(win?.limit_window_seconds), fallback);
		const resetsAtMs = parseTimestampMs(win?.reset_at);
		windows.push(makeWindow(label, used, resetsAtMs));
	};
	addSlot(rateLimit?.primary_window, "5h");
	addSlot(rateLimit?.secondary_window, "7d");

	const credits = asObj(root.credits);
	const creditBal = asNum(credits?.balance);
	const balance = creditBal !== undefined ? formatCompactNumber(creditBal) : undefined;
	const resetCreditsObj = asObj(root.rate_limit_reset_credits);
	const resetCards = asNum(resetCreditsObj?.available_count);
	let resetCardExpiresAtMs: number | undefined;
	if (resetCards !== undefined && resetCards > 0 && resetCreditsObj) {
		const expCandidates: number[] = [];
		for (const field of [resetCreditsObj.next_expiration, resetCreditsObj.until, resetCreditsObj.expires_at]) {
			const ms = parseTimestampMs(field);
			if (ms !== undefined) expCandidates.push(ms);
		}
		const list = Array.isArray(resetCreditsObj.credits)
			? resetCreditsObj.credits
			: Array.isArray(resetCreditsObj.each)
				? resetCreditsObj.each
				: [];
		for (const item of list) {
			const rec = asObj(item);
			const ms = parseTimestampMs(rec?.expires_at ?? rec?.until);
			if (ms !== undefined) expCandidates.push(ms);
		}
		if (expCandidates.length > 0) resetCardExpiresAtMs = Math.min(...expCandidates);
	}
	const plan = asStr(root.plan_type);

	if (windows.length === 0 && !balance) return undefined;
	return {
		source: "builtin",
		providerId: "openai-codex",
		providerLabel: "codex",
		...(plan ? { plan } : {}),
		windows,
		...(balance ? { balance } : {}),
		...(resetCards !== undefined && resetCards > 0 ? { resetCards } : {}),
		...(resetCardExpiresAtMs !== undefined ? { resetCardExpiresAtMs } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseAnthropicQuota(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;

	const windows: QuotaWindow[] = [];
	const addBucket = (raw: unknown, label: string) => {
		const obj = asObj(raw);
		const util = asNum(obj?.utilization);
		if (util === undefined) return;
		windows.push(makeWindow(label, util, parseTimestampMs(obj?.resets_at)));
	};
	addBucket(root.five_hour, "5h");
	addBucket(root.seven_day, "7d");

	let balance: string | undefined;
	const extra = asObj(root.extra_usage);
	if (extra && extra.is_enabled === true) {
		const used = asNum(extra.used_credits);
		const limit = asNum(extra.monthly_limit);
		const decimals = asNum(extra.decimal_places) ?? 2;
		const currency = asStr(extra.currency) ?? "USD";
		if (used !== undefined && limit !== undefined && limit > 0) {
			const scale = 10 ** decimals;
			balance = `${formatMoney(used / scale, currency)}/${formatMoney(limit / scale, currency)}`;
		}
	}

	if (windows.length === 0 && !balance) return undefined;
	return {
		source: "builtin",
		providerId: "anthropic",
		providerLabel: "claude",
		windows,
		...(balance ? { balance } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseGitHubCopilotQuota(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;

	const resetsAtMs =
		parseTimestampMs(root.quota_reset_date_utc) ??
		parseTimestampMs(root.quota_reset_date) ??
		parseTimestampMs(root.limited_user_reset_date);
	const snapshots = asObj(root.quota_snapshots);
	const premium = asObj(snapshots?.premium_interactions);
	const windows: QuotaWindow[] = [];

	if (premium) {
		if (premium.unlimited === true) {
			windows.push(makeWindow("1M", 0, resetsAtMs));
		} else {
			const entitlement = asNum(premium.entitlement);
			const remaining = asNum(premium.remaining) ?? asNum(premium.quota_remaining);
			const pctRemaining = asNum(premium.percent_remaining);
			if (pctRemaining !== undefined) {
				windows.push(makeWindow("1M", 100 - pctRemaining, resetsAtMs));
			} else if (entitlement !== undefined && entitlement > 0 && remaining !== undefined) {
				const usedPct = ((entitlement - Math.max(0, remaining)) / entitlement) * 100;
				windows.push(makeWindow("1M", usedPct, resetsAtMs));
			}
		}
	} else {
		const remaining = asNum(asObj(root.limited_user_quotas)?.chat);
		const entitlement = asNum(asObj(root.monthly_quotas)?.chat);
		if (entitlement !== undefined && entitlement > 0 && remaining !== undefined) {
			windows.push(makeWindow("1M", ((entitlement - Math.max(0, remaining)) / entitlement) * 100, resetsAtMs));
		}
	}

	if (windows.length === 0) return undefined;
	return {
		source: "builtin",
		providerId: "github-copilot",
		providerLabel: "copilot",
		plan: asStr(root.copilot_plan),
		windows,
		updatedAtMs: nowMs,
	};
}

export function parseOpenCodeGoQuota(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	const usage = asObj(root?.usage) ?? root;
	if (!usage) return undefined;

	const windows: QuotaWindow[] = [];
	const slots: Array<[string, string]> = [
		["rolling", "5h"],
		["weekly", "7d"],
		["monthly", "1M"],
	];
	for (const [key, label] of slots) {
		const raw = asObj(usage[key]);
		const pct = asNum(raw?.percent);
		if (pct === undefined) continue;
		windows.push(makeWindow(label, pct, parseTimestampMs(raw?.resetsAt)));
	}
	if (windows.length === 0) return undefined;
	return {
		source: "builtin",
		providerId: "opencode-go",
		providerLabel: "opencode-go",
		windows,
		updatedAtMs: nowMs,
	};
}

export function parseKimiCodingQuota(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;

	const windows: QuotaWindow[] = [];
	const parseDetail = (raw: unknown, label: string) => {
		const row = asObj(raw);
		if (!row) return;
		const limit = asNum(row.limit);
		if (limit === undefined || limit <= 0) return;
		const used = asNum(row.used);
		const remaining = asNum(row.remaining);
		const resolvedUsed = used ?? (remaining !== undefined ? Math.max(0, limit - remaining) : 0);
		const resetsAtMs = parseTimestampMs(row.resetTime) ?? parseTimestampMs(row.resetsAt);
		windows.push(makeWindow(label, (resolvedUsed / limit) * 100, resetsAtMs));
	};

	if (Array.isArray(root.limits)) {
		for (const item of root.limits) {
			const obj = asObj(item);
			const win = asObj(obj?.window);
			const dur = asNum(win?.duration);
			const unit = asStr(win?.timeUnit)?.toUpperCase() ?? "";
			let label = "win";
			if (dur !== undefined) {
				if (unit.includes("MINUTE")) label = dur >= 60 ? `${Math.round(dur / 60)}h` : `${dur}m`;
				else if (unit.includes("HOUR")) label = `${dur}h`;
				else if (unit.includes("DAY")) label = `${dur}d`;
			}
			parseDetail(obj?.detail, label);
		}
	}
	if (root.usage) parseDetail(root.usage, "7d");

	const usages = asObj(root.usages);
	if (windows.length === 0 && usages) {
		const map: Array<[string, string]> = [
			["limit_5h", "5h"],
			["limit_week", "7d"],
			["limit_7d", "7d"],
			["limit_month_total", "1M"],
		];
		for (const [key, label] of map) {
			const ratio = asObj(usages[key]);
			if (!ratio) continue;
			const used = asNum(ratio.used);
			const limit = asNum(ratio.limit);
			if (used !== undefined && limit !== undefined && limit > 0) {
				windows.push(makeWindow(label, (used / limit) * 100, parseTimestampMs(ratio.reset_at)));
			}
		}
	}

	if (windows.length === 0) return undefined;
	return {
		source: "builtin",
		providerId: "kimi-coding",
		providerLabel: "kimi",
		windows,
		updatedAtMs: nowMs,
	};
}

export function parseZaiQuota(providerId: string, payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	const data = asObj(root?.data);
	if (!data || !Array.isArray(data.limits)) return undefined;

	const windows: QuotaWindow[] = [];
	for (const raw of data.limits) {
		const item = asObj(raw);
		if (!item) continue;
		const type = asStr(item.type);
		if (type !== "TOKENS_LIMIT" && type !== "CREDIT_LIMIT") continue;
		const unit = asNum(item.unit);
		const num = asNum(item.number) ?? 1;
		const pct = asNum(item.percentage);
		const used = asNum(item.currentValue);
		const total = asNum(item.usage);
		const usedPct = pct ?? (used !== undefined && total !== undefined && total > 0 ? (used / total) * 100 : undefined);
		if (usedPct === undefined) continue;

		const label = unit === 3 ? `${num}h` : unit === 6 ? `${num * 7}d` : "win";
		windows.push(makeWindow(label, usedPct, parseTimestampMs(item.nextResetTime)));
	}

	if (windows.length === 0) return undefined;
	return {
		source: "builtin",
		providerId,
		providerLabel: "zai",
		plan: asStr(data.level),
		windows,
		updatedAtMs: nowMs,
	};
}

export function parseMiniMaxQuota(
	providerId: "minimax" | "minimax-cn",
	kind: "token-plan" | "account-balance",
	payload: unknown,
	nowMs: number,
): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;

	const currency = providerId === "minimax-cn" ? "CNY" : "USD";
	if (kind === "account-balance") {
		const avail = asNum(root.available_amount) ?? asNum(root.cash_balance);
		if (avail === undefined) return undefined;
		return {
			source: "builtin",
			providerId,
			providerLabel: "minimax",
			windows: [],
			balance: formatMoney(avail, currency),
			updatedAtMs: nowMs,
		};
	}

	const rows = Array.isArray(root.model_remains) ? root.model_remains : [];
	const row = asObj(rows[0]);
	if (!row) return undefined;

	const windows: QuotaWindow[] = [];
	const addSlot = (remPctField: string, remCountField: string, totalField: string, endField: string, label: string) => {
		const remPct = asNum(row[remPctField]);
		const remCount = asNum(row[remCountField]);
		const total = asNum(row[totalField]);
		const resetsAtMs = parseTimestampMs(row[endField]);
		if (remPct !== undefined) {
			windows.push(makeWindow(label, 100 - remPct, resetsAtMs));
		} else if (total !== undefined && total > 0 && remCount !== undefined) {
			windows.push(makeWindow(label, ((total - remCount) / total) * 100, resetsAtMs));
		}
	};
	addSlot(
		"current_interval_remaining_percent",
		"current_interval_usage_count",
		"current_interval_total_count",
		"end_time",
		"5h",
	);
	addSlot(
		"current_weekly_remaining_percent",
		"current_weekly_usage_count",
		"current_weekly_total_count",
		"weekly_end_time",
		"7d",
	);

	if (windows.length === 0) return undefined;
	return {
		source: "builtin",
		providerId,
		providerLabel: "minimax",
		windows,
		updatedAtMs: nowMs,
	};
}

export function parseDeepSeekBalance(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root || !Array.isArray(root.balance_infos) || root.balance_infos.length === 0) return undefined;
	const first = asObj(root.balance_infos[0]);
	const currency = asStr(first?.currency) ?? "USD";
	const total = asNum(first?.total_balance);
	if (total === undefined) return undefined;
	return {
		source: "builtin",
		providerId: "deepseek",
		providerLabel: "deepseek",
		windows: [],
		balance: formatMoney(total, currency),
		updatedAtMs: nowMs,
	};
}

export function parseOpenRouterKey(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const data = asObj(asObj(payload)?.data);
	if (!data) return undefined;
	const limit = asNum(data.limit);
	const remaining = asNum(data.limit_remaining);
	const windows: QuotaWindow[] = [];

	if (limit !== undefined && limit > 0 && remaining !== undefined) {
		const period = asStr(data.limit_reset)?.toLowerCase();
		const label = period === "daily" ? "1d" : period === "weekly" ? "7d" : period === "monthly" ? "1M" : "key";
		windows.push(makeWindow(label, ((limit - remaining) / limit) * 100));
	}

	const balance = remaining !== undefined ? formatMoney(remaining, "USD") : undefined;
	const daily = asNum(data.usage_daily);
	const fallbackBalance = !balance && daily !== undefined ? `${formatMoney(daily, "USD")}/d` : balance;

	if (windows.length === 0 && !fallbackBalance) return undefined;
	return {
		source: "builtin",
		providerId: "openrouter",
		providerLabel: "openrouter",
		windows,
		...(fallbackBalance ? { balance: fallbackBalance } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseMoonshotBalance(
	providerId: "moonshotai" | "moonshotai-cn",
	payload: unknown,
	nowMs: number,
): QuotaSnapshot | undefined {
	const data = asObj(asObj(payload)?.data);
	const avail = asNum(data?.available_balance);
	if (avail === undefined) return undefined;
	return {
		source: "builtin",
		providerId,
		providerLabel: "moonshot",
		windows: [],
		balance: formatMoney(avail, providerId === "moonshotai-cn" ? "CNY" : "USD"),
		updatedAtMs: nowMs,
	};
}

export function parseXaiBilling(payload: unknown, tier: unknown, nowMs: number): QuotaSnapshot | undefined {
	const config = asObj(asObj(payload)?.config);
	if (!config) return undefined;

	const windows: QuotaWindow[] = [];
	const resetsAtMs = parseTimestampMs(config.billingPeriodEnd) ?? parseTimestampMs(asObj(config.currentPeriod)?.end);
	const pct = asNum(config.creditUsagePercent);
	if (pct !== undefined) {
		windows.push(makeWindow("plan", pct, resetsAtMs));
	} else {
		const limit = asNum(config.monthlyLimit);
		const used = asNum(config.used);
		if (limit !== undefined && limit > 0 && used !== undefined) {
			windows.push(makeWindow("1M", (used / limit) * 100, resetsAtMs));
		}
	}

	const prepaid = asNum(config.prepaidBalance);
	const balance = prepaid !== undefined ? formatMoney(prepaid / 100, "USD") : undefined;
	if (windows.length === 0 && !balance) return undefined;

	return {
		source: "builtin",
		providerId: "xai",
		providerLabel: "xai",
		plan: asStr(tier),
		windows,
		...(balance ? { balance } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseVercelGatewayCredits(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	const bal = asNum(root?.balance);
	if (bal === undefined) return undefined;
	return {
		source: "builtin",
		providerId: "vercel-ai-gateway",
		providerLabel: "vercel",
		windows: [],
		balance: formatMoney(bal, "USD"),
		updatedAtMs: nowMs,
	};
}

export function parseCommandCodeCredits(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	if (!root) return undefined;
	const windows: QuotaWindow[] = [];
	const limits = asObj(root.windowLimits);
	const addWin = (raw: unknown, label: string) => {
		const obj = asObj(raw);
		if (!obj) return;
		const pct = asNum(obj.percentUsed) ?? asNum(obj.percentage);
		const used = asNum(obj.used);
		const limit = asNum(obj.limit);
		const usedPct = pct ?? (used !== undefined && limit !== undefined && limit > 0 ? (used / limit) * 100 : undefined);
		if (usedPct !== undefined) {
			windows.push(makeWindow(label, usedPct, parseTimestampMs(obj.resetAt ?? obj.resetsAt)));
		}
	};
	addWin(limits?.fiveHour, "5h");
	addWin(limits?.weekly, "7d");

	const rem = asNum(asObj(root.credits)?.monthlyCredits);
	const balance = rem !== undefined ? formatMoney(rem, "USD") : undefined;
	if (windows.length === 0 && !balance) return undefined;

	return {
		source: "builtin",
		providerId: "command-code",
		providerLabel: "cmdcode",
		windows,
		...(balance ? { balance } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseMistralQuota(
	subPayload: unknown,
	budgetPayload: unknown,
	nowMs: number,
): QuotaSnapshot | undefined {
	const budget = asObj(budgetPayload);
	const sub = asObj(subPayload);
	const windows: QuotaWindow[] = [];

	const limit = asNum(budget?.monthly_limit) ?? asNum(budget?.limit);
	const used = asNum(budget?.current_usage) ?? asNum(budget?.used);
	const resetsAtMs = parseTimestampMs(sub?.current_period_end);
	if (limit !== undefined && limit > 0 && used !== undefined) {
		windows.push(makeWindow("1M", (used / limit) * 100, resetsAtMs));
	}
	const remaining = limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined;
	const balance = remaining !== undefined ? formatMoney(remaining, "USD") : undefined;
	if (windows.length === 0 && !balance) return undefined;

	return {
		source: "builtin",
		providerId: "mistral",
		providerLabel: "mistral",
		windows,
		...(balance ? { balance } : {}),
		updatedAtMs: nowMs,
	};
}

export function parseBasetenUsage(payload: unknown, nowMs: number): QuotaSnapshot | undefined {
	const root = asObj(payload);
	const used = asNum(root?.credits_used);
	if (used === undefined) return undefined;
	return {
		source: "builtin",
		providerId: "baseten",
		providerLabel: "baseten",
		windows: [],
		balance: `${formatCompactNumber(used)}/30d`,
		updatedAtMs: nowMs,
	};
}

// ---------------------------------------------------------------------------
// Live HTTP dispatcher for Pi 1.8.0 built-in providers
// ---------------------------------------------------------------------------

export async function fetchBuiltinProviderQuota(
	registry: ModelRegistry,
	model: Model<Api>,
	signal: AbortSignal,
	nowMs = Date.now(),
): Promise<QuotaSnapshot | undefined> {
	const providerId = model.provider;
	if (!supportsBuiltinQuota(providerId)) return undefined;

	const auth = await resolveAuth(registry, model);
	if (!auth) return undefined;

	switch (providerId) {
		case "openai-codex": {
			const payload = await fetchJson("https://chatgpt.com/backend-api/wham/usage", bearerHeaders(auth), signal);
			return parseCodexQuota(payload, nowMs);
		}
		case "anthropic": {
			if (!registry.isUsingOAuth(model)) return undefined;
			const token = extractBearer(auth);
			if (!token) return undefined;
			const payload = await fetchJson(
				"https://api.anthropic.com/api/oauth/usage",
				{ Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
				signal,
			);
			return parseAnthropicQuota(payload, nowMs);
		}
		case "github-copilot": {
			const payload = await fetchJson("https://api.github.com/copilot_internal/user", bearerHeaders(auth), signal);
			return parseGitHubCopilotQuota(payload, nowMs);
		}
		case "opencode-go": {
			const payload = await fetchJson("https://opencode.ai/zen/go/v1/usage", bearerHeaders(auth), signal);
			return parseOpenCodeGoQuota(payload, nowMs);
		}
		case "kimi-coding": {
			const payload = await fetchJson("https://api.kimi.com/coding/v1/usages", bearerHeaders(auth), signal);
			return parseKimiCodingQuota(payload, nowMs);
		}
		case "zai":
		case "zai-coding-cn": {
			const token = extractBearer(auth);
			if (!token) return undefined;
			const origin = providerId === "zai-coding-cn" ? "https://open.bigmodel.cn" : "https://api.z.ai";
			const payload = await fetchJson(`${origin}/api/monitor/usage/quota/limit`, { Authorization: token }, signal);
			return parseZaiQuota(providerId, payload, nowMs);
		}
		case "minimax":
		case "minimax-cn": {
			const token = extractBearer(auth);
			if (!token) return undefined;
			const kind = token.startsWith("sk-api-") ? "account-balance" : "token-plan";
			const origin = providerId === "minimax-cn" ? "https://api.minimaxi.com" : "https://api.minimax.io";
			const path = kind === "account-balance" ? "/account/query_balance" : "/v1/token_plan/remains";
			const payload = await fetchJson(`${origin}${path}`, bearerHeaders(auth), signal);
			return parseMiniMaxQuota(providerId, kind, payload, nowMs);
		}
		case "xai": {
			if (!registry.isUsingOAuth(model)) return undefined;
			const baseHeaders = bearerHeaders(auth, XAI_CLIENT_HEADERS);
			const user = asObj(
				await fetchJson("https://cli-chat-proxy.grok.com/v1/user?include=subscription", baseHeaders, signal),
			);
			const userId = asStr(user?.userId);
			if (!userId) return undefined;
			const billing = await fetchJson(
				"https://cli-chat-proxy.grok.com/v1/billing?format=credits",
				{ ...baseHeaders, "x-userid": userId },
				signal,
			);
			return parseXaiBilling(billing, user?.subscriptionTier, nowMs);
		}
		case "deepseek": {
			const payload = await fetchJson("https://api.deepseek.com/user/balance", bearerHeaders(auth), signal);
			return parseDeepSeekBalance(payload, nowMs);
		}
		case "openrouter": {
			const payload = await fetchJson("https://openrouter.ai/api/v1/key", bearerHeaders(auth), signal);
			return parseOpenRouterKey(payload, nowMs);
		}
		case "moonshotai":
		case "moonshotai-cn": {
			const url =
				providerId === "moonshotai-cn"
					? "https://api.moonshot.cn/v1/users/me/balance"
					: "https://api.moonshot.ai/v1/users/me/balance";
			const payload = await fetchJson(url, bearerHeaders(auth), signal);
			return parseMoonshotBalance(providerId, payload, nowMs);
		}
		case "vercel-ai-gateway": {
			const payload = await fetchJson("https://ai-gateway.vercel.sh/v1/credits", bearerHeaders(auth), signal);
			return parseVercelGatewayCredits(payload, nowMs);
		}
		case "command-code": {
			const headers = bearerHeaders(auth);
			const account = asObj(await fetchJson("https://api.commandcode.ai/alpha/whoami", headers, signal));
			const orgId = asStr(asObj(account?.org)?.id);
			const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
			const credits = await fetchJson(`https://api.commandcode.ai/alpha/billing/credits${qs}`, headers, signal);
			return parseCommandCodeCredits(credits, nowMs);
		}
		case "mistral": {
			const headers = bearerHeaders(auth);
			const sub = await fetchJson("https://api.mistral.ai/v1/billing/subscription", headers, signal);
			let budget: unknown;
			try {
				budget = await fetchJson("https://api.mistral.ai/v1/billing/budget", headers, signal);
			} catch {
				// budget endpoint is optional
			}
			return parseMistralQuota(sub, budget, nowMs);
		}
		case "baseten": {
			const end = new Date(nowMs);
			const start = new Date(nowMs - 30 * 86_400_000);
			const url = `https://api.baseten.co/v1/billing/usage_summary?start_date=${start.toISOString().slice(0, 10)}&end_date=${end.toISOString().slice(0, 10)}`;
			const payload = await fetchJson(url, bearerHeaders(auth), signal);
			return parseBasetenUsage(payload, nowMs);
		}
		default:
			return undefined;
	}
}
