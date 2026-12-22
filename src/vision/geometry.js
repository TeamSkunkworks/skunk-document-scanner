import { WHITE, MAX_PIXELS, clamp, luma, cross, distance, dimensions, fit, makeCanvas } from './decode.js';
import { polygonArea } from './detect.js';

const GUTTER_SIDE = 400;
const CROP_ERROR = '문서 영역이 올바르지 않습니다. 네 모서리를 왼쪽 위부터 시계 방향으로, 서로 겹치지 않게 맞춰 주세요.';

export function cropGeometry(source, corners) {
  const [sourceWidth, sourceHeight] = dimensions(source);
  if (!(sourceWidth > 0 && sourceHeight > 0)) throw new Error('이미지가 아직 준비되지 않았습니다.');
  if (!Array.isArray(corners) || corners.length !== 4) throw new Error(CROP_ERROR);
  for (const point of corners) {
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
      point.x >= 0 && point.y >= 0 && point.x <= 1 && point.y <= 1) continue;
    throw new Error(CROP_ERROR);
  }
  for (let i = 0; i < 4; i++) {
    if (cross(corners[i], corners[(i + 1) % 4], corners[(i + 2) % 4]) <= 1e-7) throw new Error(CROP_ERROR);
  }
  if (polygonArea(corners) < 0.0004) throw new Error(CROP_ERROR);
  const scaled = corners.map(({ x, y }) => ({ x: x * sourceWidth, y: y * sourceHeight }));
  const width = (distance(scaled[0], scaled[1]) + distance(scaled[2], scaled[3])) * 0.5;
  const height = (distance(scaled[0], scaled[3]) + distance(scaled[1], scaled[2])) * 0.5;
  if (Math.min(width, height) < 8 || scaled.some((point, i) => distance(point, scaled[(i + 1) % 4]) < 3)) throw new Error(CROP_ERROR);

  const xs = scaled.map((point) => point.x);
  const ys = scaled.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const roiX = clamp(Math.floor(minX) - 1, 0, sourceWidth - 1);
  const roiY = clamp(Math.floor(minY) - 1, 0, sourceHeight - 1);
  const roiRight = clamp(Math.ceil(maxX) + 1, roiX + 1, sourceWidth);
  const roiBottom = clamp(Math.ceil(maxY) + 1, roiY + 1, sourceHeight);
  const roiWidth = roiRight - roiX;
  const roiHeight = roiBottom - roiY;
  const fullFrame = roiX === 0 && roiY === 0 && roiWidth === sourceWidth && roiHeight === sourceHeight;
  const local = fullFrame
    ? corners
    : scaled.map(({ x, y }) => ({ x: (x - roiX) / roiWidth, y: (y - roiY) / roiHeight }));
  const [la, lb, lc, ld] = local;

  const dx1 = lb.x - lc.x;
  const dx2 = ld.x - lc.x;
  const dx3 = la.x - lb.x + lc.x - ld.x;
  const dy1 = lb.y - lc.y;
  const dy2 = ld.y - lc.y;
  const dy3 = la.y - lb.y + lc.y - ld.y;
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  if (!Number.isFinite(g) || !Number.isFinite(h) || Math.min(1 + g, 1 + h, 1 + g + h) < 1e-5) throw new Error(CROP_ERROR);
  return {
    width, height, sourceWidth, sourceHeight,
    roi: { x: roiX, y: roiY, width: roiWidth, height: roiHeight },
    matrix: [lb.x - la.x + g * lb.x, ld.x - la.x + h * ld.x, la.x,
      lb.y - la.y + g * lb.y, ld.y - la.y + h * ld.y, la.y, g, h],
  };
}

