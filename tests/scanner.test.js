import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { extractImages, extractText, extractTextItems, getDocumentProxy } from 'unpdf';
import { normalizePageOrder, pageOrderLabel } from '../src/page-order.js';
import { loadBookOrder, saveBookOrder } from '../src/scanner.js';
import { build, preview } from './test-vite.js';

async function videoFixture(path) {
  const width = 320;
  const height = 240;
  function frame(kind) {
    const pixels = Buffer.alloc(width * height * 1.5, 128);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const paper = kind !== 'blank' && y >= 24 && y < 214 && x > 55 - y * 0.08 && x < 267 + y * 0.05;
        const line = kind === 'next' ? x > 76 && x < 243 && y > 52 && y < 189 && y % 17 < 7 :
          x > 74 && x < 238 - (y % 7) * 7 && y > 57 && y < 185 && y % 20 < 4;
        pixels[y * width + x] = paper ? (line ? 36 : 231) : 42;
      }
    }
    return Buffer.concat([Buffer.from('FRAME\n'), pixels]);
  }
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  const first = frame('first');
  const frames = [...Array(30).fill(first), ...Array(12).fill(frame('blank')),
    ...Array(20).fill(first), ...Array(20).fill(frame('next'))];
  await writeFile(path, Buffer.concat([header, ...frames]));
}

async function photoFixtures(browser) {
  const page = await browser.newPage();
  const font = await readFile(new URL('../node_modules/@expo-google-fonts/gowun-dodum/400Regular/GowunDodum_400Regular.ttf', import.meta.url), 'base64');
  try {
    const images = await page.evaluate(async (bytes) => {
      const font = new FontFace('FixtureKorean', `url(data:font/ttf;base64,${bytes})`);
      document.fonts.add(await font.load());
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
      ctx.font = 'bold 79px Arial';
      ctx.fillText('ARCHIVE COPY', 270, 310);
      ctx.font = '76px FixtureKorean';
      ctx.fillText('서울 도서관', 270, 465);
      ctx.font = '53px Arial';
      ctx.fillText('DOCUMENT SCAN 2746', 270, 605);
      ctx.fillStyle = '#5f9b68';
      ctx.fillRect(270, 666, 330, 14);
      const documentPhoto = sheet.toDataURL('image/png').split(',')[1];
      sheet.width = 1040;
      sheet.height = 690;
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
      for (const [i, x] of [113, 582].entries()) {
        ctx.fillStyle = i ? '#973443' : '#226a54';
        ctx.fillRect(x, 75, 302, 16);
        ctx.fillStyle = '#1c2720';
        ctx.font = 'bold 42px Arial';
        ctx.fillText(i ? 'RIGHT PAGE' : 'LEFT PAGE', x, 163);
        ctx.font = '22px Arial';
        for (let row = 0; row < 11; row++) ctx.fillText('Reading journal notes', x, 210 + row * 32);
      }
      return [documentPhoto, sheet.toDataURL('image/png').split(',')[1]];
    }, font);
    return images.map((buffer, i) => ({ buffer: Buffer.from(buffer, 'base64'), mimeType: 'image/png', name: i ? 'book.png' : 'archive.png' }));
  } finally { await page.close(); }
}

async function seedLegacyLibrary(page, photo) {
  await page.evaluate(async (bytes) => {
    const image = await (await fetch(`data:image/png;base64,${bytes}`)).blob();
    const request = indexedDB.open('skunk-scan', 1);
    await new Promise((resolve, reject) => {
      request.onupgradeneeded = () => {
        const db = request.result;
        const documents = db.createObjectStore('documents', { keyPath: 'id' });
        db.createObjectStore('sources', { keyPath: 'id' });
        const page = { sourceId: 'original', side: 0, width: 1280, height: 960, image };
        documents.put({ id: 'legacy', title: '이전 스캔', createdAt: 1, updatedAt: 1, pages: [
          { ...page, id: 'first', ocr: null },
          { ...page, id: 'second', ocr: { text: '두 번째 페이지에서만 검색', lines: [] } },
        ] });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
  }, photo.buffer.toString('base64'));
}

async function download(page, dialog, format) {
  await dialog.getByRole('button', { name: format }).click();
  const link = dialog.getByRole('link', { name: '파일 저장' });
  try {
    await link.waitFor({ timeout: 5000 });
  } catch (error) {
    const status = await dialog.locator('.inline-message').textContent();
    throw new Error(`${format}: ${status}`, { cause: error });
  }
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  return { name: file.suggestedFilename(), bytes: await downloadBytes(file) };
}

async function screenshot(page, name) {
  if (!process.env.CAPTURE_SCREENSHOTS) return;
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: `test-results/${name}.png`, animations: 'disabled' });
}

async function startApp(t, camera = false, host = '127.0.0.1') {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-test-'));
  const outDir = join(work, 'site');
  const feed = camera ? join(work, 'document.y4m') : null;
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
  await Promise.all([build({ logLevel: 'error', build: { outDir, emptyOutDir: true } }), feed && videoFixture(feed)]);
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0, allowedHosts: [host] } });
  const origin = `http://${host}:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: [
      ...(feed ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${feed}`] : []),
      ...(host === '127.0.0.1' ? [] : [`--host-resolver-rules=MAP ${host} 127.0.0.1`, '--no-proxy-server']),
    ],
  });
  return { browser, origin };
}

