import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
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
	routing?: string;
	pick?: string;
	members: string[];
}

export interface MagpieRouteAttribution {
	provider: string;
	providerKeyId?: string;
	servedModel?: string;
	matchedBy: "response_id" | "group_req";
}

const USAGE_TAIL_BYTES = 24 * 1024;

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

	// Compact credit numbers without English suffix: "39322.77 credits" -> "39k"
	const creditsMatch = /^([\d,]+(?:\.\d+)?)\s*credits?$/i.exec(trimmed);
	if (creditsMatch?.[1]) {
		const num = Number(creditsMatch[1].replace(/,/g, ""));
		if (Number.isFinite(num)) {
			return formatCompactNumber(num);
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

export function resolveMagpieModelsEndpoint(modelBaseUrl?: string, configuredUrl?: string | null): string {
	const quotasUrl = resolveMagpieQuotasEndpoint(modelBaseUrl, configuredUrl);
	return quotasUrl.replace(/\/magpie\/quotas$/u, "/models");
}

export async function fetchMagpieFastCapableModelsHttp(
	endpoint: string,
	apiKey: string | undefined,
	signal: AbortSignal,
	timeoutMs = 3_000,
): Promise<ReadonlySet<string>> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;

	const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const res = await fetch(endpoint, { method: "GET", headers, signal: combined, redirect: "error" });
	if (!res.ok) {
		throw new Error(`magpie models HTTP ${res.status}`);
	}
	const body = (await res.json()) as { data?: unknown } | unknown[];
	const list = Array.isArray(body)
		? body
		: body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
			? (body as { data: unknown[] }).data
			: [];
	const supported = new Set<string>();
	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const rec = raw as { id?: unknown; service_tiers?: unknown };
		if (typeof rec.id !== "string" || !rec.id.trim()) continue;
		if (!Array.isArray(rec.service_tiers)) continue;
		const hasFast = rec.service_tiers.some((tier) => {
			if (!tier || typeof tier !== "object") return false;
			const id = (tier as { id?: unknown }).id;
			if (typeof id !== "string") return false;
			const lower = id.trim().toLowerCase();
			return lower === "priority" || lower === "fast";
		});
		if (hasFast) {
			supported.add(rec.id.trim().toLowerCase());
		}
	}
	return supported;
}

/**
 * Read Magpie's per-agent Fast Mode (`service_tier: "priority"`) model picks from
 * `<configDir>/settings.json` (`fastPicks.<agent>`). Pure fs read, fail-open.
 */
export function readMagpieFastPicks(configDir = getMagpieConfigDir(), agent = "pi"): ReadonlySet<string> {
	const settingsPath = join(configDir, "settings.json");
	if (!existsSync(settingsPath)) return new Set();
	try {
		const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as { fastPicks?: unknown };
		const picksObj = raw?.fastPicks;
		if (!picksObj || typeof picksObj !== "object" || Array.isArray(picksObj)) return new Set();
		const list = (picksObj as Record<string, unknown>)[agent];
		if (!Array.isArray(list)) return new Set();
		const out = new Set<string>();
		for (const item of list) {
			if (typeof item === "string" && item.trim().length > 0) {
				out.add(item.trim().toLowerCase());
			}
		}
		return out;
	} catch {
		return new Set();
	}
}

export interface FastModeModelInput {
	provider: string;
	id: string;
	api?: string;
	baseUrl?: string;
	samplingParams?: Record<string, unknown>;
}

export interface ResolvedModelFastMode {
	supported: boolean;
	enabled: boolean;
	source: "magpie" | "model" | "default";
}

/**
 * Determine whether the active Pi model supports Fast Mode (`service_tier: "priority"`)
 * and whether it is currently active via Magpie `fastPicks` or model `samplingParams`.
 */
