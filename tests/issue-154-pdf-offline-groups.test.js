import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { extractText, getDocumentProxy } from 'unpdf';
import { PDFDocument } from 'pdf-lib';
import {
  describePdfEngineResourceStatus,
  describePdfResourceStatus,
  PDF_ENGINE_RESOURCE_GROUPS,
  PDF_FONT_RESOURCE_GROUPS,
  PDF_SEARCHABLE_RESOURCE_GROUPS,
} from '../src/actions/optional-resources.js';
import {
  describeExportFormats,
  formatPdfImageOnlyNotice,
} from '../src/actions/export.js';
import { downloadBytes, launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';
import { resolve as resolveAsset } from './partial-export-asset-loader.js';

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

function makeRelease(revision, coreContents, optionalContents, groups) {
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
    decodedHashes: {},
    contents: { ...coreContents, ...optionalContents },
  };
}

function createOptionalEnv(release, fetchImpl, store = new Map()) {
  const listeners = new Map();
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const map = store.get(name);
      return {
        async put(key, response) {
          map.set(requestUrl(key), response);
        },
        async match(key) {
          const response = map.get(requestUrl(key));
          if (!response) return null;
          return typeof response.clone === 'function' ? response.clone() : response;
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
    crypto: globalThis.crypto,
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

const pdfOptionalContents = {
  'assets/es-test.js': 'pdf-engine',
  'assets/pako-test.js': 'pako-engine',
  'assets/fontkit-test.js': 'fontkit-font',
  'assets/GowunDodum-test.ttf': 'pdf-font',
};
const splitPdfGroups = {
  pdf: ['assets/es-test.js', 'assets/pako-test.js'],
  'pdf-font': ['assets/fontkit-test.js', 'assets/GowunDodum-test.ttf'],
  'pdf-searchable': [...Object.keys(pdfOptionalContents)],
};
const legacyPdfGroups = {
  'pdf-searchable': [...Object.keys(pdfOptionalContents)],
};

test('build separates the PDF engine from the searchable PDF font while keeping the legacy searchable group as their union', () => {
  const sw = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
  const files = injectedConstant(sw, 'FILES');
  const optionalFiles = injectedConstant(sw, 'OPTIONAL_FILES');
  const groups = injectedConstant(sw, 'OPTIONAL_GROUPS');
  const hashes = injectedConstant(sw, 'HASHES');

  assert.equal(files.some((file) => /GowunDodum|fontkit|pako-|^assets\/es-/.test(file)), false);

  assert.ok(groups.pdf.some((file) => /^assets\/es-[^/]+\.js$/.test(file)));
  assert.ok(groups.pdf.some((file) => /pako-[^/]+\.js$/.test(file)));
  assert.equal(groups.pdf.some((file) => /GowunDodum|fontkit|traineddata|tesseract-core|worker\.min/.test(file)), false);

  assert.ok(groups['pdf-font'].some((file) => /GowunDodum/.test(file)));
  assert.ok(groups['pdf-font'].some((file) => /fontkit\.es-[^/]+\.js$/.test(file)));
  assert.equal(groups['pdf-font'].some((file) => /^assets\/es-[^/]+\.js$|pako-|traineddata|tesseract-core|worker\.min/.test(file)), false);

  assert.deepEqual([...groups['pdf-searchable']].sort(), [...new Set([...groups.pdf, ...groups['pdf-font']])].sort());
  for (const file of groups['pdf-searchable']) assert.ok(optionalFiles.includes(file));
  for (const file of optionalFiles) assert.match(hashes[file] ?? '', /^[0-9a-f]{64}$/, `${file} should have a hash`);
});

test('PDF engine and searchable PDF font status text describe separate offline preparation', () => {
  assert.deepEqual(PDF_ENGINE_RESOURCE_GROUPS, ['pdf']);
  assert.deepEqual(PDF_FONT_RESOURCE_GROUPS, ['pdf-font']);
  assert.deepEqual(PDF_SEARCHABLE_RESOURCE_GROUPS, ['pdf', 'pdf-font']);

  assert.equal(describePdfEngineResourceStatus('ready', true), '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.');
  assert.equal(describePdfEngineResourceStatus('missing', true), '이미지 PDF 엔진을 아직 내려받지 않았어요.');
  assert.equal(describePdfEngineResourceStatus('missing', false), '이미지 PDF 엔진이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.');
  assert.match(describePdfEngineResourceStatus('preparing', true), /내려받는 중이에요/);
  assert.match(describePdfEngineResourceStatus('error', true), /준비하지 못했어요/);
  assert.match(describePdfEngineResourceStatus('error', true), /저장 공간/);
  assert.match(describePdfEngineResourceStatus('unavailable', true), /사용할 수 없어요/);

  assert.equal(describePdfResourceStatus('ready', true, true), '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.');
  assert.equal(describePdfResourceStatus('missing', true, true), '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.');
  assert.equal(describePdfResourceStatus('missing', false, true), '검색 가능한 PDF 글꼴이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.');
});

test('describeExportFormats marks an explicit image-only PDF without changing TXT or JPG descriptions', () => {
  const doc = {
    title: '문서',
    pages: [
      { id: 'p1', ocr: { text: '첫 장 본문', lines: [] } },
      { id: 'p2', ocr: { text: '', lines: [] } },
    ],
  };
  const searchable = describeExportFormats(doc);
  const imageOnly = describeExportFormats(doc, undefined, { imageOnly: true });

  assert.match(searchable.pdfA4, /2장 중 1장 텍스트 검색 가능/);
  assert.match(searchable.pdfOriginal, /2장 중 1장 텍스트 검색 가능/);
  assert.match(imageOnly.pdfA4, /이미지 전용이라 텍스트 검색 불가/);
  assert.match(imageOnly.pdfOriginal, /이미지 전용이라 텍스트 검색 불가/);
  assert.doesNotMatch(imageOnly.pdfA4, /텍스트 검색 가능/);
  assert.equal(imageOnly.txt, searchable.txt);
  assert.equal(imageOnly.jpg, searchable.jpg);

  const noTextDoc = { title: '문서', pages: [{ id: 'p1', ocr: { text: '', lines: [] } }] };
  assert.equal(describeExportFormats(noTextDoc, undefined, { imageOnly: true }).pdfA4, describeExportFormats(noTextDoc).pdfA4);
});

test('formatPdfImageOnlyNotice explains omitted search text only for explicit image-only results', () => {
  assert.equal(formatPdfImageOnlyNotice(null), '');
  assert.equal(formatPdfImageOnlyNotice(undefined), '');
  assert.equal(formatPdfImageOnlyNotice({ imageOnly: false, omittedSearchText: true }), '');
  assert.equal(formatPdfImageOnlyNotice({ imageOnly: true, omittedSearchText: false }), '이미지 전용 PDF로 만들었어요.');
  const notice = formatPdfImageOnlyNotice({ imageOnly: true, omittedSearchText: true });
  assert.match(notice, /이미지 전용 PDF로 만들었어요/);
  assert.match(notice, /검색 가능한 텍스트는 들어가지 않았어요/);
});

test('service worker prepares the PDF engine without the searchable font and the legacy group still requires every file', async () => {
  const release = makeRelease('rev-split', {
    'index.html': '<html>split</html>',
    'assets/index-split.js': 'core-split',
  }, pdfOptionalContents, splitPdfGroups);
  const requests = [];
  const online = { value: true };
  const env = createOptionalEnv(release, countingFetch(release, requests, online));
  await env.dispatch('install');
  assert.deepEqual(requests.map((url) => new URL(url).pathname.replace('/app/', '')).sort(), ['assets/index-split.js', 'index.html']);

  let messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf'] });
  assert.equal(messages.at(-1).state, 'missing');
  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf-font'] });
  assert.equal(messages.at(-1).state, 'missing');

  requests.length = 0;
  messages = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf'] });
  assert.equal(messages.at(-1).state, 'ready');
  assert.equal(messages.at(-1).completed, 2);
  assert.deepEqual(requests.map((url) => new URL(url).pathname.replace('/app/', '')).sort(), [...splitPdfGroups.pdf].sort());

  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf'] });
  assert.equal(messages.at(-1).state, 'ready');
  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf-font'] });
  assert.equal(messages.at(-1).state, 'missing');
  assert.deepEqual([...messages.at(-1).missing].sort(), [...splitPdfGroups['pdf-font']].sort());
  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf-searchable'] });
  assert.equal(messages.at(-1).state, 'missing');

  online.value = false;
  for (const file of splitPdfGroups.pdf) {
    const response = await env.fetchUrl(`${scope}${file}`);
    assert.equal(await response.text(), pdfOptionalContents[file]);
  }
  await assert.rejects(() => env.fetchUrl(`${scope}assets/GowunDodum-test.ttf`));
  await assert.rejects(() => env.fetchUrl(`${scope}assets/fontkit-test.js`));

  online.value = true;
  requests.length = 0;
  messages = await env.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-font'] });
  assert.equal(messages.at(-1).state, 'ready');
  assert.deepEqual(requests.map((url) => new URL(url).pathname.replace('/app/', '')).sort(), [...splitPdfGroups['pdf-font']].sort());
  messages = await env.sendMessage({ type: 'skunk:optional-resources-status', groups: ['pdf-searchable'] });
  assert.equal(messages.at(-1).state, 'ready');
});

test('new PDF groups reuse files prepared under the legacy pdf-searchable group without network', async () => {
  const store = new Map();
  const coreA = { 'index.html': '<html>a</html>', 'assets/index-a154.js': 'core-a154' };
  const releaseA = makeRelease('rev-legacy154', coreA, pdfOptionalContents, legacyPdfGroups);
  const requestsA = [];
  const envA = createOptionalEnv(releaseA, countingFetch(releaseA, requestsA), store);
  await envA.dispatch('install');
  await envA.dispatch('activate');
  const preparedA = await envA.sendMessage({ type: 'skunk:prepare-optional-resources', groups: ['pdf-searchable'] });
  assert.equal(preparedA.at(-1).state, 'ready');
  assert.equal(preparedA.at(-1).completed, 4);

  const coreB = { 'index.html': '<html>b</html>', 'assets/index-b154.js': 'core-b154' };
  const releaseB = makeRelease('rev-split154', coreB, pdfOptionalContents, splitPdfGroups);
  const requestsB = [];
  const onlineB = { value: true };
  const envB = createOptionalEnv(releaseB, countingFetch(releaseB, requestsB, onlineB), store);
  await envB.dispatch('install');
  assert.equal(requestsB.some((url) => /es-test|pako-test|fontkit-test|GowunDodum-test/.test(url)), false);
  await envB.dispatch('activate');
  assert.equal(store.has(`skunk-scan:${scope}:rev-legacy154`), false);
  assert.equal(store.has(`skunk-scan:${scope}:rev-split154`), true);

  requestsB.length = 0;
  for (const groups of [['pdf'], ['pdf-font'], ['pdf-searchable']]) {
    const status = await envB.sendMessage({ type: 'skunk:optional-resources-status', groups });
    assert.equal(status.at(-1).state, 'ready');
  }
  assert.deepEqual(requestsB, []);

  onlineB.value = false;
  for (const file of Object.keys(pdfOptionalContents)) {
    const response = await envB.fetchUrl(`${scope}${file}`);
    assert.equal(await response.text(), pdfOptionalContents[file]);
  }
});

const nativeFetch = globalThis.fetch;
let fontFetchBroken = false;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? '';
  if (url.includes('GowunDodum')) {
    if (fontFetchBroken) return new Response('font unavailable', { status: 503 });
    const bytes = await readFile(fileURLToPath(url));
    return new Response(bytes, { status: 200 });
  }
  if (url.startsWith('file:')) {
    const bytes = await readFile(fileURLToPath(url));
    return new Response(bytes, { status: 200 });
  }
  return nativeFetch(input, init);
};

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: resolveAsset });
} else {
  nodeModule.register(new URL('./partial-export-asset-loader.js', import.meta.url));
}

