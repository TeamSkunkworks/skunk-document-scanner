import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { describeOcrResourceStatus, describePdfResourceStatus, ocrResourceGroups, prepareOptionalResources, queryOptionalResources } from '../src/actions.js';
import { describeOptionalResourceStatus, prepareDialogOptionalResources } from '../src/actions/optional-resources.js';

const scope = 'https://example.com/app/';
const swSource = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function injectedConstant(source, name) {
  const match = source.match(new RegExp(`const ${name} = ([^;]+);`));
  assert.ok(match, `${name} should be present in dist/sw.js`);
  return JSON.parse(match[1]);
}

function requestUrl(value) {
  return typeof value === 'string' ? value : value.url;
}

function makeRelease(revision, coreContents, optionalContents, groups, decodedHashes = {}) {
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
    decodedHashes,
    contents: { ...coreContents, ...optionalContents },
  };
}

function createOptionalEnv(release, fetchImpl, store = new Map(), cryptoImpl = globalThis.crypto, failingPutUrls = null) {
  const listeners = new Map();
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(key, response) {
          const url = requestUrl(key);
          if (failingPutUrls?.has(url)) throw new Error('Cache storage quota exceeded');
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
    `const DECODED_HASHES = ${JSON.stringify(release.decodedHashes ?? {})};`,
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
    crypto: cryptoImpl,
  });
  return {
    store,
    async dispatch(type) {
      let promise;
      listeners.get(type)({ waitUntil(p) { promise = p; } });
      return promise;
    },
    async sendMessage(data) {
      const messages = [];
      const port = {
        postMessage(message) {
          messages.push(message);
        },
      };
      let promise;
      listeners.get('message')({
        data,
        ports: [port],
        waitUntil(p) { promise = p; },
      });
      await promise;
      return messages;
    },
    async fetchUrl(url) {
      let promise = null;
      listeners.get('fetch')({
        request: { method: 'GET', mode: 'no-cors', url },
        respondWith(p) { promise = p; },
      });
      return promise ? await promise : null;
    },
  };
}

function countingFetch(release, requests, online = { value: true }) {
  return async (request) => {
    const url = requestUrl(request);
    requests.push(url);
    if (!online.value) throw new Error('offline');
    const relative = new URL(url).pathname.replace('/app/', '');
    const content = release.contents[relative];
    if (content === undefined) return new Response('missing', { status: 404 });
    return new Response(content);
  };
}

const optionalContents = {
  'assets/kor.traineddata-test.gz': 'kor-model',
  'assets/eng.traineddata-test.gz': 'eng-model',
  'assets/tesseract-core-lstm-test.js': 'ocr-core',
  'assets/worker.min-test.js': 'ocr-worker',
  'assets/GowunDodum-test.ttf': 'pdf-font',
};
const optionalGroups = {
  'ocr-kor': ['assets/kor.traineddata-test.gz', 'assets/tesseract-core-lstm-test.js', 'assets/worker.min-test.js'],
  'ocr-eng': ['assets/eng.traineddata-test.gz', 'assets/tesseract-core-lstm-test.js', 'assets/worker.min-test.js'],
  'pdf-searchable': ['assets/GowunDodum-test.ttf'],
};

