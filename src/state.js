// The state dir is the single write model: panels, widgets, progress and uploads are plain files. The CLI and the
// HTTP API only write files; this module watches them and turns changes into events, so editing by hand works too.
// Hand-edited or malformed files give a warning (never a crash) and the last good state stays in place.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { findBackground, readMode } from './background.js';
import { listWorkspaces, workspaceDir } from './workspaces.js';
import { readFx } from './fx.js';
import { readPresenter } from './presenter.js';
import { readTransparency, DEFAULT_TRANSPARENCY } from './transparency.js';
import { newPageKey } from './pages.js';
import { fileDimensions, windowSizeFor } from './image-size.js';
import { sizeKey, sizeFor, readSizes, rememberSize } from './sizes.js';
import { FOLDER_RE } from '../public/folders.js';
import { createPlans } from './plans.js';
import { normalizeSteps, STEP_STATUS, findStep, unusedStepId } from './progress.js';
import { normalizeTarget, checkConversion, checklistToSteps, stepsToMarkdown, widgetHtml, freeWidgetName } from './convert.js';
export { STEP_STATUS } from './progress.js';

export const PANEL_TYPES = ['image', 'iframe', 'progress', 'widget', 'note', 'files', 'editor', 'output', 'terminal', 'git', 'trash', 'page'];
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEBOUNCE_MS = 80;
const POLL_MS = 1000;
const WATCH_BACKSTOP_MS = 2000;
const HISTORY_CAP = 50;
const TRASH_CAP = 30; // closed windows kept at most
const MIN_TRASH_PREFIX = 3; // shortest id prefix that restores a closed window
const TRASH_DAYS = 14; // ... and at most this long

export const layout = (dir) => ({
  dir,
  config: path.join(dir, 'config.json'),
  uploads: path.join(dir, 'uploads'),
  panels: path.join(dir, 'panels'),
  progress: path.join(dir, 'progress'),
  diagram: path.join(dir, 'progress', 'diagram.mmd'),
  steps: path.join(dir, 'progress', 'steps.json'),
  plans: path.join(dir, 'progress', 'plans'), // named plans: NAME.json each
  history: path.join(dir, 'progress', 'history'),
  widgets: path.join(dir, 'widgets'),
  commands: path.join(dir, 'commands.json'),
  watches: path.join(dir, 'watches.json'),
  bookmarks: path.join(dir, 'bookmarks.json'),
  schedules: path.join(dir, 'schedules.json'),
  trash: path.join(dir, 'trash'),
  log: path.join(dir, 'log'),
});

/** Makes a rename durable. Best effort: some platforms and file systems refuse to fsync a directory. */
function syncDir(dir) {
  let fd; try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch { /* not supported here */ } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

/** Publish a complete file with its final permissions; failed writes leave the destination intact. */
export function atomicWrite(file, data, { mode } = {}) {
  if (mode === undefined) {
    try { const st = fs.lstatSync(file); if (st.isFile()) mode = st.mode & 0o777; }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd; let created = false;
  try {
    // Exclusive creation avoids following a pre-existing link. Contents stay private while being written.
    fd = fs.openSync(tmp, 'wx', 0o600); created = true;
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, mode ?? (0o666 & ~process.umask()));
    fs.fsyncSync(fd); // the data is on disk before the rename publishes it: a crash or power loss must not leave an empty file
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file); created = false;
    syncDir(path.dirname(file));
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* retain the original failure */ } }
    if (created) { try { fs.unlinkSync(tmp); } catch { /* best effort after an I/O failure */ } }
  }
}

export function ensureLayout(dir) {
  const l = layout(dir);
  for (const d of [l.dir, l.uploads, l.panels, l.progress, l.widgets, l.log]) fs.mkdirSync(d, { recursive: true });
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n'); // the state dir never belongs in a repo
  return l;
}

/** config.json: token (128 bit, made at first start), port, session. Missing or unreadable: made again. */
export function projectSession(dir) {
  const canonical = fs.realpathSync(dir);
  const project = path.basename(path.dirname(canonical)).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'project';
  const hash = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 8);
  return `hatch-${project}-${hash}`;
}

const LAST_GOOD = 'config.last-good.json'; // private copy of the last config that had a valid token, for recovery after a damaged write
const validToken = (t) => typeof t === 'string' && t.length >= 16 && !/[\s;"\\\x00-\x1f\x7f-\uffff]/.test(t);
export function loadConfig(dir, overrides = {}, { warn = () => {} } = {}) {
  const l = ensureLayout(dir);
  let cfg = {}; let original; let newToken = false; const problems = [];
  try { original = fs.readFileSync(l.config); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`cannot read ${l.config}: ${e.message}; check its permissions before starting Hatch`); }
  if (original !== undefined) {
    try { cfg = JSON.parse(original.toString('utf8')); }
    catch { problems.push('invalid JSON'); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) { problems.push('configuration must be a JSON object'); cfg = {}; }
  }
  if (!validToken(cfg.token)) {
    if (cfg.token !== undefined) problems.push('invalid token');
    cfg.token = crypto.randomBytes(16).toString('hex'); newToken = true;
  }
  if (cfg.session !== undefined && (typeof cfg.session !== 'string' || !cfg.session.trim() || /[\x00-\x1f\x7f:.]/.test(cfg.session))) {
    problems.push('invalid tmux session'); delete cfg.session;
  }
  if (cfg.allowedHosts !== undefined && (!Array.isArray(cfg.allowedHosts) || cfg.allowedHosts.some((host) => typeof host !== 'string'))) {
    problems.push('allowedHosts must be an array of host names');
    cfg.allowedHosts = Array.isArray(cfg.allowedHosts) ? cfg.allowedHosts.filter((host) => typeof host === 'string') : [];
  }
  // A config.json that exists but is empty or damaged (typically a crash during a write) must not silently end every login: the token
  // comes back from the last known good copy when there is one; otherwise a new one is made and the warning says so.
  let restored = false;
  if (newToken && original !== undefined) {
    try {
      const good = JSON.parse(fs.readFileSync(path.join(dir, LAST_GOOD), 'utf8'));
      if (validToken(good.token)) { cfg = { ...good, ...cfg, token: good.token }; newToken = false; restored = true; }
    } catch { /* no usable copy */ }
  }
  cfg.session = overrides.session || cfg.session || projectSession(l.dir);
  if (overrides.port !== undefined) cfg.port = overrides.port;
  if (overrides.host) cfg.host = overrides.host;
  let backup;
  if (original !== undefined && problems.length) {
    backup = `config.invalid-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`;
    atomicWrite(path.join(dir, backup), original, { mode: 0o600 });
  }
  atomicWrite(l.config, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  saveLastGood(dir, cfg);
  if (newToken) atomicWrite(path.join(dir, 'token-changed'), `${new Date().toISOString()}\n`); // keep in step with token.js
  if (backup) warn(`Recovered ${problems.join('; ')}. Original saved in ${backup}; review that backup to restore any needed settings.${restored ? ' The login token was restored from the last known good copy.' : newToken && original !== undefined ? ' A NEW login token was made (no earlier copy existed): every browser must log in again with `hatch-server token`.' : ''}`);
  return cfg;
}

export function saveLastGood(dir, cfg) { try { if (validToken(cfg.token)) atomicWrite(path.join(dir, LAST_GOOD), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 }); } catch { /* a copy that cannot be written must not stop the server */ } }
export function saveConfig(dir, cfg) { atomicWrite(layout(dir).config, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 }); saveLastGood(dir, cfg); }

