// First-start questions of `hatch-server serve`, asked only on a terminal: which host name to allow, and whether to
// download a background. Each is asked until answered once; the answer (or the skip) is recorded in the state dir.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { parseHosts } from './hosts.js';
import { findBackground, setBackground } from './background.js';

export const interactive = () => !!(process.stdin.isTTY && process.stdout.isTTY);

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** Normalises what the user typed (`example.com`, `*.example.com`, `http://Example.com:7070/`) to an allowed-hosts entry; throws with a fix hint. */
export function normalizeHost(input) {
  let h = String(input || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
  if (h.startsWith('[')) throw new Error('give a host name; IP addresses are always allowed and need no entry');
  h = h.replace(/:\d+$/, '');
  if (!h) throw new Error('empty host name');
  if (net.isIP(h)) throw new Error('IP addresses are always allowed and need no entry; give a host name');
  const body = h.startsWith('*.') ? h.slice(2) : h;
  if (body.length > 253 || !body.split('.').every((l) => l.length <= 63 && LABEL.test(l))) throw new Error(`"${input.trim()}" is not a valid host name; use letters, digits, dots and dashes, e.g. box.example.com or *.example.com`);
  return h;
}

// no comma in this header: parseHosts splits on commas before it strips # comments
const HOSTS_HEADER = '# Host names allowed to reach Hatch: one per line; *.suffix wildcards allowed. IP addresses and localhost always work.\n';
/** Writes `<dir>/allowed-hosts` with the host (or only the explanatory header for a skip, which also records "asked"). Never overwrites an existing file. */
export function writeAllowedHosts(dir, host) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'allowed-hosts');
  fs.writeFileSync(file, HOSTS_HEADER + (host ? `${normalizeHost(host)}\n` : ''), { flag: 'wx', mode: 0o600 });
  return file;
}

/** `ask(question) -> answer string`. Returns the host written, or null (skipped, not asked, or file exists). */
export async function askAllowedHost({ dir, ask, tty = interactive(), log = console.log }) {
  if (!tty || fs.existsSync(path.join(dir, 'allowed-hosts'))) return null;
  log('First start: Hatch refuses browsers that reach it under a host name it does not know (DNS rebinding guard).');
  for (;;) {
    const a = (await ask('Host name you will open Hatch under (e.g. box.example.com), or Enter to skip: ')).trim();
    if (!a) { writeAllowedHosts(dir, null); log(`Skipped. Add names later, one per line, to ${path.join(dir.replace(os.homedir(), '~'), 'allowed-hosts')}.`); return null; }
    try { const host = normalizeHost(a); writeAllowedHosts(dir, host); log(`Allowed ${host}.`); return host; }
    catch (e) { log(`${e.message}`); }
  }
}

export const readHosts = (dir) => { try { return parseHosts(fs.readFileSync(path.join(dir, 'allowed-hosts'), 'utf8')); } catch { return []; } };

const ASKED = 'background-asked';
const here = path.dirname(fileURLToPath(import.meta.url));
/** The shipped Wallpaper shuffle backend downloads one image into a scratch dir; the widget's own data/ stays untouched. Returns the image file path. */
export function shuffleDownload(scratch, { python = 'python3', script = path.join(here, '..', 'examples', 'widgets', 'wallpaper-shuffle', 'wallpaper.py') } = {}) {
  return new Promise((resolve, reject) => {
    const data = path.join(scratch, 'data');
    const p = spawn(python, [script, scratch, 'new'], { env: { ...process.env, WALLPAPER_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('error', (e) => reject(new Error(`cannot run ${python}: ${e.message}`)));
    p.on('close', () => {
      let r; try { r = JSON.parse(out); } catch { return reject(new Error('the download helper gave no answer')); }
      r.ok && r.file ? resolve(path.join(data, r.file)) : reject(new Error(r.msg || 'download failed'));
    });
  });
}

/**
 * No background and a terminal: offer a random one. `download() -> file path`; answers: Enter/y accept, r (another),
 * n skip. Accepting sets it; declining records <dir>/background-asked so it is not asked again. A failed download
 * does not record anything (asked again next start). Returns 'set' | 'skipped' | 'failed' | null (not asked).
 */
export async function askBackground({ dir, ask, download, tty = interactive(), log = console.log, preview = (f) => log(`  downloaded: ${path.basename(f)}`) }) {
  if (!tty || findBackground(dir).name || fs.existsSync(path.join(dir, ASKED))) return null;
  const skip = () => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, ASKED), 'asked on first start\n'); return 'skipped'; };
  if (!/^(y|yes)?$/i.test((await ask('No background image is set. Download a random one? [Y/n] ')).trim())) return skip();
  for (;;) {
    let file;
    try { log('Downloading...'); file = await download(); }
    catch (e) { log(`Download failed: ${e.message}. It will be offered again on the next start (or use the Wallpaper shuffle widget).`); return 'failed'; }
    preview(file);
    const a = (await ask('Use it? [Y]es / [r]eroll / [n]o skip: ')).trim().toLowerCase();
    if (a === 'r' || a === 'reroll') { fs.rmSync(file, { force: true }); continue; }
    if (a === 'n' || a === 'no') { fs.rmSync(file, { force: true }); return skip(); }
    setBackground(dir, fs.readFileSync(file)); fs.rmSync(file, { force: true });
    log('Background set.'); return 'set';
  }
}

/** Runs both questions on one readline (stderr is not used: answers and questions go to the terminal). */
export async function firstStart(dir, { download } = {}) {
  if (!interactive()) return;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  // Input ending (Ctrl+D, closed pipe) must not hang the start: stop asking, record nothing, start the server.
  const closed = new Promise((_, rej) => rl.once('close', () => rej(new Error('input closed'))));
  closed.catch(() => {});
  const ask = (q) => Promise.race([rl.question(q), closed]);
  try {
    await askAllowedHost({ dir, ask });
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hatch-bg-'));
    try { await askBackground({ dir, ask, download: download || (() => shuffleDownload(scratch)) }); }
    finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  } catch (e) { if (e.message !== 'input closed') throw e; console.log(''); }
  finally { rl.close(); }
}
