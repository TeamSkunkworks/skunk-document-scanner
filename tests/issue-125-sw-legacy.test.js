import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const scope = 'https://example.com/app/';
const swSource = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function makeRelease(revision, marker) {
  const contents = {
    'index.html': `${marker}-HTML`,
    [`assets/output-${marker}.js`]: `${marker}-OUTPUT`,
    'assets/stable.txt': `${marker}-STABLE`,
    [`assets/model-${marker}.gz`]: `${marker}-MODEL`,
  };
  const files = ['index.html', `assets/output-${marker}.js`, 'assets/stable.txt'];
  const optionalFiles = [`assets/model-${marker}.gz`];
  const hashes = Object.fromEntries(Object.entries(contents).map(([file, body]) => [file, sha256(body)]));
  const source = [
    `const REVISION = ${JSON.stringify(revision)};`,
    `const FILES = ${JSON.stringify(files)};`,
    `const OPTIONAL_FILES = ${JSON.stringify(optionalFiles)};`,
    `const OPTIONAL_GROUPS = ${JSON.stringify({ 'ocr-kor': optionalFiles, 'ocr-eng': optionalFiles, 'pdf-searchable': optionalFiles })};`,
    `const HASHES = ${JSON.stringify(hashes)};`,
    swSource,
  ].join('\n');
  return { revision, marker, contents, files, optionalFiles, source };
}