test('build separates basic precache from OCR and searchable PDF resources', () => {
  const sw = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const files = injectedConstant(sw, 'FILES');
  const optionalFiles = injectedConstant(sw, 'OPTIONAL_FILES');
  const groups = injectedConstant(sw, 'OPTIONAL_GROUPS');
  const hashes = injectedConstant(sw, 'HASHES');
  const decodedHashes = injectedConstant(sw, 'DECODED_HASHES');

  assert.ok(files.includes('index.html'));
  assert.ok(files.includes('licenses/third-party-notices.txt'));
  assert.ok(files.some((file) => /^assets\/index-[^/]+\.js$/.test(file)));
  assert.ok(files.some((file) => /^assets\/index-[^/]+\.css$/.test(file)));
  assert.ok(files.some((file) => /^assets\/output-[^/]+\.js$/.test(file)));
  assert.equal(files.some((file) => /traineddata|tesseract-core-lstm|GowunDodum|worker\.min|fontkit|pako-|^assets\/es-/.test(file)), false);

  const findOptional = (pattern) => optionalFiles.find((file) => pattern.test(file));
  assert.ok(findOptional(/kor\.traineddata-/));
  assert.ok(findOptional(/eng\.traineddata-/));
  assert.ok(findOptional(/tesseract-core-lstm/));
  assert.ok(findOptional(/worker\.min-/));
  assert.ok(findOptional(/GowunDodum/));
  assert.ok(findOptional(/fontkit\.es-/));
  assert.ok(findOptional(/^assets\/es-/));
  assert.ok(findOptional(/pako-/));

  assert.ok(groups['ocr-kor'].some((file) => /kor\.traineddata-/.test(file)));
  assert.ok(groups['ocr-kor'].some((file) => /tesseract-core-lstm/.test(file)));
  assert.ok(groups['ocr-kor'].some((file) => /worker\.min-/.test(file)));
  assert.equal(groups['ocr-kor'].some((file) => /eng\.traineddata-|GowunDodum|fontkit/.test(file)), false);
  assert.ok(groups['ocr-eng'].some((file) => /eng\.traineddata-/.test(file)));
  assert.equal(groups['ocr-eng'].some((file) => /kor\.traineddata-/.test(file)), false);
  assert.ok(groups['pdf-searchable'].some((file) => /GowunDodum/.test(file)));
  assert.ok(groups['pdf-searchable'].some((file) => /fontkit\.es-/.test(file)));
  assert.ok(groups['pdf-searchable'].some((file) => /^assets\/es-/.test(file)));
  assert.ok(groups['pdf-searchable'].some((file) => /pako-/.test(file)));
  assert.equal(groups['pdf-searchable'].some((file) => /traineddata|tesseract-core|worker\.min/.test(file)), false);

  for (const file of [...files, ...optionalFiles]) assert.match(hashes[file] ?? '', /^[0-9a-f]{64}$/, `${file} should have a hash`);
  assert.match(decodedHashes[findOptional(/kor\.traineddata-/)] ?? '', /^[0-9a-f]{64}$/);
  assert.match(decodedHashes[findOptional(/eng\.traineddata-/)] ?? '', /^[0-9a-f]{64}$/);
  assert.equal(decodedHashes[findOptional(/GowunDodum/)] ?? null, null);

  const mainSource = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.equal(mainSource.includes("privateLabel = '기본 오프라인 준비됨'"), false);
  const storageUiSource = readFileSync(new URL('../src/main/storage-ui.js', import.meta.url), 'utf8');
  assert.match(storageUiSource, /verifyPrecache/);
  assert.match(storageUiSource, /skunk:precache-status/);
  assert.match(mainSource, /문자 인식 모델과 검색 가능한 PDF 글꼴은 필요할 때 각 창에서 오프라인으로 준비할 수 있어요/);

  const recognitionSource = readFileSync(new URL('../src/actions/recognition.js', import.meta.url), 'utf8');
  const exportSource = readFileSync(new URL('../src/actions/export.js', import.meta.url), 'utf8');
  const optionalResourcesSource = readFileSync(new URL('../src/actions/optional-resources.js', import.meta.url), 'utf8');
  assert.match(optionalResourcesSource, /restoreOptionalResourceFocus\(ownedFocus, status, focusTarget\?\.\(finalState\)\)/);
  assert.match(recognitionSource, /prepareDialogOptionalResources\(/);
  assert.match(recognitionSource, /if \(state === 'ready'\) return submitButton;/);
  assert.match(exportSource, /prepareDialogOptionalResources\(/);
  assert.match(exportSource, /focusTarget: \(state\) => \(state === 'error' \? preparePdfButton : formats\[0\]\)/);
  assert.equal(optionalResourcesSource.includes('registration?.active ?? registration?.waiting'), false);

  const entryChunk = readdirSync(new URL('../dist/assets', import.meta.url)).find((file) => /^index-[^/]+\.js$/.test(file));
  const entrySource = readFileSync(new URL(`../dist/assets/${entryChunk}`, import.meta.url), 'utf8');
  assert.match(entrySource, /선택한 언어 모델 오프라인으로 준비/);
  assert.match(entrySource, /검색 가능한 PDF 오프라인으로 준비/);
});

test('optional resource status text describes language and searchable PDF preparation separately', () => {
  assert.deepEqual(ocrResourceGroups('kor'), ['ocr-kor']);
  assert.deepEqual(ocrResourceGroups('eng'), ['ocr-eng']);
  assert.deepEqual(ocrResourceGroups('kor+eng'), ['ocr-kor', 'ocr-eng']);
  assert.deepEqual(ocrResourceGroups('jpn'), []);

  assert.equal(describeOcrResourceStatus('kor', 'ready', true), '한국어 인식 모델을 오프라인으로 사용할 수 있어요.');
  assert.equal(describeOcrResourceStatus('eng', 'missing', true), '영어 인식 모델을 아직 내려받지 않았어요.');
  assert.equal(describeOcrResourceStatus('kor+eng', 'missing', false), '한국어 + 영어 인식 모델이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.');
  assert.match(describeOcrResourceStatus('kor', 'preparing', true), /내려받는 중/);
  assert.match(describeOcrResourceStatus('kor', 'error', true), /준비하지 못했어요/);
  assert.match(describeOcrResourceStatus('kor', 'error', true), /저장 공간/);
  assert.match(describeOcrResourceStatus('kor', 'unavailable', true), /사용할 수 없어요/);

  assert.equal(describePdfResourceStatus('ready', true, true), '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.');
  assert.equal(describePdfResourceStatus('missing', true, true), '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.');
  assert.equal(describePdfResourceStatus('missing', false, true), '검색 가능한 PDF 글꼴이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.');
  assert.match(describePdfResourceStatus('missing', true, false), /아직 인식된 텍스트가 없어요/);
  assert.match(describePdfResourceStatus('error', true, true), /준비하지 못했어요/);
  assert.match(describePdfResourceStatus('error', true, true), /저장 공간/);

  assert.equal(describeOptionalResourceStatus('OCR 코어', 'ready', true), 'OCR 코어를 오프라인으로 사용할 수 있어요.');
  assert.equal(describeOptionalResourceStatus('OCR 코어', 'preparing', true), 'OCR 코어를 내려받는 중이에요. 창을 닫지 마세요.');
  assert.equal(describeOptionalResourceStatus('OCR 코어', 'unavailable', true), 'OCR 코어의 오프라인 준비를 이 환경에서 사용할 수 없어요.');
  assert.equal(describeOptionalResourceStatus('OCR 코어', 'error', true), 'OCR 코어를 준비하지 못했어요. 네트워크 연결과 저장 공간을 확인한 뒤 다시 시도해 주세요.');
  assert.equal(describeOptionalResourceStatus('OCR 코어', 'missing', false), 'OCR 코어가 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.');
  assert.equal(describeOptionalResourceStatus('OCR 코어', 'missing', true), 'OCR 코어를 아직 내려받지 않았어요.');
});

test('service worker install precaches only core files and prepared optional files work offline', async () => {
  const release = makeRelease('rev-a', {
    'index.html': '<html>core-a</html>',
    'assets/index-a.js': 'core-js-a',
  }, optionalContents, optionalGroups);
  const requests = [];
  const online = { value: true };
  const env = createOptionalEnv(release, countingFetch(release, requests, online));

  await env.dispatch('install');
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.deepEqual(requests.map((url) => new URL(url).pathname.replace('/app/', '')).sort(), ['assets/index-a.js', 'index.html']);
  assert.equal(env.store.get(optionalCacheName)?.size ?? 0, 0);

  let messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(messages.at(-1).state, 'missing');
  assert.ok(messages.at(-1).missing.includes('assets/kor.traineddata-test.gz'));

  requests.length = 0;
  messages = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(messages.at(-1).state, 'ready');
  assert.equal(messages.at(-1).completed, 3);
  assert.deepEqual(requests.map((url) => new URL(url).pathname.replace('/app/', '')).sort(), [...optionalGroups['ocr-kor']].sort());

  requests.length = 0;
  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(messages.at(-1).state, 'ready');
  assert.deepEqual(requests, []);

  online.value = false;
  const response = await env.fetchUrl(`${scope}assets/kor.traineddata-test.gz`);
  assert.equal(await response.text(), 'kor-model');
  await assert.rejects(() => env.fetchUrl(`${scope}assets/eng.traineddata-test.gz`));
});

test('new revision reuses verified optional files without network and rejects corrupted reuse', async () => {
  const coreA = { 'index.html': '<html>a</html>', 'assets/index-a.js': 'js-a' };
  const releaseA = makeRelease('rev-a', coreA, optionalContents, optionalGroups);
  const store = new Map();
  const requestsA = [];
  const envA = createOptionalEnv(releaseA, countingFetch(releaseA, requestsA), store);
  await envA.dispatch('install');
  await envA.dispatch('activate');
  await envA.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });

  const coreB = { 'index.html': '<html>b</html>', 'assets/index-b.js': 'js-b' };
  const releaseB = makeRelease('rev-b', coreB, optionalContents, optionalGroups);
  const requestsB = [];
  const envB = createOptionalEnv(releaseB, countingFetch(releaseB, requestsB), store);
  await envB.dispatch('install');
  assert.equal(requestsB.some((url) => /traineddata|tesseract-core|worker\.min/.test(url)), false);
  await envB.dispatch('activate');
  assert.equal(store.has(`skunk-scan:${scope}:rev-a`), false);
  assert.equal(store.has(`skunk-scan:${scope}:rev-b`), true);
  requestsB.length = 0;
  const statusB = await envB.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(statusB.at(-1).state, 'ready');
  assert.deepEqual(requestsB, []);

  const corruptedStore = new Map([
    [`skunk-scan:${scope}:rev-old`, new Map([ [`${scope}assets/kor.traineddata-test.gz`, new Response('corrupted')] ])],
  ]);
  const releaseC = makeRelease('rev-c', coreB, optionalContents, optionalGroups);
  const requestsC = [];
  const envC = createOptionalEnv(releaseC, countingFetch(releaseC, requestsC), corruptedStore);
  await envC.dispatch('install');
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(corruptedStore.get(optionalCacheName)?.has(`${scope}assets/kor.traineddata-test.gz`) ?? false, false);
  assert.equal(requestsC.some((url) => /traineddata/.test(url)), false);
  const prepared = await envC.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(prepared.at(-1).state, 'ready');
  const cached = corruptedStore.get(optionalCacheName).get(`${scope}assets/kor.traineddata-test.gz`);
  assert.equal(await cached.text(), 'kor-model');
});

