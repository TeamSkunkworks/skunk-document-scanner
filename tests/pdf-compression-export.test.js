import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractText, getDocumentProxy } from 'unpdf';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-pdf-compression-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function seedDetailedDocument(page, { id, title, pageCount, width = 2200, height = 2800, ocrLines = [] }) {
  return page.evaluate(async ({ docId, docTitle, count, imgWidth, imgHeight, lines }) => {
    const blobs = [];
    const sizes = [];
    for (let p = 0; p < count; p += 1) {
      const canvas = document.createElement('canvas');
      canvas.width = imgWidth;
      canvas.height = imgHeight;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f8f9f5';
      ctx.fillRect(0, 0, imgWidth, imgHeight);
      for (let i = 0; i < 600; i += 1) {
        const x = ((i * 197 + p * 83) % (imgWidth - 120)) + 40;
        const y = ((i * 311 + p * 131) % (imgHeight - 120)) + 40;
        ctx.fillStyle = `rgb(${(i * 37 + p * 41) % 200}, ${(i * 53 + p * 29) % 200}, ${(i * 71 + p * 17) % 200})`;
        ctx.fillRect(x, y, 48, 22);
      }
      ctx.fillStyle = '#182a23';
      ctx.font = 'bold 64px sans-serif';
      ctx.fillText(`Scan Page ${p + 1}`, 120, 220);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      canvas.width = 0;
      canvas.height = 0;
      blobs.push(blob);
      sizes.push(blob.size);
    }

    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const now = Date.now();
    const pages = blobs.map((blob, index) => ({
      id: `${docId}-p${index + 1}`,
      width: imgWidth,
      height: imgHeight,
      image: blob,
      ocr: lines[index]
        ? {
            text: lines[index].map((item) => item.text).join('\n'),
            lines: lines[index],
          }
        : null,
    }));
    const ocrCount = pages.filter((item) => item.ocr?.text?.trim()).length;
    const doc = {
      id: docId,
      title: docTitle,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pages,
    };
    const summary = {
      id: doc.id,
      title: doc.title,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pageCount: pages.length,
      ocrCount,
      searchText: pages.map((item) => item.ocr?.text ?? '').filter(Boolean).join(' '),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['summaries', 'documents'], 'readwrite');
      tx.objectStore('summaries').put(summary);
      tx.objectStore('documents').put(doc);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return sizes;
  }, { docId: id, docTitle: title, count: pageCount, imgWidth: width, imgHeight: height, lines: ocrLines });
}

async function readStoredPageSizes(page, docId) {
  return page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const doc = await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents'], 'readonly');
      const req = tx.objectStore('documents').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return doc.pages.map((item) => item.image.size);
  }, docId);
}

async function triggerDownloadBytes(page, trigger) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    trigger(),
  ]);
  return downloadBytes(download);
}

