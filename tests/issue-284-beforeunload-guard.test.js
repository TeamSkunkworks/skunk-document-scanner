import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function videoFixture(path) {
  const width = 320;
  const height = 240;
  const pixels = Buffer.alloc(width * height * 1.5, 128);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const paper = y >= 24 && y < 214 && x > 55 && x < 267;
      pixels[y * width + x] = paper ? (y > 57 && y < 185 && y % 20 < 4 ? 36 : 231) : 42;
    }
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), pixels]);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`);
  await writeFile(path, Buffer.concat([header, ...Array(300).fill(frame)]));
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-issue-284-'));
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

function checkBeforeUnload(page) {
  return page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

async function dismissBeforeUnload(page, action) {
  const prompt = page.waitForEvent('dialog', { timeout: 7000 });
  await Promise.all([
    prompt.then(async (dialog) => {
      assert.equal(dialog.type(), 'beforeunload');
      await dialog.dismiss();
    }),
    action(),
  ]);
}

async function createPageFixtures(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      return ['FIRST', 'SECOND'].map((label) => {
        const sheet = document.createElement('canvas');
        sheet.width = 800;
        sheet.height = 600;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 48px Arial';
        ctx.fillText(label, 120, 200);
        return sheet.toDataURL('image/png').split(',')[1];
      });
    });
    return encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
  } finally {
    await page.close();
  }
}

test('scanner pending retry warns on beforeunload until retried or discarded', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  await context.grantPermissions(['camera'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  assert.equal(await checkBeforeUnload(page), false);

  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  assert.equal(await checkBeforeUnload(page), false);

  await page.evaluate(() => {
    window.__quotaFail = true;
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__quotaFail && this.name === 'documents') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return originalPut.apply(this, args);
    };
  });

  await dialog.getByRole('button', { name: '촬영' }).click();
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });
  await retrySave.waitFor();
  assert.equal(await checkBeforeUnload(page), true);
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));

  await page.evaluate(() => { window.__quotaFail = false; });
  await retrySave.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  assert.equal(await checkBeforeUnload(page), false);

  await page.evaluate(() => { window.__quotaFail = true; });
  await dialog.getByRole('button', { name: '촬영' }).click();
  await retrySave.waitFor();
  assert.equal(await checkBeforeUnload(page), true);

  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '촬영분 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await checkBeforeUnload(page), false);
});

test('scanner import in progress warns on beforeunload until finished', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  assert.equal(await checkBeforeUnload(page), false);

  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const dialog = page.getByRole('dialog', { name: '사진 가져오기' });
  assert.equal(await checkBeforeUnload(page), false);

  await page.evaluate(() => {
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    window.__finishBlob = null;
    window.__blobStarted = false;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
      if (!window.__blobStarted) {
        window.__blobStarted = true;
        window.__finishBlob = () => {
          HTMLCanvasElement.prototype.toBlob = originalToBlob;
          originalToBlob.call(this, callback, ...rest);
        };
        return;
      }
      return originalToBlob.call(this, callback, ...rest);
    };
  });

  const photo = await readFile(new URL('../public/scan-512.png', import.meta.url));
  await dialog.locator('#scan-files').setInputFiles({ name: 'page-1.png', mimeType: 'image/png', buffer: photo });
  await page.waitForFunction(() => window.__blobStarted === true);
  assert.equal(await checkBeforeUnload(page), true);
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));

  await page.evaluate(() => { window.__finishBlob?.(); });
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  assert.equal(await checkBeforeUnload(page), false);

  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await checkBeforeUnload(page), false);
});

test('recognition warns on beforeunload during active OCR and unapplied results until applied, discarded, or closed', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixtures = await createPageFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    window.__ocrMock = {
      recognizeCalls: 0,
      hangAtCall: 0,
      pendingJob: null,
    };
    window.Worker = class ControlledOcrWorker {
      constructor() {
        this.terminated = false;
      }
      postMessage({ jobId, action }) {
        if (this.terminated) return;
        if (action !== 'recognize') {
          queueMicrotask(() => {
            if (this.terminated) return;
            this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
          });
          return;
        }
        window.__ocrMock.recognizeCalls += 1;
        const callNumber = window.__ocrMock.recognizeCalls;
        if (window.__ocrMock.hangAtCall === callNumber) {
          window.__ocrMock.pendingJob = { worker: this, jobId, callNumber };
          return;
        }
        setTimeout(() => {
          if (this.terminated) return;
          const text = `인식 결과 ${callNumber}`;
          this.onmessage?.({
            data: {
              jobId,
              status: 'resolve',
              data: {
                text,
                blocks: [{ paragraphs: [{ lines: [{ text, bbox: { x0: 10, y0: 10, x1: 100, y1: 40 } }] }] }],
              },
            },
          });
        }, 25);
      }
      terminate() {
        this.terminated = true;
      }
    };
  });

  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const scannerDialog = page.getByRole('dialog', { name: '사진 가져오기' });
  await scannerDialog.locator('#scan-files').setInputFiles(fixtures);
  await scannerDialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await scannerDialog.getByRole('button', { name: '완료 · 2장' }).click();
  await scannerDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  await page.getByRole('button', { name: '문자 인식' }).click();
  const dialog = page.getByRole('dialog', { name: '문자 인식' });
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await checkBeforeUnload(page), false);

  await dialog.locator('select[name="scope"]').selectOption('all');
  await page.evaluate(() => { window.__ocrMock.hangAtCall = 2; });
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await page.waitForFunction(() => Boolean(window.__ocrMock.pendingJob));
  assert.equal(await checkBeforeUnload(page), true);
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));

  await dialog.getByRole('button', { name: '인식 중단' }).click();
  await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'visible' });
  assert.equal(await checkBeforeUnload(page), true);

  await dialog.getByRole('button', { name: '완료한 1장 적용' }).click();
  await dialog.locator('[data-ocr-apply-partial]').waitFor({ state: 'hidden' });
  assert.equal(await checkBeforeUnload(page), false);

  await dialog.locator('select[name="scope"]').selectOption('all');
  await page.evaluate(() => {
    window.__ocrMock.recognizeCalls = 0;
    window.__ocrMock.hangAtCall = 2;
    window.__ocrMock.pendingJob = null;
  });
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
  await page.waitForFunction(() => Boolean(window.__ocrMock.pendingJob));
  assert.equal(await checkBeforeUnload(page), true);

  await dialog.getByRole('button', { name: '인식 중단' }).click();
  await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'visible' });
  assert.equal(await checkBeforeUnload(page), true);

  await dialog.locator('select[name="language"]').selectOption('eng');
  await dialog.locator('[data-ocr-discard-confirm]').waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '버리고 설정 변경' }).click();
  await dialog.locator('[data-ocr-recovery]').waitFor({ state: 'hidden' });
  assert.equal(await checkBeforeUnload(page), false);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await checkBeforeUnload(page), false);
});
