const utf8Encoder = new TextEncoder();

export function safeName(title, maxBytes = 200) {
  const clean = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  let truncated = '';
  let bytes = 0;
  for (const ch of clean) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (bytes + chBytes > maxBytes) break;
    truncated += ch;
    bytes += chBytes;
  }
  const name = truncated.replace(/[ .]+$/, '') || '스캔 문서';
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(name) ? `_${name}` : name;
}

export function resolveExportBasename(customName, extension = '') {
  const trimmed = String(customName ?? '').trim();
  if (!trimmed) return '';
  let base = trimmed.replace(/[ .]+$/, '');
  while (extension && base.toLowerCase().endsWith(extension.toLowerCase())) {
    base = base.slice(0, -extension.length).replace(/[ .]+$/, '');
  }
  return safeName(base);
}

export function resolveExportFilename(generatedFilename, customName = '') {
  const trimmed = String(customName ?? '').trim();
  if (!trimmed) return generatedFilename;
  const dotIndex = generatedFilename.lastIndexOf('.');
  const extension = dotIndex >= 0 ? generatedFilename.slice(dotIndex) : '';
  return `${resolveExportBasename(customName, extension)}${extension}`;
}
