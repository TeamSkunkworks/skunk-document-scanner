import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, loadBuiltChunk, preview } from './test-vite.js';

async function loadBuiltOutputModule(t) {
  const chunkUrl = await loadBuiltChunk(t, /^output-.*\.js$/);
  assert.ok(chunkUrl, 'Expected built output-*.js in dist assets');
  const mod = await import(chunkUrl);
  const recognizePages = mod.recognizePages ?? Object.values(mod).find((fn) => typeof fn === 'function' && fn.length === 4);
  const releaseOcrWorker = mod.releaseOcrWorker;
  assert.ok(recognizePages, 'Expected recognizePages export');
  return { recognizePages, releaseOcrWorker };
}

test('unit: recognizePages keeps length 4, aborts fetch cleanly, times out unresponsive recognize, and terminates workers', async (t) => {
  const prevWorker = globalThis.Worker;
  const prevFetch = globalThis.fetch;
  const workers = [];
  let hangFetch = false;
  let hangRecognizeAt = -1;
  let recognizeCount = 0;

  globalThis.Worker = class MockWorker {
    constructor() {
      this.actions = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage({ jobId, action }) {
      this.actions.push(action);
      if (action === 'recognize') {
        recognizeCount += 1;
        if (recognizeCount === hangRecognizeAt) {
          return;
        }
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        const data = action === 'recognize'
          ? { text: `page-${recognizeCount}`, blocks: [{ paragraphs: [{ lines: [{ text: `page-${recognizeCount}`, bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } }] }] }] }
          : {};
        this.onmessage?.({ data: { jobId, status: 'resolve', data } });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };

  globalThis.fetch = (url, init) => {
    if (!hangFetch) {
      return Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    }
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      }, { once: true });
    });
  };

  t.after(() => {
    globalThis.Worker = prevWorker;
    globalThis.fetch = prevFetch;
  });

  const { recognizePages, releaseOcrWorker } = await loadBuiltOutputModule(t);
  assert.equal(recognizePages.length, 4);

  const fakeImage = { arrayBuffer: async () => new ArrayBuffer(4) };

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => recognizePages([fakeImage], 'eng', undefined, { signal: preAborted.signal }),
    (error) => error?.name === 'AbortError' && /중단/.test(error.message),
  );
  assert.equal(workers.length, 0);

  hangFetch = true;
  const fetchAbort = new AbortController();
  const fetchPromise = recognizePages([fakeImage], 'eng', undefined, { signal: fetchAbort.signal });
  setTimeout(() => fetchAbort.abort(), 15);
  await assert.rejects(fetchPromise, (error) => error?.name === 'AbortError' && /중단/.test(error.message));
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);

  workers.length = 0;

  hangFetch = false;
  hangRecognizeAt = 1;
  recognizeCount = 0;
  await assert.rejects(
    () => recognizePages([fakeImage], 'eng', undefined, { pageTimeoutMs: 30 }),
    (error) => /시간이 초과/.test(error.message),
  );
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);

  workers.length = 0;
  hangRecognizeAt = -1;
  recognizeCount = 0;
  const initial = await recognizePages([fakeImage], 'eng');
  assert.equal(initial[0].text, 'page-1');
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);

  const delivered = [];
  hangRecognizeAt = 3;
  const midAbort = new AbortController();
  await assert.rejects(
    () => recognizePages(
      [fakeImage, fakeImage],
      'eng',
      undefined,
      (index, page) => {
        delivered.push({ index, text: page.text });
        if (index === 0) setTimeout(() => midAbort.abort(), 10);
      },
      { signal: midAbort.signal },
    ),
    (error) => error?.name === 'AbortError' && error.partialResults?.length === 1,
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, 'page-2');
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);

  workers.length = 0;
  hangRecognizeAt = -1;
  const recovered = await recognizePages([fakeImage], 'eng');
  assert.equal(recovered[0].text, 'page-4');
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, false);
  releaseOcrWorker?.();
});

