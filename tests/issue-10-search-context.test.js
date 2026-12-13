import assert from 'node:assert/strict';
import test from 'node:test';
import { SEARCH_EXCERPT_LIMIT, collectOcrPages, normalized, openLibrary, searchExcerpts } from '../src/store.js';
import { libraryResults } from '../src/views.js';

function page(id, text) {
  return { id, ocr: text == null ? null : { text } };
}

test('ocr page numbers follow document order, not ocr-only order', () => {
  const pages = [page('p1', ''), page('p2', '둘째에서 찾음')];
  const collected = collectOcrPages(pages);
  assert.deepEqual(collected.ocrPages, [{ id: 'p2', number: 2, text: '둘째에서 찾음' }]);
  const hits = searchExcerpts({ title: '다른 제목', ocrPages: collected.ocrPages }, '찾음');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].pageNumber, 2);
  assert.equal(hits[0].pageId, 'p2');
  assert.match(libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: 2,
    cover: null,
    ocrTexts: ['둘째에서 찾음'],
    matches: hits,
  }], '찾음', () => ''), /2페이지/);
  assert.doesNotMatch(libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: 2,
    cover: null,
    ocrTexts: ['둘째에서 찾음'],
    matches: hits,
  }], '찾음', () => ''), /1페이지/);
});

test('normalized is the shared search normalization for missing and wide text', () => {
  assert.equal(normalized(null), '');
  assert.equal(normalized(undefined), '');
  assert.equal(normalized('ＡＢＣ'), 'abc');
});

test('reordering and deleting pages changes collectOcrPages', () => {
  const first = collectOcrPages([page('a', '가'), page('b', '나')]);
  assert.deepEqual(first.ocrPages.map((item) => item.number), [1, 2]);
  const reordered = collectOcrPages([page('b', '나'), page('a', '가')]);
  assert.deepEqual(reordered.ocrPages.map((item) => [item.id, item.number]), [['b', 1], ['a', 2]]);
  const deleted = collectOcrPages([page('b', '나')]);
  assert.deepEqual(deleted.ocrPages.map((item) => item.id), ['b']);
  assert.equal(deleted.ocrTexts.includes('가'), false);
});

test('korean query excerpts the original string', () => {
  const hits = searchExcerpts({
    ocrPages: [{ id: 'k', number: 1, text: '앞 한글 뒤' }],
  }, '한글');
  assert.equal(hits.length, 1);
  assert.match(hits[0].excerpt, /한글/);
  assert.equal(hits[0].excerpt.includes('한글'.normalize('NFKC') === '한글' ? '한글' : '___'), true);
  assert.equal(hits[0].excerpt, '앞 한글 뒤');
});

test('html-like ocr is escaped in library results', () => {
  const excerpt = '<img onerror=alert(1)>';
  const html = libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: 1,
    cover: null,
    ocrTexts: [excerpt],
    matches: [{ pageId: 'p', pageNumber: 3, excerpt }],
  }], 'img', () => '');
  assert.match(html, /&lt;img/);
  assert.equal(html.includes('<img'), false);
  assert.match(html, /3페이지/);
});

test('empty query and title-only matches invent no page excerpt', () => {
  const summary = {
    title: '한글 제목',
    ocrPages: [{ id: 'p', number: 1, text: '본문' }],
    ocrTexts: ['본문'],
  };
  assert.deepEqual(searchExcerpts(summary, ''), []);
  assert.deepEqual(searchExcerpts(summary, '   '), []);
  assert.deepEqual(searchExcerpts(summary, '제목'), []);
  const html = libraryResults([{
    id: 'doc',
    title: '한글 제목',
    updatedAt: 1,
    pageCount: 1,
    cover: null,
    ocrTexts: ['본문'],
  }], '제목', () => '');
  assert.equal(html.includes('search-hits'), false);
  assert.match(html, /document-card-open/);
});

test('legacy summaries without ocrPages yield no guessed page', () => {
  assert.deepEqual(searchExcerpts({ ocrTexts: ['앞 한글 뒤'], title: '문서' }, '한글'), []);
});

test('match near the end of a long page maps to the original context', () => {
  const text = `${'가'.repeat(5000)} 끝검색어 문장 ${'나'.repeat(5000)}`;
  const hits = searchExcerpts({ ocrPages: [{ id: 'long', number: 1, text }] }, '끝검색어');
  assert.equal(hits.length, 1);
  const at = text.indexOf('끝검색어');
  assert.equal(hits[0].excerpt, `…${text.slice(at - 36, at + '끝검색어'.length + 36)}…`);
});

