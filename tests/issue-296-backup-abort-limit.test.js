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

test('parseBackupBlob stays compatible with legacy v1 backups that store manifest.json first', async () => {
  const sourceBytes = new Uint8Array([7, 8, 9]);
  const pageBytes = new Uint8Array([4, 5, 6]);
  const crc = (bytes) => {
    let value = 0xffffffff;
    for (const byte of bytes) {
      value ^= byte;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
    }
    return ((value ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
  };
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

  const result = await page.evaluate(async () => {
    const { openBackupDialog } = await import('/src/actions/backup.js');
    let attempt = 0;
    const signals = [];
    openBackupDialog({
      heading: '문서 백업',
      description: '중단 테스트 설명',
      createBackup(onProgress, { signal }) {
        attempt += 1;
        signals.push(signal);
        if (attempt <= 2) {
          onProgress({ completed: 1, total: 5 });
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

    const dialog = document.querySelector('dialog[open]');
    const createButton = dialog.querySelector('[data-create-backup]');
    const cancelButton = dialog.querySelector('[data-backup-cancel]');
    const status = dialog.querySelector('.inline-message');

    createButton.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cancelVisibleDuringRun = !cancelButton.hidden && !cancelButton.disabled;
    const createDisabledDuringRun = createButton.disabled;
    cancelButton.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterButtonCancel = {
      status: status.textContent,
      aborted: signals[0].aborted,
      cancelHidden: cancelButton.hidden,
      createEnabled: !createButton.disabled,
      focusedCreate: document.activeElement === createButton,
    };

    createButton.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cancelEvent = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancelEvent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterEscapeCancel = {
      prevented: cancelEvent.defaultPrevented,
      dialogOpen: dialog.open,
      status: status.textContent,
      aborted: signals[1].aborted,
      cancelHidden: cancelButton.hidden,
      createEnabled: !createButton.disabled,
    };

    createButton.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ready = dialog.querySelector('.export-ready');
    const afterRetry = {
      readyVisible: !ready.hidden,
      filename: ready.querySelector('.filename').textContent,
      status: status.textContent,
    };

    dialog.close();
    return { cancelVisibleDuringRun, createDisabledDuringRun, afterButtonCancel, afterEscapeCancel, afterRetry };
  });

  assert.equal(result.cancelVisibleDuringRun, true);
  assert.equal(result.createDisabledDuringRun, true);
  assert.equal(result.afterButtonCancel.aborted, true);
  assert.match(result.afterButtonCancel.status, /중단했어요/);
  assert.equal(result.afterButtonCancel.cancelHidden, true);
  assert.equal(result.afterButtonCancel.createEnabled, true);
  assert.equal(result.afterButtonCancel.focusedCreate, true);
  assert.equal(result.afterEscapeCancel.prevented, true);
  assert.equal(result.afterEscapeCancel.dialogOpen, true);
  assert.equal(result.afterEscapeCancel.aborted, true);
  assert.match(result.afterEscapeCancel.status, /중단했어요/);
  assert.equal(result.afterEscapeCancel.cancelHidden, true);
  assert.equal(result.afterEscapeCancel.createEnabled, true);
  assert.equal(result.afterRetry.readyVisible, true);
  assert.equal(result.afterRetry.filename, 'retry-backup.zip');
  assert.match(result.afterRetry.status, /준비했어요/);
});
