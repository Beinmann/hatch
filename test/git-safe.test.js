import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitSafeArgs, GIT_SAFE_ARGS } from '../src/git-safe.js';
import { createGit } from '../src/git.js';
import { files } from '../src/discover.js';
import { tmp } from './helpers.js';

const hasGit = spawnSync('git', ['--version']).status === 0;
const g = (d, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' });

/** A repo whose config names fsmonitor and hooksPath commands that write marker files when git runs them. */
function trapRepo() {
  const d = tmp(); g(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  const fsm = path.join(d, '..', `fsm-${path.basename(d)}.sh`); const marker = path.join(d, '..', `ran-${path.basename(d)}`);
  fs.writeFileSync(fsm, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  g(d, 'config', 'core.fsmonitor', fsm);
  return { d, marker };
}

test('safe args: read-only calls get fsmonitor, hooksPath and ext protocol switched off; hooks:true keeps the hooks', () => {
  const a = gitSafeArgs(['status']); assert.deepEqual(a.slice(-1), ['status']);
  for (const x of ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'protocol.ext.allow=never']) assert.ok(a.includes(x), x);
  const h = gitSafeArgs(['commit'], { hooks: true }); assert.ok(h.includes('core.fsmonitor=false')); assert.ok(!h.includes('core.hooksPath=/dev/null'));
  assert.ok(GIT_SAFE_ARGS.length % 2 === 0);
});

test('a repo config with core.fsmonitor is not executed by the git helper or the quick finder (control: plain git runs it)', { skip: !hasGit }, async () => {
  const { d, marker } = trapRepo();
  g(d, 'status'); const controlRan = fs.existsSync(marker); // does this git run the monitor at all? (older versions or a missing daemon may not)
  fs.rmSync(marker, { force: true });
  const git = createGit();
  try { await git.status(d); } finally { git.close(); }
  assert.equal(fs.existsSync(marker), false, 'status through the helper did not run the fsmonitor command');
  assert.ok(files(d).includes('a.txt')); assert.equal(fs.existsSync(marker), false, 'ls-files in the quick finder did not either');
  if (!controlRan) console.log('note: this git did not run the fsmonitor command in the control run; the check above is weak here');
});

test('the shipped git widgets carry the safe flags in every shell git call', () => {
  for (const f of ['git', 'git-history']) {
    const txt = fs.readFileSync(new URL(`../examples/widgets/${f}/widget.json`, import.meta.url), 'utf8');
    const defs = txt.match(/g='git [^']*'/g) || []; assert.ok(defs.length);
    for (const dfn of defs) for (const x of ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'protocol.ext.allow=never']) assert.ok(dfn.includes(x), `${f}: ${dfn}`);
  }
});