export function readSource(source, geometry, maxSide) {
  const { roi } = geometry;
  const [width, height] = fit(roi.width, roi.height, maxSide, MAX_PIXELS);
  const canvas = makeCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = WHITE;
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, roi.x, roi.y, roi.width, roi.height, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function putSample(source, output, index, x, y) {
  const { width, height, data } = source;
  x = clamp(x, 0, width - 1);
  y = clamp(y, 0, height - 1);
  const x0 = x | 0;
  const y0 = y | 0;
  const fx = x - x0;
  const fy = y - y0;
  const left = 1 - fx;
  const top = 1 - fy;
  const p = (y0 * width + x0) * 4;
  const right = x0 + 1 < width ? 4 : 0;
  const down = y0 + 1 < height ? width * 4 : 0;
  for (let channel = 0; channel < 3; channel++) {
    const i = p + channel;
    output[index + channel] = (data[i] * left + data[i + right] * fx) * top +
      (data[i + down] * left + data[i + down + right] * fx) * fy;
  }
  output[index + 3] = 255;
}

export function rotatedRaster(width, height, turns) {
  const output = new ImageData(turns % 2 ? height : width, turns % 2 ? width : height);
  if (turns === 1) return [output, (height - 1) * 4, height * 4, -4];
  if (turns === 2) return [output, (width * height - 1) * 4, -4, -width * 4];
  if (turns === 3) return [output, (width - 1) * height * 4, -height * 4, 4];
  return [output, 0, 4, width * 4];
}

export function quarterTurns(value) {
  return value === 1 || value === 2 || value === 3 ? value : 0;
}

export function rotateImageData(source, turns) {
  if (!turns) return source;
  const [output, start, dx, dy] = rotatedRaster(source.width, source.height, turns);
  const inputPixels = new Uint32Array(source.data.buffer, source.data.byteOffset, source.width * source.height);
  const outputPixels = new Uint32Array(output.data.buffer);
  const step = dx / 4;
  for (let y = 0; y < source.height; y++) {
    let from = y * source.width;
    let to = (start + y * dy) / 4;
    for (let x = 0; x < source.width; x++, to += step) outputPixels[to] = inputPixels[from++];
  }
  return output;
}

export function spreadAxis(geometry, spreadTurns) {
  return spreadTurns % 2 ? geometry.height : geometry.width;
}

export function rectify(source, matrix, width, height, turns = 0) {
  const [a, b, c, d, e, f, g, h] = matrix;
  const [output, start, dx, dy] = rotatedRaster(width, height, turns);
  const stepX = a / width;
  const stepY = d / width;
  const stepW = g / width;
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    let nx = b * v + c + stepX / 2;
    let ny = e * v + f + stepY / 2;
    let nw = h * v + 1 + stepW / 2;
    let index = start + y * dy;
    for (let x = 0; x < width; x++, index += dx, nx += stepX, ny += stepY, nw += stepW) {
      const inverse = 1 / nw;
      putSample(source, output.data, index, nx * inverse * source.width - 0.5, ny * inverse * source.height - 0.5);
    }
  }
  return output;
}

export function grayRegion(source, left, right, maxSide) {
  const [width, height] = fit(right - left, source.height, maxSide);
  const gray = new Uint8Array(width * height);
  const xScale = (right - left) / width;
  const yScale = source.height / height;
  const { data } = source;
  const at = index => luma(data[index * 4], data[index * 4 + 1], data[index * 4 + 2]);
  if (xScale === 1 && yScale === 1) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) gray[y * width + x] = at(y * source.width + left + x);
    }
  } else {
    for (let y = 0; y < height; y++) {
      const row0 = Math.floor((y + 0.25) * yScale) * source.width;
      const row1 = Math.floor((y + 0.75) * yScale) * source.width;
      for (let x = 0; x < width; x++) {
        const x0 = left + Math.floor((x + 0.25) * xScale);
        const x1 = left + Math.floor((x + 0.75) * xScale);
        gray[y * width + x] = (at(row0 + x0) + at(row0 + x1) + at(row1 + x0) + at(row1 + x1) + 2) >> 2;
      }
    }
  }
  return { gray, width, height };
}

export function inkAt(gray, width, height, x, y, gap) {
  const up = Math.max(0, y - gap) * width + x;
  const down = Math.min(height - 1, y + gap) * width + x;
  return Math.max(0, Math.max(gray[up], gray[down]) - gray[y * width + x] - 12);
}

