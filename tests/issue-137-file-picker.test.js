import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

async function openCameraScanner(t) {
  let server;
  let browser;
  let context;
  t.after(async () => {
    await context?.close();
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
  });

  server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const ctx = canvas.getContext('2d');
      function drawSheet() {
        ctx.fillStyle = '#243e34';
        ctx.fillRect(0, 0, 640, 480);
        ctx.fillStyle = '#faf8f0';
        ctx.beginPath();
        ctx.moveTo(85, 45);
        ctx.lineTo(555, 55);
        ctx.lineTo(565, 435);
        ctx.lineTo(75, 425);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 42px Arial';
        ctx.fillText('PAGE ONE', 150, 180);
        ctx.fillRect(150, 230, 260, 14);
        ctx.fillRect(150, 270, 220, 14);
      }
      drawSheet();
      const stream = canvas.captureStream(15);
      const timer = setInterval(drawSheet, 80);
      const [track] = stream.getVideoTracks();
      const stop = track.stop.bind(track);
      track.stop = () => {
        clearInterval(timer);
        stop();
      };
      return stream;
    };
  });
  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '새 스캔' }).click();
  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-shutter]')?.disabled);
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  return { page, dialog };
}

async function finishWithPageCount(page, dialog, count) {
  await dialog.getByRole('button', { name: `완료 · ${count}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  const pages = page.locator('.page-row');
  await pages.first().waitFor();
  assert.equal(await pages.count(), count);
}

test('picker results received during automatic capture are saved once after the capture', { timeout: 45_000 }, async (t) => {
  const { page, dialog } = await openCameraScanner(t);
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      HTMLCanvasElement.prototype.toBlob = original;
      window.releaseCapture = () => original.apply(this, args);
    };
  });
  await dialog.getByRole('checkbox', { name: '자동 촬영' }).check();
  await page.waitForFunction(() => typeof window.releaseCapture === 'function');
  assert.equal(await dialog.getAttribute('aria-busy'), 'true');

  const buffer = await readFile(new URL('../public/scan-512.png', import.meta.url));
  const selection = ['first.png', 'second.png'].map((name) => ({ name, mimeType: 'image/png', buffer }));
  const files = dialog.locator('#scan-files');
  await files.setInputFiles(selection);
  assert.equal(await dialog.getAttribute('aria-busy'), 'true');
  await page.evaluate(() => window.releaseCapture());
  await dialog.getByRole('button', { name: '완료 · 3장' }).waitFor();
  await dialog.getByRole('checkbox', { name: '자동 촬영' }).uncheck();

  await files.setInputFiles(selection);
  await dialog.getByText(/이미 저장한 파일 2개/).waitFor();
  await finishWithPageCount(page, dialog, 3);
});

async function assertAutoResumesAfterPicking(t, returnFromPicker) {
  const { page, dialog } = await openCameraScanner(t);
  const files = dialog.locator('#scan-files');
  await files.evaluate((input) => {
    input.click = () => {
      window.pickerTicks = 0;
      const original = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        if (delay === 190) window.pickerTicks += 1;
        return original(callback, delay, ...args);
      };
    };
  });
  const auto = dialog.getByRole('checkbox', { name: '자동 촬영' });
  await auto.check();
  await dialog.getByRole('button', { name: '사진 선택' }).click();
  await page.waitForFunction(() => window.pickerTicks >= 8);
  assert.equal(await dialog.getAttribute('aria-busy'), null);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료');

  await returnFromPicker({ page, files });
  assert.equal(await auto.isChecked(), true);
  await finishWithPageCount(page, dialog, 1);
}

test('picking files pauses automatic capture and cancel resumes it', { timeout: 45_000 }, async (t) => {
  await assertAutoResumesAfterPicking(t, async ({ files }) => {
    assert.equal(await files.evaluate((input) => {
      const scanner = input.closest('dialog');
      let reachedScanner = false;
      const observeCancel = () => { reachedScanner = true; };
      scanner.addEventListener('cancel', observeCancel);
      input.dispatchEvent(new Event('cancel', { bubbles: true }));
      scanner.removeEventListener('cancel', observeCancel);
      return reachedScanner;
    }), false);
  });
});

test('window focus resumes automatic capture without a file input event', { timeout: 45_000 }, async (t) => {
  await assertAutoResumesAfterPicking(t, async ({ page }) => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  });
});
