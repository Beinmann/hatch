import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHatch, waitFor } from './helpers.js';

const HATCH = fileURLToPath(new URL('../bin/hatch-server.js', import.meta.url));
const upgradeStatus = (port, token, pathName) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${pathName} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nx-token: ${token}\r\n\r\n`));
  let buf = ''; s.on('data', (d) => { buf += d; if (buf.includes('\r\n')) { s.destroy(); resolve(buf.split('\r\n')[0]); } }); s.on('close', () => resolve(buf.split('\r\n')[0] || 'closed')); setTimeout(() => { s.destroy(); resolve(buf.split('\r\n')[0] || 'timeout'); }, 2000);
});

test('rotating the token ends streams opened with the old one; a leftover view token in config.json grants nothing', async () => {
  const h = await startHatch();
  try {
    const cfgFile = path.join(h.stateDir, 'config.json'); const view = 'v'.repeat(32);
    fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), viewToken: view }));
    assert.equal((await fetch(`${h.base}/api/health`, { headers: { 'x-token': view } })).status, 401, 'the removed watch-only token is not a login');
    const ctl = new AbortController(); const res = await fetch(`${h.base}/api/events`, { headers: { 'x-token': h.hatch.token }, signal: ctl.signal }); let ended = false;
    (async () => { try { for await (const _ of res.body) { void _; } } catch { /* aborted */ } ended = true; })();
    await new Promise((r) => setTimeout(r, 300));
    spawnSync('node', [HATCH, 'rotate-token', '--state', h.stateDir]);
    await waitFor(() => ended, 9000); ctl.abort();
  } finally { await h.close(); }
});
test('client log: control characters are stripped (no forged lines or escape codes)', async () => {
  const h = await startHatch();
  try {
    await h.call('POST', '/api/clientlog', { message: 'x\n2026-01-01T00:00:00Z hatch fake line\u001b]52;c;AAAA\u0007', source: 'a\nb', line: 1, agent: 'u\r\na' });
    const text = fs.readFileSync(path.join(h.stateDir, 'log', 'server.log'), 'utf8');
    assert.doesNotMatch(text, /\u001b/); const ours = text.split('\n').filter((l) => l.includes('client error')); assert.equal(ours.length, 1, 'one log line, however many newlines were sent');
    assert.ok(!text.split('\n').some((l) => l.startsWith('2026-01-01T00:00:00Z hatch fake line')), 'no forged line');
  } finally { await h.close(); }
});

