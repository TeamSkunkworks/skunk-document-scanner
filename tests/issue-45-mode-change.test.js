import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { buildModeChangePages, describeModeChange, restructurePagesForModeChange } from '../src/mode-change.js';
import { canonicalSettingsKey, normalizeSettingsForCompare } from '../src/editor.js';

function editedPage(id, sourceId, side, text, extra = {}) {
  return {
    id,
    sourceId,
    side,
    width: 100,
    height: 120,
    image: { size: 1 },
    ocr: { text, lines: [], edited: true },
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

test('describeModeChange states order and affected corrected text for document to book', () => {
  const pages = [
    plainPage('a', 'other', 0),
    editedPage('b', 'target', 0, '가운데 교정본'),
    plainPage('c', 'other2', 0, { ocr: { text: '자동 인식', lines: [], edited: false } }),
  ];
  const plan = describeModeChange(pages, 'target', 'book');
  assert.equal(plan.fromCount, 1);
  assert.equal(plan.toCount, 2);
  assert.equal(plan.firstPageNumber, 2);
  assert.deepEqual(plan.pageNumbers, [2]);
  assert.deepEqual(plan.editedPageNumbers, [2]);
  assert.match(plan.orderText, /2페이지가 왼쪽·오른쪽 두 장으로 나뉘어 2페이지와 3페이지 자리에 순서대로 들어가요/);
  assert.match(plan.orderText, /뒤의 페이지는 한 장씩 뒤로 밀려요/);
  assert.match(plan.preservedText, /2페이지에 저장한 교정본은 왼쪽 페이지의 보관본으로 남아/);
  assert.equal(plan.automaticText, '');
  assert.match(plan.confirmText, /계속 편집하면 기존 자료는 그대로 남아요/);
});

test('describeModeChange states merge order and automatic text loss for book to document', () => {
  const pages = [
    plainPage('a', 'other', 0),
    editedPage('b', 'target', 0, '왼쪽 교정본'),
    plainPage('c', 'target', 1, { ocr: { text: '오른쪽 자동 인식', lines: [{ text: '오른쪽 자동 인식' }], edited: false } }),
    plainPage('d', 'other2', 0),
  ];
  const plan = describeModeChange(pages, 'target', 'document');
  assert.equal(plan.fromCount, 2);
  assert.equal(plan.toCount, 1);
  assert.deepEqual(plan.pageNumbers, [2, 3]);
  assert.deepEqual(plan.editedPageNumbers, [2]);
  assert.match(plan.orderText, /2페이지, 3페이지가 2페이지 자리에 한 장으로 합쳐져요/);
  assert.match(plan.orderText, /뒤의 페이지는 앞으로 당겨져요/);
  assert.match(plan.preservedText, /2페이지에 저장한 교정본은 합쳐진 페이지의 보관본으로 남아/);
  assert.match(plan.automaticText, /자동으로 인식한 텍스트는 새 페이지에 맞지 않아 지워지므로/);
});

test('describeModeChange says no corrected text is affected when none exists', () => {
  const pages = [plainPage('a', 'target', 0)];
  const plan = describeModeChange(pages, 'target', 'book');
  assert.deepEqual(plan.editedPageNumbers, []);
  assert.match(plan.preservedText, /영향받는 교정본은 없어요/);
});

test('buildModeChangePages preserves edited text on the left page only when splitting', () => {
  const pages = [
    plainPage('x', 'other', 0),
    editedPage('b', 'target', 0, '펼친 교정본', { ocr: { text: '펼친 교정본', lines: [{ text: '펼친 교정본' }], edited: true } }),
  ];
  let serial = 0;
  const made = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    renders: [
      { image: 'left', width: 50, height: 80 },
      { image: 'right', width: 60, height: 80 },
    ],
    makeId: () => `new-${serial += 1}`,
    savedAt: 123,
  });
  assert.deepEqual(made.map((page) => page.id), ['new-1', 'new-2']);
  assert.deepEqual(made.map((page) => page.side), [0, 1]);
  assert.deepEqual(made.map((page) => page.image), ['left', 'right']);
  assert.deepEqual(made.map((page) => page.ocr), [null, null]);
  assert.deepEqual(made[0].preservedOcr, { text: '펼친 교정본', reason: 'edit', savedAt: 123 });
  assert.equal(made[1].preservedOcr, null);
});

