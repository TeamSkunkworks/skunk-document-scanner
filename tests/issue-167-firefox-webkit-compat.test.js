import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { firefox, webkit } from 'playwright-core';

const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.gz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
};

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function startSubpathApp(t) {
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/app') {
      response.writeHead(302, { location: '/app/' });
      response.end();
      return;
    }
    if (!url.pathname.startsWith('/app/')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`server-404 ${url.pathname}`);
      return;
    }
    let relative = decodeURIComponent(url.pathname.slice('/app/'.length));
    if (relative === '' || relative.endsWith('/')) relative += 'index.html';
    const safe = normalize(relative).replace(/^[/\\]+/, '');
    if (safe.startsWith('..')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`server-404 ${url.pathname}`);
      return;
    }
    try {
      const body = await readFile(join(distRoot, safe));
      response.writeHead(200, { 'content-type': mimeTypes[extname(safe)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`server-404 ${url.pathname}`);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, base: `${origin}/app/` };
}

async function runCompat(t, engineName, engine) {
  if (!existsSync(join(distRoot, 'index.html'))) {
    t.skip('빌드된 dist가 없어 이 검증을 건너뜁니다. 먼저 npm run build를 실행하세요.');
    return;
  }
  let executable = '';
  try {
    executable = engine.executablePath();
  } catch {
    executable = '';
  }
  if (!executable || !existsSync(executable)) {
    t.skip(`${engineName} 실행 파일을 찾지 못해 이 검증을 건너뜁니다.`);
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
      t.skip(`${engineName} 실행 파일을 찾지 못해 이 검증을 건너뜁니다.`);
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

  let response = await page.goto(base);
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
  await dialog.locator('input[type=file]').setInputFiles(photo);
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
  response = await offlinePage.goto(base);
  assert.equal(response.status(), 200);
  await offlinePage.getByRole('heading', { name: '내 보관함' }).waitFor();
  await offlinePage.getByRole('button', { name: /compat/ }).waitFor();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
}

test('firefox: subpath start, photo import, reopen and offline start', { timeout: 90_000 }, async (t) => {
  await runCompat(t, 'Firefox', firefox);
});

test('webkit: subpath start, photo import, reopen and offline start', { timeout: 90_000 }, async (t) => {
  await runCompat(t, 'WebKit', webkit);
});
