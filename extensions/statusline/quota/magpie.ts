import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatCompactNumber } from "../format.ts";
import type { QuotaSnapshot, QuotaWindow } from "../types.ts";

export interface MagpieQuotaWindowRaw {
	name?: string;
	used?: number;
	remaining?: number;
	resetsAt?: string;
	resetSecs?: number;
	family?: string;
	pool?: string;
	aside?: boolean;
	credits?: boolean;
	display?: string;
	holdsWhy?: string;
}

export interface MagpieQuotaEntryRaw {
	provider?: string;
	name?: string;
	kind?: string;
	plan?: string;
	user?: string;
	windows?: MagpieQuotaWindowRaw[];
	balance?: string;
	readAt?: string;
	lastServedAt?: string;
	last?: boolean;
	resets?: {
		count?: number;
		until?: string;
		each?: Array<{
			until?: string;
			id?: string;
		}>;
	};
}

export interface MagpieRoutingGroup {
	id: string;
	name?: string;
	members: string[];
}

export interface MagpieDiskQuotaRecord {
	at?: string;
	quota?: MagpieQuotaEntryRaw;
	spans?: Array<{
		span?: number;
		model?: string;
		models?: string[];
		notModels?: string[];
		aside?: boolean;
	}>;
}

const VENDOR_ALIASES: Readonly<Record<string, string>> = {
	"openai-codex": "codex",
	chatgpt: "codex",
	xai: "grok",
	"antigravity-cli": "agy-cli",
	claude: "anthropic",
};

const WINDOW_ORDER: Readonly<Record<string, number>> = {
	"1h": 1,
	"5h": 2,
	"1d": 3,
	"7d": 4,
	"1M": 5,
	cr: 6,
};

export function getMagpieConfigDir(): string {
	const xdg = process.env.XDG_CONFIG_HOME?.trim();
	const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".config");
	return join(base, "magpie");
}

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

