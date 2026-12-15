import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { extractImages, extractText, getDocumentProxy } from 'unpdf';
import { build, preview } from './test-vite.js';
import { launchChromium } from './launch-chromium.js';

const PAGE_COUNT = 12;
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

async function startApp(t) {
  const work = await mkdtemp(join(tmpdir(), 'skunk-issue84-'));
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
  const virtualId = 'virtual:issue84-export-harness';
  const resolvedVirtualId = `\0${virtualId}`;
  const outputPath = fileURLToPath(new URL('../src/output.js', import.meta.url));
  await build({
    logLevel: 'error',
    plugins: [{
      name: 'issue84-export-harness',
      resolveId(id) {
        if (id === virtualId) return resolvedVirtualId;
      },
      load(id) {
        if (id === resolvedVirtualId) {
          return `
            import * as output from ${JSON.stringify(outputPath)};
            import { Zip, ZipPassThrough } from 'fflate';
            import { PDFDocument, PageSizes } from 'pdf-lib';
            window.__issue84 = { exportDocument: output.exportDocument, Zip, ZipPassThrough, PDFDocument, PageSizes };
          `;
        }
      },
    }],
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: fileURLToPath(new URL('../index.html', import.meta.url)),
          harness: virtualId,
        },
      },
    },
  });
  const assetFiles = await readdir(join(outDir, 'assets'));
  const harnessFile = assetFiles.find((name) => /^harness-.*\.js$/.test(name));
  assert.ok(harnessFile, 'expected built harness chunk');
  server = await preview({ logLevel: 'error', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await launchChromium({ args: ['--enable-precise-memory-info', '--js-flags=--expose-gc'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  const pageErrors = [];
  const externalRequests = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  context.on('request', (request) => {
    try {
      const parsed = new URL(request.url());
      if (parsed.origin !== origin && parsed.protocol !== 'data:' && parsed.protocol !== 'blob:') {
        externalRequests.push(request.url());
      }
    } catch {
      externalRequests.push(request.url());
    }
  });
  await page.goto(origin);
  await page.evaluate((path) => import(path), `./assets/${harnessFile}`);
  return { browser, context, page, pageErrors, externalRequests };
}

async function createMeasurementFixture() {
  function fingerprint(bytes) {
    let sum = 0;
    let weighted = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      sum = (sum + bytes[i]) % 4294967296;
      weighted = (weighted + bytes[i] * ((i & 65535) + 1)) % 4294967296;
    }
    return { size: bytes.length, sum, weighted };
  }
  async function makePageImage(index, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    let seed = 7000 + index * 131;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    ctx.fillStyle = '#f4f1e8';
    ctx.fillRect(0, 0, width, height);
    for (let i = 0; i < 18000; i += 1) {
      const shade = 60 + Math.floor(random() * 180);
      ctx.fillStyle = `rgb(${shade},${shade + 12},${shade + 34})`;
      ctx.fillRect(random() * (width - 24), random() * (height - 24), 3 + random() * 14, 2 + random() * 8);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, height - 36, width, 36);
    ctx.fillStyle = '#0a0a0a';
    for (let block = 0; block <= index; block += 1) {
      ctx.fillRect(48 + block * 56, 48, 34, 34);
    }
    ctx.font = '42px sans-serif';
    ctx.fillText(`PAGE ${index + 1}`, 48, 150);
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  }
  const pages = [];
  const fingerprints = [];
  let total = 0;
  for (let index = 0; index < 12; index += 1) {
    const width = 1600 + (index % 4) * 200;
    const height = 1200 + (index % 3) * 150;
    const image = await makePageImage(index, width, height);
    const bytes = new Uint8Array(await image.arrayBuffer());
    const print = fingerprint(bytes);
    fingerprints.push({ ...print, width, height });
    total += image.size;
    pages.push({
      image,
      width,
      height,
      ocr: { text: `MEASURETOKEN${index + 1} SEARCHABLE PAGE ${index + 1}` },
    });
  }
  window.__issue84DocText = { title: '측정문서', pages };
  return { total, fingerprints, pageCount: pages.length, gcType: typeof globalThis.gc, hasMemory: Boolean(performance.memory?.usedJSHeapSize) };
}

async function warmExportModules() {
  const api = window.__issue84;
  const pages = window.__issue84DocText.pages;
  await api.exportDocument({ title: '워밍업', pages: [pages[0]] }, 'pdf');
  await api.exportDocument({ title: '워밍업', pages: pages.slice(0, 2) }, 'jpg');
  globalThis.gc?.();
}

async function measureExportScenario(kind) {
  const api = window.__issue84;
  const textDoc = window.__issue84DocText;
  const noTextDoc = {
    title: textDoc.title,
    pages: textDoc.pages.map((page) => ({ image: page.image, width: page.width, height: page.height })),
  };
  const mem = () => performance.memory?.usedJSHeapSize ?? null;
  if (!mem()) throw new Error('performance.memory is not available');
  if (typeof globalThis.gc !== 'function') throw new Error('global gc is not available');
  const stageSamples = [];
  const recordStage = (stage) => stageSamples.push({ stage, used: mem() });
  const runners = {
    currentJpg: async (onProgress) => {
      const result = await api.exportDocument(textDoc, 'jpg', onProgress);
      return { blob: result.blob, keepBytes: true };
    },
    legacyJpg: async () => {
      const entries = {};
      const names = [];
      for (let index = 0; index < textDoc.pages.length; index += 1) {
        const name = `${textDoc.title}-${String(index + 1).padStart(3, '0')}.jpg`;
        names.push(name);
        entries[name] = new Uint8Array(await textDoc.pages[index].image.arrayBuffer());
        recordStage('entries');
      }
      const chunks = [];
      const archive = new api.Zip((error, data) => { if (data) chunks.push(data); });
      for (const name of names) {
        const entry = new api.ZipPassThrough(name);
        archive.add(entry);
        entry.push(entries[name], true);
        recordStage('zipPush');
      }
      archive.end();
      recordStage('zipEnd');
      let total = 0;
      for (const chunk of chunks) total += chunk.length;
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      recordStage('concatenated');
      return { blob: new Blob([bytes], { type: 'application/zip' }) };
    },
    currentPdfNoText: async (onProgress) => {
      const result = await api.exportDocument(noTextDoc, 'pdf', onProgress);
      return { blob: result.blob };
    },
    legacyPdfNoText: async () => {
      const pdf = await api.PDFDocument.create();
      pdf.setTitle(noTextDoc.title);
      for (const source of noTextDoc.pages) {
        const image = await pdf.embedJpg(await source.image.arrayBuffer());
        const { width, height } = image.scaleToFit(...api.PageSizes.A4);
        const page = pdf.addPage(api.PageSizes.A4);
        page.drawImage(image, {
          x: (page.getWidth() - width) / 2,
          y: (page.getHeight() - height) / 2,
          width,
          height,
        });
        recordStage('embedded');
      }
      recordStage('beforeSave');
      const bytes = await pdf.save();
      recordStage('afterSave');
      const blob = new Blob([bytes], { type: 'application/pdf' });
      recordStage('afterBlob');
      return { blob };
    },
    currentPdfText: async (onProgress) => {
      const result = await api.exportDocument(textDoc, 'pdf', onProgress);
      return { blob: result.blob, keepBytes: true, textReport: result.textReport };
    },
  };
  const runner = runners[kind];
  if (!runner) throw new Error(`unknown scenario ${kind}`);
  const gc = globalThis.gc;
  gc();
  await new Promise((resolve) => setTimeout(resolve, 250));
  gc();
  const baseline = mem();
  const longtasks = [];
  let observer = null;
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longtasks.push(Math.round(entry.duration));
    });
    observer.observe({ entryTypes: ['longtask'] });
  } catch {}
  const frames = [];
  let rafRunning = true;
  let rafId = 0;
  const rafLoop = (time) => {
    frames.push(time);
    if (rafRunning) rafId = requestAnimationFrame(rafLoop);
  };
  rafId = requestAnimationFrame(rafLoop);
  let peak = baseline;
  const sampler = setInterval(() => {
    const used = mem();
    if (used) peak = Math.max(peak, used);
  }, 5);
  const progress = [];
  const started = performance.now();
  let failure = null;
  let result = null;
  try {
    result = await runner((event) => {
      const used = mem();
      if (used) peak = Math.max(peak, used);
      progress.push({ completed: event.completed, total: event.total, used, at: Math.round(performance.now() - started) });
    });
  } catch (error) {
    failure = error;
  }
  const durationMs = Math.round(performance.now() - started);
  clearInterval(sampler);
  rafRunning = false;
  cancelAnimationFrame(rafId);
  observer?.disconnect();
  const afterReturn = mem();
  if (afterReturn) peak = Math.max(peak, afterReturn);
  gc();
  const retainedWithBlob = mem();
  const blob = result?.blob ?? null;
  const blobSize = blob?.size ?? null;
  let blobBase64 = null;
  if (!failure && result?.keepBytes && blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunkBytes = 32768;
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkBytes));
    }
    blobBase64 = btoa(binary);
  }
  const gaps = frames.slice(1).map((time, index) => time - frames[index]);
  if (failure) throw failure;
  return {
    kind,
    durationMs,
    baseline,
    peak,
    peakDelta: peak - baseline,
    afterReturn,
    afterReturnDelta: afterReturn - baseline,
    retainedWithBlob,
    retainedDelta: retainedWithBlob - baseline,
    blobSize,
    blobBase64,
    progress,
    stageSamples,
    longtasks: {
      count: longtasks.length,
      max: longtasks.length ? Math.max(...longtasks) : 0,
      total: longtasks.reduce((sum, value) => sum + value, 0),
    },
    frames: {
      count: frames.length,
      maxGap: gaps.length ? Math.round(Math.max(...gaps)) : 0,
      over50: gaps.filter((gap) => gap > 50).length,
    },
    textReport: result?.textReport ?? null,
  };
}

