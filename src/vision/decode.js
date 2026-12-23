export const WHITE = '#fff';
export const MAX_SOURCE_SIDE = 4096;
export const MAX_PAGE_SIDE = 3072;
export const MAX_PIXELS = 8 * 1024 * 1024;
const REFUSE_SIDE = 16384;
const REFUSE_PIXELS = 48 * 1024 * 1024;
const HEADER_BYTES = 256 * 1024;
const TOO_LARGE = '이 사진은 너무 커서 안전하게 열 수 없어요. 더 작은 JPG나 PNG로 저장한 뒤 다시 가져와 주세요.';
const EDITOR_TOO_LARGE = '기존에 저장된 원본 사진이 너무 커서 이 기기에서 다시 편집할 수 없어요. 이미 보정되어 저장된 페이지의 문자 인식과 PDF·JPG·TXT 내보내기는 계속 사용할 수 있어요.';

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const luma = (r, g, b) => (77 * r + 150 * g + 29 * b) >> 8;
export const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function fullCorners() {
  return [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
}

export function dimensions(source) {
  if (!source) return [0, 0];
  if ('videoWidth' in source) return [source.videoWidth, source.videoHeight];
  if ('naturalWidth' in source) return [source.naturalWidth, source.naturalHeight];
  return [source.width, source.height];
}

export function fit(width, height, maxSide, maxPixels = Infinity) {
  const scale = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
  const fittedWidth = Math.max(1, Math.round(width * scale));
  const fittedHeight = Math.max(1, Math.round(height * scale));
  if (fittedWidth * fittedHeight <= maxPixels) return [fittedWidth, fittedHeight];
  const shrink = Math.sqrt(maxPixels / (fittedWidth * fittedHeight));
  let shrunkWidth = Math.max(1, Math.floor(fittedWidth * shrink));
  let shrunkHeight = Math.max(1, Math.floor(fittedHeight * shrink));
  const aspectRatio = width / height;
  while (shrunkWidth * shrunkHeight > maxPixels) {
    if (shrunkWidth === 1 && shrunkHeight === 1) break;
    const reduceWidth = shrunkWidth === 1 ? false
      : shrunkHeight === 1 ? true
        : Math.abs((shrunkWidth - 1) / shrunkHeight - aspectRatio) <= Math.abs(shrunkWidth / (shrunkHeight - 1) - aspectRatio);
    if (reduceWidth) shrunkWidth -= 1;
    else shrunkHeight -= 1;
  }
  return [shrunkWidth, shrunkHeight];
}

export function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function drawSource(source, canvas, readPixels = false) {
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: readPixels });
  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return ctx;
}

function u16(bytes, offset, little) {
  return little ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1];
}

function u32(bytes, offset, little) {
  const value = little
    ? bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)
    : (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
  return value >>> 0;
}

function tiffOrientation(bytes, tiff, end) {
  if (end - tiff < 8) return 0;
  const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if ((!little && !big) || tiff + 8 > end || u16(bytes, tiff + 2, little) !== 0x2a) return 0;
  const ifd = tiff + u32(bytes, tiff + 4, little);
  if (ifd < tiff + 8 || ifd + 2 > end) return 0;
  const count = u16(bytes, ifd, little);
  let pos = ifd + 2;
  for (let i = 0; i < count; i += 1) {
    if (pos + 12 > end) return 0;
    if (u16(bytes, pos, little) === 0x0112) {
      const type = u16(bytes, pos + 2, little);
      const n = u32(bytes, pos + 4, little);
      if (type !== 3 || n !== 1) return 0;
      const value = u16(bytes, pos + 8, little);
      return value >= 1 && value <= 8 ? value : 0;
    }
    pos += 12;
  }
  return 0;
}

function hasExifSignature(bytes, start, length) {
  return length >= 6 && bytes[start] === 0x45 && bytes[start + 1] === 0x78 && bytes[start + 2] === 0x69 &&
    bytes[start + 3] === 0x66 && bytes[start + 4] === 0 && bytes[start + 5] === 0;
}

