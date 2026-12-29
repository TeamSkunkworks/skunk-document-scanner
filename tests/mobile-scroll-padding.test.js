import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

const FOCUS_RING_OUTSET = 5;

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-mobile-scroll-padding-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function openPage(browser, origin, t, viewport) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('data:') && !url.startsWith('blob:') && new URL(url).origin !== origin) externalRequests.push(url);
  });
  await page.goto(origin);
  return { page, errors, externalRequests };
}

async function makeFixture(page, index) {
  const colors = ['#c0392b', '#2471a3', '#1e8449', '#7d3c98', '#b7950b', '#935116'];
  const base64 = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = fill;
    ctx.fillRect(40, 40, 160, 100);
    return canvas.toDataURL('image/png').split(',')[1];
  }, colors[index % colors.length]);
  return { name: `doc-${index + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

async function importDocument(page, fixtureCount, indexOffset = 0) {
  const importButton = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  await importButton.click();
  const dialog = page.getByRole('dialog');
  const fixtures = [];
  for (let i = 0; i < fixtureCount; i += 1) fixtures.push(await makeFixture(page, indexOffset + i));
  await dialog.locator('input[type=file]').setInputFiles(fixtures);
  await dialog.getByRole('button', { name: `완료 · ${fixtureCount}장` }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.page-view img').waitFor();
}

async function assertFocusedControlNotObscured(page, label) {
  const state = await page.evaluate(() => {
    const active = document.activeElement;
    const nav = document.querySelector('.mobile-nav');
    const workspace = document.querySelector('#workspace');
    if (!active || !nav || !workspace) return null;
    if (!workspace.contains(active)) return { inWorkspace: false };
    const rect = active.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    return {
      inWorkspace: true,
      tag: active.tagName.toLowerCase(),
      className: active.className,
      text: (active.textContent || '').trim().slice(0, 40),
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      navTop: navRect.top,
      scrollY: window.scrollY,
    };
  });
  if (!state || !state.inWorkspace) return false;
  assert.ok(
    state.bottom + FOCUS_RING_OUTSET <= state.navTop + 1,
    `${label}: focused <${state.tag} class="${state.className}"> ("${state.text}") bottom+ring (${state.bottom + FOCUS_RING_OUTSET}) overlaps .mobile-nav top (${state.navTop})`,
  );
  return true;
}

async function traverseWorkspaceWithKeyboard(page, label) {
  await page.evaluate(() => window.scrollTo(0, 0));
  const firstFocusable = await page.evaluate(() => {
    const workspace = document.querySelector('#workspace');
    const candidates = [...workspace.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])')];
    return candidates.filter((el) => {
      const style = getComputedStyle(el);
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && el.getBoundingClientRect().height > 0;
    }).length;
  });
  assert.ok(firstFocusable > 0, `${label}: expected focusable controls in workspace`);

  await page.locator('.mobile-header .brand').focus();
  let visitedForward = 0;
  let reachedNav = false;
  for (let step = 0; step < 120; step += 1) {
    await page.keyboard.press('Tab');
    const inNav = await page.evaluate(() => Boolean(document.activeElement?.closest('.mobile-nav')));
    if (inNav) {
      reachedNav = true;
      break;
    }
    if (await assertFocusedControlNotObscured(page, `${label} forward step ${step + 1}`)) visitedForward += 1;
  }
  assert.equal(reachedNav, true, `${label}: expected forward Tab traversal to reach .mobile-nav within 120 steps`);
  assert.ok(visitedForward >= firstFocusable, `${label}: expected to visit at least ${firstFocusable} controls forward, visited ${visitedForward}`);

  let visitedBackward = 0;
  let reachedHeader = false;
  for (let step = 0; step < 120; step += 1) {
    await page.keyboard.press('Shift+Tab');
    const inHeader = await page.evaluate(() => Boolean(document.activeElement?.closest('.mobile-header')));
    if (inHeader) {
      reachedHeader = true;
      break;
    }
    if (await assertFocusedControlNotObscured(page, `${label} backward step ${step + 1}`)) visitedBackward += 1;
  }
  assert.equal(reachedHeader, true, `${label}: expected backward Shift+Tab traversal to reach .mobile-header within 120 steps`);
  assert.ok(visitedBackward >= firstFocusable, `${label}: expected to visit at least ${firstFocusable} controls backward, visited ${visitedBackward}`);
}

test('mobile scroll-padding-bottom and shared --mobile-nav-height token keep focused controls visible', { timeout: 120_000 }, async (t) => {
  const { browser, origin } = await startApp(t);

  await t.test('shared token synchronizes mobile offsets and leaves desktop unchanged', async (t) => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 730, height: 600 },
    ]) {
      const { page, errors, externalRequests } = await openPage(browser, origin, t, viewport);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

      const styles = await page.evaluate(() => {
        const toast = document.getElementById('toast');
        toast.textContent = '테스트 알림';
        const root = document.documentElement;
        const app = document.getElementById('app');
        const nav = document.querySelector('.mobile-nav');
        const navButton = nav.querySelector('button');
        const read = () => ({
          token: getComputedStyle(root).getPropertyValue('--mobile-nav-height').trim(),
          scrollPaddingBottom: getComputedStyle(root).scrollPaddingBottom,
          appPaddingBottom: getComputedStyle(app).paddingBottom,
          navMinHeight: getComputedStyle(nav).minHeight,
          toastBottom: getComputedStyle(toast).bottom,
          navButtonWhiteSpace: getComputedStyle(navButton).whiteSpace,
        });
        const initial = read();
        root.style.setProperty('--mobile-nav-height', '80px');
        const updated = read();
        root.style.removeProperty('--mobile-nav-height');
        toast.textContent = '';
        return { initial, updated };
      });

      assert.equal(styles.initial.token, '65px');
      assert.equal(styles.initial.scrollPaddingBottom, '77px');
      assert.equal(styles.initial.appPaddingBottom, '68px');
      assert.equal(styles.initial.navMinHeight, '65px');
      assert.equal(styles.initial.toastBottom, '75px');
      assert.equal(styles.initial.navButtonWhiteSpace, 'nowrap');

      assert.equal(styles.updated.token, '80px');
      assert.equal(styles.updated.scrollPaddingBottom, '92px');
      assert.equal(styles.updated.appPaddingBottom, '83px');
      assert.equal(styles.updated.navMinHeight, '80px');
      assert.equal(styles.updated.toastBottom, '90px');
      assert.deepEqual(errors, []);
      assert.deepEqual(externalRequests, []);
    }

    for (const viewport of [
      { width: 731, height: 800 },
      { width: 1280, height: 800 },
    ]) {
      const { page, errors, externalRequests } = await openPage(browser, origin, t, viewport);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

      const desktop = await page.evaluate(() => ({
        token: getComputedStyle(document.documentElement).getPropertyValue('--mobile-nav-height').trim(),
        scrollPaddingBottom: getComputedStyle(document.documentElement).scrollPaddingBottom,
        navDisplay: getComputedStyle(document.querySelector('.mobile-nav')).display,
      }));
      assert.equal(desktop.token, '');
      assert.equal(desktop.scrollPaddingBottom, 'auto');
      assert.equal(desktop.navDisplay, 'none');
      assert.deepEqual(errors, []);
      assert.deepEqual(externalRequests, []);
    }
  });

  for (const viewport of [
    { width: 390, height: 640 },
    { width: 730, height: 520 },
  ]) {
    await t.test(`keyboard traversal in library and document views stays above .mobile-nav at ${viewport.width}x${viewport.height}`, async (t) => {
      const { page, errors, externalRequests } = await openPage(browser, origin, t, viewport);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

      for (let docIndex = 0; docIndex < 6; docIndex += 1) {
        await importDocument(page, docIndex === 0 ? 3 : 1, docIndex * 3);
        if (docIndex < 5) {
          await page.locator('.back-link').click();
          await page.locator('.document-card-open').first().waitFor();
        }
      }

      await page.locator('.back-link').click();
      await page.locator('.document-card-open').nth(5).waitFor();

      const libraryOverflow = await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight);
      assert.equal(libraryOverflow, true, 'library view should overflow vertically for scroll verification');
      await traverseWorkspaceWithKeyboard(page, `library ${viewport.width}x${viewport.height}`);

      await page.locator('.document-card-open').last().click();
      await page.locator('.page-view img').waitFor();

      const documentOverflow = await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight);
      assert.equal(documentOverflow, true, 'document view should overflow vertically for scroll verification');
      await traverseWorkspaceWithKeyboard(page, `document ${viewport.width}x${viewport.height}`);

      assert.deepEqual(errors, []);
      assert.deepEqual(externalRequests, []);
    });
  }
});
