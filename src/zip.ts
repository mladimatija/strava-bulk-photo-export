// The zip being built, on fflate's streaming writer. Photos and videos are
// already compressed, so entries are stored as they are: each file's bytes
// go into the archive once, with no second copy made to assemble it.

import { Zip, ZipPassThrough } from 'fflate';

export class ZipWriter {
	/** Bytes of the files added so far. */
	bytes = 0;
	private readonly chunks: Uint8Array[] = [];
	private readonly zip: Zip;
	private error: Error | null = null;

	constructor() {
		this.zip = new Zip((err, chunk) => {
			if (err) this.error = err;
			else this.chunks.push(chunk);
		});
	}

	/**
	 * Add one file, given as the pieces it arrived in. Synchronous on
	 * purpose: callers choose a path and add the file without an `await` in
	 * between, so two of them can't end up with the same path.
	 */
	add(path: string, parts: Uint8Array[]): void {
		const entry = new ZipPassThrough(path);
		this.zip.add(entry);
		if (parts.length === 0) entry.push(new Uint8Array(0), true);
		parts.forEach((part, i) => {
			entry.push(part, i === parts.length - 1);
			this.bytes += part.byteLength;
		});
	}

	/** Close the zip and return it. Throws if any entry failed. */
	finish(): Blob {
		this.zip.end();
		if (this.error) throw this.error;
		return new Blob(this.chunks as BlobPart[], { type: 'application/zip' });
	}
}
