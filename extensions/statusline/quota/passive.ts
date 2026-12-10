import { formatQuotaAmount } from "../format.ts";
import type { QuotaAmount, QuotaAuthMode, QuotaSnapshot, QuotaWindow, QuotaWindowDiscipline } from "../types.ts";
import { getProviderShortLabel } from "./capabilities.ts";

export interface PassiveResponseInput {
	providerId: string;
	authMode?: QuotaAuthMode;
	status?: number;
	headers?: Record<string, string>;
	errorMessage?: string;
	nowMs?: number;
}

export interface PassiveParseResult {
	snapshot: QuotaSnapshot;
	/** Optional server-provided `pk` partition key hint from IETF `RateLimit` headers. */
	serverPartitionHint?: string;
}

const MIN_ALLOWANCE_RESET_SECONDS = 300;
const ALLOWANCE_PROVIDERS = new Set<string>([
	"google-ai-ultra",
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
	"meta",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"qwen-token-plan-individual",
	"qwen-token-plan-individual-cn",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-sgp",
	"xiaomi-token-plan-cn",
]);

function normalizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	for (const [k, v] of Object.entries(raw)) {
		if (typeof v === "string") {
			out[k.toLowerCase().trim()] = v.trim();
		}
	}
	return out;
}

function clampPct(value: number): number {
	return Math.max(0, Math.min(100, value));
}

function parseFiniteNum(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const n = Number(raw.trim());
	return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse duration strings such as "1d2h3m4s", "6m0s", "12.5s", "450ms", "12d 4h".
 * Returns milliseconds when matched, else undefined.
 */
export function parseHumanDurationMs(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)(?![a-z])/gi;
	let totalMs = 0;
	let matched = false;
	for (const m of trimmed.matchAll(tokenRe)) {
		const amount = Number(m[1]);
		const unit = m[2]!.toLowerCase();
		if (!Number.isFinite(amount)) continue;
		matched = true;
		if (unit === "ms") totalMs += amount;
		else if (unit === "s") totalMs += amount * 1_000;
		else if (unit === "m") totalMs += amount * 60_000;
		else if (unit === "h") totalMs += amount * 3_600_000;
		else if (unit === "d") totalMs += amount * 86_400_000;
	}
	if (!matched) return undefined;
	const leftover = trimmed.replace(tokenRe, "").replace(/[\s,]+/g, "");
	if (leftover.length > 0) return undefined;
	return totalMs > 0 ? Math.round(totalMs) : undefined;
}

/**
 * Parse heterogeneous HTTP rate-limit reset values into epoch ms:
 * - Human durations ("6m0s", "1h2m3s", "250ms") -> nowMs + delta
 * - Numeric epoch ms (>1e12), epoch sec (>1e9), or relative seconds (>=0)
 * - ISO-8601 or HTTP-date timestamps
 */
export function parseResetHeaderMs(raw: string | undefined, nowMs: number): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	const numeric = Number(trimmed);
	if (Number.isFinite(numeric) && numeric >= 0) {
		if (numeric > 1e12) return Math.round(numeric);
		if (numeric > 1e9) return Math.round(numeric * 1_000);
		return Math.round(nowMs + numeric * 1_000);
	}

	const durationMs = parseHumanDurationMs(trimmed);
	if (durationMs !== undefined) {
		return nowMs + durationMs;
	}

	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseRetryAfterSeconds(headers: Record<string, string>, nowMs: number): number | undefined {
	const raw = headers["retry-after"];
	if (!raw) return undefined;
	const numeric = Number(raw);
	if (Number.isFinite(numeric) && numeric >= 0) return numeric;
	const parsed = Date.parse(raw);
	if (Number.isFinite(parsed)) {
		return Math.max(0, (parsed - nowMs) / 1_000);
	}
	return undefined;
}

function windowLabelFromSeconds(seconds: number | undefined, fallback: string): string {
	if (seconds === undefined || seconds <= 0) return fallback;
	if (seconds < 120) return fallback;
	if (seconds < 3_600) return `${Math.round(seconds / 60)}m`;
	const hours = Math.round(seconds / 3_600);
	if (hours < 24) return `${hours}h`;
	const days = Math.round(hours / 24);
	if (days >= 28 && days <= 31) return "1M";
	return `${days}d`;
}

