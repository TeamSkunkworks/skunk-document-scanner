import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from 'vite';

function closePreview({ httpServer }) {
  return new Promise((resolve, reject) => {
    httpServer.close((error) => error ? reject(error) : resolve());
    httpServer.closeAllConnections();
  });
}

async function startApp(t, launch = launchChromium, startPreview = preview) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-startup-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) await closePreview(server);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await startPreview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launch();
  return { browser, origin };
}

test('startup launch failure preserves the error and releases the preview port', { timeout: 20_000 }, async () => {
  const { createServer } = await import('node:http');
  const launchError = new Error('browser launch failed');
  let cleanup;
  let server;
  let work;
  let port;
  try {
    await assert.rejects(
      startApp(
        { after: (fn) => { cleanup = fn; } },
        async () => { throw launchError; },
        async (options) => {
          work = dirname(options.build.outDir);
          server = await preview(options);
          port = server.httpServer.address().port;
          return server;
        },
      ),
      (error) => error === launchError,
    );
  } finally {
    if (cleanup) {
      await cleanup();
    } else {
      try {
        if (server) await closePreview(server);
      } finally {
        if (work) await rm(work, { recursive: true, force: true });
      }
    }
  }
  assert.ok(cleanup, 'preview cleanup must be registered before browser launch');
  const replacement = createServer();
  await new Promise((resolve, reject) => {
    replacement.once('error', reject);
    replacement.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => replacement.close((error) => error ? reject(error) : resolve()));
});

test('shows JavaScript-disabled guidance instead of permanent loading spinner', { timeout: 20_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(origin);

  await page.getByRole('heading', { name: '자바스크립트가 필요해요' }).waitFor();
  assert.equal(await page.locator('.startup-loading').isVisible(), false);
  const main = page.getByRole('main');
  assert.equal(await main.count(), 1);
  assert.equal(await main.getAttribute('role'), null);
  const alert = main.locator('> [role="alert"]');
  assert.equal(await alert.count(), 1);
  assert.equal(await alert.getByRole('heading', { name: '자바스크립트가 필요해요' }).count(), 1);
  assert.equal(await alert.locator('p').count(), 1);
  const retry = page.getByRole('link', { name: '다시 시도' });
  assert.equal(await retry.isVisible(), true);
  assert.equal(await retry.getAttribute('href'), './');
  await context.close();
});

test('shows entry failure guidance and recovers on retry when entry module fails to load', { timeout: 20_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.route('**/assets/*.js', (route) => route.abort());
  await page.goto(origin);

  await page.getByRole('heading', { name: '앱을 시작하지 못했어요' }).waitFor();
  assert.equal(await page.locator('.startup-loading').count(), 0);
  assert.equal(await page.getByRole('main').count(), 1);
  assert.equal(await page.locator('main.startup').getAttribute('role'), null);
  const alert = page.locator('main.startup > [role="alert"]');
  assert.equal(await alert.count(), 1);
  assert.equal(await alert.getByRole('heading', { name: '앱을 시작하지 못했어요' }).count(), 1);
  assert.equal(await alert.locator('p').count(), 1);

  await page.unroute('**/assets/*.js');
  await page.getByRole('button', { name: '다시 시도' }).click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await context.close();
});

test('shows blocked upgrade guidance and opens library with migrated data once other connection closes', { timeout: 20_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const blockerPage = await context.newPage();
  await blockerPage.route(`${origin}/blocker.html`, (route) => {
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>blocker</body></html>' });
  });
  await blockerPage.goto(`${origin}/blocker.html`);
  await blockerPage.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('skunk-scan', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const documents = db.createObjectStore('documents', { keyPath: 'id' });
      db.createObjectStore('sources', { keyPath: 'id' });
      documents.put({ id: 'legacy-1', title: '기존 보관 문서', createdAt: 1, updatedAt: 1, pages: [] });
    };
    request.onsuccess = () => {
      window.__blockingDb = request.result;
      resolve();
    };
    request.onerror = () => reject(request.error);
  }));

  const appPage = await context.newPage();
  await appPage.goto(origin);

  await appPage.getByRole('heading', { name: '보관함 업그레이드를 기다리는 중이에요' }).waitFor();
  const bodyText = await appPage.locator('#app').textContent();
  assert.match(bodyText, /다른 탭/);
  assert.doesNotMatch(bodyText, /삭제/);
  assert.equal(await appPage.getByRole('button', { name: '다시 시도' }).isVisible(), true);

  await blockerPage.evaluate(() => {
    window.__blockingDb.close();
  });

  await appPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await appPage.getByText('기존 보관 문서').waitFor();
  await context.close();
});

test('preserves versionchange auto-close and recovers from DB open error without suggesting DB deletion', { timeout: 20_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.addInitScript(() => {
    const originalOpen = indexedDB.open.bind(indexedDB);
    let failOnce = true;
    indexedDB.open = function (name, version) {
      if (failOnce) {
        failOnce = false;
        const fake = {};
        queueMicrotask(() => {
          fake.error = new DOMException('blocked', 'SecurityError');
          fake.onerror?.();
        });
        return fake;
      }
      return originalOpen(name, version);
    };
  });

  await page.goto(origin);
  await page.getByRole('heading', { name: '보관함을 열 수 없어요' }).waitFor();
  const errorText = await page.locator('#app').textContent();
  assert.doesNotMatch(errorText, /삭제/);

  await page.getByRole('button', { name: '다시 시도' }).click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const upgradeResult = await page.evaluate(() => new Promise((resolve, reject) => {
    let blocked = false;
    const req = indexedDB.open('skunk-scan', 4);
    req.onblocked = () => { blocked = true; };
    req.onsuccess = () => {
      req.result.close();
      resolve({ blocked, version: req.result.version });
    };
    req.onerror = () => reject(req.error);
  }));
  assert.equal(upgradeResult.blocked, false);
  assert.equal(upgradeResult.version, 4);
  await context.close();
});
