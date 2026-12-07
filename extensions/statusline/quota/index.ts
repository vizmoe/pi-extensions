import { existsSync, type FSWatcher, watch } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { QuotaSnapshot, StatuslineConfig } from "../types.ts";
import { fetchBuiltinProviderQuota, supportsBuiltinQuota } from "./builtin.ts";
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
import { SharedQuotaCache } from "./shared-cache.ts";

const POST_TURN_COOLDOWN_MS = 12_000;
const FOCUS_REVALIDATE_STALE_MS = 15_000;
const FOCUS_REVALIDATE_DEBOUNCE_MS = 5_000;
const SHARED_CACHE_RECENT_MS = 5_000;
const MAGPIE_USAGE_WATCH_MIN_GAP_MS = 8_000;
const BLURRED_POLL_MULTIPLIER = 3;

interface QuotaContextInput {
	model: Model<Api> | undefined;
	modelRegistry: ModelRegistry;
	latestResponseId?: string;
}

function builtinCacheKey(model: Model<Api>): string {
	if (model.baseUrl) {
		try {
			const host = new URL(model.baseUrl).host;
			if (host) return `${model.provider}@${host}`;
		} catch {
			// ignore invalid baseUrl
		}
	}
	return model.provider;
}

/**
 * Unified, zero-subprocess quota manager supporting native Magpie (HTTP gateway + disk fallback +
 * live fs.watch) and Pi 1.8.0 built-in providers with cross-process shared cache, singleflight
 * fetch leases, stale-while-revalidate, and focus-triggered revalidation.
 */
export class QuotaManager {
	private snapshot: QuotaSnapshot | undefined;
	private magpieEntries: MagpieQuotaEntryRaw[] | undefined;
	private magpieFastCapableModels: ReadonlySet<string> | undefined;
	private magpieModelsEndpoint = "";
	private activeTargetKey = "";
	private lastFetchAtMs = 0;
	private lastFocusRevalidateAtMs = 0;
	private focused = true;
	private inFlightController: AbortController | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private magpieWatcher: FSWatcher | undefined;
	private watcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private usageWatcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private settingsWatcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private sharedCacheWatcher: FSWatcher | undefined;
	private sharedCacheDebounce: ReturnType<typeof setTimeout> | undefined;
	private contextProvider: (() => QuotaContextInput) | undefined;
	private disposed = false;

	private readonly sharedCache: SharedQuotaCache;
	private readonly getConfig: () => StatuslineConfig["quota"];
	private readonly onChange: (snapshot: QuotaSnapshot | undefined) => void;
	private readonly onMagpieMetaChange: (() => void) | undefined;