const { exportDocument } = await import('../src/output.js');

const TINY_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
  0x00, 0x7f, 0xff, 0xd9,
]);

function makePdfPage(id, text) {
  return {
    id,
    width: 100,
    height: 100,
    image: new Blob([TINY_JPEG], { type: 'image/jpeg' }),
    ocr: { text, lines: [] },
  };
}

test('explicit image-only PDF export skips a broken searchable font while searchable export fails with guidance', async () => {
  const doc = {
    title: '이미지 전용 테스트',
    pages: [
      makePdfPage('p1', 'FIRST PAGE SEARCH MARKER'),
      makePdfPage('p2', 'SECOND PAGE SEARCH MARKER'),
    ],
  };
  fontFetchBroken = true;
  try {
    await assert.rejects(
      exportDocument(doc, 'pdf'),
      (error) => {
        assert.equal(error.code, 'pdf-font-unavailable');
        assert.match(error.message, /검색 가능한 PDF 글꼴을 불러오지 못했어요/);
        assert.match(error.message, /이미지 전용 PDF로 만들기를 선택/);
        return true;
      },
    );

    const completed = [];
    const imageOnly = await exportDocument(doc, 'pdf', ({ completed: done }) => { completed.push(done); }, { imageOnly: true });
    assert.deepEqual(completed, [1, 2]);
    assert.equal(imageOnly.textReport.imageOnly, true);
    assert.equal(imageOnly.textReport.omittedSearchText, true);
    assert.equal(imageOnly.textReport.hasSearchableText, false);
    assert.deepEqual(imageOnly.textReport.unsupportedChars, []);

    const imagePdf = await PDFDocument.load(await imageOnly.blob.arrayBuffer());
    assert.equal(imagePdf.getPageCount(), 2);
    const imageExtracted = await extractText(await getDocumentProxy(new Uint8Array(await imageOnly.blob.arrayBuffer())), { mergePages: false });
    assert.equal(imageExtracted.text.join('\n').replace(/\s/g, ''), '');
    assert.doesNotMatch(imageExtracted.text.join('\n'), /FIRST PAGE SEARCH MARKER|SECOND PAGE SEARCH MARKER/);

    const noTextDoc = { title: '본문 없음', pages: [makePdfPage('p1', '')] };
    const noTextImageOnly = await exportDocument(noTextDoc, 'pdf-original', undefined, { imageOnly: true });
    assert.equal(noTextImageOnly.textReport.imageOnly, true);
    assert.equal(noTextImageOnly.textReport.omittedSearchText, false);
  } finally {
    fontFetchBroken = false;
  }

  const searchable = await exportDocument(doc, 'pdf');
  assert.equal(searchable.textReport.imageOnly, false);
  assert.equal(searchable.textReport.omittedSearchText, false);
  assert.equal(searchable.textReport.hasSearchableText, true);
  const searchableExtracted = await extractText(await getDocumentProxy(new Uint8Array(await searchable.blob.arrayBuffer())), { mergePages: false });
  assert.match(searchableExtracted.text[0], /FIRST PAGE SEARCH MARKER/);
  assert.match(searchableExtracted.text[1], /SECOND PAGE SEARCH MARKER/);
});

