import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { extractText } from 'unpdf';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

async function startApp(t) {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => {
    server.httpServer.close();
    server.httpServer.closeAllConnections();
  });
  const browser = await launchChromium();
  t.after(async () => { await browser.close(); });
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function createSamplePdf(pageCount, labelPrefix = 'PAGE', { width = 595, height = 842 } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  for (let i = 1; i <= pageCount; i += 1) {
    const page = pdf.addPage([width, height]);
    page.drawRectangle({ x: 36, y: 36, width: width - 72, height: height - 72, color: rgb(0.98, 0.98, 0.97) });
    page.drawText(`${labelPrefix} ${i}`, { x: 84, y: height - 200, size: 48, font, color: rgb(0.08, 0.12, 0.1) });
    page.drawText('OFFLINE PDF IMPORT TEST', { x: 84, y: height - 280, size: 28, font, color: rgb(0.1, 0.25, 0.18) });
  }
  return Buffer.from(await pdf.save());
}

function createEncryptedPdf() {
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n',
    '4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef> /U <fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210> /P -4 >>\nendobj\n',
  ];
  const offsets = [];
  let body = parts[0];
  for (let i = 1; i < parts.length; i += 1) {
    offsets.push(body.length);
    body += parts[i];
  }
  const xrefPos = body.length;
  body += 'xref\n0 5\n0000000000 65535 f \n';
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R /ID [<0123456789abcdef> <0123456789abcdef>] >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function createValidPng(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = '#1b4d3e';
    ctx.fillRect(40, 40, 320, 220);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return Buffer.from(base64, 'base64');
}

test('importing a 5-page PDF creates a 5-page editable document named from the filename and skips duplicate re-import', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });

  const externalRequests = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:')) {
      externalRequests.push(url);
    }
  });

  await page.goto(origin, { waitUntil: 'networkidle' });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  const accept = await dialog.locator('#scan-files').getAttribute('accept');
  assert.equal(accept, 'image/*,.heic,.heif,.pdf,application/pdf');

  const pdfBytes = await createSamplePdf(5, 'SAMPLE');
  await dialog.locator('#scan-files').setInputFiles({
    name: '계약서_스캔본.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await dialog.getByRole('button', { name: '완료 · 5장' }).waitFor({ state: 'visible', timeout: 20000 });
  const statusText = await dialog.locator('.scan-status').textContent();
  assert.match(statusText ?? '', /파일 1개 중 1개를 저장했어요/);
  assert.match(statusText ?? '', /페이지 5장/);

  await dialog.getByRole('button', { name: '완료 · 5장' }).click();
  await page.getByRole('heading', { name: '계약서_스캔본', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), 5);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  await editor.waitFor({ state: 'visible' });
  await editor.getByRole('button', { name: '닫기' }).click();
  await editor.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '사진 추가' }).click();
  const addDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await addDialog.waitFor({ state: 'visible' });
  await addDialog.locator('#scan-files').setInputFiles({
    name: '계약서_스캔본.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await page.waitForFunction(() => {
    const el = document.querySelector('.scanner-dialog .scan-status');
    return el && el.textContent.includes('이미 저장한 파일 1개');
  });
  assert.equal(await addDialog.locator('[data-done]').textContent(), '닫기');
  await addDialog.locator('[data-done]').click();
  assert.equal(await page.locator('.page-row').count(), 5);
  assert.deepEqual(externalRequests, []);
});

test('invalid, password-protected, and oversized PDFs report specific Korean errors without aborting valid files', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });

  const pngBytes = await createValidPng(page);
  const corruptBytes = Buffer.from('%PDF-1.7\ncorrupted-body-not-valid', 'utf8');
  const encryptedBytes = createEncryptedPdf();
  const tooManyPagesBytes = await createSamplePdf(51, 'BIG');

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  await dialog.locator('#scan-files').setInputFiles([
    { name: 'broken.pdf', mimeType: 'application/pdf', buffer: corruptBytes },
    { name: 'locked.pdf', mimeType: 'application/pdf', buffer: encryptedBytes },
    { name: 'too-many.pdf', mimeType: 'application/pdf', buffer: tooManyPagesBytes },
    { name: 'valid.png', mimeType: 'image/png', buffer: pngBytes },
  ]);

  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor({ state: 'visible', timeout: 25000 });
  const failuresText = await dialog.locator('[data-import-failures]').textContent();
  assert.match(failuresText ?? '', /broken\.pdf — 손상되었거나 지원하지 않는 PDF 파일이에요/);
  assert.match(failuresText ?? '', /locked\.pdf — 비밀번호로 보호된 PDF는 가져올 수 없어요/);
  assert.match(failuresText ?? '', /too-many\.pdf — PDF는 한 파일당 최대 50페이지까지 가져올 수 있어요/);

  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'valid', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), 1);
});

