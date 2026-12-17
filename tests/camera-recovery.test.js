import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChromium } from './launch-chromium.js';
import { build, preview } from './test-vite.js';

function isAllowedRequestUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin || parsed.protocol === 'data:' || parsed.protocol === 'blob:';
  } catch {
    return false;
  }
}

async function startApp(t, host = '127.0.0.1') {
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
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0, allowedHosts: [host] } });
  const origin = `http://${host}:${server.httpServer.address().port}`;
  browser = await launchChromium({
    args: host === '127.0.0.1' ? [] : [`--host-resolver-rules=MAP ${host} 127.0.0.1`, '--no-proxy-server'],
  });
  return { browser, origin };
}

async function installCameraMock(page, {
  cameras = [{ kind: 'videoinput', deviceId: 'rear', label: 'Rear camera' }],
  defaultId = 'rear',
} = {}) {
  await page.addInitScript(({ cameras, defaultId }) => {
    const state = {
      nextBehavior: 'live',
      nextLabel: 'PAGE ONE',
      cameraEvents: [],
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

    function makeCanvasStream(initialLabel, camera) {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      let pulse = false;
      let label = initialLabel;
      drawSheet(canvas, label, pulse);
      const pump = window.setInterval(() => {
        pulse = !pulse;
        drawSheet(canvas, label, pulse);
      }, 80);

      const stream = canvas.captureStream(15);
      const [track] = stream.getVideoTracks();
      if (state.nextBehavior === 'muted') {
        Object.defineProperty(track, 'muted', { configurable: true, value: true });
      }
      Object.defineProperty(track, 'label', { value: camera.label });
      const getSettings = track.getSettings.bind(track);
      track.getSettings = () => ({ ...getSettings(), deviceId: camera.deviceId });
      const trackInfo = {
        stopCalls: 0,
        endedAdds: 0,
        endedRemoves: 0,
        activeEndedListeners: new Set(),
        maxEndedListeners: 0,
        muteAdds: 0,
        muteRemoves: 0,
        activeMuteListeners: new Set(),
        unmuteAdds: 0,
        unmuteRemoves: 0,
        activeUnmuteListeners: new Set(),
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
        if (type === 'mute') {
          trackInfo.muteAdds += 1;
          trackInfo.activeMuteListeners.add(listener);
        }
        if (type === 'unmute') {
          trackInfo.unmuteAdds += 1;
          trackInfo.activeUnmuteListeners.add(listener);
        }
        return origTrackAdd(type, listener, options);
      };
      track.removeEventListener = (type, listener, options) => {
        if (type === 'ended') {
          trackInfo.endedRemoves += 1;
          trackInfo.activeEndedListeners.delete(listener);
        }
        if (type === 'mute') {
          trackInfo.muteRemoves += 1;
          trackInfo.activeMuteListeners.delete(listener);
        }
        if (type === 'unmute') {
          trackInfo.unmuteRemoves += 1;
          trackInfo.activeUnmuteListeners.delete(listener);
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
        setLabel(nextLabel) {
          label = nextLabel;
          drawSheet(canvas, label, pulse);
        },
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
    mediaDevices.getUserMedia = async ({ video }) => {
      state.cameraEvents.push({
        request: video.deviceId?.exact ?? video.facingMode?.ideal,
        live: state.streams.filter(({ trackInfo }) => trackInfo.track.readyState === 'live').length,
      });
      if (state.nextBehavior === 'deny') {
        throw new DOMException('Permission denied', 'NotAllowedError');
      }
      if (state.nextBehavior === 'fail') {
        throw new DOMException('Device in use', 'NotReadableError');
      }
      const camera = cameras.find(({ deviceId }) => deviceId === (video.deviceId?.exact ?? defaultId));
      if (!camera) throw new DOMException('No camera', 'NotFoundError');
      return makeCanvasStream(state.nextLabel, camera);
    };
    mediaDevices.enumerateDevices = async () => {
      state.cameraEvents.push('enumerate');
      return state.streams.length ? cameras : [];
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
      cameraEvents() {
        return state.cameraEvents;
      },
      removeCamera(deviceId) {
        cameras.splice(cameras.findIndex((camera) => camera.deviceId === deviceId), 1);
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
      setLatestLabel(nextLabel) {
        state.streams.at(-1)?.setLabel(nextLabel);
      },
      muteLatestTrack() {
        const current = state.streams.at(-1);
        if (!current) return null;
        const { track } = current.trackInfo;
        Object.defineProperty(track, 'muted', { configurable: true, value: true });
        track.dispatchEvent(new Event('mute'));
        return { readyState: track.readyState, muted: track.muted, status: document.querySelector('.scan-status')?.textContent ?? '' };
      },
      unmuteLatestTrack() {
        const current = state.streams.at(-1);
        if (!current) return null;
        const { track } = current.trackInfo;
        Object.defineProperty(track, 'muted', { configurable: true, value: false });
        track.dispatchEvent(new Event('unmute'));
        return { readyState: track.readyState, muted: track.muted, status: document.querySelector('.scan-status')?.textContent ?? '' };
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
            muteAdds: entry.trackInfo.muteAdds,
            muteRemoves: entry.trackInfo.muteRemoves,
            activeMuteListeners: entry.trackInfo.activeMuteListeners.size,
            unmuteAdds: entry.trackInfo.unmuteAdds,
            unmuteRemoves: entry.trackInfo.unmuteRemoves,
            activeUnmuteListeners: entry.trackInfo.activeUnmuteListeners.size,
            removeTrackAdds: entry.removeTrackAdds,
            removeTrackRemoves: entry.removeTrackRemoves,
            activeRemoveTrackListeners: entry.activeRemoveTrackListeners.size,
            maxRemoveTrackListeners: entry.maxRemoveTrackListeners,
          })),
        };
      },
    };
  }, { cameras, defaultId });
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
  assert.equal(await dialog.getByRole('combobox', { name: '카메라 선택' }).count(), 0);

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

test('camera identifies and switches lenses in one scan, preserving captures through reconnect', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await installCameraMock(page, {
    cameras: [
      { kind: 'videoinput', deviceId: 'front', label: 'Front camera' },
      { kind: 'audioinput', deviceId: 'mic', label: 'Microphone' },
      { kind: 'videoinput', deviceId: 'rear', label: 'Rear camera' },
      { kind: 'videoinput', deviceId: 'unnamed', label: '' },
    ],
  });
  await page.goto(origin);
  await page.getByRole('button', { name: '새 스캔' }).click();

  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  const picker = dialog.getByRole('combobox', { name: '카메라 선택' });
  const shutter = dialog.getByRole('button', { name: '촬영', exact: true });
  const video = dialog.locator('video');
  const activeDevice = () => video.evaluate((element) => element.srcObject.getVideoTracks()[0].getSettings().deviceId);

  await page.evaluate(() => window.__cameraMock.setBehavior('deny'));
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await dialog.getByText(/^카메라 권한이 거부됐어요/).waitFor();
  assert.equal(await picker.count(), 0);
  assert.equal(await dialog.getByRole('button', { name: '사진 선택' }).isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => window.__cameraMock.cameraEvents()), [{ request: 'environment', live: 0 }]);

  await page.evaluate(() => window.__cameraMock.setBehavior('live', 'REAR PAGE'));
  await dialog.getByRole('button', { name: '카메라 켜기' }).click();
  await picker.waitFor({ state: 'visible' });
  assert.equal(await picker.inputValue(), 'rear');
  assert.equal(await activeDevice(), 'rear');
  assert.deepEqual(await picker.locator('option:not([disabled])').allTextContents(), ['Front camera', 'Rear camera', '카메라 3']);

  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  await page.evaluate(() => window.__cameraMock.setBehavior('live', 'FRONT PAGE'));
  await picker.focus();
  await picker.selectOption({ label: 'Front camera' });
  await video.waitFor({ state: 'visible' });
  assert.equal(await picker.inputValue(), 'front');
  assert.equal(await activeDevice(), 'front');
  assert.equal(await picker.evaluate((element) => document.activeElement === element), true);
  assert.equal(await dialog.getByRole('button', { name: '완료 · 1장' }).isVisible(), true);
  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();

  await page.evaluate(() => window.__cameraMock.endLatestTrack());
  const reconnect = dialog.getByRole('button', { name: '카메라 다시 켜기' });
  await reconnect.click();
  await video.waitFor({ state: 'visible' });
  assert.equal(await activeDevice(), 'front');

  await page.evaluate(() => window.__cameraMock.setBehavior('fail'));
  await picker.selectOption({ label: '카메라 3' });
  await dialog.getByText(/^카메라를 열 수 없어요/).waitFor();
  assert.equal(await video.isHidden(), true);
  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await dialog.getByRole('button', { name: '완료 · 2장' }).isEnabled(), true);

  await page.evaluate(() => window.__cameraMock.setBehavior('live'));
  await reconnect.click();
  await video.waitFor({ state: 'visible' });
  assert.equal(await activeDevice(), 'unnamed');

  await page.evaluate(() => {
    window.__cameraMock.removeCamera('unnamed');
    window.__cameraMock.endLatestTrack();
  });
  await reconnect.click();
  await video.waitFor({ state: 'visible' });
  assert.equal(await activeDevice(), 'rear');
  assert.equal(await picker.inputValue(), 'rear');
  await picker.locator('option[value="unnamed"]').waitFor({ state: 'detached' });
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);

  const events = await page.evaluate(() => window.__cameraMock.cameraEvents());
  const requests = events.filter((event) => event !== 'enumerate');
  assert.deepEqual(requests.map(({ request }) => request), [
    'environment', 'environment', 'front', 'front', 'unnamed', 'unnamed', 'unnamed', 'environment',
  ]);
  assert.ok(requests.every(({ live }) => live === 0));
  const { streams } = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.ok(streams.every(({ readyState, stopCalls }) => readyState === 'ended' && stopCalls > 0));
});