const parseJson = (file) => {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { return { ok: false, error: e.message }; }
};
/** An iframe panel may show http(s) pages and the Hatch proxy (/proxy/PORT/...), nothing else: a javascript: or data: URL would run in Hatch's own page. */
export const iframeUrlOk = (u) => typeof u === 'string' && (/^https?:\/\/[^\s]+$/i.test(u) || /^\/proxy\/\d{1,5}(\/|\?|#|$)/.test(u));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Normalises a panel object from a file or the API. Returns { panel } or { error }. */
export function checkPanel(p, id) {
  if (!isObj(p)) return { error: 'a panel must be a JSON object' };
  if (!PANEL_TYPES.includes(p.type)) return { error: `type must be one of ${PANEL_TYPES.join(', ')}` };
  const props = isObj(p.props) ? p.props : {};
  if (p.type === 'image' && typeof props.src !== 'string') return { error: 'image panels need props.src' };
  if (p.type === 'iframe' && typeof props.url !== 'string') return { error: 'iframe panels need props.url' };
  if (p.type === 'iframe' && !iframeUrlOk(props.url)) return { error: 'iframe props.url must be an http(s) URL or a /proxy/PORT/ path (javascript:, data: and other schemes are refused)' };
  if (p.type === 'widget' && !NAME_RE.test(String(props.name))) return { error: 'widget panels need props.name (letters, digits, - and _)' };
  if (p.type === 'progress' && props.plan !== undefined && !NAME_RE.test(String(props.plan))) return { error: 'progress panels take an optional props.plan (letters, digits, - and _)' };
  if (p.type === 'note' && typeof props.markdown !== 'string') return { error: 'note panels need props.markdown' };
  if (p.type === 'git' && props.dir !== undefined && typeof props.dir !== 'string') return { error: 'git panels take an optional props.dir' };
  if (p.type === 'terminal' && !NAME_RE.test(String(props.name))) return { error: 'terminal panels need props.name (letters, digits, - and _)' };
  if (p.type === 'output' && typeof props.cmd !== 'string') return { error: 'output panels need props.cmd' };
  if (p.type === 'editor' && typeof props.path !== 'string') return { error: 'editor panels need props.path' };
  if (p.type === 'page' && typeof props.path !== 'string') return { error: 'page panels need props.path (an HTML file)' };
  if (p.type === 'files' && props.path !== undefined && typeof props.path !== 'string') return { error: 'files panels take an optional props.path' };
  if (p.type === 'files' && props.hidden !== undefined && typeof props.hidden !== 'boolean') return { error: 'files panels take an optional boolean props.hidden (show dotfiles)' };
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : undefined);
  const out = {
    id, type: p.type, title: typeof p.title === 'string' ? p.title : p.type,
    placement: p.placement === 'dock' ? 'dock' : 'float',
    props, created: typeof p.created === 'string' ? p.created : new Date().toISOString(),
  };
  for (const k of ['x', 'y', 'w', 'h']) if (num(p[k]) !== undefined) out[k] = num(p[k]);
  if (Number.isInteger(p.dockOrder) && p.dockOrder >= 0) out.dockOrder = p.dockOrder; // position in the dock column; absent = after the numbered ones
  if (Number.isFinite(p.opacity)) { const o = Math.max(20, Math.min(100, Math.round(p.opacity))); out.opacity = o; } // percent for this window alone; 100 = explicitly opaque (ignores the global transparency); absent = follows the global setting
  if (p.autoFocus === false) out.autoFocus = false;
  if (p.maximized === true) out.maximized = true;
  if (p.center === true && out.placement === 'float') out.center = true; // opened centered in the visible area (the page computes it); any explicit x moves it away
  if (typeof p.activation === 'string') out.activation = p.activation;
  if (p.minimized === true) out.minimized = true;
  if (typeof p.folder === 'string' && FOLDER_RE.test(p.folder)) out.folder = p.folder; // taskbar folder (flat); a bad name from a hand edit is ignored, the window stays loose
  if (out.folder && Number.isInteger(p.folderOrder) && p.folderOrder >= 0) out.folderOrder = p.folderOrder; // position among the folder's members; absent = join order
  if (p.sticky === true) out.sticky = true; // shown in every workspace
  if (typeof p.ws === 'string' && NAME_RE.test(p.ws) && p.ws !== 'main') out.ws = p.ws; // workspace (virtual desktop); main is the default and is not stored
  return { panel: out };
}

/** Tracks the state dir. `emit(event, data)` receives panel/progress/widget/warning events. */
export function createState(dir, { emit = () => {}, poll = false, log = () => {} } = {}) {
  const l = ensureLayout(dir);
  const panels = new Map();      // id -> panel (last good)
  const warnings = new Map();    // file -> message
  const widgetRev = new Map();   // name -> { rev, sig, meta }
  let progress = { diagram: '', steps: [] };
  let progressSig = '';
  let background = null; // main's background: { url, rev, mode } or null
  const backgrounds = new Map(); // workspace name -> { url, rev, mode } (only those that have one); main is mirrored in `background`
  let wsList = []; let wsSig = ''; // [{ name, id }] from workspaces.json plus names seen on windows
  const fxs = new Map(); // workspace name -> { effect, intensity } (only those with an effect); each workspace has its own fx.json
  let fx = { effect: null, intensity: 50 }; // main's background effect (null = none) and its intensity, mirrored for old clients
  let transparency = DEFAULT_TRANSPARENCY;  // percent, 0 = opaque
  let windowTransparency = 0; // percent for windows never set one by one; 0 = opaque, 'follow' = same as `transparency`
  let presenter = { on: false, zoom: 1.25 }; // presenter mode (presenter.json): the page overlays it on transparency, effects and font size
  let watcher = null; let pollTimer = null; let debounce = null; let closed = false;

  const warn = (file, message) => {
    if (message === null) { if (warnings.delete(file)) emit('warning', { file, message: null }); return; }
    if (warnings.get(file) === message) return;
    warnings.set(file, message);
    log(`warning ${file}: ${message}`);
    emit('warning', { file, message });
  };

  const plansApi = createPlans({ dir: l.plans, emit, warn, write: atomicWrite, defaultPlan: () => progress });

  function scanPanels() {
    const seen = new Set();
    for (const f of fs.readdirSync(l.panels)) {
      if (!f.endsWith('.json') || f.endsWith('.tmp')) continue;
      const id = f.slice(0, -5);
      const rel = `panels/${f}`;
      if (!NAME_RE.test(id)) { warn(rel, 'panel file names must be letters, digits, - and _'); continue; }
      seen.add(id); // a broken file keeps the previous panel on screen
      const r = parseJson(path.join(l.panels, f));
      if (!r.ok) { warn(rel, `invalid JSON: ${r.error}`); continue; }
      const c = checkPanel(r.value, id);
      if (c.error) { warn(rel, c.error); continue; }
      warn(rel, null);
      const before = panels.get(id);
      if (!before || JSON.stringify(before) !== JSON.stringify(c.panel)) {
        panels.set(id, c.panel);
        emit('panel', { action: before ? 'updated' : 'created', panel: c.panel });
      }
    }
    for (const id of [...panels.keys()]) {
      if (!seen.has(id)) { const p = panels.get(id); panels.delete(id); warn(`panels/${id}.json`, null); emit('panel', { action: 'removed', panel: p }); }
    }
  }

  function readSteps() {
    if (!fs.existsSync(l.steps)) { warn('progress/steps.json', null); return []; }
    const r = parseJson(l.steps);
    if (!r.ok) { warn('progress/steps.json', `invalid JSON: ${r.error}`); return null; }
    try {
      const steps = normalizeSteps(r.value);
      warn('progress/steps.json', null); return steps;
    } catch (e) { warn('progress/steps.json', e.message); return null; }
  }

  function scanProgress() {
    let diagram = progress.diagram;
    try { diagram = fs.existsSync(l.diagram) ? fs.readFileSync(l.diagram, 'utf8') : ''; } catch (e) { warn('progress/diagram.mmd', e.message); }
    const steps = readSteps() ?? progress.steps;
    const sig = JSON.stringify([diagram, steps]);
    if (sig === progressSig) return;
    progressSig = sig; progress = { diagram, steps };
    emit('progress', progress);
  }

  // A widget's revision changes when any of its files changes; the browser reloads the iframe on that. The one exception
  // is a top-level data/ folder: it is where a widget keeps what it writes at run time (downloads, saved items), and
  // reloading the widget every time it saves something would wipe what it is showing.
  function dirSig(d) {
    let sig = '';
    const walk = (p) => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const f = path.join(p, e.name);
        if (e.isDirectory()) { if (!(p === d && e.name === 'data')) walk(f); }
        else if (!e.name.endsWith('.tmp')) { const s = fs.statSync(f); sig += `${f}:${s.size}:${s.mtimeMs};`; }
      }
    };
    try { walk(d); } catch { /* vanished while scanning */ }
    return sig;
  }

  function readWidgetMeta(name) {
    const file = path.join(l.widgets, name, 'widget.json');
    if (!fs.existsSync(file)) return {};
    const r = parseJson(file);
    if (!r.ok) { warn(`widgets/${name}/widget.json`, `invalid JSON: ${r.error}`); return null; }
    warn(`widgets/${name}/widget.json`, null);
    return isObj(r.value) ? r.value : {};
  }

  function scanWidgets() {
    const seen = new Set();
    for (const e of fs.readdirSync(l.widgets, { withFileTypes: true })) {
      if (!e.isDirectory() || !NAME_RE.test(e.name)) continue;
      seen.add(e.name);
      const sig = dirSig(path.join(l.widgets, e.name));
      const before = widgetRev.get(e.name);
      if (before && before.sig === sig) continue;
      const meta = readWidgetMeta(e.name) ?? before?.meta ?? {};
      const hasIndex = fs.existsSync(path.join(l.widgets, e.name, 'index.html'));
      if (!hasIndex) warn(`widgets/${e.name}/index.html`, 'missing: a widget needs an index.html');
      else warn(`widgets/${e.name}/index.html`, null);
      const rev = (before?.rev ?? 0) + 1;
      widgetRev.set(e.name, { rev, sig, meta });
      emit('widget', { name: e.name, rev, meta, removed: false });
    }
    for (const name of [...widgetRev.keys()]) {
      if (!seen.has(name)) { widgetRev.delete(name); emit('widget', { name, rev: 0, meta: {}, removed: true }); }
    }
  }

  // Each workspace has its own background (main: the state dir itself, others: workspaces/<id>/); the registry says which exist.
  function scanWorkspaces() {
    const r = listWorkspaces(dir, [...panels.values()]);
    warn('workspaces.json', r.problem || null);
    const sig = JSON.stringify(r.list);
    wsList = r.list;
    if (sig !== wsSig) { wsSig = sig; emit('workspaces', { workspaces: wsList }); }
  }

  function scanBackground() {
    const seen = new Set(); const problems = [];
    for (const w of wsList) {
      const wd = workspaceDir(dir, w);
      const b = findBackground(wd); const m = readMode(wd);
      if (b.problem || m.problem) problems.push(w.name === 'main' ? (b.problem || m.problem) : `workspace ${w.name}: ${b.problem || m.problem}`);
      seen.add(w.name);
      const next = b.name ? { url: `/background/image?${w.name === 'main' ? '' : `ws=${encodeURIComponent(w.name)}&`}v=${b.rev}`, rev: b.rev, mode: m.mode } : null;
      const before = backgrounds.get(w.name) || null;
      if ((next?.rev ?? null) === (before?.rev ?? null) && next?.mode === before?.mode) continue;
      if (next) backgrounds.set(w.name, next); else backgrounds.delete(w.name);
      if (w.name === 'main') background = next;
      emit('background', { ws: w.name, background: next });
    }
    for (const n of [...backgrounds.keys()]) if (!seen.has(n)) { backgrounds.delete(n); emit('background', { ws: n, background: null }); }
    warn('background', problems[0] || null);
  }

  function scanTransparency() {
    const t = readTransparency(dir);
    warn('transparency', t.problem || null);
    if (t.percent === transparency && t.windows === windowTransparency) return;
    transparency = t.percent; windowTransparency = t.windows; emit('transparency', { transparency, windowTransparency });
  }

  function scanPresenter() {
    const p = readPresenter(dir);
    warn('presenter', p.problem || null);
    if (p.on === presenter.on && p.zoom === presenter.zoom) return;
    presenter = { on: p.on, zoom: p.zoom }; emit('presenter', presenter);
  }

  // Effects are per workspace: main's fx.json is in the state dir, the others' in their workspace dir (like the background)
  function scanFx() {
    const seen = new Set(); const problems = [];
    for (const w of wsList) {
      const f = readFx(workspaceDir(dir, w));
      if (f.problem) problems.push(w.name === 'main' ? f.problem : `workspace ${w.name}: ${f.problem}`);
      seen.add(w.name);
      const before = fxs.get(w.name) || { effect: null, intensity: 50 };
      if (f.effect === before.effect && f.intensity === before.intensity) continue;
      const next = { effect: f.effect, intensity: f.intensity };
      if (next.effect) fxs.set(w.name, next); else fxs.delete(w.name);
      if (w.name === 'main') fx = next;
      emit('fx', { ws: w.name, ...next });
    }
    for (const n of [...fxs.keys()]) if (!seen.has(n)) { fxs.delete(n); emit('fx', { ws: n, effect: null, intensity: 50 }); }
    warn('fx', problems[0] || null);
  }

  function scanSizes() { warn('sizes', readSizes(dir).problem || null); }

  function rescan() {
    if (closed) return;
    try { scanPanels(); scanWorkspaces(); scanProgress(); plansApi.scan(); scanWidgets(); scanBackground(); scanTransparency(); scanPresenter(); scanFx(); scanSizes(); } catch (e) { log(`rescan failed: ${e.message}`); }
  }

  function schedule() { clearTimeout(debounce); debounce = setTimeout(rescan, DEBOUNCE_MS); }

  function start() {
    rescan();
    if (!poll) {
      try {
        // uploads/ and log/ are noisy and irrelevant here, so they are filtered by name
        watcher = fs.watch(dir, { recursive: true }, (_ev, name) => {
          if (name && (name.endsWith('.tmp') || name.startsWith('log') || name.startsWith('uploads'))) return;
          schedule();
        });
        watcher.on('error', () => { watcher?.close(); watcher = null; clearInterval(pollTimer); pollTimer = setInterval(rescan, POLL_MS); });
        // Backstop: Node's recursive watcher on Linux tracks file inodes, so a file replaced by rename (atomicWrite, so
        // `hatch set background` and every CLI write) stops producing events after the first replacement. A slow rescan
        // catches what the watcher misses; rescan only emits when something actually changed.
        pollTimer = setInterval(rescan, WATCH_BACKSTOP_MS);
        return;
      } catch { /* recursive watch unsupported: poll instead */ }
    }
    pollTimer = setInterval(rescan, POLL_MS);
  }

  function close() { closed = true; clearTimeout(debounce); clearInterval(pollTimer); watcher?.close(); }

  const writePanel = (p) => atomicWrite(path.join(l.panels, `${p.id}.json`), `${JSON.stringify(p, null, 2)}\n`);

  function nextPanelId() {
    let max = 0;
    for (const f of fs.readdirSync(l.panels)) { const m = /^p(\d+)\.json$/.exec(f); if (m) max = Math.max(max, Number(m[1])); }
    return `p${max + 1}`;
  }

  /** The widget of this workspace that stands for `name`: `name` itself or one of its per-workspace copies (copyOf: name), if a window of it is open (or sticky) here. */
  function widgetWindowIn(name, ws) {
    const hit = [...panels.values()].find((p) => p.type === 'widget' && (p.ws || 'main') === ws && (p.props?.name === name || readWidgetMeta(p.props?.name)?.copyOf === name));
    if (hit) return hit.props.name;
    const sticky = panels.get(`w-${name}`);
    return sticky?.sticky ? name : null;
  }
  /** A widget keeps one window per instance (id w-NAME). Opening it in a second workspace makes a copy of its folder as
   *  NAME-WS (-2, -3 if taken): same code, empty data/, widget.json marked copyOf. An unused copy of this workspace is reused. */
  function copyWidgetFor(name, ws) {
    const base = readWidgetMeta(name)?.copyOf || name; // a copy of a copy is a copy of the original
    const src = path.join(l.widgets, name);
    const slug = String(ws).replace(/[^\w-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '') || 'ws';
    const stem = `${base}-${slug}`.slice(0, 60);
    let pick = null;
    for (let i = 1; !pick; i++) {
      const c = i === 1 ? stem : `${stem}-${i}`; const dest = path.join(l.widgets, c);
      if (!fs.existsSync(dest)) { pick = c; fs.cpSync(src, dest, { recursive: true, filter: (f) => path.relative(src, f).split(path.sep)[0] !== 'data' && !f.endsWith('.bak') }); const mf = path.join(dest, 'widget.json'); const m = readWidgetMeta(name) || {}; atomicWrite(mf, `${JSON.stringify({ ...m, title: m.title || name, copyOf: base }, null, 2)}\n`); }
      else if (readWidgetMeta(c)?.copyOf === base && !panels.has(`w-${c}`)) pick = c; // an earlier copy nobody shows right now
    }
    rescan();
    return pick;
  }

  /** Creates a panel file (or returns the existing singleton). Throws Error with .status 400 on bad input. */
  function createPanel(input) {
    const type = input?.type;
    const singleton = type === 'progress' ? (typeof input?.props?.plan === 'string' && NAME_RE.test(input.props.plan) ? `progress-${input.props.plan}` : 'progress') : type === 'terminal' && NAME_RE.test(String(input?.props?.name)) ? `t-${input.props.name}` : type === 'widget' && NAME_RE.test(String(input?.props?.name)) ? `w-${input.props.name}` : null;
    if (type === 'widget' && singleton) {
      // One window per widget per workspace: a widget open in another workspace is not moved here, this workspace gets its own copy
      const mine = widgetWindowIn(input.props.name, input.ws || 'main');
      if (mine && mine !== input.props.name) return createPanel({ ...input, props: { ...input.props, name: mine } });
      const other = panels.get(singleton);
      if (other && !other.sticky && (other.ws || 'main') !== (input.ws || 'main')) return createPanel({ ...input, title: input.title || readWidgetMeta(input.props.name)?.title || input.props.name, props: { ...input.props, name: copyWidgetFor(input.props.name, input.ws || 'main') } });
    }
    if (singleton && panels.has(singleton)) {
      // An explicit open should bring a minimized singleton back, without resetting its saved geometry.
      const changes = { minimized: false, autoFocus: input.autoFocus !== false, activation: crypto.randomUUID(), ws: input.ws || 'main' };
      if ((panels.get(singleton).ws || 'main') !== changes.ws) { changes.folder = null; changes.folderOrder = null; } // a folder belongs to its workspace: never carried along
      for (const key of ['maximized', 'w', 'h', 'placement']) if (input[key] !== undefined) changes[key] = input[key];
      return patchPanel(singleton, changes);
    }
    const id = singleton || nextPanelId();
    const n = panels.size;
    const draft = { placement: type === 'progress' ? 'dock' : 'float', x: 40 + (n % 6) * 28, y: 40 + (n % 6) * 28, ...sizeFor(dir, sizeKey(type, input?.props, input?.id), input?.placement || (type === 'progress' ? 'dock' : 'float')), ...input };
    if (type === 'image') {
      // One preference covers terminal commands and browser-created images. Explicit geometry wins.
      try {
        const cfg = JSON.parse(fs.readFileSync(l.config, 'utf8'));
        const size = /^(\d+)x(\d+)$/i.exec(String(cfg.imageSize || ''));
        if (size && +size[1] >= 180 && +size[1] <= 8192 && +size[2] >= 90 && +size[2] <= 8192) {
          if (input.w === undefined) draft.w = +size[1];
          if (input.h === undefined) draft.h = +size[2];
        }
        // no configured or remembered size: let the image's own size pull the default
        if (!size && !readSizes(dir).sizes.image) {
          const src = String(input?.props?.src || ''); const file = src.startsWith('/') ? src : path.join(l.uploads, src);
          const fit = src && windowSizeFor(fileDimensions(file) || {});
          if (fit) { if (input.w === undefined) draft.w = fit.w; if (input.h === undefined) draft.h = fit.h; }
        }
      } catch { /* a broken preference must not prevent opening an image */ }
    }
    if (type === 'widget') {
      const meta = readWidgetMeta(input.props.name) || {};
      draft.title = input.title || meta.title || input.props.name;
      // widget.json sets the author's default size; what the user last gave this widget beats it, an explicit size beats both
      const mem = readSizes(dir).sizes[sizeKey(type, input.props, input.id)] || {};
      if (input.center === undefined && input.x === undefined && input.y === undefined && meta.center === true) draft.center = true;
      for (const k of ['w', 'h', 'placement']) if (input[k] === undefined && meta[k] !== undefined && !(k !== 'placement' && mem[k] !== undefined)) draft[k] = meta[k];
    }
    if (type === 'page' && isObj(draft.props)) draft.props = { ...draft.props, key: newPageKey() }; // the id that authorises serving this window's files; never taken from the caller
    const c = checkPanel(draft, id);
    if (c.error) throw Object.assign(new Error(c.error), { status: 400 });
    writePanel(c.panel);
    rescan();
    return panels.get(id) || c.panel;
  }

  function patchPanel(id, patch) {
    if (patch?.ifMarkdown !== undefined) {
      if (typeof patch.ifMarkdown !== 'string') throw Object.assign(new Error('ifMarkdown must be the original note text'), { status: 400 });
      rescan();
      if (warnings.has(`panels/${id}.json`)) throw Object.assign(new Error('note file is invalid; repair it before saving'), { status: 409 });
    }
    const cur = panels.get(id);
    if (!cur) throw Object.assign(new Error(`no panel ${id}`), { status: 404 });
    if (patch?.ifMarkdown !== undefined && (cur.type !== 'note' || cur.props.markdown !== patch.ifMarkdown)) throw Object.assign(new Error('note changed since editing began; your draft was not saved'), { status: 409 });
    if (isObj(patch) && patch.folder !== undefined && patch.folder !== null && !FOLDER_RE.test(String(patch.folder))) throw Object.assign(new Error('folder must be a name of letters, digits, - and _ (up to 64), or null to take the window out of its folder'), { status: 400 });
    if (isObj(patch) && patch.folderOrder !== undefined && patch.folderOrder !== null && !(Number.isInteger(patch.folderOrder) && patch.folderOrder >= 0)) throw Object.assign(new Error('folderOrder must be a whole number from 0 up (position among the folder\'s members)'), { status: 400 });
    const merged = { ...cur };
    for (const k of ['title', 'placement', 'x', 'y', 'w', 'h', 'minimized', 'ws', 'sticky', 'autoFocus', 'maximized', 'activation', 'opacity', 'dockOrder', 'folder', 'folderOrder', 'center']) if (isObj(patch) && patch[k] !== undefined) merged[k] = patch[k];
    if (isObj(patch) && (patch.x !== undefined || patch.y !== undefined) && patch.center !== true) delete merged.center; // placed by hand: no longer centered
    if (isObj(patch?.props)) merged.props = { ...cur.props, ...patch.props };
    if (cur.type === 'page' && cur.props.key) merged.props.key = cur.props.key; // the key is made by the server when the window opens
    const c = checkPanel(merged, id);
    if (c.error) throw Object.assign(new Error(c.error), { status: 400 });
    if (!c.panel.minimized) delete c.panel.minimized;
    if (!c.panel.sticky) delete c.panel.sticky;
    writePanel(c.panel);
    // Only a deliberate resize by the user (remember: true) is remembered; tiling and maximize are not.
    if (patch?.remember === true && (patch.w !== undefined || patch.h !== undefined)) rememberSize(dir, sizeKey(c.panel.type, c.panel.props, c.panel.id), c.panel, c.panel.placement, atomicWrite);
    rescan();
    return panels.get(id);
  }

  /** Sets the transparency (percent, 0 = opaque; floored at 20% opacity like leader o) of every open window at once. Returns how many changed. */
  function setAllTransparency(percent) {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw Object.assign(new Error('transparency must be a whole number from 0 (opaque) to 100'), { status: 400 });
    const opacity = Math.max(20, 100 - percent); let changed = 0;
    for (const p of [...panels.values()]) if (p.opacity !== opacity) { patchPanel(p.id, { opacity }); changed++; }
    return changed;
  }

  /** Turns a window into another type (see convert.js), keeping title, position, size and workspace. Returns the new panel. */
  function convertPanel(id, to) {
    const cur = panels.get(id);
    if (!cur) throw Object.assign(new Error(`no panel ${id}`), { status: 404 });
    to = normalizeTarget(to);
    checkConversion(cur.type, to);
    const keep = {};
    for (const k of ['x', 'y', 'w', 'h', 'placement', 'ws', 'sticky', 'maximized', 'opacity']) if (cur[k] !== undefined) keep[k] = cur[k];
    const base = { title: cur.title, ...keep };
    let draft;
    if (cur.type === 'note' && to === 'progress') {
      const steps = checklistToSteps(cur.props.markdown);
      if (!steps.length) throw Object.assign(new Error('this note has no checklist items ("- [ ] step"); add some, then convert it to progress'), { status: 400 });
      setSteps(steps);
      draft = { type: 'progress', ...base };
    } else if (cur.type === 'progress' && to === 'note') {
      draft = { type: 'note', ...base, props: { markdown: stepsToMarkdown(progress) } };
    } else if (cur.type === 'note' && to === 'widget') {
      const name = freeWidgetName(l.widgets, cur.title);
      fs.mkdirSync(path.join(l.widgets, name), { recursive: true });
      atomicWrite(path.join(l.widgets, name, 'note.md'), cur.props.markdown);
      atomicWrite(path.join(l.widgets, name, 'index.html'), widgetHtml(cur.props.markdown));
      atomicWrite(path.join(l.widgets, name, 'widget.json'), `${JSON.stringify({ title: cur.title }, null, 2)}\n`);
      draft = { type: 'widget', ...base, props: { name } };
    } else { // widget -> note
      const src = path.join(l.widgets, String(cur.props.name), 'note.md');
      if (!fs.existsSync(src)) throw Object.assign(new Error(`widget ${cur.props.name} was not made from a note (no note.md in its folder), so there is no text to turn back into a note; create the note by hand instead`), { status: 400 });
      draft = { type: 'note', ...base, props: { markdown: fs.readFileSync(src, 'utf8') } };
    }
    // singleton targets (progress, widgets) may already be open: reuse them but give them this window's geometry
    const single = draft.type === 'progress' ? (typeof draft.props?.plan === 'string' && NAME_RE.test(draft.props.plan) ? `progress-${draft.props.plan}` : 'progress') : draft.type === 'widget' ? `w-${draft.props.name}` : null;
    let out;
    if (single && panels.has(single)) out = patchPanel(single, { ...base, minimized: false, activation: crypto.randomUUID() });
    else {
      const nid = single || nextPanelId();
      const c = checkPanel({ ...draft, autoFocus: true }, nid);
      if (c.error) throw Object.assign(new Error(c.error), { status: 400 });
      writePanel(c.panel); rescan(); out = panels.get(nid) || c.panel;
    }
    if (out.id !== id) deletePanel(id, { trash: false }); // a conversion is not a close
    return out;
  }

  /** Closing moves the file to trash/<time>-<id>.json (the panel plus `closed`), so a misclick is recoverable. */
  function deletePanel(id, { trash = true } = {}) {
    if (!panels.has(id)) throw Object.assign(new Error(`no panel ${id}`), { status: 404 });
    const file = path.join(l.panels, `${id}.json`);
    if (trash) {
      try {
        const now = new Date();
        fs.mkdirSync(l.trash, { recursive: true });
        const entry = { ...panels.get(id), closed: now.toISOString() };
        atomicWrite(path.join(l.trash, `${now.toISOString().replace(/[:.]/g, '-')}-${id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
        pruneTrash();
      } catch (e) { warn('trash', `could not keep the closed window in trash/ (${e.message}); it was closed anyway`); }
    }
    fs.rmSync(file, { force: true });
    rescan();
  }

  // Trash entries are plain files; unreadable ones warn and are skipped, never fatal.
  function readTrash() {
    if (!fs.existsSync(l.trash)) return [];
    const out = [];
    for (const f of fs.readdirSync(l.trash).filter((n) => n.endsWith('.json')).sort().reverse()) {
      const r = parseJson(path.join(l.trash, f));
      if (!r.ok) { warn(`trash/${f}`, `invalid JSON: ${r.error}`); continue; }
      const c = checkPanel(r.value, String(r.value?.id ?? ''));
      if (c.error) { warn(`trash/${f}`, c.error); continue; }
      warn(`trash/${f}`, null);
      out.push({ trashId: f.slice(0, -5), closed: typeof r.value.closed === 'string' ? r.value.closed : null, panel: c.panel, file: f });
    }
    // Short ids: a hash of the file name is stable while other entries come and go; only a collision lengthens it.
    const hashes = out.map((e) => ({ e, h: crypto.createHash('sha1').update(e.file).digest('hex') }));
    for (const { e, h } of hashes) {
      let n = 6;
      while (n < h.length && hashes.some((o) => o.e !== e && o.h.startsWith(h.slice(0, n)))) n++;
      e.fullId = e.trashId;
      e.trashId = h.slice(0, n);
    }
    return out;
  }

  function pruneTrash() {
    if (!fs.existsSync(l.trash)) return;
    const files = fs.readdirSync(l.trash).filter((n) => n.endsWith('.json')).sort().reverse(); // newest first (ISO names)
    const cutoff = Date.now() - TRASH_DAYS * 86400000;
    files.forEach((f, i) => {
      const t = Date.parse(f.slice(0, 24).replace(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z?$/, '$1:$2:$3.$4Z'));
      const age = Number.isFinite(t) ? t : fs.statSync(path.join(l.trash, f)).mtimeMs;
      if (i >= TRASH_CAP || age < cutoff) fs.rmSync(path.join(l.trash, f), { force: true });
    });
  }

  /** Newest first. */
  function listTrash() { pruneTrash(); return readTrash().map(({ trashId, closed, panel }) => ({ trashId, closed, id: panel.id, type: panel.type, title: panel.title, props: panel.props })); }

  /** Reopens a closed window (latest when `trashId` is omitted) with its props and geometry; a taken id gets a fresh one. */
  function restoreTrash(trashId) {
    const entries = readTrash();
    let e = trashId ? entries.find((x) => x.trashId === trashId || x.fullId === trashId) : entries[0];
    // Exact ids win; otherwise 3+ leading chars of the short id are enough when they are unambiguous.
    if (!e && trashId && trashId.length >= MIN_TRASH_PREFIX) {
      const hits = entries.filter((x) => x.trashId.startsWith(trashId));
      if (hits.length > 1) throw Object.assign(new Error(`"${trashId}" matches ${hits.length} closed windows (${hits.map((x) => x.trashId).join(', ')}); type more characters of the id`), { status: 400 });
      e = hits[0];
    }
    if (!e) throw Object.assign(new Error(trashId ? `no closed window ${trashId} in the trash (run "hatch trash" to list the ids)` : 'the trash is empty'), { status: 404 });
    const { id: oldId, created, ...rest } = e.panel;
    const id = panels.has(oldId) ? nextPanelId() : oldId;
    const c = checkPanel({ ...rest, ...(id === oldId && { created }), minimized: false, activation: crypto.randomUUID() }, id);
    if (c.error) throw Object.assign(new Error(c.error), { status: 400 });
    writePanel(c.panel);
    fs.rmSync(path.join(l.trash, e.file), { force: true });
    rescan();
    return panels.get(id) || c.panel;
  }

  function emptyTrash() {
    let n = 0;
    if (fs.existsSync(l.trash)) for (const f of fs.readdirSync(l.trash)) if (f.endsWith('.json')) { fs.rmSync(path.join(l.trash, f), { force: true }); n++; }
    for (const k of [...warnings.keys()]) if (k.startsWith('trash/')) warn(k, null);
    return n;
  }

  // ---- progress ----
  function setDiagram(source) {
    if (fs.existsSync(l.diagram)) {
      const prev = fs.readFileSync(l.diagram, 'utf8');
      if (prev !== source && prev.trim()) {
        fs.mkdirSync(l.history, { recursive: true });
        fs.writeFileSync(path.join(l.history, `${new Date().toISOString().replace(/[:.]/g, '-')}.mmd`), prev);
        const old = fs.readdirSync(l.history).filter((f) => f.endsWith('.mmd')).sort();
        for (const f of old.slice(0, Math.max(0, old.length - HISTORY_CAP))) fs.rmSync(path.join(l.history, f), { force: true });
      }
    }
    atomicWrite(l.diagram, source);
    rescan();
  }

  function setSteps(steps) {
    const clean = normalizeSteps(steps, { updated: new Date().toISOString() });
    atomicWrite(l.steps, `${JSON.stringify(clean, null, 2)}\n`); rescan();
  }

  /** Sets one step's status (creating it when unknown) and keeps the diagram's class line in step. */
  function syncStepsForWrite() {
    rescan();
    if (warnings.has('progress/steps.json')) throw Object.assign(new Error('progress/steps.json is invalid; repair it or replace the plan before updating a step'), { status: 409 });
  }

  function patchStep(id, body) {
    if (!isObj(body)) throw Object.assign(new Error('step update must be an object'), { status: 400 });
    syncStepsForWrite();
    if (body?.status !== undefined && !STEP_STATUS.includes(body.status)) throw Object.assign(new Error(`status must be one of ${STEP_STATUS.join(', ')}`), { status: 400 });
    if (body?.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) throw Object.assign(new Error('title must be non-empty text'), { status: 400 });
    const steps = [...progress.steps]; const i = steps.findIndex((s) => s.id === id);
    const current = i >= 0 ? steps[i] : { id, title: id };
    const draft = { ...current, updated: new Date().toISOString() };
    for (const key of ['title', 'status', 'detail', 'group']) if (body[key] !== undefined) draft[key] = body[key];
    if (draft.status === undefined) throw Object.assign(new Error('a new step needs a status'), { status: 400 });
    const [step] = normalizeSteps([draft]);
    if (i >= 0) steps[i] = step; else steps.push(step);
    atomicWrite(l.steps, `${JSON.stringify(steps, null, 2)}\n`);
    const styled = applyStepClass(progress.diagram, id, step.status);
    if (styled !== progress.diagram) setDiagram(styled); else rescan();
    return progress.steps.find((s) => s.id === id);
  }

  function updateStep(name, body) {
    if (!isObj(body)) throw Object.assign(new Error('step update must be an object'), { status: 400 });
    syncStepsForWrite();
    if (typeof name !== 'string' || !name.trim()) throw Object.assign(new Error('step name must be non-empty text'), { status: 400 });
    const current = findStep(progress.steps, name);
    const id = current?.id || unusedStepId(progress.steps, name);
    return patchStep(id, { ...body, ...(!current && { title: body.title ?? name }) });
  }

  // ---- named plans (see plans.js); '' is the unnamed plan above ----
  const openPlanWindow = (name) => { if (!panels.has(`progress-${name}`)) createPanel({ type: 'progress', title: name, placement: 'float', autoFocus: false, props: { plan: name } }); };
  const created = (name, r) => { if (r.created) openPlanWindow(name); return r; };
  const plan = {
    names: plansApi.names, resolve: plansApi.resolve,
    get: (name) => (name === '' ? progress : plansApi.get(name)),
    setSteps: (name, steps) => { if (name === '') return setSteps(steps); created(name, plansApi.setSteps(name, steps)); },
    setDiagram: (name, text) => { if (name === '') return setDiagram(text); created(name, plansApi.setDiagram(name, text)); },
    patchStep: (name, id, body) => (name === '' ? patchStep(id, body) : created(name, plansApi.patchStep(name, id, body, applyStepClass)).step),
    updateStep: (name, stepName, body) => (name === '' ? updateStep(stepName, body) : created(name, plansApi.updateStep(name, stepName, body, applyStepClass)).step),
    close(name) { // a named plan: its file and window go; the unnamed plan is emptied (its history stays)
      if (name === '') { setSteps([]); if (fs.existsSync(l.diagram)) setDiagram(''); return; }
      plansApi.remove(name); if (panels.has(`progress-${name}`)) deletePanel(`progress-${name}`);
    },
  };

  return {
    plan,
    layout: l, start, close, rescan,
    snapshot: () => ({ background, backgrounds: Object.fromEntries(backgrounds), workspaces: wsList, transparency, windowTransparency, presenter, fx, fxs: Object.fromEntries(fxs), panels: [...panels.values()], progress, plans: plansApi.all(), widgets: [...widgetRev].map(([name, w]) => ({ name, rev: w.rev, meta: w.meta })), warnings: [...warnings].map(([file, message]) => ({ file, message })) }),
    workspaces: () => wsList, backgroundOf: (name) => backgrounds.get(name) || null,
    listPanels: () => [...panels.values()], setAllTransparency, getPanel: (id) => panels.get(id),
    createPanel, patchPanel, convertPanel, deletePanel, listTrash, restoreTrash, emptyTrash,
    getProgress: () => progress, setDiagram, setSteps, patchStep, updateStep,
    widgetMeta: (name) => widgetRev.get(name)?.meta, widgetNames: () => [...widgetRev.keys()],
    bumpWidget(name) { const w = widgetRev.get(name); if (!w) return false; w.rev += 1; emit('widget', { name, rev: w.rev, meta: w.meta, removed: false }); return true; },
    warn,
  };
}

const DEFAULT_CLASSES = [
  'classDef todo fill:#eee,stroke:#999,color:#333',
  'classDef running fill:#f59e0b,stroke:#b45309,color:#111',
  'classDef done fill:#0f766e,stroke:#0b524c,color:#fff',
  'classDef blocked fill:#dc2626,stroke:#7f1d1d,color:#fff',
  'classDef skipped fill:#ddd,stroke:#aaa,color:#777,stroke-dasharray:3 3',
];

/** Convention, not magic: when the flowchart has a node called `id`, its `class id status` line follows the step. */
export function applyStepClass(diagram, id, status) {
  if (!/^\s*(flowchart|graph)\b/m.test(diagram) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) return diagram;
  const esc = id.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');
  if (!new RegExp(`(^|[\\s;&>|-])${esc}(?=[\\s\\[({>;|&-]|$)`, 'm').test(diagram.replace(new RegExp(`^\\s*class\\s+${esc}\\s+\\w+\\s*;?\\s*$`, 'm'), ''))) return diagram;
  let out = diagram.replace(new RegExp(`^[ \\t]*class[ \\t]+${esc}[ \\t]+\\w+[ \\t]*;?[ \\t]*\\n?`, 'm'), '');
  out = out.replace(/\s*$/, '\n');
  if (!/^\s*classDef\s+running\b/m.test(out)) out += `${DEFAULT_CLASSES.map((c) => `  ${c}`).join('\n')}\n`;
  return `${out}  class ${id} ${status}\n`;
}
