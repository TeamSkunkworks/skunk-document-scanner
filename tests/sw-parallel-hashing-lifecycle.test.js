import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const scope = 'https://example.com/app/';
const swSource = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function requestUrl(value) {
  return typeof value === 'string' ? value : value.url;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildRelease({ revision, files, optionalFiles = [], groups = {}, contents }) {
  const hashes = {};
  for (const [file, body] of Object.entries(contents)) {
    hashes[file] = sha256(body);
  }
  const source = [
    `const REVISION = ${JSON.stringify(revision)};`,
    `const FILES = ${JSON.stringify(files)};`,
    `const OPTIONAL_FILES = ${JSON.stringify(optionalFiles)};`,
    `const OPTIONAL_GROUPS = ${JSON.stringify(groups)};`,
    'const DECODED_HASHES = {};',
    `const HASHES = ${JSON.stringify(hashes)};`,
    swSource,
  ].join('\n');
  return { revision, files, optionalFiles, groups, hashes, contents, source };
}

function createInstrumentedSwEnv(release, {
  store = new Map(),
  clientsState = { list: [] },
  fetchImpl,
  digestHook,
  clientStatePutHook,
  cacheMatchHook,
} = {}) {
  const listeners = new Map();
  let skipWaitingCalls = 0;
  let cacheKeysCalls = 0;
  let optionalCacheKeysCalls = 0;
  let clientStatePuts = 0;
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  const clientStateCacheName = `skunk-scan:${scope}:clients`;

  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(key, response) {
          const url = requestUrl(key);
          if (name === clientStateCacheName) {
            clientStatePuts += 1;
            if (clientStatePutHook) await clientStatePutHook(url, response, clientStatePuts);
          }
          map.set(url, response);
        },
        async match(key) {
          const url = requestUrl(key);
          if (cacheMatchHook) await cacheMatchHook(name, url);
          const response = map.get(url);
          return response?.clone ? response.clone() : response ?? null;
        },
        async keys() {
          if (name === optionalCacheName) optionalCacheKeysCalls += 1;
          return [...map.keys()].map((url) => ({ url }));
        },
        async delete(key) {
          return map.delete(requestUrl(key));
        },
      };
    },
    async keys() {
      cacheKeysCalls += 1;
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
        return clientsState.list.map((id) => ({ id, type: 'window', url: scope }));
      },
    },
    async skipWaiting() {
      skipWaitingCalls += 1;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const cryptoImpl = {
    subtle: {
      async digest(algorithm, buffer) {
        if (digestHook) return digestHook(algorithm, buffer);
        return globalThis.crypto.subtle.digest(algorithm, buffer);
      },
    },
  };

  const defaultFetch = async (request) => {
    const url = requestUrl(request);
    const relative = new URL(url).pathname.replace('/app/', '');
    const body = release.contents[relative];
    if (body === undefined) return new Response('missing', { status: 404 });
    return new Response(body);
  };

  vm.runInNewContext(release.source, {
    self,
    caches,
    fetch: fetchImpl ?? defaultFetch,
    Request,
    Response,
    URL,
    Set,
    Map,
    Promise,
    Error,
    Uint8Array,
    crypto: cryptoImpl,
  });

  return {
    store,
    stats() {
      return { skipWaitingCalls, cacheKeysCalls, optionalCacheKeysCalls, clientStatePuts };
    },
    async dispatch(type) {
      let promise;
      listeners.get(type)({ waitUntil(p) { promise = p; } });
      return promise;
    },
    async sendMessage(data, sourceId) {
      const messages = [];
      let promise;
      listeners.get('message')({
        data,
        source: sourceId ? { id: sourceId } : undefined,
        ports: [{ postMessage(payload) { messages.push(payload); } }],
        waitUntil(p) { promise = p; },
      });
      await promise;
      return messages;
    },
    async fetch(url, clientId) {
      let responsePromise;
      listeners.get('fetch')({
        request: new Request(url),
        clientId,
        respondWith(p) { responsePromise = p; },
      });
      return responsePromise;
    },
    async navigate(url, resultingClientId) {
      let responsePromise;
      listeners.get('fetch')({
        request: { method: 'GET', mode: 'navigate', url },
        resultingClientId,
        respondWith(p) { responsePromise = p; },
      });
      return responsePromise;
    },
  };
}

