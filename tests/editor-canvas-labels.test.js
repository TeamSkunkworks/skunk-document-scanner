import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSide, resultCanvasLabel, sourceCanvasLabel } from '../src/editor/markup.js';

test('normalizeSide clamps valid, missing, and out-of-range sides to 0 or 1', () => {
  assert.equal(normalizeSide(0), 0);
  assert.equal(normalizeSide(1), 1);
  assert.equal(normalizeSide(undefined), 0);
  assert.equal(normalizeSide(-1), 0);
  assert.equal(normalizeSide(2), 0);
  assert.equal(normalizeSide(Number.NaN), 0);
});

test('sourceCanvasLabel distinguishes document mode from book mode', () => {
  assert.equal(sourceCanvasLabel(false), '자르기용 원본 사진');
  assert.equal(sourceCanvasLabel(true), '자르기용 원본 사진 (책 펼친 면)');
});

test('resultCanvasLabel describes single-page and book-side previews safely', () => {
  assert.equal(resultCanvasLabel({ book: false, side: 0 }), '보정 결과 미리보기');
  assert.equal(resultCanvasLabel({ book: false, side: 1 }), '보정 결과 미리보기');
  assert.equal(resultCanvasLabel({ book: true, side: 0 }), '보정 결과 미리보기 (왼쪽 페이지)');
  assert.equal(resultCanvasLabel({ book: true, side: 1 }), '보정 결과 미리보기 (오른쪽 페이지)');
  assert.equal(resultCanvasLabel({ book: true, side: undefined }), '보정 결과 미리보기 (왼쪽 페이지)');
  assert.equal(resultCanvasLabel({ book: true, side: 2 }), '보정 결과 미리보기 (왼쪽 페이지)');
  assert.equal(resultCanvasLabel(), '보정 결과 미리보기');
});
