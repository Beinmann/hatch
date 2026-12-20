import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startHatch } from './helpers.js';
import { crossSiteReason } from '../src/csrf.js';

const form = (token) => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}` });
const sessionOf = async (h) => { const r = await fetch(`${h.base}/login`, form(h.hatch.token)); return `hatch_session=${/hatch_session=([a-f0-9]{64})/.exec(r.headers.get('set-cookie'))[1]}`; };
const raw = (port, text) => new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => s.write(text)); let out = ''; s.on('data', (d) => { out += d; }); s.on('close', () => resolve(out)); setTimeout(() => s.destroy(), 800); });

test('crossSiteReason: same-origin and header-less requests pass, foreign ones do not', () => {
  const r = (method, headers) => crossSiteReason({ method, headers: { host: 'localhost:7070', ...headers } });
  assert.equal(r('GET', { 'sec-fetch-site': 'cross-site' }), null, 'GET is safe');
  assert.equal(r('POST', {}), null, 'CLI: no browser headers');
  assert.equal(r('POST', { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:7070' }), null);
  assert.match(r('POST', { 'sec-fetch-site': 'same-site' }), /refused/);
  assert.match(r('POST', { origin: 'http://localhost:3000' }), /refused/);
  assert.match(r('POST', { origin: 'null' }), /refused/);
});

test('API: a cookie request from another port or as text/plain is refused; the same-origin JSON request works', async () => {
  const h = await startHatch();
  try {
    const cookie = await sessionOf(h);
    const ok = await fetch(`${h.base}/api/panels`, { method: 'POST', headers: { cookie, origin: h.base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{"type":"note","title":"x"}' });
    assert.notEqual(ok.status, 403); assert.notEqual(ok.status, 415);
    const sib = await fetch(`${h.base}/api/runs`, { method: 'POST', headers: { cookie, origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' }, body: '{"command":"true"}' });
    assert.equal(sib.status, 403);
    const site = await fetch(`${h.base}/api/runs`, { method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }, body: '{"command":"true"}' });
    assert.equal(site.status, 403);
    const plain = await fetch(`${h.base}/api/runs`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{"command":"true"}' });
    assert.equal(plain.status, 415, 'a cookie-only text/plain body is not parsed as JSON');
    const cli = await h.call('POST', '/api/panels', '{"type":"note","title":"y"}', { 'content-type': 'text/plain' });
    assert.notEqual(cli.status, 415, 'the x-token header (CLI, MCP) is not affected');
  } finally { await h.close(); }
});

test('a malformed URL gives 400 without a stack in the log; a proxy upgrade from a foreign origin is refused', async () => {
  const h = await startHatch();
  try {
    const out = await raw(h.port, `GET // HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nConnection: close\r\n\r\n`);
    assert.match(out, /^HTTP\/1\.1 400/);
    const up = await raw(h.port, `GET /proxy/9/ HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: http://localhost:3000\r\nx-token: ${h.hatch.token}\r\n\r\n`);
    assert.match(up, /403/);
    const bad = await raw(h.port, `GET //x HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    assert.match(bad, /403|400/);
    let log = ''; try { log = (await import('node:fs')).readFileSync(`${h.stateDir}/log/server.log`, 'utf8'); } catch { /* none */ }
    assert.doesNotMatch(log, /\n\s+at /, 'no stack trace');
  } finally { await h.close(); }
});
