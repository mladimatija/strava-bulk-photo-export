// The service worker's store of payloads too large for one message. A fetch
// that produced one hands the content script a `transferId`; the content
// script drains the bytes in chunks and releases the transfer.

/**
 * Lifetime of a held transfer after the SW hands out a `transferId`. Five
 * minutes is plenty for a content script to drain even a slow chunked
 * read; anything older is almost certainly leaked (content script gone /
 * tab closed) and we drop the bytes to keep the SW from growing without
 * bound across a long Strava session.
 */
export const TRANSFER_TTL_MS = 5 * 60 * 1000;

/**
 * How much the store holds before it turns a new transfer away, so several
 * tabs downloading large videos at once can't grow the SW without bound.
 * It limits what is held *together*: a single transfer is always taken,
 * whatever its size, since refusing it would make any file above the limit
 * impossible to download at all.
 */
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;

interface HeldTransfer {
	bytes: Uint8Array;
	expiresAt: number;
}

export interface TransferChunk {
	slice: Uint8Array;
	done: boolean;
	/** Absolute byte offset of the chunk after this one. */
	nextOffset: number;
}

export class TransferStore {
	private readonly held = new Map<string, HeldTransfer>();
	private readonly maxBytes: number;
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(maxBytes = MAX_TRANSFER_BYTES, ttlMs = TRANSFER_TTL_MS, now: () => number = Date.now) {
		this.maxBytes = maxBytes;
		this.ttlMs = ttlMs;
		this.now = now;
	}

	get size(): number {
		return this.held.size;
	}

	/** Bytes currently held across all transfers. */
	heldBytes(): number {
		let total = 0;
		for (const t of this.held.values()) total += t.bytes.length;
		return total;
	}

	/**
	 * Hold `bytes` and return the id to read them back with, or null when
	 * other transfers are held and this one would take the store over its
	 * limit - the caller waits and tries again once those have drained.
	 */
	stash(bytes: Uint8Array): string | null {
		// Expired transfers don't count: their tab is gone.
		this.prune();
		if (this.held.size > 0 && this.heldBytes() + bytes.length > this.maxBytes) return null;
		// `crypto.randomUUID()` is available in the MV3 service-worker context
		// (secure-origin extension page). 122 bits of entropy makes the id
		// effectively unguessable, which matters: any tab on strava.com can
		// ask for a chunk of any transferId.
		const id = `sbpx_${crypto.randomUUID()}`;
		this.held.set(id, { bytes, expiresAt: this.now() + this.ttlMs });
		return id;
	}

	/**
	 * Up to `chunkSize` bytes of a transfer from `offset`, or null when the
	 * transfer isn't held (expired, released, or the SW restarted). Reading
	 * the last chunk releases the transfer.
	 */
	read(id: string, offset: number, chunkSize: number): TransferChunk | null {
		const transfer = this.held.get(id);
		if (!transfer) return null;
		const start = Math.max(0, offset);
		const end = Math.min(start + chunkSize, transfer.bytes.length);
		const done = end >= transfer.bytes.length;
		// Refresh the TTL while the content script is actively draining.
		transfer.expiresAt = this.now() + this.ttlMs;
		if (done) this.held.delete(id);
		return { slice: transfer.bytes.subarray(start, end), done, nextOffset: end };
	}

	release(id: string): void {
		this.held.delete(id);
	}

	/** Drop transfers nobody has read for the TTL. */
	prune(): void {
		const now = this.now();
		for (const [id, t] of this.held) {
			if (t.expiresAt <= now) this.held.delete(id);
		}
	}
}
