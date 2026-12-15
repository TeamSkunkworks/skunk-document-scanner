import assert from 'node:assert/strict';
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
    if (server) {
      await new Promise((resolve) => {
        server.httpServer.close(resolve);
        server.httpServer.closeAllConnections();
      });
    }
  });

  server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    window.__scene = 'one';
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
        if (window.__scene === 'two') {
          ctx.fillText('PAGE TWO', 150, 150);
          for (let y = 180; y < 410; y += 18) ctx.fillRect(120, y, 400, 9);
          ctx.fillRect(120, 380, 180, 40);
        } else {
          ctx.fillText('PAGE ONE', 150, 180);
          ctx.fillRect(150, 230, 260, 14);
          ctx.fillRect(150, 270, 220, 14);
        }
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

function installQuotaFailure(page) {
  return page.evaluate(() => {
    if (window.__quotaPatched) return;
    window.__quotaPatched = true;
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__quotaFail && this.name === 'documents') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return originalPut.apply(this, args);
    };
  });
}

function setQuotaFailure(page, fail) {
  return page.evaluate((value) => {
    window.__quotaFail = value;
  }, fail);
}

function setScene(page, scene) {
  return page.evaluate((value) => {
    window.__scene = value;
  }, scene);
}

async function assertDoneText(dialog, text) {
  assert.equal(await dialog.locator('[data-done]').textContent(), text);
}

async function assertNoDuplicateAutoCapture(page, dialog, auto, doneText) {
  await auto.check();
  await dialog.getByText('페이지를 넘기면 다음 장을 촬영합니다.').waitFor();
  await page.waitForTimeout(3000);
  await assertDoneText(dialog, doneText);
}

test('retried auto capture saved again is not captured again in the same scene', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openCameraScanner(t);
  const auto = dialog.getByRole('checkbox', { name: '자동 촬영' });
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });

  await installQuotaFailure(page);
  await setQuotaFailure(page, true);
  await auto.check();
  await retrySave.waitFor();
  await assertDoneText(dialog, '완료');
  assert.equal(await auto.isChecked(), false);

  await setQuotaFailure(page, false);
  await retrySave.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  assert.equal(await retrySave.isVisible(), false);

  await assertNoDuplicateAutoCapture(page, dialog, auto, '완료 · 1장');

  await setScene(page, 'two');
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();

  await auto.uncheck();
  await page.waitForTimeout(300);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '완료 · 3장' }).waitFor();
});

test('failed retry keeps the capture pending and a later successful retry prevents duplicates', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openCameraScanner(t);
  const auto = dialog.getByRole('checkbox', { name: '자동 촬영' });
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });

  await installQuotaFailure(page);
  await setQuotaFailure(page, true);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await retrySave.waitFor();
  await assertDoneText(dialog, '완료');

  await retrySave.click();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-retry-save]');
    return button && !button.disabled && document.querySelector('.scan-status')?.textContent.includes('저장 공간이 부족해');
  });
  assert.equal(await retrySave.isVisible(), true);
  await assertDoneText(dialog, '완료');

  await setQuotaFailure(page, false);
  await retrySave.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await assertNoDuplicateAutoCapture(page, dialog, auto, '완료 · 1장');
});

test('retrying an older failed capture does not replace a newer manual capture scene', { timeout: 60_000 }, async (t) => {
  const { page, dialog } = await openCameraScanner(t);
  const auto = dialog.getByRole('checkbox', { name: '자동 촬영' });
  const retrySave = dialog.getByRole('button', { name: '실패한 사진 다시 저장 (1장)' });

  await installQuotaFailure(page);
  await setQuotaFailure(page, true);
  await auto.check();
  await retrySave.waitFor();

  await setQuotaFailure(page, false);
  await setScene(page, 'two');
  await page.waitForTimeout(300);
  await dialog.getByRole('button', { name: '촬영' }).click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await retrySave.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();

  await assertNoDuplicateAutoCapture(page, dialog, auto, '완료 · 2장');

  await setScene(page, 'one');
  await dialog.getByRole('button', { name: '완료 · 3장' }).waitFor();
});
