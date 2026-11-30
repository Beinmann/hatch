import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHatch, tmp } from './helpers.js';
import { parseDuration, cleanLabel, timerFileName, TimerError } from '../src/timers.js';

const UI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));
const HOME = tmp();
const cli = (args, state) => new Promise((resolve) => {
  const p = spawn('node', [UI, '--state', state, ...args], { cwd: HOME, env: { ...process.env, HOME, HATCH_STATE: '', HATCH_WORKSPACE: '' } });
  let stdout = ''; let stderr = ''; p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});
const timerWins = async (h) => (await h.call('GET', '/api/panels')).data.filter((p) => p.type === 'widget' && /^timer(-\d+)?$/.test(p.props.name));
const files = (h, name) => fs.readdirSync(path.join(h.stateDir, 'widgets', name, 'data')).filter((f) => f.endsWith('.t'));

test('parseDuration reads the forms the widget accepts and refuses the rest', () => {
  assert.equal(parseDuration('5m'), 300e3); assert.equal(parseDuration('1h30'), 5400e3); assert.equal(parseDuration('90s'), 90e3);
  assert.equal(parseDuration('1h 5m 10s'), 3910e3); assert.equal(parseDuration('25:00'), 1500e3); assert.equal(parseDuration('1:30:00'), 5400e3); assert.equal(parseDuration('10'), 600e3);
  for (const bad of ['', 'soon', '0s', '100h', '5x']) assert.throws(() => parseDuration(bad), TimerError, bad);
  assert.equal(cleanLabel('Pasta & rice!'), 'Pasta_rice');
  assert.match(timerFileName('tea', 60e3, 1000), /^a[a-z0-9]+\.60000\.1000\.61000\.r\.tea\.t$/);
});

test('POST /api/timers: each timer opens its own window with its own data; closing a window removes its copy', async () => {
  const h = await startHatch();
  try {
    const a = await h.call('POST', '/api/timers', { name: 'pasta', duration: '10m' });
    const b = await h.call('POST', '/api/timers', { name: 'tea', duration: '3m' });
    assert.equal(a.status, 200); assert.equal(a.data.combined, false); assert.equal(a.data.title, 'Timer: pasta');
    assert.notEqual(a.data.props.name, b.data.props.name);
    assert.equal((await timerWins(h)).length, 2);
    assert.match(files(h, a.data.props.name)[0], /\.600000\.\d+\.\d+\.r\.pasta\.t$/); assert.match(files(h, b.data.props.name)[0], /\.180000\.\d+\.\d+\.r\.tea\.t$/);
    assert.equal(files(h, a.data.props.name).length, 1, 'one timer per window');
    assert.equal((await h.call('POST', '/api/timers', { name: 'x', duration: 'soon' })).status, 400);
    assert.equal((await h.call('DELETE', `/api/panels/${a.data.id}`)).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!fs.existsSync(path.join(h.stateDir, 'widgets', a.data.props.name)), 'a closed timer window takes its copy along');
    assert.ok(fs.existsSync(path.join(h.stateDir, 'widgets', b.data.props.name)));
  } finally { await h.close(); }
});

test('combined mode: the setting (or the request) puts timers into one shared Timer window', async () => {
  const h = await startHatch();
  try {
    assert.deepEqual((await h.call('GET', '/api/timers/mode')).data, { combine: false });
    assert.equal((await h.call('PUT', '/api/timers/mode', { combine: 'yes' })).status, 400);
    assert.equal((await h.call('PUT', '/api/timers/mode', { combine: true })).status, 200);
    const a = await h.call('POST', '/api/timers', { name: 'a', duration: '5m' });
    const b = await h.call('POST', '/api/timers', { name: 'b', duration: '6m' });
    assert.equal(a.data.combined, true); assert.equal(b.data.id, a.data.id); assert.equal((await timerWins(h)).length, 1);
    assert.deepEqual(files(h, 'timer').length, 2);
    const c = await h.call('POST', '/api/timers', { name: 'c', duration: '1m', combine: false });
    assert.equal(c.data.combined, false, 'an explicit separate request beats the setting');
    assert.equal((await timerWins(h)).length, 2);
    await h.call('PUT', '/api/timers/mode', { combine: false });
    assert.equal((await h.call('POST', '/api/timers', { name: 'd', duration: '1m' })).data.combined, false);
  } finally { await h.close(); }
});

test('hatch timer CLI: starts named timers, set timer-windows switches the mode, bad input is refused', async () => {
  const h = await startHatch();
  try {
    let r = await cli(['timer', 'pasta', '10m'], h.stateDir); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /timer pasta started .* its own window/);
    r = await cli(['timer', 'tea', '3m', '--combine'], h.stateDir); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /shared Timer window/);
    r = await cli(['set', 'timer-windows', 'combined'], h.stateDir); assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.stateDir, 'timers.json'), 'utf8')), { combine: true });
    r = await cli(['timer', 'soup', '1h30'], h.stateDir); assert.match(r.stdout, /shared Timer window/);
    r = await cli(['set', 'timer-windows', 'separate'], h.stateDir); assert.equal(r.status, 0, r.stderr);
    r = await cli(['timer', 'pasta'], h.stateDir); assert.notEqual(r.status, 0); assert.match(r.stderr, /usage: timer NAME DURATION/);
    r = await cli(['timer', 'pasta', 'soon'], h.stateDir); assert.notEqual(r.status, 0); assert.match(r.stderr, /cannot read the duration/);
    r = await cli(['set', 'timer-windows', 'both'], h.stateDir); assert.notEqual(r.status, 0);
  } finally { await h.close(); }
});