function parseIsoMs(value: unknown): number | undefined {
	if (typeof value !== "string" || !value) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

export function normalizeMagpieWindowLabel(rawName: string | undefined): string {
	if (!rawName) return "win";
	// Strip pool prefixes like "Gemini · 5 hours" -> "5 hours"
	const afterDot = rawName.includes("·") ? rawName.split("·").pop()!.trim() : rawName.trim();
	const lower = afterDot.toLowerCase();

	if (/^5\s*h(ours?)?$/i.test(lower) || lower === "five-hour" || lower === "rolling") return "5h";
	if (/^7\s*d(ays?)?$/i.test(lower) || lower === "weekly" || lower === "week") return "7d";
	if (/^1\s*d(ay)?$/i.test(lower) || /^24\s*h(ours?)?$/i.test(lower) || lower === "daily") return "1d";
	if (/^month(ly)?$/i.test(lower) || /^30\s*d(ays?)?$/i.test(lower)) return "1M";
	if (/^(\d+)\s*h(ours?)?$/i.test(lower)) return `${lower.match(/^(\d+)/)![1]}h`;
	if (/^(\d+)\s*d(ays?)?$/i.test(lower)) return `${lower.match(/^(\d+)/)![1]}d`;
	if (lower === "credits") return "cr";
	return afterDot.length <= 6 ? afterDot : afterDot.slice(0, 6);
}

export function formatMagpieBalance(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	// Compact large credit numbers: "39322.77 credits" -> "39k credits"
	const creditsMatch = /^([\d,]+(?:\.\d+)?)\s*credits?$/i.exec(trimmed);
	if (creditsMatch?.[1]) {
		const num = Number(creditsMatch[1].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			return `${formatCompactNumber(num)} credits`;
		}
	}
	return trimmed;
}

export function resolveMagpieQuotasEndpoint(modelBaseUrl?: string, configuredUrl?: string | null): string {
	if (configuredUrl) {
		const trimmed = configuredUrl.replace(/\/+$/u, "");
		if (trimmed.endsWith("/magpie/quotas")) return trimmed;
		if (trimmed.endsWith("/v1")) return `${trimmed}/magpie/quotas`;
		return `${trimmed}/v1/magpie/quotas`;
	}

	if (modelBaseUrl) {
		try {
			const url = new URL(modelBaseUrl);
			const cleanPath = url.pathname.replace(/\/+$/u, "");
			const prefix = cleanPath.endsWith("/v1") ? cleanPath : `${cleanPath}/v1`;
			return `${url.origin}${prefix}/magpie/quotas`;
		} catch {
			// Fall through to gateway.json
		}
	}

	const gatewayPath = join(getMagpieConfigDir(), "gateway.json");
	try {
		if (existsSync(gatewayPath)) {
			const gw = JSON.parse(readFileSync(gatewayPath, "utf8")) as { addr?: string };
			if (typeof gw.addr === "string" && gw.addr.trim()) {
				const addr = gw.addr.trim();
				const base = addr.includes("://") ? addr.replace(/\/+$/u, "") : `http://${addr}`;
				return `${base}/v1/magpie/quotas`;
			}
		}
	} catch {
		// Fall through to default local gateway
	}

	return "http://127.0.0.1:3425/v1/magpie/quotas";
}

export function isMagpieModel(provider: string | undefined, baseUrl: string | undefined): boolean {
	if (provider === "magpie" || provider === "magpie-systemone" || provider === "magpie-images") return true;
	if (!baseUrl) return false;
	try {
		const gwPath = join(getMagpieConfigDir(), "gateway.json");
		if (!existsSync(gwPath)) return false;
		const gw = JSON.parse(readFileSync(gwPath, "utf8")) as { addr?: string };
		if (!gw.addr) return false;
		const gwHost = gw.addr.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
		const modelUrl = new URL(baseUrl);
		return modelUrl.host === gwHost;
	} catch {
		return false;
	}
}

export async function fetchMagpieQuotasHttp(
	endpoint: string,
	apiKey: string | undefined,
	signal: AbortSignal,
	timeoutMs = 3_000,
): Promise<MagpieQuotaEntryRaw[]> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;

	const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const res = await fetch(endpoint, { method: "GET", headers, signal: combined, redirect: "error" });
	if (!res.ok) {
		throw new Error(`magpie quotas HTTP ${res.status}`);
	}
	const body = (await res.json()) as { data?: unknown } | unknown[];
	if (Array.isArray(body)) return body as MagpieQuotaEntryRaw[];
	if (body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)) {
		return (body as { data: MagpieQuotaEntryRaw[] }).data;
	}
	return [];
}

/** Read `~/.config/magpie/quotas.json` + `served.json` directly as a zero-subprocess fallback. */
export function readMagpieQuotasFromDisk(configDir = getMagpieConfigDir()): MagpieQuotaEntryRaw[] {
	const quotasPath = join(configDir, "quotas.json");
	if (!existsSync(quotasPath)) return [];

	let rawQuotas: Record<string, MagpieDiskQuotaRecord>;
	try {
		rawQuotas = JSON.parse(readFileSync(quotasPath, "utf8")) as Record<string, MagpieDiskQuotaRecord>;
	} catch {
		return [];
	}

	let served: Record<string, string> = {};
	try {
		const servedPath = join(configDir, "served.json");
		if (existsSync(servedPath)) {
			served = JSON.parse(readFileSync(servedPath, "utf8")) as Record<string, string>;
		}
	} catch {
		// served.json is optional
	}

	// Find most recently served key in served.json
	let latestServedKey: string | undefined;
	let latestServedMs = -1;
	for (const [k, ts] of Object.entries(served)) {
		const ms = parseIsoMs(ts);
		if (ms !== undefined && ms > latestServedMs) {
			latestServedMs = ms;
			latestServedKey = k;
		}
	}

	const entries: MagpieQuotaEntryRaw[] = [];
	for (const [diskKey, record] of Object.entries(rawQuotas)) {
		const q = record?.quota;
		if (!q || typeof q !== "object") continue;

		// Match served.json keys like "codex@ai@viz.moe" or "opencode-go#b1e4bac8e8"
		let lastServedAt: string | undefined;
		let isLast = false;
		const provider = q.provider?.toLowerCase();
		if (provider) {
			for (const [sKey, sTs] of Object.entries(served)) {
				const matchesProvider = sKey.startsWith(`${provider}@`) || sKey.startsWith(`${provider}#`);
				if (!matchesProvider) continue;
				const userMatch = q.user && sKey.includes(q.user);
				const hashPart = diskKey.split(" ").pop()?.slice(0, 10);
				const hashMatch = hashPart && hashPart.length >= 6 && sKey.includes(hashPart);
				if (userMatch || hashMatch) {
					lastServedAt = sTs;
					if (sKey === latestServedKey) isLast = true;
					break;
				}
			}
		}

		entries.push({
			...q,
			lastServedAt: q.lastServedAt ?? lastServedAt,
			last: q.last ?? isLast,
			readAt: q.readAt ?? record.at,
		});
	}

	return entries;
}

