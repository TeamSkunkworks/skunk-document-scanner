const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const LOCAL_HEADER_BYTES = 30;
const DATA_DESCRIPTOR_BYTES = 16;
const CENTRAL_HEADER_BYTES = 46;
const utf8Encoder = new TextEncoder();

function zipLimitError() {
  return new Error('JPG ZIP 파일의 형식 한도를 넘었어요. 페이지를 나누어 각각 내보내 주세요.');
}

export function prepareJpgZip(pages, basename) {
  const count = pages.length;
  if (count > UINT16_MAX) throw zipLimitError();

  const digits = Math.max(3, String(count).length);
  const entryName = (index) => `${basename}-${String(index + 1).padStart(digits, '0')}.jpg`;
  const nameBytes = utf8Encoder.encode(entryName(0)).length;
  if (nameBytes > UINT16_MAX || count * (CENTRAL_HEADER_BYTES + nameBytes) > UINT32_MAX) {
    throw zipLimitError();
  }

  const entryOverhead = LOCAL_HEADER_BYTES + nameBytes + DATA_DESCRIPTOR_BYTES;
  let directoryOffset = 0;
  for (const page of pages) {
    directoryOffset += entryOverhead + page.image.size;
    if (directoryOffset > UINT32_MAX) throw zipLimitError();
  }
  return entryName;
}
