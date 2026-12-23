import assert from 'node:assert/strict';
import test from 'node:test';
import { isLibraryConflict, LibraryConflictError } from '../src/store.js';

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
