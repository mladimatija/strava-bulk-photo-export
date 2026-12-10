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
