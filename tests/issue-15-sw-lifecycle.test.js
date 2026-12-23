import { test } from 'node:test';
import { launchChromium } from './launch-chromium.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { storageStatusCopy } from '../src/storage.js';

function createSwHarness(source, scope, initialFiles = {}) {
  const listeners = new Map();
  const cacheMap = new Map();
  let skipWaitingCalled = false;
  let deletedCaches = [];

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
        deletedCaches.push(name);
        return cacheMap.delete(name);
      },
    },
    fetch: (req) => fetchImpl(req),
  };

  vm.runInNewContext(source, context);

  return {
    listeners,
    cacheMap,
    get deletedCaches() {
      return deletedCaches;
    },
    get skipWaitingCalled() {
      return skipWaitingCalled;
    },
    setFetch(fn) {
      fetchImpl = fn;
    },
  };
}

test('transient single-asset failure aborts install and retry succeeds', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const fileA = 'index.html';
  const fileB = 'scan.svg';
  const bodyA = '<html></html>';
  const bodyB = '<svg></svg>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const hashB = createHash('sha256').update(bodyB).digest('hex');

  const source = `
    const REVISION = 'v1';
    const FILES = ${JSON.stringify([fileA, fileB])};
    const HASHES = ${JSON.stringify({ [fileA]: hashA, [fileB]: hashB })};
    ${raw}
  `;

  const harness = createSwHarness(source, scope, {
    [`${scope}${fileA}`]: bodyA,
    [`${scope}${fileB}`]: bodyB,
  });

  let failOnce = true;
  harness.setFetch(async (req) => {
    const url = typeof req === 'string' ? req : req.url;
    if (failOnce && url === `${scope}${fileB}`) {
      failOnce = false;
      return { ok: false, status: 503 };
    }
    const body = url === `${scope}${fileA}` ? bodyA : bodyB;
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
  });

  const installHandler = harness.listeners.get('install');
  let waitPromise;
  await assert.rejects(async () => {
    installHandler({
      waitUntil(p) {
        waitPromise = p;
      },
    });
    await waitPromise;
  });

  assert.ok(harness.deletedCaches.includes(`skunk-scan:${scope}:v1`));

  installHandler({
    waitUntil(p) {
      waitPromise = p;
    },
  });
  await waitPromise;

  const messageHandler = harness.listeners.get('message');
  let replyPayload;
  let msgPromise;
  messageHandler({
    data: { type: 'skunk:precache-status' },
    ports: [{ postMessage(payload) { replyPayload = payload; } }],
    waitUntil(p) {
      msgPromise = p;
    },
  });
  await msgPromise;
  assert.equal(replyPayload.complete, true);
  assert.deepEqual([...replyPayload.missing], []);
});

test('cache loss is detected by precache-status and storageStatusCopy never reports offline-ready', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const fileA = 'index.html';
  const fileB = 'scan.svg';
  const bodyA = '<html></html>';
  const bodyB = '<svg></svg>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const hashB = createHash('sha256').update(bodyB).digest('hex');

  const source = `
    const REVISION = 'v1';
    const FILES = ${JSON.stringify([fileA, fileB])};
    const HASHES = ${JSON.stringify({ [fileA]: hashA, [fileB]: hashB })};
    ${raw}
  `;

  const harness = createSwHarness(source, scope, {
    [`${scope}${fileA}`]: bodyA,
    [`${scope}${fileB}`]: bodyB,
  });

  const installHandler = harness.listeners.get('install');
  let waitPromise;
  installHandler({
    waitUntil(p) {
      waitPromise = p;
    },
  });
  await waitPromise;

  const cache = harness.cacheMap.get(`skunk-scan:${scope}:v1`);
  cache.delete(`${scope}${fileB}`);

  const messageHandler = harness.listeners.get('message');
  let replyPayload;
  let msgPromise;
  messageHandler({
    data: { type: 'skunk:precache-status' },
    ports: [{ postMessage(payload) { replyPayload = payload; } }],
    waitUntil(p) {
      msgPromise = p;
    },
  });
  await msgPromise;

  assert.equal(replyPayload.complete, false);
  assert.deepEqual([...replyPayload.missing], [fileB]);

  const copy = storageStatusCopy({ offlineReady: false, swState: 'failed' });
  assert.equal(copy.canRetrySw, true);
  assert.match(copy.offlineLabel, /실패/);
});

