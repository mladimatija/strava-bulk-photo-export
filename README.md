# Strava Bulk Photo Export

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen?logo=node.js&logoColor=white)](package.json)
[![ko-fi](https://img.shields.io/badge/Ko--fi-Support-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/D1D51ZGOQK)

A small Chrome extension that adds **bulk photo (and optional video) export** to Strava's _My Activities_ page and to individual activity pages. Filter or search the list however you like in Strava's own UI, then pull every photo (and, if you tick the checkbox, every video) attached to those activities into a single zip - original resolution, EXIF preserved, one folder per activity, never copied to any third-party service.

> **Not affiliated with Strava, Inc.** "Strava" is a trademark of Strava, Inc.

## Screenshots

<!--
Every PNG below is regenerated automatically by `npm run test:screenshots`.
Playwright drives the two fixture pages in tests/fixtures/, takes one
screenshot per state, and writes them into docs/screenshots/ (tight bounding-
box crops, used here in the README) and docs/store/ (full 1280×800 captures,
used for the Chrome Web Store listing). If you see broken-image icons in
your render, you haven't run that command yet.
-->

### Activities list page

Cropped toolbar / row shots:

| Toolbar (idle)                           | Per-row buttons                                  | Bulk download, in progress                  |
| ---------------------------------------- | ------------------------------------------------ | ------------------------------------------- |
| ![Toolbar](docs/screenshots/toolbar.png) | ![Per-row buttons](docs/screenshots/per-row.png) | ![Bulk download](docs/screenshots/bulk.png) |

Full-page captures (same shots Chrome Web Store sees):

| List page, idle                                        | Bulk download, in progress,                                 |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| ![List page idle](docs/store/screenshot-1-toolbar.png) | ![Bulk progress](docs/store/screenshot-3-bulk-progress.png) |

| Row close-up                                            | Bulk download, success                                    |
| ------------------------------------------------------- | --------------------------------------------------------- |
| ![Row close-up](docs/store/screenshot-2-row-button.png) | ![Bulk success](docs/store/screenshot-4-bulk-success.png) |

### Single-activity page

Cropped toolbar shots:

| Idle (status hidden)                                            | "Saved 4 photos…"                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| ![Single-activity toolbar](docs/screenshots/single-toolbar.png) | ![Saved 4 photos](docs/screenshots/single-toolbar-saved.png) |

Full-page captures:

| Single activity, idle                                           | Single activity, success                                      |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| ![Single page idle](docs/store/screenshot-5-single-toolbar.png) | ![Single success](docs/store/screenshot-6-single-success.png) |

---

## What it does

The extension augments three groups of Strava pages: the activities list (`/athlete/training`), individual activity pages (`/activities/<id>`), and athlete profile photo views (`/athletes/<id>/...`). On each it:

**On the activities list page**, it inserts a toolbar above the table with a Select-all-visible checkbox, an Include-videos toggle, and a primary Download photos button. Each row in the table gets a checkbox at the front and a Photos button at the end. Clicking the row button downloads photos for that single activity. Multi-row selection plus the toolbar button produces a single zip named `strava_photos_<date>.zip` (or `strava_media_<date>.zip` when Include videos is on), one folder per activity, original-resolution photos where Strava exposes them.

**On a single-activity page**, the same toolbar mounts beneath the photo thumbnails inside `#activity-photos-container`, with Select-all and the count widget omitted because the activity is implicit from the URL. The bulk button starts enabled and is labeled Download photos. One click downloads every photo from the current activity as `strava_media_<activity-id>.zip`, with the status message dropping onto its own row beneath the controls so a long "Saved 12 photos…" never gets clipped.

**On every page**, activities with no photos are skipped silently – no empty folders. The toolbar surfaces a `No photos found` warning when none of the selected activities have any media, and a partial-success `Saved N, skipped M (reason)` warning when some photo fetches fail while others succeed.

Everything else - search, sport filter, date filter, sort, pagination - is Strava's own UI. The extension just hooks into whatever's currently on screen.

## Other features

**Max-resolution photos.** The service worker probes the bare (size-stripped) photo URL before falling back to the `-2048xN` variant Strava renders inline, so the resulting zip contains the upload original whenever the CDN serves it.

**EXIF metadata preserved.** For each JPEG, the service worker writes the photo's caption (or, without one, the activity name) into `ImageDescription`, the capture date, and (when Strava recorded them) GPS coordinates into the GPS IFD via `piexifjs`. Apple Photos, Lightroom, and any other library tool will pin the photo on a map and sort it by when it was taken. The EXIF the file already carries is kept - the camera's orientation, make and settings, and its own capture time and position, which win over Strava's - as far as `piexifjs` can read it: tags newer than EXIF 2.3 are not carried over, and a file whose EXIF it can't parse is saved exactly as it came, without the additions. Text is written as UTF-8, so captions in any script survive. Non-JPEG responses pass through untouched.

**Optional video export.** Tick the toolbar's Include videos checkbox and the run also pulls Strava's HLS streams. The service worker fetches the master `.m3u8`, picks the highest-bandwidth variant, concatenates every `.ts` segment, and bundles the result as `video-NN.ts` inside each activity's folder. Videos are fetched one at a time and can be any size. Run `ffmpeg -i video-01.ts -c copy video-01.mp4` to remux losslessly to MP4 if you prefer that container.

**Picks up where it left off.** Items saved in the last 30 days are skipped on the next run, so a weekly export only fetches what's new; tick **Re-download everything** to ignore that. The history lives in the browser's local extension storage.

**Your own file names.** The extension's options page (click its toolbar icon) takes a template for the path of each file inside the zip - `{activity_id}/{kind}-{index}.{ext}` by default, with `{activity_name}`, `{sport}`, `{date}` and `{date_long}` also available. Two files that would land on the same path both stay: the second gets `-2` before its extension.

**Cancel, and rate limits.** **Cancel** stops a run at once, including a photo or video the service worker is in the middle of fetching, and nothing is saved. When Strava answers a page request with HTTP 429 the run waits for the time Strava asks for and carries on.

**Accessible.** Results and errors are announced to screen readers through a live region (progress once per stage, not once per file), each row's checkbox and button is named after its activity, and the spinner and progress bar respect `prefers-reduced-motion`.

**Localized UI.** 15 locales ship out of the box; missing keys fall back to English. Chrome picks the right one based on the user's browser language - no extension setting required.

## Why it exists

Strava has no way to bulk-export the photos you've attached to your activities. The official full-account export buried in account settings ships your activity files, but not the photos. Strava's mobile and web UI only lets you save them one tap or right-click at a time.

If you've been on Strava for years and have a few thousand photos in there, that adds up.

## Why a browser extension instead of a hosted service

Two answers, the rest is in [PRIVACY.md](PRIVACY.md):

1. **Trust model.** A hosted service that touched your Strava data would need either your OAuth tokens (the official API has limited photo coverage) or your session cookie (a privacy issue – the cookie grants full account access). A local extension sidesteps both: nothing leaves your browser.
2. **Rate limits.** Strava's per-app rate limits are shared across every user of an app. A hosted service for thousands of people would hit them in minutes. An extension makes requests from each user's own browser session – there is no shared bucket.

The extension fetches photos directly from the same Strava CDN URLs the page itself already exposes. The downloaded files are byte-for-byte identical to what you'd get by right-click → Save image on each one. Bulk mode is just N concurrent same-origin requests, with the responses streamed into a zip in your browser.

## Install

### From the Chrome Web Store

https://chromewebstore.google.com/detail/strava-bulk-photo-export/gjflabjekffabmfdchildjbdkkepacdk

### From source (developer mode)

```bash
git clone https://github.com/mladimatija/strava-bulk-photo-export.git
cd strava-bulk-photo-export
npm install         # also installs git hooks via simple-git-hooks
npm run build       # runs prebuild (icons + type-check) then vite build
```

Then in Chrome:

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top right).
3. Click **Load unpacked**.
4. Select the `dist/` folder.

After a `git pull`, run `npm run build` again and click the reload icon next to the extension in `chrome://extensions`.

## Use

1. Log in to <https://www.strava.com> if you aren't already.
2. Either visit <https://www.strava.com/athlete/training> for the activities list or open any single activity at <https://www.strava.com/activities/<id>>.
3. On the list page, use Strava's own search and filters to scope the list. On a single activity, look at the toolbar beneath the photo strip.
4. Click the per-row **Photos** button, the toolbar **Download photos** button (after ticking some rows on the list page, or unconditionally on a single activity), and optionally tick **Include videos** first if you want HLS streams downloaded alongside the photos.

The download respects Strava's pagination – only currently visible rows can be checked on the list page. To download more than one page's worth, page through and download each page's batch.

## Development

```bash
npm run dev         # vite dev server with HMR
npm run check       # lint + format:check + type-check (CI runs these plus test:unit)
npm run lint        # eslint .  /  npm run lint:fix to autofix
npm run format      # prettier --write .  /  format:check for verification only
npm run type-check  # tsc --noEmit; runs automatically as part of prebuild
npm run build       # type-check + production build to dist/
npm run icons       # regenerate icon PNGs from icons/icon.svg
npm run i18n        # regenerate src/i18n-messages.ts after changing _locales/en/messages.json
npm run test:unit   # unit tests under node --test (no build needed)
npm run promo       # regenerate the Chrome Web Store promo tiles into docs/store/
npm run package     # builds and zips dist/ into strava-bulk-photo-export.zip for store upload
```

The project layout:

```
.
├── manifest.json           # MV3 manifest, declares content-script matches + CDN host_permissions
├── tsconfig.json           # strict TS config, bundler-style resolution
├── vite.config.ts          # @crxjs/vite-plugin + inline manifest version sync
├── eslint.config.mjs       # flat config, type-aware TS rules scoped to src/
├── prettier.config.cjs     # 2-space tabs, single quotes, 120 print width
├── icons/icon.svg          # source for the icon; PNGs generated via npm run icons
├── scripts/
│   ├── clean.js            # wipes dist/ before each build
│   ├── build-icons.js      # sharp-based SVG → PNG renderer
│   ├── build-i18n.js       # _locales/en/messages.json → src/i18n-messages.ts
│   ├── build-promo.js      # composites Chrome Web Store promo tiles from the icon
│   ├── release-notes.js    # a version's CHANGELOG.md section, for the GitHub release
│   └── upload-to-store.js  # optional Chrome Web Store upload, run by release.yml
├── src/
│   ├── content.ts          # mounts the list-mode + single-mode toolbars and per-row controls
│   ├── background.ts       # MV3 service worker: CDN fetch proxy, retries, cancelling, HLS download
│   ├── photo-downloader.ts # bulk run: discovery requests, downloads through the worker, zip, history
│   ├── discovery.ts        # activity page HTML → the photos and videos attached to it
│   ├── exif.ts             # EXIF merge for JPEGs (GPS, caption, date)
│   ├── hls.ts              # .m3u8 playlist parser
│   ├── transfers.ts        # the worker's store of payloads too large for one message
│   ├── retry.ts            # Retry-After / backoff timing, abortable sleep
│   ├── zip.ts              # streaming zip writer (fflate, stored entries)
│   ├── zip-paths.ts        # filename template → safe, unique zip entry paths
│   ├── filename-template.ts # the template's placeholders
│   ├── storage.ts          # saved history (local) and filename template (sync)
│   ├── dates.ts            # local-day dates for file names
│   ├── debug.ts            # window.__sbpx_debug logging
│   ├── options.html / .ts / .css # options page: the filename template
│   ├── i18n.ts             # typed t() / tn() helpers backed by chrome.i18n
│   ├── i18n-messages.ts    # generated English fallback (npm run i18n)
│   ├── types.ts            # shared interfaces (ActivityRow, ProgressEvent, BulkResult, …)
│   ├── kofi.png            # the Ko-fi button, inlined by Vite
│   └── styles.css          # toolbar + row styling, sbpx-* namespaced, includes dark-mode overrides
└── tests/
    ├── fixtures/
    │   ├── extension.ts        # Playwright fixture that boots Chromium with the unpacked extension
    │   ├── strava-training.html # mock of /athlete/training (5 activities, mixed indoor + outdoor)
    │   └── strava-activity.html # mock of /activities/<id>, full Strava-style chrome
    ├── unit/                   # node --test: discovery, EXIF, HLS, zip, transfers, retry, history, messages
    ├── e2e/extension.spec.ts   # behavior tests against both fixtures
    └── screenshots/capture.spec.ts # generates docs/screenshots/* and docs/store/screenshot-*.png
```

The repo's version of truth is `package.json.version`. `vite.config.ts` reads it at build time, strips any SemVer prerelease tail (Chrome's manifest format doesn't allow `-beta.1` etc.), and writes the result into `manifest.json.version`. Don't edit `manifest.json.version` by hand. [CONTRIBUTING.md](CONTRIBUTING.md#releases) has the steps for cutting a release.

### Localization

User-facing strings live in `_locales/<code>/messages.json`. English (`en`) is the source of truth; the manifest's `default_locale` is `en` so any string missing from another locale falls back to it. The Chrome i18n system picks the right locale automatically based on the user's browser language – no flag, no extension setting.

Code calls strings through typed helpers in `src/i18n.ts`: `t()`, and `tn()` for a message about a count, which picks the `…One` wording where the language has a singular:

```ts
import { t, tn } from './i18n.ts';
btn.textContent = t('downloadSelected');
setStatus(t('downloadingProgress', [String(completed), String(total)]), 'info', { spinner: true });
setStatus(tn('savedPhotosSingle', photos), 'ok'); // "Saved 1 photo." / "Saved 3 photos."
```

`MessageKey` is derived from `src/i18n-messages.ts`, which `npm run i18n` generates from `_locales/en/messages.json` - so a typo in a key is a TypeScript error, not a silent runtime empty-string, and a unit test fails when the generated file is out of date or a locale is missing a message.

See [`_locales/README.md`](_locales/README.md) for the list of shipped locales and how to add a new one.

Pre-commit hooks are installed via `simple-git-hooks` + `lint-staged` - they're activated by `npm install` (via the `postinstall` step) and lint/format only staged files on each commit.

### Testing

```bash
npm run test:unit        # unit tests (tests/unit), straight from the TypeScript sources
npm run test:install     # one-time: install Playwright's bundled Chromium
npm test                 # builds, then runs the Playwright E2E suite (tests/e2e/*.spec.ts)
npm run test:screenshots # regenerate docs/screenshots/* and docs/store/screenshot-*.png
```

The unit tests run under `node --test` - Node 24 strips the TypeScript types itself - and cover the modules that need no browser: media discovery, EXIF, the HLS playlist parser, zip paths and the zip writer, the worker's transfer store, retry timing, the saved history and the message files.

The E2E suite is split into two describe blocks: list-page behavior (toolbar mount, per-row injection, coexistence with Strava Bulk GPX, multi-select, bare-URL probe + fallback, photos-only success, "no photos found", videos-on HLS path, partial failures, EXIF, chunked transfers, Cancel during discovery and during a download, rate-limit retry, saved history, filename templates, the options page, accessibility) and single-activity-page behavior (toolbar mounts inside `#activity-photos-container`, bulk button starts enabled, status drops to its own row, empty status collapses, one-click download writes `strava_media_<id>.zip`, an activity page's own tables are left alone, dark-mode CSS variables flip on `html.dark`). The screenshot suite generates five cropped images for the README and six full-viewport 1280×800 images for the Chrome Web Store listing.

Both suites load the built extension into a real Chromium instance and intercept the matching `strava.com` URL to serve one of the two fixtures in `tests/fixtures/`. The training fixture is a stripped-down activities table; the activity fixture is a fuller replica of `/activities/<id>` with the sidenav, heading, photo strip, weather block, and stats column so screenshots read authentically.

The tests run headless: the fixture uses Chromium's new headless mode (`channel: 'chromium'`), which loads extensions, so no window opens and no display is needed. Set `PWTEST_HEADED=1` to watch them run.

By default, the tests use Playwright's bundled Chromium – pinned to whatever Playwright version is installed, reproducible across machines. To run against your installed Chrome stable instead (closer to what end users have but less reproducible), set `PWTEST_BROWSER=chrome`:

```bash
PWTEST_BROWSER=chrome npm test
```

Same flag set, different binary.

## Privacy

See [PRIVACY.md](PRIVACY.md). The short version: the extension has no backend, no analytics, no telemetry. All requests go to `strava.com` (or Strava's photo / video CDNs) and only when you click a download button.

## Like this?

If it saves you time:

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/D1D51ZGOQK)

Free either way.

## License

[MIT](LICENSE).

## Disclaimer

This extension is not affiliated with, endorsed by, or sponsored by Strava, Inc. It uses the same internal endpoints and CDN URLs that Strava's own _My Activities_ and activity pages already expose to your browser, on your behalf, while you are logged in to your own account. Use it for personal data export only. Strava's [Terms of Service](https://www.strava.com/legal/terms) apply to your account and your interactions with their service.