function parseModelTarget(modelId: string | undefined): { vendor?: string; slug?: string } {
	if (!modelId) return {};
	const slash = modelId.indexOf("/");
	if (slash <= 0) return { slug: modelId.toLowerCase().replace(/@.*$/, "") };
	const rawVendor = modelId.slice(0, slash).toLowerCase();
	const vendor = VENDOR_ALIASES[rawVendor] ?? rawVendor;
	const slug = modelId
		.slice(slash + 1)
		.toLowerCase()
		.replace(/@.*$/, "");
	return { vendor, slug };
}

function selectPoolForModel(slug: string | undefined, windows: MagpieQuotaWindowRaw[]): MagpieQuotaWindowRaw[] {
	const hasPools = windows.some((w) => typeof w.pool === "string" && w.pool.length > 0);
	if (!hasPools) return windows;

	// Prefer aggregate pool/aside windows (e.g. "Gemini · 5 hours", "Gemini · 7 days") over per-model duplicates
	const asideWindows = windows.filter((w) => w.aside === true);
	const source = asideWindows.length > 0 ? asideWindows : windows;

	if (!slug) return source;
	let wantedPool: string | undefined;
	if (slug.startsWith("gemini")) wantedPool = "gemini";
	else if (slug.startsWith("claude") || slug.startsWith("gpt")) wantedPool = "claude & gpt";

	if (!wantedPool) return source;
	const matched = source.filter((w) => w.pool?.toLowerCase() === wantedPool);
	return matched.length > 0 ? matched : source;
}

function scoreCandidate(entry: MagpieQuotaEntryRaw): number {
	let score = 0;
	if (entry.last === true) score += 1_000_000_000_000;
	const servedMs = parseIsoMs(entry.lastServedAt);
	if (servedMs !== undefined) score += servedMs;
	const readMs = parseIsoMs(entry.readAt);
	if (readMs !== undefined) score += readMs / 1_000_000;
	if ((entry.windows?.length ?? 0) > 0 || entry.balance) score += 1;
	return score;
}

/** Read Magpie routing groups (`group/*`) from `~/.config/magpie/providers.json`. */
export function readMagpieRoutingGroups(configDir = getMagpieConfigDir()): ReadonlyMap<string, MagpieRoutingGroup> {
	const result = new Map<string, MagpieRoutingGroup>();
	const providersPath = join(configDir, "providers.json");
	if (!existsSync(providersPath)) return result;

	try {
		const raw = JSON.parse(readFileSync(providersPath, "utf8")) as {
			groups?: Array<{ id?: unknown; name?: unknown; members?: unknown; hidden?: unknown }>;
		};
		if (!Array.isArray(raw?.groups)) return result;
		for (const g of raw.groups) {
			if (!g || typeof g.id !== "string" || !g.id.trim()) continue;
			const members = Array.isArray(g.members)
				? g.members.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
				: [];
			if (members.length === 0) continue;
			result.set(g.id.trim().toLowerCase(), {
				id: g.id.trim(),
				...(typeof g.name === "string" && g.name.trim() ? { name: g.name.trim() } : {}),
				members,
			});
		}
	} catch {
		// ignore unreadable providers.json
	}
	return result;
}

