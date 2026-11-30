// The warnings behind the header bell. Each source is a function (ctx) -> [{ source, id, message, fix }]: `message` says what is
// wrong, `fix` is the exact command (or step) that clears it. To add a source, write one function and list it in SOURCES;
// a source that throws is skipped, so one broken check never hides the others.
import fs from 'node:fs';
import path from 'node:path';
import { shippedWidgets, widgetStatus, staleProjectCopies } from './update-widgets.js';
import { readTokenAge } from './token.js';

/** Names of the installed widget copies that are older than the shipped example (see update-widgets.js). */
export function outdatedWidgetNames(stateDir) {
  const root = path.join(stateDir, 'widgets');
  const names = shippedWidgets().filter((n) => fs.existsSync(path.join(root, n)) && widgetStatus(stateDir, n) === 'stale');
  for (const n of staleProjectCopies(stateDir)) if (!names.includes(n)) names.push(n); // per-project widgets (git-<folder>, files-<folder>)
  return names.sort();
}

/** One warning for the outdated widget copies; `action` lets the page offer an "Update all" button (POST /api/warnings/update-widgets). */
export function outdatedWidgets({ stateDir }) {
  const names = outdatedWidgetNames(stateDir);
  if (!names.length) return [];
  if (names.length === 1) return [{ source: 'widgets', id: `widget:${names[0]}`, message: `The ${names[0]} widget is older than the version shipped with Hatch.`, fix: `hatch-server update-widgets ${names[0]}`, action: 'update-widgets' }];
  // Several outdated widgets are one warning with one fix (the names are listed, not --all, so per-project copies are covered too).
  return [{ source: 'widgets', id: 'widgets-outdated', message: `${names.length} widgets are outdated: ${names.join(', ')}`, fix: `hatch-server update-widgets ${names.join(' ')}`, action: 'update-widgets' }];
}

/** The login token has not changed for more than 30 days. */
export function oldToken({ stateDir, now }) {
  const t = readTokenAge(stateDir, now);
  return t.stale ? [{ source: 'token', id: 'token-age', message: `The login token is ${t.ageDays} days old.`, fix: 'hatch-server rotate-token (if you changed it by hand: hatch-server token touch)' }] : [];
}

export const SOURCES = [outdatedWidgets, oldToken];

export function collectWarnings(ctx, sources = SOURCES) {
  const out = [];
  for (const s of sources) { try { out.push(...s(ctx)); } catch { /* skip a failing check */ } }
  return out;
}
