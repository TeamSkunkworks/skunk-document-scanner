import assert from 'node:assert/strict';
import test from 'node:test';
import { preservedEditedOcr, preservedOcrWithoutLines, savedTextStatus } from '../src/actions.js';
import { pageSpatialFingerprint, resolvePreservedLines } from '../src/actions/ocr-state.js';
import { buildModeChangePages } from '../src/mode-change.js';
import { alignEditedLines } from '../src/output/search-lines.js';

const topBox = { x0: 4, y0: 12, x1: 40, y1: 48 };
const bottomBox = { x0: 4, y0: 840, x1: 44, y1: 890 };

function editedPage(id, sourceId, side, text, lines, extra = {}) {
  return {
    id,
    sourceId,
    side,
    width: 100,
    height: 120,
    image: { size: 1 },
    ocr: { text, lines, edited: true },
    ...extra,
  };
}

function plainPage(id, sourceId, side, extra = {}) {
  return {
    id,
    sourceId,
    side,
    width: 100,
    height: 120,
    image: { size: 1 },
    ocr: null,
    ...extra,
  };
}

function boxedLines(firstText, secondText) {
  return [
    { text: firstText, box: topBox },
    { text: secondText, box: bottomBox },
  ];
}

test('preservedOcrWithoutLines drops line boxes and keeps the preserved text fields', () => {
  assert.equal(preservedOcrWithoutLines(null), null);
  assert.equal(preservedOcrWithoutLines(undefined), null);
  const preserved = {
    text: '첫째 줄\n둘째 줄',
    reason: 'recognize',
    savedAt: 42,
    lines: boxedLines('첫째 줄', '둘째 줄'),
  };
  assert.deepEqual(preservedOcrWithoutLines(preserved), {
    text: '첫째 줄\n둘째 줄',
    reason: 'recognize',
    savedAt: 42,
  });
  assert.deepEqual(preservedOcrWithoutLines({ text: '줄 없음', reason: 'edit', savedAt: 7 }), {
    text: '줄 없음',
    reason: 'edit',
    savedAt: 7,
  });
});

test('splitting a document into a book drops line boxes from the preserved edited text', () => {
  const pages = [
    editedPage('doc', 'target', 0, '펼친 첫 줄\n펼친 둘째 줄', boxedLines('펼친 첫 줄', '펼친 둘째 줄')),
  ];
  const [left, right] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    renders: [
      { image: 'left', width: 50, height: 120 },
      { image: 'right', width: 50, height: 120 },
    ],
    makeId: () => 'new-id',
    savedAt: 123,
  });
  assert.deepEqual(left.preservedOcr, {
    text: '펼친 첫 줄\n펼친 둘째 줄',
    reason: 'edit',
    savedAt: 123,
  });
  assert.equal('lines' in left.preservedOcr, false);
  assert.equal(right.preservedOcr, null);
});

test('splitting a document into a book drops line boxes from a prior preserved text', () => {
  const pages = [
    plainPage('doc', 'target', 0, {
      ocr: { text: '자동 인식', lines: [{ text: '자동 인식', box: topBox }], edited: false },
      preservedOcr: {
        text: '이전 첫 줄\n이전 둘째 줄',
        reason: 'recognize',
        savedAt: 7,
        lines: boxedLines('이전 첫 줄', '이전 둘째 줄'),
      },
    }),
  ];
  const [left] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    renders: [
      { image: 'left', width: 50, height: 120 },
      { image: 'right', width: 50, height: 120 },
    ],
    makeId: () => 'new-id',
    savedAt: 9,
  });
  assert.deepEqual(left.preservedOcr, {
    text: '이전 첫 줄\n이전 둘째 줄',
    reason: 'recognize',
    savedAt: 7,
  });
});

