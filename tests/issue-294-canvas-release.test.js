import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startBuiltModules(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue294-test-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      await new Promise((resolve) => {
        server.httpServer.close(resolve);
        server.httpServer.closeAllConnections();
      });
    }
    await rm(work, { recursive: true, force: true });
  });
  const virtualId = 'virtual:issue294-test-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const visionPath = fileURLToPath(new URL('../src/vision.js', import.meta.url));
  await build({
    logLevel: 'error',
    plugins: [{
      name: 'issue294-test-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `
            import * as vision from ${JSON.stringify(visionPath)};
            window.__issue294 = { ...vision };
          `;
        }
      },
    }],
    build: {
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        input: {
          index: fileURLToPath(new URL('../index.html', import.meta.url)),
          harness: virtualId,
        },
      },
    },
  });
  const assetFiles = await readdir(join(outDir, 'assets'));
  const harnessFile = assetFiles.find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');
  server = await preview({
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  context.on('request', (request) => {
    try {
      const parsed = new URL(request.url());
      if (parsed.origin !== origin && parsed.protocol !== 'data:' && parsed.protocol !== 'blob:') {
        externalRequests.push(request.url());
      }
    } catch {
      externalRequests.push(request.url());
    }
  });
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);
  return { page, pageErrors, externalRequests };
}

test('thumbnailBlob and thumbnailFromBlob release temporary canvas and decoded bitmap on success and failure', { timeout: 60_000 }, async (t) => {
  const { page, pageErrors, externalRequests } = await startBuiltModules(t);
  const result = await page.evaluate(async () => {
    const { thumbnailBlob, thumbnailFromBlob } = window.__issue294;
    const source = document.createElement('canvas');
    source.width = 640;
    source.height = 480;
    const sourceCtx = source.getContext('2d', { alpha: false });
    sourceCtx.fillStyle = '#faf8f0';
    sourceCtx.fillRect(0, 0, 640, 480);
    sourceCtx.fillStyle = '#15231c';
    sourceCtx.fillRect(80, 90, 300, 60);
    const originalCreateElement = document.createElement.bind(document);
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    const originalCreateImageBitmap = window.createImageBitmap?.bind(window);
    let created = [];
    let capturedBitmaps = [];
    let failEncode = false;
    document.createElement = (tag, options) => {
      const element = originalCreateElement(tag, options);
      if (tag === 'canvas') created.push(element);
      return element;
    };
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (failEncode) {
        setTimeout(() => callback(null), 0);
        return;
      }
      return originalToBlob.call(this, callback, type, quality);
    };
    if (originalCreateImageBitmap) {
      window.createImageBitmap = async (...args) => {
        const bitmap = await originalCreateImageBitmap(...args);
        capturedBitmaps.push(bitmap);
        return bitmap;
      };
    }
    const snapshot = () => created.map((canvas) => ({ width: canvas.width, height: canvas.height }));
    const bitmapClosed = (bitmap) => {
      if (!bitmap || bitmap.width === 0 || bitmap.height === 0) return Boolean(bitmap);
      try {
        const scratch = originalCreateElement('canvas');
        scratch.width = 1;
        scratch.height = 1;
        scratch.getContext('2d').drawImage(bitmap, 0, 0);
        return false;
      } catch {
        return true;
      }
    };
    try {
      created = [];
      const successBlob = await thumbnailBlob(source);
      const success = { type: successBlob.type, size: successBlob.size, created: snapshot(), sourceWidth: source.width, sourceHeight: source.height };
      const sourceBlob = await new Promise((resolve) => originalToBlob.call(source, resolve, 'image/jpeg', 0.9));
      failEncode = true;
      created = [];
      let failureMessage = '';
      try {
        await thumbnailBlob(source);
      } catch (error) {
        failureMessage = error.message;
      }
      const failure = { message: failureMessage, created: snapshot(), sourceWidth: source.width, sourceHeight: source.height };
      failEncode = false;
      created = [];
      capturedBitmaps = [];
      const fromBlob = await thumbnailFromBlob(sourceBlob);
      const fromBlobSuccess = {
        type: fromBlob.type,
        size: fromBlob.size,
        created: snapshot(),
        bitmapCount: capturedBitmaps.length,
        bitmapClosed: capturedBitmaps.map(bitmapClosed),
      };
      failEncode = true;
      created = [];
      capturedBitmaps = [];
      let fromBlobFailureMessage = '';
      try {
        await thumbnailFromBlob(sourceBlob);
      } catch (error) {
        fromBlobFailureMessage = error.message;
      }
      const fromBlobFailure = {
        message: fromBlobFailureMessage,
        created: snapshot(),
        bitmapCount: capturedBitmaps.length,
        bitmapClosed: capturedBitmaps.map(bitmapClosed),
      };
      return { success, failure, fromBlobSuccess, fromBlobFailure };
    } finally {
      failEncode = false;
      document.createElement = originalCreateElement;
      HTMLCanvasElement.prototype.toBlob = originalToBlob;
      if (originalCreateImageBitmap) window.createImageBitmap = originalCreateImageBitmap;
    }
  });
  assert.equal(result.success.type, 'image/jpeg');
  assert.ok(result.success.size > 0);
  assert.equal(result.success.created.length, 1);
  assert.deepEqual(result.success.created[0], { width: 0, height: 0 });
  assert.equal(result.success.sourceWidth, 640);
  assert.equal(result.success.sourceHeight, 480);
  assert.match(result.failure.message, /JPEG/);
  assert.equal(result.failure.created.length, 1);
  assert.deepEqual(result.failure.created[0], { width: 0, height: 0 });
  assert.equal(result.failure.sourceWidth, 640);
  assert.equal(result.failure.sourceHeight, 480);
  assert.equal(result.fromBlobSuccess.type, 'image/jpeg');
  assert.ok(result.fromBlobSuccess.size > 0);
  assert.equal(result.fromBlobSuccess.created.length, 1);
  assert.deepEqual(result.fromBlobSuccess.created[0], { width: 0, height: 0 });
  assert.equal(result.fromBlobSuccess.bitmapCount, 1);
  assert.deepEqual(result.fromBlobSuccess.bitmapClosed, [true]);
  assert.match(result.fromBlobFailure.message, /JPEG/);
  assert.equal(result.fromBlobFailure.created.length, 1);
  assert.deepEqual(result.fromBlobFailure.created[0], { width: 0, height: 0 });
  assert.equal(result.fromBlobFailure.bitmapCount, 1);
  assert.deepEqual(result.fromBlobFailure.bitmapClosed, [true]);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
});

async function createFixture(browser) {
  const page = await browser.newPage();
  try {
    const [sheet] = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(90, 70, 620, 460);
      ctx.fillStyle = '#1d2d25';
      ctx.font = 'bold 44px sans-serif';
      ctx.fillText('SINGLE PAGE', 160, 260);
      return [{ name: 'single.png', data: canvas.toDataURL('image/png').split(',')[1] }];
    });
    return { name: sheet.name, mimeType: 'image/png', buffer: Buffer.from(sheet.data, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue294-app-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      await new Promise((resolve) => {
        server.httpServer.close(resolve);
        server.httpServer.closeAllConnections();
      });
    }
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

async function waitForPreviewRender(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction(
      (oldCanvas) => {
        const current = document.querySelector('.result-stage canvas');
        return Boolean(current && current !== oldCanvas);
      },
      previous,
    );
  } finally {
    await previous.dispose();
  }
  return page.locator('.result-stage canvas');
}

async function encodedCanvases(page) {
  return page.evaluate(() => window.__issue294Encoded.map((entry) => ({ width: entry.canvas.width, height: entry.canvas.height, encodedWidth: entry.width, encodedHeight: entry.height })));
}

test('import and edit saves release encoded temporary canvases including on encode failure', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    let allowed = url.startsWith('data:') || url.startsWith('blob:');
    try {
      allowed = allowed || new URL(url).origin === origin;
    } catch {
      allowed = false;
    }
    if (!allowed) externalRequests.push(url);
  });
  await page.addInitScript(() => {
    window.__issue294Encoded = [];
    window.__issue294FailLarge = false;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      window.__issue294Encoded.push({ canvas: this, width: this.width, height: this.height });
      if (window.__issue294FailLarge && Math.max(this.width, this.height) > 320) {
        setTimeout(() => callback(null), 0);
        return;
      }
      return originalToBlob.call(this, callback, type, quality);
    };
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const scanner = page.getByRole('dialog');
  await scanner.locator('input[type=file]').setInputFiles([fixture]);
  await scanner.getByRole('button', { name: '완료 · 1장' }).click();
  await scanner.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'single' }).waitFor();
  const importEncoded = await encodedCanvases(page);
  assert.ok(importEncoded.length >= 2, `import encoded count ${importEncoded.length}`);
  assert.ok(importEncoded.some((entry) => Math.max(entry.encodedWidth, entry.encodedHeight) > 320));
  for (const entry of importEncoded) assert.deepEqual([entry.width, entry.height], [0, 0]);

  await page.evaluate(() => { window.__issue294Encoded.length = 0; });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  await waitForPreviewRender(page, () => editor.locator('#scan-filter').selectOption('gray'));
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await editor.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  const editEncoded = await encodedCanvases(page);
  assert.ok(editEncoded.length >= 2, `edit encoded count ${editEncoded.length}`);
  for (const entry of editEncoded) assert.deepEqual([entry.width, entry.height], [0, 0]);

  await page.evaluate(() => { window.__issue294Encoded.length = 0; });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  await page.evaluate(() => { window.__issue294Encoded.length = 0; });
  await editor.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = editor.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  await editor.locator('[data-mode-apply]').click();
  await editor.waitFor({ state: 'hidden' });
  await page.getByText('스캔 유형을 바꿔 저장했어요.', { exact: true }).waitFor();
  const modeChangeEncoded = await encodedCanvases(page);
  assert.ok(modeChangeEncoded.length >= 4, `mode change encoded count ${modeChangeEncoded.length}`);
  for (const entry of modeChangeEncoded) assert.deepEqual([entry.width, entry.height], [0, 0]);

  await page.evaluate(() => {
    window.__issue294Encoded.length = 0;
    window.__issue294FailLarge = true;
  });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => editor.locator('#scan-filter').selectOption('bw'));
  await page.evaluate(() => { window.__issue294Encoded.length = 0; });
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await page.waitForFunction(() => document.querySelector('.inline-message')?.textContent.includes('JPEG'));
  assert.equal(await editor.isVisible(), true);
  // A two-page save can still be encoding the other page's thumbnail when the JPEG error appears.
  // A canvas that is never cleared keeps this wait from succeeding.
  await page.waitForFunction(() => {
    const entries = window.__issue294Encoded;
    const settled = entries.length >= 2 && entries.every((entry) => entry.canvas.width === 0 && entry.canvas.height === 0);
    if (!settled) {
      window.__issue294Stable = 0;
      return false;
    }
    window.__issue294Stable = (window.__issue294Stable ?? 0) + 1;
    return window.__issue294Stable >= 4;
  });
  const failureEncoded = await encodedCanvases(page);
  assert.ok(failureEncoded.length >= 2, `failure encoded count ${failureEncoded.length}`);
  for (const entry of failureEncoded) assert.deepEqual([entry.width, entry.height], [0, 0]);
  await page.evaluate(() => { window.__issue294FailLarge = false; });
  await editor.getByRole('button', { name: '닫기' }).click();
  await editor.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await editor.getByRole('button', { name: '변경 버리기' }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
});