test('cancelling mid-way through a multi-page PDF import stops remaining pages, keeps saved pages, and restores focus', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    let calls = 0;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      calls += 1;
      if (calls < 3) return original.apply(this, args);
      HTMLCanvasElement.prototype.toBlob = original;
      window.releasePdfCancelHold = () => original.apply(this, args);
    };
  });

  const pdfBytes = await createSamplePdf(12, 'CANCEL');
  await dialog.locator('#scan-files').setInputFiles({
    name: '긴문서.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await page.waitForFunction(() => {
    const done = document.querySelector('.scanner-dialog [data-done]');
    const progress = document.querySelector('.scanner-dialog [data-import-progress]');
    return typeof window.releasePdfCancelHold === 'function'
      && done && /^완료 · [1-9]\d*장$/.test(done.textContent?.trim() ?? '')
      && progress && !progress.hidden && progress.max === 12 && progress.value >= 1 && progress.value < 12;
  }, null, { timeout: 20000 });

  const progressSnapshot = await page.evaluate(() => {
    const progress = document.querySelector('.scanner-dialog [data-import-progress]');
    return { hidden: progress.hidden, value: progress.value, max: progress.max };
  });
  assert.equal(progressSnapshot.hidden, false);
  assert.equal(progressSnapshot.max, 12);
  assert.ok(progressSnapshot.value >= 1 && progressSnapshot.value < 12, `expected progress < 12 before cancel, got ${progressSnapshot.value}`);

  const cancelBtn = dialog.getByRole('button', { name: '남은 파일 중단' });
  await cancelBtn.waitFor({ state: 'visible' });
  assert.equal(await cancelBtn.isEnabled(), true);
  await cancelBtn.click();
  await page.evaluate(() => window.releasePdfCancelHold());

  await page.waitForFunction(() => {
    const cancel = document.querySelector('.scanner-dialog [data-cancel-import]');
    return cancel && cancel.hidden;
  }, null, { timeout: 20000 });

  const statusText = (await dialog.locator('.scan-status').textContent()) ?? '';
  assert.match(statusText, /PDF 변환을 중단했어요/);
  assert.match(statusText, /이미 저장한 \d+장은 보관함에 유지돼요/);

  const doneText = (await dialog.locator('[data-done]').textContent())?.trim() ?? '';
  const match = doneText.match(/^완료 · (\d+)장$/);
  assert.ok(match, `expected saved page count in done button, got: ${doneText}`);
  const savedCount = Number(match[1]);
  assert.ok(savedCount >= 1 && savedCount < 12, `expected partial save between 1 and 11 pages, got ${savedCount}`);

  const focusedInsideDialog = await page.evaluate(() => {
    const dlg = document.querySelector('.scanner-dialog');
    return Boolean(dlg && dlg.contains(document.activeElement) && document.activeElement !== document.body);
  });
  assert.equal(focusedInsideDialog, true);

  await dialog.locator('[data-done]').click();
  await page.getByRole('heading', { name: '긴문서', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), savedCount);

  await page.getByRole('button', { name: '사진 추가' }).click();
  const addDialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await addDialog.waitFor({ state: 'visible' });
  await addDialog.locator('#scan-files').setInputFiles({
    name: '긴문서.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });
  await page.waitForFunction(() => {
    const el = document.querySelector('.scanner-dialog .scan-status');
    return el && el.textContent.includes('이미 저장한 파일 1개');
  });
  await addDialog.locator('[data-done]').click();
  assert.equal(await page.locator('.page-row').count(), savedCount);
});

test('error after partial PDF save records the failure and preserves saved pages without misreporting cancellation', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });

  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    let calls = 0;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
      calls += 1;
      if (calls < 3) return original.call(this, callback, ...rest);
      HTMLCanvasElement.prototype.toBlob = original;
      callback(null);
    };
  });

  const pdfBytes = await createSamplePdf(3, 'ERR');
  await dialog.locator('#scan-files').setInputFiles({
    name: '부분오류.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await page.waitForFunction(() => {
    const cancel = document.querySelector('.scanner-dialog [data-cancel-import]');
    return cancel && cancel.hidden;
  }, null, { timeout: 20000 });

  const statusText = (await dialog.locator('.scan-status').textContent()) ?? '';
  assert.equal(statusText.includes('PDF 변환을 중단했어요'), false);
  assert.match(statusText, /이미 저장한 1장은 보관함에 유지돼요/);

  const failuresText = (await dialog.locator('[data-import-failures]').textContent()) ?? '';
  assert.match(failuresText, /부분오류\.pdf — /);

  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: '부분오류', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), 1);
});

