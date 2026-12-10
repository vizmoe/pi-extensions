import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

/** Canonical token total across statusline and BTW (always includes input + output + cacheRead + cacheWrite). */
export function totalUsageTokens(usage: {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}): number {
	return (
		Math.max(0, usage.input) + Math.max(0, usage.output) + Math.max(0, usage.cacheRead) + Math.max(0, usage.cacheWrite)
	);
}

/** Compact token formatting matching human scanning speed: 451, 1.8k, 84k, 1.5M. */
export function formatCompactNumber(value: number): string {
	if (!Number.isFinite(value) || value < 0) return "0";
	if (value < 1_000) return `${Math.round(value)}`;
	if (value < 10_000) {
		const k = Math.round((value / 1_000) * 10) / 10;
		return `${k.toFixed(1).replace(/\.0$/, "")}k`;
	}
	if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
	if (value < 10_000_000) {
		const m = Math.round((value / 1_000_000) * 10) / 10;
		return `${m.toFixed(1).replace(/\.0$/, "")}M`;
	}
	return `${Math.round(value / 1_000_000)}M`;
}

/** Adaptive precision cost formatting: $0.0042, $0.164, $3.42, $128.4. */
export function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	if (cost < 1) return `$${cost.toFixed(3)}`;
	if (cost < 100) return `$${cost.toFixed(2)}`;
	return `$${cost.toFixed(1)}`;
}

/** Prefix API-equivalent estimated spend with `~` (e.g. `~$18.40`) to distinguish from billed cost. */
export function formatCostDisplay(cost: number, estimated?: boolean): string {
	const formatted = formatCost(cost);
	return estimated && Number.isFinite(cost) && cost > 0 ? `~${formatted}` : formatted;
}

/** Compact percentage with 0 decimals unless near boundaries where precision matters. */
export function formatPercent(value: number): string {
	if (!Number.isFinite(value)) return "?%";
	const clamped = Math.max(0, Math.min(100, value));
	if (clamped > 0 && clamped < 1) return "<1%";
	return `${Math.round(clamped)}%`;
}

/** One-decimal percentage for context window usage: 0.0%, 3.7%, 94.7%. */
export function formatContextPercent(value: number): string {
	if (!Number.isFinite(value)) return "?%";
	const clamped = Math.max(0, Math.min(100, value));
	return `${clamped.toFixed(1)}%`;
}

/** Compact output throughput formatting: 42.5 tok/s, 128 tok/s. */
export function formatTokensPerSecond(tps: number, compact = false): string {
	if (!Number.isFinite(tps) || tps <= 0) return "";
	const unit = compact ? "t/s" : "tok/s";
	if (tps < 10) return `${tps.toFixed(1)}${unit}`;
	if (tps < 100) return `${tps.toFixed(1).replace(/\.0$/, "")}${unit}`;
	return `${Math.round(tps)}${unit}`;
}

/** Relative countdown until a future epoch ms: <1m, 42m, 3h15m, 4d13h. */
export function formatResetCountdown(resetsAtMs: number | undefined, nowMs: number): string | undefined {
	if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs)) return undefined;
	const diffSec = Math.round((resetsAtMs - nowMs) / 1000);
	if (diffSec <= 0) return "now";
	if (diffSec < 60) return "<1m";

	const totalMin = Math.floor(diffSec / 60);
	if (totalMin < 60) return `${totalMin}m`;

	const totalHours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	if (totalHours < 24) {
		return remMin > 0 ? `${totalHours}h${remMin}m` : `${totalHours}h`;
	}

	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

/** Elapsed duration for live subagent runs: 8s, 2m14s, 1h05m. */
export function formatElapsed(startedAtMs: number, nowMs: number): string {
	const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return remSec > 0 ? `${min}m${String(remSec).padStart(2, "0")}s` : `${min}m`;
	const hours = Math.floor(min / 60);
	const remMin = min % 60;
	return `${hours}h${String(remMin).padStart(2, "0")}m`;
}

