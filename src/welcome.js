// The Welcome widget opens when the server starts, until "Don't show again" is chosen. That choice is the file
// <state>/welcome-hidden (written by the widget, removed by `hatch welcome --reset`), so it survives a cleared layout.
import fs from 'node:fs';
import path from 'node:path';

export const HIDDEN_FILE = 'welcome-hidden';
export const welcomeHidden = (stateDir) => fs.existsSync(path.join(stateDir, HIDDEN_FILE));
/** Removes the choice; true when there was one. */
export function resetWelcome(stateDir) {
  try { fs.rmSync(path.join(stateDir, HIDDEN_FILE)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
