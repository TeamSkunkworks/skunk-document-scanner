import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from './test-vite.js';
import { launchChromium } from './launch-chromium.js';

test('startup retry repairs a corrupted precached entry without mixing releases or deleting documents', { timeout: 25_000 }, async (t) => {
  const base = '/scanner/';
  const corrupted = 'export {';
  const wrongRelease = 'export const wrongRelease = true;';
  let entryPath;
  let serverResponse;
  let repairRequests = 0;
  const server = await preview({
    base,
    logLevel: 'error',
    preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'startup-repair-responses',
      configurePreviewServer({ middlewares }) {
        middlewares.use((request, response, next) => {
          if (request.url !== entryPath) return next();
          repairRequests++;
          if (serverResponse === 'ready') return next();
          response.writeHead(serverResponse === 'unavailable' ? 503 : 200, { 'Content-Type': 'text/javascript' });
          response.end(serverResponse === 'wrong-release' ? wrongRelease : '');
        });
      },
    }],
  });
  t.after(() => new Promise((resolve, reject) => server.httpServer.close((error) => error ? reject(error) : resolve())));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}${base}`;
  const page = await browser.newPage();
  await page.route(`${url}seed.html`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto(`${url}seed.html`);
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('skunk-scan', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('sources', { keyPath: 'id' });
      db.createObjectStore('documents', { keyPath: 'id' }).put({
        id: 'saved', title: '기존 보관 문서', createdAt: 1, updatedAt: 1, pages: [],
      });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  }));
  await page.goto(url);
  await page.getByText('기존 보관 문서').waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const entryUrl = await page.locator('script[type="module"]').evaluate((entry) => entry.src);
  const cacheName = await page.evaluate(async (entryUrl) => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      if (await cache.match(entryUrl)) return name;
    }
    throw new Error('Entry not precached');
  }, entryUrl);
  await page.evaluate(async ({ cacheName, entryUrl, corrupted }) => {
    const cache = await caches.open(cacheName);
    await cache.put(entryUrl, new Response(corrupted, { headers: { 'Content-Type': 'text/javascript' } }));
  }, { cacheName, entryUrl, corrupted });

  entryPath = new URL(entryUrl).pathname;
  serverResponse = 'unavailable';
  await page.reload();
  const failure = page.getByRole('heading', { name: '앱을 시작하지 못했어요' });
  await failure.waitFor();
  assert.equal(repairRequests, 0);
  const retry = page.getByRole('button', { name: '다시 시도' });
  for (const [index, response] of ['unavailable', 'wrong-release'].entries()) {
    serverResponse = response;
    await retry.click();
    await page.waitForFunction(() => document.querySelector('[data-entry-retry]')?.disabled === false);
    assert.equal(await failure.isVisible(), true);
    assert.equal(repairRequests, index + 1);
    assert.equal(await page.evaluate(async ({ cacheName, entryUrl }) => {
      const cache = await caches.open(cacheName);
      return (await cache.match(entryUrl)).text();
    }, { cacheName, entryUrl }), corrupted);
  }

  serverResponse = 'ready';
  await retry.click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByText('기존 보관 문서').waitFor();
  assert.equal(page.url(), url);
  assert.equal(repairRequests, 3);
});
