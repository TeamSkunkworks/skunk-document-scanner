import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createFixtures(browser) {
  const page = await browser.newPage();
  try {
    const [single, book] = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 800;
      sheet.height = 520;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#243d34';
      ctx.fillRect(0, 0, 800, 520);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(80, 60, 640, 400);
      ctx.fillStyle = '#d12f2f';
      ctx.fillRect(120, 90, 150, 90);
      ctx.fillStyle = '#1c5cd6';
      ctx.fillRect(540, 310, 140, 100);
      ctx.fillStyle = '#1d2d25';
      ctx.font = 'bold 42px sans-serif';
      ctx.fillText('TOP LEFT', 130, 250);
      const singleUrl = sheet.toDataURL('image/png').split(',')[1];

      sheet.width = 1040;
      sheet.height = 690;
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
      ctx.fillText('LEFT', 140, 200);
      ctx.fillText('RIGHT', 640, 200);
      const bookUrl = sheet.toDataURL('image/png').split(',')[1];
      return [singleUrl, bookUrl];
    });
    return {
      single: { name: 'single.png', mimeType: 'image/png', buffer: Buffer.from(single, 'base64') },
      book: { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(book, 'base64') },
    };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-302-'));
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

async function importDocument(page, fixture, { book = false } = {}) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  if (book) await dialog.getByText('책 · 두 장', { exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: book ? '완료 · 2장' : '완료 · 1장' }).click();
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

async function canvasInfo(canvas) {
  return canvas.evaluate((el) => {
    const ctx = el.getContext('2d');
    const sample = (fx, fy) => {
      const x = Math.max(0, Math.min(el.width - 1, Math.round(el.width * fx)));
      const y = Math.max(0, Math.min(el.height - 1, Math.round(el.height * fy)));
      const d = ctx.getImageData(x, y, 1, 1).data;
      return [d[0], d[1], d[2]];
    };
    return {
      width: el.width,
      height: el.height,
      topLeft: sample(0.18, 0.18),
      bottomLeft: sample(0.18, 0.82),
      topRight: sample(0.82, 0.18),
      bottomRight: sample(0.82, 0.82),
      dataUrl: el.toDataURL('image/png'),
    };
  });
}

async function assertBeforeUnload(page, dirty) {
  const prevented = await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(prevented, dirty);
}

function rectsOverlap(a, b, epsilon = 0.5) {
  return (
    a.left < b.right - epsilon
    && a.right > b.left + epsilon
    && a.top < b.bottom - epsilon
    && a.bottom > b.top + epsilon
  );
}

function isReddish([r, g, b]) {
  return r > 150 && r - g > 60 && r - b > 60;
}

