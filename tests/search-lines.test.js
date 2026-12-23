import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeOcrText } from '../src/output/search-lines.js';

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
