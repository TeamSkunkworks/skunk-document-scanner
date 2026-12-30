import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

const ENTRY_CHUNK_MAX_BYTES = 80 * 1024;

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
    build: { outDir: fileURLToPath(new URL('../dist', import.meta.url)) },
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

async function sampleJpegBuffer(page) {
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
  return Buffer.from(jpeg, 'base64');
}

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

  const entrySource = readFileSync(new URL(entryChunk, assetsDir), 'utf8');
  const lazyChunks = [...new Set(
    [...entrySource.matchAll(/\bimport\s*\(\s*(['"`])(\.\/[^'"`]+\.js)\1\s*\)/g)]
      .map((match) => match[2].slice(2)),
  )];
  assert.ok(lazyChunks.length > 0, 'entry chunk should dynamically import split workflow chunks');
  for (const chunk of lazyChunks) {
    assert.notEqual(chunk, entryChunk, 'lazy workflow chunk should be split out of the entry chunk');
    assert.ok(assets.includes(chunk), `expected emitted lazy chunk ${chunk} in dist/assets/`);
  }

  const swSource = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const files = injectedConstant(swSource, 'FILES');
  const optionalFiles = injectedConstant(swSource, 'OPTIONAL_FILES');
  const optionalGroups = injectedConstant(swSource, 'OPTIONAL_GROUPS');
  const hashes = injectedConstant(swSource, 'HASHES');

  for (const chunk of lazyChunks) {
    const assetPath = `assets/${chunk}`;
    assert.ok(files.includes(assetPath), `expected core precache FILES to include ${assetPath}`);
    assert.match(hashes[assetPath] ?? '', /^[0-9a-f]{64}$/, `${assetPath} should have a SHA-256 hash in dist/sw.js`);
  }

  const coreChunkPaths = new Set([`assets/${entryChunk}`, ...lazyChunks.map((chunk) => `assets/${chunk}`)]);
  for (const group of ['ocr-kor', 'ocr-eng', 'pdf', 'pdf-font', 'pdf-searchable']) {
    assert.ok(Array.isArray(optionalGroups[group]) && optionalGroups[group].length > 0, `OPTIONAL_GROUPS["${group}"] must be non-empty`);
    for (const file of optionalGroups[group]) {
      assert.equal(
        coreChunkPaths.has(file),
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

  const importButton = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  await importButton.click();
  await scannerRequestPromise;
  assert.equal(await importButton.getAttribute('aria-busy'), 'true');
  await importButton.click();
  releaseScanner();

  const scannerDialog = page.locator('dialog.scanner-dialog[open]');
  await scannerDialog.waitFor();
  await page.unroute('**/assets/scanner-*.js', delayScannerRoute);
  assert.equal(await importButton.getAttribute('aria-busy'), null);
  assert.equal(await page.locator('dialog[open]').count(), 1);

  await scannerDialog.locator('input[type=file]').setInputFiles({
    name: 'sample.jpg',
    mimeType: 'image/jpeg',
    buffer: await sampleJpegBuffer(page),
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

  const exportResponsePromise = page.waitForResponse(
    (response) => /\/assets\/export-[^/]+\.js$/.test(new URL(response.url()).pathname),
  );
  const exportButton = page.getByRole('button', { name: '내보내기' });
  await exportButton.click();
  await exportRequestPromise;
  assert.equal(await exportButton.getAttribute('aria-busy'), 'true');
  await page.getByRole('button', { name: '확대' }).click();
  assert.equal(await exportButton.getAttribute('aria-busy'), 'true');
  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  releaseExport();

  const exportResponse = await exportResponsePromise;
  assert.equal(exportResponse.ok(), true);
  await page.evaluate(async (url) => {
    await import(url);
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }, exportResponse.url());
  await page.unroute('**/assets/export-*.js', delayExportRoute);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(pageErrors, []);
});

test('lazy workflows load from service worker precache and open while offline', { timeout: 60_000 }, async (t) => {
  const { origin } = await startBuiltPreview(t);
  const browser = await launchChromium();
  t.after(() => browser.close());

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);

  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), null, { timeout: 20_000 });
  await page.reload();
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), null, { timeout: 20_000 });

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scannerDialog = page.locator('dialog.scanner-dialog[open]');
  await scannerDialog.waitFor();
  await scannerDialog.locator('input[type=file]').setInputFiles({
    name: 'offline.jpg',
    mimeType: 'image/jpeg',
    buffer: await sampleJpegBuffer(page),
  });
  await scannerDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await scannerDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'offline', exact: true }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const ocrDialog = page.locator('dialog.action-dialog[open]');
  await ocrDialog.waitFor();
  await ocrDialog.getByRole('button', { name: '닫기' }).click();
  await ocrDialog.waitFor({ state: 'hidden' });

  assert.deepEqual(pageErrors, []);
});