function exifOrientation(bytes, start, length) {
  if (length < 14) return 0;
  if (!hasExifSignature(bytes, start, length)) return 0;
  return tiffOrientation(bytes, start + 6, start + length);
}

function readJpegHeader(bytes) {
  let offset = 2;
  let width = 0;
  let height = 0;
  let orientation = 1;
  let sawOrientation = false;
  let found = false;
  let sawUnreadableExif = false;
  let reachedEnd = false;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) {
      reachedEnd = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = u16(bytes, offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker === 0xe1 && !sawOrientation) {
      const value = exifOrientation(bytes, offset + 2, length - 2);
      if (value) {
        orientation = value;
        sawOrientation = true;
      } else if (length - 2 < 6 || hasExifSignature(bytes, offset + 2, length - 2)) {
        sawUnreadableExif = true;
      }
    } else if (!found && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && length >= 7) {
      height = u16(bytes, offset + 3, false);
      width = u16(bytes, offset + 5, false);
      found = width > 0 && height > 0;
    }
    if (marker === 0xda) {
      reachedEnd = true;
      break;
    }
    offset += length;
  }
  if (!found) return null;
  const info = { width, height, orientation };
  if (sawUnreadableExif || (!sawOrientation && !reachedEnd)) info.orientationTrusted = false;
  return info;
}

function chunkTypeIs(bytes, offset, type) {
  return bytes[offset] === type.charCodeAt(0) && bytes[offset + 1] === type.charCodeAt(1) &&
    bytes[offset + 2] === type.charCodeAt(2) && bytes[offset + 3] === type.charCodeAt(3);
}

function readPngHeader(bytes) {
  if (bytes.length < 24) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const width = u32(bytes, 16, false);
  const height = u32(bytes, 20, false);
  if (!width || !height) return null;
  let orientation = 1;
  let sawValidExif = false;
  let sawUnreadableExif = false;
  let reachedIdat = false;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = u32(bytes, offset, false);
    const type = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (chunkTypeIs(bytes, type, 'IDAT')) {
      reachedIdat = true;
      break;
    }
    if (dataEnd + 4 > bytes.length) break;
    if (chunkTypeIs(bytes, type, 'eXIf')) {
      const value = tiffOrientation(bytes, dataStart, dataEnd);
      if (value) {
        orientation = value;
        sawValidExif = true;
      } else {
        sawUnreadableExif = true;
      }
    }
    offset = dataEnd + 4;
  }
  const info = { width, height, orientation };
  if (sawUnreadableExif || orientation >= 5 || !(reachedIdat || sawValidExif)) info.orientationTrusted = false;
  return info;
}

function readWebpHeader(bytes) {
  if (bytes.length < 25) return null;
  const size = u32(bytes, 16, true);
  if (chunkTypeIs(bytes, 12, 'VP8X')) {
    if (bytes.length < 30 || size < 10) return null;
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    if (!width || !height) return null;
    return { width, height, orientation: 1, orientationTrusted: false };
  }
  if (chunkTypeIs(bytes, 12, 'VP8 ')) {
    if (bytes.length < 30 || size < 10) return null;
    if ((bytes[20] & 0x01) !== 0) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = u16(bytes, 26, true) & 0x3fff;
    const height = u16(bytes, 28, true) & 0x3fff;
    if (!width || !height) return null;
    return { width, height, orientation: 1 };
  }
  if (chunkTypeIs(bytes, 12, 'VP8L')) {
    if (size < 5 || bytes[20] !== 0x2f) return null;
    const bits = u32(bytes, 21, true);
    if ((bits >>> 29) !== 0) return null;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height, orientation: 1 };
  }
  return null;
}

export function readImageHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return readJpegHeader(bytes);
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return readPngHeader(bytes);
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return readWebpHeader(bytes);
  return null;
}

export function orientedSize(width, height, orientation) {
  if (orientation >= 5 && orientation <= 8) return { width: height, height: width };
  return { width, height };
}