function fingerprint(bytes) {
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    sum = (sum + bytes[i]) % 4294967296;
    weighted = (weighted + bytes[i] * ((i & 65535) + 1)) % 4294967296;
  }
  return { size: bytes.length, sum, weighted };
}

function stagePeakDelta(summary) {
  const peakStage = Math.max(...summary.stageSamples.map((sample) => sample.used));
  return peakStage - summary.baseline;
}

function pixelAt(image, x, y) {
  const offset = (y * image.width + x) * 4;
  return [image.data[offset], image.data[offset + 1], image.data[offset + 2]];
}

test('export memory and responsiveness in a real browser stay bounded for a multipage fixture', { timeout: 180_000 }, async (t) => {
  const { browser, page, pageErrors, externalRequests } = await startApp(t);
  const fixture = await page.evaluate(createMeasurementFixture);
  assert.equal(fixture.pageCount, PAGE_COUNT);
  assert.equal(fixture.gcType, 'function');
  assert.equal(fixture.hasMemory, true);
  assert.ok(fixture.total > 3 * 1024 * 1024 && fixture.total < 24 * 1024 * 1024, `fixture bytes ${fixture.total}`);
  console.log(`[issue-84] fixture pages=${fixture.pageCount} totalBytes=${fixture.total} sizes=${fixture.fingerprints.map((entry) => entry.size).join(',')}`);
  await page.evaluate(warmExportModules);

  const summaries = {};
  for (const kind of ['currentJpg', 'legacyJpg', 'currentPdfNoText', 'legacyPdfNoText', 'currentPdfText']) {
    summaries[kind] = await page.evaluate(measureExportScenario, kind);
    const summary = summaries[kind];
    console.log(`[issue-84] ${kind} durationMs=${summary.durationMs} peakDelta=${summary.peakDelta} peakFactor=${(summary.peakDelta / fixture.total).toFixed(3)} afterReturnDelta=${summary.afterReturnDelta} retainedDelta=${summary.retainedDelta} stagePeakDelta=${summary.stageSamples.length ? stagePeakDelta(summary) : 0} blobSize=${summary.blobSize} longtaskMax=${summary.longtasks.max} longtaskCount=${summary.longtasks.count} frames=${summary.frames.count} frameMaxGap=${summary.frames.maxGap}`);
  }

  const expectedProgress = Array.from({ length: PAGE_COUNT }, (_, index) => index + 1);
  for (const kind of ['currentJpg', 'currentPdfNoText', 'currentPdfText']) {
    assert.deepEqual(summaries[kind].progress.map((event) => event.completed), expectedProgress, `${kind} progress order`);
    assert.ok(summaries[kind].progress.every((event) => event.total === PAGE_COUNT), `${kind} progress total`);
  }

  const currentJpgPeak = Math.max(summaries.currentJpg.peakDelta, summaries.currentJpg.afterReturnDelta);
  const legacyJpgPeak = stagePeakDelta(summaries.legacyJpg);
  assert.ok(legacyJpgPeak > currentJpgPeak * 1.35, `legacy jpg peak ${legacyJpgPeak} current jpg peak ${currentJpgPeak}`);
  assert.ok(currentJpgPeak < fixture.total * 1.5, `current jpg peak factor ${currentJpgPeak / fixture.total}`);
  assert.ok(summaries.currentJpg.retainedDelta < fixture.total * 0.25, `current jpg retained ${summaries.currentJpg.retainedDelta}`);
  assert.ok(summaries.currentJpg.longtasks.max < 500, `current jpg longtask ${summaries.currentJpg.longtasks.max}`);
  assert.ok(summaries.currentJpg.frames.maxGap < 500, `current jpg frame gap ${summaries.currentJpg.frames.maxGap}`);

  const currentPdfPeak = Math.max(summaries.currentPdfNoText.peakDelta, summaries.currentPdfNoText.afterReturnDelta);
  const legacyPdfPeak = stagePeakDelta(summaries.legacyPdfNoText);
  assert.ok(legacyPdfPeak > fixture.total * 1.5 && legacyPdfPeak < fixture.total * 3, `legacy pdf peak factor ${legacyPdfPeak / fixture.total}`);
  assert.ok(currentPdfPeak > legacyPdfPeak * 0.6 && currentPdfPeak < legacyPdfPeak * 1.6, `current pdf peak ${currentPdfPeak} legacy pdf peak ${legacyPdfPeak}`);
  assert.ok(summaries.currentPdfText.peakDelta < fixture.total * 3 + 40 * 1024 * 1024, `current pdf text peak ${summaries.currentPdfText.peakDelta}`);
  assert.ok(summaries.currentPdfText.retainedDelta < fixture.total * 0.6, `current pdf text retained ${summaries.currentPdfText.retainedDelta}`);
  assert.ok(summaries.currentPdfText.blobSize > fixture.total * 0.98 && summaries.currentPdfText.blobSize < fixture.total * 1.12, `pdf blob ratio ${summaries.currentPdfText.blobSize / fixture.total}`);
  assert.ok(summaries.currentPdfText.longtasks.max < 1000, `current pdf text longtask ${summaries.currentPdfText.longtasks.max}`);
  assert.ok(summaries.currentPdfText.frames.maxGap < 1000, `current pdf text frame gap ${summaries.currentPdfText.frames.maxGap}`);
  assert.equal(summaries.currentPdfText.textReport?.hasSearchableText, true);

  const zipBytes = Buffer.from(summaries.currentJpg.blobBase64, 'base64');
  const entries = unzipSync(new Uint8Array(zipBytes));
  const expectedNames = Array.from({ length: PAGE_COUNT }, (_, index) => `측정문서-${String(index + 1).padStart(3, '0')}.jpg`);
  assert.deepEqual(Object.keys(entries), expectedNames);
  for (let index = 0; index < PAGE_COUNT; index += 1) {
    const actual = fingerprint(entries[expectedNames[index]]);
    const expected = fixture.fingerprints[index];
    assert.deepEqual(actual, { size: expected.size, sum: expected.sum, weighted: expected.weighted }, `zip entry ${index + 1}`);
  }

  const pdfBytes = Buffer.from(summaries.currentPdfText.blobBase64, 'base64');
  const pdfDoc = await PDFDocument.load(pdfBytes);
  assert.equal(pdfDoc.getPageCount(), PAGE_COUNT);
  for (const pdfPage of pdfDoc.getPages()) {
    const { width, height } = pdfPage.getSize();
    assert.ok(Math.abs(width - A4_WIDTH) < 0.01 && Math.abs(height - A4_HEIGHT) < 0.01, `a4 size ${width}x${height}`);
  }
  const proxy = await getDocumentProxy(new Uint8Array(pdfBytes));
  t.after(() => proxy.loadingTask.destroy());
  const extracted = await extractText(proxy, { mergePages: false });
  const pageTexts = Array.isArray(extracted.text) ? extracted.text : [extracted.text];
  assert.equal(pageTexts.length, PAGE_COUNT);
  for (let index = 0; index < PAGE_COUNT; index += 1) {
    assert.match(pageTexts[index], new RegExp(`MEASURETOKEN${index + 1}`), `searchable text page ${index + 1}`);
  }
  for (const pageNumber of [1, 6, 12]) {
    const [image] = await extractImages(proxy, pageNumber);
    const expected = fixture.fingerprints[pageNumber - 1];
    assert.equal(image.width, expected.width, `image width page ${pageNumber}`);
    assert.equal(image.height, expected.height, `image height page ${pageNumber}`);
    assert.equal(image.data.length, image.width * image.height * 4, `image pixels page ${pageNumber}`);
    const centerX = (A4_WIDTH - image.bounds.width) / 2;
    const centerY = (A4_HEIGHT - image.bounds.height) / 2;
    assert.ok(Math.abs(image.bounds.x - centerX) < 1, `image bounds x page ${pageNumber}: ${image.bounds.x} vs ${centerX}`);
    assert.ok(Math.abs(image.bounds.y - centerY) < 1, `image bounds y page ${pageNumber}: ${image.bounds.y} vs ${centerY}`);
    const blockPixel = pixelAt(image, 65, 65);
    assert.ok(blockPixel.every((channel) => channel < 80), `dark block page ${pageNumber}: ${blockPixel}`);
    const stripPixel = pixelAt(image, Math.floor(image.width / 2), image.height - 18);
    assert.ok(stripPixel.every((channel) => channel > 200), `light strip page ${pageNumber}: ${stripPixel}`);
  }

  console.log(`[issue-84] browser=${browser.version()}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
});