	constructor(options: {
		getConfig: () => StatuslineConfig["quota"];
		onChange: (snapshot: QuotaSnapshot | undefined) => void;
		onMagpieMetaChange?: () => void;
		sharedCacheDir?: string;
	}) {
		this.getConfig = options.getConfig;
		this.onChange = options.onChange;
		this.onMagpieMetaChange = options.onMagpieMetaChange;
		this.sharedCache = new SharedQuotaCache(options.sharedCacheDir);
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

		const { model, latestResponseId } = this.contextProvider();
		const targetKey = model ? `${model.provider}/${model.id}` : "";
		const targetChanged = targetKey !== this.activeTargetKey;
		this.activeTargetKey = targetKey;

		if (!model) {
			this.clearWatchers();
			this.updateSnapshot(undefined);
			return;
		}

		const magpieActive = isMagpieModel(model.provider, model.baseUrl);
		if (magpieActive) {
			this.clearSharedCacheWatcher();
			this.ensureMagpieWatcher();
			// Immediately project from cached Magpie entries (or disk fallback) so model switch is instant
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
		if (!supportsBuiltinQuota(model.provider)) {
			this.clearSharedCacheWatcher();
			this.abortInFlight();
			this.updateSnapshot(undefined);
			return;
		}

		this.ensureSharedCacheWatcher();
		const cacheKey = builtinCacheKey(model);
		const nowMs = Date.now();
		const cached = this.sharedCache.readEntry(cacheKey, nowMs);

		if (targetChanged) {
			this.abortInFlight();
			if (cached) {
				// Stale-while-revalidate: paint shared cross-session cache immediately with zero blank period
				this.lastFetchAtMs = cached.fetchedAtMs;
				this.updateSnapshot(cached.snapshot);
				const minIntervalMs = cfg.builtinRefreshSec * 1000;
				if (forceFetch || nowMs - cached.fetchedAtMs >= minIntervalMs * 0.8) {
					void this.refresh(false);
				}
			} else {
				this.lastFetchAtMs = 0;
				this.updateSnapshot(undefined);
				void this.refresh(true);
			}
		} else if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
			this.lastFetchAtMs = cached.fetchedAtMs;
			this.updateSnapshot(cached.snapshot);
			if (forceFetch) void this.refresh(false);
		} else if (forceFetch) {
			void this.refresh(true);
		}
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
		const { model, latestResponseId } = this.contextProvider();
		if (!model) return;

		if (isMagpieModel(model.provider, model.baseUrl)) {
			const diskEntries = readMagpieQuotasFromDisk();
			if (diskEntries.length > 0) {
				this.magpieEntries = diskEntries;
				this.updateSnapshot(selectMagpieQuota(diskEntries, model.id, { nowMs, latestResponseId }));
			}
		} else if (supportsBuiltinQuota(model.provider)) {
			const cached = this.sharedCache.readEntry(builtinCacheKey(model), nowMs);
			if (cached && cached.fetchedAtMs > this.lastFetchAtMs) {
				this.lastFetchAtMs = cached.fetchedAtMs;
				this.updateSnapshot(cached.snapshot);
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
		if (this.disposed || !this.getConfig().enabled) return;
		const now = Date.now();
		if (now - this.lastFetchAtMs < POST_TURN_COOLDOWN_MS) return;
		// Brief delay lets upstream / Magpie record the just-finished request's rate-limit headers
		const timer = setTimeout(() => {
			if (!this.disposed) void this.refresh(true);
		}, 1_500);
		timer.unref?.();
	}

	/** Called periodically by the countdown ticker to refresh immediately when a window crosses its reset time. */
	checkExpiredWindows(nowMs: number): void {
		if (this.disposed || !this.snapshot) return;
		const hasExpired = this.snapshot.windows.some(
			(w) => w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs && this.snapshot!.updatedAtMs < w.resetsAtMs,
		);
		if (hasExpired && nowMs - this.lastFetchAtMs >= POST_TURN_COOLDOWN_MS) {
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

		if (!supportsBuiltinQuota(model.provider)) {
			this.updateSnapshot(undefined);
			return undefined;
		}

		return this.refreshBuiltin(model, modelRegistry, effectiveIntervalMs, force, bypassLease, nowMs);
	}

	dispose(): void {
		this.disposed = true;
		this.abortInFlight();
		this.clearWatchers();
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.contextProvider = undefined;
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
			} catch {
				if (controller.signal.aborted) return this.snapshot;
				entries = readMagpieQuotasFromDisk();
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
		} catch {
			if (!controller.signal.aborted && !this.disposed && this.snapshot && this.activeTargetKey === fetchTargetKey) {
				this.updateSnapshot({ ...this.snapshot, stale: true });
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
		effectiveIntervalMs: number,
		force: boolean,
		bypassLease: boolean,
		nowMs: number,
	): Promise<QuotaSnapshot | undefined> {
		const cacheKey = builtinCacheKey(model);

		// Cross-process cache check: reuse fresher data written by another Pi session without duplicate upstream calls
		const cached = this.sharedCache.readEntry(cacheKey, nowMs);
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

		// Cross-process singleflight lease prevents N idle Pi sessions from thundering-herd polling
		const releaseLease = bypassLease ? () => {} : this.sharedCache.tryAcquireLease(cacheKey, 10_000, nowMs);
		if (!releaseLease) {
			return this.snapshot;
		}

		this.abortInFlight();
		const controller = new AbortController();
		this.inFlightController = controller;
		const fetchTargetKey = `${model.provider}/${model.id}`;
		this.lastFetchAtMs = nowMs;

		try {
			const next = await fetchBuiltinProviderQuota(modelRegistry, model, controller.signal, Date.now());
			if (controller.signal.aborted || this.disposed || this.activeTargetKey !== fetchTargetKey) {
				return this.snapshot;
			}
			if (next) {
				const doneMs = Date.now();
				this.lastFetchAtMs = doneMs;
				this.sharedCache.writeEntry(cacheKey, next, doneMs);
				this.updateSnapshot(next);
			} else if (this.snapshot && this.snapshot.providerId === model.provider) {
				this.updateSnapshot({ ...this.snapshot, stale: true });
			}
			return this.snapshot;
		} catch {
			if (!controller.signal.aborted && !this.disposed && this.snapshot && this.activeTargetKey === fetchTargetKey) {
				this.updateSnapshot({ ...this.snapshot, stale: true });
			}
			return this.snapshot;
		} finally {
			releaseLease();
			if (this.inFlightController === controller) {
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
		// Check every 30s; actual network fetch is gated by magpieRefreshSec / builtinRefreshSec (and 3x throttled when blurred)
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
					// Another session (or group/* route change) appended usage: re-project route and refresh rate-limited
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
					// Magpie fastPicks toggle updated on disk -> notify immediately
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
				const { model } = this.contextProvider();
				if (!model || isMagpieModel(model.provider, model.baseUrl)) return;
				const cached = this.sharedCache.readEntry(builtinCacheKey(model), Date.now());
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
