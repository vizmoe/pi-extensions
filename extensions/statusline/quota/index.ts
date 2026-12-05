import { existsSync, type FSWatcher, watch } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { QuotaSnapshot, StatuslineConfig } from "../types.ts";
import { fetchBuiltinProviderQuota, supportsBuiltinQuota } from "./builtin.ts";
import {
	fetchMagpieQuotasHttp,
	getMagpieConfigDir,
	isMagpieModel,
	type MagpieQuotaEntryRaw,
	readMagpieQuotasFromDisk,
	resolveMagpieQuotasEndpoint,
	selectMagpieQuota,
} from "./magpie.ts";

const POST_TURN_COOLDOWN_MS = 12_000;

interface QuotaContextInput {
	model: Model<any> | undefined;
	modelRegistry: ModelRegistry;
	latestResponseId?: string;
}

/**
 * Unified, zero-subprocess quota manager supporting native Magpie (HTTP gateway + disk fallback +
 * live fs.watch) and Pi 1.8.0 built-in providers.
 */
export class QuotaManager {
	private snapshot: QuotaSnapshot | undefined;
	private magpieEntries: MagpieQuotaEntryRaw[] | undefined;
	private activeTargetKey = "";
	private lastFetchAtMs = 0;
	private inFlightController: AbortController | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private magpieWatcher: FSWatcher | undefined;
	private watcherDebounce: ReturnType<typeof setTimeout> | undefined;
	private contextProvider: (() => QuotaContextInput) | undefined;
	private disposed = false;

	private readonly getConfig: () => StatuslineConfig["quota"];
	private readonly onChange: (snapshot: QuotaSnapshot | undefined) => void;

	constructor(options: {
		getConfig: () => StatuslineConfig["quota"];
		onChange: (snapshot: QuotaSnapshot | undefined) => void;
	}) {
		this.getConfig = options.getConfig;
		this.onChange = options.onChange;
	}

	getSnapshot(): QuotaSnapshot | undefined {
		return this.snapshot;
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
			this.clearWatcher();
			this.updateSnapshot(undefined);
			return;
		}

		const { model, latestResponseId } = this.contextProvider();
		const targetKey = model ? `${model.provider}/${model.id}` : "";
		const targetChanged = targetKey !== this.activeTargetKey;
		this.activeTargetKey = targetKey;

		if (!model) {
			this.clearWatcher();
			this.updateSnapshot(undefined);
			return;
		}

		const magpieActive = isMagpieModel(model.provider, model.baseUrl);
		if (magpieActive) {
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

		this.clearWatcher();
		if (!supportsBuiltinQuota(model.provider)) {
			this.abortInFlight();
			this.updateSnapshot(undefined);
			return;
		}

		if (targetChanged) {
			this.abortInFlight();
			this.updateSnapshot(undefined);
			void this.refresh(true);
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

	/** Trigger a rate-limited refresh after a completed turn so quota reflects recent usage. */
	notifyTurnSettled(): void {
		if (this.disposed || !this.getConfig().enabled) return;
		const now = Date.now();
		if (now - this.lastFetchAtMs < POST_TURN_COOLDOWN_MS) return;
		// Brief delay lets upstream / Magpie record the just-finished request's rate-limit headers
		const timer = setTimeout(() => {
			if (!this.disposed) void this.refresh(false);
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

	async refresh(force = false): Promise<QuotaSnapshot | undefined> {
		if (this.disposed || !this.contextProvider) return this.snapshot;
		const cfg = this.getConfig();
		if (!cfg.enabled) return undefined;

		const { model, modelRegistry, latestResponseId } = this.contextProvider();
		if (!model) return undefined;

		const magpieActive = isMagpieModel(model.provider, model.baseUrl);
		const minIntervalMs = (magpieActive ? cfg.magpieRefreshSec : cfg.builtinRefreshSec) * 1000;
		const nowMs = Date.now();

		if (!force && this.lastFetchAtMs > 0 && nowMs - this.lastFetchAtMs < minIntervalMs * 0.8) {
			return this.snapshot;
		}

		this.abortInFlight();
		const controller = new AbortController();
		this.inFlightController = controller;
		const fetchTargetKey = `${model.provider}/${model.id}`;
		this.lastFetchAtMs = nowMs;

		try {
			if (magpieActive) {
				const endpoint = resolveMagpieQuotasEndpoint(model.baseUrl, cfg.magpieUrl);
				let apiKey: string | undefined = "magpie";
				try {
					const auth = await modelRegistry.getApiKeyAndHeaders(model);
					if (auth.ok && auth.apiKey) apiKey = auth.apiKey;
				} catch {
					// Keep default local magpie key
				}

				let entries: MagpieQuotaEntryRaw[];
				try {
					entries = await fetchMagpieQuotasHttp(endpoint, apiKey, controller.signal);
				} catch {
					if (controller.signal.aborted) return this.snapshot;
					entries = readMagpieQuotasFromDisk();
				}

				if (controller.signal.aborted || this.disposed || this.activeTargetKey !== fetchTargetKey) {
					return this.snapshot;
				}
				this.magpieEntries = entries;
				const next = selectMagpieQuota(entries, model.id, { nowMs: Date.now(), latestResponseId });
				this.updateSnapshot(next);
				return this.snapshot;
			}

			if (!supportsBuiltinQuota(model.provider)) {
				this.updateSnapshot(undefined);
				return undefined;
			}

			const next = await fetchBuiltinProviderQuota(modelRegistry, model, controller.signal, Date.now());
			if (controller.signal.aborted || this.disposed || this.activeTargetKey !== fetchTargetKey) {
				return this.snapshot;
			}
			if (next) {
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
			if (this.inFlightController === controller) {
				this.inFlightController = undefined;
			}
		}
	}

	dispose(): void {
		this.disposed = true;
		this.abortInFlight();
		this.clearWatcher();
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.contextProvider = undefined;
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
		// Check every 30s; actual network fetch is gated by magpieRefreshSec / builtinRefreshSec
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
				if (
					filename &&
					filename !== "quotas.json" &&
					filename !== "served.json" &&
					filename !== "gateway.json" &&
					filename !== "providers.json"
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
				this.clearWatcher();
			});
		} catch {
			// Fall back to periodic HTTP polling
		}
	}

	private clearWatcher(): void {
		if (this.watcherDebounce) {
			clearTimeout(this.watcherDebounce);
			this.watcherDebounce = undefined;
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

	private updateSnapshot(next: QuotaSnapshot | undefined): void {
		const prev = this.snapshot;
		this.snapshot = next;
		if (JSON.stringify(prev) !== JSON.stringify(next)) {
			this.onChange(next);
		}
	}
}
