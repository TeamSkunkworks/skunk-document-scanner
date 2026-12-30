import { safeName } from './filename.js';
import { isSafeId } from './ids.js';
import { normalizeTags } from './store.js';
import { ZIP_STREAM_CHUNK_BYTES, createZipPassThroughWriter } from './zip-stream.js';

export const BACKUP_FORMAT = 'skunk-scan-backup';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_MANIFEST_BYTES = 16 * 1024 * 1024;

const MAX_ZIP_ENTRIES = 0xffff;
const MAX_BACKUP_TOTAL_BYTES = 1024 * 1024 * 1024;
const ZIP_DEFLATE_SLICE_BYTES = 1024;
const MANIFEST_NAME = 'manifest.json';
const EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function backupError(kind, text) {
  const error = new Error(text);
  error.backupKind = kind;
  return error;
}

function corruptError() {
  return backupError('corrupt', '백업 파일이 손상되어 복원할 수 없어요. 기존 문서는 그대로 있어요.');
}

function unsupportedVersionError() {
  return backupError('unsupported-version', '지원하지 않는 백업 버전이에요. 최신 앱에서 만든 백업 파일을 사용해 주세요. 기존 문서는 그대로 있어요.');
}

function tooLargeError() {
  return backupError('too-large', '백업 파일이 너무 커요. 문서를 나누어 백업한 뒤 문서별로 복원해 주세요. 기존 문서는 그대로 있어요.');
}

function manifestTooLargeError(creating = false) {
  const text = creating
    ? '백업 정보 파일(manifest.json)이 너무 커서 백업을 만들 수 없어요. 문서를 나누어 백업해 주세요. 기존 문서는 그대로 있어요.'
    : '백업 정보 파일(manifest.json)이 너무 커서 복원할 수 없어요. 문서를 나누어 백업한 뒤 문서별로 복원해 주세요. 기존 문서는 그대로 있어요.';
  return backupError('too-large', text);
}

function createAbortError() {
  return new DOMException('백업 파일 만들기를 중단했어요.', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function creationError() {
  return new Error('백업을 만들 수 없어요. 문서 데이터가 손상됐어요. 기존 문서는 그대로 있어요.');
}

function missingOriginalError() {
  return new Error('원본 사진을 찾지 못해 백업을 만들 수 없어요. 기존 문서는 그대로 있어요.');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value >= 1;
}

function isValidTimestamp(value) {
  return isFiniteNumber(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}

function isBlobLike(value) {
  return Boolean(value) && typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0 && typeof value.slice === 'function';
}

function cloneJsonValue(value, makeError) {
  try {
    const cloned = JSON.parse(JSON.stringify(value));
    if (cloned === undefined) throw new Error('empty');
    return cloned;
  } catch {
    throw makeError();
  }
}

function validateSettings(settings, makeError) {
  if (!isPlainObject(settings)) throw makeError();
  if (!Array.isArray(settings.corners) || settings.corners.length !== 4) throw makeError();
  for (const corner of settings.corners) {
    if (!isPlainObject(corner) || !isFiniteNumber(corner.x) || !isFiniteNumber(corner.y)) throw makeError();
    if (corner.x < 0 || corner.x > 1 || corner.y < 0 || corner.y > 1) throw makeError();
  }
  for (let index = 0; index < 4; index += 1) {
    const a = settings.corners[index];
    const b = settings.corners[(index + 1) % 4];
    const c = settings.corners[(index + 2) % 4];
    if ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) <= 1e-7) throw makeError();
  }
  let twiceArea = 0;
  for (let index = 0; index < 4; index += 1) {
    const a = settings.corners[index];
    const b = settings.corners[(index + 1) % 4];
    twiceArea += a.x * b.y - a.y * b.x;
  }
  if (twiceArea / 2 < 0.0004) throw makeError();
  if ('mode' in settings && typeof settings.mode !== 'string') throw makeError();
  if ('split' in settings && settings.split !== null && !(isFiniteNumber(settings.split) && settings.split > 0 && settings.split < 1)) throw makeError();
  for (const key of ['turns', 'spreadTurns']) {
    if (key in settings && settings[key] !== undefined && !(Number.isInteger(settings[key]) && settings[key] >= 0 && settings[key] <= 3)) throw makeError();
  }
  if ('filter' in settings && settings.filter !== undefined && typeof settings.filter !== 'string') throw makeError();
  for (const key of ['brightness', 'contrast']) {
    if (key in settings && settings[key] !== undefined && !(Number.isInteger(settings[key]) && settings[key] >= -100 && settings[key] <= 100)) throw makeError();
  }
  if ('straighten' in settings && settings.straighten !== undefined && typeof settings.straighten !== 'boolean') throw makeError();
  if ('erasures' in settings && settings.erasures !== undefined) {
    if (!Array.isArray(settings.erasures)) throw makeError();
    for (const spot of settings.erasures) {
      if (spot !== null && !isPlainObject(spot)) throw makeError();
    }
  }
  return settings;
}

function normalizeOcr(value, makeError) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || typeof value.text !== 'string') throw makeError();
  if ('lines' in value && value.lines !== undefined) {
    if (!Array.isArray(value.lines)) throw makeError();
    for (const line of value.lines) {
      if (!isPlainObject(line)) throw makeError();
    }
  }
  return value;
}

