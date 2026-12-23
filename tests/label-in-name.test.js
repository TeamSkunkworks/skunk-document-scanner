import assert from 'node:assert/strict';
import test from 'node:test';
import { editorMarkup } from '../src/editor/markup.js';
import { contextualLabel } from '../src/ui.js';
import { frame, searchHitsMarkup } from '../src/views.js';

test('contextualLabel prefixes contextual descriptions with visible labels', () => {
  assert.equal(contextualLabel('위', '선택한 모서리 이동'), '위, 선택한 모서리 이동');
  assert.equal(contextualLabel('스컹크 스캔', '보관함', ' '), '스컹크 스캔 보관함');
  assert.equal(contextualLabel('외 2페이지', '  '), '외 2페이지');
  assert.equal(contextualLabel('', '보관함'), '보관함');
});

test('brand button hides decorative subtitle and starts accessible name with visible label', () => {
  const html = frame('', true);
  assert.match(
    html,
    /<button type="button" class="brand" data-action="home" aria-label="스컹크 스캔 보관함">\s*<img src="\.\/scan\.svg" width="42" height="42" alt=""><span><strong>스컹크 스캔<\/strong><small aria-hidden="true">SKUNK SCAN<\/small><\/span><\/button>/,
  );
});

test('editor nudge buttons start accessible names with exact visible direction words', () => {
  const html = editorMarkup({
    book: false,
    settings: { mode: 'document', filter: 'auto', split: 0.5, straighten: false },
    side: 0,
  });
  for (const [className, direction] of [
    ['nudge-up', '위'],
    ['nudge-left', '왼쪽'],
    ['nudge-right', '오른쪽'],
    ['nudge-down', '아래'],
  ]) {
    const pattern = new RegExp(
      `<button type="button" class="button quiet ${className}" data-nudge="[^"]+" aria-label="${direction}, 선택한 모서리 이동">${direction}<\\/button>`,
    );
    assert.match(html, pattern);
  }
});

test('searchHitsMarkup aligns toggle aria-label with visible text in collapsed and expanded states', () => {
  const doc = {
    id: 'doc-42',
    title: '계약서 <원본>',
    matches: Array.from({ length: 7 }, (_, index) => ({
      pageId: `p-${index + 1}`,
      pageNumber: index + 1,
      excerpt: `조항 ${index + 1}`,
    })),
  };

  const collapsed = searchHitsMarkup(doc);
  assert.match(
    collapsed,
    /aria-expanded="false" aria-label="외 2페이지, 계약서 &lt;원본&gt; 검색 결과 더 보기">외 2페이지<\/button>/,
  );

  const expanded = searchHitsMarkup(doc, new Set(['doc-42']));
  assert.match(
    expanded,
    /aria-expanded="true" aria-label="접기 \(2페이지\), 계약서 &lt;원본&gt; 검색 결과">접기 \(2페이지\)<\/button>/,
  );
});