test('cross-line phrase excerpts keep original whitespace and page metadata', () => {
  const before = `ﬀ 앞 문맥 ${' \t'.repeat(1000)}`;
  const phrase = '가나다\r\n \t라마바';
  const after = ` ${'뒤'.repeat(40)}`;
  const text = `${before}${phrase}${after}`;
  const summary = collectOcrPages([page('blank', null), page('phrase', text)]);
  const expected = [{ pageId: 'phrase', pageNumber: 2, excerpt: `…${before.slice(-36)}${phrase}${after.slice(0, 36)}…` }];
  assert.deepEqual(summary.ocrTexts, [text]);
  assert.deepEqual(searchExcerpts(summary, '가나다 라마바'), expected);
  assert.deepEqual(searchExcerpts(summary, '가나다  \t 라마바'), expected);
});

test('matches after compatibility expansions map back to original text', () => {
  const ligature = searchExcerpts({ ocrPages: [{ id: 'l', number: 1, text: 'ﬀ 앞뒤 검색어' }] }, '검색어');
  assert.equal(ligature[0].excerpt, 'ﬀ 앞뒤 검색어');
  const ligatureOnly = searchExcerpts({ ocrPages: [{ id: 'l', number: 1, text: 'ﬀ' }] }, 'ff');
  assert.equal(ligatureOnly[0].excerpt, 'ﬀ');
  const fullwidth = searchExcerpts({ ocrPages: [{ id: 'f', number: 1, text: 'ＡＢＣ 검색어' }] }, '검색어');
  assert.equal(fullwidth[0].excerpt, 'ＡＢＣ 검색어');
  const decomposed = searchExcerpts({ ocrPages: [{ id: 'd', number: 1, text: '각 검색어' }] }, '검색어');
  assert.equal(decomposed[0].excerpt, '각 검색어');
});

test('search excerpts are capped per document and report omitted pages', () => {
  const ocrPages = Array.from({ length: SEARCH_EXCERPT_LIMIT + 2 }, (_, index) => ({
    id: `p${index + 1}`,
    number: index + 1,
    text: `공통 검색어 ${index + 1}`,
  }));
  const hits = searchExcerpts({ ocrPages }, '검색어');
  assert.equal(hits.length, SEARCH_EXCERPT_LIMIT);
  assert.equal(hits.omittedCount, 2);
  assert.deepEqual(hits.map((hit) => hit.pageNumber), ocrPages.slice(0, SEARCH_EXCERPT_LIMIT).map((page) => page.number));
  const html = libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: ocrPages.length,
    cover: null,
    ocrTexts: ocrPages.map((page) => page.text),
    matches: hits,
  }], '검색어', () => '');
  assert.match(html, /외 2페이지/);
  assert.match(html, />1페이지 · 공통 검색어 1<\/button>/);
  assert.doesNotMatch(html, /aria-label="1페이지 열기"/);
  assert.equal((html.match(/data-page=/g) ?? []).length, SEARCH_EXCERPT_LIMIT);
});

test('library results cap matches even when given more than the limit', () => {
  const matches = Array.from({ length: SEARCH_EXCERPT_LIMIT + 3 }, (_, index) => ({
    pageId: `p${index + 1}`,
    pageNumber: index + 1,
    excerpt: `검색어 ${index + 1}`,
  }));
  const html = libraryResults([{
    id: 'doc',
    title: '문서',
    updatedAt: 1,
    pageCount: matches.length,
    cover: null,
    ocrTexts: ['검색어'],
    matches,
  }], '검색어', () => '');
  assert.equal((html.match(/data-page=/g) ?? []).length, SEARCH_EXCERPT_LIMIT);
  assert.match(html, /외 3페이지/);
});

