import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import viteConfig from '../vite.config.js';

const swSource = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');
const releaseScope = 'https://example.com/app/';

function createMockSw(source, scope) {
  const listeners = new Map();
  const matched = [];
  const cachedResponses = new Map([
    [`${scope}index.html`, 'INDEX_HTML'],
    [`${scope}licenses/third-party-notices.txt`, 'NOTICES_TXT'],
    [`${scope}scan.svg`, 'SCAN_SVG'],
  ]);

  const cache = {
    async match(key) {
      matched.push(key);
      return cachedResponses.get(key) ?? null;
    },
    async addAll() {},
  };

  const selfObj = {
    registration: { scope },
    clients: { async claim() {}, async matchAll() { return []; } },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const context = {
    self: selfObj,
    URL,
    Request,
    Set,
    Map,
    Promise,
    caches: {
      async open() {
        return cache;
      },
      async keys() {
        return [];
      },
      async delete() {
        return true;
      },
    },
    fetch: async () => 'NETWORK_FALLBACK',
  };

  vm.runInNewContext(source, context);
  return { listeners, matched };
}

test('service worker serves app shell only for entry URLs, serves precached static files, and fetches unknown paths from the network', async () => {
  const scope = 'https://example.com/app/';
  const source = await readFile(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const { listeners } = createMockSw(source, scope);
  const fetchHandler = listeners.get('fetch');
  assert.ok(fetchHandler);

  const dispatch = (request) => {
    let responsePromise = null;
    fetchHandler({
      request,
      respondWith(promise) {
        responsePromise = promise;
      },
    });
    return responsePromise;
  };

  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: scope }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}#doc/123` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}index.html` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}?x=1` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}?x=1#doc/123` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}index.html?x=1` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}licenses/third-party-notices.txt` }),
    'NOTICES_TXT',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}licenses/third-party-notices.txt?x=1` }),
    'NOTICES_TXT',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}scan.svg#fragment` }),
    'SCAN_SVG',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'no-cors', url: `${scope}scan.svg` }),
    'SCAN_SVG',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'no-cors', url: `${scope}scan.svg?v=2` }),
    'SCAN_SVG',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}not-found` }),
    'NETWORK_FALLBACK',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}not-found?x=1` }),
    'NETWORK_FALLBACK',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}doc/123` }),
    'NETWORK_FALLBACK',
  );
  assert.equal(
    dispatch({ method: 'POST', mode: 'navigate', url: scope }),
    null,
  );
  assert.equal(
    dispatch({ method: 'GET', mode: 'navigate', url: 'https://other.example/app/' }),
    null,
  );
  assert.equal(
    dispatch({ method: 'GET', mode: 'navigate', url: 'https://other.example/app/scan.svg' }),
    null,
  );
});

test('service worker serves app shell and precached static files at the root scope', async () => {
  const scope = 'https://example.com/';
  const source = await readFile(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const { listeners } = createMockSw(source, scope);
  const fetchHandler = listeners.get('fetch');
  assert.ok(fetchHandler);

  const dispatch = (request) => {
    let responsePromise = null;
    fetchHandler({
      request,
      respondWith(promise) {
        responsePromise = promise;
      },
    });
    return responsePromise;
  };

  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: scope }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}#doc=abc` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}index.html#doc=abc` }),
    'INDEX_HTML',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}licenses/third-party-notices.txt` }),
    'NOTICES_TXT',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}scan.svg?v=2` }),
    'SCAN_SVG',
  );
  assert.equal(
    await dispatch({ method: 'GET', mode: 'navigate', url: `${scope}missing` }),
    'NETWORK_FALLBACK',
  );
});

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function createRelease(version, htmlContent, chunkContent) {
  const chunkFile = `assets/index-${version}.js`;
  const files = ['index.html', chunkFile];
  const hashes = {
    'index.html': sha256(htmlContent),
    [chunkFile]: sha256(chunkContent),
  };
  const revision = sha256(`${version}:${hashes['index.html']}:${hashes[chunkFile]}`).slice(0, 16);
  const source = `const REVISION = ${JSON.stringify(revision)};\nconst FILES = ${JSON.stringify(files)};\nconst HASHES = ${JSON.stringify(hashes)};\n${swSource}`;
  return { revision, source, contents: { 'index.html': htmlContent, [chunkFile]: chunkContent } };
}

