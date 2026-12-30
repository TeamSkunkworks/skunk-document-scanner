import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from './test-vite.js';
import { launchChromium } from './launch-chromium.js';

async function bookPhoto(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#263e36';
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = '#faf8f0';
    ctx.fillRect(50, 40, 540, 400);
    ctx.fillStyle = '#6e695f';
    ctx.fillRect(316, 40, 8, 400);
    return canvas.toDataURL().split(',')[1];
  });
  return { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

function brokenPhoto(index) {
  return { name: `broken-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(`broken ${index}`) };
}

test('closing the import scanner reports failed originals separately from saved pages', async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;

  for (const scenario of [
    { name: 'valid book and broken image', saved: 2, failures: 1, summary: '실패한 사진 1장은 보관함에 저장되지 않았어요.' },
    { name: 'quota and broken image', quota: true, failures: 2, summary: '실패한 사진은 보관함에 저장되지 않았어요. 총 2장이에요. 저장 공간 부족 1장, 그 외 원인 1장이에요.' },
    { name: 'only broken images', failures: 2, summary: '실패한 사진은 보관함에 저장되지 않았어요. 총 2장이에요.' },
  ]) {
    await t.test(scenario.name, async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7000);
      try {
        await page.goto(origin);
        await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
        const dialog = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
        if (scenario.saved) await dialog.getByText('책 · 두 장').click();
        if (scenario.quota) {
          await page.evaluate(() => {
            const originalPut = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function (...args) {
              if (this.name === 'documents') throw new DOMException('quota exceeded', 'QuotaExceededError');
              return originalPut.apply(this, args);
            };
          });
        }
        const files = [brokenPhoto(1), scenario.saved || scenario.quota ? await bookPhoto(page) : brokenPhoto(2)];
        await dialog.locator('#scan-files').setInputFiles(files);
        await dialog.getByText(`아직 저장되지 않은 실패가 ${scenario.failures}개 남아 있어요.`, { exact: false }).waitFor();
        await dialog.locator('[data-done]').click();
        const toast = page.locator('#toast');
        await toast.filter({ hasText: scenario.summary }).waitFor();
        const text = await toast.textContent();
        assert.ok(text.includes('이미 저장된 문서는 그대로 있어요.'));
        if (scenario.saved) {
          assert.match(text, /^2장을 보관함에 저장했어요\./);
          await page.locator('.page-row').first().waitFor();
          assert.equal(await page.locator('.page-row').count(), 2);
          await page.reload();
          await page.locator('.page-row').first().waitFor();
          assert.equal(await page.locator('.page-row').count(), 2);
        } else {
          assert.doesNotMatch(text, /장을 보관함에 저장했어요/);
        }
        if (!scenario.quota) assert.doesNotMatch(text, /저장 공간/);
      } finally {
        await page.close();
      }
    });
  }
});
