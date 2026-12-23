const MAX_ALIGNMENT_CELLS = 256 * 1024;

export function ocrText(page) {
  return page.ocr?.text?.trim() ?? '';
}

export function normalizeOcrText(text) {
  return String(text ?? '').trimEnd().replace(/^\s*[\r\n]/, '');
}

function editedLineKey(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function lineBox(line) {
  const box = line?.box;
  if (!box) return undefined;
  const { x0, y0, x1, y1 } = box;
  if (![x0, y0, x1, y1].every((value) => Number.isFinite(value))) return undefined;
  return box;
}

function splitEditedText(nextText) {
  const text = String(nextText ?? '').trim();
  if (!text) return [];
  return text.split(/\r\n?|\n/);
}

function matchEditedLines(previous, next) {
  const rows = previous.length;
  const cols = next.length;
  const previousKeys = previous.map((line) => editedLineKey(line.text));
  const nextKeys = next.map(editedLineKey);
  const stride = cols + 1;
  const scores = new Uint16Array((rows + 1) * stride);
  for (let i = rows - 1; i >= 0; i--) {
    const key = previousKeys[i];
    const row = i * stride;
    const below = row + stride;
    for (let j = cols - 1; j >= 0; j--) {
      if (key && key === nextKeys[j]) scores[row + j] = scores[below + j + 1] + 1;
      else scores[row + j] = Math.max(scores[below + j], scores[row + j + 1]);
    }
  }
  const maxMatches = scores[0];
  if (!maxMatches) return [];
  const candidates = Array.from({ length: maxMatches + 1 }, () => null);
  const candidateCounts = new Uint8Array(maxMatches + 1);
  let before = new Uint16Array(stride);
  let after = new Uint16Array(stride);
  for (let i = 0; i < rows; i++) {
    const key = previousKeys[i];
    const below = (i + 1) * stride;
    for (let j = 0; j < cols; j++) {
      if (key && key === nextKeys[j]) {
        after[j + 1] = before[j] + 1;
        const rank = before[j] + 1;
        if (rank + scores[below + j + 1] === maxMatches) {
          if (candidateCounts[rank] === 0) {
            candidates[rank] = [i, j];
            candidateCounts[rank] = 1;
          } else {
            candidateCounts[rank] = 2;
          }
        }
      } else {
        after[j + 1] = Math.max(before[j + 1], after[j]);
      }
    }
    [before, after] = [after, before];
  }
  const matches = [];
  for (let rank = 1; rank <= maxMatches; rank++) {
    if (candidateCounts[rank] === 1) matches.push(candidates[rank]);
  }
  return matches;
}

function searchableLineText(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function linePlacement(lines) {
  let searchable = 0;
  let placed = 0;
  for (const line of lines) {
    if (!searchableLineText(line.text)) continue;
    searchable += 1;
    if (line.box) placed += 1;
  }
  if (searchable === 0 || placed === 0) return 'none';
  if (placed === searchable) return 'full';
  return 'partial';
}

function alignmentResult(lines) {
  const placement = linePlacement(lines);
  return { lines, positioned: placement === 'full', placement };
}

export function alignEditedLines(previousLines, nextText) {
  const next = splitEditedText(nextText);
  const lines = next.map((text) => ({ text }));
  if (!next.length || !Array.isArray(previousLines) || !previousLines.length
    || (previousLines.length + 1) * (next.length + 1) > MAX_ALIGNMENT_CELLS) {
    return { lines, positioned: false, placement: 'none' };
  }
  const previous = previousLines.map((line) => ({
    text: line?.text ?? '',
    box: lineBox(line),
  }));
  if (!previous.some((line) => line.box)) {
    return { lines, positioned: false, placement: 'none' };
  }
  const matches = matchEditedLines(previous, next);
  const anchors = [[-1, -1], ...matches, [previous.length, next.length]];
  let unchanged = 0;
  let rewritten = 0;
  for (let anchor = 0; anchor < anchors.length - 1; anchor++) {
    const [startPrev, startNext] = anchors[anchor];
    const [endPrev, endNext] = anchors[anchor + 1];
    const prevGap = endPrev - startPrev - 1;
    const nextGap = endNext - startNext - 1;
    if (prevGap === 1 && nextGap === 1) {
      const previousIndex = startPrev + 1;
      const nextIndex = startNext + 1;
      if (editedLineKey(previous[previousIndex].text) !== editedLineKey(next[nextIndex])) {
        const box = previous[previousIndex].box;
        if (box) lines[nextIndex].box = box;
      }
    } else if (prevGap > 0 && nextGap > 0) {
      rewritten += nextGap;
    }
    if (endPrev < previous.length && endNext < next.length) {
      const box = previous[endPrev].box;
      if (box) lines[endNext].box = box;
      unchanged += 1;
    }
  }
  if (unchanged === 0 || rewritten > unchanged) {
    return alignmentResult(next.map((text) => ({ text })));
  }
  return alignmentResult(lines);
}

export function pdfSearchLinePlacement({
  imageX, imageY, width, height, sourceWidth, sourceHeight, index, lineCount, box,
}) {
  const xScale = width / sourceWidth;
  const yScale = height / sourceHeight;
  const spacing = Math.min(18, height / (lineCount + 1));
  const x = imageX + (box ? box.x0 * xScale : width * 0.05);
  const y = imageY + height - (box ? box.y1 * yScale : spacing * (index + 1));
  const boxWidth = box ? (box.x1 - box.x0) * xScale : width * 0.9;
  const boxHeight = box ? (box.y1 - box.y0) * yScale : spacing * 0.8;
  return { x, y, boxWidth, boxHeight, spacing };
}

export function searchLines(page) {
  const text = ocrText(page);
  if (!text) return [];
  const lines = Array.isArray(page.ocr?.lines) ? page.ocr.lines : [];
  const normalize = (value) => value.replace(/\s+/g, ' ').trim();
  if (lines.length && normalize(lines.map((line) => line.text ?? '').join(' ')) === normalize(text)) {
    return lines.map((line) => {
      const box = lineBox(line);
      return box ? { text: line.text, box } : { text: line.text };
    });
  }
  return text.split(/\r\n?|\n/).map((line) => ({ text: line }));
}
