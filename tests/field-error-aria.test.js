import assert from 'node:assert/strict';
import test from 'node:test';
import { setFieldError } from '../src/ui.js';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

function createMockElement(id = '', initialAttrs = {}) {
  const attrs = new Map(Object.entries(initialAttrs));
  return {
    id,
    textContent: '',
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
}

function createMockRoot(fields) {
  return {
    querySelectorAll(selector) {
      if (selector !== '[aria-invalid="true"]') return [];
      return fields.filter((field) => field.getAttribute('aria-invalid') === 'true');
    },
  };
}

async function seedDocument(page, { id, title, pageCount }) {
  await page.evaluate(async ({ id, title, pageCount }) => {
    const requestResult = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await requestResult(indexedDB.open('skunk-scan'));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 120;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 160, 120);
      ctx.fillStyle = '#174837';
      ctx.fillRect(24, 24, 112, 72);
      const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const pages = Array.from({ length: pageCount }, (_, index) => ({
        id: `${id}-page-${index + 1}`,
        sourceId: `${id}-source-${index + 1}`,
        side: 0,
        image,
        width: 160,
        height: 120,
        ocr: { text: `페이지 ${index + 1}`, lines: [] },
      }));
      const tx = db.transaction(['documents', 'summaries', 'sources'], 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      tx.objectStore('documents').put({ id, title, revision: 1, createdAt: 1, updatedAt: 1, pages });
      tx.objectStore('summaries').put({
        id,
        title,
        revision: 1,
        updatedAt: 1,
        pageCount: pages.length,
        cover: image,
        ocrTexts: pages.map((item) => item.ocr.text),
        ocrPages: pages.map((item, index) => ({ id: item.id, number: index + 1, text: item.ocr.text })),
      });
      for (const item of pages) {
        tx.objectStore('sources').put({
          id: item.sourceId,
          blob: image,
          settings: {
            mode: 'document',
            corners: [
              { x: 0, y: 0 },
              { x: 1, y: 0 },
              { x: 1, y: 1 },
              { x: 0, y: 1 },
            ],
            filter: 'color',
            turns: 0,
            spreadTurns: 0,
            split: null,
            straighten: false,
            erasures: [],
          },
        });
      }
      await done;
    } finally {
      db.close();
    }
  }, { id, title, pageCount });
}

test('setFieldError preserves existing aria-describedby hint IDs and clears only the error ID', () => {
  const input = createMockElement('position-input', { 'aria-describedby': 'page-move-hint extra-hint' });
  const errorEl = createMockElement('page-move-error');

  setFieldError(input, errorEl, '1부터 5까지의 정수를 입력해 주세요.');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint page-move-error');
  assert.equal(errorEl.textContent, '1부터 5까지의 정수를 입력해 주세요.');

  setFieldError(input, errorEl, '1부터 5까지의 정수를 입력해 주세요.');
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint page-move-error');

  setFieldError(input, errorEl, '');
  assert.equal(input.getAttribute('aria-invalid'), null);
  assert.equal(input.getAttribute('aria-describedby'), 'page-move-hint extra-hint');
  assert.equal(errorEl.textContent, '');
});

