import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { extractText, extractTextItems, getDocumentProxy } from 'unpdf';
import { build, preview } from './test-vite.js';
import { applyOcrPatch, isEditedOcr, mergePreservedOcr } from '../src/actions.js';

test('isEditedOcr and applyOcrPatch distinguish legacy/new edited OCR from automatic OCR', () => {
  assert.equal(isEditedOcr(null), false);
  assert.equal(isEditedOcr({ text: '', lines: [], edited: true }), true);
  assert.equal(isEditedOcr({ text: '', lines: [] }), false);
  assert.equal(isEditedOcr({ text: '자동', lines: [], edited: false }), false);
  assert.equal(isEditedOcr({ text: '자동', lines: [{ text: '자동' }], edited: false }), false);
  assert.equal(isEditedOcr({ text: '이전 자동', lines: [{ text: '이전 자동' }] }), false);
  assert.equal(isEditedOcr({ text: '이전 교정', lines: [] }), true);
  assert.equal(isEditedOcr({ text: '이전 교정' }), true);
  assert.equal(isEditedOcr({ text: '새 교정', lines: [], edited: true }), true);

  const base = { id: 'p1', ocr: { text: 'old', lines: [], edited: true }, preservedOcr: { text: 'prev', reason: 'edit', savedAt: 1 } };
  assert.deepEqual(applyOcrPatch(base, { ocr: { text: 'auto', lines: [], edited: false } }), {
    id: 'p1',
    ocr: { text: 'auto', lines: [], edited: false },
    preservedOcr: { text: 'prev', reason: 'edit', savedAt: 1 },
  });
  assert.deepEqual(applyOcrPatch(base, { preservedOcr: null }), {
    id: 'p1',
    ocr: { text: 'old', lines: [], edited: true },
    preservedOcr: null,
  });
  assert.deepEqual(applyOcrPatch(base, { text: 'legacy', lines: [] }), {
    id: 'p1',
    ocr: { text: 'legacy', lines: [] },
    preservedOcr: { text: 'prev', reason: 'edit', savedAt: 1 },
  });
});

test('mergePreservedOcr keeps both distinct texts and drops stale line positions when merging', () => {
  const existing = { text: '이전 교정본', reason: 'edit', savedAt: 1, lines: [{ text: '이전 교정본', box: { x0: 0, y0: 0, x1: 1, y1: 1 } }] };
  const incoming = { text: '새 교정본', reason: 'recognize', savedAt: 2, lines: [{ text: '새 교정본', box: { x0: 0, y0: 0, x1: 1, y1: 1 } }] };
  assert.deepEqual(mergePreservedOcr(null, incoming), incoming);
  assert.deepEqual(mergePreservedOcr(existing, { ...incoming, text: '이전 교정본' }), { ...incoming, text: '이전 교정본' });
  const merged = mergePreservedOcr(existing, incoming);
  assert.deepEqual(merged, {
    text: '이전 보관본\n이전 교정본\n\n새로 보관한 교정본\n새 교정본',
    reason: 'mixed',
    savedAt: 2,
  });
  assert.equal('lines' in merged, false);
  assert.equal(mergePreservedOcr(existing, { ...incoming, reason: 'edit' }).reason, 'edit');
  assert.deepEqual(mergePreservedOcr({ text: '', reason: 'edit', savedAt: 1 }, incoming), incoming);
  const keptExisting = mergePreservedOcr(existing, { text: '', reason: 'edit', savedAt: 3 });
  assert.equal(keptExisting.text, '이전 교정본');
  assert.equal(keptExisting.reason, 'edit');
  assert.equal('lines' in keptExisting, false);
  assert.deepEqual(mergePreservedOcr({ text: '  ', reason: 'edit', savedAt: 1 }, { text: '', reason: 'edit', savedAt: 3 }), { text: '', reason: 'edit', savedAt: 3 });
});

