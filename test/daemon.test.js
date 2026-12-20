import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { start, stop, restart, runningPid, mergeOptions } from '../src/daemon.js';
import { chooseStateDir, isValidStateDir } from '../src/find.js';
import { tmp } from './helpers.js';

const EXE = fileURLToPath(new URL('../bin/hatch-server.js', import.meta.url));
test('server state: --state, then HATCH_STATE, then ~/.hatch; the cwd and its parents are never used', () => {
  const home = tmp(); const project = tmp(); const state = path.join(project, '.hatch'); fs.mkdirSync(state); fs.writeFileSync(path.join(state, 'config.json'), '{}');
  const sub = path.join(project, 'src', 'nested'); fs.mkdirSync(sub, {recursive:true});
  const env = { HOME: home };
  assert.deepEqual(chooseStateDir({cwd:project,env}), { dir: path.join(home, '.hatch'), how: 'default', explicit: false }, 'a project .hatch in the cwd is ignored');
  assert.equal(chooseStateDir({cwd:sub,env}).dir, path.join(home, '.hatch'), 'and so is one in a parent');
  assert.deepEqual(chooseStateDir({cwd:sub,env:{...env,HATCH_STATE:state}}), { dir: state, how: 'env', explicit: true });
  assert.equal(chooseStateDir({cwd:sub,env:{...env,HATCH_STATE:state},state:'other'}).dir, path.join(sub,'other'));
});
test('a state dir is valid only with a config.json holding port and token', () => {
  const d = tmp(); assert.equal(isValidStateDir(d), false);
  fs.writeFileSync(path.join(d, 'config.json'), '{}'); assert.equal(isValidStateDir(d), false);
  fs.writeFileSync(path.join(d, 'config.json'), '{"port":7070,"token":"abc"}'); assert.equal(isValidStateDir(d), true);
});
const homeEnv = (home) => ({ HOME: home, HATCH_STATE: '', HATCH_WORKSPACE: '' });
function serveIn(cwd, args, { input, env = {} } = {}) { // HOME is always a temp dir: never the real ~/.hatch
  return spawnSync(process.execPath, [EXE, 'serve', '--port', '0', '--host', '127.0.0.1', ...args], { cwd, input, encoding: 'utf8', timeout: 2500, killSignal: 'SIGKILL', env: { ...process.env, ...homeEnv(tmp()), ...env } });
}
test('a plain serve creates ~/.hatch silently (no prompt, no --yes, no terminal) and ignores ./.hatch with a one-line hint', () => {
  const home = tmp(); const cwd = tmp();
  const r = serveIn(cwd, [], { env: { HOME: home } });
  assert.doesNotMatch(r.stderr, /--yes|Create it/); assert.ok(isValidStateDir(path.join(home, '.hatch')), '~/.hatch created');
  assert.equal(fs.existsSync(path.join(cwd, '.hatch')), false); assert.doesNotMatch(r.stderr, /ignoring/, 'no hint without a local .hatch');
  fs.mkdirSync(path.join(cwd, '.hatch'));
  const again = serveIn(cwd, [], { env: { HOME: home } });
  assert.match(again.stderr, /ignoring .*\.hatch .*hatch migrate/); assert.equal(again.stderr.trim().split('\n').filter((l) => /ignoring/.test(l)).length, 1);
  const explicit = serveIn(cwd, ['--state', path.join(cwd, '.hatch'), '--yes'], { env: { HOME: home } });
  assert.doesNotMatch(explicit.stderr, /ignoring/, 'no hint when the local dir is the chosen one');
});
test('an explicit --state or HATCH_STATE that is missing or invalid is confirmed: without a terminal it fails and creates nothing', () => {
  const d = tmp(); const target = path.join(d, 'explicit');
  let r = serveIn(d, ['--state', target]);
  assert.equal(r.status, 1); assert.match(r.stderr, /--yes/); assert.match(r.stderr, /--state DIR/); assert.ok(r.stderr.includes(target)); assert.equal(fs.existsSync(target), false);
  r = serveIn(d, [], { env: { HATCH_STATE: target } });
  assert.equal(r.status, 1); assert.match(r.stderr, /--yes/); assert.equal(fs.existsSync(target), false);
  fs.mkdirSync(target); r = serveIn(d, ['--state', target]); assert.equal(r.status, 1, 'an existing dir without config.json is invalid'); assert.equal(fs.existsSync(path.join(target, 'config.json')), false);
});
test('--state DIR with --yes creates that dir; an existing valid dir needs no confirmation', () => {
  const x = tmp(); const target = path.join(x, 'elsewhere'); serveIn(x, ['--state', target, '--yes']); assert.ok(isValidStateDir(target));
  const again = serveIn(x, ['--state', target]); assert.doesNotMatch(again.stderr, /--yes/, 'valid dir: no confirmation needed');
});
test('serve asks on a terminal: no declines with a non-zero code and creates nothing, yes creates', { skip: spawnSync('script', ['--version']).status !== 0 }, () => {
  const d = tmp();
  const target = path.join(d, 'chosen');
  const ask = (answer) => spawnSync('script', ['-qec', `node ${EXE} serve --port 0 --host 127.0.0.1 --state ${target}`, '/dev/null'], { cwd: d, input: `${answer}\n`, encoding: 'utf8', timeout: 2500, killSignal: 'SIGKILL', env: { ...process.env, ...homeEnv(tmp()) } });
  const no = ask('n'); assert.match(no.stdout, /Create it\? \[y\/N\]/); assert.ok(no.stdout.includes(target)); assert.equal(fs.existsSync(target), false);
  ask('y'); assert.ok(isValidStateDir(target));
});
test('startup overrides retain unrelated saved options and handle equals flags', () => {
  assert.deepEqual(mergeOptions(['--root','/srv/project','--port','7070','--tmux-status'],['--port=7080']),['--root','/srv/project','--tmux-status','--port=7080']);
  assert.deepEqual(mergeOptions(['--port','7070','--view-only'],[]),['--port','7070'], 'a saved --view-only (removed feature) is dropped');
  assert.deepEqual(mergeOptions(['--host=127.0.0.1','--tmux-status'],[]),['--host=127.0.0.1','--tmux-status']);
});
test('concurrent starts share one daemon; restart retains root, cwd and host; stale PID cannot stop another project', async () => {
  const dir=tmp();const state=path.join(dir,'.hatch');let first;
  try {
    const starts=await Promise.all([start(state,EXE,['--host','127.0.0.1','--port','0','--root',dir,'--cwd',dir]),start(state,EXE)]);
    assert.equal(starts[0].pid,starts[1].pid);assert.equal(starts.filter(r=>r.already).length,1);first=starts[0].pid;
    assert.equal(runningPid(state),first);
    const other=path.join(tmp(),'.hatch');fs.mkdirSync(other);fs.writeFileSync(path.join(other,'hatch.pid'),String(first));
    assert.equal(runningPid(other),null);assert.equal(await stop(other),false);assert.equal(runningPid(state),first);
    const again=await restart(state,EXE);assert.notEqual(again.pid,first);
    const settings=JSON.parse(fs.readFileSync(path.join(state,'daemon.json'),'utf8'));
    assert.ok(settings.args.includes('--root'));assert.ok(settings.args.includes(dir));assert.ok(settings.args.includes('127.0.0.1'));
    const sub=path.join(dir,'nested');fs.mkdirSync(sub);
    const status=spawnSync(process.execPath,[EXE,'status','--state',state],{cwd:sub,env:{...process.env,HATCH_STATE:''},encoding:'utf8'});
    assert.equal(status.status,0,status.stderr);assert.match(status.stdout,/running/);
    assert.equal(await stop(state),true);assert.equal(runningPid(state),null);
  } finally {await stop(state);}
});
test('broken saved settings do not stop a healthy daemon; stale control locks recover', async () => {
  const dir=tmp();const state=path.join(dir,'.hatch');fs.mkdirSync(state);fs.writeFileSync(path.join(state,'daemon-control.lock'),'999999999:stale');
  try {
    const r=await start(state,EXE,['--host','127.0.0.1','--port','0']);
    fs.writeFileSync(path.join(state,'daemon.json'),'{broken');
    await assert.rejects(restart(state,EXE),/cannot read/);assert.equal(runningPid(state),r.pid);
  } finally {await stop(state);}
});

