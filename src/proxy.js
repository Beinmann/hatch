// Reverse proxy to the box's own localhost: /proxy/PORT/path -> http://127.0.0.1:PORT/path (HTTP and WebSocket upgrade).
// Why: an iframe's URL is loaded by the BROWSER, where `localhost` means the user's own machine. Through the proxy a dev
// server that listens only on the box's localhost becomes reachable. Limits: root-absolute URLs in HTML (src="/x") are
// rewritten, but URLs built in JavaScript are not; servers that need their own origin may not work. Access is
// limited to 127.0.0.1 and requires the Hatch token like everything else (the Hatch cookie is not forwarded).
// Isolation: whatever a local app serves is untrusted for Hatch. Every proxied response carries a CSP `sandbox` (opaque origin), so a script
// in the app cannot use Hatch's cookie or API. A sandboxed page sends no cookie, so a page handed out under /proxy/PORT/ gets a per-load
// secret: its sub-resources, redirects and WebSocket go to /proxy-r/SECRET/PORT/..., where the secret in the path is the credential
// (same idea as hosted pages, see host-secrets.js). Limits: the app has no cookies/localStorage of its own, and URLs built in JavaScript
// from a root-absolute path ("/api/x") are not rewritten.
import http from 'node:http';
import net from 'node:net';
import { injectBase } from './host-inject.js';

const RE = /^\/proxy\/(\d{1,5})(\/.*)?$/;
const RES_RE = /^\/proxy-r\/([a-f0-9]{32})\/(\d{1,5})(\/.*)?$/;
export const SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';

/** Parses a request path. Returns { port, rest } or null. */
export function parseProxyPath(urlPath) {
  const m = RE.exec(urlPath);
  if (!m) return null;
  const port = Number(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, rest: m[2] || '/' };
}

/** /proxy-r/SECRET/PORT/path -> { secret, port, rest } or null. */
export function parseProxyResPath(urlPath) {
  const m = RES_RE.exec(urlPath);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { secret: m[1], port, rest: m[3] || '/' };
}

const stripHatchCookie = (c) => String(c || '').split(';').map((x) => x.trim()).filter((x) => x && !x.startsWith('hatch_token=') && !x.startsWith('hatch_session=')).join('; ');

function upstreamHeaders(req, port) {
  const h = { ...req.headers, host: `127.0.0.1:${port}` };
  delete h['x-token']; delete h.origin; delete h.referer;
  const cookie = stripHatchCookie(h.cookie); if (cookie) h.cookie = cookie; else delete h.cookie;
  return h;
}

/** Root-absolute src/href/action in HTML point at the proxy instead of at the Hatch root. */
export function rewriteHtml(html, port, prefix = `/proxy/${port}`) {
  return html.replace(/(\s(?:src|href|action|poster)\s*=\s*["'])\/(?!\/)/gi, `$1${prefix}/`);
}

export function rewriteLocation(loc, port, prefix = `/proxy/${port}`) {
  if (loc.startsWith('/') && !loc.startsWith('//')) return `${prefix}${loc}`;
  const m = new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}(/.*)?$`, 'i').exec(loc);
  return m ? `${prefix}${m[2] || '/'}` : loc;
}

/** Answers a CORS preflight for /proxy-r: the sandboxed page has an opaque origin, so every request it makes to its own app is cross-origin. */
export function answerPreflight(req, res) {
  res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE', 'access-control-allow-headers': req.headers['access-control-request-headers'] || '*', 'access-control-max-age': '600' });
  res.end();
}

/** `prefix` is where the app is mounted for the browser (default /proxy/PORT); `base` makes HTML relative URLs follow it (see the header). */
export function proxyHttp(req, res, { port, rest }, { selfPort, prefix = `/proxy/${port}`, base = false, cors = false } = {}) {
  const fail = (status, error) => { if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json' }); } res.end(JSON.stringify({ error })); };
  if (port === selfPort) return fail(400, 'refusing to proxy Hatch to itself');
  let mount = null; const pre = () => (mount ??= typeof prefix === 'function' ? prefix() : prefix); // a secret is only made for a response that needs one
  const headers = upstreamHeaders(req, port);
  headers['accept-encoding'] = 'identity'; // HTML is rewritten, so it must not arrive compressed
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: rest, headers }, (r) => {
    const out = { ...r.headers };
    delete out['x-frame-options']; // the whole point is to show it in a Hatch window
    const appCsp = out['content-security-policy'] ? String(out['content-security-policy']).replace(/frame-ancestors[^;]*;?/i, '') : '';
    out['content-security-policy'] = appCsp.trim() ? [appCsp, SANDBOX_CSP] : SANDBOX_CSP; // the app's own policy stays, ours is added
    out['referrer-policy'] = 'no-referrer'; out['x-content-type-options'] = 'nosniff';
    if (cors) out['access-control-allow-origin'] = '*'; else delete out['access-control-allow-origin']; // the sandboxed page needs it; nothing else does
    delete out['access-control-allow-credentials'];
    if (out.location) out.location = rewriteLocation(out.location, port, pre());
    if (/^text\/html/i.test(out['content-type'] || '')) {
      const chunks = []; r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let body = Buffer.from(rewriteHtml(Buffer.concat(chunks).toString('utf8'), port, pre()));
        if (base) body = injectBase(body, `${pre()}${rest.split(/[?#]/)[0].replace(/[^/]*$/, '')}`).body;
        delete out['transfer-encoding']; out['content-length'] = body.length;
        res.writeHead(r.statusCode, out); res.end(body);
      });
      return;
    }
    res.writeHead(r.statusCode, out); r.pipe(res);
  });
  res.on('close', () => up.destroy()); // the browser left (iframe closed, long-poll or SSE aborted)
  up.on('error', (e) => fail(502, `nothing answered on 127.0.0.1:${port} (${e.code || e.message}). Is the dev server running on the box?`));
  req.pipe(up);
}

/** WebSocket (or any Upgrade) tunnel, so dev-server hot reload works through the proxy. */
export function proxyUpgrade(req, socket, head, { port, rest }) {
  const up = net.connect(port, '127.0.0.1');
  const headers = upstreamHeaders(req, port);
  up.on('connect', () => {
    up.write(`${req.method} ${rest} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    if (head?.length) up.write(head);
    socket.pipe(up); up.pipe(socket);
  });
  const end = () => { socket.destroy(); up.destroy(); };
  up.on('error', end); socket.on('error', end); up.on('close', end); socket.on('close', end);
}