test('insecure HTTP camera fallback saves photos and keeps multi-file import', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t, false, 'scanner.test');
  const page = await browser.newPage();
  await page.goto(origin);
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await page.getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  assert.equal(await dialog.getByLabel('자동 촬영').count(), 0);
  const photo = {
    name: 'capture.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  let chooserCount = 0;
  page.on('filechooser', () => { chooserCount += 1; });
  await dialog.getByRole('button', { name: '사진 촬영' }).click();
  const trust = page.getByRole('dialog', { name: '배포 확인' });
  await trust.getByRole('button', { name: '계속 선택' }).waitFor();
  assert.match(await trust.locator('.action-body p').textContent(), /배포 신뢰/);
  assert.equal(chooserCount, 0);
  await trust.getByRole('button', { name: '닫기' }).click();
  await trust.waitFor({ state: 'detached' });
  assert.equal(chooserCount, 0);
  assert.equal(await dialog.count(), 1);

  await dialog.getByRole('button', { name: '사진 촬영' }).click();
  await trust.getByRole('button', { name: '계속 선택' }).waitFor();
  assert.equal(chooserCount, 0);
  const [capture] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    trust.getByRole('button', { name: '계속 선택' }).click(),
  ]);
  assert.equal(await capture.element().getAttribute('capture'), 'environment');
  assert.equal(capture.isMultiple(), false);
  await capture.setFiles(photo);
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  const [picker] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    dialog.getByRole('button', { name: '사진 선택' }).click(),
  ]);
  assert.equal(chooserCount, 2);
  assert.equal(await picker.element().getAttribute('capture'), null);
  await picker.setFiles([{ ...photo, name: 'first.png' }, { ...photo, name: 'second.png' }]);
  await dialog.getByRole('button', { name: '완료 · 3장' }).click();
  await page.getByRole('heading', { name: 'capture' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 3);
});

test('browser Back dismisses the HTTP trust warning before leaving the document scanner', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t, false, 'scanner.test');
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`${origin}/scan.svg`);
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await seedLegacyLibrary(page, {
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  });
  await page.goto(origin);
  const card = page.getByRole('button', { name: /이전 스캔/ });
  await card.click();
  await page.getByRole('heading', { name: '이전 스캔' }).waitFor();
  const documentUrl = page.url();
  await page.getByRole('navigation', { name: '작업 공간' }).getByRole('button', { name: '사진·PDF 가져오기' }).click();

  const scanner = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  const trust = page.getByRole('dialog', { name: '배포 확인' });
  let chooserCount = 0;
  page.on('filechooser', () => { chooserCount += 1; });
  await trust.waitFor();
  await page.goBack();
  await trust.waitFor({ state: 'detached' });
  const pick = scanner.getByRole('button', { name: '사진 또는 PDF를 선택하거나 여기에 놓기' });
  await pick.waitFor();
  assert.equal(page.url(), documentUrl);

  await pick.click();
  await trust.waitFor();
  assert.equal(chooserCount, 0);
  await page.goBack();
  await trust.waitFor({ state: 'detached' });
  await pick.waitFor();
  await page.goBack();
  await scanner.waitFor({ state: 'detached' });
  await card.waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(chooserCount, 0);
});