function buildRateWindow(
	label: string,
	limit: number,
	remaining: number,
	resetsAtMs: number | undefined,
	discipline: QuotaWindowDiscipline,
	unit?: "requests" | "tokens" | "credits",
): QuotaWindow | undefined {
	if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining)) return undefined;
	const clampedRem = Math.max(0, Math.min(limit, remaining));
	const usedPct = clampPct(((limit - clampedRem) / limit) * 100);
	return {
		label,
		usedPercent: usedPct,
		remainingPercent: clampPct(100 - usedPct),
		discipline,
		remaining: clampedRem,
		limit,
		...(unit ? { unit } : {}),
		...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
	};
}

function pickTopConstrainedWindows(windows: QuotaWindow[], maxCount = 2): QuotaWindow[] {
	if (windows.length <= 1) return windows;
	return [...windows].sort((a, b) => a.remainingPercent - b.remainingPercent).slice(0, maxCount);
}

// ---------------------------------------------------------------------------
// 1. Codex / ChatGPT x-codex-* in-band headers
// ---------------------------------------------------------------------------

function parseCodexHeaders(
	providerId: string,
	headers: Record<string, string>,
	nowMs: number,
): PassiveParseResult | undefined {
	const windows: QuotaWindow[] = [];
	const parseSlot = (prefix: "primary" | "secondary", fallback: string) => {
		const used = parseFiniteNum(headers[`x-codex-${prefix}-used-percent`]);
		if (used === undefined) return;
		const winMinutes = parseFiniteNum(headers[`x-codex-${prefix}-window-minutes`]);
		const label = winMinutes !== undefined ? windowLabelFromSeconds(winMinutes * 60, fallback) : fallback;
		const resetsAtMs =
			parseResetHeaderMs(headers[`x-codex-${prefix}-reset-at`], nowMs) ??
			parseResetHeaderMs(headers[`x-codex-${prefix}-reset-after-seconds`], nowMs);
		const clampedUsed = clampPct(used);
		windows.push({
			label,
			usedPercent: clampedUsed,
			remainingPercent: clampPct(100 - clampedUsed),
			discipline: "rolling",
			...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
		});
	};
	parseSlot("primary", "5h");
	parseSlot("secondary", "7d");

	const creditBal = parseFiniteNum(headers["x-codex-credits-balance"]);
	let balanceAmount: QuotaAmount | undefined;
	let balance: string | undefined;
	if (creditBal !== undefined) {
		balanceAmount = { amount: creditBal, currency: "CREDITS", kind: "balance" };
		balance = formatQuotaAmount(balanceAmount);
	}
	const plan = headers["x-codex-plan-type"] || undefined;

	if (windows.length === 0 && !balance) return undefined;
	return {
		snapshot: {
			source: "builtin",
			providerId,
			providerLabel: getProviderShortLabel(providerId),
			...(plan ? { plan } : {}),
			kind: windows.length > 0 ? "window_allowance" : "prepaid_balance",
			acquisition: "passive_headers",
			stability: "passive_headers",
			windows,
			...(balance ? { balance } : {}),
			...(balanceAmount ? { balanceAmount } : {}),
			updatedAtMs: nowMs,
		},
	};
}

// ---------------------------------------------------------------------------
// 2. Anthropic unified OAuth headers & API-key token-bucket headers
// ---------------------------------------------------------------------------

function normalizeAnthropicUnifiedPct(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const n = parseFiniteNum(raw);
	if (n === undefined || n < 0) return undefined;
	// Anthropic unified utilization headers emit a ratio in [0, 1] (e.g. "0.42" or "1.0")
	if (n <= 1) return clampPct(n * 100);
	return clampPct(n);
}