function parseSoonestResetCardMs(resets: MagpieQuotaEntryRaw["resets"]): number | undefined {
	if (!resets) return undefined;
	const candidates: number[] = [];
	const topUntil = parseIsoMs(resets.until);
	if (topUntil !== undefined) candidates.push(topUntil);
	if (Array.isArray(resets.each)) {
		for (const card of resets.each) {
			const ms = parseIsoMs(card?.until);
			if (ms !== undefined) candidates.push(ms);
		}
	}
	if (candidates.length === 0) return undefined;
	return Math.min(...candidates);
}

function isEntryExhausted(entry: MagpieQuotaEntryRaw): boolean {
	const wins = entry.windows ?? [];
	if (wins.length === 0) return false;
	return wins.some((w) => {
		const rem = typeof w.remaining === "number" ? w.remaining : typeof w.used === "number" ? 100 - w.used : undefined;
		return rem !== undefined && rem <= 0 && w.credits !== true;
	});
}

function entryToSnapshot(
	entry: MagpieQuotaEntryRaw,
	modelSlug: string | undefined,
	viaLastServed: boolean,
	nowMs: number,
): QuotaSnapshot {
	const rawWindows = selectPoolForModel(modelSlug, entry.windows ?? []);
	const seen = new Set<string>();
	const windows: QuotaWindow[] = [];

	for (const raw of rawWindows) {
		const usedRaw = typeof raw.used === "number" && Number.isFinite(raw.used) ? raw.used : undefined;
		const remRaw = typeof raw.remaining === "number" && Number.isFinite(raw.remaining) ? raw.remaining : undefined;
		if (usedRaw === undefined && remRaw === undefined) continue;

		const usedPercent = clampPercent(usedRaw ?? 100 - (remRaw ?? 0));
		const remainingPercent = clampPercent(remRaw ?? 100 - usedPercent);
		const label = normalizeMagpieWindowLabel(raw.name);

		// Deduplicate identical labels (e.g. multiple models sharing one pool window)
		const dedupKey = `${label}:${Math.round(usedPercent)}`;
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);

		let resetsAtMs = parseIsoMs(raw.resetsAt);
		if (resetsAtMs === undefined && typeof raw.resetSecs === "number" && raw.resetSecs > 0) {
			const baseMs = parseIsoMs(entry.readAt) ?? nowMs;
			resetsAtMs = baseMs + raw.resetSecs * 1000;
		}

		windows.push({
			label,
			usedPercent,
			remainingPercent,
			...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
			...(raw.credits === true ? { usingCredits: true } : {}),
			...(typeof raw.display === "string" && raw.display.trim() ? { detail: raw.display.trim() } : {}),
		});
	}

	windows.sort((a, b) => (WINDOW_ORDER[a.label] ?? 50) - (WINDOW_ORDER[b.label] ?? 50));

	const providerId = entry.provider ?? "magpie";
	const providerLabel = providerId;
	const updatedAtMs = parseIsoMs(entry.readAt) ?? nowMs;
	const resetCards = typeof entry.resets?.count === "number" && entry.resets.count > 0 ? entry.resets.count : undefined;
	const resetCardExpiresAtMs = resetCards ? parseSoonestResetCardMs(entry.resets) : undefined;

	return {
		source: "magpie",
		providerId,
		providerLabel,
		...(entry.plan ? { plan: entry.plan } : {}),
		windows,
		...(entry.balance ? { balance: formatMagpieBalance(entry.balance) } : {}),
		...(resetCards !== undefined ? { resetCards } : {}),
		...(resetCardExpiresAtMs !== undefined ? { resetCardExpiresAtMs } : {}),
		updatedAtMs,
		...(viaLastServed ? { viaLastServed: true } : {}),
	};
}

