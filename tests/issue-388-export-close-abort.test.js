import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

test('E2E: closing the export dialog with dialog.close() aborts the active export and stops ZIP generation', async () => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    const encoded = await page.evaluate(() => ['FIRST', 'SECOND'].map((label) => {
      const sheet = document.createElement('canvas');
      sheet.width = 800;
      sheet.height = 600;
      const drawing = sheet.getContext('2d');
      drawing.fillStyle = '#faf8f0';
      drawing.fillRect(0, 0, 800, 600);
      drawing.fillStyle = '#15231c';
      drawing.font = 'bold 48px Arial';
      drawing.fillText(label, 120, 200);
      return sheet.toDataURL('image/png').split(',')[1];
    }));
    const fixtures = encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
    await scanDialog.getByRole('button', { name: '완료 · 2장' }).click();
    await scanDialog.waitFor({ state: 'hidden' });

    await page.evaluate(() => {
      const gate = { enabled: true, started: false, release: null, calls: 0 };
      window.__exportGate = gate;
      const originalSlice = Blob.prototype.slice;
      const originalArrayBuffer = Blob.prototype.arrayBuffer;
      Blob.prototype.slice = function (...args) {
        const sliced = originalSlice.apply(this, args);
        if (!gate.enabled) return sliced;
        return {
          arrayBuffer: () => {
            gate.calls += 1;
            return new Promise((resolve, reject) => {
              gate.started = true;
              gate.release = () => originalArrayBuffer.apply(sliced).then(resolve, reject);
            });
          },
        };
      };
      Blob.prototype.arrayBuffer = function () {
        gate.calls += 1;
        if (!gate.enabled) return originalArrayBuffer.apply(this);
        const blob = this;
        return new Promise((resolve, reject) => {
          gate.started = true;
          gate.release = () => originalArrayBuffer.apply(blob).then(resolve, reject);
        });
      };
    });

    await page.getByRole('button', { name: '내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });

    await page.evaluate(() => {
      const OriginalAbortController = window.AbortController;
      window.__exportControllers = [];
      window.AbortController = class extends OriginalAbortController {
        constructor(...args) {
          super(...args);
          window.__exportControllers.push(this);
        }
      };
    });

    await page.waitForFunction(() => window.__exportControllers.length >= 1);
    const controllerBaseline = await page.evaluate(() => window.__exportControllers.length);
    await dialog.getByRole('button', { name: /JPG 이미지/ }).click();
    await page.waitForFunction(() => window.__exportGate.started === true);
    assert.equal(await page.evaluate(() => window.__exportControllers.length), controllerBaseline + 1);
    assert.equal(await page.evaluate((baseline) => window.__exportControllers[baseline].signal.aborted, controllerBaseline), false);
    const callsAtClose = await page.evaluate(() => window.__exportGate.calls);

    await page.evaluate(() => document.querySelector('dialog[open]')?.close());
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction((baseline) => window.__exportControllers[baseline]?.signal.aborted === true, controllerBaseline);

    await page.evaluate(() => {
      const gate = window.__exportGate;
      gate.enabled = false;
      const release = gate.release;
      gate.release = null;
      release?.();
    });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__exportGate.calls), callsAtClose);
    assert.equal(await dialog.isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    server.httpServer.close();
    await browser.close();
  }
});
