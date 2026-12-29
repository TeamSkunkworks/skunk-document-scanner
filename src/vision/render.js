import { MAX_SOURCE_SIDE, MAX_PAGE_SIDE, MAX_PIXELS, clamp, luma, fit, makeCanvas } from './decode.js';
import { ANALYSIS_SIDE, percentile } from './detect.js';
import {
  GUTTER_SIDE,
  cropGeometry,
  readSource,
  putSample,
  rotatedRaster,
  quarterTurns,
  spreadAxis,
  rectify,
  grayRegion,
  inkAt,
  gutterFromSpread,
  spreadGutter,
  invertMatrix,
} from './geometry.js';

function textProfiles({ gray, width, height }) {
  const count = clamp(Math.round(width / 19), 8, 16);
  const step = 0.86 * (width - 1) / (count - 1);
  const radius = Math.max(2, Math.floor(step * 0.42));
  const gap = clamp(Math.round(height * 0.012), 2, 7);
  const profiles = [];
  for (let i = 0; i < count; i++) {
    const center = 0.07 * (width - 1) + i * step;
    const start = Math.max(1, Math.round(center - radius));
    const end = Math.min(width - 1, Math.round(center + radius));
    const density = new Float32Array(height);
    for (let y = 1; y < height - 1; y++) {
      let sum = 0;
      for (let x = start; x < end; x++) sum += inkAt(gray, width, height, x, y, gap);
      density[y] = sum / (end - start);
    }
    const values = new Float32Array(height);
    for (let y = 1; y < height - 1; y++) values[y] = (density[y - 1] + 2 * density[y] + density[y + 1]) * 0.25;
    profiles.push({ x: 2 * center / (width - 1) - 1, values });
  }
  return profiles;
}

function profileShift(a, b, start, end, limit) {
  const length = end - start;
  let sumA = 0;
  let sqA = 0;
  for (let y = start; y < end; y++) {
    sumA += a[y];
    sqA += a[y] * a[y];
  }
  const normA = sqA - sumA * sumA / length;
  if (normA < 3 * length) return null;
  const scores = new Float32Array(2 * limit + 1);
  let best = -Infinity;
  let index = 0;
  for (let shift = -limit; shift <= limit; shift++) {
    let sumB = 0;
    let sqB = 0;
    let dot = 0;
    for (let y = start; y < end; y++) {
      const value = b[y + shift];
      sumB += value;
      sqB += value * value;
      dot += a[y] * value;
    }
    const normB = sqB - sumB * sumB / length;
    const score = normB < 3 * length ? -1 : (dot - sumA * sumB / length) / Math.sqrt(normA * normB) - 0.014 * Math.abs(shift);
    scores[shift + limit] = score;
    if (score > best) {
      best = score;
      index = shift + limit;
    }
  }
  if (best < 0.48 || index === 0 || index === scores.length - 1) return null;
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - index) >= 3 && scores[i] > best - 0.048) return null;
  }
  const curvature = scores[index - 1] + scores[index + 1] - 2 * best;
  const fraction = curvature < -0.001 ? clamp((scores[index - 1] - scores[index + 1]) / (2 * curvature), -0.5, 0.5) : 0;
  return { shift: index - limit + fraction, weight: best * best };
}

function fitSlopes(edges) {
  let aa = 0.00015;
  let ab = 0;
  let bb = 0.00035;
  let ra = 0;
  let rb = 0;
  for (const { x0, x1, shift, weight } of edges) {
    const a = x1 - x0;
    const b = x1 * x1 - x0 * x0;
    aa += weight * a * a;
    ab += weight * a * b;
    bb += weight * b * b;
    ra += weight * a * shift;
    rb += weight * b * shift;
  }
  const det = aa * bb - ab * ab;
  return [(ra * bb - rb * ab) / det, (rb * aa - ra * ab) / det];
}

