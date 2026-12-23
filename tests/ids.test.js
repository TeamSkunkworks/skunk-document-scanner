import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeId } from '../src/ids.js';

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
