import { FILTER_OPTIONS, normalizeFilter } from './filters.js';
import { canvasBlob, decodePlan, detectDocument, imageCanvas, readImageHeader, sceneDifference } from './vision.js';
import { isPdfFile } from './vision/pdf-import-helpers.js';

const IMPORT_HEADER_BYTES = 256 * 1024;
export const IMPORT_HEADER_TOO_LARGE_MESSAGE = '이 사진은 너무 커서 안전하게 열 수 없어요. 더 작은 JPG나 PNG로 저장한 뒤 다시 가져와 주세요.';
import { dialogHeader, escape, handoffDialogFocus, icon, message, openDialog, requestDialogClose, setBusy } from './ui.js';
import { isQuotaError, quotaFailureGuidance, storageScannerNote } from './storage.js';
import {
  describePdfImportResourceStatus,
  PDF_IMPORT_RESOURCE_GROUPS,
  prepareDialogOptionalResources,
  queryOptionalResources,
  watchOptionalResourceConnection,
} from './actions/optional-resources.js';
import { normalizePageOrder } from './page-order.js';

const NATIVE_SHA256_MAX_BYTES = 32 * 1024 * 1024;
const SHA256_YIELD_CHECK_BYTES = 256 * 1024;
const SHA256_YIELD_INTERVAL_MS = 16;
const BOOK_ORDER_STORAGE_KEY = 'skunk.book-page-order';

function scannerStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function loadBookOrder(storage = scannerStorage()) {
  if (!storage) return 'ltr';
  try {
    return normalizePageOrder(storage.getItem(BOOK_ORDER_STORAGE_KEY));
  } catch {
    return 'ltr';
  }
}

export function saveBookOrder(order, storage = scannerStorage()) {
  const normalized = normalizePageOrder(order);
  if (!storage) return normalized;
  try {
    storage.setItem(BOOK_ORDER_STORAGE_KEY, normalized);
  } catch {
  }
  return normalized;
}

const CAPTURE_FILTER_ORDER = ['auto', 'color', 'gray', 'bw'];
const CAPTURE_FILTER_LABELS = {
  auto: '자동 보정',
  color: '원본 색상',
  gray: '회색조',
  bw: '흑백',
};

export function nextCaptureFilter(current) {
  const index = CAPTURE_FILTER_ORDER.indexOf(current);
  if (index < 0) return 'auto';
  return CAPTURE_FILTER_ORDER[(index + 1) % CAPTURE_FILTER_ORDER.length];
}

export function captureFilterLabel(filter) {
  return CAPTURE_FILTER_LABELS[filter] ?? CAPTURE_FILTER_LABELS.auto;
}

export function deploymentTrust(isSecureContext) {
  if (isSecureContext === true) return { warnBeforePick: false, message: '' };
  return {
    warnBeforePick: true,
    message: '이 주소는 HTTPS가 아니라 배포 신뢰를 둘 수 없습니다. 이 페이지와 이 배포를 바꿀 수 있는 사람은 선택한 사진을 볼 수 있습니다. 처리는 브라우저 안에서 이어지고, 저장은 이 출처이지 개인 금고가 아닙니다. 파일 선택은 계속할 수 있습니다.',
  };
}
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Clock() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

function createSha256Hasher() {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const leftover = new Uint8Array(64);
  let leftoverLength = 0;
  let totalLength = 0;
  let sinceYieldCheck = 0;
  let lastYieldAt = sha256Clock();

  function processBlock(bytes, start) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + start, 64);
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  async function update(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    totalLength += bytes.length;
    let offset = 0;
    if (leftoverLength > 0) {
      const fill = Math.min(64 - leftoverLength, bytes.length);
      leftover.set(bytes.subarray(0, fill), leftoverLength);
      leftoverLength += fill;
      offset += fill;
      if (leftoverLength === 64) {
        processBlock(leftover, 0);
        leftoverLength = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      processBlock(bytes, offset);
      offset += 64;
      sinceYieldCheck += 64;
      if (sinceYieldCheck >= SHA256_YIELD_CHECK_BYTES) {
        sinceYieldCheck = 0;
        if (sha256Clock() - lastYieldAt >= SHA256_YIELD_INTERVAL_MS) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          lastYieldAt = sha256Clock();
        }
      }
    }
    if (offset < bytes.length) {
      leftover.set(bytes.subarray(offset), 0);
      leftoverLength = bytes.length - offset;
    }
  }

  function digestHex() {
    const bitLength = totalLength * 8;
    leftover[leftoverLength] = 0x80;
    leftoverLength += 1;
    if (leftoverLength > 56) {
      leftover.fill(0, leftoverLength);
      processBlock(leftover, 0);
      leftoverLength = 0;
    }
    leftover.fill(0, leftoverLength, 56);
    const view = new DataView(leftover.buffer, leftover.byteOffset, 64);
    view.setUint32(56, Math.floor(bitLength / 0x100000000), false);
    view.setUint32(60, bitLength >>> 0, false);
    processBlock(leftover, 0);
    return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('');
  }

  return { update, digestHex };
}

async function sha256FallbackHex(buffer) {
  const hasher = createSha256Hasher();
  await hasher.update(new Uint8Array(buffer));
  return hasher.digestHex();
}

async function sha256StreamHex(file) {
  const hasher = createSha256Hasher();
  const stream = file.stream();
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) await hasher.update(value);
      }
    } finally {
      reader.releaseLock?.();
    }
  } else if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const value of stream) {
      if (value?.byteLength) await hasher.update(value);
    }
  } else {
    throw new TypeError('사진을 읽지 못했어요.');
  }
  return hasher.digestHex();
}

async function sha256NativeHex(buffer) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(buffer) {
  if (globalThis.crypto?.subtle?.digest) {
    return sha256NativeHex(buffer);
  }
  return sha256FallbackHex(buffer);
}

function canUseNativeSha256(file) {
  return Boolean(
    globalThis.crypto?.subtle?.digest
    && Number.isFinite(file?.size)
    && file.size >= 0
    && file.size <= NATIVE_SHA256_MAX_BYTES
    && typeof file.arrayBuffer === 'function'
  );
}

export async function importFileFingerprint(file) {
  let readError;
  if (canUseNativeSha256(file)) {
    let buffer;
    try {
      buffer = await file.arrayBuffer();
      return `sha256:${file.name}:${await sha256NativeHex(buffer)}`;
    } catch (error) {
      if (buffer !== undefined) {
        return `sha256:${file.name}:${await sha256FallbackHex(buffer)}`;
      }
      readError = error;
    }
  }
  if (typeof file?.stream === 'function') {
    try {
      return `sha256:${file.name}:${await sha256StreamHex(file)}`;
    } catch {
    }
  }
  if (readError) throw readError;
  const buffer = await file.arrayBuffer();
  return `sha256:${file.name}:${await sha256Hex(buffer)}`;
}

export async function importFileHeaderOversized(file) {
  try {
    if (!file || typeof file.slice !== 'function') return false;
    const header = await file.slice(0, IMPORT_HEADER_BYTES).arrayBuffer();
    const info = readImageHeader(new Uint8Array(header));
    if (!info) return false;
    return decodePlan(info).mode === 'refuse';
  } catch {
    return false;
  }
}

export function isSupportedImageFile(file) {
  if (isPdfFile(file)) return true;
  return !(file.type && file.type !== 'application/octet-stream' && !file.type.startsWith('image/'));
}

export function importFileKey(file) {
  return `${file.name}\0${file.size}\0${file.lastModified}`;
}

export function partitionImport(files, savedKeys, keyOf = importFileKey) {
  const seen = new Set(savedKeys);
  const pending = [];
  const skipped = [];
  for (const file of files) {
    const key = keyOf(file);
    if (seen.has(key)) skipped.push(file);
    else {
      seen.add(key);
      pending.push(file);
    }
  }
  return { pending, skipped };
}

