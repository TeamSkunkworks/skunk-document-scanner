import { createPdfEncryptor } from './pdf-encrypt.js';

const STREAM_START = new Uint8Array([10, 115, 116, 114, 101, 97, 109, 10]);
const STREAM_END = new Uint8Array([10, 101, 110, 100, 115, 116, 114, 101, 97, 109, 10, 101, 110, 100, 111, 98, 106, 10, 10]);
const ENDOBJ = new Uint8Array([10, 101, 110, 100, 111, 98, 106, 10, 10]);
const LARGE_STREAM_YIELD_BYTES = 512 * 1024;
const OBJECTS_PER_YIELD = 50;
const encoder = new TextEncoder();

function encodeAscii(text) {
  return encoder.encode(text);
}

async function saveEncryptedPdfToBlob(pdf, pdfLib, password, checkAbort, maybeYield) {
  const {
    PDFCrossRefSection,
    PDFHeader,
    PDFName,
    PDFNumber,
    PDFStream,
    PDFTrailer,
    PDFTrailerDict,
  } = pdfLib;
  const encryptor = await createPdfEncryptor(password);
  try {
    checkAbort();
    const context = pdf.context;
    const encryptDict = encryptor.createEncryptDict(context, pdfLib);
    const encryptRef = context.nextRef();
    const indirectObjects = [...context.enumerateIndirectObjects(), [encryptRef, encryptDict]];
    const header = PDFHeader.forVersion(1, 7);
    const xref = PDFCrossRefSection.create();

    const parts = [];
    const headerBytes = new Uint8Array(header.sizeInBytes() + 2);
    let headerOffset = header.copyBytesInto(headerBytes, 0);
    headerBytes[headerOffset++] = 10;
    headerBytes[headerOffset++] = 10;
    parts.push(new Blob([headerBytes]));
    let currentOffset = headerBytes.byteLength;

    let processedSinceYield = 0;
    for (let idx = 0; idx < indirectObjects.length; idx += 1) {
      checkAbort();
      const [ref, object] = indirectObjects[idx];
      xref.addEntry(ref, currentOffset);
      const prefix = encodeAscii(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
      let streamBytes = 0;
      if (ref === encryptRef) {
        const objectBytes = new Uint8Array(object.sizeInBytes());
        object.copyBytesInto(objectBytes, 0);
        currentOffset += prefix.byteLength + objectBytes.byteLength + ENDOBJ.byteLength;
        parts.push(new Blob([prefix, objectBytes, ENDOBJ]));
      } else if (object instanceof PDFStream) {
        object.updateDict();
        const encryptedContents = await encryptor.encryptBytes(object.getContents());
        checkAbort();
        const encryptedDict = await encryptor.encryptObject(object.dict, pdfLib, context);
        encryptedDict.set(PDFName.Length, PDFNumber.of(encryptedContents.byteLength));
        const dictBytes = new Uint8Array(encryptedDict.sizeInBytes());
        encryptedDict.copyBytesInto(dictBytes, 0);
        streamBytes = encryptedContents.byteLength;
        currentOffset += prefix.byteLength + dictBytes.byteLength + STREAM_START.byteLength + streamBytes + STREAM_END.byteLength;
        parts.push(new Blob([prefix, dictBytes, STREAM_START, encryptedContents, STREAM_END]));
      } else {
        const encryptedObject = await encryptor.encryptObject(object, pdfLib, context);
        const objectBytes = new Uint8Array(encryptedObject.sizeInBytes());
        encryptedObject.copyBytesInto(objectBytes, 0);
        currentOffset += prefix.byteLength + objectBytes.byteLength + ENDOBJ.byteLength;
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

    const xrefOffset = currentOffset;
    const xrefBytes = new Uint8Array(xref.sizeInBytes() + 1);
    const xrefLen = xref.copyBytesInto(xrefBytes, 0);
    xrefBytes[xrefLen] = 10;
    parts.push(new Blob([xrefBytes]));

    const trailerDictObj = context.obj({
      Size: context.largestObjectNumber + 1,
      Root: context.trailerInfo.Root,
      Encrypt: encryptRef,
      Info: context.trailerInfo.Info,
      ID: encryptor.createFileIdArray(context, pdfLib),
    });
    const trailerDict = PDFTrailerDict.of(trailerDictObj);
    const trailerDictBytes = new Uint8Array(trailerDict.sizeInBytes() + 2);
    let trailerDictOffset = trailerDict.copyBytesInto(trailerDictBytes, 0);
    trailerDictBytes[trailerDictOffset++] = 10;
    trailerDictBytes[trailerDictOffset++] = 10;
    parts.push(new Blob([trailerDictBytes]));

    const trailer = PDFTrailer.forLastCrossRefSectionOffset(xrefOffset);
    const trailerBytes = new Uint8Array(trailer.sizeInBytes());
    trailer.copyBytesInto(trailerBytes, 0);
    parts.push(new Blob([trailerBytes]));
    checkAbort();

    return new Blob(parts, { type: 'application/pdf' });
  } finally {
    encryptor.destroy();
  }
}

export async function savePdfToBlob(pdf, pdfLib, options = {}) {
  const { signal, onAbortCheck, yieldStep, password } = options;
  const checkAbort = onAbortCheck ?? (() => {
    if (signal?.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
  });
  const maybeYield = yieldStep ?? (() => new Promise((resolve) => setTimeout(resolve, 0)));

  checkAbort();
  if (pdf.getPageCount() === 0) pdf.addPage();
  await pdf.flush();
  checkAbort();

  if (typeof password === 'string' && password.length > 0) {
    return saveEncryptedPdfToBlob(pdf, pdfLib, password, checkAbort, maybeYield);
  }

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
