import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeOcrText } from '../src/output/search-lines.js';

test('normalizeOcrText trims trailing whitespace, removes leading blank lines, and handles empty and non-string inputs', () => {
  assert.equal(normalizeOcrText(null), '');
  assert.equal(normalizeOcrText(undefined), '');
  assert.equal(normalizeOcrText(''), '');
  assert.equal(normalizeOcrText('   \t\r\n  '), '');

  assert.equal(normalizeOcrText(0), '0');
  assert.equal(normalizeOcrText(123), '123');
  assert.equal(normalizeOcrText(false), 'false');
  assert.equal(normalizeOcrText({ toString: () => '\n42  ' }), '42');

  assert.equal(normalizeOcrText('Hello world   \t\n'), 'Hello world');
  assert.equal(normalizeOcrText('\nHello world  '), 'Hello world');
  assert.equal(normalizeOcrText('  \r\nHello world\r\n'), 'Hello world');
  assert.equal(normalizeOcrText('  indented line  '), '  indented line');
  assert.equal(normalizeOcrText('first\n\nsecond  \n'), 'first\n\nsecond');
});
