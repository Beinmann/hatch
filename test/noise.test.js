import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHatch, tmp } from './helpers.js';

const UI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));
const NOISE = fileURLToPath(new URL('../examples/widgets/noise/index.html', import.meta.url));
const FAKE_HOME = tmp();
const ui = (args, state) => new Promise((resolve) => {
  const p = spawn('node', [UI, '--state', state, ...args], { env: { ...process.env, HOME: FAKE_HOME, HATCH_STATE: '', HATCH_WORKSPACE: '' } });
  let stdout = ''; let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});
const wins = async (h) => (await h.call('GET', '/api/panels')).data.filter((p) => p.type === 'widget' && p.props.name === 'noise');
const cmdFile = (h) => JSON.parse(fs.readFileSync(path.join(h.stateDir, 'widgets/noise/data/cmd'), 'utf8'));

test('noise: stop with no window opens nothing; a bad type is refused', async () => {
  const h = await startHatch();
  try {
    let r = await ui(['noise', 'stop'], h.stateDir); assert.equal(r.status, 0, r.stderr); assert.deepEqual(await wins(h), []);
    r = await ui(['noise', 'loud'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /usage: noise/);
  } finally { await h.close(); }
});

test('noise: no window opens a minimized one and writes the command; default is brown', async () => {
  const h = await startHatch();
  try {
    let r = await ui(['noise'], h.stateDir); assert.equal(r.status, 0, r.stderr);
    const w = await wins(h); assert.equal(w.length, 1); assert.equal(w[0].minimized, true);
    assert.equal(cmdFile(h).c, 'brown');
    r = await ui(['noise', 'stop'], h.stateDir); assert.equal(r.status, 0, r.stderr);
    assert.equal(cmdFile(h).c, 'stop'); assert.equal((await wins(h)).length, 1, 'stop reuses the window');
  } finally { await h.close(); }
});

test('noise: an open window keeps its minimized state, visible or not', async () => {
  const h = await startHatch();
  try {
    await ui(['widget', 'open', 'noise'], h.stateDir);
    const id = (await wins(h))[0].id;
    await ui(['noise', 'pink'], h.stateDir); assert.ok(!(await wins(h))[0].minimized, 'stays visible'); assert.equal(cmdFile(h).c, 'pink');
    await h.call('PATCH', `/api/panels/${id}`, { minimized: true });
    await ui(['noise', 'white'], h.stateDir); const w = await wins(h);
    assert.equal(w.length, 1); assert.equal(w[0].minimized, true, 'stays minimized'); assert.equal(cmdFile(h).c, 'white');
  } finally { await h.close(); }
});

test('noise widget: runs a fresh command once, ignores old ones, reports blocked audio', async () => {
  const script = [...fs.readFileSync(NOISE, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];
  const el = () => ({ textContent: '', value: '40', children: [], dataset: {}, classList: { toggle() {} }, appendChild() {}, options: [] });
  const els = new Map(); const dom = { getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); }, createElement: el };
  let handler; const played = []; let state = 'suspended'; let calls = 0;
  const hatch = { ready: (f) => f(), onAction() {}, on: (s, f) => { handler = f; }, call: async () => { calls++; return { json: [] }; } };
  class AudioContext { get state() { return state; } resume() {} createGain() { return { gain: {}, connect() {}, disconnect() {} }; } createBiquadFilter() { return { frequency: {}, Q: {}, connect() {}, disconnect() {} }; } createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; } createBuffer() { return { getChannelData: () => new Float32Array(1) }; }
    createBufferSource() { const s = { start() { played.push(1); }, stop() {}, connect() {}, disconnect() {} }; return s; } get destination() { return {}; } get sampleRate() { return 1; } }
  const ctx = vm.createContext({ hatch, document: dom, AudioContext, location: { hash: '' }, addEventListener() {}, setInterval: () => 0, clearInterval() {}, setTimeout: (f) => f(), Date, Math, Float32Array, Promise });
  vm.runInContext(script, ctx);
  handler({ json: { c: 'pink', t: Date.now() - 60000 } }); assert.equal(played.length, 0, 'an old command is ignored');
  handler({ json: { c: 'pink', t: Date.now() } });
  assert.equal(vm.runInContext('type', ctx), 'pink'); assert.equal(played.length, 1);
  assert.match(els.get('sub').textContent, /blocked audio/); assert.equal(vm.runInContext('playing()', ctx), false, 'a blocked start does not look like playing');
  state = 'running'; handler({ json: { c: 'white', t: Date.now() + 5 } }); assert.equal(vm.runInContext('playing()', ctx), true);
  handler({ json: { c: 'stop', t: Date.now() + 10 } }); assert.equal(vm.runInContext('playing()', ctx), false);
});

