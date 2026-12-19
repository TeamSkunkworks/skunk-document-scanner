import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const scope = 'https://example.com/app/';
const swSource = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function requestUrl(value) {
  return typeof value === 'string' ? value : value.url;
}

function createRelease(revision, coreContents, optionalContents, groups) {
  const hashes = {};
  for (const [file, content] of [...Object.entries(coreContents), ...Object.entries(optionalContents)]) {
    hashes[file] = sha256(content);
  }
  return {
    revision,
    files: Object.keys(coreContents),
    optionalFiles: Object.keys(optionalContents),
    groups,
    hashes,
    contents: { ...coreContents, ...optionalContents },
  };
}

function createSwEnv(release, fetchImpl, store = new Map(), puts = []) {
  const listeners = new Map();
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(key, response) {
          const url = requestUrl(key);
          puts.push({ cache: name, url });
          map.set(url, response);
        },
        async match(key) {
          return map.get(requestUrl(key)) ?? null;
        },
        async keys() {
          return [...map.keys()].map((url) => ({ url }));
        },
        async delete(key) {
          return map.delete(requestUrl(key));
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
    clients: { async claim() {}, async matchAll() { return []; } },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };
  const code = [
    `const REVISION = ${JSON.stringify(release.revision)};`,
    `const FILES = ${JSON.stringify(release.files)};`,
    `const OPTIONAL_FILES = ${JSON.stringify(release.optionalFiles)};`,
    `const OPTIONAL_GROUPS = ${JSON.stringify(release.groups)};`,
    'const DECODED_HASHES = {};',
    `const HASHES = ${JSON.stringify(release.hashes)};`,
    swSource,
  ].join('\n');
  vm.runInNewContext(code, {
    self,
    caches,
    fetch: fetchImpl,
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
    store,
    puts,
    async dispatch(type) {
      let promise;
      listeners.get(type)({ waitUntil(p) { promise = p; } });
      return promise;
    },
    async fetchRequest(request) {
      let promise = null;
      listeners.get('fetch')({
        request,
        respondWith(p) { promise = p; },
      });
      return promise ? await promise : null;
    },
  };
}

test('install skips cache.put for already verified optional files and migrates only from previous caches', async () => {
  const core = { 'index.html': '<html>app</html>', 'assets/index.js': 'console.log(1)' };
  const optional = {
    'assets/kor.traineddata.gz': 'kor-model',
    'assets/GowunDodum.ttf': 'pdf-font',
    'assets/eng.traineddata.gz': 'eng-model',
  };
  const groups = {
    'ocr-kor': ['assets/kor.traineddata.gz'],
    'ocr-eng': ['assets/eng.traineddata.gz'],
    'pdf-searchable': ['assets/GowunDodum.ttf'],
  };
  const release = createRelease('rev-2', core, optional, groups);
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  const oldCacheName = `skunk-scan:${scope}:rev-1`;
  const korUrl = `${scope}assets/kor.traineddata.gz`;
  const fontUrl = `${scope}assets/GowunDodum.ttf`;
  const engUrl = `${scope}assets/eng.traineddata.gz`;

  const store = new Map([
    [optionalCacheName, new Map([
      [korUrl, new Response('kor-model')],
      [fontUrl, new Response('corrupted-font')],
    ])],
    [oldCacheName, new Map([
      [fontUrl, new Response('pdf-font')],
      [engUrl, new Response('eng-model')],
    ])],
  ]);

  const puts = [];
  const env = createSwEnv(release, async (req) => {
    const relative = new URL(requestUrl(req)).pathname.replace('/app/', '');
    return new Response(release.contents[relative] ?? 'missing', {
      status: release.contents[relative] === undefined ? 404 : 200,
    });
  }, store, puts);

  await env.dispatch('install');

  const optionalPuts = puts.filter((entry) => entry.cache === optionalCacheName).map((entry) => entry.url);
  assert.equal(optionalPuts.includes(korUrl), false);
  assert.deepEqual(optionalPuts.sort(), [engUrl, fontUrl].sort());
  assert.equal(await store.get(optionalCacheName).get(korUrl).text(), 'kor-model');
  assert.equal(await store.get(optionalCacheName).get(fontUrl).text(), 'pdf-font');
  assert.equal(await store.get(optionalCacheName).get(engUrl).text(), 'eng-model');
});

test('install does not rewrite a corrupted optional file when no valid previous cache copy exists', async () => {
  const core = { 'index.html': '<html>app</html>' };
  const optional = { 'assets/GowunDodum.ttf': 'pdf-font' };
  const groups = { 'pdf-searchable': ['assets/GowunDodum.ttf'] };
  const release = createRelease('rev-2', core, optional, groups);
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  const fontUrl = `${scope}assets/GowunDodum.ttf`;

  const store = new Map([
    [optionalCacheName, new Map([[fontUrl, new Response('corrupted-font')]])],
  ]);

  const puts = [];
  const env = createSwEnv(release, async () => new Response('<html>app</html>'), store, puts);

  await env.dispatch('install');

  const optionalPuts = puts.filter((entry) => entry.cache === optionalCacheName);
  assert.deepEqual(optionalPuts, []);
});

test('fetch optional network fallback uses cache reload to bypass stale HTTP cache', async () => {
  const core = { 'index.html': '<html>app</html>' };
  const optional = { 'assets/GowunDodum.ttf': 'pdf-font' };
  const groups = { 'pdf-searchable': ['assets/GowunDodum.ttf'] };
  const release = createRelease('rev-1', core, optional, groups);
  const fontUrl = `${scope}assets/GowunDodum.ttf`;
  const seenCalls = [];

  const env = createSwEnv(release, async (req, init) => {
    seenCalls.push({ req, init });
    const resolved = init ? new Request(req, init) : req;
    if (resolved instanceof Request && resolved.cache === 'reload') {
      return new Response('pdf-font');
    }
    return new Response('stale-http-cache');
  });

  const original = new Request(fontUrl, {
    credentials: 'omit',
    headers: { 'X-Custom-Header': 'preserve-me' },
  });
  const response = await env.fetchRequest(original);
  assert.equal(await response.text(), 'pdf-font');
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].req, original);
  assert.equal(seenCalls[0].init?.cache, 'reload');
  const resolved = new Request(seenCalls[0].req, seenCalls[0].init);
  assert.equal(resolved.url, fontUrl);
  assert.equal(resolved.cache, 'reload');
  assert.equal(resolved.credentials, 'omit');
  assert.equal(resolved.headers.get('x-custom-header'), 'preserve-me');

  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(await env.store.get(optionalCacheName).get(fontUrl).text(), 'pdf-font');
});

test('fetch optional network fallback rejects integrity mismatch without caching', async () => {
  const core = { 'index.html': '<html>app</html>' };
  const optional = { 'assets/GowunDodum.ttf': 'pdf-font' };
  const groups = { 'pdf-searchable': ['assets/GowunDodum.ttf'] };
  const release = createRelease('rev-1', core, optional, groups);
  const fontUrl = `${scope}assets/GowunDodum.ttf`;
  const seenCalls = [];

  const env = createSwEnv(release, async (req, init) => {
    seenCalls.push({ req, init });
    return new Response('tampered-font');
  });

  await assert.rejects(
    () => env.fetchRequest(new Request(fontUrl)),
    /Integrity mismatch/,
  );
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].init?.cache, 'reload');
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(env.store.get(optionalCacheName)?.has(fontUrl) ?? false, false);
});
