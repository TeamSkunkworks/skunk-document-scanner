import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pruneSelectedPages,
  selectedPagesInOrder,
  selectionOrderList,
  selectionOrderMap,
} from '../src/main/library-selection.js';
import { documentView, libraryResults, libraryView } from '../src/views.js';

const sampleDocs = [
  { id: 'doc-1', title: '계약서 1부', updatedAt: 3, pageCount: 3, ocrTexts: ['갑'], ocrPages: [{ id: 'p1', number: 1, text: '갑' }] },
  { id: 'doc-2', title: '계약서 별첨', updatedAt: 2, pageCount: 2, ocrTexts: [], ocrPages: [] },
  { id: 'doc-3', title: '영수증', updatedAt: 1, pageCount: 1, ocrTexts: [], ocrPages: [] },
];

test('selectionOrderList and selectionOrderMap preserve selection insertion order filtered to available ids', () => {
  const selected = new Set(['doc-2', 'missing', 'doc-1']);
  assert.deepEqual(selectionOrderList(selected, ['doc-1', 'doc-2', 'doc-3']), ['doc-2', 'doc-1']);
  const orderMap = selectionOrderMap(selected, ['doc-1', 'doc-2', 'doc-3']);
  assert.equal(orderMap.get('doc-2'), 1);
  assert.equal(orderMap.get('doc-1'), 2);
  assert.equal(orderMap.has('missing'), false);
});

test('pruneSelectedPages and selectedPagesInOrder filter stale page ids and keep document page order', () => {
  const pages = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  const selected = new Set(['p3', 'stale', 'p1']);
  pruneSelectedPages(selected, pages);
  assert.deepEqual([...selected], ['p3', 'p1']);
  assert.deepEqual(selectedPagesInOrder(selected, pages).map((page) => page.id), ['p1', 'p3']);
});

test('libraryView enables merge-selected only when two or more documents are selected', () => {
  const oneSelected = libraryView('', 'newest', undefined, '', true, { mode: true, selectedCount: 1 });
  assert.match(oneSelected, /data-action="merge-selected" disabled>.*문서 합치기<\/button>/);
  const twoSelected = libraryView('', 'newest', undefined, '', true, { mode: true, selectedCount: 2 });
  assert.match(twoSelected, /data-action="merge-selected">.*문서 합치기<\/button>/);
  assert.doesNotMatch(twoSelected, />undefined<\/svg>/);
});

test('libraryResults renders numeric merge order badges according to selection order', () => {
  const selectedIds = new Set(['doc-2', 'doc-1']);
  const markup = libraryResults(sampleDocs, '', () => 'blob:cover', new Set(), {
    mode: true,
    selectedIds,
    orderMap: selectionOrderMap(selectedIds, sampleDocs.map((doc) => doc.id)),
  });
  assert.match(markup, /data-select-doc="doc-2"[^>]* checked><span>선택<\/span><span class="selection-order-badge" data-selection-order aria-hidden="true">1<\/span><span class="sr-only" data-selection-order-sr>합치기 순서 1번<\/span>/);
  assert.match(markup, /data-select-doc="doc-1"[^>]* checked><span>선택<\/span><span class="selection-order-badge" data-selection-order aria-hidden="true">2<\/span><span class="sr-only" data-selection-order-sr>합치기 순서 2번<\/span>/);
  assert.match(markup, /data-select-doc="doc-3"[^>]*><span>선택<\/span><span class="selection-order-badge" data-selection-order aria-hidden="true" hidden><\/span><span class="sr-only" data-selection-order-sr><\/span>/);

  const fallbackMarkup = libraryResults(sampleDocs, '', () => 'blob:cover', new Set(), {
    mode: true,
    selectedIds: new Set(['deleted-doc', 'doc-2', 'doc-1']),
  });
  assert.match(fallbackMarkup, /data-select-doc="doc-2"[^>]* checked><span>선택<\/span><span class="selection-order-badge" data-selection-order aria-hidden="true">1<\/span><span class="sr-only" data-selection-order-sr>합치기 순서 1번<\/span>/);
  assert.match(fallbackMarkup, /data-select-doc="doc-1"[^>]* checked><span>선택<\/span><span class="selection-order-badge" data-selection-order aria-hidden="true">2<\/span><span class="sr-only" data-selection-order-sr>합치기 순서 2번<\/span>/);
});

test('documentView renders page selection toggle, contextual bar, and row checkboxes only when enabled', () => {
  const doc = {
    id: 'doc-1',
    title: '영수증 모음',
    updatedAt: 100,
    pages: [
      { id: 'p1', width: 100, height: 100, image: null, ocr: null },
      { id: 'p2', width: 100, height: 100, image: null, ocr: { text: '인식됨' } },
    ],
  };
  const idle = documentView(doc, doc.pages[0], () => 'blob:page');
  assert.match(idle, /data-action="toggle-page-selection" aria-pressed="false">페이지 선택<\/button>/);
  assert.match(idle, /data-page-selection-bar[^>]* hidden>/);
  assert.doesNotMatch(idle, /data-select-page/);

  const active = documentView(doc, doc.pages[0], () => 'blob:page', {
    mode: true,
    selectedIds: new Set(['p2']),
    hasOtherDocuments: true,
  });
  assert.match(active, /data-action="toggle-page-selection" aria-pressed="true">페이지 선택<\/button>/);
  assert.doesNotMatch(active, /data-page-selection-bar[^>]* hidden>/);
  assert.match(active, /data-page-selection-count>1장 선택됨<\/p>/);
  assert.match(active, /data-action="move-pages">.*다른 문서로 이동<\/button>/);
  assert.match(active, /data-action="split-pages">.*새 문서로 분리<\/button>/);
  assert.match(active, /data-select-page="p1" aria-label="1페이지 선택">/);
  assert.match(active, /data-select-page="p2" aria-label="2페이지 선택" checked>/);

  const singleDoc = documentView(doc, doc.pages[0], () => 'blob:page', {
    mode: true,
    selectedIds: new Set(['p2']),
    hasOtherDocuments: false,
  });
  assert.match(singleDoc, /data-action="move-pages" disabled>/);
  assert.match(singleDoc, /data-action="split-pages">/);
});
