import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { prepareJpgZip } from '../src/output/zip-limits.js';

const assetResolve = (specifier, context, nextResolve) => {
  const query = specifier.indexOf('?');
  if (query === -1) return nextResolve(specifier, context);
  const resolved = nextResolve(specifier.slice(0, query), context);
  return {
    shortCircuit: true,
    format: 'module',
    url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(resolved.url)}`)}`,
  };
};
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: assetResolve });
} else {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'issue-19-'));
  const file = join(dir, 'hooks.mjs');
  await writeFile(file, `export function resolve(specifier, context, nextResolve) {\n  const query = specifier.indexOf('?');\n  if (query === -1) return nextResolve(specifier, context);\n  const resolved = nextResolve(specifier.slice(0, query), context);\n  return { shortCircuit: true, format: 'module', url: 'data:text/javascript,' + encodeURIComponent('export default ' + JSON.stringify(resolved.url)) };\n}\n`);
  await nodeModule.register(pathToFileURL(file));
}

const { exportDocument } = await import('../src/output.js');

const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=';
const jpeg = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));
const PAGE_TOO_LARGE = '한 번에 PDF로 내보내기에는 문서가 너무 커요. JPG로 저장해 주세요.';
const TOTAL_TOO_LARGE = '한 번에 PDF로 내보내기에는 문서가 너무 커요. 페이지를 나누어 내보내거나 JPG로 저장해 주세요.';

function jpegBlob() {
  return new Blob([jpeg], { type: 'image/jpeg' });
}

function page(image) {
  return { image, width: 1, height: 1 };
}

test('JPG ZIP accepts the classic entry count boundary and rejects one more entry', () => {
  const pages = Array(0xffff).fill(page({ size: 0 }));
  const entryName = prepareJpgZip(pages, 'scan');
  assert.equal(entryName(0), 'scan-00001.jpg');
  assert.equal(entryName(pages.length - 1), 'scan-65535.jpg');

  pages.push(pages[0]);
  assert.throws(() => prepareJpgZip(pages, 'scan'), /페이지를 나누어/);
});

test('JPG ZIP keeps selected bytes and uses actual UTF-8 ZIP overhead at the offset boundary', async () => {
  const first = Uint8Array.of(1, 2);
  const last = Uint8Array.of(3, 4, 5);
  const doc = {
    title: '한/글📷',
    pages: [page(new Blob([first])), page(jpegBlob()), page(new Blob([last]))],
  };
  const { blob, filename } = await exportDocument(doc, 'jpg', undefined, { pageIndices: [2, 0] });
  assert.equal(filename, '한_글📷.zip');
  const archive = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(Object.entries(unzipSync(archive)), [
    ['한_글📷-001.jpg', last],
    ['한_글📷-002.jpg', first],
  ]);

  const directoryOffset = new DataView(archive.buffer).getUint32(archive.length - 22 + 16, true);
  const maxFirstSize = 0xffffffff - directoryOffset + last.length;
  const entryName = prepareJpgZip([page({ size: maxFirstSize }), doc.pages[0]], '한_글📷');
  assert.equal(entryName(1), '한_글📷-002.jpg');

  const unreadable = {
    size: maxFirstSize + 1,
    slice: () => assert.fail('ZIP preflight must not slice the image'),
    arrayBuffer: () => assert.fail('ZIP preflight must not read the image'),
  };
  const oversized = { ...doc, pages: [doc.pages[0], page(unreadable)] };
  await assert.rejects(
    exportDocument(oversized, 'jpg', () => assert.fail('ZIP export must not start'), { pageIndices: [1, 0] }),
    /페이지를 나누어/,
  );
});

test('multi-page jpg keeps one arrayBuffer in flight and reports progress before the zip resolves', async () => {
  let inflight = 0;
  let maxInflight = 0;
  const releases = [];
  const pages = [0, 1, 2].map((index) => page({
    size: jpeg.byteLength,
    slice(start, end) {
      return {
        arrayBuffer() {
          inflight += 1;
          maxInflight = Math.max(maxInflight, inflight);
          return new Promise((resolve) => {
            releases.push(() => {
              inflight -= 1;
              const copy = jpeg.slice(start, end);
              if (end === jpeg.byteLength) copy[copy.length - 1] = index;
              resolve(copy.buffer);
            });
          });
        },
      };
    },
  }));
  const progress = [];
  let resolved = false;
  const pending = exportDocument({ title: '노트', pages }, 'jpg', (event) => {
    assert.equal(resolved, false);
    assert.equal(inflight, 0);
    progress.push(event);
  }).then((value) => {
    resolved = true;
    return value;
  });
  let released = 0;
  const started = Date.now();
  while (released < pages.length) {
    assert.ok(releases.length <= 1, 'zip path started more than one page read');
    if (releases.length === 1) {
      assert.equal(inflight, 1);
      releases.shift()();
      released += 1;
    } else if (Date.now() - started > 2000) {
      throw new Error('jpg export did not request the next page');
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const exported = await pending;
  assert.equal(maxInflight, 1);
  assert.deepEqual(progress, [
    { completed: 1, total: 3 },
    { completed: 2, total: 3 },
    { completed: 3, total: 3 },
  ]);
  assert.equal(exported.filename, '노트.zip');
  const entries = unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['노트-001.jpg', '노트-002.jpg', '노트-003.jpg']);
  for (let index = 0; index < 3; index += 1) {
    const expected = jpeg.slice();
    expected[expected.length - 1] = index;
    assert.deepEqual(entries[`노트-00${index + 1}.jpg`], expected);
  }
});

test('single-page jpg returns the original blob and keeps the filename', async () => {
  const image = jpegBlob();
  const progress = [];
  const exported = await exportDocument({ title: '한장', pages: [page(image)] }, 'jpg', (event) => {
    progress.push(event);
  });
  assert.equal(exported.blob, image);
  assert.equal(exported.filename, '한장.jpg');
  assert.deepEqual(progress, [{ completed: 1, total: 1 }]);
});

test('multi-page jpg snapshots each chunk as a blob part instead of retaining the page buffer', async () => {
  const retained = [];
  const pages = [0, 1].map((index) => page({
    size: jpeg.byteLength,
    slice(start, end) {
      return {
        arrayBuffer: async () => {
          const copy = jpeg.slice(start, end);
          if (end === jpeg.byteLength) copy[copy.length - 1] = index;
          retained.push(copy);
          return copy.buffer;
        },
      };
    },
  }));
  const exported = await exportDocument({ title: '스냅샷', pages }, 'jpg', ({ completed }) => {
    retained[completed - 1][retained[completed - 1].length - 1] = 99;
  });
  for (const copy of retained) assert.equal(copy[copy.length - 1], 99);
  const entries = unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['스냅샷-001.jpg', '스냅샷-002.jpg']);
  for (let index = 0; index < 2; index += 1) {
    const expected = jpeg.slice();
    expected[expected.length - 1] = index;
    assert.deepEqual(entries[`스냅샷-00${index + 1}.jpg`], expected);
  }
});

