export interface TriggerAndWaitForWatchOptions {
	/** Trigger the disk write that an already-registered `fs.watch` listener should observe. */
	write: () => void;
	/** Predicate returning true once the watcher callback has propagated the disk update. */
	until: () => boolean;
	/** Initial delay so macOS FSEvents / libuv finishes async watcher registration before the first write. */
	settleMs?: number;
	/**
	 * Re-trigger `write()` if `until()` is still false after this interval.
	 * Must exceed the production watcher's debounce window so retries never starve debounced callbacks.
	 */
	retryIntervalMs?: number;
	/** Poll cadence for checking `until()`. */
	pollMs?: number;
	/** Overall timeout before returning `false`. */
	timeoutMs?: number;
}

/**
 * Eliminates the macOS cold-start `fs.watch` registration race in parallel test runs.
 * On macOS, libuv starts the shared FSEvents CFRunLoop thread and registers each stream
 * asynchronously after `fs.watch()` returns in JS, so an immediate `<1ms` write can land
 * before `kFSEventStreamEventIdSinceNow` takes effect and be permanently missed.
 */
export async function triggerAndWaitForWatch(options: TriggerAndWaitForWatchOptions): Promise<boolean> {
	const { write, until, settleMs = 80, retryIntervalMs = 450, pollMs = 50, timeoutMs = 2_000 } = options;

	if (settleMs > 0) {
		await new Promise((r) => setTimeout(r, settleMs));
	}

	write();
	let lastWriteAt = performance.now();
	const deadline = lastWriteAt + timeoutMs;

	while (performance.now() < deadline) {
		await new Promise((r) => setTimeout(r, pollMs));
		if (until()) return true;
		const now = performance.now();
		if (now < deadline && now - lastWriteAt >= retryIntervalMs) {
			write();
			lastWriteAt = now;
		}
	}

	return until();
}
