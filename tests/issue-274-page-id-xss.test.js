import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackupBlob } from '../src/backup.js';
import { documentView } from '../src/views.js';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';

const xssPageId = '" onmouseover="window.__xss=1" autofocus onfocus="window.__xss=1" x="';

function sampleSource(id) {
  return {
    id,
    blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
    settings: {
      mode: 'document',
      corners: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ],
      split: null,
      straighten: true,
      filter: 'auto',
      turns: 0,
      erasures: [],
    },
  };
}

function makeDoc(id, title, pageIds) {
  const sourceId = `source-${id}`;
  return {
    doc: {
      id,
      title,
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      pages: pageIds.map((pageId) => ({
        id: pageId,
        sourceId,
        side: 0,
        width: 100,
        height: 140,
        image: new Blob([new Uint8Array([10, 20, 30])], { type: 'image/png' }),
        ocr: null,
        preservedOcr: null,
      })),
    },
    sources: [sampleSource(sourceId)],
  };
}

test('documentView escapes HTML special characters in page.id', () => {
  const entry = makeDoc('doc-xss', '보안 테스트 문서', [xssPageId, 'page-2']);
  const html = documentView(entry.doc, entry.doc.pages[0], () => './thumb.png');
  assert.ok(html.includes('data-id="&quot; onmouseover=&quot;window.__xss=1&quot; autofocus onfocus=&quot;window.__xss=1&quot; x=&quot;"'));
  assert.ok(!html.includes('data-id="" onmouseover='));
  assert.ok(!html.includes('onmouseover="window.__xss=1"'));
  assert.ok(!html.includes('onfocus="window.__xss=1"'));
});

test('restored backup with HTML special characters in page.id blocks XSS and keeps page actions working', async (t) => {
  const server = await preview({ logLevel: 'error', build: { outDir: 'dist' }, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => { server.httpServer.close(); });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await launchChromium();
  t.after(async () => { await browser.close(); });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  context.setDefaultTimeout(8000);
  const errors = [];
  const externalRequests = [];
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !url.startsWith('blob:') && !url.startsWith('data:')) externalRequests.push(url);
  });
  t.after(async () => { await context.close(); });

  const { blob } = await createBackupBlob([
    makeDoc('doc-xss', 'XSS 검증 문서', [xssPageId, 'normal-page-2']),
    makeDoc('doc-normal', '정상 문서', ['normal-a', 'normal-b']),
  ], { exportedAt: 1700000002000 });
  const backupBuffer = Buffer.from(await blob.arrayBuffer());

  await page.goto(origin);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  await page.getByRole('button', { name: '백업 복원하기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('[data-backup-file]').setInputFiles({
    name: 'xss-test-backup.zip',
    mimeType: 'application/zip',
    buffer: backupBuffer,
  });
  await dialog.getByRole('button', { name: '복원하기' }).waitFor({ state: 'visible' });
  await dialog.getByRole('button', { name: '복원하기' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.locator('.document-card').filter({ hasText: '정상 문서' }).waitFor();
  await page.locator('.document-card').filter({ hasText: 'XSS 검증 문서' }).locator('.document-card-open').click();
  await page.getByRole('heading', { name: 'XSS 검증 문서' }).waitFor();

  const domCheck = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.page-row')];
    return {
      xss: window.__xss,
      firstId: rows[0]?.getAttribute('data-id'),
      secondId: rows[1]?.getAttribute('data-id'),
      hasInjectedAttrs: rows[0]?.hasAttribute('onmouseover')
        || rows[0]?.hasAttribute('onfocus')
        || rows[0]?.hasAttribute('autofocus')
        || rows[0]?.hasAttribute('x'),
    };
  });

  assert.equal(domCheck.xss, undefined);
  assert.equal(domCheck.firstId, xssPageId);
  assert.equal(domCheck.secondId, 'normal-page-2');
  assert.equal(domCheck.hasInjectedAttrs, false);

  await page.locator('.page-row').nth(1).click();
  await page.locator('.page-counter').filter({ hasText: '2 / 2' }).waitFor();

  await page.locator('.page-row').nth(0).click();
  await page.locator('.page-counter').filter({ hasText: '1 / 2' }).waitFor();

  await page.getByRole('button', { name: '페이지를 뒤로 이동' }).click();
  await page.locator('.page-counter').filter({ hasText: '2 / 2' }).waitFor();

  await page.getByRole('button', { name: '페이지 삭제' }).click();
  const confirmDialog = page.getByRole('dialog');
  await confirmDialog.getByRole('button', { name: '삭제' }).click();
  await confirmDialog.waitFor({ state: 'hidden' });
  await page.locator('.page-counter').filter({ hasText: '1 / 1' }).waitFor();
  assert.equal(await page.locator('.page-row').nth(0).getAttribute('data-id'), 'normal-page-2');

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
});