test('insecure HTTP import warns before a drop and ignores files until accepted', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, false, 'scanner.test');
  const page = await browser.newPage();
  await page.goto(origin);
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  const trust = page.getByRole('dialog', { name: '배포 확인' });
  await trust.getByRole('button', { name: '계속 선택' }).waitFor();
  assert.match(await trust.locator('.action-body p').textContent(), /배포 신뢰/);
  assert.equal(await dialog.locator('[data-done]').textContent(), '닫기');

  await trust.getByRole('button', { name: '닫기' }).click();
  await trust.waitFor({ state: 'detached' });

  async function dropPhoto() {
    return page.evaluate((bytes) => {
      const el = document.querySelector('.drop-zone');
      const raw = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0));
      const file = new File([raw], 'dropped.png', { type: 'image/png' });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      const dragOver = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer });
      el.dispatchEvent(dragOver);
      const dropEvent = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
      el.dispatchEvent(dropEvent);
      return {
        over: el.classList.contains('over'),
        done: document.querySelector('[data-done]')?.textContent ?? '',
        status: document.querySelector('.scan-status')?.textContent ?? '',
        busy: document.querySelector('dialog.scanner-dialog')?.getAttribute('data-busy'),
      };
    }, photo.toString('base64'));
  }

  const rejected = await dropPhoto();
  assert.equal(rejected.over, false);
  assert.equal(rejected.done, '닫기');
  assert.equal(rejected.busy, null);
  assert.equal(rejected.status, '펼친 책을 가져올 때는 책 모드를 선택하세요.');
  await trust.getByRole('button', { name: '계속 선택' }).waitFor();
  assert.equal(await dialog.locator('[data-done]').textContent(), '닫기');

  await trust.getByRole('button', { name: '계속 선택' }).click();
  await trust.waitFor({ state: 'detached' });
  await dropPhoto();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.locator('.page-row').first().waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
});

test('generic image imports and cross-tab document conflicts', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [first, stale] = await Promise.all([context.newPage(), context.newPage()]);
  await first.bringToFront();
  await first.goto(origin);
  await first.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const firstDialog = first.getByRole('dialog');
  const photo = {
    name: 'shared.png',
    mimeType: 'application/octet-stream',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await firstDialog.locator('input[type=file]').setInputFiles(photo);
  await firstDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await first.getByRole('heading', { name: 'shared' }).waitFor();
  await stale.goto(first.url());
  await stale.getByRole('heading', { name: 'shared' }).waitFor();
  await first.bringToFront();
  const staleDialog = stale.getByRole('dialog');

  await first.getByRole('button', { name: '문자 인식', exact: true }).click();
  await firstDialog.getByLabel('현재 페이지 텍스트').fill('먼저 저장한 텍스트');
  await firstDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await firstDialog.getByText('텍스트를 저장했어요.').waitFor();
  await firstDialog.getByRole('button', { name: '닫기' }).click();
  await first.getByText('텍스트 있음', { exact: true }).waitFor();
  await stale.getByText('텍스트 있음', { exact: true }).waitFor();
  await first.getByRole('button', { name: '사진 추가' }).click();
  await firstDialog.locator('input[type=file]').setInputFiles({ ...photo, name: 'shared-2.png' });
  await firstDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await first.getByRole('button', { name: /^2페이지/ }).waitFor();
  await stale.getByRole('button', { name: /^2페이지/ }).waitFor();

  await stale.bringToFront();
  await stale.getByRole('button', { name: '문자 인식', exact: true }).click();
  const draft = staleDialog.getByLabel('현재 페이지 텍스트');
  await draft.fill('다른 탭에서 수정 중인 텍스트');
  await first.bringToFront();
  await first.getByRole('button', { name: '문서 이름 변경' }).click();
  await firstDialog.getByLabel('문서 이름').fill('먼저 바꾼 이름');
  await firstDialog.getByRole('button', { name: '이름 저장' }).click();
  await first.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  assert.equal(await stale.getByRole('heading', { name: 'shared' }).count(), 1);
  assert.equal(await draft.inputValue(), '다른 탭에서 수정 중인 텍스트');

  await stale.bringToFront();
  await staleDialog.getByRole('button', { name: '텍스트 저장' }).click();
  await staleDialog.locator('[data-conflict-panel]').getByText(/문서가 변경됐어요/).waitFor();
  assert.equal(await draft.inputValue(), '다른 탭에서 수정 중인 텍스트');
  await staleDialog.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await staleDialog.getByText('텍스트를 저장했어요.').waitFor();
  await staleDialog.getByRole('button', { name: '닫기' }).click();
  await stale.getByRole('heading', { name: '먼저 바꾼 이름' }).waitFor();
  await stale.getByText('텍스트 있음', { exact: true }).waitFor();

  await first.bringToFront();
  await first.reload();
  await first.getByRole('button', { name: /^2페이지/ }).waitFor();
  await first.getByRole('button', { name: '문자 인식', exact: true }).click();
  assert.equal(await firstDialog.getByLabel('현재 페이지 텍스트').inputValue(), '다른 탭에서 수정 중인 텍스트');
  await firstDialog.getByRole('button', { name: '닫기' }).click();

  const deletedDocUrl = first.url();
  await stale.bringToFront();
  await stale.getByRole('button', { name: '문서 이름 변경' }).click();
  await staleDialog.getByLabel('문서 이름').fill('보관할 이름');
  await first.bringToFront();
  await first.getByRole('button', { name: '문서 삭제' }).click();
  await firstDialog.getByRole('button', { name: '삭제', exact: true }).click();
  await first.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await stale.bringToFront();
  await staleDialog.getByRole('button', { name: '이름 저장' }).click();
  await staleDialog.locator('[data-conflict-panel]').getByText(/문서가 삭제됐어요/).waitFor();
  assert.equal(await staleDialog.getByRole('button', { name: '최신 버전에 다시 적용' }).count(), 0);
  await staleDialog.getByRole('button', { name: '새 문서로 따로 보관' }).click();
  await stale.getByRole('heading', { name: '보관할 이름' }).waitFor();
  await stale.getByText('수정 내용을 새 문서로 따로 보관했어요.').waitFor();
  await first.getByRole('button', { name: /보관할 이름/ }).waitFor();

  await first.goto(deletedDocUrl);
  await first.getByText('요청한 문서를 찾을 수 없어요.').waitFor();
  await stale.reload();
  await stale.getByRole('heading', { name: '보관할 이름' }).waitFor();
  assert.equal(await stale.getByRole('heading', { name: '먼저 바꾼 이름' }).count(), 0);
});

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