function baselineModel(profiles, height, lower, upper) {
  const limit = clamp(Math.round(height * 0.028), 3, 12);
  const start = Math.max(limit + 1, Math.round(height * lower));
  const end = Math.min(height - limit - 1, Math.round(height * upper));
  if (end - start < 25) return null;
  let edges = [];
  for (let i = 1; i < profiles.length; i++) {
    const a = profiles[i - 1];
    const b = profiles[i];
    const match = profileShift(a.values, b.values, start, end, limit);
    if (match) edges.push({ x0: a.x, x1: b.x, ...match });
  }
  const enough = () => edges.length >= Math.max(4, Math.ceil((profiles.length - 1) * 0.5)) && edges.at(-1).x1 - edges[0].x0 >= 0.92;
  if (!enough()) return null;
  const error = (edge, [a, b]) => Math.abs(edge.shift - (edge.x1 - edge.x0) * (a + b * (edge.x1 + edge.x0)));
  let coefficients = fitSlopes(edges);
  edges = edges.filter(edge => error(edge, coefficients) < Math.max(1.25, height * 0.004));
  if (!enough()) return null;
  coefficients = fitSlopes(edges);
  if (edges.reduce((sum, edge) => sum + error(edge, coefficients), 0) / edges.length > Math.max(0.78, height * 0.0025)) return null;
  const [tilt, bow] = coefficients;
  const min = edges[0].x0;
  const max = edges.at(-1).x1;
  return {
    evidence: Math.abs(bow) * ((max - min) / 2) ** 2,
    offset(x) {
      x = clamp(x, min, max);
      return clamp(x * (tilt + bow * x), -height * 0.072, height * 0.072) / height;
    },
  };
}

function pageCurvature(spread, left, right) {
  const region = grayRegion(spread, left, right, 520);
  if (region.width < 67 || region.height < 74) return null;
  const profiles = textProfiles(region);
  const top = baselineModel(profiles, region.height, 0.10, 0.48);
  const bottom = baselineModel(profiles, region.height, 0.52, 0.90);
  if (top && bottom && Math.max(top.evidence, bottom.evidence) >= 0.85) return [top, bottom];
  const whole = baselineModel(profiles, region.height, 0.09, 0.91);
  return whole?.evidence >= 0.85 ? [whole, whole] : null;
}

function bookPage(spread, left, right, maxSide, turns, curve) {
  const [width, height] = fit(right - left, spread.height, maxSide);
  const [output, start, dx, dy] = rotatedRaster(width, height, turns);
  if (!curve && width === right - left && height === spread.height) {
    const inputPixels = new Uint32Array(spread.data.buffer);
    const outputPixels = new Uint32Array(output.data.buffer);
    const step = dx / 4;
    for (let y = 0; y < height; y++) {
      let from = y * spread.width + left;
      let to = (start + y * dy) / 4;
      for (let x = 0; x < width; x++, to += step) outputPixels[to] = inputPixels[from++];
    }
    return output;
  }
  const xScale = (right - left) / width;
  const yScale = spread.height / height;
  const sx = new Float32Array(width);
  const top = curve ? new Float32Array(width) : null;
  const difference = curve ? new Float32Array(width) : null;
  for (let x = 0; x < width; x++) {
    sx[x] = clamp(left + (x + 0.5) * xScale - 0.5, left, right - 1);
    if (!curve) continue;
    const t = 2 * (x + 0.5) / width - 1;
    top[x] = curve[0].offset(t) * spread.height;
    difference[x] = curve[1].offset(t) * spread.height - top[x];
  }
  for (let y = 0; y < height; y++) {
    const sy = (y + 0.5) * yScale - 0.5;
    const v = (y + 0.5) / height;
    const band = clamp((v - 0.29) / 0.42, 0, 1);
    const taper = clamp(Math.min(v, 1 - v) / 0.12, 0, 1);
    let index = start + y * dy;
    for (let x = 0; x < width; x++, index += dx) {
      const shift = curve ? (top[x] + difference[x] * band) * taper : 0;
      putSample(spread, output.data, index, sx[x], sy + shift);
    }
  }
  return output;
}

function paperGrid({ width, height, data }) {
  const columns = clamp(Math.round(width / 44), 1, 30);
  const rows = clamp(Math.round(height / 44), 1, 30);
  const histogram = new Uint32Array(256);
  const raw = new Float32Array(columns * rows);
  const grid = new Float32Array(raw.length);
  const dx = width / columns;
  const dy = height / rows;
  const step = Math.max(1, Math.floor(Math.min(dx, dy) / 18));
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      histogram.fill(0);
      let count = 0;
      for (let y = Math.floor(row * dy); y < Math.floor((row + 1) * dy); y += step) {
        let p = (y * width + Math.floor(col * dx)) * 4;
        const end = (y * width + Math.floor((col + 1) * dx)) * 4;
        for (; p < end; p += step * 4) {
          histogram[luma(data[p], data[p + 1], data[p + 2])]++;
          count++;
        }
      }
      raw[row * columns + col] = percentile(histogram, count, 0.84);
    }
  }
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const i = y * columns + x;
      grid[i] = 0.5 * raw[i] + 0.125 * (raw[i - (x > 0 ? 1 : 0)] + raw[i + (x < columns - 1 ? 1 : 0)] +
        raw[i - (y > 0 ? columns : 0)] + raw[i + (y < rows - 1 ? columns : 0)]);
    }
  }
  return { grid, columns, rows };
}