test('service worker accepts decoded traineddata bytes when the host applies gzip encoding', async () => {
  const release = makeRelease('rev-decoded', {
    'index.html': '<html>d</html>',
    'assets/index-d.js': 'js-d',
  }, optionalContents, { 'ocr-kor': ['assets/kor.traineddata-test.gz'] }, {
    'assets/kor.traineddata-test.gz': sha256('kor-model-raw'),
  });
  const requests = [];
  const env = createOptionalEnv(release, async (request) => {
    const url = requestUrl(request);
    requests.push(url);
    const relative = new URL(url).pathname.replace('/app/', '');
    if (relative === 'assets/kor.traineddata-test.gz') return new Response('kor-model-raw');
    return new Response(release.contents[relative] ?? 'missing', { status: release.contents[relative] === undefined ? 404 : 200 });
  });
  await env.dispatch('install');
  assert.equal(requests.some((url) => /traineddata/.test(url)), false);
  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(prepared.at(-1).state, 'ready');
  const response = await env.fetchUrl(`${scope}assets/kor.traineddata-test.gz`);
  assert.equal(await response.text(), 'kor-model-raw');
});

const appScope = 'https://example.com/app/';

function replyingWorker(label, calls, reply) {
  return {
    postMessage(_message, transfer) {
      calls.push(label);
      transfer[0].postMessage(reply);
    },
  };
}

