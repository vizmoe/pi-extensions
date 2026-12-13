import { existsSync, type FSWatcher, watch } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { QuotaAuthMode, QuotaDiagnostic, QuotaSnapshot, StatuslineConfig } from "../types.ts";
import { detectModelAuthMode, fetchBuiltinProviderQuotaDetailed, resolveBuiltinRequestAuth } from "./builtin.ts";
import {
	resolveProviderModeCapability,
	supportsActiveBuiltinQuota,
	supportsBuiltinQuota,
	supportsPassiveBuiltinQuota,
} from "./capabilities.ts";
import {
	fetchMagpieFastCapableModelsHttp,
	fetchMagpieQuotasHttp,
	getMagpieConfigDir,
	isMagpieModel,
	type MagpieQuotaEntryRaw,
	readMagpieQuotasFromDisk,
	resolveMagpieModelsEndpoint,
	resolveMagpieQuotasEndpoint,
	selectMagpieQuota,
} from "./magpie.ts";
import { parsePassiveResponseQuota, reconcileQuotaSnapshots } from "./passive.ts";
import { buildPartitionKey, computeNegativeCacheTtlMs, QuotaCircuitBreaker } from "./resilience.ts";
import { DEFAULT_FETCH_LEASE_TTL_MS, SharedQuotaCache } from "./shared-cache.ts";

const POST_TURN_COOLDOWN_MS = 12_000;
const FOCUS_REVALIDATE_STALE_MS = 15_000;
const FOCUS_REVALIDATE_DEBOUNCE_MS = 5_000;
const SHARED_CACHE_RECENT_MS = 5_000;
const MAGPIE_USAGE_WATCH_MIN_GAP_MS = 8_000;
const BLURRED_POLL_MULTIPLIER = 3;
const TOKEN_BUCKET_REFILLED_GRACE_MS = 15_000;

export interface QuotaManagerDiagnostics {
	activeWatchers: number;
	activeTimers: number;
	cacheDir: string;
	lastError?: string;
	diagnostic: QuotaDiagnostic | undefined;
}

interface QuotaContextInput {
	model: Model<Api> | undefined;
	modelRegistry: ModelRegistry;
	latestResponseId?: string;
}

/**
 * Unified, zero-subprocess Hybrid Quota Telemetry manager supporting native Magpie
 * (HTTP gateway + disk fallback + live fs.watch) and all Pi 1.9.0 built-in providers
 * via Active Polling, Passive In-Band Header/429 Extraction, Partition-Key isolation,
 * per-key monotonic cross-process caching, Negative Caching, and Circuit Breaking.
 */
export class QuotaManager {
	private snapshot: QuotaSnapshot | undefined;
	private magpieEntries: MagpieQuotaEntryRaw[] | undefined;
	private magpieFastCapableModels: ReadonlySet<string> | undefined;
	private magpieModelsEndpoint = "";
	private activeTargetKey = "";
	private activePartitionKey = "";
	private readonly resolvedPartitionKeys = new Map<string, { key: string; authMode: QuotaAuthMode }>();
	private readonly lastSchemaDriftAt = new Map<string, number>();
	private lastFetchAtMs = 0;
	private lastFocusRevalidateAtMs = 0;
	private focused = true;
	private inFlightController: AbortController | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private postTurnTimer: ReturnType<typeof setTimeout> | undefined;
	private magpieWatcher: FSWatcher | undefined;
	private watcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private usageWatcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private settingsWatcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private sharedCacheWatcher: FSWatcher | undefined;
	private sharedCacheDebounce: ReturnType<typeof setTimeout> | undefined;
	private contextProvider: (() => QuotaContextInput) | undefined;
	private lastError: string | undefined;
	private disposed = false;

	private readonly sharedCache: SharedQuotaCache;
	private readonly circuitBreaker: QuotaCircuitBreaker;
	private readonly getConfig: () => StatuslineConfig["quota"];
	private readonly onChange: (snapshot: QuotaSnapshot | undefined) => void;
	private readonly onMagpieMetaChange: (() => void) | undefined;

	constructor(options: {
		getConfig: () => StatuslineConfig["quota"];
		onChange: (snapshot: QuotaSnapshot | undefined) => void;
		onMagpieMetaChange?: () => void;
		sharedCacheDir?: string;
		circuitBreaker?: QuotaCircuitBreaker;
	}) {
		this.getConfig = options.getConfig;
		this.onChange = options.onChange;
		this.onMagpieMetaChange = options.onMagpieMetaChange;
		this.sharedCache = new SharedQuotaCache(options.sharedCacheDir);
		this.circuitBreaker = options.circuitBreaker ?? new QuotaCircuitBreaker();
	}

