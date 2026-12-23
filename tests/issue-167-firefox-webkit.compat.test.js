import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { firefox, webkit } from 'playwright-core';
import { startSubpathApp } from './subpath-server.js';

const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));

function missingCompatEngine(engineName, requireEngines = process.env.SKUNK_REQUIRE_COMPAT_ENGINES === '1') {
  const message = `${engineName} 실행 파일을 찾지 못해 이 검증을 건너뜁니다.`;
  if (requireEngines) {
    throw new Error(`${message} CI에서는 엔진이 없으면 이 단계를 성공으로 끝내지 않습니다.`);
  }
  return message;
}

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

function isSameUrlInterruption(error, url) {
  return error instanceof Error
    && error.message.includes(`Navigation to "${url}" is interrupted by another navigation to "${url}"`);
}

async function gotoCompatPage(page, url) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (attempt === 1 || !isSameUrlInterruption(error, url)) throw error;
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
}

async function dismissBeforeUnload(page, action) {
  const prompt = page.waitForEvent('dialog', { timeout: 10_000 });
  await Promise.all([
    prompt.then(async (dialog) => {
      assert.equal(dialog.type(), 'beforeunload');
      await dialog.dismiss();
    }),
    action(),
  ]);
}

async function runCompat(t, engineName, engine) {
  if (!existsSync(join(distRoot, 'index.html'))) {
    throw new Error('빌드된 dist가 없습니다. 먼저 npm run build를 실행하세요.');
  }
  let executable = '';
  try {
    executable = engine.executablePath();
  } catch {
    executable = '';
  }
  if (!executable || !existsSync(executable)) {
    t.skip(missingCompatEngine(engineName));
    return;
  }
  const { origin, base } = await startSubpathApp(t);
  let context;
  try {
    if (engine === webkit) {
      const userDataDir = await mkdtemp(join(tmpdir(), 'skunk-webkit-compat-'));
      t.after(async () => {
        await context?.close().catch(() => {});
        await rm(userDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(() => {});
      });
      context = await engine.launchPersistentContext(userDataDir, { headless: true });
    } else {
      const browser = await engine.launch({ headless: true });
      t.after(() => browser.close());
      context = await browser.newContext();
    }
  } catch (error) {
    if (/doesn't exist|Please run the following command/.test(error.message)) {
      t.skip(missingCompatEngine(engineName));
      return;
    }
    throw error;
  }
  const errors = [];
  const externalRequests = [];
  const trackPageErrors = (target) => {
    target.on('pageerror', (error) => errors.push(error.message));
  };
  for (const existingPage of context.pages()) trackPageErrors(existingPage);
  context.on('page', trackPageErrors);
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  let response = await gotoCompatPage(page, base);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), null, { timeout: 20_000 });
  await page.reload();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), null, { timeout: 20_000 });

  const photo = {
    name: 'compat.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await page.locator('.hero').getByRole('button', { name: '사진 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await page.evaluate(() => {
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    window.__finishBlob = null;
    window.__blobStarted = false;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
      if (!window.__blobStarted) {
        window.__blobStarted = true;
        window.__finishBlob = () => {
          HTMLCanvasElement.prototype.toBlob = originalToBlob;
          originalToBlob.call(this, callback, ...rest);
        };
        return;
      }
      return originalToBlob.call(this, callback, ...rest);
    };
  });
  await dialog.locator('input[type=file]').setInputFiles(photo);
  await page.waitForFunction(() => window.__blobStarted === true);
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));
  await page.evaluate(() => { window.__finishBlob?.(); });
  try {
    await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor({ timeout: 30_000 });
  } catch (error) {
    t.diagnostic(`import status: ${await dialog.locator('.scan-status').textContent().catch(() => '')}`);
    t.diagnostic(`dialog text: ${await dialog.innerText().catch(() => '')}`);
    throw error;
  }
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('heading', { name: 'compat' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const ocrDialog = page.getByRole('dialog');
  const ocrText = ocrDialog.getByLabel('현재 페이지 텍스트');
  await ocrText.waitFor();
  await ocrText.click();
  await ocrText.fill('저장하지 않은 교정');
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));
  assert.equal(await ocrText.inputValue(), '저장하지 않은 교정');
  await ocrDialog.getByRole('button', { name: '수정 취소' }).click();
  await ocrDialog.getByRole('button', { name: '닫기' }).click();
  await ocrDialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '자르기 · 보정' }).click();
  const editorDialog = page.getByRole('dialog');
  const color = editorDialog.getByLabel('색상');
  await color.waitFor();
  await color.selectOption('gray');
  await dismissBeforeUnload(page, () => page.close({ runBeforeUnload: true }));
  assert.equal(await color.inputValue(), 'gray');
  await editorDialog.getByRole('button', { name: '닫기' }).click();
  await editorDialog.getByRole('button', { name: '변경 버리기' }).click();
  await editorDialog.waitFor({ state: 'hidden' });

  await page.reload();
  await page.getByRole('heading', { name: 'compat' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  await page.locator('.back-link').click();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.getByRole('button', { name: /compat/ }).click();
  await page.getByRole('heading', { name: 'compat' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: 'compat' }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);

  const offlinePage = await context.newPage();
  response = await gotoCompatPage(offlinePage, base);
  assert.equal(response.status(), 200);
  await offlinePage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await offlinePage.getByRole('button', { name: /compat/ }).waitFor();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
}

test('required compat engines fail closed when the executable is missing', () => {
  assert.equal(typeof missingCompatEngine('Firefox', false), 'string');
  assert.throws(() => missingCompatEngine('WebKit', true), /CI에서는 엔진이 없으면/);
});

test('compat navigation retries only once on same-URL interruption', async () => {
  const url = 'http://127.0.0.1:6667/app/';
  const interrupted = new Error(`page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`);
  const okResponse = { status: () => 200 };
  let calls = 0;
  let waited = 0;
  const page = {
    async goto(target, options) {
      assert.equal(target, url);
      assert.equal(options.waitUntil, 'domcontentloaded');
      calls += 1;
      if (calls === 1) throw interrupted;
      return okResponse;
    },
    async waitForLoadState(state) {
      assert.equal(state, 'domcontentloaded');
      waited += 1;
    },
  };
  const response = await gotoCompatPage(page, url);
  assert.equal(response, okResponse);
  assert.equal(calls, 2);
  assert.equal(waited, 1);

  const differentUrlPage = {
    async goto() {
      throw new Error(`page.goto: Navigation to "${url}" is interrupted by another navigation to "http://127.0.0.1:6667/other/"`);
    },
    async waitForLoadState() {
      assert.fail('should not wait for different-URL interruption');
    },
  };
  await assert.rejects(() => gotoCompatPage(differentUrlPage, url), /other/);
});

test('compat navigation fails after two same-URL interruptions', async () => {
  const url = 'http://127.0.0.1:6667/app/';
  const interrupted = new Error(`page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`);
  let calls = 0;
  let waited = 0;
  const page = {
    async goto() {
      calls += 1;
      throw interrupted;
    },
    async waitForLoadState(state) {
      assert.equal(state, 'domcontentloaded');
      waited += 1;
    },
  };

  await assert.rejects(() => gotoCompatPage(page, url), (error) => error === interrupted);
  assert.equal(calls, 2);
  assert.equal(waited, 1);
});

test('firefox: subpath start, photo import, reopen and offline start', { timeout: 90_000 }, async (t) => {
  await runCompat(t, 'Firefox', firefox);
});

test('webkit: subpath start, photo import, reopen and offline start', { timeout: 90_000 }, async (t) => {
  await runCompat(t, 'WebKit', webkit);
});