export function mergeImportFailures(unresolved = [], batchFailures = [], resolvedIdentities = []) {
  const resolved = resolvedIdentities instanceof Set ? resolvedIdentities : new Set(resolvedIdentities);
  const keysByFile = new Map();
  const rememberKeys = (failures) => {
    for (const { file, key } of failures) {
      if (file && key) keysByFile.set(file, key);
    }
  };
  rememberKeys(unresolved);
  rememberKeys(batchFailures);

  const merged = new Map();
  const addFailures = (failures) => {
    for (const failure of failures) {
      const { file } = failure;
      const key = failure.key ?? keysByFile.get(file);
      if ((key && resolved.has(key)) || (file && resolved.has(file))) continue;
      const identity = key ?? file ?? `${failure.name}\0${failure.reason}`;
      merged.set(identity, key && !failure.key ? { ...failure, key } : failure);
    }
  };
  addFailures(unresolved);
  addFailures(batchFailures);
  return Array.from(merged.values());
}

export function describeImportResult({ mode, attempted, savedFiles, failed, pageCount, cancelledCount = 0 }) {
  const failures = failed ?? [];
  const parts = [];
  if (savedFiles > 0) parts.push(`파일 ${attempted}개 중 ${savedFiles}개를 저장했어요.`);
  else if (attempted > 0) parts.push(cancelledCount > 0 ? `파일 ${attempted}개를 아직 가져오지 않았어요.` : `파일 ${attempted}개를 저장하지 못했어요.`);
  else parts.push('새로 저장한 파일이 없어요.');
  if (savedFiles > 0 && (mode === 'book' || pageCount !== savedFiles)) parts.push(`페이지 ${pageCount}장.`);
  if (failures.length) {
    const detail = failures.map((item) => `${item.name} — ${item.reason}`).join(', ');
    parts.push(`실패 ${failures.length}개: ${detail}.`);
  }
  return parts.join(' ');
}

export function describeSkippedImport(skipped = []) {
  if (!skipped.length) return '';
  const names = skipped.map((item) => item.name).join(', ');
  return `이미 저장한 파일 ${skipped.length}개(${names})는 다시 추가하지 않았어요.`;
}

export function describeRemainingImportFailures(count) {
  if (!count) return '';
  return `아직 저장되지 않은 실패가 ${count}개 남아 있어요.`;
}

export function describeCancelledImport(count) {
  if (!count) return '';
  return `남은 파일 ${count}개는 중단해 아직 가져오지 않았어요. 계속하려면 중단한 파일 이어서 가져오기를 누르거나 사진을 다시 선택하세요.`;
}

export function describeUnsavedCaptures(count) {
  return `미저장 촬영분 ${count}장이 있어요. 이 창을 닫으면 사라질 수 있어요. 계속 작업을 선택하면 “실패한 사진 다시 저장”으로 이어서 저장할 수 있어요. 버리고 닫을까요?`;
}

export function renderImportFailures(failures) {
  if (!failures?.length) return '';
  return `<ul class="import-failure-list">${failures.map((item) => `<li>${escape(item.name)} — ${escape(item.reason)}</li>`).join('')}</ul>`;
}


