import { clamp, luma, cross, distance, dimensions, fit, makeCanvas, drawSource } from './decode.js';

export const ANALYSIS_SIDE = 224;

export function fullCorners() {
  return [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
}

let analysisCanvas;
const liveGray = new Uint8Array(ANALYSIS_SIDE ** 2);
const liveSeen = new Uint8Array(liveGray.length);
let liveBookMask;
const liveQueue = new Uint16Array(liveGray.length);
const liveHistogram = new Uint32Array(256);
const rowMin = new Int16Array(ANALYSIS_SIDE);
const rowMax = new Int16Array(ANALYSIS_SIDE);

export function percentile(histogram, size, fraction) {
  let remaining = Math.ceil(size * fraction);
  for (let i = 0; i < histogram.length; i++) {
    remaining -= histogram[i];
    if (remaining <= 0) return i;
  }
  return histogram.length - 1;
}

function otsu(histogram, size) {
  let total = 0;
  for (let i = 0; i < 256; i++) total += histogram[i] * i;
  let count = 0;
  let sum = 0;
  let best = -1;
  let threshold = 0;
  for (let i = 0; i < 255; i++) {
    count += histogram[i];
    sum += histogram[i] * i;
    if (!count || count === size) continue;
    const difference = sum * size - total * count;
    const variance = difference * difference / (count * (size - count));
    if (variance > best) {
      best = variance;
      threshold = i;
    }
  }
  return threshold;
}

export function polygonArea(points) {
  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    twiceArea += a.x * b.y - a.y * b.x;
  }
  return twiceArea / 2;
}

function hullOfComponent(count, width, height) {
  rowMin.fill(width, 0, height);
  rowMax.fill(-1, 0, height);
  for (let i = 0; i < count; i++) {
    const index = liveQueue[i];
    const y = (index / width) | 0;
    const x = index - y * width;
    if (x < rowMin[y]) rowMin[y] = x;
    if (x > rowMax[y]) rowMax[y] = x;
  }
  const points = [];
  for (let y = 0; y < height; y++) {
    if (rowMax[y] < 0) continue;
    points.push({ x: rowMin[y] + 0.5, y: y + 0.5 });
    if (rowMax[y] > rowMin[y]) points.push({ x: rowMax[y] + 0.5, y: y + 0.5 });
  }
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (start, end, step) => {
    const result = [];
    for (let i = start; i !== end; i += step) {
      const point = points[i];
      while (result.length > 1 && cross(result.at(-2), result.at(-1), point) <= 0) result.pop();
      result.push(point);
    }
    result.pop();
    return result;
  };
  return half(0, points.length, 1).concat(half(points.length - 1, -1, -1));
}

function componentQuad(count, width, height, bright, book) {
  const corners = hullOfComponent(count, width, height);
  const hullArea = polygonArea(corners);
  while (corners.length > 4) {
    let smallest = Infinity;
    let remove = 0;
    for (let i = 0; i < corners.length; i++) {
      const area = cross(corners[(i + corners.length - 1) % corners.length], corners[i], corners[(i + 1) % corners.length]);
      if (area < smallest) {
        smallest = area;
        remove = i;
      }
    }
    corners.splice(remove, 1);
  }
  const area = polygonArea(corners);
  if (corners.length !== 4 || area < width * height * 0.13 || area < hullArea * 0.87 || count < area * 0.52) return null;
  const grayAt = (x, y) => liveGray[clamp(y | 0, 0, height - 1) * width + clamp(x | 0, 0, width - 1)];
  let votes = 0;
  let signal = 0;
  for (let edge = 0; edge < 4; edge++) {
    const a = corners[edge];
    const b = corners[(edge + 1) % 4];
    const c = corners[(edge + 2) % 4];
    const length = distance(a, b);
    if (a.x < 2 || a.y < 2 || a.x > width - 2 || a.y > height - 2 || length < Math.min(width, height) * 0.18) return null;
    if (cross(a, b, c) < 0.23 * length * distance(b, c)) return null;
    const nx = (a.y - b.y) / length;
    const ny = (b.x - a.x) / length;
    let edgeVotes = 0;
    for (let i = 1; i <= 15; i++) {
      const t = 0.065 + 0.87 * i / 16;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      const inner = grayAt(x + nx * 2, y + ny * 2) + grayAt(x + nx * 4, y + ny * 4);
      const outer = grayAt(x - nx * 2, y - ny * 2) + grayAt(x - nx * 4, y - ny * 4);
      const contrast = (inner - outer) * (bright ? 0.5 : -0.5);
      if (contrast >= 12) edgeVotes++;
      signal += clamp(contrast, 0, 72);
    }
    if (edgeVotes < 9) return null;
    votes += edgeVotes;
  }
  if (votes < 42) return null;
  let tl = 0;
  for (let i = 1; i < 4; i++) {
    if (corners[i].x + corners[i].y < corners[tl].x + corners[tl].y) tl = i;
  }
  if (book) {
    const a = corners[tl], b = corners[(tl + 1) % 4], c = corners[(tl + 2) % 4], d = corners[(tl + 3) % 4];
    if (distance(a, b) + distance(c, d) < 0.95 * (distance(a, d) + distance(b, c))) return null;
  }
  return {
    score: votes / 60 + signal / (60 * 72) + 0.35 * area / (width * height),
    corners: Array.from({ length: 4 }, (_, i) => {
      const { x, y } = corners[(tl + i) % 4];
      return { x: x / width, y: y / height };
    }),
  };
}

