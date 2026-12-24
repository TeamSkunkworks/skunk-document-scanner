import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { createServer } from 'vite';
import { launchChromium } from './launch-chromium.js';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MAX_BACKUP_MANIFEST_BYTES,
  createBackupBlob,
  parseBackupBlob,
} from '../src/backup.js';

function createCountingBlob(bytes, type) {
  const raw = new Blob([bytes], { type });
  let reads = 0;
  return {
    blob: {
      size: raw.size,
      type: raw.type,
      slice(start, end, contentType) {
        const part = raw.slice(start, end, contentType);
        return {
          size: part.size,
          type: part.type,
          slice: (...args) => part.slice(...args),
          async arrayBuffer() {
            reads += 1;
            return part.arrayBuffer();
          },
        };
      },
      async arrayBuffer() {
        reads += 1;
        return raw.arrayBuffer();
      },
    },
    getReads() {
      return reads;
    },
  };
}

function defaultSettings() {
  return {
    mode: 'document',
    corners: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 0,
    erasures: [],
  };
}

function makeEntry(sourceBlob, pageBlob, id = 'doc-1') {
  return {
    doc: {
      id,
      title: '테스트 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      pages: [
        {
          id: `${id}-page-1`,
          sourceId: `${id}-source-1`,
          side: 0,
          width: 400,
          height: 600,
          image: pageBlob,
          ocr: { text: '테스트 텍스트', lines: [], edited: true },
          preservedOcr: null,
        },
      ],
    },
    sources: [
      {
        id: `${id}-source-1`,
        blob: sourceBlob,
        settings: defaultSettings(),
      },
    ],
  };
}

test('createBackupBlob reads each source and page blob only once and preserves v1 format', async () => {
  const sourceBytes = new Uint8Array([1, 2, 3, 4, 5]);
  const pageBytes = new Uint8Array([10, 20, 30, 40]);
  const source = createCountingBlob(sourceBytes, 'image/png');
  const page = createCountingBlob(pageBytes, 'image/jpeg');

  const { blob, filename } = await createBackupBlob([makeEntry(source.blob, page.blob)], {
    exportedAt: 1700000002000,
  });

  assert.equal(filename, '테스트 문서-백업.zip');
  assert.equal(source.getReads(), 1);
  assert.equal(page.getReads(), 1);

  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.exportedAt, 1700000002000);
  assert.equal(parsed.documents.length, 1);
  assert.deepEqual(new Uint8Array(await parsed.documents[0].sources[0].blob.arrayBuffer()), sourceBytes);
  assert.deepEqual(new Uint8Array(await parsed.documents[0].doc.pages[0].image.arrayBuffer()), pageBytes);
});