export function decodePlan(info, { allowOversizedResize = false } = {}) {
  if (!info) return { mode: 'full' };
  const { width, height } = orientedSize(info.width, info.height, info.orientation || 1);
  const side = Math.max(width, height);
  const pixels = width * height;
  if (!(side > 0) || !Number.isFinite(pixels) || side > REFUSE_SIDE || pixels > REFUSE_PIXELS) {
    if (!allowOversizedResize || info.orientationTrusted === false || !(width > 0 && height > 0) || !Number.isFinite(pixels)) {
      return { mode: 'refuse' };
    }
    const [fittedWidth, fittedHeight] = fit(width, height, MAX_SOURCE_SIDE, MAX_PIXELS);
    return { mode: 'resize-only', width: fittedWidth, height: fittedHeight };
  }
  if (info.orientationTrusted === false) return { mode: 'full' };
  if (side > MAX_SOURCE_SIDE || pixels > MAX_PIXELS) {
    const [fittedWidth, fittedHeight] = fit(width, height, MAX_SOURCE_SIDE, MAX_PIXELS);
    return { mode: 'resize', width: fittedWidth, height: fittedHeight };
  }
  return { mode: 'full' };
}

export async function decodeImage(blob, { allowOversizedResize = false } = {}) {
  let plan = { mode: 'full' };
  try {
    const bytes = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
    plan = decodePlan(readImageHeader(bytes), { allowOversizedResize });
  } catch {
  }
  if (plan.mode === 'refuse') throw new Error(allowOversizedResize ? EDITOR_TOO_LARGE : TOO_LARGE);
  if ((plan.mode === 'resize' || plan.mode === 'resize-only') && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
        resizeWidth: plan.width,
        resizeHeight: plan.height,
        resizeQuality: 'high',
      });
      if (bitmap.width === plan.width && bitmap.height === plan.height) return bitmap;
      bitmap.close?.();
    } catch {
    }
  }
  if (plan.mode === 'resize-only') throw new Error(EDITOR_TOO_LARGE);
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => {
        const heif = /^image\/hei[cf](?:-sequence)?$/i.test(blob.type) || /\.hei[cf]$/i.test(blob.name ?? '');
        reject(new Error(heif ? '이 HEIC/HEIF 사진을 열 수 없어요. JPG나 PNG로 변환해 주세요.' :
          '이미지를 열 수 없습니다. 지원하는 이미지 파일인지 확인해 주세요.'));
      };
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function imageCanvas(source, maxSide = 2048) {
  const [width, height] = dimensions(source);
  if (!(width > 0 && height > 0)) throw new Error('이미지가 아직 준비되지 않았습니다.');
  const canvas = makeCanvas(...fit(width, height, clamp(maxSide, 1, MAX_SOURCE_SIDE), MAX_PIXELS));
  try {
    drawSource(source, canvas);
  } catch (error) {
    canvas.width = 0;
    canvas.height = 0;
    throw error;
  }
  return canvas;
}

const THUMBNAIL_MAX_SIDE = 320;

export function canvasBlob(canvas, quality = 0.92) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === 'image/jpeg') resolve(blob);
      else reject(new Error('스캔한 이미지를 JPEG로 저장하지 못했습니다.'));
    }, 'image/jpeg', quality);
  });
}

function thumbnailCanvas(source, maxSide = THUMBNAIL_MAX_SIDE) {
  const [width, height] = dimensions(source);
  if (!(width > 0 && height > 0)) throw new Error('이미지가 아직 준비되지 않았습니다.');
  const canvas = makeCanvas(...fit(width, height, clamp(maxSide, 1, MAX_SOURCE_SIDE)));
  try {
    drawSource(source, canvas);
  } catch (error) {
    canvas.width = 0;
    canvas.height = 0;
    throw error;
  }
  return canvas;
}

export async function thumbnailBlob(source, maxSide = THUMBNAIL_MAX_SIDE) {
  const canvas = thumbnailCanvas(source, maxSide);
  try {
    return await canvasBlob(canvas, 0.75);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function thumbnailFromBlob(blob, maxSide = THUMBNAIL_MAX_SIDE) {
  const decoded = await decodeImage(blob);
  try {
    return await thumbnailBlob(decoded, maxSide);
  } finally {
    decoded.close?.();
  }
}
