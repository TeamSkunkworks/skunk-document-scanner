import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';
import { documentView } from '../src/views.js';
import { editorMarkup } from '../src/editor/markup.js';
import { icon } from '../src/ui.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function createFixture(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 800, 600);
      ctx.fillStyle = '#d02020';
      ctx.fillRect(120, 100, 60, 60);
      ctx.fillStyle = '#15231c';
      ctx.font = 'bold 54px Arial';
      ctx.fillText('PAN TOOLS PAGE', 120, 280);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    return { name: 'pan-tools.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64') };
  } finally {
    await page.close();
  }
}

async function setupPage(browser, origin, t) {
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
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors, externalRequests };
}

async function importFixtures(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function rectOf(locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
}

async function waitForPreviewRender(page, action) {
  const previous = await page.evaluateHandle(() => document.querySelector('.result-stage canvas'));
  try {
    await action();
    await page.waitForFunction(
      (oldCanvas) => Boolean(document.querySelector('.result-stage canvas') && document.querySelector('.result-stage canvas') !== oldCanvas),
      previous,
    );
  } finally {
    await previous.dispose();
  }
}

test('document and editor markup hide pan tools at 100% and label page order separately', () => {
  const selected = { id: 'p2', sourceId: 's2', side: 0, width: 800, height: 600, image: { tag: 'full2' }, thumbnail: { tag: 'thumb2' }, ocr: { text: '' } };
  const first = { id: 'p1', sourceId: 's1', side: 0, width: 800, height: 600, image: { tag: 'full1' }, thumbnail: { tag: 'thumb1' }, ocr: { text: '' } };
  const doc = { id: 'doc', title: '문서', updatedAt: 1, createdAt: 1, pages: [first, selected] };
  const html = documentView(doc, selected, (blob) => blob.tag);
  assert.ok(html.includes('data-pan-tools hidden'));
  assert.ok(html.includes('aria-label="확대한 페이지 이동"'));
  assert.ok(html.includes('aria-label="페이지 순서 이동"'));
  assert.ok(html.includes('<span>앞으로</span>'));
  assert.ok(html.includes('<span>뒤로</span>'));
  assert.ok(html.includes('title="페이지를 앞으로 이동"'));
  assert.ok(html.includes('title="페이지를 뒤로 이동"'));
  assert.ok(html.includes(icon('page-before')));
  assert.ok(html.includes(icon('page-after')));
  assert.ok(html.includes(icon('up')));
  const editorHtml = editorMarkup({ book: false, settings: { filter: 'auto', straighten: false }, side: 0 });
  assert.ok(editorHtml.includes('data-pan-tools hidden'));
  assert.ok(editorHtml.includes('aria-label="확대한 화면 이동"'));
});

test('pan tools stay hidden at 100%, appear when zoomed, and keep focus on return to fit', { timeout: 240_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-298-'));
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
  const fixture = await createFixture(browser);
  const secondFixture = { ...fixture, name: 'pan-tools-2.png' };

  await t.test('document view hides pan tools at 100% and separates page order controls', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub);
    await importFixtures(page, [fixture, secondFixture]);
    const level = page.locator('[data-zoom-level]');
    const panTools = page.locator('[data-pan-tools]');
    const panUp = page.getByRole('button', { name: '위로 이동', exact: true });
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await panTools.getAttribute('hidden'), '');
    assert.equal(await page.locator('[data-action="pan-up"]').isDisabled(), true);
    const orderGroup = page.getByRole('group', { name: '페이지 순서 이동' });
    assert.equal(await orderGroup.isVisible(), true);
    assert.match(await page.locator('[data-action="move-before"]').textContent(), /앞으로/);
    assert.match(await page.locator('[data-action="move-after"]').textContent(), /뒤로/);
    assert.equal(await page.getByRole('button', { name: '페이지를 앞으로 이동' }).isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: '페이지를 뒤로 이동' }).isEnabled(), false);
    const iconMarkup = await page.evaluate(() => ({
      move: document.querySelector('[data-action="move-before"] svg')?.innerHTML,
      pan: document.querySelector('[data-action="pan-up"] svg')?.innerHTML,
    }));
    assert.ok(iconMarkup.move);
    assert.notEqual(iconMarkup.move, iconMarkup.pan);

    await page.getByRole('button', { name: '확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    assert.equal(await panUp.isEnabled(), true);
    const beforePan = await rectOf(page.locator('.page-preview img'));
    await page.getByRole('button', { name: '아래로 이동', exact: true }).click();
    const afterPan = await rectOf(page.locator('.page-preview img'));
    assert.ok(Math.abs(afterPan.y - (beforePan.y + 56)) < 6);

    await panUp.focus();
    await page.locator('[data-page-viewport]').evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 600, bubbles: true, cancelable: true }));
    });
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.action), 'zoom-in');

    await page.getByRole('button', { name: '확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    await panUp.focus();
    await page.getByRole('button', { name: /화면 맞춤/ }).click();
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.action), 'zoom-in');
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('editor hides pan tools per tab and keeps focus when fitting', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub);
    await importFixtures(page, [fixture]);
    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('색상').selectOption('color');
    await dialog.getByRole('button', { name: '전체 사진' }).click();
    const level = dialog.locator('[data-zoom-level]');
    const panTools = dialog.locator('[data-pan-tools]');
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);

    await dialog.getByRole('button', { name: '확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: '아래로 이동', exact: true }).isEnabled(), true);

    await dialog.locator('[data-pan="0,1"]').focus();
    await dialog.getByRole('button', { name: /화면 맞춤/ }).click();
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await dialog.evaluate(() => document.activeElement?.hasAttribute('data-zoom-in')), true);

    await dialog.getByRole('button', { name: '확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    await waitForPreviewRender(page, () => dialog.getByRole('button', { name: '미리보기', exact: true }).click());
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    await dialog.getByRole('button', { name: '테두리', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });

  await t.test('OCR photo hides pan tools at 100% and keeps focus when fitting', async (sub) => {
    const { page, errors, externalRequests } = await setupPage(browser, origin, sub);
    await importFixtures(page, [fixture]);
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '현재 페이지 사진 보기' }).click();
    await dialog.locator('[data-photo-panel]').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-photo-image]');
      return Boolean(image?.complete && image.naturalWidth > 0);
    });
    const level = dialog.locator('[data-photo-zoom-level]');
    const panTools = dialog.locator('[data-pan-tools]');
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await dialog.locator('[data-photo-pan="down"]').isDisabled(), true);

    await dialog.getByRole('button', { name: '사진 확대', exact: true }).click();
    assert.equal(await level.textContent(), '150%');
    assert.equal(await panTools.isVisible(), true);
    const image = dialog.locator('[data-photo-image]');
    const beforePan = await rectOf(image);
    await dialog.getByRole('button', { name: '사진 아래로 이동', exact: true }).click();
    const afterPan = await rectOf(image);
    assert.ok(Math.abs(afterPan.y - (beforePan.y + 56)) < 6);

    await dialog.locator('[data-photo-pan="up"]').focus();
    await dialog.getByRole('button', { name: '사진 화면 맞춤' }).click();
    assert.equal(await level.textContent(), '100%');
    assert.equal(await panTools.isVisible(), false);
    assert.equal(await dialog.evaluate(() => document.activeElement?.hasAttribute('data-photo-zoom-in')), true);
    assert.deepEqual(externalRequests, []);
    assert.deepEqual(errors, []);
  });
});