async function createSampleImage(browser) {
  const page = await browser.newPage();
  try {
    const dataUrl = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 400;
      canvas.height = 560;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 400, 560);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText('IMAGE ONLY TEST', 40, 120);
      return canvas.toDataURL('image/jpeg', 0.9);
    });
    return {
      name: 'sample.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(dataUrl.split(',')[1], 'base64'),
    };
  } finally {
    await page.close();
  }
}

async function downloadExport(page, dialog, matcher) {
  await dialog.getByRole('button', { name: matcher }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.locator('.export-ready a[download]').click();
  const download = await downloadPromise;
  return downloadBytes(download);
}

test('export dialog prepares the PDF engine separately and creates an explicit image-only PDF offline', { timeout: 90_000 }, async () => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    const fixture = await createSampleImage(browser);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles([fixture]);
    await scanDialog.getByText('완료 · 1장').waitFor();
    await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).waitFor();

    const marker = 'IMAGE ONLY OFFLINE MARKER';
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const ocrDialog = page.locator('dialog[open]');
    await ocrDialog.getByLabel('현재 페이지 텍스트').fill(marker);
    await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
    await ocrDialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await ocrDialog.getByRole('button', { name: '닫기' }).click();
    await ocrDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog[open]');
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF 엔진을 아직 내려받지 않았어요.' }).waitFor();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.' }).waitFor();
    assert.equal(await exportDialog.locator('[data-pdf-image-only-row]').isHidden(), true);

    await exportDialog.locator('[data-prepare-pdf-engine]').click();
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.' }).waitFor();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.' }).waitFor();

    const cachedOptional = await page.evaluate(async () => {
      const names = await caches.keys();
      const optionalName = names.find((name) => name.endsWith(':optional'));
      const cache = await caches.open(optionalName);
      const keys = await cache.keys();
      return keys.map((request) => request.url);
    });
    assert.ok(cachedOptional.some((url) => /\/assets\/es-[^/]+\.js$/.test(url)));
    assert.ok(cachedOptional.some((url) => /\/assets\/pako-[^/]+\.js$/.test(url)));
    assert.equal(cachedOptional.some((url) => /GowunDodum|fontkit/.test(url)), false);

    await exportDialog.locator('[data-pdf-image-only-row]').waitFor({ state: 'visible' });
    assert.equal(await exportDialog.locator('[data-prepare-pdf]').isVisible(), true);
    await exportDialog.locator('[data-pdf-image-only]').check();
    assert.match(await exportDialog.locator('[data-format="pdf"] small').textContent(), /이미지 전용이라 텍스트 검색 불가/);
    assert.match(await exportDialog.locator('[data-format="pdf-original"] small').textContent(), /이미지 전용이라 텍스트 검색 불가/);

    const pdfBytes = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /이미지 전용 PDF로 만들었어요/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /검색 가능한 텍스트는 들어가지 않았어요/);
    const extracted = await extractText(await getDocumentProxy(new Uint8Array(pdfBytes)), { mergePages: false });
    assert.equal((extracted.text[0] ?? '').replace(/\s/g, ''), '');
    assert.doesNotMatch(extracted.text[0] ?? '', new RegExp(marker));

    await exportDialog.locator('[data-pdf-image-only]').uncheck();
    const txtBytes = await downloadExport(page, exportDialog, /텍스트 파일/);
    assert.equal(txtBytes.toString('utf8'), marker);

    await exportDialog.getByRole('button', { name: '닫기' }).click();
    await exportDialog.waitFor({ state: 'hidden' });

    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await page.reload();
    await page.getByRole('button', { name: '내보내기', exact: true }).waitFor();
    await page.getByRole('button', { name: '내보내기', exact: true }).click();
    const offlineDialog = page.locator('dialog[open]');
    await offlineDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.' }).waitFor();
    await offlineDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴이 아직 없어요. 네트워크에 연결한 뒤 오프라인으로 준비해 주세요.' }).waitFor();
    assert.equal(await offlineDialog.locator('[data-prepare-pdf]').isDisabled(), true);
    await offlineDialog.locator('[data-pdf-image-only-row]').waitFor({ state: 'visible' });
    await offlineDialog.locator('[data-pdf-image-only]').check();

    const offlinePdfBytes = await downloadExport(page, offlineDialog, /PDF 문서 · A4 맞춤/);
    assert.match(await offlineDialog.locator('.inline-message').textContent(), /이미지 전용 PDF로 만들었어요/);
    const offlineExtracted = await extractText(await getDocumentProxy(new Uint8Array(offlinePdfBytes)), { mergePages: false });
    assert.equal((offlineExtracted.text[0] ?? '').replace(/\s/g, ''), '');
    assert.doesNotMatch(offlineExtracted.text[0] ?? '', new RegExp(marker));

    await context.close();
  } finally {
    server.httpServer.close();
    await browser.close();
  }
});