async function createFixtures(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      function makeSheet(lines) {
        const sheet = document.createElement('canvas');
        sheet.width = 1280;
        sheet.height = 960;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#263e36';
        ctx.fillRect(0, 0, 1280, 960);
        ctx.fillStyle = '#faf8f0';
        ctx.beginPath();
        ctx.moveTo(165, 82);
        ctx.lineTo(1140, 106);
        ctx.lineTo(1170, 871);
        ctx.lineTo(125, 849);
        ctx.fill();
        ctx.fillStyle = '#15231c';
        lines.forEach(({ text, font, y }) => {
          ctx.font = font;
          ctx.fillText(text, 270, y);
        });
        return sheet.toDataURL('image/png').split(',')[1];
      }

      function makeBook() {
        const sheet = document.createElement('canvas');
        sheet.width = 1040;
        sheet.height = 690;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#243e34';
        ctx.fillRect(0, 0, 1040, 690);
        ctx.fillStyle = '#f8f5eb';
        ctx.fillRect(70, 45, 900, 598);
        const spine = ctx.createLinearGradient(493, 0, 563, 0);
        spine.addColorStop(0, '#f8f5eb');
        spine.addColorStop(0.5, '#6e695f');
        spine.addColorStop(1, '#f8f5eb');
        ctx.fillStyle = spine;
        ctx.fillRect(493, 45, 70, 598);
        for (const [index, x] of [113, 582].entries()) {
          ctx.fillStyle = index ? '#973443' : '#226a54';
          ctx.fillRect(x, 75, 302, 16);
          ctx.fillStyle = '#1c2720';
          ctx.font = 'bold 42px Arial';
          ctx.fillText(index ? 'RIGHT PAGE' : 'LEFT PAGE', x, 163);
          ctx.font = '22px Arial';
          for (let row = 0; row < 11; row++) ctx.fillText('Reading journal notes', x, 210 + row * 32);
        }
        return sheet.toDataURL('image/png').split(',')[1];
      }

      return {
        first: makeSheet([
          { text: 'ARCHIVE COPY', font: 'bold 79px Arial', y: 340 },
          { text: 'DOCUMENT SCAN 2746', font: '53px Arial', y: 520 },
        ]),
        second: makeSheet([
          { text: 'SECOND PAGE', font: 'bold 79px Arial', y: 340 },
          { text: 'RECORD 9182', font: '53px Arial', y: 520 },
        ]),
        blank: makeSheet([]),
        book: makeBook(),
      };
    });
    return {
      first: { buffer: Buffer.from(encoded.first, 'base64'), mimeType: 'image/png', name: 'archive.png' },
      second: { buffer: Buffer.from(encoded.second, 'base64'), mimeType: 'image/png', name: 'second.png' },
      blank: { buffer: Buffer.from(encoded.blank, 'base64'), mimeType: 'image/png', name: 'blank.png' },
      book: { buffer: Buffer.from(encoded.book, 'base64'), mimeType: 'image/png', name: 'book.png' },
    };
  } finally {
    await page.close();
  }
}

async function downloadExport(page, dialog, format) {
  await dialog.getByRole('button', { name: format }).click();
  const link = dialog.getByRole('link', { name: '파일 저장' });
  await link.waitFor({ timeout: 5000 });
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  return { name: file.suggestedFilename(), bytes: await downloadBytes(file) };
}

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function openScenarioPage(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors, externalRequests };
}