export function openScanner({ importOnly, append, onFinish, onRemoveCapture, onUpdateCapture, storageStatus, initialSavedKeys = [], initialFilter = 'auto', onFilterChange }) {
  const mediaDevices = navigator.mediaDevices;
  const liveCamera = !importOnly && typeof mediaDevices?.getUserMedia === 'function';
  let mode = 'document';
  let bookOrder = loadBookOrder();
  let filter = normalizeFilter(initialFilter);
  let saved = 0;
  const captures = [];
  let previewUrl = '';
  let quickActionsOpen = false;
  const savedKeys = new Set(initialSavedKeys);
  let unresolvedFailures = [];
  let stream;
  let preferredCameraId = '';
  let ended = false;
  let starting = false;
  let busy = false;
  let lockSerial = 0;
  let activeFilePicker;
  const pendingFileSelections = [];
  let timer;
  let observer;
  let detachStreamListeners;
  let activeTracks = [];
  let mutedVideoTracks = new Set();
  let mutedPaused = false;
  let lastFrame;
  let lastCapture;
  let lastCaptureSerial = 0;
  let captureSerial = 0;
  let stableFrames = 0;
  let pendingRetry = [];
  let cancelledFiles = [];
  const cancelledFileKeys = new Map();
  let importInProgress = false;
  let importCancelRequested = false;
  let importAbortController = null;
  let confirmingDiscard = false;
  let discardConfirmed = false;
  let focusBeforeDiscard = null;
  let pdfImportResourceState = 'checking';
  let pdfImportResourceRequest = 0;

  function warnBeforeUnload(event) {
    if (!dialog.open || ended) return;
    event.preventDefault();
    // WebKit still presents the prompt only when returnValue is set.
    event.returnValue = true;
  }

  function syncBeforeUnload() {
    if (dialog.open && !ended && (pendingRetry.length > 0 || importInProgress)) {
      window.addEventListener('beforeunload', warnBeforeUnload);
    } else {
      window.removeEventListener('beforeunload', warnBeforeUnload);
    }
  }

  const dialog = openDialog('scanner-dialog', `
    ${dialogHeader(importOnly ? '사진·PDF 가져오기' : '새 스캔', importOnly ? '가져온 사진과 PDF는 이 브라우저 출처에 저장됩니다.' : '스캔한 사진은 이 브라우저 출처에 저장됩니다.')}
    <div class="scanner-body">
      <div class="scanner-options">
        <div class="scanner-mode-group">
          <fieldset class="segmented" aria-label="스캔 유형">
            <label><input type="radio" name="mode" value="document" checked><span>${icon('file')}문서</span></label>
            <label><input type="radio" name="mode" value="book"><span>${icon('book')}책 · 두 장</span></label>
          </fieldset>
          <fieldset class="segmented" aria-label="책 페이지 순서" data-book-order hidden>
            <label><input type="radio" name="book-order" value="ltr"${bookOrder === 'ltr' ? ' checked' : ''}><span>좌→우</span></label>
            <label><input type="radio" name="book-order" value="rtl"${bookOrder === 'rtl' ? ' checked' : ''}><span>우→좌</span></label>
          </fieldset>
        </div>
        <div class="scanner-filter-option">
          <span class="scanner-option-label" id="scanner-filter-label">기본 색상</span>
          <fieldset class="segmented scanner-filter-segmented" aria-labelledby="scanner-filter-label">
            ${FILTER_OPTIONS.map((option) => `<label><input type="radio" name="filter" value="${option.value}"${option.value === filter ? ' checked' : ''}><span>${escape(option.label)}</span></label>`).join('')}
          </fieldset>
        </div>
        ${liveCamera ? `<label class="switch"><input type="checkbox" data-auto>자동 촬영</label>
          <select aria-label="카메라 선택" data-camera hidden disabled><option value="" disabled>연결된 카메라 없음</option></select>` : ''}
      </div>
      <p class="scanner-filter-note">선택한 색상이 앞으로 촬영하거나 가져오는 모든 페이지에 자동 적용됩니다.</p>
      ${storageStatus ? `<p class="storage-note">${icon('shield')}<span>${escape(storageScannerNote(storageStatus))}</span></p>` : ''}
      ${importOnly ? `<button type="button" class="drop-zone" aria-labelledby="drop-zone-label" aria-describedby="drop-zone-hint">
        <span class="drop-icon">${icon('images')}</span><strong id="drop-zone-label">사진 또는 PDF를 선택하거나 여기에 놓기</strong>
        <span id="drop-zone-hint">JPG, PNG, HEIC, PDF 파일을 한 번에 가져올 수 있어요.</span>
      </button>` : `<div class="camera-stage">
        <video playsinline muted hidden aria-label="카메라 미리보기"></video>
        <svg class="camera-outline" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true" hidden><polygon class="outline-backing"/><polygon class="outline-stroke"/></svg>
        <div class="camera-guides" aria-hidden="true"><i></i><i></i><i></i><i></i><b hidden></b></div>
        <div class="camera-start"><span>${icon('camera')}</span>
          <button type="button" class="button camera-on" data-start>${liveCamera ? '카메라 켜기' : '사진 촬영'}</button>
          <small>${liveCamera ? '카메라 권한이 필요합니다.' : '기기에 따라 카메라 또는 사진 선택 창이 열립니다.'}</small>
        </div>
        <button type="button" class="capture-preview-pill" data-capture-preview aria-expanded="false" aria-controls="scanner-quick-actions" hidden>
          <span class="capture-preview-thumb"><img alt="" data-capture-thumb></span>
          <span class="capture-preview-count" data-capture-count></span>
        </button>
      </div>`}
      <p class="scan-status" role="status" aria-busy="false">${importOnly ? '펼친 책을 가져올 때는 책 모드를 선택하세요.' : liveCamera ? '종이의 모서리가 화면에 모두 보이도록 맞춰 주세요.' : '실시간 미리보기를 사용할 수 없어요. 사진을 찍거나 기존 사진을 선택하세요.'}</p>
      <progress class="import-progress" data-import-progress max="100" value="0" aria-label="가져오기 진행률" hidden></progress>
      <button type="button" class="button secondary" data-cancel-import hidden>남은 파일 중단</button>
      <div class="import-failures" data-import-failures></div>
      <button type="button" class="button quiet" data-retry-failed hidden>실패한 파일만 다시 시도</button>
      <button type="button" class="button secondary" data-resume-cancelled hidden>중단한 파일 이어서 가져오기</button>
      <div class="retry-save-row" hidden><button type="button" class="button secondary" data-retry-save>실패한 사진 다시 저장</button></div>
      ${importOnly ? `<section class="resource-panel" aria-label="PDF 가져오기 오프라인 준비">
        <p aria-live="polite" tabindex="-1" data-pdf-import-resource-status>PDF 가져오기 엔진의 오프라인 준비 상태를 확인하는 중이에요…</p>
        <button type="button" class="button secondary" data-prepare-pdf-import hidden>${icon('download')}PDF 가져오기 오프라인으로 준비</button>
      </section>` : ''}
      <div class="scanner-discard-confirm" data-discard-confirm role="region" aria-label="미저장 촬영분 확인" hidden>
        <p id="scanner-discard-text" data-discard-text></p>
        <div class="actions-row">
          <button type="button" class="button secondary" data-keep-working aria-describedby="scanner-discard-text">계속 작업</button>
          <button type="button" class="button danger" data-discard-captures aria-describedby="scanner-discard-text">촬영분 버리기</button>
        </div>
      </div>
      <input id="scan-files" type="file" accept="image/*,.heic,.heif,.pdf,application/pdf" multiple hidden>
      ${!importOnly && !liveCamera ? '<input type="file" accept="image/*" capture="environment" data-capture hidden>' : ''}
      ${importOnly ? '' : `<div id="scanner-quick-actions" class="capture-quick-bar" data-quick-actions role="region" aria-label="최근 촬영 빠른 편집" hidden>
        <button type="button" class="capture-quick-btn capture-quick-retake" data-capture-retake>${icon('trash')}<span>다시 찍기</span></button>
        <button type="button" class="capture-quick-btn" data-capture-rotate>${icon('rotate')}<span>회전</span></button>
        <button type="button" class="capture-quick-btn capture-quick-filter" data-capture-filter>${icon('sparkle')}<span data-capture-filter-label>자동 보정</span></button>
        <button type="button" class="capture-quick-btn capture-quick-dismiss" data-capture-dismiss>${icon('check')}<span>확인</span></button>
      </div>`}
      <div class="scanner-controls">
        ${importOnly ? '' : `<button type="button" class="button quiet" data-file>${icon('images')}<span>사진 선택</span></button>
          ${liveCamera ? `<button type="button" class="shutter" aria-label="촬영" data-shutter disabled>${icon('camera')}</button>` : ''}`}
        <button type="button" class="button primary" data-done>${importOnly ? '닫기' : '완료'}</button>
      </div>
    </div>`, () => {
    ended = true;
    importAbortController?.abort();
    revokePreviewUrl();
    captures.length = 0;
    quickActionsOpen = false;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    window.removeEventListener('focus', finishPickingOnFocus);
    teardownCamera();
    for (const selected of pendingFileSelections) {
      for (const file of selected) unresolvedFailures.push({ name: file.name, reason: '스캐너를 닫기 전에 저장되지 않았어요.', file });
    }
    pendingFileSelections.length = 0;
    let quota = 0;
    for (const item of pendingRetry) if (item.quota) quota += 1;
    for (const item of unresolvedFailures) if (item.quota) quota += 1;
    const other = pendingRetry.length + unresolvedFailures.length - quota;
    const cancelled = cancelledFiles.length;
    onFinish(saved, quota + other + cancelled, { quotaOnly: other === 0 && quota > 0, quota, other, cancelled });
  });

  const video = dialog.querySelector('video');
  const polygons = [...dialog.querySelectorAll('.camera-outline polygon')];
  const outline = dialog.querySelector('.camera-outline');
  const stage = dialog.querySelector('.camera-stage');
  const startOverlay = dialog.querySelector('.camera-start');
  const startButton = dialog.querySelector('[data-start]');
  const startHint = startOverlay?.querySelector('small');
  const cameraPicker = dialog.querySelector('[data-camera]');
  const currentCamera = cameraPicker?.options[0];
  const files = dialog.querySelector('#scan-files');
  const capture = dialog.querySelector('[data-capture]');
  const drop = dialog.querySelector('.drop-zone');
  const status = dialog.querySelector('.scan-status');
  const importProgress = dialog.querySelector('[data-import-progress]');
  const failuresBox = dialog.querySelector('[data-import-failures]');
  const cancelImport = dialog.querySelector('[data-cancel-import]');
  const retryFailed = dialog.querySelector('[data-retry-failed]');
  const resumeCancelled = dialog.querySelector('[data-resume-cancelled]');
  const done = dialog.querySelector('[data-done]');
  const shutter = dialog.querySelector('[data-shutter]');
  const auto = dialog.querySelector('[data-auto]');
  const bookOrderGroup = dialog.querySelector('[data-book-order]');
  const retryRow = dialog.querySelector('.retry-save-row');
  const retryButton = dialog.querySelector('[data-retry-save]');
  const pdfImportResourceStatus = dialog.querySelector('[data-pdf-import-resource-status]');
  const preparePdfImportButton = dialog.querySelector('[data-prepare-pdf-import]');
  const discardConfirm = dialog.querySelector('[data-discard-confirm]');
  const discardText = dialog.querySelector('[data-discard-text]');
  const keepWorkingButton = dialog.querySelector('[data-keep-working]');
  const discardCapturesButton = dialog.querySelector('[data-discard-captures]');
  const previewButton = dialog.querySelector('[data-capture-preview]');
  const previewThumb = dialog.querySelector('[data-capture-thumb]');
  const previewCount = dialog.querySelector('[data-capture-count]');
  const quickActions = dialog.querySelector('[data-quick-actions]');
  const retakeButton = dialog.querySelector('[data-capture-retake]');
  const rotateButton = dialog.querySelector('[data-capture-rotate]');
  const filterButton = dialog.querySelector('[data-capture-filter]');
  const filterLabel = dialog.querySelector('[data-capture-filter-label]');
  const dismissButton = dialog.querySelector('[data-capture-dismiss]');
  const supportsCapturePreview = Boolean(previewButton && quickActions);
  const canFocusControl = (element) => Boolean(element && !element.disabled && !element.hidden && !element.closest('[hidden]'));
  const say = (text) => { if (status.textContent !== text) status.textContent = text; };
  const mutedMessage = '카메라가 일시 중단됐어요. 카메라가 다시 켜지면 촬영할 수 있어요. 기다리는 동안 사진을 가져올 수도 있어요.';
  const unmutedMessage = '카메라가 다시 켜졌어요. 촬영 버튼을 누르거나 자동 촬영을 켜세요.';
  function revokePreviewUrl() {
    if (!previewUrl) return;
    URL.revokeObjectURL(previewUrl);
    previewUrl = '';
  }
  function syncDoneLabel() {
    done.textContent = saved > 0 ? `완료 · ${saved}장` : (importOnly ? '닫기' : '완료');
  }
  function setQuickActionsOpen(open) {
    const next = Boolean(open && captures.length > 0 && quickActions);
    if (quickActionsOpen !== next) stableFrames = 0;
    quickActionsOpen = next;
    if (quickActions) quickActions.hidden = !next;
    if (previewButton) previewButton.setAttribute('aria-expanded', next ? 'true' : 'false');
  }
  function syncCapturePreview() {
    if (!previewButton || !previewThumb || !previewCount) return;
    const current = captures[captures.length - 1] ?? null;
    revokePreviewUrl();
    if (!current || saved <= 0) {
      previewThumb.removeAttribute('src');
      previewCount.textContent = '';
      previewButton.hidden = true;
      setQuickActionsOpen(false);
      return;
    }
    if (current.thumbnail) {
      previewUrl = URL.createObjectURL(current.thumbnail);
      previewThumb.src = previewUrl;
    } else {
      previewThumb.removeAttribute('src');
    }
    previewCount.textContent = String(saved);
    previewButton.setAttribute('aria-label', `최근 스캔한 ${saved}장 미리보기 및 빠른 편집`);
    previewButton.hidden = false;
    if (filterLabel) filterLabel.textContent = captureFilterLabel(current.filter);
    if (retakeButton) retakeButton.hidden = typeof onRemoveCapture !== 'function';
    if (rotateButton) rotateButton.hidden = typeof onUpdateCapture !== 'function';
    if (filterButton) filterButton.hidden = typeof onUpdateCapture !== 'function';
  }
  const noteSaved = (result, extra = {}) => {
    const capture = typeof result === 'number' ? { count: result } : (result ?? { count: 0 });
    const count = Number(capture.count ?? 0);
    saved += count;
    syncDoneLabel();
    if (supportsCapturePreview && count > 0 && capture.sourceId) {
      captures.push({
        count,
        sourceId: capture.sourceId,
        pageIds: capture.pageIds ?? [],
        thumbnail: capture.thumbnail ?? null,
        filter: capture.filter ?? 'auto',
        turns: capture.turns ?? 0,
        fileKey: extra.fileKey,
      });
      syncCapturePreview();
    }
    return count;
  };
  function setDiscardPrompt(open) {
    if (open && !confirmingDiscard) {
      focusBeforeDiscard = dialog.contains(document.activeElement) && !discardConfirm.contains(document.activeElement)
        ? document.activeElement
        : null;
    }
    confirmingDiscard = open;
    discardConfirm.hidden = !open;
    if (open) {
      discardText.textContent = describeUnsavedCaptures(pendingRetry.length);
      keepWorkingButton.focus();
    }
  }
  const updateRetryButton = () => {
    retryRow.hidden = !pendingRetry.length;
    if (pendingRetry.length) retryButton.textContent = `실패한 사진 다시 저장 (${pendingRetry.length}장)`;
    if (confirmingDiscard && !pendingRetry.length) setDiscardPrompt(false);
    else if (confirmingDiscard) discardText.textContent = describeUnsavedCaptures(pendingRetry.length);
    syncBeforeUnload();
  };
  const updateCancelledButton = () => {
    resumeCancelled.hidden = !cancelledFiles.length;
    if (cancelledFiles.length) resumeCancelled.textContent = `중단한 파일 이어서 가져오기 (${cancelledFiles.length}개)`;
  };
  function syncCancelledFiles(batchCancelledFiles, fileKeys, resolvedIdentities, failed) {
    const resolved = new Set(resolvedIdentities);
    for (const item of failed) {
      resolved.add(item.file);
      if (item.key) resolved.add(item.key);
    }
    cancelledFiles = cancelledFiles.filter((file) => {
      const key = cancelledFileKeys.get(file);
      if (resolved.has(file) || (key && resolved.has(key))) {
        cancelledFileKeys.delete(file);
        return false;
      }
      return true;
    });
    const preserved = [...cancelledFiles];
    for (const file of batchCancelledFiles) {
      const key = fileKeys.get(file);
      const preservedFile = preserved.find((item) => item === file || (key && cancelledFileKeys.get(item) === key));
      if (preservedFile) {
        if (key && preservedFile === file) cancelledFileKeys.set(file, key);
        continue;
      }
      cancelledFiles.push(file);
      if (key) cancelledFileKeys.set(file, key);
    }
  }
  function applyPdfImportResourceState(progressData) {
    if (!pdfImportResourceStatus || !preparePdfImportButton) return;
    const progress = progressData && progressData.total ? ` (${progressData.completed}/${progressData.total})` : '';
    if (pdfImportResourceState === 'preparing') {
      pdfImportResourceStatus.textContent = `PDF 가져오기 엔진을 내려받는 중이에요.${progress} 창을 닫지 마세요.`;
    } else if (pdfImportResourceState === 'checking') {
      pdfImportResourceStatus.textContent = 'PDF 가져오기 엔진의 오프라인 준비 상태를 확인하는 중이에요…';
    } else {
      pdfImportResourceStatus.textContent = describePdfImportResourceStatus(pdfImportResourceState, navigator.onLine);
    }
    const showButton = pdfImportResourceState === 'missing' || pdfImportResourceState === 'error';
    preparePdfImportButton.hidden = !showButton;
    preparePdfImportButton.disabled = busy || !showButton || !navigator.onLine || pdfImportResourceState === 'preparing';
  }

  async function refreshPdfImportResourceStatus() {
    if (!pdfImportResourceStatus || !preparePdfImportButton) return;
    const request = ++pdfImportResourceRequest;
    pdfImportResourceState = 'checking';
    applyPdfImportResourceState();
    const result = await queryOptionalResources(PDF_IMPORT_RESOURCE_GROUPS).catch(() => ({ state: 'unavailable' }));
    if (request !== pdfImportResourceRequest || !dialog.isConnected) return;
    pdfImportResourceState = result?.state === 'ready' ? 'ready' : result?.state === 'unavailable' ? 'unavailable' : 'missing';
    applyPdfImportResourceState();
  }

  function setImportProgress(current, total) {
    if (!importProgress) return;
    if (total > 0) {
      importProgress.max = total;
      importProgress.value = Math.min(total, Math.max(0, current));
      importProgress.hidden = false;
    } else {
      importProgress.hidden = true;
      importProgress.max = 100;
      importProgress.value = 0;
    }
  }
  function requestImportCancel() {
    if (!importInProgress || importCancelRequested || ended) return;
    importCancelRequested = true;
    importAbortController?.abort();
    cancelImport.disabled = true;
    cancelImport.textContent = '남은 파일 중단하는 중…';
    say('남은 파일 중단을 요청했어요. 현재 처리 중인 파일이 끝나면 멈춰요.');
  }
  function hasLiveVideo(media = stream) {
    const tracks = media?.getVideoTracks?.() ?? [];
    return tracks.length > 0 && tracks.some((track) => track.readyState === 'live');
  }

  function hasUsableVideo(media = stream) {
    const tracks = media?.getVideoTracks?.() ?? [];
    return tracks.some((track) => track.readyState === 'live' && track.muted !== true && !mutedVideoTracks.has(track));
  }

  function isVideoMuted(media = stream) {
    const tracks = (media?.getVideoTracks?.() ?? []).filter((track) => track.readyState === 'live');
    return tracks.length > 0 && tracks.every((track) => track.muted === true || mutedVideoTracks.has(track));
  }

  function syncMutedVideoState(media = stream) {
    if (ended || stream !== media || !hasLiveVideo(media)) return;
    if (isVideoMuted(media)) {
      const shutterFocused = document.activeElement === shutter;
      if (shutter) shutter.disabled = true;
      if (!mutedPaused) {
        mutedPaused = true;
        stableFrames = 0;
        lastFrame = null;
        if (outline) outline.hidden = true;
        say(mutedMessage);
        if (shutterFocused && !busy) {
          const fallback = dialog.querySelector('[data-file]');
          if (fallback && !fallback.disabled) fallback.focus();
          else if (done && !done.disabled) done.focus();
        }
      }
      return;
    }
    if (mutedPaused) {
      mutedPaused = false;
      stableFrames = 0;
      lastFrame = null;
      say(unmutedMessage);
      if (shutter && !busy) shutter.disabled = starting;
    }
  }

  function showCurrentCamera(deviceId = '', label = '연결된 카메라 없음') {
    if (!currentCamera) return;
    currentCamera.textContent = label;
    cameraPicker.value = deviceId;
    if (cameraPicker.selectedIndex < 0) cameraPicker.selectedIndex = 0;
    currentCamera.hidden = Boolean(cameraPicker.value);
  }

  async function refreshCameras(media, track, requestedId) {
    const deviceId = track.getSettings?.()?.deviceId || requestedId;
    const label = track.label;
    showCurrentCamera(deviceId, label || '현재 카메라');

    let devices;
    try {
      devices = await mediaDevices.enumerateDevices?.();
    } catch {
      return;
    }
    if (!devices || !dialog.open || stream !== media) return;

    const cameras = new Map();
    for (const device of devices) {
      if (device.kind === 'videoinput' && device.deviceId) cameras.set(device.deviceId, device.label);
    }
    if (cameras.size < 2) {
      if (document.activeElement === cameraPicker && !shutter.disabled) shutter.focus();
      cameraPicker.hidden = true;
      return;
    }

    const labelCounts = new Map();
    for (const name of cameras.values()) labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
    const options = [currentCamera];
    let matchedId = deviceId;
    for (const [id, name] of cameras) {
      const number = options.length;
      const unique = labelCounts.get(name) === 1;
      if (!deviceId && name && name === label && unique) matchedId = id;
      options.push(new Option(name ? (unique ? name : `${name} (${number})`) : `카메라 ${number}`, id));
    }
    cameraPicker.replaceChildren(...options);
    showCurrentCamera(matchedId, label || '현재 카메라');
    cameraPicker.hidden = false;
  }

  function teardownCamera() {
    clearTimeout(timer);
    timer = undefined;
    observer?.disconnect();
    observer = undefined;
    video?.removeEventListener('resize', fitOverlay);
    detachStreamListeners?.();
    detachStreamListeners = undefined;
    mutedVideoTracks.clear();
    mutedPaused = false;
    const tracks = new Set([
      ...(stream?.getTracks?.() ?? stream?.getVideoTracks?.() ?? []),
      ...activeTracks,
    ]);
    activeTracks = [];
    for (const track of tracks) track.stop?.();
    stream = undefined;
    showCurrentCamera();
    if (video) {
      video.srcObject = null;
      video.hidden = true;
    }
    if (outline) outline.hidden = true;
    lastFrame = null;
    stableFrames = 0;
    if (auto) auto.checked = false;
    if (shutter) shutter.disabled = true;
  }

  function showReconnect() {
    startOverlay.hidden = false;
    startButton.textContent = '카메라 다시 켜기';
    startButton.disabled = busy || starting;
    startHint.textContent = '다시 연결하거나 아래에서 사진을 가져올 수 있어요.';
  }

  function handleCameraEnded() {
    if (ended || !stream) return;
    const shutterFocused = document.activeElement === shutter;
    teardownCamera();
    showReconnect();
    say('카메라 연결이 끊어졌어요. 카메라를 다시 켜거나 사진을 가져오세요.');
    if (shutterFocused && !startButton.disabled) startButton.focus();
  }

  function lock(value) {
    busy = value;
    if (value) lockSerial += 1;
    if (!busy && !ended && dialog.open && pendingFileSelections.length) {
      const selected = pendingFileSelections.shift();
      const serialBeforeBring = lockSerial;
      void bring(selected);
      if (lockSerial !== serialBeforeBring) return;
      pendingFileSelections.unshift(selected);
    }
    setBusy(dialog, value);
    for (const input of dialog.querySelectorAll('input, .drop-zone, [data-file], [data-done], [data-retry-failed], [data-resume-cancelled], [data-retry-save], [data-keep-working], [data-discard-captures], [data-capture-preview], [data-capture-retake], [data-capture-rotate], [data-capture-filter], [data-capture-dismiss]')) input.disabled = value;
    if (shutter) shutter.disabled = value || starting || !hasUsableVideo();
    if (startButton) startButton.disabled = value || starting;
    if (cameraPicker) cameraPicker.disabled = value || starting;
    applyPdfImportResourceState();
  }

  function fitOverlay() {
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight) return;
    const scale = Math.min(stage.clientWidth / videoWidth, stage.clientHeight / videoHeight);
    outline.style.width = `${videoWidth * scale}px`;
    outline.style.height = `${videoHeight * scale}px`;
  }

  async function shoot(frame) {
    if (ended) return;
    if (!hasLiveVideo()) {
      handleCameraEnded();
      return;
    }
    if (busy || video.readyState < 2) return;
    syncMutedVideoState();
    if (!hasUsableVideo()) {
      say(mutedMessage);
      return;
    }
    const finishFocus = handoffDialogFocus(dialog, shutter);
    setQuickActionsOpen(false);
    lock(true);
    say('스캔을 보정하는 중…');
    let blob;
    let observation;
    let pixels;
    let shootSerial = 0;
    try {
      pixels = imageCanvas(video);
      observation = frame ?? detectDocument(pixels, mode);
      blob = await canvasBlob(pixels);
      shootSerial = ++captureSerial;
      noteSaved(await append(blob, { pixels, mode, bookOrder, filter, corners: observation?.corners ?? null }));
      lastCapture = observation;
      lastCaptureSerial = shootSerial;
      stableFrames = 0;
      syncMutedVideoState();
      say(hasUsableVideo() ? '저장했어요. 다음 장을 촬영하거나 완료를 누르세요.' : mutedPaused ? mutedMessage : '저장했어요. 카메라를 다시 켜거나 사진을 가져오세요.');
    } catch (error) {
      if (auto) auto.checked = false;
      if (blob) {
        const quota = isQuotaError(error);
        pendingRetry.push({ kind: 'capture', blob, observation, captureSerial: shootSerial, options: { mode, bookOrder, filter, corners: observation?.corners ?? null }, quota });
        updateRetryButton();
        say(quota
          ? quotaFailureGuidance('capture')
          : `${message(error, '촬영한 사진을 저장하지 못했어요.')} 실패한 사진 다시 저장으로 이어서 저장할 수 있어요.`);
      } else {
        say(message(error, '촬영한 사진을 저장하지 못했어요.'));
      }
    } finally {
      if (pixels) {
        pixels.width = 0;
        pixels.height = 0;
      }
      lock(false);
      if (!busy) {
        finishFocus?.(!shutter.disabled ? shutter : !startButton.disabled && !startOverlay.hidden ? startButton : done);
      }
    }
  }

  function tick() {
    if (ended) return;
    if (!hasLiveVideo()) {
      handleCameraEnded();
      return;
    }
    syncMutedVideoState();
    if (!isVideoMuted() && !busy && !activeFilePicker && video.readyState >= 2) {
      const frame = detectDocument(video, mode);
      outline.toggleAttribute('hidden', !frame);
      if (frame) {
        const points = frame.corners.map(({ x, y }) => `${x * 1000},${y * 1000}`).join(' ');
        for (const polygon of polygons) polygon.setAttribute('points', points);
        const motion = lastFrame && sceneDifference(lastFrame, frame);
        stableFrames = motion && motion.drift < 0.022 && motion.light < 5 ? stableFrames + 1 : 0;
        if (auto?.checked && !quickActionsOpen) {
          const change = lastCapture && sceneDifference(lastCapture, frame);
          const changed = !change || change.drift > 0.052 || change.detail > 0.14 || change.peak - 4 * change.detail > 0.34;
          if (changed && stableFrames >= 4) void shoot(frame);
          else say(changed ? '움직이지 않으면 자동으로 촬영합니다.' : '페이지를 넘기면 다음 장을 촬영합니다.');
        }
      } else {
        stableFrames = 0;
        if (auto?.checked && !quickActionsOpen) say('종이 테두리가 보이도록 카메라를 움직여 주세요.');
      }
      lastFrame = frame;
    }
    if (!ended && hasLiveVideo()) timer = setTimeout(tick, 190);
  }

  function requestCamera(deviceId) {
    return mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
        width: { ideal: 1920 },
        height: { ideal: 1440 },
      },
    });
  }

  async function startCamera(switchTo) {
    const switching = switchTo !== undefined;
    if (ended || starting || busy || (!switching && hasLiveVideo())) return;
    const finishFocus = handoffDialogFocus(dialog, switching ? cameraPicker : startButton);
    starting = true;
    startButton.disabled = true;
    cameraPicker.disabled = true;
    if (stream) teardownCamera();
    if (switching) {
      preferredCameraId = switchTo;
      showReconnect();
    }
    say(switching ? '카메라를 바꾸는 중…' : '카메라를 여는 중…');
    let requestedId = preferredCameraId;
    let media;
    try {
      try {
        media = await requestCamera(requestedId);
      } catch (error) {
        const missing = error?.name === 'NotFoundError' || error?.name === 'OverconstrainedError';
        if (switching || !requestedId || !missing || !dialog.open) throw error;
        requestedId = preferredCameraId = '';
        media = await requestCamera(requestedId);
      }
      if (!dialog.open) {
        for (const track of media.getTracks?.() ?? media.getVideoTracks?.() ?? []) track.stop?.();
        return;
      }
      stream = media;
      const tracks = media.getVideoTracks?.() ?? [];
      activeTracks = media.getTracks?.() ?? tracks;
      const onVideoLost = () => {
        if (stream === media && !hasLiveVideo(media)) handleCameraEnded();
      };
      const detachTrackListeners = [];
      for (const track of tracks) {
        const onMute = () => {
          mutedVideoTracks.add(track);
          syncMutedVideoState(media);
        };
        const onUnmute = () => {
          mutedVideoTracks.delete(track);
          syncMutedVideoState(media);
        };
        track.addEventListener?.('ended', onVideoLost);
        track.addEventListener?.('mute', onMute);
        track.addEventListener?.('unmute', onUnmute);
        detachTrackListeners.push(() => {
          track.removeEventListener?.('ended', onVideoLost);
          track.removeEventListener?.('mute', onMute);
          track.removeEventListener?.('unmute', onUnmute);
        });
      }
      media.addEventListener?.('removetrack', onVideoLost);
      detachStreamListeners = () => {
        for (const detachTrackListener of detachTrackListeners) detachTrackListener();
        media.removeEventListener?.('removetrack', onVideoLost);
      };
      video.srcObject = media;
      await video.play();
      if (!dialog.open) {
        teardownCamera();
        return;
      }
      if (stream !== media) return;
      const track = media.getVideoTracks().find((item) => item.readyState === 'live');
      if (!track) {
        handleCameraEnded();
        return;
      }
      video.hidden = false;
      startOverlay.hidden = true;
      observer = new ResizeObserver(fitOverlay);
      observer.observe(stage);
      video.addEventListener('resize', fitOverlay);
      fitOverlay();
      tick();
      if (!isVideoMuted(media)) say('촬영 버튼을 누르거나 자동 촬영을 켜세요.');
      void refreshCameras(media, track, requestedId);
    } catch (error) {
      if (media && stream !== media) return;
      teardownCamera();
      if (!dialog.open) return;
      startOverlay.hidden = false;
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      say(denied ? '카메라 권한이 거부됐어요. 브라우저 설정에서 허용하거나 사진을 가져오세요.' : '카메라를 열 수 없어요. 다른 앱에서 사용 중인지 확인하거나 사진을 가져오세요.');
    } finally {
      starting = false;
      startButton.disabled = busy;
      cameraPicker.disabled = busy;
      const live = hasLiveVideo();
      const usable = hasUsableVideo();
      shutter.disabled = busy || !usable;
      finishFocus?.(switching && !cameraPicker.hidden ? cameraPicker : usable ? shutter : live ? done : startButton);
    }
  }

  function syncUnresolvedFailures(failed, resolvedIdentities) {
    unresolvedFailures = mergeImportFailures(unresolvedFailures, failed, resolvedIdentities);
    failuresBox.innerHTML = renderImportFailures(unresolvedFailures);
    retryFailed.hidden = unresolvedFailures.length === 0;
  }

  function showImportResult({ attempted, savedFiles, failed, pageCount, skipped, quotaFailed, resolvedIdentities, cancelledCount = 0, outstandingCancelledCount = cancelledCount }) {
    const summary = describeImportResult({ mode, attempted, savedFiles, failed, pageCount, cancelledCount });
    const skip = describeSkippedImport(skipped);
    const quotaNote = quotaFailed ? quotaFailureGuidance('import') : '';
    syncUnresolvedFailures(failed, resolvedIdentities);
    say([summary, skip, describeCancelledImport(outstandingCancelledCount), quotaNote, describeRemainingImportFailures(unresolvedFailures.length)].filter(Boolean).join(' '));
  }

  async function bring(selected, { restoreRetryFocus = false } = {}) {
    const chosen = Array.from(selected ?? []);
    if (!chosen.length || busy || ended || !dialog.open) return;
    const previousFocus = dialog.contains(document.activeElement) ? document.activeElement : null;
    lock(true);
    importInProgress = true;
    syncBeforeUnload();
    importCancelRequested = false;
    importAbortController = new AbortController();
    setImportProgress(0, 0);
    cancelImport.hidden = false;
    cancelImport.disabled = false;
    cancelImport.textContent = '남은 파일 중단';
    resumeCancelled.hidden = true;
    if (previousFocus?.disabled || previousFocus === resumeCancelled) cancelImport.focus();
    const failed = [];
    const resolvedIdentities = new Set();
    let savedFiles = 0;
    let pageCount = 0;
    let partialSavedPages = 0;
    let partialAborted = false;
    let quotaFailed = false;
    let batchCancelledFiles = [];
    try {
      say('파일을 확인하는 중…');
      const fileKeys = new Map();
      const hashable = [];
      let unexaminedFiles = [];
      for (const [fileIndex, file] of chosen.entries()) {
        if (importCancelRequested || ended) {
          unexaminedFiles = chosen.slice(fileIndex);
          break;
        }
        if (!isSupportedImageFile(file)) {
          failed.push({
            name: file.name,
            reason: '이미지 또는 PDF 파일만 가져올 수 있어요.',
            file,
          });
          continue;
        }
        if (!isPdfFile(file) && await importFileHeaderOversized(file)) {
          failed.push({
            name: file.name,
            reason: IMPORT_HEADER_TOO_LARGE_MESSAGE,
            file,
          });
          continue;
        }
        try {
          fileKeys.set(file, await importFileFingerprint(file));
          hashable.push(file);
        } catch (error) {
          failed.push({
            name: file.name,
            reason: message(error, '사진을 읽지 못했어요.'),
            file,
          });
        }
      }
      const { pending, skipped } = partitionImport(hashable, savedKeys, (file) => fileKeys.get(file));
      for (const file of skipped) {
        const key = fileKeys.get(file);
        if (savedKeys.has(key)) {
          resolvedIdentities.add(key);
          resolvedIdentities.add(file);
        }
      }
      if (importCancelRequested || ended) batchCancelledFiles = [...pending, ...unexaminedFiles];
      if (!pending.length && !failed.length && !batchCancelledFiles.length) {
        syncCancelledFiles(batchCancelledFiles, fileKeys, resolvedIdentities, failed);
        syncUnresolvedFailures([], resolvedIdentities);
        say([describeSkippedImport(skipped), describeCancelledImport(cancelledFiles.length), describeRemainingImportFailures(unresolvedFailures.length)].filter(Boolean).join(' '));
        return;
      }
      if (!batchCancelledFiles.length) {
        for (const [index, file] of pending.entries()) {
          if (importCancelRequested || ended) {
            batchCancelledFiles = pending.slice(index);
            break;
          }
          const pdf = isPdfFile(file);
          let fileSavedPages = 0;
          if (pdf) {
            say(`${file.name} 페이지를 준비하는 중…`);
            setImportProgress(0, 1);
          } else {
            say(`사진을 보정하는 중… ${index + 1} / ${pending.length}`);
            setImportProgress(0, 0);
          }
          try {
            const fileKey = fileKeys.get(file);
            const result = await append(file, {
              mode,
              bookOrder,
              filter,
              fileKey,
              signal: importAbortController.signal,
              onProgress({ pageNumber, totalPages }) {
                if (ended || importCancelRequested) return;
                say(`${file.name} 페이지를 변환하는 중… ${pageNumber} / ${totalPages}`);
                setImportProgress(pageNumber, totalPages);
              },
              onPageSaved(savedResult) {
                const rawCount = typeof savedResult === 'number' ? savedResult : Number(savedResult?.count ?? 0);
                if (!(rawCount > 0)) return;
                const savedCount = noteSaved(savedResult, { fileKey });
                if (!(savedCount > 0)) return;
                fileSavedPages += savedCount;
                if (fileKey) {
                  savedKeys.add(fileKey);
                  resolvedIdentities.add(fileKey);
                  resolvedIdentities.add(file);
                }
                pageCount += savedCount;
              },
            });
            savedKeys.add(fileKey);
            resolvedIdentities.add(fileKey);
            resolvedIdentities.add(file);
            if (fileSavedPages === 0) {
              const count = noteSaved(result, { fileKey });
              pageCount += count;
            }
            savedFiles += 1;
            if (pdf && pdfImportResourceState !== 'ready') void refreshPdfImportResourceStatus();
          } catch (error) {
            if (error?.name === 'AbortError' || importCancelRequested || ended) {
              if (fileSavedPages > 0) {
                partialSavedPages += fileSavedPages;
                partialAborted = true;
                batchCancelledFiles = pending.slice(index + 1);
              } else {
                batchCancelledFiles = pending.slice(index);
              }
              break;
            }
            if (isQuotaError(error)) {
              const remainingQuotaFiles = fileSavedPages > 0 ? pending.slice(index + 1) : pending.slice(index);
              if (fileSavedPages > 0) partialSavedPages += fileSavedPages;
              failed.push(...remainingQuotaFiles.map((pendingFile) => ({
                name: pendingFile.name,
                reason: '저장 공간이 부족해 저장되지 않았어요',
                file: pendingFile,
                key: fileKeys.get(pendingFile),
                quota: true,
              })));
              quotaFailed = true;
              break;
            }
            if (fileSavedPages > 0) {
              partialSavedPages += fileSavedPages;
              const fileKey = fileKeys.get(file);
              if (fileKey) resolvedIdentities.delete(fileKey);
              resolvedIdentities.delete(file);
            }
            failed.push({
              name: file.name,
              reason: message(error, pdf ? 'PDF 파일을 열지 못했어요. 다른 PDF로 다시 시도해 주세요.' : '열 수 없는 이미지가 있어요. JPG나 PNG를 선택해 주세요.'),
              file,
              key: fileKeys.get(file),
            });
          }
        }
      }
      syncCancelledFiles(batchCancelledFiles, fileKeys, resolvedIdentities, failed);
      if (batchCancelledFiles.length) {
        const cancelledKeys = new Set(batchCancelledFiles.map((file) => fileKeys.get(file)).filter(Boolean));
        unresolvedFailures = unresolvedFailures.filter((item) => !batchCancelledFiles.includes(item.file) && !(item.key && cancelledKeys.has(item.key)));
      }
      if (partialSavedPages > 0 && savedFiles === 0 && !failed.length && !batchCancelledFiles.length && !skipped.length && (partialAborted || quotaFailed)) {
        syncUnresolvedFailures(failed, resolvedIdentities);
        say([
          quotaFailed
            ? `저장 공간이 부족해 PDF 변환을 멈췄어요. 이미 저장한 ${partialSavedPages}장은 보관함에 유지돼요.`
            : `PDF 변환을 중단했어요. 이미 저장한 ${partialSavedPages}장은 보관함에 유지돼요.`,
          quotaFailed ? quotaFailureGuidance('import') : '',
          describeCancelledImport(cancelledFiles.length),
          describeRemainingImportFailures(unresolvedFailures.length),
        ].filter(Boolean).join(' '));
      } else {
        showImportResult({
          attempted: chosen.length - skipped.length,
          savedFiles,
          failed,
          pageCount,
          skipped: skipped.filter((file) => savedKeys.has(fileKeys.get(file))),
          quotaFailed,
          resolvedIdentities,
          cancelledCount: batchCancelledFiles.length,
          outstandingCancelledCount: cancelledFiles.length,
        });
        if (partialSavedPages > 0) {
          say(`${status.textContent} 이미 저장한 ${partialSavedPages}장은 보관함에 유지돼요.`);
        }
      }
    } finally {
      const cancelWasFocused = document.activeElement === cancelImport;
      const cancelRequested = importCancelRequested;
      importAbortController = null;
      importInProgress = false;
      setImportProgress(0, 0);
      syncBeforeUnload();
      cancelImport.hidden = true;
      cancelImport.disabled = false;
      cancelImport.textContent = '남은 파일 중단';
      updateCancelledButton();
      lock(false);
      if (!busy && !ended && dialog.open) {
        if (batchCancelledFiles.length) {
          if (!resumeCancelled.disabled) resumeCancelled.focus();
        } else if (restoreRetryFocus || cancelRequested || cancelWasFocused) {
          const target = retryFailed.hidden ? done : retryFailed;
          if (target.isConnected && !target.disabled) target.focus();
        }
      }
    }
  }

  async function retryPending() {
    if (busy || ended || !pendingRetry.length) return;
    lock(true);
    let savedCount = 0;
    let failure = '';
    try {
      while (pendingRetry.length) {
        const item = pendingRetry[0];
        say('실패한 사진을 다시 저장하는 중…');
        try {
          const result = await append(item.blob, item.options);
          const count = noteSaved(result);
          savedCount += count;
          if (item.observation && item.options.mode === mode && item.captureSerial > lastCaptureSerial) {
            lastCapture = item.observation;
            lastCaptureSerial = item.captureSerial;
            stableFrames = 0;
          }
          pendingRetry.shift();
          updateRetryButton();
        } catch (error) {
          if (isQuotaError(error)) {
            if (auto) auto.checked = false;
            item.quota = true;
            failure = quotaFailureGuidance('capture');
          } else {
            item.quota = false;
            failure = message(error, '촬영한 사진을 저장하지 못했어요.');
          }
          break;
        }
      }
      say(failure
        ? `${savedCount ? `${savedCount}장을 저장했어요. ` : ''}${failure}`
        : `${savedCount}장을 다시 저장했어요. 더 촬영하거나 완료를 누르세요.`);
    } finally {
      const active = document.activeElement;
      lock(false);
      if (!ended && dialog.open && (active === document.body || active === retryButton || active?.matches(':disabled'))) {
        const target = pendingRetry.length && !retryButton.disabled ? retryButton : done;
        if (!target.disabled) target.focus();
      }
    }
  }

  const bookOrderMessage = () => (bookOrder === 'rtl'
    ? '펼친 책을 찍으면 오른쪽, 왼쪽 순으로 두 장을 저장해요.'
    : '펼친 책을 찍으면 왼쪽, 오른쪽 순으로 두 장을 저장해요.');

  dialog.addEventListener('change', (event) => {
    if (event.target.name === 'mode') {
      mode = event.target.value;
      if (bookOrderGroup) bookOrderGroup.hidden = mode !== 'book';
      lastFrame = lastCapture = null;
      lastCaptureSerial = 0;
      stableFrames = 0;
      const center = dialog.querySelector('.camera-guides b');
      if (center) center.hidden = mode !== 'book';
      syncMutedVideoState();
      if (isVideoMuted()) say(mutedMessage);
      else if (!hasLiveVideo()) say(mode === 'book' ? bookOrderMessage() : '종이 한 장을 스캔합니다.');
    }
    if (event.target.name === 'book-order') {
      bookOrder = saveBookOrder(event.target.value);
      syncMutedVideoState();
      if (isVideoMuted()) say(mutedMessage);
      else if (mode === 'book') say(bookOrderMessage());
    }
    if (event.target.name === 'filter') {
      filter = normalizeFilter(event.target.value);
      onFilterChange?.(filter);
    }
    if (event.target === auto) {
      stableFrames = 0;
      syncMutedVideoState();
      if (isVideoMuted()) say(mutedMessage);
      else if (hasLiveVideo()) say(auto.checked ? '종이 테두리가 보이도록 카메라를 맞춰 주세요.' : '자동 촬영을 껐어요. 촬영 버튼으로 스캔하세요.');
      else say(auto.checked ? '카메라가 연결되면 자동으로 촬영합니다.' : '자동 촬영을 껐어요.');
    }
  });
  const trust = deploymentTrust(globalThis.isSecureContext);
  let trustSeen = !trust.warnBeforePick;
  let trustNotice;
  function acknowledgeTrust(next = () => {}) {
    if (trustSeen) {
      next();
      return;
    }
    if (trustNotice?.open) return;
    const notice = openDialog('action-dialog', `${dialogHeader('배포 확인', '사진을 고르기 전에 확인하세요.')}
      <div class="action-body">
        <p>${escape(trust.message)}</p>
        <button type="button" class="button primary" data-trust>계속 선택</button>
      </div>`);
    trustNotice = notice;
    notice.addEventListener('close', () => {
      if (trustNotice === notice) trustNotice = null;
    });
    notice.querySelector('[data-trust]').addEventListener('click', () => {
      trustSeen = true;
      notice.close();
      next();
    });
  }
  function pickFiles(input) {
    if (busy || ended || !dialog.open) return;
    if (activeFilePicker && activeFilePicker !== input) return;
    activeFilePicker = input;
    stableFrames = 0;
    lastFrame = null;
    input.click();
  }

  function finishPickingOnFocus() {
    activeFilePicker = null;
  }

  window.addEventListener('focus', finishPickingOnFocus);

  async function retakeLastCapture() {
    const current = captures[captures.length - 1];
    if (!current || busy || ended || typeof onRemoveCapture !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, retakeButton);
    lock(true);
    say('최근 촬영한 페이지를 삭제하는 중…');
    try {
      const removed = await onRemoveCapture({ sourceId: current.sourceId, pageIds: current.pageIds });
      const removedCount = Number(removed?.removedCount ?? current.count ?? 0);
      if (!(removedCount > 0)) {
        syncCapturePreview();
        say('삭제할 촬영본을 찾지 못했어요.');
        return;
      }
      captures.pop();
      if (current.fileKey) savedKeys.delete(current.fileKey);
      saved = Math.max(0, saved - removedCount);
      lastCapture = null;
      stableFrames = 0;
      syncDoneLabel();
      setQuickActionsOpen(false);
      syncCapturePreview();
      say(hasUsableVideo()
        ? '최근 촬영한 페이지를 지웠어요. 다시 촬영해 주세요.'
        : '최근 촬영한 페이지를 지웠어요. 카메라를 다시 켜거나 사진을 가져오세요.');
    } catch (error) {
      syncCapturePreview();
      say(message(error, '최근 촬영한 페이지를 삭제하지 못했어요. 다시 시도해 주세요.'));
    } finally {
      lock(false);
      if (!busy && !ended && dialog.open) {
        finishFocus?.(canFocusControl(retakeButton) ? retakeButton : canFocusControl(shutter) ? shutter : canFocusControl(startButton) ? startButton : done);
      }
    }
  }

  async function updateLastCapture(patch, triggerButton, progressText, doneText) {
    const current = captures[captures.length - 1];
    if (!current || busy || ended || typeof onUpdateCapture !== 'function') return;
    const finishFocus = handoffDialogFocus(dialog, triggerButton);
    lock(true);
    say(progressText);
    try {
      const updated = await onUpdateCapture({ sourceId: current.sourceId, pageIds: current.pageIds }, patch);
      if (updated && 'thumbnail' in updated) current.thumbnail = updated.thumbnail ?? null;
      if (updated?.filter) current.filter = updated.filter;
      if (typeof updated?.turns === 'number') current.turns = updated.turns;
      syncCapturePreview();
      say(doneText(current));
    } catch (error) {
      syncCapturePreview();
      say(message(error, '촬영본을 다시 보정하지 못했어요. 다시 시도해 주세요.'));
    } finally {
      lock(false);
      if (!busy && !ended && dialog.open) {
        finishFocus?.(canFocusControl(triggerButton) ? triggerButton : canFocusControl(previewButton) ? previewButton : done);
      }
    }
  }

  previewButton?.addEventListener('click', () => {
    if (busy || ended || !captures.length) return;
    const nextOpen = !quickActionsOpen;
    setQuickActionsOpen(nextOpen);
    if (nextOpen) {
      const firstAction = [retakeButton, rotateButton, filterButton, dismissButton].find(canFocusControl);
      firstAction?.focus();
    }
  });
  retakeButton?.addEventListener('click', () => void retakeLastCapture());
  rotateButton?.addEventListener('click', () => {
    const current = captures[captures.length - 1];
    if (!current) return;
    void updateLastCapture(
      { turns: (current.turns + 1) % 4 },
      rotateButton,
      '촬영한 페이지를 회전하는 중…',
      () => '촬영한 페이지를 오른쪽으로 회전했어요.',
    );
  });
  filterButton?.addEventListener('click', () => {
    const current = captures[captures.length - 1];
    if (!current) return;
    const filter = nextCaptureFilter(current.filter);
    void updateLastCapture(
      { filter },
      filterButton,
      '색상 보정을 바꾸는 중…',
      (item) => `${captureFilterLabel(item.filter)}으로 바꿨어요.`,
    );
  });
  dismissButton?.addEventListener('click', () => {
    if (busy || ended) return;
    setQuickActionsOpen(false);
    if (canFocusControl(previewButton)) previewButton.focus();
    else if (canFocusControl(shutter)) shutter.focus();
  });

  startButton?.addEventListener('click', liveCamera ? () => void startCamera() : () => acknowledgeTrust(() => pickFiles(capture)));
  cameraPicker?.addEventListener('change', () => {
    if (cameraPicker.value) void startCamera(cameraPicker.value);
  });
  shutter?.addEventListener('click', () => void shoot());
  retryButton.addEventListener('click', () => void retryPending());
  dialog.querySelector('[data-file]')?.addEventListener('click', () => acknowledgeTrust(() => pickFiles(files)));
  function importInput(input) {
    const finishPicking = () => {
      if (activeFilePicker === input) activeFilePicker = null;
    };
    input.addEventListener('cancel', (event) => {
      event.stopPropagation();
      finishPicking();
    });
    input.addEventListener('change', () => {
      finishPicking();
      const selected = Array.from(input.files);
      input.value = '';
      if (!selected.length || ended || !dialog.open) return;
      if (busy) pendingFileSelections.push(selected);
      else void bring(selected);
    });
  }
  importInput(files);
  if (capture) importInput(capture);
  retryFailed.addEventListener('click', () => {
    void bring(unresolvedFailures.map((item) => item.file), { restoreRetryFocus: true });
  });
  cancelImport.addEventListener('click', requestImportCancel);
  resumeCancelled.addEventListener('click', () => {
    if (busy || ended || !cancelledFiles.length) return;
    void bring([...cancelledFiles], { restoreRetryFocus: true });
  });
  dialog.addEventListener('cancel', (event) => {
    if (importInProgress) {
      requestImportCancel();
      event.preventDefault();
      return;
    }
    if (event.defaultPrevented || discardConfirmed) return;
    if (busy || pendingFileSelections.length) {
      event.preventDefault();
      return;
    }
    if (!pendingRetry.length) return;
    event.preventDefault();
    setDiscardPrompt(true);
  });
  keepWorkingButton.addEventListener('click', () => {
    if (busy) return;
    setDiscardPrompt(false);
    const target = focusBeforeDiscard?.isConnected && !focusBeforeDiscard.disabled && !focusBeforeDiscard.closest('[hidden]')
      ? focusBeforeDiscard
      : done;
    focusBeforeDiscard = null;
    if (target?.isConnected && !target.disabled) target.focus();
  });
  discardCapturesButton.addEventListener('click', () => {
    if (busy) return;
    discardConfirmed = true;
    confirmingDiscard = false;
    focusBeforeDiscard = null;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    requestDialogClose(dialog);
  });
  done.addEventListener('click', () => requestDialogClose(dialog));
  drop?.addEventListener('click', () => acknowledgeTrust(() => pickFiles(files)));
  drop?.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!trustSeen) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      acknowledgeTrust();
      return;
    }
    drop.classList.add('over');
  });
  drop?.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop?.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('over');
    if (!trustSeen) {
      acknowledgeTrust();
      return;
    }
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (!dropped.length || ended || !dialog.open) return;
    if (busy) pendingFileSelections.push(dropped);
    else void bring(dropped);
  });
  if (importOnly && trust.warnBeforePick) acknowledgeTrust();
  preparePdfImportButton?.addEventListener('click', () => {
    void prepareDialogOptionalResources({
      dialog,
      status: pdfImportResourceStatus,
      trigger: preparePdfImportButton,
      isPreparing: () => pdfImportResourceState === 'preparing',
      nextRequest: () => ++pdfImportResourceRequest,
      isCurrentRequest: (request) => request === pdfImportResourceRequest,
      steps: [{ groups: PDF_IMPORT_RESOURCE_GROUPS }],
      onStart: () => {
        pdfImportResourceState = 'preparing';
        applyPdfImportResourceState();
      },
      onProgress: applyPdfImportResourceState,
      onComplete: (state) => {
        pdfImportResourceState = state;
        applyPdfImportResourceState();
      },
      focusTarget: (state) => (state === 'error' ? preparePdfImportButton : drop ?? done),
    });
  });
  if (pdfImportResourceStatus && preparePdfImportButton) {
    watchOptionalResourceConnection(dialog, () => {
      if (pdfImportResourceState !== 'preparing') applyPdfImportResourceState();
    });
    void refreshPdfImportResourceStatus();
  }
}