test('waiting update exposes user-controlled apply state and SKIP_WAITING activates', async () => {
  const copy = storageStatusCopy({ offlineReady: true, swState: 'waiting' });
  assert.equal(copy.swUpdateWaiting, true);
  assert.match(copy.offlineLabel, /새 버전/);

  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const bodyA = '<html></html>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const source = `
    const REVISION = 'v2';
    const FILES = ['index.html'];
    const HASHES = { 'index.html': '${hashA}' };
    ${raw}
  `;
  const harness = createSwHarness(source, scope, { [`${scope}index.html`]: bodyA });
  let installWait;
  harness.listeners.get('install')({
    waitUntil(p) {
      installWait = p;
    },
  });
  await installWait;
  const messageHandler = harness.listeners.get('message');
  let msgWait;
  messageHandler({
    data: { type: 'SKIP_WAITING' },
    waitUntil(p) {
      msgWait = p;
    },
  });
  await msgWait;
  assert.equal(harness.skipWaitingCalled, true);
});

test('offline restart serves precached entry when network is unavailable', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const bodyA = '<html>offline-ok</html>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const source = `
    const REVISION = 'v1';
    const FILES = ['index.html'];
    const HASHES = { 'index.html': '${hashA}' };
    ${raw}
  `;
  const harness = createSwHarness(source, scope, { [`${scope}index.html`]: bodyA });

  const installHandler = harness.listeners.get('install');
  let waitPromise;
  installHandler({
    waitUntil(p) {
      waitPromise = p;
    },
  });
  await waitPromise;

  harness.setFetch(async () => {
    throw new Error('Network offline');
  });

  const fetchHandler = harness.listeners.get('fetch');
  let responsePromise;
  fetchHandler({
    request: { method: 'GET', mode: 'navigate', url: scope },
    respondWith(p) {
      responsePromise = p;
    },
  });
  const res = await responsePromise;
  assert.equal(res.ok, true);
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  assert.equal(text, bodyA);
});


test('corrupted precache response fails skunk:precache-status and is repaired by skunk:repair-precache', async () => {
  const scope = 'https://example.com/app/';
  const raw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  const bodyA = '<html>offline-ok</html>';
  const hashA = createHash('sha256').update(bodyA).digest('hex');
  const source = `
    const REVISION = 'v1';
    const FILES = ['index.html'];
    const HASHES = { 'index.html': '${hashA}' };
    ${raw}
  `;
  const harness = createSwHarness(source, scope, { [`${scope}index.html`]: bodyA });
  harness.cacheMap.set(`skunk-scan:${scope}:v1`, new Map([
    [`${scope}index.html`, {
      ok: true,
      status: 200,
      headers: new Map(),
      async arrayBuffer() {
        return Buffer.from('corrupted-body');
      },
      clone() {
        return this;
      },
    }],
  ]));

  const messageHandler = harness.listeners.get('message');
  const statusReply = await new Promise((resolve) => {
    let waitPromise;
    messageHandler({
      data: { type: 'skunk:precache-status' },
      ports: [{ postMessage: resolve }],
      waitUntil(p) {
        waitPromise = p;
      },
    });
    void waitPromise;
  });
  assert.equal(statusReply.complete, false);
  assert.deepEqual([...statusReply.missing], ['index.html']);

  const repairReply = await new Promise((resolve) => {
    let waitPromise;
    messageHandler({
      data: { type: 'skunk:repair-precache' },
      ports: [{ postMessage: resolve }],
      waitUntil(p) {
        waitPromise = p;
      },
    });
    void waitPromise;
  });
  assert.equal(repairReply.complete, true);
  assert.deepEqual([...repairReply.missing], []);
});

async function launchWithServerCleanup(t, server, launch) {
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  });
  browser = await launch();
  return browser;
}

test('browser launch failure preserves the error and releases the server port', async () => {
  const { createServer } = await import('node:http');
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const launchError = new Error('browser launch failed');
  let cleanup;
  try {
    await assert.rejects(
      launchWithServerCleanup({ after: (fn) => { cleanup = fn; } }, server, async () => { throw launchError; }),
      (error) => error === launchError,
    );
  } finally {
    if (cleanup) await cleanup();
    else await new Promise((resolve) => server.close(resolve));
  }
  assert.ok(cleanup);
  const replacement = createServer();
  await new Promise((resolve, reject) => {
    replacement.once('error', reject);
    replacement.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => replacement.close((error) => error ? reject(error) : resolve()));
});

test('E2E: retry-sw repairs missing precache and redundant update keeps offline readiness with failure notice', { timeout: 45_000 }, async (t) => {
  const { createServer } = await import('node:http');
  const { extname, resolve } = await import('node:path');
  const distDir = resolve(process.cwd(), 'dist');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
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
  const browser = await launchWithServerCleanup(t, server, launchChromium);

  const context = await browser.newContext();
  await context.addInitScript(() => {
    let precacheComplete = false;
    const regListeners = new Map();
    const workerListeners = new Map();
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: precacheComplete, missing: precacheComplete ? [] : ['index.html'] });
        } else if (msg?.type === 'skunk:repair-precache') {
          precacheComplete = true;
          ports?.[0]?.postMessage({ type: 'skunk:repair-precache', complete: true, missing: [] });
        }
      },
    };
    const installingWorker = {
      state: 'installing',
      addEventListener: (type, fn) => {
        const list = workerListeners.get(type) ?? [];
        list.push(fn);
        workerListeners.set(type, list);
      },
    };
    const registration = {
      installing: null,
      waiting: null,
      active: activeWorker,
      addEventListener: (type, fn) => {
        const list = regListeners.get(type) ?? [];
        list.push(fn);
        regListeners.set(type, list);
      },
    };
    window.__triggerFailedUpdate = () => {
      registration.installing = installingWorker;
      for (const fn of regListeners.get('updatefound') ?? []) fn();
      installingWorker.state = 'redundant';
      registration.installing = null;
      for (const fn of workerListeners.get('statechange') ?? []) fn();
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
  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).waitFor();
  await page.getByRole('button', { name: '오프라인 설치 다시 시도' }).click();
  await page.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));

  await page.evaluate(() => window.__triggerFailedUpdate());
  await page.waitForFunction(() => (
    document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.')
    && document.body.textContent.includes('새 버전 설치에 실패했어요.')
  ));
  assert.equal(await page.evaluate(() => document.body.textContent.includes('설치하는 중이에요')), false);
});

test('E2E: two-tab update waiting reloads only the tab that clicks apply', { timeout: 45_000 }, async (t) => {
  const { createServer } = await import('node:http');
  const { extname, resolve } = await import('node:path');
  const distDir = resolve(process.cwd(), 'dist');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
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
  const browser = await launchWithServerCleanup(t, server, launchChromium);

  const context = await browser.newContext();
  await context.addInitScript(() => {
    const swListeners = new Map();
    const channel = new BroadcastChannel('test-sw-sync');
    window.registrationMessages = [];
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
        } else if (msg?.type === 'skunk:client-register') {
          window.registrationMessages.push(msg.revision);
        } else if (msg?.type === 'SKIP_WAITING') {
          channel.postMessage('controllerchange');
          applyControllerChange();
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
    function applyControllerChange() {
      registration.waiting = null;
      registration.active = waitingWorker;
      serviceWorker.controller = waitingWorker;
      for (const fn of swListeners.get('controllerchange') ?? []) fn();
    }
    channel.onmessage = () => {
      applyControllerChange();
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const tab1 = await context.newPage();
  const tab2 = await context.newPage();
  await tab1.goto(`http://127.0.0.1:${port}/`);
  await tab2.goto(`http://127.0.0.1:${port}/`);

  await tab1.getByRole('button', { name: '새 버전 적용하기' }).waitFor();
  await tab2.getByRole('button', { name: '새 버전 적용하기' }).waitFor();

  await tab2.evaluate(() => { window.__tab2Alive = true; });
  await Promise.all([
    tab1.waitForEvent('load'),
    tab1.getByRole('button', { name: '새 버전 적용하기' }).click(),
  ]);

  await tab2.waitForFunction(() => document.querySelector('[data-storage-message]')?.textContent.includes('다른 탭에서 새 버전이 적용되었어요'));
  await tab2.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));
  assert.equal(await tab2.getByRole('button', { name: '새 버전 적용하기' }).count(), 0);
  assert.equal(await tab2.evaluate(() => window.__tab2Alive), true);
  const registrations = await tab2.evaluate(() => {
    const first = window.registrationMessages.at(-1);
    const start = window.registrationMessages.length;
    window.dispatchEvent(new Event('focus'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    return { first, later: window.registrationMessages.slice(start) };
  });
  assert.match(registrations.first, /^[0-9a-f]{16}$/);
  assert.deepEqual(registrations.later, [registrations.first, registrations.first]);
});