function parseAnthropicHeaders(
	providerId: string,
	headers: Record<string, string>,
	nowMs: number,
): PassiveParseResult | undefined {
	// Unified subscription windows (OAuth)
	const unified: QuotaWindow[] = [];
	const addUnified = (slot: "5h" | "7d") => {
		const used = normalizeAnthropicUnifiedPct(headers[`anthropic-ratelimit-unified-${slot}-utilization`]);
		if (used === undefined) return;
		const resetsAtMs = parseResetHeaderMs(headers[`anthropic-ratelimit-unified-${slot}-reset`], nowMs);
		unified.push({
			label: slot,
			usedPercent: used,
			remainingPercent: clampPct(100 - used),
			discipline: "rolling",
			...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
		});
	};
	addUnified("5h");
	addUnified("7d");
	if (unified.length > 0) {
		return {
			snapshot: {
				source: "builtin",
				providerId,
				providerLabel: getProviderShortLabel(providerId),
				kind: "window_allowance",
				acquisition: "passive_headers",
				stability: "passive_headers",
				windows: unified,
				updatedAtMs: nowMs,
			},
		};
	}

	// API-key token-bucket rate-limit headers
	const dimensions: Array<{ prefix: string; label: string; unit: "requests" | "tokens" }> = [
		{ prefix: "anthropic-ratelimit-tokens", label: "tok", unit: "tokens" },
		{ prefix: "anthropic-ratelimit-input-tokens", label: "in", unit: "tokens" },
		{ prefix: "anthropic-ratelimit-output-tokens", label: "out", unit: "tokens" },
		{ prefix: "anthropic-ratelimit-requests", label: "req", unit: "requests" },
	];
	const windows: QuotaWindow[] = [];
	for (const dim of dimensions) {
		const limit = parseFiniteNum(headers[`${dim.prefix}-limit`]);
		const remaining = parseFiniteNum(headers[`${dim.prefix}-remaining`]);
		if (limit === undefined || remaining === undefined) continue;
		const resetsAtMs = parseResetHeaderMs(headers[`${dim.prefix}-reset`], nowMs);
		const win = buildRateWindow(dim.label, limit, remaining, resetsAtMs, "token_bucket", dim.unit);
		if (win) windows.push(win);
	}
	if (windows.length === 0) return undefined;

	return {
		snapshot: {
			source: "builtin",
			providerId,
			providerLabel: getProviderShortLabel(providerId),
			kind: "rate_limit",
			acquisition: "passive_headers",
			stability: "passive_headers",
			windows: pickTopConstrainedWindows(windows, 2),
			updatedAtMs: nowMs,
		},
	};
}

// ---------------------------------------------------------------------------
// 3. IETF RateLimit / RateLimit-Policy (draft-ietf-httpapi-ratelimit-headers-12)
// ---------------------------------------------------------------------------

interface ParsedSfItem {
	name: string;
	params: Record<string, string>;
}

function parseStructuredFieldList(raw: string | undefined): ParsedSfItem[] {
	if (!raw) return [];
	const items: ParsedSfItem[] = [];
	// Split top-level comma-delimited items while respecting quoted strings
	const segments: string[] = [];
	let cur = "";
	let inQuote = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === '"' && raw[i - 1] !== "\\") {
			inQuote = !inQuote;
			cur += ch;
		} else if (ch === "," && !inQuote) {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
		} else {
			cur += ch;
		}
	}
	if (cur.trim()) segments.push(cur.trim());

	for (const seg of segments) {
		const parts = seg.split(";").map((s) => s.trim());
		const head = parts[0];
		if (!head) continue;
		const name = head.replace(/^"|"$/g, "").trim();
		if (!name) continue;
		const params: Record<string, string> = {};
		for (let i = 1; i < parts.length; i++) {
			const eq = parts[i]!.indexOf("=");
			if (eq <= 0) continue;
			const key = parts[i]!.slice(0, eq).trim().toLowerCase();
			const val = parts[i]!.slice(eq + 1).trim();
			params[key] = val;
		}
		items.push({ name, params });
	}
	return items;
}

