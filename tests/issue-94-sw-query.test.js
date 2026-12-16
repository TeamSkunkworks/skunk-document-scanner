import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { startSubpathApp } from './subpath-server.js';

test('service worker serves query-bearing precached static files offline and keeps unknown query paths falling through', { timeout: 45_000 }, async (t) => {
  const { base } = await startSubpathApp(t);
  const browser = await launchChromium();
  t.after(() => browser.close());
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

  response = await page.goto(`${base}scan.svg?v=2`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/svg+xml');
  assert.match(await page.evaluate(() => document.documentElement.outerHTML), /<svg/);

  response = await page.goto(`${base}licenses/third-party-notices.txt?x=1`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /THIRD-PARTY SOFTWARE NOTICES/);

  response = await page.goto(`${base}missing-issue-94?x=1`);
  assert.equal(response.status(), 404);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /server-404 \/app\/missing-issue-94/);

  await context.setOffline(true);

  response = await page.goto(base);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const hashPage = await context.newPage();
  try {
    response = await hashPage.goto(`${base}#doc=issue-94`);
    assert.equal(response.status(), 200);
    await hashPage.getByRole('heading', { name: '내 보관함' }).waitFor();
    assert.match(await hashPage.title(), /스컹크 스캔/);
  } finally {
    await hashPage.close();
  }

  response = await page.goto(`${base}index.html?x=1`);
  assert.equal(response.status(), 200);
  await page.getByRole('heading', { name: '내 보관함' }).waitFor();

  const entryFetch = await page.evaluate(async (url) => {
    const fetched = await fetch(url);
    return { status: fetched.status, body: await fetched.text() };
  }, `${base}index.html?x=1`);
  assert.equal(entryFetch.status, 200);
  assert.match(entryFetch.body, /스컹크 스캔/);

  response = await page.goto(`${base}licenses/third-party-notices.txt?x=1`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^text\/plain/);
  assert.match(await page.locator('body').innerText(), /THIRD-PARTY SOFTWARE NOTICES/);

  response = await page.goto(`${base}scan.svg?v=2`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/svg+xml');
  assert.match(await page.evaluate(() => document.documentElement.outerHTML), /<svg/);

  response = await page.goto(`${base}scan.svg`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['content-type'], /^image\/svg\+xml/);
  assert.equal(await page.evaluate(() => document.contentType), 'image/svg+xml');

  const missingPage = await context.newPage();
  try {
    await assert.rejects(() => missingPage.goto(`${base}missing-issue-94?x=1`), /net::ERR_/);
  } finally {
    await missingPage.close();
  }
});