test('E2E: initial clients.claim controllerchange does not show other-tab update notice', { timeout: 45_000 }, async (t) => {
  const { createServer } = await import('node:http');
  const { extname, resolve } = await import('node:path');
  const distDir = resolve(process.cwd(), 'dist');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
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
  const browser = await launchWithServerCleanup(t, server, launchChromium);

  const context = await browser.newContext();
  await context.addInitScript(() => {
    const swListeners = new Map();
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status') {
          ports?.[0]?.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
        }
      },
    };
    const registration = {
      installing: null,
      waiting: null,
      active: activeWorker,
      addEventListener: () => {},
    };
    const serviceWorker = {
      controller: null,
      register: async () => registration,
      addEventListener: (type, fn) => {
        const list = swListeners.get(type) ?? [];
        list.push(fn);
        swListeners.set(type, list);
      },
    };
    window.__claimController = () => {
      serviceWorker.controller = activeWorker;
      for (const fn of swListeners.get('controllerchange') ?? []) fn();
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: serviceWorker,
    });
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));
  await page.evaluate(() => window.__claimController());
  await page.waitForFunction(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.'));
  const message = await page.evaluate(() => document.querySelector('[data-storage-message]')?.textContent ?? '');
  assert.equal(message.includes('다른 탭에서 새 버전이 적용되었어요'), false);
});