function normalizePreservedOcr(value, makeError) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || typeof value.text !== 'string') throw makeError();
  return value;
}

function validateBackupTags(value, makeError) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw makeError();
  for (const tag of value) {
    if (typeof tag !== 'string') throw makeError();
  }
  return normalizeTags(value);
}

function normalizeBlobType(blob) {
  return String(blob?.type ?? '').split(';')[0].trim().toLowerCase();
}

function extensionForType(type) {
  return EXTENSIONS[type] ?? '.bin';
}

function crc32Update(crc, bytes) {
  let value = crc;
  for (let index = 0; index < bytes.length; index += 1) {
    value = CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return value >>> 0;
}

function formatCrc32(crc) {
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

async function blobChecksum(blob) {
  let crc = 0xffffffff;
  let size = 0;
  for (let offset = 0; offset < blob.size; offset += ZIP_STREAM_CHUNK_BYTES) {
    const end = Math.min(blob.size, offset + ZIP_STREAM_CHUNK_BYTES);
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    crc = crc32Update(crc, bytes);
    size += bytes.length;
  }
  return { size, crc32: formatCrc32(crc) };
}

function prepareCreationDocument(entry, docIndex, documentIds, signal) {
  throwIfAborted(signal);
  const doc = entry?.doc;
  const sourcesInput = entry?.sources;
  if (!isPlainObject(doc) || !Array.isArray(sourcesInput)) throw creationError();
  if (!isSafeId(doc.id) || typeof doc.title !== 'string') throw creationError();
  if (documentIds.has(doc.id)) throw creationError();
  documentIds.add(doc.id);
  if (doc.createdAt !== undefined && !isValidTimestamp(doc.createdAt)) throw creationError();
  if (doc.updatedAt !== undefined && !isValidTimestamp(doc.updatedAt)) throw creationError();
  const tags = validateBackupTags(doc.tags, creationError);
  if (!Array.isArray(doc.pages)) throw creationError();
  const sourceById = new Map();
  const preparedSources = [];
  for (const [sourceIndex, source] of sourcesInput.entries()) {
    throwIfAborted(signal);
    if (!isPlainObject(source) || !isSafeId(source.id)) throw creationError();
    if (sourceById.has(source.id)) throw creationError();
    if (!isBlobLike(source.blob)) throw missingOriginalError();
    const settings = validateSettings(cloneJsonValue(source.settings, creationError), creationError);
    const type = normalizeBlobType(source.blob);
    const meta = {
      id: source.id,
      file: `documents/${docIndex}/sources/${sourceIndex}${extensionForType(type)}`,
      type,
      size: source.blob.size,
      crc32: '',
      settings,
    };
    const record = { meta, blob: source.blob };
    sourceById.set(source.id, record);
    preparedSources.push(record);
  }
  const pageIds = new Set();
  const preparedPages = [];
  for (const [pageIndex, page] of doc.pages.entries()) {
    throwIfAborted(signal);
    if (!isPlainObject(page) || !isSafeId(page.id) || !isSafeId(page.sourceId)) throw creationError();
    if (pageIds.has(page.id)) throw creationError();
    pageIds.add(page.id);
    if (!sourceById.has(page.sourceId)) throw missingOriginalError();
    if (page.side !== undefined && page.side !== 0 && page.side !== 1) throw creationError();
    if (!isPositiveInteger(page.width) || !isPositiveInteger(page.height)) throw creationError();
    if (!isBlobLike(page.image)) throw creationError();
    if (page.importedFileKey !== undefined && typeof page.importedFileKey !== 'string') throw creationError();
    const ocr = normalizeOcr(page.ocr == null ? null : cloneJsonValue(page.ocr, creationError), creationError);
    const preservedOcr = normalizePreservedOcr(page.preservedOcr == null ? null : cloneJsonValue(page.preservedOcr, creationError), creationError);
    const type = normalizeBlobType(page.image);
    const meta = {
      id: page.id,
      sourceId: page.sourceId,
      side: page.side === 1 ? 1 : 0,
      width: page.width,
      height: page.height,
      file: `documents/${docIndex}/pages/${pageIndex}${extensionForType(type)}`,
      type,
      size: page.image.size,
      crc32: '',
      ocr,
      preservedOcr,
      ...(page.importedFileKey !== undefined ? { importedFileKey: page.importedFileKey } : {}),
    };
    preparedPages.push({ meta, blob: page.image });
  }
  const files = [
    ...preparedSources.map((source) => ({ name: source.meta.file, blob: source.blob, meta: source.meta })),
    ...preparedPages.map((page) => ({ name: page.meta.file, blob: page.blob, meta: page.meta })),
  ];
  const byteCount = files.reduce((sum, file) => sum + file.blob.size, 0);
  return {
    meta: {
      id: doc.id,
      title: doc.title,
      ...(tags.length ? { tags } : {}),
      createdAt: doc.createdAt ?? 0,
      updatedAt: doc.updatedAt ?? 0,
      revision: Number.isInteger(doc.revision) && doc.revision >= 0 ? doc.revision : 0,
      sources: preparedSources.map((source) => source.meta),
      pages: preparedPages.map((page) => page.meta),
    },
    files,
    byteCount,
  };
}

function prepareCreationDocuments(documents, signal) {
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new Error('백업할 문서가 없어요. 먼저 사진을 추가해 주세요.');
  }
  const documentIds = new Set();
  const prepared = [];
  for (const [docIndex, entry] of documents.entries()) {
    prepared.push(prepareCreationDocument(entry, docIndex, documentIds, signal));
  }
  const totalFiles = prepared.reduce((sum, doc) => sum + doc.files.length, 0);
  const totalBytes = prepared.reduce((sum, doc) => sum + doc.byteCount, 0);
  if (totalFiles + 1 > MAX_ZIP_ENTRIES || totalBytes > MAX_BACKUP_TOTAL_BYTES) throw tooLargeError();
  return prepared;
}

export async function createBackupBlob(documents, { exportedAt = Date.now(), filename, totalDocuments, onProgress, signal } = {}) {
  throwIfAborted(signal);
  if (!isValidTimestamp(exportedAt)) throw creationError();
  if (filename !== undefined && !isNonEmptyString(filename)) throw creationError();
  const isArrayInput = Array.isArray(documents);
  const isAsyncIterableInput = !isArrayInput && typeof documents?.[Symbol.asyncIterator] === 'function';
  if (!isArrayInput && !isAsyncIterableInput) {
    throw new Error('백업할 문서가 없어요. 먼저 사진을 추가해 주세요.');
  }
  const knownTotalDocuments = isPositiveInteger(totalDocuments) ? totalDocuments : null;
  let completed = 0;
  let actualTotalBytes = 0;
  let manifestDocuments = [];
  let knownTotal = null;
  let writer;
  const yielder = createYieldToMainThread();

  async function writeFiles(files, priorCompletedDocuments) {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      throwIfAborted(signal);
      let crc = 0xffffffff;
      let size = 0;
      await writer.addBlob(file.name, file.blob, {
        onChunk(bytes) {
          crc = crc32Update(crc, bytes);
          size += bytes.length;
        },
      });
      actualTotalBytes += size;
      if (actualTotalBytes > MAX_BACKUP_TOTAL_BYTES) throw tooLargeError();
      file.meta.size = size;
      file.meta.crc32 = formatCrc32(crc);
      completed += 1;
      const completedDocuments = index === files.length - 1
        ? priorCompletedDocuments + 1
        : priorCompletedDocuments;
      if (knownTotal !== null) {
        onProgress?.({ completed, total: knownTotal });
      } else if (knownTotalDocuments !== null) {
        onProgress?.({
          completed,
          total: null,
          completedDocuments: Math.min(completedDocuments, knownTotalDocuments),
          totalDocuments: knownTotalDocuments,
        });
      } else {
        onProgress?.({ completed, total: null });
      }
      if (knownTotal === null || completed < knownTotal) await yielder.yieldTurn();
    }
  }

  try {
    if (isArrayInput) {
      const prepared = prepareCreationDocuments(documents, signal);
      knownTotal = prepared.reduce((sum, doc) => sum + doc.files.length, 0) + 1;
      writer = await createZipPassThroughWriter({
        checkAborted: () => throwIfAborted(signal),
      });
      for (const doc of prepared) {
        await writeFiles(doc.files, manifestDocuments.length);
        manifestDocuments.push(doc.meta);
        doc.files = null;
      }
    } else {
      writer = await createZipPassThroughWriter({
        checkAborted: () => throwIfAborted(signal),
      });
      const documentIds = new Set();
      let docIndex = 0;
      let declaredFiles = 0;
      let declaredBytes = 0;
      for await (const entry of documents) {
        throwIfAborted(signal);
        const preparedDoc = prepareCreationDocument(entry, docIndex, documentIds, signal);
        declaredFiles += preparedDoc.files.length;
        declaredBytes += preparedDoc.byteCount;
        if (declaredFiles + 1 > MAX_ZIP_ENTRIES || declaredBytes > MAX_BACKUP_TOTAL_BYTES) throw tooLargeError();
        await writeFiles(preparedDoc.files, manifestDocuments.length);
        manifestDocuments.push(preparedDoc.meta);
        docIndex += 1;
      }
      if (manifestDocuments.length === 0) {
        throw new Error('백업할 문서가 없어요. 먼저 사진을 추가해 주세요.');
      }
    }
  } finally {
    yielder.close();
  }
  throwIfAborted(signal);
  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    includesOriginals: true,
    documents: manifestDocuments,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  if (manifestBytes.length > MAX_BACKUP_MANIFEST_BYTES) throw manifestTooLargeError(true);
  writer.addBytes(MANIFEST_NAME, manifestBytes);
  const blob = writer.finish();
  completed += 1;
  if (knownTotal !== null) {
    onProgress?.({ completed, total: knownTotal });
  } else if (knownTotalDocuments !== null) {
    onProgress?.({
      completed,
      total: null,
      completedDocuments: Math.min(manifestDocuments.length, knownTotalDocuments),
      totalDocuments: knownTotalDocuments,
    });
  } else {
    onProgress?.({ completed, total: null });
  }
  const resolvedFilename = filename ?? (manifestDocuments.length === 1
    ? `${safeName(manifestDocuments[0].title)}-백업.zip`
    : '스컹크 스캔 전체 백업.zip');
  return { blob, filename: resolvedFilename };
}

