// Finds the git repositories for `hatch git [PATH]`: the one containing PATH, plus every repository below it
// (submodules, nested clones, an inner repo inside an outer notes repo). Only reads the file system and asks git
// for the top-level directory; never writes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitSafeArgs } from './git-safe.js';

const SKIP = new Set(['node_modules', '.git', '.hatch', '.cache', '__pycache__']);
export const MAX_DEPTH = 4; // directory levels below PATH that are searched
export const MAX_REPOS = 20; // a safety stop for a huge folder of clones

/** Top-level directory of the repository containing `dir` (real path), or null when it is in none. */
export function topLevel(dir) {
  try {
    const out = execFileSync('git', gitSafeArgs(['-C', dir, 'rev-parse', '--show-toplevel']), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    return out ? fs.realpathSync(out) : null;
  } catch { return null; }
}

/**
 * Repositories for `dir`: the containing one first, then the ones below it, sorted by path. Directories whose `.git`
 * is a folder or a file (submodule, linked worktree) count. Symlinks are not followed. Returns `{ repos, truncated }`.
 */
export function findRepos(dir, { maxDepth = MAX_DEPTH, maxRepos = MAX_REPOS } = {}) {
  const root = fs.realpathSync(dir);
  const repos = []; let truncated = false;
  const top = topLevel(root); if (top) repos.push(top);
  const walk = (d, depth) => {
    if (truncated) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (d !== root && ents.some((e) => e.name === '.git') && !repos.includes(d)) {
      if (repos.length >= maxRepos) { truncated = true; return; }
      repos.push(d);
    }
    if (depth >= maxDepth) return;
    for (const e of ents.filter((x) => x.isDirectory() && !SKIP.has(x.name)).sort((a, b) => (a.name < b.name ? -1 : 1))) walk(path.join(d, e.name), depth + 1);
  };
  walk(root, 0);
  return { repos: repos.slice(0, 1).concat(repos.slice(1).sort()), truncated };
}