/**
 * Select the most relevant Magpie quota entry for the currently active Pi model.
 * - Direct vendor models (e.g. `codex/gpt-6.2-astra`) match that provider's most recently served account.
 * - Routing groups (`group/*`) resolve against Magpie's configured group members (`providers.json`),
 *   choosing either the member that served the latest request or the first non-exhausted member in priority order,
 *   and never leaking an unrelated provider (e.g. `codex`) into a `deepseek` group.
 */
export function selectMagpieQuota(
	entries: readonly MagpieQuotaEntryRaw[],
	modelId: string | undefined,
	nowMs = Date.now(),
	groups?: ReadonlyMap<string, MagpieRoutingGroup>,
): QuotaSnapshot | undefined {
	if (entries.length === 0) return undefined;

	const { vendor, slug } = parseModelTarget(modelId);

	if (vendor && vendor !== "group") {
		const matched = entries.filter((e) => e.provider?.toLowerCase() === vendor);
		if (matched.length > 0) {
			matched.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
			return entryToSnapshot(matched[0]!, slug, false, nowMs);
		}
		return undefined;
	}

	if (vendor === "group" && slug) {
		const resolvedGroups = groups ?? readMagpieRoutingGroups();
		const group = resolvedGroups.get(slug);
		if (group && group.members.length > 0) {
			// Match members in configured priority order
			const memberCandidates: Array<{ entry: MagpieQuotaEntryRaw; memberSlug?: string }> = [];
			for (const memberId of group.members) {
				const target = parseModelTarget(memberId);
				if (!target.vendor) continue;
				const matchingEntries = entries
					.filter((e) => e.provider?.toLowerCase() === target.vendor)
					.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
				if (matchingEntries[0]) {
					memberCandidates.push({ entry: matchingEntries[0], memberSlug: target.slug });
				}
			}

			if (memberCandidates.length > 0) {
				// Prefer a non-exhausted member that served the latest gateway call, else first non-exhausted member in priority order
				const lastInGroup = memberCandidates.find((c) => c.entry.last === true && !isEntryExhausted(c.entry));
				if (lastInGroup) {
					return entryToSnapshot(lastInGroup.entry, lastInGroup.memberSlug, true, nowMs);
				}
				const firstAvailable = memberCandidates.find((c) => !isEntryExhausted(c.entry)) ?? memberCandidates[0]!;
				return entryToSnapshot(firstAvailable.entry, firstAvailable.memberSlug, true, nowMs);
			}
		}

		// Secondary fallback if group definition is unavailable (e.g. remote Magpie gateway):
		// match any provider whose ID appears as a token in the group name (e.g. "auto-deepseek-flash" -> "deepseek").
		const slugTokens = new Set(slug.split(/[-_/]+/).filter(Boolean));
		const nameMatched = entries
			.filter((e) => {
				const p = e.provider?.toLowerCase();
				return p !== undefined && (slug.includes(p) || slugTokens.has(p));
			})
			.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
		if (nameMatched[0]) {
			return entryToSnapshot(nameMatched[0], slug, true, nowMs);
		}
		return undefined;
	}

	// Unqualified model ID fallback: use last-served entry only when no vendor/group was specified
	const lastExplicit = entries.find((e) => e.last === true);
	if (lastExplicit) {
		return entryToSnapshot(lastExplicit, slug, true, nowMs);
	}

	const withServed = entries
		.filter((e) => parseIsoMs(e.lastServedAt) !== undefined)
		.sort((a, b) => (parseIsoMs(b.lastServedAt) ?? 0) - (parseIsoMs(a.lastServedAt) ?? 0));
	if (withServed[0]) {
		return entryToSnapshot(withServed[0], slug, true, nowMs);
	}

	return undefined;
}
