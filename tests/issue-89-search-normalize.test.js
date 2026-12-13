import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';
import { collectOcrPages, normalized, ocrMatches } from '../src/store.js';

function matchesViaOcrTexts(summary, needle) {
  return (summary.ocrTexts ?? []).some((text) => normalized(text).includes(needle));
}

function page(id, text) {
  return { id, ocr: text == null ? null : { text } };
}

test('modern summaries match through ocrPages even when ocrTexts misses the needle', () => {
  const summary = {
    ocrPages: [{ id: 'p1', number: 1, text: '앞 검색어 뒤' }],
    ocrTexts: ['다른 본문'],
  };
  assert.equal(ocrMatches(summary, normalized('검색어')), true);
  assert.equal(ocrMatches({ ocrPages: summary.ocrPages }, normalized('검색어')), true);
});

test('modern summaries do not match through ocrTexts when ocrPages misses the needle', () => {
  const summary = {
    ocrPages: [{ id: 'p1', number: 1, text: '다른 본문' }],
    ocrTexts: ['앞 검색어 뒤'],
  };
  assert.equal(ocrMatches(summary, normalized('검색어')), false);
  assert.equal(matchesViaOcrTexts(summary, normalized('검색어')), true);
});

test('legacy summaries without ocrPages match through ocrTexts', () => {
  const summary = { ocrTexts: ['앞 검색어 뒤', '다른 페이지'] };
  assert.equal(ocrMatches(summary, normalized('검색어')), true);
  assert.equal(ocrMatches(summary, normalized('없는말')), false);
  assert.equal(ocrMatches({ ocrTexts: [] }, normalized('검색어')), false);
});

test('empty ocrPages falls back to ocrTexts', () => {
  const summary = { ocrPages: [], ocrTexts: ['앞 검색어 뒤'] };
  assert.equal(ocrMatches(summary, normalized('검색어')), true);
  assert.equal(ocrMatches(summary, normalized('없는말')), false);
});

test('empty and blank needles never match', () => {
  const summary = {
    ocrPages: [{ id: 'p1', number: 1, text: '검색어 본문' }],
    ocrTexts: ['검색어 본문'],
  };
  assert.equal(ocrMatches(summary, ''), false);
  assert.equal(ocrMatches(summary, '   '), false);
  assert.equal(ocrMatches(summary, normalized('   '.trim())), false);
  assert.equal(ocrMatches({ ocrTexts: ['검색어 본문'] }, ''), false);
});

test('matching follows normalized fullwidth case and ligature folding', () => {
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1, text: 'ＡＢＣ 검색어' }] }, normalized('abc')), true);
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1, text: 'abc 검색어' }] }, normalized('ＡＢＣ')), true);
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1, text: 'ABC 검색어' }] }, normalized('abc')), true);
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1, text: 'ﬀ 본문' }] }, normalized('ff')), true);
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1, text: 'ff 본문' }] }, normalized('ﬀ')), true);
  assert.equal(ocrMatches({ ocrTexts: ['ＡＢＣ 본문'] }, normalized('abc')), true);
  assert.equal(ocrMatches({ ocrTexts: ['ﬀ 본문'] }, normalized('ff')), true);
});

test('OCR matches folded whitespace in modern and legacy summaries within a page', () => {
  const { ocrPages, ocrTexts } = collectOcrPages([
    page('p1', '가나다\r\n \t라마바'),
    page('p2', '둘째 페이지'),
  ]);
  for (const summary of [{ ocrPages }, { ocrTexts }, { ocrPages: [], ocrTexts }]) {
    assert.equal(ocrMatches(summary, normalized('가나다 라마바')), true);
    assert.equal(ocrMatches(summary, normalized('가나다  \t 라마바')), true);
    assert.equal(ocrMatches(summary, normalized('가나다라마바')), false);
    assert.equal(ocrMatches(summary, normalized('라마바 둘째')), false);
  }
});

test('missing fields and malformed pages never match or throw', () => {
  assert.equal(ocrMatches({}, normalized('검색어')), false);
  assert.equal(ocrMatches(null, normalized('검색어')), false);
  assert.equal(ocrMatches(undefined, normalized('검색어')), false);
  assert.equal(ocrMatches({ title: '검색어 제목' }, normalized('검색어')), false);
  assert.equal(ocrMatches({ ocrPages: [{ id: 'p1', number: 1 }, null, undefined] }, normalized('검색어')), false);
  assert.equal(ocrMatches({ ocrPages: [null, { id: 'p2', number: 2, text: '검색어 본문' }] }, normalized('검색어')), true);
  assert.equal(ocrMatches({ ocrTexts: [null, undefined, '검색어 본문'] }, normalized('검색어')), true);
});