function buildToneLut(brightness, contrast) {
  const lut = new Uint8ClampedArray(256);
  const offset = brightness * 1.28;
  const factor = 2 ** (contrast / 50);
  for (let i = 0; i < 256; i++) {
    lut[i] = Math.round((i - 128) * factor + 128 + offset);
  }
  return lut;
}

function applyToneLut(data, lut, grayscale = false) {
  if (grayscale) {
    for (let p = 0; p < data.length; p += 4) {
      const value = lut[data[p]];
      data[p] = data[p + 1] = data[p + 2] = value;
    }
    return;
  }
  for (let p = 0; p < data.length; p += 4) {
    data[p] = lut[data[p]];
    data[p + 1] = lut[data[p + 1]];
    data[p + 2] = lut[data[p + 2]];
  }
}

export function applyFilter(raster, filter, tone) {
  const { width, height, data } = raster;
  const brightness = Number.isFinite(tone?.brightness) ? clamp(tone.brightness, -100, 100) : 0;
  const contrast = Number.isFinite(tone?.contrast) ? clamp(tone.contrast, -100, 100) : 0;
  const hasTone = brightness !== 0 || contrast !== 0;
  if (filter === 'gray') {
    for (let p = 0; p < data.length; p += 4) data[p] = data[p + 1] = data[p + 2] = luma(data[p], data[p + 1], data[p + 2]);
    if (hasTone) applyToneLut(data, buildToneLut(brightness, contrast), true);
    return;
  }
  if (filter !== 'auto' && filter !== 'bw') {
    if (hasTone) applyToneLut(data, buildToneLut(brightness, contrast));
    return;
  }
  const { grid, columns, rows } = paperGrid(raster);
  const from = new Uint8Array(width);
  const blend = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const column = clamp((x + 0.5) * columns / width - 0.5, 0, columns - 1);
    from[x] = Math.min(Math.max(0, columns - 2), Math.floor(column));
    blend[x] = column - from[x];
  }
  const bwLumaOffset = brightness * 0.5;
  const bwMarginScale = 2 ** (-contrast / 100);
  const row = new Float32Array(columns + 1);
  for (let y = 0; y < height; y++) {
    const r = clamp((y + 0.5) * rows / height - 0.5, 0, rows - 1);
    const lower = Math.floor(r);
    const upper = Math.min(rows - 1, lower + 1);
    const fraction = r - lower;
    for (let i = 0; i < columns; i++) {
      const p = lower * columns + i;
      row[i] = grid[p] + (grid[upper * columns + i] - grid[p]) * fraction;
    }
    row[columns] = row[columns - 1];
    for (let x = 0, p = y * width * 4; x < width; x++, p += 4) {
      const col = from[x];
      const paper = row[col] + (row[col + 1] - row[col]) * blend[x];
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      if (filter === 'bw') {
        if (hasTone) {
          const adjustedLuma = clamp(luma(r, g, b) + bwLumaOffset, 0, 255);
          const threshold = clamp(paper - clamp(paper * 0.19, 16, 43) * bwMarginScale, 8, 252);
          data[p] = data[p + 1] = data[p + 2] = adjustedLuma < threshold ? 0 : 255;
        } else {
          const threshold = Math.max(8, paper - clamp(paper * 0.19, 16, 43));
          data[p] = data[p + 1] = data[p + 2] = luma(r, g, b) < threshold ? 0 : 255;
        }
      } else if (paper < 242) {
        const maximum = Math.max(r, g, b);
        const saturation = (maximum - Math.min(r, g, b)) / Math.max(1, maximum);
        const gain = 1 + (242 / Math.max(155, paper) - 1) * (1 - 0.6 * saturation);
        const pivot = 242 / gain;
        const multiplier = maximum <= pivot ? gain : (242 + (maximum - pivot) * 13 / (255 - pivot)) / maximum;
        data[p] = r * multiplier;
        data[p + 1] = g * multiplier;
        data[p + 2] = b * multiplier;
      }
    }
  }
  if (hasTone && filter === 'auto') {
    applyToneLut(data, buildToneLut(brightness, contrast));
  }
}

