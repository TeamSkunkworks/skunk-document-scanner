import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createBookFixture(browser) {
  const page = await browser.newPage();
  try {
    const png = await page.evaluate(() => {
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
      ctx.fillStyle = '#1c2720';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText('LEFT PAGE', 120, 180);
      ctx.fillText('RIGHT PAGE', 590, 180);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-stale-editor-'));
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
  return { browser, origin };
}

async function interceptEditorWork(page) {
  await page.evaluate(() => {
    const work = window.editorWork = { delayNext: null, pending: new Map(), decodes: 0, dialogs: 0 };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (...args) {
      const request = get.apply(this, args);
      const delay = work.delayNext;
      if (this.name !== 'sources' || delay?.stage !== 'lookup') return request;
      work.delayNext = null;
      Object.defineProperty(request, 'onsuccess', {
        set(handler) {
          request.addEventListener('success', (event) => {
            work.pending.set(delay.key, {
              release(error) {
                if (!error) handler.call(request, event);
                else {
                  Object.defineProperty(request, 'error', { value: new Error(error) });
                  request.onerror(event);
                }
              },
            });
          }, { once: true });
        },
      });
      return request;
    };
    const createBitmap = window.createImageBitmap;
    window.createImageBitmap = async (...args) => {
      work.decodes += 1;
      const delay = work.delayNext;
      const defer = delay?.stage === 'decode';
      if (defer) work.delayNext = null;
      const bitmap = await createBitmap.apply(window, args);
      if (defer) {
        await new Promise((resolve) => { work.pending.set(delay.key, { bitmap, release: resolve }); });
      }
      return bitmap;
    };
    new MutationObserver((records) => {
      for (const { addedNodes } of records) {
        for (const node of addedNodes) if (node.matches?.('dialog.editor-dialog')) work.dialogs += 1;
      }
    }).observe(document.body, { childList: true });
  });
}

test('navigation discards stale editor work without blocking a fresh editor', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createBookFixture(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.getByText('책 · 두 장', { exact: true }).click();
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 2장' }).click();
  await importDialog.waitFor({ state: 'hidden' });

  const bookHeading = page.getByRole('heading', { name: 'book', exact: true });
  const libraryHeading = page.getByRole('heading', { name: '내 보관함' });
  const bookCard = page.getByRole('button', { name: /book/ });
  const editButton = page.getByRole('button', { name: '자르기 · 보정' });
  const dialog = page.locator('dialog.editor-dialog');
  const secondPage = page.locator('.page-list').getByRole('button', { name: /2페이지/ });
  const side = dialog.getByLabel('미리 볼 페이지');
  await bookHeading.waitFor();
  await interceptEditorWork(page);

  for (const { stage, error } of [{ stage: 'lookup' }, { stage: 'decode' }, { stage: 'lookup', error: '원본 조회에 실패했어요.' }]) {
    const before = await page.evaluate((stage) => {
      const work = window.editorWork;
      const toastNode = document.querySelector('#toast');
      toastNode.textContent = '';
      work.delayNext = { key: 'stale', stage };
      return { decodes: work.decodes, dialogs: work.dialogs, toast: toastNode.textContent };
    }, stage);
    await editButton.click();
    await page.waitForFunction(() => window.editorWork.pending.has('stale'));
    assert.equal(await dialog.count(), 0);

    if (stage === 'lookup' && !error) await page.locator('.back-link').click();
    else await page.goBack();
    await libraryHeading.waitFor();
    await bookCard.click();
    await bookHeading.waitFor();
    await secondPage.click();

    const freshOpen = stage === 'decode';
    if (!freshOpen) {
      await page.evaluate(() => { window.editorWork.delayNext = { key: 'fresh', stage: 'lookup' }; });
    }
    await editButton.click();
    if (freshOpen) assert.equal(await side.inputValue(), '1');
    else await page.waitForFunction(() => window.editorWork.pending.has('fresh'));

    const after = await page.evaluate(async (error) => {
      const work = window.editorWork;
      const { bitmap, release } = work.pending.get('stale');
      work.pending.delete('stale');
      release(error);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      return {
        decodes: work.decodes,
        dialogs: work.dialogs,
        bitmapWidth: bitmap?.width ?? null,
        toast: document.querySelector('#toast').textContent,
      };
    }, error);
    assert.deepEqual(after, {
      decodes: before.decodes + (freshOpen ? 2 : 0),
      dialogs: before.dialogs + Number(freshOpen),
      bitmapWidth: stage === 'decode' ? 0 : null,
      toast: before.toast,
    }, `${stage}${error ? ' failure' : ''} after navigation`);
    assert.equal(await dialog.count(), Number(freshOpen));

    if (!freshOpen) {
      await page.evaluate(() => {
        const { pending } = window.editorWork;
        const { release } = pending.get('fresh');
        pending.delete('fresh');
        release();
      });
    }
    assert.equal(await side.inputValue(), '1');
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.page-list [aria-current="true"]').getByText('2페이지').isVisible(), true);
  }

  assert.deepEqual(errors, []);
  await context.close();
});