export function resolveModelFastModeCapability(
	model: FastModeModelInput | undefined,
	magpieFastCapableModels: ReadonlySet<string> | undefined,
	magpieFastPicks: ReadonlySet<string>,
): ResolvedModelFastMode {
	if (!model) {
		return { supported: false, enabled: false, source: "default" };
	}
	const rawTier =
		typeof model.samplingParams?.service_tier === "string"
			? model.samplingParams.service_tier.trim().toLowerCase()
			: undefined;
	const modelHasFastParam = rawTier === "priority" || rawTier === "fast";

	if (isMagpieModel(model.provider, model.baseUrl)) {
		const normId = model.id.trim().toLowerCase();
		const inFastPicks = magpieFastPicks.has(normId);
		const supported =
			magpieFastCapableModels !== undefined
				? magpieFastCapableModels.has(normId) || inFastPicks || modelHasFastParam
				: normId.startsWith("codex/") || inFastPicks || modelHasFastParam;
		return {
			supported,
			enabled: supported && (inFastPicks || modelHasFastParam),
			source: inFastPicks ? "magpie" : modelHasFastParam ? "model" : "magpie",
		};
	}

	const isDirectPriorityTier =
		model.provider === "openai-codex" ||
		model.api === "openai-codex-responses" ||
		(model.provider === "openai" && model.api === "openai-responses");
	const supported = isDirectPriorityTier || modelHasFastParam;
	return {
		supported,
		enabled: modelHasFastParam,
		source: modelHasFastParam ? "model" : "default",
	};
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

		// Match served.json keys like "codex@example.com" or "opencode-go#b1e4bac8e8"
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
			groups?: Array<{
				id?: unknown;
				name?: unknown;
				routing?: unknown;
				pick?: unknown;
				members?: unknown;
			}>;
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
				...(typeof g.routing === "string" && g.routing.trim() ? { routing: g.routing.trim().toLowerCase() } : {}),
				...(typeof g.pick === "string" && g.pick.trim() ? { pick: g.pick.trim() } : {}),
				members,
			});
		}
	} catch {
		// ignore unreadable providers.json
	}
	return result;
}

/**
 * O(1) tail reader over the last 24 KB of `~/.config/magpie/usage.jsonl`.
 * Resolves the exact upstream provider/model Magpie routed a `group/*` request to,
 * preferring an exact `response_id` match from the active Pi session over the most recent
 * request for that group (and preferring `agent === "pi"` over other agents).
 */
export function readRecentMagpieRoute(
	groupModelId: string,
	latestResponseId?: string,
	configDir = getMagpieConfigDir(),
): MagpieRouteAttribution | undefined {
	const usagePath = join(configDir, "usage.jsonl");
	if (!existsSync(usagePath)) return undefined;

	let tailText: string;
	try {
		const size = statSync(usagePath).size;
		if (size <= 0) return undefined;
		const readLen = Math.min(size, USAGE_TAIL_BYTES);
		const startPos = size - readLen;
		const buf = Buffer.allocUnsafe(readLen);
		const fd = openSync(usagePath, "r");
		try {
			const bytesRead = readSync(fd, buf, 0, readLen, startPos);
			tailText = buf.toString("utf8", 0, bytesRead);
		} finally {
			closeSync(fd);
		}
		// Drop truncated leading partial line if we started mid-file
		if (startPos > 0) {
			const firstNl = tailText.indexOf("\n");
			if (firstNl >= 0) tailText = tailText.slice(firstNl + 1);
		}
	} catch {
		return undefined;
	}

	const lines = tailText.split("\n");
	let latestPiGroupMatch: MagpieRouteAttribution | undefined;
	let latestAnyGroupMatch: MagpieRouteAttribution | undefined;
	const targetReq = groupModelId.toLowerCase();

	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		let rec: Record<string, unknown>;
		try {
			rec = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const provider = typeof rec.provider === "string" ? rec.provider.toLowerCase().trim() : undefined;
		if (!provider) continue;
		const providerKeyId = typeof rec.providerKeyId === "string" ? rec.providerKeyId : undefined;
		const servedModel =
			typeof rec.served === "string" ? rec.served : typeof rec.model === "string" ? rec.model : undefined;

		if (latestResponseId && typeof rec.response_id === "string" && rec.response_id === latestResponseId) {
			return { provider, providerKeyId, servedModel, matchedBy: "response_id" };
		}

		if (typeof rec.req === "string" && rec.req.toLowerCase() === targetReq) {
			const candidate: MagpieRouteAttribution = {
				provider,
				providerKeyId,
				servedModel,
				matchedBy: "group_req",
			};
			if (!latestAnyGroupMatch) latestAnyGroupMatch = candidate;
			if (!latestPiGroupMatch && rec.agent === "pi") {
				latestPiGroupMatch = candidate;
				if (!latestResponseId) break;
			}
		}
	}

	return latestPiGroupMatch ?? latestAnyGroupMatch;
}