function curveShift(curve, u, v) {
  if (!curve) return 0;
  const t = 2 * u - 1;
  const top = curve[0].offset(t);
  const bottom = curve[1].offset(t);
  const band = clamp((v - 0.29) / 0.42, 0, 1);
  const taper = clamp(Math.min(v, 1 - v) / 0.12, 0, 1);
  return (top + (bottom - top) * band) * taper;
}

function unrotatePoint(u, v, turns) {
  if (turns === 1) return [v, 1 - u];
  if (turns === 2) return [1 - u, 1 - v];
  if (turns === 3) return [1 - v, u];
  return [u, v];
}

function rotatePoint(u, v, turns) {
  if (turns === 1) return [1 - v, u];
  if (turns === 2) return [1 - u, 1 - v];
  if (turns === 3) return [v, 1 - u];
  return [u, v];
}

function outputPointToSource(geometry, split, side, curve, turns, spreadTurns, uOut, vOut) {
  let [u, v] = unrotatePoint(uOut, vOut, turns);
  if (curve) v += curveShift(curve, u, v);
  if (split != null) u = side === 0 ? u * split : split + u * (1 - split);
  [u, v] = unrotatePoint(u, v, spreadTurns);
  const [a, b, c, d, e, f, g, h] = geometry.matrix;
  const w = g * u + h * v + 1;
  const rx = (a * u + b * v + c) / w;
  const ry = (d * u + e * v + f) / w;
  return {
    sx: (geometry.roi.x + rx * geometry.roi.width) / geometry.sourceWidth,
    sy: (geometry.roi.y + ry * geometry.roi.height) / geometry.sourceHeight,
  };
}

function sourceToSpread(geometry, inverse, spreadTurns, sx, sy) {
  const rx = (sx * geometry.sourceWidth - geometry.roi.x) / geometry.roi.width;
  const ry = (sy * geometry.sourceHeight - geometry.roi.y) / geometry.roi.height;
  const [ia, ib, ic, id, ie, if_, ig, ih, ii] = inverse;
  const w = ig * rx + ih * ry + ii;
  if (Math.abs(w) < 1e-12) return null;
  const u = (ia * rx + ib * ry + ic) / w;
  const v = (id * rx + ie * ry + if_) / w;
  return rotatePoint(u, v, spreadTurns);
}

function sourcePointToOutput(geometry, inverse, split, side, curve, turns, spreadTurns, sx, sy) {
  const oriented = sourceToSpread(geometry, inverse, spreadTurns, sx, sy);
  if (!oriented) return null;
  let [u, v] = oriented;
  if (split != null) u = side === 0 ? u / split : (u - split) / (1 - split);
  if (curve) {
    let shifted = v;
    for (let i = 0; i < 8; i++) shifted = v - curveShift(curve, u, shifted);
    v = shifted;
  }
  const [x, y] = rotatePoint(u, v, turns);
  return { x, y };
}

function outputToSourceScale(geometry, split, side, curve, turns, spreadTurns, outWidth, outHeight, uOut, vOut) {
  const eps = 0.001;
  const p0 = outputPointToSource(geometry, split, side, curve, turns, spreadTurns, uOut, vOut);
  const px = outputPointToSource(geometry, split, side, curve, turns, spreadTurns, uOut + eps, vOut);
  const py = outputPointToSource(geometry, split, side, curve, turns, spreadTurns, uOut, vOut + eps);
  const sx = Math.hypot((px.sx - p0.sx) * geometry.sourceWidth, (px.sy - p0.sy) * geometry.sourceHeight) / (eps * outWidth);
  const sy = Math.hypot((py.sx - p0.sx) * geometry.sourceWidth, (py.sy - p0.sy) * geometry.sourceHeight) / (eps * outHeight);
  return Math.sqrt(Math.max(1e-12, sx * sy));
}

