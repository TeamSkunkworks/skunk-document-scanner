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

async function startBuiltApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-37-'));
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

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });

  await page.goto(origin);
  return { page, errors, externalRequests };
}

async function createMarkerFixture(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#d02020';
    ctx.fillRect(220, 160, 40, 40);
    ctx.fillStyle = '#2040d0';
    ctx.fillRect(540, 400, 40, 40);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return { name: 'a11y-markers.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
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

async function countCanvasColors(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const canvas = document.createElement('canvas');
    canvas.width = el.naturalWidth || el.width;
    canvas.height = el.naturalHeight || el.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(el, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 170 && g < 80 && b < 80) red++;
      if (b > 170 && r < 80 && g < 80) blue++;
    }
    return { red, blue, width: canvas.width, height: canvas.height };
  });
}

test('eraser supports keyboard positioning, apply, undo, and save without pointer clicks on canvas', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const eraseToggle = dialog.getByRole('button', { name: '가림 지우기' });
  await eraseToggle.focus();
  await waitForPreviewRender(page, () => page.keyboard.press('Enter'));

  const status = dialog.locator('[data-editor-status]');
  assert.match(await status.textContent(), /가림 지우기 모드를 켰습니다/);

  const target = dialog.locator('[data-erase-target]');
  assert.equal(await target.getAttribute('aria-description'), '가로 50%, 세로 50%');
  assert.equal(await target.getAttribute('aria-valuetext'), null);
  await target.focus();
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowUp');
  }

  assert.equal(await dialog.getByLabel('가로 위치 (%)').inputValue(), '30');
  assert.equal(await dialog.getByLabel('세로 위치 (%)').inputValue(), '30');
  assert.equal(await target.getAttribute('aria-description'), '가로 30%, 세로 30%');
  assert.match(await status.textContent(), /가로 30%, 세로 30%/);

  await waitForPreviewRender(page, () => page.keyboard.press('Enter'));
  assert.match(await status.textContent(), /지웠습니다/);

  const afterKeyErase = await countCanvasColors(page, '.result-stage canvas');
  assert.equal(afterKeyErase.red, 0);
  assert.ok(afterKeyErase.blue > 300);

  const undoButton = dialog.getByRole('button', { name: '이 페이지에서 한 번 되돌리기' });
  await undoButton.focus();
  await waitForPreviewRender(page, () => page.keyboard.press('Enter'));
  assert.match(await status.textContent(), /되돌렸습니다/);

  const afterUndo = await countCanvasColors(page, '.result-stage canvas');
  assert.ok(afterUndo.red > 300);

  await dialog.getByLabel('가로 위치 (%)').fill('30');
  await dialog.getByLabel('세로 위치 (%)').fill('30');
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '선택 위치 지우기' }).click());

  const saveButton = dialog.getByRole('button', { name: '보정 저장' });
  await saveButton.focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.locator('.page-view img').waitFor();

  const saved = await countCanvasColors(page, '.page-view img');
  assert.equal(saved.red, 0);
  assert.ok(saved.blue > 500);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('crop corners support drag-free tap selection and directional nudging while preserving keyboard and drag', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await dialog.getByRole('button', { name: '테두리', exact: true }).click();

  const status = dialog.locator('[data-editor-status]');

  for (const [index, name] of ['왼쪽 위', '오른쪽 위', '오른쪽 아래', '왼쪽 아래'].entries()) {
    await dialog.getByRole('button', { name: `${name} 모서리` }).click();
    assert.equal(await dialog.locator(`[data-corner="${index}"]`).getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.locator(`[data-select-corner="${index}"]`).getAttribute('aria-pressed'), 'true');
    assert.match(await status.textContent(), new RegExp(`${name} 모서리 선택됨`));
  }

  await dialog.getByRole('button', { name: '오른쪽 아래', exact: true }).click();
  for (let i = 0; i < 20; i++) {
    await dialog.getByRole('button', { name: '왼쪽, 선택한 모서리 이동' }).click();
    await dialog.getByRole('button', { name: '위, 선택한 모서리 이동' }).click();
  }
  assert.match(await status.textContent(), /오른쪽 아래 모서리 위치 가로 60%, 세로 60%/);

  const topLeftHandle = dialog.getByRole('button', { name: '왼쪽 위 모서리' });
  await topLeftHandle.focus();
  await page.keyboard.press('Shift+ArrowRight');
  assert.match(await status.textContent(), /왼쪽 위 모서리 위치 가로 4%, 세로 0%/);

  const topRightHandle = dialog.getByRole('button', { name: '오른쪽 위 모서리' });
  const handleBox = await topRightHandle.boundingBox();
  assert.ok(handleBox);
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2 - 20, handleBox.y + handleBox.height / 2 + 20, { steps: 3 });
  await page.mouse.up();

  await dialog.getByRole('button', { name: '보정 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('보정을 저장했어요.', { exact: true }).waitFor();
  await page.locator('.page-view img').waitFor();

  const saved = await countCanvasColors(page, '.page-view img');
  assert.ok(saved.red > 300);
  assert.equal(saved.blue, 0);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('eraser apply stays disabled until the current preview is visible and both coordinates are valid', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('색상').selectOption('color');
  await dialog.getByRole('button', { name: '전체 사진' }).click();

  const apply = dialog.getByRole('button', { name: '선택 위치 지우기' });
  const xInput = dialog.getByLabel('가로 위치 (%)');
  const yInput = dialog.getByLabel('세로 위치 (%)');
  const status = dialog.locator('[data-editor-status]');
  const target = dialog.locator('[data-erase-target]');

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  assert.equal(await apply.isDisabled(), false);
  assert.equal(await xInput.isDisabled(), false);
  assert.equal(await yInput.isDisabled(), false);

  const before = await countCanvasColors(page, '.result-stage canvas');
  await xInput.fill('');
  assert.equal(await xInput.inputValue(), '');
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await target.getAttribute('aria-description'), '가로 비어 있음, 세로 50%');
  await target.focus();
  await page.keyboard.press('Enter');
  assert.match(await status.textContent(), /0에서 100 사이/);
  const afterRejected = await countCanvasColors(page, '.result-stage canvas');
  assert.equal(afterRejected.red, before.red);

  await xInput.fill('150');
  assert.equal(await xInput.inputValue(), '150');
  assert.equal(await apply.isDisabled(), true);
  assert.match(await target.getAttribute('aria-description'), /150%는 사용할 수 없음/);

  await xInput.fill('30');
  await yInput.fill('30');
  assert.equal(await apply.isDisabled(), false);
  assert.equal(await target.getAttribute('aria-description'), '가로 30%, 세로 30%');

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  assert.equal(await dialog.locator('.result-stage').isHidden(), true);
  assert.equal(await page.locator('.result-sheet canvas').count(), 1);
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await xInput.isDisabled(), true);
  assert.equal(await yInput.isDisabled(), true);

  await dialog.getByRole('button', { name: '오른쪽 아래', exact: true }).click();
  await dialog.getByRole('button', { name: '오른쪽 아래 모서리' }).focus();
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowUp');
  }
  await dialog.getByRole('button', { name: '미리보기', exact: true }).click();
  await page.waitForFunction(() => (document.querySelector('.inline-message')?.textContent ?? '').includes('모서리'));
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await xInput.isDisabled(), true);
  assert.equal(await page.locator('.result-sheet canvas').count(), 0);
  assert.deepEqual(errors, []);

  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  await xInput.fill('30');
  await yInput.fill('30');
  assert.equal(await apply.isDisabled(), false);
  assert.equal(await xInput.isDisabled(), false);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

