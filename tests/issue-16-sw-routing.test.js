import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchChromium } from './launch-chromium.js';

const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.gz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

async function startSubpathApp(t) {
  let browser;
  let server;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });
  const sendMissing = (response, pathname) => {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`server-404 ${pathname}`);
  };
  server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/app') {
      response.writeHead(302, { location: '/app/' });
      response.end();
      return;
    }
    if (!url.pathname.startsWith('/app/')) {
      sendMissing(response, url.pathname);
      return;
    }
    let relative = decodeURIComponent(url.pathname.slice('/app/'.length));
    if (relative === '' || relative.endsWith('/')) relative += 'index.html';
    const safe = normalize(relative).replace(/^[/\\]+/, '');
    if (safe.startsWith('..')) {
      sendMissing(response, url.pathname);
      return;
    }
    try {
      const body = await readFile(join(distRoot, safe));
      response.writeHead(200, { 'content-type': mimeTypes[extname(safe)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      sendMissing(response, url.pathname);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  browser = await launchChromium();
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { browser, origin, base: `${origin}/app/` };
}

test('service worker keeps static files and unknown paths intact under a subpath', { timeout: 45_000 }, async (t) => {
  const { browser, base } = await startSubpathApp(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  let response = await page.goto(base);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 20_000 });
  await page.reload();
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 20_000 });

  response = await page.goto(`${base}licenses/third-party-notices.txt`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /THIRD-PARTY SOFTWARE NOTICES/);

  response = await page.goto(`${base}licenses/gowun-dodum.txt`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /Gowun Dodum/);

  response = await page.goto(`${base}scan.svg`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/svg+xml');
  assert.match(await page.evaluate(() => document.documentElement.outerHTML), /<svg/);

  response = await page.goto(`${base}scan-192.png`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/png/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/png');

  response = await page.goto(`${base}manifest.webmanifest`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /manifest\+json/);
  assert.match(await page.locator('body').innerText(), /스컹크 스캔/);

  response = await page.goto(`${base}missing-issue-16`);
  assert.equal(response.status(), 404);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /server-404 \/app\/missing-issue-16/);

  response = await page.goto(`${base}doc/123`);
  assert.equal(response.status(), 404);
  assert.match(await page.locator('body').innerText(), /server-404 \/app\/doc\/123/);

  response = await page.goto(`${base}licenses/third-party-notices.txt?x=1`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /THIRD-PARTY SOFTWARE NOTICES/);

  await context.setOffline(true);

  response = await page.goto(base);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const hashPage = await context.newPage();
  try {
    response = await hashPage.goto(`${base}#doc=issue-16`);
    assert.equal(response.status(), 200);
    await hashPage.getByRole('heading', { name: '내 보관함' }).waitFor();
    assert.match(await hashPage.title(), /스컹크 스캔/);
  } finally {
    await hashPage.close();
  }

  response = await page.goto(`${base}index.html`);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const indexHashPage = await context.newPage();
  try {
    response = await indexHashPage.goto(`${base}index.html#doc=issue-16`);
    assert.equal(response.status(), 200);
    await indexHashPage.getByRole('heading', { name: '내 보관함' }).waitFor();
  } finally {
    await indexHashPage.close();
  }

  response = await page.goto(`${base}licenses/third-party-notices.txt`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /THIRD-PARTY SOFTWARE NOTICES/);

  response = await page.goto(`${base}scan.svg`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/svg+xml');

  await assert.rejects(() => page.goto(`${base}missing-issue-16`), /net::ERR_/);
});