test('PDF compression presets update live estimate, clear stale downloads, shrink exported PDFs, preserve OCR text, and keep IndexedDB intact', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  const initialSizes = await seedDetailedDocument(page, {
    id: 'doc-pdf-presets',
    title: '압축 테스트 문서',
    pageCount: 2,
    ocrLines: [
      [{ text: '첫번째 페이지 검색 텍스트', box: { x0: 120, y0: 160, x1: 1100, y1: 240 } }],
      [{ text: 'Second Page Searchable Line', box: { x0: 120, y0: 160, x1: 1100, y1: 240 } }],
    ],
  });
  await page.reload();
  await page.getByRole('button', { name: /압축 테스트 문서/ }).click();
  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  const qualityGroup = dialog.getByRole('radiogroup', { name: 'PDF 화질 및 용량' });
  const originalRadio = qualityGroup.getByRole('radio', { name: /원본/ });
  const standardRadio = qualityGroup.getByRole('radio', { name: /표준/ });
  const smallRadio = qualityGroup.getByRole('radio', { name: /작은 용량/ });
  const estimateSpan = dialog.locator('[data-summary-pdf-size] span');

  assert.equal(await originalRadio.isChecked(), true);
  assert.equal(await standardRadio.isChecked(), false);
  assert.equal(await smallRadio.isChecked(), false);

  const originalEstimateAll = await estimateSpan.textContent();
  assert.match(originalEstimateAll, /원본 화질 유지/);

  await dialog.getByRole('radio', { name: /현재 페이지/ }).check();
  const originalEstimateOne = await estimateSpan.textContent();
  assert.notEqual(originalEstimateOne, originalEstimateAll);

  await dialog.getByRole('radio', { name: /전체 페이지/ }).check();

  await page.evaluate(() => {
    window.__toBlobCalls = 0;
    const orig = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      window.__toBlobCalls += 1;
      return orig.apply(this, args);
    };
  });

  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  const saveLink = dialog.locator('.export-ready a[download]');
  await saveLink.waitFor({ state: 'visible' });
  const originalPdfBytes = await triggerDownloadBytes(page, () => saveLink.click());
  const toBlobAfterOriginal = await page.evaluate(() => window.__toBlobCalls);
  assert.equal(toBlobAfterOriginal, 0, '원본 preset must embed stored JPEG bytes without canvas re-encoding');

  await dialog.locator('[data-quality-card="standard"]').click();
  assert.equal(await standardRadio.isChecked(), true);
  assert.equal(await dialog.locator('.export-ready').isVisible(), false, 'switching preset must clear ready download');
  const standardEstimate = await estimateSpan.textContent();
  assert.match(standardEstimate, /절감/);

  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await saveLink.waitFor({ state: 'visible' });
  const standardPdfBytes = await triggerDownloadBytes(page, () => saveLink.click());
  const toBlobAfterStandard = await page.evaluate(() => window.__toBlobCalls);
  assert.ok(toBlobAfterStandard >= 2, '표준 preset must re-encode pages via canvas');
  assert.ok(standardPdfBytes.length < originalPdfBytes.length, `표준 PDF (${standardPdfBytes.length}) should be smaller than 원본 PDF (${originalPdfBytes.length})`);
  assert.ok(standardPdfBytes.length / originalPdfBytes.length <= 0.75, `표준/원본 비율 (${(standardPdfBytes.length / originalPdfBytes.length).toFixed(3)}) should stay bounded`);

  const standardPdf = await getDocumentProxy(new Uint8Array(standardPdfBytes));
  const standardExtracted = await extractText(standardPdf, { mergePages: false });
  assert.equal(standardExtracted.totalPages, 2);
  assert.match(standardExtracted.text[0], /첫번째 페이지 검색 텍스트/);
  assert.match(standardExtracted.text[1], /Second Page Searchable Line/);

  await dialog.locator('[data-quality-card="small"]').click();
  assert.equal(await smallRadio.isChecked(), true);
  assert.equal(await dialog.locator('.export-ready').isVisible(), false);
  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await saveLink.waitFor({ state: 'visible' });
  const smallPdfBytes = await triggerDownloadBytes(page, () => saveLink.click());
  assert.ok(smallPdfBytes.length < standardPdfBytes.length, `작은 용량 PDF (${smallPdfBytes.length}) should be smaller than 표준 PDF (${standardPdfBytes.length})`);
  assert.ok(smallPdfBytes.length / originalPdfBytes.length <= 0.55, `작은 용량/원본 비율 (${(smallPdfBytes.length / originalPdfBytes.length).toFixed(3)}) should stay bounded`);

  const storedSizesAfter = await readStoredPageSizes(page, 'doc-pdf-presets');
  assert.deepEqual(storedSizesAfter, initialSizes, 'IndexedDB stored page blobs must remain untouched');
});

test('compressed PDF exports bound actual compression ratios on text-heavy pages and handle PNG pages cleanly', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  const seeded = await page.evaluate(async () => {
    const createDocRecord = async (docId, docTitle, width, height, mime, quality, draw) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      draw(ctx, width, height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, mime, quality));
      canvas.width = 0;
      canvas.height = 0;
      const now = Date.now();
      return {
        summary: {
          id: docId,
          title: docTitle,
          createdAt: now,
          updatedAt: now,
          revision: 1,
          pageCount: 1,
          ocrCount: 0,
          searchText: '',
        },
        doc: {
          id: docId,
          title: docTitle,
          createdAt: now,
          updatedAt: now,
          revision: 1,
          pages: [{ id: `${docId}-p1`, width, height, image: blob, ocr: null }],
        },
        size: blob.size,
      };
    };

    const textRecord = await createDocRecord('doc-text-ratio', '텍스트 비율 문서', 2200, 2800, 'image/jpeg', 0.92, (ctx, w, h) => {
      ctx.fillStyle = '#fcfcfa';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#141715';
      ctx.font = '32px sans-serif';
      for (let row = 0; row < 48; row += 1) {
        const y = 120 + row * 54;
        ctx.fillText(`제${row + 1}항 문서 스캔 압축 비율 검증용 본문 텍스트 라인 ABCDEFG 0123456789`, 110, y);
      }
    });

    const pngRecord = await createDocRecord('doc-png-compress', 'PNG 페이지 문서', 2000, 2600, 'image/png', undefined, (ctx, w, h) => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 300; i += 1) {
        ctx.fillStyle = `rgb(${(i * 43) % 210}, ${(i * 67) % 210}, ${(i * 89) % 210})`;
        ctx.fillRect((i * 157) % (w - 160) + 40, (i * 223) % (h - 160) + 40, 120, 40);
      }
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText('PNG Scan Page', 120, 180);
    });

    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['summaries', 'documents'], 'readwrite');
      tx.objectStore('summaries').put(textRecord.summary);
      tx.objectStore('documents').put(textRecord.doc);
      tx.objectStore('summaries').put(pngRecord.summary);
      tx.objectStore('documents').put(pngRecord.doc);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return { textSize: textRecord.size, pngSize: pngRecord.size };
  });

  await page.reload();
  await page.getByRole('button', { name: /텍스트 비율 문서/ }).click();
  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  const saveLink = dialog.locator('.export-ready a[download]');
  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await saveLink.waitFor({ state: 'visible' });
  const textOriginalPdf = await triggerDownloadBytes(page, () => saveLink.click());

  await dialog.locator('[data-quality-card="standard"]').click();
  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await saveLink.waitFor({ state: 'visible' });
  const textStandardPdf = await triggerDownloadBytes(page, () => saveLink.click());

  await dialog.locator('[data-quality-card="small"]').click();
  await dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  await saveLink.waitFor({ state: 'visible' });
  const textSmallPdf = await triggerDownloadBytes(page, () => saveLink.click());

  const standardRatio = textStandardPdf.length / textOriginalPdf.length;
  const smallRatio = textSmallPdf.length / textOriginalPdf.length;
  assert.ok(standardRatio <= 0.7, `text-heavy standard/original ratio (${standardRatio.toFixed(3)}) should stay within upper bound`);
  assert.ok(smallRatio <= 0.5, `text-heavy small/original ratio (${smallRatio.toFixed(3)}) should stay within upper bound`);
  assert.ok(textSmallPdf.length < textStandardPdf.length);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await page.getByRole('button', { name: '스컹크 스캔 보관함' }).click();
  await page.getByRole('button', { name: /PNG 페이지 문서/ }).click();
  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const pngDialog = page.getByRole('dialog', { name: '내보내기' });
  await pngDialog.waitFor();

  await pngDialog.locator('[data-quality-card="standard"]').click();
  await pngDialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ }).click();
  const pngSaveLink = pngDialog.locator('.export-ready a[download]');
  await pngSaveLink.waitFor({ state: 'visible' });
  const pngStandardPdf = await triggerDownloadBytes(page, () => pngSaveLink.click());
  assert.equal(Buffer.from(pngStandardPdf.subarray(0, 5)).toString('utf8'), '%PDF-');

  const storedPngSizes = await readStoredPageSizes(page, 'doc-png-compress');
  assert.deepEqual(storedPngSizes, [seeded.pngSize]);
});

