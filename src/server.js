// HTTP server: static files, token check, the terminal bridge, the SSE event hub and the file-backed APIs.
// Every write goes to the state dir (src/state.js); events to the browser come from its watcher, so the CLI,
// the API and hand edits all take the same path.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createBus } from './events.js';
import { createState, loadConfig, saveConfig, layout, atomicWrite, NAME_RE } from './state.js';
import { createTerminal, TerminalError } from './terminal.js';
import { saveUpload, sniff, MIME, MAX_BYTES, UploadError } from './uploads.js';
import { createSources, checkSource, runOnce as runSourceOnce, ARG_RE, ANY_ARG_RE } from './sources.js';
import { createProcs } from './procs.js';
import { hostAllowed, readAllowedHostsFile, hostRefusedMessage } from './hosts.js';
import * as fsapi from './files.js';
import { resolvePageFile, PAGE_KEY_RE } from './pages.js'; // resolvePageFile also guards /host/ (hatch host)
import { pickEditor, vimRequest, which } from './editor.js';
import { createWatches, checkWatches } from './watches.js';
import { createSchedules, checkSchedules } from './schedules.js';
import { createRuns } from './runs.js';
import * as discover from './discover.js';
import { resolveBoardFile, boardFileMeta, boardWidgetName, defaultBoardFile, migrateOldDefault, listBoardFiles } from './board-file.js';
import { updateWidgets, widgetStatus, recordShipped, staleMessage, projectMeta, staleProjectCopies } from './update-widgets.js';
import * as gitapi from './git.js';
import { setPresenter, readPresenter, PresenterError } from './presenter.js';
import { setFx, readFx, FxError, EFFECTS } from './fx.js';
import { parseDuration, cleanLabel, writeTimer, readCombine, setCombine, TimerError } from './timers.js';
import { setWindowTransparency, TransparencyError } from './transparency.js';
import { welcomeHidden } from './welcome.js';
import { findBackground, setBackground, clearBackground, setMode, BackgroundError } from './background.js';
import * as wsapi from './workspaces.js';
import { createLimits } from './limits.js';
import { createAi } from './ai.js';
import { planPalette, runCommands, buildContext } from './ai-palette.js';
import { uncaughtCount } from './shutdown.js';
import { crossSiteReason, isJsonType } from './csrf.js';
import { parseProxyPath, parseProxyResPath, proxyHttp, proxyUpgrade, answerPreflight } from './proxy.js';
import { acquireLock } from './instance-guard.js';
import { createConfigGuard } from './config-guard.js';
import { createSessions } from './sessions.js';
import { createLimiter, clientKey } from './rate-limit.js';
import { loginPage, loginNeededPage, createCodes, looksLikeCode } from './login.js';
import { rotateTokenFile, readTokenAge, hasViewToken } from './token.js';
import { collectWarnings, outdatedWidgetNames } from './warnings.js';
import { createHostSecrets, HOST_SECRET_RE } from './host-secrets.js';
import { createScreenshots, findWidgetPanel } from './screenshots.js';
import { createActions } from './widget-actions.js';
import { injectBase, MAX_PAGE_BYTES } from './host-inject.js';

const PUBLIC = path.resolve(fileURLToPath(new URL('../public/', import.meta.url)));
export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.htm': 'text/html; charset=utf-8', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8', '.mmd': 'text/plain; charset=utf-8', '.LICENSE': 'text/plain; charset=utf-8' };
// The page itself: scripts only from our own files (no inline script, no eval), inline styles allowed (windows are positioned with
// style attributes), connections only back to this server, frames of anything (iframe windows are a feature), never framed by others.
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' http: https:; media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";
// HTML page windows (hatch open FILE.html): scripts, forms and popups allowed, but the sandbox keeps the page in an opaque origin
// (no cookie, no access to Hatch's API or page), also when someone opens the URL directly instead of in the iframe. Network access
// is not restricted: it is the user's own page. Popups inherit the sandbox.
const PAGE_WINDOW_CSP = "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'";
const WIDGET_CSP = "sandbox allow-scripts; default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'none'";

