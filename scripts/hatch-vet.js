#!/usr/bin/env node
// Vetting of Hatch's own code: a repeatable, quick check that nothing unexpected crept in. About a second.
//   npm run hatch-vet          run the checks, write the stamp, exit 1 on FAIL
//   npm run hatch-vet:stamp    print when the last vetting ran and whether another one is "due" (exit code stays 0)
// Checks (hard failures unless noted):
//   1. no dependencies: package.json has none, and no source file imports a bare (non built-in, non relative) module
//   2. no eval / new Function in server, CLI or page code (vendored files are skipped)
//   3. every file that spawns processes or uses the network is on the reviewed list in scripts/hatch-vet-baseline.json;
//      a new one fails until a person has looked at it and added it (`--update-baseline` rewrites the list)
//   4. private-reference scan of every tracked file: absolute home paths, emails, tailscale names, workspace ticket and project
//      ids, token-looking strings, and this machine's user and host name
// Not a replacement for reading the diff; see docs/VETTING.md for the manual checklist.
// The stamp lives in the git directory (shared by worktrees, never committed): <git-common-dir>/hatch-vet.json
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }).trim(); } catch { return ''; } };
const stampFile = path.resolve(root, git('rev-parse', '--git-common-dir') || '.git', 'hatch-vet.json');
const baselineFile = path.join(root, 'scripts', 'hatch-vet-baseline.json');
const DUE_DAYS = 7;

function show() {
  let s; try { s = JSON.parse(fs.readFileSync(stampFile, 'utf8')); } catch { console.log('No vetting recorded yet. Run: npm run hatch-vet\nVetting: DUE (never run)'); return; }
  const days = (Date.now() - Date.parse(s.finished)) / 864e5;
  const known = s.commit && git('rev-parse', '--verify', '-q', s.commit);
  const since = known ? Number(git('rev-list', '--count', `${s.commit}..HEAD`)) : null;
  const changed = since === null ? true : since > 0 || (known && !!git('diff', '--name-only', s.commit));
  console.log(`Last vetting: ${s.finished} (${days.toFixed(1)} days ago), ${s.result.toUpperCase()}, commit ${s.commit.slice(0, 7)}, ${since ?? '?'} commits since${s.dirty ? ', tree was dirty' : ''}, ${s.failures} failures / ${s.warnings} warnings`);
  const due = days >= DUE_DAYS && changed;
  console.log(`Vetting: ${due ? `DUE (${DUE_DAYS}+ days old and changes since)` : days >= DUE_DAYS ? 'not due (old, but no changes since)' : 'not due'}${s.result !== 'pass' ? '; last result was not a pass' : ''}`);
}
if (process.argv.includes('--show')) { show(); process.exit(0); }

const files = git('ls-files', '-z').split('\0').filter(Boolean);
const isVendored = (f) => /^public\/(vendor\/|xterm\.)/.test(f) || /\.min\.js$/.test(f);
const code = files.filter((f) => /\.(m?js|cjs)$/.test(f) && !isVendored(f) && !f.startsWith('test/') && !f.startsWith('scripts/'));
const text = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
const failures = []; const notes = [];
const fail = (m) => failures.push(m);