/** Recursively expand nested `group/*` members with cycle protection. */
function expandGroupMembers(
	groupId: string,
	groups: ReadonlyMap<string, MagpieRoutingGroup>,
	visited = new Set<string>(),
): string[] {
	const key = groupId.toLowerCase();
	if (visited.has(key)) return [];
	visited.add(key);

	const group = groups.get(key);
	if (!group) return [];

	if (group.routing === "manual" && group.pick) {
		const pickTarget = parseModelTarget(group.pick);
		if (pickTarget.vendor === "group" && pickTarget.slug) {
			return expandGroupMembers(pickTarget.slug, groups, visited);
		}
		return [group.pick];
	}

	const out: string[] = [];
	for (const member of group.members) {
		const target = parseModelTarget(member);
		if (target.vendor === "group" && target.slug) {
			out.push(...expandGroupMembers(target.slug, groups, visited));
		} else {
			out.push(member);
		}
	}
	return out;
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
			discipline: label === "1M" || label === "1d" ? "fixed" : "rolling",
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
	const formattedBalance = formatMagpieBalance(entry.balance);

	return {
		source: "magpie",
		providerId,
		providerLabel,
		kind:
			windows.length > 0 && formattedBalance ? "hybrid" : windows.length > 0 ? "window_allowance" : "prepaid_balance",
		acquisition: "magpie",
		...(entry.plan ? { plan: entry.plan } : {}),
		windows,
		...(formattedBalance ? { balance: formattedBalance } : {}),
		...(resetCards !== undefined ? { resetCards } : {}),
		...(resetCardExpiresAtMs !== undefined ? { resetCardExpiresAtMs } : {}),
		updatedAtMs,
		...(viaLastServed ? { viaLastServed: true } : {}),
	};
}

export interface SelectMagpieQuotaOptions {
	nowMs?: number;
	groups?: ReadonlyMap<string, MagpieRoutingGroup>;
	latestResponseId?: string;
	routeAttribution?: MagpieRouteAttribution | null;
}

/**
 * Select the most relevant Magpie quota entry for the currently active Pi model.
 * - Direct vendor models (e.g. `codex/gpt-6.2-astra`) match that provider's most recently served account.
 * - Routing groups (`group/*`) expand all configured members (`providers.json`), honor `routing=manual` (`pick`),
 *   identify the actually routed upstream via `usage.jsonl` (`response_id` / recent group call) or `lastServedAt`,
 *   and attach remaining group members as `groupPeers` so dynamic routing groups show full visibility.
 */
