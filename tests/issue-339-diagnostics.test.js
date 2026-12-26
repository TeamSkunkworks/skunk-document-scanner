import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyError,
  storageCode,
} from '../src/diagnostics.js';
import { LibraryConflictError } from '../src/store.js';

function withFakeDocument(run) {
  const originalDocument = globalThis.document;
  const dialogs = [];
  const makeDialog = () => {
    const preview = { value: '', focus() {}, select() {} };
    const status = { textContent: '' };
    const copyButton = { addEventListener() {} };
    return {
      className: '',
      innerHTML: '',
      open: false,
      setAttribute() {},
      addEventListener() {},
      showModal() { this.open = true; },
      remove() { this.open = false; },
      querySelector(selector) {
        if (selector === 'textarea') return preview;
        if (selector === '[role="status"]') return status;
        if (selector === '[data-copy-diagnostics]') return copyButton;
        return null;
      },
    };
  };
  globalThis.document = {
    activeElement: null,
    body: {
      append(dialog) { dialogs.push(dialog); },
    },
    getElementById() { return null; },
    createElement() { return makeDialog(); },
  };
  try {
    return run(dialogs);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
}

function readDiagnostics(openDiagnostics, dialogs) {
  openDiagnostics();
  const dialog = dialogs.at(-1);
  const value = dialog.querySelector('textarea').value;
  return { html: dialog.innerHTML, records: value ? JSON.parse(value) : [] };
}

test('classifyError maps direct error shapes and falls back to unknown', () => {
  assert.equal(classifyError({ name: 'QuotaExceededError' }), 'quota');
  assert.equal(classifyError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }), 'quota');
  assert.equal(classifyError({ code: 22 }), 'quota');
  assert.equal(classifyError({ code: 'timeout' }), 'timeout');
  assert.equal(classifyError({ code: 'connection' }), 'connection');
  assert.equal(classifyError({ name: 'NetworkError' }), 'connection');
  assert.equal(classifyError({ name: 'TypeError', message: 'Failed to FETCH resource' }), 'connection');
  assert.equal(classifyError({ name: 'TypeError', message: 'Cannot read properties' }), 'unknown');
  assert.equal(classifyError({ message: 'Disk Quota reached' }), 'quota');
  assert.equal(classifyError({ message: '요청 시간이 초과됐어요.' }), 'timeout');
  assert.equal(classifyError({ name: 'CustomError', code: 'arbitrary-code', message: 'secret detail' }), 'unknown');
  assert.equal(classifyError(null), 'unknown');
  assert.equal(classifyError(undefined), 'unknown');
});

test('classifyError traverses cause chain up to depth 3 only', () => {
  const quotaLeaf = { name: 'QuotaExceededError' };
  const depth1 = { name: 'Error', cause: quotaLeaf };
  const depth2 = { name: 'Error', cause: depth1 };
  const depth3 = { name: 'Error', cause: depth2 };
  const depth4 = { name: 'Error', cause: depth3 };

  assert.equal(classifyError(depth1), 'quota');
  assert.equal(classifyError(depth2), 'quota');
  assert.equal(classifyError(depth3), 'quota');
  assert.equal(classifyError(depth4), 'unknown');

  const timeoutCause = { code: 'timeout' };
  assert.equal(classifyError({ name: 'Error', cause: { name: 'Error', cause: timeoutCause } }), 'timeout');

  const connectionCause = { name: 'TypeError', message: 'fetch failed' };
  assert.equal(classifyError({ name: 'Error', cause: connectionCause }), 'connection');

  const messageOnlyCause = { name: 'Error', message: 'quota exceeded in cause' };
  assert.equal(classifyError({ name: 'Error', message: 'wrapper', cause: messageOnlyCause }), 'unknown');
});

test('storageCode checks root storage names and falls back to classifyError', () => {
  assert.equal(storageCode({ name: 'SecurityError' }), 'permission');
  assert.equal(storageCode({ name: 'NotAllowedError' }), 'permission');
  assert.equal(storageCode({ name: 'VersionError' }), 'version');

  assert.equal(storageCode({ name: 'Error', cause: { name: 'SecurityError' } }), 'unknown');
  assert.equal(storageCode({ name: 'Error', cause: { name: 'VersionError' } }), 'unknown');

  assert.equal(storageCode({ name: 'Error', cause: { name: 'QuotaExceededError' } }), 'quota');
  assert.equal(storageCode({ name: 'Error', cause: { code: 'timeout' } }), 'timeout');
  assert.equal(storageCode({ name: 'Error', cause: { name: 'NetworkError' } }), 'connection');
  assert.equal(storageCode({ name: 'Error', code: 'permission', message: 'arbitrary' }), 'unknown');
  assert.equal(storageCode(null), 'unknown');
});

test('recordStorageWriteFailure records sanitized remove failures and enforces allowlist', async () => {
  const { openDiagnostics, recordStorageWriteFailure, setDiagnosticRevision } = await import(`../src/diagnostics.js?case=${Date.now()}`);
  const revision = '0123456789abcdef';
  const secret = '비밀문서-secret-339';
  setDiagnosticRevision(revision);

  withFakeDocument((dialogs) => {
    recordStorageWriteFailure('delete-selected', { name: 'QuotaExceededError', message: secret });
    recordStorageWriteFailure('unknown-step', { name: 'QuotaExceededError', message: secret });
    recordStorageWriteFailure('', { name: 'QuotaExceededError', message: secret });
    recordStorageWriteFailure(null, { name: 'QuotaExceededError', message: secret });
    recordStorageWriteFailure('remove', { name: 'AbortError', message: secret });
    recordStorageWriteFailure('remove', new LibraryConflictError('changed', secret));
    assert.deepEqual(readDiagnostics(openDiagnostics, dialogs).records, []);

    const wrappedQuota = new Error(secret, { cause: { name: 'QuotaExceededError', message: secret } });
    recordStorageWriteFailure('remove', wrappedQuota);
    recordStorageWriteFailure('remove', { name: 'SecurityError', message: secret });
    recordStorageWriteFailure('remove', { name: 'CustomError', code: 'freeform', message: secret });

    const { html, records } = readDiagnostics(openDiagnostics, dialogs);
    assert.match(html, /보관함 문서 삭제/);
    assert.doesNotMatch(html, /secret-339/);
    assert.doesNotMatch(JSON.stringify(records), /secret-339/);
    assert.deepEqual(records, [
      { operation: 'storage', step: 'remove', code: 'unknown', revision },
      { operation: 'storage', step: 'remove', code: 'permission', revision },
      { operation: 'storage', step: 'remove', code: 'quota', revision },
    ]);
  });
});