test('export dialog shows font recovery controls in the same dialog when a ready font fails to load', { timeout: 90_000 }, async () => {
  const browser = await launchChromium();
  const server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    const fixture = await createSampleImage(browser);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles([fixture]);
    await scanDialog.getByText('완료 · 1장').waitFor();
    await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).waitFor();

    const marker = 'FONT FAILURE RECOVERY MARKER';
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const ocrDialog = page.locator('dialog[open]');
    await ocrDialog.getByLabel('현재 페이지 텍스트').fill(marker);
    await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
    await ocrDialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await ocrDialog.getByRole('button', { name: '닫기' }).click();
    await ocrDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog[open]');
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF 엔진을 아직 내려받지 않았어요.' }).waitFor();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.' }).waitFor();

    await exportDialog.locator('[data-prepare-pdf-engine]').click();
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.' }).waitFor();
    await exportDialog.locator('[data-prepare-pdf]').click();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF를 만들 글꼴을 오프라인으로 사용할 수 있어요.' }).waitFor();
    assert.equal(await exportDialog.locator('[data-prepare-pdf]').isHidden(), true);

    await page.evaluate(async () => {
      const names = await caches.keys();
      const optionalName = names.find((name) => name.endsWith(':optional'));
      const cache = await caches.open(optionalName);
      const keys = await cache.keys();
      const fontKey = keys.find((request) => /GowunDodum/.test(request.url));
      if (!fontKey) throw new Error('font cache entry missing');
      await cache.put(fontKey, new Response('broken font'));
    });
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);

    await exportDialog.locator('[data-format="pdf"]').click();
    await exportDialog.locator('.inline-message').filter({ hasText: '검색 가능한 PDF 글꼴을 불러오지 못했어요' }).waitFor();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 준비하지 못했어요' }).waitFor();
    assert.equal(await exportDialog.locator('[data-prepare-pdf]').isVisible(), true);
    assert.equal(await exportDialog.locator('[data-prepare-pdf]').isDisabled(), true);
    await exportDialog.locator('[data-pdf-image-only-row]').waitFor({ state: 'visible' });
    assert.equal(await exportDialog.locator('[data-pdf-image-only]').isEnabled(), true);

    await exportDialog.locator('[data-pdf-image-only]').check();
    const pdfBytes = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /이미지 전용 PDF로 만들었어요/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /검색 가능한 텍스트는 들어가지 않았어요/);
    const extracted = await extractText(await getDocumentProxy(new Uint8Array(pdfBytes)), { mergePages: false });
    assert.equal((extracted.text[0] ?? '').replace(/\s/g, ''), '');
    assert.doesNotMatch(extracted.text[0] ?? '', new RegExp(marker));

    await context.close();
  } finally {
    server.httpServer.close();
    await browser.close();
  }
});