// The widget's exec sources run the way the server runs them (sh -c with HATCH_ARG), against a temp state dir.
const source = (name, arg, state) => {
  const w = JSON.parse(fs.readFileSync(path.join(path.dirname(NOISE), 'widget.json'), 'utf8'));
  const cmd = w.sources.find((s) => s.name === name).cmd.replaceAll('{{state}}', state).replaceAll('{{widget}}', 'noise');
  return new Promise((resolve) => {
    const p = spawn('sh', ['-c', cmd], { env: { ...process.env, HATCH_ARG: arg ?? '' } });
    let out = ''; let err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => resolve({ status, out, err }));
  });
};

test('noise sources: beat writes the playing note, last reports it with its age, idle removes it, bad input is refused', async () => {
  const state = tmp(); const note = path.join(state, 'widgets/noise/data/playing');
  assert.equal((await source('last', '', state)).out, '{}', 'nothing playing');
  assert.equal((await source('beat', 'rain.0', state)).status, 0);
  let r = JSON.parse((await source('last', '', state)).out); assert.equal(r.c, 'rain'); assert.equal(r.e, 0); assert.ok(r.age >= 0 && r.age < 5);
  const old = new Date(Date.now() - 600000); fs.utimesSync(note, old, old);
  r = JSON.parse((await source('last', '', state)).out); assert.ok(r.age >= 599, 'age comes from the file time, so a stale note reads as old');
  for (const bad of ['loud.1', 'brown', 'brown.x', 'brown.1; rm -rf x', '']) assert.equal((await source('beat', bad, state)).status, 1, `refuses ${bad}`);
  fs.writeFileSync(note, 'brown.12; echo hi'); assert.equal((await source('last', '', state)).out, '{}', 'a hand-edited bad note is ignored');
  assert.equal((await source('idle', '', state)).status, 0); assert.ok(!fs.existsSync(note));
});

test('noise widget: resumes a recent heartbeat with the remaining sleep time, ignores stale or expired ones, beats while playing and clears on stop', async () => {
  const script = [...fs.readFileSync(NOISE, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];
  const run = async (last, audio = 'running') => {
    const el = () => ({ textContent: '', value: '40', children: [], dataset: {}, classList: { toggle() {} }, appendChild() {}, options: [{ value: '0' }, { value: '15' }] });
    const els = new Map(); const dom = { getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); }, createElement: el };
    const calls = []; let played = 0;
    const hatch = { ready() {}, on() {}, onAction() {}, call: async (s, a) => { calls.push([s, a]); return { json: s === 'last' ? last : [] }; } };
    class AudioContext { get state() { return audio; } resume() {} createGain() { return { gain: {}, connect() {}, disconnect() {} }; } createBiquadFilter() { return { frequency: {}, Q: {}, connect() {}, disconnect() {} }; } createOscillator() { return { frequency: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; } createBuffer() { return { getChannelData: () => new Float32Array(1) }; }
      createBufferSource() { return { start() { played++; }, stop() {}, connect() {}, disconnect() {} }; } get destination() { return {}; } get sampleRate() { return 1; } }
    const timers = [];
    const c = vm.createContext({ hatch, document: dom, AudioContext, location: { hash: '' }, addEventListener() {}, setInterval: (f, ms) => timers.push([f, ms]), clearInterval() {}, setTimeout: (f) => f(), Date, Math, Float32Array, Promise });
    vm.runInContext(script, c); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
    return { c, calls, played: () => played, els, timers };
  };
  const in10min = Date.now() + 600000;
  let t = await run({ c: 'brown', e: in10min, age: 20 });
  assert.equal(t.played(), 1); assert.equal(vm.runInContext('type', t.c), 'brown'); assert.equal(vm.runInContext('endsAt', t.c), in10min, 'keeps the running sleep timer');
  assert.ok(t.calls.some(([s, a]) => s === 'beat' && a === `brown.${in10min}`), 'beats right away');
  assert.ok(t.timers.some(([, ms]) => ms === 30000), 'and keeps beating');
  vm.runInContext('stop(); render()', t.c); assert.ok(t.calls.some(([s]) => s === 'idle'), 'stop clears the note');
  t = await run({ c: 'pink', e: 0, age: 20 }); assert.equal(t.played(), 1); assert.equal(vm.runInContext('endsAt', t.c), 0, 'no timer stays no timer');
  t = await run({ c: 'pink', e: 0, age: 7200 }); assert.equal(t.played(), 0, 'a stale note (reboot, long suspend) does not play');
  t = await run({ c: 'pink', e: Date.now() - 1000, age: 20 }); assert.equal(t.played(), 0, 'a timer that has run out does not play');
  t = await run({}); assert.equal(t.played(), 0); assert.ok(!t.calls.some(([s]) => s === 'beat' || s === 'idle'), 'idle page sends nothing');
  t = await run({ c: 'pink', e: 0, age: 20 }, 'suspended');
  assert.equal(vm.runInContext('playing()', t.c), false); assert.match(t.els.get('sub').textContent, /click Play/);
});