test('importing a PDF with book mode selected splits each PDF page into two book pages', async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });
  await page.goto(origin, { waitUntil: 'networkidle' });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  await dialog.getByRole('radio', { name: '책 · 두 장' }).check();

  const spreadPdf = await createSamplePdf(2, 'SPREAD', { width: 1190, height: 842 });
  await dialog.locator('#scan-files').setInputFiles({
    name: '펼친책.pdf',
    mimeType: 'application/pdf',
    buffer: spreadPdf,
  });

  await dialog.getByRole('button', { name: '완료 · 4장' }).waitFor({ state: 'visible', timeout: 25000 });
  await dialog.getByRole('button', { name: '완료 · 4장' }).click();
  await page.getByRole('heading', { name: '펼친책', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), 4);
});

test('imported PDF pages support offline OCR, searchable PDF re-export, and offline PDF import after SW caching', async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ acceptDownloads: true });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();

  const swRequests = [];
  page.on('request', (request) => {
    swRequests.push(request.url());
  });

  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      });
    }
    const prepare = (groups) => new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        if (data?.type === 'skunk:optional-resources-status') {
          if (data.state === 'ready') resolve(data);
          else reject(new Error(`optional group failed: ${JSON.stringify(data)}`));
        }
      };
      reg.active.postMessage({ type: 'skunk:prepare-optional-resources', groups }, [channel.port2]);
    });
    await prepare(['ocr-eng', 'pdf-searchable']);
  });

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await dialog.waitFor({ state: 'visible' });
  const preparePdfImport = dialog.getByRole('button', { name: 'PDF 가져오기 오프라인으로 준비' });
  await preparePdfImport.waitFor({ state: 'visible', timeout: 15000 });
  await preparePdfImport.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.scanner-dialog [data-pdf-import-resource-status]');
    return el && el.textContent.includes('PDF 가져오기 엔진을 오프라인으로 사용할 수 있어요.');
  }, null, { timeout: 25000 });

  await context.setOffline(true);
  const requestCountBeforeOffline = swRequests.length;

  const pdfBytes = await createSamplePdf(2, 'OFFLINE');
  await dialog.locator('#scan-files').setInputFiles({
    name: 'offline-doc.pdf',
    mimeType: 'application/pdf',
    buffer: pdfBytes,
  });

  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor({ state: 'visible', timeout: 25000 });
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('heading', { name: 'offline-doc', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.page-row').count(), 2);

  await page.getByRole('button', { name: '문자 인식' }).click();
  const ocrDialog = page.getByRole('dialog', { name: '문자 인식' });
  await ocrDialog.waitFor({ state: 'visible' });
  await ocrDialog.locator('select[name="language"]').selectOption('eng');
  await ocrDialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await page.waitForFunction(() => {
    const dlg = document.querySelector('.ocr-dialog');
    const area = dlg?.querySelector('textarea');
    return dlg && !dlg.hasAttribute('data-busy') && area && /OFFLINE/i.test(area.value);
  }, null, { timeout: 30000 });
  await ocrDialog.getByRole('button', { name: '닫기' }).first().click();
  await ocrDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '내보내기' }).click();
  const exportDialog = page.getByRole('dialog', { name: '내보내기' });
  await exportDialog.waitFor({ state: 'visible' });
  await exportDialog.getByRole('button', { name: /PDF/ }).first().click();
  const saveLink = exportDialog.getByRole('link', { name: '파일 저장' });
  await saveLink.waitFor({ state: 'visible', timeout: 30000 });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    saveLink.click(),
  ]);
  const exportedBytes = await downloadBytes(download);
  const extracted = await extractText(new Uint8Array(exportedBytes), { mergePages: true });
  assert.match(extracted.text, /OFFLINE/i);

  const networkRequestsDuringOffline = swRequests.slice(requestCountBeforeOffline).filter((url) => !url.startsWith(origin) && !url.startsWith('blob:') && !url.startsWith('data:'));
  assert.deepEqual(networkRequestsDuringOffline, []);
});