test('installed build: offline image and book scans, bilingual OCR, searchable exports and camera capture', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const [documentPhoto, bookPhoto] = await photoFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error') t.diagnostic(entry.text()); });
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) {
      externalRequests.push(url);
    }
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await screenshot(page, 'scanner-home');

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(documentPhoto);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'archive' }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.locator('[data-prepare-ocr]').click();
  await page.getByText('한국어 + 영어 인식 모델을 오프라인으로 사용할 수 있어요.', { exact: true }).waitFor({ timeout: 15_000 });
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '내보내기' }).click();
  await dialog.locator('[data-prepare-pdf]').click();
  await dialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.' }).waitFor({ timeout: 15_000 });
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: 'archive' }).waitFor();
  const previewImage = page.locator('.page-preview img');
  const cropWidth = Number(await previewImage.getAttribute('width'));
  const cropHeight = Number(await previewImage.getAttribute('height'));
  assert.ok(cropWidth > 900 && cropWidth < 1100 && cropHeight > 690 && cropHeight < 860, `cropped JPEG size: ${cropWidth}×${cropHeight}`);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.getByLabel('색상').selectOption('gray');
  await dialog.locator('.result-stage canvas').waitFor();
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  const colorDelta = await previewImage.evaluate(async (img) => {
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 72;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, 72, 72);
    const pixels = ctx.getImageData(0, 0, 72, 72).data;
    let delta = 0;
    for (let i = 0; i < pixels.length; i += 4) delta = Math.max(delta, Math.abs(pixels[i] - pixels[i + 1]), Math.abs(pixels[i] - pixels[i + 2]));
    return delta;
  });
  assert.ok(colorDelta <= 2, `gray filter left a color delta of ${colorDelta}`);

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
  const recognized = await dialog.getByLabel('현재 페이지 텍스트').inputValue();
  assert.match(recognized, /ARCHIVE COPY/i);
  assert.match(recognized.replace(/\s/g, ''), /서울도서관/);
  const ocrText = dialog.getByLabel('현재 페이지 텍스트');
  const draft = `${recognized}\n교정 중인 문장`;
  await ocrText.fill(draft);
  await dialog.getByRole('button', { name: '닫기' }).click();
  assert.equal(await ocrText.inputValue(), draft);
  await page.keyboard.press('Escape');
  assert.equal(await ocrText.inputValue(), draft);
  await dialog.getByRole('button', { name: '수정 취소' }).click();
  assert.equal(await ocrText.inputValue(), recognized);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '사진 추가' }).click();
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(bookPhoto);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('button', { name: /^3페이지/ }).waitFor();
  const bookWidth = Number(await previewImage.getAttribute('width'));
  assert.ok(bookWidth > 365 && bookWidth < 520, `book crop width: ${bookWidth}`);
  await screenshot(page, 'scanner-book');

  await page.getByRole('button', { name: /^3페이지/ }).click();
  const rightBookWidth = Number(await previewImage.getAttribute('width'));
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.setViewportSize({ width: 375, height: 600 });
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await page.waitForFunction((fraction) => {
    const split = document.querySelector('[aria-label="책등 위치"]');
    return split && Math.abs(split.valueAsNumber / 100 - fraction) < 0.002;
  }, bookWidth / (bookWidth + rightBookWidth));
  await dialog.getByRole('button', { name: '가림 지우기' }).click();
  const editorSave = dialog.getByRole('button', { name: '보정 저장' });
  const beforeScroll = await editorSave.boundingBox();
  assert.ok(beforeScroll && beforeScroll.y + beforeScroll.height <= 600, 'save is visible before scrolling');
  const eraser = dialog.getByRole('slider', { name: '지우개 크기' });
  await eraser.scrollIntoViewIfNeeded();
  const afterScroll = await editorSave.boundingBox();
  const eraserBounds = await eraser.boundingBox();
  assert.ok(eraserBounds && afterScroll && eraserBounds.y + eraserBounds.height <= afterScroll.y, 'eraser is reachable above save');
  assert.equal(afterScroll.y, beforeScroll.y, 'save stays in place while the editor scrolls');
  await screenshot(page, 'scanner-book-editor');
  await editorSave.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.getByRole('button', { name: '내보내기' }).click();
  await screenshot(page, 'scanner-export');
  const [a4File, originalFile] = [
    await download(page, dialog, /PDF 문서 · A4 맞춤/),
    await download(page, dialog, /PDF 문서 · 원본 크기/),
  ];
  const fitted = await getDocumentProxy(new Uint8Array(a4File.bytes));
  const original = await getDocumentProxy(new Uint8Array(originalFile.bytes));
  t.after(() => Promise.all([fitted.loadingTask.destroy(), original.loadingTask.destroy()]));
  const extracted = await extractText(fitted, { mergePages: true });
  assert.equal(extracted.totalPages, 3);
  assert.match(extracted.text, /ARCHIVE COPY/i);
  assert.match(extracted.text.replace(/\s/g, ''), /서울도서관/);
  assert.equal(original.numPages, 3);
  const { items: [fittedText] } = await extractTextItems(fitted);
  const { items: [originalText] } = await extractTextItems(original);
  const near = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 0.02, `expected ${actual} to be near ${expected}`);
  for (let number = 1; number <= 3; number++) {
    const fittedPage = await fitted.getPage(number);
    const originalPage = await original.getPage(number);
    const [, , pageWidth, pageHeight] = fittedPage.view;
    assert.deepEqual(fittedPage.view, [0, 0, 595.28, 841.89]);
    const [image] = await extractImages(fitted, number);
    const { width, height, bounds } = image;
    assert.deepEqual(originalPage.view, [0, 0, width, height]);
    const scale = Math.min(pageWidth / width, pageHeight / height);
    near(bounds.width, width * scale);
    near(bounds.height, height * scale);
    near(bounds.x, (pageWidth - bounds.width) / 2);
    near(bounds.y, (pageHeight - bounds.height) / 2);
    if (number !== 1) continue;
    const phrase = /ARCHIVE COPY/i;
    const placed = fittedText.find(({ str }) => phrase.test(str));
    const unscaled = originalText.find(({ str }) => phrase.test(str));
    assert.ok(placed && unscaled, 'both exports contain the searchable OCR line');
    near(placed.x, bounds.x + unscaled.x * scale);
    near(placed.y, bounds.y + unscaled.y * scale);
    near(placed.fontSize, unscaled.fontSize * scale);
  }
  const jpg = await download(page, dialog, /JPG 이미지/);
  assert.deepEqual(Object.keys(unzipSync(jpg.bytes)), ['archive-001.jpg', 'archive-002.jpg', 'archive-003.jpg']);
  const txt = await download(page, dialog, /텍스트 파일/);
  assert.equal(txt.bytes.toString('utf8'), `[1페이지]\n${recognized}`);
  await dialog.getByRole('button', { name: '닫기' }).click();

  await page.reload();
  await page.getByRole('button', { name: /^3페이지/ }).waitFor();
  await page.locator('.back-link').click();
  await page.getByRole('searchbox').fill('도서관');
  await page.getByRole('button', { name: /archive/ }).waitFor();
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();

  const mobile = await browser.newContext({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });
  await mobile.grantPermissions(['camera'], { origin });
  const phone = await mobile.newPage();
  phone.setDefaultTimeout(7000);
  await phone.goto(`${origin}/scan.svg`);
  await seedLegacyLibrary(phone, documentPhoto);
  await phone.goto(`${origin}/#doc=legacy`);
  await phone.getByRole('heading', { name: '이전 스캔' }).waitFor();
  await phone.getByRole('button', { name: /^2페이지/ }).tap();
  await phone.getByRole('img', { name: '스캔 문서 2페이지' }).evaluate((image) => image.decode());
  await phone.locator('.back-link').tap();
  await phone.getByRole('heading', { name: '내 보관함' }).waitFor();
  await phone.getByRole('searchbox').fill('페이지에서만 검색');
  const legacyCard = phone.getByRole('button', { name: /이전 스캔/ });
  await legacyCard.locator('img').evaluate((image) => image.decode());
  assert.match(await legacyCard.textContent(), /2장/);
  await phone.goBack();
  await phone.getByRole('heading', { name: '이전 스캔' }).waitFor();
  await phone.goForward();
  await legacyCard.waitFor();
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth === window.innerWidth));
  await screenshot(phone, 'scanner-mobile');
  await phone.getByRole('navigation', { name: '빠른 스캔' }).getByRole('button', { name: '카메라 스캔' }).tap();
  dialog = phone.getByRole('dialog');
  await dialog.getByRole('button', { name: '카메라 켜기' }).tap();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await dialog.getByLabel('자동 촬영').check();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await dialog.getByText('페이지를 넘기면 다음 장을 촬영합니다.').waitFor();
  await dialog.getByText('종이 테두리가 보이도록 카메라를 움직여 주세요.').waitFor();
  await dialog.getByText('페이지를 넘기면 다음 장을 촬영합니다.').waitFor();
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  await dialog.getByRole('button', { name: '완료 · 2장' }).tap();
  await phone.getByRole('img', { name: '스캔 문서 2페이지' }).waitFor();
  assert.equal(await phone.locator('.page-row').count(), 2);
  await mobile.close();
});

