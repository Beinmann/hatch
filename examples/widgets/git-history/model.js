// Pure helpers for the git history widget (no DOM), loaded by index.html (window.HistoryModel) and by the tests:
// parsing the marker-separated text of the sources in widget.json, the lane layout of the commit graph, and the
// annotation cache (events keyed by full commit hash, plus the list of hashes the AI has already looked at).
(function (root) {
  const US = '\x1f';
  const KINDS = ['milestone', 'release', 'feature', 'refactor', 'fix', 'breaking', 'docs', 'infra', 'other'];

  function parseRefs(text) {
    return String(text || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      if (s.startsWith('HEAD -> ')) return { name: s.slice(8), kind: 'head' };
      if (s === 'HEAD') return { name: 'HEAD', kind: 'head' };
      if (s.startsWith('tag: ')) return { name: s.slice(5), kind: 'tag' };
      return { name: s, kind: s.includes('/') ? 'remote' : 'branch' };
    });
  }

  /** Output of the `history` source: { state: 'ok'|'nodir'|'norepo', head, commits: [{hash, parents, time, author, refs, subject}] } (newest first). */
  function parseLog(out) {
    const lines = String(out || '').split('\n'); const r = { state: 'ok', top: '', head: '', commits: [] };
    let inLog = false;
    for (const line of lines) {
      if (line === '@@nodir') return { ...r, state: 'nodir' };
      if (line === '@@norepo') return { ...r, state: 'norepo' };
      if (line === '@@log') { inLog = true; continue; }
      if (!inLog) { if (line.startsWith('@@top ')) r.top = line.slice(6); else if (line.startsWith('@@head ')) r.head = line.slice(7); continue; }
      const f = line.split(US); if (f.length < 6 || !/^[0-9a-f]{40,64}$/.test(f[0])) continue;
      r.commits.push({ hash: f[0], parents: f[1].split(' ').filter(Boolean), time: Number(f[2]) || 0, author: f[3], refs: parseRefs(f[4]), subject: f.slice(5).join(US) });
    }
    return r;
  }

  /**
   * Assigns every commit a lane (column) and the line pieces of its row, like `git log --graph`. `commits` must be in
   * topological order, children before parents. Row i gets: lane, pass (lanes whose line goes straight through),
   * join (lanes that end in this commit from above), out (lanes of its parents, going down). Parents that fall
   * outside the list (history cut off) get no line.
   */
  function layout(commits) {
    const inList = new Set(commits.map((c) => c.hash)); let lanes = []; let width = 1; const rows = [];
    for (const c of commits) {
      const join = []; lanes.forEach((h, k) => { if (h === c.hash) join.push(k); });
      let lane = join.length ? join[0] : lanes.indexOf(null); if (lane < 0) lane = lanes.length;
      const pass = []; lanes.forEach((h, k) => { if (h && h !== c.hash) pass.push(k); });
      lanes = lanes.slice(); join.forEach((k) => { lanes[k] = null; }); lanes[lane] = null;
      const out = []; const parents = c.parents.filter((p) => inList.has(p));
      parents.forEach((p, i) => {
        let k = lanes.indexOf(p);
        if (k < 0) { k = i === 0 ? lane : lanes.indexOf(null, 0); if (k < 0 || (i > 0 && k === lane)) k = lanes.length; lanes[k] = p; }
        if (!out.includes(k)) out.push(k);
      });
      while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
      width = Math.max(width, lanes.length, lane + 1, ...join.map((k) => k + 1), ...pass.map((k) => k + 1));
      rows.push({ hash: c.hash, lane, pass, join, out });
    }
    return { rows, width };
  }

  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = (t) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  /** "5m", "3h", "12d", "7mo", "2y" ago, or the date for anything older than a year-less future. */
  function ago(t, now) {
    const s = Math.max(0, Math.round(now / 1000 - t));
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    if (s < 86400 * 60) return `${Math.round(s / 86400)}d`;
    if (s < 86400 * 365) return `${Math.round(s / (86400 * 30))}mo`;
    return `${Math.round(s / (86400 * 365))}y`;
  }

  function parseShow(out) {
    const text = String(out || '');
    if (/^@@(bad|nodir)/m.test(text) && !/^@@meta/m.test(text)) return { state: 'bad' };
    const sec = (name) => { const m = new RegExp(`^@@${name}\\n`, 'm').exec(text); if (!m) return ''; const rest = text.slice(m.index + m[0].length); const n = /^@@\w+$/m.exec(rest); return n ? rest.slice(0, n.index) : rest; };
    const f = sec('meta').split('\n')[0].split(US);
    const files = []; let add = 0; let del = 0;
    for (const rec of sec('numstat').split('\0')) {
      const m = /^\n?(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rec); if (!m) continue;
      const a = m[1] === '-' ? 0 : Number(m[1]); const d = m[2] === '-' ? 0 : Number(m[2]);
      files.push({ path: m[3], add: a, del: d, binary: m[1] === '-' }); add += a; del += d;
    }
    return { state: 'ok', hash: f[0] || '', parents: (f[1] || '').split(' ').filter(Boolean), author: f[2] || '', time: Number(f[3]) || 0, refs: parseRefs(f[4]), files, add, del, body: sec('body').trim() };
  }

  // ---- annotation cache: { v: 1, done: [hash, ...], events: { hash: {kind, title, note} } }
  const str = (v, n) => (typeof v === 'string' ? v : '').slice(0, n);
  function sanitize(a) {
    const out = { v: 1, done: [], events: {} };
    if (!a || typeof a !== 'object') return out;
    const hex = (h) => typeof h === 'string' && /^[0-9a-f]{40,64}$/.test(h);
    if (Array.isArray(a.done)) out.done = [...new Set(a.done.filter(hex))];
    if (a.events && typeof a.events === 'object') for (const [h, e] of Object.entries(a.events)) {
      if (!hex(h) || !e || typeof e !== 'object' || !str(e.title, 70)) continue;
      out.events[h] = { kind: KINDS.includes(e.kind) ? e.kind : 'other', title: str(e.title, 70), note: str(e.note, 200) };
      if (!out.done.includes(h)) out.done.push(h);
    }
    return out;
  }

  /** Commits the AI has not looked at yet, oldest first (the model reads history in order). */
  function pending(commits, ann) { const d = new Set(ann.done); return commits.filter((c) => !d.has(c.hash)).reverse(); }

  /** The AI payload for a batch of commits: only what the prompt needs. Hashes are full here; the server answers with the same prefix. */
  function payload(batch) {
    return batch.map((c) => ({ h: c.hash, s: c.subject, a: c.author, d: dateStr(c.time), r: c.refs.map((x) => x.name).join(', '), p: c.parents.length }));
  }

  /** Merges an answer ({events:[{h,kind,title,note}], examined}) for the sent batch into the cache; every commit of the batch counts as looked at. */
  function merge(ann, batch, answer) {
    const next = { v: 1, done: ann.done.slice(), events: { ...ann.events } }; const byPrefix = (p) => batch.find((c) => c.hash === p || c.hash.startsWith(p));
    for (const c of batch) if (!next.done.includes(c.hash)) next.done.push(c.hash);
    for (const e of (answer && answer.events) || []) {
      const c = typeof e.h === 'string' && e.h.length >= 7 ? byPrefix(e.h) : null; if (!c || !str(e.title, 70)) continue;
      next.events[c.hash] = { kind: KINDS.includes(e.kind) ? e.kind : 'other', title: str(e.title, 70), note: str(e.note, 200) };
    }
    return next;
  }

  /** ASCII-only JSON in pieces (hatch.call arguments are short), so a cut can never split a character. */
  function chunks(ann, size = 3000) {
    const s = JSON.stringify(ann).replace(/[\u007f-￿]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
    const out = []; for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size)); return out;
  }

  const api = { KINDS, parseRefs, parseLog, layout, ago, dateStr, parseShow, sanitize, pending, payload, merge, chunks };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.HistoryModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
