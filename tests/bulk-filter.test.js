import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBulkFilterToDocument } from '../src/actions/bulk-filter.js';

function fakeCanvas(tag, width = 800, height = 1000) {
  return { tag, width, height };
}

test('applyBulkFilterToDocument processes unique sources sequentially, updates book spreads in one decode pass, skips matching sources, and preserves OCR and spatial settings', async () => {
  const spatialA = {
    mode: 'document',
    corners: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }],
    split: null,
    straighten: true,
    filter: 'auto',
    turns: 1,
    erasures: [{ side: 0, sx: 0.2, sy: 0.3, sr: 0.05 }],
  };
  const spatialBook = {
    mode: 'book',
    corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    split: 0.48,
    spreadTurns: 2,
    straighten: false,
    filter: 'color',
    turns: 3,
    erasures: [{ side: 1, sx: 0.6, sy: 0.4, sr: 0.04 }],
  };
  const spatialAlreadyGray = {
    mode: 'document',
    corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    split: null,
    straighten: true,
    filter: 'gray',
    turns: 0,
    erasures: [],
  };

  const sources = new Map([
    ['src-a', { id: 'src-a', blob: new Blob(['a']), settings: structuredClone(spatialA) }],
    ['src-book', { id: 'src-book', blob: new Blob(['book']), settings: structuredClone(spatialBook) }],
    ['src-gray', { id: 'src-gray', blob: new Blob(['gray']), settings: structuredClone(spatialAlreadyGray) }],
  ]);

  const doc = {
    id: 'doc-1',
    revision: 2,
    pages: [
      { id: 'p1', sourceId: 'src-a', side: 0, width: 100, height: 100, image: new Blob(['old1']), thumbnail: new Blob(['t1']), ocr: { text: '첫 페이지 텍스트', edited: true }, preservedOcr: { text: '보존 텍스트' } },
      { id: 'p2', sourceId: 'src-book', side: 0, width: 100, height: 100, image: new Blob(['old2']), thumbnail: new Blob(['t2']), ocr: { text: '왼쪽 텍스트' } },
      { id: 'p3', sourceId: 'src-book', side: 1, width: 100, height: 100, image: new Blob(['old3']), thumbnail: new Blob(['t3']), ocr: { text: '오른쪽 텍스트' } },
      { id: 'p4', sourceId: 'src-gray', side: 0, width: 100, height: 100, image: new Blob(['old4']), thumbnail: new Blob(['t4']), ocr: { text: '회색조 페이지' } },
    ],
  };

  let loadCalls = 0;
  let activeDecoded = 0;
  let peakDecoded = 0;
  const closedSources = [];
  const createdCanvases = [];
  const progressEvents = [];
  const renderCalls = [];

  const result = await applyBulkFilterToDocument({
    doc,
    targetFilter: 'gray',
    async loadSources(ids) {
      loadCalls += 1;
      assert.deepEqual(ids, ['src-a', 'src-book', 'src-gray']);
      return sources;
    },
    async decode(blob) {
      activeDecoded += 1;
      peakDecoded = Math.max(peakDecoded, activeDecoded);
      const label = await blob.text();
      return {
        label,
        close() {
          activeDecoded -= 1;
          closedSources.push(label);
        },
      };
    },
    render(raw, settings, maxSide, option) {
      renderCalls.push({ label: raw.label, filter: settings.filter, mode: settings.mode, option });
      if (settings.mode === 'book') {
        const left = fakeCanvas(`${raw.label}:left:${settings.filter}`, 600, 900);
        const right = fakeCanvas(`${raw.label}:right:${settings.filter}`, 600, 900);
        createdCanvases.push(left, right);
        return [left, right];
      }
      const single = fakeCanvas(`${raw.label}:single:${settings.filter}`, 700, 950);
      createdCanvases.push(single);
      return [single];
    },
    async toBlob(canvas) {
      return new Blob([canvas.tag]);
    },
    async toThumbnail(canvas) {
      return new Blob([`thumb:${canvas.tag}`]);
    },
    async yieldTurn() {},
    onProgress(progress) {
      progressEvents.push(progress);
    },
  });

  assert.equal(loadCalls, 1);
  assert.equal(peakDecoded, 1);
  assert.equal(activeDecoded, 0);
  assert.deepEqual(closedSources, ['a', 'book']);
  assert.equal(createdCanvases.every((canvas) => canvas.width === 0 && canvas.height === 0), true);
  assert.deepEqual(renderCalls, [
    { label: 'a', filter: 'gray', mode: 'document', option: undefined },
    { label: 'book', filter: 'gray', mode: 'book', option: undefined },
  ]);
  assert.deepEqual(progressEvents, [
    { current: 1, total: 2, sourceId: 'src-a' },
    { current: 2, total: 2, sourceId: 'src-book' },
  ]);
  assert.equal(result.updatedSourceCount, 2);
  assert.equal(result.skippedSourceCount, 1);
  assert.equal(result.updatedSources.length, 2);

  const updatedA = result.updatedSources.find((item) => item.id === 'src-a');
  const updatedBook = result.updatedSources.find((item) => item.id === 'src-book');
  assert.deepEqual(updatedA.settings, { ...spatialA, filter: 'gray' });
  assert.deepEqual(updatedBook.settings, { ...spatialBook, filter: 'gray' });

  assert.equal(await result.nextDoc.pages[0].image.text(), 'a:single:gray');
  assert.equal(await result.nextDoc.pages[0].thumbnail.text(), 'thumb:a:single:gray');
  assert.deepEqual(result.nextDoc.pages[0].ocr, doc.pages[0].ocr);
  assert.deepEqual(result.nextDoc.pages[0].preservedOcr, doc.pages[0].preservedOcr);

  assert.equal(await result.nextDoc.pages[1].image.text(), 'book:left:gray');
  assert.equal(await result.nextDoc.pages[2].image.text(), 'book:right:gray');
  assert.deepEqual(result.nextDoc.pages[1].ocr, doc.pages[1].ocr);
  assert.deepEqual(result.nextDoc.pages[2].ocr, doc.pages[2].ocr);

  assert.equal(result.nextDoc.pages[3], doc.pages[3]);
});