test('createBackupBlob rejects immediately when AbortSignal is already aborted', async () => {
  const source = createCountingBlob(new Uint8Array([1, 2, 3]), 'image/png');
  const page = createCountingBlob(new Uint8Array([4, 5, 6]), 'image/jpeg');
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    createBackupBlob([makeEntry(source.blob, page.blob)], { signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(source.getReads(), 0);
  assert.equal(page.getReads(), 0);
});

test('createBackupBlob stops when aborted during progress callback', async () => {
  const source = createCountingBlob(new Uint8Array([1, 2, 3]), 'image/png');
  const page = createCountingBlob(new Uint8Array([4, 5, 6]), 'image/jpeg');
  const controller = new AbortController();
  const seen = [];

  await assert.rejects(
    createBackupBlob([makeEntry(source.blob, page.blob)], {
      signal: controller.signal,
      onProgress(progress) {
        seen.push(progress);
        controller.abort();
      },
    }),
    (error) => error?.name === 'AbortError',
  );
  assert.deepEqual(seen, [{ completed: 1, total: 3 }]);
  assert.equal(source.getReads(), 1);
  assert.equal(page.getReads(), 0);
});

test('createBackupBlob stops mid-chunk when aborted inside a multi-chunk blob', async () => {
  const chunkSize = 1024 * 1024;
  const largeBytes = new Uint8Array(chunkSize * 3);
  const controller = new AbortController();
  const raw = new Blob([largeBytes], { type: 'image/png' });
  let reads = 0;
  const abortingBlob = {
    size: raw.size,
    type: raw.type,
    slice(start, end, contentType) {
      const part = raw.slice(start, end, contentType);
      return {
        size: part.size,
        type: part.type,
        slice: (...args) => part.slice(...args),
        async arrayBuffer() {
          reads += 1;
          const buffer = await part.arrayBuffer();
          controller.abort();
          return buffer;
        },
      };
    },
    async arrayBuffer() {
      return raw.arrayBuffer();
    },
  };
  const page = createCountingBlob(new Uint8Array([1, 2]), 'image/jpeg');

  await assert.rejects(
    createBackupBlob([makeEntry(abortingBlob, page.blob)], { signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(reads, 1);
  assert.equal(page.getReads(), 0);
});

test('createBackupBlob rejects oversized manifest.json before writing manifest entry', async () => {
  const source = createCountingBlob(new Uint8Array([1, 2, 3]), 'image/png');
  const page = createCountingBlob(new Uint8Array([4, 5, 6]), 'image/jpeg');
  const entry = makeEntry(source.blob, page.blob);
  entry.doc.pages[0].ocr = { text: 'a'.repeat(MAX_BACKUP_MANIFEST_BYTES), lines: [], edited: true };

  await assert.rejects(
    createBackupBlob([entry], { exportedAt: 1700000002000 }),
    (error) => error?.backupKind === 'too-large' && /manifest\.json/.test(error.message),
  );
});

test('parseBackupBlob rejects oversized manifest.json before JSON.parse', async () => {
  const oversized = new Uint8Array(MAX_BACKUP_MANIFEST_BYTES + 1);
  oversized.fill(0x20);
  const zipBytes = zipSync({ 'manifest.json': oversized }, { level: 6 });
  const blob = new Blob([zipBytes], { type: 'application/zip' });

  await assert.rejects(
    parseBackupBlob(blob),
    (error) => error?.backupKind === 'too-large' && /manifest\.json/.test(error.message),
  );
});

function crc(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
  }
  return ((value ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

test('parseBackupBlob stays compatible with legacy v1 backups that store manifest.json first', async () => {
  const sourceBytes = new Uint8Array([7, 8, 9]);
  const pageBytes = new Uint8Array([4, 5, 6]);
  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: 1700000002000,
    includesOriginals: true,
    documents: [{
      id: 'legacy-doc',
      title: '이전 백업 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      sources: [{
        id: 'legacy-source',
        file: 'documents/0/sources/0.png',
        type: 'image/png',
        size: sourceBytes.length,
        crc32: crc(sourceBytes),
        settings: defaultSettings(),
      }],
      pages: [{
        id: 'legacy-page',
        sourceId: 'legacy-source',
        side: 0,
        width: 100,
        height: 100,
        file: 'documents/0/pages/0.jpg',
        type: 'image/jpeg',
        size: pageBytes.length,
        crc32: crc(pageBytes),
        ocr: null,
        preservedOcr: null,
      }],
    }],
  };
  const zipBytes = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest)),
    'documents/0/sources/0.png': sourceBytes,
    'documents/0/pages/0.jpg': pageBytes,
  }, { level: 0 });
  const parsed = await parseBackupBlob(new Blob([zipBytes], { type: 'application/zip' }));
  assert.equal(parsed.documents[0].doc.id, 'legacy-doc');
  assert.deepEqual(new Uint8Array(await parsed.documents[0].sources[0].blob.arrayBuffer()), sourceBytes);
  assert.deepEqual(new Uint8Array(await parsed.documents[0].doc.pages[0].image.arrayBuffer()), pageBytes);
});