function colorDiff(a, b) {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

test('issue #302: left rotation rotates counter-clockwise, cancels right rotation, and preserves erasures', async (t) => {
  const { browser, origin } = await startApp(t);
  const { single } = await createFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, single);
  await page.getByRole('heading', { name: 'single' }).waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });

  const resetButton = dialog.getByRole('button', { name: '원래대로 되돌리기' });
  const rotateLeftButton = dialog.getByRole('button', { name: '왼쪽으로 회전' });
  const rotateRightButton = dialog.getByRole('button', { name: '오른쪽으로 회전' });

  assert.equal(await resetButton.isDisabled(), true);
  assert.equal(await rotateLeftButton.locator('svg').count(), 1);
  assert.equal(await rotateRightButton.locator('svg').count(), 1);
  assert.notEqual(
    await rotateLeftButton.locator('svg path').getAttribute('d'),
    await rotateRightButton.locator('svg path').getAttribute('d'),
  );

  const initialCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기' }).click());
  const initialInfo = await canvasInfo(initialCanvas);
  assert.ok(initialInfo.width > initialInfo.height);
  assert.equal(isReddish(initialInfo.topLeft), true);

  const leftCanvas = await waitForPreviewRender(page, () => rotateLeftButton.click());
  const leftInfo = await canvasInfo(leftCanvas);
  assert.ok(leftInfo.height > leftInfo.width);
  assert.equal(isReddish(leftInfo.bottomLeft), true);
  assert.equal(await resetButton.isDisabled(), false);
  await assertBeforeUnload(page, true);

  const backCanvas = await waitForPreviewRender(page, () => rotateRightButton.click());
  const backInfo = await canvasInfo(backCanvas);
  assert.equal(backInfo.width, initialInfo.width);
  assert.equal(backInfo.height, initialInfo.height);
  assert.equal(isReddish(backInfo.topLeft), true);
  assert.equal(await resetButton.isDisabled(), true);
  await assertBeforeUnload(page, false);

  await dialog.getByRole('button', { name: '가림 지우기' }).click();
  await dialog.locator('[data-erase-x]').fill('18');
  await dialog.locator('[data-erase-y]').fill('18');
  await dialog.locator('[data-radius]').fill('15');
  const erasedCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '선택 위치 지우기' }).click());
  const erasedInfo = await canvasInfo(erasedCanvas);
  assert.ok(colorDiff(erasedInfo.topLeft, initialInfo.topLeft) > 80);

  const rotatedErasedCanvas = await waitForPreviewRender(page, () => rotateLeftButton.click());
  const rotatedErasedInfo = await canvasInfo(rotatedErasedCanvas);
  assert.ok(rotatedErasedInfo.height > rotatedErasedInfo.width);
  assert.ok(colorDiff(rotatedErasedInfo.bottomLeft, leftInfo.bottomLeft) > 80);
  assert.equal(await dialog.getByRole('button', { name: '이 페이지에서 한 번 되돌리기' }).isDisabled(), false);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.getByRole('button', { name: '변경 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('issue #302: reset button restores initial settings, clears dirty state, and announces to screen readers', async (t) => {
  const { browser, origin } = await startApp(t);
  const { single } = await createFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, single);
  await page.getByRole('heading', { name: 'single' }).waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });

  const resetButton = dialog.getByRole('button', { name: '원래대로 되돌리기' });
  const filterSelect = dialog.locator('#scan-filter');
  const statusRegion = dialog.locator('[data-editor-status]');

  assert.equal(await resetButton.isDisabled(), true);
  const initialFilter = await filterSelect.inputValue();
  const initialCanvas = await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기' }).click());
  const initialInfo = await canvasInfo(initialCanvas);

  await waitForPreviewRender(page, () => filterSelect.selectOption('bw'));
  assert.equal(await resetButton.isDisabled(), false);
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '왼쪽으로 회전' }).click());
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기' }).click());
  await dialog.getByRole('button', { name: '가림 지우기' }).click();
  await dialog.locator('[data-erase-x]').fill('18');
  await dialog.locator('[data-erase-y]').fill('18');
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '선택 위치 지우기' }).click());
  await dialog.locator('input[name="edit-mode"][value="book"]').locator('..').click();
  await dialog.locator('[data-book-controls]').waitFor({ state: 'visible' });
  await dialog.locator('[data-mode-note]').waitFor({ state: 'visible' });
  assert.equal(await resetButton.isDisabled(), false);
  await assertBeforeUnload(page, true);

  const restoredCanvas = await waitForPreviewRender(page, () => resetButton.click());
  const restoredInfo = await canvasInfo(restoredCanvas);

  assert.equal(await resetButton.isDisabled(), true);
  assert.equal(await dialog.locator('[data-tab="result"]').evaluate((el) => document.activeElement === el), true);
  assert.equal(await filterSelect.inputValue(), initialFilter);
  assert.equal(await dialog.locator('input[name="edit-mode"][value="document"]').isChecked(), true);
  assert.equal(await dialog.locator('[data-book-controls]').isHidden(), true);
  assert.equal(await dialog.locator('[data-mode-note]').isHidden(), true);
  assert.equal(await dialog.getByRole('button', { name: '이 페이지에서 한 번 되돌리기' }).isDisabled(), true);
  assert.equal(restoredInfo.width, initialInfo.width);
  assert.equal(restoredInfo.height, initialInfo.height);
  assert.equal(restoredInfo.dataUrl, initialInfo.dataUrl);
  assert.equal(await statusRegion.textContent(), '보정 설정을 처음 상태로 되돌렸어요.');
  await assertBeforeUnload(page, false);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('issue #302: reset restores book-mode split, straighten, and side controls', async (t) => {
  const { browser, origin } = await startApp(t);
  const { book } = await createFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, book, { book: true });
  await page.getByRole('heading', { name: 'book' }).waitFor();

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });

  const splitInput = dialog.locator('[data-split]');
  const straightenInput = dialog.locator('[data-straighten]');
  const sideSelect = dialog.locator('[data-side]');
  const resetButton = dialog.getByRole('button', { name: '원래대로 되돌리기' });

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기' }).click());
  const initialSplit = await splitInput.evaluate((el) => el.valueAsNumber);
  const initialStraighten = await straightenInput.isChecked();
  const initialSide = await sideSelect.inputValue();

  await waitForPreviewRender(page, () => sideSelect.selectOption(initialSide === '0' ? '1' : '0'));
  await waitForPreviewRender(page, () => straightenInput.click());
  await waitForPreviewRender(page, () => splitInput.evaluate((el) => {
    el.valueAsNumber = 35;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }));

  assert.equal(await resetButton.isDisabled(), false);
  await waitForPreviewRender(page, () => resetButton.click());

  assert.equal(await resetButton.isDisabled(), true);
  assert.equal(await dialog.locator('[data-tab="result"]').evaluate((el) => document.activeElement === el), true);
  assert.equal(await sideSelect.inputValue(), initialSide);
  assert.equal(await straightenInput.isChecked(), initialStraighten);
  const restoredSplit = await splitInput.evaluate((el) => el.valueAsNumber);
  assert.ok(Math.abs(restoredSplit - initialSplit) < 0.01, `expected split ${initialSplit}, got ${restoredSplit}`);
  await assertBeforeUnload(page, false);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
});

