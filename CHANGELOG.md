# Changelog

All notable changes will be documented here. Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are SemVer.

## [Unreleased]

## [1.1.0] - 2026-12-10

### Added

- **Rate limits are waited out.** Discovery asks Strava for each selected activity's page, and a page answered with HTTP 429 used to count as an activity without photos. A 429 now pauses the run's page requests for Strava's `Retry-After` (else 5 s, 10 s, 20 s), shows "Strava is limiting requests - retrying in N s…" and retries up to three times; **Cancel** ends the wait. An activity still throttled after that is counted as skipped ("Saved 12, skipped 1 (HTTP 429)") rather than passed over. The service worker's CDN retry honours `Retry-After` too.
- **Screen readers hear the status line.** Results, errors and "Cancelled." go through a visually hidden live region - progress once per stage, not once per file. Each row's checkbox and **Photos** button is named after its activity, and the spinner and progress bar slow down or stop animating under `prefers-reduced-motion`.
- **A missing activity table is reported in the console.** Everything on My Activities hangs off Strava's markup, and when it changes the toolbar just never appeared. If no activity table is found within ten seconds, a `[Strava Bulk Photo Export]` console warning now says so and points at the issue tracker.
- **Unit tests.** `npm run test:unit` runs 65 tests under `node --test`, straight from the TypeScript sources: media discovery, EXIF, the HLS playlist parser, zip paths and the zip writer, the worker's transfer store, retry timing, the saved history and the message files (every locale has every message with the same placeholders; the store description fits 132 characters).

### Changed

- **Zips are built with fflate instead of JSZip**, written as files arrive rather than assembled at the end from a second copy of everything. Entries are stored, as before. The content script went from 120 kB to 32 kB.
- **Status wording.** A run that saved photos and videos reads "Saved - photos: 2, videos: 1 (activities: 1)." and a partial failure "Saved 3, skipped 1 (HTTP 404)", so both are right for any count, in every language.
- **`content.ts`, `background.ts` and `photo-downloader.ts` are split up**: reading an activity page (`discovery.ts`), EXIF (`exif.ts`), the playlist parser (`hls.ts`), the worker's transfer store (`transfers.ts`), retry timing (`retry.ts`), the zip writer (`zip.ts`) and zip entry paths (`zip-paths.ts`).
- **The page observer does less work.** A burst of mutations schedules one pass on the next frame, the toolbar's own updates (the status line changes with every file) schedule none, and what a pass writes no longer triggers another. On an activity page without photos the observer stops after 30 seconds.
- **The English fallback strings are generated** from `_locales/en/messages.json` (`npm run i18n` → `src/i18n-messages.ts`) instead of being kept in step by hand.
- **The build no longer downloads anything.** The Ko-fi button image was fetched from Ko-fi's CDN on every build and silently replaced by a placeholder when that failed. The same bytes are now committed as `src/kofi.png`; `scripts/build-kofi.js` and `npm run kofi` are gone.
- **Sourcemaps are back on**, with `@crxjs/vite-plugin` 3, which no longer breaks the content script when they are.
- **Tests run headless.** The Playwright suite runs Chromium's new headless mode, which loads extensions, so `npm test` opens no windows and CI needs no `xvfb-run`; `PWTEST_HEADED=1` shows the window.
- **CI installs dependencies twice instead of five times.** Lint, format, type-check and unit tests are steps of one job, and the e2e job does the build it tests. The job names changed (`Check`, `Build and E2E (Playwright)`), which matters if branch protection requires the old ones.
- **A release tag is verified before anything is published.** `release.yml` refuses a tag that doesn't match `package.json`'s version, has no `CHANGELOG.md` entry, or isn't a commit on `main`, and runs the unit and e2e suites first. A release's description is its `CHANGELOG.md` section and the zip's SHA-256; the release action is pinned to a commit and permissions are per job. With Chrome Web Store API credentials configured, the released zip is also uploaded to the store as a draft.
- **`PRIVACY.md` says what is kept in the browser**: the saved-items history (local, 30 days) and the filename template (sync storage). Both date from 1.0; the policy hadn't mentioned them.

### Fixed

