// A tiny calculator for the palette ("=2*(3+4)"): a recursive descent parser over numbers, + - * / % ^, parentheses,
// a few functions and constants. No eval and no access to anything else.
const FUNCS = { sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log10, ln: Math.log, exp: Math.exp, round: Math.round, floor: Math.floor, ceil: Math.ceil, min: Math.min, max: Math.max };
const CONSTS = { pi: Math.PI, e: Math.E };

export function calc(input) {
  const src = String(input).replace(/,/g, '.').replace(/\s+/g, ''); let i = 0;
  if (!src) throw new Error('empty');
  if (src.length > 200) throw new Error('expression too long'); // also bounds the parser's recursion depth
  const peek = () => src[i];
  function number() {
    const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i)); if (!m) return null; i += m[0].length; return Number(m[0]);
  }
  function primary() {
    if (peek() === '(') { i++; const v = expr(); if (peek() !== ')') throw new Error('missing )'); i++; return v; }
    if (peek() === '-') { i++; return -power(); }
    if (peek() === '+') { i++; return power(); }
    const n = number(); if (n !== null) return n;
    const w = /^[a-z]+/i.exec(src.slice(i)); if (!w) throw new Error(`unexpected "${peek() ?? 'end'}"`);
    const name = w[0].toLowerCase(); i += name.length;
    if (Object.hasOwn(CONSTS, name)) return CONSTS[name];
    if (Object.hasOwn(FUNCS, name)) { if (peek() !== '(') throw new Error(`${name} needs ( )`); i++; const args = [expr()]; while (peek() === ';') { i++; args.push(expr()); } if (peek() !== ')') throw new Error('missing )'); i++; return FUNCS[name](...args); }
    throw new Error(`unknown name ${name}`);
  }
  function power() { const base = primary(); if (peek() === '^') { i++; return base ** power(); } return base; } // right associative
  function term() { let v = power(); while (peek() === '*' || peek() === '/' || peek() === '%') { const op = src[i++]; const r = power(); v = op === '*' ? v * r : op === '/' ? v / r : v % r; } return v; }
  function expr() { let v = term(); while (peek() === '+' || peek() === '-') { const op = src[i++]; const r = term(); v = op === '+' ? v + r : v - r; } return v; }
  const v = expr(); if (i < src.length) throw new Error(`unexpected "${src[i]}"`);
  if (!Number.isFinite(v)) throw new Error('not a finite number');
  return v;
}

export const formatResult = (v) => (Number.isInteger(v) && Math.abs(v) < 1e15 ? String(v) : String(Number(v.toPrecision(12))));

// ---- unit conversion and date math (same safety: fixed tables and a fixed grammar, nothing evaluated) ----
// unit -> [dimension, factor to the base unit]; temperatures are handled separately.
const UNITS = {
  mm: ['len', 0.001], cm: ['len', 0.01], m: ['len', 1], km: ['len', 1000], in: ['len', 0.0254], inch: ['len', 0.0254], inches: ['len', 0.0254], ft: ['len', 0.3048], feet: ['len', 0.3048], yd: ['len', 0.9144], mi: ['len', 1609.344], mile: ['len', 1609.344], miles: ['len', 1609.344],
  mg: ['mass', 1e-6], g: ['mass', 0.001], kg: ['mass', 1], t: ['mass', 1000], oz: ['mass', 0.028349523125], lb: ['mass', 0.45359237], lbs: ['mass', 0.45359237],
  ml: ['vol', 0.001], l: ['vol', 1], tsp: ['vol', 0.00492892159375], tbsp: ['vol', 0.01478676478125], cup: ['vol', 0.2365882365], pt: ['vol', 0.473176473], qt: ['vol', 0.946352946], gal: ['vol', 3.785411784],
  s: ['time', 1], sec: ['time', 1], min: ['time', 60], h: ['time', 3600], hr: ['time', 3600], d: ['time', 86400], day: ['time', 86400], days: ['time', 86400], wk: ['time', 604800],
  b: ['data', 1], kb: ['data', 1e3], mb: ['data', 1e6], gb: ['data', 1e9], tb: ['data', 1e12], kib: ['data', 1024], mib: ['data', 1048576], gib: ['data', 1073741824],
  'km/h': ['speed', 1 / 3.6], kmh: ['speed', 1 / 3.6], 'm/s': ['speed', 1], mph: ['speed', 0.44704], kn: ['speed', 0.514444],
};
const TEMPS = { c: [(v) => v, (v) => v], f: [(v) => (v - 32) * 5 / 9, (v) => v * 9 / 5 + 32], k: [(v) => v - 273.15, (v) => v + 273.15] }; // to / from Celsius