async function withPageNavigator(serviceWorker, run) {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: { baseURI: `${appScope}index.html` }, configurable: true, writable: true });
  try {
    return await run();
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else delete globalThis.document;
  }
}

async function flushMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('optional resource client keeps timeouts retryable and selects the page scope', async () => {
  const calls = [];
  const readyReply = { type: 'skunk:optional-resources-status', state: 'ready' };
  const right = replyingWorker('right', calls, readyReply);
  const wrong = replyingWorker('wrong', calls, readyReply);

  await withPageNavigator({
    controller: null,
    getRegistrations: async () => [
      { scope: 'https://example.com/other/', active: wrong },
      { scope: appScope, active: right },
    ],
    getRegistration: async () => { throw new Error('matching registration should be selected directly'); },
  }, async () => {
    assert.equal((await queryOptionalResources(['ocr-kor'])).state, 'ready');
    assert.deepEqual(calls, ['right']);
  });

  calls.length = 0;
  let requestedScope;
  await withPageNavigator({
    controller: null,
    getRegistrations: async () => [{ scope: 'https://example.com/other/', active: wrong }],
    getRegistration: async (scope) => {
      requestedScope = scope;
      return { scope: appScope, active: right };
    },
  }, async () => {
    assert.equal((await queryOptionalResources(['ocr-kor'])).state, 'ready');
    assert.equal(requestedScope, appScope);
    assert.deepEqual(calls, ['right']);
  });

  await withPageNavigator({
    controller: null,
    getRegistrations: async () => [],
    getRegistration: async () => null,
  }, async () => {
    assert.equal((await queryOptionalResources(['ocr-kor'])).state, 'unavailable');
  });

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withPageNavigator({
      controller: null,
      getRegistrations: async () => [{ scope: appScope, active: { postMessage() {} } }],
      getRegistration: async () => null,
    }, async () => {
      const preparing = prepareOptionalResources(['ocr-kor']);
      await flushMicrotasks();
      mock.timers.tick(29_999);
      let settled = false;
      preparing.then((value) => { settled = value; });
      await flushMicrotasks();
      assert.equal(settled, false);
      mock.timers.tick(1);
      assert.equal((await preparing).state, 'error');

      const status = queryOptionalResources(['ocr-kor']);
      await flushMicrotasks();
      mock.timers.tick(4_999);
      settled = false;
      status.then((value) => { settled = value; });
      await flushMicrotasks();
      assert.equal(settled, false);
      mock.timers.tick(1);
      assert.equal((await status).state, 'error');
    });
  } finally {
    mock.timers.reset();
  }
});

test('optional resources ignore the root worker until the subpath worker is available', async () => {
  const calls = [];
  const requests = [];
  const release = makeRelease('rev-app', {}, optionalContents, optionalGroups);
  const env = createOptionalEnv(release, countingFetch(release, requests));
  const rootWorker = replyingWorker('root', calls, { type: 'skunk:optional-resources-status', state: 'ready' });
  const rootRegistration = { scope: 'https://example.com/', active: rootWorker };
  const appWorker = {
    async postMessage(message, [port]) {
      calls.push(message.type);
      for (const reply of await env.sendMessage(message)) port.postMessage(reply);
    },
  };
  const appRegistration = { scope: appScope, active: null, waiting: appWorker };
  const serviceWorker = {
    controller: rootWorker,
    getRegistrations: async () => [rootRegistration, appRegistration],
    getRegistration: async () => appRegistration.active ? appRegistration : rootRegistration,
  };
  const groups = ['ocr-kor', 'pdf-searchable'];

  await withPageNavigator(serviceWorker, async () => {
    assert.deepEqual(await queryOptionalResources(groups), { state: 'unavailable' });
    assert.deepEqual(await prepareOptionalResources(groups), { state: 'unavailable' });
    assert.deepEqual(calls, []);
    assert.deepEqual(requests, []);

    appRegistration.active = appWorker;
    appRegistration.waiting = null;
    serviceWorker.controller = appWorker;

    assert.equal((await queryOptionalResources(groups)).state, 'missing');
    assert.equal((await prepareOptionalResources(groups)).state, 'ready');
    assert.equal((await queryOptionalResources(groups)).state, 'ready');
    assert.deepEqual(calls, [
      'skunk:optional-resources-status',
      'skunk:prepare-optional-resources',
      'skunk:optional-resources-status',
    ]);
    assert.deepEqual([...requests].sort(), [
      `${appScope}assets/kor.traineddata-test.gz`,
      `${appScope}assets/tesseract-core-lstm-test.js`,
      `${appScope}assets/worker.min-test.js`,
      `${appScope}assets/GowunDodum-test.ttf`,
    ].sort());
  });
});