async function createPageFixtures(browser) {
  const page = await browser.newPage();
  try {
    const encoded = await page.evaluate(() => {
      return ['FIRST', 'SECOND', 'THIRD'].map((label) => {
        const sheet = document.createElement('canvas');
        sheet.width = 800;
        sheet.height = 600;
        const ctx = sheet.getContext('2d');
        ctx.fillStyle = '#faf8f0';
        ctx.fillRect(0, 0, 800, 600);
        ctx.fillStyle = '#15231c';
        ctx.font = 'bold 48px Arial';
        ctx.fillText(label, 120, 200);
        return sheet.toDataURL('image/png').split(',')[1];
      });
    });
    return encoded.map((data, index) => ({
      name: `doc-${index + 1}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(data, 'base64'),
    }));
  } finally {
    await page.close();
  }
}

async function setupControlledOcrPage(browser, origin, t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => {
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.__ocrMock = {
      behavior: 'normal',
      recognizeCalls: 0,
      hangAtCall: 0,
      failAtCall: 0,
      terminatedWorkers: 0,
      pendingResolve: null,
      timeoutDelayMs: 60000,
    };
    window.setTimeout = (fn, delay, ...args) => {
      const effectiveDelay = delay === 60000 ? window.__ocrMock.timeoutDelayMs : delay;
      return nativeSetTimeout(fn, effectiveDelay, ...args);
    };
    window.Worker = class ControlledOcrWorker {
      constructor() {
        this.terminated = false;
      }
      postMessage({ jobId, action }) {
        if (this.terminated) return;
        if (action !== 'recognize') {
          queueMicrotask(() => {
            if (this.terminated) return;
            this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
          });
          return;
        }
        window.__ocrMock.recognizeCalls += 1;
        const callNumber = window.__ocrMock.recognizeCalls;
        if (window.__ocrMock.hangAtCall === callNumber || window.__ocrMock.behavior === 'hang') {
          window.__ocrMock.pendingJob = { worker: this, jobId, callNumber };
          return;
        }
        nativeSetTimeout(() => {
          if (this.terminated) return;
          if (window.__ocrMock.failAtCall === callNumber) {
            this.onmessage?.({ data: { jobId, status: 'reject', data: `모의 ${callNumber}번째 인식 실패` } });
            return;
          }
          const text = `인식 결과 ${callNumber}`;
          this.onmessage?.({
            data: {
              jobId,
              status: 'resolve',
              data: {
                text,
                blocks: [{ paragraphs: [{ lines: [{ text, bbox: { x0: 10, y0: 10, x1: 100, y1: 40 } }] }] }],
              },
            },
          });
        }, 25);
      }
      terminate() {
        if (!this.terminated) {
          this.terminated = true;
          window.__ocrMock.terminatedWorkers += 1;
        }
      }
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
  });
  await page.goto(origin);
  await page.getByRole('heading', { name: '아직 스캔한 문서가 없어요' }).waitFor();
  return { page, errors };
}

async function importFixtures(page, fixtures) {
  await page.locator('.hero').getByRole('button', { name: '사진·PDF 가져오기' }).click();
  const scanDialog = page.getByRole('dialog');
  await scanDialog.locator('input[type="file"]').setInputFiles(fixtures);
  await scanDialog.getByRole('button', { name: `완료 · ${fixtures.length}장` }).click();
  await scanDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: new RegExp(`^${fixtures.length}페이지`) }).waitFor();
}

test('E2E: cancel mid-run, unresponsive timeout, partial apply, and resume without recomputing completed pages', { timeout: 90_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-17-e2e-'));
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
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium();
  const fixtures = await createPageFixtures(browser);

  await t.test('canceling multi-page OCR via button and Escape preserves existing text, applies completed pages explicitly, and resumes remaining pages without recomputing', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('현재 페이지 텍스트').fill('기존 1페이지 교정본');
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await page.evaluate(() => {
      window.__ocrMock.hangAtCall = 3;
      window.__ocrMock.recognizeCalls = 0;
    });

    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-overwrite-confirm]').waitFor();
    await dialog.locator('[data-ocr-replace-edited]').click();

    const cancelButton = dialog.locator('[data-ocr-cancel]');
    await cancelButton.waitFor({ state: 'visible' });
    assert.equal(await cancelButton.isDisabled(), false);

    await page.waitForFunction(() => window.__ocrMock.pendingJob?.callNumber === 3);
    assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), true);

    await page.keyboard.press('Escape');
    await dialog.getByText(/총 3장 중 1~2페이지 인식을 완료했고, 3페이지에서 중단됐어요/).waitFor();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), false);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '기존 1페이지 교정본');
    assert.equal(await page.evaluate(() => window.__ocrMock.terminatedWorkers), 1);

    await dialog.locator('[data-ocr-apply-partial]').waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').textContent(), '완료한 2장 적용');
    assert.equal(await dialog.locator('[data-ocr-resume]').textContent(), '남은 1장 이어서 인식');

    await dialog.locator('[data-ocr-apply-partial]').click();
    await dialog.getByText('완료한 1~2페이지 결과를 적용했어요. 남은 1장을 이어서 인식할 수 있어요.').waitFor();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
    assert.equal(await dialog.locator('[data-preserved-text]').textContent(), '기존 1페이지 교정본');
    assert.equal(await dialog.locator('[data-ocr-apply-partial]').isVisible(), false);
    assert.equal(await dialog.locator('[data-ocr-resume]').isVisible(), true);

    await page.evaluate(() => {
      window.__ocrMock.hangAtCall = 0;
      window.__ocrMock.recognizeCalls = 0;
    });
    await dialog.locator('[data-ocr-resume]').click();
    await dialog.getByText('문자 인식을 완료했어요. 교체된 교정본은 해당 페이지의 문자 인식 창에서 복구할 수 있어요.').waitFor();
    assert.equal(await page.evaluate(() => window.__ocrMock.recognizeCalls), 1);

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^3페이지/ }).click();
    await page.getByText('텍스트 있음', { exact: true }).waitFor();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
    assert.deepEqual(errors, []);
  });

  await t.test('unresponsive worker times out cleanly, allows closing and retrying in the same dialog, and mid-page failure resumes without recomputing', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');

    await page.evaluate(() => {
      window.__ocrMock.timeoutDelayMs = 120;
      window.__ocrMock.behavior = 'hang';
      window.__ocrMock.recognizeCalls = 0;
    });

    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText(/문자 인식 시간이 초과되었습니다/).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '닫기' }).isDisabled(), false);
    assert.equal(await page.evaluate(() => window.__ocrMock.terminatedWorkers), 1);

    await page.evaluate(() => {
      window.__ocrMock.timeoutDelayMs = 60000;
      window.__ocrMock.behavior = 'normal';
      window.__ocrMock.failAtCall = 3;
      window.__ocrMock.recognizeCalls = 0;
    });

    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.getByText(/총 3장 중 1~2페이지 인식을 완료했고, 3페이지에서 실패했어요/).waitFor();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '');

    await page.evaluate(() => {
      window.__ocrMock.failAtCall = 0;
      window.__ocrMock.recognizeCalls = 0;
    });
    await dialog.locator('[data-ocr-resume]').click();
    await dialog.getByText('문자 인식을 완료했어요.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__ocrMock.recognizeCalls), 1);
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 2');
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^3페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 1');
    assert.deepEqual(errors, []);
  });

  await t.test('cancel button aborts mid-run and closing dialog after timeout works cleanly without overwriting saved text', async (sub) => {
    const { page, errors } = await setupControlledOcrPage(browser, origin, sub);
    await importFixtures(page, fixtures);

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('현재 페이지 텍스트').fill('보존될 텍스트');
    await dialog.getByRole('button', { name: '텍스트 저장' }).click();
    await dialog.getByText('텍스트를 저장했어요.').waitFor();

    await page.evaluate(() => {
      window.__ocrMock.hangAtCall = 2;
      window.__ocrMock.recognizeCalls = 0;
    });

    await dialog.getByLabel('범위').selectOption('all');
    await dialog.getByRole('button', { name: '문자 인식 시작' }).click();
    await dialog.locator('[data-ocr-skip-edited]').click();

    await page.waitForFunction(() => window.__ocrMock.pendingJob?.callNumber === 2);
    await dialog.locator('[data-ocr-cancel]').click();
    await dialog.getByText(/총 2장 중 2페이지 인식을 완료했고, 3페이지에서 중단됐어요/).waitFor();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '보존될 텍스트');

    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.locator('[data-ocr-discard-confirm]').waitFor({ state: 'visible' });
    await dialog.locator('[data-ocr-discard-results]').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.reload();

    await page.getByRole('button', { name: /^1페이지/ }).click();
    await page.getByRole('button', { name: '문자 인식', exact: true }).click();
    assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '보존될 텍스트');
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^2페이지/ }).click();
    assert.equal(await page.getByText('텍스트 있음', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  });
});

test('unit: kor+eng 모델 로드 중 한 요청이 실패하면 나머지 readAsset signal을 즉시 중단한다', async (t) => {
  const { recognizePages, releaseOcrWorker } = await loadBuiltOutputModule(t);
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  const signals = new Map();
  const workers = [];
  globalThis.Worker = class MockWorker {
    constructor() {
      this.actions = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage({ jobId, action }) {
      this.actions.push(action);
      if (action === 'load') return;
      queueMicrotask(() => {
        if (this.terminated) return;
        this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };
  globalThis.fetch = async (url, options = {}) => {
    const key = String(url);
    signals.set(key, options.signal);
    if (key.includes('kor')) {
      throw new Error('kor model fetch failed');
    }
    return new Promise((_, reject) => {
      options.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  };
  try {
    await assert.rejects(
      () => recognizePages([new Blob(['a'], { type: 'image/png' })], 'kor+eng', () => {}),
      /한국어 인식 모델 파일을 불러올 수 없습니다/,
    );
    const engEntry = [...signals.entries()].find(([url]) => url.includes('eng'));
    assert.ok(engEntry, 'eng model fetch가 시작되어야 합니다');
    assert.equal(engEntry[1]?.aborted, true);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    releaseOcrWorker?.();
  }
});

test('unit: 모델 다운로드와 워커 코어 로드가 서로의 완료를 기다리지 않고 병렬로 시작된다', async (t) => {
  const { recognizePages, releaseOcrWorker } = await loadBuiltOutputModule(t);
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  let fetchCalls = 0;
  let loadStarted = false;
  let fetchResolved = false;
  let loadResolved = false;
  let loadStartedBeforeFetchResolved = false;
  let fetchStartedBeforeLoadResolved = false;
  const pendingResolvers = [];
  const workers = [];
  const barrierController = new AbortController();
  let barrierTimedOut = false;
  const watchdog = setTimeout(() => {
    barrierTimedOut = true;
    barrierController.abort();
  }, 1000);
  watchdog.unref?.();

  function releaseWhenBothStarted() {
    if (fetchCalls === 2 && loadStarted) {
      clearTimeout(watchdog);
      while (pendingResolvers.length > 0) {
        pendingResolvers.shift()();
      }
    }
  }

  globalThis.Worker = class BarrierLoadWorker {
    constructor() {
      this.actions = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage({ jobId, action }) {
      this.actions.push(action);
      if (action === 'load') {
        loadStarted = true;
        loadStartedBeforeFetchResolved = !fetchResolved;
        pendingResolvers.push(() => {
          if (this.terminated) return;
          loadResolved = true;
          this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
        });
        releaseWhenBothStarted();
        return;
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        const data = action === 'recognize'
          ? { text: 'parallel-ok', blocks: [{ paragraphs: [{ lines: [{ text: 'parallel-ok', bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } }] }] }] }
          : {};
        this.onmessage?.({ data: { jobId, status: 'resolve', data } });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };

  globalThis.fetch = (url, options = {}) => {
    fetchCalls += 1;
    fetchStartedBeforeLoadResolved = !loadResolved;
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      pendingResolvers.push(() => {
        options.signal?.removeEventListener('abort', onAbort);
        fetchResolved = true;
        resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
      });
      releaseWhenBothStarted();
    });
  };

  try {
    let results;
    try {
      results = await recognizePages(
        [{ arrayBuffer: async () => new ArrayBuffer(4) }],
        'kor+eng',
        undefined,
        { signal: barrierController.signal },
      );
    } catch (error) {
      if (barrierTimedOut) {
        assert.fail('모델 다운로드와 워커 로드가 병렬로 시작되지 않아 배리어 대기 시간이 초과되었습니다.');
      }
      throw error;
    }
    assert.equal(results[0].text, 'parallel-ok');
    assert.equal(loadStartedBeforeFetchResolved, true);
    assert.equal(fetchStartedBeforeLoadResolved, true);
    assert.equal(workers.length, 1);
    assert.deepEqual(workers[0].actions, ['load', 'loadLanguage', 'initialize', 'recognize']);
  } finally {
    clearTimeout(watchdog);
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    releaseOcrWorker?.();
  }
});

test('unit: 워커 load 실패·타임아웃 또는 모델 다운로드 타임아웃 시 진행 중인 readAsset signal을 즉시 중단하고 워커를 종료한다', async (t) => {
  const { recognizePages, releaseOcrWorker } = await loadBuiltOutputModule(t);
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  let loadMode = 'reject';
  const signals = new Map();
  const workers = [];

  globalThis.Worker = class FailingLoadWorker {
    constructor() {
      this.actions = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage({ jobId, action }) {
      this.actions.push(action);
      if (action === 'load') {
        if (loadMode === 'reject') {
          queueMicrotask(() => {
            if (this.terminated) return;
            this.onmessage?.({ data: { jobId, status: 'reject', data: 'worker core load failed' } });
          });
          return;
        }
        if (loadMode === 'timeout') {
          return;
        }
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        const data = action === 'recognize' ? { text: 'slow-download-ok', blocks: [] } : {};
        this.onmessage?.({ data: { jobId, status: 'resolve', data } });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };

  globalThis.fetch = (url, options = {}) => {
    const key = String(url);
    signals.set(key, options.signal);
    return new Promise((_, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const keepAlive = setTimeout(() => {}, 5000);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  };

  try {
    loadMode = 'reject';
    await assert.rejects(
      () => recognizePages([{ arrayBuffer: async () => new ArrayBuffer(4) }], 'kor+eng'),
      /worker core load failed/,
    );
    assert.equal(signals.size, 2);
    for (const signal of signals.values()) {
      assert.equal(signal?.aborted, true);
    }
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);

    signals.clear();
    workers.length = 0;
    loadMode = 'timeout';
    await assert.rejects(
      () => recognizePages([{ arrayBuffer: async () => new ArrayBuffer(4) }], 'kor+eng', undefined, { startupTimeoutMs: 30 }),
      { message: '문자 인식 엔진 초기화 시간이 초과되었습니다. 다시 시도해 주세요.' },
    );
    assert.equal(signals.size, 2);
    for (const signal of signals.values()) {
      assert.equal(signal?.aborted, true);
    }
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);

    signals.clear();
    workers.length = 0;
    loadMode = 'resolve';
    await assert.rejects(
      () => recognizePages([{ arrayBuffer: async () => new ArrayBuffer(4) }], 'kor+eng', undefined, { downloadTimeoutMs: 30 }),
      /문자 인식 엔진 초기화 시간이 초과되었습니다\. 네트워크 연결과 모델 다운로드를 확인한 뒤 다시 시도해 주세요\./,
    );
    assert.equal(signals.size, 2);
    for (const signal of signals.values()) {
      assert.equal(signal?.aborted, true);
    }
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);

    signals.clear();
    workers.length = 0;
    loadMode = 'resolve';
    globalThis.fetch = (url, options = {}) => {
      signals.set(String(url), options.signal);
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
        }, 45);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    };
    const slowDownloadResults = await recognizePages(
      [{ arrayBuffer: async () => new ArrayBuffer(4) }],
      'kor+eng',
      undefined,
      { startupTimeoutMs: 20, downloadTimeoutMs: 300 },
    );
    assert.equal(slowDownloadResults.length, 1);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, false);
    releaseOcrWorker?.();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    releaseOcrWorker?.();
  }
});

test('unit: 초기화 단계(onProgress, load 직후, loadLanguage, initialize) 외부 취소 시 워커를 정리하고 중단한다', async (t) => {
  const { recognizePages, releaseOcrWorker } = await loadBuiltOutputModule(t);
  const originalFetch = globalThis.fetch;
  const originalWorker = globalThis.Worker;
  const fakeImage = { arrayBuffer: async () => new ArrayBuffer(4) };
  let abortStage = null;
  let activeController = null;
  const workers = [];

  globalThis.Worker = class StageAbortWorker {
    constructor() {
      this.actions = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage({ jobId, action }) {
      this.actions.push(action);
      if (action === 'load' && abortStage === 'after-load') {
        setTimeout(() => {
          if (this.terminated) return;
          this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
          activeController?.abort();
        }, 5);
        return;
      }
      if (action === 'loadLanguage' && abortStage === 'loadLanguage') {
        setTimeout(() => activeController?.abort(), 5);
        return;
      }
      if (action === 'initialize' && abortStage === 'initialize') {
        setTimeout(() => activeController?.abort(), 5);
        return;
      }
      queueMicrotask(() => {
        if (this.terminated) return;
        this.onmessage?.({ data: { jobId, status: 'resolve', data: {} } });
      });
    }
    terminate() {
      this.terminated = true;
    }
  };

  globalThis.fetch = () => Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });

  try {
    workers.length = 0;
    abortStage = null;
    activeController = new AbortController();
    await assert.rejects(
      () => recognizePages([fakeImage], 'eng', () => activeController.abort(), { signal: activeController.signal }),
      (error) => error?.name === 'AbortError' && /중단/.test(error.message),
    );
    assert.equal(workers.length, 0);

    workers.length = 0;
    abortStage = 'after-load';
    activeController = new AbortController();
    await assert.rejects(
      () => recognizePages([fakeImage], 'eng', undefined, { signal: activeController.signal }),
      (error) => error?.name === 'AbortError' && /중단/.test(error.message),
    );
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(workers[0].actions, ['load']);

    workers.length = 0;
    abortStage = 'loadLanguage';
    activeController = new AbortController();
    await assert.rejects(
      () => recognizePages([fakeImage], 'eng', undefined, { signal: activeController.signal }),
      (error) => error?.name === 'AbortError' && /중단/.test(error.message),
    );
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(workers[0].actions, ['load', 'loadLanguage']);

    workers.length = 0;
    abortStage = 'initialize';
    activeController = new AbortController();
    await assert.rejects(
      () => recognizePages([fakeImage], 'eng', undefined, { signal: activeController.signal }),
      (error) => error?.name === 'AbortError' && /중단/.test(error.message),
    );
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(workers[0].actions, ['load', 'loadLanguage', 'initialize']);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Worker = originalWorker;
    releaseOcrWorker?.();
  }
});

test('E2E: 인식 완료 후 저장 실패 시 저장 실패로 분류하고 재적용으로 완료한다', { timeout: 90_000 }, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue-17-save-err-'));
  const outDir = join(work, 'site');
  let server;
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    if (server) await new Promise((resolve) => server.httpServer.close(resolve));
    await rm(work, { recursive: true, force: true });
  });
  await build({
    build: { outDir, emptyOutDir: true },
    logLevel: 'silent',
  });
  server = await preview({
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
    build: { outDir },
    logLevel: 'silent',
  });
  const addr = server.httpServer.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  browser = await launchChromium();
  const fixtures = (await createPageFixtures(browser)).slice(0, 2);
  const { page, errors } = await setupControlledOcrPage(browser, origin, t);
  await importFixtures(page, fixtures);
  await page.evaluate(() => {
    window.__saveControl = { failNext: true };
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (value?.pages && window.__saveControl.failNext) {
        window.__saveControl.failNext = false;
        throw new DOMException('save failed', 'UnknownError');
      }
      return originalPut.call(this, value, ...rest);
    };
  });

  await page.getByRole('button', { name: '문자 인식', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('범위').selectOption('all');
  await dialog.getByRole('button', { name: '문자 인식 시작' }).click();

  await dialog.getByText('인식은 완료했지만 저장하지 못했어요. 완료한 결과를 적용하거나 다시 저장해 주세요.').waitFor();
  await dialog.getByText('총 2장 중 1~2페이지 인식 완료, 저장 실패').waitFor();
  assert.equal(await dialog.getByRole('button', { name: /이어서 인식/ }).isVisible(), false);
  const applyButton = dialog.getByRole('button', { name: '완료한 2장 적용' });
  assert.equal(await applyButton.isVisible(), true);

  await applyButton.click();
  await dialog.getByText('문자 인식을 완료했어요.').waitFor();
  assert.equal(await dialog.getByLabel('현재 페이지 텍스트').inputValue(), '인식 결과 2');
  assert.deepEqual(errors, []);
});
