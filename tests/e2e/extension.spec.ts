// E2E behavior tests. Each test starts from a fresh fixture page with the
// content script already mounted (see tests/fixtures/extension.ts).

import { test, expect, SINGLE_FIXTURE_ACTIVITY_ID, type Page } from '../fixtures/extension.ts';

interface CapturedClick {
	href: string;
	download: string | null;
	/**
	 * For `blob:` hrefs, the bytes we read from the blob URL right after
	 * the click fires. Populated asynchronously so callers should poll
	 * for `bytes` to appear before reading it.
	 */
	bytes?: number[];
}

declare global {
	interface Window {
		__sbpxClicks?: CapturedClick[];
	}
}

/**
 * Install a capture-phase click listener that records every `<a>` click on
 * the page and suppresses the real default action (navigation / download).
 *
 * Why an event listener instead of monkey-patching `prototype.click`:
 * Chrome extension content scripts run in an isolated JavaScript world with
 * their own copies of every prototype. When our content script (in its own
 * world) calls `a.click()`, it looks up `click` on the *isolated-world*
 * `HTMLAnchorElement.prototype`. A patch installed via `page.evaluate()`
 * runs in the *page world* and never gets hit. DOM events, by contrast,
 * are shared infrastructure - a capture-phase listener on `document` sees
 * clicks dispatched from either world, and `preventDefault` cancels the
 * anchor's default download regardless of where the click originated.
 */
async function installAnchorClickCapture(page: Page): Promise<void> {
	await page.evaluate(() => {
		window.__sbpxClicks = [];
		document.addEventListener(
			'click',
			(e: Event) => {
				const target = e.target;
				if (target instanceof HTMLAnchorElement) {
					const href = target.href;
					const download = target.getAttribute('download');
					const idx = window.__sbpxClicks!.length;
					window.__sbpxClicks!.push({ href, download });
					// blob: URLs are revoked ~1 s after the click (the
					// downloader's setTimeout). Fire the fetch synchronously
					// in this handler so it starts before the revoke timer
					// is scheduled; the receive can complete asynchronously.
					if (href.startsWith('blob:')) {
						void fetch(href)
							.then((r) => r.arrayBuffer())
							.then((buf) => {
								window.__sbpxClicks![idx]!.bytes = Array.from(new Uint8Array(buf));
							})
							.catch(() => {
								/* blob already revoked, etc - test will time out and show that */
							});
					}
					e.preventDefault();
					e.stopImmediatePropagation();
				}
			},
			true,
		);
	});
}

/** Read whatever {@link installAnchorClickCapture} captured. */
async function readCapturedAnchorClicks(page: Page): Promise<CapturedClick[]> {
	return page.evaluate(() => window.__sbpxClicks ?? []);
}

/**
 * Wait for the bytes of the most recent `download="…zip"` click to settle,
 * then return them as a Uint8Array. The downloader produces ZIPs with
 * STORE compression, so the input bytes survive verbatim and the test
 * can grep for fixture markers directly inside the zip payload.
 *
 * Backed by `expect.poll` so the retry loop handles its own backoff and
 * deadline race - no `waitForTimeout`-versus-`Date.now` boundary hazards.
 */
async function waitForZipBytes(page: Page, downloadName: string, timeoutMs = 5000): Promise<Uint8Array> {
	let bytes: number[] | undefined;
	await expect
		.poll(
			async () => {
				const click = (await readCapturedAnchorClicks(page)).find((c) => c.download === downloadName);
				bytes = click?.bytes;
				return bytes && bytes.length > 0 ? bytes.length : 0;
			},
			{ timeout: timeoutMs, intervals: [50, 100, 200] },
		)
		.toBeGreaterThan(0);
	return new Uint8Array(bytes!);
}

/**
 * Render a Strava-style activity-page response containing the React-props
 * JSON blob the production discovery code parses. Each `photo` here ends
 * up as one entry; `media_type: 1` is a photo, `media_type: 2` is a video
 * with an HLS master URL.
 */