export function selectMagpieQuota(
	entries: readonly MagpieQuotaEntryRaw[],
	modelId: string | undefined,
	nowMsOrOpts: number | SelectMagpieQuotaOptions = Date.now(),
	legacyGroups?: ReadonlyMap<string, MagpieRoutingGroup>,
): QuotaSnapshot | undefined {
	if (entries.length === 0) return undefined;

	const opts: SelectMagpieQuotaOptions =
		typeof nowMsOrOpts === "number" ? { nowMs: nowMsOrOpts, groups: legacyGroups } : nowMsOrOpts;
	const nowMs = opts.nowMs ?? Date.now();
	const { vendor, slug } = parseModelTarget(modelId);

	if (vendor && vendor !== "group") {
		const matched = entries.filter((e) => e.provider?.toLowerCase() === vendor);
		if (matched.length > 0) {
			matched.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
			return entryToSnapshot(matched[0]!, slug, false, nowMs);
		}
		return undefined;
	}

	if (vendor === "group" && slug && modelId) {
		const resolvedGroups = opts.groups ?? readMagpieRoutingGroups();
		const group = resolvedGroups.get(slug);
		const expandedMembers = group ? expandGroupMembers(slug, resolvedGroups) : [];
		const isManualPick = group?.routing === "manual" && Boolean(group.pick);

		if (expandedMembers.length > 0) {
			// Deduplicate unique member vendors while preserving order
			const seenVendors = new Set<string>();
			const memberCandidates: Array<{ vendor: string; entry: MagpieQuotaEntryRaw; memberSlug?: string }> = [];
			for (const memberId of expandedMembers) {
				const target = parseModelTarget(memberId);
				if (!target.vendor || seenVendors.has(target.vendor)) continue;
				const matchingEntries = entries
					.filter((e) => e.provider?.toLowerCase() === target.vendor)
					.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
				if (matchingEntries[0]) {
					seenVendors.add(target.vendor);
					memberCandidates.push({ vendor: target.vendor, entry: matchingEntries[0], memberSlug: target.slug });
				}
			}

			if (memberCandidates.length > 0) {
				// Pick which member is currently primary:
				// 1. Manual pick -> sole member
				// 2. Actual route attribution from usage.jsonl (exact response_id or latest call to this group)
				// 3. Most recently served non-exhausted member within this group (lastServedAt / last)
				// 4. First non-exhausted member in group definition
				let primaryIdx = 0;
				if (!isManualPick) {
					const route =
						opts.routeAttribution === undefined
							? readRecentMagpieRoute(modelId, opts.latestResponseId)
							: (opts.routeAttribution ?? undefined);
					const attributedIdx = route ? memberCandidates.findIndex((c) => c.vendor === route.provider) : -1;

					if (attributedIdx >= 0) {
						primaryIdx = attributedIdx;
					} else {
						let bestServedIdx = -1;
						let bestServedMs = -1;
						for (let i = 0; i < memberCandidates.length; i++) {
							const c = memberCandidates[i]!;
							if (isEntryExhausted(c.entry)) continue;
							const servedMs = parseIsoMs(c.entry.lastServedAt) ?? -1;
							if (c.entry.last === true) {
								bestServedIdx = i;
								break;
							}
							if (servedMs > bestServedMs) {
								bestServedMs = servedMs;
								bestServedIdx = i;
							}
						}
						if (bestServedIdx >= 0) {
							primaryIdx = bestServedIdx;
						} else {
							const firstAvail = memberCandidates.findIndex((c) => !isEntryExhausted(c.entry));
							if (firstAvail >= 0) primaryIdx = firstAvail;
						}
					}
				}

				const primary = memberCandidates[primaryIdx]!;
				const primarySnap = entryToSnapshot(primary.entry, primary.memberSlug, !isManualPick, nowMs);
				if (!isManualPick && memberCandidates.length > 1) {
					const peers: QuotaSnapshot[] = [];
					for (let i = 0; i < memberCandidates.length; i++) {
						if (i === primaryIdx) continue;
						const c = memberCandidates[i]!;
						peers.push(entryToSnapshot(c.entry, c.memberSlug, false, nowMs));
					}
					if (peers.length > 0) primarySnap.groupPeers = peers;
				}
				return primarySnap;
			}
		}

		// Secondary fallback if providers.json is unavailable (e.g. remote Magpie gateway):
		// try usage.jsonl route attribution or provider token matching in the group name.
		const route =
			opts.routeAttribution === undefined
				? readRecentMagpieRoute(modelId, opts.latestResponseId)
				: (opts.routeAttribution ?? undefined);
		if (route) {
			const matched = entries
				.filter((e) => e.provider?.toLowerCase() === route.provider)
				.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
			if (matched[0]) return entryToSnapshot(matched[0], route.servedModel ?? slug, true, nowMs);
		}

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

	// Unqualified model ID fallback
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
