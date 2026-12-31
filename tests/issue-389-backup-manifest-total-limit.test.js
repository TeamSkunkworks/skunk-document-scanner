import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MAX_BACKUP_MANIFEST_BYTES,
  createBackupBlob as createRealBackupBlob,
} from '../src/backup.js';

const require = createRequire(import.meta.url);

async function loadBackupWithLimit(limit) {
  const sourcePath = new URL('../src/backup.js', import.meta.url);
  let source = await readFile(sourcePath, 'utf8');
  const limitDeclaration = 'const MAX_BACKUP_TOTAL_BYTES = 1024 * 1024 * 1024;';
  assert.ok(source.includes(limitDeclaration), 'MAX_BACKUP_TOTAL_BYTES declaration not found');
  source = source.replace(limitDeclaration, `const MAX_BACKUP_TOTAL_BYTES = ${limit};`);
  source = source.replaceAll("'./filename.js'", JSON.stringify(new URL('../src/filename.js', import.meta.url).href));
  source = source.replaceAll("'./ids.js'", JSON.stringify(new URL('../src/ids.js', import.meta.url).href));
  source = source.replaceAll("'./zip-stream.js'", JSON.stringify(new URL('../src/zip-stream.js', import.meta.url).href));
  source = source.replaceAll("'fflate'", JSON.stringify(pathToFileURL(require.resolve('fflate')).href));
  assert.ok(!/from\s+'\.\//.test(source), 'unhandled relative import in src/backup.js');
  assert.ok(!/from\s+'/.test(source), 'unhandled bare import in src/backup.js');
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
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

function makeEntry(sourceSize, pageSize, id = 'doc-1') {
  return {
    doc: {
      id,
      title: '경계 테스트',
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
          image: new Blob([new Uint8Array(pageSize)], { type: 'image/jpeg' }),
          ocr: null,
          preservedOcr: null,
        },
      ],
    },
    sources: [
      {
        id: `${id}-source-1`,
        blob: new Blob([new Uint8Array(sourceSize)], { type: 'image/png' }),
        settings: defaultSettings(),
      },
    ],
  };
}

function crc32Hex(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
  }
  return ((value ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function measureManifestBytes(sourceSize, pageSize, exportedAt) {
  const sourceBytes = new Uint8Array(sourceSize);
  const pageBytes = new Uint8Array(pageSize);
  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    includesOriginals: true,
    documents: [
      {
        id: 'doc-1',
        title: '경계 테스트',
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
        revision: 1,
        sources: [
          {
            id: 'doc-1-source-1',
            file: 'documents/0/sources/0.png',
            type: 'image/png',
            size: sourceSize,
            crc32: crc32Hex(sourceBytes),
            settings: defaultSettings(),
          },
        ],
        pages: [
          {
            id: 'doc-1-page-1',
            sourceId: 'doc-1-source-1',
            side: 0,
            width: 400,
            height: 600,
            file: 'documents/0/pages/0.jpg',
            type: 'image/jpeg',
            size: pageSize,
            crc32: crc32Hex(pageBytes),
            ocr: null,
            preservedOcr: null,
          },
        ],
      },
    ],
  };
  return {
    manifestBytes: new TextEncoder().encode(JSON.stringify(manifest)),
    sourceBytes,
    pageBytes,
  };
}

test('createBackupBlob and parseBackupBlob both accept when file bytes plus manifest bytes equal the total limit', async () => {
  const exportedAt = 1700000002000;
  const sourceSize = 100;
  const pageSize = 200;
  const { manifestBytes } = measureManifestBytes(sourceSize, pageSize, exportedAt);
  const exactLimit = sourceSize + pageSize + manifestBytes.length;
  const { createBackupBlob, parseBackupBlob } = await loadBackupWithLimit(exactLimit);

  const { blob } = await createBackupBlob([makeEntry(sourceSize, pageSize)], { exportedAt });
  const parsed = await parseBackupBlob(blob);
  assert.equal(parsed.documents.length, 1);
  assert.equal(parsed.documents[0].sources[0].blob.size, sourceSize);
  assert.equal(parsed.documents[0].doc.pages[0].image.size, pageSize);
});

test('createBackupBlob and parseBackupBlob both reject when file bytes fit but adding manifest.json exceeds the total limit', async () => {
  const exportedAt = 1700000002000;
  const sourceSize = 100;
  const pageSize = 200;
  const { manifestBytes, sourceBytes, pageBytes } = measureManifestBytes(sourceSize, pageSize, exportedAt);
  const limit = sourceSize + pageSize + manifestBytes.length - 1;
  assert.ok(sourceSize + pageSize <= limit);

  const { createBackupBlob, parseBackupBlob } = await loadBackupWithLimit(limit);

  await assert.rejects(
    createBackupBlob([makeEntry(sourceSize, pageSize)], { exportedAt }),
    (error) => error?.backupKind === 'too-large' && !/manifest\.json/.test(error.message),
  );

  async function* streamEntries() {
    yield makeEntry(sourceSize, pageSize);
  }
  await assert.rejects(
    createBackupBlob(streamEntries(), { exportedAt }),
    (error) => error?.backupKind === 'too-large' && !/manifest\.json/.test(error.message),
  );

  const zipBytes = zipSync({
    'documents/0/sources/0.png': sourceBytes,
    'documents/0/pages/0.jpg': pageBytes,
    'manifest.json': manifestBytes,
  }, { level: 0 });
  await assert.rejects(
    parseBackupBlob(new Blob([zipBytes], { type: 'application/zip' })),
    (error) => error?.backupKind === 'too-large' && !/manifest\.json/.test(error.message),
  );
});

test('createBackupBlob still checks manifest.json individual limit before total limit', async () => {
  const entry = makeEntry(3, 3);
  entry.doc.pages[0].ocr = { text: 'a'.repeat(MAX_BACKUP_MANIFEST_BYTES), lines: [], edited: true };

  await assert.rejects(
    createRealBackupBlob([entry], { exportedAt: 1700000002000 }),
    (error) => error?.backupKind === 'too-large' && /manifest\.json/.test(error.message),
  );
});
