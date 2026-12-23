import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import vm from 'node:vm';
import { launchChromium } from './launch-chromium.js';
import { storageStatusCopy } from '../src/storage.js';

function createSwHarness(source, scope, initialFiles = {}) {
  const listeners = new Map();
  const cacheMap = new Map();
  let skipWaitingCalled = false;

  const getCache = (name) => {
    if (!cacheMap.has(name)) cacheMap.set(name, new Map());
    const store = cacheMap.get(name);
    return {
      async match(key) {
        return store.get(key) ?? null;
      },
      async put(key, value) {
        store.set(key, value);
      },
      async keys() {
        return [...store.keys()];
      },
      async delete(key) {
        return store.delete(key);
      },
    };
  };

  let fetchImpl = async (req) => {
    const url = typeof req === 'string' ? req : req.url;
    if (url in initialFiles) {
      const body = initialFiles[url];
      return {
        ok: true,
        status: 200,
        clone() {
          return this;
        },
        async arrayBuffer() {
          return Buffer.from(body);
        },
      };
    }
    return { ok: false, status: 404 };
  };

  const selfObj = {
    registration: { scope },
    clients: { async claim() {}, async matchAll() { return []; } },
    skipWaiting() {
      skipWaitingCalled = true;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const context = {
    self: selfObj,
    URL,
    Request: class Request {
      constructor(url, init = {}) {
        this.url = url;
        this.method = init.method ?? 'GET';
      }
    },
    Set,
    Map,
    Promise,
    crypto: {
      subtle: {
        async digest(algo, buf) {
          assert.equal(algo, 'SHA-256');
          return createHash('sha256').update(Buffer.from(buf)).digest();
        },
      },
    },
    caches: {
      async open(name) {
        return getCache(name);
      },
      async keys() {
        return [...cacheMap.keys()];
      },
      async delete(name) {
        return cacheMap.delete(name);
      },
    },
    fetch: (req) => fetchImpl(req),
  };

  vm.runInNewContext(source, context);

  return {
    listeners,
    cacheMap,
    get skipWaitingCalled() {
      return skipWaitingCalled;
    },
  };
}

async function launchDistServer(t) {
  const distDir = resolve(process.cwd(), 'dist');
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json',
    '.txt': 'text/plain; charset=utf-8',
  };
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const filePath = resolve(distDir, pathname === '/' ? 'index.html' : pathname.slice(1));
    try {
      const data = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': mime[extname(filePath)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await new Promise((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
        server.closeAllConnections();
      });
    }
  });
  browser = await launchChromium();
  return { browser, port };
}

test('SKIP_WAITING refuses activation when waiting precache is incomplete and activates after repair', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const fileA = 'index.html';
  const fileB = 'scan.svg';
  const bodyA = '<html>v2</html>';
  const bodyB = '<svg>v2</svg>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const hashB = createHash('sha256').update(bodyB).digest('hex');

  const source = `
    const REVISION = 'v2';
    const FILES = ${JSON.stringify([fileA, fileB])};
    const HASHES = ${JSON.stringify({ [fileA]: hashA, [fileB]: hashB })};
    ${raw}
  `;

  const harness = createSwHarness(source, scope, {
    [`${scope}${fileA}`]: bodyA,
    [`${scope}${fileB}`]: bodyB,
  });

  let installWait;
  harness.listeners.get('install')({
    waitUntil(p) {
      installWait = p;
    },
  });
  await installWait;

  harness.cacheMap.get(`skunk-scan:${scope}:v2`).delete(`${scope}${fileB}`);

  const messageHandler = harness.listeners.get('message');
  let blockedReply;
  let blockedWait;
  messageHandler({
    data: { type: 'SKIP_WAITING' },
    ports: [{ postMessage(payload) { blockedReply = payload; } }],
    waitUntil(p) {
      blockedWait = p;
    },
  });
  await blockedWait;

  assert.equal(harness.skipWaitingCalled, false);
  assert.equal(blockedReply.applied, false);
  assert.deepEqual([...blockedReply.missing], [fileB]);

  let repairReply;
  let repairWait;
  messageHandler({
    data: { type: 'skunk:repair-precache' },
    ports: [{ postMessage(payload) { repairReply = payload; } }],
    waitUntil(p) {
      repairWait = p;
    },
  });
  await repairWait;
  assert.equal(repairReply.complete, true);

  let appliedReply;
  let appliedWait;
  messageHandler({
    data: { type: 'SKIP_WAITING' },
    ports: [{ postMessage(payload) { appliedReply = payload; } }],
    waitUntil(p) {
      appliedWait = p;
    },
  });
  await appliedWait;

  assert.equal(harness.skipWaitingCalled, true);
  assert.equal(appliedReply.applied, true);
  assert.deepEqual([...appliedReply.missing], []);
});