async function hasZipEndRecord(blob) {
  const tailSize = Math.min(blob.size, 65557);
  const tail = new Uint8Array(await blob.slice(blob.size - tailSize).arrayBuffer());
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail[index] !== 0x50 || tail[index + 1] !== 0x4b || tail[index + 2] !== 0x05 || tail[index + 3] !== 0x06) continue;
    const commentLength = tail[index + 20] | (tail[index + 21] << 8);
    if (index + 22 + commentLength === tail.length) return true;
  }
  return false;
}

function createYieldToMainThread() {
  let channel = null;
  return {
    yieldTurn() {
      if (typeof MessageChannel === 'function') {
        if (!channel) channel = new MessageChannel();
        return new Promise((resolve) => {
          channel.port1.onmessage = () => {
            channel.port1.onmessage = null;
            resolve();
          };
          channel.port2.postMessage(null);
        });
      }
      return new Promise((resolve) => setTimeout(resolve, 0));
    },
    close() {
      if (!channel) return;
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
      channel = null;
    },
  };
}

function hasDeflateLocalHeader(bytes) {
  let index = bytes.indexOf(0x50);
  while (index !== -1 && index + 9 < bytes.length) {
    if (
      bytes[index + 1] === 0x4b
      && bytes[index + 2] === 0x03
      && bytes[index + 3] === 0x04
      && (bytes[index + 8] !== 0 || bytes[index + 9] !== 0)
    ) {
      return true;
    }
    index = bytes.indexOf(0x50, index + 1);
  }
  return false;
}