function estimateGutter({ gray, width, height }) {
  if (width < 36 || height < 28) return 0.5;
  const bands = 6;
  const gap = clamp(Math.round(height * 0.012), 2, 6);
  const light = new Float32Array(bands * (width + 1));
  const ink = new Float32Array(light.length);
  for (let band = 0; band < bands; band++) {
    const y0 = Math.round(height * (0.08 + 0.84 * band / bands));
    const y1 = Math.round(height * (0.08 + 0.84 * (band + 1) / bands));
    const base = band * (width + 1);
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let text = 0;
      for (let y = y0; y < y1; y++) {
        sum += gray[y * width + x];
        text += inkAt(gray, width, height, x, y, gap);
      }
      light[base + x + 1] = light[base + x] + sum / (y1 - y0);
      ink[base + x + 1] = ink[base + x] + text / (y1 - y0);
    }
  }
  const narrow = Math.max(1, Math.round(width * 0.008));
  const shoulder = Math.max(3, Math.round(width * 0.044));
  const textNear = Math.max(2, Math.round(width * 0.022));
  const textFar = Math.max(textNear + 2, Math.round(width * 0.11));
  const mean = (array, base, a, b) => (array[base + b] - array[base + a]) / (b - a);
  let bestScore = 0;
  let best = 0.5;
  for (let x = Math.ceil(width * 0.34); x < width * 0.66; x++) {
    let ridgeScore = 0;
    let valleyScore = 0;
    let ridgeBands = 0;
    let valleyBands = 0;
    for (let band = 0; band < bands; band++) {
      const base = band * (width + 1);
      const center = mean(light, base, x - narrow, x + narrow + 1);
      const ridge = Math.min(mean(light, base, x - shoulder - narrow, x - shoulder + narrow + 1),
        mean(light, base, x + shoulder - narrow, x + shoulder + narrow + 1)) - center;
      if (ridge > 5) {
        ridgeBands++;
        ridgeScore += Math.min(48, ridge);
      }
      const textCenter = mean(ink, base, x - narrow, x + narrow + 1);
      const textSide = Math.min(mean(ink, base, x - textFar, x - textNear),
        mean(ink, base, x + textNear, x + textFar));
      if (textSide > 1.8 && textCenter < textSide * 0.56) {
        valleyBands++;
        valleyScore += Math.min(12, textSide - textCenter);
      }
    }
    const score = Math.max(ridgeBands >= 4 ? ridgeScore / bands : 0,
      valleyBands >= 4 ? valleyScore * 1.4 / bands : 0) - 24 * Math.abs((x + 0.5) / width - 0.5);
    if (score > bestScore) {
      bestScore = score;
      best = (x + 0.5) / width;
    }
  }
  return bestScore >= 4 ? best : 0.5;
}

export function spreadGutter(source, geometry, spreadTurns) {
  if (!spreadTurns) return sourceGutter(source, geometry);
  const input = readSource(source, geometry, GUTTER_SIDE * 2);
  const [width, height] = fit(geometry.width, geometry.height, GUTTER_SIDE);
  const upright = rectify(input, geometry.matrix, width, height);
  const rotated = rotateImageData(upright, spreadTurns);
  return estimateGutter(grayRegion(rotated, 0, rotated.width, GUTTER_SIDE));
}

function sourceGutter(source, geometry) {
  const input = readSource(source, geometry, GUTTER_SIDE * 2);
  const [width, height] = fit(geometry.width, geometry.height, GUTTER_SIDE);
  return estimateGutter(grayRegion(rectify(input, geometry.matrix, width, height), 0, width, GUTTER_SIDE));
}

export function detectGutter(source, corners) {
  return sourceGutter(source, cropGeometry(source, corners));
}

export function detectSpreadGutter(source, corners, spreadTurns = 0) {
  return spreadGutter(source, cropGeometry(source, corners), quarterTurns(spreadTurns));
}

export function invertMatrix(matrix) {
  const [a, b, c, d, e, f, g, h] = matrix;
  return [
    e - f * h, c * h - b, b * f - c * e,
    f * g - d, a - c * g, c * d - a * f,
    d * h - e * g, b * g - a * h, a * e - b * d,
  ];
}