export function convertUnits(value, from, to) {
  const a = from.toLowerCase().replace(/^°/, ''), b = to.toLowerCase().replace(/^°/, '');
  if (Object.hasOwn(TEMPS, a) && Object.hasOwn(TEMPS, b)) return TEMPS[b][1](TEMPS[a][0](value));
  if (!Object.hasOwn(UNITS, a)) throw new Error(`unknown unit ${from}`);
  if (!Object.hasOwn(UNITS, b)) throw new Error(`unknown unit ${to}`);
  if (UNITS[a][0] !== UNITS[b][0]) throw new Error(`cannot convert ${UNITS[a][0]} to ${UNITS[b][0]}`);
  return value * UNITS[a][1] / UNITS[b][1];
}

const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
function parseDate(w, now) {
  const t = w.toLowerCase();
  const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  if (t === 'today' || t === 'now') return today;
  if (t === 'tomorrow') return new Date(+today + DAY);
  if (t === 'yesterday') return new Date(+today - DAY);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t); if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return iso(d) === t ? d : null; // rejects 2026-02-31
}
function addSpan(d, n, unit) {
  const r = new Date(+d);
  if (unit === 'd') r.setUTCDate(r.getUTCDate() + n);
  else if (unit === 'w') r.setUTCDate(r.getUTCDate() + 7 * n);
  else if (unit === 'm') r.setUTCMonth(r.getUTCMonth() + n);
  else r.setUTCFullYear(r.getUTCFullYear() + n);
  return r;
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Returns a result string, or null when the input is not date math. "today + 30d", "2026-12-24 - today" (days between).
export function dateMath(input, now = new Date()) {
  const m = /^\s*([a-z0-9-]+)\s*(?:([+-])\s*(\d+)\s*(d|w|m|y)[a-z]*\s*)?$/i.exec(input);
  const diff = /^\s*([a-z0-9-]+)\s*-\s*([a-z0-9-]+)\s*$/i.exec(input);
  if (diff) { const a = parseDate(diff[1], now), b = parseDate(diff[2], now); if (a && b) { const n = Math.round((a - b) / DAY); return `${n} day${Math.abs(n) === 1 ? '' : 's'}`; } }
  if (!m || (!m[2] && !/^(today|now|tomorrow|yesterday)$/i.test(m[1]))) return null;
  const d = parseDate(m[1], now); if (!d) return null;
  if (m[2] && m[3].length > 6) throw new Error('number too large');
  const r = m[2] ? addSpan(d, (m[2] === '-' ? -1 : 1) * Number(m[3]), m[4].toLowerCase()) : d;
  return `${iso(r)} ${WEEKDAYS[r.getUTCDay()]}`;
}

// What the palette calls: { text } is both shown and copied. Order: date math, unit conversion, plain math.
export function evaluate(input, now = new Date()) {
  const q = String(input).trim();
  const dm = dateMath(q, now); if (dm !== null) return dm;
  const u = /^(.+?)\s*([a-z°][a-z°/]*)\s+(?:in|to|as)\s+([a-z°][a-z°/]*)$/i.exec(q);
  if (u) {
    try { const v = calc(u[1]); return formatResult(convertUnits(v, u[2], u[3])); }
    catch (e) { if (!/^(unexpected|unknown name|empty|missing)/.test(e.message)) throw e; } // not a number before the unit: fall through to plain math for its message
  }
  return formatResult(calc(q));
}