function hasBoundaryDeflateLocalHeader(prevTail, bytes) {
  if (!prevTail.length || !bytes.length) return false;
  const headLength = Math.min(9, bytes.length);
  const boundary = new Uint8Array(prevTail.length + headLength);
  boundary.set(prevTail, 0);
  boundary.set(bytes.subarray(0, headLength), prevTail.length);
  return hasDeflateLocalHeader(boundary);
}

async function readZipEntries(blob) {
  const { Unzip, UnzipPassThrough, UnzipInflate } = await import('fflate');
  const entries = new Map();
  let failure = null;
  let totalSize = 0;
  let outputSinceYield = 0;
  let activeDeflateStreams = 0;
  const fail = (error) => {
    if (!failure) failure = error;
  };
  const unzip = new Unzip((stream) => {
    if (failure) return;
    if (entries.size >= MAX_ZIP_ENTRIES || entries.has(stream.name)) {
      fail(corruptError());
      return;
    }
    const isDeflate = stream.compression !== 0;
    if (isDeflate) activeDeflateStreams += 1;
    const record = { name: stream.name, parts: [], size: 0, crc: 0xffffffff, crc32: '', finished: false };
    entries.set(stream.name, record);
    stream.ondata = (error, chunk, final) => {
      if (error) {
        fail(corruptError());
        return;
      }
      if (failure) return;
      if (chunk?.length) {
        totalSize += chunk.length;
        outputSinceYield += chunk.length;
        record.size += chunk.length;
        if (stream.name === MANIFEST_NAME && record.size > MAX_BACKUP_MANIFEST_BYTES) {
          fail(manifestTooLargeError());
          return;
        }
        if (totalSize > MAX_BACKUP_TOTAL_BYTES) {
          fail(tooLargeError());
          return;
        }
        if (stream.name !== MANIFEST_NAME) {
          record.crc = crc32Update(record.crc, chunk);
        }
        record.parts.push(chunk.slice());
      }
      if (final) {
        if (isDeflate) activeDeflateStreams -= 1;
        if (stream.name !== MANIFEST_NAME) {
          record.crc32 = formatCrc32(record.crc);
        }
        record.finished = true;
      }
    };
    try {
      stream.start();
    } catch {
      fail(corruptError());
    }
  });
  unzip.register(UnzipPassThrough);
  unzip.register(UnzipInflate);
  const yielder = createYieldToMainThread();
  try {
    if (blob.size === 0) {
      unzip.push(new Uint8Array(0), true);
      if (failure) throw failure;
    } else {
      let prevTail = new Uint8Array(0);
      for (let offset = 0; offset < blob.size; offset += ZIP_STREAM_CHUNK_BYTES) {
        const end = Math.min(blob.size, offset + ZIP_STREAM_CHUNK_BYTES);
        const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        const useDeflateSlices = activeDeflateStreams > 0
          || hasDeflateLocalHeader(bytes)
          || hasBoundaryDeflateLocalHeader(prevTail, bytes);
        prevTail = bytes.slice(Math.max(0, bytes.length - 9));
        for (let pos = 0; pos < bytes.length; ) {
          const step = activeDeflateStreams > 0 || useDeflateSlices ? ZIP_DEFLATE_SLICE_BYTES : bytes.length;
          const nextPos = Math.min(bytes.length, pos + step);
          const isFinalPush = end >= blob.size && nextPos >= bytes.length;
          unzip.push(bytes.subarray(pos, nextPos), isFinalPush);
          if (failure) throw failure;
          pos = nextPos;
          if (pos < bytes.length && outputSinceYield >= ZIP_STREAM_CHUNK_BYTES) {
            outputSinceYield = 0;
            await yielder.yieldTurn();
          }
        }
        if (end < blob.size) {
          outputSinceYield = 0;
          await yielder.yieldTurn();
        }
      }
    }
  } catch (error) {
    throw failure ?? corruptError();
  } finally {
    yielder.close();
  }
  if (failure) throw failure;
  for (const record of entries.values()) {
    if (!record.finished) throw corruptError();
  }
  if (!(await hasZipEndRecord(blob))) throw corruptError();
  return entries;
}

