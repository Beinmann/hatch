import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPresenter, setPresenter, PresenterError, DEFAULT_ZOOM } from '../src/presenter.js';
import { startHatch, readSse, tmp } from './helpers.js';

const UI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));
const cli = (args, state) => new Promise((resolve) => {
  const p = spawn('node', [UI, '--state', state, ...args], { env: { ...process.env, HATCH_STATE: '', HATCH_URL: '', HATCH_PLAN: '', HATCH_WORKSPACE: '' } });
  let stdout = ''; let stderr = ''; p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});

test('presenter.json: off by default, on/off/toggle keep the zoom, bad values are refused, bad files warn and mean off', () => {
  const dir = tmp();
  assert.deepEqual(readPresenter(dir), { on: false, zoom: DEFAULT_ZOOM });
  assert.deepEqual(setPresenter(dir, true), { on: true, zoom: DEFAULT_ZOOM });
  assert.deepEqual(setPresenter(dir, 'toggle'), { on: false, zoom: DEFAULT_ZOOM });
  assert.deepEqual(setPresenter(dir, true, '1.5'), { on: true, zoom: 1.5 });
  assert.deepEqual(setPresenter(dir, false), { on: false, zoom: 1.5 }, 'the zoom is kept for next time');
  for (const bad of [0.5, 4, 'big', NaN]) assert.throws(() => setPresenter(dir, true, bad), PresenterError, String(bad));
  assert.throws(() => setPresenter(dir, 'maybe'), PresenterError);
  assert.deepEqual(readPresenter(dir), { on: false, zoom: 1.5 }, 'a refused value changes nothing');
  fs.writeFileSync(path.join(dir, 'presenter.json'), '{oops'); assert.match(readPresenter(dir).problem, /not valid JSON/); assert.equal(readPresenter(dir).on, false);
  fs.writeFileSync(path.join(dir, 'presenter.json'), '{"on":true,"zoom":99}'); const r = readPresenter(dir); assert.equal(r.on, true); assert.equal(r.zoom, DEFAULT_ZOOM); assert.match(r.problem, /zoom/);
});

test('presenter API: toggles, never touches transparency.json or fx.json, shows in the snapshot, survives a restart', async () => {
  const h = await startHatch();
  try {
    fs.writeFileSync(path.join(h.stateDir, 'transparency.json'), '{"percent":55}'); fs.writeFileSync(path.join(h.stateDir, 'fx.json'), '{"effect":"rain"}');
    const before = ['transparency.json', 'fx.json'].map((f) => fs.readFileSync(path.join(h.stateDir, f), 'utf8'));
    assert.deepEqual((await h.call('GET', '/api/presenter')).data, { on: false, zoom: DEFAULT_ZOOM });
    assert.deepEqual((await h.call('POST', '/api/presenter', {})).data, { on: true, zoom: DEFAULT_ZOOM }, 'an empty body toggles');
    const sse = await readSse(`${h.base}/api/events`, { 'x-token': h.hatch.token }, (ev) => ev.some((e) => e.event === 'snapshot'));
    assert.deepEqual(JSON.parse(sse.find((e) => e.event === 'snapshot').data).presenter, { on: true, zoom: DEFAULT_ZOOM });
    assert.deepEqual((await h.call('POST', '/api/presenter', { on: true, zoom: 1.5 })).data, { on: true, zoom: 1.5 });
    assert.equal((await h.call('POST', '/api/presenter', { zoom: 9 })).status, 400);
    assert.equal((await h.call('POST', '/api/presenter', { on: 'sometimes' })).status, 400);
    assert.deepEqual((await h.call('POST', '/api/presenter', { on: false })).data, { on: false, zoom: 1.5 });
    assert.deepEqual(['transparency.json', 'fx.json'].map((f) => fs.readFileSync(path.join(h.stateDir, f), 'utf8')), before, 'the saved settings are never rewritten');
  } finally { await h.close(); }
});

test('presenter mode on disk is still on after a server restart', async () => {
  const h = await startHatch();
  try { await h.call('POST', '/api/presenter', { on: true, zoom: 1.4 }); } finally { await h.close(); }
  const h2 = await startHatch({ stateDir: h.stateDir });
  try { assert.deepEqual((await h2.call('GET', '/api/presenter')).data, { on: true, zoom: 1.4 }); } finally { await h2.close(); }
});

test('hatch presenter: toggle by default, on/off/status, --zoom, refuses bad input', async () => {
  const h = await startHatch(); const dir = h.stateDir;
  try {
  assert.match((await cli(['presenter', 'status'], dir)).stdout, /presenter mode off/);
  assert.match((await cli(['presenter'], dir)).stdout, /presenter mode on \(zoom 1.25\)/);
  assert.deepEqual(readPresenter(dir), { on: true, zoom: 1.25 });
  assert.match((await cli(['presenter', 'off'], dir)).stdout, /off/);
  assert.match((await cli(['presenter', 'on', '--zoom', '1.6', '--json'], dir)).stdout, /"zoom": 1.6/);
  const bad = await cli(['presenter', 'on', '--zoom', '7'], dir); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /zoom/);
  const bad2 = await cli(['presenter', 'maybe'], dir); assert.notEqual(bad2.status, 0);
  assert.deepEqual(readPresenter(dir), { on: true, zoom: 1.6 });
  } finally { await h.close(); }
});