/** Compact wall-clock / inference duration for completed rounds: 0.8s, 6.6s, 24s, 1m14s, 1h05m. */
export function formatDurationCompact(durationMs: number): string {
	if (!Number.isFinite(durationMs) || durationMs <= 0) return "";
	if (durationMs < 10_000) {
		const sec = Math.max(0.1, durationMs / 1000);
		return `${sec.toFixed(1).replace(/\.0$/, "")}s`;
	}
	if (durationMs < 60_000) {
		return `${Math.round(durationMs / 1000)}s`;
	}
	return formatElapsed(0, durationMs);
}

/** Compact Time-to-First-Token formatting: 420ms, 1.4s, 9.8s, 12s, 1m04s. */
export function formatTtft(ttftMs: number): string {
	if (!Number.isFinite(ttftMs) || ttftMs <= 0) return "";
	const rounded = Math.round(ttftMs);
	if (rounded < 1_000) return `${Math.max(1, rounded)}ms`;
	return formatDurationCompact(rounded);
}

/** Shorten workspace path cleanly for minimalist display. */
export function formatCwd(cwd: string, mode: "full" | "compact", home = homedir()): string {
	if (!cwd) return "";
	if (mode === "compact") {
		return basename(cwd) || cwd;
	}
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const insideHome = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	const pretty = insideHome ? (rel === "" ? "~" : `~/${rel.split(sep).join("/")}`) : resolvedCwd;

	const parts = pretty.split("/");
	if (parts.length <= 3) return pretty;
	return `${parts[0]}/.../${parts.slice(-2).join("/")}`;
}

/** Normalize model display: avoid redundant "magpie/codex/gpt-6.2" prefixing. */
export function formatModelName(
	provider: string,
	modelId: string,
	availableProviderCount: number,
	tier: "full" | "compact" | "minimal",
): string {
	const slashIdx = modelId.indexOf("/");
	const hasEmbeddedVendor = slashIdx > 0 && slashIdx < modelId.length - 1;
	const shortModel = hasEmbeddedVendor ? modelId.slice(slashIdx + 1) : modelId;

	if (tier === "minimal") {
		return shortModel;
	}
	if (tier === "compact") {
		return hasEmbeddedVendor ? shortModel : modelId;
	}
	if (provider === "magpie" || hasEmbeddedVendor) {
		return modelId;
	}
	if (availableProviderCount > 1 && provider) {
		return `${provider}/${modelId}`;
	}
	return modelId;
}

/** Structured monetary or credit quantity produced by quota ACL parsers. */
export type QuotaCurrency = "USD" | "CNY" | "EUR" | "GBP" | "CREDITS";

export interface QuotaAmount {
	amount: number;
	currency: QuotaCurrency;
	/** Optional paired cap (e.g. Anthropic extra_usage `$4.50/$50.00`). */
	limit?: number;
	/** Optional accrual period suffix (e.g. `"30d"`, `"1d"`). */
	period?: string;
	/** `"balance"` = remaining prepaid funds; `"spend"` = accrued spend counter. */
	kind: "balance" | "spend";
}

function currencySymbol(currency: QuotaCurrency): string {
	switch (currency) {
		case "CNY":
			return "¥";
		case "EUR":
			return "€";
		case "GBP":
			return "£";
		case "USD":
			return "$";
		case "CREDITS":
			return "";
	}
}

function formatMoneyFixed(amount: number, currency: QuotaCurrency): string {
	if (currency === "CREDITS") {
		return formatCompactNumber(amount);
	}
	return `${currencySymbol(currency)}${amount.toFixed(2)}`;
}

/** Canonical display formatter for structured quota balances and spend counters. */
export function formatQuotaAmount(value: QuotaAmount): string {
	const base = formatMoneyFixed(value.amount, value.currency);
	if (value.limit !== undefined && Number.isFinite(value.limit) && value.limit > 0) {
		return `${base}/${formatMoneyFixed(value.limit, value.currency)}`;
	}
	if (value.period) {
		return `${base}/${value.period}`;
	}
	return base;
}

/** Collapse newlines/tabs/control chars from external extension status strings. */
export function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}