test('new projects get distinct stable tmux sessions; existing session names survive', async () => {
  const { loadConfig } = await import('../src/state.js');
  const a = path.join(tmp(), '.hatch'); const b = path.join(tmp(), '.hatch');
  const first = loadConfig(a); const second = loadConfig(b);
  assert.match(first.session, /^hatch-[a-z0-9_-]+-[a-f0-9]{8}$/); assert.notEqual(first.session, second.session);
  assert.equal(loadConfig(a).session, first.session);
  assert.equal(loadConfig(a,{session:'my-existing-session'}).session, 'my-existing-session');
  assert.equal(loadConfig(a).session, 'my-existing-session');
});
test('clear empties a scratch state dir and says what it removed; it needs --yes without a terminal', () => {
  const d = tmp(); const state = path.join(d, '.hatch'); fs.mkdirSync(path.join(state, 'widgets'), { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), '{"port":1,"token":"abc"}'); fs.writeFileSync(path.join(state, 'widgets', 'a.html'), 'x');
  const run = (...a) => spawnSync(process.execPath, [EXE, 'clear', '--state', state, ...a], { cwd: d, encoding: 'utf8', timeout: 5000, input: '', env: { ...process.env, HATCH_STATE: '' } });
  const no = run(); assert.equal(no.status, 1); assert.match(no.stderr, /--yes/); assert.ok(fs.existsSync(path.join(state, 'config.json')), 'nothing removed without confirmation');
  const r = run('--yes'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /removed 2 entries/); assert.match(r.stdout, /widgets/);
  assert.deepEqual(fs.readdirSync(state), []);
  fs.writeFileSync(path.join(state, 'allowed-hosts'), 'box.example.test\n'); fs.writeFileSync(path.join(state, 'config.json'), '{}');
  const k = run('--yes'); assert.equal(k.status, 0, k.stderr); assert.match(k.stdout, /removed 1 entries/);
  assert.deepEqual(fs.readdirSync(state), ['allowed-hosts'], 'the allowed host names survive clear');
});
test('clear refuses while a server runs on the state dir (daemon pid or answering port)', async () => {
  const d = tmp(); const state = path.join(d, '.hatch'); fs.mkdirSync(state);
  const http = await import('node:http');
  const srv = http.createServer((q, s) => s.end('{"ok":true}')); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ port: srv.address().port, token: 'abc' }));
  try {
    const { spawn } = await import('node:child_process');
    const r = await new Promise((res) => { const c = spawn(process.execPath, [EXE, 'clear', '--yes', '--state', state], { cwd: d, env: { ...process.env, HATCH_STATE: '' } }); let err = ''; c.stderr.on('data', (x) => { err += x; }); c.on('close', (code) => res({ code, err })); });
    assert.equal(r.code, 1); assert.match(r.err, /server is answering/); assert.match(r.err, /Stop it first/);
    assert.ok(fs.existsSync(path.join(state, 'config.json')), 'state untouched');
  } finally { srv.close(); }
});

test('stop escalates to SIGKILL when the server ignores SIGTERM', { timeout: 30000 }, async () => {
  const { spawn } = await import('node:child_process'); const d = tmp(); const state = path.join(d, '.hatch'); fs.mkdirSync(state, { recursive: true });
  const script = path.join(d, 'hatch-stuck.js'); fs.writeFileSync(script, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
  const child = spawn(process.execPath, [script, 'serve', '--state', state], { stdio: 'ignore', cwd: d });
  try {
    fs.writeFileSync(path.join(state, 'hatch.pid'), `${child.pid}\n`);
    await new Promise((r) => setTimeout(r, 300)); assert.equal(runningPid(state), child.pid);
    assert.equal(await stop(state), true); assert.equal(runningPid(state), null);
    await new Promise((r) => setTimeout(r, 200)); assert.throws(() => process.kill(child.pid, 0), /ESRCH/, 'the process is gone');
  } finally { try { child.kill('SIGKILL'); } catch { /* gone */ } }
});