interface FixturePhoto {
	id: string | number;
	largeUrl: string;
	thumbUrl?: string;
	lat?: number;
	lng?: number;
	caption?: string;
	/**
	 * Per-photo `created_at_local` field on the React-props blob. When set,
	 * production code prefers it over the activity-level `start_date_local`
	 * when writing EXIF DateTimeOriginal - see `toMediaRef` in
	 * `src/photo-downloader.ts`.
	 */
	createdAtLocal?: string;
}
interface FixtureVideo {
	id: string | number;
	m3u8Url: string;
	thumbUrl?: string;
	lat?: number;
	lng?: number;
	caption?: string;
}
function activityPageHtml(
	activityId: string,
	items: { photos?: FixturePhoto[]; videos?: FixtureVideo[]; startDateLocal?: string },
): string {
	const photoObjs = (items.photos ?? []).map((p) => ({
		photo_id: String(p.id),
		id: p.id,
		media_type: 1,
		activity_id: activityId,
		thumbnail: p.thumbUrl ?? p.largeUrl,
		large: p.largeUrl,
		video: null,
		lat: p.lat ?? null,
		lng: p.lng ?? null,
		caption_escaped: p.caption ?? '',
		...(p.createdAtLocal !== undefined ? { created_at_local: p.createdAtLocal } : {}),
		dimensions: { large: { width: 2048, height: 1536 }, thumbnail: { width: 2048, height: 1536 } },
	}));
	const videoObjs = (items.videos ?? []).map((v) => ({
		photo_id: String(v.id),
		id: v.id,
		media_type: 2,
		activity_id: activityId,
		thumbnail: v.thumbUrl ?? '',
		large: v.thumbUrl ?? '',
		video: v.m3u8Url,
		duration: 10,
		lat: v.lat ?? null,
		lng: v.lng ?? null,
		caption_escaped: v.caption ?? '',
		dimensions: { large: { width: 1080, height: 1920 }, thumbnail: { width: 1080, height: 1920 } },
	}));
	const reactProps: Record<string, unknown> = {
		photos: [...photoObjs, ...videoObjs],
		viewableCount: photoObjs.length + videoObjs.length,
		category: 'activity_detail',
	};
	if (items.startDateLocal !== undefined) {
		reactProps.start_date_local = items.startDateLocal;
	}
	// HTML-encode the JSON the same way Strava does (quote characters become &quot;).
	const propsAttr = JSON.stringify(reactProps).replace(/"/g, '&quot;');
	return `<!doctype html><html><head><title>Photos | Strava</title></head><body>
<div data-react-class="PhotoGallery" data-react-props="${propsAttr}"></div>
</body></html>`;
}

test.describe('Strava Bulk Photo Export extension', () => {
	test('mounts the toolbar above the activities table', async ({ extensionPage }) => {
		const toolbar = extensionPage.locator('.sbpx-toolbar');
		await expect(toolbar).toBeVisible();
		await expect(extensionPage.locator('[data-role="bulk"]')).toBeDisabled();
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('0 selected');
		await expect(extensionPage.locator('[data-role="bulk"]')).toHaveText('Download photos');
		// New: Include videos checkbox is present and starts unchecked.
		await expect(extensionPage.locator('[data-role="include-videos"]')).toBeVisible();
		await expect(extensionPage.locator('[data-role="include-videos"]')).not.toBeChecked();
		// Ko-fi pill lives on the list page (counterpart to the
		// "Ko-fi badge is omitted on single-activity toolbar" assertion).
		await expect(extensionPage.locator('.sbpx-toolbar-list .sbpx-kofi')).toHaveCount(1);
	});

	test('injects checkbox + Photos button on every row', async ({ extensionPage }) => {
		const rows = extensionPage.locator('tr[data-sbpx-id]');
		await expect(rows).toHaveCount(5);
		await expect(extensionPage.locator('.sbpx-row-cb')).toHaveCount(5);
		await expect(extensionPage.locator('.sbpx-btn-row')).toHaveCount(5);
		await expect(extensionPage.locator('.sbpx-btn-row').first()).toHaveText('Photos');
	});

	test('augments rows that appear after the initial mount (post-render React row)', async ({ extensionPage }) => {
		// Strava's React re-renders the activities table on every search /
		// sort / pagination change, so the content script must react to
		// rows that appear after mount. Earlier the MutationObserver had
		// a too-clever filter on `record.target.closest('table')` that
		// silently dropped the very mutations that added new rows, leaving
		// them un-augmented. This pins the behaviour: drop a brand-new row
		// into the table and assert the Photos button shows up on it.
		await extensionPage.evaluate(() => {
			const tbody = document.querySelector('tbody');
			if (!tbody) return;
			const row = document.createElement('tr');
			row.innerHTML = `
				<td>Trail Run</td>
				<td>Mon, 17/05/2026</td>
				<td><a href="/activities/9000000999">Newly rendered row</a></td>
				<td>1:00:00</td>
				<td>10.00 km</td>
				<td>50 m</td>
				<td>5</td>
				<td></td>
			`;
			tbody.appendChild(row);
		});

		// 100 ms observer debounce + a frame of slack.
		await extensionPage.waitForTimeout(250);

		const row = extensionPage.locator('tr[data-sbpx-id="9000000999"]');
		await expect(row).toHaveCount(1);
		await expect(row.locator('.sbpx-cell-check input.sbpx-row-cb')).toHaveCount(1);
		await expect(row.locator('.sbpx-cell-dl button.sbpx-btn-row')).toHaveText('Photos');
	});

	test('migrates into GPX cells when the GPX extension loads after photo-export', async ({ extensionPage }) => {
		// Race scenario: photo-export wins the document_idle race and
		// injects its own .sbpx-cell-check + .sbpx-cell-dl cells before the
		// GPX extension touches the row. When GPX subsequently injects its
		// .sbgx-cell-* cells, photo-export's observer fires again and
		// `injectRow` should reconcile by moving our checkbox and Photos
		// button INTO the GPX cells, then deleting our now-redundant cells.
		// Without this the Photos button stays in the parallel column and
		// either overlaps with GPX's button or gets removed by GPX's row
		// mutator - which is what the user saw on real Strava.

		// First row: photo-export's own initial mount augmented it with
		// .sbpx-cell-check / .sbpx-cell-dl. Confirm that's where things are.
		const firstRow = extensionPage.locator('tr[data-sbpx-id]').first();
		await expect(firstRow.locator('td.sbpx-cell-check input.sbpx-row-cb')).toHaveCount(1);
		await expect(firstRow.locator('td.sbpx-cell-dl button.sbpx-btn-row')).toHaveCount(1);

		// Simulate GPX waking up _after_ photo-export and adding its cells
		// to the row that photo-export already augmented.
		await extensionPage.evaluate(() => {
			const row = document.querySelector<HTMLTableRowElement>('tr[data-sbpx-id]');
			if (!row) return;
			const checkCell = document.createElement('td');
			checkCell.className = 'sbgx-cell sbgx-cell-check';
			checkCell.innerHTML = '<input type="checkbox" class="sbgx-row-cb">';
			row.insertBefore(checkCell, row.firstChild);
			const dlCell = document.createElement('td');
			dlCell.className = 'sbgx-cell sbgx-cell-dl';
			dlCell.innerHTML = '<button class="sbgx-btn sbgx-btn-primary sbgx-btn-row">GPX</button>';
			row.appendChild(dlCell);
		});

		// 100 ms observer debounce + a frame.
		await extensionPage.waitForTimeout(250);

		// The reconciler should have migrated our checkbox + button into
		// the sbgx cells, and removed our now-orphan cells.
		await expect(firstRow.locator('td.sbpx-cell-check')).toHaveCount(0);
		await expect(firstRow.locator('td.sbpx-cell-dl')).toHaveCount(0);
		await expect(firstRow.locator('.sbgx-cell-check input.sbpx-row-cb.sbpx-row-cb-coexisting')).toHaveCount(1);
		await expect(firstRow.locator('.sbgx-cell-dl button.sbpx-btn-row.sbpx-btn-row-coexisting')).toHaveCount(1);
	});

	test('coexists with the Strava Bulk GPX extension on shared rows', async ({ extensionPage }) => {
		// Simulate a row the GPX extension has already augmented with its
		// own checkbox cell + action cell. Photo-export's injectRow should
		// detect those `sbgx-*` cells and slot the Photos button and our
		// checkbox INTO them instead of appending two more columns to the
		// row. Without this the row trailing column would get the sbgx
		// and sbpx cells crammed side-by-side and visually overlap.
		await extensionPage.evaluate(() => {
			const tbody = document.querySelector('tbody');
			if (!tbody) return;
			const row = document.createElement('tr');
			row.innerHTML = `
				<td class="sbgx-cell sbgx-cell-check"><input type="checkbox" class="sbgx-row-cb"></td>
				<td>Run</td>
				<td>Wed, 14/05/2026</td>
				<td><a href="/activities/9000000009">Mock GPX-augmented run</a></td>
				<td>1:00:00</td>
				<td>10.00 km</td>
				<td>50 m</td>
				<td>10</td>
				<td class="sbgx-cell sbgx-cell-dl"><button class="sbgx-btn sbgx-btn-primary sbgx-btn-row">GPX</button></td>
			`;
			tbody.appendChild(row);
		});

		// The content script's MutationObserver is debounced at 100ms. Give
		// it room to run plus a frame of slack.
		await extensionPage.waitForTimeout(250);

		const row = extensionPage.locator('tr[data-sbpx-id="9000000009"]');
		await expect(row).toHaveCount(1);

		// Photo-export must NOT have added its own `.sbpx-cell-check` or
		// `.sbpx-cell-dl` td: the sbgx ones are already there and we re-use
		// them.
		await expect(row.locator('td.sbpx-cell-check')).toHaveCount(0);
		await expect(row.locator('td.sbpx-cell-dl')).toHaveCount(0);

		// Both checkboxes live inside the single sbgx checkbox cell.
		await expect(row.locator('.sbgx-cell-check input.sbgx-row-cb')).toHaveCount(1);
		await expect(row.locator('.sbgx-cell-check input.sbpx-row-cb.sbpx-row-cb-coexisting')).toHaveCount(1);

		// Both buttons live inside the single sbgx action cell.
		await expect(row.locator('.sbgx-cell-dl button.sbgx-btn-row')).toHaveText('GPX');
		await expect(row.locator('.sbgx-cell-dl button.sbpx-btn-row.sbpx-btn-row-coexisting')).toHaveText('Photos');
	});

	test('Photos button sits at natural cell center when the GPX cell has no GPX button', async ({ extensionPage }) => {
		// GPX adds its trailing `td.sbgx-cell-dl` to every row to keep column
		// alignment, but only renders the GPX button on rows with GPS data.
		// On rows without GPS (workouts, weight training, indoor sessions),
		// the cell is empty and our Photos button sits alone inside it.
		// We deliberately do NOT push Photos down with a synthetic top
		// margin in that case - the natural `vertical-align: middle` puts
		// it at the cell center, lined up with Strava's Share / Edit /
		// Delete actions on the same row. Earlier code padded the top by
		// 24 px to mimic where Photos would sit if a GPX button were
		// stacked above it; that read as misaligned because the actual
		// neighbouring cells (Edit, Delete, Share) are at the row center,
		// not pushed down. This test pins the natural-center behaviour.
		await extensionPage.evaluate(() => {
			const tbody = document.querySelector('tbody');
			if (!tbody) return;
			const row = document.createElement('tr');
			// Note: NO button inside the trailing sbgx-cell-dl. That mimics
			// the empty-cell shape GPX produces on no-GPS rows.
			row.innerHTML = `
				<td class="sbgx-cell sbgx-cell-check"><input type="checkbox" class="sbgx-row-cb"></td>
				<td>Workout</td>
				<td>Fri, 15/05/2026</td>
				<td><a href="/activities/9000000099">Indoor workout (no GPS)</a></td>
				<td>30:00</td>
				<td>0 km</td>
				<td>0 m</td>
				<td>5</td>
				<td class="sbgx-cell sbgx-cell-dl"></td>
			`;
			tbody.appendChild(row);
		});

		// 100 ms observer debounce + a frame.
		await extensionPage.waitForTimeout(250);

		const row = extensionPage.locator('tr[data-sbpx-id="9000000099"]');
		const photosBtn = row.locator(':scope > td.sbgx-cell-dl > button.sbpx-btn-row.sbpx-btn-row-coexisting');
		await expect(photosBtn).toHaveText('Photos');

		// No top margin at all when Photos is alone: the 4 px from the base
		// coexisting rule is only there to space Photos away from a GPX
		// button above it. With nothing above, the gap reads as random
		// padding and pushes Photos off-center relative to the neighbouring
		// Edit / Delete / Share actions.
		const marginTop = await photosBtn.evaluate((el) => getComputedStyle(el).marginTop);
		expect(marginTop).toBe('0px');

		// And on a row WHERE GPX rendered its button, Photos uses the same
		// 4 px gap to stack just below GPX.
		const stackedRow = extensionPage.locator('tr[data-sbpx-id]').first();
		const stackedPhotos = stackedRow.locator(':scope > td.sbgx-cell-dl > button.sbpx-btn-row.sbpx-btn-row-coexisting');
		// First, ensure that row actually has the coexisting layout. Inject
		// a GPX button so this row mimics a GPS-bearing activity.
		await extensionPage.evaluate(() => {
			const first = document.querySelector<HTMLTableRowElement>('tr[data-sbpx-id]');
			if (!first) return;
			// Strip any photo-export-only cells first; we want the GPX
			// extension's column shape.
			first.querySelector('td.sbpx-cell-check')?.remove();
			first.querySelector('td.sbpx-cell-dl')?.remove();
			const cb = document.createElement('td');
			cb.className = 'sbgx-cell sbgx-cell-check';
			cb.innerHTML = '<input type="checkbox" class="sbgx-row-cb">';
			first.insertBefore(cb, first.firstChild);
			const dl = document.createElement('td');
			dl.className = 'sbgx-cell sbgx-cell-dl';
			dl.innerHTML = '<button class="sbgx-btn sbgx-btn-primary sbgx-btn-row">GPX</button>';
			first.appendChild(dl);
		});
		await extensionPage.waitForTimeout(250);
		const stackedMargin = await stackedPhotos.evaluate((el) => getComputedStyle(el).marginTop);
		expect(stackedMargin).toBe('4px');
	});

	test('coexisting Photos button stays right-aligned in a wider GPX cell', async ({ extensionPage }) => {
		// Real Strava's `td.sbgx-cell-dl` is wider than its declared 56 px
		// because GPX renders the cell at content width when a button is
		// inside. Earlier the coexisting Photos button used plain
		// `display: block` which stretched it across the full cell - so the
		// rendered "Photos" label appeared near the cell's LEFT edge,
		// visually beneath whichever Strava action sat at that x (usually
		// the Share dropdown), rather than under GPX at the right edge.
		// The fix constrains the button to `width: fit-content` and pushes
		// it right with `margin-left: auto`. Reproduce the wide-cell shape
		// here and assert the computed style.
		await extensionPage.evaluate(() => {
			const tbody = document.querySelector('tbody');
			if (!tbody) return;
			const row = document.createElement('tr');
			// Force a wider-than-56 px cell with inline style so the test
			// captures the same hazard real Strava exhibits.
			row.innerHTML = `
				<td class="sbgx-cell sbgx-cell-check"><input type="checkbox" class="sbgx-row-cb"></td>
				<td>Run</td>
				<td>Thu, 14/05/2026</td>
				<td><a href="/activities/9000007711">Wide-cell run</a></td>
				<td>1:00:00</td>
				<td>10.00 km</td>
				<td>50 m</td>
				<td>3</td>
				<td class="sbgx-cell sbgx-cell-dl" style="width: 200px;">
					<button class="sbgx-btn sbgx-btn-primary sbgx-btn-row">GPX</button>
				</td>
			`;
			tbody.appendChild(row);
		});
		await extensionPage.waitForTimeout(250);

		const photosBtn = extensionPage.locator(
			'tr[data-sbpx-id="9000007711"] > td.sbgx-cell-dl > button.sbpx-btn-row-coexisting',
		);
		await expect(photosBtn).toHaveText('Photos');

		// Right-edge alignment: the button's right edge should be within a
		// few pixels of the cell's right edge, even though the cell is
		// 200 px wide. Without the `width: fit-content; margin-left: auto`
		// pair, the button would stretch the full 200 px and its right edge
		// would still match - so we additionally assert the button is
		// NARROWER than the cell (which only holds if width is constrained).
		const { btnRight, cellRight, btnWidth, cellWidth } = await photosBtn.evaluate((el) => {
			const cell = el.parentElement as HTMLTableCellElement;
			const b = el.getBoundingClientRect();
			const c = cell.getBoundingClientRect();
			return { btnRight: b.right, cellRight: c.right, btnWidth: b.width, cellWidth: c.width };
		});
		// Right edges within the cell's right padding (`.sbgx-cell` uses 6 px)
		// plus the explicit inline 200 px width's intrinsic padding. The
		// pre-fix layout would have placed the button against the cell's
		// LEFT edge (~150+ px gap), so a 20 px tolerance is plenty to catch
		// any regression while staying robust to browser rounding.
		expect(Math.abs(cellRight - btnRight)).toBeLessThanOrEqual(20);
		// Button is meaningfully narrower than the cell - proves fit-content.
		expect(btnWidth).toBeLessThan(cellWidth - 50);
	});

	test('hides the Ko-fi badge when the GPX extension toolbar is also mounted', async ({ extensionPage }) => {
		// Both photo-export and the sister GPX extension drop a "Buy me a
		// coffee" badge into their toolbars. When both extensions are
		// active, Strava's My Activities page ends up with two stacked
		// toolbars and two identical Ko-fi pills - reads as a duplicate
		// ask. The GPX toolbar is the canonical one; ours suppresses
		// the badge when it detects `.sbgx-toolbar`.
		const kofi = extensionPage.locator('.sbpx-toolbar .sbpx-kofi');

		// Initial state: GPX is not mounted, so our Ko-fi shows.
		await expect(kofi).toBeVisible();

		// Simulate the GPX extension mounting its toolbar somewhere on the
		// page. Inserting it adjacent to ours is the realistic shape -
		// both toolbars normally sit above the activities table.
		await extensionPage.evaluate(() => {
			const tb = document.createElement('div');
			tb.className = 'sbgx-toolbar';
			tb.textContent = 'GPX toolbar (mock)';
			const table = document.querySelector('table');
			if (table?.parentElement) {
				table.parentElement.insertBefore(tb, table);
			}
		});

		// 100 ms observer debounce + a frame.
		await extensionPage.waitForTimeout(250);

		// Now hidden.
		await expect(kofi).toBeHidden();

		// Remove the GPX toolbar - the badge comes back on the next tick.
		await extensionPage.evaluate(() => {
			document.querySelector('.sbgx-toolbar')?.remove();
		});
		await extensionPage.waitForTimeout(250);
		await expect(kofi).toBeVisible();
	});

	test('ignores the nested inline-edit row inside td.edit-col', async ({ extensionPage }) => {
		// Strava renders an inline edit form inside `<td class="edit-col">`
		// on every activity row. That edit form contains a NESTED <table>
		// with its own <tbody> and <tr>, and the GPX extension's broken
		// "tbody tr" iterator drops sbgx-cell-check / sbgx-cell-dl cells
		// into that nested row too. An earlier version of our reconciler
		// used the same loose selectors and ended up routing the Photos
		// button into the hidden nested row - the user saw the button
		// disappear entirely when both extensions were active.
		//
		// This test reproduces that real-world DOM and asserts the Photos
		// button lands in the OUTER row's trailing sbgx-cell-dl, not in
		// the hidden nested one.
		await extensionPage.evaluate(() => {
			const tbody = document.querySelector('tbody');
			if (!tbody) return;
			const row = document.createElement('tr');
			row.innerHTML = `
				<td class="sbgx-cell sbgx-cell-check"><input type="checkbox" class="sbgx-row-cb"></td>
				<td>Run</td>
				<td>Thu, 15/05/2026</td>
				<td><a href="/activities/9000007777">Activity with edit-col</a></td>
				<td>1:00:00</td>
				<td>10.00 km</td>
				<td>50 m</td>
				<td>3</td>
				<td class="edit-col" style="display: none;">
					<form>
						<table>
							<tbody>
								<tr>
									<td class="sbgx-cell sbgx-cell-check"></td>
									<td><input type="text" name="name" value="nested form field"></td>
									<td class="sbgx-cell sbgx-cell-dl"></td>
								</tr>
							</tbody>
						</table>
					</form>
				</td>
				<td class="sbgx-cell sbgx-cell-dl"><button class="sbgx-btn sbgx-btn-primary sbgx-btn-row">GPX</button></td>
			`;
			tbody.appendChild(row);
		});

		// 100 ms observer debounce + a frame.
		await extensionPage.waitForTimeout(250);

		const outerRow = extensionPage.locator('tr[data-sbpx-id="9000007777"]');
		await expect(outerRow).toHaveCount(1);

		// The Photos button must be in the OUTER row's trailing sbgx-cell-dl,
		// sitting alongside the GPX button. The selector `:scope > td.sbgx-cell-dl`
		// only matches the direct child, which is exactly where the button
		// should be.
		const outerDl = outerRow.locator(':scope > td.sbgx-cell-dl');
		await expect(outerDl.locator('button.sbgx-btn-row')).toHaveText('GPX');
		await expect(outerDl.locator('button.sbpx-btn-row.sbpx-btn-row-coexisting')).toHaveText('Photos');

		// The Photos checkbox must be in the OUTER row's leading sbgx-cell-check,
		// not the nested one.
		const outerCheck = outerRow.locator(':scope > td.sbgx-cell-check');
		await expect(outerCheck.locator('input.sbgx-row-cb')).toHaveCount(1);
		await expect(outerCheck.locator('input.sbpx-row-cb.sbpx-row-cb-coexisting')).toHaveCount(1);

		// The nested edit-col row must NOT have any sbpx controls. If
		// reconcile crossed into it the assertions above might still pass
		// (the outer row would also get its own button), but this guard
		// catches the bug where reconcile fills BOTH rows.
		const nestedRow = extensionPage.locator('td.edit-col tbody tr');
		await expect(nestedRow.locator('input.sbpx-row-cb')).toHaveCount(0);
		await expect(nestedRow.locator('button.sbpx-btn-row')).toHaveCount(0);
		// And the nested row must not get our augmented marker, since
		// `injectAllRows` should skip it entirely.
		await expect(nestedRow).not.toHaveAttribute('data-sbpx-augmented', '1');
	});

	test('screen readers get named row controls and hear the status line', async ({ extensionPage }) => {
		// Each row's controls are named after its activity, not all alike.
		const firstRow = extensionPage.locator('tr[data-sbpx-id]').first();
		const name = (await firstRow.locator('a[href*="/activities/"]').first().textContent())!.trim();
		await expect(firstRow.locator('.sbpx-row-cb')).toHaveAttribute('aria-label', new RegExp(`: ${name}$`));
		await expect(firstRow.locator('.sbpx-btn-row')).toHaveAttribute('aria-label', new RegExp(`: ${name}$`));

		// The live region is in the accessibility tree but takes no room on screen.
		const announcer = extensionPage.locator('.sbpx-toolbar [role="status"]');
		await expect(announcer).toHaveCount(1);
		const box = await announcer.boundingBox();
		expect(box!.width).toBeLessThanOrEqual(1);

		// A run's result is announced (the fixture's activity pages have no media).
		await extensionPage.route('**/activities/*', async (route) => {
			await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<html><body></body></html>' });
		});
		await firstRow.locator('.sbpx-btn-row').click();
		await expect(announcer).toHaveText('No photos found in the selected activities.');
	});

	test('"Select all visible" ticks every row and updates the count', async ({ extensionPage }) => {
		const selectAll = extensionPage.locator('.sbpx-select-all-cb');
		await selectAll.check();
		const rowCbs = extensionPage.locator('.sbpx-row-cb');
		const count = await rowCbs.count();
		expect(count).toBe(5);
		for (let i = 0; i < count; i++) {
			await expect(rowCbs.nth(i)).toBeChecked();
		}
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('5 selected');
		await expect(extensionPage.locator('[data-role="bulk"]')).toBeEnabled();

		await selectAll.uncheck();
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('0 selected');
		await expect(extensionPage.locator('[data-role="bulk"]')).toBeDisabled();
	});

	test('toggling individual row checkboxes drives the count', async ({ extensionPage }) => {
		const cbs = extensionPage.locator('.sbpx-row-cb');
		await cbs.nth(0).check();
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('1 selected');
		await cbs.nth(1).check();
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('2 selected');
		await cbs.nth(0).uncheck();
		await expect(extensionPage.locator('[data-role="count"]')).toHaveText('1 selected');
	});

	test('bulk run with empty activity pages lands in "no photos found"', async ({ extensionPage }) => {
		await extensionPage.route('**/activities/*', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html><body><p>No photos.</p></body></html>',
			});
		});

		await extensionPage.locator('.sbpx-select-all-cb').check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]')).toHaveText(
			'No photos found in the selected activities.',
		);
	});

	test('per-row click fetches photos (probes bare URL first, falls back to sized)', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		// One photo, 2048-sized URL exposed on the page.
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'photo-A', largeUrl: `${cdn}/photo-A-2048x1536.jpg`, lat: 45.5, lng: 16.0 }],
				}),
			});
		});

		// Background-SW CORS fetches go through context.route(). The
		// service worker tries the bare URL first; if it 404s, falls back
		// to the sized URL. Stub bare → 404 to exercise the fallback path,
		// and sized → success with valid JPEG bytes.
		const fetched: string[] = [];
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			const url = route.request().url();
			fetched.push(url);
			if (url === `${cdn}/photo-A.jpg`) {
				await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
				return;
			}
			// Valid minimal JPEG SOI + EOI markers, no real image content.
			// piexifjs will treat this as JPEG and try (likely fail-silent) to
			// inject EXIF; either way the downloader proceeds.
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-btn-row').first().click();

		await expect
			.poll(async () => (await readCapturedAnchorClicks(extensionPage)).length, { timeout: 5000 })
			.toBeGreaterThan(0);

		// We expect TWO fetches: bare URL probe (404) and sized URL fallback (200).
		expect(fetched).toEqual(expect.arrayContaining([`${cdn}/photo-A.jpg`, `${cdn}/photo-A-2048x1536.jpg`]));

		const clicks = await readCapturedAnchorClicks(extensionPage);
		// Single-activity downloads embed the activity id in the filename
		// (rather than the date) so the user can tell which one they got.
		const zipClick = clicks.find((c) => c.download === 'strava_media_9000000001.zip');
		expect(zipClick).toBeDefined();
	});

	test('bare URL is used directly when it serves the original', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'photo-B', largeUrl: `${cdn}/photo-B-2048x2048.jpg` }],
				}),
			});
		});

		const fetched: string[] = [];
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			fetched.push(route.request().url());
			// Bare URL responds 200 - the SW should stop probing and use it.
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-btn-row').first().click();
		await expect
			.poll(async () => (await readCapturedAnchorClicks(extensionPage)).length, { timeout: 5000 })
			.toBeGreaterThan(0);

		// Just one fetch - the bare URL - because it succeeded on the first try.
		expect(fetched).toHaveLength(1);
		expect(fetched[0]).toBe(`${cdn}/photo-B.jpg`);
	});

	test('bulk run aggregates photos across activities (videos excluded by default)', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		const vidCdn = 'https://d35tn3x5zm6xrc.cloudfront.net';

		// Catch-all first (LIFO routing).
		await extensionPage.route('**/activities/*', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html><body></body></html>',
			});
		});
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'A', largeUrl: `${cdn}/A-2048x2048.jpg` }],
					videos: [{ id: 'V1', m3u8Url: `${vidCdn}/V1/hls/V1.m3u8`, thumbUrl: `${vidCdn}/V1/thumb.jpg` }],
				}),
			});
		});
		await extensionPage.route('**/activities/9000000002', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000002', { photos: [{ id: 'B', largeUrl: `${cdn}/B-2048x2048.jpg` }] }),
			});
		});

		const fetched: string[] = [];
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			fetched.push(route.request().url());
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});
		// Defensive: catch any accidental hits to the video CDN. With the
		// include-videos checkbox OFF, this should never be exercised.
		const videoFetched: string[] = [];
		await extensionPage.context().route(`${vidCdn}/**`, async (route) => {
			videoFetched.push(route.request().url());
			await route.abort();
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-select-all-cb').check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toHaveText(
			'Saved 2 photos from 2 activities.',
		);
		expect(videoFetched, 'no video CDN traffic when Include videos is off').toEqual([]);

		// Progress bar finishes at 100% and then hides on terminal state. We
		// can only inspect post-run (the bar advances fast against the test's
		// mocked CDN), but the final width and hidden flag together pin the
		// reset-on-finally behaviour.
		const progress = extensionPage.locator('.sbpx-toolbar-list [data-role="progress"]');
		await expect(progress).toBeHidden();
	});

	test('progress bar is visible during the downloading phase', async ({ extensionPage }) => {
		// Block the photo CDN with a manually-resolved promise so the run
		// stays in the 'downloading' stage long enough to observe the bar.
		// Once we've seen it, release the photo fetch and let the run finish.
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'slow', largeUrl: `${cdn}/slow-2048x2048.jpg` }],
				}),
			});
		});
		// Deferred-resolve handle: TS can't see the resolver flowing back from
		// inside the Promise executor, so we seed `release` with a no-op
		// fallback (eslint-disable comment kept narrow to this one line).
		// eslint-disable-next-line @typescript-eslint/no-empty-function
		let release: () => void = () => {};
		const releasing = new Promise<void>((resolve) => {
			release = resolve;
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await releasing;
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// While the CDN is paused the bar should be visible.
		const progress = extensionPage.locator('.sbpx-toolbar-list [data-role="progress"]');
		await expect(progress).toBeVisible();

		// Release the fetch and let the run finish.
		release();
		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toHaveText(
			'Saved 1 photo.',
		);
		await expect(progress).toBeHidden();
	});

	// Sanity check: the new fixture-level catch-all `/activities/*` route
	// does NOT shadow the per-test route overrides. This matters because
	// every bulk test relies on registering tighter `/activities/<id>`
	// routes after the fixture sets up its default. If Playwright route
	// LIFO ordering ever changes, this test fails first and loudly.
	test('per-test /activities/<id> routes still override the fixture default', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', { photos: [{ id: 'OVR', largeUrl: `${cdn}/OVR-2048x2048.jpg` }] }),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-btn-row').first().click();

		await expect
			.poll(async () => (await readCapturedAnchorClicks(extensionPage)).length, { timeout: 5000 })
			.toBeGreaterThan(0);
		const clicks = await readCapturedAnchorClicks(extensionPage);
		expect(clicks.find((c) => c.download === 'strava_media_9000000001.zip')).toBeDefined();
	});

	test('with Include videos on, videos are fetched as HLS and lands on savedMedia', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		const vidCdn = 'https://d35tn3x5zm6xrc.cloudfront.net';

		await extensionPage.route('**/activities/*', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html><body></body></html>',
			});
		});
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'A', largeUrl: `${cdn}/A-2048x2048.jpg` }],
					videos: [{ id: 'V1', m3u8Url: `${vidCdn}/V1/hls/V1.m3u8` }],
				}),
			});
		});

		// Stub the photo CDN.
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		// Stub the video CDN with a master m3u8 → media m3u8 → 2 segments
		// flow so the SW's HLS path is exercised end-to-end.
		await extensionPage.context().route(`${vidCdn}/V1/hls/V1.m3u8`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/vnd.apple.mpegurl',
				body: [
					'#EXTM3U',
					'#EXT-X-VERSION:3',
					'#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1080x1920',
					'media-hi.m3u8',
				].join('\n'),
			});
		});
		await extensionPage.context().route(`${vidCdn}/V1/hls/media-hi.m3u8`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/vnd.apple.mpegurl',
				body: [
					'#EXTM3U',
					'#EXT-X-VERSION:3',
					'#EXT-X-TARGETDURATION:6',
					'#EXTINF:5.000,',
					'seg-0.ts',
					'#EXTINF:5.000,',
					'seg-1.ts',
					'#EXT-X-ENDLIST',
				].join('\n'),
			});
		});
		const segmentFetched: string[] = [];
		await extensionPage.context().route(`${vidCdn}/V1/hls/seg-*.ts`, async (route) => {
			segmentFetched.push(route.request().url());
			// Each segment is 4 bytes of pretend MPEG-TS.
			await route.fulfill({
				status: 200,
				contentType: 'video/mp2t',
				body: Buffer.from([0x47, 0x00, 0x00, 0x00]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		// Tick the new toolbar checkbox.
		await extensionPage.locator('[data-role="include-videos"]').check();
		await extensionPage.locator('.sbpx-select-all-cb').check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toHaveText(
			'Saved - photos: 1, videos: 1 (activities: 1).',
		);
		// Both video segments fetched.
		expect(segmentFetched).toHaveLength(2);

		const clicks = await readCapturedAnchorClicks(extensionPage);
		// Single-activity run → filename embeds the activity id.
		const zipClick = clicks.find((c) => c.download === 'strava_media_9000000001.zip');
		expect(zipClick).toBeDefined();
	});

	// ----------  mixed-success failures ----------
	//
	// When some photos in a bulk run land and others fail (typically because
	// the CDN returns 404 for an expired URL), the downloader collects the
	// failures into `result.failed[]` and the toolbar shows a warn-kind
	// status reading "Saved N, skipped M (reason)". This test pins
	// that path so future changes to the failure-reporting flow don't
	// regress it silently.
	test('partial failures land on a warn-kind "Saved N, skipped M" status', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [
						// First photo: bare URL responds 200 - succeeds.
						{ id: 'ok-1', largeUrl: `${cdn}/ok-1-2048x2048.jpg` },
						// Second photo: every URL variant 404s - fails.
						{ id: 'gone', largeUrl: `${cdn}/gone-2048x2048.jpg` },
					],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			const url = route.request().url();
			if (url.includes('gone')) {
				// Both the bare URL probe and the sized URL fallback return 404,
				// so the SW exhausts every retry option and the downloader
				// records the failure with the 404 reason.
				await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// The terminal status reads "Saved N, skipped M (reason)" with
		// data-kind="warn". We only assert the leading prefix because the
		// exact reason text comes from the underlying fetch error and isn't
		// worth pinning verbatim.
		const status = extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]');
		await expect(status).toContainText('Saved 1, skipped 1');

		// Despite the failure, the successful photo still lands in a zip.
		const clicks = await readCapturedAnchorClicks(extensionPage);
		expect(clicks.find((c) => (c.download ?? '').endsWith('.zip'))).toBeDefined();
	});

	// ----------  HLS error path ----------
	//
	// When Include videos is on but the master m3u8 fails to load (CDN 404,
	// network drop, etc.), the video item should be skipped while the
	// surrounding photos still save. This protects against an HLS error
	// from poisoning the entire bulk run.
	test('HLS master m3u8 failure skips the video but the photo still saves', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		const vidCdn = 'https://d35tn3x5zm6xrc.cloudfront.net';

		await extensionPage.route('**/activities/*', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html><body></body></html>',
			});
		});
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'A', largeUrl: `${cdn}/A-2048x2048.jpg` }],
					videos: [{ id: 'V1', m3u8Url: `${vidCdn}/V1/hls/V1.m3u8` }],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});
		// Master m3u8 returns 404 - the SW's HLS path bails out before any
		// segment fetch, propagating the error back to the downloader.
		const masterAttempts: string[] = [];
		await extensionPage.context().route(`${vidCdn}/V1/hls/V1.m3u8`, async (route) => {
			masterAttempts.push(route.request().url());
			await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('[data-role="include-videos"]').check();
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Terminal status is warn-kind because exactly one item (the video)
		// failed. The wording mentions "skipped 1" regardless of how the
		// reason string ends up phrased.
		const status = extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]');
		await expect(status).toContainText('skipped 1');

		// Master was attempted (we didn't silently swallow the video).
		expect(masterAttempts.length).toBeGreaterThan(0);

		// Photo still saved.
		const clicks = await readCapturedAnchorClicks(extensionPage);
		expect(clicks.find((c) => (c.download ?? '').endsWith('.zip'))).toBeDefined();
	});

	// ----------  EXIF metadata injection sanity ----------
	//
	// The background SW round-trips each JPEG through piexifjs to embed the
	// activity name (ImageDescription) and, when available, GPS coordinates
	// before forwarding the bytes to the content script. Asserting the
	// embedded EXIF directly would require parsing the zip blob, which we
	// don't have a clean handle on in e2e. Instead, we run a tiny canary
	// that fetches a realistic minimal JPEG (SOI + APP0/JFIF + EOI) carrying
	// GPS-tagged photo metadata. If piexifjs ever crashes on this input the
	// downloader records a failure - that's our regression signal.
	test('piexifjs injection survives a minimal JPEG with GPS metadata', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [
						{
							id: 'exif-A',
							largeUrl: `${cdn}/exif-A-2048x2048.jpg`,
							// GPS coordinates and a caption force the EXIF path
							// to actually write into the JPEG (rather than no-op).
							lat: 35.6895,
							lng: 139.6917,
							caption: 'Tokyo run start',
						},
					],
				}),
			});
		});
		// Minimal JPEG: SOI (FFD8) + APP0/JFIF segment + EOI (FFD9). piexifjs
		// requires at least one APP segment to know where to splice the
		// EXIF block; the bare 4-byte JPEG used by other tests skips this
		// path. The 20 bytes below are the smallest valid JFIF container.
		const minimalJpeg = Buffer.from([
			0xff,
			0xd8, // SOI
			0xff,
			0xe0,
			0x00,
			0x10, // APP0 marker + length (16)
			0x4a,
			0x46,
			0x49,
			0x46,
			0x00, // 'JFIF\0'
			0x01,
			0x01,
			0x00,
			0x00,
			0x01,
			0x00,
			0x01,
			0x00,
			0x00, // version + density
			0xff,
			0xd9, // EOI
		]);
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: minimalJpeg });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// `ok`-kind status means piexifjs accepted the input. If it had
		// crashed, the downloader would have showed a warning or err status.
		const status = extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]');
		await expect(status).toContainText('Saved 1 photo');
	});

	// ----------  byte-content round-trip ----------
	//
	// The discovery + click assertions used to be the entire coverage; the
	// e2e suite never actually decoded the saved bytes. That gap let a
	// regression slip through where SW → content-script payloads got
	// `JSON.stringify`-ed (via `chrome.runtime.sendMessage`), turning each
	// photo into the literal string "[object Object]" inside the zip.
	//
	// This test serves a JPEG with a distinctive byte signature, drives a
	// download, fetches the resulting blob URL, and asserts the marker
	// appears verbatim in the zip bytes (STORE compression keeps them
	// uncompressed). It also asserts "[object Object]" is NOT present -
	// the exact signature of the historical regression.
	test('saved zip contains the actual JPEG bytes, not "[object Object]"', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		// A 32-byte payload with a distinctive ASCII tag ("SBPX-ROUNDTRIP")
		// embedded between the JPEG SOI and EOI markers. piexifjs will
		// happily try to inject EXIF; even if the bytes shift slightly, the
		// marker survives because the EXIF block is inserted between markers,
		// not in place of payload.
		const marker = 'SBPX-ROUNDTRIP';
		const markerBytes = Array.from(marker, (c) => c.charCodeAt(0));
		const pixelPayload = Buffer.from([
			0xff,
			0xd8, // SOI
			0xff,
			0xe0,
			0x00,
			0x10, // APP0 marker + length 16
			0x4a,
			0x46,
			0x49,
			0x46,
			0x00, // 'JFIF\0'
			0x01,
			0x01,
			0x00,
			0x00,
			0x01,
			0x00,
			0x01,
			0x00,
			0x00, // version + density
			...markerBytes, // distinctive payload
			0xff,
			0xd9, // EOI
		]);
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'rt', largeUrl: `${cdn}/rt-2048x2048.jpg` }],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: pixelPayload });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Once the terminal status reads "Saved", the zip blob URL is alive
		// and the click-capture handler has already kicked off the fetch.
		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);

		const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');

		// The marker survives verbatim somewhere in the zip's stored entry.
		// We search byte-wise because the zip header sits before the payload.
		const haystack = Buffer.from(zipBytes);
		expect(haystack.includes(Buffer.from(marker, 'ascii')), 'distinctive JPEG marker present in zip').toBe(true);

		// The historical [object Object] regression: stringified bytes
		// produce that literal ASCII sequence in the file. If it appears in
		// the zip, the SW response was JSON-serialized into garbage.
		expect(haystack.includes(Buffer.from('[object Object]', 'ascii')), 'no stringified-object garbage in zip').toBe(
			false,
		);
	});

	// ----------  chunked transfer path ----------
	//
	// Large videos historically failed with "Message exceeded maximum
	// allowed size of 64MiB" because the SW returned the entire base64
	// payload in one sendMessage call. The chunked transfer path holds
	// bytes in the SW under a `transferId` and lets the content script
	// drain them in pieces. Forcing the chunk size to a tiny value lets a
	// modest test fixture exercise the path without needing a real
	// 64+ MiB payload.
	test('chunked transfer path returns the same bytes as the inline path', async ({ extensionPage, context }) => {
		// Reach into the SW global to set the chunk-size override. The
		// extension SW exposes `__sbpx_chunk_size_override` for exactly
		// this purpose - see DEFAULT_CHUNK_SIZE in background.ts.
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		await sw!.evaluate(() => {
			(globalThis as { __sbpx_chunk_size_override?: number }).__sbpx_chunk_size_override = 4;
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		const marker = 'SBPX-CHUNKED-PATH-FIXTURE-CONTENT';
		const markerBytes = Array.from(marker, (c) => c.charCodeAt(0));
		// 64+ bytes well above the 4-byte chunk threshold, with the marker
		// near the middle so we exercise more than one chunk boundary.
		const pixelPayload = Buffer.from([
			0xff,
			0xd8,
			0xff,
			0xe0,
			0x00,
			0x10,
			0x4a,
			0x46,
			0x49,
			0x46,
			0x00,
			0x01,
			0x01,
			0x00,
			0x00,
			0x01,
			0x00,
			0x01,
			0x00,
			0x00,
			...markerBytes,
			0xff,
			0xd9,
		]);
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'chunked', largeUrl: `${cdn}/chunked-2048x2048.jpg` }],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: pixelPayload });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);

		const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');
		const haystack = Buffer.from(zipBytes);
		expect(haystack.includes(Buffer.from(marker, 'ascii')), 'distinctive marker survives chunked transfer').toBe(true);
		expect(haystack.includes(Buffer.from('[object Object]', 'ascii'))).toBe(false);

		// Clean up the SW override so it doesn't leak into subsequent tests.
		await sw!.evaluate(() => {
			delete (globalThis as { __sbpx_chunk_size_override?: number }).__sbpx_chunk_size_override;
		});
	});

	// ----------  Cancel button ----------
	//
	// The Cancel button is hidden when idle, shown while a bulk run is in
	// flight, and aborts the run on click. The downloader checks the abort
	// signal at every safe boundary (between activities during discovery,
	// between items during download) and throws an AbortError - which the
	// content script shows as warn-kind "Cancelled.".
	//
	// We pause the photo CDN with a deferred Promise so the run can't
	// finish before the cancel click lands; then we resolve the Promise
	// in the cleanup path so the route handler doesn't leak.
	test('Cancel button aborts an active run and lands on "Cancelled."', async ({ extensionPage }) => {
		// Pause the activity HTML fetch (the discovery phase). The
		// content script's discoverMediaForActivity uses `fetch(url,
		// { signal })`, so AbortController.abort() interrupts the
		// active request directly. (The download phase has its own test
		// below.)
		// eslint-disable-next-line @typescript-eslint/no-empty-function
		let release: () => void = () => {};
		const releasing = new Promise<void>((resolve) => {
			release = resolve;
		});
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await releasing;
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: '<!doctype html><html><body></body></html>',
			});
		});

		// Cancel button is hidden when idle (sanity check before we start).
		const cancelBtn = extensionPage.locator('.sbpx-toolbar-list [data-role="cancel"]');
		await expect(cancelBtn).toBeHidden();

		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Once busy, cancel becomes visible.
		await expect(cancelBtn).toBeVisible();
		await cancelBtn.click();

		// AbortError lands on warn-kind "Cancelled." status.
		const status = extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]');
		await expect(status).toHaveText('Cancelled.');

		// And the button is hidden again once the run resolves.
		await expect(cancelBtn).toBeHidden();

		// Release the paused fetch so the route handler unblocks and the
		// Playwright context doesn't leak a hanging request into the next test.
		release();
	});

	// Strava throttles page requests with HTTP 429 and a Retry-After. The
	// run waits it out and asks again instead of treating the activity as
	// having no photos.
	test('a rate-limited activity page is retried after Retry-After', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		let pageRequests = 0;
		await extensionPage.route('**/activities/9000000001', async (route) => {
			pageRequests++;
			if (pageRequests === 1) {
				await route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: 'Too Many Requests' });
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', { photos: [{ id: 'photo-A', largeUrl: `${cdn}/photo-A.jpg` }] }),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-btn-row').first().click();

		const statusText = extensionPage.locator('[data-role="status-text"]');
		await expect(statusText).toHaveText('Strava is limiting requests - retrying in 1 s…');
		await expect(statusText).toHaveText(/^Saved 1 /, { timeout: 5000 });
		expect(pageRequests).toBe(2);
	});

	test('an activity still rate-limited after its retries is reported, not passed over', async ({ extensionPage }) => {
		let pageRequests = 0;
		await extensionPage.route('**/activities/9000000001', async (route) => {
			pageRequests++;
			await route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: 'Too Many Requests' });
		});
		await extensionPage.locator('.sbpx-btn-row').first().click();

		// One request and three retries, a second apart; then the activity is
		// named as skipped rather than taken for one without photos.
		const status = extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]');
		await expect(status).toHaveText('Saved 0, skipped 1 (HTTP 429)', { timeout: 10_000 });
		expect(pageRequests).toBe(4);
	});

	// Cancel has to work during the download phase too. A photo or video is
	// fetched by the service worker on the content script's behalf; the
	// cancel reaches it as an `sbpx-abort` message, and the content script
	// stops waiting at once rather than when the worker is done.
	test('Cancel stops a run that is waiting on a download in the service worker', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', { photos: [{ id: 'slow', largeUrl: `${cdn}/slow.jpg` }] }),
			});
		});
		// The photo CDN never answers until the test lets it.
		// eslint-disable-next-line @typescript-eslint/no-empty-function
		let release: () => void = () => {};
		const releasing = new Promise<void>((resolve) => {
			release = resolve;
		});
		let requested = 0;
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			requested++;
			await releasing;
			await route.abort().catch(() => undefined);
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();
		// The run is past discovery and waiting on the photo.
		await expect.poll(() => requested).toBeGreaterThan(0);
		await extensionPage.locator('.sbpx-toolbar-list [data-role="cancel"]').click();

		const status = extensionPage.locator('[data-role="status"][data-kind="warn"] [data-role="status-text"]');
		await expect(status).toHaveText('Cancelled.');
		// Nothing was saved, and the worker asked for nothing more (the
		// sized-URL fallback, a retry) once it was told to stop.
		const asked = requested;
		await extensionPage.waitForTimeout(1500);
		expect(requested).toBe(asked);
		expect(await readCapturedAnchorClicks(extensionPage)).toHaveLength(0);

		release();
	});

	// ----------  DateTimeOriginal EXIF ----------
	//
	// Apple Photos / Lightroom rely on EXIF DateTimeOriginal to sort the
	// photo timeline. The downloader now reads `start_date_local` out of
	// the React-props blob (falling back to a per-photo `created_at` when
	// Strava exposes it) and writes the EXIF date in the SW. Verifying
	// the exact piexifjs output would need a JPEG parser in the test; we
	// instead use the same byte-content harness that proved bytes
	// round-trip and grep the zip for the EXIF date string, which
	// piexifjs writes verbatim as "YYYY:MM:DD HH:MM:SS".
	test('saved JPEG carries DateTimeOriginal EXIF from activity start_date_local', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'dto', largeUrl: `${cdn}/dto-2048x2048.jpg` }],
					startDateLocal: '2024-05-14T10:30:00',
				}),
			});
		});
		// 4x4 white JPEG produced by sharp at quality 50. The 22-byte
		// "JFIF + EOI" stub used elsewhere passes the success-status check
		// but trips piexifjs.insert with "Wrong JPEG data" because there's
		// no DQT/SOF/SOS structure to splice EXIF before - the injection
		// then silently falls back to the original bytes. This 267-byte
		// fixture has the canonical libjpeg DQT-first layout piexifjs
		// expects, so the EXIF write actually lands and we can grep for it.
		const sharpJpegBase64 =
			'/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAAD//Z';
		const realJpeg = Buffer.from(sharpJpegBase64, 'base64');
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: realJpeg });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);

		const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');
		const haystack = Buffer.from(zipBytes);
		// `Software` is unconditionally written by injectExif, so if even
		// that marker isn't present the whole EXIF block was dropped
		// (e.g. piexifjs.insert failed and we fell back to the original
		// bytes). Distinguishing "EXIF wrote but date is missing" from
		// "EXIF didn't write at all" makes regressions easier to localise.
		expect(haystack.includes(Buffer.from('Strava Bulk Photo Export', 'ascii')), 'EXIF Software tag present').toBe(true);
		// piexifjs writes the EXIF DateTime fields as ASCII in the format
		// "2024:05:14 10:30:00" - searchable byte-for-byte inside the zip
		// because STORE compression preserves them verbatim.
		expect(
			haystack.includes(Buffer.from('2024:05:14 10:30:00', 'ascii')),
			'EXIF DateTimeOriginal present in saved JPEG',
		).toBe(true);
	});

	// ----------  resume after failure ----------
	//
	// Saved-history skip flow: a previous run's mediaIds live in
	// chrome.storage.local, and the next run's discovery phase filters
	// them out. We seed the storage via the SW (which is where the
	// extension's chrome.storage permissions actually take effect),
	// then verify the status line distinguishes "saved with some
	// already saved" from a plain success. A second case proves the
	// "everything already saved" terminal state.
	test('saved-history skips previously downloaded items and reports the count', async ({ extensionPage, context }) => {
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		// Seed the saved set with one of the two mediaIds we're about to
		// expose via the fixture, then re-load to take effect.
		await sw!.evaluate(async () => {
			await chrome.storage.local.set({
				sbpx_saved_v1: {
					'old-photo': { savedAt: Date.now(), activityId: '9000000001' },
				},
			});
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [
						{ id: 'old-photo', largeUrl: `${cdn}/old-photo-2048x2048.jpg` },
						{ id: 'new-photo', largeUrl: `${cdn}/new-photo-2048x2048.jpg` },
					],
				}),
			});
		});
		const fetched: string[] = [];
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			fetched.push(route.request().url());
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Skipped-history success message: 1 saved, 1 skipped, 1 activity.
		const status = extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]');
		await expect(status).toContainText('Saved 1 photo (1 already saved).');

		// Only the new photo was fetched - the old one never hit the CDN.
		expect(fetched.filter((u) => u.includes('new-photo')).length).toBeGreaterThan(0);
		expect(fetched.filter((u) => u.includes('old-photo')).length).toBe(0);

		// Reset the saved set so subsequent tests aren't affected.
		await sw!.evaluate(async () => {
			await chrome.storage.local.remove('sbpx_saved_v1');
		});
	});

	test('"Re-download everything" toggle bypasses the saved-history filter', async ({ extensionPage, context }) => {
		const [sw] = context.serviceWorkers();
		await sw!.evaluate(async () => {
			await chrome.storage.local.set({
				sbpx_saved_v1: {
					'previously-saved': { savedAt: Date.now(), activityId: '9000000001' },
				},
			});
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'previously-saved', largeUrl: `${cdn}/previously-saved-2048x2048.jpg` }],
				}),
			});
		});
		const fetched: string[] = [];
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			fetched.push(route.request().url());
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		// Tick "Re-download everything" so the saved-history filter is bypassed.
		await extensionPage.locator('[data-role="force-fresh"]').check();
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Plain success status - no "already saved" qualifier.
		const status = extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]');
		await expect(status).toContainText('Saved 1 photo.');

		// Photo was fetched despite being in the saved set.
		expect(fetched.filter((u) => u.includes('previously-saved')).length).toBeGreaterThan(0);

		await sw!.evaluate(async () => {
			await chrome.storage.local.remove('sbpx_saved_v1');
		});
	});

	test('when every item is already saved, status reads "Nothing new to save"', async ({ extensionPage, context }) => {
		const [sw] = context.serviceWorkers();
		await sw!.evaluate(async () => {
			await chrome.storage.local.set({
				sbpx_saved_v1: {
					'fully-saved': { savedAt: Date.now(), activityId: '9000000001' },
				},
			});
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'fully-saved', largeUrl: `${cdn}/fully-saved-2048x2048.jpg` }],
				}),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Distinct success-kind message - not the "no photos found" warn.
		const status = extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]');
		await expect(status).toContainText('Nothing new to save');

		await sw!.evaluate(async () => {
			await chrome.storage.local.remove('sbpx_saved_v1');
		});
	});

	// ---------- filename template ----------
	//
	// Filename template lives in chrome.storage.sync; the downloader
	// renders {placeholder} substitutions against each MediaRef +
	// activity context. We seed a custom template via the SW (same
	// trick used by the saved-history tests), drive a download, fetch
	// the zip bytes, and grep for the rendered path. ZIP central-
	// directory entries store filenames as plain bytes so the path
	// appears verbatim inside the buffer.
	test('custom filename template renders into the zip entry path', async ({ extensionPage, context }) => {
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		// Template uses every fixture-controllable placeholder, so we can
		// pin all of them with a single haystack search.
		await sw!.evaluate(async () => {
			await chrome.storage.sync.set({
				sbpx_filename_template_v1: '{date}/{sport}/{activity_name}-{index:3}.{ext}',
			});
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'tmpl-A', largeUrl: `${cdn}/tmpl-A-2048x2048.jpg` }],
					startDateLocal: '2024-05-14T10:30:00',
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);

		const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');
		const haystack = Buffer.from(zipBytes);
		// Pin the high-leverage substrings rather than the full rendered
		// path so the test stays robust to fixture row-name rewording.
		// {date} resolves to "2024-05-14" (from startDateLocal),
		// {index:3} to "001", and {ext} to "jpg" (from the CDN pathname).
		// {sport} resolves to whatever the fixture's first-row first-td
		// says - we don't pin that text.
		expect(haystack.includes(Buffer.from('2024-05-14', 'utf8')), '{date} substitution present').toBe(true);
		expect(haystack.includes(Buffer.from('-001.jpg', 'utf8')), '{index:3}.{ext} substitution present').toBe(true);
		// And critically: the default template's hard-coded "photo-NN"
		// path must NOT appear - if the template wasn't loaded, the zip
		// would fall back to `{activity_id}/photo-01.jpg`.
		expect(
			haystack.includes(Buffer.from('photo-01.jpg', 'utf8')),
			'default-template path absent (custom template applied)',
		).toBe(false);

		// Reset the template so subsequent tests aren't affected.
		await sw!.evaluate(async () => {
			await chrome.storage.sync.remove('sbpx_filename_template_v1');
		});
	});

	test('options page loads, reads/writes chrome.storage.sync, and previews live', async ({
		extensionPage,
		context,
	}) => {
		// extensionPage is destructured so Chrome registers the SW (it
		// only spins up after the content script runs on a real page).
		// We don't otherwise interact with the page.
		void extensionPage;
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		// Reach into the SW global to derive the extension id (the SW URL
		// is `chrome-extension://<id>/...`) so the options page URL is
		// addressable without hardcoding a build hash.
		const swUrl = sw!.url();
		const extensionId = new URL(swUrl).host;
		const optionsUrl = `chrome-extension://${extensionId}/src/options.html`;

		const optionsPage = await context.newPage();
		await optionsPage.goto(optionsUrl);
		await optionsPage.waitForSelector('[data-role="template-input"]');

		const input = optionsPage.locator('[data-role="template-input"]');
		const preview = optionsPage.locator('[data-role="template-preview"]');

		// Default state: input shows the default template, preview
		// renders against the fixed PREVIEW_CTX.
		await expect(input).toHaveValue('{activity_id}/{kind}-{index}.{ext}');
		await expect(preview).toHaveText('18437723885/photo-01.jpg');

		// Edit the template; preview updates without needing a save.
		await input.fill('{date}/{sport}/{kind}-{index:3}.{ext}');
		await expect(preview).toHaveText('2024-05-14/Run/photo-001.jpg');

		// Save persists to chrome.storage.sync.
		await optionsPage.locator('[data-role="save"]').click();
		await expect(optionsPage.locator('[data-role="saved-confirmation"]')).toBeVisible();

		const stored = await sw!.evaluate(async () => {
			const got = await chrome.storage.sync.get('sbpx_filename_template_v1');
			return got.sbpx_filename_template_v1 as string | undefined;
		});
		expect(stored).toBe('{date}/{sport}/{kind}-{index:3}.{ext}');

		// Reset clears the stored value (back to default).
		await optionsPage.locator('[data-role="reset"]').click();
		await expect(input).toHaveValue('{activity_id}/{kind}-{index}.{ext}');
		const storedAfterReset = await sw!.evaluate(async () => {
			const got = await chrome.storage.sync.get('sbpx_filename_template_v1');
			return got.sbpx_filename_template_v1 as string | undefined;
		});
		expect(storedAfterReset).toBeUndefined();

		await optionsPage.close();
	});

	// ----------  per-photo created_at_local EXIF priority ----------
	//
	// When Strava exposes a per-photo `created_at_local` on the React-props
	// blob, it should beat the activity-level `start_date_local` for EXIF
	// DateTimeOriginal - that's the priority-one branch in
	// `toMediaRef` in src/photo-downloader.ts. The earlier EXIF test only
	// exercises the activity-level fallback; this one pins the per-photo
	// path so a regression in the field-name lookup is caught.
	test('per-photo created_at_local wins over activity start_date_local for EXIF date', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [
						{
							id: 'per-photo-date',
							largeUrl: `${cdn}/per-photo-date-2048x2048.jpg`,
							// Per-photo timestamp - should land in EXIF.
							createdAtLocal: '2023-12-01T08:15:30',
						},
					],
					// Activity-level timestamp - should be IGNORED in favor of the per-photo one.
					startDateLocal: '2024-05-14T10:30:00',
				}),
			});
		});
		// Same canonical 4x4 JPEG as the activity-level EXIF test - has the
		// DQT-first layout piexifjs needs to splice EXIF into. A bare 4-byte
		// JFIF+EOI stub trips `piexifjs.insert` and the injection silently
		// falls back to the original bytes.
		const sharpJpegBase64 =
			'/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAAD//Z';
		const realJpeg = Buffer.from(sharpJpegBase64, 'base64');
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: realJpeg });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);

		const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');
		const haystack = Buffer.from(zipBytes);
		// Per-photo date wins.
		expect(
			haystack.includes(Buffer.from('2023:12:01 08:15:30', 'ascii')),
			'per-photo created_at_local landed in EXIF DateTimeOriginal',
		).toBe(true);
		// And critically: the activity-level fallback was NOT used.
		expect(
			haystack.includes(Buffer.from('2024:05:14 10:30:00', 'ascii')),
			'activity start_date_local was ignored (per-photo field wins)',
		).toBe(false);
	});

	// ----------  parallel discovery ----------
	//
	// `downloadBulkPhotos` discovers media across activities with up to 3
	// workers pulling from a shared cursor. A regression that serialised
	// the loop (e.g. `await` outside the worker function, accidental
	// `for...of` over `activities`) would not break the type checker or
	// any existing test - the bytes still land. We prove parallelism by
	// counting the peak number of active `/activities/<id>` fetches: a
	// serial discovery peaks at 1, a parallel one peaks at >=2.
	test('discovery fetches multiple activity pages concurrently', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		let inFlight = 0;
		let peakInFlight = 0;
		// Gate the response on a brief shared delay so concurrent calls
		// have a chance to overlap. 50 ms is short enough to keep the
		// happy path fast and long enough that a 3-worker scheduler has
		// no excuse to serialise; a regression that serialised discovery
		// would deterministically peak at 1 even at this width.
		const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
		for (let i = 1; i <= 3; i++) {
			const id = `900000000${i}`;
			await extensionPage.route(`**/activities/${id}`, async (route) => {
				inFlight++;
				if (inFlight > peakInFlight) peakInFlight = inFlight;
				await sleep(50);
				try {
					await route.fulfill({
						status: 200,
						contentType: 'text/html; charset=utf-8',
						body: activityPageHtml(id, { photos: [{ id: `p-${id}`, largeUrl: `${cdn}/p-${id}-2048x2048.jpg` }] }),
					});
				} finally {
					inFlight--;
				}
			});
		}
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});

		await installAnchorClickCapture(extensionPage);
		// Tick the first 3 rows; that's exactly the discovery concurrency cap.
		const checkboxes = extensionPage.locator('.sbpx-row-cb');
		for (let i = 0; i < 3; i++) await checkboxes.nth(i).check();
		await extensionPage.locator('[data-role="bulk"]').click();

		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 3 photos',
		);
		// Discovery cap is `min(3, activities.length)` = 3. Allowing peak >= 2
		// keeps the assertion robust to one-handler ordering hiccups while
		// still failing decisively on full serialisation.
		expect(peakInFlight, 'discovery overlapped at least two activity fetches in flight').toBeGreaterThanOrEqual(2);
	});

	// ----------  fetchWithRetry on transient ----------
	//
	// `fetchWithRetry` in src/background.ts retries once on 429 / 5xx /
	// network errors with exponential backoff. The existing partial-
	// failure test only exercises the 404 path, which is explicitly NOT
	// retried (4xx other than 429 is "the URL is wrong, try the next
	// candidate"). A regression in the retry-on-transient branch - e.g.
	// off-by-one on attempt count, retrying 404s, dropping the retry
	// entirely - would not sh in any other test.
	test('photo fetch retries once on 503 and succeeds', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					// One photo - only the sized URL needs stubbing because the
					// bare URL has no `-WxH` suffix on this synthetic input.
					photos: [{ id: 'flaky', largeUrl: `${cdn}/flaky-2048x2048.jpg` }],
				}),
			});
		});
		// Per-URL hit counter so we can assert the retry actually happened
		// (the bare URL is tried first and 404s; the sized URL is the one
		// we're testing the retry policy against).
		const hits: Record<string, number> = {};
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			const url = route.request().url();
			hits[url] = (hits[url] ?? 0) + 1;
			// Bare URL (no `-WxH`) doesn't exist for this fixture - 404
			// passes through to the next candidate without retry.
			if (!/-\d+x\d+\.jpg$/.test(url)) {
				await route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
				return;
			}
			// Sized URL: first attempt 503 (retryable), second attempt 200.
			if (hits[url] === 1) {
				await route.fulfill({ status: 503, contentType: 'text/plain', body: 'service unavailable' });
				return;
			}
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-row-cb').first().check();
		await extensionPage.locator('[data-role="bulk"]').click();

		// Photo lands in the zip despite the first 503.
		await expect(extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]')).toContainText(
			'Saved 1 photo',
		);
		const sizedUrl = `${cdn}/flaky-2048x2048.jpg`;
		expect(hits[sizedUrl], 'sized URL was hit exactly twice (one 503 retry + one 200)').toBe(2);
	});

	// ----------  sanitizeFilename path-traversal defence ----------
	//
	// `sanitizeFilename` (post-template whole-string pass) splits the
	// rendered path on `/` and filters empty, `.`, and `..` segments
	// before it lands in the zip - belt-and-suspenders over JSZip's own
	// path normalisation. A regression that dropped the filter (or
	// reordered it before the `/`-preserving sanitization that creates
	// subdirectories) would let a hostile template produce a path with
	// `..` or `//` in it.
	test('hostile template segments (.., .) are filtered from the zip path', async ({ extensionPage, context }) => {
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		// Template injects literal `..` and `.` segments around real
		// placeholders. After sanitizeFilename:
		//   `9000000001/../traversal/./{kind}-{index}.{ext}`
		//   -> split: ['9000000001', '..', 'traversal', '.', 'photo-01.jpg']
		//   -> filter: ['9000000001', 'traversal', 'photo-01.jpg']
		//   -> join:   '9000000001/traversal/photo-01.jpg'
		await sw!.evaluate(async () => {
			await chrome.storage.sync.set({
				sbpx_filename_template_v1: '{activity_id}/../traversal/./{kind}-{index}.{ext}',
			});
		});

		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		await extensionPage.route('**/activities/9000000001', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml('9000000001', {
					photos: [{ id: 'trav', largeUrl: `${cdn}/trav-2048x2048.jpg` }],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
		});

		try {
			await installAnchorClickCapture(extensionPage);
			await extensionPage.locator('.sbpx-row-cb').first().check();
			await extensionPage.locator('[data-role="bulk"]').click();
			await expect(
				extensionPage.locator('[data-role="status"][data-kind="ok"] [data-role="status-text"]'),
			).toContainText('Saved 1 photo');

			const zipBytes = await waitForZipBytes(extensionPage, 'strava_media_9000000001.zip');
			const haystack = Buffer.from(zipBytes);
			// Cleaned path is present.
			expect(
				haystack.includes(Buffer.from('9000000001/traversal/photo-01.jpg', 'utf8')),
				'rendered path has the `..` and `.` segments filtered out',
			).toBe(true);
			// And the dangerous shapes are not.
			expect(haystack.includes(Buffer.from('/../', 'utf8')), 'parent-traversal segment absent').toBe(false);
			expect(haystack.includes(Buffer.from('//', 'utf8')), 'empty (double-slash) segment absent').toBe(false);
			expect(haystack.includes(Buffer.from('/./', 'utf8')), 'self-segment absent').toBe(false);
		} finally {
			// Reset the template even if assertions threw, so subsequent tests
			// don't inherit the hostile pattern.
			await sw!.evaluate(async () => {
				await chrome.storage.sync.remove('sbpx_filename_template_v1');
			});
		}
	});

	// ----------  options page save failures ----------
	//
	// `saveFilenameTemplate` now re-throws on storage failure (quota
	// exceeded, runtime gone). The options page's `persist()` helper
	// catches and shows `optionsSaveFailed` next to the Save button
	// instead of falsely confirming "Saved." over a write that never
	// landed. We stub `chrome.storage.sync.set` to throw and assert the
	// inline failure text appears.
	test('options page shows error inline when storage.sync.set rejects', async ({ extensionPage, context }) => {
		void extensionPage; // forces SW registration
		const [sw] = context.serviceWorkers();
		expect(sw, 'extension service worker is registered').toBeDefined();
		const extensionId = new URL(sw!.url()).host;
		const optionsPage = await context.newPage();
		try {
			await optionsPage.goto(`chrome-extension://${extensionId}/src/options.html`);
			await optionsPage.waitForSelector('[data-role="template-input"]');

			// Override chrome.storage.sync.set on the options-page world so
			// the persist call rejects with a deterministic error message.
			await optionsPage.evaluate(() => {
				chrome.storage.sync.set = (): Promise<void> => Promise.reject(new Error('TEST_QUOTA_EXCEEDED'));
			});

			// Enter a non-default value so saveFilenameTemplate takes the
			// `.set` branch (an empty/default value would call `.remove`
			// instead, bypassing the override).
			const input = optionsPage.locator('[data-role="template-input"]');
			await input.fill('{date}/{activity_id}/{kind}-{index}.{ext}');
			await optionsPage.locator('[data-role="save"]').click();

			const confirmation = optionsPage.locator('[data-role="saved-confirmation"]');
			await expect(confirmation).toBeVisible();
			await expect(confirmation).toContainText('Save failed:');
			await expect(confirmation).toContainText('TEST_QUOTA_EXCEEDED');
		} finally {
			await optionsPage.close();
		}
	});
});