function createSwEnv(source, fetchHandler, store = new Map(), { clients = [], beforeCachePut } = {}) {
  const listeners = new Map();
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(url, res) {
          beforeCachePut?.();
          map.set(url, res);
        },
        async match(url) {
          return map.get(url);
        },
      };
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name) {
      return store.delete(name);
    },
  };

  const self = {
    registration: { scope: releaseScope },
    clients: { async claim() {}, async matchAll() { return clients; } },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  vm.runInNewContext(source, {
    self,
    caches,
    fetch: fetchHandler,
    Request,
    URL,
    Set,
    Map,
    Promise,
    Error,
    Uint8Array,
    crypto: globalThis.crypto,
  });

  return {
    async dispatch(type) {
      const fn = listeners.get(type);
      let promise;
      fn({ waitUntil(p) { promise = p; } });
      return promise;
    },
    async fetch(request) {
      let promise;
      listeners.get('fetch')({ request, respondWith(p) { promise = p; } });
      return promise;
    },
    async message(type) {
      let task;
      let reply;
      listeners.get('message')({
        data: { type },
        ports: [{ postMessage(payload) { reply = payload; } }],
        waitUntil(p) { task = p; },
      });
      await task;
      return reply;
    },
  };
}

function makeResponse(body, status = 200) {
  return new Response(body, { status });
}

test('failed installs send only the classified reason and revision to in-scope clients', async (t) => {
  const release = createRelease('diagnostics', '<html></html>', 'console.log("app")');
  const sensitive = 'https://private.example/session?key=secret';
  const scenarios = {
    connection: {
      fetch() { throw new Error(sensitive); },
      rejection: /^Failed to fetch offline files$/,
    },
    quota: {
      beforeCachePut() { throw new DOMException(sensitive, 'QuotaExceededError'); },
      rejection: /^Offline storage quota exceeded$/,
    },
    integrity: {
      fetch() { return makeResponse('mixed release'); },
      rejection: /^Integrity mismatch in offline files$/,
    },
  };
  for (const [code, scenario] of Object.entries(scenarios)) {
    await t.test(code, async () => {
      const messages = [];
      const clients = [
        `${releaseScope}index.html?key=secret`,
        'https://example.com/app-other/index.html',
        'https://other.example/app/index.html',
      ].map((url) => ({
        url,
        postMessage(payload) { messages.push([url, { ...payload }]); },
      }));
      const fetch = scenario.fetch ?? ((request) => makeResponse(release.contents[request.url.slice(releaseScope.length)]));
      const env = createSwEnv(release.source, fetch, new Map(), { clients, beforeCachePut: scenario.beforeCachePut });

      await assert.rejects(() => env.dispatch('install'), { message: scenario.rejection });
      assert.deepEqual(messages, [[clients[0].url, { type: 'skunk:install-failed', code, revision: release.revision }]]);
    });
  }
});

