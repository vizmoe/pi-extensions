import type { AnyModel, Usage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import { type BuiltinProvider, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

/**
 * Built-in subscription catalogs in Pi 1.9.0 whose model definitions intentionally carry
 * all-zero `cost` rates, mapped to ordered pay-as-you-go reference catalogs already
 * shipped inside `@earendil-works/pi-ai` (zero hand-maintained price tables).
 */
const ZERO_COST_REFERENCE_PROVIDERS: Readonly<Record<string, readonly BuiltinProvider[]>> = {
	"google-ai-ultra": ["google", "google-vertex", "opencode"],
	"xiaomi-token-plan-ams": ["xiaomi", "openrouter", "opencode-go"],
	"xiaomi-token-plan-sgp": ["xiaomi", "openrouter", "opencode-go"],
	"xiaomi-token-plan-cn": ["xiaomi", "openrouter", "opencode-go"],
	"qwen-token-plan": [
		"deepseek",
		"zai",
		"moonshotai",
		"opencode",
		"opencode-go",
		"openrouter",
		"vercel-ai-gateway",
		"baseten",
	],
	"qwen-token-plan-cn": [
		"deepseek",
		"zai-coding-cn",
		"zai",
		"moonshotai-cn",
		"moonshotai",
		"opencode",
		"opencode-go",
		"openrouter",
		"vercel-ai-gateway",
		"baseten",
	],
	"qwen-token-plan-individual": [
		"deepseek",
		"zai",
		"moonshotai",
		"opencode",
		"opencode-go",
		"openrouter",
		"vercel-ai-gateway",
		"baseten",
	],
	"qwen-token-plan-individual-cn": [
		"deepseek",
		"zai-coding-cn",
		"zai",
		"moonshotai-cn",
		"moonshotai",
		"opencode",
		"opencode-go",
		"openrouter",
		"vercel-ai-gateway",
		"baseten",
	],
};

export const ZERO_COST_SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(
	Object.keys(ZERO_COST_REFERENCE_PROVIDERS),
);

interface ProviderCatalogIndex {
	exact: Map<string, AnyModel>;
	byTail: Map<string, AnyModel>;
}

const providerIndexCache = new Map<BuiltinProvider, ProviderCatalogIndex>();
const resolvedModelCache = new Map<string, AnyModel | null>();

function hasNonZeroCost(model: AnyModel): boolean {
	return (
		(model.cost?.input ?? 0) > 0 ||
		(model.cost?.output ?? 0) > 0 ||
		(model.cost?.cacheRead ?? 0) > 0 ||
		(model.cost?.cacheWrite ?? 0) > 0
	);
}

function normalizeTailSlug(modelId: string): string {
	const slash = modelId.lastIndexOf("/");
	const tail = slash >= 0 ? modelId.slice(slash + 1) : modelId;
	return tail.trim().toLowerCase();
}

function getProviderCatalogIndex(provider: BuiltinProvider): ProviderCatalogIndex {
	let cached = providerIndexCache.get(provider);
	if (!cached) {
		const exact = new Map<string, AnyModel>();
		const byTail = new Map<string, AnyModel>();
		for (const model of getBuiltinModels(provider)) {
			if (!hasNonZeroCost(model)) continue;
			if (!exact.has(model.id)) exact.set(model.id, model);
			const tail = normalizeTailSlug(model.id);
			if (tail && !byTail.has(tail)) byTail.set(tail, model);
		}
		cached = { exact, byTail };
		providerIndexCache.set(provider, cached);
	}
	return cached;
}

/**
 * Look up a non-zero priced reference model from `@earendil-works/pi-ai`'s built-in catalogs
 * for a zero-cost subscription provider/model pair. Returns `undefined` for non-subscription
 * providers (so local models and explicit free tiers stay `$0`).
 */
export function resolveZeroCostReferenceModel(
	providerId: string | undefined,
	modelId: string | undefined,
): AnyModel | undefined {
	if (!providerId || !modelId) return undefined;
	const refProviders = ZERO_COST_REFERENCE_PROVIDERS[providerId];
	if (!refProviders) return undefined;

	const cacheKey = `${providerId}/${modelId}`;
	if (resolvedModelCache.has(cacheKey)) {
		return resolvedModelCache.get(cacheKey) ?? undefined;
	}

	// Pass 1: exact model ID match in priority order
	for (const refProvider of refProviders) {
		const hit = getProviderCatalogIndex(refProvider).exact.get(modelId);
		if (hit) {
			resolvedModelCache.set(cacheKey, hit);
			return hit;
		}
	}

	// Pass 2: normalized trailing slug match (e.g. "qwen3.7-max" <-> "qwen/qwen3.7-max")
	const tail = normalizeTailSlug(modelId);
	if (tail) {
		for (const refProvider of refProviders) {
			const hit = getProviderCatalogIndex(refProvider).byTail.get(tail);
			if (hit) {
				resolvedModelCache.set(cacheKey, hit);
				return hit;
			}
		}
	}

	resolvedModelCache.set(cacheKey, null);
	return undefined;
}

export interface ResolvedUsageCost {
	cost: number;
	estimated: boolean;
}

/**
 * Resolve effective USD spend for a Pi `Usage` object:
 * - Preserves any positive `usage.cost.total` verbatim (`estimated: false`).
 * - When `usage.cost.total <= 0` with non-zero tokens on a zero-priced built-in subscription
 *   catalog, computes the API-equivalent value via Pi's own `calculateCost()` against the
 *   matching built-in pay-as-you-go catalog model (never mutating `usage`).
 */
export function resolveEffectiveUsageCost(
	usage: Usage | undefined,
	providerId?: string,
	modelId?: string,
): ResolvedUsageCost {
	if (!usage) return { cost: 0, estimated: false };

	const reported =
		typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total) && usage.cost.total > 0
			? usage.cost.total
			: 0;
	if (reported > 0) {
		return { cost: reported, estimated: false };
	}

	const input = typeof usage.input === "number" && Number.isFinite(usage.input) && usage.input > 0 ? usage.input : 0;
	const output =
		typeof usage.output === "number" && Number.isFinite(usage.output) && usage.output > 0 ? usage.output : 0;
	const cacheRead =
		typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) && usage.cacheRead > 0
			? usage.cacheRead
			: 0;
	const cacheWrite =
		typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) && usage.cacheWrite > 0
			? usage.cacheWrite
			: 0;
	const totalTokens = input + output + cacheRead + cacheWrite;
	if (totalTokens <= 0) {
		return { cost: 0, estimated: false };
	}

	const refModel = resolveZeroCostReferenceModel(providerId, modelId);
	if (!refModel) {
		return { cost: 0, estimated: false };
	}

	// Clone usage before calling calculateCost (Pi's calculateCost mutates usage.cost in place)
	const clone: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(usage.cacheWrite1h !== undefined ? { cacheWrite1h: usage.cacheWrite1h } : {}),
		...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
		...(usage.imageOutput !== undefined ? { imageOutput: usage.imageOutput } : {}),
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const computed = calculateCost(refModel, clone);
	const total =
		typeof computed.total === "number" && Number.isFinite(computed.total) && computed.total > 0 ? computed.total : 0;
	return total > 0 ? { cost: total, estimated: true } : { cost: 0, estimated: false };
}