function parseIetfRateLimitHeaders(
	providerId: string,
	headers: Record<string, string>,
	nowMs: number,
): PassiveParseResult | undefined {
	const policyRaw = headers["ratelimit-policy"];
	const limitRaw = headers.ratelimit;

	if (policyRaw && limitRaw) {
		const policies = parseStructuredFieldList(policyRaw);
		const limits = parseStructuredFieldList(limitRaw);
		const policyByName = new Map<string, ParsedSfItem>();
		for (const p of policies) policyByName.set(p.name, p);

		const windows: QuotaWindow[] = [];
		let serverPartitionHint: string | undefined;

		for (const lim of limits) {
			const pol = policyByName.get(lim.name) ?? (policies.length === 1 ? policies[0] : undefined);
			if (!pol) continue;
			const q = parseFiniteNum(pol.params.q);
			const r = parseFiniteNum(lim.params.r);
			if (q === undefined || r === undefined || q <= 0) continue;

			const wSec = parseFiniteNum(pol.params.w);
			const tSec = parseFiniteNum(lim.params.t);
			const quRaw = pol.params.qu?.replace(/^"|"$/g, "").toLowerCase();
			const pkRaw = (lim.params.pk ?? pol.params.pk)?.replace(/^:|:$/g, "");
			if (pkRaw && !serverPartitionHint) serverPartitionHint = pkRaw;

			const unit: "requests" | "tokens" | "credits" | undefined =
				quRaw === "requests" ? "requests" : quRaw === "tokens" ? "tokens" : quRaw === "credits" ? "credits" : undefined;
			const fallbackLabel = unit === "tokens" ? "tok" : unit === "credits" ? "cr" : "req";
			const label = windowLabelFromSeconds(wSec, fallbackLabel);
			const discipline: QuotaWindowDiscipline =
				wSec !== undefined && wSec >= 86_400
					? "fixed"
					: wSec !== undefined && wSec >= 3_600
						? "rolling"
						: "token_bucket";
			const resetsAtMs = tSec !== undefined && tSec >= 0 ? Math.round(nowMs + tSec * 1_000) : undefined;
			const win = buildRateWindow(label, q, r, resetsAtMs, discipline, unit);
			if (win) windows.push(win);
		}

		if (windows.length > 0) {
			const hasLongWindow = windows.some((w) => w.discipline !== "token_bucket");
			return {
				snapshot: {
					source: "builtin",
					providerId,
					providerLabel: getProviderShortLabel(providerId),
					kind: hasLongWindow ? "window_allowance" : "rate_limit",
					acquisition: "passive_headers",
					stability: "passive_headers",
					windows: pickTopConstrainedWindows(windows, 2),
					updatedAtMs: nowMs,
				},
				...(serverPartitionHint ? { serverPartitionHint } : {}),
			};
		}
	}

	// Legacy numeric IETF draft headers: RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset
	const legacyLimit = parseFiniteNum(headers["ratelimit-limit"]);
	const legacyRemaining = parseFiniteNum(headers["ratelimit-remaining"]);
	if (legacyLimit !== undefined && legacyRemaining !== undefined && legacyLimit > 0) {
		const resetsAtMs = parseResetHeaderMs(headers["ratelimit-reset"], nowMs);
		const win = buildRateWindow("req", legacyLimit, legacyRemaining, resetsAtMs, "token_bucket", "requests");
		if (win) {
			return {
				snapshot: {
					source: "builtin",
					providerId,
					providerLabel: getProviderShortLabel(providerId),
					kind: "rate_limit",
					acquisition: "passive_headers",
					stability: "passive_headers",
					windows: [win],
					updatedAtMs: nowMs,
				},
			};
		}
	}

	return undefined;
}

// ---------------------------------------------------------------------------
// 4. Standard & vendor x-ratelimit-* headers (OpenAI, Groq, Cerebras, Mistral, etc.)
// ---------------------------------------------------------------------------