function validateFileMeta(meta, expectedFiles, makeError) {
  if (!isNonEmptyString(meta.file) || typeof meta.type !== 'string') throw makeError();
  if (!Number.isInteger(meta.size) || meta.size < 0) throw makeError();
  if (typeof meta.crc32 !== 'string' || !/^[0-9a-f]{8}$/.test(meta.crc32)) throw makeError();
  if (expectedFiles.has(meta.file)) throw makeError();
  expectedFiles.set(meta.file, { size: meta.size, crc32: meta.crc32, type: meta.type });
}

function normalizeBackupManifest(manifest) {
  if (!isPlainObject(manifest)) throw corruptError();
  if (manifest.format !== BACKUP_FORMAT) throw corruptError();
  if (manifest.version !== BACKUP_VERSION) throw unsupportedVersionError();
  if (!isValidTimestamp(manifest.exportedAt)) throw corruptError();
  if (manifest.includesOriginals !== true) throw corruptError();
  if (!Array.isArray(manifest.documents) || manifest.documents.length === 0) throw corruptError();
  const expectedFiles = new Map();
  const documentIds = new Set();
  const sourceFingerprints = new Map();
  const documents = [];
  for (const doc of manifest.documents) {
    if (!isPlainObject(doc) || !isSafeId(doc.id) || typeof doc.title !== 'string') throw corruptError();
    if (documentIds.has(doc.id)) throw corruptError();
    documentIds.add(doc.id);
    if (!isValidTimestamp(doc.createdAt)) throw corruptError();
    if (!isValidTimestamp(doc.updatedAt)) throw corruptError();
    if (doc.revision !== undefined && !(Number.isInteger(doc.revision) && doc.revision >= 0)) throw corruptError();
    const tags = validateBackupTags(doc.tags, corruptError);
    if (!Array.isArray(doc.sources) || !Array.isArray(doc.pages)) throw corruptError();
    const sourceIds = new Set();
    const sources = [];
    for (const source of doc.sources) {
      if (!isPlainObject(source) || !isSafeId(source.id)) throw corruptError();
      if (sourceIds.has(source.id)) throw corruptError();
      sourceIds.add(source.id);
      validateFileMeta(source, expectedFiles, corruptError);
      validateSettings(source.settings, corruptError);
      const fingerprint = JSON.stringify({ type: source.type, size: source.size, crc32: source.crc32, settings: source.settings });
      if (sourceFingerprints.has(source.id) && sourceFingerprints.get(source.id) !== fingerprint) throw corruptError();
      sourceFingerprints.set(source.id, fingerprint);
      sources.push({ id: source.id, file: source.file, type: source.type, size: source.size, crc32: source.crc32, settings: source.settings });
    }
    const pageIds = new Set();
    const pages = [];
    for (const page of doc.pages) {
      if (!isPlainObject(page) || !isSafeId(page.id) || !isSafeId(page.sourceId)) throw corruptError();
      if (pageIds.has(page.id)) throw corruptError();
      pageIds.add(page.id);
      if (!sourceIds.has(page.sourceId)) throw corruptError();
      if (page.side !== 0 && page.side !== 1) throw corruptError();
      if (!isPositiveInteger(page.width) || !isPositiveInteger(page.height)) throw corruptError();
      if (page.importedFileKey !== undefined && typeof page.importedFileKey !== 'string') throw corruptError();
      validateFileMeta(page, expectedFiles, corruptError);
      const ocr = normalizeOcr(page.ocr, corruptError);
      const preservedOcr = normalizePreservedOcr(page.preservedOcr, corruptError);
      pages.push({
        id: page.id,
        sourceId: page.sourceId,
        side: page.side,
        width: page.width,
        height: page.height,
        file: page.file,
        type: page.type,
        size: page.size,
        crc32: page.crc32,
        ocr,
        preservedOcr,
        ...(page.importedFileKey !== undefined ? { importedFileKey: page.importedFileKey } : {}),
      });
    }
    documents.push({
      id: doc.id,
      title: doc.title,
      tags,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      revision: doc.revision ?? 0,
      sources,
      pages,
    });
  }
  return { exportedAt: manifest.exportedAt, documents, expectedFiles };
}

