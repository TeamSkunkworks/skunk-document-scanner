import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import * as nodeModule from 'node:module';
import test from 'node:test';
import { PageSizes } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';

const assetResolve = (specifier, context, nextResolve) => {
  const query = specifier.indexOf('?');
  if (query === -1) return nextResolve(specifier, context);
  const resolved = nextResolve(specifier.slice(0, query), context);
  return {
    shortCircuit: true,
    format: 'module',
    url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(resolved.url)}`)}`,
  };
};
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve: assetResolve });
} else {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'issue-20-'));
  const file = join(dir, 'hooks.mjs');
  await writeFile(file, `export function resolve(specifier, context, nextResolve) {\n  const query = specifier.indexOf('?');\n  if (query === -1) return nextResolve(specifier, context);\n  const resolved = nextResolve(specifier.slice(0, query), context);\n  return { shortCircuit: true, format: 'module', url: 'data:text/javascript,' + encodeURIComponent('export default ' + JSON.stringify(resolved.url)) };\n}\n`);
  await nodeModule.register(pathToFileURL(file));
}

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith('file:')) {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    return new Response(await readFile(fileURLToPath(url)));
  }
  return nativeFetch(input, init);
};

const { alignEditedLines, exportDocument, pdfSearchLinePlacement } = await import('../src/output.js');
const { preservedEditedOcr, savedTextStatus } = await import('../src/actions.js');

const sourceWidth = 48;
const sourceHeight = 900;

function minimalJpeg(width, height) {
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00,
    0xff, 0xd9,
  ]);
}

function pageImage() {
  return new Blob([minimalJpeg(sourceWidth, sourceHeight)], { type: 'image/jpeg' });
}


function textYs(pdfBytes) {
  const src = Buffer.from(pdfBytes);
  const ys = [];
  let cursor = 0;
  while (cursor < src.length) {
    const start = src.indexOf('stream', cursor);
    if (start < 0) break;
    let dataStart = start + 6;
    if (src[dataStart] === 0x0d) dataStart += 1;
    if (src[dataStart] === 0x0a) dataStart += 1;
    const end = src.indexOf('endstream', dataStart);
    if (end < 0) break;
    let dataEnd = end;
    if (src[dataEnd - 1] === 0x0a) dataEnd -= 1;
    if (src[dataEnd - 1] === 0x0d) dataEnd -= 1;
    const slice = src.subarray(dataStart, dataEnd);
    let text = '';
    try {
      text = inflateSync(slice).toString('latin1');
    } catch {
      text = slice.toString('latin1');
    }
    if (text.includes('Tj') || text.includes('TJ')) {
      for (const match of text.matchAll(/([0-9.]+)\s+([0-9.]+)\s+Tm/g)) ys.push(Number(match[2]));
    }
    cursor = end + 9;
  }
  return ys;
}

function fittedGeometry(format) {
  if (format === 'pdf-original') {
    return { imageX: 0, imageY: 0, width: sourceWidth, height: sourceHeight };
  }
  const [pageWidth, pageHeight] = PageSizes.A4;
  const scale = Math.min(pageWidth / sourceWidth, pageHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    imageX: (pageWidth - width) / 2,
    imageY: (pageHeight - height) / 2,
    width,
    height,
  };
}

test('one-line substitution keeps the other boxes, including a bottom line', () => {
  const top = { x0: 4, y0: 12, x1: 40, y1: 48 };
  const middle = { x0: 4, y0: 400, x1: 40, y1: 440 };
  const bottom = { x0: 4, y0: 840, x1: 44, y1: 890 };
  const previous = [
    { text: '첫째 줄', box: top },
    { text: '둘째 줄', box: middle },
    { text: '밑줄 원문', box: bottom },
  ];
  const aligned = alignEditedLines(previous, '첫째 줄\n둘째 줄X\n밑줄 원문');
  assert.equal(aligned.positioned, true);
  assert.equal(aligned.placement, 'full');
  assert.equal(aligned.lines[0].text, '첫째 줄');
  assert.equal(aligned.lines[1].text, '둘째 줄X');
  assert.equal(aligned.lines[2].text, '밑줄 원문');
  assert.equal(aligned.lines[0].box, top);
  assert.equal(aligned.lines[1].box, middle);
  assert.equal(aligned.lines[2].box, bottom);
  assert.deepEqual(aligned.lines[0].box, { x0: 4, y0: 12, x1: 40, y1: 48 });
  assert.deepEqual(aligned.lines[2].box, { x0: 4, y0: 840, x1: 44, y1: 890 });

  const whitespace = alignEditedLines(previous, '첫째 줄\n  둘째 줄  \n밑줄 원문');
  assert.equal(whitespace.positioned, true);
  assert.equal(whitespace.lines[1].box, middle);
  assert.equal(whitespace.lines[1].text, '  둘째 줄  ');
});