function parseXRateLimitHeaders(
	providerId: string,
	headers: Record<string, string>,
	nowMs: number,
): PassiveParseResult | undefined {
	const windows: QuotaWindow[] = [];

	// Time-scoped headers (Cerebras day/hour/minute, Mistral minute/month)
	const scopedSpecs: Array<{
		suffix: string;
		label: string;
		unit: "requests" | "tokens";
		discipline: QuotaWindowDiscipline;
	}> = [
		{ suffix: "tokens-month", label: "1M", unit: "tokens", discipline: "fixed" },
		{ suffix: "requests-month", label: "1M", unit: "requests", discipline: "fixed" },
		{ suffix: "tokens-day", label: "1d", unit: "tokens", discipline: "rolling" },
		{ suffix: "requests-day", label: "1d", unit: "requests", discipline: "rolling" },
		{ suffix: "tokens-hour", label: "1h", unit: "tokens", discipline: "rolling" },
		{ suffix: "requests-hour", label: "1h", unit: "requests", discipline: "rolling" },
		{ suffix: "tokens-minute", label: "tok", unit: "tokens", discipline: "token_bucket" },
		{ suffix: "requests-minute", label: "req", unit: "requests", discipline: "token_bucket" },
	];

	const seenLabels = new Set<string>();
	for (const spec of scopedSpecs) {
		const limit = parseFiniteNum(headers[`x-ratelimit-limit-${spec.suffix}`]);
		const remaining = parseFiniteNum(headers[`x-ratelimit-remaining-${spec.suffix}`]);
		if (limit === undefined || remaining === undefined) continue;
		const resetsAtMs = parseResetHeaderMs(headers[`x-ratelimit-reset-${spec.suffix}`], nowMs);
		const win = buildRateWindow(spec.label, limit, remaining, resetsAtMs, spec.discipline, spec.unit);
		if (win) {
			// Avoid duplicate identical label (keep the more constrained one)
			if (seenLabels.has(win.label)) {
				const idx = windows.findIndex((w) => w.label === win.label);
				if (idx >= 0 && win.remainingPercent < windows[idx]!.remainingPercent) {
					windows[idx] = win;
				}
			} else {
				seenLabels.add(win.label);
				windows.push(win);
			}
		}
	}

	// OpenAI / Groq / Fireworks / Together / xAI / Azure standard headers
	if (windows.length === 0) {
		const stdSpecs: Array<{ suffix: string; label: string; unit: "requests" | "tokens" }> = [
			{ suffix: "tokens", label: "tok", unit: "tokens" },
			{ suffix: "requests", label: "req", unit: "requests" },
		];
		for (const spec of stdSpecs) {
			const limit = parseFiniteNum(headers[`x-ratelimit-limit-${spec.suffix}`]);
			const remaining = parseFiniteNum(headers[`x-ratelimit-remaining-${spec.suffix}`]);
			if (limit === undefined || remaining === undefined) continue;
			const resetsAtMs = parseResetHeaderMs(headers[`x-ratelimit-reset-${spec.suffix}`], nowMs);
			// Groq reports RPD under x-ratelimit-*-requests with reset > 1h -> treat long resets as rolling 1d
			const resetDeltaSec = resetsAtMs !== undefined ? (resetsAtMs - nowMs) / 1_000 : undefined;
			const isDaily = resetDeltaSec !== undefined && resetDeltaSec > 3_600;
			const label = isDaily ? "1d" : spec.label;
			const discipline: QuotaWindowDiscipline = isDaily ? "rolling" : "token_bucket";
			const win = buildRateWindow(label, limit, remaining, resetsAtMs, discipline, spec.unit);
			if (win) windows.push(win);
		}
	}

	// Generic flat x-ratelimit-limit / remaining / reset
	if (windows.length === 0) {
		const limit = parseFiniteNum(headers["x-ratelimit-limit"]);
		const remaining = parseFiniteNum(headers["x-ratelimit-remaining"]);
		if (limit !== undefined && remaining !== undefined && limit > 0) {
			const resetsAtMs = parseResetHeaderMs(headers["x-ratelimit-reset"], nowMs);
			const win = buildRateWindow("req", limit, remaining, resetsAtMs, "token_bucket", "requests");
			if (win) windows.push(win);
		}
	}

	if (windows.length === 0) return undefined;
	const hasLongWindow = windows.some((w) => w.discipline !== "token_bucket");
	return {
		snapshot: {
			source: "builtin",
			providerId,
			providerLabel: getProviderShortLabel(providerId),
			kind: hasLongWindow ? "window_allowance" : "rate_limit",
			acquisition: "passive_headers",
			stability: "passive_headers",
			windows: pickTopConstrainedWindows(windows, 2),
			updatedAtMs: nowMs,
		},
	};
}

// ---------------------------------------------------------------------------
// 5. Passive 429 allowance & spend-cap exhaustion capture
// ---------------------------------------------------------------------------

