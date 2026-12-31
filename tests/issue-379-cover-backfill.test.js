import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

async function assertEventually(check) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('썸네일 백필이 완료되지 않았습니다.');
}

test('cover backfill discards a stale thumbnail and continues with current documents', { timeout: 60000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  const browser = await launchChromium();
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => { server.httpServer.close(resolve); server.httpServer.closeAllConnections(); });
  });
  const page = await browser.newPage();
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('delay-cover')) return;
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      if (!window.__coverDelayed) {
        window.__coverDelayed = true;
        return toBlob.call(this, (blob) => { window.__releaseCover = () => callback(blob); }, ...args);
      }
      return toBlob.call(this, callback, ...args);
    };
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext('2d');
    const blob = async (color) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 40, 40);
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    };
    const red = await blob('red');
    const green = await blob('green');
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('summaries', 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.objectStore('summaries').put({ id: 'changed', title: '변경 전', updatedAt: 2, pageCount: 1, revision: 1, cover: red });
      tx.objectStore('summaries').put({ id: 'other', title: '다른 문서', updatedAt: 1, pageCount: 1, revision: 1, cover: green });
    });
    db.close();
    sessionStorage.setItem('delay-cover', '1');
  });
  await page.reload();
  await page.waitForFunction(() => typeof window.__releaseCover === 'function');
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'blue';
    ctx.fillRect(0, 0, 40, 40);
    const blue = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('summaries', 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.objectStore('summaries').put({ id: 'changed', title: '변경 후', updatedAt: 3, pageCount: 1, revision: 2, cover: blue });
    });
    db.close();
    const channel = new BroadcastChannel('skunk-scan-library');
    channel.postMessage({ type: 'library-changed', docId: 'changed' });
    channel.close();
  });
  await page.getByText('변경 후', { exact: true }).waitFor();
  await page.evaluate(() => window.__releaseCover());
  await assertEventually(() => page.evaluate(async () => {
    const db = await new Promise((resolve) => { const request = indexedDB.open('skunk-scan', 3); request.onsuccess = () => resolve(request.result); });
    const rows = await new Promise((resolve) => { const request = db.transaction('summaries').objectStore('summaries').getAll(); request.onsuccess = () => resolve(request.result); });
    db.close();
    return rows.length === 2 && rows.every((row) => row.coverThumbnail);
  }));
  const colors = await page.evaluate(async () => {
    const db = await new Promise((resolve) => { const request = indexedDB.open('skunk-scan', 3); request.onsuccess = () => resolve(request.result); });
    const rows = await new Promise((resolve) => { const request = db.transaction('summaries').objectStore('summaries').getAll(); request.onsuccess = () => resolve(request.result); });
    db.close();
    return Promise.all(rows.map(async (row) => {
      const bitmap = await createImageBitmap(row.coverThumbnail);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, 1, 1);
      bitmap.close();
      return { id: row.id, revision: row.revision, color: [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3) };
    }));
  });
  const changed = colors.find((row) => row.id === 'changed');
  const other = colors.find((row) => row.id === 'other');
  assert.equal(changed.revision, 2);
  assert.ok(changed.color[2] > 200 && changed.color[0] < 30, JSON.stringify(changed));
  assert.ok(other.color[1] > 100 && other.color[0] < 30, JSON.stringify(other));
});