test('progress messages extend the preparation deadline and only active workers are used', async () => {
  const calls = [];
  const waitingWorker = replyingWorker('waiting', calls, { type: 'skunk:optional-resources-status', state: 'ready' });
  await withPageNavigator({
    controller: null,
    getRegistrations: async () => [{ scope: appScope, active: null, waiting: waitingWorker, installing: waitingWorker }],
    getRegistration: async () => ({ scope: appScope, active: null, waiting: waitingWorker }),
  }, async () => {
    assert.equal((await queryOptionalResources(['ocr-kor'])).state, 'unavailable');
    assert.deepEqual(calls, []);
  });

  let progressPort;
  const progressingWorker = {
    postMessage(_message, transfer) {
      calls.push('progressing');
      progressPort = transfer[0];
      transfer[0].postMessage({ type: 'skunk:optional-resources-progress', completed: 1, total: 2 });
    },
  };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withPageNavigator({
      controller: progressingWorker,
      getRegistrations: async () => [{ scope: appScope, active: progressingWorker }],
      getRegistration: async () => null,
    }, async () => {
      const progressEvents = [];
      const preparing = prepareOptionalResources(['ocr-kor'], (progressData) => { progressEvents.push(progressData); });
      await flushMicrotasks();
      await flushMicrotasks();
      assert.deepEqual(calls, ['progressing']);
      assert.equal(progressEvents.length, 1);
      assert.equal(progressEvents[0].completed, 1);
      mock.timers.tick(29_999);
      let settled = false;
      preparing.then((value) => { settled = value; });
      await flushMicrotasks();
      assert.equal(settled, false);
      mock.timers.tick(60_000);
      await flushMicrotasks();
      assert.equal(settled, false);
      progressPort.postMessage({ type: 'skunk:optional-resources-status', state: 'ready' });
      assert.equal((await preparing).state, 'ready');
    });
  } finally {
    mock.timers.reset();
  }
});

test('install copies a verified optional file from an older revision precache', async () => {
  const release = makeRelease('rev-new', {
    'index.html': '<html>new</html>',
    'assets/index-new.js': 'js-new',
  }, optionalContents, optionalGroups);
  const korUrl = `${scope}assets/kor.traineddata-test.gz`;
  const store = new Map([
    [`skunk-scan:${scope}:rev-old`, new Map([[korUrl, new Response(optionalContents['assets/kor.traineddata-test.gz'])]])],
  ]);
  const requests = [];
  const env = createOptionalEnv(release, countingFetch(release, requests), store);
  await env.dispatch('install');
  const copied = store.get(`skunk-scan:${scope}:optional`)?.get(korUrl);
  assert.equal(await copied.text(), optionalContents['assets/kor.traineddata-test.gz']);
  assert.equal(requests.some((url) => url === korUrl), false);
});

test('optional files without a verifiable hash are not reused or cached', async () => {
  const release = makeRelease('rev-hashless', {
    'index.html': '<html>h</html>',
    'assets/index-h.js': 'js-h',
  }, { 'assets/GowunDodum-test.ttf': 'pdf-font' }, { 'pdf-searchable': ['assets/GowunDodum-test.ttf'] });
  delete release.hashes['assets/GowunDodum-test.ttf'];
  const fontUrl = `${scope}assets/GowunDodum-test.ttf`;
  const store = new Map([
    [`skunk-scan:${scope}:rev-old`, new Map([[fontUrl, new Response('pdf-font')]])],
  ]);
  const requests = [];
  const env = createOptionalEnv(release, countingFetch(release, requests), store);
  await env.dispatch('install');
  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(store.get(optionalCacheName)?.has(fontUrl) ?? false, false);
  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-searchable'] });
  assert.equal(prepared.at(-1).state, 'error');
  assert.equal(store.get(optionalCacheName)?.has(fontUrl) ?? false, false);
});

test('optional preparation fails closed when subtle crypto is unavailable', async () => {
  const release = makeRelease('rev-nosubtle', {
    'index.html': '<html>n</html>',
  }, { 'assets/GowunDodum-test.ttf': 'pdf-font' }, { 'pdf-searchable': ['assets/GowunDodum-test.ttf'] });
  const env = createOptionalEnv(release, countingFetch(release, []), new Map(), {});
  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-searchable'] });
  assert.equal(prepared.at(-1).state, 'error');
  assert.equal(env.store.get(`skunk-scan:${scope}:optional`)?.size ?? 0, 0);
});

