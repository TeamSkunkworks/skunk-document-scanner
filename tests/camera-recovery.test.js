import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from 'vite';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-camera-recovery-'));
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

async function installCameraMock(page) {
  await page.addInitScript(() => {
    const state = {
      nextBehavior: 'live',
      nextLabel: 'PAGE ONE',
      streams: [],
      observers: [],
      activeVideoResizeListeners: new Set(),
      activeTickTimers: new Set(),
      totalTickTimers: 0,
      maxConcurrentTickTimers: 0,
    };

    const { addEventListener, removeEventListener } = HTMLVideoElement.prototype;
    HTMLVideoElement.prototype.addEventListener = function (type, listener, options) {
      if (type === 'resize') state.activeVideoResizeListeners.add(listener);
      return addEventListener.call(this, type, listener, options);
    };
    HTMLVideoElement.prototype.removeEventListener = function (type, listener, options) {
      if (type === 'resize') state.activeVideoResizeListeners.delete(listener);
      return removeEventListener.call(this, type, listener, options);
    };

    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class TrackedResizeObserver extends NativeResizeObserver {
      constructor(callback) {
        super(callback);
        this.__tracker = { active: false, observes: 0, disconnects: 0 };
        state.observers.push(this.__tracker);
      }
      observe(...args) {
        this.__tracker.active = true;
        this.__tracker.observes += 1;
        return super.observe(...args);
      }
      disconnect(...args) {
        this.__tracker.active = false;
        this.__tracker.disconnects += 1;
        return super.disconnect(...args);
      }
    };

    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    window.setTimeout = (fn, delay, ...args) => {
      if (delay === 190 && typeof fn === 'function') {
        state.totalTickTimers += 1;
        let id;
        id = origSetTimeout((...cbArgs) => {
          state.activeTickTimers.delete(id);
          return fn(...cbArgs);
        }, delay, ...args);
        state.activeTickTimers.add(id);
        state.maxConcurrentTickTimers = Math.max(state.maxConcurrentTickTimers, state.activeTickTimers.size);
        return id;
      }
      return origSetTimeout(fn, delay, ...args);
    };
    window.clearTimeout = (id) => {
      state.activeTickTimers.delete(id);
      return origClearTimeout(id);
    };

    function drawSheet(canvas, label, pulse = false) {
      const ctx = canvas.getContext('2d');
      ctx.setTransform(canvas.width / 640, 0, 0, canvas.height / 480, 0, 0);
      ctx.fillStyle = '#243e34';
      ctx.fillRect(0, 0, 640, 480);
      if (pulse) {
        ctx.fillStyle = '#253f35';
        ctx.fillRect(0, 0, 2, 2);
      }
      ctx.fillStyle = '#faf8f0';
      ctx.beginPath();
      ctx.moveTo(85, 45);
      ctx.lineTo(555, 55);
      ctx.lineTo(565, 435);
      ctx.lineTo(75, 425);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#15231c';
      ctx.font = 'bold 42px Arial';
      ctx.fillText(label, 150, 180);
      ctx.fillRect(150, 230, 260, 14);
      ctx.fillRect(150, 270, 220, 14);
    }

    function makeCanvasStream(label) {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      let pulse = false;
      drawSheet(canvas, label, pulse);
      const pump = window.setInterval(() => {
        pulse = !pulse;
        drawSheet(canvas, label, pulse);
      }, 80);

      const stream = canvas.captureStream(15);
      const [track] = stream.getVideoTracks();
      const trackInfo = {
        stopCalls: 0,
        endedAdds: 0,
        endedRemoves: 0,
        activeEndedListeners: new Set(),
        maxEndedListeners: 0,
        track,
      };
      const origStop = track.stop.bind(track);
      track.stop = () => {
        trackInfo.stopCalls += 1;
        window.clearInterval(pump);
        return origStop();
      };
      const origTrackAdd = track.addEventListener.bind(track);
      const origTrackRemove = track.removeEventListener.bind(track);
      track.addEventListener = (type, listener, options) => {
        if (type === 'ended') {
          trackInfo.endedAdds += 1;
          trackInfo.activeEndedListeners.add(listener);
          trackInfo.maxEndedListeners = Math.max(trackInfo.maxEndedListeners, trackInfo.activeEndedListeners.size);
        }
        return origTrackAdd(type, listener, options);
      };
      track.removeEventListener = (type, listener, options) => {
        if (type === 'ended') {
          trackInfo.endedRemoves += 1;
          trackInfo.activeEndedListeners.delete(listener);
        }
        return origTrackRemove(type, listener, options);
      };

      const streamInfo = {
        removeTrackAdds: 0,
        removeTrackRemoves: 0,
        activeRemoveTrackListeners: new Set(),
        maxRemoveTrackListeners: 0,
        stream,
        trackInfo,
        canvas,
        pump,
      };
      const origStreamAdd = stream.addEventListener.bind(stream);
      const origStreamRemove = stream.removeEventListener.bind(stream);
      stream.addEventListener = (type, listener, options) => {
        if (type === 'removetrack') {
          streamInfo.removeTrackAdds += 1;
          streamInfo.activeRemoveTrackListeners.add(listener);
          streamInfo.maxRemoveTrackListeners = Math.max(
            streamInfo.maxRemoveTrackListeners,
            streamInfo.activeRemoveTrackListeners.size,
          );
        }
        return origStreamAdd(type, listener, options);
      };
      stream.removeEventListener = (type, listener, options) => {
        if (type === 'removetrack') {
          streamInfo.removeTrackRemoves += 1;
          streamInfo.activeRemoveTrackListeners.delete(listener);
        }
        return origStreamRemove(type, listener, options);
      };

      state.streams.push(streamInfo);
      return stream;
    }

    const mediaDevices = navigator.mediaDevices ?? {};
    mediaDevices.getUserMedia = async () => {
      if (state.nextBehavior === 'deny') {
        throw new DOMException('Permission denied', 'NotAllowedError');
      }
      if (state.nextBehavior === 'fail') {
        throw new DOMException('Device in use', 'NotReadableError');
      }
      return makeCanvasStream(state.nextLabel);
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevices,
    });

    window.__cameraMock = {
      setBehavior(behavior, label = state.nextLabel) {
        state.nextBehavior = behavior;
        state.nextLabel = label;
      },
      resizeLatestFrame(width, height) {
        const { canvas } = state.streams.at(-1);
        canvas.width = width;
        canvas.height = height;
      },
      endLatestTrack(dispatchEnded = true) {
        const current = state.streams.at(-1);
        if (!current) return null;
        const { track } = current.trackInfo;
        track.stop();
        const readyStateAfterStop = track.readyState;
        if (dispatchEnded) track.dispatchEvent(new Event('ended'));
        return { readyStateAfterStop };
      },
      removeLatestTrack() {
        const current = state.streams.at(-1);
        if (!current) return;
        const { stream, trackInfo } = current;
        stream.removeTrack(trackInfo.track);
        stream.dispatchEvent(new Event('removetrack'));
      },
      telemetry() {
        return {
          streamCount: state.streams.length,
          activeTickTimerCount: state.activeTickTimers.size,
          totalTickTimers: state.totalTickTimers,
          maxConcurrentTickTimers: state.maxConcurrentTickTimers,
          activeResizeObservers: state.observers.filter((item) => item.active).length,
          totalResizeObservers: state.observers.length,
          activeVideoResizeListeners: state.activeVideoResizeListeners.size,
          streams: state.streams.map((entry) => ({
            readyState: entry.trackInfo.track.readyState,
            stopCalls: entry.trackInfo.stopCalls,
            endedAdds: entry.trackInfo.endedAdds,
            endedRemoves: entry.trackInfo.endedRemoves,
            activeEndedListeners: entry.trackInfo.activeEndedListeners.size,
            maxEndedListeners: entry.trackInfo.maxEndedListeners,
            removeTrackAdds: entry.removeTrackAdds,
            removeTrackRemoves: entry.removeTrackRemoves,
            activeRemoveTrackListeners: entry.activeRemoveTrackListeners.size,
            maxRemoveTrackListeners: entry.maxRemoveTrackListeners,
          })),
        };
      },
    };
  });
}

