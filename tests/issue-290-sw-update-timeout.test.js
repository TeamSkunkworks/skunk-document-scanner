import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { launchChromium } from './launch-chromium.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

async function startDistServer(t) {
  const distDir = resolve(process.cwd(), 'dist');
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const filePath = resolve(distDir, pathname === '/' ? 'index.html' : pathname.slice(1));
    try {
      const data = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${port}`;
}

for (const updateTiming of ['none', 'before-reply', 'after-reply']) {
test(`resets apply lock without controllerchange when updatefound is ${updateTiming}`, { timeout: 30_000 }, async (t) => {
  const origin = await startDistServer(t);
  const browser = await launchChromium();
  t.after(() => browser.close());

  const context = await browser.newContext();
  await context.addInitScript((updateTiming) => {
    const swListeners = new Map();
    const registrationListeners = new Map();
    let skipWaitingCalls = 0;
    let verifyCalls = 0;
    window.__bootCount = (window.__bootCount ?? 0) + 1;
    window.__swStats = () => ({ skipWaitingCalls, verifyCalls });

    const createWorker = (state) => ({
      state,
      addEventListener() {},
      postMessage(msg, ports) {
        if (msg?.type === 'skunk:precache-status') {
          verifyCalls += 1;
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          skipWaitingCalls += 1;
          if (updateTiming === 'before-reply') registrationListeners.get('updatefound')?.();
          ports?.[0]?.postMessage({ type: 'SKIP_WAITING', applied: true });
        }
      },
    });

    const activeWorker = createWorker('activated');
    const waitingWorker = createWorker('installed');
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener(type, fn) {
        registrationListeners.set(type, fn);
      },
    };
    window.__fireUpdateFound = () => registrationListeners.get('updatefound')?.();
    const serviceWorker = {
      controller: activeWorker,
      register: async () => registration,
      addEventListener(type, fn) {
        const list = swListeners.get(type) ?? [];
        list.push(fn);
        swListeners.set(type, list);
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
    window.__fireControllerChange = () => {
      serviceWorker.controller = createWorker('activated');
      for (const fn of swListeners.get('controllerchange') ?? []) fn();
    };
  }, updateTiming);

  const page = await context.newPage();
  await page.goto(`${origin}/`);
  const applyButton = page.getByRole('button', { name: '새 버전 적용하기' });
  await applyButton.waitFor();
  await page.evaluate(() => {
    window.__sameDocumentMarker = 'alive';
  });

  await applyButton.click();
  if (updateTiming !== 'before-reply') assert.equal(await applyButton.isDisabled(), true);

  await page.waitForFunction(
    () => window.__swStats().skipWaitingCalls === 1,
    null,
    { timeout: 5_000 },
  );
  if (updateTiming === 'after-reply') {
    await page.waitForTimeout(100);
    await page.evaluate(() => window.__fireUpdateFound());
  }
  const beforeVerifyCalls = await page.evaluate(() => window.__swStats().verifyCalls);

  await page.waitForFunction(
    () => document.querySelector('[data-storage-message]')?.textContent.includes('새 버전으로 전환하지 못했어요'),
    null,
    { timeout: 10_000 },
  );

  await page.waitForFunction(
    (previous) => window.__swStats().verifyCalls > previous,
    beforeVerifyCalls,
    { timeout: 5_000 },
  );
  assert.equal(await applyButton.isDisabled(), false);

  await page.evaluate(() => window.__fireControllerChange());
  await page.waitForFunction(
    () => document.querySelector('[data-storage-message]')?.textContent.includes('다른 탭에서 새 버전이 적용되었어요'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.evaluate(() => window.__sameDocumentMarker), 'alive');
});
}

test('reloads immediately when controllerchange arrives after SKIP_WAITING reply', { timeout: 30_000 }, async (t) => {
  const origin = await startDistServer(t);
  const browser = await launchChromium();
  t.after(() => browser.close());

  const context = await browser.newContext();
  await context.addInitScript(() => {
    const swListeners = new Map();

    const createWorker = (state) => ({
      state,
      addEventListener() {},
      postMessage(msg, ports) {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          ports?.[0]?.postMessage({ type: 'SKIP_WAITING', applied: true });
          setTimeout(() => {
            registration.waiting = null;
            registration.active = waitingWorker;
            serviceWorker.controller = waitingWorker;
            for (const fn of swListeners.get('controllerchange') ?? []) fn();
          }, 50);
        }
      },
    });

    const activeWorker = createWorker('activated');
    const waitingWorker = createWorker('installed');
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener() {},
    };
    const serviceWorker = {
      controller: activeWorker,
      register: async () => registration,
      addEventListener(type, fn) {
        const list = swListeners.get(type) ?? [];
        list.push(fn);
        swListeners.set(type, list);
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const page = await context.newPage();
  await page.goto(`${origin}/`);
  const applyButton = page.getByRole('button', { name: '새 버전 적용하기' });
  await applyButton.waitFor();
  await page.evaluate(() => {
    window.__beforeReloadMarker = 'initial';
  });

  const reloaded = page.waitForEvent('load');
  await applyButton.click();
  await reloaded;
  assert.equal(await page.evaluate(() => window.__beforeReloadMarker), undefined);
});
