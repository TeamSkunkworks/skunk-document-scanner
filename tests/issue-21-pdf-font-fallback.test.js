import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { extractText, getDocumentProxy } from 'unpdf';
import { preview } from 'vite';
import { formatPdfFontWarning } from '../src/actions.js';

test('formatPdfFontWarning formats clear Korean guidance with searchable scope and TXT alternative', () => {
  assert.equal(formatPdfFontWarning({ unsupportedChars: [], unsupportedPages: [], hasSearchableText: true }, 1), '');

  const singleWarning = formatPdfFontWarning({
    unsupportedChars: ['漢', '😀', '𠮷'],
    unsupportedPages: [1],
    hasSearchableText: true,
  }, 1);
  assert.match(singleWarning, /「漢」, 「😀」, 「𠮷」/);
  assert.match(singleWarning, /지원되는 한글·영문·기본 기호만 PDF에서 검색할 수 있어요/);
  assert.match(singleWarning, /텍스트 파일\(TXT\)/);
  assert.doesNotMatch(singleWarning, /1페이지/);

  const multiWarning = formatPdfFontWarning({
    unsupportedChars: ['漢', 'あ', '😀', '𠮷', '🐱', '🚀'],
    unsupportedPages: [2, 3],
    hasSearchableText: false,
  }, 4);
  assert.match(multiWarning, /등 6종/);
  assert.match(multiWarning, /\(2~3페이지\)/);
  assert.match(multiWarning, /PDF 검색 레이어에 넣을 수 있는 지원 문자가 없어요/);
  assert.match(multiWarning, /텍스트 파일\(TXT\)/);
});

async function createSampleImage(browser) {
  const page = await browser.newPage();
  try {
    const dataUrl = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 400;
      canvas.height = 560;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 400, 560);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText('MIXED FONT TEST', 40, 120);
      return canvas.toDataURL('image/jpeg', 0.9);
    });
    return {
      name: 'sample.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(dataUrl.split(',')[1], 'base64'),
    };
  } finally {
    await page.close();
  }
}