test('noise widget: actions play, pause, type, volume and status answer with the real state, and blocked audio is reported', async () => {
  const script = [...fs.readFileSync(NOISE, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];
  const el = () => ({ textContent: '', value: '40', children: [], dataset: {}, classList: { toggle() {} }, appendChild() {}, options: [{ value: '0' }, { value: '15' }] });
  const els = new Map(); const dom = { getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); }, createElement: el };
  const acts = {}; let state = 'suspended'; const node = () => ({ gain: { value: 1 }, frequency: { value: 0 }, Q: {}, connect() {}, disconnect() {}, start() {}, stop() {} });
  const hatch = { ready() {}, on() {}, onAction: (n, f) => { acts[n] = f; }, call: async () => ({ json: [] }) };
  class AudioContext { get state() { return state; } resume() {} createGain() { return node(); } createBiquadFilter() { return node(); } createOscillator() { return node(); }
    createBuffer() { return { getChannelData: () => new Float32Array(1) }; } createBufferSource() { return node(); } get destination() { return {}; } get sampleRate() { return 1; } }
  vm.runInContext(script, vm.createContext({ hatch, document: dom, AudioContext, location: { hash: '' }, addEventListener() {}, setInterval: () => 0, clearInterval() {}, setTimeout: (f) => f(), Date, Math, Float32Array, Promise }));
  for (const n of ['play', 'pause', 'type', 'volume', 'status']) assert.equal(typeof acts[n], 'function', `registers ${n}`);
  let r = await acts.play({ type: 'pink', volume: 25 });
  assert.equal(r.ok, false); assert.equal(r.blocked, true); assert.equal(r.playing, false, 'blocked audio is not reported as playing'); assert.equal(r.type, 'pink'); assert.equal(r.volume, 25);
  assert.match(els.get('sub').textContent, /click Play/, 'the widget shows a visible hint');
  state = 'running'; r = await acts.play({ type: 'brown' });
  assert.deepEqual([r.ok, r.playing, r.type], [true, true, 'brown']);
  r = await acts.type('rain'); assert.deepEqual([r.playing, r.type], [true, 'rain']);
  r = await acts.volume(70); assert.equal(r.volume, 70);
  await assert.rejects(async () => acts.volume(101), /0 to 100/); await assert.rejects(async () => acts.type('loud'), /type must be/);
  r = await acts.pause(); assert.equal(r.playing, false); assert.equal((await acts.status()).type, 'rain');
});

test('hatch widget action: usage, no tab, no handler, and a relay to a fake tab that answers', async () => {
  const h = await startHatch();
  try {
    let r = await ui(['widget', 'action', 'noise'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /usage: widget action/);
    r = await ui(['widget', 'action', 'noise', 'play', '{bad'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /not valid JSON/);
    r = await ui(['widget', 'action', 'noise', 'play'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /no open widget/);
    await ui(['widget', 'open', 'noise', '--no-focus'], h.stateDir);
    r = await ui(['widget', 'action', 'noise', 'play'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /no Hatch browser tab/);
    const ctl = new AbortController(); const got = []; let reply = { handled: true, result: { ok: true, playing: true } };
    const res = await fetch(`${h.base}/api/events?cid=fake`, { headers: { 'x-token': h.hatch.token }, signal: ctl.signal });
    (async () => {
      let buf = ''; const dec = new TextDecoder();
      try {
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true }); let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!/^event: widget-action$/m.test(block)) continue;
            const d = JSON.parse(/^data: (.*)$/m.exec(block)[1]); got.push(d);
            await h.call('POST', `/api/widget-action/${d.id}`, reply);
          }
        }
      } catch { /* aborted */ }
    })();
    try {
      r = await ui(['widget', 'action', 'noise', 'play', '{"type":"brown"}'], h.stateDir);
      assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /"playing":true/);
      assert.deepEqual([got[0].action, got[0].payload], ['play', { type: 'brown' }]);
      reply = { handled: true, result: { ok: false, blocked: true } };
      r = await ui(['widget', 'action', 'noise', 'play'], h.stateDir); assert.equal(r.status, 1, 'a reported failure is exit 1'); assert.match(r.stdout, /blocked/);
      reply = { handled: false };
      r = await ui(['widget', 'action', 'noise', 'dance'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /no handler for "dance"/);
    } finally { ctl.abort(); }
    assert.equal((await h.call('POST', '/api/widget-action/adeadbeef', {})).status, 404);
    assert.equal((await h.call('POST', '/api/widget-action', { name: 'noise', action: 'bad action' })).status, 400);
  } finally { await h.close(); }
});