function resolveSpot(geometry, inverse, split, side, curve, turns, spreadTurns, outWidth, outHeight, spot) {
  if (!Number.isFinite(spot?.sx) || !Number.isFinite(spot?.sy) || !Number.isFinite(spot?.sr)) return spot;
  if (spot.sr <= 0) return null;
  if (split != null) {
    const oriented = sourceToSpread(geometry, inverse, spreadTurns, spot.sx, spot.sy);
    if (!oriented || !Number.isFinite(oriented[0])) return null;
    if ((oriented[0] < split ? 0 : 1) !== side) return null;
  }
  const pos = sourcePointToOutput(geometry, inverse, split, side, curve, turns, spreadTurns, spot.sx, spot.sy);
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
  if (pos.x < -1.5 || pos.x > 2.5 || pos.y < -1.5 || pos.y > 2.5) return null;
  const scale = outputToSourceScale(geometry, split, side, curve, turns, spreadTurns, outWidth, outHeight, pos.x, pos.y);
  const radius = (spot.sr * Math.min(geometry.sourceWidth, geometry.sourceHeight)) / (scale * Math.min(outWidth, outHeight));
  if (!Number.isFinite(radius) || radius <= 0) return null;
  return { x: pos.x, y: pos.y, radius };
}

export function createRenderCache() {
  return { source: null, spread: null, curves: new Map() };
}

function resolveRenderCache(option) {
  if (!option || typeof option !== 'object') return undefined;
  return option.curves instanceof Map ? option : option.cache;
}

function spreadWarpSize(geometry, pageLimit, spreadTurns) {
  const swapAxes = spreadTurns % 2 !== 0;
  const spreadWidth = swapAxes ? geometry.height : geometry.width;
  const spreadHeight = swapAxes ? geometry.width : geometry.height;
  const scale = Math.min(1, pageLimit / spreadHeight, Math.min(MAX_SOURCE_SIDE, 2 * pageLimit) / spreadWidth,
    Math.sqrt(MAX_PIXELS / (spreadWidth * spreadHeight)));
  const width = Math.max(2, Math.round(spreadWidth * scale));
  const height = Math.max(1, Math.round(spreadHeight * scale));
  return swapAxes ? [height, width] : [width, height];
}

function spreadForRender(cache, source, geometry, sourceLimit, width, height, spreadTurns) {
  const key = JSON.stringify([geometry.matrix, geometry.roi, geometry.width, geometry.height, geometry.sourceWidth, geometry.sourceHeight, sourceLimit, width, height, spreadTurns]);
  if (cache) {
    cache.curves ??= new Map();
    if (cache.source !== source) {
      cache.source = source;
      cache.spread = null;
      cache.curves.clear();
    }
    if (cache.spread?.key === key) return { key, image: cache.spread.image };
  }
  const input = readSource(source, geometry, sourceLimit);
  const image = rectify(input, geometry.matrix, width, height, spreadTurns);
  if (cache) cache.spread = { key, image };
  return { key, image };
}

function curvatureForRender(cache, spreadKey, spread, left, right) {
  if (!cache) return pageCurvature(spread, left, right);
  const key = `${spreadKey}|${left}|${right}`;
  if (cache.curves.has(key)) return cache.curves.get(key);
  const curve = pageCurvature(spread, left, right);
  cache.curves.set(key, curve);
  if (cache.curves.size > 24) {
    for (const oldest of cache.curves.keys()) {
      cache.curves.delete(oldest);
      break;
    }
  }
  return curve;
}

