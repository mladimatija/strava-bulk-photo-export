// Debug logging seam shared by discovery and the downloader.

import type { MediaRef } from './types.ts';

/**
 * Toggle from DevTools while troubleshooting:
 *   1. `window.__sbpx_debug = true`
 *   2. Click a row's "Photos" button.
 *   3. `[sbpx]` lines appear in the console; the last activity HTML is
 *      stashed on `window.__sbpx_last_response` for grepping.
 *
 * Flag is checked at call time so you can toggle without reloading.
 */
interface SbpxDebugGlobals {
	__sbpx_debug?: boolean;
	__sbpx_last_response?: string;
	__sbpx_last_media?: MediaRef[];
}
export function dbg(...args: unknown[]): void {
	if ((globalThis as unknown as SbpxDebugGlobals).__sbpx_debug) {
		console.debug('[sbpx]', ...args);
	}
}
export function stashLastResponse(html: string): void {
	if ((globalThis as unknown as SbpxDebugGlobals).__sbpx_debug) {
		(globalThis as unknown as SbpxDebugGlobals).__sbpx_last_response = html;
	}
}
export function stashLastMedia(media: MediaRef[]): void {
	if ((globalThis as unknown as SbpxDebugGlobals).__sbpx_debug) {
		(globalThis as unknown as SbpxDebugGlobals).__sbpx_last_media = media;
	}
}