export async function parseBackupBlob(blob) {
  if (!isBlobLike(blob)) throw corruptError();
  let entries;
  try {
    entries = await readZipEntries(blob);
  } catch (error) {
    if (error?.backupKind) throw error;
    throw corruptError();
  }
  const manifestRecord = entries.get(MANIFEST_NAME);
  if (!manifestRecord) throw corruptError();
  if (manifestRecord.size > MAX_BACKUP_MANIFEST_BYTES) throw manifestTooLargeError();
  let manifest;
  try {
    manifest = JSON.parse(await new Blob(manifestRecord.parts).text());
  } catch {
    throw corruptError();
  }
  const normalized = normalizeBackupManifest(manifest);
  if (entries.size !== normalized.expectedFiles.size + 1) throw corruptError();
  for (const name of entries.keys()) {
    if (name !== MANIFEST_NAME && !normalized.expectedFiles.has(name)) throw corruptError();
  }
  for (const [file, meta] of normalized.expectedFiles) {
    const record = entries.get(file);
    if (!record) throw corruptError();
    if (record.size !== meta.size || record.crc32 !== meta.crc32) throw corruptError();
  }
  const documents = normalized.documents.map((doc) => ({
    doc: {
      id: doc.id,
      title: doc.title,
      tags: doc.tags,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      revision: doc.revision,
      pages: doc.pages.map((page) => ({
        id: page.id,
        sourceId: page.sourceId,
        side: page.side,
        width: page.width,
        height: page.height,
        image: new Blob(entries.get(page.file).parts, { type: page.type }),
        ocr: page.ocr,
        preservedOcr: page.preservedOcr,
        ...(page.importedFileKey !== undefined ? { importedFileKey: page.importedFileKey } : {}),
      })),
    },
    sources: doc.sources.map((source) => ({
      id: source.id,
      blob: new Blob(entries.get(source.file).parts, { type: source.type }),
      settings: source.settings,
    })),
  }));
  return {
    exportedAt: normalized.exportedAt,
    includesOriginals: true,
    documents,
  };
}

export function summarizeBackup(parsed) {
  const sourceIds = new Set();
  let pageCount = 0;
  for (const entry of parsed?.documents ?? []) {
    pageCount += entry.doc.pages.length;
    for (const source of entry.sources) sourceIds.add(source.id);
  }
  return {
    documentCount: parsed?.documents?.length ?? 0,
    pageCount,
    sourceCount: sourceIds.size,
    exportedAt: parsed?.exportedAt ?? 0,
    titles: (parsed?.documents ?? []).map((entry) => entry.doc.title),
  };
}
