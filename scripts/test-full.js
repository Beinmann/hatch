#!/usr/bin/env node
// Runs the whole test suite (about 5 minutes) and records when, on which commit and with what result, so that
// people and agents can see how old the last full run is and decide whether another one is worth it.
//   npm run test:full     run everything, then write the stamp
//   npm run test:stamp    only print the stamp (age, commits since, result)
// The stamp lives in the git directory (shared by all worktrees, never committed): <git-common-dir>/hatch-full-test.json
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const stampFile = path.resolve(root, git('rev-parse', '--git-common-dir') || '.git', 'hatch-full-test.json');

function show() {
  let s; try { s = JSON.parse(fs.readFileSync(stampFile, 'utf8')); } catch { console.log('No full test run recorded yet. Run: npm run test:full'); return; }
  const days = ((Date.now() - Date.parse(s.finished)) / 864e5).toFixed(1);
  const since = s.commit && git('rev-parse', '--verify', '-q', s.commit) ? git('rev-list', '--count', `${s.commit}..HEAD`) : '?';
  console.log(`Last full run: ${s.finished} (${days} days ago), ${s.result.toUpperCase()}${s.dirty ? ', tree was dirty' : ''}, commit ${s.commit.slice(0, 7)}, ${since} commits since, ${s.tests} tests / ${s.fail} failed, ${s.seconds}s`);
}

if (process.argv.includes('--show')) { show(); process.exit(0); }

const started = Date.now();
const r = spawnSync(process.execPath, ['test/run.js'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
const num = (name) => Number(((r.stdout || '').match(new RegExp(`^# ${name} (\\d+)`, 'm')) || [])[1] ?? 0);
const stamp = {
  finished: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'),
  result: r.status === 0 ? 'pass' : 'fail', tests: num('tests'), fail: num('fail'), seconds: Math.round((Date.now() - started) / 1000),
};
fs.writeFileSync(stampFile, JSON.stringify(stamp, null, 2) + '\n');
show();
process.exit(r.status ?? 1);