async function importPhotos(page, files, book = false) {
  const heroImport = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  const stackImport = page.getByRole('button', { name: '사진 추가' });
  if (await heroImport.isVisible()) await heroImport.click();
  else await stackImport.click();
  const dialog = page.getByRole('dialog');
  if (book) await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(files);
  const count = Array.isArray(files) ? files.length : (book ? 2 : 1);
  await dialog.getByRole('button', { name: `완료 · ${count}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  return dialog;
}

test('OCR edit preservation across filter edits, re-recognition, geometry edits, and book spreads', { timeout: 120_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-ocr-preserve-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
    await rm(work, { recursive: true, force: true });
  });

  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const fixtures = await createFixtures(browser);

  await t.test('filter-only edit preserves automatic OCR text and PDF bounding boxes', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
    const recognized = await dialog.getByLabel('현재 페이지 텍스트').inputValue();
    assert.match(recognized, /ARCHIVE COPY/i);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const beforePdf = await downloadExport(page, dialog, /PDF 문서 · 원본 크기/);
    const beforeDoc = await getDocumentProxy(new Uint8Array(beforePdf.bytes));
    sub.after(() => beforeDoc.loadingTask.destroy());
    const { items: [beforeItems] } = await extractTextItems(beforeDoc);
    const beforeLine = beforeItems.find(({ str }) => /ARCHIVE COPY/i.test(str));
    assert.ok(beforeLine, 'expected bounding-box text item before filter edit');
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.getByLabel('색상').selectOption('gray');
    await dialog.locator('.result-stage canvas').waitFor();
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
    await page.getByText('텍스트 있음', { exact: true }).waitFor();

    await page.getByRole('button', { name: '내보내기' }).click();
    const afterPdf = await downloadExport(page, dialog, /PDF 문서 · 원본 크기/);
    const afterDoc = await getDocumentProxy(new Uint8Array(afterPdf.bytes));
    sub.after(() => afterDoc.loadingTask.destroy());
    const { items: [afterItems] } = await extractTextItems(afterDoc);
    const afterLine = afterItems.find(({ str }) => /ARCHIVE COPY/i.test(str));
    assert.ok(afterLine, 'expected bounding-box text item after filter edit');
    assert.ok(Math.abs(afterLine.x - beforeLine.x) < 0.02);
    assert.ok(Math.abs(afterLine.y - beforeLine.y) < 0.02);
    assert.ok(Math.abs(afterLine.fontSize - beforeLine.fontSize) < 0.02);
    await dialog.getByRole('button', { name: '닫기' }).click();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), recognized);
    assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('re-recognition prompts on edited OCR, cancels cleanly, and keeps edited OCR when new OCR is empty', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.blank);
    await page.getByRole('heading', { name: 'blank' }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const edited = '빈 페이지에 직접 입력한 교정 텍스트';
    await dialog.getByLabel('현재 페이지 텍스트').fill(edited);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    const confirmPanel = dialog.locator('[data-overwrite-confirm]');
    await confirmPanel.waitFor();
    assert.equal(await dialog.locator('[data-ocr-skip-edited]').isVisible(), false);
    await dialog.locator('[data-ocr-cancel-confirm]').click();
    assert.equal(await confirmPanel.isVisible(), false);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), edited);

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await confirmPanel.waitFor();
    await dialog.getByLabel('언어').selectOption('kor');
    assert.equal(await confirmPanel.isVisible(), false);
    await dialog.getByLabel('언어').selectOption('eng');

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await confirmPanel.waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();
    await dialog.getByText('읽을 수 있는 글자가 없어 저장한 교정 텍스트를 유지했어요.', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), edited);
    assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);

    await dialog.getByRole('button', { name: '닫기' }).click();
    await page.reload();
    await page.getByRole('heading', { name: 'blank' }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), edited);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('first-line indentation alone can be saved, reloaded, and copied', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await importPhotos(page, fixtures.blank);

    const openOcr = page.getByRole('button', { name: '문자 인식', exact: true });
    const dialog = page.getByRole('dialog');
    const text = dialog.getByLabel('현재 페이지 텍스트');
    const save = dialog.getByRole('button', { name: '텍스트 저장' });
    const close = dialog.getByRole('button', { name: '닫기' });
    const saved = dialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true });
    const original = '첫 줄\n둘째 줄';
    const indented = ` \t${original}`;

    await openOcr.click();
    await text.fill(original);
    await save.click();
    await saved.waitFor();
    await close.click();

    await openOcr.click();
    assert.equal(await text.inputValue(), original);
    await text.fill(indented);
    assert.equal(await save.isEnabled(), true);
    await save.click();
    await saved.waitFor();
    assert.equal(await text.inputValue(), indented);
    assert.equal(await save.isDisabled(), true);
    await close.click();
    await page.reload();

    await openOcr.click();
    assert.equal(await text.inputValue(), indented);
    assert.equal(await save.isDisabled(), true);
    await text.fill(original);
    await dialog.getByRole('button', { name: '수정 취소', exact: true }).click();
    assert.equal(await text.inputValue(), indented);

    await dialog.getByRole('button', { name: '복사', exact: true }).click();
    await dialog.getByText('텍스트를 복사했어요.', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), indented);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('a saved empty correction survives reload, requires replacement consent, and can be restored', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    const openOcr = page.getByRole('button', { name: '문자 인식', exact: true });
    await openOcr.click();
    const dialog = page.getByRole('dialog');
    const text = dialog.getByLabel('현재 페이지 텍스트');
    const start = dialog.getByRole('button', { name: '문자 인식 시작' });
    const save = dialog.getByRole('button', { name: '텍스트 저장' });
    const close = dialog.getByRole('button', { name: '닫기' });
    const confirm = dialog.locator('[data-overwrite-confirm]');
    const preserved = dialog.locator('[data-preserved-panel]');
    const restore = dialog.getByRole('button', { name: '교정본 복구' });

    await dialog.getByLabel('언어').selectOption('eng');
    await start.click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
    assert.match(await text.inputValue(), /ARCHIVE COPY/i);
    await text.fill(' \t\n\t ');
    assert.equal(await dialog.getByRole('button', { name: '복사', exact: true }).isDisabled(), true);
    await save.click();
    await dialog.getByText('텍스트를 저장했어요.', { exact: true }).waitFor();
    await close.click();
    await page.reload();

    await openOcr.click();
    assert.equal(await text.inputValue(), '');
    await dialog.getByLabel('언어').selectOption('eng');
    await start.click();
    await confirm.waitFor();
    await confirm.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await text.inputValue(), '');
    await start.click();
    await confirm.getByRole('button', { name: '교체하고 다시 인식' }).click();
    await preserved.getByText('텍스트를 비운 교정본입니다.').waitFor({ timeout: 15_000 });
    assert.match(await text.inputValue(), /ARCHIVE COPY/i);
    await close.click();
    await page.reload();

    await openOcr.click();
    await preserved.getByText('텍스트를 비운 교정본입니다.').waitFor();
    await text.fill('새 교정본');
    assert.equal(await restore.isDisabled(), true);
    await save.click();
    await dialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await restore.click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요.', { exact: true }).waitFor();
    assert.equal(await text.inputValue(), '');
    assert.equal(await preserved.locator('[data-preserved-text]').textContent(), '새 교정본');
    await close.click();
    await openOcr.click();
    await start.click();
    await confirm.waitFor();
    await confirm.getByRole('button', { name: '취소', exact: true }).click();
    await close.click();

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.locator('[data-corner="0"]').focus();
    await page.keyboard.press('ArrowRight');
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.').waitFor();
    await openOcr.click();
    await preserved.waitFor();
    assert.equal(await preserved.locator('[data-preserved-text]').textContent(), '새 교정본');
    await restore.click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    assert.equal(await text.inputValue(), '새 교정본');
    assert.equal(await preserved.isVisible(), false);
    await close.click();

    await page.getByRole('button', { name: '내보내기' }).click();
    assert.equal(await dialog.getByRole('button', { name: /텍스트 파일/ }).isDisabled(), false);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('scope all offers skip vs replace and allows restoring superseded edited OCR after reload', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, [fixtures.first, fixtures.second]);
    await page.getByRole('button', { name: /^2페이지/ }).waitFor();

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const editedPage1 = '1페이지 수동 교정본';
    await dialog.getByLabel('현재 페이지 텍스트').fill(editedPage1);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    const confirmPanel = dialog.locator('[data-overwrite-confirm]');
    await confirmPanel.waitFor();
    await dialog.locator('[data-ocr-skip-edited]').waitFor();
    await dialog.locator('[data-ocr-skip-edited]').click();
    await dialog.getByText('교정본 1장을 제외하고 문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), editedPage1);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByText('텍스트 있음', { exact: true }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.match(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), /SECOND PAGE/i);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await confirmPanel.waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();
    await dialog.getByText('문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor({ timeout: 15_000 });
    assert.match(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), /ARCHIVE COPY/i);
    const preservedPanel = dialog.locator('[data-preserved-panel]');
    await preservedPanel.waitFor();
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), editedPage1);

    await dialog.getByRole('button', { name: '닫기' }).click();
    await page.reload();
    await page.getByRole('button', { name: /^2페이지/ }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await preservedPanel.waitFor();
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), editedPage1);

    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    assert.equal(await preservedPanel.isVisible(), false);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), editedPage1);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('geometry edit excludes stale text from exports and search while preserving edited text for restore and dismiss', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const edited = ' \t크롭 후 복구할 고유 교정 문구';
    await dialog.getByLabel('현재 페이지 텍스트').fill(edited);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const corner = dialog.locator('[data-corner="0"]');
    await corner.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();
    assert.equal(await page.getByText('텍스트 있음', { exact: true }).count(), 0);

    await page.getByRole('button', { name: '내보내기' }).click();
    assert.equal(await dialog.getByRole('button', { name: /텍스트 파일/ }).isDisabled(), true);
    const pdfFile = await downloadExport(page, dialog, /PDF 문서 · 원본 크기/);
    const pdfDoc = await getDocumentProxy(new Uint8Array(pdfFile.bytes));
    sub.after(() => pdfDoc.loadingTask.destroy());
    const extracted = await extractText(pdfDoc, { mergePages: true });
    assert.equal(extracted.text.includes('고유 교정 문구'), false);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.locator('.back-link').click();
    await page.getByRole('searchbox').fill('고유 교정 문구');
    await page.getByRole('heading', { name: '검색 결과가 없어요' }).waitFor();
    await page.getByRole('button', { name: '검색 지우기' }).click();
    await page.getByRole('button', { name: /archive/ }).click();
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.reload();
    await page.getByRole('heading', { name: 'archive' }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');
    const preservedPanel = dialog.locator('[data-preserved-panel]');
    await preservedPanel.waitFor();
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), edited);
    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    assert.equal(await preservedPanel.isVisible(), false);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), edited);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByText('텍스트 있음', { exact: true }).waitFor();
    await page.getByRole('button', { name: '내보내기' }).click();
    const txtFile = await downloadExport(page, dialog, /텍스트 파일/);
    assert.equal(txtFile.bytes.toString('utf8'), edited);
    await dialog.getByRole('button', { name: '닫기' }).click();

    await page.locator('.back-link').click();
    await page.getByRole('searchbox').fill('고유 교정 문구');
    await page.getByRole('button', { name: /archive/ }).click();
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.locator('[data-corner="0"]').focus();
    await page.keyboard.press('ArrowLeft');
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await preservedPanel.waitFor();
    await dialog.locator('[data-dismiss-preserved]').click();
    await dialog.getByText('보관된 교정 텍스트를 삭제했어요.', { exact: true }).waitFor();
    assert.equal(await preservedPanel.isVisible(), false);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await page.reload();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.waitFor();
    assert.equal(await preservedPanel.isVisible(), false);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('crop after re-recognition restores preserved text without stale line boxes', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const text = dialog.getByLabel('현재 페이지 텍스트');
    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
    const recognized = await text.inputValue();
    assert.match(recognized, /ARCHIVE COPY/i);
    const recognizedLines = recognized.trim().split('\n').map((line) => line.trim()).filter(Boolean);
    assert.ok(recognizedLines.length >= 2, 'expected at least two recognized lines');
    recognizedLines[0] = `${recognizedLines[0]}X`;
    const edited = recognizedLines.join('\n');
    await text.fill(edited);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.', { exact: true }).waitFor();

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-overwrite-confirm]').waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();
    await dialog.getByText('문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor({ timeout: 15_000 });
    await dialog.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), edited);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const corner = dialog.locator('[data-corner="0"]');
    await corner.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
    assert.equal(await text.inputValue(), '');
    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    assert.equal(await text.inputValue(), edited);
    await dialog.getByRole('button', { name: '닫기' }).click();
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('book spread single-side erasure isolates preserved OCR and filter-only edit keeps both sides', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.book, true);
    await page.getByRole('button', { name: /^2페이지/ }).waitFor();

    const dialog = page.getByRole('dialog');
    const leftText = '왼쪽 페이지 교정본';
    const rightText = '오른쪽 페이지 교정본';

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('현재 페이지 텍스트').fill(leftText);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('현재 페이지 텍스트').fill(rightText);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.getByRole('button', { name: '가림 지우기' }).click();
    const previewCanvas = dialog.locator('.result-stage canvas');
    await previewCanvas.waitFor();
    const box = await previewCanvas.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

    await page.reload();
    await page.getByRole('button', { name: /^2페이지/ }).waitFor();

    await page.getByRole('button', { name: '내보내기' }).click();
    const partialTxt = await downloadExport(page, dialog, /텍스트 파일/);
    assert.equal(partialTxt.bytes.toString('utf8'), `[2페이지]\n${rightText}`);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^1페이지/ }).click();
    assert.equal(await page.getByText('텍스트 있음', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');
    await dialog.locator('[data-preserved-panel]').waitFor();
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), leftText);
    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByText('텍스트 있음', { exact: true }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), rightText);
    assert.equal(await dialog.locator('[data-preserved-panel]').isVisible(), false);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.getByLabel('색상').selectOption('gray');
    await previewCanvas.waitFor();
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), leftText);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), rightText);
    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-overwrite-confirm]').waitFor();
    assert.equal(await dialog.locator('[data-ocr-skip-edited]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-replace-edited]').textContent(), '교체하고 다시 인식');
    await dialog.locator('[data-ocr-cancel-confirm]').click();
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('repeated re-recognition keeps both preserved and replaced corrected texts after reload', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    await page.getByRole('heading', { name: 'archive' }).waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const text = dialog.getByLabel('현재 페이지 텍스트');
    const firstCorrection = '첫 번째 보관할 교정본 문구';
    const secondCorrection = '두 번째로 교체할 교정본 문구';

    await text.fill(firstCorrection);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await dialog.getByLabel('언어').selectOption('eng');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-overwrite-confirm]').waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();
    await dialog.getByText('문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor({ timeout: 15_000 });

    await text.fill(secondCorrection);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-overwrite-confirm]').waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();
    await dialog.getByText('문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor({ timeout: 15_000 });

    const preservedPanel = dialog.locator('[data-preserved-panel]');
    await preservedPanel.waitFor();
    const preservedText = await dialog.locator('[data-preserved-text]').textContent();
    assert.match(preservedText, /첫 번째 보관할 교정본 문구/);
    assert.match(preservedText, /두 번째로 교체할 교정본 문구/);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await page.reload();
    await page.getByRole('heading', { name: 'archive' }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await preservedPanel.waitFor();
    const reloadedText = await dialog.locator('[data-preserved-text]').textContent();
    assert.match(reloadedText, /첫 번째 보관할 교정본 문구/);
    assert.match(reloadedText, /두 번째로 교체할 교정본 문구/);
    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    const restored = await dialog.getByLabel('현재 페이지 텍스트').inputValue();
    assert.match(restored, /첫 번째 보관할 교정본 문구/);
    assert.match(restored, /두 번째로 교체할 교정본 문구/);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('repeated crop saves keep both preserved and replaced corrected texts without stale positions', async (sub) => {
    const { page, errors, externalRequests } = await openScenarioPage(browser, origin, sub);
    await importPhotos(page, fixtures.first);
    await page.getByRole('heading', { name: 'archive' }).waitFor();
    const dialog = page.getByRole('dialog');
    const firstCorrection = '크롭 전에 보관할 첫 교정본 문구';
    const secondCorrection = '두 번째 크롭에서 교체할 교정본 문구';

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('현재 페이지 텍스트').fill(firstCorrection);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    await dialog.locator('[data-corner="0"]').focus();
    await page.keyboard.press('ArrowRight');
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.').waitFor();

    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    await dialog.getByLabel('현재 페이지 텍스트').fill(secondCorrection);
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const corner = dialog.locator('[data-corner="0"]');
    await corner.focus();
    const initialLeft = await corner.evaluate((el) => el.style.left);
    let beforeLeft = initialLeft;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.keyboard.press('ArrowRight');
      try {
        await page.waitForFunction((before) => document.querySelector('[data-corner="0"]')?.style.left !== before, beforeLeft, { timeout: 1000 });
        break;
      } catch {
        beforeLeft = await corner.evaluate((el) => el.style.left);
      }
    }
    assert.notEqual(await corner.evaluate((el) => el.style.left), initialLeft);
    await dialog.getByRole('button', { name: '보정 저장' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('보정을 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.').waitFor();

    await page.reload();
    await page.getByRole('heading', { name: 'archive' }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const preservedPanel = dialog.locator('[data-preserved-panel]');
    await preservedPanel.waitFor();
    const preservedText = await dialog.locator('[data-preserved-text]').textContent();
    assert.match(preservedText, /크롭 전에 보관할 첫 교정본 문구/);
    assert.match(preservedText, /두 번째 크롭에서 교체할 교정본 문구/);
    await dialog.locator('[data-restore-preserved]').click();
    await dialog.getByText('보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    const restored = await dialog.getByLabel('현재 페이지 텍스트').inputValue();
    assert.match(restored, /크롭 전에 보관할 첫 교정본 문구/);
    assert.match(restored, /두 번째 크롭에서 교체할 교정본 문구/);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });
});