test('precache replies distinguish cached corruption from failed repair and retain the worker revision', async () => {
  const release = createRelease('repair', '<html></html>', 'console.log("app")');
  const store = new Map();
  let failFetch = false;
  const env = createSwEnv(release.source, (request) => {
    if (failFetch) return makeResponse('', 503);
    return makeResponse(release.contents[request.url.slice(releaseScope.length)]);
  }, store);

  await env.dispatch('install');
  const cache = store.get(`skunk-scan:${releaseScope}:${release.revision}`);
  cache.delete(`${releaseScope}index.html`);

  const readReply = async (type) => {
    const { complete, missing, code, revision } = await env.message(type);
    return { complete, missing: [...missing], code, revision };
  };
  assert.deepEqual(await readReply('skunk:precache-status'), {
    complete: false, missing: ['index.html'], code: 'unavailable', revision: release.revision,
  });

  cache.set(`${releaseScope}index.html`, makeResponse('corrupt'));
  assert.deepEqual(await readReply('skunk:precache-status'), {
    complete: false, missing: ['index.html'], code: 'integrity', revision: release.revision,
  });

  failFetch = true;
  assert.deepEqual(await readReply('skunk:repair-precache'), {
    complete: false, missing: ['index.html'], code: 'connection', revision: release.revision,
  });

  failFetch = false;
  assert.deepEqual(await readReply('skunk:repair-precache'), {
    complete: true, missing: [], code: undefined, revision: release.revision,
  });
});

test('sw install rejects mixed release HTML and preserves existing cache', async () => {
  const releaseA = createRelease('A', '<html><script src="assets/index-A.js"></script></html>', 'console.log("A")');
  const releaseB = createRelease('B', '<html><script src="assets/index-B.js"></script></html>', 'console.log("B")');
  const store = new Map();

  const envA = createSwEnv(releaseA.source, async (req) => {
    const path = new URL(req.url).pathname.replace('/app/', '');
    return makeResponse(releaseA.contents[path]);
  }, store);
  await envA.dispatch('install');
  await envA.dispatch('activate');

  const cacheKeyA = `skunk-scan:https://example.com/app/:${releaseA.revision}`;
  assert.equal(store.has(cacheKeyA), true);
  assert.equal(store.get(cacheKeyA).size, 2);

  const envBMixed = createSwEnv(releaseB.source, async (req) => {
    const path = new URL(req.url).pathname.replace('/app/', '');
    if (path === 'index.html') return makeResponse(releaseA.contents['index.html']);
    return makeResponse(releaseB.contents[path]);
  }, store);

  await assert.rejects(() => envBMixed.dispatch('install'), /Integrity mismatch/);

  const cacheKeyB = `skunk-scan:https://example.com/app/:${releaseB.revision}`;
  assert.equal(store.has(cacheKeyB), false, 'partial cache for failed install must be deleted');
  assert.equal(store.has(cacheKeyA), true, 'existing release A cache must be preserved');

  const envB = createSwEnv(releaseB.source, async (req) => {
    const path = new URL(req.url).pathname.replace('/app/', '');
    return makeResponse(releaseB.contents[path]);
  }, store);
  await envB.dispatch('install');
  await envB.dispatch('activate');

  assert.equal(store.has(cacheKeyB), true);
  assert.equal(store.has(cacheKeyA), false);
});

function createPolicyBundle() {
  return {
    'index.html': { type: 'asset', source: '<script type="module" src="./assets/main.js"></script>' },
    'assets/main.js': { type: 'chunk', code: 'console.log("app")' },
    'assets/extension.js': {
      type: 'chunk',
      code: 'export const extension = true;',
      facadeModuleId: '/node_modules/pdf-lib/extension.js',
    },
    'assets/pako.js': {
      type: 'chunk',
      code: 'export const pako = true;',
      facadeModuleId: '/node_modules/pako/index.js',
    },
    'assets/font.ttf': { type: 'asset', name: 'GowunDodum_400Regular.ttf', source: 'font' },
    'assets/model-1.gz': { type: 'asset', name: 'kor.traineddata.gz', source: gzipSync('model 1') },
    'assets/model-2.gz': { type: 'asset', name: 'eng.traineddata.gz', source: gzipSync('model 2') },
    'assets/pdf.worker.min.mjs': { type: 'asset', name: 'pdf.worker.min.mjs', source: 'pdf-worker' },
  };
}

