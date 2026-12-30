import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from './test-vite.js';
import { launchChromium } from './launch-chromium.js';

async function assertConnection(context, page, resource, online, text) {
  await context.setOffline(!online);
  await page.waitForFunction((expected) => navigator.onLine === expected, online);
  await resource.status.getByText(text).waitFor();
  assert.equal(await resource.button.isEnabled(), online);
}

test('열린 OCR·PDF 창에서 연결 전환이 준비 상태만 갱신한다', { timeout: 45_000 }, async (t) => {
  const server = await preview({ logLevel: 'error', preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => new Promise((resolve) => {
    server.httpServer.close(resolve);
    server.httpServer.closeAllConnections();
  }));
  const browser = await launchChromium();
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.preparations = 0;
    const worker = {
      postMessage({ type }, [port]) {
        if (type === 'skunk:optional-resources-status') {
          port.postMessage({ type, state: 'missing' });
        } else if (type === 'skunk:prepare-optional-resources') {
          window.preparations += 1;
          window.finishPreparation = () => port.postMessage({ type: 'skunk:optional-resources-status', state: 'missing' });
          port.postMessage({ type: 'skunk:optional-resources-progress', completed: 1, total: 2 });
        }
      },
    };
    Object.defineProperty(navigator.serviceWorker, 'getRegistrations', {
      value: async () => [{ scope: new URL('./', document.baseURI).href, active: worker }],
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#faf8f0';
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = '#15231c';
    ctx.font = '48px Arial';
    ctx.fillText('TEST', 120, 200);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles({ name: 'doc.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^1페이지/ }).click();

  for (const kind of ['ocr', 'pdf']) {
    const offline = /네트워크에 연결한 뒤 오프라인으로 준비/;
    const online = /아직 내려받지 않았어요/;
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await page.getByRole('button', { name: kind === 'ocr' ? '문자 인식' : '내보내기', exact: true }).click();
    const resource = {
      status: dialog.locator(`[data-${kind}-resource-status]`),
      button: dialog.locator(`[data-prepare-${kind}]`),
    };
    const ocr = kind === 'ocr';
    const mode = ocr ? dialog.getByLabel('언어') : dialog.getByRole('radio', { name: '직접 선택' });
    if (ocr) await mode.selectOption('eng');
    else await mode.check();
    const input = dialog.getByLabel(ocr ? '현재 페이지 텍스트' : '내보낼 페이지 번호 또는 범위');
    const draft = ocr ? '저장하지 않은 교정문' : ' 1 ';
    await input.fill(draft);
    await assertConnection(context, page, resource, false, offline);
    const calls = await page.evaluate(() => window.preparations);
    for (const connected of [true, false, true]) {
      await assertConnection(context, page, resource, connected, connected ? online : offline);
      assert.equal(await input.inputValue(), draft);
      assert.equal(await input.evaluate((node) => node === document.activeElement), true);
      if (ocr) assert.equal(await mode.inputValue(), 'eng');
      else assert.equal(await mode.isChecked(), true);
      assert.equal(await page.evaluate(() => window.preparations), calls);
    }

    await resource.button.click();
    await resource.status.getByText(/내려받는 중이에요.*1\/2/).waitFor();
    for (const connected of [false, true]) {
      await context.setOffline(!connected);
      await page.waitForFunction((expected) => navigator.onLine === expected, connected);
      assert.match(await resource.status.textContent(), /내려받는 중이에요.*1\/2/);
      assert.equal(await resource.button.isVisible(), false);
    }
    assert.equal(await page.evaluate(() => window.preparations), calls + 1);
    await page.evaluate(() => window.finishPreparation());
    await resource.status.getByText(/준비하지 못했어요/).waitFor();
    if (ocr) await dialog.getByRole('button', { name: '수정 취소' }).click();
    const closedStatus = await resource.status.elementHandle();
    const closedButton = await resource.button.elementHandle();
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'detached' });
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    assert.equal(await closedButton.evaluate((node) => node.disabled), false);
    assert.match(await closedStatus.textContent(), /준비하지 못했어요/);
  }
});