test('E2E: stale precache verification does not overwrite newer installing state', { timeout: 45_000 }, async (t) => {
  const { createServer } = await import('node:http');
  const { extname, resolve } = await import('node:path');
  const distDir = resolve(process.cwd(), 'dist');
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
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
  const browser = await launchWithServerCleanup(t, server, launchChromium);

  const context = await browser.newContext();
  await context.addInitScript(() => {
    const regListeners = new Map();
    const pendingPorts = [];
    const activeWorker = {
      state: 'activated',
      postMessage: (msg, ports) => {
        if (msg?.type === 'skunk:precache-status' && ports?.[0]) {
          pendingPorts.push(ports[0]);
        }
      },
    };
    const installingWorker = {
      state: 'installing',
      addEventListener: () => {},
    };
    const registration = {
      installing: null,
      waiting: null,
      active: activeWorker,
      addEventListener: (type, fn) => {
        const list = regListeners.get(type) ?? [];
        list.push(fn);
        regListeners.set(type, list);
      },
    };
    window.__startUpdate = () => {
      registration.installing = installingWorker;
      for (const fn of regListeners.get('updatefound') ?? []) fn();
    };
    window.__resolvePendingVerification = () => {
      for (const port of pendingPorts.splice(0)) {
        port.postMessage({ type: 'skunk:precache-status', complete: true, missing: [] });
      }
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
  await page.evaluate(() => window.__startUpdate());
  await page.waitForFunction(() => document.body.textContent.includes('설치하는 중이에요'));
  await page.evaluate(() => window.__resolvePendingVerification());
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.body.textContent.includes('설치하는 중이에요')), true);
  assert.equal(await page.evaluate(() => document.body.textContent.includes('앱 파일을 오프라인으로 다시 열 준비가 됐어요.')), false);
});