test('issue #302: rotate and reset buttons do not overlap on mobile or desktop viewports', async (t) => {
  const { browser, origin } = await startApp(t);
  const { single } = await createFixtures(browser);

  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
    { width: 1280, height: 800 },
  ]) {
    await t.test(`${viewport.width}x${viewport.height}`, async (t) => {
      const context = await browser.newContext({ viewport });
      t.after(() => context.close());
      const page = await context.newPage();
      page.setDefaultTimeout(7000);

      await page.goto(origin);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
      await importDocument(page, single);
      await page.getByRole('heading', { name: 'single' }).waitFor();

      await page.getByRole('button', { name: '자르기 · 보정' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ state: 'visible' });

      const checkLayout = async (label) => {
        const result = await dialog.locator('.edit-controls').evaluate((container) => {
          const cRect = container.getBoundingClientRect();
          const toBox = (el) => {
            const r = el.getBoundingClientRect();
            return { label: el.textContent.trim().slice(0, 20), left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          };
          const pairs = [...container.querySelectorAll('.edit-pair')].map((pair) => [...pair.querySelectorAll('button')].map(toBox));
          const children = [...container.children]
            .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
            .map(toBox);
          const buttons = [...container.querySelectorAll('button')]
            .filter((el) => el.getClientRects().length > 0 && !el.closest('[hidden]'))
            .map(toBox);
          return {
            containerRight: cRect.right,
            children,
            pairs,
            buttons,
          };
        });

        for (const box of result.buttons) {
          assert.ok(box.right <= result.containerRight + 1, `${label}: button "${box.label}" overflows container right`);
        }
        for (let i = 0; i < result.children.length; i += 1) {
          for (let j = i + 1; j < result.children.length; j += 1) {
            assert.equal(rectsOverlap(result.children[i], result.children[j]), false, `${label}: child "${result.children[i].label}" overlaps "${result.children[j].label}"`);
          }
        }
        for (const pair of result.pairs) {
          for (let i = 0; i < pair.length; i += 1) {
            for (let j = i + 1; j < pair.length; j += 1) {
              assert.equal(rectsOverlap(pair[i], pair[j]), false, `${label}: pair "${pair[i].label}" overlaps "${pair[j].label}"`);
            }
          }
        }
      };

      await checkLayout(`${viewport.width}x${viewport.height} initial`);
      await dialog.locator('input[name="edit-mode"][value="book"]').locator('..').click();
      await dialog.locator('[data-book-controls]').waitFor({ state: 'visible' });
      await checkLayout(`${viewport.width}x${viewport.height} book mode`);

      await dialog.getByRole('button', { name: '닫기' }).click();
      await dialog.getByRole('button', { name: '변경 버리기' }).click();
      await dialog.waitFor({ state: 'hidden' });
    });
  }
});
