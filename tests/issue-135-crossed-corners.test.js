import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { fullCorners, isValidCorners } from '../src/vision.js';

test('isValidCorners accepts a normal boundary and rejects crossed, reversed, out-of-range, and incomplete corners', () => {
  const source = { width: 800, height: 600 };
  assert.equal(isValidCorners(source, fullCorners()), true);
  assert.equal(isValidCorners(source, [{ x: 0, y: 0 }, { x: 0.2, y: 0.8 }, { x: 1, y: 1 }, { x: 0, y: 1 }]), false);
  assert.equal(isValidCorners(source, [...fullCorners()].reverse()), false);
  assert.equal(isValidCorners(source, [{ x: -0.1, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]), false);
  assert.equal(isValidCorners(source, [{ x: 0, y: 0 }, { x: Number.NaN, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]), false);
  assert.equal(isValidCorners(source, [{ x: 0, y: 0 }]), false);
  assert.equal(isValidCorners(source, null), false);
});

async function createFixture(browser) {
  const page = await browser.newPage();
  try {
    const sheet = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#263e36';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#faf8f0';
      ctx.fillRect(90, 70, 620, 460);
      ctx.fillStyle = '#1d2d25';
      ctx.font = 'bold 44px sans-serif';
      ctx.fillText('CROSSED PAGE', 160, 260);
      ctx.fillStyle = '#d02020';
      ctx.fillRect(220, 160, 40, 40);
      return { name: 'crossed.png', data: canvas.toDataURL('image/png').split(',')[1] };
    });
    return { name: sheet.name, mimeType: 'image/png', buffer: Buffer.from(sheet.data, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-135-'));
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

async function openScenario(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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

async function importDocument(page, file) {
  const heroImport = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  if (await heroImport.isVisible()) await heroImport.click();
  else await page.getByRole('button', { name: '사진 추가' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(file);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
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

async function applyErasure(page, dialog) {
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '가림 지우기' }).click());
  await dialog.getByLabel('가로 위치 (%)').fill('30');
  await dialog.getByLabel('세로 위치 (%)').fill('30');
  await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '선택 위치 지우기' }).click());
  assert.match(await dialog.locator('[data-editor-status]').textContent(), /지웠습니다/);
}

async function crossTopRightCorner(page, dialog) {
  await dialog.getByRole('button', { name: '테두리', exact: true }).click();
  await dialog.getByRole('button', { name: '오른쪽 위 모서리' }).focus();
  for (let i = 0; i < 20; i++) await page.keyboard.press('Shift+ArrowLeft');
  for (let i = 0; i < 20; i++) await page.keyboard.press('Shift+ArrowDown');
  assert.match(await dialog.locator('[data-editor-status]').textContent(), /오른쪽 위 모서리 위치 가로 20%, 세로 80%/);
}

async function fixCorners(dialog) {
  await dialog.getByRole('button', { name: '전체 사진' }).click();
}

async function assertBoundaryGuidance(page, dialog) {
  await page.waitForFunction(() => (document.querySelector('.inline-message')?.textContent ?? '').includes('교차하지 않게'));
  assert.match(await dialog.locator('.inline-message').textContent(), /먼저 테두리 네 모서리가 서로 교차하지 않게 맞춰 주세요/);
  const status = await dialog.locator('[data-editor-status]').textContent();
  assert.match(status, /먼저 테두리 네 모서리가 서로 교차하지 않게 맞춰 주세요/);
  assert.equal(await dialog.locator('.crop-stage').isVisible(), true);
  assert.equal(await dialog.locator('.result-stage').isHidden(), true);
  assert.equal(await dialog.isVisible(), true);
  return status;
}

async function saveWithModeConfirm(page, dialog) {
  await dialog.getByRole('button', { name: '보정 저장' }).click();
  const confirmPanel = dialog.locator('[data-mode-confirm]');
  await confirmPanel.waitFor({ state: 'visible' });
  await dialog.locator('[data-mode-apply]').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('스캔 유형을 바꿔 저장했어요.', { exact: true }).waitFor();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^2페이지/ }).count(), 1);
}

test('crossed corners with an erasure keep document mode and guidance, then the same type change and save succeed after fixing corners', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, fixture);
  await page.getByRole('heading', { name: 'crossed' }).waitFor();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');
  assert.equal(await editor.locator('input[name="edit-mode"][value="document"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isHidden(), true);

  await editor.getByRole('button', { name: '전체 사진' }).click();
  await applyErasure(page, editor);
  await crossTopRightCorner(page, editor);

  await editor.getByText('책 · 두 장', { exact: true }).click();
  await assertBoundaryGuidance(page, editor);
  assert.equal(await editor.locator('input[name="edit-mode"][value="document"]').isChecked(), true);
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), false);
  assert.equal(await editor.locator('[data-book-controls]').isHidden(), true);
  assert.deepEqual(errors, []);

  await fixCorners(editor);
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);
  assert.match(await editor.locator('[data-editor-status]').textContent(), /책 모드로 바꿔/);

  await saveWithModeConfirm(page, editor);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});

test('crossed corners with an erasure keep spread rotation unchanged, then the same rotation and save succeed after fixing corners', { timeout: 90_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const fixture = await createFixture(browser);
  const { page, errors, externalRequests } = await openScenario(browser, origin, t);

  await importDocument(page, fixture);
  await page.getByRole('heading', { name: 'crossed' }).waitFor();
  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editor = page.getByRole('dialog');

  await editor.getByRole('button', { name: '전체 사진' }).click();
  await applyErasure(page, editor);
  await waitForPreviewRender(page, () => editor.getByText('책 · 두 장', { exact: true }).click());
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);

  await crossTopRightCorner(page, editor);

  await editor.getByRole('button', { name: '펼친 면 회전' }).click();
  const statusAfterFailure = await assertBoundaryGuidance(page, editor);
  assert.doesNotMatch(statusAfterFailure, /가로 책등을 세운 뒤 나눕니다|원래 방향으로 나눕니다/);
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);
  assert.deepEqual(errors, []);

  await fixCorners(editor);
  await waitForPreviewRender(page, () => editor.getByRole('button', { name: '펼친 면 회전' }).click());
  assert.match(await editor.locator('[data-editor-status]').textContent(), /가로 책등을 세운 뒤 나눕니다/);
  assert.equal(await editor.locator('input[name="edit-mode"][value="book"]').isChecked(), true);
  assert.equal(await editor.locator('[data-book-controls]').isVisible(), true);

  await saveWithModeConfirm(page, editor);

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