test('hatch window minimize/restore: one window, by widget name; usage and unknown names are errors', async () => {
  const h = await startHatch();
  try {
    let r = await ui(['window', 'minimize'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /usage: window minimize/);
    r = await ui(['window', 'minimize', 'noise'], h.stateDir); assert.equal(r.status, 1); assert.match(r.stderr, /no window "noise"/);
    await ui(['widget', 'open', 'noise'], h.stateDir); await ui(['widget', 'open', 'clock'], h.stateDir);
    r = await ui(['window', 'minimize', 'noise'], h.stateDir); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /minimized/);
    let w = await wins(h); assert.equal(w[0].minimized, true);
    const clock = (await h.call('GET', '/api/panels')).data.find((p) => p.props?.name === 'clock'); assert.ok(!clock.minimized, 'other windows are untouched');
    r = await ui(['window', 'minimize', 'noise'], h.stateDir); assert.match(r.stdout, /already minimized/);
    r = await ui(['window', 'restore', 'Noise'], h.stateDir); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /restored/);
    assert.ok(!(await wins(h))[0].minimized);
  } finally { await h.close(); }
});

test('noise widget: brown is low-passed near 400 Hz with a slow drift that never exceeds the old level; other types keep their chains', () => {
  const script = [...fs.readFileSync(NOISE, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].pop()[1];
  const made = []; const node = (k) => { const n = { k, gain: { value: 1 }, frequency: { value: 0 }, Q: {}, connect() {}, disconnect() {}, start() {}, stop() {} }; made.push(n); return n; };
  const el = () => ({ textContent: '', value: '40', children: [], dataset: {}, classList: { toggle() {} }, appendChild() {}, options: [] });
  const els = new Map(); const dom = { getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); }, createElement: el };
  class AudioContext { get state() { return 'running'; } resume() {} createGain() { return node('gain'); } createBiquadFilter() { return node('filter'); } createOscillator() { return node('osc'); }
    createBuffer() { return { getChannelData: () => new Float32Array(1) }; } createBufferSource() { return node('src'); } get destination() { return {}; } get sampleRate() { return 1; } }
  const c = vm.createContext({ hatch: { ready() {}, on() {}, onAction() {}, call: async () => ({ json: [] }) }, document: dom, AudioContext, location: { hash: '' }, addEventListener() {}, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, Date, Math, Float32Array, Promise });
  vm.runInContext(script, c);
  const build = (t) => { made.length = 0; vm.runInContext(`type = '${t}'; play()`, c); return [...made]; };
  let n = build('brown'); const lp = n.find((x) => x.k === 'filter'); assert.equal(lp.frequency.value, 400);
  const osc = n.find((x) => x.k === 'osc'); assert.ok(osc.frequency.value <= 0.1, 'slow');
  const drift = n.filter((x) => x.k === 'gain').find((g) => g.gain.value === 0.9); assert.ok(drift, 'drift centre 0.9'); assert.ok(0.9 + n.find((x) => x.k === 'gain' && x.gain.value === 0.1).gain.value <= 1, 'peak is not above the old level');
  n = build('deep'); assert.equal(n.filter((x) => x.k === 'filter')[0].frequency.value, 350); assert.equal(n.filter((x) => x.k === 'osc').length, 0);
  n = build('pink'); assert.equal(n.filter((x) => x.k === 'filter').length, 0, 'pink is unchanged');
});
