// Dates for file names.

/**
 * `date` as YYYY-MM-DD in the browser's own time zone. Not `toISOString()`,
 * which is UTC: east of Greenwich that is still yesterday for the first
 * hours of the day (until 09:00 in Tokyo), and west of it, already tomorrow
 * in the evening.
 */
export function localDate(date: Date = new Date()): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