test('OCR preparation does not report ready when one cache write fails and retry reuses stored files', async () => {
  const release = makeRelease('rev-put-fail-ocr', {
    'index.html': '<html>ocr-put</html>',
    'assets/index-ocr-put.js': 'js-ocr-put',
  }, optionalContents, optionalGroups);
  const requests = [];
  const online = { value: true };
  const coreUrl = `${scope}assets/tesseract-core-lstm-test.js`;
  const failingPutUrls = new Set([coreUrl]);
  const env = createOptionalEnv(release, countingFetch(release, requests, online), new Map(), globalThis.crypto, failingPutUrls);
  await env.dispatch('install');

  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(prepared.at(-1).state, 'error');
  assert.equal(prepared.at(-1).completed, 2);
  assert.equal(prepared.at(-1).total, 3);
  assert.deepEqual([...prepared.at(-1).missing], ['assets/tesseract-core-lstm-test.js']);
  assert.equal(prepared.at(-1).code, 'quota');
  assert.deepEqual(prepared.filter((message) => message.type === 'skunk:optional-resources-progress').map((message) => message.completed), [0, 1, 2]);

  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(env.store.get(optionalCacheName).has(`${scope}assets/kor.traineddata-test.gz`), true);
  assert.equal(env.store.get(optionalCacheName).has(coreUrl), false);
  assert.equal(env.store.get(optionalCacheName).has(`${scope}assets/worker.min-test.js`), true);

  let status = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(status.at(-1).state, 'missing');
  assert.equal(status.at(-1).completed, 2);
  assert.deepEqual([...status.at(-1).missing], ['assets/tesseract-core-lstm-test.js']);

  requests.length = 0;
  failingPutUrls.delete(coreUrl);
  const retried = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(retried.at(-1).state, 'ready');
  assert.equal(retried.at(-1).completed, 3);
  assert.deepEqual(requests, [coreUrl]);

  status = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(status.at(-1).state, 'ready');

  online.value = false;
  for (const file of optionalGroups['ocr-kor']) {
    const response = await env.fetchUrl(`${scope}${file}`);
    assert.equal(await response.text(), optionalContents[file]);
  }
});

test('optional preparation reports integrity and connection codes for failed files', async () => {
  const release = makeRelease('rev-optional-codes', {
    'index.html': '<html>codes</html>',
    'assets/index-codes.js': 'js-codes',
  }, optionalContents, optionalGroups);
  const corruptFetch = async (request) => {
    const relative = new URL(requestUrl(request)).pathname.replace('/app/', '');
    if (relative === 'assets/kor.traineddata-test.gz') return new Response('corrupt-secret');
    const content = release.contents[relative];
    return new Response(content ?? 'missing', { status: content === undefined ? 404 : 200 });
  };
  const corruptEnv = createOptionalEnv(release, corruptFetch);
  await corruptEnv.dispatch('install');
  const corruptPrepared = await corruptEnv.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(corruptPrepared.at(-1).state, 'error');
  assert.equal(corruptPrepared.at(-1).code, 'integrity');
  assert.equal(corruptPrepared.at(-1).revision, 'rev-optional-codes');
  assert.deepEqual([...corruptPrepared.at(-1).missing], ['assets/kor.traineddata-test.gz']);

  const failingFetch = async (request) => {
    const relative = new URL(requestUrl(request)).pathname.replace('/app/', '');
    if (relative === 'assets/kor.traineddata-test.gz') throw new TypeError('Failed to fetch');
    const content = release.contents[relative];
    return new Response(content ?? 'missing', { status: content === undefined ? 404 : 200 });
  };
  const failingEnv = createOptionalEnv(release, failingFetch);
  await failingEnv.dispatch('install');
  const failingPrepared = await failingEnv.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(failingPrepared.at(-1).state, 'error');
  assert.equal(failingPrepared.at(-1).code, 'connection');
});

test('searchable PDF preparation does not report ready when the font cache write fails', async () => {
  const release = makeRelease('rev-put-fail-pdf', {
    'index.html': '<html>pdf-put</html>',
    'assets/index-pdf-put.js': 'js-pdf-put',
  }, optionalContents, optionalGroups);
  const requests = [];
  const online = { value: true };
  const fontUrl = `${scope}assets/GowunDodum-test.ttf`;
  const failingPutUrls = new Set([fontUrl]);
  const env = createOptionalEnv(release, countingFetch(release, requests, online), new Map(), globalThis.crypto, failingPutUrls);
  await env.dispatch('install');

  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-searchable'] });
  assert.equal(prepared.at(-1).state, 'error');
  assert.equal(prepared.at(-1).completed, 0);
  assert.equal(prepared.at(-1).total, 1);
  assert.deepEqual([...prepared.at(-1).missing], ['assets/GowunDodum-test.ttf']);

  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(env.store.get(optionalCacheName)?.has(fontUrl) ?? false, false);

  const status = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf-searchable'] });
  assert.equal(status.at(-1).state, 'missing');
  assert.deepEqual([...status.at(-1).missing], ['assets/GowunDodum-test.ttf']);

  const runtimeResponse = await env.fetchUrl(fontUrl);
  assert.equal(await runtimeResponse.text(), 'pdf-font');
  assert.equal(env.store.get(optionalCacheName)?.has(fontUrl) ?? false, false);

  online.value = false;
  await assert.rejects(() => env.fetchUrl(fontUrl));

  failingPutUrls.delete(fontUrl);
  online.value = true;
  const retried = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-searchable'] });
  assert.equal(retried.at(-1).state, 'ready');
  assert.equal(retried.at(-1).completed, 1);

  online.value = false;
  const offlineResponse = await env.fetchUrl(fontUrl);
  assert.equal(await offlineResponse.text(), 'pdf-font');
});