test('merging a book into a document drops line boxes from a single preserved text', () => {
  const editedPages = [
    plainPage('right', 'target', 1, {
      ocr: { text: '오른쪽 자동 인식', lines: [{ text: '오른쪽 자동 인식', box: topBox }], edited: false },
    }),
    editedPage('left', 'target', 0, '왼쪽 첫 줄\n왼쪽 둘째 줄', boxedLines('왼쪽 첫 줄', '왼쪽 둘째 줄')),
  ];
  const [mergedEdited] = buildModeChangePages({
    pages: editedPages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 100, height: 120 }],
    makeId: () => 'merged-id',
    savedAt: 77,
  });
  assert.deepEqual(mergedEdited.preservedOcr, {
    text: '왼쪽 첫 줄\n왼쪽 둘째 줄',
    reason: 'edit',
    savedAt: 77,
  });

  const preservedPages = [
    plainPage('left', 'target', 0, {
      preservedOcr: {
        text: '왼쪽 이전 첫 줄\n왼쪽 이전 둘째 줄',
        reason: 'restore',
        savedAt: 11,
        lines: boxedLines('왼쪽 이전 첫 줄', '왼쪽 이전 둘째 줄'),
      },
    }),
    plainPage('right', 'target', 1),
  ];
  const [mergedPreserved] = buildModeChangePages({
    pages: preservedPages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 100, height: 120 }],
    makeId: () => 'merged-id',
    savedAt: 78,
  });
  assert.deepEqual(mergedPreserved.preservedOcr, {
    text: '왼쪽 이전 첫 줄\n왼쪽 이전 둘째 줄',
    reason: 'restore',
    savedAt: 11,
  });
});

test('merging a book into a document keeps combined preserved text without line boxes', () => {
  const pages = [
    editedPage('left', 'target', 0, '왼쪽 교정본', [{ text: '왼쪽 교정본', box: topBox }]),
    editedPage('right', 'target', 1, '오른쪽 교정본', [{ text: '오른쪽 교정본', box: bottomBox }]),
  ];
  const [merged] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 100, height: 120 }],
    makeId: () => 'merged-id',
    savedAt: 55,
  });
  assert.deepEqual(merged.preservedOcr, {
    text: '왼쪽 페이지 교정본\n왼쪽 교정본\n\n오른쪽 페이지 교정본\n오른쪽 교정본',
    reason: 'edit',
    savedAt: 55,
  });
  assert.equal('lines' in merged.preservedOcr, false);
});

test('restoring a preserved text after the image changed keeps the text and warns about missing line positions', () => {
  const preserved = preservedOcrWithoutLines({
    text: '첫째 줄\n둘째 줄',
    reason: 'recognize',
    savedAt: 10,
    lines: boxedLines('첫째 줄', '둘째 줄'),
  });
  const restored = alignEditedLines(preserved.lines, preserved.text);
  assert.equal(restored.placement, 'none');
  assert.equal(restored.positioned, false);
  assert.deepEqual(restored.lines, [{ text: '첫째 줄' }, { text: '둘째 줄' }]);
  assert.equal(
    savedTextStatus(restored.placement, preserved.text, '보존된 교정 텍스트를 복구했어요.'),
    '보존된 교정 텍스트를 복구했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('restoring a preserved text when the image did not change keeps the valid line boxes', () => {
  const edited = alignEditedLines(
    boxedLines('첫째 줄', '둘째 줄 원문'),
    '첫째 줄\n둘째 줄 교정',
  );
  assert.equal(edited.placement, 'full');
  const preserved = preservedEditedOcr(
    { text: '첫째 줄\n둘째 줄 교정', lines: edited.lines, edited: true },
    'recognize',
    10,
  );
  assert.deepEqual(preserved.lines, edited.lines);
  const restored = alignEditedLines(preserved.lines, preserved.text);
  assert.equal(restored.placement, 'full');
  assert.equal(restored.positioned, true);
  assert.equal(restored.lines[0].box, topBox);
  assert.equal(restored.lines[1].box, bottomBox);
  assert.equal(
    savedTextStatus(restored.placement, preserved.text, '보존된 교정 텍스트를 복구했어요.'),
    '보존된 교정 텍스트를 복구했어요.',
  );
});

test('resolvePreservedLines drops lines when spatial fingerprint mismatches and keeps when matching', () => {
  const lines = boxedLines('첫째 줄', '둘째 줄');
  const preserved = preservedEditedOcr(
    { text: '첫째 줄\n둘째 줄', lines, edited: true },
    'recognize',
    10,
    pageSpatialFingerprint({ width: 100, height: 1000 }),
  );
  assert.equal(resolvePreservedLines(preserved, { width: 100, height: 1000 }), lines);
  assert.equal(resolvePreservedLines(preserved, { width: 80, height: 900 }), undefined);
});

test('resolvePreservedLines drops out-of-bounds legacy lines and keeps valid legacy lines', () => {
  const lines = boxedLines('첫째 줄', '둘째 줄');
  const legacyPreserved = {
    text: '첫째 줄\n둘째 줄',
    reason: 'recognize',
    savedAt: 10,
    lines,
  };
  assert.equal(resolvePreservedLines(legacyPreserved, { width: 100, height: 1000 }), lines);
  assert.equal(resolvePreservedLines(legacyPreserved, { width: 100, height: 500 }), undefined);
});