- **A Strava tab could freeze during discovery.** The fallback scan for an activity's media looped forever when a `[` that closed before a `"media_type"` mention was the nearest one in front of it - `"sizes":[1,2],"media_type":1`, or an unrelated `[edit]` link earlier in the page. It only runs when the primary DOM path finds nothing, which is why it went unnoticed.
- **Captions and activity names outside Latin-1 were corrupted in EXIF.** "Vožnja do Šestina" was written as "Vo~nja do \`estina": one byte per character, the high half of each code point dropped. Text is now written as UTF-8, with the 1024 limit counted in bytes and cut between characters.
- **A photo's own EXIF was wiped.** Writing ours replaced the whole block, so a JPEG that arrived with its camera's orientation, make or settings lost them. Ours is now merged into what's there; the camera's capture time and position win over Strava's, the caption wins over a camera's description. Within `piexifjs`'s limits: tags newer than EXIF 2.3 are not carried over, and a file whose EXIF it can't parse is saved as it came, without our additions.
- **Captions were written HTML-escaped** ("Tom &amp;amp; Jerry").
- **Videos over 64 MiB could not be downloaded**, and failed with "Too many concurrent large downloads". The worker's limit on held payloads applied to a single one; and since four downloads ran at once, two mid-sized videos failed each other the same way. One payload is now always taken, a run fetches one video at a time, and a full store (another tab's downloads) is waited for by the worker, with the file in hand. A video whose segment fails stops fetching the rest.
- **Two files with the same path in the zip left one.** With a template that leaves out `{activity_id}` and two activities of the same name - or a `{date}` that is unknown - the later file replaced the earlier, while both were counted as saved and recorded in the history. The second now gets `-2` before its extension.
- **Zip names were dated in UTC**, so east of Greenwich a zip saved in the morning carried yesterday's date. They use the local calendar day.
- **Cancel only took effect between items.** The page kept waiting for the photo or video the service worker was fetching, and the worker went on to fetch every remaining segment of a video for a run that was over. Cancel now stops the wait at once and aborts the worker's requests.
- **An activity page's own tables got checkboxes.** On `/activities/<id>` without photos, any table linking to `/activities/…` - Strava's segment and lap tables - was taken for the activities list.
- **"Saved 1 photos from 1 activities."** A row's **Photos** button and an activity page now end on "Saved 3 photos." or "Saved 1 photo.", and "Preparing 1 activity…" has its singular too, chosen with `Intl.PluralRules` for the language the messages are in. Czech, Polish and Russian, which have more than two forms, word their plural count-neutrally. The new strings are machine-translated, like the rest.
- **One activity's saved items could hide another's.** An item Strava lists without an id was known as `p-0`, `p-1`, … in the saved history, the same for every activity.
- **History writes could overwrite each other.** Two runs finishing moments apart both read the old history, and the second write dropped what the first recorded. Writes now queue, and a stored value of the wrong shape counts as an empty history.
- **A failed chunked transfer kept its bytes in the worker** for five minutes, counting against the limit for the downloads after it.

## [1.0.1] - 2026-06-07

### Fixed

- **Path traversal in zip entries.** `sanitizeFilename` now drops empty, `.`, and `..` segments from the rendered template path so a hostile activity name or template can't produce an unsafe entry like `/../foo`. JSZip neutralised these in practice, but leaning on that for path safety was fragile.
- **Service-worker eviction mid-drain.** When the MV3 SW is evicted while a chunked transfer is in flight, the content script surfaces an actionable "Download transfer lost – reload the page" status instead of the cryptic `transfer expired or unknown`.
- **Videos + saved-history status mis-label.** A bulk run that included videos AND skipped saved-history items was being reported as photos-only because the skipped-history branch took priority. The terminal-status helper now picks videos > skipped-history > photos-only.

### Changed

- **Chunked SW → content transport is pipelined.** The next `sbpx-read-chunk` request is dispatched before decoding the current slice's base64. For a 100 MiB video this roughly halves effective transport overhead.
- **`allAlreadySaved` status surfaces the skip count.** Reads "Nothing new to save – all N selected items are already in your downloads." Translated across all 15 locales.
- **Options-page save failures are surfaced inline.** `chrome.storage.sync` errors (quota exceeded, runtime gone) no longer silently swallow; the new `optionsSaveFailed` string is shown next to Save.
- **Multi-tab SW memory cap.** A 64 MiB cap on total held chunked transfers prevents a user with multiple tabs from blowing past Chrome's MV3 SW eviction threshold; over-cap requests return a clear "wait for in-flight downloads to finish" error.
- **EXIF `ImageDescription` is capped at 1024 chars** with a `…` truncation tail to defend oversized APP1 tags against downstream EXIF parsers.
- **`transferId` uses `crypto.randomUUID()`** instead of `Math.random` — 122 bits of entropy makes the id unguessable.
- **Download loop indexes activities by id.** A single `Map` lookup replaces `Array.find` per media item; matters at the 50-activity / 200-photo end of the range.

### Internal

- New E2E coverage: per-photo `created_at_local` EXIF priority, parallel activity discovery, `fetchWithRetry` 503 → 200 retry, path-traversal sanitization, options-page error branch.
- `waitForZipBytes` test helper uses `expect.poll` instead of a `Date.now` / `waitForTimeout` deadline race.
- Cleanup: dead `Number.isFinite` guard in filename-template `{index}` padding; double `Object.keys().length` call in saved-history prune.

## [1.0.0] - 2026-05-14

Initial public release.

### Added

