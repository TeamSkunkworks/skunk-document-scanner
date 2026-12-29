const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const LOCAL_HEADER_BYTES = 30;
const DATA_DESCRIPTOR_BYTES = 16;
const CENTRAL_HEADER_BYTES = 46;
const utf8Encoder = new TextEncoder();

function zipLimitError() {
  return new Error('JPG ZIP 파일의 형식 한도를 넘었어요. 페이지를 나누어 각각 내보내 주세요.');
}

const IMAGE_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

export function pageImageExtension(image) {
  const mime = typeof image?.type === 'string' ? image.type.split(';')[0].trim().toLowerCase() : '';
  return Object.hasOwn(IMAGE_EXTENSIONS, mime) ? IMAGE_EXTENSIONS[mime] : '.jpg';
}

export function prepareJpgZip(pages, basename) {
  const count = pages.length;
  if (count > UINT16_MAX) throw zipLimitError();

  const digits = Math.max(3, String(count).length);
  const extensions = pages.map((page) => pageImageExtension(page.image));
  const entryName = (index) => `${basename}-${String(index + 1).padStart(digits, '0')}${extensions[index] ?? '.jpg'}`;
  const prefixBytes = utf8Encoder.encode(`${basename}-${'0'.repeat(digits)}`).length;
  const extByteCache = new Map();

  let centralBytes = 0;
  let directoryOffset = 0;
  for (let i = 0; i < count; i += 1) {
    const ext = extensions[i];
    let extBytes = extByteCache.get(ext);
    if (extBytes === undefined) {
      extBytes = utf8Encoder.encode(ext).length;
      extByteCache.set(ext, extBytes);
    }
    const nameBytes = prefixBytes + extBytes;
    if (nameBytes > UINT16_MAX) throw zipLimitError();
    centralBytes += CENTRAL_HEADER_BYTES + nameBytes;
    if (centralBytes > UINT32_MAX) throw zipLimitError();
    directoryOffset += LOCAL_HEADER_BYTES + nameBytes + DATA_DESCRIPTOR_BYTES + pages[i].image.size;
    if (directoryOffset > UINT32_MAX) throw zipLimitError();
  }
  return entryName;
}
