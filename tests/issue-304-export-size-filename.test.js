import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { resolveExportBasename, resolveExportFilename, safeName } from '../src/filename.js';
import { formatStorageBytes } from '../src/storage.js';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

const encoder = new TextEncoder();

async function startBuiltApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-export-size-filename-'));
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

async function seedDocument(page, { id, title, texts }) {
  await page.evaluate(async ({ docId, docTitle, pageTexts }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = '#245638';
    ctx.fillRect(20, 20, 120, 80);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));

    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const now = Date.now();
    const pages = pageTexts.map((text, index) => ({
      id: `${docId}-p${index + 1}`,
      width: 160,
      height: 120,
      image: blob,
      ocr: text ? { text } : null,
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
      searchText: pageTexts.filter(Boolean).join(' '),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['summaries', 'documents'], 'readwrite');
      tx.objectStore('summaries').put(summary);
      tx.objectStore('documents').put(doc);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { docId: id, docTitle: title, pageTexts: texts });
}

test('resolveExportFilename sanitizes custom names and falls back on blank input', () => {
  assert.equal(resolveExportFilename('계약서.pdf', ''), '계약서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '   \t  '), '계약서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '계약서-서명페이지'), '계약서-서명페이지.pdf');
  assert.equal(resolveExportFilename('계약서.zip', '  추출 결과  '), '추출 결과.zip');
  assert.equal(resolveExportFilename('계약서.txt', 'a<b>c:d"e/f\\g|h?i*j'), `${safeName('a<b>c:d"e/f\\g|h?i*j')}.txt`);
  assert.equal(resolveExportFilename('계약서.pdf', 'CON'), '_CON.pdf');
  assert.equal(resolveExportFilename('계약서.jpg', 'lpt1'), '_lpt1.jpg');
  assert.equal(resolveExportFilename('계약서.pdf', '   .   '), '스캔 문서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '보고서.pdf'), '보고서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '보고서.PDF'), '보고서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '보고서.pdf.pdf'), '보고서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', '보고서.pdf.'), '보고서.pdf');
  assert.equal(resolveExportFilename('계약서.pdf', 'CON.pdf'), '_CON.pdf');
  assert.equal(resolveExportFilename('계약서.txt', '보고서.pdf'), '보고서.pdf.txt');
  assert.equal(resolveExportFilename(`${safeName('...')}.txt`, ''), '스캔 문서.txt');
  assert.equal(resolveExportBasename('보고서.pdf', '.pdf'), '보고서');
  assert.equal(resolveExportBasename('보고서.PDF', '.pdf'), '보고서');
  assert.equal(resolveExportBasename('', '.pdf'), '');
  assert.equal(resolveExportBasename('   ', '.pdf'), '');

  const longInput = '가'.repeat(120);
  const longResult = resolveExportFilename('계약서.pdf', longInput);
  assert.ok(longResult.endsWith('.pdf'));
  assert.ok(encoder.encode(longResult).length <= 255);
  assert.equal(longResult, `${safeName(longInput)}.pdf`);
  assert.equal(resolveExportFilename('계약서.pdf', `${longInput}.pdf`), longResult);
});