function joinBookGutter(width, height, threshold) {
  const mask = liveBookMask ??= new Uint8Array(liveGray.length);
  const gap = Math.round(width * 0.11);
  const innerLeft = Math.round(width * 0.22);
  const innerRight = width - innerLeft;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let previous = -1;
    for (let x = 0; x < width; x++) {
      const above = liveGray[row + x] > threshold;
      mask[row + x] = above ? 1 : 0;
      if (!above) continue;
      if (previous >= innerLeft && x <= innerRight && x - previous > 1 && x - previous <= gap + 1) {
        mask.fill(1, row + previous + 1, row + x);
      }
      previous = x;
    }
  }
  return mask;
}

function scanComponents(width, height, threshold, bright, book) {
  const size = width * height;
  liveSeen.fill(0, 0, size);
  const mask = book && bright ? joinBookGutter(width, height, threshold) : null;
  const qualifies = mask ? index => mask[index] === 1
    : bright ? index => liveGray[index] > threshold : index => liveGray[index] <= threshold;
  let best = null;
  let tail;
  const visit = index => {
    if (!liveSeen[index] && qualifies(index)) {
      liveSeen[index] = 1;
      liveQueue[tail++] = index;
    }
  };
  for (let index = 0; index < size; index++) {
    if (liveSeen[index] || !qualifies(index)) continue;
    tail = 0;
    visit(index);
    for (let head = 0; head < tail; head++) {
      const at = liveQueue[head];
      const x = at % width;
      if (x) visit(at - 1);
      if (x + 1 < width) visit(at + 1);
      if (at >= width) visit(at - width);
      if (at + width < size) visit(at + width);
    }
    if (tail < size * 0.095 || tail > size * 0.93) continue;
    const candidate = componentQuad(tail, width, height, bright, book);
    if (candidate && (!best || candidate.score > best.score)) best = candidate;
  }
  return best;
}

const FINGERPRINT_COLS = 32;
const FINGERPRINT_ROWS = 24;

function fingerprint(width, height, corners) {
  const cells = new Uint8Array(FINGERPRINT_COLS * FINGERPRINT_ROWS);
  const [tl, tr, br, bl] = corners;
  const maxX = width - 1;
  const maxY = height - 1;
  for (let row = 0; row < FINGERPRINT_ROWS; row++) {
    const v0 = 0.03 + 0.94 * row / FINGERPRINT_ROWS;
    const v1 = 0.03 + 0.94 * (row + 1) / FINGERPRINT_ROWS;
    for (let col = 0; col < FINGERPRINT_COLS; col++) {
      const u0 = 0.03 + 0.94 * col / FINGERPRINT_COLS;
      const u1 = 0.03 + 0.94 * (col + 1) / FINGERPRINT_COLS;
      let sum = 0;
      for (let sy = 0; sy < 3; sy++) {
        const v = v0 + (v1 - v0) * (sy + 0.5) / 3;
        const leftX = tl.x + (bl.x - tl.x) * v;
        const leftY = tl.y + (bl.y - tl.y) * v;
        const rightX = tr.x + (br.x - tr.x) * v;
        const rightY = tr.y + (br.y - tr.y) * v;
        for (let sx = 0; sx < 3; sx++) {
          const u = u0 + (u1 - u0) * (sx + 0.5) / 3;
          const fx = clamp((leftX + (rightX - leftX) * u) * maxX, 0, maxX);
          const fy = clamp((leftY + (rightY - leftY) * u) * maxY, 0, maxY);
          const x0 = Math.floor(fx);
          const y0 = Math.floor(fy);
          const x1 = Math.min(maxX, x0 + 1);
          const y1 = Math.min(maxY, y0 + 1);
          const tx = fx - x0;
          const ty = fy - y0;
          const top = liveGray[y0 * width + x0] * (1 - tx) + liveGray[y0 * width + x1] * tx;
          const bottom = liveGray[y1 * width + x0] * (1 - tx) + liveGray[y1 * width + x1] * tx;
          sum += top * (1 - ty) + bottom * ty;
        }
      }
      cells[row * FINGERPRINT_COLS + col] = Math.round(sum / 9);
    }
  }
  return cells;
}

