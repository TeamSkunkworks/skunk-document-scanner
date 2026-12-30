import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function createFixtures(browser) {
  const page = await browser.newPage();
  try {
    const [single, book] = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 800;
      sheet.height = 600;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(90, 70, 620, 460);
      ctx.fillStyle = '#1d2d25';
      ctx.font = 'bold 44px sans-serif';
      ctx.fillText('SINGLE PAGE', 160, 260);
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
      ctx.fillText('LEFT PAGE', 120, 180);
      ctx.fillText('RIGHT PAGE', 590, 180);
      const bookUrl = sheet.toDataURL('image/png').split(',')[1];
      return [singleUrl, bookUrl];
    });
    return [
      { name: 'single.png', mimeType: 'image/png', buffer: Buffer.from(single, 'base64') },
      { name: 'book.png', mimeType: 'image/png', buffer: Buffer.from(book, 'base64') },
    ];
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-editor-unsaved-'));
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

async function assertBeforeUnload(page, dirty) {
  const prevented = await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert.equal(prevented, dirty);
}

async function dismissBeforeUnload(page, action) {
  const prompt = page.waitForEvent('dialog', { timeout: 7000 });
  await Promise.all([
    prompt.then(async (dialog) => {
      await dialog.dismiss();
      assert.equal(dialog.type(), 'beforeunload');
    }),
    action(),
  ]);
}

test('OCR correction warns on tab close only until the draft is discarded or saved', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const [fixture] = await createFixtures(browser);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, fixture);
  const openOcr = page.getByRole('button', { name: '문자 인식', exact: true });
  const dialog = page.getByRole('dialog');
  const text = dialog.getByLabel('현재 페이지 텍스트');
  await openOcr.click();
  await text.waitFor();
  await assertBeforeUnload(page, false);
  await text.click();
  await text.fill('저장하지 않은 교정');
  await assertBeforeUnload(page, true);
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));
  assert.equal(await text.inputValue(), '저장하지 않은 교정');

  await dialog.getByRole('button', { name: '수정 취소' }).click();
  await assertBeforeUnload(page, false);
  await text.fill('저장할 교정');
  await dialog.getByRole('button', { name: '텍스트 저장' }).click();
  await dialog.getByText(/^텍스트를 저장했어요\./).waitFor();
  await assertBeforeUnload(page, false);

  const prompts = [];
  page.on('dialog', async (prompt) => {
    prompts.push(prompt.type());
    await prompt.accept();
  });
  await page.reload();
  await openOcr.click();
  assert.equal(await text.inputValue(), '저장할 교정');
  assert.deepEqual(prompts, []);
});