export function erasureToSource(source, settings, side, spot, option) {
  const geometry = cropGeometry(source, settings.corners);
  const turns = settings.turns ?? 0;
  const book = settings.mode === 'book';
  const spreadTurns = book ? quarterTurns(settings.spreadTurns) : 0;
  let split = null;
  let curve = null;
  let preW;
  let preH;
  if (!book) {
    [preW, preH] = fit(geometry.width, geometry.height, MAX_PAGE_SIDE, MAX_PIXELS);
  } else {
    const pageLimit = 650;
    const sourceLimit = Math.min(MAX_SOURCE_SIDE, Math.max(ANALYSIS_SIDE, pageLimit * 2));
    const [width, height] = spreadWarpSize(geometry, pageLimit, spreadTurns);
    const orientedWidth = spreadTurns % 2 ? height : width;
    const orientedHeight = spreadTurns % 2 ? width : height;
    const rawSplit = settings.split ?? spreadGutter(source, geometry, spreadTurns);
    const seam = Math.round(rawSplit * orientedWidth);
    if (!Number.isFinite(rawSplit) || rawSplit <= 0 || rawSplit >= 1 || seam < 1 || seam >= orientedWidth ||
      Math.min(rawSplit, 1 - rawSplit) * spreadAxis(geometry, spreadTurns) < 8) {
      throw new Error('책의 양쪽 페이지가 보이도록 가운데 접힌 위치를 조정해 주세요.');
    }
    const left = side === 0 ? 0 : seam;
    const right = side === 0 ? seam : orientedWidth;
    if (settings.straighten) {
      const renderCache = resolveRenderCache(option);
      const spread = spreadForRender(renderCache, source, geometry, sourceLimit, width, height, spreadTurns);
      curve = curvatureForRender(renderCache, spread.key, spread.image, left, right);
    }
    split = seam / orientedWidth;
    [preW, preH] = fit(right - left, orientedHeight, pageLimit);
  }
  const outW = turns % 2 ? preH : preW;
  const outH = turns % 2 ? preW : preH;
  const pos = outputPointToSource(geometry, split, side, curve, turns, spreadTurns, spot.x, spot.y);
  const scale = outputToSourceScale(geometry, split, side, curve, turns, spreadTurns, outW, outH, spot.x, spot.y);
  const sr = (spot.radius * Math.min(outW, outH) * scale) / Math.min(geometry.sourceWidth, geometry.sourceHeight);
  return { side, sx: pos.sx, sy: pos.sy, sr };
}

function spreadPageSplit(source, geometry, settings, spreadTurns) {
  const raw = settings.split ?? spreadGutter(source, geometry, spreadTurns);
  if (!Number.isFinite(raw) || raw <= 0 || raw >= 1) return null;
  if (Math.min(raw, 1 - raw) * spreadAxis(geometry, spreadTurns) < 8) return null;
  return raw;
}

export function rebindSpreadErasures(source, settings) {
  const erasures = settings?.erasures ?? [];
  if (settings?.mode !== 'book' || erasures.length === 0) return erasures;
  const geometry = cropGeometry(source, settings.corners);
  const spreadTurns = quarterTurns(settings.spreadTurns);
  const split = spreadPageSplit(source, geometry, settings, spreadTurns);
  if (split == null) return erasures;
  const inverse = invertMatrix(geometry.matrix);
  return erasures.map((spot) => {
    if (!spot || !Number.isFinite(spot.sx) || !Number.isFinite(spot.sy)) return spot;
    const oriented = sourceToSpread(geometry, inverse, spreadTurns, spot.sx, spot.sy);
    if (!oriented || !Number.isFinite(oriented[0])) return spot;
    const side = oriented[0] < split ? 0 : 1;
    return side === spot.side ? spot : { ...spot, side };
  });
}

function eraseSpot({ width, height, data }, spot) {
  const { x, y, radius } = spot;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius) || radius <= 0) return;
  const cx = x * (width - 1);
  const cy = y * (height - 1);
  const r = Math.max(1, Math.min(width, height) * Math.min(1, radius));
  if (cx + r < 0 || cx - r > width - 1 || cy + r < 0 || cy - r > height - 1) return;
  const samples = [];
  for (const zoom of [1.12, 1.33, 1.57, 1.83]) {
    for (let i = 0; i < 24; i++) {
      const angle = 2 * Math.PI * i / 24 + zoom;
      const sx = Math.round(cx + Math.cos(angle) * r * zoom);
      const sy = Math.round(cy + Math.sin(angle) * r * zoom);
      if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
      const p = (sy * width + sx) * 4;
      samples.push({ p, value: luma(data[p], data[p + 1], data[p + 2]) });
    }
  }
  if (!samples.length) return;
  samples.sort((a, b) => a.value - b.value);
  const start = Math.floor(samples.length * 0.53);
  const end = Math.max(start + 1, Math.ceil(samples.length * 0.77));
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let i = start; i < end; i++) {
    const p = samples[i].p;
    red += data[p];
    green += data[p + 1];
    blue += data[p + 2];
  }
  red /= end - start;
  green /= end - start;
  blue /= end - start;
  const core = (r * 0.73) ** 2;
  const outer = r * r;
  for (let py = Math.max(0, Math.ceil(cy - r)); py <= Math.min(height - 1, Math.floor(cy + r)); py++) {
    const squareY = (py - cy) ** 2;
    for (let px = Math.max(0, Math.ceil(cx - r)); px <= Math.min(width - 1, Math.floor(cx + r)); px++) {
      const square = (px - cx) ** 2 + squareY;
      if (square >= outer) continue;
      const p = (py * width + px) * 4;
      if (square <= core) {
        data[p] = red;
        data[p + 1] = green;
        data[p + 2] = blue;
      } else {
        const t = (r - Math.sqrt(square)) / (0.27 * r);
        const weight = t * t * (3 - 2 * t);
        data[p] += (red - data[p]) * weight;
        data[p + 1] += (green - data[p + 1]) * weight;
        data[p + 2] += (blue - data[p + 2]) * weight;
      }
    }
  }
}

