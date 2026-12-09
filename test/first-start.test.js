// First-start questions: host name helper, file writing, no prompt when non-interactive or already answered, background reroll.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, PNG } from './helpers.js';
import { normalizeHost, writeAllowedHosts, askAllowedHost, askBackground, readHosts } from '../src/first-start.js';

const answers = (list) => { const asked = []; const it = list[Symbol.iterator](); return { asked, ask: async (q) => { asked.push(q); const n = it.next(); if (n.done) throw new Error('asked too often'); return n.value; } }; };
const quiet = () => {};

test('normalizeHost: accepts names, wildcards and URLs; rejects junk and IPs', () => {
  assert.equal(normalizeHost(' Box.Example.com '), 'box.example.com');
  assert.equal(normalizeHost('https://Box.example.com:7070/x'), 'box.example.com');
  assert.equal(normalizeHost('*.example.com'), '*.example.com');
  for (const bad of ['', 'a b', 'under_score.com', '-x.com', '10.0.0.1', '[::1]', 'a..b']) assert.throws(() => normalizeHost(bad), undefined, bad);
});

test('writeAllowedHosts: file Hatch reads, never overwrites, skip leaves a comment only', () => {
  const dir = path.join(tmp(), 'state');
  writeAllowedHosts(dir, 'Box.example.com');
  assert.deepEqual(readHosts(dir), ['box.example.com']);
  assert.throws(() => writeAllowedHosts(dir, 'other.example.com'), { code: 'EEXIST' });
  const d2 = path.join(tmp(), 'state'); writeAllowedHosts(d2, null);
  assert.deepEqual(readHosts(d2), []); assert.ok(fs.existsSync(path.join(d2, 'allowed-hosts')));
});

test('askAllowedHost: non-interactive and existing file never ask', async () => {
  const dir = tmp(); const a = answers([]);
  assert.equal(await askAllowedHost({ dir, ask: a.ask, tty: false, log: quiet }), null);
  assert.equal(fs.existsSync(path.join(dir, 'allowed-hosts')), false);
  writeAllowedHosts(dir, 'x.example.com');
  assert.equal(await askAllowedHost({ dir, ask: a.ask, tty: true, log: quiet }), null);
  assert.equal(a.asked.length, 0);
});

test('askAllowedHost: invalid input asks again, valid is written, skip is remembered', async () => {
  const dir = tmp(); const a = answers(['not valid!', 'Box.example.com']);
  assert.equal(await askAllowedHost({ dir, ask: a.ask, tty: true, log: quiet }), 'box.example.com');
  assert.deepEqual(readHosts(dir), ['box.example.com']);
  const d2 = tmp(); const b = answers(['']);
  assert.equal(await askAllowedHost({ dir: d2, ask: b.ask, tty: true, log: quiet }), null);
  assert.equal(await askAllowedHost({ dir: d2, ask: b.ask, tty: true, log: quiet }), null); // second start: not asked
  assert.equal(b.asked.length, 1);
});

test('hatch-server serve with no terminal starts without asking (and writes no allowed-hosts)', () => {
  const home = tmp(); const state = path.join(home, 's');
  fs.mkdirSync(state);
  const r = spawnSync(process.execPath, [new URL('../bin/hatch-server.js', import.meta.url).pathname, 'serve', '--port', '0', '--state', state, '--yes'], { input: '', timeout: 1500, env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.ok(!/Host name you will open/.test(r.stdout + r.stderr));
  assert.equal(fs.existsSync(path.join(state, 'allowed-hosts')), false);
});

const fakeDownload = (dir) => { let n = 0; const made = []; return { made, download: async () => { const f = path.join(dir, `img${++n}.png`); fs.writeFileSync(f, Buffer.concat([PNG, Buffer.from([n])])); made.push(f); return f; } }; };

test('askBackground: non-interactive, existing background or earlier answer never ask', async () => {
  const dir = tmp(); const scratch = tmp(); const d = fakeDownload(scratch); const a = answers([]);
  assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: false, log: quiet }), null);
  fs.writeFileSync(path.join(dir, 'background.png'), PNG);
  assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: true, log: quiet }), null);
  fs.rmSync(path.join(dir, 'background.png'));
  fs.writeFileSync(path.join(dir, 'background-asked'), 'x');
  assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: true, log: quiet }), null);
  assert.equal(a.asked.length, 0); assert.equal(d.made.length, 0);
});

test('askBackground: reroll until accepted sets the last image and cleans up', async () => {
  const dir = tmp(); const scratch = tmp(); const d = fakeDownload(scratch); const a = answers(['y', 'r', 'r', '']);
  assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: true, log: quiet, preview: quiet }), 'set');
  assert.equal(d.made.length, 3);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'background.png')), Buffer.concat([PNG, Buffer.from([3])]));
  assert.deepEqual(fs.readdirSync(scratch), []);
});

test('askBackground: declining (at the first question or after a download) is remembered', async () => {
  for (const list of [['n'], ['', 'n']]) {
    const dir = tmp(); const d = fakeDownload(tmp()); const a = answers(list);
    assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: true, log: quiet, preview: quiet }), 'skipped');
    assert.equal(await askBackground({ dir, ask: a.ask, download: d.download, tty: true, log: quiet }), null);
    assert.equal(fs.existsSync(path.join(dir, 'background.png')), false);
  }
});

test('askBackground: a failed download is reported and not recorded (asked again next start)', async () => {
  const dir = tmp(); const a = answers(['']); const lines = [];
  assert.equal(await askBackground({ dir, ask: a.ask, download: async () => { throw new Error('offline'); }, tty: true, log: (m) => lines.push(m) }), 'failed');
  assert.ok(lines.some((l) => /offline/.test(l)));
  assert.equal(fs.existsSync(path.join(dir, 'background-asked')), false);
});

test('shuffleDownload: the shipped Wallpaper shuffle backend fetches into a scratch dir, not the widget data/', async () => {
  const http = await import('node:http');
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 4, 56, 7, 128, 1, 1, 0x11, 0]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), sof, Buffer.alloc(40000, 7), Buffer.from([0xff, 0xd9])]);
  const srv = http.createServer((req, res) => { if (req.url.includes('/id/')) return res.end('{}'); res.writeHead(200, { 'content-type': 'image/jpeg', 'picsum-id': '7' }); res.end(jpg); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const old = { ...process.env };
  Object.assign(process.env, { WALLPAPER_PICSUM: `http://127.0.0.1:${srv.address().port}/picsum`, WALLPAPER_SOURCES: 'picsum', WALLPAPER_BACKOFF: '0', WALLPAPER_TIMEOUT: '3' });
  try {
    const { shuffleDownload } = await import('../src/first-start.js');
    const scratch = tmp(); const file = await shuffleDownload(scratch);
    assert.ok(file.startsWith(scratch)); assert.deepEqual(fs.readFileSync(file).subarray(0, 2), Buffer.from([0xff, 0xd8]));
    await assert.rejects(shuffleDownload(tmp(), { script: '/nonexistent.py' }), /download/);
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); srv.close(); }
});
