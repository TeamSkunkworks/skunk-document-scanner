import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-scan-test-'));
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

async function importInto(page, photo, name) {
  await page.locator('input[type=file]').setInputFiles({ ...photo, name });
  await page.getByRole('button', { name: '완료 · 1장' }).click();
}

async function readStoredDocs(page) {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const info = dbs.find((entry) => entry.name);
    if (!info) return [];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(info.name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('documents', 'readonly');
        const request = tx.objectStore('documents').getAll();
        request.onsuccess = () => resolve(request.result.map((doc) => ({ id: doc.id, title: doc.title, revision: doc.revision, updatedAt: doc.updatedAt })));
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

test('reapplying rename with initial title after conflict saves the reverted title and updates both tabs', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [tabA, tabB] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'p1.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await tabA.goto(origin);
  await tabA.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  await importInto(tabA.getByRole('dialog'), photo, 'p1.png');
  await tabA.getByRole('heading', { name: 'p1' }).waitFor();

  const initialDocs = await readStoredDocs(tabA);
  const target = initialDocs.find((doc) => doc.title === 'p1');
  assert.ok(target);

  await tabB.goto(tabA.url());
  await tabB.getByRole('heading', { name: 'p1' }).waitFor();

  await tabB.bringToFront();
  await tabB.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialogB = tabB.getByRole('dialog');
  await dialogB.getByLabel('문서 이름').fill('임시 변경');

  await tabA.bringToFront();
  await tabA.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialogA = tabA.getByRole('dialog');
  await dialogA.getByLabel('문서 이름').fill('TabA이름');
  await dialogA.getByRole('button', { name: '이름 저장' }).click();
  await tabA.getByRole('heading', { name: 'TabA이름' }).waitFor();

  await tabB.bringToFront();
  await dialogB.getByRole('button', { name: '이름 저장' }).click();
  await dialogB.getByRole('button', { name: '최신 버전에 다시 적용' }).waitFor();

  await dialogB.getByLabel('문서 이름').fill('p1');
  await dialogB.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await dialogB.waitFor({ state: 'hidden' });

  await tabB.getByRole('heading', { name: 'p1' }).waitFor();
  await tabA.getByRole('heading', { name: 'p1' }).waitFor();

  await tabB.reload();
  await tabB.getByRole('heading', { name: 'p1' }).waitFor();
  const docs = await readStoredDocs(tabB);
  const updated = docs.find((doc) => doc.id === target.id);
  assert.ok(updated);
  assert.equal(updated.title, 'p1');
  assert.ok(updated.revision > target.revision);
});

test('submitting unchanged title without conflict closes without writing a new revision', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const page = await context.newPage();
  const photo = {
    name: 'p1.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await page.goto(origin);
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  await importInto(page.getByRole('dialog'), photo, 'p1.png');
  await page.getByRole('heading', { name: 'p1' }).waitFor();

  const before = await readStoredDocs(page);
  const target = before.find((doc) => doc.title === 'p1');
  assert.ok(target);

  await page.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '이름 저장' }).click();
  await dialog.waitFor({ state: 'hidden' });

  const after = await readStoredDocs(page);
  assert.deepEqual(after.find((doc) => doc.id === target.id), target);
});

test('reapplying rename with the latest conflicting title closes without writing a new revision', { timeout: 60_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext();
  context.setDefaultTimeout(7000);
  const [tabA, tabB] = await Promise.all([context.newPage(), context.newPage()]);
  const photo = {
    name: 'p1.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };

  await tabA.goto(origin);
  await tabA.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  await importInto(tabA.getByRole('dialog'), photo, 'p1.png');
  await tabA.getByRole('heading', { name: 'p1' }).waitFor();

  const initialDocs = await readStoredDocs(tabA);
  const target = initialDocs.find((doc) => doc.title === 'p1');
  assert.ok(target);

  await tabB.goto(tabA.url());
  await tabB.getByRole('heading', { name: 'p1' }).waitFor();

  await tabB.bringToFront();
  await tabB.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialogB = tabB.getByRole('dialog');
  await dialogB.getByLabel('문서 이름').fill('임시 변경');

  await tabA.bringToFront();
  await tabA.getByRole('button', { name: '문서 이름 변경' }).click();
  const dialogA = tabA.getByRole('dialog');
  await dialogA.getByLabel('문서 이름').fill('TabA이름');
  await dialogA.getByRole('button', { name: '이름 저장' }).click();
  await tabA.getByRole('heading', { name: 'TabA이름' }).waitFor();

  const latestDocs = await readStoredDocs(tabA);
  const latest = latestDocs.find((doc) => doc.id === target.id);
  assert.ok(latest);
  assert.equal(latest.title, 'TabA이름');

  await tabB.bringToFront();
  await dialogB.getByRole('button', { name: '이름 저장' }).click();
  await dialogB.getByRole('button', { name: '최신 버전에 다시 적용' }).waitFor();

  await dialogB.getByLabel('문서 이름').fill('TabA이름');
  await dialogB.getByRole('button', { name: '최신 버전에 다시 적용' }).click();
  await dialogB.waitFor({ state: 'hidden' });

  await tabB.getByRole('heading', { name: 'TabA이름' }).waitFor();
  const afterDocs = await readStoredDocs(tabB);
  assert.deepEqual(afterDocs.find((doc) => doc.id === target.id), latest);
});