function buildPolicyRelease(bundle) {
  const plugin = viteConfig.plugins.find((entry) => entry.name === 'scanner-offline');
  const emitted = new Map();
  plugin.generateBundle.handler.call({
    emitFile({ fileName, source }) {
      emitted.set(fileName, source);
    },
  }, {}, bundle);

  const source = emitted.get('sw.js');
  return {
    source,
    constant(name) {
      return JSON.parse(source.match(new RegExp(`^const ${name} = (.+);$`, 'm'))[1]);
    },
    async fetch(request) {
      const file = request.url.slice(releaseScope.length);
      const output = bundle[file];
      const body = output?.source ?? output?.code ?? emitted.get(file)
        ?? await readFile(new URL(`../public/${file}`, import.meta.url));
      return makeResponse(body);
    },
  };
}

test('sw revision tracks group membership without changing required or optional files', () => {
  const bundle = createPolicyBundle();
  const a = buildPolicyRelease(bundle);
  const reordered = buildPolicyRelease(Object.fromEntries(Object.entries(bundle).reverse()));
  const b = buildPolicyRelease({
    ...bundle,
    'assets/model-1.gz': { ...bundle['assets/model-1.gz'], name: 'eng.traineddata.gz' },
    'assets/model-2.gz': { ...bundle['assets/model-2.gz'], name: 'kor.traineddata.gz' },
  });

  assert.equal(reordered.constant('REVISION'), a.constant('REVISION'));
  assert.deepEqual(b.constant('HASHES'), a.constant('HASHES'));
  assert.deepEqual(b.constant('FILES'), a.constant('FILES'));
  assert.deepEqual(b.constant('OPTIONAL_FILES'), a.constant('OPTIONAL_FILES'));
  assert.deepEqual(a.constant('OPTIONAL_GROUPS')['ocr-kor'], ['assets/model-1.gz']);
  assert.deepEqual(b.constant('OPTIONAL_GROUPS')['ocr-kor'], ['assets/model-2.gz']);
  assert.deepEqual(a.constant('OPTIONAL_GROUPS')['pdf-import'], ['assets/pdf.worker.min.mjs']);
  assert.notEqual(b.constant('REVISION'), a.constant('REVISION'));
});

test('sw install failure after a policy-only change leaves A usable offline', async () => {
  const bundle = createPolicyBundle();
  const extension = 'assets/extension.js';
  const a = buildPolicyRelease(bundle);
  const b = buildPolicyRelease({
    ...bundle,
    [extension]: { ...bundle[extension], facadeModuleId: '/src/extension.js' },
  });

  assert.deepEqual(b.constant('HASHES'), a.constant('HASHES'));
  assert.ok(a.constant('OPTIONAL_FILES').includes(extension));
  assert.ok(b.constant('FILES').includes(extension));
  const cacheA = `skunk-scan:${releaseScope}:${a.constant('REVISION')}`;
  const cacheB = `skunk-scan:${releaseScope}:${b.constant('REVISION')}`;
  assert.notEqual(cacheB, cacheA);

  const store = new Map();
  const active = createSwEnv(a.source, a.fetch, store);
  await active.dispatch('install');
  await active.dispatch('activate');

  const failed = createSwEnv(b.source, async (request) => (
    request.url === `${releaseScope}${extension}` ? makeResponse('', 503) : b.fetch(request)
  ), store);
  await assert.rejects(() => failed.dispatch('install'), { message: 'Failed to fetch offline files' });
  assert.equal(store.has(cacheB), false);

  const restarted = createSwEnv(a.source, async () => { throw new Error('offline'); }, store);
  const shell = await restarted.fetch({ method: 'GET', mode: 'navigate', url: releaseScope });
  const script = await restarted.fetch({ method: 'GET', url: `${releaseScope}assets/main.js` });
  assert.equal(await shell.text(), bundle['index.html'].source);
  assert.equal(await script.text(), bundle['assets/main.js'].code);

  const recovered = createSwEnv(b.source, b.fetch, store);
  await recovered.dispatch('install');
  assert.equal(store.has(cacheA), true);
  await recovered.dispatch('activate');
  assert.equal(store.has(cacheA), false);
  assert.equal(store.has(cacheB), true);
});
