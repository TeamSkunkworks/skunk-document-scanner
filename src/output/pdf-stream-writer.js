const STREAM_START = new Uint8Array([10, 115, 116, 114, 101, 97, 109, 10]);
const STREAM_END = new Uint8Array([10, 101, 110, 100, 115, 116, 114, 101, 97, 109, 10, 101, 110, 100, 111, 98, 106, 10, 10]);
const ENDOBJ = new Uint8Array([10, 101, 110, 100, 111, 98, 106, 10, 10]);
const LARGE_STREAM_YIELD_BYTES = 512 * 1024;
const OBJECTS_PER_YIELD = 50;
const encoder = new TextEncoder();

function encodeAscii(text) {
  return encoder.encode(text);
}

export async function savePdfToBlob(pdf, pdfLib, options = {}) {
  const { signal, onAbortCheck, yieldStep } = options;
  const checkAbort = onAbortCheck ?? (() => {
    if (signal?.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
  });
  const maybeYield = yieldStep ?? (() => new Promise((resolve) => setTimeout(resolve, 0)));

  checkAbort();
  if (pdf.getPageCount() === 0) pdf.addPage();
  await pdf.flush();
  checkAbort();

  const { PDFStream, PDFStreamWriter } = pdfLib;
  const writer = PDFStreamWriter.forContext(pdf.context, OBJECTS_PER_YIELD);
  const { header, indirectObjects, xref, trailerDict, trailer } = await writer.computeBufferSize();
  checkAbort();

  const parts = [];
  const headerBytes = new Uint8Array(header.sizeInBytes() + 2);
  let headerOffset = header.copyBytesInto(headerBytes, 0);
  headerBytes[headerOffset++] = 10;
  headerBytes[headerOffset++] = 10;
  parts.push(new Blob([headerBytes]));

  let processedSinceYield = 0;
  for (let idx = 0; idx < indirectObjects.length; idx += 1) {
    checkAbort();
    const [ref, object] = indirectObjects[idx];
    const prefix = encodeAscii(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
    let streamBytes = 0;
    if (object instanceof PDFStream) {
      object.updateDict();
      const dictBytes = new Uint8Array(object.dict.sizeInBytes());
      object.dict.copyBytesInto(dictBytes, 0);
      const contents = object.getContents();
      streamBytes = contents.byteLength;
      parts.push(new Blob([prefix, dictBytes, STREAM_START, contents, STREAM_END]));
    } else {
      const objectBytes = new Uint8Array(object.sizeInBytes());
      object.copyBytesInto(objectBytes, 0);
      parts.push(new Blob([prefix, objectBytes, ENDOBJ]));
    }
    indirectObjects[idx] = null;
    processedSinceYield += 1;
    if (processedSinceYield >= OBJECTS_PER_YIELD || streamBytes >= LARGE_STREAM_YIELD_BYTES) {
      processedSinceYield = 0;
      await maybeYield();
      checkAbort();
    }
  }

  if (xref) {
    const xrefBytes = new Uint8Array(xref.sizeInBytes() + 1);
    const xrefOffset = xref.copyBytesInto(xrefBytes, 0);
    xrefBytes[xrefOffset] = 10;
    parts.push(new Blob([xrefBytes]));
  }
  if (trailerDict) {
    const trailerDictBytes = new Uint8Array(trailerDict.sizeInBytes() + 2);
    let trailerDictOffset = trailerDict.copyBytesInto(trailerDictBytes, 0);
    trailerDictBytes[trailerDictOffset++] = 10;
    trailerDictBytes[trailerDictOffset++] = 10;
    parts.push(new Blob([trailerDictBytes]));
  }
  const trailerBytes = new Uint8Array(trailer.sizeInBytes());
  trailer.copyBytesInto(trailerBytes, 0);
  parts.push(new Blob([trailerBytes]));
  checkAbort();

  return new Blob(parts, { type: 'application/pdf' });
}