async function waitForOutlineFit(page, videoWidth, videoHeight) {
  const fit = await page.waitForFunction(({ videoWidth, videoHeight }) => {
    const stage = document.querySelector('.camera-stage');
    const video = stage.querySelector('video');
    const outline = stage.querySelector('.camera-outline:not([hidden])');
    if (!outline || video.videoWidth !== videoWidth || video.videoHeight !== videoHeight) return false;

    const preview = video.getBoundingClientRect();
    const actual = outline.getBoundingClientRect();
    const scale = Math.min(preview.width / videoWidth, preview.height / videoHeight);
    const width = videoWidth * scale;
    const height = videoHeight * scale;
    const left = preview.left + (preview.width - width) / 2;
    const top = preview.top + (preview.height - height) / 2;
    if (Math.abs(actual.width - width) >= 1 || Math.abs(actual.height - height) >= 1
      || Math.abs(actual.left - left) >= 1 || Math.abs(actual.top - top) >= 1) return false;

    return [stage.clientWidth, stage.clientHeight];
  }, { videoWidth, videoHeight });
  const size = await fit.jsonValue();
  await fit.dispose();
  return size;
}

test('camera refits the outline on video resize and recovers in the same dialog without saving frozen frames', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });

  await installCameraMock(page);
  await page.goto(origin);
  await page.getByRole('button', { name: '새 스캔' }).click();

  const dialog = page.getByRole('dialog');
  const startButton = dialog.locator('[data-start]');
  const shutter = dialog.getByRole('button', { name: '촬영', exact: true });
  const auto = dialog.getByLabel('자동 촬영');
  const video = dialog.locator('video');

  assert.equal(await startButton.textContent(), '카메라 켜기');
  await startButton.click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await video.waitFor({ state: 'visible' });
  assert.equal(await shutter.isDisabled(), false);

  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  const stageSize = await waitForOutlineFit(page, 640, 480);
  await page.evaluate(() => window.__cameraMock.resizeLatestFrame(640, 360));
  assert.deepEqual(await waitForOutlineFit(page, 640, 360), stageSize);

  await auto.check();
  assert.equal(await auto.isChecked(), true);

  const endedResult = await page.evaluate(() => window.__cameraMock.endLatestTrack(true));
  assert.equal(endedResult.readyStateAfterStop, 'ended');

  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).waitFor();
  assert.equal(await auto.isChecked(), false);
  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await video.evaluate((el) => el.hidden && el.srcObject === null), true);
  assert.equal(await dialog.locator('.camera-outline').evaluate((el) => el.hidden), true);
  await dialog.getByText('카메라 연결이 끊어졌어요. 카메라를 다시 켜거나 사진을 가져오세요.').waitFor();
  await dialog.getByText('다시 연결하거나 아래에서 사진을 가져올 수 있어요.').waitFor();
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  const timersAtDisconnect = await page.evaluate(() => window.__cameraMock.telemetry().totalTickTimers);
  await page.evaluate(() => {
    const btn = document.querySelector('[data-shutter]');
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(550);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  const afterWaitStats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(afterWaitStats.activeTickTimerCount, 0);
  assert.equal(afterWaitStats.totalTickTimers, timersAtDisconnect);
  assert.equal(afterWaitStats.activeResizeObservers, 0);
  assert.equal(afterWaitStats.activeVideoResizeListeners, 0);

  await page.evaluate(() => window.__cameraMock.setBehavior('deny'));
  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).click();
  await dialog.getByText('카메라 권한이 거부됐어요. 브라우저 설정에서 허용하거나 사진을 가져오세요.').waitFor();
  assert.equal(await startButton.textContent(), '카메라 다시 켜기');
  assert.equal(await startButton.isDisabled(), false);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.getByRole('button', { name: '사진 선택' }).isDisabled(), false);

  await page.evaluate(() => window.__cameraMock.setBehavior('live', 'PAGE TWO'));
  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await video.waitFor({ state: 'visible' });
  assert.equal(await shutter.isDisabled(), false);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  const reconnectedStageSize = await waitForOutlineFit(page, 640, 480);
  await page.evaluate(() => window.__cameraMock.resizeLatestFrame(640, 360));
  assert.deepEqual(await waitForOutlineFit(page, 640, 360), reconnectedStageSize);
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);

  const stats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(stats.streamCount, 2);
  assert.equal(stats.activeTickTimerCount, 0);
  assert.equal(stats.maxConcurrentTickTimers, 1);
  assert.equal(stats.activeResizeObservers, 0);
  assert.equal(stats.totalResizeObservers, 2);
  assert.equal(stats.activeVideoResizeListeners, 0);
  for (const streamStats of stats.streams) {
    assert.equal(streamStats.readyState, 'ended');
    assert.ok(streamStats.stopCalls >= 1);
    assert.equal(streamStats.endedAdds, 1);
    assert.equal(streamStats.endedRemoves, 1);
    assert.equal(streamStats.activeEndedListeners, 0);
    assert.equal(streamStats.maxEndedListeners, 1);
    assert.equal(streamStats.removeTrackAdds, 1);
    assert.equal(streamStats.removeTrackRemoves, 1);
    assert.equal(streamStats.activeRemoveTrackListeners, 0);
    assert.equal(streamStats.maxRemoveTrackListeners, 1);
  }
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test('camera handles stream removetrack, file import while disconnected, silent track stop, and close cleanup', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  context.on('request', (request) => {
    const url = request.url();
    if (!isAllowedRequestUrl(url, origin)) externalRequests.push(url);
  });

  await installCameraMock(page);
  await page.goto(origin);
  await page.getByRole('button', { name: '새 스캔' }).click();

  const dialog = page.getByRole('dialog');
  const startButton = dialog.locator('[data-start]');
  const shutter = dialog.getByRole('button', { name: '촬영', exact: true });

  await startButton.click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await page.evaluate(() => window.__cameraMock.removeLatestTrack());
  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).waitFor();
  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');

  const photo = {
    name: 'imported.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await dialog.locator('#scan-files').setInputFiles(photo);
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  assert.equal(await startButton.textContent(), '카메라 다시 켜기');
  assert.equal(await startButton.isDisabled(), false);

  await page.evaluate(() => window.__cameraMock.setBehavior('live', 'PAGE THREE'));
  await startButton.click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();

  await page.evaluate(() => window.__cameraMock.endLatestTrack(false));
  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).waitFor();
  await page.waitForTimeout(450);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 2장');

  await dialog.getByRole('button', { name: '닫기' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);

  const stats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(stats.streamCount, 2);
  assert.equal(stats.activeTickTimerCount, 0);
  assert.equal(stats.activeResizeObservers, 0);
  for (const streamStats of stats.streams) {
    assert.equal(streamStats.readyState, 'ended');
    assert.equal(streamStats.activeEndedListeners, 0);
    assert.equal(streamStats.activeRemoveTrackListeners, 0);
  }
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});