test('setFieldError removes aria-describedby when no hint IDs remain and supports shared error elements', () => {
  const first = createMockElement('erase-x', { 'aria-describedby': 'erase-coords-hint' });
  const second = createMockElement('erase-y', { 'aria-describedby': 'erase-coords-hint' });
  const root = createMockRoot([first, second]);
  const sharedError = Object.assign(createMockElement('erase-coords-error'), { getRootNode: () => root });

  setFieldError(first, sharedError, '가로 위치를 0에서 100 사이로 입력해 주세요.');
  setFieldError(second, sharedError, '');
  assert.equal(first.getAttribute('aria-invalid'), 'true');
  assert.equal(first.getAttribute('aria-describedby'), 'erase-coords-hint erase-coords-error');
  assert.equal(second.getAttribute('aria-invalid'), null);
  assert.equal(second.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(sharedError.textContent, '가로 위치를 0에서 100 사이로 입력해 주세요.');

  setFieldError(first, sharedError, '');
  assert.equal(first.getAttribute('aria-invalid'), null);
  assert.equal(first.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(sharedError.textContent, '');

  const bareInput = createMockElement('rename-title');
  const bareError = createMockElement('rename-title-error');
  setFieldError(bareInput, bareError, '문서 이름을 입력해 주세요.');
  assert.equal(bareInput.getAttribute('aria-invalid'), 'true');
  assert.equal(bareInput.getAttribute('aria-describedby'), 'rename-title-error');
  setFieldError(bareInput, bareError, '');
  assert.equal(bareInput.getAttribute('aria-invalid'), null);
  assert.equal(bareInput.getAttribute('aria-describedby'), null);
  assert.equal(bareError.textContent, '');
});

test('all four form workflows expose aria-invalid, aria-describedby linkage, and clear errors on recovery', { timeout: 90_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await seedDocument(page, { id: 'aria-doc', title: '접근성 테스트 문서', pageCount: 4 });
  await page.reload();
  await page.locator('.document-card-open[data-id="aria-doc"]').click();
  await page.getByRole('heading', { name: '접근성 테스트 문서' }).waitFor();

  const moveInput = page.locator('[data-page-move] input[name="position"]');
  const moveHint = page.locator('#page-move-hint');
  const moveError = page.locator('[data-page-move-error]');
  assert.equal(await moveHint.textContent(), '1부터 4까지의 정수를 입력하세요.');
  assert.equal(await moveInput.getAttribute('aria-describedby'), 'page-move-hint');
  assert.equal(await moveInput.getAttribute('aria-invalid'), null);

  await moveInput.fill('9');
  await page.locator('[data-page-move] button[type="submit"]').click();
  assert.equal(await moveError.textContent(), '1부터 4까지의 정수를 입력해 주세요.');
  assert.equal(await moveInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await moveInput.getAttribute('aria-describedby'), 'page-move-hint page-move-error');
  assert.equal(await moveInput.evaluate((el) => el === document.activeElement), true);
  assert.equal(await page.locator('#toast').textContent(), '');

  await moveInput.fill('2');
  assert.equal(await moveInput.getAttribute('aria-invalid'), null);
  assert.equal(await moveInput.getAttribute('aria-describedby'), 'page-move-hint');
  assert.equal(await moveError.textContent(), '');

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '내보내기' });
  await exportDialog.waitFor();
  await exportDialog.locator('input[name="export-scope"][value="custom"]').check();
  const rangeInput = exportDialog.locator('[data-export-range]');
  const rangeError = exportDialog.locator('#export-range-error');

  await rangeInput.fill('9-12');
  assert.equal(await rangeInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await rangeInput.getAttribute('aria-describedby'), 'export-range-error');
  assert.notEqual(await rangeError.textContent(), '');

  await rangeInput.fill('1-2');
  assert.equal(await rangeInput.getAttribute('aria-invalid'), null);
  assert.equal(await rangeInput.getAttribute('aria-describedby'), null);
  assert.equal(await rangeError.textContent(), '');

  await rangeInput.fill('abc');
  assert.equal(await rangeInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await rangeInput.getAttribute('aria-describedby'), 'export-range-error');
  await exportDialog.locator('input[name="export-scope"][value="all"]').check();
  assert.equal(await rangeInput.getAttribute('aria-invalid'), null);
  assert.equal(await rangeInput.getAttribute('aria-describedby'), null);
  assert.equal(await rangeError.textContent(), '');

  await exportDialog.locator('input[name="export-scope"][value="custom"]').check();
  await rangeInput.fill('99');
  assert.equal(await rangeInput.getAttribute('aria-invalid'), 'true');
  await exportDialog.locator('input[name="export-scope"][value="current"]').check();
  assert.equal(await rangeInput.getAttribute('aria-invalid'), null);
  assert.equal(await rangeInput.getAttribute('aria-describedby'), null);
  assert.equal(await rangeError.textContent(), '');
  await exportDialog.locator('[data-close]').click();
  await exportDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editorDialog = page.getByRole('dialog');
  await editorDialog.waitFor();
  await editorDialog.getByRole('button', { name: '가림 지우기' }).click();
  await editorDialog.locator('.result-stage canvas').waitFor();

  const eraseX = editorDialog.locator('[data-erase-x]');
  const eraseY = editorDialog.locator('[data-erase-y]');
  const eraseError = editorDialog.locator('[data-erase-error]');
  const applyErase = editorDialog.locator('[data-apply-erase]');
  assert.equal(await eraseX.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(await eraseY.getAttribute('aria-describedby'), 'erase-coords-hint');

  await eraseX.fill('150');
  assert.equal(await eraseX.getAttribute('aria-invalid'), 'true');
  assert.equal(await eraseX.getAttribute('aria-describedby'), 'erase-coords-hint erase-coords-error');
  assert.equal(await eraseY.getAttribute('aria-invalid'), null);
  assert.equal(await eraseY.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.match(await eraseError.textContent(), /0에서 100 사이/);
  assert.equal(await applyErase.isDisabled(), true);

  await eraseY.fill('');
  assert.equal(await eraseX.getAttribute('aria-invalid'), 'true');
  assert.equal(await eraseY.getAttribute('aria-invalid'), 'true');
  assert.equal(await eraseY.getAttribute('aria-describedby'), 'erase-coords-hint erase-coords-error');

  await eraseX.fill('40');
  assert.equal(await eraseX.getAttribute('aria-invalid'), null);
  assert.equal(await eraseX.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(await eraseY.getAttribute('aria-invalid'), 'true');
  assert.match(await eraseError.textContent(), /0에서 100 사이/);

  await eraseY.fill('60');
  assert.equal(await eraseY.getAttribute('aria-invalid'), null);
  assert.equal(await eraseY.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(await eraseError.textContent(), '');
  assert.equal(await applyErase.isDisabled(), false);

  await eraseX.fill('-5');
  assert.equal(await eraseX.getAttribute('aria-invalid'), 'true');
  await editorDialog.getByRole('button', { name: '가림 지우기' }).click();
  assert.equal(await eraseX.getAttribute('aria-invalid'), null);
  assert.equal(await eraseX.getAttribute('aria-describedby'), 'erase-coords-hint');
  assert.equal(await eraseError.textContent(), '');
  await editorDialog.locator('[data-close]').click();
  await editorDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const renameDialog = page.getByRole('dialog', { name: '문서 이름 변경' });
  await renameDialog.waitFor();
  const titleInput = renameDialog.locator('input[name="title"]');
  const titleError = renameDialog.locator('[data-rename-error]');

  await titleInput.fill('');
  await renameDialog.getByRole('button', { name: '이름 저장' }).click();
  assert.equal(await titleInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await titleInput.getAttribute('aria-describedby'), 'rename-title-error');
  assert.equal(await titleError.textContent(), '문서 이름을 입력해 주세요.');
  assert.equal(await titleInput.evaluate((el) => el === document.activeElement), true);

  await titleInput.fill('   ');
  await renameDialog.getByRole('button', { name: '이름 저장' }).click();
  assert.equal(await titleInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await titleInput.getAttribute('aria-describedby'), 'rename-title-error');
  assert.equal(await titleError.textContent(), '문서 이름을 입력해 주세요.');
  assert.equal(await titleInput.evaluate((el) => el === document.activeElement), true);

  await titleInput.fill('새 문서 제목');
  assert.equal(await titleInput.getAttribute('aria-invalid'), null);
  assert.equal(await titleInput.getAttribute('aria-describedby'), null);
  assert.equal(await titleError.textContent(), '');
  await renameDialog.locator('[data-close]').click();
  await renameDialog.waitFor({ state: 'hidden' });

  const tabB = await context.newPage();
  tabB.setDefaultTimeout(10_000);
  await tabB.goto(page.url());
  await tabB.getByRole('heading', { name: '접근성 테스트 문서' }).waitFor();

  await tabB.getByRole('button', { name: '문서 이름 변경' }).click();
  const conflictDialog = tabB.getByRole('dialog', { name: '문서 이름 변경' });
  await conflictDialog.locator('input[name="title"]').fill('임시 이름');

  await page.bringToFront();
  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialogA = page.getByRole('dialog', { name: '문서 이름 변경' });
  await dialogA.locator('input[name="title"]').fill('다른 탭 이름');
  await dialogA.getByRole('button', { name: '이름 저장' }).click();
  await dialogA.waitFor({ state: 'hidden' });

  await tabB.bringToFront();
  await conflictDialog.getByRole('button', { name: '이름 저장' }).click();
  const preserveButton = conflictDialog.getByRole('button', { name: '새 문서로 따로 보관' });
  await preserveButton.waitFor();

  const conflictTitleInput = conflictDialog.locator('input[name="title"]');
  const conflictTitleError = conflictDialog.locator('[data-rename-error]');
  await conflictTitleInput.fill('   ');
  await preserveButton.click();
  assert.equal(await conflictTitleInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await conflictTitleInput.getAttribute('aria-describedby'), 'rename-title-error');
  assert.equal(await conflictTitleError.textContent(), '문서 이름을 입력해 주세요.');
  assert.equal(await conflictTitleInput.evaluate((el) => el === document.activeElement), true);

  await conflictTitleInput.fill('보관 문서');
  assert.equal(await conflictTitleInput.getAttribute('aria-invalid'), null);
  assert.equal(await conflictTitleInput.getAttribute('aria-describedby'), null);
  assert.equal(await conflictTitleError.textContent(), '');
});
