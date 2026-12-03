// Git history widget: parsing, graph layout, the annotation cache, the git-history AI task (fake model) and the shell sources against a real repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHatch, tmp } from './helpers.js';
import { checkHistoryRequest, normalizeHistoryEvents } from '../src/ai.js';
import { runOnce } from '../src/sources.js';

/** A fake `claude` (HATCH_CLAUDE): saves its stdin to <dir>/in, prints <dir>/reply, or exits 1 when <dir>/fail exists. */
function fakeClaude(reply) {
  const dir = fs.realpathSync(tmp()); const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, '#!/bin/sh\nd="$(dirname "$0")"; printf \'%s\\n\' "$@" > "$d/args"; cat > "$d/in"\n[ -e "$d/fail" ] && { echo boom >&2; exit 1; }\ncat "$d/reply"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'reply'), reply);
  return { dir, bin, setReply: (r) => fs.writeFileSync(path.join(dir, 'reply'), r), fail: () => fs.writeFileSync(path.join(dir, 'fail'), ''),
    call: () => ({ args: fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n'), input: fs.readFileSync(path.join(dir, 'in'), 'utf8') }) };
}
async function withFake(fake, fn) { process.env.HATCH_CLAUDE = fake.bin; try { return await fn(); } finally { delete process.env.HATCH_CLAUDE; } }

const DIR = fileURLToPath(new URL('../examples/widgets/git-history/', import.meta.url));
const ctx = vm.createContext({}); vm.runInContext(fs.readFileSync(path.join(DIR, 'model.js'), 'utf8'), ctx);
const M = ctx.HistoryModel; const J = (v) => JSON.parse(JSON.stringify(v));
const meta = JSON.parse(fs.readFileSync(path.join(DIR, 'widget.json'), 'utf8'));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=Test User', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const H = (n) => String(n).repeat(40);
const commit = (n, ...parents) => ({ hash: H(n), parents: parents.map(H), time: 1700000000 + n, author: 'A', refs: [], subject: `c${n}` });

test('widget.json: sources, AI task and read-only git calls', () => {
  assert.deepEqual(meta.sources.map((s) => s.name), ['history', 'show', 'load', 'save']);
  assert.deepEqual(meta.ai, ['git-history']);
  for (const s of meta.sources.filter((x) => /git/.test(x.cmd))) assert.match(s.cmd, /-c core\.fsmonitor=false/, s.name);
  assert.doesNotMatch(meta.sources.map((s) => s.cmd).join('\n'), /git[^\n]* (push|commit|checkout|reset|fetch|pull|gc) /);
});

test('parseLog: commits with parents, refs and subjects (a subject may contain the separator); errors by marker', () => {
  const out = `@@top /r/x\n@@head main\n@@log\n${H(2)}\x1f${H(1)}\x1f1700000002\x1fAnn\x1fHEAD -> main, tag: v1.0, origin/main\x1fAdd b\n${H(1)}\x1f\x1f1700000001\x1fBo\x1f\x1fInit\n`;
  const r = J(M.parseLog(out));
  assert.equal(r.head, 'main'); assert.equal(r.commits.length, 2); assert.deepEqual(r.commits[0].parents, [H(1)]); assert.deepEqual(r.commits[1].parents, []);
  assert.deepEqual(r.commits[0].refs, [{ name: 'main', kind: 'head' }, { name: 'v1.0', kind: 'tag' }, { name: 'origin/main', kind: 'remote' }]);
  assert.equal(M.parseLog('@@nodir\n').state, 'nodir'); assert.equal(M.parseLog('@@norepo\n').state, 'norepo'); assert.equal(M.parseLog('').commits.length, 0);
});

test('layout: a straight line stays in lane 0; a branch and its merge use a second lane and join back', () => {
  let l = J(M.layout([commit(3, 2), commit(2, 1), commit(1)]));
  assert.deepEqual(l.rows.map((r) => r.lane), [0, 0, 0]); assert.equal(l.width, 1);
  // merge m(5) of main(3) and topic(4); both come from base(2)
  l = J(M.layout([commit(5, 3, 4), commit(4, 2), commit(3, 2), commit(2, 1), commit(1)]));
  assert.deepEqual(l.rows[0].out, [0, 1], 'the merge sends one line to each parent');
  assert.equal(l.rows[1].lane, 1, 'the topic commit sits in the second lane'); assert.deepEqual(l.rows[1].pass, [0]);
  assert.equal(l.rows[2].lane, 0); assert.deepEqual(l.rows[2].pass, [1]);
  assert.deepEqual(l.rows[2].out, [1], 'the main line merges into the line the topic already runs in');
  assert.equal(l.rows[3].lane, 1); assert.deepEqual(l.rows[3].join, [1]); assert.equal(l.width, 2);
  l = J(M.layout([commit(4, 3, 2), commit(3, 1), commit(2, 1), commit(1)]));
  assert.deepEqual(l.rows[2].out, [0], 'the second parent line runs into the first parent lane'); assert.deepEqual(l.rows[3].join, [0]);
  assert.deepEqual(J(M.layout([commit(2, 99)])).rows[0].out, [], 'a parent outside the list draws no line');
  assert.equal(M.layout([]).rows.length, 0);
});

test('parseShow: numstat with renames and binary files, body, parents', () => {
  const out = `@@meta\n${H(2)}\x1f${H(1)}\x1fAnn\x1f1700000002\x1ftag: v1\n@@numstat\n3\t1\ta.txt\0-\t-\timg.png\0\n@@body\nSubject\n\nLonger text\n`;
  const r = J(M.parseShow(out));
  assert.equal(r.state, 'ok'); assert.deepEqual(r.files, [{ path: 'a.txt', add: 3, del: 1, binary: false }, { path: 'img.png', add: 0, del: 0, binary: true }]);
  assert.equal(r.add, 3); assert.equal(r.del, 1); assert.match(r.body, /Longer text/); assert.deepEqual(r.parents, [H(1)]);
  assert.equal(M.parseShow('@@bad\n').state, 'bad');
});

test('annotation cache: sanitize, only new commits are pending (oldest first), merge marks the whole batch as looked at', () => {
  const s = J(M.sanitize({ done: [H(1), 'zz', H(1)], events: { [H(2)]: { kind: 'nope', title: 'T', note: 'n' }, bad: { title: 'x' }, [H(3)]: { kind: 'release' } } }));
  assert.deepEqual(s.done, [H(1), H(2)]); assert.deepEqual(Object.keys(s.events), [H(2)]); assert.equal(s.events[H(2)].kind, 'other');
  assert.deepEqual(J(M.sanitize('junk')), { v: 1, done: [], events: {} });
  const commits = [commit(3, 2), commit(2, 1), commit(1)];
  assert.deepEqual(M.pending(commits, s).map((c) => c.hash), [H(3)]);
  const batch = M.pending(commits, M.sanitize(null));
  assert.deepEqual(batch.map((c) => c.hash), [H(1), H(2), H(3)], 'oldest first');
  const next = J(M.merge(M.sanitize(null), batch, { events: [{ h: H(2).slice(0, 10), kind: 'release', title: 'v1', note: 'first' }, { h: H(9), kind: 'x', title: 'unknown' }] }));
  assert.deepEqual(next.done, [H(1), H(2), H(3)]); assert.deepEqual(Object.keys(next.events), [H(2)]); assert.equal(next.events[H(2)].kind, 'release');
  assert.equal(M.pending(commits, next).length, 0, 'nothing is asked twice');
  const grown = [commit(4, 3), ...commits]; assert.deepEqual(M.pending(grown, next).map((c) => c.hash), [H(4)], 'only the new commit');
  assert.deepEqual(J(M.payload([commit(1)]))[0], { h: H(1), s: 'c1', a: 'A', d: M.dateStr(1700000001), r: '', p: 0 });
  assert.ok(M.chunks(next, 50).every((p) => p.length <= 50) && JSON.parse(M.chunks(next, 50).join('')).done.length === 3);
  assert.equal(M.ago(1000, 1000 * 1000 + 5 * 60000), '5m'); assert.equal(M.ago(0, 3 * 86400000), '3d');
});

test('AI task checks: request validation and event normalisation', () => {
  assert.throws(() => checkHistoryRequest({}), /Nothing to annotate/);
  assert.throws(() => checkHistoryRequest({ commits: [{ h: 'xyz', s: 'a' }] }), /hex hash/);
  assert.throws(() => checkHistoryRequest({ commits: Array.from({ length: 151 }, (_, i) => ({ h: H(i + 1) })) }), /Too many/);
  const c = checkHistoryRequest({ commits: [{ h: 'abcdef1234', s: 'a\nb', a: 'x', p: 2 }] }); assert.deepEqual(c[0], { h: 'abcdef1234', s: 'a b', a: 'x', d: '', r: '', p: 2 });
  const ev = normalizeHistoryEvents({ events: [{ h: 'abcdef1', kind: 'release', title: ' v1  ', note: 'n' }, { h: 'abcdef1234', kind: 'x', title: 'dup' }, { h: 'ffffff1', title: 'unsent' }, { h: 'abcdef1234', title: '' }] }, ['abcdef1234']);
  assert.deepEqual(ev, [{ h: 'abcdef1234', kind: 'release', title: 'v1', note: 'n' }]);
  assert.deepEqual(normalizeHistoryEvents('junk', ['abcdef1234']), []);
});

test('git-history task: only the sent subjects reach the model, the reply is validated; errors are readable', async () => {
  const f = fakeClaude('```json\n{"events":[{"h":"1111111111","kind":"milestone","title":"First release","note":"Shipped."},{"h":"9999999999","title":"not sent"}]}\n```');
  const h = await startHatch({ limitsProbe: async () => ({ fiveHour: { percent: 1 } }) });
  try {
    await withFake(f, async () => {
      const body = { commits: [{ h: H(1), s: 'Release 1.0', a: 'Ann', d: '2026-01-01', r: 'tag: v1.0', p: 1 }, { h: H(2), s: 'Fix typo', a: 'Ann', d: '2026-01-02', p: 1 }] };
      const r = await h.call('POST', '/api/ai/git-history', body);
      assert.equal(r.status, 200); assert.deepEqual(r.data, { events: [{ h: H(1), kind: 'milestone', title: 'First release', note: 'Shipped.' }], examined: 2 });
      const c = f.call(); assert.deepEqual(c.args.slice(0, 5), ['-p', '--model', 'haiku', '--tools', '']);
      assert.match(c.input, /Release 1\.0/); assert.match(c.input, /v1\.0/); assert.doesNotMatch(c.input, /diff --git/);
      assert.equal((await h.call('POST', '/api/ai/git-history', {})).status, 400);
      f.setReply('no json'); assert.equal((await h.call('POST', '/api/ai/git-history', body)).status, 502);
      f.fail(); const e = await h.call('POST', '/api/ai/git-history', body); assert.equal(e.status, 502); assert.match(e.data.error, /boom/);
    });
    process.env.HATCH_CLAUDE = path.join(f.dir, 'nope');
    try { assert.equal((await h.call('POST', '/api/ai/git-history', { commits: [{ h: H(1) }] })).status, 424); } finally { delete process.env.HATCH_CLAUDE; }
  } finally { await h.close(); }
});

test('sources against a real repo: history lists branches and merges, show gives the numstat, load/save round-trip the cache', async () => {
  const d = fs.realpathSync(tmp()); git(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'a.txt'), '1\n'); git(d, 'add', '.'); git(d, 'commit', '-q', '-m', 'Add a');
  git(d, 'tag', 'v1.0'); git(d, 'checkout', '-q', '-b', 'topic'); fs.writeFileSync(path.join(d, 'b.txt'), 'b\nb\n'); git(d, 'add', '.'); git(d, 'commit', '-q', '-m', 'Add b');
  git(d, 'checkout', '-q', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), '1\n2\n'); git(d, 'commit', '-qam', 'Edit a'); git(d, 'merge', '-q', '--no-ff', 'topic', '-m', 'Merge topic');
  const def = (name) => { const s = meta.sources.find((x) => x.name === name); return { kind: 'exec', cmd: s.cmd.replaceAll('{{cwd}}', JSON.stringify(d)), timeoutMs: 10000, ...(s.arg && { arg: s.arg }) }; };
  const log = M.parseLog((await runOnce(def('history'))).out);
  assert.equal(log.state, 'ok'); assert.equal(log.head, 'main'); assert.deepEqual(J(log.commits).map((c) => c.subject).sort(), ['Add a', 'Add b', 'Edit a', 'Merge topic']); assert.equal(log.commits[0].subject, 'Merge topic'); assert.equal(log.commits[3].subject, 'Add a');
  assert.equal(log.commits[0].parents.length, 2); assert.ok(log.commits[3].refs.some((r) => r.kind === 'tag' && r.name === 'v1.0'));
  assert.equal(J(M.layout(log.commits)).width, 2);
  const edit = log.commits.find((c) => c.subject === 'Edit a'); const shown = J(M.parseShow((await runOnce(def('show'), edit.hash)).out));
  assert.equal(shown.state, 'ok'); assert.deepEqual(shown.files, [{ path: 'a.txt', add: 1, del: 0, binary: false }]);
  assert.equal(M.parseShow((await runOnce(def('show'), 'zz; rm -rf x')).out).state, 'bad');
  assert.equal(M.parseLog((await runOnce({ ...def('history'), cmd: def('history').cmd.replace(JSON.stringify(d), '/nonexistent-dir') })).out).state, 'nodir');
  assert.equal(git(d, 'status', '--porcelain').trim(), '', 'reading leaves the repo untouched');
});

test('widget cache survives a restart and the example shows up in the example list', async () => {
  const h = await startHatch();
  try {
    assert.ok((await h.call('GET', '/api/examples')).data.some((e) => e.name === 'git-history' && e.title === 'Git history'));
    const repoDir = fs.realpathSync(tmp()); const r = await h.call('POST', '/api/examples/git-history/open', { dir: repoDir });
    assert.equal(r.status, 200); assert.match(r.data.props.name, /^git-history-/);
    const copy = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'widgets', r.data.props.name, 'widget.json'), 'utf8'));
    assert.equal(copy.dir, repoDir); assert.equal(copy.from, 'git-history'); assert.ok(copy.sources.find((x) => x.name === 'history').cmd.includes(repoDir)); assert.deepEqual(copy.ai, ['git-history']);
    assert.equal((await h.call('POST', '/api/examples/git-history/open', { dir: repoDir })).data.existing, true, 'one window per folder');
  } finally { await h.close(); }
  const dir = fs.realpathSync(tmp());
  const run = async (name, arg) => { const s = meta.sources.find((x) => x.name === name); return runOnce({ kind: 'exec', json: !!s.json, cmd: s.cmd.replaceAll('{{state}}', dir).replaceAll('{{widget}}', 'git-history'), timeoutMs: 10000, arg: s.arg }, arg); };
  assert.equal((await run('load')).json, null);
  const ann = { v: 1, done: [H(1)], events: { [H(1)]: { kind: 'release', title: 'v1', note: 'é first' } } }; const parts = M.chunks(ann, 40);
  await run('save', 'B ' + parts[0]); for (const p of parts.slice(1)) await run('save', 'A ' + p); await run('save', 'C');
  assert.deepEqual(J(M.sanitize((await run('load')).json)), ann);
});
