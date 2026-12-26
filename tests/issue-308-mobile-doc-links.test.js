import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createPageFixtures(browser) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(() => {
      return ['PAGE ONE', 'PAGE TWO'].map((label, index) => {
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
        ctx.fillText(label, 160, 260);
        return {
          name: `page-${index + 1}.png`,
          mimeType: 'image/png',
          data: sheet.toDataURL('image/png').split(',')[1],
        };
      });
    });
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-308-'));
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

function rectsOverlap(a, b, epsilon = 0.5) {
  return (
    a.left < b.right - epsilon &&
    a.right > b.left + epsilon &&
    a.top < b.bottom - epsilon &&
    a.bottom > b.top + epsilon
  );
}

test('issue #308: mobile document view exposes help and diagnostics links cleanly', async (t) => {
  const { browser, origin } = await startApp(t);
  const rawFixtures = await createPageFixtures(browser);
  const fixtures = rawFixtures.map(({ name, mimeType, data }) => ({
    name,
    mimeType,
    buffer: Buffer.from(data, 'base64'),
  }));

  for (const viewport of [
    { width: 360, height: 740 },
    { width: 730, height: 740 },
  ]) {
    await t.test(`${viewport.width}x${viewport.height}`, async (t) => {
      const context = await browser.newContext({ viewport });
      t.after(() => context.close());
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(origin);
      await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();

      await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
      const scannerDialog = page.getByRole('dialog');
      await scannerDialog.locator('input[type=file]').setInputFiles(fixtures);
      await scannerDialog.getByRole('button', { name: '완료 · 2장' }).click();
      await scannerDialog.waitFor({ state: 'hidden' });

      const docTitle = page.locator('[data-document-title]');
      await docTitle.waitFor({ state: 'visible' });
      const titleText = await docTitle.textContent();

      const pageTwoButton = page.locator('[data-action="page"]').nth(1);
      await pageTwoButton.click();
      assert.equal(await pageTwoButton.getAttribute('aria-current'), 'true');
      const initialHash = await page.evaluate(() => location.hash);

      const railVisible = await page.locator('.desktop-rail').isVisible();
      assert.equal(railVisible, false);

      const footer = page.locator('.workspace-footer');
      await footer.scrollIntoViewIfNeeded();
      await footer.waitFor({ state: 'visible' });

      const noticesLink = footer.getByRole('link', { name: '타사 고지' });
      assert.equal(await noticesLink.getAttribute('href'), './licenses/third-party-notices.txt');

      const helpButton = footer.locator('button[data-action="help"]');
      const diagnosticsButton = footer.locator('button[data-action="diagnostics"]');
      assert.equal(await helpButton.isVisible(), true);
      assert.equal(await diagnosticsButton.isVisible(), true);

      const layout = await page.evaluate(() => {
        const toBox = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        const footerEl = document.querySelector('.workspace-footer');
        const mobileHeader = document.querySelector('.mobile-header');
        const mobileNav = document.querySelector('.mobile-nav');
        const footerLinks = [...footerEl.querySelectorAll('.footer-links > *')];
        const headerItems = [...mobileHeader.children];
        const navButtons = [...mobileNav.querySelectorAll('button')];
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          footer: toBox(footerEl),
          footerLinks: footerLinks.map((el) => ({ text: el.textContent.trim(), box: toBox(el) })),
          header: toBox(mobileHeader),
          headerItems: headerItems.map((el) => ({ className: el.className, box: toBox(el) })),
          nav: toBox(mobileNav),
          navButtons: navButtons.map((el) => ({ text: el.textContent.trim(), box: toBox(el) })),
          scrollHeight: document.documentElement.scrollHeight,
          innerHeight: window.innerHeight,
        };
      });

      assert.ok(layout.overflowX <= 1, `horizontal overflow detected: ${layout.overflowX}px`);

      for (let i = 0; i < layout.footerLinks.length; i += 1) {
        const current = layout.footerLinks[i];
        assert.ok(current.box.height <= 32, `footer link wrapped unexpectedly: ${current.text} (${current.box.height}px)`);
        for (let j = i + 1; j < layout.footerLinks.length; j += 1) {
          assert.equal(
            rectsOverlap(current.box, layout.footerLinks[j].box),
            false,
            `footer links overlap: ${current.text} and ${layout.footerLinks[j].text}`,
          );
        }
      }

      for (let i = 0; i < layout.headerItems.length; i += 1) {
        const current = layout.headerItems[i];
        assert.ok(current.box.right <= layout.header.right + 1, `header item overflows: ${current.className}`);
        for (let j = i + 1; j < layout.headerItems.length; j += 1) {
          assert.equal(
            rectsOverlap(current.box, layout.headerItems[j].box),
            false,
            `header items overlap: ${current.className} and ${layout.headerItems[j].className}`,
          );
        }
      }

      for (let i = 0; i < layout.navButtons.length; i += 1) {
        const current = layout.navButtons[i];
        assert.ok(current.box.right <= layout.nav.right + 1, `nav button overflows: ${current.text}`);
        for (let j = i + 1; j < layout.navButtons.length; j += 1) {
          assert.equal(
            rectsOverlap(current.box, layout.navButtons[j].box),
            false,
            `nav buttons overlap: ${current.text} and ${layout.navButtons[j].text}`,
          );
        }
      }

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const bottomClearance = await page.evaluate(() => {
        const footerRect = document.querySelector('.workspace-footer').getBoundingClientRect();
        const navRect = document.querySelector('.mobile-nav').getBoundingClientRect();
        return navRect.top - footerRect.bottom;
      });
      assert.ok(bottomClearance >= 0, `workspace-footer overlaps mobile-nav by ${-bottomClearance}px`);

      await helpButton.scrollIntoViewIfNeeded();
      await helpButton.focus();
      await page.keyboard.press('Enter');
      const helpDialog = page.getByRole('dialog');
      await helpDialog.waitFor({ state: 'visible' });
      await helpDialog.getByRole('button', { name: '닫기' }).click();
      await helpDialog.waitFor({ state: 'hidden' });

      assert.equal(await docTitle.textContent(), titleText);
      assert.equal(await page.evaluate(() => location.hash), initialHash);
      assert.equal(await page.locator('[data-action="page"]').nth(1).getAttribute('aria-current'), 'true');
      assert.equal(await helpButton.evaluate((el) => document.activeElement === el), true);

      await diagnosticsButton.scrollIntoViewIfNeeded();
      await diagnosticsButton.focus();
      await page.keyboard.press('Enter');
      const diagnosticsDialog = page.getByRole('dialog', { name: '로컬 진단 정보' });
      await diagnosticsDialog.waitFor({ state: 'visible' });
      await diagnosticsDialog.getByRole('button', { name: '닫기' }).click();
      await diagnosticsDialog.waitFor({ state: 'hidden' });

      assert.equal(await docTitle.textContent(), titleText);
      assert.equal(await page.evaluate(() => location.hash), initialHash);
      assert.equal(await page.locator('[data-action="page"]').nth(1).getAttribute('aria-current'), 'true');
      assert.equal(await diagnosticsButton.evaluate((el) => document.activeElement === el), true);

      assert.deepEqual(errors, []);
    });
  }
});