/**
 * Single-activity page tests. These load `/activities/<id>` (the page a
 * Strava user is on when viewing one activity), and exercise the
 * single-mode toolbar that mounts under `#activity-photos-container`.
 *
 * The single-mode toolbar differs from the list-mode toolbar in three
 * behavioral ways:
 *   1. The bulk button is enabled out of the gate (no selection required).
 *   2. The button reads "Download photos" and operates on the implicit
 *      activity from the URL.
 *   3. The status line drops to its own row (full toolbar width) once a
 *      message is set, and is hidden entirely when empty.
 * Each behavior gets a dedicated assertion below.
 */
test.describe('Single-activity page', () => {
	test.use({ fixtureKind: 'activity' });

	test('mounts the single-mode toolbar inside the photos container', async ({ extensionPage }) => {
		const toolbar = extensionPage.locator('.sbpx-toolbar-single');
		await expect(toolbar).toBeVisible();
		// Lives inside Strava's photos container, not above the (non-existent) table.
		await expect(extensionPage.locator('#activity-photos-container .sbpx-toolbar-single')).toHaveCount(1);
		// No select-all or count widgets in single mode.
		await expect(extensionPage.locator('.sbpx-select-all-cb')).toHaveCount(0);
		await expect(extensionPage.locator('[data-role="count"]')).toHaveCount(0);
		// Include-videos is still present.
		await expect(extensionPage.locator('[data-role="include-videos"]')).toBeVisible();
	});

	test('bulk button starts enabled (activity is implicit, no selection needed)', async ({ extensionPage }) => {
		// In list mode the bulk button starts disabled (no rows checked).
		// In single mode the activity from the URL is the implicit target,
		// so the button is immediately actionable.
		const bulk = extensionPage.locator('[data-role="bulk"]');
		await expect(bulk).toBeVisible();
		await expect(bulk).toBeEnabled();
		await expect(bulk).toHaveText('Download photos');
	});

	test('status line lands on its own row beneath the controls, full toolbar width', async ({ extensionPage }) => {
		// Seed a status message - we don't want to wait for a real download
		// to land in a particular kind, we just need any non-empty text.
		await extensionPage.evaluate(() => {
			const span = document.querySelector<HTMLElement>('.sbpx-toolbar-single [data-role="status-text"]');
			if (span) span.textContent = 'Saved 3 photos to your downloads folder.';
		});

		const measurements = await extensionPage.evaluate(() => {
			const t = document.querySelector<HTMLElement>('.sbpx-toolbar-single')!;
			const btn = t.querySelector<HTMLElement>('.sbpx-btn-primary')!.getBoundingClientRect();
			const status = t.querySelector<HTMLElement>('.sbpx-status')!.getBoundingClientRect();
			return {
				statusBelowButton: status.top >= btn.bottom,
				statusFullWidth: status.width > t.getBoundingClientRect().width - 80,
			};
		});
		expect(measurements.statusBelowButton, 'status drops to row 2').toBe(true);
		expect(measurements.statusFullWidth, 'status takes the full toolbar width').toBe(true);
	});

	test('empty status collapses (no blank strip under the controls)', async ({ extensionPage }) => {
		// Toolbar just mounted, status hasn't been set - the row should be
		// `display: none` so the toolbar reads as a single row.
		const visible = await extensionPage.evaluate(() => {
			const status = document.querySelector<HTMLElement>('.sbpx-toolbar-single .sbpx-status')!;
			return getComputedStyle(status).display !== 'none';
		});
		expect(visible).toBe(false);
	});

	test('Ko-fi badge is omitted on single-activity toolbar', async ({ extensionPage }) => {
		// The "Buy me a coffee" pill makes sense on the activities-list page
		// where the toolbar stretches across the full table width; on the
		// single-activity page the toolbar lives inside a narrow photos
		// container and the badge would crowd the action button. Locking this
		// behavior down so a future refactor doesn't accidentally bring it
		// back across both modes.
		await expect(extensionPage.locator('.sbpx-toolbar-single .sbpx-kofi')).toHaveCount(0);
	});

	test('one-click download fetches photos and writes strava_media_<id>.zip', async ({ extensionPage }) => {
		const cdn = 'https://dgtzuqphqg23d.cloudfront.net';
		// Override the fixture default so this specific activity returns
		// a page with one photo's worth of react-props.
		await extensionPage.route(`**/activities/${SINGLE_FIXTURE_ACTIVITY_ID}`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: activityPageHtml(SINGLE_FIXTURE_ACTIVITY_ID, {
					photos: [{ id: 'single-A', largeUrl: `${cdn}/single-A-2048x2048.jpg` }],
				}),
			});
		});
		await extensionPage.context().route(`${cdn}/**`, async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'image/jpeg',
				body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
			});
		});

		await installAnchorClickCapture(extensionPage);
		await extensionPage.locator('.sbpx-toolbar-single [data-role="bulk"]').click();

		await expect
			.poll(async () => (await readCapturedAnchorClicks(extensionPage)).length, { timeout: 5000 })
			.toBeGreaterThan(0);
		const clicks = await readCapturedAnchorClicks(extensionPage);
		expect(clicks.find((c) => c.download === `strava_media_${SINGLE_FIXTURE_ACTIVITY_ID}.zip`)).toBeDefined();
	});

	test('a table of activity links on an activity page is not taken for the activities list', async ({
		extensionPage,
	}) => {
		// An activity without photos, whose page has a table that links to
		// `/activities/…` (as Strava's segment and lap tables do).
		await extensionPage.route('**/activities/9000000555', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'text/html; charset=utf-8',
				body: `<!doctype html><html><body><h1 class="activity-name">No photos</h1>
<table class="segments"><tbody>
<tr><td><a href="/activities/9000000555/segments/1">Climb</a></td></tr>
<tr><td><a href="/activities/9000000555/segments/2">Sprint</a></td></tr>
</tbody></table></body></html>`,
			});
		});
		await extensionPage.goto('https://www.strava.com/activities/9000000555');
		// Give the content script's first pass time to run.
		await extensionPage.waitForTimeout(500);
		await expect(extensionPage.locator('.sbpx-toolbar')).toHaveCount(0);
		await expect(extensionPage.locator('.sbpx-row-cb')).toHaveCount(0);

		// The script is alive: photos arriving later still get the toolbar,
		// and the table is still left alone.
		await extensionPage.evaluate(() => {
			const container = document.createElement('div');
			container.id = 'activity-photos-container';
			container.innerHTML = '<div data-react-class="MediaThumbnailList"></div>';
			document.body.appendChild(container);
		});
		await expect(extensionPage.locator('.sbpx-toolbar-single')).toHaveCount(1);
		await expect(extensionPage.locator('.sbpx-row-cb')).toHaveCount(0);
	});

	test('dark-mode CSS variables flip when html.dark is set', async ({ extensionPage }) => {
		// Light-mode baseline.
		const light = await extensionPage.evaluate(() => {
			const t = document.querySelector<HTMLElement>('.sbpx-toolbar-single')!;
			return getComputedStyle(t).backgroundColor;
		});
		// Flip to dark via the explicit class Strava uses on its own toggle.
		const dark = await extensionPage.evaluate(() => {
			document.documentElement.classList.add('dark');
			const t = document.querySelector<HTMLElement>('.sbpx-toolbar-single')!;
			return getComputedStyle(t).backgroundColor;
		});
		// Light is white-ish (rgb(255,255,255)), dark is our charcoal (rgb(28,31,38)).
		expect(light).toBe('rgb(255, 255, 255)');
		expect(dark).toBe('rgb(28, 31, 38)');
	});
});
