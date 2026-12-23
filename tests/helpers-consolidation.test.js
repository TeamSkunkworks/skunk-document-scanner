import assert from 'node:assert/strict';
import test from 'node:test';
import { offlineCodes, validRevision } from '../src/diagnostics.js';
import { normalizeOcrText } from '../src/output/search-lines.js';
import { isLibraryConflict, isSafeId, LibraryConflictError } from '../src/store.js';

test('validRevision accepts 16-hex strings case-insensitively and rejects invalid values', () => {
  assert.equal(validRevision('0123456789abcdef'), '0123456789abcdef');
  assert.equal(validRevision('0123456789ABCDEF'), '0123456789abcdef');
  assert.equal(validRevision('AbCdEf0123456789'), 'abcdef0123456789');

  assert.equal(validRevision(''), undefined);
  assert.equal(validRevision('0123456789abcde'), undefined);
  assert.equal(validRevision('0123456789abcdef0'), undefined);
  assert.equal(validRevision('0123456789abcdeg'), undefined);
  assert.equal(validRevision('0123456789abcd ef'), undefined);
  assert.equal(validRevision(null), undefined);
  assert.equal(validRevision(undefined), undefined);
  assert.equal(validRevision(1234567890123456), undefined);
  assert.equal(validRevision({}), undefined);

  assert.deepEqual(
    [...offlineCodes],
    ['connection', 'quota', 'integrity', 'unavailable', 'unknown'],
  );
});

test('isSafeId requires non-empty strings without NUL characters', () => {
  assert.equal(isSafeId('doc-1'), true);
  assert.equal(isSafeId('page_abc/123'), true);

  assert.equal(isSafeId(''), false);
  assert.equal(isSafeId('\0'), false);
  assert.equal(isSafeId('doc\0id'), false);
  assert.equal(isSafeId('\0doc'), false);
  assert.equal(isSafeId('doc\0'), false);
  assert.equal(isSafeId(null), false);
  assert.equal(isSafeId(undefined), false);
  assert.equal(isSafeId(42), false);
  assert.equal(isSafeId(['doc-1']), false);
});

test('isLibraryConflict recognizes LibraryConflictError instances and conflict-shaped errors', () => {
  assert.equal(isLibraryConflict(new LibraryConflictError('changed', { docId: 'd1', code: 'changed' })), true);
  assert.equal(isLibraryConflict(new LibraryConflictError('changed')), true);
  assert.equal(isLibraryConflict({ name: 'LibraryConflictError', code: 'deleted' }), true);

  assert.equal(isLibraryConflict({ name: 'LibraryConflictError' }), false);
  assert.equal(isLibraryConflict({ name: 'LibraryConflictError', code: 409 }), false);
  assert.equal(isLibraryConflict({ name: 'AbortError', code: 'changed' }), false);
  assert.equal(isLibraryConflict(new Error('generic')), false);
  assert.equal(isLibraryConflict(null), false);
  assert.equal(isLibraryConflict(undefined), false);
});

test('normalizeOcrText trims trailing whitespace, removes leading blank lines, and handles empty inputs', () => {
  assert.equal(normalizeOcrText(null), '');
  assert.equal(normalizeOcrText(undefined), '');
  assert.equal(normalizeOcrText(''), '');
  assert.equal(normalizeOcrText('   \t\r\n  '), '');

  assert.equal(normalizeOcrText('Hello world   \t\n'), 'Hello world');
  assert.equal(normalizeOcrText('\nHello world  '), 'Hello world');
  assert.equal(normalizeOcrText('  \r\nHello world\r\n'), 'Hello world');
  assert.equal(normalizeOcrText('  indented line  '), '  indented line');
  assert.equal(normalizeOcrText('first\n\nsecond  \n'), 'first\n\nsecond');
});