test('inspectPrecache verifies concurrently within bound 4 and preserves deterministic missing order and error precedence', async () => {
  const files = Array.from({ length: 12 }, (_, index) => `assets/file-${String(index).padStart(2, '0')}.js`);
  const contents = Object.fromEntries(files.map((file, index) => [file, `content-${index}`]));
  const release = buildRelease({ revision: 'rev-precache', files, contents });
  const store = new Map();
  const cacheKey = `skunk-scan:${scope}:rev-precache`;
  const cacheEntries = new Map(files.map((file) => [`${scope}${file}`, new Response(contents[file])]));
  cacheEntries.delete(`${scope}${files[1]}`);
  cacheEntries.set(`${scope}${files[4]}`, new Response('corrupt-4'));
  cacheEntries.delete(`${scope}${files[9]}`);
  cacheEntries.set(`${scope}${files[11]}`, new Response('corrupt-11'));
  store.set(cacheKey, cacheEntries);

  let inFlight = 0;
  let maxInFlight = 0;
  let digestCalls = 0;
  const env = createInstrumentedSwEnv(release, {
    store,
    async digestHook(algorithm, buffer) {
      digestCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const text = Buffer.from(buffer).toString('utf8');
      const indexMatch = text.match(/(\d+)$/);
      const waitMs = indexMatch ? Math.max(5, 30 - Number(indexMatch[1]) * 2) : 10;
      await delay(waitMs);
      try {
        return await globalThis.crypto.subtle.digest(algorithm, buffer);
      } finally {
        inFlight -= 1;
      }
    },
  });

  const [reply] = await env.sendMessage({ type: 'skunk:precache-status' });
  assert.equal(reply.complete, false);
  assert.deepEqual([...reply.missing], [files[1], files[4], files[9], files[11]]);
  assert.equal(reply.code, 'integrity');
  assert.equal(digestCalls, 10);
  assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected bounded concurrency in [2, 4], got ${maxInFlight}`);
});

test('optional status and prepare run with bounded concurrency, deterministic ordering, and monotonic progress', async () => {
  const optionalFiles = Array.from({ length: 8 }, (_, index) => `assets/opt-${index}.bin`);
  const contents = {
    'index.html': '<html>ok</html>',
    ...Object.fromEntries(optionalFiles.map((file, index) => [file, `opt-payload-${index}`])),
  };
  const release = buildRelease({
    revision: 'rev-opt',
    files: ['index.html'],
    optionalFiles,
    groups: { all: optionalFiles },
    contents,
  });

  const store = new Map();
  const optionalCacheKey = `skunk-scan:${scope}:optional`;
  const cachedMap = new Map(optionalFiles.map((file) => [`${scope}${file}`, new Response(contents[file])]));
  cachedMap.delete(`${scope}${optionalFiles[0]}`);
  cachedMap.set(`${scope}${optionalFiles[3]}`, new Response('corrupt-3'));
  cachedMap.delete(`${scope}${optionalFiles[7]}`);
  store.set(optionalCacheKey, cachedMap);

  let inFlight = 0;
  let maxInFlight = 0;
  const statusEnv = createInstrumentedSwEnv(release, {
    store,
    async digestHook(algorithm, buffer) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const text = Buffer.from(buffer).toString('utf8');
      const indexMatch = text.match(/(\d+)$/);
      await delay(indexMatch ? 28 - Number(indexMatch[1]) * 3 : 10);
      try {
        return await globalThis.crypto.subtle.digest(algorithm, buffer);
      } finally {
        inFlight -= 1;
      }
    },
  });

  const [statusReply] = await statusEnv.sendMessage({ type: 'skunk:optional-resources-status', groups: ['all'] });
  assert.equal(statusReply.state, 'missing');
  assert.equal(statusReply.completed, 5);
  assert.equal(statusReply.total, 8);
  assert.deepEqual([...statusReply.missing], [optionalFiles[0], optionalFiles[3], optionalFiles[7]]);
  assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `expected bounded status concurrency in [2, 4], got ${maxInFlight}`);

  let fetchInFlight = 0;
  let maxFetchInFlight = 0;
  const prepareEnv = createInstrumentedSwEnv(release, {
    store: new Map(),
    async fetchImpl(request) {
      fetchInFlight += 1;
      maxFetchInFlight = Math.max(maxFetchInFlight, fetchInFlight);
      const relative = new URL(requestUrl(request)).pathname.replace('/app/', '');
      const index = optionalFiles.indexOf(relative);
      await delay(index >= 0 ? 30 - index * 3 : 5);
      try {
        if (index === 2) throw new TypeError('Failed to fetch');
        if (index === 6) return new Response('tampered-payload');
        return new Response(contents[relative]);
      } finally {
        fetchInFlight -= 1;
      }
    },
  });

  const messages = await prepareEnv.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['all'] });
  const progressCounts = messages
    .filter((message) => message.type === 'skunk:optional-resources-progress')
    .map((message) => message.completed);
  assert.deepEqual(progressCounts, [0, 1, 2, 3, 4, 5, 6]);
  const finalStatus = messages.at(-1);
  assert.equal(finalStatus.state, 'error');
  assert.equal(finalStatus.completed, 6);
  assert.equal(finalStatus.total, 8);
  assert.deepEqual([...finalStatus.missing], [optionalFiles[2], optionalFiles[6]]);
  assert.equal(finalStatus.code, 'connection');
  assert.ok(maxFetchInFlight >= 2 && maxFetchInFlight <= 4, `expected bounded prepare concurrency in [2, 4], got ${maxFetchInFlight}`);
});

test('concurrent optional status verification hashes multi-MiB assets and saturates concurrency bound 4 deterministically', async () => {
  const optionalFiles = Array.from({ length: 8 }, (_, index) => `assets/heavy-${index}.bin`);
  const sizes = [7_580_000, 4_090_000, 1_900_000, 1_100_000, 900_000, 650_000, 450_000, 230_000];
  const buffers = sizes.map((size, index) => {
    const buf = Buffer.alloc(size);
    buf.fill(index + 1);
    return buf;
  });
  const contents = {
    'index.html': Buffer.from('<html>ok</html>'),
    ...Object.fromEntries(optionalFiles.map((file, index) => [file, buffers[index]])),
  };
  const release = buildRelease({
    revision: 'rev-heavy',
    files: ['index.html'],
    optionalFiles,
    groups: { all: optionalFiles },
    contents,
  });

  const realStore = new Map([
    [`skunk-scan:${scope}:optional`, new Map(optionalFiles.map((file) => [`${scope}${file}`, new Response(contents[file])]))],
  ]);
  const realEnv = createInstrumentedSwEnv(release, { store: realStore });
  const [realReply] = await realEnv.sendMessage({ type: 'skunk:optional-resources-status', groups: ['all'] });
  assert.equal(realReply.state, 'ready');
  assert.equal(realReply.completed, 8);
  assert.deepEqual([...realReply.missing], []);

  const smallContents = {
    'index.html': '<html>ok</html>',
    ...Object.fromEntries(optionalFiles.map((file) => [file, file])),
  };
  const smallRelease = buildRelease({
    revision: 'rev-barrier',
    files: ['index.html'],
    optionalFiles,
    groups: { all: optionalFiles },
    contents: smallContents,
  });
  const barrierStore = new Map([
    [`skunk-scan:${scope}:optional`, new Map(optionalFiles.map((file) => [`${scope}${file}`, new Response(file)]))],
  ]);

  let inFlight = 0;
  let maxInFlight = 0;
  let digestCalls = 0;
  let barrierReleased = false;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = () => {
      if (barrierReleased) return;
      barrierReleased = true;
      resolve();
    };
  });
  const fallbackTimer = setTimeout(releaseBarrier, 100);

  const barrierEnv = createInstrumentedSwEnv(smallRelease, {
    store: barrierStore,
    async digestHook(algorithm, buffer) {
      digestCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (!barrierReleased) {
        if (inFlight === 4) {
          clearTimeout(fallbackTimer);
          releaseBarrier();
        }
        await barrier;
      }
      try {
        return await globalThis.crypto.subtle.digest(algorithm, buffer);
      } finally {
        inFlight -= 1;
      }
    },
  });

  const [barrierReply] = await barrierEnv.sendMessage({ type: 'skunk:optional-resources-status', groups: ['all'] });
  clearTimeout(fallbackTimer);
  assert.equal(barrierReply.state, 'ready');
  assert.equal(barrierReply.completed, 8);
  assert.equal(digestCalls, 8);
  assert.equal(maxInFlight, 4);
});

test('client registration writes .skunk-clients at most once per state change and skips redundant legacy cache scans', async () => {
  const releaseA = buildRelease({
    revision: 'rev-a',
    files: ['index.html'],
    optionalFiles: ['assets/model-a.gz'],
    groups: { 'ocr-kor': ['assets/model-a.gz'] },
    contents: { 'index.html': '<html>a</html>', 'assets/model-a.gz': 'model-a' },
  });
  const releaseB = buildRelease({
    revision: 'rev-b',
    files: ['index.html'],
    optionalFiles: ['assets/model-b.gz'],
    groups: { 'ocr-kor': ['assets/model-b.gz'] },
    contents: { 'index.html': '<html>b</html>', 'assets/model-b.gz': 'model-b' },
  });

  const store = new Map([
    [`skunk-scan:${scope}:rev-a`, new Map([[`${scope}index.html`, new Response('<html>a</html>')]])],
    [`skunk-scan:${scope}:rev-b`, new Map([[`${scope}index.html`, new Response('<html>b</html>')]])],
    [`skunk-scan:${scope}:optional`, new Map([[`${scope}assets/model-a.gz`, new Response('model-a')]])],
  ]);
  const clientsState = { list: ['tab-a'] };
  const env = createInstrumentedSwEnv(releaseB, { store, clientsState });

  await env.dispatch('activate');
  assert.equal(store.has(`skunk-scan:${scope}:rev-a`), true);
  assert.equal(env.stats().clientStatePuts, 0);

  clientsState.list = ['tab-a', 'tab-b'];
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseA.revision }, 'tab-a');
  const afterLegacyPin = env.stats();
  assert.equal(afterLegacyPin.clientStatePuts, 1);

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseA.revision }, 'tab-a');
  assert.equal(env.stats().clientStatePuts, afterLegacyPin.clientStatePuts);
  assert.equal(env.stats().cacheKeysCalls, afterLegacyPin.cacheKeysCalls);

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  const afterTabBRegister = env.stats();
  assert.equal(afterTabBRegister.clientStatePuts, afterLegacyPin.clientStatePuts + 1);
  assert.equal(store.has(`skunk-scan:${scope}:rev-a`), true);

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.equal(env.stats().clientStatePuts, afterTabBRegister.clientStatePuts);

  clientsState.list = ['tab-b'];
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  const afterCleanup = env.stats();
  assert.equal(afterCleanup.clientStatePuts, afterTabBRegister.clientStatePuts + 1);
  assert.equal(store.has(`skunk-scan:${scope}:rev-a`), false);
  assert.equal(store.get(`skunk-scan:${scope}:optional`).has(`${scope}assets/model-a.gz`), false);

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  const afterRepeats = env.stats();
  assert.equal(afterRepeats.clientStatePuts, afterCleanup.clientStatePuts);
  assert.equal(afterRepeats.cacheKeysCalls, afterCleanup.cacheKeysCalls);
  assert.equal(afterRepeats.optionalCacheKeysCalls, afterCleanup.optionalCacheKeysCalls);
});

test('legacyCleanupDone resets after completion when a legacy tab pins via client-register or findLegacyCached', async () => {
  const releaseB = buildRelease({
    revision: 'rev-b',
    files: ['index.html'],
    optionalFiles: ['assets/model-b.gz'],
    groups: { 'ocr-kor': ['assets/model-b.gz'] },
    contents: { 'index.html': '<html>b</html>', 'assets/model-b.gz': 'model-b' },
  });

  const store = new Map([
    [`skunk-scan:${scope}:rev-b`, new Map([[`${scope}index.html`, new Response('<html>b</html>')]])],
  ]);
  const clientsState = { list: ['tab-b'] };
  const env = createInstrumentedSwEnv(releaseB, { store, clientsState });

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  const afterInitialCleanup = env.stats();

  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.equal(env.stats().cacheKeysCalls, afterInitialCleanup.cacheKeysCalls);

  const legacyRegCache = `skunk-scan:${scope}:rev-legacy-reg`;
  store.set(legacyRegCache, new Map([[`${scope}index.html`, new Response('<html>legacy-reg</html>')]]));
  clientsState.list = ['tab-b', 'tab-legacy-reg'];
  await env.sendMessage({ type: 'skunk:client-register', revision: 'rev-legacy-reg' }, 'tab-legacy-reg');

  clientsState.list = ['tab-b'];
  const beforeRegCleanup = env.stats();
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.ok(env.stats().cacheKeysCalls > beforeRegCleanup.cacheKeysCalls);
  assert.equal(store.has(legacyRegCache), false);

  const afterRegCleanup = env.stats();
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.equal(env.stats().cacheKeysCalls, afterRegCleanup.cacheKeysCalls);

  const legacyFetchCache = `skunk-scan:${scope}:rev-legacy-fetch`;
  const legacyChunkUrl = `${scope}assets/legacy-chunk.js`;
  store.set(legacyFetchCache, new Map([[legacyChunkUrl, new Response('legacy-chunk')]]));
  clientsState.list = ['tab-b', 'tab-legacy-fetch'];
  const legacyResponse = await env.fetch(legacyChunkUrl, 'tab-legacy-fetch');
  assert.equal(await legacyResponse.text(), 'legacy-chunk');

  clientsState.list = ['tab-b'];
  const beforeFetchCleanup = env.stats();
  await env.sendMessage({ type: 'skunk:client-register', revision: releaseB.revision }, 'tab-b');
  assert.ok(env.stats().cacheKeysCalls > beforeFetchCleanup.cacheKeysCalls);
  assert.equal(store.has(legacyFetchCache), false);
});

test('SKIP_WAITING runs inspectPrecache exactly once before skipWaiting', async () => {
  const files = ['index.html', 'assets/a.js', 'assets/b.js', 'assets/c.js'];
  const contents = Object.fromEntries(files.map((file) => [file, `body:${file}`]));
  const release = buildRelease({ revision: 'rev-skip', files, contents });
  const store = new Map([
    [`skunk-scan:${scope}:rev-skip`, new Map(files.map((file) => [`${scope}${file}`, new Response(contents[file])]))],
  ]);

  let digestCalls = 0;
  const env = createInstrumentedSwEnv(release, {
    store,
    async digestHook(algorithm, buffer) {
      digestCalls += 1;
      return globalThis.crypto.subtle.digest(algorithm, buffer);
    },
  });

  const [reply] = await env.sendMessage({ type: 'SKIP_WAITING' });
  assert.equal(reply.applied, true);
  assert.deepEqual([...reply.missing], []);
  assert.equal(env.stats().skipWaitingCalls, 1);
  assert.equal(digestCalls, files.length);
});

test('overlapping saveClientState writes are serialized and persist the latest client state', async () => {
  const release = buildRelease({
    revision: 'rev-serial',
    files: ['index.html'],
    contents: { 'index.html': '<html>ok</html>' },
  });
  const store = new Map([
    [`skunk-scan:${scope}:rev-serial`, new Map([[`${scope}index.html`, new Response('<html>ok</html>')]])],
  ]);
  const clientsState = { list: ['tab-1', 'tab-2'] };
  let activePuts = 0;
  let maxConcurrentPuts = 0;
  let releaseFirstPut;
  const firstPutStarted = new Promise((resolve) => {
    releaseFirstPut = resolve;
  });
  let unblockFirstPut;
  const firstPutGate = new Promise((resolve) => {
    unblockFirstPut = resolve;
  });

  const env = createInstrumentedSwEnv(release, {
    store,
    clientsState,
    async clientStatePutHook(_url, _response, count) {
      activePuts += 1;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, activePuts);
      try {
        if (count === 1) {
          releaseFirstPut();
          await firstPutGate;
        }
      } finally {
        activePuts -= 1;
      }
    },
  });

  const first = env.sendMessage({ type: 'skunk:client-register', revision: 'rev-serial' }, 'tab-1');
  await firstPutStarted;
  const second = env.sendMessage({ type: 'skunk:client-register', revision: 'rev-serial' }, 'tab-2');
  unblockFirstPut();
  await Promise.all([first, second]);

  assert.equal(maxConcurrentPuts, 1);
  const persisted = store.get(`skunk-scan:${scope}:clients`).get(`${scope}.skunk-clients`);
  assert.deepEqual(await persisted.json(), {
    'tab-1': `skunk-scan:${scope}:rev-serial`,
    'tab-2': `skunk-scan:${scope}:rev-serial`,
  });
});

test('mapWithConcurrency stops scheduling remaining work and settles in-flight workers before rejecting', async () => {
  const files = Array.from({ length: 8 }, (_, index) => `assets/part-${index}.js`);
  const contents = Object.fromEntries(files.map((file, index) => [file, `body-${index}`]));
  const release = buildRelease({ revision: 'rev-abort', files, contents });
  const store = new Map([
    [`skunk-scan:${scope}:rev-abort`, new Map(files.map((file) => [`${scope}${file}`, new Response(contents[file])]))],
  ]);

  let inFlightMatches = 0;
  let startedMatches = 0;
  const env = createInstrumentedSwEnv(release, {
    store,
    async cacheMatchHook(cacheName, url) {
      if (cacheName !== `skunk-scan:${scope}:rev-abort`) return;
      startedMatches += 1;
      inFlightMatches += 1;
      try {
        if (url.endsWith('part-1.js')) {
          throw new DOMException('storage unavailable', 'InvalidStateError');
        }
        await delay(20);
      } finally {
        inFlightMatches -= 1;
      }
    },
  });

  const [reply] = await env.sendMessage({ type: 'skunk:repair-precache' });
  assert.equal(reply.complete, false);
  assert.equal(reply.code, 'unavailable');
  assert.equal(inFlightMatches, 0);
  assert.ok(startedMatches < files.length, `expected remaining items not to start after failure, started ${startedMatches}/${files.length}`);
});

test('saveClientState quota failures do not abort navigation or legacy chunk fetches', async () => {
  const release = buildRelease({
    revision: 'rev-quota',
    files: ['index.html', 'assets/new.js'],
    contents: {
      'index.html': '<html>shell</html>',
      'assets/new.js': 'console.log("new")',
    },
  });
  const legacyKey = `skunk-scan:${scope}:rev-old`;
  const currentKey = `skunk-scan:${scope}:rev-quota`;
  const store = new Map([
    [currentKey, new Map([
      [`${scope}index.html`, new Response('<html>shell</html>')],
      [`${scope}assets/new.js`, new Response('console.log("new")')],
    ])],
    [legacyKey, new Map([
      [`${scope}assets/old.js`, new Response('console.log("old")')],
    ])],
  ]);
  const clientsState = { list: ['legacy-tab', 'nav-tab'] };
  let failClientStatePut = true;

  const env = createInstrumentedSwEnv(release, {
    store,
    clientsState,
    async clientStatePutHook() {
      if (failClientStatePut) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    },
  });

  const shell = await env.navigate(scope, 'nav-tab');
  assert.equal(await shell.text(), '<html>shell</html>');

  const legacyChunk = await env.fetch(`${scope}assets/old.js`, 'legacy-tab');
  assert.equal(await legacyChunk.text(), 'console.log("old")');
  assert.equal(store.has(legacyKey), true);

  await env.sendMessage({ type: 'skunk:client-register', revision: 'rev-quota' }, 'nav-tab');
  assert.equal(store.has(legacyKey), true);

  failClientStatePut = false;
  await env.sendMessage({ type: 'skunk:client-register', revision: 'rev-quota' }, 'nav-tab');
  const persisted = store.get(`skunk-scan:${scope}:clients`)?.get(`${scope}.skunk-clients`);
  assert.deepEqual(await persisted.json(), {
    'legacy-tab': legacyKey,
    'nav-tab': currentKey,
  });
});