test('export dialog shows file size and applies optional sanitized custom filename', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startBuiltApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  const text = '내보내기 파일 크기와 이름 테스트 본문입니다.';
  await seedDocument(page, {
    id: 'doc-304-export',
    title: '계약서',
    texts: [text],
  });
  await page.reload();
  await page.getByText('계약서', { exact: true }).click();
  await page.getByRole('heading', { name: '계약서' }).waitFor();

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  const filenameInput = dialog.getByLabel('파일명 (선택 사항, 확장자 제외)');
  await filenameInput.waitFor({ state: 'visible' });
  const describedBy = await filenameInput.getAttribute('aria-describedby');
  assert.ok(describedBy);
  assert.equal(await dialog.locator(`#${describedBy}`).isVisible(), true);
  assert.equal(await filenameInput.getAttribute('placeholder'), '계약서');

  const ready = dialog.locator('.export-ready');
  const readyFilename = ready.locator('.filename');
  const readySize = ready.locator('[data-file-size]');
  const downloadLink = ready.locator('a[download]');
  const expectedTxtSize = formatStorageBytes(encoder.encode(text).length);

  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '계약서.txt');
  assert.equal(await downloadLink.getAttribute('download'), '계약서.txt');
  assert.equal(await readySize.textContent(), `파일 크기: ${expectedTxtSize}`);

  await filenameInput.fill('계약서-서명페이지');
  await ready.waitFor({ state: 'hidden' });
  const status = dialog.locator('.inline-message');
  assert.match(await status.textContent(), /내보낼 형식을 다시 선택해 주세요/);
  await filenameInput.press('End');
  await filenameInput.press('Space');
  assert.match(await status.textContent(), /내보낼 형식을 다시 선택해 주세요/);
  assert.equal(await filenameInput.evaluate((input) => input === document.activeElement), true);
  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '계약서-서명페이지.txt');
  assert.equal(await downloadLink.getAttribute('download'), '계약서-서명페이지.txt');
  assert.equal(await readySize.textContent(), `파일 크기: ${expectedTxtSize}`);

  await filenameInput.fill('CON');
  await ready.waitFor({ state: 'hidden' });
  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '_CON.txt');
  assert.equal(await downloadLink.getAttribute('download'), '_CON.txt');

  await filenameInput.fill('   ');
  await ready.waitFor({ state: 'hidden' });
  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '계약서.txt');
  assert.equal(await downloadLink.getAttribute('download'), '계약서.txt');

  await filenameInput.fill('보고서.txt');
  await ready.waitFor({ state: 'hidden' });
  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '보고서.txt');
  assert.equal(await downloadLink.getAttribute('download'), '보고서.txt');

  await filenameInput.fill('보고서.TXT');
  await ready.waitFor({ state: 'hidden' });
  await dialog.locator('[data-format="txt"]').click();
  await ready.waitFor({ state: 'visible' });
  assert.equal(await readyFilename.textContent(), '보고서.txt');
  assert.equal(await downloadLink.getAttribute('download'), '보고서.txt');
});

test('export dialog applies custom filename to JPG ZIP entry names', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startBuiltApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await seedDocument(page, {
    id: 'doc-304-zip',
    title: '계약서',
    texts: [null, null],
  });
  await page.reload();
  await page.getByText('계약서', { exact: true }).click();
  await page.getByRole('heading', { name: '계약서' }).waitFor();

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '내보내기' });
  await dialog.waitFor();

  await dialog.getByLabel('파일명 (선택 사항, 확장자 제외)').fill('서명페이지.zip');
  await dialog.locator('[data-format="jpg"]').click();

  const ready = dialog.locator('.export-ready');
  await ready.waitFor({ state: 'visible' });
  assert.equal(await ready.locator('.filename').textContent(), '서명페이지.zip');
  const downloadLink = ready.locator('a[download]');
  assert.equal(await downloadLink.getAttribute('download'), '서명페이지.zip');

  const bytes = await downloadLink.evaluate(async (anchor) => {
    const response = await fetch(anchor.href);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  });
  assert.deepEqual(Object.keys(unzipSync(Uint8Array.from(bytes))), ['서명페이지-001.jpg', '서명페이지-002.jpg']);
});

test('backup dialog shows formatted file size alongside filename', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startBuiltApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  const pngBase64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = '#245638';
    ctx.fillRect(20, 20, 120, 80);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const importer = page.getByRole('dialog', { name: '사진 가져오기' });
  await importer.locator('input[type=file]').setInputFiles([
    { name: '백업 크기 테스트.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') },
  ]);
  await importer.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: '백업 크기 테스트' }).waitFor();

  await page.getByRole('button', { name: '백업', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();

  const ready = dialog.locator('.export-ready');
  await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
  await ready.waitFor({ state: 'visible' });

  const filename = await ready.locator('.filename').textContent();
  const fileSizeText = await ready.locator('[data-file-size]').textContent();
  const size = await ready.locator('a[download]').evaluate(async (anchor) => {
    const response = await fetch(anchor.href);
    return (await response.blob()).size;
  });
  assert.equal(filename, '백업 크기 테스트-백업.zip');
  assert.equal(fileSizeText, `파일 크기: ${formatStorageBytes(size)}`);
});