test('an inserted line stays unboxed while unchanged lines keep their boxes', () => {
  const top = { x0: 1, y0: 10, x1: 20, y1: 30 };
  const bottom = { x0: 1, y0: 840, x1: 20, y1: 880 };
  const aligned = alignEditedLines([
    { text: '위', box: top },
    { text: '아래', box: bottom },
  ], '위\n사이\n아래');
  assert.equal(aligned.positioned, false);
  assert.equal(aligned.placement, 'partial');
  assert.equal(aligned.lines[0].box, top);
  assert.equal(aligned.lines[1].box, undefined);
  assert.equal(aligned.lines[1].text, '사이');
  assert.equal(aligned.lines[2].box, bottom);
  assert.equal(
    savedTextStatus(aligned.placement, '위\n사이\n아래', '텍스트를 저장했어요.'),
    '텍스트를 저장했어요. 일부 줄은 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('re-saving a 10,000-line correction retains all text and warns about missing coordinates', () => {
  const box = { x0: 1, y0: 10, x1: 20, y1: 30 };
  const lines = Array.from({ length: 10_000 }, (_, index) => `교정 줄 ${index + 1}`);
  const firstSave = alignEditedLines([{ text: lines[0], box }], lines.join('\n'));
  assert.equal(firstSave.lines[0].box, box);

  lines[5_000] += 'X';
  const corrected = lines.join('\n');
  const secondSave = alignEditedLines(firstSave.lines, corrected);
  assert.deepEqual(secondSave.lines, lines.map((text) => ({ text })));
  assert.equal(secondSave.positioned, false);
  assert.equal(secondSave.placement, 'none');
  assert.equal(
    savedTextStatus(secondSave.placement, corrected, '텍스트를 저장했어요.'),
    '텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('a blank line between matched lines does not count as an unpositioned search line', () => {
  const top = { x0: 1, y0: 10, x1: 20, y1: 30 };
  const bottom = { x0: 1, y0: 840, x1: 20, y1: 880 };
  const aligned = alignEditedLines([
    { text: '위', box: top },
    { text: '아래', box: bottom },
  ], '위\n\n아래');
  assert.equal(aligned.positioned, true);
  assert.equal(aligned.placement, 'full');
  assert.equal(aligned.lines[0].box, top);
  assert.equal(aligned.lines[1].text, '');
  assert.equal(aligned.lines[1].box, undefined);
  assert.equal(aligned.lines[2].box, bottom);
  assert.equal(savedTextStatus(aligned.placement, '위\n\n아래', '텍스트를 저장했어요.'), '텍스트를 저장했어요.');
});

test('a same-image preservation snapshot keeps line boxes for a later restore', () => {
  const previous = [
    { text: 'alpha', box: { x0: 1, y0: 10, x1: 20, y1: 30 } },
    { text: 'beta', box: { x0: 1, y0: 400, x1: 20, y1: 430 } },
  ];
  const edited = alignEditedLines(previous, 'alpha\nbeta fixed');
  assert.equal(edited.placement, 'full');
  const preserved = preservedEditedOcr(
    { text: 'alpha\nbeta fixed', lines: edited.lines, edited: true },
    'recognize',
    10,
  );
  assert.deepEqual(preserved, {
    text: 'alpha\nbeta fixed',
    reason: 'recognize',
    savedAt: 10,
    lines: edited.lines,
  });

  const restored = alignEditedLines(preserved.lines, preserved.text);
  assert.equal(restored.placement, 'full');
  assert.equal(restored.lines[0].box, edited.lines[0].box);
  assert.equal(restored.lines[1].box, edited.lines[1].box);
  assert.equal(
    savedTextStatus(restored.placement, preserved.text, '보존된 교정 텍스트를 복구했어요.'),
    '보존된 교정 텍스트를 복구했어요.',
  );

  const swapped = preservedEditedOcr({
    text: 'gamma',
    lines: [{ text: 'gamma', box: { x0: 2, y0: 3, x1: 4, y1: 5 } }],
    edited: true,
  }, 'restore', 11);
  assert.equal(swapped.reason, 'restore');
  assert.equal(swapped.lines[0].box.x0, 2);
  assert.equal(preservedEditedOcr({ text: 'plain', edited: true }, 'recognize', 12).lines, undefined);
  assert.equal(preservedEditedOcr({ text: '', lines: [], edited: true }, 'recognize', 13).lines, undefined);
});

test('the same line count without a match or a one-line substitution drops every box', () => {
  const aligned = alignEditedLines([
    { text: 'alpha', box: { x0: 1, y0: 10, x1: 20, y1: 30 } },
    { text: 'beta', box: { x0: 1, y0: 400, x1: 20, y1: 430 } },
  ], 'gamma\ndelta');
  assert.equal(aligned.positioned, false);
  assert.equal(aligned.placement, 'none');
  assert.deepEqual(aligned.lines, [{ text: 'gamma' }, { text: 'delta' }]);
  assert.equal(
    savedTextStatus(aligned.placement, 'gamma\ndelta', '텍스트를 저장했어요.'),
    '텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('ambiguous duplicate lines do not inherit an arbitrary previous box', () => {
  const first = { x0: 1, y0: 10, x1: 20, y1: 30 };
  const second = { x0: 1, y0: 400, x1: 20, y1: 430 };
  const aligned = alignEditedLines([
    { text: 'TOTAL', box: first },
    { text: 'TOTAL', box: second },
  ], 'TOTAL');
  assert.equal(aligned.positioned, false);
  assert.equal(aligned.placement, 'none');
  assert.deepEqual(aligned.lines, [{ text: 'TOTAL' }]);
  assert.equal(
    savedTextStatus(aligned.placement, 'TOTAL', '텍스트를 저장했어요.'),
    '텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('unique surrounding lines disambiguate a repeated OCR line', () => {
  const firstTotal = { x0: 1, y0: 200, x1: 20, y1: 230 };
  const secondTotal = { x0: 1, y0: 500, x1: 20, y1: 530 };
  const aligned = alignEditedLines([
    { text: 'HEADER', box: { x0: 1, y0: 10, x1: 20, y1: 30 } },
    { text: 'TOTAL', box: firstTotal },
    { text: 'MIDDLE', box: { x0: 1, y0: 350, x1: 20, y1: 380 } },
    { text: 'TOTAL', box: secondTotal },
    { text: 'FOOTER', box: { x0: 1, y0: 840, x1: 20, y1: 870 } },
  ], 'HEADER\nTOTAL\nMIDDLE\nFOOTER');
  assert.equal(aligned.placement, 'full');
  assert.equal(aligned.lines[1].box, firstTotal);
  assert.notEqual(aligned.lines[1].box, secondTotal);
});

test('rewriting a single-line page into a different sentence drops its box and warns', () => {
  const aligned = alignEditedLines([
    { text: '기존 문장', box: { x0: 1, y0: 400, x1: 20, y1: 430 } },
  ], '완전히 다른 문장');
  assert.equal(aligned.positioned, false);
  assert.equal(aligned.placement, 'none');
  assert.deepEqual(aligned.lines, [{ text: '완전히 다른 문장' }]);
  assert.equal(
    savedTextStatus(aligned.placement, '완전히 다른 문장', '텍스트를 저장했어요.'),
    '텍스트를 저장했어요. 줄 위치를 맞추지 못해 PDF 검색 위치가 사진의 줄과 다를 수 있어요.',
  );
});

test('a full rewrite drops boxes but keeps the edited text for export', async () => {
  const previous = [
    { text: 'alpha', box: { x0: 1, y0: 10, x1: 20, y1: 30 } },
    { text: 'beta', box: { x0: 1, y0: 400, x1: 20, y1: 430 } },
    { text: 'gamma', box: { x0: 1, y0: 840, x1: 20, y1: 890 } },
  ];
  const next = '완전히 새로 쓴 문장\n두번째 새 줄\n세번째 새 줄\n한글추가';
  const aligned = alignEditedLines(previous, next);
  assert.equal(aligned.positioned, false);
  assert.equal(aligned.placement, 'none');
  assert.deepEqual(aligned.lines.map((line) => line.text), next.split('\n'));
  assert.equal(aligned.lines.some((line) => line.box), false);

  const doc = {
    title: '교정',
    pages: [{
      width: sourceWidth,
      height: sourceHeight,
      image: pageImage(),
      ocr: { text: next, lines: aligned.lines, edited: true },
    }],
  };
  const exported = await exportDocument(doc, 'pdf-original');
  const bytes = new Uint8Array(await exported.blob.arrayBuffer());
  const proxy = await getDocumentProxy(bytes.slice());
  assert.equal(proxy.numPages, 1);
  const extracted = await extractText(bytes.slice(), { mergePages: true });
  assert.match(extracted.text, /완전히 새로 쓴 문장/);
  assert.match(extracted.text, /한글추가/);
  assert.doesNotMatch(extracted.text, /&[a-z]+;|&#\d+;/);
});

test('corrected bottom-line text stays on its box in A4 and original-size PDFs', async () => {
  const top = { x0: 4, y0: 12, x1: 40, y1: 48 };
  const middle = { x0: 4, y0: 400, x1: 40, y1: 440 };
  const bottom = { x0: 4, y0: 840, x1: 44, y1: 890 };
  const previous = [
    { text: 'TOPLINE', box: top },
    { text: 'MIDLINE', box: middle },
    { text: 'OLDBOTTOM', box: bottom },
  ];
  const next = 'TOPLINE\nMIDLINE\nBOTTOMTOKEN 한글';
  const aligned = alignEditedLines(previous, next);
  assert.equal(aligned.positioned, true);
  assert.equal(aligned.placement, 'full');
  assert.equal(aligned.lines[2].box, bottom);
  assert.equal(aligned.lines[0].box, top);
  assert.equal(aligned.lines[2].text, 'BOTTOMTOKEN 한글');
  assert.doesNotMatch(aligned.lines[2].text, /&[a-z]+;|&#/);

  for (const format of ['pdf', 'pdf-original']) {
    const doc = {
      title: '교정',
      pages: [{
        width: sourceWidth,
        height: sourceHeight,
        image: pageImage(),
        ocr: { text: next, lines: aligned.lines, edited: true },
      }],
    };
    const exported = await exportDocument(doc, format);
    const bytes = new Uint8Array(await exported.blob.arrayBuffer());
    const proxy = await getDocumentProxy(bytes.slice());
    assert.equal(proxy.numPages, 1);
    const extracted = await extractText(bytes.slice(), { mergePages: true });
    assert.match(extracted.text, /BOTTOMTOKEN/);
    assert.match(extracted.text, /한글/);
    assert.doesNotMatch(extracted.text, /&[a-z]+;|&#\d+;|OLDBOTTOM/);

    const geometry = fittedGeometry(format);
    const placed = pdfSearchLinePlacement({
      ...geometry,
      sourceWidth,
      sourceHeight,
      index: 2,
      lineCount: 3,
      box: bottom,
    });
    const fallback = pdfSearchLinePlacement({
      ...geometry,
      sourceWidth,
      sourceHeight,
      index: 2,
      lineCount: 3,
    });
    const ys = textYs(bytes);
    assert.ok(ys.length >= 3, `${format} content stream has text positions`);
    const nearest = ys.reduce((best, y) => Math.abs(y - placed.y) < Math.abs(best - placed.y) ? y : best);
    assert.ok(Math.abs(nearest - placed.y) < 1, `${format} bottom text y ${nearest} near ${placed.y}`);
    assert.ok(Math.abs(nearest - fallback.y) > 200, `${format} bottom text y ${nearest} is not the top stack ${fallback.y}`);
  }
});

test('a line without a box does not discard the other line boxes', async () => {
  const bottom = { x0: 4, y0: 840, x1: 44, y1: 890 };
  const next = 'TOPLINE\nMIDLINE\nBOTTOMTOKEN';
  const doc = {
    title: '교정',
    pages: [{
      width: sourceWidth,
      height: sourceHeight,
      image: pageImage(),
      ocr: {
        text: next,
        lines: [
          { text: 'TOPLINE', box: { x0: 4, y0: 12, x1: 40, y1: 48 } },
          { text: 'MIDLINE' },
          { text: 'BOTTOMTOKEN', box: bottom },
        ],
      },
    }],
  };
  const exported = await exportDocument(doc, 'pdf-original');
  const bytes = new Uint8Array(await exported.blob.arrayBuffer());
  const geometry = fittedGeometry('pdf-original');
  const placed = pdfSearchLinePlacement({
    ...geometry,
    sourceWidth,
    sourceHeight,
    index: 2,
    lineCount: 3,
    box: bottom,
  });
  const fallback = pdfSearchLinePlacement({
    ...geometry,
    sourceWidth,
    sourceHeight,
    index: 2,
    lineCount: 3,
  });
  const ys = textYs(bytes);
  const nearest = ys.reduce((best, y) => Math.abs(y - placed.y) < Math.abs(best - placed.y) ? y : best);
  assert.ok(Math.abs(nearest - placed.y) < 1);
  assert.ok(Math.abs(nearest - fallback.y) > 200);
});