	getSnapshot(): QuotaSnapshot | undefined {
		return this.snapshot;
	}

	getMagpieFastCapableModels(): ReadonlySet<string> | undefined {
		return this.magpieFastCapableModels;
	}

	isFocused(): boolean {
		return this.focused;
	}

	/** Structured diagnostic summary for `/statusline info` and debugging. */
	getDiagnostic(nowMs = Date.now()): QuotaDiagnostic | undefined {
		if (!this.contextProvider) return undefined;
		const { model, modelRegistry } = this.contextProvider();
		if (!model) return undefined;
		if (isMagpieModel(model.provider, model.baseUrl)) {
			return {
				providerId: model.provider,
				authMode: "api_key",
				capabilityAcquisition: "active_poll",
				stability: "public_api",
				note: "Magpie local gateway + disk fallback",
				...(this.snapshot?.acquisition ? { activeAcquisition: this.snapshot.acquisition } : {}),
			};
		}

		const authMode = detectModelAuthMode(modelRegistry, model);
		const cap = resolveProviderModeCapability(model.provider, authMode);
		const pKey = this.currentPartitionKey(model, authMode);
		const cb = this.circuitBreaker.getState(pKey, nowMs);
		const neg = this.sharedCache.readNegative(pKey, nowMs);
		const driftMs = this.lastSchemaDriftAt.get(pKey);

		return {
			providerId: model.provider,
			authMode,
			partitionKey: pKey,
			capabilityAcquisition: cap.acquisition,
			stability: cap.stability,
			note: cap.note,
			circuitState: cb.state,
			...(cb.reopensAtMs !== undefined && cb.state === "open" ? { circuitReopensAtMs: cb.reopensAtMs } : {}),
			...(neg ? { negativeKind: neg.kind, negativeUntilMs: neg.untilMs } : {}),
			...(driftMs !== undefined ? { lastSchemaDriftAtMs: driftMs } : {}),
			...(this.snapshot?.acquisition ? { activeAcquisition: this.snapshot.acquisition } : {}),
		};
	}

	/** Lightweight resource + diagnostic summary for `/statusline info` and debugging. */
	getDiagnostics(nowMs = Date.now()): QuotaManagerDiagnostics {
		const activeWatchers = (this.magpieWatcher ? 1 : 0) + (this.sharedCacheWatcher ? 1 : 0);
		const activeTimers = [
			this.pollTimer,
			this.postTurnTimer,
			this.watcherDebounce,
			this.usageWatcherDebounce,
			this.settingsWatcherDebounce,
			this.sharedCacheDebounce,
		].filter(Boolean).length;
		return {
			activeWatchers,
			activeTimers,
			cacheDir: this.sharedCache.getCacheDir(),
			...(this.lastError ? { lastError: this.lastError } : {}),
			diagnostic: this.getDiagnostic(nowMs),
		};
	}

	start(contextProvider: () => QuotaContextInput): void {
		this.contextProvider = contextProvider;
		this.disposed = false;
		this.syncModel(true);
		this.setupPollTimer();
	}