const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { throw new HttpError(404, 'not found'); } };
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0; let over = false;
    req.on('data', (c) => { n += c.length; if (over) return; if (n > limit) { over = true; chunks.length = 0; reject(new HttpError(413, `body is larger than ${Math.round(limit / 1024)} KB`)); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit = 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  // cookie-only callers are browsers: they must send application/json (CLI/MCP use the x-token header, which a cross-site page cannot add)
  if (!req.headers['x-token'] && req.headers.cookie && !isJsonType(req.headers['content-type'])) throw new HttpError(415, 'send the body as Content-Type: application/json');
  let v; try { v = JSON.parse(buf.toString('utf8')); } catch (e) { throw new HttpError(400, `invalid JSON body: ${e.message}`); }
  return v && typeof v === 'object' ? v : {}; // null, numbers and strings count as an empty body
}

const parseCookies = (h) => Object.fromEntries(String(h || '').split(';').map((c) => c.trim().split(/=(.*)/s).slice(0, 2)).filter(([k]) => k));
function tokenOk(given, token) {
  if (typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given); const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createHatch({ tmuxStatus = false, root = null, stateDir, port = 0, host = '127.0.0.1', session, cwd = process.cwd(), attach = null, tmuxBin = 'tmux', procRoot = '/proc', pollState = false, findBin = which, limitsProbe, configGuard: guardOpts, loginLimit, welcome = false } = {}) {
  stateDir = path.resolve(stateDir);
  fsapi.setRoot(root || process.env.HATCH_ROOT || null); // module-level: one Hatch per process
  const configWarnings = [];
  const cfg = loadConfig(stateDir, { session }, { warn: (message) => configWarnings.push(message) });
  const l = layout(stateDir);
  const allowedHosts = [...(cfg.allowedHosts || []), ...readAllowedHostsFile(stateDir, (m) => configWarnings.push(m))]; // kept apart from cfg: cfg is written back to config.json
  const logFile = path.join(l.log, 'server.log');
  const log = (m) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${m}\n`); } catch { /* logging must never break the server */ } };

  const configGuard = createConfigGuard({ stateDir, current: () => ({ port: cfg.port, host }), log, ...guardOpts }); // repairs port/host in config.json if another writer clobbers them
  const sessions = createSessions({ file: path.join(stateDir, 'sessions.json'), warn: (m) => log(m) }); // login sessions (src/sessions.js)
  const limiter = createLimiter(loginLimit); // failed token checks per client address (src/rate-limit.js)
  const codes = createCodes({ onBurn: () => log('login code invalidated after 5 wrong attempts; issue a new one with `hatch-server code`') }); // single-use login codes, memory only
  const hostSecrets = createHostSecrets(); // per-load secrets for hosted pages' sub-resources (src/host-secrets.js)
  let lock = null; // server.lock (src/instance-guard.js), taken on the first listen
  let state; // assigned below; the bus snapshot reads it lazily
  const migration = wsapi.migrate(stateDir); // first start with workspaces: wraps the existing layout and background as `main`
  const presence = new Map(); // cid -> workspace shown in that tab (in memory: a restart drops it, tabs report again)
  const presenceCounts = () => { const c = {}; for (const n of presence.values()) c[n] = (c[n] || 0) + 1; return c; };
  const screenshots = createScreenshots({ emit: (e, d, pick) => bus.emit(e, d, pick) });
  const widgetActions = createActions({ emit: (e, d, pick) => bus.emit(e, d, pick) });
  const bus = createBus((req) => ({ ...state.snapshot(), presence: presenceCounts(), info: info(), asks: [...asks.values()].filter((a) => a.answer === null).map(({ id, question, choices, freeText }) => ({ id, question, choices, freeText })) }), { log });
  // Opt-in (--tmux-status): the running progress step is mirrored into THIS session's tmux status line ("now: build (2/4)").
  let lastStatus = null;
  const mirrorStatus = (prog) => {
    if (!tmuxStatus || attach) return;
    const run = prog.steps.find((s) => s.status === 'running'); const done = prog.steps.filter((s) => s.status === 'done').length;
    const text = run ? `now: ${run.title.replace(/[#%\x00-\x1f]/g, ' ').slice(0, 40)} (${done}/${prog.steps.length}) ` : '';
    if (text === lastStatus) return;
    try { term.tmux(text ? ['set-option', '-t', cfg.session, 'status-right', `${text}| %H:%M `] : ['set-option', '-u', '-t', cfg.session, 'status-right']); lastStatus = text; } catch { /* the session may not exist yet: tried again on the next progress event */ }
  };
  const procs = createProcs({ cwd, log }); // long-lived widget processes (source kind "proc")
  state = createState(stateDir, { emit: (e, d) => { bus.emit(e, d); if (e === 'progress') mirrorStatus(d); if (e === 'panel' && d.action === 'removed' && d.panel?.type === 'widget') widgetWindowClosed(d.panel.props?.name); }, poll: pollState, log });
  for (const message of configWarnings) state.warn('config.json', message);
  if (migration.migrated && migration.backup) log(`workspaces: wrapped the existing state as workspace main; the previous state is kept in ${path.basename(migration.backup)}/ until you delete it`);
  const sources = createSources({ procRoot, procs });
  const gitClient = gitapi.createGit();
  const runs = createRuns({ cwd, notify: (n) => bus.emit('notify', n) });
  const schedules = createSchedules({ file: l.schedules, runs, cwd, notify: (n) => bus.emit('notify', n), warn: (m) => state.warn('schedules.json', m) });
  const clientLog = { stamps: [] }; const authFails = { stamps: [] };
  const asks = new Map(); // id -> { id, question, choices, freeText, answer, created }; in memory only: a restart drops open questions
  const baseUrl = () => `http://127.0.0.1:${server.address()?.port ?? cfg.port}`;
  const watches = createWatches({ file: l.watches, notify: (n) => bus.emit('notify', n), warn: (m) => state.warn('watches.json', m) });
  const extra = new Map(); // terminal windows: name -> terminal; with a command it runs directly in the pty (no tmux), else on its own tmux session (hatch-NAME)
  // Output of terminals nobody may be watching: a burst (not a clock redraw) tells the page another workspace wants attention.
  const activity = new Map(); // terminal name -> { bytes, at }
  const noteActivity = (name) => (buf) => {
    const a = activity.get(name) || { bytes: 0, at: 0 }; a.bytes += buf.length; activity.set(name, a);
    if (a.bytes >= 512 && Date.now() - a.at > 2000) { a.bytes = 0; a.at = Date.now(); bus.emit('activity', { terminal: name }); }
  };
  const closedTerms = new Set(); // main terminals of closed workspaces: a browser stream that reconnects must not start their tmux session again
  // Which workspace a terminal belongs to, and where its shell starts: a workspace's main terminal is `ws-<id>`; a terminal window
  // belongs to the workspace of its window (its own props.cwd, else the workspace's cwd, else the server's).
  const workspaceByTerminal = (name) => state.workspaces().find((w) => w.name !== 'main' && wsapi.terminalName(w) === name);
  const windowOfTerminal = (name) => state.listPanels().find((x) => x.type === 'terminal' && x.props?.name === name);
  const workspaceOfTerminal = (name) => workspaceByTerminal(name)?.name || windowOfTerminal(name)?.ws || 'main';
  const cwdOfTerminal = (name) => {
    const own = windowOfTerminal(name)?.props?.cwd; if (typeof own === 'string' && fs.existsSync(own)) return own;
    const w = state.workspaces().find((x) => x.name === workspaceOfTerminal(name));
    return typeof w?.cwd === 'string' && fs.existsSync(w.cwd) ? w.cwd : cwd;
  };
  const termFor = (name, cmd) => {
    if (closedTerms.has(name)) throw new HttpError(404, 'that workspace was closed');
    if (!NAME_RE.test(name)) throw new HttpError(400, 'terminal names are letters, digits, - and _');
    // HATCH_WORKSPACE tells `hatch` in that terminal which workspace it belongs to. It is refreshed on every call, and tmux
    // applies it to NEW windows of the session only (shells that are already running keep the value they started with).
    const env = { HATCH_URL: `http://127.0.0.1:${cfg.port}`, HATCH_STATE: stateDir, HATCH_WORKSPACE: workspaceOfTerminal(name) };
    if (!extra.has(name)) extra.set(name, createTerminal({ session: `${cfg.session}-${name}`, cwd: cwdOfTerminal(name), attach, tmuxBin, env, command: cmd, onOutput: cmd ? undefined : noteActivity(name) }));
    else extra.get(name).setEnv?.(env);
    return extra.get(name);
  };
  const term = createTerminal({ session: cfg.session, cwd, attach, tmuxBin, env: {}, onOutput: (b) => { watches.feed(b); noteActivity('@main')(b); } });
  // bootId changes on every server start: open pages compare it to notice a restart and reload (it is random, not a secret)
  const bootId = crypto.randomBytes(8).toString('hex');
  const info = () => ({ bootId, custom: { css: fs.existsSync(path.join(stateDir, 'custom.css')), js: fs.existsSync(path.join(stateDir, 'custom.js')) }, root: fsapi.getRoot(), version: VERSION, session: cfg.session, stateDir, uploadsDir: l.uploads, port: server.address()?.port ?? cfg.port, cwd, token: readTokenAge(stateDir) });

  // ---- static ----
  function serveFile(res, file, headers = {}, req = null) {
    let st;
    try { st = fs.statSync(file); if (!st.isFile()) throw new Error('not a file'); } catch { throw new HttpError(404, 'not found'); }
    try { fs.accessSync(file, fs.constants.R_OK); } catch { throw new HttpError(403, 'not readable by the server user'); }
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', ...headers });
    if (req?.method === 'HEAD') return res.end();
    pipeline(fs.createReadStream(file), res, () => { /* a failed or aborted transfer only ends this response */ });
  }
  const inside = (root, rel) => { const f = path.resolve(root, `.${path.sep}${rel}`); return f === root || f.startsWith(root + path.sep) ? f : null; };

  // ---- images by path ----
  function serveImage(res, p) {
    if (!path.isAbsolute(p)) throw new HttpError(400, 'path must be absolute');
    p = path.resolve(p); // "<uploads>/../../x.png" must not pass the uploads exemption below
    if (fsapi.getRoot() && !p.startsWith(l.uploads + path.sep) && path.dirname(p) !== stateDir) { try { fsapi.abs(p); } catch (e) { throw new HttpError(e.status || 403, e.message); } } // uploads stay viewable
    let fd;
    try {
      fd = fs.openSync(p, 'r');
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new HttpError(400, 'not a regular file');
      if (st.size > MAX_BYTES) throw new HttpError(413, 'image is too large');
      const head = Buffer.alloc(Math.min(st.size, 4096)); fs.readSync(fd, head, 0, head.length, 0);
      const ext = sniff(head);
      const svg = !ext && path.extname(p).toLowerCase() === '.svg' && /^\uFEFF?\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/i.test(head.toString('utf8'));
      if (!ext && !svg) throw new HttpError(415, 'not a PNG, JPEG, GIF, WebP or SVG image');
      const svgHeaders = svg ? { 'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'none'" } : {};
      res.writeHead(200, { ...svgHeaders, 'content-type': svg ? 'image/svg+xml' : MIME[ext], 'content-length': st.size, 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' });
      pipeline(fs.createReadStream(p, { fd, autoClose: true }), res, () => {});
      fd = undefined;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(e.code === 'ENOENT' ? 404 : 403, e.code === 'ENOENT' ? `no such file: ${p}` : `cannot read ${p}: ${e.code || e.message}`);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  function readCommands() {
    if (!fs.existsSync(l.commands)) return [];
    try {
      const v = JSON.parse(fs.readFileSync(l.commands, 'utf8'));
      if (!Array.isArray(v)) throw new Error('must be a JSON array');
      state.warn('commands.json', null);
      return v.filter((c) => c && typeof c.name === 'string' && typeof c.text === 'string').map((c) => ({ name: c.name, text: c.text, enter: c.enter !== false, ...(c.paste === true && { paste: true }) }));
    } catch (e) { state.warn('commands.json', `invalid: ${e.message}`); return []; }
  }

  // ---- widgets ----
  function widgetSource(name, srcName) {
    const meta = state.widgetMeta(name);
    if (!meta) throw new HttpError(404, `no widget ${name}`);
    const raw = (Array.isArray(meta.sources) ? meta.sources : []).find((s) => s?.name === srcName);
    if (!raw) throw new HttpError(404, `widget ${name} declares no source ${srcName}`);
    const c = checkSource(raw);
    if (c.error) throw new HttpError(400, c.error);
    // placeholders in exec commands: {{widget}} (this widget's folder name), {{session}} (tmux session), {{state}} (state dir), {{cwd}} (server dir); values are shell-quoted
    if (c.def.kind === 'proc') c.def.widget = name; // a process belongs to one widget window
    if (c.def.kind === 'exec' || c.def.kind === 'proc') { const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`; c.def.cmd = c.def.cmd.replaceAll('{{widget}}', () => q(name)).replaceAll('{{session}}', () => q(cfg.session)).replaceAll('{{state}}', () => q(stateDir)).replaceAll('{{examples}}', () => q(EXAMPLES.replace(/\/$/, ''))).replaceAll('{{cwd}}', () => q(cwd)); } // function replacers: a '$' in a path must not be read as a replacement pattern
    return c.def;
  }

  /** A closed window ends its processes. A widget marked "perWindow" (one copy per window, see openExample) also loses its
   *  folder, data included, so closing the window deletes what it kept. */
  function widgetWindowClosed(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) return;
    procs.kill(name);
    setImmediate(() => { if (state.widgetMeta(name)?.perWindow === true && state.widgetMeta(name)?.copyOf && !state.listPanels().some((q) => q.type === 'widget' && q.props?.name === name)) { fs.rmSync(path.join(l.widgets, name), { recursive: true, force: true }); state.rescan(); } });
  }
  /** One window per copy: every open of a "perWindow" example (widget.json) makes a fresh copy NAME-N with empty data/. */
  function openPerWindow(name, meta, windowOptions) {
    let n = 1; while (fs.existsSync(path.join(l.widgets, `${name}-${n}`))) n++;
    const copy = `${name}-${n}`; const src = path.join(EXAMPLES, name);
    fs.cpSync(src, path.join(l.widgets, copy), { recursive: true, filter: (f) => path.relative(src, f).split(path.sep)[0] !== 'data' });
    atomicWrite(path.join(l.widgets, copy, 'widget.json'), `${JSON.stringify({ ...meta, copyOf: name }, null, 2)}\n`);
    if (typeof windowOptions.before === 'function') windowOptions.before(path.join(l.widgets, copy, 'data'));
    const { before, ...panelOptions } = windowOptions; // eslint-disable-line no-unused-vars
    state.rescan(); return state.createPanel({ type: 'widget', props: { name: copy }, ...panelOptions });
  }
  /** `hatch timer NAME DURATION`: a running timer in its own window (default), or in the one shared Timer window when the
   *  setting (timers.json) or the request says combine. A shared window that is already open is reloaded to show it. */
  function startTimer(b) {
    let ms; try { ms = parseDuration(b?.duration); } catch (e) { if (e instanceof TimerError) throw new HttpError(400, e.message); throw e; }
    const label = cleanLabel(b?.name); const shown = label.replace(/_/g, ' ');
    const combine = typeof b?.combine === 'boolean' ? b.combine : readCombine(stateDir);
    const opts = {}; for (const key of ['ws', 'autoFocus', 'minimized']) if (b?.[key] !== undefined) opts[key] = b[key];
    if (!combine) {
      const win = openExample('timer', { ...opts, shared: false, title: shown ? `Timer: ${shown}` : undefined, before: (data) => writeTimer(data, label, ms) });
      return { ...win, combined: false };
    }
    const ws = opts.ws || 'main';
    let win = state.listPanels().find((q) => q.type === 'widget' && q.props?.name === 'timer' && (q.ws || 'main') === ws);
    if (!fs.existsSync(path.join(l.widgets, 'timer'))) fs.cpSync(path.join(EXAMPLES, 'timer'), path.join(l.widgets, 'timer'), { recursive: true });
    writeTimer(path.join(l.widgets, 'timer', 'data'), label, ms);
    state.rescan();
    if (win) state.bumpWidget('timer'); else win = state.createPanel({ type: 'widget', props: { name: 'timer' }, ...opts });
    return { ...win, combined: true };
  }

  const limits = createLimits({ probe: limitsProbe });
  const ai = createAi({ configFile: l.config, cwd, limits });
  let aiBusy = false; // one AI call at a time: a button cannot be spammed into a burst of model runs
  let calls = 0; const MAX_CALLS = 4;
  const subs = new Map(); // key -> { cids:Set, off }
  const byClient = new Map(); // cid -> Set of keys
  function subscribeKey(cid, key, widget, source, def) {
    let sub = subs.get(key);
    if (!sub) { sub = { cids: new Set(), off: null }; subs.set(key, sub); sub.off = sources.subscribe(def, (value, ts) => bus.emit('source', { widget, source, value, ts })); }
    sub.cids.add(cid); if (!byClient.has(cid)) byClient.set(cid, new Set()); byClient.get(cid).add(key);
  }
  function unsub(cid, key) {
    const sub = subs.get(key); byClient.get(cid)?.delete(key);
    if (!sub) return; sub.cids.delete(cid);
    if (!sub.cids.size) { sub.off(); subs.delete(key); }
  }
  const streamsOf = new Map(); // cid -> open /api/events streams (a reconnect overlaps the old, half-open one)
  const dropClient = (cid) => { if (presence.delete(cid)) bus.emit('presence', { counts: presenceCounts() }); for (const key of [...(byClient.get(cid) || [])]) unsub(cid, key); byClient.delete(cid); };

  function sse(req, res, subscribe) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const off = subscribe((value, ts) => res.write(`data: ${JSON.stringify({ value, ts })}\n\n`));
    const hb = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(hb); off(); });
  }

  function putWidget(name, body) {
    if (!NAME_RE.test(name)) throw new HttpError(400, 'widget names are letters, digits, - and _');
    const dir = path.join(l.widgets, name);
    const files = body?.files && typeof body.files === 'object' ? body.files : null;
    if (!files || typeof files['index.html'] !== 'string') throw new HttpError(400, 'body needs files: { "index.html": "<html>...", ... }');
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const f = inside(dir, rel);
      if (!f || typeof content !== 'string') throw new HttpError(400, `bad file entry ${rel}`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      atomicWrite(f, content);
    }
    if (body.meta && typeof body.meta === 'object') atomicWrite(path.join(dir, 'widget.json'), `${JSON.stringify(body.meta, null, 2)}\n`);
    state.rescan();
  }

  const readEditorPref = () => { try { return JSON.parse(fs.readFileSync(l.config, 'utf8')).editor; } catch { return undefined; } }; // read per call so a hand edit applies at once
  const sessionOk = (req) => sessions.check(parseCookies(req.headers.cookie).hatch_session);
  const isAuthed = (req) => sessionOk(req) || [req.headers['x-token'], parseCookies(req.headers.cookie).hatch_token].some((g) => tokenOk(g, cfg.token));
  // Long-lived streams are re-checked every 5 s: ending a session or rotating the token closes the ones that relied on it.
  const liveStreams = new Set();
  const trackStream = (req, res) => { const e = { req, res }; liveStreams.add(e); res.on('close', () => liveStreams.delete(e)); };
  const streamWatch = setInterval(() => { for (const e of [...liveStreams]) if (!isAuthed(e.req)) { liveStreams.delete(e); try { e.res.end(); e.req.destroy(); } catch { /* gone */ } } }, 5000);
  streamWatch.unref();

  // The "desktop": a set of live gadgets laid out on a 1280x800 page (use the palette's Tile to refit). Copies the
  // example widgets that are missing, opens the progress panel and one window per gadget.
  const EXAMPLES = fileURLToPath(new URL('../examples/widgets/', import.meta.url));
  const DESKTOP = [['graph', 20, 20, 440, 210], ['sysinfo', 480, 20, 300, 210], ['clock', 800, 20, 300, 190], ['top', 20, 250, 520, 270], ['git', 560, 250, 500, 270], ['log-tail', 20, 540, 520, 200]];
  const exampleList = () => fs.readdirSync(EXAMPLES, { withFileTypes: true }).filter((e) => e.isDirectory() && NAME_RE.test(e.name)).map((e) => {
    let title = e.name; try { title = JSON.parse(fs.readFileSync(path.join(EXAMPLES, e.name, 'widget.json'), 'utf8')).title || e.name; } catch { /* keep the name */ }
    const stale = (fs.existsSync(path.join(l.widgets, e.name)) && widgetStatus(stateDir, e.name) === 'stale') || ((e.name === 'git' || e.name === 'git-history' || e.name === 'files') && staleProjectCopies(stateDir, e.name).length > 0);
    return { name: e.name, title, ...(stale && { stale: true, hint: staleMessage(e.name) }) };
  }).concat([{ name: 'trash', title: 'Trash', open: state.listPanels().some((q) => q.type === 'trash') }]) // built in: a panel type, not a folder in examples/
    .sort((a, b) => a.name.localeCompare(b.name));
  // The example tails /var/log/syslog, which many boxes lack or do not let us read: fall back to Hatch's own log.
  function useReadableLog(name) {
    const meta = state.widgetMeta(name); const src = meta?.sources?.[0];
    if (src?.path !== '/var/log/syslog') return;
    try { fs.accessSync(src.path, fs.constants.R_OK); return; } catch { /* fall back */ }
    atomicWrite(path.join(l.widgets, name, 'widget.json'), JSON.stringify({ ...meta, sources: [{ ...src, path: path.join(l.log, 'server.log') }] }, null, 2));
    state.rescan();
  }
  /** A git window for a directory, labelled with any text (`options.label`, default `Git: <folder>`).
   *  The directory comes from the client: an absolute path of an existing directory, compared by realpath (a repo subfolder
   *  is its own directory). One window per directory per workspace: asking again brings the existing one back and focuses it
   *  (the result carries `existing: true`). Each window has its own widget copy `git-<folder>` with its source pinned to
   *  that directory (shell-quoted); a copy that is taken by another directory or workspace gets a short hash suffix. */
  function openGitFor(options, example = 'git') {   // example: 'git' or 'git-history' (same per-folder copies, other widget)
    const dir = options.dir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) throw new HttpError(400, 'dir must be an absolute path');
    let real; try { real = fs.realpathSync(dir); if (!fs.statSync(real).isDirectory()) throw new Error('not a directory'); } catch { throw new HttpError(400, `not a directory: ${dir}`); }
    if (options.label !== undefined && (typeof options.label !== 'string' || !options.label.trim() || options.label.length > 200)) throw new HttpError(400, 'name must be non-empty text of at most 200 characters');
    const ws = options.ws || 'main';
    const dirOf = (n) => { try { return JSON.parse(fs.readFileSync(path.join(l.widgets, n, 'widget.json'), 'utf8')).dir; } catch { return undefined; } };
    const same = state.listPanels().find((q) => q.type === 'widget' && (q.ws || 'main') === ws && dirOf(q.props?.name) === real && state.widgetMeta(q.props?.name)?.from === example);
    if (same) return { ...state.createPanel({ type: 'widget', props: { name: same.props.name }, ws, ...(options.autoFocus !== undefined && { autoFocus: options.autoFocus }) }), existing: true };
    const slug = (path.basename(real).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'root').slice(0, 40);
    const hash = (extra = '') => crypto.createHash('sha1').update(real + extra).digest('hex').slice(0, 6);
    // first free copy: one for this directory with no window anywhere (reusable), or a new one
    const free = (n) => !fs.existsSync(path.join(l.widgets, n)) || (dirOf(n) === real && !state.listPanels().some((q) => q.props?.name === n));
    const base = `${example}-${slug}`; let name = [base, `${base}-${hash()}`, `${base}-${hash(ws)}`].find(free);
    for (let i = 2; !name; i++) { const c = `${base}-${hash(`${ws}#${i}`)}`; if (free(c)) name = c; }
    const target = path.join(l.widgets, name);
    const title = options.label?.trim() || `${example === 'git' ? 'Git' : 'Git history'}: ${path.basename(real) || real}`;
    if (!fs.existsSync(target)) fs.cpSync(path.join(EXAMPLES, example), target, { recursive: true });
    const metaFile = path.join(target, 'widget.json');
    atomicWrite(metaFile, `${JSON.stringify(projectMeta(JSON.parse(fs.readFileSync(path.join(EXAMPLES, example, 'widget.json'), 'utf8')), real, title, example), null, 2)}\n`);
    const windowOptions = { title };
    for (const key of ['w', 'h', 'autoFocus', 'maximized', 'ws', 'placement']) if (options?.[key] !== undefined) windowOptions[key] = options[key];
    state.rescan(); return state.createPanel({ type: 'widget', props: { name }, ...windowOptions });
  }
  /** One file browser per start folder: `files-<folder>` with its start folder pinned in the `start` source. */
  function openFilesFor(options) {
    const dir = options.dir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) throw new HttpError(400, 'dir must be an absolute path');
    let real; try { real = fs.realpathSync(dir); if (!fs.statSync(real).isDirectory()) throw new Error('not a directory'); } catch { throw new HttpError(400, `not a directory: ${dir}`); }
    const slug = (path.basename(real).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'root').slice(0, 40);
    let name = `files-${slug}`;
    const dirOf = (n) => { try { return JSON.parse(fs.readFileSync(path.join(l.widgets, n, 'widget.json'), 'utf8')).dir; } catch { return undefined; } };
    if (fs.existsSync(path.join(l.widgets, name)) && dirOf(name) !== real) name = `${name}-${crypto.createHash('sha1').update(real).digest('hex').slice(0, 6)}`;
    const target = path.join(l.widgets, name);
    if (!fs.existsSync(target)) {
      fs.cpSync(path.join(EXAMPLES, 'files'), target, { recursive: true });
      const metaFile = path.join(target, 'widget.json'); const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      atomicWrite(metaFile, `${JSON.stringify(projectMeta(meta, real, `Files: ${path.basename(real) || real}`, 'files'), null, 2)}\n`);
    }
    const windowOptions = {};
    for (const key of ['w', 'h', 'autoFocus', 'maximized', 'ws', 'placement']) if (options?.[key] !== undefined) windowOptions[key] = options[key];
    state.rescan(); return state.createPanel({ type: 'widget', props: { name }, ...windowOptions });
  }
  /** One board widget per board file: `board-<name>` with load and save pinned to that file (see board-file.js). */
  function openBoardFor(options) {
    let file;
    try { file = resolveBoardFile(options.file); } catch (e) { throw new HttpError(e.status || 400, e.message); }
    const fileOf = (n) => { if (!fs.existsSync(path.join(l.widgets, n))) return undefined; try { return JSON.parse(fs.readFileSync(path.join(l.widgets, n, 'widget.json'), 'utf8')).file ?? null; } catch { return null; } };
    const name = boardWidgetName(file, fileOf);
    const target = path.join(l.widgets, name);
    if (!fs.existsSync(target)) fs.cpSync(path.join(EXAMPLES, 'board'), target, { recursive: true });
    const metaFile = path.join(target, 'widget.json');
    atomicWrite(metaFile, `${JSON.stringify(boardFileMeta(JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'board', 'widget.json'), 'utf8')), file), null, 2)}\n`);
    const windowOptions = {};
    for (const key of ['w', 'h', 'autoFocus', 'maximized', 'ws', 'placement']) if (options?.[key] !== undefined) windowOptions[key] = options[key];
    state.rescan(); return state.createPanel({ type: 'widget', props: { name }, ...windowOptions });
  }
  /** Copies an example into widgets/ (keeping an existing copy) and opens it as a window. */
  function openExample(name, options = {}) {
    if (!exampleList().some((e) => e.name === name)) throw new HttpError(404, `no example widget ${name}`);
    if (name === 'top') return openTop(options);
    if ((name === 'git' || name === 'git-history') && options?.dir !== undefined) return openGitFor(options, name);
    if (name === 'files' && options?.dir !== undefined) return openFilesFor(options);
    if (name === 'board') { // every board is a *.board.json; no file given = the default board in the state dir (survives closing the window)
      if (options?.file === undefined) { const file = defaultBoardFile(stateDir); fs.mkdirSync(path.dirname(file), { recursive: true }); migrateOldDefault(l.widgets, file); return openBoardFor({ ...options, file }); }
      return openBoardFor(options);
    }
    if (name === 'trash') return state.listPanels().find((q) => q.type === 'trash') || state.createPanel({ type: 'trash', title: 'Trash' }); // one trash window is enough
    const dir = path.join(l.widgets, name);
    let exampleMeta = {}; try { exampleMeta = JSON.parse(fs.readFileSync(path.join(EXAMPLES, name, 'widget.json'), 'utf8')); } catch { /* an example without a readable widget.json opens as before */ }
    // the timer is per window unless the combine setting (or options.shared) asks for the one shared window; startTimer opens that itself
    const shared = name === 'timer' && (options?.shared === true || (options?.shared === undefined && readCombine(stateDir)));
    if (exampleMeta.perWindow === true && !shared) {
      const opts = {}; for (const key of ['w', 'h', 'autoFocus', 'maximized', 'ws', 'placement', 'title', 'before', 'minimized', 'center']) if (options?.[key] !== undefined) opts[key] = options[key];
      return openPerWindow(name, exampleMeta, opts);
    }
    if (!fs.existsSync(dir)) { fs.cpSync(path.join(EXAMPLES, name), dir, { recursive: true }); recordShipped(stateDir, name); }
    if (name === 'log-tail') useReadableLog(name);
    const windowOptions = {};
    for (const key of ['w', 'h', 'autoFocus', 'maximized', 'ws', 'placement', 'minimized', 'center']) if (options?.[key] !== undefined) windowOptions[key] = options[key];
    state.rescan(); return state.createPanel({ type: 'widget', props: { name }, ...windowOptions });
  }
  // "top" is a real terminal window (keyboard works): htop when installed, else plain top
  const TOP_CMD = 'if command -v htop >/dev/null 2>&1; then exec htop; else exec top; fi';
  function openTop(geometry = {}) {
    const windowOptions = {};
    for (const key of ['x', 'y', 'w', 'h', 'autoFocus', 'maximized', 'ws']) if (geometry?.[key] !== undefined) windowOptions[key] = geometry[key];
    // an old non-interactive top widget window would sit beside the terminal: replace it
    for (const old of state.listPanels().filter((q) => q.type === 'widget' && q.props?.name === 'top')) state.deletePanel(old.id);
    // One top window per workspace: opening it in a second workspace must not move the first one (a terminal window's id and pty follow its name), so it gets its own name there
    const ws = windowOptions.ws || 'main';
    const tops = state.listPanels().filter((q) => q.type === 'terminal' && (q.props?.name === 'top' || /^top-/.test(q.props?.name || '')) && q.props?.cmd === TOP_CMD);
    let name = tops.find((q) => (q.ws || 'main') === ws || q.sticky)?.props.name;
    if (!name) name = tops.some((q) => q.props.name === 'top') ? `top-${String(ws).replace(/[^\w-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '') || 'ws'}`.slice(0, 60) : 'top';
    return state.createPanel({ type: 'terminal', title: 'top', props: { name, cmd: TOP_CMD }, ...windowOptions });
  }
  function openDesktop() {
    const opened = [];
    for (const [name, x, y, w, h] of DESKTOP) {
      if (name === 'top') {
        openTop({ x, y, w, h }); opened.push(name); continue;
      }
      const dir = path.join(l.widgets, name);
      if (!fs.existsSync(dir)) fs.cpSync(path.join(EXAMPLES, name), dir, { recursive: true });
      state.rescan();
      if (name === 'log-tail') useReadableLog(name);
      state.createPanel({ type: 'widget', props: { name }, x, y, w, h }); opened.push(name);
    }
    state.createPanel({ type: 'progress', title: 'Progress', placement: 'dock' });
    return { opened };
  }

  // ---- hosted pages: `hatch host FILE.html` registers a file's folder; /host/ID/NAME serves it read-only to a logged-in browser ----
  // The page is served with the sandbox CSP (opaque origin: no cookie, no access to Hatch's API or page). Its own css, scripts and images
  // cannot send the login cookie, so the HTML gets a <base href="/host-r/SECRET/ID/"> with a short-lived per-load secret (src/host-secrets.js)
  // and /host-r/ serves the same folder without a cookie. The address bar only ever shows /host/ID/NAME.
  // In memory on purpose: a restart forgets them and `hatch host` is simply run again.
  const hosted = new Map(); // id -> { dir (real path), entry (file name) }
  const HOSTED_HEADERS = { 'content-security-policy': PAGE_WINDOW_CSP, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
  function hostFile(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new HttpError(400, 'file must be an absolute path');
    try { fsapi.abs(file); } catch (e) { throw new HttpError(e.status || 403, e.message); }
    let real; try { real = fs.realpathSync(file); } catch { throw new HttpError(404, `no such file: ${file}`); }
    if (!fs.statSync(real).isFile()) throw new HttpError(400, `not a file: ${file}`);
    const dir = path.dirname(real); const entry = path.basename(real);
    if (entry.startsWith('.')) throw new HttpError(400, 'cannot host a dotfile');
    let id = [...hosted].find(([, h]) => h.dir === dir && h.entry === entry)?.[0];
    if (!id) { id = crypto.randomBytes(5).toString('hex'); hosted.set(id, { dir, entry }); }
    return { id, path: `/host/${id}/${encodeURIComponent(entry)}` };
  }
  const hostedList = () => [...hosted].map(([id, h]) => ({ id, dir: h.dir, entry: h.entry, path: `/host/${id}/${encodeURIComponent(h.entry)}` }));
  function unhost(id) {
    if (!hosted.delete(id)) throw new HttpError(404, `not hosted: no page with id ${id} (see \`hatch host list\`)`);
    hostSecrets.dropId(id); return { ok: true };
  }
  function hostedTarget(p, skip) { // [id, ...path] after the first `skip` segments -> { h, f }
    const [id, ...rest] = p.split('/').slice(skip);
    const h = hosted.get(id);
    if (!h) throw new HttpError(404, 'not found: this page is not hosted (run `hatch host FILE.html` again; hosting is forgotten when the server restarts)');
    if (fsapi.getRoot()) { try { fsapi.abs(h.dir); } catch (e) { throw new HttpError(e.status || 403, e.message); } } // --root still confines what files can be read
    const f = resolvePageFile(h.dir, rest.map(safeDecode).join('/') || h.entry);
    if (!f) throw new HttpError(404, 'not found');
    return { id, h, f };
  }
  function serveHosted(req, res, p) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const { id, f } = hostedTarget(p, 2); // ['', 'host', ID, ...path]
    if (!/\.html?$/i.test(f)) return serveFile(res, f, HOSTED_HEADERS, req);
    // an HTML page: handed out with a fresh secret in its <base>; a HEAD request gets the headers only (no secret is made for it)
    if (req.method === 'HEAD') return serveFile(res, f, HOSTED_HEADERS, req);
    let st; try { st = fs.statSync(f); fs.accessSync(f, fs.constants.R_OK); } catch { throw new HttpError(403, 'not readable by the server user'); }
    if (st.size > MAX_PAGE_BYTES) throw new HttpError(413, `this page is larger than ${MAX_PAGE_BYTES / 1024 / 1024} MB; host a smaller HTML file`);
    const { body } = injectBase(fs.readFileSync(f), `/host-r/${hostSecrets.issue(id)}/${id}/`);
    res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] || 'text/html; charset=utf-8', 'content-length': body.length, 'x-content-type-options': 'nosniff', ...HOSTED_HEADERS });
    return res.end(body);
  }
  // /host-r/SECRET/ID/...: the sub-resources of a page that was just handed out; no cookie (a sandboxed page has none), the secret is the credential
  function serveHostedResource(req, res, p) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const [, , secret, id] = p.split('/'); // ['', 'host-r', SECRET, ID, ...path]
    if (!hosted.has(id) || !HOST_SECRET_RE.test(secret) || !hostSecrets.check(secret, id)) throw new HttpError(404, 'not found');
    const { f } = hostedTarget(p, 3);
    return serveFile(res, f, { ...HOSTED_HEADERS, 'access-control-allow-origin': '*' }, req); // CORS: fetch() from the page's opaque origin
  }

  // ---- widget files: /widgets/NAME/... needs the login; its sub-resources go through a per-load secret path ----
  // A widget runs in a sandboxed iframe (opaque origin), so its own scripts and images cannot send the login cookie. The page itself is a
  // normal navigation that does carry it, so it is served with a <base href="/widgets-r/SECRET/NAME/"> (like hosted pages) and the rest of
  // the folder is read through that secret. The secret lasts as long as an open widget may want to load a file (a long idle window).
  const widgetSecrets = createHostSecrets({ idleMs: 7 * 24 * 3600 * 1000, maxMs: 30 * 24 * 3600 * 1000, max: 2000 });
  const WIDGET_HIDDEN = (rel) => rel.split('/').some((s) => s.startsWith('.')) || /\.(bak|hatch-tmp)$/i.test(rel) || rel === 'widget.json'; // never reachable through the secret path
  function widgetTarget(name, rel) {
    if (!NAME_RE.test(name)) throw new HttpError(404, 'not found');
    const f = inside(path.join(l.widgets, name), rel || 'index.html');
    if (!f) throw new HttpError(404, 'not found');
    const target = fs.existsSync(f) && fs.statSync(f).isDirectory() ? path.join(f, 'index.html') : f;
    // a symlink inside a widget folder must not lead anywhere outside it
    try { const real = fs.realpathSync(target); const base = path.join(fs.realpathSync(l.widgets), name); if (fs.lstatSync(path.join(l.widgets, name)).isSymbolicLink()) throw new HttpError(404, 'not found'); if (real !== base && !real.startsWith(base + path.sep)) throw new HttpError(404, 'not found'); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(404, 'not found'); }
    return target;
  }
  // authenticated: the widget page (and any other html in the folder), handed out with a fresh secret in its <base>
  function serveWidget(req, res, p) {
    const rest = p.slice('/widgets/'.length); const name = rest.split('/')[0];
    const target = widgetTarget(name, safeDecode(rest.slice(name.length + 1)));
    if (!/\.html?$/i.test(target) || req.method === 'HEAD') return serveFile(res, target, { 'content-security-policy': WIDGET_CSP }, req);
    let st; try { st = fs.statSync(target); fs.accessSync(target, fs.constants.R_OK); } catch { throw new HttpError(403, 'not readable by the server user'); }
    if (st.size > MAX_PAGE_BYTES) throw new HttpError(413, 'this widget page is larger than 8 MB');
    const { body } = injectBase(fs.readFileSync(target), `/widgets-r/${widgetSecrets.issue(name)}/${name}/`);
    res.writeHead(200, { 'content-type': TYPES[path.extname(target).toLowerCase()] || 'text/html; charset=utf-8', 'content-length': body.length, 'x-content-type-options': 'nosniff', 'content-security-policy': WIDGET_CSP, 'cache-control': 'no-store' });
    return res.end(body);
  }
  function serveWidgetResource(req, res, p) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const [, , secret, name, ...rest] = p.split('/'); // ['', 'widgets-r', SECRET, NAME, ...path]
    if (!HOST_SECRET_RE.test(secret) || !widgetSecrets.check(secret, name)) throw new HttpError(404, 'not found');
    const rel = rest.map(safeDecode).join('/');
    if (WIDGET_HIDDEN(rel)) throw new HttpError(404, 'not found');
    return serveFile(res, widgetTarget(name, rel), { 'content-security-policy': WIDGET_CSP, 'access-control-allow-origin': '*' }, req); // CORS: module scripts from the opaque origin
  }

  // ---- /proxy: local apps run sandboxed; their sub-resources come back through /proxy-r/SECRET/PORT/ (see src/proxy.js) ----
  const proxySecrets = createHostSecrets({ idleMs: 60 * 60 * 1000, maxMs: 24 * 60 * 60 * 1000, max: 1000 });
  const proxyPortOk = (port) => port !== server.address()?.port && (!Array.isArray(cfg.proxyPorts) || cfg.proxyPorts.includes(port)); // config.json "proxyPorts": [3000, ...] limits the ports (default: any but Hatch's own)
  const proxyRefused = (port) => (port === server.address()?.port ? 'refusing to proxy Hatch to itself' : `port ${port} is not in "proxyPorts" of config.json`);
  function serveProxy(req, res, prox, url) { // authenticated: the page or file is handed out sandboxed; HTML gets a fresh secret path for its sub-resources
    if (!proxyPortOk(prox.port)) throw new HttpError(prox.port === server.address()?.port ? 400 : 403, proxyRefused(prox.port));
    return proxyHttp(req, res, { ...prox, rest: prox.rest + url.search }, { selfPort: server.address()?.port, base: true, prefix: () => `/proxy-r/${proxySecrets.issue(String(prox.port))}/${prox.port}` });
  }
  function serveProxyResource(req, res, pr, url) { // /proxy-r/SECRET/PORT/...: no cookie (a sandboxed page has none), the secret is the credential
    if (!proxySecrets.check(pr.secret, String(pr.port))) throw new HttpError(404, 'not found');
    if (!proxyPortOk(pr.port)) throw new HttpError(403, proxyRefused(pr.port));
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) return answerPreflight(req, res);
    return proxyHttp(req, res, { port: pr.port, rest: pr.rest + url.search }, { selfPort: server.address()?.port, base: true, cors: true, prefix: `/proxy-r/${pr.secret}/${pr.port}` });
  }

  // ---- sessions and cookies ----
  const COOKIE_BASE = 'Path=/; HttpOnly; SameSite=Strict';
  const CLEAR_COOKIE = `hatch_token=; ${COOKIE_BASE}; Max-Age=0`; // the old cookie held the raw token
  // The Host check has already passed when this runs, so X-Forwarded-Proto from the reverse proxy is believed. A client that lies about it only
  // makes its own cookie Secure, which a browser then refuses to keep over plain HTTP.
  const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  const sessionCookie = (req, id) => `hatch_session=${id}; ${COOKIE_BASE}; Max-Age=${Math.floor(30 * 24 * 3600)}${isHttps(req) ? '; Secure' : ''}`;
  const clientHint = (req) => `${clientKey(req).replace(/^via-proxy:/, '')}; ${String(req.headers['user-agent'] || 'no user agent').slice(0, 80)}`;
  const cleanLocation = (p) => (p.startsWith('/') && !p.startsWith('//') ? p : '/'); // the path only: no query, so no secret stays in the history
  function startSession(req, res, status, location, keepSession = false) {
    const cookie = keepSession ? [] : [sessionCookie(req, sessions.create(clientHint(req)).id)];
    res.writeHead(status, { 'set-cookie': [...cookie, CLEAR_COOKIE], location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    return res.end();
  }
  function countFail(key, what) { const lock = limiter.fail(key); if (lock) log(`login locked: ${key} may not try again for ${Math.ceil(lock / 1000)} s after repeated failures (${what})`); }
  function tooMany(res, waitMs, api) {
    const secs = Math.max(1, Math.ceil(waitMs / 1000)); const msg = `too many failed logins from this address; try again in ${secs} s`;
    res.writeHead(429, { 'retry-after': secs, 'content-type': api ? 'application/json' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(api ? JSON.stringify({ error: msg }) : loginPage(msg));
  }

  // ---- routing ----
  async function route(req, res, url) {
    const p = url.pathname; const m = req.method;
    let g;

    // the SDK is token-free (public code); widget folders are not: they need a login or a per-load secret path
    if (p === '/sdk.js') return serveFile(res, path.join(PUBLIC, 'sdk.js'), {}, req);
    if (p === '/shot.js') return serveFile(res, path.join(PUBLIC, 'shot.js'), {}, req);
    // /widgets-r/SECRET/NAME/...: the files of a widget page that was just handed out (see serveWidget); the secret in the path is the credential
    if (p.startsWith('/widgets-r/')) return serveWidgetResource(req, res, p);
    { const pr = parseProxyResPath(p); if (pr) return serveProxyResource(req, res, pr, url); }

    // HTML page windows: /page/KEY/relative/path, token-free like widgets (see pages.js); the KEY of an open page window is the authorisation
    if (p.startsWith('/page/')) {
      if (m !== 'GET' && m !== 'HEAD') throw new HttpError(405, 'method not allowed');
      const rest = p.slice('/page/'.length); const key = rest.split('/')[0];
      const win = PAGE_KEY_RE.test(key) ? state.listPanels().find((q) => q.type === 'page' && typeof q.props.key === 'string' && tokenOk(key, q.props.key)) : null;
      if (!win) throw new HttpError(404, 'not found');
      const dir = path.dirname(String(win.props.path));
      if (fsapi.getRoot()) { try { fsapi.abs(dir); } catch (e) { throw new HttpError(e.status || 403, e.message); } } // --root still confines what files can be read
      const f = resolvePageFile(dir, safeDecode(rest.slice(key.length + 1)) || path.basename(String(win.props.path)));
      if (!f) throw new HttpError(404, 'not found');
      return serveFile(res, f, { 'content-security-policy': PAGE_WINDOW_CSP, 'referrer-policy': 'no-referrer', 'access-control-allow-origin': '*', 'x-frame-options': 'SAMEORIGIN' }, req);
    }

    // hosted pages' sub-resources: token-free, the per-load secret in the path is the credential (see serveHostedResource)
    if (p.startsWith('/host-r/')) return serveHostedResource(req, res, p);

    // ---- login page and login form (no auth: they are how a browser gets one) ----
    const key = clientKey(req);
    if (p === '/login') {
      const page = (status, note, mode) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': PAGE_CSP, 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff' }); res.end(m === 'HEAD' ? undefined : loginPage(note, { mode })); };
      if (m !== 'GET' && m !== 'HEAD' && m !== 'POST') throw new HttpError(405, 'method not allowed');
      let code = null; let token = null;
      if (m === 'POST') { const f = new URLSearchParams((await readBody(req, 4096)).toString('utf8')); code = f.get('code'); token = f.get('token'); }
      if (m === 'POST') {
        const wait = limiter.wait(key); if (wait) return tooMany(res, wait, false);
        const byCode = code !== null; // a code typed in the code form, or the token
        // A valid code typed into the token field works too (same single use, expiry and limiter); only code-shaped input is tried as a code.
        if (byCode ? codes.use(code) : (tokenOk(token, cfg.token) || (looksLikeCode(token) && codes.use(token)))) { limiter.success(key); log(`login: new session from ${key} (${byCode ? 'one-time code' : 'token'})`); return startSession(req, res, 303, '/'); }
        countFail(key, byCode ? 'login code' : 'login form');
        return page(401, byCode ? 'That code did not work: it was already used or has expired. Run `hatch-server code` for a new one.' : 'That token did not work.', byCode ? 'code' : 'token');
      }
      if (url.searchParams.get('mode') === 'code') return page(200, '', 'code');
      return page(200, '');
    }

    // ---- auth ----
    // Order: a live session cookie; else the long-lived token (x-token header, legacy hatch_token cookie, ?t= link, which are rate limited per
    // client address: after repeated failures they are not even compared until the lockout ends); a session is never asked of the limiter.
    const cookies = parseCookies(req.headers.cookie);
    const qt = url.searchParams.get('t');
    const hasSession = sessionOk(req);
    let authed = hasSession; let qOk = false; let failed = false;
    if (!hasSession) {
      const presented = !!(req.headers['x-token'] || cookies.hatch_token || qt);
      const wait = presented ? limiter.wait(key) : 0;
      if (wait) return tooMany(res, wait, p.startsWith('/api/'));
      authed = isAuthed(req);
      qOk = !!qt && tokenOk(qt, cfg.token);
      failed = presented && !authed && !qOk;
    }
    const navigation = m === 'GET' && !p.startsWith('/api/');
    // The ?t= link (legacy: nothing prints it any more) logs in and goes on to the clean URL. Wrong ones count as failed logins.
    if (qOk && navigation) { limiter.success(key); log(`login: new session from ${key} (?t= link)`); return startSession(req, res, 302, cleanLocation(p), hasSession); }
    // A browser that still holds the old cookie (the raw token) is moved to a session on its next page load and the raw cookie is deleted.
    if (!hasSession && authed && !req.headers['x-token'] && cookies.hatch_token && navigation && String(req.headers.accept || '').includes('text/html')) {
      const id = sessions.create(clientHint(req)).id; res.setHeader('set-cookie', [sessionCookie(req, id), CLEAR_COOKIE]);
    }
    if (!authed) {
      if (failed) countFail(key, 'token');
      // failed logins are logged (at most 10 a minute) so attempts from the network can be seen in the server log
      const now = Date.now(); authFails.stamps = authFails.stamps.filter((x) => now - x < 60000);
      if (authFails.stamps.length < 10) { authFails.stamps.push(now); log(`auth failed: ${req.method} ${p.slice(0, 80).replace(/[\x00-\x1f]/g, ' ')} from ${String(req.socket.remoteAddress || '?').replace(/^::ffff:/, '')} (${req.headers['user-agent'] ? String(req.headers['user-agent']).replace(/[\x00-\x1f]/g, ' ').slice(0, 60) : 'no user agent'})`); }
      const stale = cookies.hatch_token ? { 'set-cookie': CLEAR_COOKIE } : {}; // a cookie that no longer matches (rotated or revoked token) is dropped, not counted again
      if (p.startsWith('/api/')) { res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store', ...stale }); return res.end(JSON.stringify({ error: 'missing or wrong token: log in at /login in the browser, or send the token from `hatch-server token` in the x-token header' })); }
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...stale });
      return res.end(p.startsWith('/host/') ? loginNeededPage(url.pathname) : loginPage('You are not logged in.', { retry: '' }));
    }

    if ((p === '/api/events' || p === '/api/term/stream' || p.startsWith('/api/source/') || /^\/api\/(runs|pterm)\/[^/]+\/stream$/.test(p))) trackStream(req, res);

    if (p.startsWith('/host/')) return serveHosted(req, res, p);
    if (p.startsWith('/widgets/')) return serveWidget(req, res, p);
    const prox = parseProxyPath(p);
    if (prox) return serveProxy(req, res, prox, url);

    // ---- API ----
    if (p.startsWith('/api/')) {
      if (p === '/api/health') return json(res, 200, { ok: true, uncaughtErrors: uncaughtCount() });
      if (p === '/api/warnings/update-widgets' && m === 'POST') { // "Update all" in the bell: refreshes every outdated widget copy (old files are kept as .bak)
        const names = outdatedWidgetNames(stateDir);
        const r = names.length ? updateWidgets(stateDir, names) : { updated: [], unchanged: [], missing: [] };
        state.rescan(); return json(res, 200, { updated: r.updated.map((u) => u.name), unchanged: r.unchanged });
      }
      if (p === '/api/warnings' && m === 'GET') return json(res, 200, { warnings: collectWarnings({ stateDir }) });
      if (p === '/api/info') return json(res, 200, info());
      if (p === '/api/events') {
        const cid = url.searchParams.get('cid') || ''; streamsOf.set(cid, (streamsOf.get(cid) || 0) + 1);
        return bus.subscribe(req, res, () => { const n = (streamsOf.get(cid) || 1) - 1; if (n > 0) streamsOf.set(cid, n); else { streamsOf.delete(cid); dropClient(cid); } }, { cid });
      }
      if (p === '/api/sub' && m === 'POST') {
        // Widget data rides the one /api/events stream: browsers allow only ~6 connections per origin, and a stream per
        // widget source starved the page. A client says which sources it wants; data is broadcast as `source` events.
        const b = await readJson(req); const key = `${b.widget}/${b.source}`;
        if (!b.cid || typeof b.widget !== 'string' || typeof b.source !== 'string') throw new HttpError(400, 'sub needs cid, widget and source');
        if (b.on === false) { unsub(b.cid, key); return json(res, 200, { ok: true }); }
        const def = widgetSource(b.widget, b.source);
        subscribeKey(b.cid, key, b.widget, b.source, def);
        return json(res, 200, { ok: true });
      }

      if (p === '/api/call' && m === 'POST') {
        // hatch.call: run an exec source once for a widget, with one argument in $HATCH_ARG. Needs a login,
        // because it can change things (the example deletes files); a few at a time so a widget cannot fork-bomb the box.
        const b = await readJson(req, 5 * 1024 * 1024); // a proc source takes a line of up to 4 MiB
        if (typeof b?.widget !== 'string' || typeof b.source !== 'string') throw new HttpError(400, 'call needs widget and source');
        const def = widgetSource(b.widget, b.source);
        if (def.kind === 'proc') { // one line to the widget's process; its answers arrive on the subscription
          try { procs.send(b.widget, def, b.arg); } catch (e) { throw new HttpError(400, e.message); }
          return json(res, 200, { value: { ok: true } });
        }
        if (def.kind !== 'exec') throw new HttpError(400, `source ${b.source} is ${def.kind}; hatch.call only runs exec sources`);
        if (b.arg !== undefined && (typeof b.arg !== 'string' || !(def.arg === 'any' ? ANY_ARG_RE : ARG_RE).test(b.arg))) throw new HttpError(400, 'arg must be a file-name-like word: letters, digits, _ . - and spaces, starting with a letter or digit, at most 200 characters');
        if (calls >= MAX_CALLS) throw new HttpError(429, `already running ${MAX_CALLS} widget calls; wait for one to finish`);
        calls++;
        try { return json(res, 200, { value: await runSourceOnce(def, b.arg) }); } finally { calls--; }
      }

      if (p === '/api/term' && m === 'GET') return json(res, 200, term.ensure());
      if (p === '/api/term/stream' && m === 'GET') return term.watch(req, res);
      if (p === '/api/term/input' && m === 'POST') { term.input((await readJson(req)).data); return json(res, 200, { ok: true }); }
      if ((g = /^\/api\/pterm\/([\w-]+)\/(stream|input|resize|windows|alive)$/.exec(p)) || (g = /^\/api\/pterm\/([\w-]+)$/.exec(p))) {
        // terminal windows: same bridge as the main terminal, one tmux session each
        if (!g[2] && m === 'POST') { const b = await readJson(req); return json(res, 200, termFor(g[1], typeof b.cmd === 'string' ? b.cmd : null).ensure()); }
        if (!g[2] && m === 'DELETE') { const t = extra.get(g[1]); if (t) { t.kill(); extra.delete(g[1]); } return json(res, 200, { ok: true }); }
        // asked before reconnecting: no session left means the window's program ended (termFor/ensure would start it again)
        if (g[2] === 'alive' && m === 'GET') return json(res, 200, { alive: extra.has(g[1]) ? extra.get(g[1]).alive() : false });
        const t = termFor(g[1]);
        if (g[2] === 'stream' && m === 'GET') return t.watch(req, res);
        if (g[2] === 'input' && m === 'POST') { t.input((await readJson(req)).data); return json(res, 200, { ok: true }); }
        if (g[2] === 'resize' && m === 'POST') { const b = await readJson(req); return json(res, 200, t.resize(b.cols, b.rows)); }
      }
      if (p === '/api/term/resize' && m === 'POST') { const b = await readJson(req); return json(res, 200, term.resize(b.cols, b.rows)); }

      if (p === '/api/upload' && m === 'POST') {
        const buf = await readBody(req, MAX_BYTES);
        const r = saveUpload(l.uploads, buf);
        return json(res, 200, { path: r.path, name: r.name, url: `/files/uploads/${r.name}`, bytes: r.bytes });
      }
      if (p === '/api/host' && m === 'GET') return json(res, 200, hostedList());
      if (p === '/api/host' && m === 'DELETE') { const n = hosted.size; hosted.clear(); hostSecrets.clear(); return json(res, 200, { ok: true, stopped: n }); }
      { const hm = /^\/api\/host\/([^/]+)$/.exec(p); if (hm && m === 'DELETE') return json(res, 200, unhost(hm[1])); }
      if (p === '/api/host' && m === 'POST') {
        // Tell the browser UIs (only tabs showing the command's workspace) to open the page at their own origin, so a reverse proxy works.
        const b = await readJson(req); const h = hostFile(b.file); const ws = typeof b.ws === 'string' && b.ws ? b.ws : null;
        const opened = b.open === false ? 0 : bus.emit('open-hosted', { path: h.path, id: crypto.randomBytes(6).toString('hex') }, (c) => c && (!ws || (presence.get(c.cid) || 'main') === ws));
        return json(res, 200, { ...h, opened });
      }
      if (p === '/api/file' && m === 'GET') return serveImage(res, url.searchParams.get('path') || '');

      if (p === '/api/fs/list' && m === 'GET') return json(res, 200, fsapi.list(url.searchParams.get('path') || cwd, { hidden: url.searchParams.get('hidden') === '1' }));
      if (p === '/api/fs/resolve' && m === 'GET') {
        // a path printed in the terminal: relative ones are tried against the server dir and the tmux pane's current dir
        const want = url.searchParams.get('path') || ''; const tries = [];
        if (path.isAbsolute(want)) tries.push(want);
        else { tries.push(path.resolve(cwd, want)); try { const pc = term.tmux(['display-message', '-p', '-t', `${cfg.session}:`, '#{pane_current_path}']); if (pc) tries.push(path.resolve(pc, want)); } catch { /* no tmux */ } }
        const hit = tries.find((f) => { try { fsapi.abs(f); return fs.statSync(f).isFile(); } catch { return false; } });
        if (!hit) throw new HttpError(404, `no such file: ${want} (looked in ${tries.map((t) => path.dirname(t)).join(', ')})`);
        return json(res, 200, { path: hit });
      }
      if (p === '/api/fs/read' && m === 'GET') return json(res, 200, fsapi.readText(url.searchParams.get('path')));
      if (p === '/api/fs/write' && m === 'PUT') { const b = await readJson(req, 2 * 1024 * 1024); return json(res, 200, fsapi.writeText(b.path, b.text, b.mtime)); }
      if (p === '/api/fs/mkdir' && m === 'POST') return json(res, 200, fsapi.mkdir((await readJson(req)).path));
      if (p === '/api/fs/newfile' && m === 'POST') return json(res, 200, fsapi.newFile((await readJson(req)).path));
      if (p === '/api/fs/rename' && m === 'POST') { const b = await readJson(req); return json(res, 200, fsapi.rename(b.from, b.to)); }
      if (p === '/api/fs/delete' && m === 'POST') { const b = await readJson(req); return json(res, 200, fsapi.remove(b.path, b.recursive === true)); }
      if (p === '/api/fs/upload' && m === 'POST') {
        const r = fsapi.saveFile(url.searchParams.get('dir'), url.searchParams.get('name'), await readBody(req, fsapi.UPLOAD_MAX), url.searchParams.get('overwrite') === '1');
        return json(res, 200, r);
      }
      if (p === '/api/fs/download' && m === 'GET') {
        const f = url.searchParams.get('path') || '';
        try { fsapi.abs(f); } catch (e) { throw new HttpError(e.status || 400, e.message); }
        let st; try { st = fs.statSync(f); if (!path.isAbsolute(f) || !st.isFile()) throw new Error(); } catch { throw new HttpError(404, `no such file (absolute path needed): ${f}`); }
        try { fs.accessSync(f, fs.constants.R_OK); } catch { throw new HttpError(403, `not readable by the server user: ${f}`); }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(f))}`, 'x-content-type-options': 'nosniff' });
        return pipeline(fs.createReadStream(f), res, () => {});
      }
      // ---- workspaces: named sets of windows in this one instance (see workspaces.js) ----
      if (p === '/api/workspaces' && m === 'GET') return json(res, 200, state.workspaces().map((w) => ({ ...w, terminal: w.name === 'main' ? null : wsapi.terminalName(w), windows: state.listPanels().filter((x) => (x.ws || 'main') === w.name).length, background: !!state.backgroundOf(w.name) })));
      if (p === '/api/workspaces' && m === 'POST') { const b = await readJson(req); const w = wsapi.createWorkspace(stateDir, b?.name, state.listPanels()); state.rescan(); return json(res, 201, w); }
      if (p === '/api/presence' && m === 'POST') {
        const b = await readJson(req); const cid = String(b?.cid || '');
        if (!cid || !streamsOf.has(cid)) throw new HttpError(400, 'cid must be the id of this page\'s open event stream');
        const w = state.workspaces().find((x) => x.name === b.ws); if (!w) throw new HttpError(404, `no workspace named ${b.ws}`);
        if (presence.get(cid) !== w.name) { presence.set(cid, w.name); bus.emit('presence', { counts: presenceCounts() }); }
        return json(res, 200, { counts: presenceCounts() });
      }
      if ((g = /^\/api\/workspaces\/([\w-]+)(?:\/(rename|background))?$/.exec(p))) {
        const w = wsapi.findWorkspace(stateDir, g[1], state.listPanels());
        if (!g[2] && m === 'DELETE') {
          // closing is irreversible for the workspace's terminals, so the exact name must come with the request, not only from the page
          const b = await readJson(req);
          if (b?.confirm !== w.name) throw new HttpError(400, `to close workspace ${w.name} send { "confirm": "${w.name}" } (type the exact name)`);
          if (w.name === 'main') throw new HttpError(400, 'main cannot be closed; it is the default workspace');
          const mine = state.listPanels().filter((x) => (x.ws || 'main') === w.name);
          for (const x of mine) {
            if (x.type === 'terminal' && x.props?.name) { const t = extra.get(x.props.name) || termFor(x.props.name); t.kill(); extra.delete(x.props.name); }
            state.deletePanel(x.id);
          }
          const tn = wsapi.terminalName(w); (extra.get(tn) || termFor(tn)).kill(); extra.delete(tn); closedTerms.add(tn);
          wsapi.removeWorkspace(stateDir, w.name, state.listPanels()); state.rescan();
          for (const [cid, n] of [...presence]) if (n === w.name) presence.delete(cid);
          bus.emit('presence', { counts: presenceCounts() });
          return json(res, 200, { ok: true, closedWindows: mine.length });
        }
        if (g[2] === 'rename' && m === 'POST') {
          const b = await readJson(req);
          wsapi.renameWorkspace(stateDir, w.name, b?.to, state.listPanels());
          for (const x of state.listPanels()) if (x.ws === w.name) state.patchPanel(x.id, { ws: b.to });
          for (const [cid, n] of [...presence]) if (n === w.name) presence.set(cid, b.to);
          state.rescan(); bus.emit('presence', { counts: presenceCounts() });
          return json(res, 200, { ok: true, name: b.to });
        }
        if (g[2] === 'background') {
          const wd = wsapi.workspaceDir(stateDir, w);
          try {
            if (m === 'DELETE') { const removed = clearBackground(wd); state.rescan(); return json(res, 200, { removed }); }
            if (m === 'PUT') { const f = setBackground(wd, await readBody(req, MAX_BYTES)); state.rescan(); return json(res, 200, { file: f }); }
            if (m === 'POST') { setMode(wd, (await readJson(req))?.mode); state.rescan(); return json(res, 200, { ok: true }); }
          } catch (e) { if (e instanceof BackgroundError) throw new HttpError(400, e.message); throw e; }
        }
      }
      if (p === '/api/panels/transparency' && m === 'POST') return json(res, 200, { changed: state.setAllTransparency((await readJson(req))?.percent) });
      if (p === '/api/transparency/windows' && m === 'PUT') {
        const pc = (await readJson(req))?.percent;
        try { setWindowTransparency(stateDir, pc === null ? 'default' : pc); } catch (e) { if (e instanceof TransparencyError) throw new HttpError(400, e.message); throw e; }
        state.rescan(); return json(res, 200, { ok: true });
      }
      if (p === '/api/panels' && m === 'GET') return json(res, 200, state.listPanels());
      if (p === '/api/panels' && m === 'POST') return json(res, 201, state.createPanel(vimRequest(await readJson(req), pickEditor(readEditorPref(), findBin))));
      if (m === 'POST' && (g = /^\/api\/panels\/([\w-]+)\/convert$/.exec(p))) return json(res, 200, state.convertPanel(g[1], (await readJson(req))?.to));
      if (p === '/api/trash' && m === 'GET') return json(res, 200, state.listTrash());
      if (p === '/api/trash' && m === 'DELETE') return json(res, 200, { removed: state.emptyTrash() });
      if (p === '/api/trash/restore' && m === 'POST') { const b = await readJson(req); return json(res, 200, state.restoreTrash(typeof b?.trashId === 'string' ? b.trashId : undefined)); }
      if ((g = /^\/api\/panels\/([\w-]+)$/.exec(p))) {
        if (m === 'GET') { const pn = state.getPanel(g[1]); if (!pn) throw new HttpError(404, `no panel ${g[1]}`); return json(res, 200, pn); }
        if (m === 'PATCH') {
          const b = await readJson(req);
          // windows do not move between workspaces (open the widget in the other workspace instead: it gets its own copy)
          if (b && b.ws !== undefined) { const cur = state.getPanel(g[1]); if (cur && (b.ws || 'main') !== (cur.ws || 'main')) throw new HttpError(400, 'a window cannot be moved to another workspace; open it there instead (widgets get their own copy per workspace)'); }
          return json(res, 200, state.patchPanel(g[1], b));
        }
        if (m === 'DELETE') { state.deletePanel(g[1]); return json(res, 200, { ok: true }); }
      }

      if ((p === '/api/progress' || p.startsWith('/api/progress/')) && !p.startsWith('/api/progress/history')) {
        // ?plan=NAME picks a named plan (see plans.js); none addresses the only plan, and several plans without a name is a 409
        if (p === '/api/progress/plans') {
          if (m === 'GET') return json(res, 200, state.plan.names().map((n) => { const v = state.plan.get(n === 'default' ? '' : n); return { name: n, steps: v.steps.length, done: v.steps.filter((x) => x.status === 'done').length }; }));
        }
        if ((g = /^\/api\/progress\/plans\/([\w-]+)$/.exec(p)) && m === 'DELETE') { state.plan.close(state.plan.resolve(g[1])); return json(res, 200, { ok: true }); }
        const plan = state.plan.resolve(url.searchParams.get('plan') || undefined);
        if (p === '/api/progress' && m === 'GET') return json(res, 200, state.plan.get(plan));
        if (p === '/api/progress/diagram') {
          if (m === 'GET') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(state.plan.get(plan).diagram); }
          if (m === 'PUT') { state.plan.setDiagram(plan, (await readBody(req, 1024 * 1024)).toString('utf8')); return json(res, 200, { ok: true }); }
        }
        if (p === '/api/progress/steps') {
          if (m === 'GET') return json(res, 200, state.plan.get(plan).steps);
          if (m === 'POST') { const body = await readJson(req); return json(res, 200, state.plan.updateStep(plan, body.name, body)); }
          if (m === 'PUT') { state.plan.setSteps(plan, await readJson(req)); return json(res, 200, { ok: true }); }
        }
        if ((g = /^\/api\/progress\/steps\/([^/]+)$/.exec(p)) && m === 'PATCH') { state.plan.patchStep(plan, decodeURIComponent(g[1]), await readJson(req)); return json(res, 200, { ok: true }); }
      }
      if (p === '/api/progress/history' && m === 'GET') return json(res, 200, fs.existsSync(l.history) ? fs.readdirSync(l.history).filter((f) => f.endsWith('.mmd')).sort() : []);
      if ((g = /^\/api\/progress\/history\/([\w.-]+\.mmd)$/.exec(p)) && m === 'GET') {
        const f = inside(l.history, g[1]); if (!f || !fs.existsSync(f)) throw new HttpError(404, `no history entry ${g[1]}`);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); return res.end(fs.readFileSync(f, 'utf8'));
      }

      if (p === '/api/presenter') {
        if (m === 'GET') { const { on, zoom } = readPresenter(stateDir); return json(res, 200, { on, zoom }); }
        if (m === 'POST') { // the file is the source of truth; the watcher then pushes the change to the pages
          try { const b = await readJson(req); const r = setPresenter(stateDir, b?.on === undefined && b?.zoom === undefined ? 'toggle' : b.on, b?.zoom); state.rescan(); return json(res, 200, r); }
          catch (e) { if (e instanceof PresenterError) throw new HttpError(400, e.message); throw e; }
        }
      }
      if (p === '/api/fx') {
        // effects belong to one workspace: ?ws=NAME (GET) or "ws" in the body (POST); none means main
        const fxDir = (name) => { try { return name && name !== 'main' ? wsapi.workspaceDir(stateDir, wsapi.findWorkspace(stateDir, String(name), [])) : stateDir; } catch (e) { if (e instanceof wsapi.WorkspaceError) throw new HttpError(e.status || 404, e.message); throw e; } };
        if (m === 'GET') { const f = readFx(fxDir(url.searchParams.get('ws'))); return json(res, 200, { effect: f.effect, intensity: f.intensity, effects: EFFECTS }); }
        if (m === 'POST') { // the file is the source of truth; the watcher then pushes the change to the pages
          try { const b = await readJson(req); const f = setFx(fxDir(b.ws), b.effect, b.intensity); state.rescan(); return json(res, 200, { ...f, effects: EFFECTS }); }
          catch (e) { if (e instanceof FxError) throw new HttpError(400, e.message); throw e; }
        }
      }
      if (p === '/api/limits' && m === 'GET') return json(res, 200, await limits.get(url.searchParams.get('refresh') === '1'));
      if ((g = /^\/api\/ai\/([a-z-]+)$/.exec(p)) && m === 'POST') {
        // AI suggestions: the answer is data for the page to show, never applied here..
        const b = await readJson(req, 256 * 1024);
        // running the commands the user just confirmed is not a model call; every command is validated again here
        // a page that cancels (or goes away) aborts the request: the model call is killed, a running command batch stops
        const gone = new AbortController(); res.on('close', () => { if (!res.writableEnded) gone.abort(); });
        if (g[1] === 'palette-run') return json(res, 200, { results: await runCommands(b?.commands, { cwd, stateDir, ws: b?.ws, signal: gone.signal }) });
        if (aiBusy) throw new HttpError(429, 'another AI request is still running; wait for it to finish');
        aiBusy = true;
        try {
          if (g[1] === 'commit-message') return json(res, 200, await ai.commitMessage());
          if (g[1] === 'board') return json(res, 200, await ai.board(b));
          if (g[1] === 'git-history') return json(res, 200, await ai.history(b));
          if (g[1] === 'palette') {
            let bookmarks = []; try { const v = JSON.parse(fs.readFileSync(l.bookmarks, 'utf8')); if (Array.isArray(v)) bookmarks = v; } catch { /* none */ }
            return json(res, 200, await planPalette(ai, b, cwd, { context: buildContext({ snapshot: state.snapshot(), bookmarks, cwd, root: fsapi.getRoot() }), signal: gone.signal }));
          }
        } finally { aiBusy = false; }
        throw new HttpError(404, `unknown AI task ${g[1]}`);
      }
      if (p === '/api/desktop' && m === 'POST') return json(res, 200, openDesktop());
      if (p === '/api/boards' && m === 'GET') return json(res, 200, listBoardFiles(stateDir, state.widgetNames(), (n) => state.widgetMeta(n), (n) => !!state.getPanel(`w-${n}`)));
      if (p === '/api/timers' && m === 'POST') return json(res, 200, startTimer(await readJson(req)));
      if (p === '/api/timers/mode' && m === 'GET') return json(res, 200, { combine: readCombine(stateDir) });
      if (p === '/api/timers/mode' && m === 'PUT') { const b = await readJson(req); if (typeof b?.combine !== 'boolean') throw new HttpError(400, 'combine must be true or false'); setCombine(stateDir, b.combine); return json(res, 200, { combine: b.combine }); }
      if (p === '/api/examples' && m === 'GET') return json(res, 200, exampleList());
      if ((g = /^\/api\/examples\/([\w-]+)\/open$/.exec(p)) && m === 'POST') return json(res, 200, openExample(g[1], await readJson(req)));
      if ((g = /^\/api\/git\/(status|stage|unstage|commit|push)$/.exec(p))) {
        const body = m === 'POST' ? await readJson(req) : {}; const want = body.dir ?? url.searchParams.get('dir') ?? '';
        if (typeof want !== 'string') throw new HttpError(400, 'dir must be a string');
        const dir = path.isAbsolute(want) ? want : cwd;
        try {
          if (g[1] === 'status' && m === 'GET') return json(res, 200, await gitClient.status(dir));
          if (g[1] === 'stage' && m === 'POST') return json(res, 200, await gitClient.stage(dir, body.paths));
          if (g[1] === 'unstage' && m === 'POST') return json(res, 200, await gitClient.unstage(dir, body.paths));
          if (g[1] === 'commit' && m === 'POST') return json(res, 200, await gitClient.commit(dir, body.message));
          if (g[1] === 'push' && m === 'POST') return json(res, 200, await gitClient.push(dir));
        } catch (e) { if (e instanceof gitapi.GitError) throw new HttpError(e.status, e.message); throw e; }
      }
      if (p === '/api/files' && m === 'GET') return json(res, 200, { dir: cwd, files: discover.files(cwd) });
      if (p === '/api/tasks' && m === 'GET') return json(res, 200, discover.tasks(cwd));
      if (p === '/api/ports' && m === 'GET') return json(res, 200, discover.ports(procRoot).filter((x) => x.port !== server.address()?.port));
      if (p === '/api/report' && m === 'GET') {
        // a markdown summary of the session for hand-offs: progress, runs, windows
        const prog = state.getProgress();
        const icon = { todo: '[ ]', running: '[~]', done: '[x]', blocked: '[!]', skipped: '[-]' };
        const lines = [`# Hatch session report`, '', `Generated ${new Date().toISOString()} for tmux session \`${cfg.session}\` in \`${cwd}\`.`, ''];
        lines.push('## Progress', '', ...(prog.steps.length ? prog.steps.map((s) => `- ${icon[s.status] || '[ ]'} ${s.title} (${s.status})`) : ['No steps recorded.']), '');
        if (prog.diagram.trim()) lines.push('```mermaid', prog.diagram.trim(), '```', '');
        const rs = runs.all(); lines.push('## Runs', '', ...(rs.length ? rs.map((r) => `- \`${r.cmd.slice(0, 100)}\`: ${r.state === 'running' ? 'running' : `exit ${r.code}${r.ended ? ` in ${((r.ended - r.started) / 1000).toFixed(1)}s` : ''}`}`) : ['No runs.']), '');
        const ps = state.listPanels(); lines.push('## Windows', '', ...(ps.length ? ps.map((x) => `- ${x.type}: ${x.title}${x.ws ? ` (workspace ${x.ws})` : ''}`) : ['None open.']), '');
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }); return res.end(lines.join('\n'));
      }
      if (p === '/api/clientlog' && m === 'POST') {
        // the page reports its own JavaScript errors so they can be found in the server log (at most 30 per minute)
        const b = await readJson(req, 16 * 1024); const t = Date.now();
        clientLog.stamps = clientLog.stamps.filter((x) => t - x < 60000);
        const clean = (v, n) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, n); // no newlines or escape codes: they could forge log lines or replay in a terminal that tails the log
        let big = false; try { big = fs.statSync(logFile).size > 5 * 1024 * 1024; } catch { /* no log yet */ }
        if (!big && clientLog.stamps.length < 30) { clientLog.stamps.push(t); log(`client error: ${clean(b.message, 300)} at ${clean(b.source, 120)}:${Number(b.line) || 0} [${clean(b.agent, 80)}]`); }
        return json(res, 200, { ok: true });
      }
      if (p === '/api/copy' && m === 'POST') {
        // box -> browser clipboard: the page copies it, or offers a Copy button when the browser wants a click first
        const b = await readJson(req, 2 * 1024 * 1024);
        if (typeof b.text !== 'string' || !b.text) throw new HttpError(400, 'copy needs text');
        bus.emit('copy', { text: b.text.slice(0, 1024 * 1024), label: typeof b.label === 'string' ? b.label.slice(0, 80) : '' });
        return json(res, 200, { ok: true, bytes: Buffer.byteLength(b.text) });
      }
      if (p === '/api/screenshot' && m === 'POST') {
        // PNG of an open widget/board window, drawn by one browser tab (no headless browser on the box); see screenshots.js
        const b = await readJson(req);
        const ws = typeof b.ws === 'string' && b.ws ? b.ws : 'main';
        const panel = findWidgetPanel(state.listPanels(), b.name, ws);
        const scale = b.scale === undefined ? 2 : Number(b.scale);
        if (!(scale >= 0.25 && scale <= 4)) throw new HttpError(400, 'scale must be a number from 0.25 to 4');
        const where = panel.ws || 'main';
        const r = await screenshots.request({ panel: panel.id, abstract: !!b.abstract, scale }, (c) => c && (presence.get(c.cid) || 'main') === where);
        return json(res, 200, { ...r, panel: panel.id, title: panel.title, abstract: !!b.abstract });
      }
      if ((g = /^\/api\/screenshot\/(s\w+)$/.exec(p)) && m === 'POST') { screenshots.answer(g[1], await readJson(req, 64 * 1024 * 1024)); return json(res, 200, { ok: true }); }
      if (p === '/api/widget-action' && m === 'POST') {
        // an action for an open widget window (play, pause, ...), delivered by one browser tab to the widget's hatch.onAction handler; see widget-actions.js
        const b = await readJson(req);
        if (typeof b.action !== 'string' || !/^[\w.-]{1,40}$/.test(b.action)) throw new HttpError(400, 'action must be a short name (letters, digits, - _ .)');
        const panel = findWidgetPanel(state.listPanels(), b.name, typeof b.ws === 'string' && b.ws ? b.ws : 'main');
        const where = panel.ws || 'main';
        const r = await widgetActions.request({ panel: panel.id, action: b.action, payload: b.payload }, (c) => c && (presence.get(c.cid) || 'main') === where);
        return json(res, 200, { ...r, panel: panel.id, minimized: panel.minimized === true });
      }
      if ((g = /^\/api\/widget-action\/(a\w+)$/.exec(p)) && m === 'POST') { widgetActions.answer(g[1], await readJson(req)); return json(res, 200, { ok: true }); }
      if (p === '/api/runs' && m === 'POST') { const b = await readJson(req); return json(res, 201, runs.start(b.cmd, typeof b.cwd === 'string' && path.isAbsolute(b.cwd) ? b.cwd : undefined)); }
      if (p === '/api/runs' && m === 'GET') return json(res, 200, runs.list());
      if ((g = /^\/api\/runs\/(r\w+)(\/stream|\/output)?$/.exec(p))) {
        if (m === 'GET' && g[2] === '/output') { const text = runs.output(g[1], url.searchParams.has('max') ? Number(url.searchParams.get('max')) : undefined); res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); return res.end(text); }
        if (m === 'GET' && g[2]) return runs.watch(g[1], req, res);
        if (m === 'GET') return json(res, 200, runs.get(g[1]));
        if (m === 'DELETE') return json(res, 200, runs.stop(g[1]));
      }
      if (p === '/api/ask' && m === 'POST') {
        // a question for the user (Emacs y-or-n-p idea): the browser shows a dialog, `hatch ask` waits for the answer
        const b = await readJson(req);
        if (typeof b.question !== 'string' || !b.question.trim()) throw new HttpError(400, 'ask needs a question');
        if (b.freeText !== undefined && typeof b.freeText !== 'boolean') throw new HttpError(400, 'freeText must be true or false');
        if (b.choices !== undefined && (!Array.isArray(b.choices) || b.choices.length > 8 || b.choices.some((choice) => typeof choice !== 'string' || !choice.trim() || choice.length > 200) || new Set(b.choices).size !== b.choices.length)) throw new HttpError(400, 'choices must be at most 8 distinct non-empty strings of up to 200 characters');
        const choices = Array.isArray(b.choices) && b.choices.length ? [...b.choices] : (b.freeText ? [] : ['Yes', 'No']);
        const a = { id: `q${crypto.randomBytes(8).toString('hex')}`, question: b.question.slice(0, 1000), choices, freeText: !!b.freeText, answer: null, created: Date.now() };
        asks.set(a.id, a);
        bus.emit('ask', { id: a.id, question: a.question, choices, freeText: a.freeText });
        bus.emit('notify', { text: `Claude asks: ${a.question.slice(0, 200)}`, level: 'warn' });
        return json(res, 201, { id: a.id });
      }
      if ((g = /^\/api\/ask\/(q\w+)(\/answer)?$/.exec(p))) {
        const a = asks.get(g[1]); if (!a) throw new HttpError(404, `no question ${g[1]} (it may have been cancelled or the server restarted)`);
        if (m === 'GET' && !g[2]) return json(res, 200, { id: a.id, answered: a.answer !== null, answer: a.answer });
        if (m === 'POST' && g[2]) {
          const b = await readJson(req); if (typeof b.answer !== 'string') throw new HttpError(400, 'answer must be a string');
          if (asks.get(a.id) !== a) throw new HttpError(404, 'this question was cancelled before the answer arrived');
          if (a.answer !== null) { if (a.answer === b.answer) return json(res, 200, { ok: true }); throw new HttpError(409, 'this question has already been answered'); }
          if (!a.freeText && !a.choices.includes(b.answer)) throw new HttpError(400, 'answer must be one of the offered choices');
          a.answer = b.answer; bus.emit('ask-done', { id: a.id }); setTimeout(() => asks.delete(a.id), 60000).unref();
          return json(res, 200, { ok: true });
        }
        if (m === 'DELETE' && !g[2]) { asks.delete(a.id); bus.emit('ask-done', { id: a.id }); return json(res, 200, { ok: true }); }
      }
      if (p === '/api/schedules') {
        if (m === 'GET') return json(res, 200, schedules.status());
        if (m === 'PUT') {
          const body = await readJson(req); const r = checkSchedules(body);
          if (r.errors.length) throw new HttpError(400, r.errors.join('; '));
          atomicWrite(l.schedules, `${JSON.stringify(body, null, 2)}\n`); schedules.load(); return json(res, 200, schedules.status());
        }
      }
      if (p === '/api/bookmarks') {
        // bookmarks (Emacs): named files or folders. The kind is looked up when listing, so a moved path shows as missing, not as an error.
        let list = []; try { const v = JSON.parse(fs.readFileSync(l.bookmarks, 'utf8')); if (Array.isArray(v)) list = v.filter((b) => b && typeof b.name === 'string' && typeof b.path === 'string'); } catch { /* none or broken: empty */ }
        if (m === 'GET') return json(res, 200, list.map((b) => { let kind = 'missing'; try { kind = fs.statSync(b.path).isDirectory() ? 'dir' : 'file'; } catch { /* gone */ } return { name: b.name, path: b.path, kind }; }));
        if (m === 'PUT') {
          const body = await readJson(req); if (!Array.isArray(body)) throw new HttpError(400, 'bookmarks must be an array of {name, path}');
          const clean = body.filter((b) => b && typeof b.name === 'string' && b.name.trim() && typeof b.path === 'string' && path.isAbsolute(b.path)).map((b) => ({ name: b.name.trim().slice(0, 60), path: path.resolve(b.path) }));
          atomicWrite(l.bookmarks, `${JSON.stringify(clean, null, 2)}\n`); return json(res, 200, clean);
        }
      }
      if (p === '/api/commands') {
        // saved commands: [{name, text, enter}] typed into the terminal from the palette (like VS Code tasks)
        if (m === 'GET') return json(res, 200, readCommands());
        if (m === 'PUT') {
          const body = await readJson(req);
          if (!Array.isArray(body)) throw new HttpError(400, 'commands must be a JSON array of {name, text, enter?}');
          const clean = body.map((c) => ({ name: String(c?.name ?? '').trim(), text: String(c?.text ?? ''), enter: c?.enter !== false, ...(c?.paste === true && { paste: true }) })).filter((c) => c.name && c.text);
          atomicWrite(l.commands, `${JSON.stringify(clean, null, 2)}\n`);
          return json(res, 200, clean);
        }
      }
      if (p === '/api/watches') {
        // watches: notify on output patterns or idle time; see src/watches.js
        if (m === 'GET') { try { return json(res, 200, fs.existsSync(l.watches) ? JSON.parse(fs.readFileSync(l.watches, 'utf8')) : []); } catch { return json(res, 200, []); } }
        if (m === 'PUT') {
          const body = await readJson(req); const r = checkWatches(body);
          if (r.errors.length) throw new HttpError(400, r.errors.join('; '));
          atomicWrite(l.watches, `${JSON.stringify(body, null, 2)}\n`); watches.load();
          return json(res, 200, body);
        }
      }
      if (p === '/api/notify' && m === 'POST') {
        const b = await readJson(req);
        if (typeof b.text !== 'string' || !b.text) throw new HttpError(400, 'notify needs text');
        bus.emit('notify', { text: b.text.slice(0, 500), level: ['info', 'warn', 'done'].includes(b.level) ? b.level : 'info' });
        return json(res, 200, { ok: true });
      }

      if (p === '/api/widgets' && m === 'GET') return json(res, 200, state.widgetNames().map((name) => ({ name, ...state.widgetMeta(name), open: !!state.getPanel(`w-${name}`) })));
      if ((g = /^\/api\/widgets\/([\w-]+)$/.exec(p))) {
        if (m === 'PUT') { putWidget(g[1], await readJson(req, 4 * 1024 * 1024)); return json(res, 200, { ok: true }); }
        if (m === 'DELETE') {
          if (state.getPanel(`w-${g[1]}`)) state.deletePanel(`w-${g[1]}`, { trash: false });
          fs.rmSync(path.join(l.widgets, g[1]), { recursive: true, force: true }); state.rescan(); return json(res, 200, { ok: true });
        }
      }
      if ((g = /^\/api\/widgets\/([\w-]+)\/reload$/.exec(p)) && m === 'POST') { if (!state.bumpWidget(g[1])) throw new HttpError(404, `no widget ${g[1]}`); for (const n of state.widgetNames()) if (state.widgetMeta(n)?.copyOf === g[1]) state.bumpWidget(n); return json(res, 200, { ok: true }); } // a widget's per-workspace copies reload with it
      if ((g = /^\/api\/source\/([\w-]+)\/([\w-]+)$/.exec(p)) && m === 'GET') {
        const def = widgetSource(g[1], g[2]);
        return sse(req, res, (fn) => sources.subscribe(def, fn));
      }
      // ---- login administration (`hatch-server sessions|logout|rotate-token|panic|code|code --revoke` call these) ----
      if (p === '/api/auth/sessions' && m === 'GET') return json(res, 200, sessions.list());
      if (p === '/api/auth/sessions' && m === 'DELETE') return json(res, 200, { ended: sessions.revokeAll() });
      if ((g = /^\/api\/auth\/sessions\/([a-f0-9]{1,64})$/.exec(p)) && m === 'DELETE') {
        let ended; try { ended = sessions.revoke(g[1]); } catch (e) { throw new HttpError(400, e.message); }
        if (!ended) throw new HttpError(404, `no session with id ${g[1]} (see \`hatch-server sessions\`)`);
        return json(res, 200, { ended });
      }
      if (p === '/api/auth/once' && m === 'POST') return json(res, 200, codes.issue());
      if (p === '/api/auth/once' && m === 'DELETE') return json(res, 200, { revoked: codes.clear() });
      if (p === '/api/auth/rotate-token' && m === 'POST') {
        const next = rotateTokenFile(stateDir); cfg.token = next; const ended = sessions.revokeAll(); codes.clear(); hostSecrets.clear(); widgetSecrets.clear(); proxySecrets.clear(); log(`token rotated: ${ended} session${ended === 1 ? '' : 's'} ended`);
        return json(res, 200, { token: next, ended });
      }
      if (p === '/api/auth/panic' && m === 'POST') { // emergency: nothing issued before this moment keeps working
        const view = hasViewToken(stateDir); const next = rotateTokenFile(stateDir); cfg.token = next; const ended = sessions.revokeAll(); const links = codes.clear(); hostSecrets.clear(); widgetSecrets.clear(); proxySecrets.clear();
        log(`PANIC: token rolled, view token ${view ? 'removed' : 'absent'}, ${ended} session${ended === 1 ? '' : 's'} ended`);
        return json(res, 200, { ended, links, view });
      }
      throw new HttpError(404, `no such API route: ${m} ${p}`);
    }

    // ---- user customisation (init.el idea): state-dir custom.css / custom.js, loaded by the page when present ----
    if ((g = /^\/custom\/(custom\.css|custom\.js)$/.exec(p)) && (m === 'GET' || m === 'HEAD')) {
      const f = path.join(stateDir, g[1]);
      if (!fs.existsSync(f)) throw new HttpError(404, `no ${g[1]} in the state dir (optional)`);
      return serveFile(res, f, { 'cache-control': 'no-cache' }, req);
    }

    if (p === '/background/image' && (m === 'GET' || m === 'HEAD')) {
      const wsName = url.searchParams.get('ws') || 'main';
      const w = state.workspaces().find((x) => x.name === wsName); if (!w) throw new HttpError(404, `no workspace named ${wsName}`);
      const wd = wsapi.workspaceDir(stateDir, w);
      const b = findBackground(wd);
      if (!b.name) throw new HttpError(404, 'no background set; run `hatch set background IMAGE` (add --ws NAME for another workspace)');
      return serveImage(res, path.join(wd, b.name));
    }

    // ---- files ----
    if ((g = /^\/files\/uploads\/([\w.-]+)$/.exec(p))) {
      const f = inside(l.uploads, g[1]);
      if (!f) throw new HttpError(404, 'not found');
      return serveImage(res, f);
    }
    if (m !== 'GET' && m !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const f = inside(PUBLIC, p === '/' ? 'index.html' : safeDecode(p.slice(1)));
    if (!f) throw new HttpError(404, 'not found');
    return serveFile(res, f, path.extname(f) === '.html' ? { 'content-security-policy': PAGE_CSP, 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer' } : {}, req);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, allowedHosts)) throw new HttpError(403, hostRefusedMessage(req.headers.host));
      let url; try { url = new URL(req.url, 'http://x'); } catch { throw new HttpError(400, 'bad request URL'); } // e.g. "GET //": no stack in the log
      const why = crossSiteReason(req, { proxy: !!(parseProxyPath(url.pathname) || parseProxyResPath(url.pathname)) }); if (why) throw new HttpError(403, why);
      await route(req, res, url);
    } catch (e) {
      const status = e.status || (e instanceof TerminalError ? 400 : 500);
      if (status === 500) log(`500 ${req.method} ${String(req.url).split('?')[0]}: ${e.stack || e}`); // the query may hold a ?t= token
      if (res.headersSent) return res.end();
      json(res, status, { error: e.message });
    }
  });

  // WebSocket upgrades are only accepted for the proxy, with the same Host and token checks as everything else.
  function upgradeAuthed(req) { // same order and limits as route(): a session first, then the rate-limited token
    if (sessionOk(req)) return true;
    const key = clientKey(req); const presented = !!(req.headers['x-token'] || parseCookies(req.headers.cookie).hatch_token);
    if (presented && limiter.wait(key)) return null;
    const ok = isAuthed(req); if (!ok && presented) countFail(key, 'token'); return ok;
  }
  server.on('upgrade', (req, socket, head) => {
    const deny = () => { socket.on('error', () => {}); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); };
    let u; try { u = new URL(req.url, 'http://x'); } catch { return deny(); }
    const res = parseProxyResPath(u.pathname); let prox = res || parseProxyPath(u.pathname);
    if (prox) prox = { ...prox, rest: prox.rest + u.search };
    if (prox && crossSiteReason(req, { proxy: true, upgrade: true })) return deny();
    if (!prox || !hostAllowed(req.headers.host, allowedHosts) || !proxyPortOk(prox.port)) return deny();
    if (res ? !proxySecrets.check(res.secret, String(res.port)) : !upgradeAuthed(req)) return deny(); // a page's secret path, or the usual login
    proxyUpgrade(req, socket, head, prox);
  });

  return {
    server, state, term, bus, sources, get token() { return cfg.token; }, sessions, session: cfg.session, config: cfg,
    async listen(at = port) { // `at` lets the caller retry on another port after EADDRINUSE; the same server object can listen again
      lock ||= acquireLock(stateDir, { host }); // before binding or writing config.json: refuses when a live server owns this state dir
      state.rescan();
      for (const n of state.widgetNames()) if (state.widgetMeta(n)?.perWindow === true && !state.getPanel(`w-${n}`)) widgetWindowClosed(n); // a copy whose window is gone (closed by hand-editing, or while the server was down)
      await new Promise((resolve, reject) => { const fail = (e) => { server.off('listening', resolve); reject(e); }; server.once('error', fail); server.listen(at, host, () => { server.off('error', fail); resolve(); }); });
      const actual = server.address().port;
      lock.update({ port: actual });
      saveConfig(stateDir, { ...cfg, port: actual, host });
      cfg.port = actual;
      state.start();
      log(`hatch ${VERSION} listening on ${host}:${actual} (tmux session ${cfg.session}, state ${stateDir})`); // also makes sure the log exists for the log-tail widget
      term.setEnv?.({ HATCH_URL: `http://127.0.0.1:${actual}`, HATCH_STATE: stateDir, HATCH_WORKSPACE: 'main' });
      configGuard.start();
      // the Welcome widget, unless "Don't show again" was chosen (only the real server asks for it; tests start without)
      if (welcome && !welcomeHidden(stateDir) && !state.getPanel('w-welcome')) { try { openExample('welcome', { autoFocus: false }); } catch (e) { log(`could not open the Welcome widget: ${e.message}`); } }
      return actual;
    },
    async close() { sessions.flush(); hostSecrets.close(); widgetSecrets.close(); proxySecrets.close(); configGuard.stop(); lock?.release(); lock = null; gitClient.close(); clearInterval(streamWatch); schedules.close(); for (const t of extra.values()) t.stop(); for (const s of subs.values()) s.off(); runs.close(); watches.close(); sources.closeAll(); procs.killAll(); state.close(); bus.close(); term.stop(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
    baseUrl,
    get configGuardRunning() { return configGuard.running; },
  };
}
