import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAutoScrollDelta, computePageDropTarget } from '../src/main/page-reorder.js';

const verticalRects = [
  { left: 0, top: 0, width: 180, height: 60 },
  { left: 0, top: 64, width: 180, height: 60 },
  { left: 0, top: 128, width: 180, height: 60 },
  { left: 0, top: 192, width: 180, height: 60 },
];

const horizontalRects = [
  { left: 0, top: 0, width: 100, height: 56 },
  { left: 104, top: 0, width: 100, height: 56 },
  { left: 208, top: 0, width: 100, height: 56 },
];

test('computePageDropTarget calculates vertical before/after slots and ignores unchanged slot', () => {
  assert.equal(computePageDropTarget(verticalRects, 0, 10, false), null);
  assert.equal(computePageDropTarget(verticalRects, 0, 80, false), null);
  assert.deepEqual(computePageDropTarget(verticalRects, 0, 100, false), {
    targetPosition: 2,
    indicatorIndex: 1,
    indicatorPosition: 'after',
  });
  assert.deepEqual(computePageDropTarget(verticalRects, 0, 240, false), {
    targetPosition: 4,
    indicatorIndex: 3,
    indicatorPosition: 'after',
  });
  assert.deepEqual(computePageDropTarget(verticalRects, 3, 10, false), {
    targetPosition: 1,
    indicatorIndex: 0,
    indicatorPosition: 'before',
  });
  assert.deepEqual(computePageDropTarget(verticalRects, 3, 140, false), {
    targetPosition: 3,
    indicatorIndex: 2,
    indicatorPosition: 'before',
  });
  assert.equal(computePageDropTarget(verticalRects, 3, 210, false), null);
});

test('computePageDropTarget calculates horizontal mobile slots and handles invalid inputs', () => {
  assert.equal(computePageDropTarget(horizontalRects, 1, 120, true), null);
  assert.equal(computePageDropTarget(horizontalRects, 1, 180, true), null);
  assert.deepEqual(computePageDropTarget(horizontalRects, 1, 20, true), {
    targetPosition: 1,
    indicatorIndex: 0,
    indicatorPosition: 'before',
  });
  assert.deepEqual(computePageDropTarget(horizontalRects, 1, 280, true), {
    targetPosition: 3,
    indicatorIndex: 2,
    indicatorPosition: 'after',
  });
  assert.equal(computePageDropTarget([verticalRects[0]], 0, 10, false), null);
  assert.equal(computePageDropTarget(verticalRects, -1, 10, false), null);
  assert.equal(computePageDropTarget(verticalRects, 0, Number.NaN, false), null);
});

test('computeAutoScrollDelta scrolls near vertical and horizontal container edges', () => {
  const verticalBox = { left: 0, top: 100, width: 200, height: 400 };
  assert.equal(computeAutoScrollDelta(verticalBox, 300, false, 40, 12), 0);
  assert.equal(computeAutoScrollDelta(verticalBox, 140, false, 40, 12), 0);
  assert.equal(computeAutoScrollDelta(verticalBox, 460, false, 40, 12), 0);
  assert.equal(computeAutoScrollDelta(verticalBox, 100, false, 40, 12), -12);
  assert.equal(computeAutoScrollDelta(verticalBox, 80, false, 40, 12), -12);
  assert.equal(computeAutoScrollDelta(verticalBox, 120, false, 40, 12), -6);
  assert.equal(computeAutoScrollDelta(verticalBox, 500, false, 40, 12), 12);
  assert.equal(computeAutoScrollDelta(verticalBox, 520, false, 40, 12), 12);
  assert.equal(computeAutoScrollDelta(verticalBox, 480, false, 40, 12), 6);

  const horizontalBox = { left: 20, top: 0, width: 300, height: 80 };
  assert.equal(computeAutoScrollDelta(horizontalBox, 170, true, 40, 12), 0);
  assert.equal(computeAutoScrollDelta(horizontalBox, 20, true, 40, 12), -12);
  assert.equal(computeAutoScrollDelta(horizontalBox, 320, true, 40, 12), 12);

  assert.equal(computeAutoScrollDelta(null, 100, false), 0);
  assert.equal(computeAutoScrollDelta(verticalBox, Number.NaN, false), 0);
  assert.equal(computeAutoScrollDelta({ left: 0, top: 0, width: 0, height: 0 }, 0, false), 0);
});