test('storageStatusCopy hides apply button and keeps current offline readiness when waiting verification fails', () => {
  const copy = storageStatusCopy({ offlineReady: true, swState: 'failed' });
  assert.equal(copy.swUpdateWaiting, false);
  assert.equal(copy.canRetrySw, true);
  assert.match(copy.offlineLabel, /실패/);
  assert.match(copy.offlineLabel, /현재 버전/);
});

test('E2E: incomplete waiting worker is not shown as ready to apply and applies only after repair', { timeout: 45_000 }, async (t) => {
  const { browser, port } = await launchDistServer(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const swListeners = new Map();
    let waitingComplete = false;
    window.__skipWaitingCalls = 0;
    window.__waitingRepairCalls = 0;

    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const waitingWorker = {
      state: 'installed',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({
            type: 'skunk:precache-status',
            complete: waitingComplete,
            missing: waitingComplete ? [] : ['scan.svg'],
          });
        } else if (msg?.type === 'skunk:repair-precache') {
          window.__waitingRepairCalls += 1;
          waitingComplete = true;
          ports?.[0]?.postMessage({ type: 'skunk:repair-precache', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          window.__skipWaitingCalls += 1;
          registration.waiting = null;
          registration.active = waitingWorker;
          serviceWorker.controller = waitingWorker;
          for (const fn of swListeners.get('controllerchange') ?? []) fn();
        }
      },
    };
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener: () => {},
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
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새 버전 적용하기' }).count(), 0);
  assert.equal(await page.evaluate(() => document.body.textContent.includes('현재 버전은 오프라인으로 계속 사용할 수 있어요')), true);

  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).click();
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  assert.equal(await page.evaluate(() => window.__waitingRepairCalls), 1);
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 0);

  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: '새 버전 적용하기' }).click(),
  ]);
});

test('E2E: apply button delegates verification to SKIP_WAITING and refuses to apply if cache becomes incomplete', { timeout: 45_000 }, async (t) => {
  const { browser, port } = await launchDistServer(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    let waitingComplete = true;
    window.__skipWaitingCalls = 0;
    window.__waitingVerifyCalls = 0;
    window.__breakWaitingCache = () => {
      waitingComplete = false;
    };

    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const waitingWorker = {
      state: 'installed',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          window.__waitingVerifyCalls += 1;
          ports?.[0]?.postMessage({
            type: 'skunk:precache-status',
            complete: waitingComplete,
            missing: waitingComplete ? [] : ['scan.svg'],
          });
        } else if (msg?.type === 'SKIP_WAITING') {
          window.__skipWaitingCalls += 1;
          ports?.[0]?.postMessage({
            type: 'SKIP_WAITING',
            applied: waitingComplete,
            missing: waitingComplete ? [] : ['scan.svg'],
          });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener: () => {},
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: activeWorker,
        register: async () => registration,
        addEventListener: () => {},
      },
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();

  const verifyCallsBeforeClick = await page.evaluate(() => window.__waitingVerifyCalls);
  await page.evaluate(() => window.__breakWaitingCache());
  await page.getByRole('button', { name: '새 버전 적용하기' }).click();

  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새 버전 적용하기' }).count(), 0);
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 1);
  assert.equal(await page.evaluate(() => window.__waitingVerifyCalls), verifyCallsBeforeClick);
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-storage-message]')?.textContent.includes('완전하지 않아 적용하지 않았어요')),
    true,
  );
});

