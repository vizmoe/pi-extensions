import type { QuotaAuthMode, QuotaEndpointStability, QuotaKind } from "../types.ts";

export type CapabilityAcquisition = "hybrid" | "active_poll" | "passive_headers" | "passive_error" | "unsupported";

export interface ProviderModeCapability {
	acquisition: CapabilityAcquisition;
	stability: QuotaEndpointStability;
	kind: QuotaKind | "none";
	/** Concise diagnostic hint surfaced in `/statusline info`. */
	note: string;
}

export interface BuiltinProviderCapabilityEntry {
	/** Compact provider label for narrow statusline segments. */
	label: string;
	/** Per-auth-mode capability overrides. */
	modes: Partial<Record<QuotaAuthMode, ProviderModeCapability>>;
	/** Default capability when an auth mode is not explicitly overridden. */
	defaultMode: ProviderModeCapability;
}

const PASSIVE_RATE_LIMIT: ProviderModeCapability = {
	acquisition: "passive_headers",
	stability: "passive_headers",
	kind: "rate_limit",
	note: "In-band HTTP rate-limit headers (populated after first response)",
};

const PASSIVE_TOKEN_PLAN: ProviderModeCapability = {
	acquisition: "passive_error",
	stability: "passive_error",
	kind: "window_allowance",
	note: "Subscription token plan; captures in-band rate-limit headers and 429 reset windows",
};

const CLOUD_IAM_UNSUPPORTED: ProviderModeCapability = {
	acquisition: "unsupported",
	stability: "none",
	kind: "none",
	note: "Cloud IAM account/project quota (no client-side zero-subprocess balance API)",
};

/**
 * Exhaustive Capability Matrix for every built-in provider shipped with Pi 1.9.0
 * (all 43 `builtinProviders()` + `google-ai-ultra` + built-in `llama.cpp` router).
 * Verified against `@earendil-works/pi-ai` by `tests/quota-builtin.test.ts`.
 */
