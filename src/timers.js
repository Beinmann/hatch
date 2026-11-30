// Named timers started from the CLI (`hatch timer NAME DURATION`) for the timer example widget, plus the window-mode setting.
// A timer is one empty file in the widget's data/ folder; the file NAME is the data (the widget documents the encoding):
//   ID.DURATION_MS.START_MS.END_MS.STATE[.LABEL].t     STATE: r running, p paused, d finished
// timers.json { "combine": true } in the state dir chooses one shared Timer window; absent or false = one window per timer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from './state.js';

const FILE = 'timers.json';
const MAX_MS = 99 * 3600e3;
export class TimerError extends Error { constructor(message) { super(message); this.name = 'TimerError'; } }
const MULT = { h: 3600e3, m: 60e3, s: 1e3 };

/** "5m", "1h30", "90s", "1h 5m 10s", "1:30:00" (h:m:s), "25:00" (m:s) or a bare number (minutes) -> milliseconds. Throws TimerError. */
export function parseDuration(text) {
  const t = String(text ?? '').trim().toLowerCase(); let ms;
  let m;
  if ((m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(t))) ms = m[3] !== undefined ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1e3 : (+m[1] * 60 + +m[2]) * 1e3;
  else if (/^\d+(\.\d+)?$/.test(t)) ms = +t * 60e3;
  else if ((m = /^((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)(\d+)?$/.exec(t))) {
    let last = 's'; ms = 0;
    for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) { last = u[0]; ms += +n * MULT[last]; }
    if (m[2]) ms += +m[2] * (last === 'h' ? 60e3 : 1e3); // 1h30 = 1 h 30 min, 5m30 = 5 min 30 s
  } else throw new TimerError(`cannot read the duration ${JSON.stringify(String(text ?? ''))}; try 5m, 1h30, 90s, 25:00 or a bare number of minutes`);
  ms = Math.round(ms / 1e3) * 1e3;
  if (!(ms >= 1e3)) throw new TimerError('a timer needs at least 1 second');
  if (ms > MAX_MS) throw new TimerError('a timer can be at most 99 hours');
  return ms;
}

/** The label as the widget stores it: letters, digits, - and _ only (spaces become _), at most 24 characters. */
export const cleanLabel = (s) => String(s ?? '').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '_').slice(0, 24);

export function timerFileName(label, ms, now = Date.now()) {
  const id = `a${now.toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  const l = cleanLabel(label);
  return `${id}.${ms}.${now}.${now + ms}.r${l ? `.${l}` : ''}.t`;
}

/** Puts a running timer into `dataDir` (created if needed); returns the file name. */
export function writeTimer(dataDir, label, ms, now = Date.now()) {
  fs.mkdirSync(dataDir, { recursive: true });
  const name = timerFileName(label, ms, now); fs.writeFileSync(path.join(dataDir, name), ''); return name;
}

/** true = timers share one window. A bad file counts as the default (separate windows). */
export function readCombine(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'))?.combine === true; } catch { return false; }
}
export function setCombine(dir, on) { fs.mkdirSync(dir, { recursive: true }); atomicWrite(path.join(dir, FILE), `${JSON.stringify({ combine: !!on })}\n`); }
