import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfflineCode, validRevision } from '../src/diagnostics.js';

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
});

test('isOfflineCode matches known offline diagnostic codes and rejects unknown values', () => {
  for (const code of ['connection', 'quota', 'integrity', 'unavailable', 'unknown']) {
    assert.equal(isOfflineCode(code), true);
  }

  for (const invalid of ['timeout', 'CONNECTION', '', null, undefined, 0, {}]) {
    assert.equal(isOfflineCode(invalid), false);
  }
});