- **Per-row export.** Each row in `https://www.strava.com/athlete/training` gets a **Photos** button at the end that downloads every photo attached to that activity. Indoor activities are not excluded - they can still have photos attached.
- **Bulk export.** Multi-select checkboxes plus a **Download photos** button in the toolbar. Multi-row selection produces a single `.zip` named `strava_photos_<date>.zip`, one folder per activity, original-resolution photos where Strava exposes them.
- **Single-activity page toolbar.** The same toolbar mounts beneath the photo thumbnails inside `#activity-photos-container` on `/activities/<id>` pages. Select-all and the count widget are omitted because the activity is implicit from the URL; the primary Download photos button starts enabled. One-click downloads the activity's media as `strava_media_<activity-id>.zip`. In single mode a long terminal status drops onto its own wrapped row beneath the controls, so it never gets clipped; the row collapses when the message is empty.
- **Max-resolution probe.** The service worker tries the size-stripped (bare) photo URL before falling back to the `-2048xN` variant Strava renders on the page, so you get the upload original whenever the CDN serves it.
- **EXIF metadata preserved.** GPS coordinates, caption, and the activity name are written back into each downloaded JPEG via `piexifjs`. Photo-library apps (Apple Photos, Lightroom, etc.) pick up the GPS pin and description automatically. Non-JPEG responses pass through untouched.
- **Video download (optional).** Toolbar "Include videos" checkbox - when on, HLS streams (`.m3u8` + `.ts` segments) are downloaded by the service worker, concatenated into a single MPEG-TS file per video, and bundled alongside photos in the zip (`<activity-id>/video-NN.ts`). `ffmpeg -i video-01.ts -c copy video-01.mp4` losslessly remuxes to MP4 if you prefer that container. When videos are included the output filename switches to `strava_media_<date>.zip`.
- **JSON-based discovery.** Activity pages embed photo and video data as a React-props JSON blob; the extension parses that directly (with a regex fallback) instead of guessing from HTML. Cleaner, faster, and gives us structured metadata for the EXIF step.
- **Dark mode.** The toolbar matches Strava's own dark theme. Respects both the OS-level `prefers-color-scheme: dark` and Strava's explicit toggles (`html.dark`, `body.dark`, `[data-theme='dark']`, `[data-color-scheme='dark']`). The brand-orange primary button stays the same in both modes; surface, borders, text, status colours, and the spinner track flip.
- **No-photo handling.** Activities the user selected that have no photos are silently skipped during discovery; if no selected activity has any media at all, the toolbar surfaces "No photos found." (or "No photos or videos found." when Include videos is on).
- **Partial-failure handling.** Bulk runs where some photos succeed and others fail land on a warn-kind `Saved N items, skipped M (reason)` status; the successful items still bundle into a zip.
- **HLS error path.** If the master m3u8 fails to load, the affected video is recorded as a failure, but the photos in the same activity still save. A single bad video URL no longer poisons the whole run.
- **Progress and status.** Inline spinner plus localized status messages - `Preparing N activities…`, `Downloading N / M photos…` (or `… items…` when videos are mixed in), `Building zip…`, terminal success / partial-success / error states.
- **Localization.** 15 locales ship: `en` (source), `de`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `nb`, `pl`, `pt_BR`, `ru`, `zh_CN`, `zh_TW`, `cs`. Chrome picks the right one based on the user's browser language; missing keys fall back to `en`.
- **Privacy and trust model.** No backend, no analytics, no telemetry, no remote code. The only network destinations are `www.strava.com` (for activity HTML), Strava's photo CDN (`dgtzuqphqg23d.cloudfront.net`), and Strava's video CDN (`d35tn3x5zm6xrc.cloudfront.net`, only when Include videos is on). All fetches are gated on user clicks. See `PRIVACY.md`.
- **End-to-end test suite.** 16 Playwright behaviour tests across two fixtures: list-page toolbar mount, per-row injection, multi-select, route-override sanity, bare-URL probe + fallback, photos-only success, "no photos found", videos-on HLS path, mixed-success failures, HLS master 404 skip, piexifjs EXIF-injection canary, plus six single-activity-page tests covering toolbar mount inside `#activity-photos-container`, bulk button starting enabled, status-on-new-row layout, empty-status collapse, one-click download filename, and dark-mode CSS variable flipping. Plus 11 screenshot specs that regenerate the README crops and the Chrome Web Store carousel images automatically.

### Notes

- Manifest V3. The only declared `host_permissions` are the two Strava CDN hosts above; without these, MV3's CORS behaviour for content scripts would block every photo and video fetch. No `permissions` entries; no broad host access. The content-script `matches` cover `https://www.strava.com/athlete/training*`, `https://www.strava.com/activities/*`, and `https://www.strava.com/athletes/*`.
- The background service worker performs all CDN fetches, EXIF injection, and HLS muxing. Content scripts orchestrate UI and progress.
- Built with TypeScript 6, Vite 8 (Rolldown), and the `@crxjs/vite-plugin`. Runtime deps: `jszip`, `piexifjs`.

[1.1.0]: https://github.com/mladimatija/strava-bulk-photo-export/releases/tag/v1.1.0
[1.0.1]: https://github.com/mladimatija/strava-bulk-photo-export/releases/tag/v1.0.1
[1.0.0]: https://github.com/mladimatija/strava-bulk-photo-export/releases/tag/v1.0.0
