// Cross-site request protection. The session cookie is SameSite=Strict, but "same site" ignores ports, so a page served from
// another port of the same host (a dev server, a hostile local page) could still send a state-changing request with the cookie.
// Browsers always add Sec-Fetch-Site and/or Origin to such requests; the CLI, MCP and scripts (x-token header) send neither.
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Returns an error message when a browser request must be refused, or null. `proxy`: the request is for /proxy/PORT (sandboxed apps send Origin: null). */
export function crossSiteReason(req, { proxy = false, upgrade = false } = {}) {
  if (SAFE.has(req.method) && !upgrade) return null;
  const site = String(req.headers['sec-fetch-site'] || '');
  const origin = req.headers.origin;
  if (proxy) { // proxied apps run in an opaque origin ("null"); only a named foreign origin is refused
    if (origin && origin !== 'null' && !originMatchesHost(origin, req.headers.host)) return `cross-origin request refused (Origin ${String(origin).slice(0, 80)})`;
    return null;
  }
  if (site && site !== 'same-origin' && site !== 'none') return `cross-site request refused (Sec-Fetch-Site: ${site.slice(0, 20)})`;
  if (origin !== undefined && !originMatchesHost(origin, req.headers.host)) return `cross-origin request refused (Origin ${String(origin).slice(0, 80)})`;
  return null;
}

function originMatchesHost(origin, host) {
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === String(host).toLowerCase(); } catch { return false; }
}

/** A browser that carries only the cookie must send JSON as application/json (a text/plain "simple" request needs no CORS preflight). */
export const isJsonType = (ct) => /^application\/(json|[\w.+-]+\+json)\s*(;|$)/i.test(String(ct || ''));
