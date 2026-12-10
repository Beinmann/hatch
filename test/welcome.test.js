// The Welcome widget: its python backend (host question, upload in pieces, random background, "Don't show again") with a
// stub `hatch` on PATH, the server opening it on start, and `hatch welcome [--reset]`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startHatch, tmp, PNG } from './helpers.js';
import { createHatch } from '../src/server.js';
import { welcomeHidden, resetWelcome } from '../src/welcome.js';

const run = promisify(execFile);
const PY = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim();
const EXAMPLES = fileURLToPath(new URL('../examples/widgets/', import.meta.url));
const CLI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));

/** A state dir, a copy of the widget in it and a stub `hatch` that logs its arguments (and copies the image it was given). */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hatch-welcome-'));
  const state = path.join(root, 'state'); const dir = path.join(state, 'widgets', 'welcome'); const bin = path.join(root, 'bin');
  fs.cpSync(path.join(EXAMPLES, 'welcome'), dir, { recursive: true }); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'hatch'), '#!/bin/sh\necho "$@" >> "$(dirname "$0")/hatch.log"\nif [ "$2" = background ] && [ -f "$3" ]; then cp "$3" "$(dirname "$0")/set.img"; fi\n', { mode: 0o755 });
  const py = async (cmd, arg, env = {}) => {
    const args = [path.join(dir, 'welcome.py'), state, EXAMPLES, cmd, ...(arg === undefined ? [] : [arg])];
    const r = await run(PY, args, { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...env } });
    return JSON.parse(r.stdout);
  };
  const log = () => { try { return fs.readFileSync(path.join(bin, 'hatch.log'), 'utf8'); } catch { return ''; } };
  return { state, dir, bin, py, log };
}

test('widget.json: a normal example, larger than the average widget, sources call the backend', () => {
  const meta = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'welcome', 'widget.json'), 'utf8'));
  assert.ok(meta.w >= 700 && meta.h >= 600 && meta.center === true);
  for (const s of meta.sources) assert.match(s.cmd, /welcome\.py \{\{state\}\} \{\{examples\}\} /);
  assert.deepEqual(meta.sources.filter((s) => s.arg === 'any').map((s) => s.name).sort(), ['host', 'upload']);
  for (const n of ['status', 'random', 'job', 'thumb', 'clear', 'close', 'dismiss']) assert.ok(meta.sources.some((s) => s.name === n), n);
});

test('status: background and host question state', async () => {
  const w = setup(); fs.mkdirSync(w.state, { recursive: true });
  assert.deepEqual(await w.py('status'), { background: false, hosts: 'missing' });
  fs.writeFileSync(path.join(w.state, 'background.jpg'), 'x'); fs.writeFileSync(path.join(w.state, 'allowed-hosts'), '# none\n');
  assert.deepEqual(await w.py('status'), { background: true, hosts: 'asked' });
});