test('buildModeChangePages falls back to prior preserved text when splitting automatic OCR', () => {
  const prior = { text: '이전 보관본', reason: 'recognize', savedAt: 7 };
  const pages = [
    plainPage('b', 'target', 0, {
      ocr: { text: '자동 인식', lines: [], edited: false },
      preservedOcr: prior,
    }),
  ];
  const [left] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    renders: [{ image: 'left', width: 1, height: 1 }, { image: 'right', width: 1, height: 1 }],
    makeId: () => 'new',
    savedAt: 9,
  });
  assert.deepEqual(left.preservedOcr, prior);
  assert.equal(left.ocr, null);
});

test('buildModeChangePages combines both edited texts when merging a book', () => {
  const pages = [
    editedPage('right', 'target', 1, '오른쪽 본문'),
    editedPage('left', 'target', 0, '왼쪽 본문'),
  ];
  const [merged] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'merged-id',
    savedAt: 55,
  });
  assert.equal(merged.id, 'merged-id');
  assert.equal(merged.side, 0);
  assert.equal(merged.ocr, null);
  assert.deepEqual(merged.preservedOcr, {
    text: '왼쪽 페이지 교정본\n왼쪽 본문\n\n오른쪽 페이지 교정본\n오른쪽 본문',
    reason: 'edit',
    savedAt: 55,
  });
});

test('buildModeChangePages keeps a single edited text when merging and ignores automatic text', () => {
  const pages = [
    plainPage('right', 'target', 1, { ocr: { text: '자동 인식', lines: [], edited: false } }),
    editedPage('left', 'target', 0, '유일한 교정본'),
  ];
  const [merged] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'merged-id',
    savedAt: 77,
  });
  assert.deepEqual(merged.preservedOcr, { text: '유일한 교정본', reason: 'edit', savedAt: 77 });
});

test('buildModeChangePages keeps prior preserved text alongside edited text when merging', () => {
  const pages = [
    plainPage('left', 'target', 0, {
      ocr: { text: '왼쪽 자동 인식', lines: [], edited: false },
      preservedOcr: { text: '왼쪽 이전 교정본', reason: 'recognize', savedAt: 10 },
    }),
    editedPage('right', 'target', 1, '오른쪽 교정본'),
  ];
  const plan = describeModeChange(pages, 'target', 'document');
  assert.match(plan.preservedText, /2페이지에 저장한 교정본과 이전에 보관해 둔 교정본은 모두 합쳐진 페이지의 보관본으로 합쳐져 남아/);
  const [merged] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'merged-id',
    savedAt: 88,
  });
  assert.deepEqual(merged.preservedOcr, {
    text: '왼쪽 페이지 이전 보관본\n왼쪽 이전 교정본\n\n오른쪽 페이지 교정본\n오른쪽 교정본',
    reason: 'edit',
    savedAt: 88,
  });
});

test('buildModeChangePages preserves both edited texts and prior preserved text when merging', () => {
  const pages = [
    editedPage('left', 'target', 0, '왼쪽 현재 교정본', {
      preservedOcr: { text: '왼쪽 이전 보관본', reason: 'restore', savedAt: 12 },
    }),
    editedPage('right', 'target', 1, '오른쪽 현재 교정본'),
  ];
  const [merged] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'merged-id',
    savedAt: 99,
  });
  assert.deepEqual(merged.preservedOcr, {
    text: '왼쪽 페이지 교정본\n왼쪽 현재 교정본\n\n왼쪽 페이지 이전 보관본\n왼쪽 이전 보관본\n\n오른쪽 페이지 교정본\n오른쪽 현재 교정본',
    reason: 'edit',
    savedAt: 99,
  });
});

test('buildModeChangePages preserves both edited text and prior preserved text when splitting', () => {
  const pages = [
    editedPage('doc', 'target', 0, '현재 교정본', {
      preservedOcr: { text: '이전 보관본', reason: 'recognize', savedAt: 15 },
    }),
  ];
  const plan = describeModeChange(pages, 'target', 'book');
  assert.match(plan.preservedText, /1페이지에 저장한 교정본과 이전에 보관해 둔 교정본은 모두 왼쪽 페이지의 보관본으로 합쳐져 남아/);
  const [left, right] = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    renders: [{ image: 'left', width: 1, height: 1 }, { image: 'right', width: 1, height: 1 }],
    makeId: () => 'split-id',
    savedAt: 101,
  });
  assert.deepEqual(left.preservedOcr, {
    text: '현재 교정본\n현재 교정본\n\n이전 보관본\n이전 보관본',
    reason: 'edit',
    savedAt: 101,
  });
  assert.equal(right.preservedOcr, null);
});