function createIndexedDbMock() {
  const stores = new Map([
    ['documents', new Map()],
    ['summaries', new Map()],
    ['sources', new Map()],
  ]);

  function asyncRequest(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.();
      } catch (error) {
        req.error = error;
        req.onerror?.();
      }
    });
    return req;
  }

  const db = {
    version: 3,
    onversionchange: null,
    close() {},
    transaction(storeNames, mode = 'readonly') {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const snapshot = mode === 'readwrite'
        ? new Map(names.map((name) => [name, new Map(stores.get(name))]))
        : null;
      let aborted = false;
      let pending = 0;
      let finalized = false;
      const tx = {
        error: null,
        oncomplete: null,
        onabort: null,
        abort() {
          if (aborted || finalized) return;
          aborted = true;
          if (snapshot) {
            for (const [name, copy] of snapshot) stores.set(name, copy);
          }
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          const map = stores.get(name);
          const schedule = (fn) => {
            pending += 1;
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
              if (aborted) return;
              try {
                req.result = fn();
                req.onsuccess?.();
              } catch (error) {
                req.error = error;
                req.onerror?.();
                tx.abort();
                return;
              }
              pending -= 1;
              if (pending === 0 && !aborted && !finalized) {
                finalized = true;
                tx.oncomplete?.();
              }
            });
            return req;
          };
          return {
            get: (key) => schedule(() => map.get(key)),
            getAll: () => schedule(() => Array.from(map.values())),
            put: (value) => schedule(() => {
              map.set(value.id, structuredClone(value));
              return value.id;
            }),
            delete: (key) => schedule(() => map.delete(key)),
          };
        },
      };
      return tx;
    },
  };

  const fakeIndexedDb = {
    open() {
      const req = asyncRequest(() => db);
      req.onupgradeneeded = null;
      req.onblocked = null;
      return req;
    },
  };

  return { fakeIndexedDb, stores };
}

function storePage(id, text = null) {
  return {
    id,
    sourceId: `${id}-source`,
    side: 0,
    width: 800,
    height: 1000,
    image: { tag: id },
    ocr: text == null ? null : { text, lines: [] },
  };
}

test('appendPages continues ocr page numbers by total page count across appends', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  const library = await openLibrary();
  const { doc: saved, summary } = await library.save({
    id: 'append-doc',
    title: '추가 문서',
    createdAt: 1,
    updatedAt: 1,
    pages: [storePage('p1'), storePage('p2', '기존 검색어'), storePage('p3')],
  });
  assert.deepEqual(summary.ocrPages, [{ id: 'p2', number: 2, text: '기존 검색어' }]);

  const first = await library.appendPages(saved, [storePage('p4'), storePage('p5', '추가 검색어')]);
  assert.deepEqual(first.summary.ocrPages, [
    { id: 'p2', number: 2, text: '기존 검색어' },
    { id: 'p5', number: 5, text: '추가 검색어' },
  ]);
  assert.equal(first.summary.pageCount, 5);

  const second = await library.appendPages(first.doc, [storePage('p6', '두 번째 추가')]);
  assert.deepEqual(second.summary.ocrPages.map((page) => [page.id, page.number]), [['p2', 2], ['p5', 5], ['p6', 6]]);
  assert.equal(second.summary.pageCount, 6);
  assert.deepEqual(second.summary.ocrTexts, ['기존 검색어', '추가 검색어', '두 번째 추가']);
});

test('appendPages keeps legacy summaries without ocrPages and never guesses numbers', async (t) => {
  const previousIndexedDb = globalThis.indexedDB;
  const { fakeIndexedDb, stores } = createIndexedDbMock();
  globalThis.indexedDB = fakeIndexedDb;
  t.after(() => {
    globalThis.indexedDB = previousIndexedDb;
  });

  stores.get('documents').set('legacy-doc', {
    id: 'legacy-doc',
    title: '레거시 문서',
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    pages: [storePage('p1'), storePage('p2', '기존 검색어')],
  });
  stores.get('summaries').set('legacy-doc', {
    id: 'legacy-doc',
    title: '레거시 문서',
    updatedAt: 1,
    pageCount: 2,
    cover: null,
    ocrTexts: ['기존 검색어'],
    revision: 1,
  });

  const library = await openLibrary();
  const loaded = await library.get('legacy-doc');
  assert.deepEqual(loaded.pages.map((page) => page.id), ['p1', 'p2']);

  const first = await library.appendPages(loaded, [storePage('p3', '추가 검색어')]);
  assert.equal(first.summary.ocrPages, undefined);
  assert.equal('ocrPages' in first.summary, false);
  assert.deepEqual(first.summary.ocrTexts, ['기존 검색어', '추가 검색어']);
  assert.equal(first.summary.pageCount, 3);

  const second = await library.appendPages(first.doc, [storePage('p4', '두 번째 추가')]);
  assert.equal('ocrPages' in second.summary, false);
  assert.deepEqual(second.summary.ocrTexts, ['기존 검색어', '추가 검색어', '두 번째 추가']);
  assert.deepEqual(searchExcerpts(second.summary, '검색어'), []);
});
