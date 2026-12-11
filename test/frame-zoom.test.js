import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrameZoom, stepZoom, applyFrameZoom } from '../public/frame-zoom.js';

test('parseFrameZoom accepts numbers in range, else 1', () => {
  assert.equal(parseFrameZoom(1.5), 1.5);
  assert.equal(parseFrameZoom('2'), 2);
  for (const bad of [undefined, null, 0, 9, 'x', NaN]) assert.equal(parseFrameZoom(bad), 1);
});

test('stepZoom walks the steps and stops at the ends', () => {
  assert.equal(stepZoom(1, 1), 1.1);
  assert.equal(stepZoom(1, -1), 0.9);
  assert.equal(stepZoom(4, 1), 4);
  assert.equal(stepZoom(0.25, -1), 0.25);
});

test('applyFrameZoom scales the frame and gives it 1/z of the room', () => {
  const f = { style: { cssText: '' } };
  applyFrameZoom(f, 2);
  assert.match(f.style.cssText, /width:50%;height:50%;transform:scale\(2\)/);
  applyFrameZoom(f, 1);
  assert.equal(f.style.cssText, '');
});