function createEnv(release, store, clientsState, network) {
  const listeners = new Map();
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(key, response) {
          map.set(typeof key === 'string' ? key : key.url, response);
        },
        async match(key) {
          const response = map.get(typeof key === 'string' ? key : key.url);
          return response?.clone ? response.clone() : response ?? null;
        },
        async keys() {
          return [...map.keys()].map((url) => ({ url }));
        },
        async delete(key) {
          return map.delete(typeof key === 'string' ? key : key.url);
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
    registration: { scope },
    clients: {
      async claim() {},
      async matchAll() {
        if (clientsState.unavailable) throw new Error('client enumeration failed');
        return clientsState.list.map((id) => ({ id, type: 'window', url: scope }));
      },
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };
  const fetchImpl = async (request) => {
    if (network.offline) throw new Error('offline');
    const url = typeof request === 'string' ? request : request.url;
    const relative = new URL(url).pathname.replace('/app/', '');
    const body = network.contents[relative];
    return body === undefined ? new Response('missing', { status: 404 }) : new Response(body);
  };
  vm.runInNewContext(release.source, {
    self,
    caches,
    fetch: fetchImpl,
    Request,
    Response,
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
      let promise;
      listeners.get(type)({ waitUntil(p) { promise = p; } });
      return promise;
    },
    async message(data, sourceId) {
      let promise;
      listeners.get('message')({
        data,
        source: sourceId ? { id: sourceId } : undefined,
        ports: [{ postMessage() {} }],
        waitUntil(p) { promise = p; },
      });
      return promise;
    },
    async fetchUrl(url, { mode = 'no-cors', clientId = '', resultingClientId = '' } = {}) {
      let promise = null;
      listeners.get('fetch')({
        request: { method: 'GET', mode, url },
        clientId,
        resultingClientId,
        respondWith(p) { promise = p; },
      });
      return promise ? await promise : null;
    },
  };
}

async function installRelease(release, store, clientsState) {
  const network = { contents: release.contents, offline: false };
  const env = createEnv(release, store, clientsState, network);
  await env.dispatch('install');
  return { env, network };
}

test('B keeps A caches and prepared optional files for an open A tab, then cleans up when only B tabs remain', async () => {
  const releaseA = makeRelease('rev-a', 'A');
  const releaseB = makeRelease('rev-b', 'B');
  const store = new Map();
  const clientsState = { list: [] };
  const cacheA = `skunk-scan:${scope}:rev-a`;
  const cacheB = `skunk-scan:${scope}:rev-b`;
  const optionalCache = `skunk-scan:${scope}:optional`;
  const modelAUrl = `${scope}assets/model-A.gz`;
  const outputAUrl = `${scope}assets/output-A.js`;
  const outputBUrl = `${scope}assets/output-B.js`;
  const stableUrl = `${scope}assets/stable.txt`;

  const a = await installRelease(releaseA, store, clientsState);
  await a.env.dispatch('activate');
  store.get(optionalCache).set(modelAUrl, new Response('A-MODEL'));

  const b = await installRelease(releaseB, store, clientsState);
  clientsState.list = ['tab-a'];
  await b.env.dispatch('activate');
  assert.equal(store.has(cacheA), true);
  assert.equal(store.get(optionalCache).has(modelAUrl), true);

  b.network.offline = true;

  const navigation = await b.env.fetchUrl(scope, { mode: 'navigate', resultingClientId: 'tab-b' });
  assert.equal(await navigation.text(), 'B-HTML');
  assert.equal(await (await b.env.fetchUrl(stableUrl, { clientId: 'tab-a' })).text(), 'A-STABLE');
  assert.equal(await (await b.env.fetchUrl(outputAUrl, { clientId: 'tab-a' })).text(), 'A-OUTPUT');
  assert.equal(await (await b.env.fetchUrl(stableUrl, { clientId: 'tab-a' })).text(), 'A-STABLE');
  assert.equal(await (await b.env.fetchUrl(modelAUrl, { clientId: 'tab-a' })).text(), 'A-MODEL');
  assert.equal(await (await b.env.fetchUrl(outputBUrl, { clientId: 'tab-b' })).text(), 'B-OUTPUT');
  assert.equal(await (await b.env.fetchUrl(stableUrl, { clientId: 'tab-b' })).text(), 'B-STABLE');

  clientsState.list = ['tab-a', 'tab-b'];
  await b.env.message({ type: 'skunk:client-register', revision: releaseA.revision }, 'tab-a');
  await b.env.message({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.equal(store.has(cacheA), true);
  assert.equal(store.get(optionalCache).has(modelAUrl), true);

  clientsState.list = ['tab-b'];
  await b.env.message({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.equal(store.has(cacheA), false);
  assert.equal(store.has(cacheB), true);
  assert.equal(store.get(optionalCache).has(modelAUrl), false);
  await assert.rejects(() => b.env.fetchUrl(outputAUrl, { clientId: 'tab-b' }), /offline/);
});

test('B deletes previous caches on activate when no window client remains', async () => {
  const releaseA = makeRelease('rev-a', 'A');
  const releaseB = makeRelease('rev-b', 'B');
  const store = new Map();
  const clientsState = { list: [] };
  const cacheA = `skunk-scan:${scope}:rev-a`;
  const optionalCache = `skunk-scan:${scope}:optional`;
  const modelAUrl = `${scope}assets/model-A.gz`;

  const a = await installRelease(releaseA, store, clientsState);
  await a.env.dispatch('activate');
  store.get(optionalCache).set(modelAUrl, new Response('A-MODEL'));

  const b = await installRelease(releaseB, store, clientsState);
  await b.env.dispatch('activate');
  assert.equal(store.has(cacheA), false);
  assert.equal(store.get(optionalCache).has(modelAUrl), false);
});

test('a later release does not guess between conflicting older revisions', async () => {
  const store = new Map();
  const clientsState = { list: ['tab-a', 'tab-b'] };
  await installRelease(makeRelease('rev-a', 'A'), store, clientsState);
  await installRelease(makeRelease('rev-b', 'B'), store, clientsState);
  const c = await installRelease(makeRelease('rev-c', 'C'), store, clientsState);
  await c.env.dispatch('activate');
  c.network.offline = true;

  const stableUrl = `${scope}assets/stable.txt`;
  await assert.rejects(() => c.env.fetchUrl(stableUrl, { clientId: 'tab-b' }), /Ambiguous legacy resource/);
  assert.equal(await (await c.env.fetchUrl(`${scope}assets/output-B.js`, { clientId: 'tab-b' })).text(), 'B-OUTPUT');
  assert.equal(await (await c.env.fetchUrl(stableUrl, { clientId: 'tab-b' })).text(), 'B-STABLE');
  await assert.rejects(() => c.env.fetchUrl(`${scope}assets/output-A.js`, { clientId: 'tab-b' }), /offline/);
  await c.env.message({ type: 'skunk:client-register', revision: 'rev-a' }, 'tab-a');
  assert.equal(await (await c.env.fetchUrl(stableUrl, { clientId: 'tab-a' })).text(), 'A-STABLE');
});

test('activation preserves legacy files when window clients cannot be listed', async () => {
  const store = new Map();
  const clientsState = { list: [], unavailable: true };
  await installRelease(makeRelease('rev-a', 'A'), store, clientsState);
  const b = await installRelease(makeRelease('rev-b', 'B'), store, clientsState);
  await b.env.dispatch('activate');
  b.network.offline = true;
  assert.equal(await (await b.env.fetchUrl(`${scope}assets/output-A.js`, { clientId: 'tab-a' })).text(), 'A-OUTPUT');
});

test('client revision mappings survive service worker restarts across conflicting legacy caches', async () => {
  const store = new Map();
  const clientsState = { list: ['tab-a', 'tab-b', 'tab-c'] };
  const releaseA = makeRelease('rev-a', 'A');
  const releaseB = makeRelease('rev-b', 'B');
  const releaseC = makeRelease('rev-c', 'C');

  await installRelease(releaseA, store, clientsState);
  await installRelease(releaseB, store, clientsState);
  const c = await installRelease(releaseC, store, clientsState);
  await c.env.dispatch('activate');
  c.network.offline = true;

  const stableUrl = `${scope}assets/stable.txt`;
  await c.env.message({ type: 'skunk:client-register', revision: 'rev-a' }, 'tab-a');
  assert.equal(await (await c.env.fetchUrl(`${scope}assets/output-B.js`, { clientId: 'tab-b' })).text(), 'B-OUTPUT');
  assert.equal(await (await c.env.fetchUrl(scope, { mode: 'navigate', resultingClientId: 'tab-c' })).text(), 'C-HTML');

  const restartedC = createEnv(releaseC, store, clientsState, { contents: releaseC.contents, offline: true });
  assert.equal(await (await restartedC.fetchUrl(stableUrl, { clientId: 'tab-a' })).text(), 'A-STABLE');
  assert.equal(await (await restartedC.fetchUrl(stableUrl, { clientId: 'tab-b' })).text(), 'B-STABLE');
  assert.equal(await (await restartedC.fetchUrl(stableUrl, { clientId: 'tab-c' })).text(), 'C-STABLE');
});
