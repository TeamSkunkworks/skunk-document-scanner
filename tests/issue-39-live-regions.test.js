import assert from 'node:assert/strict';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { preview } from './test-vite.js';
import { announce, isBusy, setBusy } from '../src/ui.js';

test('live regions are present and visually hidden before startup and the first toast updates in place', { timeout: 30_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const appAssets = /\/assets\/[^/]+\.(?:js|css)$/;
  await page.route(appAssets, (route) => route.abort());
  await page.goto(origin);

  for (const [id, role] of [['live-polite', 'status'], ['live-assertive', 'alert'], ['toast', 'status']]) {
    const region = page.locator(`#${id}`);
    assert.equal(await page.getByRole(role).and(region).count(), 1);
    const initial = await region.evaluate((element) => {
      const style = getComputedStyle(element);
      const { width, height } = element.getBoundingClientRect();
      return { text: element.textContent, display: style.display, clip: style.clipPath, width, height };
    });
    assert.equal(initial.text, '');
    assert.notEqual(initial.display, 'none');
    assert.notEqual(initial.clip, 'none');
    assert.ok(initial.width <= 1 && initial.height <= 1);
  }

  await page.unroute(appAssets);
  await page.reload();
  const button = page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' });
  await button.focus();
  const toast = await page.locator('#toast').elementHandle();
  await page.goto(`${origin}/#doc=missing`);
  await page.locator('#toast').filter({ hasText: '요청한 문서를 찾을 수 없어요.' }).waitFor();
  assert.equal(await toast.evaluate((element) => element === document.querySelector('#toast')), true);
  assert.equal(await button.evaluate((element) => element === document.activeElement), true);
});

test('rapid repeats produce one replay and do not delay other messages', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  function makeRegion() {
    const writes = [];
    return {
      writes,
      isConnected: true,
      hasAttribute: () => true,
      set textContent(value) { writes.push(value); },
    };
  }
  const polite = makeRegion();
  const assertive = makeRegion();
  globalThis.document = { querySelector: (selector) => selector === '#live-polite' ? polite : assertive };
  t.after(() => { delete globalThis.document; });

  const progress = '문자 인식기를 여는 중…';
  announce(progress);
  assert.deepEqual(polite.writes, [progress]);
  for (let repeat = 0; repeat < 10; repeat += 1) announce(progress);
  t.mock.timers.tick(100);
  assert.deepEqual(polite.writes, [progress, '', progress]);

  const error = '사진을 가져오지 못했어요.';
  announce(error, { assertive: true });
  announce(error, { assertive: true });
  t.mock.timers.tick(60);
  assert.deepEqual(assertive.writes, [error, '', error]);

  t.mock.timers.tick(840);
  announce(progress);
  announce(progress);
  t.mock.timers.tick(60);
  assert.deepEqual(polite.writes, [progress, '', progress, '', progress]);

  const complete = '문자 인식을 완료했어요.';
  t.mock.timers.tick(940);
  announce(progress);
  announce(complete);
  t.mock.timers.tick(60);
  assert.deepEqual(polite.writes, [progress, '', progress, '', progress, '', complete]);
});

test('setBusy locks dialogs with data-busy without setting aria-busy on the dialog ancestor', () => {
  const attributes = new Map();
  const closeButton = { disabled: false };
  const dialog = {
    setAttribute(name, value) { attributes.set(name, value); },
    removeAttribute(name) { attributes.delete(name); },
    hasAttribute(name) { return attributes.has(name); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    querySelector(selector) { return selector === '[data-close]' ? closeButton : null; },
  };

  assert.equal(isBusy(dialog), false);
  setBusy(dialog, true);
  assert.equal(isBusy(dialog), true);
  assert.equal(dialog.getAttribute('data-busy'), 'true');
  assert.equal(dialog.getAttribute('aria-busy'), null);
  assert.equal(closeButton.disabled, true);

  setBusy(dialog, false);
  assert.equal(isBusy(dialog), false);
  assert.equal(dialog.getAttribute('data-busy'), null);
  assert.equal(dialog.getAttribute('aria-busy'), null);
  assert.equal(closeButton.disabled, false);
});