test('manifest omits id and computes distinct synthetic subpath IDs', async () => {
  const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal('id' in manifest, false);

  // Synthetic URL calculation verifying how browsers derive distinct IDs from start_url per subpath.

  const computeManifestIds = (manifestUrl) => {
    const startUrl = new URL(manifest.start_url, manifestUrl).href;
    const scope = new URL(manifest.scope, manifestUrl).href;
    const id = manifest.id ? new URL(manifest.id, new URL(startUrl).origin).href : startUrl;
    return { startUrl, scope, id };
  };

  const beta = computeManifestIds('https://example.com/beta/manifest.webmanifest');
  const stable = computeManifestIds('https://example.com/stable/manifest.webmanifest');
  assert.equal(beta.startUrl, 'https://example.com/beta/');
  assert.equal(beta.scope, 'https://example.com/beta/');
  assert.equal(beta.id, 'https://example.com/beta/');
  assert.equal(stable.startUrl, 'https://example.com/stable/');
  assert.equal(stable.scope, 'https://example.com/stable/');
  assert.equal(stable.id, 'https://example.com/stable/');
  assert.notEqual(beta.id, stable.id);
});

test('installed build: zero external network requests during online scan, OCR and export', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const [documentPhoto] = await photoFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) {
      externalRequests.push(url);
    }
  });

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.onLine), true);

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(documentPhoto);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'archive' }).waitFor();

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor({ timeout: 15_000 });
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '내보내기' }).click();
  dialog = page.getByRole('dialog');
  await download(page, dialog, /PDF 문서 · A4 맞춤/);
  await download(page, dialog, /JPG 이미지/);
  await download(page, dialog, /텍스트 파일/);
  await dialog.getByRole('button', { name: '닫기' }).click();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test('book page-order storage helpers persist rtl and safely fall back to ltr', () => {
  const backing = new Map();
  const storage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => backing.set(key, String(value)),
  };
  assert.equal(normalizePageOrder('rtl'), 'rtl');
  assert.equal(normalizePageOrder('ltr'), 'ltr');
  assert.equal(normalizePageOrder('unknown'), 'ltr');
  assert.equal(pageOrderLabel('rtl'), '우→좌');
  assert.equal(pageOrderLabel('ltr'), '좌→우');
  assert.equal(pageOrderLabel(undefined), '좌→우');
  assert.equal(loadBookOrder(storage), 'ltr');
  assert.equal(saveBookOrder('rtl', storage), 'rtl');
  assert.equal(loadBookOrder(storage), 'rtl');
  backing.set('skunk.book-page-order', 'invalid');
  assert.equal(loadBookOrder(storage), 'ltr');
  const throwingStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.equal(loadBookOrder(throwingStorage), 'ltr');
  assert.equal(saveBookOrder('rtl', throwingStorage), 'rtl');
});