test('OCR preparation does not count a reused file whose copy into the optional cache fails', async () => {
  const release = makeRelease('rev-put-fail-reuse', {
    'index.html': '<html>reuse-put</html>',
    'assets/index-reuse-put.js': 'js-reuse-put',
  }, optionalContents, optionalGroups);
  const korUrl = `${scope}assets/kor.traineddata-test.gz`;
  const store = new Map([
    [`skunk-scan:${scope}:rev-old`, new Map([[korUrl, new Response(optionalContents['assets/kor.traineddata-test.gz'])]])],
  ]);
  const requests = [];
  const online = { value: true };
  const failingPutUrls = new Set([korUrl]);
  const env = createOptionalEnv(release, countingFetch(release, requests, online), store, globalThis.crypto, failingPutUrls);
  await env.dispatch('install');

  const optionalCacheName = `skunk-scan:${scope}:optional`;
  assert.equal(store.get(optionalCacheName)?.has(korUrl) ?? false, false);

  const prepared = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(prepared.at(-1).state, 'error');
  assert.equal(prepared.at(-1).completed, 2);
  assert.deepEqual([...prepared.at(-1).missing], ['assets/kor.traineddata-test.gz']);
  assert.equal(store.get(optionalCacheName).has(korUrl), false);

  const status = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['ocr-kor'] });
  assert.equal(status.at(-1).state, 'missing');
  assert.deepEqual([...status.at(-1).missing], ['assets/kor.traineddata-test.gz']);

  requests.length = 0;
  failingPutUrls.delete(korUrl);
  const retried = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['ocr-kor'] });
  assert.equal(retried.at(-1).state, 'ready');
  assert.deepEqual(requests, []);

  online.value = false;
  const response = await env.fetchUrl(korUrl);
  assert.equal(await response.text(), 'kor-model');
});

