// Waiting between attempts.

/** Shortest and longest wait a Retry-After header can ask of us. */
const MIN_RETRY_AFTER_MS = 1000;
const MAX_RETRY_MS = 60_000;

/**
 * How long to wait before retrying a throttled or failed request: the
 * server's Retry-After (seconds or an HTTP date) when it sent one, else
 * exponential backoff from `baseMs` (`baseMs`, 2×, 4×, …). A header is
 * clamped to 1-60 s so a bad one can't stall the run indefinitely or turn
 * into a tight loop; the backoff is capped at the same minute.
 */
export function retryDelayMs(
	res: Pick<Response, 'headers'>,
	attempt: number,
	baseMs: number,
	now = Date.now(),
): number {
	const header = res.headers.get('retry-after');
	if (header) {
		const seconds = /^\s*\d+\s*$/.test(header) ? Number(header) : (Date.parse(header) - now) / 1000;
		if (Number.isFinite(seconds))
			return Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(seconds * 1000)));
	}
	return Math.min(MAX_RETRY_MS, baseMs * 2 ** attempt);
}

/** Wait `ms`, returning early if `signal` aborts (the caller's next step then notices). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}
