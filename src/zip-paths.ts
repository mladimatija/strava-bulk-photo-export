// Paths inside the zip: rendering the user's filename template for a media
// item and making the result safe to use as a zip entry.

import { renderFilenameTemplate, type FilenameTemplateContext } from './filename-template.ts';
import type { ActivityRow, MediaRef } from './types.ts';

/** Sanitize a server-suggested filename so it's safe to use as a zip entry. */
export function sanitizeFilename(name: string): string {
	const cleaned = name.replace(/[\\?%*:|"<>]/g, '_').trim();
	// Forward slashes are intentionally preserved (they create subdirectories
	// inside the zip from a template like `{date}/{kind}-{index}.{ext}`), but
	// empty / `.` / `..` segments must be dropped so a pathological input
	// (activity name that sanitizes to an empty component) can't produce a
	// leading-slash or parent-traversal path. JSZip neutralises both today,
	// but leaning on that for path safety is brittle - belt-and-suspenders.
	const safe = cleaned
		.split('/')
		.filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
		.join('/');
	return safe !== '' ? safe : 'file';
}

/**
 * Resolve a media item's path inside the zip via the user's filename
 * template. Falls back to {@link MediaRef.suggestedFilename} when the
 * template renders to an empty string (defensive against an all-
 * unknown-placeholder template that the options page should have
 * rejected anyway).
 */
export function applyFilenameTemplate(template: string, item: MediaRef, activity: ActivityRow | undefined): string {
	const dateTimeOriginal = item.dateTimeOriginal ?? '';
	const ctx: FilenameTemplateContext = {
		activityId: item.activityId,
		activityName: activity?.name ?? '',
		sport: activity?.sport_type ?? '',
		date: dateTimeOriginal.slice(0, 10),
		// EXIF DateTime format uses colons in time, which are illegal in
		// most filesystems - swap colons for dashes so a user template
		// like `{date_long}` doesn't produce an unsaveable path.
		dateLong: dateTimeOriginal.replace(/[:T]/g, '-').slice(0, 19),
		kind: item.mediaType,
		index: item.kindIndex,
		ext: item.ext,
	};
	const rendered = renderFilenameTemplate(template, ctx).trim();
	return rendered !== '' ? rendered : item.suggestedFilename;
}

/**
 * `path`, or `path` with `-2`, `-3`, … before its extension if an earlier
 * file of this zip already took it - and records the result in `used`.
 *
 * A zip keeps one file per path, so two items rendering to the same path
 * (a template without `{activity_id}` and two activities of the same name,
 * or a `{date}` that is unknown for both) would leave only the second. Names
 * are compared without case: the zip is unpacked onto file systems that
 * don't tell `IMG.jpg` from `img.jpg`.
 */
export function uniquePath(path: string, used: Set<string>): string {
	const slash = path.lastIndexOf('/');
	const dot = path.lastIndexOf('.');
	// A dot that starts the file name (".hidden") isn't an extension.
	const stemEnd = dot > slash + 1 ? dot : path.length;
	let candidate = path;
	for (let n = 2; used.has(candidate.toLowerCase()); n++) {
		candidate = `${path.slice(0, stemEnd)}-${n}${path.slice(stemEnd)}`;
	}
	used.add(candidate.toLowerCase());
	return candidate;
}
