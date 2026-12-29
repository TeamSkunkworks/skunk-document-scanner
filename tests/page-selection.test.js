import assert from 'node:assert/strict';
import test from 'node:test';
import {
  batchDeleteResultMessage,
  batchRotateResultMessage,
  buildBatchDeletePlan,
  collectBatchRotatePlan,
  nextRotatedTurns,
  pruneSelectedPages,
  togglePageSelection,
} from '../src/main/page-selection.js';
import { documentView } from '../src/views.js';

const samplePages = [
  { id: 'p1', sourceId: 's1', side: 0, width: 800, height: 1000, image: 'img1', ocr: { text: '첫째' } },
  { id: 'p2', sourceId: 's2', side: 0, width: 800, height: 1000, image: 'img2', ocr: null },
  { id: 'p3', sourceId: 's2', side: 1, width: 800, height: 1000, image: 'img3', ocr: null },
  { id: 'p4', sourceId: 's3', side: 0, width: 800, height: 1000, image: 'img4', ocr: { text: '넷째' } },
];

const sampleDoc = {
  id: 'doc-1',
  title: '강의 노트',
  updatedAt: 1776470400000,
  pages: samplePages,
};

test('pruneSelectedPages removes stale page ids', () => {
  const selected = new Set(['p1', 'missing', 'p3']);
  pruneSelectedPages(selected, samplePages);
  assert.deepEqual([...selected], ['p1', 'p3']);
});

test('togglePageSelection supports single toggles and shift-click range selection', () => {
  const selected = new Set();
  let state = togglePageSelection(samplePages, selected, null, 'p2', false);
  assert.equal(state.anchorId, 'p2');
  assert.deepEqual([...selected], ['p2']);

  state = togglePageSelection(samplePages, selected, state.anchorId, 'p4', true);
  assert.equal(state.anchorId, 'p2');
  assert.deepEqual([...selected].sort(), ['p2', 'p3', 'p4']);

  state = togglePageSelection(samplePages, selected, state.anchorId, 'p2', false);
  assert.equal(state.anchorId, 'p2');
  assert.deepEqual([...selected].sort(), ['p3', 'p4']);

  state = togglePageSelection(samplePages, selected, state.anchorId, 'p4', true);
  assert.deepEqual([...selected], []);
});

test('buildBatchDeletePlan retains shared book-spread source when sibling remains', () => {
  const plan = buildBatchDeletePlan(sampleDoc, new Set(['p1', 'p2']), 'p1');
  assert.equal(plan.removedCount, 2);
  assert.deepEqual(plan.nextDoc.pages.map((page) => page.id), ['p3', 'p4']);
  assert.deepEqual(plan.removedSources, ['s1']);
  assert.equal(plan.nextPageId, 'p3');

  const bothSides = buildBatchDeletePlan(sampleDoc, new Set(['p2', 'p3']), 'p1');
  assert.deepEqual(bothSides.removedSources, ['s2']);
  assert.equal(bothSides.nextPageId, 'p1');

  const allDeleted = buildBatchDeletePlan(sampleDoc, new Set(['p1', 'p2', 'p3', 'p4']), 'p4');
  assert.equal(allDeleted.removedCount, 4);
  assert.deepEqual(allDeleted.removedSources, ['s1', 's2', 's3']);
  assert.equal(allDeleted.nextPageId, undefined);

  const missingCurrentMiddle = buildBatchDeletePlan(sampleDoc, new Set(['p2', 'p3']), 'missing-page');
  assert.equal(missingCurrentMiddle.nextPageId, 'p4');

  const missingCurrentTail = buildBatchDeletePlan(sampleDoc, new Set(['p4']), 'missing-page');
  assert.equal(missingCurrentTail.nextPageId, 'p3');
});