async function assertAccessibleCanvas(dialog, selector, name) {
  const img = dialog.getByRole('img', { name, exact: true });
  await img.waitFor();
  assert.equal(await img.count(), 1);
  assert.equal(await img.evaluate((el, sel) => el.matches(sel), selector), true);
}

test('editor canvases expose role="img" and dynamic Korean aria-label across modes, book sides, and reset', { timeout: 45_000 }, async (t) => {
  const { page, errors, externalRequests } = await startBuiltApp(t);
  const fixture = await createMarkerFixture(page);

  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importDialog = page.getByRole('dialog');
  await importDialog.locator('input[type=file]').setInputFiles(fixture);
  await importDialog.getByRole('button', { name: '완료 · 1장' }).click();
  await importDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const dialog = page.getByRole('dialog');
  const status = dialog.locator('[data-editor-status]');

  await assertAccessibleCanvas(dialog, '.source-sheet canvas', '자르기용 원본 사진');

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기');

  await waitForPreviewRender(page, () => dialog.getByRole('radio', { name: '책 · 두 장' }).click());
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기 (왼쪽 페이지)');

  await waitForPreviewRender(page, () => dialog.getByLabel('미리 볼 페이지').selectOption('1'));
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기 (오른쪽 페이지)');
  assert.equal(await status.textContent(), '오른쪽 페이지 미리보기로 전환했습니다.');

  await waitForPreviewRender(page, () => dialog.getByLabel('미리 볼 페이지').selectOption('0'));
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기 (왼쪽 페이지)');
  assert.equal(await status.textContent(), '왼쪽 페이지 미리보기로 전환했습니다.');

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await assertAccessibleCanvas(dialog, '.source-sheet canvas', '자르기용 원본 사진 (책 펼친 면)');

  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '원래대로 되돌리기' }).click());
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기');

  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await assertAccessibleCanvas(dialog, '.source-sheet canvas', '자르기용 원본 사진');

  await dialog.getByRole('button', { name: '오른쪽 아래', exact: true }).click();
  await dialog.getByRole('button', { name: '오른쪽 아래 모서리' }).focus();
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Shift+ArrowUp');
  }
  await dialog.getByRole('button', { name: '미리보기', exact: true }).click();
  await page.waitForFunction(() => (document.querySelector('.inline-message')?.textContent ?? '').includes('모서리'));
  assert.equal(await dialog.locator('.result-sheet canvas').count(), 0);
  assert.equal(await dialog.getByRole('img').count(), 0);

  await dialog.getByRole('button', { name: '전체 사진' }).click();
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
  await assertAccessibleCanvas(dialog, '.result-sheet canvas', '보정 결과 미리보기');

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
