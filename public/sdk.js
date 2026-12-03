// Hatch widget SDK: a tiny wrapper around the postMessage protocol between a widget iframe and the page.
//   hatch.on('cpu', (value, ts) => ...)   subscribe to a source declared in widget.json
//   hatch.call('pick', 'a.jpg').then((value) => ...)   run an exec source once; the argument arrives as $HATCH_ARG
//   hatch.ai('commit-message')   ask for an AI suggestion (resolves with the answer, which is only a suggestion); widget.json must list the task in "ai"
//   hatch.off('cpu')  hatch.resize(w, h)  hatch.log(text)  hatch.theme  hatch.ready(fn)
//   hatch.onAction('play', (payload) => result)   handle `hatch widget action NAME play [JSON]`; the return value (or a promise) goes back to the CLI. Return { ok: false, error } to report a failure honestly
//   hatch.saveScreenshot({ abstract })   download a PNG of this widget (abstract: text as grey bars); `hatch widget screenshot NAME` asks for one too
(() => {
  const handlers = {}; const actionHandlers = {}; const readyFns = []; let initialised = false; const pending = new Map(); let nextId = 1;
  const post = (msg) => parent.postMessage(msg, '*');
  const hatch = {
    theme: {}, name: '', sources: [],
    on(source, fn) { (handlers[source] ||= []).push(fn); post({ type: 'subscribe', source }); },
    call(source, arg) {
      return new Promise((resolve, reject) => {
        const id = nextId++; pending.set(id, { resolve, reject });
        post({ type: 'call', id, source, ...(arg !== undefined && { arg: String(arg) }) });
      });
    },
    ai(task, payload) {
      return new Promise((resolve, reject) => {
        const id = nextId++; pending.set(id, { resolve, reject });
        post({ type: 'ai', id, task: String(task), ...(payload !== undefined && { payload }) });
      });
    },
    off(source) { delete handlers[source]; post({ type: 'unsubscribe', source }); },
    resize(w, h) { post({ type: 'resize', w, h }); },
    log(text) { post({ type: 'log', text: String(text) }); },
    saveScreenshot(opts) { post({ type: 'screenshot-save', abstract: !!(opts && opts.abstract) }); },
    onAction(action, fn) { actionHandlers[String(action)] = fn; },
    ready(fn) { if (initialised) fn(); else readyFns.push(fn); },
  };
  let shotLoad = null;
  const loadShot = () => (window.hatchShot ? Promise.resolve(window.hatchShot) : (shotLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/shot.js';
    s.onload = () => resolve(window.hatchShot); s.onerror = () => { shotLoad = null; reject(new Error('could not load /shot.js')); };
    document.head.appendChild(s);
  })));
  // Slim themed scroll bars inside widgets, with a reserved gutter so the bar never covers content (right-aligned text
  // especially). Uses --muted from the host theme; a widget can override any of it with its own CSS.
  const sb = document.createElement('style');
  sb.textContent = '*{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--muted,#888) 55%,transparent) transparent}' +
    '*{scrollbar-gutter:stable}';
  (document.head || document.documentElement).prepend(sb);
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    const m = e.data || {};
    if (m.type === 'init') {
      numberKeys = m.numberKeys === true;
      hatch.theme = m.theme || {}; leader = m.leader || null; hatch.name = m.name; hatch.sources = m.sources || [];
      const r = document.documentElement.style;
      for (const [k, v] of Object.entries(hatch.theme)) r.setProperty(`--${k}`, v);
      initialised = true; readyFns.splice(0).forEach((f) => f());
    } else if (m.type === 'hatch-take-focus') {
      window.focus();
    } else if (m.type === 'hatch-leader') {
      armed = !!m.armed;
    } else if (m.type === 'result') {
      const p = pending.get(m.id); pending.delete(m.id);
      if (p) { if (m.error) p.reject(new Error(m.error)); else p.resolve(m.value); }
    } else if (m.type === 'hatch-action') {
      // the host relays `hatch widget action`; no handler for it is an answer too, so the CLI can say so
      const reply = (r) => post({ type: 'hatch-action-result', rid: m.rid, ...r });
      const fn = actionHandlers[m.action];
      if (!fn) return reply({ handled: false });
      Promise.resolve().then(() => fn(m.payload)).then((result) => reply({ handled: true, result: result === undefined ? null : result }), (err) => reply({ error: err.message }));
    } else if (m.type === 'hatch-screenshot') {
      // the host asks for a PNG of this page; the renderer (shot.js) is loaded the first time
      const reply = (r) => post({ type: 'hatch-screenshot-result', rid: m.rid, ...r });
      loadShot().then((shot) => shot.render({ abstract: !!m.abstract, scale: m.scale })).then(
        (r) => reply({ png: r.blob, width: r.width, height: r.height }), (err) => reply({ error: err.message }));
    } else if (m.type === 'data') {
      for (const f of handlers[m.source] || []) { try { f(m.value, m.ts); } catch (err) { hatch.log(`handler for ${m.source} failed: ${err.message}`); } }
    }
  });
  // Keyboard events do not bubble out of an iframe, so forward Hatch's reserved keys: Ctrl+Shift+G and P, Ctrl+G (and the older Ctrl+Shift+Space) and Ctrl+B, the leader chord
  // (sent in init) and, while the host says the leader is armed, every key after it. The host decides what they mean.
  let leader = null; let armed = false;
  // Ctrl+1..9 jumps to a window and Ctrl+0 selects the terminal; while the host says a folder prompt waits (it answers armed) every key after is forwarded; the host opts in (init numberKeys) so an older host never swallows Ctrl+digit.
  let numberKeys = false; let ctrlDown = false;
  const fields = (e) => ({ type: 'hatch-shortcut', code: e.code, key: e.key, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey });
  const isLeader = (e) => !!leader && e.code === leader.code && !!e.ctrlKey === leader.ctrl && !!e.altKey === leader.alt && !!e.shiftKey === leader.shift && !!e.metaKey === leader.meta;
  // Ctrl+B in a text field of a widget stays with the field.
  const editable = (t) => !!t && (['INPUT', 'TEXTAREA', 'SELECT'].includes(String(t.tagName).toUpperCase()) || !!t.isContentEditable);
  const bareCtrl = (e) => e.key === 'Control' && !e.altKey && !e.metaKey && !e.shiftKey;
  addEventListener('keydown', (e) => {
    // Bare Ctrl is only reported (the widget still sees it); Ctrl+digit is taken like the other reserved chords.
    if (numberKeys && bareCtrl(e)) { ctrlDown = true; post(fields(e)); return; }
    const digit = numberKeys && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && /^Digit[0-9]$/.test(e.code || '');
    const fold = (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyG') || (e.code === 'KeyP' && e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey)
      || (e.code === 'Space' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) || (e.code === 'KeyG' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) || (e.code === 'KeyB' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && !editable(e.target));
    if (!fold && !digit && !armed && !isLeader(e)) return;
    e.preventDefault(); e.stopPropagation();
    if (!fold && !digit && !armed) armed = true; // optimistic; the host answers with the real state
    post(fields(e));
  }, true);
  const ctrlUp = () => { if (ctrlDown) { ctrlDown = false; post({ ...fields({ key: 'Control', code: 'ControlLeft' }), up: true }); } };
  addEventListener('keyup', (e) => { if (e.key === 'Control') ctrlUp(); }, true);
  addEventListener('blur', () => { armed = false; ctrlUp(); });
  addEventListener('focus', () => post({ type: 'hatch-focus' }));
  addEventListener('pointerdown', () => post({ type: 'hatch-focus' }), true);
  addEventListener('error', (e) => hatch.log(`error: ${e.message}`));
  // Tell the host which file this page is showing now; the window's title-bar path button shows it (see file-path.js).
  hatch.setPath = (path) => post({ type: 'path', path: path == null ? null : String(path) });
  window.hatch = hatch;
  post({ type: 'hatch-hello' }); // asks for init again in case the host sent it before this script listened
})();