test('parseBackupBlob validates empty and multi-chunk entries in one pass, yields between chunks, and rejects corruption', async () => {
  const emptySource = new Blob([], { type: 'image/png' });
  const multiChunkBytes = new Uint8Array(2 * 1024 * 1024 + 512 * 1024);
  for (let index = 0; index < multiChunkBytes.length; index += 1) {
    multiChunkBytes[index] = (index * 31 + 7) & 0xff;
  }
  const multiChunkPage = new Blob([multiChunkBytes], { type: 'image/jpeg' });
  const { blob } = await createBackupBlob([makeEntry(emptySource, multiChunkPage, 'doc-stream')], {
    exportedAt: 1700000002000,
  });

  let sliceReads = 0;
  let yieldedBetweenSlices = false;
  let macrotaskFired = false;
  const wrappedBlob = {
    size: blob.size,
    type: blob.type,
    slice(start, end, contentType) {
      const part = blob.slice(start, end, contentType);
      return {
        size: part.size,
        type: part.type,
        slice: (...args) => part.slice(...args),
        async arrayBuffer() {
          sliceReads += 1;
          if (sliceReads === 1) {
            const probe = new MessageChannel();
            probe.port1.onmessage = () => {
              macrotaskFired = true;
              probe.port1.close();
              probe.port2.close();
            };
            probe.port2.postMessage(null);
          } else if (sliceReads === 2 && macrotaskFired) {
            yieldedBetweenSlices = true;
          }
          return part.arrayBuffer();
        },
      };
    },
  };

  const parsed = await parseBackupBlob(wrappedBlob);
  assert.equal(parsed.documents.length, 1);
  assert.equal(parsed.documents[0].sources[0].blob.size, 0);
  assert.deepEqual(new Uint8Array(await parsed.documents[0].doc.pages[0].image.arrayBuffer()), multiChunkBytes);
  assert.equal(yieldedBetweenSlices, true);

  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  const corruptedPayload = rawBytes.slice();
  const markerOffset = Math.floor(corruptedPayload.length / 2);
  corruptedPayload[markerOffset] ^= 0x01;
  await assert.rejects(
    parseBackupBlob(new Blob([corruptedPayload], { type: 'application/zip' })),
    (error) => error?.backupKind === 'corrupt',
  );

  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: 1700000002000,
    includesOriginals: true,
    documents: [{
      id: 'empty-check-doc',
      title: '빈 파일 검증 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      sources: [{
        id: 'empty-source',
        file: 'documents/0/sources/0.png',
        type: 'image/png',
        size: 0,
        crc32: '00000000',
        settings: defaultSettings(),
      }],
      pages: [{
        id: 'empty-page',
        sourceId: 'empty-source',
        side: 0,
        width: 100,
        height: 100,
        file: 'documents/0/pages/0.jpg',
        type: 'image/jpeg',
        size: 0,
        crc32: '11111111',
        ocr: null,
        preservedOcr: null,
      }],
    }],
  };
  const badEmptyZip = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest)),
    'documents/0/sources/0.png': new Uint8Array(0),
    'documents/0/pages/0.jpg': new Uint8Array(0),
  }, { level: 0 });
  await assert.rejects(
    parseBackupBlob(new Blob([badEmptyZip], { type: 'application/zip' })),
    (error) => error?.backupKind === 'corrupt',
  );
});

test('parseBackupBlob validates deflate-compressed entries with streaming CRC32 and rejects mismatched checksums', async () => {
  const sourceBytes = new Uint8Array(64 * 1024);
  const pageBytes = new Uint8Array(256 * 1024);
  for (let index = 0; index < sourceBytes.length; index += 1) {
    sourceBytes[index] = (index % 251) & 0xff;
  }
  for (let index = 0; index < pageBytes.length; index += 1) {
    pageBytes[index] = ((index >> 4) + (index % 17)) & 0xff;
  }
  const makeManifest = (pageCrc) => ({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: 1700000003000,
    includesOriginals: true,
    documents: [{
      id: 'deflate-doc',
      title: '압축 백업 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      sources: [{
        id: 'deflate-source',
        file: 'documents/0/sources/0.png',
        type: 'image/png',
        size: sourceBytes.length,
        crc32: crc(sourceBytes),
        settings: defaultSettings(),
      }],
      pages: [{
        id: 'deflate-page',
        sourceId: 'deflate-source',
        side: 0,
        width: 100,
        height: 100,
        file: 'documents/0/pages/0.jpg',
        type: 'image/jpeg',
        size: pageBytes.length,
        crc32: pageCrc,
        ocr: null,
        preservedOcr: null,
      }],
    }],
  });

  const validDeflateZip = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(makeManifest(crc(pageBytes)))),
    'documents/0/sources/0.png': sourceBytes,
    'documents/0/pages/0.jpg': pageBytes,
  });
  assert.ok(validDeflateZip.length < sourceBytes.length + pageBytes.length);

  const parsed = await parseBackupBlob(new Blob([validDeflateZip], { type: 'application/zip' }));
  assert.equal(parsed.documents.length, 1);
  assert.equal(parsed.documents[0].doc.id, 'deflate-doc');
  assert.deepEqual(new Uint8Array(await parsed.documents[0].sources[0].blob.arrayBuffer()), sourceBytes);
  assert.deepEqual(new Uint8Array(await parsed.documents[0].doc.pages[0].image.arrayBuffer()), pageBytes);

  const badCrc = crc(pageBytes) === '00000000' ? '00000001' : '00000000';
  const badDeflateZip = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(makeManifest(badCrc))),
    'documents/0/sources/0.png': sourceBytes,
    'documents/0/pages/0.jpg': pageBytes,
  });
  await assert.rejects(
    parseBackupBlob(new Blob([badDeflateZip], { type: 'application/zip' })),
    (error) => error?.backupKind === 'corrupt',
  );
});

