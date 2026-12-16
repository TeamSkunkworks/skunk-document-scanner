# Skunk Document Scanner

Offline-first PWA document scanner with local bilingual OCR (`kor` + `eng`), searchable PDF/TXT/JPG/ZIP export, editable local backups that preserve originals, correction settings, OCR text, and page order, and camera capture.

## Supported Environments

- **Node.js**: `^20.19.0 || >=22.12.0` (see `package.json`)
- **Browsers**: Modern Chromium-based, Firefox, and Safari browsers with Service Worker, IndexedDB, WebAssembly, and `MediaDevices` support.
- **Automated PR Browsers**: Pinned Playwright Chromium (`playwright-core`), plus Firefox/WebKit checks in `tests/*.compat.test.js`. These automated checks do not replace real-device Safari/Android verification.

## Clean Checkout Setup & Verification

```bash
npm ci
npx playwright-core install --with-deps chromium
```

If you already have a local Chromium/Chrome binary, you can skip the Playwright download and pass `BROWSER_PATH`:

```bash
BROWSER_PATH=/path/to/chrome npm test
```

### Scripts

- `npm run dev` — Start Vite dev server.
- `npm run build` — Build production bundle into `dist/`.
- `npm run preview` — Preview the production build locally.
- `npm test` — Build into `dist/`, then run unit tests and Chromium Playwright tests. Firefox/WebKit checks are not included.
- `npm run test:built` — Run those same unit and Chromium tests against the existing `dist/` without rebuilding.
- `npm run test:compat` — Run `tests/*.compat.test.js` against an existing `dist/`. Missing Firefox/WebKit engines skip locally. CI requires the engines, so a missing engine fails this step instead of passing on skips.

## Local-Only Processing & Network Verification

All document images, scanned pages, and OCR (`tesseract.js` with bundled `kor` and `eng` traineddata) run 100% locally in the browser. No document content or OCR text is sent to external servers.

This is verified in `tests/scanner.test.js` using local fixtures while asserting that zero external network requests are made during scanning, OCR, and export.

## HTTPS, Subpath, & Offline Verification

- **HTTPS**: Camera access (`navigator.mediaDevices.getUserMedia`) and Service Worker registration require a secure context (`https://` or `http://localhost` / `http://127.0.0.1`). For remote device testing, serve `dist/` behind an HTTPS reverse proxy or tunnel. Sensitive scans should be used on HTTPS or localhost. Plain HTTP means the deployment itself is outside the app's trust boundary: the page, and anyone who can change that deployment, can see chosen photos. Same-origin sharing is not isolation — storage is scoped to the origin, not a private vault separate from other pages on that origin. Choosing photos through the file input on plain HTTP remains available.
- **Subpath Deployment**: `vite.config.js` builds with relative paths (`./`) so the app can be hosted at a subpath (e.g. `https://example.com/scanner/`).
- **Offline Verification**:
  1. Run `npm run build && npm run preview`.
  2. Open the preview URL, wait for the Service Worker to activate, then switch DevTools Network to **Offline** and reload.
  3. Confirm the app loads and scans local images offline. Basic scan and library use are precached; OCR models and the searchable-PDF font are downloaded only when prepared from the recognition or export dialog, and then work offline.
- **Browser Storage & Durability**: The library shows the origin-wide `navigator.storage.estimate()` usage/quota and the persisted-storage state separately from offline readiness. Users can request persistent storage when the browser supports it; if it is unsupported or denied, scanning still works and the UI directs users to export documents as backups. Persistent storage does not protect documents from a user clearing site data. When a quota error aborts an IndexedDB transaction, already-saved documents are left unchanged, failed captures/imports stay in the open scanner for retry, and imported source files can be reselected.
- **Editable Backups**: A document or whole-library backup is a versioned ZIP (`skunk-scan-backup` format version 1) containing the pre-edit original photos, correction settings, OCR and preserved corrected text, and page order. It restores offline into a new library in a single IndexedDB transaction; an existing document/source ID, an unsupported version, or a checksum/structural mismatch aborts without overwriting or partially saving. Backup files contain original photos, so keep them somewhere trusted.

## PWA Subpath Deployment & Migration

`public/manifest.webmanifest` omits `id` so that browsers derive the PWA install ID from `start_url` (`./`), keeping subpath deployments on the same origin (for example `/beta/` and `/stable/`) distinct.

### Upgrading existing subpath installs

Previously, `id` was set to `./`, which resolved to the origin root. Because omitting `id` changes the computed app ID for subpath deployments (for example, from `/` to `/beta/`), users who installed the PWA from a subpath before this change may need to uninstall the existing app and reinstall it from the subpath URL to pick up the updated app ID.

## Camera Scanning

Open **새 스캔** (New Scan), choose **카메라 켜기** (Turn on camera), and grant camera permission. If the browser makes multiple cameras available, **카메라 선택** (Choose camera) shows the current lens and lets you switch in the same scan. If the browser does not name a camera, the list shows a numbered label. Switching cameras keeps the pages you have already captured. If live preview is unavailable or permission is denied, you can still choose photos.

## Mobile PWA Release Checklist

Automated PR checks cover the build, core engine, and Chromium-emulated flows, plus lightweight Firefox and WebKit (`playwright-core`) checks for subpath start, photo import, library reopen, and basic offline start. Passing those automated engine checks does not confirm the real-device Safari/Android contracts below. Before cutting a release, verify the following real-device platform contracts on iOS Safari and Android Chrome over HTTPS:

- [ ] **Home Screen Install**: Install the PWA from the browser prompt/share sheet (including subpath URLs) and launch in standalone mode.
- [ ] **Camera Switching & Permission Recovery**: Grant/deny camera permission, recover from denied state, and confirm pages captured before and after switching between front and back cameras are saved in the same scan.
- [ ] **OS File Sharing**: Export and share PDF, image, and text files via the native OS share sheet (`navigator.share`).
- [ ] **Offline Launch**: Enable airplane mode after initial load, relaunch from the home screen icon, and verify scanning works offline. Prepare the OCR language and searchable-PDF resources online first if you need those features offline.
- [ ] **Persistent Storage & Quota Failure on Safari/Firefox**: On real Safari and Firefox, request persistent storage from the library panel and record whether `persist()` resolves `true` or `false`. Fill the origin quota, capture or import a photo, and record the quota error's name, code, and message, whether existing documents stay unchanged, and whether the failed photo can be retried from the open scanner after freeing space. Record the results in follow-up issue #211.
