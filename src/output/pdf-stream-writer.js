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

async function serializeIndirectObject(ref, object, pdfLib, context, encryptor, encryptRef, checkAbort) {
  const { PDFName, PDFNumber, PDFStream } = pdfLib;
  const prefix = encodeAscii(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
  const shouldEncrypt = Boolean(encryptor) && ref !== encryptRef;
  if (object instanceof PDFStream) {
    object.updateDict();
    let dict = object.dict;
    let contents = object.getContents();
    if (shouldEncrypt) {
      contents = await encryptor.encryptBytes(contents);
      checkAbort();
      dict = await encryptor.encryptObject(dict, pdfLib, context);
      dict.set(PDFName.Length, PDFNumber.of(contents.byteLength));
    }
    const dictBytes = new Uint8Array(dict.sizeInBytes());
    dict.copyBytesInto(dictBytes, 0);
    const streamBytes = contents.byteLength;
    const byteLength = prefix.byteLength + dictBytes.byteLength + STREAM_START.byteLength + streamBytes + STREAM_END.byteLength;
    return {
      part: new Blob([prefix, dictBytes, STREAM_START, contents, STREAM_END]),
      byteLength,
      streamBytes,
    };
  }
  const target = shouldEncrypt ? await encryptor.encryptObject(object, pdfLib, context) : object;
  const objectBytes = new Uint8Array(target.sizeInBytes());
  target.copyBytesInto(objectBytes, 0);
  const byteLength = prefix.byteLength + objectBytes.byteLength + ENDOBJ.byteLength;
  return {
    part: new Blob([prefix, objectBytes, ENDOBJ]),
    byteLength,
    streamBytes: 0,
  };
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

  const hasPassword = typeof password === 'string' && password.length > 0;
  let encryptor = null;
  try {
    checkAbort();
    if (hasPassword) {
      encryptor = await createPdfEncryptor(password, { onAbortCheck: checkAbort });
      checkAbort();
    }
    const context = pdf.context;
    const {
      PDFCrossRefSection,
      PDFHeader,
      PDFStreamWriter,
      PDFTrailer,
      PDFTrailerDict,
    } = pdfLib;

    let header;
    let indirectObjects;
    let xref = null;
    let trailerDict = null;
    let trailer = null;
    let encryptRef = null;

    if (encryptor) {
      const encryptDict = encryptor.createEncryptDict(context, pdfLib);
      encryptRef = context.nextRef();
      indirectObjects = [...context.enumerateIndirectObjects(), [encryptRef, encryptDict]];
      header = PDFHeader.forVersion(1, 7);
      xref = PDFCrossRefSection.create();
    } else {
      const writer = PDFStreamWriter.forContext(context, OBJECTS_PER_YIELD);
      ({ header, indirectObjects, xref, trailerDict, trailer } = await writer.computeBufferSize());
      checkAbort();
    }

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
      if (encryptor) xref.addEntry(ref, currentOffset);
      const { part, byteLength, streamBytes } = await serializeIndirectObject(
        ref,
        object,
        pdfLib,
        context,
        encryptor,
        encryptRef,
        checkAbort,
      );
      currentOffset += byteLength;
      parts.push(part);
      indirectObjects[idx] = null;
      processedSinceYield += 1;
      if (processedSinceYield >= OBJECTS_PER_YIELD || streamBytes >= LARGE_STREAM_YIELD_BYTES) {
        processedSinceYield = 0;
        await maybeYield();
        checkAbort();
      }
    }

    if (encryptor) {
      const trailerDictObj = context.obj({
        Size: context.largestObjectNumber + 1,
        Root: context.trailerInfo.Root,
        Encrypt: encryptRef,
        Info: context.trailerInfo.Info,
        ID: encryptor.createFileIdArray(context, pdfLib),
      });
      trailerDict = PDFTrailerDict.of(trailerDictObj);
      trailer = PDFTrailer.forLastCrossRefSectionOffset(currentOffset);
    }

    if (xref) {
      const xrefBytes = new Uint8Array(xref.sizeInBytes() + 1);
      const xrefLen = xref.copyBytesInto(xrefBytes, 0);
      xrefBytes[xrefLen] = 10;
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
  } finally {
    encryptor?.destroy();
  }
}
