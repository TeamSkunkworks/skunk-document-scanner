import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FILTER,
  DEFAULT_FILTER_STORAGE_KEY,
  FILTER_OPTIONS,
  filterLabel,
  loadDefaultFilter,
  normalizeFilter,
  saveDefaultFilter,
} from '../src/filters.js';

function memoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
}

test('normalizeFilter accepts valid filter values and falls back to auto', () => {
  assert.equal(DEFAULT_FILTER, 'auto');
  assert.deepEqual(FILTER_OPTIONS.map((option) => option.value), ['auto', 'color', 'gray', 'bw']);
  for (const option of FILTER_OPTIONS) {
    assert.equal(normalizeFilter(option.value), option.value);
    assert.equal(filterLabel(option.value), option.label);
  }
  assert.equal(normalizeFilter('sepia'), 'auto');
  assert.equal(normalizeFilter(''), 'auto');
  assert.equal(normalizeFilter(null), 'auto');
  assert.equal(normalizeFilter(undefined), 'auto');
  assert.equal(filterLabel('invalid'), '자동 보정');
});

test('loadDefaultFilter and saveDefaultFilter persist valid filters and handle unavailable or throwing storage', () => {
  const storage = memoryStorage();
  assert.equal(loadDefaultFilter(storage), 'auto');

  saveDefaultFilter(storage, 'bw');
  assert.equal(storage.getItem(DEFAULT_FILTER_STORAGE_KEY), 'bw');
  assert.equal(loadDefaultFilter(storage), 'bw');

  saveDefaultFilter(storage, 'invalid');
  assert.equal(storage.getItem(DEFAULT_FILTER_STORAGE_KEY), 'auto');
  assert.equal(loadDefaultFilter(storage), 'auto');

  storage.setItem(DEFAULT_FILTER_STORAGE_KEY, 'corrupt');
  assert.equal(loadDefaultFilter(storage), 'auto');

  assert.equal(loadDefaultFilter(undefined), 'auto');
  assert.doesNotThrow(() => saveDefaultFilter(undefined, 'gray'));

  const throwingStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.equal(loadDefaultFilter(throwingStorage), 'auto');
  assert.doesNotThrow(() => saveDefaultFilter(throwingStorage, 'gray'));
});
