import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

const FORBIDDEN_STATIC_IMPORTS = [
  './actions.js',
  './actions/backup.js',
  './actions/export.js',
  './actions/recognition.js',
  './backup.js',
  './editor.js',
  './mode-change.js',
  './scanner.js',
  './vision.js',
  './vision/detect.js',
  './vision/render.js',
];

const ENTRY_CHUNK_MAX_BYTES = 100 * 1024;

function staticImportSpecifiers(source) {
  const matches = [];
  const pattern = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]\s*;/gm;
  for (const match of source.matchAll(pattern)) {
    matches.push(match[1]);
  }
  return matches;
}

function injectedConstant(source, name) {
  const match = source.match(new RegExp(`const ${name} = ([^;]+);`));
  assert.ok(match, `${name} should be present in dist/sw.js`);
  return JSON.parse(match[1]);
}

async function startBuiltPreview(t) {
  if (process.env.SKUNK_TEST_ORIGIN) {
    return { origin: process.env.SKUNK_TEST_ORIGIN };
  }
  const server = await preview({
    logLevel: 'error',
    build: { outDir: new URL('../dist', import.meta.url).pathname },
    preview: { host: '127.0.0.1', port: 0 },
  });
  t.after(async () => {
    await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
  });
  return { origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

test('src/main.js avoids static imports of on-demand workflows and barrels remain intact', async () => {
  const mainSource = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const specifiers = staticImportSpecifiers(mainSource);

  for (const forbidden of FORBIDDEN_STATIC_IMPORTS) {
    assert.equal(
      specifiers.includes(forbidden),
      false,
      `src/main.js must not statically import ${forbidden}`,
    );
  }

  assert.equal(specifiers.includes('./diagnostics.js'), true);
  assert.equal(specifiers.includes('./actions/dialogs.js'), true);
  assert.equal(specifiers.includes('./actions/ocr-state.js'), true);
  assert.equal(specifiers.includes('./vision/decode.js'), true);

  const actionsBarrel = await import('../src/actions.js');
  assert.equal(typeof actionsBarrel.openRecognition, 'function');
  assert.equal(typeof actionsBarrel.openExport, 'function');
  assert.equal(typeof actionsBarrel.openBackupDialog, 'function');
  assert.equal(typeof actionsBarrel.openRestoreDialog, 'function');
  assert.equal(typeof actionsBarrel.openConfirm, 'function');
  assert.equal(typeof actionsBarrel.openRename, 'function');

  const visionBarrel = await import('../src/vision.js');
  assert.equal(typeof visionBarrel.fullCorners, 'function');
  assert.equal(typeof visionBarrel.detectDocument, 'function');
  assert.equal(typeof visionBarrel.renderPages, 'function');
  assert.equal(typeof visionBarrel.decodeImage, 'function');
});

test('production build splits lazy workflow chunks under entry size budget and precaches them in sw.js', () => {
  const assetsDir = new URL('../dist/assets/', import.meta.url);
  const assets = readdirSync(assetsDir);
  const entryChunk = assets.find((file) => /^index-[^/]+\.js$/.test(file));
  assert.ok(entryChunk, 'built entry chunk index-*.js should exist');

  const entryBytes = statSync(new URL(entryChunk, assetsDir)).size;
  assert.ok(
    entryBytes <= ENTRY_CHUNK_MAX_BYTES,
    `entry chunk ${entryChunk} is ${entryBytes} bytes, exceeding ${ENTRY_CHUNK_MAX_BYTES}-byte budget`,
  );

  const expectedSplitPrefixes = [
    'recognition-',
    'scanner-',
    'export-',
    'editor-',
    'backup-',
    'detect-',
    'render-',
    'mode-change-',
  ];
  for (const prefix of expectedSplitPrefixes) {
    assert.ok(
      assets.some((file) => file.startsWith(prefix) && file.endsWith('.js')),
      `expected separate lazy chunk starting with ${prefix}`,
    );
  }

  const swSource = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const files = injectedConstant(swSource, 'FILES');
  const optionalFiles = injectedConstant(swSource, 'OPTIONAL_FILES');
  const optionalGroups = injectedConstant(swSource, 'OPTIONAL_GROUPS');
  const hashes = injectedConstant(swSource, 'HASHES');

  for (const prefix of expectedSplitPrefixes) {
    const matched = files.filter((file) => file.startsWith(`assets/${prefix}`) && file.endsWith('.js'));
    assert.ok(matched.length > 0, `expected core precache FILES to include assets/${prefix}*.js`);
    for (const file of matched) {
      assert.match(hashes[file] ?? '', /^[0-9a-f]{64}$/, `${file} should have a SHA-256 hash in dist/sw.js`);
    }
  }

  for (const group of ['ocr-kor', 'ocr-eng', 'pdf', 'pdf-font', 'pdf-searchable']) {
    assert.ok(Array.isArray(optionalGroups[group]) && optionalGroups[group].length > 0, `OPTIONAL_GROUPS["${group}"] must be non-empty`);
    for (const file of optionalGroups[group]) {
      assert.equal(
        expectedSplitPrefixes.some((prefix) => file.startsWith(`assets/${prefix}`)) || /^assets\/index-/.test(file),
        false,
        `OPTIONAL_GROUPS["${group}"] must not include core chunk ${file}`,
      );
    }
  }

  for (const file of [...files, ...optionalFiles]) {
    assert.match(hashes[file] ?? '', /^[0-9a-f]{64}$/, `${file} should have a hash in dist/sw.js`);
  }
});

test('lazy workflows defer chunk fetches until triggered, guard duplicate or stale launches, and surface load failures', { timeout: 60_000 }, async (t) => {
  const { origin } = await startBuiltPreview(t);
  const browser = await launchChromium();
  t.after(() => browser.close());

  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  const pageErrors = [];
  const requestedAssets = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.includes('/assets/')) {
      requestedAssets.push(url.pathname.split('/assets/')[1]);
    }
  });

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  for (const lazyPrefix of ['scanner-', 'editor-', 'export-', 'recognition-', 'backup-', 'mode-change-']) {
    assert.equal(
      requestedAssets.some((file) => file.startsWith(lazyPrefix)),
      false,
      `initial library boot should not fetch ${lazyPrefix}* chunk`,
    );
  }

  const abortBackupRoute = (route) => route.abort('failed');
  await page.route('**/assets/backup-*.js', abortBackupRoute);
  await page.getByRole('button', { name: '백업 복원하기' }).click();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('작업을 완료하지 못했어요'));
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.unroute('**/assets/backup-*.js', abortBackupRoute);

  let releaseScanner;
  let scannerRequested;
  let scannerDelayed = false;
  const scannerRequestPromise = new Promise((resolve) => { scannerRequested = resolve; });
  const scannerReleasePromise = new Promise((resolve) => { releaseScanner = resolve; });
  const delayScannerRoute = async (route) => {
    if (!scannerDelayed) {
      scannerDelayed = true;
      scannerRequested();
      await scannerReleasePromise;
    }
    await route.continue();
  };
  await page.route('**/assets/scanner-*.js', delayScannerRoute);

  const importButton = page.locator('.hero').getByRole('button', { name: '사진 가져오기' });
  await importButton.click();
  await scannerRequestPromise;
  await importButton.click();
  releaseScanner();

  const scannerDialog = page.locator('dialog.scanner-dialog[open]');
  await scannerDialog.waitFor();
  await page.unroute('**/assets/scanner-*.js', delayScannerRoute);
  assert.equal(await page.locator('dialog[open]').count(), 1);

  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 240, 180);
    ctx.fillStyle = '#111111';
    ctx.fillRect(30, 30, 180, 120);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  await scannerDialog.locator('input[type=file]').setInputFiles({
    name: 'sample.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.from(jpeg, 'base64'),
  });
  await scannerDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await scannerDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'sample', exact: true }).waitFor();

  let releaseExport;
  let exportRequested;
  let exportDelayed = false;
  const exportRequestPromise = new Promise((resolve) => { exportRequested = resolve; });
  const exportReleasePromise = new Promise((resolve) => { releaseExport = resolve; });
  const delayExportRoute = async (route) => {
    if (!exportDelayed) {
      exportDelayed = true;
      exportRequested();
      await exportReleasePromise;
    }
    await route.continue();
  };
  await page.route('**/assets/export-*.js', delayExportRoute);

  await page.getByRole('button', { name: '내보내기' }).click();
  await exportRequestPromise;
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  releaseExport();

  await page.waitForTimeout(150);
  await page.unroute('**/assets/export-*.js', delayExportRoute);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(pageErrors, []);
});
