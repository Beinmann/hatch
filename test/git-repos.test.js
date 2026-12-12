import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp } from './helpers.js';
import { findRepos } from '../src/git-repos.js';

const CLI = fileURLToPath(new URL('../bin/hatch.js', import.meta.url));
const init = (d) => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: d }); return d; };

// outer repo with an inner repo, a nested repo three levels down, a node_modules repo (ignored) and a plain folder
function layout() {
  const root = fs.realpathSync(tmp()); const outer = init(path.join(root, 'outer'));
  const inner = init(path.join(outer, 'inner')); const deep = init(path.join(outer, 'a', 'b', 'deep'));
  init(path.join(outer, 'node_modules', 'pkg')); fs.mkdirSync(path.join(outer, 'plain'));
  return { root, outer, inner, deep };
}

test('findRepos: outer and inner both, nested ones, containing repo from a subfolder, no node_modules', () => {
  const { root, outer, inner, deep } = layout();
  assert.deepEqual(findRepos(outer).repos, [outer, ...[deep, inner].sort()]);
  assert.deepEqual(findRepos(path.join(outer, 'plain')).repos, [outer]);
  assert.deepEqual(findRepos(inner).repos, [inner]);
  assert.deepEqual(findRepos(root).repos.sort(), [outer, deep, inner].sort());
  assert.deepEqual(findRepos(fs.realpathSync(tmp())).repos, []);
  const capped = findRepos(outer, { maxRepos: 2 }); assert.equal(capped.repos.length, 2); assert.equal(capped.truncated, true);
});

test('hatch git --list-repos [DIR]: prints one path per line, opens nothing, needs no server, errors on a missing dir', () => {
  const { outer, inner, deep } = layout();
  const run = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HATCH_STATE: path.join(outer, 'no-state') } });
  let r = run(['git', '--list-repos', outer], outer);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(r.stdout.trim().split('\n'), [outer, ...[deep, inner].sort()]);
  r = run(['git', '--list-repos'], inner); assert.deepEqual(r.stdout.trim().split('\n'), [inner], 'default dir is the cwd');
  r = run(['git', '--list-repos', path.join(outer, 'missing')], outer); assert.notEqual(r.status, 0); assert.match(r.stderr, /not a directory/);
  assert.equal(fs.existsSync(path.join(outer, 'no-state')), false, 'no state dir created');
});