function extractResetFromErrorMessage(errorMessage: string | undefined, nowMs: number): number | undefined {
	if (!errorMessage) return undefined;
	// Match Pi's Google AI Ultra formatting ("resets in 12d 4h", "Resets in 5h 18m.") or generic retry/reset text
	const rel =
		/(?:resets?\s+in|try\s+again\s+in|retry\s+in)\s+([0-9.\s]+(?:ms|d|h|m|s)(?:\s+[0-9.\s]+(?:ms|d|h|m|s))*)/i.exec(
			errorMessage,
		);
	if (rel?.[1]) {
		const ms = parseHumanDurationMs(rel[1]);
		if (ms !== undefined) return nowMs + ms;
	}
	const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(errorMessage);
	if (iso?.[1]) {
		const parsed = Date.parse(iso[1]);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function isSpendCapMessage(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	return /spend(?:ing)?\s*(?:cap|limit)|credit\s+balance\s+is\s+too\s+low|insufficient[_\s]+(?:quota|credits?|balance)|monthly\s+usage\s+limit/i.test(
		errorMessage,
	);
}

function isAllowanceExhaustionMessage(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	return /monthly\s+google\s+ai\s+ultra\s+allowance|reached\s+(?:your\s+monthly|today'?s)\s+.*?(?:allowance|limit)|token\s+plan\s+.*?(?:exhausted|exceeded|limit)|quota\s+(?:exceeded|exhausted)/i.test(
		errorMessage,
	);
}

function parseExhaustionSignal(
	providerId: string,
	status: number | undefined,
	headers: Record<string, string>,
	errorMessage: string | undefined,
	nowMs: number,
): PassiveParseResult | undefined {
	const retryAfterSec = parseRetryAfterSeconds(headers, nowMs);
	const is429 = status === 429;
	const spendCap = isSpendCapMessage(errorMessage);
	const allowanceText = isAllowanceExhaustionMessage(errorMessage);

	// Anthropic / API-key spend-cap 429 (often carries no retry-after)
	if (spendCap && (is429 || status === undefined)) {
		const resetsAtMs =
			(retryAfterSec !== undefined && retryAfterSec > 0 ? Math.round(nowMs + retryAfterSec * 1_000) : undefined) ??
			extractResetFromErrorMessage(errorMessage, nowMs);
		return {
			snapshot: {
				source: "builtin",
				providerId,
				providerLabel: getProviderShortLabel(providerId),
				kind: "window_allowance",
				acquisition: "passive_error",
				stability: "passive_error",
				exhausted: true,
				...(resetsAtMs === undefined ? { resetNote: "cap" } : {}),
				windows: [
					{
						label: "cap",
						usedPercent: 100,
						remainingPercent: 0,
						discipline: "fixed",
						...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
					},
				],
				updatedAtMs: nowMs,
			},
		};
	}

	// Google AI Ultra or subscription/token-plan allowance exhaustion (long retry-after >= 300s or explicit message)
	const hasLongRetry = retryAfterSec !== undefined && retryAfterSec >= MIN_ALLOWANCE_RESET_SECONDS;
	if (!hasLongRetry && !allowanceText) return undefined;
	if (!ALLOWANCE_PROVIDERS.has(providerId) && !allowanceText) return undefined;
	if (status !== undefined && status !== 429) return undefined;

	const resetsAtMs =
		(hasLongRetry ? Math.round(nowMs + retryAfterSec! * 1_000) : undefined) ??
		extractResetFromErrorMessage(errorMessage, nowMs);

	const label =
		providerId === "google-ai-ultra" ||
		providerId.startsWith("qwen-token-plan") ||
		providerId.startsWith("xiaomi-token-plan") ||
		/month/i.test(errorMessage ?? "")
			? "1M"
			: /today|daily/i.test(errorMessage ?? "")
				? "1d"
				: "plan";

	return {
		snapshot: {
			source: "builtin",
			providerId,
			providerLabel: getProviderShortLabel(providerId),
			kind: "window_allowance",
			acquisition: "passive_error",
			stability: "passive_error",
			exhausted: true,
			windows: [
				{
					label,
					usedPercent: 100,
					remainingPercent: 0,
					discipline: label === "1M" ? "fixed" : "rolling",
					...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
				},
			],
			updatedAtMs: nowMs,
		},
	};
}

/**
 * Pure Passive In-Band Telemetry parser invoked from `after_provider_response` and assistant error settlement.
 * Never performs network I/O.
 */
export function parsePassiveResponseQuota(input: PassiveResponseInput): PassiveParseResult | undefined {
	const nowMs = input.nowMs ?? Date.now();
	const headers = normalizeHeaders(input.headers);
	const { providerId, status, errorMessage } = input;

	// 1. Authoritative exhaustion (429 with long retry-after or explicit allowance/spend-cap wording)
	const exhaustion = parseExhaustionSignal(providerId, status, headers, errorMessage, nowMs);
	if (exhaustion) return exhaustion;

	// 2. Provider-specific rich allowance headers
	if (providerId === "openai-codex" || providerId === "openai") {
		const codex = parseCodexHeaders(providerId, headers, nowMs);
		if (codex) return codex;
	}
	if (providerId === "anthropic") {
		const anth = parseAnthropicHeaders(providerId, headers, nowMs);
		if (anth) return anth;
	}

	// 3. Standards-based IETF RateLimit / RateLimit-Policy headers
	const ietf = parseIetfRateLimitHeaders(providerId, headers, nowMs);
	if (ietf) return ietf;

	// 4. Standard & vendor x-ratelimit-* headers
	return parseXRateLimitHeaders(providerId, headers, nowMs);
}

/**
 * Reconcile an incoming quota reading against the currently active snapshot using explicit source precedence:
 * - `passive_error` (confirmed 429 exhaustion) immediately overrides stale optimistic snapshots.
 * - `active_poll` allowance/balance is never clobbered by short-horizon `token_bucket` rate-limit headers
 *   unless `activeUnavailable` is true (e.g. circuit breaker open or private endpoints disabled).
 * - Rich `passive_headers` allowance windows (e.g. x-codex-* / anthropic-ratelimit-unified-*) refresh
 *   active windows in-place while preserving balance/plan/resetCards metadata from the active poll.
 */
export function reconcileQuotaSnapshots(
	current: QuotaSnapshot | undefined,
	incoming: QuotaSnapshot,
	options: { activeUnavailable?: boolean } = {},
): QuotaSnapshot {
	if (!current || current.providerId !== incoming.providerId) {
		return incoming;
	}

	// Confirmed 429 exhaustion overrides optimistic cached state while keeping helpful metadata
	if (incoming.acquisition === "passive_error") {
		return {
			...incoming,
			...(current.plan && !incoming.plan ? { plan: current.plan } : {}),
			...(current.balance && !incoming.balance ? { balance: current.balance } : {}),
			...(current.balanceAmount && !incoming.balanceAmount ? { balanceAmount: current.balanceAmount } : {}),
			...(current.resetCards !== undefined && incoming.resetCards === undefined
				? { resetCards: current.resetCards, resetCardExpiresAtMs: current.resetCardExpiresAtMs }
				: {}),
			stale: false,
		};
	}

	// Active poll coming in: clear stale/exhausted flags if fresh, preserve newer active info
	if (incoming.acquisition === "active_poll") {
		// If current is an active 429 exhaustion that hasn't reset yet and incoming is older, keep exhaustion
		if (current.acquisition === "passive_error" && current.exhausted && incoming.updatedAtMs < current.updatedAtMs) {
			return current;
		}
		return { ...incoming, stale: false };
	}

	// Passive headers coming in
	if (incoming.acquisition === "passive_headers") {
		// Short-horizon rate-limit headers must not clobber a fresh active allowance/balance snapshot
		const currentIsRicherActive =
			(current.acquisition === "active_poll" || current.source === "magpie") &&
			!current.stale &&
			!options.activeUnavailable &&
			current.kind !== "rate_limit";

		if (incoming.kind === "rate_limit" && currentIsRicherActive) {
			return current;
		}

		// Rich passive allowance windows (x-codex-* / anthropic unified) enrich & preserve active metadata
		if (incoming.kind === "window_allowance" && current.acquisition === "active_poll") {
			return {
				...incoming,
				...(current.plan && !incoming.plan ? { plan: current.plan } : {}),
				...(current.balance && !incoming.balance ? { balance: current.balance } : {}),
				...(current.balanceAmount && !incoming.balanceAmount ? { balanceAmount: current.balanceAmount } : {}),
				...(current.resetCards !== undefined && incoming.resetCards === undefined
					? { resetCards: current.resetCards, resetCardExpiresAtMs: current.resetCardExpiresAtMs }
					: {}),
				stale: false,
			};
		}

		return incoming.stale ? { ...incoming, stale: false } : incoming;
	}

	return incoming;
}