test('parseBackupBlob yields during high-ratio deflate expansion within a single input slice', async (t) => {
  const OriginalMessageChannel = globalThis.MessageChannel;
  let yieldPosts = 0;
  let closedPorts = 0;
  class TrackingMessageChannel extends OriginalMessageChannel {
    constructor() {
      super();
      const origPost = this.port2.postMessage.bind(this.port2);
      const origClose1 = this.port1.close.bind(this.port1);
      const origClose2 = this.port2.close.bind(this.port2);
      this.port2.postMessage = (...args) => {
        yieldPosts += 1;
        return origPost(...args);
      };
      this.port1.close = () => {
        closedPorts += 1;
        return origClose1();
      };
      this.port2.close = () => {
        closedPorts += 1;
        return origClose2();
      };
    }
  }
  globalThis.MessageChannel = TrackingMessageChannel;
  t.after(() => {
    globalThis.MessageChannel = OriginalMessageChannel;
  });

  const sourceBytes = new Uint8Array(16 * 1024);
  const pageBytes = new Uint8Array(6 * 1024 * 1024);
  for (let index = 0; index < pageBytes.length; index += 1) {
    pageBytes[index] = (index >> 16) & 0xff;
  }
  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: 1700000004000,
    includesOriginals: true,
    documents: [{
      id: 'deflate-yield-doc',
      title: '고압축 양보 테스트 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      sources: [{
        id: 'deflate-yield-source',
        file: 'documents/0/sources/0.png',
        type: 'image/png',
        size: sourceBytes.length,
        crc32: crc(sourceBytes),
        settings: defaultSettings(),
      }],
      pages: [{
        id: 'deflate-yield-page',
        sourceId: 'deflate-yield-source',
        side: 0,
        width: 100,
        height: 100,
        file: 'documents/0/pages/0.jpg',
        type: 'image/jpeg',
        size: pageBytes.length,
        crc32: crc(pageBytes),
        ocr: null,
        preservedOcr: null,
      }],
    }],
  };

  const highRatioDeflateZip = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest)),
    'documents/0/sources/0.png': sourceBytes,
    'documents/0/pages/0.jpg': pageBytes,
  });
  assert.ok(highRatioDeflateZip.length < 1024 * 1024);

  const parsed = await parseBackupBlob(new Blob([highRatioDeflateZip], { type: 'application/zip' }));
  assert.equal(parsed.documents[0].doc.pages[0].image.size, pageBytes.length);
  assert.ok(yieldPosts >= 2, `expected multiple output-budget yields, got ${yieldPosts}`);
  assert.equal(closedPorts, 2);
});

test('createBackupBlob yields between files using MessageChannel and closes ports', async (t) => {
  const OriginalMessageChannel = globalThis.MessageChannel;
  let yieldPosts = 0;
  let closedPorts = 0;
  class TrackingMessageChannel extends OriginalMessageChannel {
    constructor() {
      super();
      const origPost = this.port2.postMessage.bind(this.port2);
      const origClose1 = this.port1.close.bind(this.port1);
      const origClose2 = this.port2.close.bind(this.port2);
      this.port2.postMessage = (...args) => {
        yieldPosts += 1;
        return origPost(...args);
      };
      this.port1.close = () => {
        closedPorts += 1;
        return origClose1();
      };
      this.port2.close = () => {
        closedPorts += 1;
        return origClose2();
      };
    }
  }
  globalThis.MessageChannel = TrackingMessageChannel;
  t.after(() => {
    globalThis.MessageChannel = OriginalMessageChannel;
  });

  const source = new Blob([new Uint8Array(64)], { type: 'image/png' });
  const page = new Blob([new Uint8Array(64)], { type: 'image/jpeg' });
  const { blob } = await createBackupBlob([
    makeEntry(source, page, 'doc-yield-1'),
    makeEntry(source, page, 'doc-yield-2'),
  ], { exportedAt: 1700000005000 });
  assert.ok(blob.size > 0);
  assert.equal(yieldPosts, 4);
  assert.equal(closedPorts, 2);
});