test('collectBatchRotatePlan deduplicates book-spread sources and counts unselected siblings', () => {
  const oneSide = collectBatchRotatePlan(sampleDoc, new Set(['p1', 'p2']));
  assert.deepEqual(oneSide.sourceIds, ['s1', 's2']);
  assert.deepEqual([...oneSide.affectedPageIds], ['p1', 'p2', 'p3']);
  assert.equal(oneSide.unselectedSiblingCount, 1);

  const bothSides = collectBatchRotatePlan(sampleDoc, new Set(['p2', 'p3']));
  assert.deepEqual(bothSides.sourceIds, ['s2']);
  assert.deepEqual([...bothSides.affectedPageIds], ['p2', 'p3']);
  assert.equal(bothSides.unselectedSiblingCount, 0);
});

test('nextRotatedTurns wraps turns modulo 4 and messages summarize batch actions', () => {
  assert.equal(nextRotatedTurns(0, 1), 1);
  assert.equal(nextRotatedTurns(3, 1), 0);
  assert.equal(nextRotatedTurns(0, -1), 3);
  assert.equal(nextRotatedTurns(undefined, -1), 3);
  assert.equal(batchDeleteResultMessage(0), '삭제한 페이지가 없어요.');
  assert.equal(batchDeleteResultMessage(1), '페이지를 삭제했어요.');
  assert.equal(batchDeleteResultMessage(3), '3장을 삭제했어요.');
  assert.equal(
    batchRotateResultMessage({ rotatedCount: 2, delta: -1, unselectedSiblingCount: 1, preservedCount: 1 }),
    '2장을 왼쪽으로 회전했어요. 같은 양면 스캔의 1장도 함께 회전했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.',
  );
  assert.equal(
    batchRotateResultMessage({ rotatedCount: 3, delta: 1 }),
    '3장을 오른쪽으로 회전했어요.',
  );
});

test('documentView renders selection toggle, checkboxes, selection strip, and batch bar', () => {
  const idle = documentView(sampleDoc, samplePages[0], () => 'blob:page');
  assert.doesNotMatch(idle, />undefined<\/svg>/);
  assert.match(idle, /data-action="toggle-page-selection" aria-pressed="false">선택<\/button>/);
  assert.doesNotMatch(idle, /data-page-selection-strip/);
  assert.doesNotMatch(idle, /data-page-batch-bar/);
  assert.match(idle, /data-action="scan"[^>]*>.*페이지 촬영<\/button>/);

  const emptyDoc = { ...sampleDoc, pages: [] };
  const emptyMarkup = documentView(emptyDoc, undefined, () => 'blob:page');
  assert.doesNotMatch(emptyMarkup, /data-action="toggle-page-selection"/);

  const activeZero = documentView(sampleDoc, samplePages[0], () => 'blob:page', {
    mode: true,
    selectedIds: new Set(),
  });
  assert.doesNotMatch(activeZero, />undefined<\/svg>/);
  assert.match(activeZero, /data-action="toggle-page-selection" aria-pressed="true">완료<\/button>/);
  assert.match(activeZero, /data-page-selection-count>0장 선택됨<\/span>/);
  assert.match(activeZero, /data-action="batch-rotate-left" disabled>/);
  assert.match(activeZero, /data-action="batch-rotate-right" disabled>/);
  assert.match(activeZero, /data-action="batch-delete-pages" disabled>.*<span>선택 삭제<\/span><\/button>/);
  assert.doesNotMatch(activeZero, /페이지 촬영/);

  const activeTwo = documentView(sampleDoc, samplePages[0], () => 'blob:page', {
    mode: true,
    selectedIds: new Set(['p2', 'p4']),
  });
  assert.match(activeTwo, /data-page-selection-count>2장 선택됨<\/span>/);
  assert.match(activeTwo, /role="checkbox" aria-checked="true" data-action="page" data-id="p2"/);
  assert.match(activeTwo, /role="checkbox" aria-checked="false" aria-current="true" data-action="page" data-id="p1"/);
  assert.match(activeTwo, /data-action="batch-delete-pages">.*<span>선택 삭제 \(2\)<\/span><\/button>/);
});