// 1. dependencies
const pkg = JSON.parse(text('package.json'));
for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) if (pkg[k] && Object.keys(pkg[k]).length) fail(`package.json has ${k}: ${Object.keys(pkg[k]).join(', ')}`);
if (fs.existsSync(path.join(root, 'node_modules'))) notes.push('node_modules exists (nothing should need it)');
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
for (const f of code) {
  const src = text(f);
  for (const m of src.matchAll(/(?:^\s*(?:import|export)\b[^'"\n;]*?\bfrom\s+|^\s*import\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    if (spec.startsWith('.') || spec.startsWith('/') || builtins.has(spec) || /^https?:/.test(spec) && f.startsWith('public/')) { if (/^https?:/.test(spec)) fail(`${f}: imports a remote module ${spec}`); continue; }
    if (f.startsWith('public/') && spec.startsWith('/')) continue;
    fail(`${f}: imports non built-in module "${spec}"`);
  }
  if (f.startsWith('public/') && /<script[^>]+src=["']https?:/.test(src)) fail(`${f}: loads a remote script`);
}
for (const f of files.filter((f) => /\.html$/.test(f) && !f.startsWith('test/'))) if (/<script[^>]+src=["']https?:\/\//.test(text(f))) fail(`${f}: loads a remote script`);

// 2. eval
for (const f of code) {
  const src = text(f).split('\n');
  src.forEach((line, i) => { if (/(^|[^\w.$])eval\s*\(|\bnew\s+Function\s*\(/.test(line) && !/^\s*(\/\/|\*)/.test(line)) fail(`${f}:${i + 1}: eval / new Function: ${line.trim().slice(0, 100)}`); });
}

// 3. spawn and network users (reviewed list)
const CATS = {
  process: /from ['"](node:)?child_process['"]|require\(['"](node:)?child_process['"]\)|import\(['"](node:)?child_process['"]\)/,
  network: /from ['"]node:(http|https|net|dgram|tls|http2)['"]|\bfetch\s*\(|\bnew WebSocket\s*\(|\bXMLHttpRequest\b|\bhttps?\.(request|get)\s*\(/,
};
const found = { process: [], network: [] };
for (const f of code) { const src = text(f); for (const c of Object.keys(CATS)) if (CATS[c].test(src)) found[c].push(f); }
let baseline = { process: [], network: [] }; try { baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); } catch { notes.push('no baseline file yet; run with --update-baseline after reviewing'); }
if (process.argv.includes('--update-baseline')) { fs.writeFileSync(baselineFile, JSON.stringify({ comment: 'Files reviewed by hatch-vet as spawning processes or using the network. A new file fails the vetting until a person has read it and re-run with --update-baseline.', ...found }, null, 2) + '\n'); console.log('baseline written: review `git diff scripts/hatch-vet-baseline.json`'); baseline = found; }
for (const c of Object.keys(CATS)) for (const f of found[c]) if (!(baseline[c] || []).includes(f)) fail(`${f}: new ${c} user not on the reviewed list (read it, then --update-baseline)`);
for (const c of Object.keys(CATS)) for (const f of baseline[c] || []) if (!found[c].includes(f)) notes.push(`${f}: on the ${c} list but no longer matches (list can shrink)`);

// 4. private references
const user = os.userInfo().username; const host = os.hostname();
const PLACEHOLDER_USERS = new Set(['me', 'u', 'user', 'userx', 'you', 'name', 'alice', 'bob', 'x', 'test', 'foo', 'dev', 'USER', 'username']);
const RULES = [
  [/\/home\/([A-Za-z0-9_.-]+)/g, (m) => !PLACEHOLDER_USERS.has(m[1]), 'absolute home path'],
  [/\/Users\/([A-Za-z0-9_.-]+)/g, (m) => !PLACEHOLDER_USERS.has(m[1]), 'absolute home path'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, (m) => !/@(example(\.(com|org|invalid|test))?|users\.noreply\.github\.com|localhost)$|\.(invalid|test)$/.test(m[0]) && !/^[^@]*@\d/.test(m[0]), 'email address'],
  [/\b[\w-]+\.ts\.net\b/g, () => true, 'tailscale name'],
  [/\b260\d{3}-[a-z]{3}\b/g, () => true, 'workspace project id'],
  [/\btickets\/\d{2,}\b/g, () => true, 'workspace ticket reference'],
  [/\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16}|xox[bap]-[A-Za-z0-9-]{20,})\b/g, () => true, 'token-looking string'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, () => true, 'private key'],
];
if (user && user.length > 3 && !PLACEHOLDER_USERS.has(user)) RULES.push([new RegExp(`\\b${user.replace(/[^\w]/g, '\\$&')}\\b`, 'g'), () => true, 'this machine\'s user name']);
if (host && host.length > 3 && !/^(localhost|devbox|box)$/i.test(host)) RULES.push([new RegExp(`\\b${host.replace(/[^\w]/g, '\\$&')}\\b`, 'g'), () => true, 'this machine\'s host name']);
let scanned = 0;
for (const f of files) {
  if (isVendored(f) || f === 'scripts/hatch-vet.js' || /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf)$/i.test(f)) continue;
  const src = text(f); if (src.includes('\0')) continue; scanned++;
  const lines = src.split('\n');
  lines.forEach((line, i) => { for (const [re, ok, what] of RULES) { re.lastIndex = 0; for (const m of line.matchAll(re)) if (ok(m)) fail(`${f}:${i + 1}: ${what}: ${m[0].slice(0, 40)}`); } });
}

const result = failures.length ? 'fail' : 'pass';
console.log(`hatch-vet: ${code.length} code files, ${scanned} files scanned for private references`);
console.log(`  process users: ${found.process.length}, network users: ${found.network.length} (reviewed list: scripts/hatch-vet-baseline.json)`);
for (const n of notes) console.log(`  note: ${n}`);
for (const f of failures.slice(0, 60)) console.log(`  FAIL ${f}`);
if (failures.length > 60) console.log(`  ... and ${failures.length - 60} more`);
if (!process.argv.includes('--no-stamp')) {
  fs.writeFileSync(stampFile, JSON.stringify({ finished: new Date().toISOString(), commit: git('rev-parse', 'HEAD'), dirty: !!git('status', '--porcelain'), result, failures: failures.length, warnings: notes.length }, null, 2) + '\n');
}
show();
process.exit(failures.length ? 1 : 0);