function finishPage(raster, settings, side, resolve) {
  applyFilter(raster, settings.filter, {
    brightness: settings.brightness ?? 0,
    contrast: settings.contrast ?? 0,
  });
  for (const spot of settings.erasures ?? []) {
    if (!spot) continue;
    const hasSource = Number.isFinite(spot.sx) && Number.isFinite(spot.sy) && Number.isFinite(spot.sr);
    if (!hasSource && spot.side !== side) continue;
    const resolved = resolve ? resolve(spot) : spot;
    if (resolved) eraseSpot(raster, resolved);
  }
  const canvas = makeCanvas(raster.width, raster.height);
  try {
    canvas.getContext('2d', { alpha: false }).putImageData(raster, 0, 0);
  } catch (error) {
    canvas.width = 0;
    canvas.height = 0;
    throw error;
  }
  return canvas;
}

export function renderPages(source, settings, maxSide = 2048, option) {
  const onlySide = typeof option === 'number' ? option : option?.onlySide;
  const renderCache = resolveRenderCache(option);
  const geometry = cropGeometry(source, settings.corners);
  const inverse = invertMatrix(geometry.matrix);
  const turns = settings.turns ?? 0;
  const pageLimit = clamp(Number.isFinite(maxSide) ? maxSide : 2048, 1, MAX_PAGE_SIDE);
  const book = settings.mode === 'book';
  const sourceLimit = Math.min(MAX_SOURCE_SIDE, Math.max(ANALYSIS_SIDE, pageLimit * (book ? 2 : 1.5)));
  if (!book) {
    const input = readSource(source, geometry, sourceLimit);
    const [width, height] = fit(geometry.width, geometry.height, pageLimit, MAX_PIXELS);
    const raster = rectify(input, geometry.matrix, width, height, turns);
    return [finishPage(raster, settings, 0, (spot) => resolveSpot(geometry, inverse, null, 0, null, turns, 0, raster.width, raster.height, spot))];
  }
  const spreadTurns = quarterTurns(settings.spreadTurns);
  const [width, height] = spreadWarpSize(geometry, pageLimit, spreadTurns);
  const spread = spreadForRender(renderCache, source, geometry, sourceLimit, width, height, spreadTurns);
  const orientedWidth = spread.image.width;
  const targetGutterSide = Math.min(GUTTER_SIDE, Math.max(1, Math.round(Math.max(geometry.width, geometry.height))));
  const split = settings.split ?? (Math.max(spread.image.width, spread.image.height) >= targetGutterSide
    ? gutterFromSpread(spread.image)
    : spreadGutter(source, geometry, spreadTurns));
  const seam = Math.round(split * orientedWidth);
  if (!Number.isFinite(split) || split <= 0 || split >= 1 || seam < 1 || seam >= orientedWidth ||
    Math.min(split, 1 - split) * spreadAxis(geometry, spreadTurns) < 8) {
    throw new Error('책의 양쪽 페이지가 보이도록 가운데 접힌 위치를 조정해 주세요.');
  }
  const actualSplit = seam / orientedWidth;
  const pages = new Array(2);
  try {
    for (const side of onlySide === 0 || onlySide === 1 ? [onlySide] : [0, 1]) {
      const left = side === 0 ? 0 : seam;
      const right = side === 0 ? seam : orientedWidth;
      const curve = settings.straighten ? curvatureForRender(renderCache, spread.key, spread.image, left, right) : null;
      const raster = bookPage(spread.image, left, right, pageLimit, turns, curve);
      pages[side] = finishPage(raster, settings, side, (spot) => resolveSpot(geometry, inverse, actualSplit, side, curve, turns, spreadTurns, raster.width, raster.height, spot));
    }
  } catch (error) {
    for (const page of pages) {
      if (page) {
        page.width = 0;
        page.height = 0;
      }
    }
    throw error;
  }
  return pages;
}