test('buildModeChangePages keeps identical preserved reason and marks mixed reasons when merging only preserved entries', () => {
  const sameReasonPages = [
    plainPage('left', 'target', 0, { preservedOcr: { text: '왼쪽 보관본', reason: 'recognize', savedAt: 10 } }),
    plainPage('right', 'target', 1, { preservedOcr: { text: '오른쪽 보관본', reason: 'recognize', savedAt: 20 } }),
  ];
  const [sameMerged] = buildModeChangePages({
    pages: sameReasonPages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'same-id',
    savedAt: 111,
  });
  assert.equal(sameMerged.preservedOcr.reason, 'recognize');

  const mixedReasonPages = [
    plainPage('left', 'target', 0, { preservedOcr: { text: '왼쪽 보관본', reason: 'recognize', savedAt: 10 } }),
    plainPage('right', 'target', 1, { preservedOcr: { text: '오른쪽 보관본', reason: 'restore', savedAt: 20 } }),
  ];
  const [mixedMerged] = buildModeChangePages({
    pages: mixedReasonPages,
    sourceId: 'target',
    mode: 'document',
    renders: [{ image: 'merged', width: 90, height: 70 }],
    makeId: () => 'mixed-id',
    savedAt: 112,
  });
  assert.equal(mixedMerged.preservedOcr.reason, 'mixed');
});

test('restructurePagesForModeChange replaces only source pages at the first source position', () => {
  const first = plainPage('a', 'other', 0);
  const left = plainPage('b', 'target', 0);
  const middle = plainPage('c', 'other2', 0);
  const right = plainPage('d', 'target', 1);
  const last = plainPage('e', 'other3', 0);
  const replacement = plainPage('merged', 'target', 0);
  const pages = [first, left, middle, right, last];
  const next = restructurePagesForModeChange(pages, 'target', [replacement]);
  assert.deepEqual(next.map((page) => page.id), ['a', 'merged', 'c', 'e']);
  assert.equal(next[0], first);
  assert.equal(next[2], middle);
  assert.equal(next[3], last);
  const split = restructurePagesForModeChange([first, middle], 'other', [left, right]);
  assert.deepEqual(split.map((page) => page.id), ['b', 'd', 'c']);
});

test('describeModeChange and buildModeChangePages support rtl pageOrder when splitting to book', () => {
  const pages = [
    plainPage('a', 'other', 0),
    editedPage('b', 'target', 0, '우좌 교정본'),
  ];
  const plan = describeModeChange(pages, 'target', 'book', 'rtl');
  assert.equal(plan.pageOrder, 'rtl');
  assert.match(plan.orderText, /2페이지가 오른쪽·왼쪽 두 장으로 나뉘어 2페이지와 3페이지 자리에 순서대로 들어가요/);
  assert.match(plan.preservedText, /2페이지에 저장한 교정본은 오른쪽 페이지의 보관본으로 남아/);

  let serial = 0;
  const made = buildModeChangePages({
    pages,
    sourceId: 'target',
    mode: 'book',
    pageOrder: 'rtl',
    renders: [
      { image: 'left', width: 50, height: 80 },
      { image: 'right', width: 60, height: 80 },
    ],
    makeId: () => `rtl-${serial += 1}`,
    savedAt: 456,
  });
  assert.deepEqual(made.map((page) => page.id), ['rtl-1', 'rtl-2']);
  assert.deepEqual(made.map((page) => page.side), [1, 0]);
  assert.deepEqual(made.map((page) => page.image), ['right', 'left']);
  assert.deepEqual(made[0].preservedOcr, { text: '우좌 교정본', reason: 'edit', savedAt: 456 });
  assert.equal(made[1].preservedOcr, null);
});

test('normalizeSettingsForCompare normalizes pageOrder defaults and detects rtl change', () => {
  const base = { mode: 'book', corners: [], split: null, turns: 0, spreadTurns: 0, filter: 'auto', straighten: true, erasures: [] };
  assert.equal(canonicalSettingsKey(base), canonicalSettingsKey({ ...base, pageOrder: 'ltr' }));
  assert.equal(normalizeSettingsForCompare(base).pageOrder, 'ltr');
  assert.notEqual(canonicalSettingsKey(base), canonicalSettingsKey({ ...base, pageOrder: 'rtl' }));
});