test('E2E: service worker refusal of SKIP_WAITING restores the retry flow instead of hanging', { timeout: 45_000 }, async (t) => {
  const { browser, port } = await launchDistServer(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__skipWaitingCalls = 0;
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const waitingWorker = {
      state: 'installed',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          window.__skipWaitingCalls += 1;
          ports?.[0]?.postMessage({ type: 'SKIP_WAITING', applied: false, missing: ['scan.svg'] });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener: () => {},
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: activeWorker,
        register: async () => registration,
        addEventListener: () => {},
      },
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  await page.getByRole('button', { name: '새 버전 적용하기' }).click();

  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새 버전 적용하기' }).count(), 0);
  assert.equal(await page.evaluate(() => window.__skipWaitingCalls), 1);
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-storage-message]')?.textContent.includes('완전하지 않아 적용하지 않았어요')),
    true,
  );
  assert.equal(page.url(), `http://127.0.0.1:${port}/`);
});

test('E2E: unresponsive waiting worker keeps apply entry point and distinguishes timeout from incomplete cache', { timeout: 45_000 }, async (t) => {
  const { browser, port } = await launchDistServer(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    let throwOnVerify = true;
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const waitingWorker = {
      state: 'installed',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          if (throwOnVerify) throw new Error('unresponsive');
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          throw new Error('skip-waiting-unresponsive');
        }
      },
    };
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener: () => {},
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: activeWorker,
        register: async () => registration,
        addEventListener: () => {},
      },
    });
    window.__allowWaitingVerify = () => {
      throwOnVerify = false;
    };
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();

  await page.getByRole('button', { name: '새 버전 적용하기' }).click();
  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-storage-message]')?.textContent.includes('응답이 시간 내에 오지 않아 적용하지 않았어요')),
    true,
  );
});

test('E2E: unresponsive SKIP_WAITING shows timeout message instead of incomplete cache message', { timeout: 45_000 }, async (t) => {
  const { browser, port } = await launchDistServer(t);
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const waitingWorker = {
      state: 'installed',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        } else if (msg?.type === 'SKIP_WAITING') {
          throw new Error('skip-waiting-unresponsive');
        }
      },
    };
    const registration = {
      installing: null,
      waiting: waitingWorker,
      active: activeWorker,
      addEventListener: () => {},
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: activeWorker,
        register: async () => registration,
        addEventListener: () => {},
      },
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  await page.getByRole('button', { name: '새 버전 적용하기' }).click();
  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  assert.equal(
    await page.evaluate(() => document.querySelector('[data-storage-message]')?.textContent.includes('응답이 시간 내에 오지 않아 적용하지 않았어요')),
    true,
  );
});

test('SKIP_WAITING without MessageChannel self-repairs incomplete precache before activating', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const fileA = 'index.html';
  const fileB = 'scan.svg';
  const bodyA = '<html>v2</html>';
  const bodyB = '<svg>v2</svg>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const hashB = createHash('sha256').update(bodyB).digest('hex');

  const source = `
    const REVISION = 'v2';
    const FILES = ${JSON.stringify([fileA, fileB])};
    const HASHES = ${JSON.stringify({ [fileA]: hashA, [fileB]: hashB })};
    ${raw}
  `;

  const harness = createSwHarness(source, scope, {
    [`${scope}${fileA}`]: bodyA,
    [`${scope}${fileB}`]: bodyB,
  });

  let installWait;
  harness.listeners.get('install')({
    waitUntil(p) {
      installWait = p;
    },
  });
  await installWait;

  harness.cacheMap.get(`skunk-scan:${scope}:v2`).delete(`${scope}${fileB}`);

  const messageHandler = harness.listeners.get('message');
  let legacyWait;
  messageHandler({
    data: { type: 'SKIP_WAITING' },
    waitUntil(p) {
      legacyWait = p;
    },
  });
  await legacyWait;

  assert.equal(harness.skipWaitingCalled, true);
  assert.equal(harness.cacheMap.get(`skunk-scan:${scope}:v2`).has(`${scope}${fileB}`), true);
});