test('prepareDialogOptionalResources covers multi-step success, guards, unavailable, failure, and focus restoration', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const makeFocusTarget = (name) => ({
    name,
    focus() {
      docMock.activeElement = this;
    },
  });
  const docMock = {
    baseURI: `${appScope}index.html`,
    body: { name: 'body' },
    activeElement: null,
  };
  let workerHandler = null;
  const worker = {
    postMessage(message, transfer) {
      workerHandler(message, transfer[0]);
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      serviceWorker: {
        controller: worker,
        getRegistrations: async () => [{ scope: appScope, active: worker }],
        getRegistration: async () => null,
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', { value: docMock, configurable: true, writable: true });

  try {
    const makeDialog = () => ({ isConnected: true, hasAttribute: () => false });
    const dialog = makeDialog();
    const status = makeFocusTarget('status');
    const trigger = makeFocusTarget('trigger');
    const readyTarget = makeFocusTarget('readyTarget');
    const diagnosticsButton = { hidden: true };

    let requestCounter = 0;
    const requestedGroups = [];
    const stepStates = [];
    const progressEvents = [];
    let completedState = null;
    let startedCount = 0;
    const focusTargetStates = [];

    docMock.activeElement = trigger;
    workerHandler = (message, port) => {
      requestedGroups.push(message.groups);
      port.postMessage({ type: 'skunk:optional-resources-progress', completed: 1, total: 1 });
      port.postMessage({ type: 'skunk:optional-resources-status', state: 'ready' });
    };
    const twoStepSuccess = await prepareDialogOptionalResources({
      dialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => false,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [
        { groups: ['pdf'], onStep: (state) => stepStates.push(`pdf:${state}`) },
        { groups: ['pdf-font'], onStep: (state) => stepStates.push(`font:${state}`) },
      ],
      onStart: () => { startedCount++; },
      onProgress: (data) => progressEvents.push(data),
      onComplete: (state) => { completedState = state; },
      focusTarget: (state) => {
        focusTargetStates.push(state);
        return state === 'error' ? trigger : readyTarget;
      },
    });
    assert.equal(twoStepSuccess, 'ready');
    assert.equal(startedCount, 1);
    assert.deepEqual(requestedGroups, [['pdf'], ['pdf-font']]);
    assert.deepEqual(stepStates, ['pdf:ready', 'font:ready']);
    assert.equal(progressEvents.length, 2);
    assert.equal(completedState, 'ready');
    assert.deepEqual(focusTargetStates, ['ready']);
    assert.equal(diagnosticsButton.hidden, true);
    assert.equal(docMock.activeElement, readyTarget);

    requestedGroups.length = 0;
    stepStates.length = 0;
    completedState = null;
    startedCount = 0;
    docMock.activeElement = trigger;
    const skippedWhilePreparing = await prepareDialogOptionalResources({
      dialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => true,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [{ groups: ['pdf'], onStep: (state) => stepStates.push(state) }],
      onStart: () => { startedCount++; },
      onComplete: (state) => { completedState = state; },
      focusTarget: () => readyTarget,
    });
    assert.equal(skippedWhilePreparing, null);
    assert.equal(startedCount, 0);
    assert.deepEqual(requestedGroups, []);
    assert.deepEqual(stepStates, []);
    assert.equal(completedState, null);
    assert.equal(docMock.activeElement, trigger);

    requestedGroups.length = 0;
    stepStates.length = 0;
    completedState = null;
    diagnosticsButton.hidden = true;
    docMock.activeElement = trigger;
    workerHandler = (message, port) => {
      requestedGroups.push(message.groups);
      port.postMessage({ type: 'skunk:optional-resources-status', state: 'unavailable' });
    };
    const unavailableResult = await prepareDialogOptionalResources({
      dialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => false,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [
        { groups: ['pdf'], onStep: (state) => stepStates.push(state) },
        { groups: ['pdf-font'], onStep: (state) => stepStates.push(`font:${state}`) },
      ],
      onComplete: (state) => { completedState = state; },
      focusTarget: (state) => (state === 'error' ? trigger : readyTarget),
    });
    assert.equal(unavailableResult, 'unavailable');
    assert.deepEqual(requestedGroups, [['pdf']]);
    assert.deepEqual(stepStates, ['unavailable']);
    assert.equal(completedState, 'unavailable');
    assert.equal(diagnosticsButton.hidden, true);
    assert.equal(docMock.activeElement, readyTarget);

    requestedGroups.length = 0;
    stepStates.length = 0;
    progressEvents.length = 0;
    completedState = null;
    diagnosticsButton.hidden = true;
    docMock.activeElement = trigger;
    workerHandler = (message, port) => {
      requestedGroups.push(message.groups);
      if (message.groups[0] === 'pdf') {
        port.postMessage({ type: 'skunk:optional-resources-progress', completed: 1, total: 2 });
        port.postMessage({ type: 'skunk:optional-resources-status', state: 'error' });
      }
    };
    const failedResult = await prepareDialogOptionalResources({
      dialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => false,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [
        { groups: ['pdf'], onStep: (state) => stepStates.push(state) },
        { groups: ['pdf-font'], onStep: (state) => stepStates.push(`font:${state}`) },
      ],
      onProgress: (data) => progressEvents.push(data),
      onComplete: (state) => { completedState = state; },
      focusTarget: (state) => (state === 'error' ? trigger : readyTarget),
    });
    assert.equal(failedResult, 'error');
    assert.deepEqual(requestedGroups, [['pdf']]);
    assert.deepEqual(stepStates, ['error']);
    assert.equal(progressEvents.length, 1);
    assert.equal(completedState, 'error');
    assert.equal(diagnosticsButton.hidden, false);
    assert.equal(docMock.activeElement, trigger);

    diagnosticsButton.hidden = true;
    completedState = null;
    docMock.activeElement = trigger;
    let pendingPort = null;
    workerHandler = (_message, port) => {
      pendingPort = port;
    };
    const stalePromise = prepareDialogOptionalResources({
      dialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => false,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [{ groups: ['ocr-kor'] }],
      onComplete: (state) => { completedState = state; },
      focusTarget: () => readyTarget,
    });
    await flushMicrotasks();
    await flushMicrotasks();
    requestCounter++;
    pendingPort.postMessage({ type: 'skunk:optional-resources-status', state: 'ready' });
    assert.equal(await stalePromise, null);
    assert.equal(completedState, null);
    assert.equal(docMock.activeElement, status);

    completedState = null;
    docMock.activeElement = trigger;
    const detachedDialog = makeDialog();
    workerHandler = (_message, port) => {
      pendingPort = port;
    };
    const detachedPromise = prepareDialogOptionalResources({
      dialog: detachedDialog,
      status,
      trigger,
      diagnosticsButton,
      isPreparing: () => false,
      nextRequest: () => ++requestCounter,
      isCurrentRequest: (req) => req === requestCounter,
      steps: [{ groups: ['ocr-kor'] }],
      onComplete: (state) => { completedState = state; },
      focusTarget: () => readyTarget,
    });
    await flushMicrotasks();
    await flushMicrotasks();
    detachedDialog.isConnected = false;
    pendingPort.postMessage({ type: 'skunk:optional-resources-status', state: 'error' });
    assert.equal(await detachedPromise, null);
    assert.equal(completedState, null);
    assert.equal(diagnosticsButton.hidden, true);
    assert.equal(docMock.activeElement, status);
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else delete globalThis.document;
  }
});
