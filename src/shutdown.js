// Last-resort process handlers for hatch-server.

let uncaught = 0;
/** How many uncaught errors this process has seen (shown by /api/health and `hatch doctor`). */
export const uncaughtCount = () => uncaught;

/**
 * An error nobody caught (a throw in a timer, bus or fs-watch callback) must not take the panels and runs down with it:
 * log it with its stack and keep serving. The routes, pty, runs, proxy and SSE already catch their own errors; this
 * is only the net under them. But a server that keeps failing may be in a corrupt state, so `limit` errors within `windowMs`
 * make it log loudly and exit (code 70), and the daemon or service manager starts it again cleanly.
 */
export function installCrashHandlers(proc = process, log = (m) => console.error(m), { limit = 5, windowMs = 60000, exit = (c) => process.exit(c), now = Date.now } = {}) {
  const stamps = [];
  const show = (what, e) => {
    uncaught++; const t = now(); stamps.push(t); while (stamps.length && t - stamps[0] > windowMs) stamps.shift();
    const again = stamps.length >= limit;
    log(`hatch-server: ${what} (${again ? `${stamps.length} in ${Math.round(windowMs / 1000)} s: exiting so it can restart cleanly` : 'the server keeps running'}): ${e && e.stack ? e.stack : String(e)}`);
    if (again) exit(70);
  };
  proc.on('uncaughtException', (e) => show('uncaught exception', e));
  proc.on('unhandledRejection', (e) => show('unhandled promise rejection', e));
}

/**
 * The SIGINT/SIGTERM handler: close the server, then exit. If close() hangs or throws, exit anyway after `timeoutMs`
 * (code 1) so a stuck shutdown cannot ignore the signal.
 */
export function createStop(close, { timeoutMs = 5000, exit = (c) => process.exit(c), log = (m) => console.error(m) } = {}) {
  let stopping = false;
  return async () => {
    if (stopping) return; stopping = true;
    const timer = setTimeout(() => { log(`hatch-server: shutdown did not finish within ${timeoutMs} ms, exiting anyway`); exit(1); }, timeoutMs);
    try { await close(); clearTimeout(timer); exit(0); }
    catch (e) { clearTimeout(timer); log(`hatch-server: error while shutting down: ${e && e.stack ? e.stack : e}`); exit(1); }
  };
}
