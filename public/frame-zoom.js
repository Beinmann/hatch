// Zoom for a hosted page inside its window, independent of the browser zoom. The browser keeps one zoom level per host, so
// zooming a page served by Hatch (/proxy/PORT, /page/KEY) would also zoom Hatch itself. Instead the iframe is scaled with CSS.
import { el } from './util.js';

export const ZOOM_MIN = 0.25; export const ZOOM_MAX = 4;
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** A saved zoom from props (number or numeric string), else 1. */
export function parseFrameZoom(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= ZOOM_MIN && n <= ZOOM_MAX ? Math.round(n * 100) / 100 : 1;
}

/** The next step up (dir > 0) or down (dir < 0) from z; the steps are not even, so it searches instead of adding. */
export function stepZoom(z, dir) {
  if (dir > 0) return STEPS.find((s) => s > z + 1e-6) ?? ZOOM_MAX;
  return [...STEPS].reverse().find((s) => s < z - 1e-6) ?? ZOOM_MIN;
}

/** Scales the iframe: it gets 1/z of the room and is enlarged by z, so it still fills its window. */
export function applyFrameZoom(frame, z) {
  if (z === 1) { frame.style.cssText = ''; return; }
  frame.style.cssText = `width:${100 / z}%;height:${100 / z}%;transform:scale(${z});transform-origin:0 0`;
}

/** A small − / 100% / + group. onChange(z) is called with the new zoom; the caller applies and saves it. Returns { el, set(z) }. */
export function zoomControl(onChange) {
  let z = 1;
  const label = el('button', { type: 'button', title: 'Reset page zoom to 100%', onclick: () => onChange(1) }, '100%');
  const out = el('button', { type: 'button', title: 'Zoom the page out (Hatch itself stays the same size)', onclick: () => onChange(stepZoom(z, -1)) }, '−');
  const inn = el('button', { type: 'button', title: 'Zoom the page in (Hatch itself stays the same size)', onclick: () => onChange(stepZoom(z, 1)) }, '+');
  return { el: el('span', { class: 'framezoom' }, out, label, inn), set(v) { z = v; label.textContent = `${Math.round(v * 100)}%`; } };
}