async function createFixtures(browser) {
  const page = await browser.newPage();
  try {
    const [single, other, book] = await page.evaluate(() => {
      function sheet(name, label, color) {
        const canvas = document.createElement('canvas');
        canvas.width = 800;
        canvas.height = 600;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#263e36';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(90, 70, 620, 460);
        ctx.fillStyle = color;
        ctx.font = 'bold 44px sans-serif';
        ctx.fillText(label, 160, 260);
        return { name: `${name}.png`, data: canvas.toDataURL('image/png').split(',')[1] };
      }
      const spread = document.createElement('canvas');
      spread.width = 1040;
      spread.height = 690;
      const ctx = spread.getContext('2d');
      ctx.fillStyle = '#243e34';
      ctx.fillRect(0, 0, 1040, 690);
      ctx.fillStyle = '#f8f5eb';
      ctx.fillRect(70, 45, 900, 598);
      const spine = ctx.createLinearGradient(493, 0, 563, 0);
      spine.addColorStop(0, '#f8f5eb');
      spine.addColorStop(0.5, '#6e695f');
      spine.addColorStop(1, '#f8f5eb');
      ctx.fillStyle = spine;
      ctx.fillRect(493, 45, 70, 598);
      ctx.fillStyle = '#1c2720';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText('LEFT PAGE', 120, 180);
      ctx.fillText('RIGHT PAGE', 590, 180);
      return [
        sheet('single', 'SINGLE PAGE', '#1d2d25'),
        sheet('other', 'OTHER PAGE', '#5a2430'),
        { name: 'book.png', data: spread.toDataURL('image/png').split(',')[1] },
      ];
    });
    const toFile = ({ name, data }) => ({ name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
    return { single: toFile(single), other: toFile(other), book: toFile(book) };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-45-'));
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
  browser = await launchChromium();
  return { browser, origin };
}

async function importDocument(page, files, book = false) {
  const heroImport = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  if (await heroImport.isVisible()) await heroImport.click();
  else await page.getByRole('button', { name: '사진 추가' }).click();
  const dialog = page.getByRole('dialog');
  if (book) await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(files);
  const list = Array.isArray(files) ? files : [files];
  await dialog.getByRole('button', { name: `완료 · ${book ? list.length * 2 : list.length}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function waitForPreviewRender(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction(
      (oldCanvas) => {
        const current = document.querySelector('.result-stage canvas');
        return Boolean(current && current !== oldCanvas);
      },
      previous,
    );
  } finally {
    await previous.dispose();
  }
  return page.locator('.result-stage canvas');
}

async function saveEditedText(page, text) {
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('현재 페이지 텍스트').fill(text);
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function openOcr(page) {
  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('현재 페이지 텍스트').waitFor();
  return dialog;
}

async function openScenario(browser, origin, t, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    let allowed = url.startsWith('data:') || url.startsWith('blob:');
    try {
      allowed = allowed || new URL(url).origin === origin;
    } catch {
      allowed = false;
    }
    if (!allowed) externalRequests.push(url);
  });
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors, externalRequests };
}

test('stored original can change document to book with preview, confirmation, cancel safety, and untouched unrelated pages', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixtures = await createFixtures(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, [fixtures.single, fixtures.other]);
  await page.getByRole('heading', { name: 'single' }).waitFor();
  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  await page.getByRole('button', { name: /^1페이지/ }).click();

  await saveEditedText(page, '첫 페이지 교정본 문구');
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await saveEditedText(page, '관계없는 페이지 교정본');
  await page.getByRole('button', { name: /^1페이지/ }).click();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  assert.equal(await editor.locator('input[name="edit-mode"][value="document"]').isChecked(), true);
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), false);
  assert.equal(await editor.locator('[data-book-controls]').isHidden(), true);

  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);
  const note = await editor.locator('[data-mode-note]').textContent();
  assert.match(note, /1페이지가 왼쪽·오른쪽 두 장으로 나뉘어 1페이지와 2페이지 자리에 순서대로 들어가요/);
  assert.match(note, /뒤의 페이지는 한 장씩 뒤로 밀려요/);
  assert.match(note, /1페이지에 저장한 교정본은 왼쪽 페이지의 보관본으로 남아/);

  const sideSelect = editor.getByLabel('미리 볼 페이지');
  await waitForPreviewRender(page, () => sideSelect.selectOption('1'));
  await waitForPreviewRender(page, () => sideSelect.selectOption('0'));

  await editor.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = editor.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  const confirmText = await editor.locator('[data-mode-confirm-text]').textContent();
  assert.match(confirmText, /두 장으로 나뉘어/);
  assert.match(confirmText, /교정본은 왼쪽 페이지의 보관본으로 남아/);
  assert.match(confirmText, /계속 편집하면 기존 자료는 그대로 남아요/);
  assert.equal(await editor.getByRole('button', { name: '계속 편집' }).evaluate((el) => el === document.activeElement), true);

  await editor.getByRole('button', { name: '계속 편집' }).click();
  assert.equal(await confirmPanel.isHidden(), true);
  assert.equal(await editor.isVisible(), true);

  await editor.getByRole('button', { name: '닫기' }).click();
  await editor.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await editor.getByRole('button', { name: '변경 버리기' }).click();
  await editor.waitFor({ state: 'hidden' });

  assert.equal(await page.getByText('1 / 2', { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: /^3페이지/ }).count(), 0);
  const afterCancelOcr = await openOcr(page);
  assert.equal(await afterCancelOcr.getByLabel('현재 페이지 텍스트').inputValue(), '첫 페이지 교정본 문구');
  assert.equal(await afterCancelOcr.locator('[data-preserved-panel]').isVisible(), false);
  await afterCancelOcr.getByRole('button', { name: '닫기' }).click();
  await afterCancelOcr.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await confirmPanel.waitFor({ state: 'visible' });
  await editor.locator('[data-mode-apply]').click();
  await editor.waitFor({ state: 'hidden' });
  await page.getByText('스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

  await page.getByText('1 / 3', { exact: true }).waitFor();
  await page.getByRole('button', { name: /^3페이지/ }).waitFor();
  const leftOcr = await openOcr(page);
  assert.equal(await leftOcr.getByLabel('현재 페이지 텍스트').inputValue(), '');
  await leftOcr.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
  assert.equal(await leftOcr.locator('[data-preserved-text]').textContent(), '첫 페이지 교정본 문구');
  await leftOcr.getByRole('button', { name: '닫기' }).click();
  await leftOcr.waitFor({ state: 'hidden' });

  await page.reload();
  await page.getByRole('heading', { name: 'single' }).waitFor();
  await page.getByRole('button', { name: /^3페이지/ }).click();
  await page.getByText('3 / 3', { exact: true }).waitFor();
  const unrelatedOcr = await openOcr(page);
  assert.equal(await unrelatedOcr.getByLabel('현재 페이지 텍스트').inputValue(), '관계없는 페이지 교정본');
  assert.equal(await unrelatedOcr.locator('[data-preserved-panel]').isVisible(), false);
  await unrelatedOcr.getByRole('button', { name: '닫기' }).click();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('stored book original can change to a single document page with preview, confirmation, and combined preserved text', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixtures = await createFixtures(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, fixtures.book, true);
  await page.getByRole('heading', { name: 'book' }).waitFor();
  await page.getByRole('button', { name: /^2페이지/ }).waitFor();

  await saveEditedText(page, '왼쪽 펼침 교정본');
  await page.getByRole('button', { name: /^2페이지/ }).click();
  await saveEditedText(page, '오른쪽 펼침 교정본');
  await page.getByRole('button', { name: /^1페이지/ }).click();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);

  await waitForPreviewRender(page, () => editor.getByText('문서 · 한 장', { exact: true }).click());
  assert.equal(await editor.locator('input[name="edit-mode"][value="document"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isHidden(), true);
  const note = await editor.locator('[data-mode-note]').textContent();
  assert.match(note, /1페이지 자리에 한 장으로 합쳐져요/);
  assert.match(note, /1페이지, 2페이지에 저장한 교정본은 합쳐진 페이지의 보관본으로 남아/);

  await editor.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = editor.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  assert.match(await editor.locator('[data-mode-confirm-text]').textContent(), /한 장으로 합쳐져요/);
  await editor.getByRole('button', { name: '계속 편집' }).click();
  assert.equal(await confirmPanel.isHidden(), true);

  await editor.getByRole('button', { name: '닫기' }).click();
  await editor.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await editor.getByRole('button', { name: '변경 버리기' }).click();
  await editor.waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('1 / 2', { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: /^2페이지/ }).count(), 1);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => editor.getByText('문서 · 한 장', { exact: true }).click());
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await confirmPanel.waitFor({ state: 'visible' });
  await editor.locator('[data-mode-apply]').click();
  await editor.waitFor({ state: 'hidden' });
  await page.getByText('스캔 유형을 바꿔 저장했어요. 저장한 교정 텍스트는 문자 인식 창에서 복구할 수 있어요.', { exact: true }).waitFor();

  await page.getByText('1 / 1', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^2페이지/ }).count(), 0);

  await page.reload();
  await page.getByRole('heading', { name: 'book' }).waitFor();
  await page.getByText('1 / 1', { exact: true }).waitFor();
  const mergedOcr = await openOcr(page);
  assert.equal(await mergedOcr.getByLabel('현재 페이지 텍스트').inputValue(), '');
  await mergedOcr.locator('[data-preserved-panel]').waitFor({ state: 'visible' });
  const preserved = await mergedOcr.locator('[data-preserved-text]').textContent();
  assert.match(preserved, /왼쪽 페이지 교정본\n왼쪽 펼침 교정본/);
  assert.match(preserved, /오른쪽 페이지 교정본\n오른쪽 펼침 교정본/);
  await mergedOcr.getByRole('button', { name: '닫기' }).click();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('switching document to book and back leaves no dirty state, keeps edited OCR intact, and exposes mode confirmation accessibility', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixtures = await createFixtures(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, fixtures.single);
  await page.getByRole('heading', { name: 'single' }).waitFor();
  await saveEditedText(page, '왕복 테스트 교정본');

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  const statusText = await editor.locator('[data-editor-status]').textContent();
  assert.match(statusText, /1페이지가 왼쪽·오른쪽 두 장으로 나뉘어/);

  await editor.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = editor.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  assert.equal(await editor.locator('[data-mode-cancel]').getAttribute('aria-describedby'), 'mode-confirm-text');
  assert.equal(await editor.locator('[data-mode-apply]').getAttribute('aria-describedby'), 'mode-confirm-text');
  await editor.getByRole('button', { name: '계속 편집' }).click();

  await waitForPreviewRender(page, () => editor.getByText('문서 · 한 장', { exact: true }).click());
  assert.equal(await editor.locator('[data-book-controls]').isHidden(), true);
  await editor.getByRole('button', { name: '닫기' }).click();
  await editor.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  await waitForPreviewRender(page, () => editor.getByText('문서 · 한 장', { exact: true }).click());
  await editor.getByRole('button', { name: '보정 저장' }).click();
  await editor.waitFor({ state: 'hidden' });

  const ocrAfter = await openOcr(page);
  assert.equal(await ocrAfter.getByLabel('현재 페이지 텍스트').inputValue(), '왕복 테스트 교정본');
  assert.equal(await ocrAfter.locator('[data-preserved-panel]').isVisible(), false);
  await ocrAfter.getByRole('button', { name: '닫기' }).click();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('converting document to book with rtl order places right page first and attaches preserved OCR to it', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixtures = await createFixtures(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, fixtures.single);
  await page.getByRole('heading', { name: 'single' }).waitFor();
  await saveEditedText(page, '우좌 변환 교정본');

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  assert.equal(await editor.locator('[data-order-label]').textContent(), '페이지 순서: 좌→우');

  await editor.locator('[data-swap-order]').click();
  assert.equal(await editor.locator('[data-order-label]').textContent(), '페이지 순서: 우→좌');
  const note = await editor.locator('[data-mode-note]').textContent();
  assert.match(note, /1페이지가 오른쪽·왼쪽 두 장으로 나뉘어 1페이지와 2페이지 자리에 순서대로 들어가요/);
  assert.match(note, /1페이지에 저장한 교정본은 오른쪽 페이지의 보관본으로 남아/);

  await editor.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = editor.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  assert.match(await editor.locator('[data-mode-confirm-text]').textContent(), /오른쪽·왼쪽 두 장으로 나뉘어/);
  await editor.locator('[data-mode-apply]').click();
  await editor.waitFor({ state: 'hidden' });

  await page.getByText('1 / 2', { exact: true }).waitFor();
  const sides = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('skunk-scan');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const docs = await new Promise((resolve, reject) => {
        const tx = db.transaction('documents', 'readonly');
        const req = tx.objectStore('documents').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return docs[0].pages.map((item) => ({ side: item.side, preserved: item.preservedOcr?.text ?? null }));
    } finally {
      db.close();
    }
  });
  assert.deepEqual(sides, [
    { side: 1, preserved: '우좌 변환 교정본' },
    { side: 0, preserved: null },
  ]);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
