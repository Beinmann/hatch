import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHatch, tmp } from './helpers.js';
import { findRepos } from '../src/git-repos.js';

const CLI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const init = (d) => { fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); return d; };
const cli = (args, cwd, state) => new Promise((resolve) => {
  const env = { ...process.env, HATCH_STATE: state }; delete env.HATCH_URL; delete env.HATCH_WORKSPACE;
  const c = spawn(process.execPath, [CLI, ...args], { cwd, env }); let stdout = '', stderr = '';
  c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d)); c.on('close', (status) => resolve({ status, stdout, stderr }));
});

// outer repo with an inner repo, a nested repo two levels down, a node_modules repo (ignored) and a plain folder
function layout() {
  const root = fs.realpathSync(tmp()); const outer = init(path.join(root, 'outer'));
  const inner = init(path.join(outer, 'inner')); const deep = init(path.join(outer, 'a', 'b', 'deep'));
  init(path.join(outer, 'node_modules', 'pkg')); fs.mkdirSync(path.join(outer, 'plain'));
  return { root, outer, inner, deep };
}

test('findRepos: outer and inner both, nested ones, containing repo from a subfolder, no node_modules', () => {
  const { root, outer, inner, deep } = layout();
  assert.deepEqual(findRepos(outer).repos, [outer, ...[deep, inner].sort()]);
  assert.deepEqual(findRepos(path.join(outer, 'plain')).repos, [outer], 'a subfolder yields the repo containing it');
  assert.deepEqual(findRepos(inner).repos, [inner]);
  assert.deepEqual(findRepos(root).repos.sort(), [outer, deep, inner].sort(), 'a folder that is no repo yields the ones below');
  assert.deepEqual(findRepos(fs.realpathSync(tmp())).repos, [], 'no repo anywhere');
  assert.deepEqual(findRepos(root, { maxDepth: 1 }).repos, [outer], 'depth limit (root/outer is level 1, inner is level 2)');
  const capped = findRepos(outer, { maxRepos: 2 }); assert.equal(capped.repos.length, 2); assert.equal(capped.truncated, true);
});

test('hatch git [PATH]: one widget per repo, reused on a second run, none duplicated, errors are clear', async () => {
  const h = await startHatch(); const s = h.stateDir;
  try {
    const { root, outer, inner, deep } = layout();
    let r = await cli(['git', outer], root, s); assert.equal(r.status, 0, r.stderr);
    for (const d of [outer, inner, deep]) assert.match(r.stdout, new RegExp(`${d}: widget git-\\S+ open as w-git-`));
    const widgets = async () => (await h.call('GET', '/api/panels')).data.filter((p) => p.type === 'widget');
    assert.equal((await widgets()).length, 3);
    r = await cli(['git'], inner, s); assert.match(r.stdout, /already exists/); // default cwd
    r = await cli(['git', outer], root, s); assert.equal((r.stdout.match(/already exists/g) || []).length, 3, 'all reused');
    assert.equal((await widgets()).length, 3, 'no duplicates');
    // minimized windows are raised, not duplicated
    const id = (await widgets())[0].id; await h.call('PATCH', `/api/panels/${id}`, { minimized: true });
    await cli(['git', outer], root, s);
    const after = await widgets(); assert.equal(after.length, 3); assert.ok(!after.find((p) => p.id === id).minimized);
    r = await cli(['git', '--name', 'x', outer], root, s); assert.notEqual(r.status, 0); assert.match(r.stderr, /several repositories/);
    r = await cli(['git', path.join(root, 'missing')], root, s); assert.notEqual(r.status, 0); assert.match(r.stderr, /not a directory/);
    const empty = fs.realpathSync(tmp()); r = await cli(['git', empty], root, s); assert.notEqual(r.status, 0); assert.match(r.stderr, /no git repository/);
  } finally { await h.close(); }
});
