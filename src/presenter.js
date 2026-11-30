// Presenter (screenshare) mode: presenter.json { "on": true, "zoom": 1.25 } in the state dir. The browser applies it as a layer on top of
// the saved transparency, effects and font size (opaque, no effect, larger) without rewriting those settings, so turning it off
// restores exactly what was there. The file is the source of truth, so `hatch presenter`, the page chip and a hand edit all work; a bad file only warns.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './state.js';

const FILE = 'presenter.json';
export const DEFAULT_ZOOM = 1.25;
export const MIN_ZOOM = 1; export const MAX_ZOOM = 3;
export class PresenterError extends Error { constructor(message) { super(message); this.name = 'PresenterError'; } }
const RANGE = `a number from ${MIN_ZOOM} to ${MAX_ZOOM}`;

/** A zoom factor from a number or numeric string, else null. */
export function parseZoom(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= MIN_ZOOM && n <= MAX_ZOOM ? Math.round(n * 100) / 100 : null;
}

/** { on, zoom, problem? }. Missing file = off; anything unusable = off (or the default zoom) with a message. */
export function readPresenter(dir) {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, FILE), 'utf8'); } catch (e) { return e.code === 'ENOENT' ? { on: false, zoom: DEFAULT_ZOOM } : { on: false, zoom: DEFAULT_ZOOM, problem: `cannot read ${FILE}: ${e.code || e.message}; presenter mode is off` }; }
  let data; try { data = JSON.parse(raw); } catch { return { on: false, zoom: DEFAULT_ZOOM, problem: `${FILE} is not valid JSON; write {"on":true,"zoom":1.25} or run \`hatch presenter on\` (presenter mode is off)` }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { on: false, zoom: DEFAULT_ZOOM };
  const out = { on: data.on === true, zoom: DEFAULT_ZOOM };
  if (data.zoom !== undefined) { const z = parseZoom(data.zoom); if (z === null) out.problem = `${FILE}: zoom ${JSON.stringify(data.zoom)} is not valid; use ${RANGE} (using ${DEFAULT_ZOOM})`; else out.zoom = z; }
  return out;
}

/** Saves the mode: on = true | false | 'toggle' | undefined (keep), zoom = number | undefined (keep). Throws PresenterError and writes nothing for a bad value. Returns { on, zoom }. */
export function setPresenter(dir, on, zoom) {
  const cur = readPresenter(dir);
  let z = cur.zoom;
  if (zoom !== undefined && zoom !== null) { z = parseZoom(zoom); if (z === null) throw new PresenterError(`invalid zoom ${JSON.stringify(zoom)}; use ${RANGE}`); }
  let next = cur.on;
  if (on === 'toggle') next = !cur.on; else if (typeof on === 'boolean') next = on; else if (on !== undefined && on !== null) throw new PresenterError(`invalid mode ${JSON.stringify(on)}; use on, off or toggle`);
  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, FILE), `${JSON.stringify({ on: next, zoom: z })}\n`);
  return { on: next, zoom: z };
}