async function downloadExport(page, dialog, matcher) {
  await dialog.getByRole('button', { name: matcher }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.locator('.export-ready a[download]').click();
  const download = await downloadPromise;
  return await readFile(await download.path());
}

test('PDF export preserves Korean, English, and Symbol fallback, warns on unsupported characters, and does not treat spaces between them as searchable text', async () => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    const fixture = await createSampleImage(browser);
    const context = await browser.newContext({ acceptDownloads: true });
    await context.addInitScript(() => {
      window.shareResults = [];
      window.sharedFiles = [];
      Object.defineProperty(navigator, 'canShare', { value: () => true });
      Object.defineProperty(navigator, 'share', {
        value: async ({ files }) => {
          window.sharedFiles.push(files[0]);
          const result = window.shareResults.shift();
          if (result) throw new DOMException(result, result);
        },
      });
    });
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'networkidle' });

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles([fixture]);
    await scanDialog.getByText('완료 · 1장').waitFor();
    await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).waitFor();

    const mixedText = '한글 English α+β=∞ 漢 あ 😀 𠮷 끝';
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const ocrDialog = page.locator('dialog[open]');
    await ocrDialog.getByLabel('현재 페이지 텍스트').fill(mixedText);
    await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
    await ocrDialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await ocrDialog.getByRole('button', { name: '닫기' }).click();
    await ocrDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog[open]');

    const pdfBytes = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    const statusText = await exportDialog.locator('.inline-message').textContent();
    assert.match(statusText, /「漢」/);
    assert.match(statusText, /「あ」/);
    assert.match(statusText, /「😀」/);
    assert.match(statusText, /「𠮷」/);
    assert.match(statusText, /지원되는 한글·영문·기본 기호만 PDF에서 검색할 수 있어요/);
    assert.match(statusText, /텍스트 파일\(TXT\)/);

    const shareButton = exportDialog.getByRole('button', { name: '공유', exact: true });
    const shareStatus = exportDialog.locator('.share-status');
    assert.equal(await shareStatus.evaluate((el) => el.getBoundingClientRect().width <= 1 && el.getBoundingClientRect().height <= 1), true);
    const downloadLink = exportDialog.locator('.export-ready a[download]');
    const href = await downloadLink.getAttribute('href');
    const filename = await downloadLink.getAttribute('download');
    await page.evaluate(() => { window.shareResults = ['NotAllowedError', 'AbortError', 'NotAllowedError', null]; });
    await shareButton.click();
    await shareStatus.getByText('공유할 수 없어요. 파일 저장을 사용해 주세요.', { exact: true }).waitFor();
    assert.equal(await shareStatus.isVisible(), true);
    assert.equal(await exportDialog.locator('.inline-message').textContent(), statusText);
    await shareButton.click();
    await page.waitForFunction(() => window.sharedFiles.length === 2 && !document.querySelector('[data-share]').disabled && !document.querySelector('.share-status').textContent);
    assert.equal(await shareStatus.evaluate((el) => el.getBoundingClientRect().width <= 1 && el.getBoundingClientRect().height <= 1), true);
    assert.equal(await exportDialog.locator('.inline-message').textContent(), statusText);
    await shareButton.click();
    await shareStatus.getByText('공유할 수 없어요. 파일 저장을 사용해 주세요.', { exact: true }).waitFor();
    await shareButton.click();
    await page.waitForFunction(() => window.sharedFiles.length === 4 && !document.querySelector('[data-share]').disabled && !document.querySelector('.share-status').textContent);
    assert.equal(await shareStatus.evaluate((el) => el.getBoundingClientRect().width <= 1 && el.getBoundingClientRect().height <= 1), true);
    assert.equal(await exportDialog.locator('.inline-message').textContent(), statusText);
    assert.equal(await downloadLink.getAttribute('href'), href);
    assert.equal(await downloadLink.getAttribute('download'), filename);
    assert.equal(await downloadLink.isVisible(), true);
    assert.equal(await page.evaluate(() => window.sharedFiles.every((file) => file === window.sharedFiles[0])), true);

    const extracted = await extractText(await getDocumentProxy(new Uint8Array(pdfBytes)), { mergePages: false });
    const pageText = extracted.text[0];
    assert.match(pageText, /한글/);
    assert.match(pageText, /English/);
    assert.match(pageText, /α\+β=∞/);
    assert.match(pageText, /끝/);
    assert.ok(!pageText.includes('\u0000'), 'PDF search layer must not emit .notdef null characters');

    const txtBytes = await downloadExport(page, exportDialog, /텍스트 파일/);
    assert.equal(txtBytes.toString('utf8'), mixedText);

    await exportDialog.getByRole('button', { name: '닫기' }).click();
    await exportDialog.waitFor({ state: 'hidden' });

    const unsupportedOnly = '漢 あ';
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const unsupportedOcr = page.locator('dialog[open]');
    await unsupportedOcr.getByLabel('현재 페이지 텍스트').fill(unsupportedOnly);
    await unsupportedOcr.getByRole('button', { name: '텍스트 저장' }).click();
    await unsupportedOcr.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await unsupportedOcr.getByRole('button', { name: '닫기' }).click();
    await unsupportedOcr.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const unsupportedDialog = page.locator('dialog[open]');
    const spaceOnlyPdf = await downloadExport(page, unsupportedDialog, /PDF 문서 · A4 맞춤/);
    const spaceOnlyStatus = await unsupportedDialog.locator('.inline-message').textContent();
    assert.match(spaceOnlyStatus, /「漢」/);
    assert.match(spaceOnlyStatus, /「あ」/);
    assert.doesNotMatch(spaceOnlyStatus, /「\s」/);
    assert.match(spaceOnlyStatus, /PDF 검색 레이어에 넣을 수 있는 지원 문자가 없어요/);
    assert.doesNotMatch(spaceOnlyStatus, /지원되는 한글·영문·기본 기호만 PDF에서 검색할 수 있어요/);
    const spaceExtracted = await extractText(await getDocumentProxy(new Uint8Array(spaceOnlyPdf)), { mergePages: false });
    const spacePageText = spaceExtracted.text[0] ?? '';
    assert.equal(spacePageText.replace(/\s/g, ''), '');
    assert.ok(!spacePageText.includes('\u0000'), 'space between unsupported characters must not become a searchable PDF run');
    const spaceTxt = await downloadExport(page, unsupportedDialog, /텍스트 파일/);
    assert.equal(spaceTxt.toString('utf8'), unsupportedOnly);

    await context.close();
  } finally {
    server.httpServer.close();
    await browser.close();
  }
});