test('insecure HTTP offers photo capture and saves through the file picker without camera selection', { timeout: 30_000 }, async (t) => {
  const { browser, origin } = await startApp(t, 'camera-recovery.test');
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const response = await page.goto(origin);
  assert.equal(response?.status(), 200, `Expected Vite preview to serve ${origin}`);
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await page.getByRole('button', { name: '새 스캔', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: '새 스캔' });
  assert.equal(await dialog.getByRole('combobox', { name: '카메라 선택', includeHidden: true }).count(), 0);
  await dialog.getByRole('button', { name: '사진 촬영' }).click();
  const trust = page.getByRole('dialog', { name: '배포 확인' });
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'),
    trust.getByRole('button', { name: '계속 선택' }).click(),
  ]);
  assert.equal(await picker.element().getAttribute('capture'), 'environment');
  await picker.setFiles({
    name: 'capture.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  });
  await dialog.getByRole('button', { name: '완료 · 1장' }).click();
  await page.getByRole('button', { name: /^1페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 1);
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

test('camera pauses manual and auto capture while muted, resumes after unmute, and keeps ended recovery', { timeout: 30_000 }, async (t) => {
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
  const files = dialog.getByRole('button', { name: '사진 선택' });
  const video = dialog.locator('video');

  await startButton.click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  assert.equal(await shutter.isDisabled(), false);
  await auto.check();
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();

  await shutter.focus();
  assert.equal(await shutter.evaluate((el) => document.activeElement === el), true);
  const mutedResult = await page.evaluate(() => window.__cameraMock.muteLatestTrack());
  assert.deepEqual(mutedResult, {
    readyState: 'live',
    muted: true,
    status: '카메라가 일시 중단됐어요. 카메라가 다시 켜지면 촬영할 수 있어요. 기다리는 동안 사진을 가져올 수도 있어요.',
  });
  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await auto.isChecked(), true);
  assert.equal(await files.evaluate((el) => document.activeElement === el), true);
  assert.equal(await video.evaluate((el) => !el.hidden && el.srcObject !== null), true);
  assert.equal(await dialog.locator('.camera-outline').evaluate((el) => el.hidden), true);
  const mutedStats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(mutedStats.streamCount, 1);
  assert.equal(mutedStats.streams[0].readyState, 'live');
  assert.equal(mutedStats.streams[0].stopCalls, 0);

  await page.evaluate(() => {
    document.querySelector('[data-shutter]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.evaluate(() => window.__cameraMock.setLatestLabel('PAGE TWO'));
  await page.waitForTimeout(900);
  assert.equal(await dialog.locator('[data-done]').textContent(), '완료 · 1장');
  assert.equal(await dialog.locator('.scan-status').textContent(), '카메라가 일시 중단됐어요. 카메라가 다시 켜지면 촬영할 수 있어요. 기다리는 동안 사진을 가져올 수도 있어요.');

  const unmutedResult = await page.evaluate(() => window.__cameraMock.unmuteLatestTrack());
  assert.deepEqual(unmutedResult, {
    readyState: 'live',
    muted: false,
    status: '카메라가 다시 켜졌어요. 촬영 버튼을 누르거나 자동 촬영을 켜세요.',
  });
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  assert.equal(await shutter.isDisabled(), false);
  const resumedStats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(resumedStats.streamCount, 1);

  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 3장' }).waitFor();

  await page.evaluate(() => window.__cameraMock.endLatestTrack(true));
  await dialog.getByRole('button', { name: '카메라 다시 켜기' }).waitFor();
  assert.equal(await auto.isChecked(), false);
  assert.equal(await shutter.isDisabled(), true);
  await dialog.getByText('카메라 연결이 끊어졌어요. 카메라를 다시 켜거나 사진을 가져오세요.').waitFor();

  await startButton.click();
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  await video.waitFor({ state: 'visible' });
  assert.equal(await shutter.isDisabled(), false);
  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 4장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 4장' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^4페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 4);

  const stats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(stats.streamCount, 2);
  assert.equal(stats.activeTickTimerCount, 0);
  for (const streamStats of stats.streams) {
    assert.equal(streamStats.readyState, 'ended');
    assert.ok(streamStats.stopCalls >= 1);
    assert.equal(streamStats.muteAdds, 1);
    assert.equal(streamStats.muteRemoves, 1);
    assert.equal(streamStats.activeMuteListeners, 0);
    assert.equal(streamStats.unmuteAdds, 1);
    assert.equal(streamStats.unmuteRemoves, 1);
    assert.equal(streamStats.activeUnmuteListeners, 0);
    assert.equal(streamStats.endedAdds, 1);
    assert.equal(streamStats.endedRemoves, 1);
    assert.equal(streamStats.activeEndedListeners, 0);
  }
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test('camera starts in muted state, allows photo import while muted, and resumes on unmute', { timeout: 30_000 }, async (t) => {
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
  const done = dialog.locator('[data-done]');
  const video = dialog.locator('video');

  await page.evaluate(() => window.__cameraMock.setBehavior('muted', 'MUTED START'));
  await startButton.click();
  await video.waitFor({ state: 'visible' });
  await dialog.getByText('카메라가 일시 중단됐어요. 카메라가 다시 켜지면 촬영할 수 있어요. 기다리는 동안 사진을 가져올 수도 있어요.').waitFor();

  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await done.evaluate((el) => document.activeElement === el), true);
  assert.equal(await video.evaluate((el) => !el.hidden && el.srcObject !== null), true);
  assert.equal(await dialog.locator('.camera-outline').evaluate((el) => el.hidden), true);

  await page.evaluate(() => {
    document.querySelector('[data-shutter]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(350);
  assert.equal(await done.textContent(), '완료');

  const photo = {
    name: 'muted-import.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../public/scan-512.png', import.meta.url)),
  };
  await dialog.locator('#scan-files').setInputFiles(photo);
  await dialog.getByRole('button', { name: '완료 · 1장' }).waitFor();
  assert.equal(await shutter.isDisabled(), true);
  assert.equal(await video.evaluate((el) => !el.hidden && el.srcObject !== null), true);

  const mutedStats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(mutedStats.streamCount, 1);
  assert.equal(mutedStats.streams[0].readyState, 'live');
  assert.equal(mutedStats.streams[0].stopCalls, 0);

  const unmutedResult = await page.evaluate(() => window.__cameraMock.unmuteLatestTrack());
  assert.deepEqual(unmutedResult, {
    readyState: 'live',
    muted: false,
    status: '카메라가 다시 켜졌어요. 촬영 버튼을 누르거나 자동 촬영을 켜세요.',
  });
  await dialog.locator('.camera-outline:not([hidden])').waitFor();
  assert.equal(await shutter.isDisabled(), false);

  await shutter.click();
  await dialog.getByRole('button', { name: '완료 · 2장' }).waitFor();
  await dialog.getByRole('button', { name: '완료 · 2장' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: /^2페이지/ }).waitFor();
  assert.equal(await page.locator('.page-row').count(), 2);

  const stats = await page.evaluate(() => window.__cameraMock.telemetry());
  assert.equal(stats.streamCount, 1);
  assert.equal(stats.activeTickTimerCount, 0);
  assert.equal(stats.streams[0].readyState, 'ended');
  assert.ok(stats.streams[0].stopCalls >= 1);
  assert.equal(stats.streams[0].muteAdds, 1);
  assert.equal(stats.streams[0].muteRemoves, 1);
  assert.equal(stats.streams[0].activeMuteListeners, 0);
  assert.equal(stats.streams[0].unmuteAdds, 1);
  assert.equal(stats.streams[0].unmuteRemoves, 1);
  assert.equal(stats.streams[0].activeUnmuteListeners, 0);
  assert.equal(stats.streams[0].endedAdds, 1);
  assert.equal(stats.streams[0].endedRemoves, 1);
  assert.equal(stats.streams[0].activeEndedListeners, 0);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  await context.close();
});
