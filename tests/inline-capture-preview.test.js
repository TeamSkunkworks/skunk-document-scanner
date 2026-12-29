import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { applyCaptureUpdate, removeCapturePages, shouldCleanupEmptyScanDoc } from '../src/main/capture-session.js';
import { captureFilterLabel, nextCaptureFilter } from '../src/scanner.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function videoFixture(path) {
  const width = 320;
  const height = 240;
  const pixels = Buffer.alloc(width * height * 1.5, 128);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const paper = y >= 24 && y < 216 && x >= 48 && x < 272;
      if (!paper) {
        pixels[y * width + x] = 40;
        continue;
      }
      const headerLine = y >= 44 && y < 50 && x >= 68 && x < 200;
      const bodyLine = x >= 68 && x < 248 && y >= 78 && y < 186 && y % 24 < 4;
      pixels[y * width + x] = headerLine || bodyLine ? 32 : 228;
    }
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), pixels]);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  await writeFile(path, Buffer.concat([header, ...Array(300).fill(frame)]));
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-inline-preview-'));
  const outDir = join(work, 'site');
  const feed = join(work, 'document.y4m');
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
  await Promise.all([build({ logLevel: 'error', build: { outDir, emptyOutDir: true } }), videoFixture(feed)]);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`],
  });
  return { browser, origin };
}

async function readLibraryState(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('skunk-scan');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readonly');
      const docsReq = tx.objectStore('documents').getAll();
      const sumsReq = tx.objectStore('summaries').getAll();
      const sourcesReq = tx.objectStore('sources').getAll();
      tx.oncomplete = () => {
        db.close();
        resolve({
          documents: docsReq.result,
          summaries: sumsReq.result,
          sources: sourcesReq.result.map((item) => ({ id: item.id, settings: item.settings })),
        });
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  }));
}

async function bumpDocumentRevision(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('skunk-scan');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      const docsStore = tx.objectStore('documents');
      const sumsStore = tx.objectStore('summaries');
      const sumsReq = sumsStore.getAll();
      sumsReq.onsuccess = () => {
        for (const summary of sumsReq.result) {
          const nextRev = (summary.revision ?? 0) + 5;
          sumsStore.put({ ...summary, revision: nextRev });
          const docReq = docsStore.get(summary.id);
          docReq.onsuccess = () => {
            if (docReq.result) docsStore.put({ ...docReq.result, revision: nextRev });
          };
          const tailReq = docsStore.get(`${summary.id}\0tail`);
          tailReq.onsuccess = () => {
            if (tailReq.result) docsStore.put({ ...tailReq.result, revision: nextRev });
          };
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  }));
}

async function openCameraScanner(page, origin) {
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  return dialog;
}

test('nextCaptureFilter and captureFilterLabel cycle through all supported filters', () => {
  assert.equal(captureFilterLabel('auto'), '자동 보정');
  assert.equal(captureFilterLabel('color'), '원본 색상');
  assert.equal(captureFilterLabel('gray'), '회색조');
  assert.equal(captureFilterLabel('bw'), '흑백');
  assert.equal(nextCaptureFilter('auto'), 'color');
  assert.equal(nextCaptureFilter('color'), 'gray');
  assert.equal(nextCaptureFilter('gray'), 'bw');
  assert.equal(nextCaptureFilter('bw'), 'auto');
  assert.equal(nextCaptureFilter('unknown'), 'auto');
  assert.equal(nextCaptureFilter(undefined), 'auto');
});

test('applyCaptureUpdate preserves existing OCR across rotate and filter updates and scopes by pageIds', () => {
  const existingOcr = { text: '영수증 합계 12,000원', lines: [{ text: '영수증 합계 12,000원' }], edited: false };
  const otherOcr = { text: '다른 페이지 텍스트', lines: [], edited: true };
  const pages = [
    { id: 'p1', sourceId: 's1', side: 0, width: 100, height: 200, image: 'old-1', thumbnail: 'old-thumb-1', ocr: existingOcr },
    { id: 'p2', sourceId: 's1', side: 0, width: 100, height: 200, image: 'old-2', thumbnail: 'old-thumb-2', ocr: otherOcr },
  ];
  const updated = applyCaptureUpdate(
    pages,
    { sourceId: 's1', pageIds: ['p1'] },
    [{ image: 'rotated-1', thumbnail: null, width: 200, height: 100 }],
  );
  assert.equal(updated[0].image, 'rotated-1');
  assert.equal(updated[0].width, 200);
  assert.equal(updated[0].height, 100);
  assert.equal('thumbnail' in updated[0], false);
  assert.deepEqual(updated[0].ocr, existingOcr);
  assert.equal(updated[1], pages[1]);
  assert.deepEqual(updated[1].ocr, otherOcr);
});

test('removeCapturePages removes only specified pageIds and keeps shared source when still referenced', () => {
  const pages = [
    { id: 'p1', sourceId: 's1', side: 0 },
    { id: 'p2', sourceId: 's1', side: 0 },
    { id: 'p3', sourceId: 's2', side: 0 },
  ];
  const scoped = removeCapturePages(pages, { sourceId: 's1', pageIds: ['p2'] });
  assert.deepEqual(scoped.remainingPages.map((page) => page.id), ['p1', 'p3']);
  assert.equal(scoped.removedCount, 1);
  assert.equal(scoped.removeSource, false);

  const lastRef = removeCapturePages(scoped.remainingPages, { sourceId: 's1', pageIds: ['p1'] });
  assert.deepEqual(lastRef.remainingPages.map((page) => page.id), ['p3']);
  assert.equal(lastRef.removedCount, 1);
  assert.equal(lastRef.removeSource, true);

  const fallback = removeCapturePages(pages, { sourceId: 's2' });
  assert.deepEqual(fallback.remainingPages.map((page) => page.id), ['p1', 'p2']);
  assert.equal(fallback.removedCount, 1);
  assert.equal(fallback.removeSource, true);
});

test('shouldCleanupEmptyScanDoc cleans up empty new or preserved documents regardless of count', () => {
  assert.equal(shouldCleanupEmptyScanDoc({ currentDoc: null, preservedAsNew: false, target: { id: 'd1', pages: [] } }), true);
  assert.equal(shouldCleanupEmptyScanDoc({ currentDoc: { id: 'orig' }, preservedAsNew: true, target: { id: 'd2', pages: [] } }), true);
  assert.equal(shouldCleanupEmptyScanDoc({ currentDoc: { id: 'orig' }, preservedAsNew: false, target: { id: 'orig', pages: [] } }), false);
  assert.equal(shouldCleanupEmptyScanDoc({ currentDoc: null, preservedAsNew: false, target: { id: 'd1', pages: [{ id: 'p1' }] } }), false);
  assert.equal(shouldCleanupEmptyScanDoc({ currentDoc: null, preservedAsNew: false, target: null }), false);
});

test('inline preview pill supports rotate, filter cycling, URL revocation, and fits 390x844 mobile viewport', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.addInitScript(() => {
    const created = [];
    const revoked = [];
    const origCreate = URL.createObjectURL.bind(URL);
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (obj) => {
      const url = origCreate(obj);
      created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
      return origRevoke(url);
    };
    window.__urlTracker = { created, revoked };
  });

  const dialog = await openCameraScanner(page, origin);
  const previewPill = dialog.locator('[data-capture-preview]');
  const quickBar = dialog.locator('[data-quick-actions]');

  assert.equal(await previewPill.isHidden(), true);
  assert.equal(await quickBar.isHidden(), true);

  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');
  await previewPill.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '1');
  const firstThumbSrc = await dialog.locator('[data-capture-thumb]').getAttribute('src');
  assert.match(firstThumbSrc ?? '', /^blob:/);

  await previewPill.click();
  await quickBar.waitFor({ state: 'visible' });
  assert.equal(await previewPill.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-capture-retake]')), true);

  const layout = await page.evaluate(() => {
    const stage = document.querySelector('.camera-stage').getBoundingClientRect();
    const pill = document.querySelector('[data-capture-preview]').getBoundingClientRect();
    const bar = document.querySelector('[data-quick-actions]').getBoundingClientRect();
    const shutter = document.querySelector('[data-shutter]').getBoundingClientRect();
    const dialogRect = document.querySelector('dialog.scanner-dialog').getBoundingClientRect();
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      stage,
      pill,
      bar,
      shutter,
      dialogRect,
    };
  });
  assert.ok(layout.stage.height >= 200, 'camera stage remains visible');
  assert.ok(layout.pill.left >= layout.stage.left && layout.pill.bottom <= layout.stage.bottom, 'pill stays inside camera stage');
  assert.ok(layout.bar.right <= layout.vw && layout.bar.left >= 0, 'quick bar fits mobile width');
  assert.ok(layout.shutter.bottom <= layout.vh, 'shutter button stays within mobile viewport');

  await dialog.locator('[data-capture-rotate]').click();
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent?.includes('회전했어요'));
  const rotatedThumbSrc = await dialog.locator('[data-capture-thumb]').getAttribute('src');
  assert.notEqual(rotatedThumbSrc, firstThumbSrc);

  await dialog.locator('[data-capture-filter]').click();
  await page.waitForFunction(() => document.querySelector('[data-capture-filter-label]')?.textContent === '원본 색상');
  await dialog.locator('[data-capture-filter]').click();
  await page.waitForFunction(() => document.querySelector('[data-capture-filter-label]')?.textContent === '회색조');
  await dialog.locator('[data-capture-filter]').click();
  await page.waitForFunction(() => document.querySelector('[data-capture-filter-label]')?.textContent === '흑백');
  await dialog.locator('[data-capture-filter]').click();
  await page.waitForFunction(() => document.querySelector('[data-capture-filter-label]')?.textContent === '자동 보정');

  const stored = await readLibraryState(page);
  assert.equal(stored.sources.length, 1);
  assert.equal(stored.sources[0].settings.turns, 1);
  assert.equal(stored.sources[0].settings.filter, 'auto');

  const trackedBeforeClose = await page.evaluate(() => ({
    created: [...window.__urlTracker.created],
    revoked: [...window.__urlTracker.revoked],
  }));
  assert.ok(trackedBeforeClose.revoked.includes(firstThumbSrc), 'replaced thumbnail URL is revoked immediately');
  assert.ok(trackedBeforeClose.revoked.includes(rotatedThumbSrc), 'rotated thumbnail URL is revoked on filter change');

  await dialog.locator('[data-capture-dismiss]').click();
  assert.equal(await quickBar.isHidden(), true);
  assert.equal(await previewPill.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-capture-preview]')), true);

  const lastThumbSrc = await dialog.locator('[data-capture-thumb]').getAttribute('src');
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-row').first().waitFor();

  const revokedAfterClose = await page.evaluate(() => [...window.__urlTracker.revoked]);
  assert.ok(revokedAfterClose.includes(lastThumbSrc), 'final preview URL is revoked when scanner closes');

  await context.close();
});

test('retake deletes book spread and single page from IndexedDB and cleans up empty new document', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const dialog = await openCameraScanner(page, origin);
  const previewPill = dialog.locator('[data-capture-preview]');

  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');
  const firstSrc = await dialog.locator('[data-capture-thumb]').getAttribute('src');

  await dialog.getByText('책 · 두 장').click();
  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 3장');
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '3');

  let state = await readLibraryState(page);
  assert.equal(state.sources.length, 2);

  await previewPill.click();
  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '1');
  assert.equal(await previewPill.isVisible(), true);
  assert.equal(await dialog.locator('[data-quick-actions]').isHidden(), true);
  const restoredSrc = await dialog.locator('[data-capture-thumb]').getAttribute('src');
  assert.match(restoredSrc ?? '', /^blob:/);
  assert.notEqual(restoredSrc, firstSrc);

  state = await readLibraryState(page);
  assert.equal(state.sources.length, 1);
  assert.equal(state.summaries[0].pageCount, 1);

  await previewPill.click();
  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료');
  assert.equal(await previewPill.isHidden(), true);

  await dialog.getByRole('button', { name: '완료' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(async () => {
    const req = indexedDB.open('skunk-scan');
    return new Promise((resolve) => {
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['summaries', 'sources'], 'readonly');
        const sums = tx.objectStore('summaries').getAll();
        const srcs = tx.objectStore('sources').getAll();
        tx.oncomplete = () => {
          db.close();
          resolve(sums.result.length === 0 && srcs.result.length === 0);
        };
      };
    });
  });

  state = await readLibraryState(page);
  assert.equal(state.summaries.length, 0);
  assert.equal(state.sources.length, 0);

  await context.close();
});

test('auto-capture pauses while quick-action bar is open and resumes after retake', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const dialog = await openCameraScanner(page, origin);
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');

  await dialog.locator('[data-capture-preview]').click();
  await dialog.locator('[data-quick-actions]').waitFor({ state: 'visible' });
  await dialog.locator('[data-auto]').check();

  await page.waitForTimeout(1400);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('[data-quick-actions]').isVisible(), true);

  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료');
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장', undefined, { timeout: 6000 });
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '1');

  await context.close();
});

test('IndexedDB conflict during rotate or retake shows status message without closing camera', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const dialog = await openCameraScanner(page, origin);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');

  await bumpDocumentRevision(page);
  await dialog.locator('[data-capture-preview]').click();
  await dialog.locator('[data-capture-rotate]').click();

  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent?.includes('다른 탭에서 문서가 변경됐어요'));
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.locator('[data-shutter]').isDisabled(), false);

  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent?.includes('다른 탭에서 문서가 변경됐어요'));
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '1');
  assert.equal(await dialog.locator('[data-quick-actions]').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-capture-retake]')), true);

  await context.close();
});

test('importOnly scanner modal does not render capture preview pill or quick-action bar', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  assert.equal(await dialog.locator('[data-capture-preview]').count(), 0);
  assert.equal(await dialog.locator('[data-quick-actions]').count(), 0);

  await context.close();
});

test('onFinish empty document cleanup conflict refreshes summaries and re-renders library', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const dialog = await openCameraScanner(page, origin);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');

  await dialog.locator('[data-capture-preview]').click();
  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료');

  await bumpDocumentRevision(page);
  await dialog.getByRole('button', { name: '완료' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.locator('.document-card').first().waitFor({ state: 'visible' });
  const state = await readLibraryState(page);
  assert.equal(state.summaries.length, 1);

  await context.close();
});

test('retakeLastCapture keeps capture session intact when onRemoveCapture returns removedCount 0', { timeout: 60_000 }, async (t) => {
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  await server.listen();
  const address = server.httpServer.address();
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await launchChromium();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  await page.evaluate(async () => {
    const { openScanner } = await import('/src/scanner.js');
    openScanner({
      append: async () => ({
        count: 1,
        sourceId: 'src-zero',
        pageIds: ['page-zero'],
        thumbnail: new Blob(['thumb'], { type: 'image/png' }),
        filter: 'auto',
        turns: 0,
      }),
      onRemoveCapture: async () => ({ removedCount: 0 }),
      onFinish: () => {},
    });
  });

  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.waitFor({ state: 'visible' });
  await dialog.locator('#scan-files').setInputFiles({
    name: 'sample.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64'),
  });

  await page.waitForFunction(() => document.querySelector('[data-done]')?.textContent === '완료 · 1장');
  await dialog.locator('[data-capture-preview]').click();
  await dialog.locator('[data-quick-actions]').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-capture-retake]')), true);

  await dialog.locator('[data-capture-retake]').click();
  await page.waitForFunction(() => document.querySelector('.scan-status')?.textContent === '삭제할 촬영본을 찾지 못했어요.');
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('[data-capture-count]').textContent(), '1');
  assert.equal(await dialog.locator('[data-capture-preview]').isVisible(), true);
  assert.equal(await dialog.locator('[data-quick-actions]').isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-capture-retake]')), true);

  await context.close();
});
