import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { createBackupBlob, parseBackupBlob } from '../src/backup.js';
import { canonicalSettingsKey, normalizeSettingsForCompare } from '../src/editor.js';
import { editorMarkup, formatToneValue, normalizeToneValue } from '../src/editor/markup.js';
import { applyFilter } from '../src/vision/render.js';

function makeSampleRaster(width = 64, height = 64) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const isInk = x >= 16 && x < 48 && y >= 20 && y < 32;
      const isFaintInk = x >= 16 && x < 48 && y >= 38 && y < 48;
      const isMidInk = x >= 16 && x < 48 && y >= 50 && y < 58;
      if (isInk) {
        data[p] = 55;
        data[p + 1] = 65;
        data[p + 2] = 75;
      } else if (isFaintInk) {
        data[p] = 172;
        data[p + 1] = 175;
        data[p + 2] = 180;
      } else if (isMidInk) {
        data[p] = 148;
        data[p + 1] = 150;
        data[p + 2] = 154;
      } else {
        data[p] = 212;
        data[p + 1] = 206;
        data[p + 2] = 196;
      }
      data[p + 3] = 255;
    }
  }
  return { width, height, data };
}

function cloneRaster(raster) {
  return {
    width: raster.width,
    height: raster.height,
    data: new Uint8ClampedArray(raster.data),
  };
}

function averageLuma({ data }) {
  let sum = 0;
  for (let p = 0; p < data.length; p += 4) {
    sum += (data[p] + data[p + 1] + data[p + 2]) / 3;
  }
  return sum / (data.length / 4);
}

function blackPixelCount({ data }) {
  let count = 0;
  for (let p = 0; p < data.length; p += 4) {
    if (data[p] === 0) count += 1;
  }
  return count;
}

function sampleBackupEntry(settingsOverride = {}) {
  return [{
    doc: {
      id: 'doc-tone',
      title: '톤 테스트 문서',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      revision: 1,
      pages: [{
        id: 'page-1',
        sourceId: 'source-1',
        side: 0,
        width: 400,
        height: 600,
        image: new Blob([new Uint8Array([10, 20, 30])], { type: 'image/jpeg' }),
        ocr: null,
        preservedOcr: null,
      }],
    },
    sources: [{
      id: 'source-1',
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
      settings: {
        mode: 'document',
        corners: [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ],
        split: null,
        straighten: true,
        filter: 'auto',
        turns: 0,
        erasures: [],
        ...settingsOverride,
      },
    }],
  }];
}

test('normalizeToneValue, formatToneValue, and editorMarkup clamp and normalize tone values', () => {
  assert.equal(normalizeToneValue(0), 0);
  assert.equal(Object.is(normalizeToneValue(-0), 0), true);
  assert.equal(Object.is(normalizeToneValue(-0.2), 0), true);
  assert.equal(normalizeToneValue(150), 100);
  assert.equal(normalizeToneValue(-150), -100);
  assert.equal(normalizeToneValue(Number.NaN), 0);
  assert.equal(formatToneValue(0), '0');
  assert.equal(formatToneValue(-0), '0');
  assert.equal(formatToneValue(20), '+20');
  assert.equal(formatToneValue(-15), '-15');
  assert.equal(formatToneValue(140), '+100');
  assert.equal(formatToneValue(-140), '-100');
  assert.equal(formatToneValue(undefined), '0');

  const html = editorMarkup({
    book: false,
    side: 0,
    settings: { filter: 'auto', brightness: 180, contrast: -140, split: null, straighten: true },
  });
  assert.match(html, /id="scan-brightness"[^>]*value="100"/);
  assert.match(html, /id="scan-contrast"[^>]*value="-100"/);
  assert.match(html, /data-brightness-value>\+100</);
  assert.match(html, /data-contrast-value>-100</);
});

test('normalizeSettingsForCompare defaults missing brightness and contrast to 0', () => {
  const legacy = {
    mode: 'document',
    corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 0,
    erasures: [],
  };
  const withZeros = { ...legacy, brightness: 0, contrast: 0 };
  const withTone = { ...legacy, brightness: 20, contrast: -10 };

  assert.deepEqual(normalizeSettingsForCompare(legacy), normalizeSettingsForCompare(withZeros));
  assert.equal(canonicalSettingsKey(legacy), canonicalSettingsKey(withZeros));
  assert.notEqual(canonicalSettingsKey(legacy), canonicalSettingsKey(withTone));
});

test('applyFilter with 0/0 or non-finite tone matches omitted tone exactly for all presets', () => {
  const base = makeSampleRaster();
  for (const filter of ['auto', 'color', 'gray', 'bw']) {
    const omitted = cloneRaster(base);
    applyFilter(omitted, filter);
    for (const tone of [
      { brightness: 0, contrast: 0 },
      { brightness: Number.NaN, contrast: Number.POSITIVE_INFINITY },
      { brightness: Number.NEGATIVE_INFINITY, contrast: undefined },
    ]) {
      const actual = cloneRaster(base);
      applyFilter(actual, filter, tone);
      assert.deepEqual(actual.data, omitted.data, `expected exact parity for ${filter}`);
    }
  }
});

