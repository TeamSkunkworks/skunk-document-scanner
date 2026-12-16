import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { launchChromium } from './launch-chromium.js';
import { storageStatusCopy } from '../src/storage.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

async function startDistServer() {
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
  return server;
}

test('storageStatusCopy distinguishes current offline readiness from update failure', () => {
  const copy = storageStatusCopy({ swState: 'update-failed', offlineReady: true });
  assert.match(copy.offlineLabel, /오프라인으로 다시 열 준비가 됐어요/);
  assert.match(copy.offlineLabel, /새 버전 설치에 실패했어요/);
  assert.equal(copy.canRetrySwUpdate, true);
  assert.equal(copy.canRetrySw, false);
  assert.equal(copy.swUpdateWaiting, false);
});

test('E2E: failed update keeps current offline readiness visible and retry checks update before user-controlled apply', { timeout: 45_000 }, async (t) => {
  const server = await startDistServer();
  const { port } = server.address();
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    await new Promise((r) => server.close(r));
  });
  browser = await launchChromium();

  const context = await browser.newContext();
  await context.addInitScript(() => {
    const regListeners = new Map();
    const swListeners = new Map();
    window.__updateCalls = 0;
    window.__skipWaitingCalls = 0;

    const createWorker = (initialState) => {
      const listeners = new Map();
      const worker = {
        state: initialState,
        addEventListener: (type, fn) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        postMessage: (msg, ports) => {
          if (msg?.type === 'skunk:precache-status') {
            ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
          } else if (msg?.type === 'SKIP_WAITING') {
            window.__skipWaitingCalls += 1;
            registration.waiting = null;
            registration.active = worker;
            serviceWorker.controller = worker;
            for (const fn of swListeners.get('controllerchange') ?? []) fn();
          }
        },
        setState: (next) => {
          worker.state = next;
          for (const fn of listeners.get('statechange') ?? []) fn();
        },
      };
      return worker;
    };

    const activeWorker = createWorker('activated');
    let nextUpdateMode = 'fail-reject';

    const registration = {
      installing: null,
      waiting: null,
      active: activeWorker,
      addEventListener: (type, fn) => {
        const list = regListeners.get(type) ?? [];
        list.push(fn);
        regListeners.set(type, list);
      },
      update: async () => {
        window.__updateCalls += 1;
        if (nextUpdateMode === 'fail-reject') {
          nextUpdateMode = 'succeed';
          throw new Error('network error');
        }
        const workerB = createWorker('installing');
        registration.installing = workerB;
        for (const fn of regListeners.get('updatefound') ?? []) fn();
        await Promise.resolve();
        registration.installing = null;
        registration.waiting = workerB;
        workerB.setState('installed');
      },
    };

    const serviceWorker = {
      controller: activeWorker,
      register: async () => registration,
      addEventListener: (type, fn) => {
        const list = swListeners.get(type) ?? [];
        list.push(fn);
        swListeners.set(type, list);
      },
    };

    window.__triggerRedundantUpdate = () => {
      const failedWorker = createWorker('installing');
      registration.installing = failedWorker;
      for (const fn of regListeners.get('updatefound') ?? []) fn();
      registration.installing = null;
      failedWorker.setState('redundant');
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));

  await page.evaluate(() => window.__triggerRedundantUpdate());
  await page.waitForFunction(() => (
    document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.')
    && document.body.textContent.includes('새 버전 설치에 실패했어요.')
  ));
  await page.getByRole('button', { name: '업데이트 다시 시도' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).count(), 0);

  await page.getByRole('button', { name: '업데이트 다시 시도' }).click();
  await page.waitForFunction(() => (
    window.__updateCalls === 1
    && document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.')
    && document.body.textContent.includes('새 버전 설치에 실패했어요.')
  ));
  await page.getByRole('button', { name: '업데이트 다시 시도' }).waitFor();

  await page.getByRole('button', { name: '업데이트 다시 시도' }).click();
  await page.waitForFunction(() => (
    window.__updateCalls === 2
    && document.body.textContent.includes('새 버전이 준비됐어요. 현재 작업을 마친 뒤 원하는 시점에 적용할 수 있어요.')
  ));
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 0);
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();

  await Promise.all([
    page.waitForNavigation(),
    page.getByRole('button', { name: '새 버전 적용하기' }).click(),
  ]);
});