test('export dialog honors the checked image-only choice while the searchable font is still preparing', { timeout: 90_000 }, async () => {
  const browser = await launchChromium();
  const server = await preview({
    plugins: [{
      name: 'slow-font-response',
      configurePreviewServer(innerServer) {
        innerServer.middlewares.use((request, response, next) => {
          if (!request.url?.includes('GowunDodum')) {
            next();
            return;
          }
          const timer = setTimeout(() => {
            if (!response.destroyed) next();
          }, 5_000);
          response.on('close', () => clearTimeout(timer));
        });
      },
    }],
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  try {
    const fixture = await createSampleImage(browser);
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

    await page.getByRole('button', { name: '사진 가져오기' }).first().click();
    const scanDialog = page.locator('dialog[open]');
    await scanDialog.locator('input[type="file"]').setInputFiles([fixture]);
    await scanDialog.getByText('완료 · 1장').waitFor();
    await scanDialog.getByRole('button', { name: '완료 · 1장' }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).waitFor();

    const marker = 'PREPARING RACE MARKER';
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const ocrDialog = page.locator('dialog[open]');
    await ocrDialog.getByLabel('현재 페이지 텍스트').fill(marker);
    await ocrDialog.getByRole('button', { name: '텍스트 저장' }).click();
    await ocrDialog.getByText('텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.', { exact: true }).waitFor();
    await ocrDialog.getByRole('button', { name: '닫기' }).click();
    await ocrDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '내보내기' }).click();
    const exportDialog = page.locator('dialog[open]');
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF 엔진을 아직 내려받지 않았어요.' }).waitFor();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 아직 내려받지 않았어요.' }).waitFor();

    await exportDialog.locator('[data-prepare-pdf-engine]').click();
    await exportDialog.locator('[data-pdf-engine-resource-status]').filter({ hasText: '이미지 PDF를 만들 엔진을 오프라인으로 사용할 수 있어요.' }).waitFor();
    await exportDialog.locator('[data-pdf-image-only]').check();
    assert.match(await exportDialog.locator('[data-format="pdf"] small').textContent(), /이미지 전용이라 텍스트 검색 불가/);

    await exportDialog.locator('[data-prepare-pdf]').click();
    await exportDialog.locator('[data-pdf-resource-status]').filter({ hasText: '검색 가능한 PDF 글꼴을 내려받는 중이에요.' }).waitFor();
    assert.equal(await exportDialog.locator('[data-pdf-image-only-row]').isHidden(), true);

    const pdfBytes = await downloadExport(page, exportDialog, /PDF 문서 · A4 맞춤/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /이미지 전용 PDF로 만들었어요/);
    assert.match(await exportDialog.locator('.inline-message').textContent(), /검색 가능한 텍스트는 들어가지 않았어요/);
    const extracted = await extractText(await getDocumentProxy(new Uint8Array(pdfBytes)), { mergePages: false });
    assert.equal((extracted.text[0] ?? '').replace(/\s/g, ''), '');
    assert.doesNotMatch(extracted.text[0] ?? '', new RegExp(marker));

    await context.close();
  } finally {
    server.httpServer.close();
    await browser.close();
  }
});