	syncModel(forceFetch = false): void {
		if (this.disposed || !this.contextProvider) return;
		const cfg = this.getConfig();
		if (!cfg.enabled) {
			this.clearWatchers();
			this.updateSnapshot(undefined);
			return;
		}

		const { model, modelRegistry, latestResponseId } = this.contextProvider();
		const targetKey = model ? `${model.provider}/${model.id}` : "";
		const targetChanged = targetKey !== this.activeTargetKey;
		this.activeTargetKey = targetKey;
		if (targetChanged) {
			this.lastError = undefined;
		}

		if (!model) {
			this.clearWatchers();
			this.updateSnapshot(undefined);
			return;
		}

		const magpieActive = isMagpieModel(model.provider, model.baseUrl);
		if (magpieActive) {
			this.clearSharedCacheWatcher();
			this.ensureMagpieWatcher();
			if (this.magpieEntries) {
				this.updateSnapshot(selectMagpieQuota(this.magpieEntries, model.id, { nowMs: Date.now(), latestResponseId }));
			} else {
				const diskEntries = readMagpieQuotasFromDisk();
				if (diskEntries.length > 0) {
					this.magpieEntries = diskEntries;
					this.updateSnapshot(selectMagpieQuota(diskEntries, model.id, { nowMs: Date.now(), latestResponseId }));
				}
			}
			if (forceFetch || targetChanged) {
				void this.refresh(true);
			}
			return;
		}

		this.clearMagpieWatcher();
		const authMode = detectModelAuthMode(modelRegistry, model);

		if (!supportsBuiltinQuota(model.provider) && !supportsPassiveBuiltinQuota(model.provider, authMode)) {
			this.clearSharedCacheWatcher();
			this.abortInFlight();
			this.updateSnapshot(undefined);
			return;
		}

		const cap = resolveProviderModeCapability(model.provider, authMode);
		if (cap.acquisition === "unsupported") {
			this.clearSharedCacheWatcher();
			this.abortInFlight();
			this.updateSnapshot(undefined);
			return;
		}

		this.ensureSharedCacheWatcher();
		const cacheKey = this.currentPartitionKey(model, authMode);
		this.activePartitionKey = cacheKey;
		const nowMs = Date.now();
		const cached = this.sharedCache.readEntry(cacheKey, nowMs);
		const canActive = supportsActiveBuiltinQuota(model.provider, authMode, cfg.allowPrivateEndpoints);

		if (targetChanged) {
			this.abortInFlight();
			if (cached) {
				this.lastFetchAtMs = cached.fetchedAtMs;
				this.updateSnapshot(cached.snapshot);
				const minIntervalMs = cfg.builtinRefreshSec * 1000;
				if (canActive && (forceFetch || nowMs - cached.fetchedAtMs >= minIntervalMs * 0.8)) {
					void this.refresh(false);
				}
			} else {
				this.lastFetchAtMs = 0;
				this.updateSnapshot(undefined);
				if (canActive) {
					void this.refresh(true);
				}
			}
		} else if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
			this.lastFetchAtMs = cached.fetchedAtMs;
			this.updateSnapshot(cached.snapshot);
			if (forceFetch && canActive) void this.refresh(false);
		} else if (forceFetch && canActive) {
			void this.refresh(true);
		}
	}

	/**
	 * Passive in-band observation hook wired to `after_provider_response`.
	 * Extracts rate-limit headers, unified OAuth headers, and 429 reset windows with zero extra requests.
	 */
	observeProviderResponse(
		model: Model<Api> | undefined,
		status: number,
		headers: Record<string, string> | undefined,
		nowMs = Date.now(),
	): void {
		if (this.disposed || !this.contextProvider || !this.getConfig().enabled || !model) return;
		if (isMagpieModel(model.provider, model.baseUrl)) return;

		const { model: activeModel, modelRegistry } = this.contextProvider();
		if (!activeModel || activeModel.provider !== model.provider) return;

		const authMode = detectModelAuthMode(modelRegistry, model);
		if (!supportsPassiveBuiltinQuota(model.provider, authMode)) return;

		// A successful 2xx response clears any prior passive_error exhaustion for the same provider
		if (
			status >= 200 &&
			status < 300 &&
			this.snapshot?.providerId === model.provider &&
			this.snapshot.acquisition === "passive_error" &&
			this.snapshot.exhausted
		) {
			this.updateSnapshot(undefined);
		}

		const parsed = parsePassiveResponseQuota({
			providerId: model.provider,
			authMode,
			status,
			headers,
			nowMs,
		});
		if (!parsed) return;

		const pKey = this.currentPartitionKey(model, authMode, parsed.serverPartitionHint);
		this.applyPassiveSnapshot(model, authMode, pKey, parsed.snapshot, nowMs);
	}

	/**
	 * Passive assistant error hook wired to `message_end` when `stopReason === "error"`.
	 * Captures allowance/spend-cap exhaustion messages such as Google AI Ultra monthly limit resets.
	 */
	observeProviderError(model: Model<Api> | undefined, errorMessage: string | undefined, nowMs = Date.now()): void {
		if (this.disposed || !this.contextProvider || !this.getConfig().enabled || !model || !errorMessage) return;
		if (isMagpieModel(model.provider, model.baseUrl)) return;

		const { model: activeModel, modelRegistry } = this.contextProvider();
		if (!activeModel || activeModel.provider !== model.provider) return;

		const authMode = detectModelAuthMode(modelRegistry, model);
		if (!supportsPassiveBuiltinQuota(model.provider, authMode)) return;

		const parsed = parsePassiveResponseQuota({
			providerId: model.provider,
			authMode,
			errorMessage,
			nowMs,
		});
		if (!parsed) return;

		const pKey = this.currentPartitionKey(model, authMode);
		this.applyPassiveSnapshot(model, authMode, pKey, parsed.snapshot, nowMs);
	}

	/** Re-project cached Magpie quotas locally using the latest session responseId / usage.jsonl tail (no HTTP call). */
	reprojectMagpieRoute(): void {
		if (this.disposed || !this.contextProvider || !this.magpieEntries) return;
		const { model, latestResponseId } = this.contextProvider();
		if (!model || !isMagpieModel(model.provider, model.baseUrl)) return;
		this.updateSnapshot(selectMagpieQuota(this.magpieEntries, model.id, { nowMs: Date.now(), latestResponseId }));
	}

	/** Track terminal focus state (DECSET 1004). Blurred panes throttle background polls while keeping fs.watch instant. */
	setFocused(focused: boolean, nowMs = Date.now()): void {
		if (this.disposed) return;
		const wasFocused = this.focused;
		this.focused = focused;
		if (focused && !wasFocused) {
			this.notifyFocusGained(nowMs);
		}
	}

	/**
	 * Revalidate on focus / idle resume using stale-while-revalidate:
	 * immediately adopt any fresher cross-session cache on disk, then refresh asynchronously if stale.
	 */
	notifyFocusGained(nowMs = Date.now()): void {
		this.focused = true;
		if (this.disposed || !this.contextProvider || !this.getConfig().enabled) return;
		const { model, modelRegistry, latestResponseId } = this.contextProvider();
		if (!model) return;

		const cfg = this.getConfig();
		if (isMagpieModel(model.provider, model.baseUrl)) {
			const diskEntries = readMagpieQuotasFromDisk();
			if (diskEntries.length > 0) {
				this.magpieEntries = diskEntries;
				this.updateSnapshot(selectMagpieQuota(diskEntries, model.id, { nowMs, latestResponseId }));
			}
		} else {
			const authMode = detectModelAuthMode(modelRegistry, model);
			const pKey = this.currentPartitionKey(model, authMode);
			const cached = this.sharedCache.readEntry(pKey, nowMs);
			if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
				this.lastFetchAtMs = cached.fetchedAtMs;
				this.updateSnapshot(cached.snapshot);
			}
			if (!supportsActiveBuiltinQuota(model.provider, authMode, cfg.allowPrivateEndpoints)) {
				return;
			}
		}

		if (
			nowMs - this.lastFetchAtMs >= FOCUS_REVALIDATE_STALE_MS &&
			nowMs - this.lastFocusRevalidateAtMs >= FOCUS_REVALIDATE_DEBOUNCE_MS
		) {
			this.lastFocusRevalidateAtMs = nowMs;
			void this.refresh(true);
		}
	}

	/** Trigger a rate-limited refresh after a completed turn so quota reflects recent usage. */
	notifyTurnSettled(): void {
		if (this.disposed || !this.getConfig().enabled || !this.contextProvider) return;
		const { model, modelRegistry } = this.contextProvider();
		if (!model) return;
		if (!isMagpieModel(model.provider, model.baseUrl)) {
			const authMode = detectModelAuthMode(modelRegistry, model);
			if (!supportsActiveBuiltinQuota(model.provider, authMode, this.getConfig().allowPrivateEndpoints)) {
				return;
			}
		}
		const now = Date.now();
		if (now - this.lastFetchAtMs < POST_TURN_COOLDOWN_MS) return;
		if (this.postTurnTimer) clearTimeout(this.postTurnTimer);
		this.postTurnTimer = setTimeout(() => {
			this.postTurnTimer = undefined;
			if (!this.disposed) void this.refresh(true);
		}, 1_500);
		this.postTurnTimer.unref?.();
	}

	/**
	 * Called periodically by the countdown ticker:
	 * - Fixed/rolling windows crossing `resetsAtMs` trigger an immediate active refresh.
	 * - Expired `passive_error` exhaustions clear automatically once their reset time passes.
	 * - Pure `token_bucket` rate-limit windows expire quietly after refilling (never triggering active GETs).
	 */
	checkExpiredWindows(nowMs: number): void {
		if (this.disposed || !this.snapshot) return;

		// Expired 429 exhaustion window -> clear so UI stops claiming 0% after reset
		if (
			this.snapshot.acquisition === "passive_error" &&
			this.snapshot.exhausted &&
			this.snapshot.windows.length > 0 &&
			this.snapshot.windows.every((w) => w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs)
		) {
			this.updateSnapshot(undefined);
			return;
		}

		// Pure token_bucket rate-limit reading whose buckets have all refilled -> clear quietly
		if (
			this.snapshot.kind === "rate_limit" &&
			this.snapshot.acquisition === "passive_headers" &&
			this.snapshot.windows.length > 0 &&
			this.snapshot.windows.every(
				(w) =>
					w.discipline === "token_bucket" &&
					w.resetsAtMs !== undefined &&
					w.resetsAtMs + TOKEN_BUCKET_REFILLED_GRACE_MS <= nowMs,
			)
		) {
			this.updateSnapshot(undefined);
			return;
		}

		const hasExpiredAllowance = this.snapshot.windows.some(
			(w) =>
				w.discipline !== "token_bucket" &&
				w.resetsAtMs !== undefined &&
				w.resetsAtMs <= nowMs &&
				this.snapshot!.updatedAtMs < w.resetsAtMs,
		);
		if (hasExpiredAllowance && nowMs - this.lastFetchAtMs >= POST_TURN_COOLDOWN_MS) {
			void this.refresh(true);
		}
	}

	async refresh(force = false, bypassLease = false): Promise<QuotaSnapshot | undefined> {
		if (this.disposed || !this.contextProvider) return this.snapshot;
		const cfg = this.getConfig();
		if (!cfg.enabled) return undefined;

		const { model, modelRegistry, latestResponseId } = this.contextProvider();
		if (!model) return undefined;

		const magpieActive = isMagpieModel(model.provider, model.baseUrl);
		const baseIntervalMs = (magpieActive ? cfg.magpieRefreshSec : cfg.builtinRefreshSec) * 1000;
		const effectiveIntervalMs = this.focused ? baseIntervalMs : baseIntervalMs * BLURRED_POLL_MULTIPLIER;
		const nowMs = Date.now();

		if (!force && this.lastFetchAtMs > 0 && nowMs - this.lastFetchAtMs < effectiveIntervalMs * 0.8) {
			return this.snapshot;
		}

		if (magpieActive) {
			return this.refreshMagpie(model, modelRegistry, latestResponseId, cfg, nowMs, bypassLease);
		}

		return this.refreshBuiltin(model, modelRegistry, cfg, effectiveIntervalMs, force, bypassLease, nowMs);
	}

	dispose(): void {
		this.disposed = true;
		this.abortInFlight();
		this.clearWatchers();
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (this.postTurnTimer) {
			clearTimeout(this.postTurnTimer);
			this.postTurnTimer = undefined;
		}
		this.contextProvider = undefined;
	}

	private currentPartitionKey(model: Model<Api>, authMode: QuotaAuthMode, serverPartitionHint?: string): string {
		const targetKey = `${model.provider}/${model.id}`;
		const resolved = this.resolvedPartitionKeys.get(targetKey);
		if (resolved && resolved.authMode === authMode && !serverPartitionHint) {
			return resolved.key;
		}
		return buildPartitionKey({
			providerId: model.provider,
			baseUrl: model.baseUrl,
			authMode,
			...(serverPartitionHint ? { serverPartitionHint } : {}),
		});
	}

	private applyPassiveSnapshot(
		model: Model<Api>,
		authMode: QuotaAuthMode,
		partitionKey: string,
		incoming: QuotaSnapshot,
		nowMs: number,
	): void {
		const cfg = this.getConfig();
		const canActive = supportsActiveBuiltinQuota(model.provider, authMode, cfg.allowPrivateEndpoints);
		const cbOpen = this.circuitBreaker.getState(partitionKey, nowMs).state === "open";
		const negActive = this.sharedCache.readNegative(partitionKey, nowMs) !== undefined;
		const activeUnavailable = !canActive || cbOpen || negActive;

		const merged = reconcileQuotaSnapshots(this.snapshot, incoming, { activeUnavailable });
		if (merged === this.snapshot) return;

		this.activePartitionKey = partitionKey;
		const accepted = this.sharedCache.writeEntry(partitionKey, merged, nowMs, false);
		if (accepted) {
			this.lastFetchAtMs = nowMs;
			this.updateSnapshot(merged);
		} else {
			const diskFresher = this.sharedCache.readEntry(partitionKey, nowMs);
			if (diskFresher && diskFresher.fetchedAtMs >= this.lastFetchAtMs) {
				this.lastFetchAtMs = diskFresher.fetchedAtMs;
				this.updateSnapshot(diskFresher.snapshot);
			}
		}
	}

	private async refreshMagpie(
		model: Model<Api>,
		modelRegistry: ModelRegistry,
		latestResponseId: string | undefined,
		cfg: StatuslineConfig["quota"],
		nowMs: number,
		forceModelsRefresh = false,
	): Promise<QuotaSnapshot | undefined> {
		this.abortInFlight();
		const controller = new AbortController();
		this.inFlightController = controller;
		const fetchTargetKey = `${model.provider}/${model.id}`;
		this.lastFetchAtMs = nowMs;

		try {
			const endpoint = resolveMagpieQuotasEndpoint(model.baseUrl, cfg.magpieUrl);
			const modelsEndpoint = resolveMagpieModelsEndpoint(model.baseUrl, cfg.magpieUrl);
			let apiKey: string | undefined = "magpie";
			try {
				const auth = await modelRegistry.getApiKeyAndHeaders(model);
				if (auth.ok && auth.apiKey) apiKey = auth.apiKey;
			} catch {
				// Keep default local magpie key
			}

			const needModels =
				forceModelsRefresh ||
				this.magpieFastCapableModels === undefined ||
				this.magpieModelsEndpoint !== modelsEndpoint;
			const modelsPromise = needModels
				? fetchMagpieFastCapableModelsHttp(modelsEndpoint, apiKey, controller.signal).catch(() => undefined)
				: Promise.resolve(undefined);

			let entries: MagpieQuotaEntryRaw[];
			try {
				entries = await fetchMagpieQuotasHttp(endpoint, apiKey, controller.signal);
				this.lastError = undefined;
			} catch (err) {
				if (controller.signal.aborted) return this.snapshot;
				entries = readMagpieQuotasFromDisk();
				if (entries.length === 0) {
					this.lastError = err instanceof Error ? err.message : String(err);
				} else {
					this.lastError = undefined;
				}
			}

			const fetchedFastModels = await modelsPromise;
			if (controller.signal.aborted || this.disposed || this.activeTargetKey !== fetchTargetKey) {
				return this.snapshot;
			}
			if (fetchedFastModels !== undefined) {
				const prevSig = this.magpieFastCapableModels
					? Array.from(this.magpieFastCapableModels)
							.sort((a, b) => a.localeCompare(b))
							.join(",")
					: undefined;
				const nextSig = Array.from(fetchedFastModels)
					.sort((a, b) => a.localeCompare(b))
					.join(",");
				this.magpieFastCapableModels = fetchedFastModels;
				this.magpieModelsEndpoint = modelsEndpoint;
				if (prevSig !== nextSig) {
					this.onMagpieMetaChange?.();
				}
			}
			this.magpieEntries = entries;
			const next = selectMagpieQuota(entries, model.id, { nowMs: Date.now(), latestResponseId });
			this.updateSnapshot(next);
			return this.snapshot;
		} catch (err) {
			if (!controller.signal.aborted && !this.disposed && this.activeTargetKey === fetchTargetKey) {
				this.lastError = err instanceof Error ? err.message : String(err);
				if (this.snapshot) {
					this.updateSnapshot({ ...this.snapshot, stale: true });
				}
			}
			return this.snapshot;
		} finally {
			if (this.inFlightController === controller) {
				this.inFlightController = undefined;
			}
		}
	}

	private async refreshBuiltin(
		model: Model<Api>,
		modelRegistry: ModelRegistry,
		cfg: StatuslineConfig["quota"],
		effectiveIntervalMs: number,
		force: boolean,
		bypassLease: boolean,
		nowMs: number,
	): Promise<QuotaSnapshot | undefined> {
		const fetchTargetKey = `${model.provider}/${model.id}`;
		const preAuth = await resolveBuiltinRequestAuth(modelRegistry, model).catch(() => undefined);
		if (this.disposed || this.activeTargetKey !== fetchTargetKey) return this.snapshot;

		const authMode = preAuth?.authMode ?? detectModelAuthMode(modelRegistry, model);
		const partitionKey = buildPartitionKey({
			providerId: model.provider,
			baseUrl: preAuth?.baseUrl ?? model.baseUrl,
			authMode,
			credentialFingerprint: preAuth?.credentialFingerprint,
		});
		this.activePartitionKey = partitionKey;
		if (preAuth?.credentialFingerprint) {
			this.resolvedPartitionKeys.set(fetchTargetKey, { key: partitionKey, authMode });
		}

		// Always adopt any fresher cross-process cached snapshot for this exact Partition Key
		const cached = this.sharedCache.readEntry(partitionKey, nowMs);
		if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
			this.lastFetchAtMs = cached.fetchedAtMs;
			this.updateSnapshot(cached.snapshot);
			if (!bypassLease && (!force || nowMs - cached.fetchedAtMs < SHARED_CACHE_RECENT_MS)) {
				return this.snapshot;
			}
			if (!force && nowMs - cached.fetchedAtMs < effectiveIntervalMs * 0.8) {
				return this.snapshot;
			}
		}

		if (!supportsActiveBuiltinQuota(model.provider, authMode, cfg.allowPrivateEndpoints)) {
			return this.snapshot;
		}

		// Respect cross-process Negative Cache and per-partition Circuit Breaker unless manually forced
		if (!bypassLease) {
			const neg = this.sharedCache.readNegative(partitionKey, nowMs);
			if (neg) {
				return this.snapshot;
			}
			if (!this.circuitBreaker.isAttemptAllowed(partitionKey, nowMs, false)) {
				return this.snapshot;
			}
		} else {
			this.sharedCache.clearNegative(partitionKey);
		}

		const releaseLease = bypassLease
			? () => {}
			: this.sharedCache.tryAcquireLease(partitionKey, DEFAULT_FETCH_LEASE_TTL_MS, nowMs);
		if (!releaseLease) {
			return this.snapshot;
		}

		const cancelAttempt = this.circuitBreaker.acquireAttempt(partitionKey, nowMs, bypassLease);
		if (!cancelAttempt) {
			releaseLease();
			return this.snapshot;
		}

		let breakerSettled = false;
		let controller: AbortController | undefined;

		try {
			this.abortInFlight();
			controller = new AbortController();
			this.inFlightController = controller;
			this.lastFetchAtMs = nowMs;

			const outcome = await fetchBuiltinProviderQuotaDetailed(modelRegistry, model, controller.signal, {
				nowMs: Date.now(),
				allowPrivateEndpoints: cfg.allowPrivateEndpoints,
				preResolvedAuth: preAuth,
			});

			if (controller.signal.aborted || this.disposed || this.activeTargetKey !== fetchTargetKey) {
				return this.snapshot;
			}

			const doneMs = Date.now();
			if (outcome.status === "ok") {
				this.lastError = undefined;
				this.circuitBreaker.recordSuccess(partitionKey);
				breakerSettled = true;
				this.sharedCache.clearNegative(partitionKey);
				const reconciled = reconcileQuotaSnapshots(this.snapshot, outcome.snapshot);
				const accepted = this.sharedCache.writeEntry(partitionKey, reconciled, doneMs, true);
				if (accepted) {
					this.lastFetchAtMs = doneMs;
					this.updateSnapshot(reconciled);
				} else {
					const diskFresher = this.sharedCache.readEntry(partitionKey, doneMs);
					if (diskFresher) {
						this.lastFetchAtMs = diskFresher.fetchedAtMs;
						this.updateSnapshot(diskFresher.snapshot);
					}
				}
				return this.snapshot;
			}

			if (outcome.status === "schema_drift") {
				this.lastError = outcome.reason ?? "schema_drift";
				this.lastSchemaDriftAt.set(partitionKey, doneMs);
				this.circuitBreaker.recordFailure(partitionKey, "schema_drift", doneMs);
				breakerSettled = true;
				this.sharedCache.writeNegative(partitionKey, {
					kind: "schema_drift",
					recordedAtMs: doneMs,
					untilMs: doneMs + computeNegativeCacheTtlMs("schema_drift"),
					httpStatus: outcome.httpStatus,
					message: outcome.reason,
				});
				if (
					this.snapshot &&
					this.snapshot.providerId === model.provider &&
					this.snapshot.acquisition === "active_poll"
				) {
					this.updateSnapshot({ ...this.snapshot, stale: true });
				}
				return this.snapshot;
			}

			if (outcome.status === "error") {
				this.lastError = outcome.message ?? outcome.kind;
				this.circuitBreaker.recordFailure(partitionKey, outcome.kind, doneMs);
				breakerSettled = true;
				this.sharedCache.writeNegative(partitionKey, {
					kind: outcome.kind,
					recordedAtMs: doneMs,
					untilMs: doneMs + computeNegativeCacheTtlMs(outcome.kind, outcome.retryAfterMs),
					...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
					message: outcome.message,
				});
				if (
					this.snapshot &&
					this.snapshot.providerId === model.provider &&
					this.snapshot.acquisition === "active_poll"
				) {
					this.updateSnapshot({ ...this.snapshot, stale: true });
				}
				return this.snapshot;
			}

			return this.snapshot;
		} catch (err) {
			if (controller && !controller.signal.aborted && !this.disposed && this.activeTargetKey === fetchTargetKey) {
				this.lastError = err instanceof Error ? err.message : String(err);
				if (this.snapshot && this.snapshot.acquisition === "active_poll") {
					this.updateSnapshot({ ...this.snapshot, stale: true });
				}
			}
			return this.snapshot;
		} finally {
			if (!breakerSettled) {
				cancelAttempt();
			}
			releaseLease();
			if (controller && this.inFlightController === controller) {
				this.inFlightController = undefined;
			}
		}
	}

	private abortInFlight(): void {
		if (this.inFlightController) {
			this.inFlightController.abort();
			this.inFlightController = undefined;
		}
	}

	private setupPollTimer(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.pollTimer = setInterval(() => {
			if (!this.disposed && this.getConfig().enabled) {
				void this.refresh(false);
			}
		}, 30_000);
		this.pollTimer.unref?.();
	}

	private ensureMagpieWatcher(): void {
		if (this.magpieWatcher || this.disposed) return;
		const dir = getMagpieConfigDir();
		if (!existsSync(dir)) return;
		try {
			this.magpieWatcher = watch(dir, { persistent: false }, (_event, filename) => {
				const name = filename ? String(filename) : undefined;
				if (name === "usage.jsonl") {
					if (this.usageWatcherDebounce) clearTimeout(this.usageWatcherDebounce);
					this.usageWatcherDebounce = setTimeout(() => {
						this.usageWatcherDebounce = undefined;
						if (this.disposed) return;
						this.reprojectMagpieRoute();
						if (Date.now() - this.lastFetchAtMs >= MAGPIE_USAGE_WATCH_MIN_GAP_MS) {
							void this.refresh(true);
						}
					}, 800);
					this.usageWatcherDebounce.unref?.();
					return;
				}
				if (name === "settings.json") {
					if (this.settingsWatcherDebounce) clearTimeout(this.settingsWatcherDebounce);
					this.settingsWatcherDebounce = setTimeout(() => {
						this.settingsWatcherDebounce = undefined;
						if (!this.disposed) this.onMagpieMetaChange?.();
					}, 200);
					this.settingsWatcherDebounce.unref?.();
					return;
				}
				if (
					name &&
					name !== "quotas.json" &&
					name !== "served.json" &&
					name !== "gateway.json" &&
					name !== "providers.json"
				) {
					return;
				}
				if (this.watcherDebounce) clearTimeout(this.watcherDebounce);
				this.watcherDebounce = setTimeout(() => {
					this.watcherDebounce = undefined;
					if (!this.disposed) void this.refresh(true);
				}, 500);
				this.watcherDebounce.unref?.();
			});
			this.magpieWatcher.on("error", () => {
				this.clearMagpieWatcher();
			});
		} catch {
			// Fall back to periodic HTTP polling
		}
	}

	private ensureSharedCacheWatcher(): void {
		if (this.sharedCacheWatcher || this.disposed) return;
		const watcher = this.sharedCache.watchUpdates(() => {
			if (this.sharedCacheDebounce) clearTimeout(this.sharedCacheDebounce);
			this.sharedCacheDebounce = setTimeout(() => {
				this.sharedCacheDebounce = undefined;
				if (this.disposed || !this.contextProvider) return;
				const { model, modelRegistry } = this.contextProvider();
				if (!model || isMagpieModel(model.provider, model.baseUrl)) return;
				const authMode = detectModelAuthMode(modelRegistry, model);
				const pKey = this.activePartitionKey || this.currentPartitionKey(model, authMode);
				const cached = this.sharedCache.readEntry(pKey, Date.now());
				if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
					this.lastFetchAtMs = cached.fetchedAtMs;
					this.updateSnapshot(cached.snapshot);
				}
			}, 250);
			this.sharedCacheDebounce.unref?.();
		});
		if (watcher) {
			watcher.on("error", () => this.clearSharedCacheWatcher());
			this.sharedCacheWatcher = watcher;
		}
	}

	private clearMagpieWatcher(): void {
		if (this.watcherDebounce) {
			clearTimeout(this.watcherDebounce);
			this.watcherDebounce = undefined;
		}
		if (this.usageWatcherDebounce) {
			clearTimeout(this.usageWatcherDebounce);
			this.usageWatcherDebounce = undefined;
		}
		if (this.settingsWatcherDebounce) {
			clearTimeout(this.settingsWatcherDebounce);
			this.settingsWatcherDebounce = undefined;
		}
		if (this.magpieWatcher) {
			try {
				this.magpieWatcher.close();
			} catch {
				// ignore
			}
			this.magpieWatcher = undefined;
		}
	}

	private clearSharedCacheWatcher(): void {
		if (this.sharedCacheDebounce) {
			clearTimeout(this.sharedCacheDebounce);
			this.sharedCacheDebounce = undefined;
		}
		if (this.sharedCacheWatcher) {
			try {
				this.sharedCacheWatcher.close();
			} catch {
				// ignore
			}
			this.sharedCacheWatcher = undefined;
		}
	}

	private clearWatchers(): void {
		this.clearMagpieWatcher();
		this.clearSharedCacheWatcher();
	}

	private updateSnapshot(next: QuotaSnapshot | undefined): void {
		const prev = this.snapshot;
		this.snapshot = next;
		if (JSON.stringify(prev) !== JSON.stringify(next)) {
			this.onChange(next);
		}
	}
}
