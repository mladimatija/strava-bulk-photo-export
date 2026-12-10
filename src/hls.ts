// HLS playlist parsing for the video download path.

export interface ParsedM3u8 {
	variants: { url: string; bandwidth: number }[];
	segments: string[];
}

/**
 * Parse an `.m3u8` playlist. Returns a list of variant streams (if this
 * is a master playlist) or a list of segment URLs (if this is a media
 * playlist); typically one or the other is populated, not both.
 * Relative URLs are resolved against `baseUrl`.
 */
export function parseM3u8(text: string, baseUrl: string): ParsedM3u8 {
	const variants: ParsedM3u8['variants'] = [];
	const segments: string[] = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] ?? '').trim();
		if (!line) continue;
		if (line.startsWith('#EXT-X-STREAM-INF')) {
			const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
			const target = (lines[i + 1] ?? '').trim();
			if (target && !target.startsWith('#')) {
				variants.push({
					url: new URL(target, baseUrl).href,
					bandwidth: bwMatch?.[1] ? Number(bwMatch[1]) : 0,
				});
			}
		} else if (line.startsWith('#EXTINF')) {
			const target = (lines[i + 1] ?? '').trim();
			if (target && !target.startsWith('#')) {
				segments.push(new URL(target, baseUrl).href);
			}
		}
	}
	return { variants, segments };
}
