import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#174837';
      ctx.fillRect(90, 80, 620, 440);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(110, 100, 580, 400);
      ctx.fillStyle = '#182a23';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText('REFLOW CHECK', 180, 300);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    return { name: 'reflow-sample-document-title-long-check.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-reflow-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      await new Promise((resolve) => {
        server.httpServer.close(resolve);
        server.httpServer.closeAllConnections();
      });
    }
    await rm(work, { recursive: true, force: true });
  });
  await build({ logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  return { browser, origin };
}

async function importFixture(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: horizontal overflow detected (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  );
}

test('desktop sidebar scrolls vertically at 200% zoom and exposes help control', async (t) => {
  const { browser, origin } = await startApp(t);

  for (const viewport of [
    { width: 800, height: 450, label: '1600x900 at 200% zoom' },
    { width: 960, height: 540, label: '1920x1080 at 200% zoom' },
  ]) {
    await t.test(viewport.label, async (sub) => {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      sub.after(() => context.close());
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(origin);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

      const railMetrics = await page.locator('.desktop-rail').evaluate((rail) => {
        const style = getComputedStyle(rail);
        return {
          overflowY: style.overflowY,
          overscrollBehaviorY: style.overscrollBehaviorY,
          scrollHeight: rail.scrollHeight,
          clientHeight: rail.clientHeight,
        };
      });
      assert.equal(railMetrics.overflowY, 'auto');
      assert.equal(railMetrics.overscrollBehaviorY, 'auto');
      assert.ok(
        railMetrics.scrollHeight > railMetrics.clientHeight,
        `${viewport.label}: expected sidebar to overflow vertically (${railMetrics.scrollHeight} <= ${railMetrics.clientHeight})`,
      );

      const helpButton = page.locator('.desktop-rail').getByRole('button', { name: '사용 방법' });
      await helpButton.scrollIntoViewIfNeeded();
      const scrollTopAfter = await page.locator('.desktop-rail').evaluate((rail) => rail.scrollTop);
      assert.ok(scrollTopAfter > 0, `${viewport.label}: expected sidebar to scroll to reveal help button`);

      await helpButton.focus();
      assert.equal(await helpButton.evaluate((el) => document.activeElement === el), true);
      await page.keyboard.press('Enter');
      const helpDialog = page.getByRole('dialog');
      await helpDialog.waitFor({ state: 'visible' });
      await helpDialog.getByRole('button', { name: '닫기' }).click();
      await helpDialog.waitFor({ state: 'hidden' });

      await helpButton.click();
      await helpDialog.waitFor({ state: 'visible' });
      await helpDialog.getByRole('button', { name: '닫기' }).click();
      await helpDialog.waitFor({ state: 'hidden' });

      assert.deepEqual(errors, []);
    });
  }
});

test('320px reflow wraps flex toolbars and stacks OCR photo above text editor', async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser);

  const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await assertNoHorizontalOverflow(page, '320px library empty');
  const libraryFlex = await page.evaluate(() => {
    const filters = document.querySelector('.library-filters');
    const search = document.querySelector('.library-filters .search-field');
    const sort = document.querySelector('#document-sort');
    const filtersRect = filters.getBoundingClientRect();
    const searchRect = search.getBoundingClientRect();
    const sortRect = sort.getBoundingClientRect();
    return {
      mobileHeader: getComputedStyle(document.querySelector('.mobile-header')).flexWrap,
      workspaceHeader: getComputedStyle(document.querySelector('.workspace-header')).flexWrap,
      libraryFilters: getComputedStyle(filters).flexWrap,
      sortMinWidth: getComputedStyle(sort).minWidth,
      filtersRight: filtersRect.right,
      searchWidth: searchRect.width,
      searchRight: searchRect.right,
      searchBottom: searchRect.bottom,
      sortLeft: sortRect.left,
      sortTop: sortRect.top,
      sortRight: sortRect.right,
    };
  });
  assert.equal(libraryFlex.mobileHeader, 'wrap');
  assert.equal(libraryFlex.workspaceHeader, 'wrap');
  assert.equal(libraryFlex.libraryFilters, 'wrap');
  assert.equal(libraryFlex.sortMinWidth, '0px');
  assert.ok(
    libraryFlex.searchWidth >= 160 && libraryFlex.searchRight <= libraryFlex.filtersRight + 1,
    `expected search field to stay >=160px and within filters container, got ${JSON.stringify(libraryFlex)}`,
  );
  assert.ok(
    libraryFlex.sortRight <= libraryFlex.filtersRight + 1,
    `expected sort control to stay within filters container, got ${JSON.stringify(libraryFlex)}`,
  );
  assert.ok(
    libraryFlex.sortTop >= libraryFlex.searchBottom - 1 || libraryFlex.sortLeft >= libraryFlex.searchRight - 1,
    `expected search field and sort control to wrap or sit side-by-side without overlap, got ${JSON.stringify(libraryFlex)}`,
  );

  await importFixture(page, [fixture, { ...fixture, name: 'reflow-sample-page-2.png' }]);
  await assertNoHorizontalOverflow(page, '320px document view');

  const docFlex = await page.evaluate(() => {
    const moveForm = document.querySelector('form[data-page-move]');
    const moveField = moveForm.querySelector('.search-field');
    const moveButton = moveForm.querySelector('button[type="submit"]');
    const formRect = moveForm.getBoundingClientRect();
    const fieldRect = moveField.getBoundingClientRect();
    const buttonRect = moveButton.getBoundingClientRect();
    return {
      documentHeader: getComputedStyle(document.querySelector('.document-header')).flexWrap,
      documentActions: getComputedStyle(document.querySelector('.document-actions')).flexWrap,
      moveFieldFlexGrow: getComputedStyle(moveField).flexGrow,
      formRight: formRect.right,
      fieldWidth: fieldRect.width,
      fieldRight: fieldRect.right,
      buttonRight: buttonRect.right,
    };
  });
  assert.equal(docFlex.documentHeader, 'wrap');
  assert.equal(docFlex.documentActions, 'wrap');
  assert.equal(docFlex.moveFieldFlexGrow, '1');
  assert.ok(
    docFlex.fieldWidth > 0 && docFlex.fieldRight <= docFlex.formRight + 1 && docFlex.buttonRight <= docFlex.formRight + 1,
    `expected page-move toolbar controls to fit within 320px container, got ${JSON.stringify(docFlex)}`,
  );

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });

  const textarea = dialog.getByLabel('현재 페이지 텍스트');
  await textarea.fill('교정할 인식 텍스트');
  await dialog.locator('[data-photo-toggle]').click();

  const photoPanel = dialog.locator('[data-photo-panel]');
  await photoPanel.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-photo-image]');
    return Boolean(image?.complete && image.naturalWidth > 0);
  });

  assert.equal(await textarea.isVisible(), true);
  assert.equal(await dialog.getByRole('button', { name: '복사' }).isVisible(), true);
  assert.equal(await dialog.getByRole('button', { name: '텍스트 저장' }).isVisible(), true);
  assert.equal(await dialog.getByRole('button', { name: '수정 취소' }).isVisible(), true);

  const rects = await dialog.evaluate((el) => {
    const photo = el.querySelector('[data-photo-panel]').getBoundingClientRect();
    const text = el.querySelector('.ocr-correction-text').getBoundingClientRect();
    const viewport = el.querySelector('[data-photo-viewport]').getBoundingClientRect();
    return {
      photoBottom: photo.bottom,
      textTop: text.top,
      viewportHeight: viewport.height,
      dialogScrollWidth: el.scrollWidth,
      dialogClientWidth: el.clientWidth,
    };
  });
  assert.ok(
    rects.photoBottom <= rects.textTop + 2,
    `expected photo panel stacked above text editor, got ${JSON.stringify(rects)}`,
  );
  assert.ok(
    rects.viewportHeight >= 180 && rects.viewportHeight <= 300,
    `expected compact photo viewport height within 180..300px, got ${rects.viewportHeight}`,
  );
  assert.ok(
    rects.dialogScrollWidth <= rects.dialogClientWidth + 1,
    `expected no horizontal overflow inside OCR dialog (${rects.dialogScrollWidth} > ${rects.dialogClientWidth})`,
  );
  await assertNoHorizontalOverflow(page, '320px OCR dialog open');

  await textarea.scrollIntoViewIfNeeded();
  await textarea.focus();
  assert.equal(await textarea.evaluate((el) => document.activeElement === el), true);
  await textarea.fill('수정 완료된 텍스트');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText('텍스트를 저장했어요.').waitFor();

  await dialog.locator('[data-photo-toggle]').click();
  await photoPanel.waitFor({ state: 'hidden' });
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.locator('.back-link').click();
  await page.locator('.document-card').waitFor();
  await assertNoHorizontalOverflow(page, '320px library with document');

  assert.deepEqual(errors, []);
});