test('book page-order toggle persists, orders RTL import and capture, and swaps spread without OCR loss', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t, true);
  const [, bookPhoto] = await photoFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  async function readDocumentSides(title) {
    return page.evaluate(async (docTitle) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('skunk-scan');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const records = await new Promise((resolve, reject) => {
          const tx = db.transaction('documents', 'readonly');
          const req = tx.objectStore('documents').getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const byId = new Map(records.map((item) => [item.id, item]));
        const match = records.find((item) => item.title === docTitle && Array.isArray(item.pages));
        if (!match) return null;
        const tail = byId.get(`${match.id}\0tail`);
        const extra = [];
        for (const pageId of tail?.pageIds ?? []) {
          const rec = byId.get(`${match.id}\0page\0${pageId}`);
          if (rec?.page) extra.push(rec.page);
        }
        for (let seq = 0; seq < (tail?.count ?? 0); seq += 1) {
          const rec = byId.get(`${match.id}\0ord\0${String(seq).padStart(8, '0')}`);
          if (rec?.page) extra.push(rec.page);
        }
        return [...match.pages, ...extra].map((item) => ({ id: item.id, side: item.side, text: item.ocr?.text ?? null }));
      } finally {
        db.close();
      }
    }, title);
  }

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  const orderGroup = dialog.locator('[data-book-order]');
  assert.equal(await orderGroup.isHidden(), true);

  await dialog.getByText('책 · 두 장', { exact: true }).click();
  assert.equal(await orderGroup.isVisible(), true);
  assert.equal(await dialog.locator('input[name="book-order"][value="ltr"]').isChecked(), true);
  assert.match(await dialog.locator('.scan-status').textContent(), /왼쪽, 오른쪽 순으로/);

  await dialog.getByText('우→좌', { exact: true }).click();
  assert.equal(await dialog.locator('input[name="book-order"][value="rtl"]').isChecked(), true);
  assert.match(await dialog.locator('.scan-status').textContent(), /오른쪽, 왼쪽 순으로/);

  await dialog.getByText('문서', { exact: true }).click();
  assert.equal(await orderGroup.isHidden(), true);
  await dialog.locator('[data-done]').click();
  await dialog.waitFor({ state: 'hidden' });

  await page.reload();
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  assert.equal(await orderGroup.isHidden(), true);
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  assert.equal(await orderGroup.isVisible(), true);
  assert.equal(await dialog.locator('input[name="book-order"][value="rtl"]').isChecked(), true);
  assert.match(await dialog.locator('.scan-status').textContent(), /오른쪽, 왼쪽 순으로/);

  await dialog.locator('input[type=file]').setInputFiles(bookPhoto);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'book' }).waitFor();
  await page.getByRole('button', { name: /^2페이지/ }).waitFor();

  const rtlImportSides = await readDocumentSides('book');
  assert.deepEqual(rtlImportSides.map((item) => item.side), [1, 0]);

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('오른쪽 첫 페이지 교정문');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /^2페이지/ }).click();
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  await dialog.getByLabel('현재 페이지 텍스트').fill('왼쪽 둘째 페이지 교정문');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await dialog.locator('[data-order-label]').textContent(), '페이지 순서: 우→좌');
  assert.equal(await dialog.locator('[data-swap-order]').isDisabled(), false);
  await dialog.locator('[data-swap-order]').click();
  assert.equal(await dialog.locator('[data-order-label]').textContent(), '페이지 순서: 좌→우');
  assert.equal(await dialog.locator('[data-reset]').isDisabled(), false);
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  const swappedSides = await readDocumentSides('book');
  assert.deepEqual(swappedSides.map((item) => item.side), [0, 1]);
  assert.deepEqual(swappedSides.map((item) => item.text), ['왼쪽 둘째 페이지 교정문', '오른쪽 첫 페이지 교정문']);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await dialog.locator('[data-order-label]').textContent(), '페이지 순서: 좌→우');
  assert.equal(await dialog.locator('[data-swap-order]').isDisabled(), false);
  await dialog.locator('[data-swap-order]').click();
  assert.equal(await dialog.locator('[data-order-label]').textContent(), '페이지 순서: 우→좌');
  assert.equal(await dialog.locator('[data-reset]').isDisabled(), false);
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();

  const swappedBackSides = await readDocumentSides('book');
  assert.deepEqual(swappedBackSides.map((item) => item.side), [1, 0]);
  assert.deepEqual(swappedBackSides.map((item) => item.text), ['오른쪽 첫 페이지 교정문', '왼쪽 둘째 페이지 교정문']);

  await page.getByRole('button', { name: /^1페이지/ }).click();
  await page.getByRole('button', { name: '페이지 삭제' }).click();
  await dialog.getByRole('button', { name: '삭제' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('1 / 1', { exact: true }).waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await dialog.locator('[data-swap-order]').isDisabled(), true);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 420;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#243e34';
    ctx.fillRect(0, 0, 640, 420);
    ctx.fillStyle = '#f8f5eb';
    ctx.fillRect(40, 30, 560, 360);
    ctx.fillStyle = '#226a54';
    ctx.fillRect(70, 60, 180, 40);
    ctx.fillStyle = '#973443';
    ctx.fillRect(390, 60, 180, 40);
    const stream = canvas.captureStream(10);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => stream,
        enumerateDevices: async () => [],
      },
    });
  });

  await page.getByRole('button', { name: '새 스캔' }).click();
  await dialog.getByText('책 · 두 장', { exact: true }).click();
  assert.equal(await dialog.locator('input[name="book-order"][value="rtl"]').isChecked(), true);
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  const shutter = dialog.getByRole('button', { name: '촬영' });
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-shutter]');
    return Boolean(btn && !btn.disabled);
  });
  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();

  await page.evaluate(() => {
    window.__transientFail = true;
    const originalPut = IDBObjectStore.prototype.put;
    window.__restoreIdbPut = () => {
      window.__transientFail = false;
      IDBObjectStore.prototype.put = originalPut;
    };
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__transientFail && this.name === 'documents') {
        throw new DOMException('Transaction inactive', 'TransactionInactiveError');
      }
      return originalPut.apply(this, args);
    };
  });
  await shutter.click();
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retrySave.waitFor({ state: 'visible' });

  await dialog.getByText('좌→우', { exact: true }).click();
  assert.equal(await dialog.locator('input[name="book-order"][value="ltr"]').isChecked(), true);

  await page.evaluate(() => window.__restoreIdbPut());
  await retrySave.click();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-done]');
    return button?.textContent === '완료 · 4장' && !button.disabled;
  });
  assert.equal(await dialog.locator('.retry-save-row').isHidden(), true);
  await dialog.getByRole('button', { name: '완료 · 4장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^4페이지/ }).waitFor();

  const captureTitle = await page.locator('[data-document-title]').textContent();
  const rtlCaptureSides = await readDocumentSides(captureTitle);
  assert.deepEqual(rtlCaptureSides.map((item) => item.side), [1, 0, 1, 0]);

  assert.deepEqual(errors, []);
  await context.close();
});
