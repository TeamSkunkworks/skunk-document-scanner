import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { extractText, getDocumentProxy } from 'unpdf';
import { build, preview } from 'vite';
import { describeExportFormats, formatPageRanges, summarizeExportOcr } from '../src/actions.js';

function makePage(id, text) {
  return {
    id,
    ocr: text === undefined ? undefined : { text, lines: [] },
  };
}

test('summarizeExportOcr and formatPageRanges track recognized positions and contiguous ranges', () => {
  const pages = [
    makePage('p1', ''),
    makePage('p2', ' \t둘째 장'),
    makePage('p3', ' \t\r\n\t '),
    makePage('p4', '넷째 장'),
    makePage('p5', '다섯째 장'),
    makePage('p6', '여섯째 장'),
    makePage('p7', undefined),
    makePage('p8', '여덟째 장'),
  ];

  const summary = summarizeExportOcr(pages);
  assert.deepEqual(summary, {
    total: 8,
    recognized: 5,
    pageNumbers: [2, 4, 5, 6, 8],
  });
  assert.equal(formatPageRanges(summary.pageNumbers), '2, 4~6, 8페이지');
  assert.equal(formatPageRanges([]), '');
  assert.equal(formatPageRanges([2, 8]), '2, 8페이지');
});

test('describeExportFormats distinguishes total vs recognized pages across none, single, full, and partial OCR', () => {
  const none = describeExportFormats({
    title: '문서',
    pages: [makePage('p1', ''), makePage('p2', '')],
  });
  assert.equal(none.recognized, 0);
  assert.equal(none.pdfA4, '모든 페이지를 A4 세로 크기로');
  assert.equal(none.pdfOriginal, '페이지마다 이미지 크기 사용');
  assert.equal(none.txt, '먼저 문자 인식을 실행해 주세요');

  const singleFull = describeExportFormats({
    title: '단일',
    pages: [makePage('p1', '본문')],
  });
  assert.equal(singleFull.pdfA4, '모든 페이지를 A4 세로 크기로 · 텍스트 검색 가능');
  assert.equal(singleFull.pdfOriginal, '페이지마다 이미지 크기 사용 · 텍스트 검색 가능');
  assert.equal(singleFull.txt, '문자 인식 결과 1장');

  const multiFull = describeExportFormats({
    title: '전체',
    pages: [makePage('p1', '첫째'), makePage('p2', '둘째'), makePage('p3', '셋째')],
  });
  assert.equal(multiFull.pdfA4, '모든 페이지를 A4 세로 크기로 · 전체 3장 텍스트 검색 가능');
  assert.equal(multiFull.pdfOriginal, '페이지마다 이미지 크기 사용 · 전체 3장 텍스트 검색 가능');
  assert.equal(multiFull.txt, '전체 3장 (페이지 번호 포함)');

  const partial = describeExportFormats({
    title: '일부',
    pages: [
      makePage('p1', ''),
      makePage('p2', '둘째 내용'),
      makePage('p3', ''),
      makePage('p4', ''),
      makePage('p5', ''),
      makePage('p6', ''),
      makePage('p7', ''),
      makePage('p8', '여덟째 내용'),
    ],
  });
  assert.equal(partial.total, 8);
  assert.equal(partial.recognized, 2);
  assert.equal(partial.pdfA4, '모든 페이지를 A4 세로 크기로 · 8장 중 2장 텍스트 검색 가능 (2, 8페이지)');
  assert.equal(partial.pdfOriginal, '페이지마다 이미지 크기 사용 · 8장 중 2장 텍스트 검색 가능 (2, 8페이지)');
  assert.equal(partial.txt, '8장 중 2장 (2, 8페이지)');

  const reordered = describeExportFormats({
    title: '일부',
    pages: [
      makePage('p8', '여덟째 내용'),
      makePage('p1', ''),
      makePage('p2', '둘째 내용'),
      makePage('p3', ''),
    ],
  });
  assert.equal(reordered.pdfA4, '모든 페이지를 A4 세로 크기로 · 4장 중 2장 텍스트 검색 가능 (1, 3페이지)');
  assert.equal(reordered.txt, '4장 중 2장 (1, 3페이지)');
});