test('editor closes immediately when unchanged or after saving, and guards unsaved edits across close paths', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const [singleFixture, bookFixture] = await createFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

  await importDocument(page, singleFixture);
  await page.getByRole('heading', { name: 'single' }).waitFor();
  const singleHash = await page.evaluate(() => location.hash);
  assert.match(singleHash, /^#doc=/);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('[data-discard-confirm]').isVisible(), false);
  await assertBeforeUnload(page, false);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await dialog.waitFor({ state: 'visible' });
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  assert.equal(await page.evaluate(() => location.hash), '');

  await page.getByRole('button', { name: /single/ }).click();
  await page.getByRole('heading', { name: 'single' }).waitFor();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const color = dialog.getByLabel('색상');
  const originalColor = await color.inputValue();
  await waitForPreviewRender(page, () => color.selectOption('gray'));
  await assertBeforeUnload(page, true);
  const cdp = await context.newCDPSession(page);
  await dismissBeforeUnload(page, () => cdp.send('Page.reload'));
  await cdp.detach();
  assert.equal(await color.inputValue(), 'gray');
  await color.selectOption(originalColor);
  await assertBeforeUnload(page, false);
  await color.selectOption('gray');
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await assertBeforeUnload(page, false);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await dialog.getByLabel('색상').inputValue(), 'gray');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await importDocument(page, bookFixture, { book: true });
  await page.getByRole('heading', { name: 'book' }).waitFor();
  const bookHash = await page.evaluate(() => location.hash);
  assert.match(bookHash, /^#doc=/);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const sideSelect = dialog.getByLabel('미리 볼 페이지');
  const filterSelect = dialog.getByLabel('색상');
  const topLeftHandle = dialog.getByRole('button', { name: '왼쪽 위 모서리' });
  const topLeftStyle = () => dialog.locator('[data-corner="0"]').evaluate((el) => el.style.left);
  const eraseButton = dialog.getByRole('button', { name: '가림 지우기' });
  const undoButton = dialog.getByRole('button', { name: '이 페이지에서 한 번 되돌리기' });
  const cropTab = dialog.getByRole('button', { name: '테두리', exact: true });
  const resultTab = dialog.getByRole('button', { name: '미리보기', exact: true });
  const keepEditing = dialog.getByRole('button', { name: '계속 편집' });
  const discardChanges = dialog.getByRole('button', { name: '변경 버리기' });
  const saveButton = dialog.getByRole('button', { name: '보정 저장' });
  const discardPrompt = dialog.locator('[data-discard-confirm]');

  const initialFilter = await filterSelect.inputValue();
  const initialLeft = await topLeftStyle();

  await waitForPreviewRender(page, () => sideSelect.selectOption('1'));
  await cropTab.click();
  await topLeftHandle.focus();
  await page.keyboard.press('ArrowRight');
  const movedLeft = await topLeftStyle();
  assert.notEqual(movedLeft, initialLeft);

  await waitForPreviewRender(page, () => filterSelect.selectOption('bw'));
  const resultCanvas = await waitForPreviewRender(page, () => eraseButton.click());
  assert.equal(await eraseButton.getAttribute('aria-pressed'), 'true');
  const box = await resultCanvas.boundingBox();
  assert.ok(box);
  await waitForPreviewRender(page, () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2));
  await page.waitForFunction(() => !document.querySelector('[data-undo]').disabled);

  const assertUnsavedStateIntact = async () => {
    assert.equal(await discardPrompt.isVisible(), false);
    assert.equal(await saveButton.isVisible(), true);
    assert.equal(await sideSelect.inputValue(), '1');
    assert.equal(await filterSelect.inputValue(), 'bw');
    assert.equal(await eraseButton.getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.locator('[data-erase-tools]').isVisible(), true);
    assert.equal(await resultTab.getAttribute('aria-pressed'), 'true');
    assert.equal(await undoButton.isDisabled(), false);
    assert.equal(await topLeftStyle(), movedLeft);
  };

  const assertPromptOpen = async () => {
    await discardPrompt.waitFor({ state: 'visible' });
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await saveButton.isVisible(), false);
    assert.equal(await keepEditing.isVisible(), true);
    assert.equal(await discardChanges.isVisible(), true);
    assert.equal(await dialog.getByRole('status').textContent(), '저장하지 않은 보정 내용이 있어요. 변경을 버리고 닫을까요?');
    assert.equal(await keepEditing.evaluate((el) => el === document.activeElement), true);
  };

  await dialog.getByRole('button', { name: '닫기' }).click();
  await assertPromptOpen();
  await keepEditing.click();
  await assertUnsavedStateIntact();
  assert.equal(await dialog.getByRole('button', { name: '닫기' }).evaluate((el) => el === document.activeElement), true);

  await filterSelect.focus();
  await page.keyboard.press('Escape');
  await assertPromptOpen();
  await dialog.getByRole('button', { name: '닫기' }).click();
  await assertPromptOpen();
  await keepEditing.click();
  await assertUnsavedStateIntact();
  assert.equal(await filterSelect.evaluate((el) => el === document.activeElement), true);

  await page.goBack();
  await assertPromptOpen();
  assert.equal(await page.evaluate(() => location.hash), bookHash);
  await keepEditing.click();
  await assertUnsavedStateIntact();
  assert.equal(await page.evaluate(() => location.hash), bookHash);

  await dialog.getByRole('button', { name: '닫기' }).click();
  await assertPromptOpen();
  await cropTab.click();
  assert.equal(await discardPrompt.isVisible(), false);
  assert.equal(await saveButton.isVisible(), true);
  assert.equal(await dialog.locator('.inline-message').textContent(), '');
  const emptyStatusBox = await dialog.locator('.inline-message').boundingBox();
  assert.ok(emptyStatusBox.width <= 1 && emptyStatusBox.height <= 1, `expected empty status to stay visually hidden, got ${JSON.stringify(emptyStatusBox)}`);
  await waitForPreviewRender(page, () => resultTab.click());

  await dialog.getByRole('button', { name: '닫기' }).click();
  await assertPromptOpen();
  await discardChanges.click();
  await assertBeforeUnload(page, false);
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => location.hash), bookHash);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await filterSelect.inputValue(), initialFilter);
  assert.equal(await topLeftStyle(), initialLeft);
  await waitForPreviewRender(page, () => sideSelect.selectOption('1'));
  await waitForPreviewRender(page, () => eraseButton.click());
  assert.equal(await undoButton.isDisabled(), true);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test('editor guards rotation, book split, straightening and keeps footer height unchanged when prompt is hidden on mobile', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const [, bookFixture] = await createFixtures(browser);
  const context = await browser.newContext({ viewport: { width: 375, height: 600 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await importDocument(page, bookFixture, { book: true });
  await page.getByRole('heading', { name: 'book' }).waitFor();
  const bookHash = await page.evaluate(() => location.hash);

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  const footerBox = await dialog.locator('.dialog-footer').boundingBox();
  const saveBox = await dialog.getByRole('button', { name: '보정 저장' }).boundingBox();
  const expectedFooterHeight = await dialog.locator('.dialog-footer').evaluate((footer) => {
    const style = getComputedStyle(footer);
    const save = footer.querySelector('[data-save]').getBoundingClientRect().height;
    return save + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
  });
  assert.ok(footerBox && saveBox && saveBox.y + saveBox.height <= 600);
  assert.ok(Math.abs(footerBox.height - expectedFooterHeight) < 0.5);

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  const initialPreviewSize = await dialog.locator('.result-stage canvas').evaluate((c) => [c.width, c.height]);

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '오른쪽으로 회전' }).click());
  await page.waitForFunction(
    ([width, height]) => {
      const canvas = document.querySelector('.result-stage canvas');
      return Boolean(canvas && (canvas.width !== width || canvas.height !== height));
    },
    initialPreviewSize,
  );
  const rotatedPreviewSize = await dialog.locator('.result-stage canvas').evaluate((c) => [c.width, c.height]);
  assert.notDeepEqual(rotatedPreviewSize, initialPreviewSize);
  await page.keyboard.press('Escape');
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  const keepBox = await dialog.getByRole('button', { name: '계속 편집' }).boundingBox();
  const discardBox = await dialog.getByRole('button', { name: '변경 버리기' }).boundingBox();
  assert.ok(keepBox && keepBox.x >= 0 && keepBox.x + keepBox.width <= 375 && keepBox.y + keepBox.height <= 600);
  assert.ok(discardBox && discardBox.x >= 0 && discardBox.x + discardBox.width <= 375 && discardBox.y + discardBox.height <= 600);
  await dialog.getByRole('button', { name: '변경 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  assert.deepEqual(
    await dialog.locator('.result-stage canvas').evaluate((c) => [c.width, c.height]),
    initialPreviewSize,
  );
  const splitSlider = dialog.getByLabel('책등 위치');
  const initialSplit = await splitSlider.evaluate((el) => el.valueAsNumber);
  await waitForPreviewRender(page, () => splitSlider.evaluate((el) => {
    el.value = '40';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }));
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '변경 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  await page.waitForFunction((expected) => {
    const el = document.querySelector('[data-split]');
    return el && Math.abs(el.valueAsNumber - expected) < 0.1;
  }, initialSplit);
  const straighten = dialog.getByLabel('책 곡면 펴기');
  const initialStraighten = await straighten.isChecked();
  await waitForPreviewRender(page, () => straighten.uncheck());
  await page.goBack();
  await dialog.locator('[data-discard-confirm]').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => location.hash), bookHash);
  await dialog.getByRole('button', { name: '변경 버리기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  assert.equal(await straighten.isChecked(), initialStraighten);
  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(errors, []);
  await context.close();
});