test('canceling an in-progress compressed PDF export aborts cleanly and restores dialog focus', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await seedDetailedDocument(page, {
    id: 'doc-cancel-compress',
    title: '중단 테스트 문서',
    pageCount: 2,
    width: 1800,
    height: 2200,
  });
  await page.reload();
  await page.getByRole('button', { name: /중단 테스트 문서/ }).click();
  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  await page.evaluate(() => {
    const orig = HTMLCanvasElement.prototype.toBlob;
    window.__releaseFirstToBlob = null;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
      if (!window.__releaseFirstToBlob) {
        window.__releaseFirstToBlob = () => orig.call(this, callback, ...rest);
        return;
      }
      return orig.call(this, callback, ...rest);
    };
  });

  await dialog.locator('[data-quality-card="standard"]').click();
  const pdfButton = dialog.getByRole('button', { name: /PDF 문서 · A4 맞춤/ });
  await pdfButton.click();

  const cancelButton = dialog.getByRole('button', { name: '파일 만들기 중단' });
  await cancelButton.waitFor({ state: 'visible' });
  await page.waitForFunction(() => typeof window.__releaseFirstToBlob === 'function');
  await cancelButton.click();
  await page.evaluate(() => window.__releaseFirstToBlob());

  await page.waitForFunction(() => {
    const status = document.querySelector('dialog[open] .inline-message');
    return Boolean(status && /중단했어요/.test(status.textContent));
  });
  assert.equal(await dialog.locator('.export-ready').isVisible(), false);
  const activeIsPdfButton = await page.evaluate(() => {
    const btn = document.querySelector('dialog[open] [data-format="pdf"]');
    return document.activeElement === btn;
  });
  assert.equal(activeIsPdfButton, true, 'focus should return to the PDF export button after abort');
});

test('export quality preset cards fit cleanly without overflow across 360px, 390px, and 1280px viewports', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await seedDetailedDocument(page, {
    id: 'doc-layout-check',
    title: '레이아웃 확인 문서',
    pageCount: 2,
    width: 1200,
    height: 1600,
  });
  await page.reload();
  await page.getByRole('button', { name: /레이아웃 확인 문서/ }).click();
  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
    { width: 360, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      const dlg = document.querySelector('dialog[open]');
      const group = dlg.querySelector('.export-quality-group');
      const dlgRect = dlg.getBoundingClientRect();
      const groupRect = group.getBoundingClientRect();
      const cards = [...group.querySelectorAll('.export-quality-option')].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          overflowX: el.scrollWidth > el.clientWidth + 1,
        };
      });
      return {
        dlgRect: { left: dlgRect.left, right: dlgRect.right },
        groupRect: { left: groupRect.left, right: groupRect.right },
        groupOverflowX: group.scrollWidth > group.clientWidth + 1,
        cards,
      };
    });
    assert.equal(metrics.cards.length, 3);
    assert.equal(metrics.groupOverflowX, false, `${viewport.width}px quality group should not overflow`);
    assert.ok(metrics.groupRect.left >= metrics.dlgRect.left - 0.5);
    assert.ok(metrics.groupRect.right <= metrics.dlgRect.right + 0.5);
    for (const card of metrics.cards) {
      assert.equal(card.overflowX, false);
    }
  }
});