test('formatTxtExport preserves first-line indentation and numbered page boundaries while omitting whitespace-only pages', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'partial-txt-'));
  try {
    await build({
      build: { outDir: tmpDir, emptyOutDir: true },
      logLevel: 'silent',
    });
    const assetsDir = path.join(tmpDir, 'assets');
    const outputFile = readdirSync(assetsDir).find((name) => /^output-.*\.js$/.test(name));
    assert.ok(outputFile, 'Expected built output-*.js in temp build assets');
    const mod = await import(pathToFileURL(path.join(assetsDir, outputFile)).href);
    const exportDocument = mod.exportDocument ?? Object.values(mod).find((fn) => typeof fn === 'function' && fn.length === 2);
    assert.ok(exportDocument, 'Expected exportDocument export');

    const single = await exportDocument({ title: '단일', pages: [makePage('p1', ' \t\r\n\n \t한 장 본문 \t\n')] }, 'txt');
    assert.equal(await single.blob.text(), ' \t한 장 본문');

    const multiSingleRecognized = await exportDocument({
      title: '일부',
      pages: [
        makePage('p1', ''),
        makePage('p2', '둘째 장만 인식됨'),
        makePage('p3', ''),
      ],
    }, 'txt');
    assert.equal(await multiSingleRecognized.blob.text(), '[2페이지]\n둘째 장만 인식됨');

    const multiPartial = await exportDocument({
      title: '부분',
      pages: [
        makePage('p1', ''),
        makePage('p2', '\t둘째 장 첫 줄\n\n둘째 장 둘째 단락\n'),
        makePage('p3', ' \t\r\n\t '),
        makePage('p4', ''),
        makePage('p5', ''),
        makePage('p6', ''),
        makePage('p7', ''),
        makePage('p8', '  여덟째 장 내용'),
      ],
    }, 'txt');
    assert.equal(
      await multiPartial.blob.text(),
      '[2페이지]\n\t둘째 장 첫 줄\n\n둘째 장 둘째 단락\n\n[8페이지]\n  여덟째 장 내용',
    );

    await assert.rejects(
      exportDocument({ title: '빈 문서', pages: [makePage('p1', ' \t\n\t ')] }, 'txt'),
      /내보낼 텍스트가 없습니다/,
    );
    await assert.rejects(
      exportDocument({ title: '빈 문서', pages: [makePage('p1', ''), makePage('p2', ' \t\r\n ')] }, 'txt'),
      /내보낼 텍스트가 없습니다/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

async function createBlankImages(browser) {
  const page = await browser.newPage();
  try {
    const dataUrls = await page.evaluate(() => {
      return ['PAGE ONE', 'PAGE TWO', 'PAGE THREE'].map((label) => {
        const canvas = document.createElement('canvas');
        canvas.width = 400;
        canvas.height = 560;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 400, 560);
        ctx.fillStyle = '#111111';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(label, 40, 120);
        return canvas.toDataURL('image/jpeg', 0.9);
      });
    });
    return dataUrls.map((url, index) => ({
      name: `page-${index + 1}.jpg`,
      mimeType: 'image/jpeg',
      buffer: Buffer.from(url.split(',')[1], 'base64'),
    }));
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

test('partial OCR export dialog and PDF/TXT outputs stay consistent across empty middle pages and reordering', async () => {
  const browser = await chromium.launch({ headless: true });
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    const fixtures = await createBlankImages(browser);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'networkidle' });

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
    await scanDialog.getByText('완료 · 3장').waitFor();
    await scanDialog.getByRole('button', { name: '완료 · 3장' }).click();
    await page.getByRole('button', { name: /^3페이지/ }).waitFor();

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const ocrDialog = page.locator('dialog[open]');
    await ocrDialog.getByLabel('현재 페이지 텍스트').fill('두 번째 페이지 본문');
    await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
    await ocrDialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await ocrDialog.getByRole('button', { name: '닫기' }).click();
    await ocrDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog[open]');
    await exportDialog.getByText('모든 페이지를 A4 세로 크기로 · 3장 중 1장 텍스트 검색 가능 (2페이지)').waitFor();
    await exportDialog.getByText('페이지마다 이미지 크기 사용 · 3장 중 1장 텍스트 검색 가능 (2페이지)').waitFor();
    await exportDialog.getByText('3장 중 1장 (2페이지)').waitFor();

    const txtBefore = await downloadExport(page, exportDialog, /텍스트 파일/);
    assert.equal(txtBefore.toString('utf8'), '[2페이지]\n두 번째 페이지 본문');

    const pdfBefore = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    const extractedBefore = await extractText(await getDocumentProxy(new Uint8Array(pdfBefore)), { mergePages: false });
    assert.equal(extractedBefore.text[0].trim(), '');
    assert.match(extractedBefore.text[1], /두 번째 페이지 본문/);
    assert.equal(extractedBefore.text[2].trim(), '');

    await exportDialog.getByRole('button', { name: '닫기' }).click();
    await exportDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '페이지를 앞으로 이동' }).click();
    await page.getByText('페이지 순서를 바꿨어요.', { exact: true }).waitFor();

    await page.getByRole('button', { name: '내보내기' }).click();
    await exportDialog.getByText('모든 페이지를 A4 세로 크기로 · 3장 중 1장 텍스트 검색 가능 (1페이지)').waitFor();
    await exportDialog.getByText('3장 중 1장 (1페이지)').waitFor();

    const txtAfter = await downloadExport(page, exportDialog, /텍스트 파일/);
    assert.equal(txtAfter.toString('utf8'), '[1페이지]\n두 번째 페이지 본문');

    const pdfAfter = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    const extractedAfter = await extractText(await getDocumentProxy(new Uint8Array(pdfAfter)), { mergePages: false });
    assert.match(extractedAfter.text[0], /두 번째 페이지 본문/);
    assert.equal(extractedAfter.text[1].trim(), '');
    assert.equal(extractedAfter.text[2].trim(), '');

    await exportDialog.locator('.export-ready').waitFor({ state: 'visible' });
    await exportDialog.getByLabel('직접 선택').check();
    await exportDialog.locator('.export-ready').waitFor({ state: 'hidden' });

    const rangeInput = exportDialog.getByLabel('내보낼 페이지 번호 또는 범위');
    await rangeInput.fill('3, 1');
    await exportDialog.getByLabel('2페이지', { exact: true }).check();
    assert.equal(await rangeInput.inputValue(), '3, 1, 2');

    await exportDialog.getByLabel('1페이지', { exact: true }).uncheck();
    assert.equal(await rangeInput.inputValue(), '3, 2');

    await context.close();
  } finally {
    server.httpServer.close();
    await browser.close();
  }
});