function normalizeFingerprint(cells) {
  const n = cells.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += cells[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = cells[i] - mean;
    sq += d * d;
  }
  const scale = Math.max(12, Math.sqrt(sq / n));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (cells[i] - mean) / scale;
  return out;
}

function sampleGrid(grid, cols, rows, x, y) {
  const cx = clamp(x, 0, cols - 1);
  const cy = clamp(y, 0, rows - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(cols - 1, x0 + 1);
  const y1 = Math.min(rows - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const top = grid[y0 * cols + x0] * (1 - fx) + grid[y0 * cols + x1] * fx;
  const bottom = grid[y1 * cols + x0] * (1 - fx) + grid[y1 * cols + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

export function sceneDifference(a, b) {
  let drift = 0;
  for (let i = 0; i < 4; i++) {
    drift = Math.max(drift, Math.hypot(a.corners[i].x - b.corners[i].x, a.corners[i].y - b.corners[i].y));
  }
  const n = a.fingerprint.length;
  let light = 0;
  for (let i = 0; i < n; i++) light += Math.abs(a.fingerprint[i] - b.fingerprint[i]);
  light /= n;

  const na = normalizeFingerprint(a.fingerprint);
  const nb = normalizeFingerprint(b.fingerprint);
  const cols = FINGERPRINT_COLS;
  const rows = FINGERPRINT_ROWS;
  const halfCols = cols >> 1;
  const halfRows = rows >> 1;
  const shifts = [-0.6, -0.3, 0, 0.3, 0.6];
  let totalDetail = 0;
  let peak1 = 0;
  let peak2 = 0;

  for (let qy = 0; qy < 2; qy++) {
    const r0 = qy * halfRows;
    const r1 = (qy + 1) * halfRows;
    for (let qx = 0; qx < 2; qx++) {
      const c0 = qx * halfCols;
      const c1 = (qx + 1) * halfCols;
      let bestDx = 0;
      let bestDy = 0;
      let bestSum = Infinity;
      for (const dy of shifts) {
        for (const dx of shifts) {
          let sum = 0;
          for (let r = r0; r < r1; r++) {
            for (let c = c0; c < c1; c++) {
              sum += Math.abs(na[r * cols + c] - sampleGrid(nb, cols, rows, c + dx, r + dy));
            }
          }
          if (sum < bestSum) {
            bestSum = sum;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }
      totalDetail += bestSum;
      for (let r = r0; r < r1; r++) {
        for (let c = c0; c < c1; c++) {
          const diff = Math.abs(na[r * cols + c] - sampleGrid(nb, cols, rows, c + bestDx, r + bestDy));
          if (diff > peak1) {
            peak2 = peak1;
            peak1 = diff;
          } else if (diff > peak2) {
            peak2 = diff;
          }
        }
      }
    }
  }
  return { drift, light, detail: totalDetail / n, peak: (peak1 + peak2) / 2 };
}

export function detectDocument(source, mode = 'document') {
  const book = mode === 'book';
  const [sourceWidth, sourceHeight] = dimensions(source);
  if (!(sourceWidth > 0 && sourceHeight > 0) || ('videoWidth' in source && source.readyState < 2)) return null;
  const [width, height] = fit(sourceWidth, sourceHeight, ANALYSIS_SIDE);
  if (Math.min(width, height) < 32) return null;
  if (!analysisCanvas) analysisCanvas = makeCanvas(width, height);
  if (analysisCanvas.width !== width) analysisCanvas.width = width;
  if (analysisCanvas.height !== height) analysisCanvas.height = height;
  const pixels = drawSource(source, analysisCanvas, true).getImageData(0, 0, width, height).data;
  const size = width * height;
  liveHistogram.fill(0);
  for (let i = 0, p = 0; i < size; i++, p += 4) {
    const value = luma(pixels[p], pixels[p + 1], pixels[p + 2]);
    liveGray[i] = value;
    liveHistogram[value]++;
  }
  const low = percentile(liveHistogram, size, 0.06);
  const high = percentile(liveHistogram, size, 0.94);
  if (high - low < 23) return null;
  const otsuThreshold = otsu(liveHistogram, size);
  const thresholds = [otsuThreshold];
  for (const fraction of [0.35, 0.65]) {
    const threshold = Math.round(low + (high - low) * fraction);
    if (thresholds.every(previous => Math.abs(previous - threshold) >= 9)) thresholds.push(threshold);
  }
  let best = null;
  for (const threshold of thresholds) {
    for (const bright of [true, false]) {
      const candidate = scanComponents(width, height, threshold, bright, book);
      if (candidate && (!best || candidate.score > best.score)) best = candidate;
    }
    if (best?.score >= 2.04) break;
  }
  return best ? { corners: best.corners, fingerprint: fingerprint(width, height, best.corners) } : null;
}