export const BUILTIN_PROVIDER_CAPABILITIES: Readonly<Record<string, BuiltinProviderCapabilityEntry>> = {
	"openai-codex": {
		label: "codex",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "private_undocumented",
				kind: "window_allowance",
				note: "ChatGPT Codex rolling windows via active poll + passive x-codex-* headers",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "private_undocumented",
			kind: "window_allowance",
			note: "ChatGPT Codex rolling windows via active poll + passive x-codex-* headers",
		},
	},
	openai: {
		label: "openai",
		modes: {
			oauth: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "hybrid",
				note: "Sign in with ChatGPT (direct api.openai.com); captures x-codex-*/x-ratelimit-* headers & 429",
			},
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "OpenAI API key rate-limit headers (x-ratelimit-*-requests/tokens)",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	anthropic: {
		label: "claude",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "private_undocumented",
				kind: "window_allowance",
				note: "Claude OAuth 5h/7d windows via active poll + passive anthropic-ratelimit-unified-* headers",
			},
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "Anthropic API key token-bucket headers (anthropic-ratelimit-*) & spend-cap 429",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"github-copilot": {
		label: "copilot",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "private_undocumented",
				kind: "window_allowance",
				note: "GitHub Copilot monthly premium-interaction entitlement (Enterprise domain aware)",
			},
			api_key: {
				acquisition: "hybrid",
				stability: "private_undocumented",
				kind: "window_allowance",
				note: "GitHub Copilot token monthly premium-interaction entitlement",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "private_undocumented",
			kind: "window_allowance",
			note: "GitHub Copilot monthly premium-interaction entitlement",
		},
	},
	"google-ai-ultra": {
		label: "gemini-u",
		modes: {
			oauth: {
				acquisition: "passive_error",
				stability: "passive_error",
				kind: "window_allowance",
				note: "Google AI Ultra shared monthly allowance; captures reset time on 429 exhaustion",
			},
		},
		defaultMode: {
			acquisition: "passive_error",
			stability: "passive_error",
			kind: "window_allowance",
			note: "Google AI Ultra shared monthly allowance; captures reset time on 429 exhaustion",
		},
	},
	google: {
		label: "gemini",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"google-vertex": {
		label: "vertex",
		modes: { ambient: CLOUD_IAM_UNSUPPORTED, api_key: CLOUD_IAM_UNSUPPORTED },
		defaultMode: CLOUD_IAM_UNSUPPORTED,
	},
	"amazon-bedrock": {
		label: "bedrock",
		modes: { ambient: CLOUD_IAM_UNSUPPORTED, api_key: CLOUD_IAM_UNSUPPORTED },
		defaultMode: CLOUD_IAM_UNSUPPORTED,
	},
	azure: {
		label: "azure",
		modes: {
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "Azure OpenAI / Foundry in-band x-ratelimit-* headers",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"opencode-go": {
		label: "opencode-go",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "window_allowance",
				note: "OpenCode Go rolling/weekly/monthly allowance via /zen/go/v1/usage",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "window_allowance",
			note: "OpenCode Go rolling/weekly/monthly allowance via /zen/go/v1/usage",
		},
	},
	opencode: {
		label: "opencode",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"kimi-coding": {
		label: "kimi",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "window_allowance",
				note: "Kimi Code subscription windows via /coding/v1/usages",
			},
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "window_allowance",
				note: "Kimi Code API key windows via /coding/v1/usages",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "window_allowance",
			note: "Kimi Code windows via /coding/v1/usages",
		},
	},
	zai: {
		label: "zai",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "window_allowance",
				note: "Z.AI GLM Coding Plan (Global) windows via /api/monitor/usage/quota/limit",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "window_allowance",
			note: "Z.AI GLM Coding Plan (Global) windows via /api/monitor/usage/quota/limit",
		},
	},
	"zai-coding-cn": {
		label: "zai-cn",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "window_allowance",
				note: "Z.AI GLM Coding Plan (China) windows via open.bigmodel.cn quota endpoint",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "window_allowance",
			note: "Z.AI GLM Coding Plan (China) windows via open.bigmodel.cn quota endpoint",
		},
	},
	minimax: {
		label: "minimax",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "hybrid",
				note: "MiniMax Token Plan windows or pay-as-you-go balance",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "hybrid",
			note: "MiniMax Token Plan windows or pay-as-you-go balance",
		},
	},
	"minimax-cn": {
		label: "mm-cn",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "hybrid",
				note: "MiniMax China Token Plan windows or CNY account balance",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "hybrid",
			note: "MiniMax China Token Plan windows or CNY account balance",
		},
	},
	xai: {
		label: "xai",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "private_undocumented",
				kind: "hybrid",
				note: "SuperGrok / X Premium billing usage via private proxy + passive headers",
			},
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "xAI API key in-band rate-limit headers",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	meta: {
		label: "meta",
		modes: {
			oauth: PASSIVE_TOKEN_PLAN,
			api_key: PASSIVE_RATE_LIMIT,
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	deepseek: {
		label: "deepseek",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "prepaid_balance",
				note: "DeepSeek prepaid account balance via /user/balance",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "prepaid_balance",
			note: "DeepSeek prepaid account balance via /user/balance",
		},
	},
	openrouter: {
		label: "openrouter",
		modes: {
			oauth: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "hybrid",
				note: "OpenRouter key limit, remaining balance, and daily spend via /api/v1/key",
			},
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "hybrid",
				note: "OpenRouter key limit, remaining balance, and daily spend via /api/v1/key (region aware)",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "hybrid",
			note: "OpenRouter key limit, remaining balance, and daily spend via /api/v1/key",
		},
	},
	moonshotai: {
		label: "moonshot",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "prepaid_balance",
				note: "Moonshot AI (Global) USD balance via /v1/users/me/balance",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "prepaid_balance",
			note: "Moonshot AI (Global) USD balance via /v1/users/me/balance",
		},
	},
	"moonshotai-cn": {
		label: "moon-cn",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "prepaid_balance",
				note: "Moonshot AI (China) CNY balance via /v1/users/me/balance",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "prepaid_balance",
			note: "Moonshot AI (China) CNY balance via /v1/users/me/balance",
		},
	},
	mistral: {
		label: "mistral",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "hybrid",
				note: "Mistral subscription/budget via /v1/billing/* + passive x-ratelimit-* headers",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "hybrid",
			note: "Mistral subscription/budget via /v1/billing/* + passive x-ratelimit-* headers",
		},
	},
	"vercel-ai-gateway": {
		label: "vercel",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "prepaid_balance",
				note: "Vercel AI Gateway USD credit balance via /v1/credits",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "prepaid_balance",
			note: "Vercel AI Gateway USD credit balance via /v1/credits",
		},
	},
	baseten: {
		label: "baseten",
		modes: {
			api_key: {
				acquisition: "hybrid",
				stability: "public_api",
				kind: "spend_accrual",
				note: "Baseten rolling 30-day credit spend via /v1/billing/usage_summary",
			},
		},
		defaultMode: {
			acquisition: "hybrid",
			stability: "public_api",
			kind: "spend_accrual",
			note: "Baseten rolling 30-day credit spend via /v1/billing/usage_summary",
		},
	},
	groq: {
		label: "groq",
		modes: {
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "Groq in-band RPD/TPM rate-limit headers (x-ratelimit-*)",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	cerebras: {
		label: "cerebras",
		modes: {
			api_key: {
				acquisition: "passive_headers",
				stability: "passive_headers",
				kind: "rate_limit",
				note: "Cerebras in-band day/hour/minute rate-limit headers",
			},
		},
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	fireworks: {
		label: "fireworks",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	together: {
		label: "together",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	nvidia: {
		label: "nvidia",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	huggingface: {
		label: "hf",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"cloudflare-workers-ai": {
		label: "cf-ai",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"cloudflare-ai-gateway": {
		label: "cf-gw",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"qwen-token-plan": {
		label: "qwen-tp",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"qwen-token-plan-cn": {
		label: "qwen-cn",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"qwen-token-plan-individual": {
		label: "qwen-ind",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"qwen-token-plan-individual-cn": {
		label: "qwen-icn",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"xiaomi-token-plan-ams": {
		label: "mimo-eu",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"xiaomi-token-plan-sgp": {
		label: "mimo-sg",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	"xiaomi-token-plan-cn": {
		label: "mimo-cn",
		modes: { api_key: PASSIVE_TOKEN_PLAN },
		defaultMode: PASSIVE_TOKEN_PLAN,
	},
	xiaomi: {
		label: "mimo",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"ant-ling": {
		label: "ant-ling",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	radius: {
		label: "radius",
		modes: { oauth: PASSIVE_RATE_LIMIT, api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	typesafe: {
		label: "typesafe",
		modes: { api_key: PASSIVE_RATE_LIMIT },
		defaultMode: PASSIVE_RATE_LIMIT,
	},
	"llama.cpp": {
		label: "llama",
		modes: {},
		defaultMode: {
			acquisition: "unsupported",
			stability: "none",
			kind: "none",
			note: "Local llama.cpp router (no upstream quota)",
		},
	},
};

export function getProviderCapability(providerId: string | undefined): BuiltinProviderCapabilityEntry | undefined {
	if (!providerId) return undefined;
	return BUILTIN_PROVIDER_CAPABILITIES[providerId];
}

export function resolveProviderModeCapability(
	providerId: string | undefined,
	authMode: QuotaAuthMode,
): ProviderModeCapability {
	const entry = getProviderCapability(providerId);
	if (!entry) {
		return {
			acquisition: "passive_headers",
			stability: "passive_headers",
			kind: "rate_limit",
			note: "Custom/unregistered provider (passive HTTP rate-limit headers only)",
		};
	}
	return entry.modes[authMode] ?? entry.defaultMode;
}

export function getProviderShortLabel(providerId: string): string {
	return BUILTIN_PROVIDER_CAPABILITIES[providerId]?.label ?? providerId;
}

/** True when the provider supports active HTTP GET quota polling under the given auth mode and privacy policy. */
export function supportsActiveBuiltinQuota(
	providerId: string | undefined,
	authMode: QuotaAuthMode = "api_key",
	allowPrivateEndpoints = true,
): boolean {
	if (!providerId) return false;
	const cap = resolveProviderModeCapability(providerId, authMode);
	if (cap.acquisition !== "active_poll" && cap.acquisition !== "hybrid") return false;
	if (!allowPrivateEndpoints && cap.stability === "private_undocumented") return false;
	return true;
}

/** True when the provider can consume passive in-band headers or 429 exhaustion signals. */
export function supportsPassiveBuiltinQuota(
	providerId: string | undefined,
	authMode: QuotaAuthMode = "api_key",
): boolean {
	if (!providerId) return false;
	const cap = resolveProviderModeCapability(providerId, authMode);
	return cap.acquisition !== "unsupported";
}

/** True when the provider participates in any built-in quota path (active, passive, or 429 exhaustion). */
export function supportsBuiltinQuota(providerId: string | undefined): boolean {
	if (!providerId) return false;
	const entry = BUILTIN_PROVIDER_CAPABILITIES[providerId];
	if (!entry) return false;
	if (entry.defaultMode.acquisition !== "unsupported") return true;
	return Object.values(entry.modes).some((m) => m !== undefined && m.acquisition !== "unsupported");
}
