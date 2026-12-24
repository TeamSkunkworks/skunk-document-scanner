import { cropGeometry } from './vision/geometry.js';

export {
  readImageHeader,
  orientedSize,
  decodePlan,
  decodeImage,
  imageCanvas,
  canvasBlob,
  thumbnailBlob,
  thumbnailFromBlob,
} from './vision/decode.js';

export {
  fullCorners,
  sceneDifference,
  detectDocument,
} from './vision/detect.js';

export {
  detectGutter,
  detectSpreadGutter,
  quarterTurns,
} from './vision/geometry.js';

export {
  createRenderCache,
  erasureToSource,
  rebindSpreadErasures,
  renderPages,
} from './vision/render.js';

export function isValidCorners(source, corners) {
  try {
    cropGeometry(source, corners);
    return true;
  } catch {
    return false;
  }
}
