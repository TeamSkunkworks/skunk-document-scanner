import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-export-scope-'));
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
  browser = await launchChromium();
  return { browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
}

async function makePngBuffer(page, color) {
  const base64 = await page.evaluate((fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = fill;
    ctx.fillRect(20, 20, 120, 80);
    return canvas.toDataURL('image/png').split(',')[1];
  }, color);
  return Buffer.from(base64, 'base64');
}

async function importTwoPages(page) {
  const first = await makePngBuffer(page, '#245638');
  const second = await makePngBuffer(page, '#384d86');
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const importer = page.getByRole('dialog', { name: '사진·PDF 가져오기' });
  await importer.locator('input[type=file]').setInputFiles([
    { name: 'export-scope-1.png', mimeType: 'image/png', buffer: first },
    { name: 'export-scope-2.png', mimeType: 'image/png', buffer: second },
  ]);
  await importer.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('heading', { name: 'export-scope-1' }).waitFor();
}

test('export scope options do not overlap or overflow at 360px, 390px, and 1280px viewports', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await importTwoPages(page);

  await page.getByRole('button', { name: '내보내기', exact: true }).click();
  const exporter = page.getByRole('dialog', { name: '내보내기' });
  await exporter.waitFor();

  const viewports = [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
    { width: 360, height: 640 },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]');
      const group = dialog.querySelector('.export-mode-group');
      const dialogRect = dialog.getBoundingClientRect();
      const groupRect = group.getBoundingClientRect();
      const options = [...group.querySelectorAll('.export-mode-option')].map((label) => {
        const input = label.querySelector('input');
        const text = label.querySelector('span');
        const rect = label.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        const textRect = text.getBoundingClientRect();
        return {
          label: text.textContent.trim(),
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
          inputRect: { left: inputRect.left, right: inputRect.right, top: inputRect.top, bottom: inputRect.bottom },
          textRect: { left: textRect.left, right: textRect.right, top: textRect.top, bottom: textRect.bottom },
          textOverflowX: text.scrollWidth > text.clientWidth + 1,
          textOverflowY: text.scrollHeight > text.clientHeight + 1,
        };
      });
      return {
        dialogRect: { left: dialogRect.left, right: dialogRect.right, top: dialogRect.top, bottom: dialogRect.bottom },
        groupRect: { left: groupRect.left, right: groupRect.right, top: groupRect.top, bottom: groupRect.bottom },
        groupOverflowX: group.scrollWidth > group.clientWidth + 1,
        options,
      };
    });

    const overlaps = (a, b) => (
      a.left < b.right - 0.5
      && a.right > b.left + 0.5
      && a.top < b.bottom - 0.5
      && a.bottom > b.top + 0.5
    );

    assert.equal(metrics.options.length, 3, `${viewport.width}px should show 3 scope options`);
    assert.equal(metrics.groupOverflowX, false, `${viewport.width}px scope group should not overflow horizontally`);
    assert.ok(metrics.groupRect.left >= metrics.dialogRect.left - 0.5, `${viewport.width}px group left fits dialog`);
    assert.ok(metrics.groupRect.right <= metrics.dialogRect.right + 0.5, `${viewport.width}px group right fits dialog`);

    for (let i = 0; i < metrics.options.length; i += 1) {
      const option = metrics.options[i];
      assert.equal(overlaps(option.inputRect, option.textRect), false, `${viewport.width}px ${option.label}: radio and text must not overlap`);
      assert.equal(option.textOverflowX, false, `${viewport.width}px ${option.label}: text must not overflow horizontally`);
      assert.equal(option.textOverflowY, false, `${viewport.width}px ${option.label}: text must not overflow vertically`);
      assert.ok(option.rect.left >= metrics.groupRect.left - 0.5, `${viewport.width}px ${option.label}: option left inside group`);
      assert.ok(option.rect.right <= metrics.groupRect.right + 0.5, `${viewport.width}px ${option.label}: option right inside group`);
      assert.ok(option.inputRect.left >= option.rect.left - 0.5, `${viewport.width}px ${option.label}: radio left inside option`);
      assert.ok(option.textRect.right <= option.rect.right + 0.5, `${viewport.width}px ${option.label}: text right inside option`);
      for (let j = i + 1; j < metrics.options.length; j += 1) {
        const other = metrics.options[j];
        assert.equal(overlaps(option.rect, other.rect), false, `${viewport.width}px options ${option.label} and ${other.label} must not overlap`);
      }
    }
  }
});

test('syncSelectionUi keeps current and custom scope radios disabled when totalPages is 0', { timeout: 45_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    delete Navigator.prototype.serviceWorker;
  });
  await page.goto(origin);
  await page.locator('.hero').waitFor();

  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('skunk-scan', 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const now = Date.now();
    const doc = {
      id: 'empty-doc-282',
      title: '빈 문서 테스트',
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pages: [],
    };
    const summary = {
      id: doc.id,
      title: doc.title,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      pageCount: 0,
      ocrCount: 0,
      searchText: '',
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['summaries', 'documents'], 'readwrite');
      tx.objectStore('summaries').put(summary);
      tx.objectStore('documents').put(doc);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });

  await page.reload();
  await page.getByText('빈 문서 테스트', { exact: true }).click();
  await page.getByRole('heading', { name: '빈 문서 테스트' }).waitFor();

  await page.evaluate(() => {
    const button = document.querySelector('[data-action="export"]');
    button.disabled = false;
    button.click();
  });

  const exporter = page.getByRole('dialog', { name: '내보내기' });
  await exporter.waitFor();

  const initialStates = await page.evaluate(() => ({
    all: document.querySelector('input[name="export-scope"][value="all"]').disabled,
    current: document.querySelector('input[name="export-scope"][value="current"]').disabled,
    custom: document.querySelector('input[name="export-scope"][value="custom"]').disabled,
  }));
  assert.deepEqual(initialStates, { all: false, current: true, custom: true });

  await page.evaluate(() => {
    const allRadio = document.querySelector('input[name="export-scope"][value="all"]');
    allRadio.dispatchEvent(new Event('change', { bubbles: true }));
    const imageOnly = document.querySelector('[data-pdf-image-only]');
    if (imageOnly) {
      imageOnly.checked = true;
      imageOnly.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });

  const afterSyncStates = await page.evaluate(() => ({
    all: document.querySelector('input[name="export-scope"][value="all"]').disabled,
    current: document.querySelector('input[name="export-scope"][value="current"]').disabled,
    custom: document.querySelector('input[name="export-scope"][value="custom"]').disabled,
  }));
  assert.deepEqual(afterSyncStates, { all: false, current: true, custom: true });
});