test('host: normalised, validated, appended once; skip records a comment-only file', async () => {
  const w = setup(); fs.mkdirSync(w.state, { recursive: true }); const file = path.join(w.state, 'allowed-hosts');
  assert.equal((await w.py('host', 'https://Box.Example.com:7070/x')).host, 'box.example.com');
  assert.deepEqual(await w.py('host', '*.example.org'), { ok: true, host: '*.example.org' });
  await w.py('host', 'box.example.com');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(lines, ['box.example.com', '*.example.org']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const bad of ['a b', 'under_score.com', '10.0.0.1', '[::1]', '-x.com']) assert.equal((await w.py('host', bad)).ok, false, bad);
  const w2 = setup(); fs.mkdirSync(w2.state, { recursive: true });
  assert.equal((await w2.py('hostskip')).ok, true);
  assert.equal(fs.readFileSync(path.join(w2.state, 'allowed-hosts'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).length, 0);
  assert.equal((await w2.py('status')).hosts, 'asked');
});

test('upload: pieces are joined, decoded and set through hatch; damaged or unknown steps fail readably', async () => {
  const w = setup(); fs.mkdirSync(w.state, { recursive: true });
  const b64 = PNG.toString('base64'); const cut = Math.floor(b64.length / 2);
  assert.equal((await w.py('upload', `B ${b64.slice(0, cut)}`)).ok, true);
  assert.equal((await w.py('upload', `A ${b64.slice(cut)}`)).ok, true);
  assert.equal((await w.py('upload', 'C')).ok, true);
  assert.match(w.log(), /^set background \S+ --state /m);
  assert.deepEqual(fs.readFileSync(path.join(w.bin, 'set.img')), PNG);
  const bad = await w.py('upload', 'C'); assert.equal(bad.ok, false); assert.match(bad.msg, /damaged/);
  assert.equal((await w.py('upload', 'X')).ok, false);
});

test('random: opens Wallpaper shuffle and starts its job, which downloads one image and sets it as background', async () => {
  const w = setup();
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 4, 56, 7, 128, 1, 1, 0x11, 0]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), sof, Buffer.alloc(40000, 7), Buffer.from([0xff, 0xd9])]);
  const srv = http.createServer((req, res) => { if (req.url.includes('/id/')) return res.end('{}'); res.writeHead(200, { 'content-type': 'image/jpeg', 'picsum-id': '7' }); res.end(jpg); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const env = { WALLPAPER_PICSUM: `http://127.0.0.1:${srv.address().port}/picsum`, WALLPAPER_SOURCES: 'picsum', WALLPAPER_BACKOFF: '0', WALLPAPER_TIMEOUT: '3' };
  try {
    fs.mkdirSync(w.state, { recursive: true });
    assert.equal((await w.py('job')).state, 'none');
    fs.cpSync(path.join(EXAMPLES, 'wallpaper-shuffle'), path.join(w.state, 'widgets', 'wallpaper-shuffle'), { recursive: true }); // what `hatch widget open` does on the real server
    assert.deepEqual(await w.py('random', undefined, env), { ok: true });
    let j; for (let i = 0; i < 100; i++) { j = await w.py('job'); if (j.state !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
    assert.equal(j.state, 'done', JSON.stringify(j));
    assert.match(w.log(), /^widget open wallpaper-shuffle --state /m);
    assert.match(w.log(), /^set background \S+ --state /m);
    assert.deepEqual(fs.readFileSync(path.join(w.bin, 'set.img')).subarray(0, 2), Buffer.from([0xff, 0xd8]));
  } finally { srv.close(); }
  // the widget copy is missing and the stub cannot make it: a readable failure
  const w2 = setup(); fs.mkdirSync(w2.state, { recursive: true });
  const r = await w2.py('random'); assert.equal(r.ok, false); assert.match(r.msg, /not installed/);
});

test('thumb: the current background as a data URL, empty when there is none', async () => {
  const w = setup(); fs.mkdirSync(w.state, { recursive: true });
  assert.deepEqual(await w.py('thumb'), { url: '' });
  fs.writeFileSync(path.join(w.state, 'background.png'), PNG);
  assert.equal((await w.py('thumb')).url, `data:image/png;base64,${PNG.toString('base64')}`);
});

test('clear and dismiss: hatch is told; dismiss writes the choice even when closing the window fails', async () => {
  const w = setup(); fs.mkdirSync(w.state, { recursive: true });
  await w.py('clear'); assert.match(w.log(), /^set background none --state /m);
  assert.equal(welcomeHidden(w.state), false);
  assert.deepEqual(await w.py('dismiss'), { ok: true });
  assert.equal(welcomeHidden(w.state), true); assert.match(w.log(), /^widget close welcome --state /m);
  const w2 = setup(); fs.mkdirSync(w2.state, { recursive: true });
  const none = path.join(w2.bin, 'empty'); fs.mkdirSync(none);
  const r = await run(PY, [path.join(w2.dir, 'welcome.py'), w2.state, EXAMPLES, 'dismiss'], { env: { ...process.env, PATH: none } });
  assert.deepEqual(JSON.parse(r.stdout), { ok: true }); assert.equal(welcomeHidden(w2.state), true);
});

test('resetWelcome removes the choice and says whether there was one', () => {
  const dir = tmp(); assert.equal(resetWelcome(dir), false);
  fs.writeFileSync(path.join(dir, 'welcome-hidden'), 'x'); assert.equal(resetWelcome(dir), true); assert.equal(welcomeHidden(dir), false);
});

test('server: opens the Welcome widget on start only when asked, and not after "Don\'t show again"', async () => {
  const plain = await startHatch();
  try { assert.equal(plain.hatch.state.getPanel('w-welcome'), undefined, 'tests and embedders start without it'); } finally { await plain.close(); }
  const mk = async (hide) => {
    const dir = tmp(); const stateDir = path.join(dir, '.hatch'); fs.mkdirSync(stateDir, { recursive: true });
    if (hide) fs.writeFileSync(path.join(stateDir, 'welcome-hidden'), 'x');
    const hatch = createHatch({ stateDir, host: '127.0.0.1', port: 0, attach: ['cat'], cwd: dir, findBin: () => null, welcome: true });
    await hatch.listen(); return hatch;
  };
  const a = await mk(false);
  try {
    const p = a.state.getPanel('w-welcome'); assert.ok(p, 'opened'); assert.equal(p.type, 'widget');
    const src = a.state.widgetMeta('welcome').sources.find((s) => s.name === 'status');
    assert.ok(src, 'copied into the state dir with its sources');
  } finally { await a.close(); }
  const b = await mk(true);
  try { assert.equal(b.state.getPanel('w-welcome'), undefined); } finally { await b.close(); }
});

test('center: a widget.json "center" (or the option) is kept on the window until it is moved', async () => {
  const h = await startHatch();
  try {
    const p = await h.call('POST', '/api/examples/welcome/open', {});
    assert.equal(p.data.center, true);
    const moved = await h.call('PATCH', `/api/panels/${p.data.id}`, { x: 10, y: 10 });
    assert.equal(moved.data.center, undefined); assert.equal(moved.data.x, 10);
    const q = await h.call('POST', '/api/examples/clock/open', { center: true });
    assert.equal(q.data.center, true);
  } finally { await h.close(); }
});

test('{{examples}} in a widget source is the shipped examples folder (quoted)', async () => {
  const h = await startHatch();
  try {
    await h.call('POST', '/api/examples/welcome/open', {});
    const r = await h.call('POST', '/api/call', { widget: 'welcome', source: 'status' });
    assert.equal(r.status, 200); assert.equal(typeof r.data.value.json?.background, 'boolean', JSON.stringify(r.data));
  } finally { await h.close(); }
});

test('hatch welcome opens the window once; --reset only clears the choice; hatch help lists it', async () => {
  const h = await startHatch();
  const env = { ...process.env, HATCH_STATE: h.stateDir, HATCH_URL: h.base, HATCH_WORKSPACE: '' };
  delete env.HATCH_WORKSPACE;
  try {
    fs.writeFileSync(path.join(h.stateDir, 'welcome-hidden'), 'x');
    const open = await run(process.execPath, [CLI, 'welcome', '--state', h.stateDir], { env });
    assert.match(open.stdout, /welcome open as w-welcome/); assert.ok(h.hatch.state.getPanel('w-welcome'));
    assert.equal(welcomeHidden(h.stateDir), true, 'opening does not touch the choice');
    const reset = await run(process.execPath, [CLI, 'welcome', '--reset', '--state', h.stateDir], { env });
    assert.match(reset.stdout, /cleared/); assert.equal(welcomeHidden(h.stateDir), false);
    assert.match((await run(process.execPath, [CLI, 'welcome', '--reset', '--state', h.stateDir], { env })).stdout, /nothing to reset/);
    assert.match((await run(process.execPath, [CLI, 'help'], { env })).stdout, /welcome \[--reset\]/);
  } finally { await h.close(); }
});