test('matchesViaOcrTexts equivalence holds for mirrored summaries across queries', () => {
  const collected = collectOcrPages([
    page('p1', '앞 한글 검색어 ABC'),
    page('p2', null),
    page('p3', 'ＡＢＣ ﬀ 본문'),
  ]);
  const summaries = [
    { ocrPages: collected.ocrPages, ocrTexts: collected.ocrTexts },
    {
      ocrPages: [
        { id: 'a1', number: 1, text: '레거시 검색어 본문' },
        { id: 'a2', number: 2, text: '둘째 페이지 ff' },
      ],
      ocrTexts: ['레거시 검색어 본문', '둘째 페이지 ff'],
    },
    { ocrPages: [], ocrTexts: [] },
    { ocrTexts: ['옛 문서 검색어'] },
    { ocrPages: [{ id: 'b1', number: 1, text: '한글만 있는 본문' }], ocrTexts: ['한글만 있는 본문'] },
  ];
  const queries = ['검색어', '한글', 'abc', 'ＡＢＣ', 'ABC', 'ff', 'ﬀ', '레거시', '옛 문서', '없는말'];
  summaries.forEach((summary, summaryIndex) => {
    for (const query of queries) {
      const needle = normalized(query.trim());
      assert.equal(
        ocrMatches(summary, needle),
        matchesViaOcrTexts(summary, needle),
        `summary ${summaryIndex} query ${query}`,
      );
    }
  });
});

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-search-normalize-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.httpServer.close(resolve);
      server.httpServer.closeAllConnections();
    });
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || undefined, headless: true });
  return { browser, origin };
}

async function seedTitleSearchLibrary(page) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 10;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const makePage = (id, text) => ({
      id,
      sourceId: `${id}-source`,
      side: 0,
      width: 8,
      height: 10,
      image: blob,
      ocr: text == null ? null : { text, lines: [] },
    });
    const modernText = '현대 본문 공통\n   내용';
    const legacyText = '레거시 본문 공통\n내용';
    const emptyText = '빈배열 본문 공통\t내용';
    const docs = [
      {
        id: 'modern-doc',
        title: '현대 제목 문서',
        createdAt: 1,
        updatedAt: 3,
        revision: 1,
        pages: [makePage('modern-1', null), makePage('modern-2', modernText)],
      },
      {
        id: 'legacy-doc',
        title: '레거시 제목 문서',
        createdAt: 1,
        updatedAt: 2,
        revision: 1,
        pages: [makePage('legacy-1', null), makePage('legacy-2', legacyText), makePage('legacy-3', null)],
      },
      {
        id: 'empty-doc',
        title: '빈 배열 문서',
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
        pages: [makePage('empty-1', emptyText)],
      },
    ];
    const summaries = [
      {
        id: 'modern-doc',
        title: '현대 제목 문서',
        updatedAt: 3,
        pageCount: 2,
        cover: blob,
        ocrTexts: [modernText],
        ocrPages: [{ id: 'modern-2', number: 2, text: modernText }],
        revision: 1,
      },
      {
        id: 'legacy-doc',
        title: '레거시 제목 문서',
        updatedAt: 2,
        pageCount: 3,
        cover: blob,
        ocrTexts: [legacyText],
        revision: 1,
      },
      {
        id: 'empty-doc',
        title: '빈 배열 문서',
        updatedAt: 1,
        pageCount: 1,
        cover: blob,
        ocrTexts: [emptyText],
        ocrPages: [],
        revision: 1,
      },
    ];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'summaries'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('검색 테스트 데이터를 저장하지 못했어요.'));
      const documents = tx.objectStore('documents');
      const summaryStore = tx.objectStore('summaries');
      for (const doc of docs) documents.put(doc);
      for (const summary of summaries) summaryStore.put(summary);
    });
    db.close();
  });
}

test('library search folds OCR whitespace without changing title matches or page links', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedTitleSearchLibrary(page);
  await page.reload();
  const modernCard = page.locator('.document-card', { hasText: '현대 제목 문서' });
  const legacyCard = page.locator('.document-card', { hasText: '레거시 제목 문서' });
  const emptyCard = page.locator('.document-card', { hasText: '빈 배열 문서' });
  await modernCard.waitFor();
  await legacyCard.waitFor();
  await emptyCard.waitFor();

  await page.getByRole('searchbox').fill('제목 문서');
  await modernCard.waitFor();
  await legacyCard.waitFor();
  assert.equal(await modernCard.locator('[data-page]').count(), 0);
  assert.equal(await legacyCard.locator('[data-page]').count(), 0);
  assert.equal(await emptyCard.count(), 0);
  assert.equal(await page.locator('#doc-count').textContent(), '2개');

  await page.getByRole('searchbox').fill('제목  문서');
  await page.getByRole('heading', { name: '검색 결과가 없어요' }).waitFor();

  const modernHit = modernCard.getByRole('button', { name: /2페이지/ });
  const legacyHit = legacyCard.getByRole('button', { name: /2페이지/ });
  for (const query of ['공통 내용', '공통   내용']) {
    await page.getByRole('searchbox').fill(query);
    assert.equal(await modernHit.textContent(), '2페이지 · 현대 본문 공통\n   내용');
    assert.equal(await legacyHit.textContent(), '2페이지 · 레거시 본문 공통\n내용');
    await emptyCard.waitFor();
    assert.equal(await emptyCard.locator('[data-page]').count(), 0);
    assert.equal(await page.locator('#doc-count').textContent(), '3개');
  }

  await legacyHit.click();
  assert.equal(await page.locator('.page-list [aria-current="true"]').getAttribute('data-id'), 'legacy-2');
  assert.deepEqual(errors, []);
});