test('applyBulkFilterToDocument aborts cleanly mid-run and releases decoded bitmaps and canvases', async () => {
  const controller = new AbortController();
  const sources = new Map([
    ['s1', { id: 's1', blob: new Blob(['1']), settings: { mode: 'document', filter: 'auto', corners: [], turns: 0, erasures: [] } }],
    ['s2', { id: 's2', blob: new Blob(['2']), settings: { mode: 'document', filter: 'auto', corners: [], turns: 0, erasures: [] } }],
  ]);
  const doc = {
    id: 'doc-cancel',
    pages: [
      { id: 'p1', sourceId: 's1', side: 0, width: 100, height: 100, image: new Blob(['old1']) },
      { id: 'p2', sourceId: 's2', side: 0, width: 100, height: 100, image: new Blob(['old2']) },
    ],
  };

  let activeDecoded = 0;
  const canvases = [];
  let decodedCount = 0;

  await assert.rejects(
    () => applyBulkFilterToDocument({
      doc,
      targetFilter: 'bw',
      signal: controller.signal,
      async loadSources() {
        return sources;
      },
      async decode() {
        decodedCount += 1;
        activeDecoded += 1;
        return {
          close() {
            activeDecoded -= 1;
          },
        };
      },
      render() {
        const canvas = fakeCanvas('c');
        canvases.push(canvas);
        return [canvas];
      },
      async toBlob() {
        return new Blob(['rendered']);
      },
      async toThumbnail() {
        return new Blob(['thumb']);
      },
      async yieldTurn() {
        controller.abort();
      },
    }),
    (error) => error?.name === 'AbortError',
  );

  assert.equal(decodedCount, 1);
  assert.equal(activeDecoded, 0);
  assert.equal(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0), true);
});