test('app document and library backups stop reading after cancellation', { timeout: 60_000 }, async (t) => {
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  const entry = makeEntry(null, null);
  await page.evaluate(async (entry) => {
    const { openLibrary } = await import('/src/store.js');
    const library = await openLibrary();
    entry.sources[0].blob = new Blob([new Uint8Array(2 * 1024 * 1024)], { type: 'image/png' });
    entry.doc.pages[0].image = new Blob([new Uint8Array([1])], { type: 'image/jpeg' });
    await library.restore([entry]);
  }, entry);
  await page.reload();
  await page.getByRole('button', { name: /테스트 문서/ }).first().click();
  await page.getByRole('heading', { name: '테스트 문서' }).waitFor();

  for (const kind of ['document', 'library']) {
    if (kind === 'library') {
      await page.locator('.back-link').click();
      await page.getByRole('heading', { name: '내 보관함' }).waitFor();
    }
    await page.evaluate(() => {
      const originalSlice = Blob.prototype.slice;
      window.__backupReads = 0;
      window.__restoreSlice = () => { Blob.prototype.slice = originalSlice; };
      Blob.prototype.slice = function (...args) {
        const part = originalSlice.apply(this, args);
        if (part.size === 1024 * 1024) {
          const read = part.arrayBuffer.bind(part);
          part.arrayBuffer = async () => {
            window.__backupReads += 1;
            if (window.__backupReads === 1) {
              await new Promise((resolve) => { window.__releaseBackupRead = resolve; });
            }
            return read();
          };
        }
        return part;
      };
    });
    await page.getByRole('button', { name: kind === 'document' ? '백업' : '전체 백업 만들기', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '백업 파일 만들기' }).click();
    await page.waitForFunction(() => window.__backupReads === 1);
    await dialog.getByRole('button', { name: '백업 만들기 중단' }).click();
    await page.evaluate(() => window.__releaseBackupRead());
    await dialog.locator('.inline-message').filter({ hasText: '중단했어요' }).waitFor();
    assert.equal(await page.evaluate(() => window.__backupReads), 1);
    assert.equal(await dialog.getByRole('button', { name: '백업 파일 만들기' }).isEnabled(), true);
    await page.evaluate(() => window.__restoreSlice());
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
});

test('openBackupDialog supports cancel button and Escape cancellation and retry', { timeout: 60_000 }, async (t) => {
  const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
  });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => { await context.close(); });
  const page = await context.newPage();
  await page.goto(origin);

  await page.evaluate(async () => {
    const { openBackupDialog } = await import('/src/actions/backup.js');
    let attempt = 0;
    window.__backupSignals = [];
    openBackupDialog({
      heading: '문서 백업',
      description: '중단 테스트 설명',
      createBackup(onProgress, { signal }) {
        attempt += 1;
        window.__backupSignals.push(signal);
        if (attempt === 1) {
          onProgress({ completed: 1, total: 5 });
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError'));
            }, { once: true });
          });
        }
        if (attempt === 2) {
          window.__emitProgress = onProgress;
          onProgress({ completed: 2, total: null, completedDocuments: 1, totalDocuments: 3 });
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError'));
            }, { once: true });
          });
        }
        onProgress({ completed: 5, total: 5 });
        return Promise.resolve({
          blob: new Blob(['ok'], { type: 'application/zip' }),
          filename: 'retry-backup.zip',
        });
      },
    });
  });

  const dialog = page.locator('dialog[open]');
  const createButton = dialog.locator('[data-create-backup]');
  const cancelButton = dialog.locator('[data-backup-cancel]');
  const status = dialog.locator('.inline-message');
  const progress = dialog.locator('.export-progress');
  const ready = dialog.locator('.export-ready');

  await createButton.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open] [data-backup-cancel]');
    const create = document.querySelector('dialog[open] [data-create-backup]');
    return el && !el.hidden && !el.disabled && create?.disabled;
  });
  const fixedTotalProgress = await progress.textContent();
  await cancelButton.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open] .inline-message');
    const cancel = document.querySelector('dialog[open] [data-backup-cancel]');
    const create = document.querySelector('dialog[open] [data-create-backup]');
    return /중단했어요/.test(el?.textContent ?? '') && cancel?.hidden && !create?.disabled;
  });
  const afterButtonCancel = await page.evaluate(() => ({
    status: document.querySelector('dialog[open] .inline-message').textContent,
    aborted: window.__backupSignals[0].aborted,
    cancelHidden: document.querySelector('dialog[open] [data-backup-cancel]').hidden,
    createEnabled: !document.querySelector('dialog[open] [data-create-backup]').disabled,
    focusedCreate: document.activeElement === document.querySelector('dialog[open] [data-create-backup]'),
  }));

  await createButton.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open] [data-backup-cancel]');
    const create = document.querySelector('dialog[open] [data-create-backup]');
    return window.__backupSignals.length === 2 && el && !el.hidden && !el.disabled && create?.disabled;
  });
  const streamingDocProgress = await progress.textContent();
  await page.evaluate(() => window.__emitProgress({ completed: 3, total: null, completedDocuments: 5, totalDocuments: 3 }));
  const clampedDocProgress = await progress.textContent();
  await page.evaluate(() => window.__emitProgress({ completed: 4, total: null }));
  const unknownTotalProgress = await progress.textContent();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open] .inline-message');
    const cancel = document.querySelector('dialog[open] [data-backup-cancel]');
    const create = document.querySelector('dialog[open] [data-create-backup]');
    return /중단했어요/.test(el?.textContent ?? '') && cancel?.hidden && !create?.disabled;
  });
  const afterEscapeCancel = await page.evaluate(() => ({
    dialogOpen: Boolean(document.querySelector('dialog[open]')),
    status: document.querySelector('dialog[open] .inline-message').textContent,
    aborted: window.__backupSignals[1].aborted,
    cancelHidden: document.querySelector('dialog[open] [data-backup-cancel]').hidden,
    createEnabled: !document.querySelector('dialog[open] [data-create-backup]').disabled,
    focusedCreate: document.activeElement === document.querySelector('dialog[open] [data-create-backup]'),
  }));

  await createButton.click();
  await page.waitForFunction(() => {
    const readyEl = document.querySelector('dialog[open] .export-ready');
    return readyEl && !readyEl.hidden;
  });
  const afterRetry = {
    readyVisible: await ready.isVisible(),
    filename: await ready.locator('.filename').textContent(),
    status: await status.textContent(),
    progress: await progress.textContent(),
  };

  await page.evaluate(() => document.querySelector('dialog[open]')?.close());

  assert.equal(fixedTotalProgress, '1/5개 파일');
  assert.equal(streamingDocProgress, '문서 1/3개 · 2개 파일');
  assert.equal(clampedDocProgress, '문서 3/3개 · 3개 파일');
  assert.equal(unknownTotalProgress, '4개 파일 처리 중');
  assert.equal(afterButtonCancel.aborted, true);
  assert.match(afterButtonCancel.status, /중단했어요/);
  assert.equal(afterButtonCancel.cancelHidden, true);
  assert.equal(afterButtonCancel.createEnabled, true);
  assert.equal(afterButtonCancel.focusedCreate, true);
  assert.equal(afterEscapeCancel.dialogOpen, true);
  assert.equal(afterEscapeCancel.aborted, true);
  assert.match(afterEscapeCancel.status, /중단했어요/);
  assert.equal(afterEscapeCancel.cancelHidden, true);
  assert.equal(afterEscapeCancel.createEnabled, true);
  assert.equal(afterEscapeCancel.focusedCreate, true);
  assert.equal(afterRetry.readyVisible, true);
  assert.equal(afterRetry.filename, 'retry-backup.zip');
  assert.match(afterRetry.status, /준비했어요/);
  assert.equal(afterRetry.progress, '');
});