test('jpg blobs larger than one chunk are zipped from slices without changing content', async () => {
  const chunkBytes = 1024 * 1024;
  const payloads = [0, 1].map((pageIndex) => {
    const bytes = new Uint8Array(chunkBytes * 2 + 123 + pageIndex);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = pageIndex + (i % 251);
    return bytes;
  });
  const pages = payloads.map((bytes) => page(new Blob([bytes], { type: 'image/jpeg' })));
  const exported = await exportDocument({ title: '큰장', pages }, 'jpg');
  const entries = unzipSync(new Uint8Array(await exported.blob.arrayBuffer()));
  assert.deepEqual(Object.keys(entries), ['큰장-001.jpg', '큰장-002.jpg']);
  for (let index = 0; index < payloads.length; index += 1) {
    assert.deepEqual(entries[`큰장-00${index + 1}.jpg`], payloads[index]);
  }
});

test('oversized pdf pages reject before any byte read', async () => {
  let reads = 0;
  const unread = (size) => ({
    size,
    arrayBuffer() {
      reads += 1;
      throw new Error('should not read');
    },
  });
  const pageLimit = 40 * 1024 * 1024;
  const cases = [
    { pages: [page(unread(pageLimit + 1))], message: PAGE_TOO_LARGE },
    { pages: [page(unread(33 * 1024 * 1024)), page(unread(33 * 1024 * 1024)), page(unread(33 * 1024 * 1024))], message: TOTAL_TOO_LARGE },
    { pages: [page(unread(pageLimit)), page(unread(25 * 1024 * 1024))], message: TOTAL_TOO_LARGE },
    { pages: [page(unread(35 * 1024 * 1024)), page(unread(35 * 1024 * 1024)), page(unread(pageLimit + 1))], message: PAGE_TOO_LARGE },
  ];
  for (const { pages, message } of cases) {
    for (const format of ['pdf', 'pdf-original']) {
      await assert.rejects(
        () => exportDocument({ title: '큰문서', pages }, format),
        (error) => error instanceof Error && error.message === message,
      );
    }
  }
  assert.equal(reads, 0);
});

test('pdf pages exactly at the 40MiB page and 64MiB total limits are allowed', async () => {
  const fakeSized = (size) => ({
    size,
    arrayBuffer: async () => jpeg.slice().buffer,
  });
  const mib = 1024 * 1024;
  const single = await exportDocument({ title: '경계', pages: [page(fakeSized(40 * mib))] }, 'pdf');
  assert.equal(Buffer.from(new Uint8Array(await single.blob.arrayBuffer()).subarray(0, 5)).toString('utf8'), '%PDF-');
  const progress = [];
  const total = await exportDocument({
    title: '경계합계',
    pages: [page(fakeSized(40 * mib)), page(fakeSized(16 * mib)), page(fakeSized(8 * mib))],
  }, 'pdf-original', (event) => progress.push(event));
  assert.equal(Buffer.from(new Uint8Array(await total.blob.arrayBuffer()).subarray(0, 5)).toString('utf8'), '%PDF-');
  assert.deepEqual(progress.at(-1), { completed: 3, total: 3 });
});

test('two small jpeg pages export a pdf and report progress without fetching a font', async () => {
  const previous = globalThis.fetch;
  const fetches = [];
  globalThis.fetch = async (input, init) => {
    fetches.push(String(input));
    return previous(input, init);
  };
  try {
    const progress = [];
    let resolved = false;
    const exported = await exportDocument({
      title: '두장',
      pages: [page(jpegBlob()), page(jpegBlob())],
    }, 'pdf', (event) => {
      assert.equal(resolved, false);
      progress.push(event);
    }).then((value) => {
      resolved = true;
      return value;
    });
    assert.deepEqual(progress, [
      { completed: 1, total: 2 },
      { completed: 2, total: 2 },
    ]);
    assert.equal(exported.filename, '두장.pdf');
    const bytes = new Uint8Array(await exported.blob.arrayBuffer());
    assert.equal(Buffer.from(bytes.subarray(0, 5)).toString('utf8'), '%PDF-');
    assert.equal(fetches.length, 0);
  } finally {
    globalThis.fetch = previous;
  }
});