test('applyBulkFilterToDocument passes onlySide for single-side book sources and releases sparse canvases', async () => {
  const sources = new Map([
    ['book-right', {
      id: 'book-right',
      blob: new Blob(['right-spread']),
      settings: { mode: 'book', corners: [], split: 0.5, spreadTurns: 1, straighten: true, filter: 'auto', turns: 0, erasures: [] },
    }],
    ['book-left', {
      id: 'book-left',
      blob: new Blob(['left-spread']),
      settings: { mode: 'book', corners: [], split: 0.5, spreadTurns: 0, straighten: false, filter: 'color', turns: 2, erasures: [] },
    }],
  ]);
  const doc = {
    id: 'doc-single-side-book',
    pages: [
      { id: 'p-right', sourceId: 'book-right', side: 1, width: 100, height: 100, image: new Blob(['old-r']), ocr: { text: '오른쪽만 남은 페이지' } },
      { id: 'p-left', sourceId: 'book-left', side: 0, width: 100, height: 100, image: new Blob(['old-l']), ocr: { text: '왼쪽만 남은 페이지' } },
    ],
  };

  const renderOptions = [];
  const createdCanvases = [];
  let activeDecoded = 0;

  const result = await applyBulkFilterToDocument({
    doc,
    targetFilter: 'bw',
    async loadSources() {
      return sources;
    },
    async decode(blob) {
      activeDecoded += 1;
      const label = await blob.text();
      return {
        label,
        close() {
          activeDecoded -= 1;
        },
      };
    },
    render(raw, settings, maxSide, option) {
      renderOptions.push({ label: raw.label, option });
      const pages = new Array(2);
      const side = option?.onlySide;
      const canvas = fakeCanvas(`${raw.label}:side${side}:${settings.filter}`, 500, 700);
      createdCanvases.push(canvas);
      pages[side] = canvas;
      return pages;
    },
    async toBlob(canvas) {
      return new Blob([canvas.tag]);
    },
    async toThumbnail(canvas) {
      return new Blob([`thumb:${canvas.tag}`]);
    },
    async yieldTurn() {},
  });

  assert.equal(activeDecoded, 0);
  assert.equal(createdCanvases.every((canvas) => canvas.width === 0 && canvas.height === 0), true);
  assert.deepEqual(renderOptions, [
    { label: 'right-spread', option: { onlySide: 1 } },
    { label: 'left-spread', option: { onlySide: 0 } },
  ]);
  assert.equal(result.updatedSourceCount, 2);
  assert.equal(await result.nextDoc.pages[0].image.text(), 'right-spread:side1:bw');
  assert.equal(await result.nextDoc.pages[0].thumbnail.text(), 'thumb:right-spread:side1:bw');
  assert.deepEqual(result.nextDoc.pages[0].ocr, { text: '오른쪽만 남은 페이지' });
  assert.equal(await result.nextDoc.pages[1].image.text(), 'left-spread:side0:bw');
  assert.equal(await result.nextDoc.pages[1].thumbnail.text(), 'thumb:left-spread:side0:bw');
  assert.deepEqual(result.nextDoc.pages[1].ocr, { text: '왼쪽만 남은 페이지' });
});

test('applyBulkFilterToDocument throws and releases decoded bitmap when single-side book render returns missing canvas', async () => {
  const sources = new Map([
    ['book-missing', {
      id: 'book-missing',
      blob: new Blob(['missing-spread']),
      settings: { mode: 'book', corners: [], split: 0.5, straighten: true, filter: 'auto', turns: 0, erasures: [] },
    }],
  ]);
  const doc = {
    id: 'doc-missing-canvas',
    pages: [
      { id: 'p-right', sourceId: 'book-missing', side: 1, width: 100, height: 100, image: new Blob(['old-r']) },
    ],
  };

  let closed = false;
  await assert.rejects(
    () => applyBulkFilterToDocument({
      doc,
      targetFilter: 'gray',
      async loadSources() {
        return sources;
      },
      async decode() {
        return {
          close() {
            closed = true;
          },
        };
      },
      render() {
        return new Array(2);
      },
      async toBlob() {
        return new Blob(['unused']);
      },
      async toThumbnail() {
        return null;
      },
      async yieldTurn() {},
    }),
    /페이지를 다시 렌더링하지 못했어요/,
  );
  assert.equal(closed, true);
});
