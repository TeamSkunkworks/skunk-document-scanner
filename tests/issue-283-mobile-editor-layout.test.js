import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function createSingleFixture(browser) {
  const page = await browser.newPage();
  try {
    const singleUrl = await page.evaluate(() => {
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
      ctx.fillText('MOBILE LAYOUT', 160, 260);
      return sheet.toDataURL('image/png').split(',')[1];
    });
    return { name: 'single.png', mimeType: 'image/png', buffer: Buffer.from(singleUrl, 'base64') };
  } finally {
    await page.close();
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-283-'));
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

async function importSingle(page, fixture) {
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles(fixture);
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
}

function rectsOverlap(a, b, epsilon = 0.5) {
  return (
    a.left < b.right - epsilon &&
    a.right > b.left + epsilon &&
    a.top < b.bottom - epsilon &&
    a.bottom > b.top + epsilon
  );
}

async function assertNoControlOverlap(dialog, label) {
  const layout = await dialog.locator('.edit-controls').evaluate((container) => {
    const cRect = container.getBoundingClientRect();
    const toBox = (el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        className: el.className,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      };
    };
    const visibleChildren = [...container.children]
      .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
      .map(toBox);
    const segmented = container.querySelector(':scope > .segmented');
    const modeLabels = segmented
      ? [...segmented.querySelectorAll('label > span')].map(toBox)
      : [];
    const modeNote = container.querySelector('[data-mode-note]');
    const colorField = container.querySelector('#scan-filter')?.closest('.field');
    return {
      container: { left: cRect.left, right: cRect.right, width: cRect.width },
      visibleChildren,
      segmented: segmented ? toBox(segmented) : null,
      segmentedGridColumn: segmented ? getComputedStyle(segmented).gridColumn : null,
      modeNoteVisible: Boolean(modeNote && !modeNote.hidden),
      modeNote: modeNote && !modeNote.hidden ? toBox(modeNote) : null,
      modeNoteGridColumn: modeNote ? getComputedStyle(modeNote).gridColumn : null,
      modeLabels,
      colorField: colorField ? toBox(colorField) : null,
    };
  });

  assert.ok(layout.segmented, `${label}: segmented control should exist`);
  assert.ok(layout.colorField, `${label}: color field should exist`);
  assert.equal(layout.segmentedGridColumn, '1 / -1', `${label}: segmented should span full grid width`);
  assert.equal(layout.modeNoteGridColumn, '1 / -1', `${label}: mode-change-note should span full grid width`);

  assert.ok(
    layout.segmented.right <= layout.container.right + 1,
    `${label}: segmented right (${layout.segmented.right}) overflows container right (${layout.container.right})`,
  );
  assert.ok(
    layout.segmented.width >= layout.container.width - 2,
    `${label}: segmented width (${layout.segmented.width}) should fill container width (${layout.container.width})`,
  );
  for (const span of layout.modeLabels) {
    assert.ok(
      span.right <= layout.segmented.right + 1,
      `${label}: mode label overflows segmented container`,
    );
    assert.equal(
      rectsOverlap(span, layout.colorField),
      false,
      `${label}: mode label overlaps color field`,
    );
  }
  assert.equal(layout.modeLabels.length, 2, `${label}: expected two mode labels`);
  assert.equal(
    rectsOverlap(layout.modeLabels[0], layout.modeLabels[1]),
    false,
    `${label}: mode labels overlap each other`,
  );

  if (layout.modeNoteVisible && layout.modeNote) {
    assert.ok(
      layout.modeNote.width >= layout.container.width - 2,
      `${label}: mode-change-note width (${layout.modeNote.width}) should fill container width (${layout.container.width})`,
    );
    assert.equal(
      rectsOverlap(layout.modeNote, layout.colorField),
      false,
      `${label}: mode-change-note overlaps color field`,
    );
  }

  for (let i = 0; i < layout.visibleChildren.length; i += 1) {
    for (let j = i + 1; j < layout.visibleChildren.length; j += 1) {
      const a = layout.visibleChildren[i];
      const b = layout.visibleChildren[j];
      assert.equal(
        rectsOverlap(a, b),
        false,
        `${label}: ${a.className || a.tag} overlaps ${b.className || b.tag}`,
      );
    }
  }
}

for (const viewport of [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
]) {
  test(`issue #283: mobile editor scan mode and color controls do not overlap at ${viewport.width}x${viewport.height}`, async (t) => {
    const { browser, origin } = await startApp(t);
    const fixture = await createSingleFixture(browser);
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(origin);
    await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
    await importSingle(page, fixture);
    await page.getByRole('heading', { name: 'single' }).waitFor();

    await page.getByRole('button', { name: '자르기 · 보정' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });

    const label = `${viewport.width}x${viewport.height}`;
    await assertNoControlOverlap(dialog, `${label} initial`);

    await dialog.locator('input[name="edit-mode"][value="book"]').locator('..').click();
    await dialog.locator('[data-mode-note]').waitFor({ state: 'visible' });
    await assertNoControlOverlap(dialog, `${label} book mode with note`);

    await dialog.locator('input[name="edit-mode"][value="document"]').locator('..').click();
    await dialog.locator('[data-mode-note]').waitFor({ state: 'hidden' });
    await assertNoControlOverlap(dialog, `${label} back to document mode`);

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    assert.deepEqual(errors, []);
    await context.close();
  });
}
