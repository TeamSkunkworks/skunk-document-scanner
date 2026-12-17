import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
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

test('E2E: 대기 버전의 캐시가 불완전하면 적용 버튼을 숨기고 복구 후에만 적용한다', { timeout: 45_000 }, async (t) => {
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
    window.__skipWaitingCalls = 0;
    window.__waitingRepairable = false;
    window.__waitingHealthy = false;

    const createWorker = (role, initialState) => {
      const listeners = new Map();
      const worker = {
        role,
        state: initialState,
        addEventListener: (type, fn) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        postMessage: (msg, ports) => {
          if (msg?.type === 'skunk:precache-status') {
            const complete = role === 'active' || window.__waitingHealthy;
            ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete, missing: complete ? [] : ['app.js'] });
          } else if (msg?.type === 'skunk:repair-precache') {
            if (role === 'waiting' && window.__waitingRepairable) window.__waitingHealthy = true;
            ports?.[0]?.postMessage({ type: 'skunk:repair-precache', complete: role === 'active' || window.__waitingHealthy, missing: [] });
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

    const activeWorker = createWorker('active', 'activated');
    const registration = {
      installing: null,
      waiting: null,
      active: activeWorker,
      addEventListener: (type, fn) => {
        const list = regListeners.get(type) ?? [];
        list.push(fn);
        regListeners.set(type, list);
      },
      update: async () => {},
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

    window.__installWaiting = () => {
      const workerB = createWorker('waiting', 'installing');
      registration.installing = workerB;
      for (const fn of regListeners.get('updatefound') ?? []) fn();
      registration.installing = null;
      registration.waiting = workerB;
      workerB.setState('installed');
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));

  await page.evaluate(() => window.__installWaiting());
  await page.waitForFunction(() => (
    document.body.textContent.includes('새 버전 설치에 실패했어요.')
    && document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.')
  ));
  assert.equal(await page.getByRole('button', { name: '새 버전 적용하기' }).count(), 0);
  await page.getByRole('button', { name: '업데이트 다시 시도' }).waitFor();
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 0);

  await page.evaluate(() => { window.__waitingRepairable = true; });
  await page.getByRole('button', { name: '업데이트 다시 시도' }).click();
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 0);

  await Promise.all([
    page.waitForNavigation(),
    page.getByRole('button', { name: '새 버전 적용하기' }).click(),
  ]);
});