test('applyFilter adjusts brightness and contrast on color, gray, and auto rasters', () => {
  const base = makeSampleRaster();
  const responses = {};
  for (const filter of ['color', 'gray', 'auto']) {
    const baseline = cloneRaster(base);
    const brighter = cloneRaster(base);
    const darker = cloneRaster(base);
    const higherContrast = cloneRaster(base);

    applyFilter(baseline, filter, { brightness: 0, contrast: 0 });
    applyFilter(brighter, filter, { brightness: 40, contrast: 0 });
    applyFilter(darker, filter, { brightness: -40, contrast: 0 });
    applyFilter(higherContrast, filter, { brightness: 0, contrast: 50 });

    const brightDelta = averageLuma(brighter) - averageLuma(baseline);
    const darkDelta = averageLuma(baseline) - averageLuma(darker);
    assert.ok(brightDelta > 15, `${filter} should get brighter`);
    assert.ok(darkDelta > 15, `${filter} should get darker`);

    const inkIdx = (24 * base.width + 24) * 4;
    const paperIdx = (4 * base.width + 4) * 4;
    const baselineSpread = baseline.data[paperIdx] - baseline.data[inkIdx];
    const contrastSpread = higherContrast.data[paperIdx] - higherContrast.data[inkIdx];
    assert.ok(contrastSpread > baselineSpread, `${filter} contrast should widen ink-to-paper spread`);
    responses[filter] = { brightDelta, darkDelta, spreadDelta: contrastSpread - baselineSpread };
  }

  assert.ok(responses.auto.brightDelta > 15 && responses.auto.brightDelta <= responses.color.brightDelta + 10);
  assert.ok(responses.auto.darkDelta > 30 && responses.color.darkDelta > 30);
  assert.ok(responses.auto.spreadDelta > 0 && responses.color.spreadDelta > 0);
});

test('applyFilter in bw mode keeps pure 0/255 pixels while responding to brightness and contrast', () => {
  const base = makeSampleRaster();
  const baseline = cloneRaster(base);
  const brighter = cloneRaster(base);
  const darker = cloneRaster(base);
  const higherContrast = cloneRaster(base);
  const lowerContrast = cloneRaster(base);

  applyFilter(baseline, 'bw', { brightness: 0, contrast: 0 });
  applyFilter(brighter, 'bw', { brightness: 60, contrast: 0 });
  applyFilter(darker, 'bw', { brightness: -60, contrast: 0 });
  applyFilter(higherContrast, 'bw', { brightness: 0, contrast: 80 });
  applyFilter(lowerContrast, 'bw', { brightness: 0, contrast: -80 });

  for (const raster of [baseline, brighter, darker, higherContrast, lowerContrast]) {
    for (let p = 0; p < raster.data.length; p += 4) {
      assert.ok(raster.data[p] === 0 || raster.data[p] === 255);
      assert.equal(raster.data[p], raster.data[p + 1]);
      assert.equal(raster.data[p], raster.data[p + 2]);
    }
  }

  const faintIdx = (42 * base.width + 24) * 4;
  const midIdx = (54 * base.width + 24) * 4;
  assert.equal(baseline.data[faintIdx], 255);
  assert.equal(baseline.data[midIdx], 0);
  assert.equal(brighter.data[midIdx], 255);
  assert.equal(darker.data[faintIdx], 0);
  assert.equal(higherContrast.data[faintIdx], 0);
  assert.equal(lowerContrast.data[midIdx], 255);
  assert.ok(blackPixelCount(higherContrast) > blackPixelCount(baseline));
  assert.ok(blackPixelCount(baseline) > blackPixelCount(lowerContrast));
  assert.ok(blackPixelCount(baseline) - blackPixelCount(brighter) >= 200);
  assert.ok(blackPixelCount(darker) - blackPixelCount(baseline) >= 200);
  assert.ok(averageLuma(brighter) > averageLuma(baseline));
  assert.ok(averageLuma(darker) < averageLuma(baseline));
});

test('backup creation and restore accept legacy and tone-adjusted settings and reject invalid tone values', async () => {
  const legacyBackup = await createBackupBlob(sampleBackupEntry());
  const parsedLegacy = await parseBackupBlob(legacyBackup.blob);
  assert.equal('brightness' in parsedLegacy.documents[0].sources[0].settings, false);
  assert.equal('contrast' in parsedLegacy.documents[0].sources[0].settings, false);

  const toneBackup = await createBackupBlob(sampleBackupEntry({ brightness: 25, contrast: -40 }));
  const parsedTone = await parseBackupBlob(toneBackup.blob);
  assert.equal(parsedTone.documents[0].sources[0].settings.brightness, 25);
  assert.equal(parsedTone.documents[0].sources[0].settings.contrast, -40);

  for (const invalid of [
    { brightness: 101 },
    { brightness: -101 },
    { brightness: 20.5 },
    { brightness: '20' },
    { brightness: null },
    { contrast: 150 },
    { contrast: -120 },
    { contrast: -12.5 },
    { contrast: 'high' },
    { contrast: null },
  ]) {
    await assert.rejects(() => createBackupBlob(sampleBackupEntry(invalid)));

    const entries = unzipSync(new Uint8Array(await toneBackup.blob.arrayBuffer()));
    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
    Object.assign(manifest.documents[0].sources[0].settings, invalid);
    entries['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
    const tampered = new Blob([zipSync(entries, { level: 0 })], { type: 'application/zip' });
    await assert.rejects(() => parseBackupBlob(tampered));
  }
});
