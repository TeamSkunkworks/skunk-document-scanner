import assert from 'node:assert/strict';
import test from 'node:test';
import { isLibraryConflict, LibraryConflictError, mergeAppendedPages, resolveAppendedDocument } from '../src/store.js';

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

test('mergeAppendedPages merges pages in memory when input doc matches summary pageCount', () => {
  const existing = [{ id: 'p1' }, { id: 'p2' }];
  const added = [{ id: 'p3' }];
  const merged = mergeAppendedPages(
    { id: 'd1', title: '문서', revision: 2, pages: existing },
    added,
    { id: 'd1', pageCount: 3, revision: 2 },
  );
  assert.deepEqual(merged, {
    id: 'd1',
    title: '문서',
    revision: 2,
    pages: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
  });

  const created = mergeAppendedPages(
    { id: 'd2', title: '새 문서', revision: 1 },
    [{ id: 'p1' }],
    { id: 'd2', pageCount: 1, revision: 1 },
  );
  assert.deepEqual(created, {
    id: 'd2',
    title: '새 문서',
    revision: 1,
    pages: [{ id: 'p1' }],
  });
});

test('mergeAppendedPages returns null when input doc is partial and diverges from summary pageCount', () => {
  const partial = mergeAppendedPages(
    { id: 'd1', title: '문서', revision: 4, pages: [{ id: 'p1' }] },
    [{ id: 'p4' }],
    { id: 'd1', pageCount: 4, revision: 4 },
  );
  assert.equal(partial, null);
});

test('resolveAppendedDocument returns in-memory merge without calling reload when pageCount matches', async () => {
  let reloadCalls = 0;
  const resolved = await resolveAppendedDocument(
    { id: 'd1', title: '문서', revision: 2, pages: [{ id: 'p1' }] },
    [{ id: 'p2' }],
    { id: 'd1', pageCount: 2, revision: 2 },
    async () => {
      reloadCalls += 1;
      return { id: 'd1', title: '문서', revision: 2, pages: [] };
    },
  );
  assert.equal(reloadCalls, 0);
  assert.deepEqual(resolved, {
    id: 'd1',
    title: '문서',
    revision: 2,
    pages: [{ id: 'p1' }, { id: 'p2' }],
  });
});

test('resolveAppendedDocument reloads full document when input doc is partial', async () => {
  const reloadedIds = [];
  const fullDoc = {
    id: 'd1',
    title: '문서',
    revision: 4,
    pages: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }, { id: 'p4' }],
  };
  const resolved = await resolveAppendedDocument(
    { id: 'd1', title: '문서', revision: 4, pages: [{ id: 'p1' }] },
    [{ id: 'p4' }],
    { id: 'd1', pageCount: 4, revision: 4 },
    async (id) => {
      reloadedIds.push(id);
      return fullDoc;
    },
  );
  assert.deepEqual(reloadedIds, ['d1']);
  assert.equal(resolved, fullDoc);
});

test('resolveAppendedDocument falls back to local merge when reload returns null or throws', async () => {
  const partialDoc = { id: 'd1', title: '문서', revision: 4, pages: [{ id: 'p1' }] };
  const addedPages = [{ id: 'p4' }];
  const summary = { id: 'd1', pageCount: 4, revision: 4 };
  const expectedFallback = {
    id: 'd1',
    title: '문서',
    revision: 4,
    pages: [{ id: 'p1' }, { id: 'p4' }],
  };

  const fromNull = await resolveAppendedDocument(partialDoc, addedPages, summary, async () => null);
  assert.deepEqual(fromNull, expectedFallback);

  const fromError = await resolveAppendedDocument(partialDoc, addedPages, summary, async () => {
    throw new Error('reload failed');
  });
  assert.deepEqual(fromError, expectedFallback);
});
