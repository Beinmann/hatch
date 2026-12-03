// Leader (prefix) key, tmux style: press the leader chord, then one key. This file holds the pure parts
// (chord parsing, which key means which action) so they can be tested; the state machine is in app.js.
export const DEFAULT_LEADER = 'Ctrl+Space';
export const REPEAT_MS = 800; // like tmux repeat-time: focus, move and resize keys keep the leader armed this long

const NAMED = { space: 'Space', tab: 'Tab', enter: 'Enter', esc: 'Escape', escape: 'Escape', backquote: 'Backquote', '`': 'Backquote' };
// "Ctrl+Space", "Ctrl+A", "Alt+Space" -> { ctrl, alt, shift, meta, code }; null when it cannot be used (needs a modifier and a key).
export function parseChord(text) {
  const parts = String(text || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const chord = { ctrl: false, alt: false, shift: false, meta: false, code: '' };
  for (const p of parts.slice(0, -1)) {
    const m = { ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', meta: 'meta', cmd: 'meta', super: 'meta' }[p.toLowerCase()];
    if (!m) return null;
    chord[m] = true;
  }
  const key = parts[parts.length - 1]; const low = key.toLowerCase();
  chord.code = NAMED[low] || (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^[0-9]$/.test(key) ? `Digit${key}` : /^F\d{1,2}$/i.test(key) ? key.toUpperCase() : '');
  if (!chord.code || !(chord.ctrl || chord.alt || chord.meta)) return null;
  return chord;
}
// Return by what the OS delivers (e.key) so a key remapped to Return works; code covers Enter and numpad Enter.
export const isEnter = (e) => e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';
export const chordMatches = (c, e) => !!c && e.code === c.code && !!e.ctrlKey === c.ctrl && !!e.altKey === c.alt && !!e.shiftKey === c.shift && !!e.metaKey === c.meta;

// Palette shortcut: Ctrl+Shift+P. Plain Ctrl+P is not taken, so the terminal gets it (readline history up). Firefox
// reserves Ctrl+Shift+P for a private window; there the leader key then p opens the palette.
export const isPaletteKey = (e) => e.code === 'KeyP' && !!e.ctrlKey && !!e.shiftKey && !e.altKey && !e.metaKey;

/** Ctrl+G returns focus to the terminal from anywhere (Firefox keeps Ctrl+` for itself; Ctrl+Space alone is the leader).
 *  The older Ctrl+Shift+Space still works as an alias. Ctrl+Shift+G (progress strip) is a different chord. */
export const isTermKey = (e) => !e.altKey && !e.metaKey && !!e.ctrlKey && ((e.code === 'KeyG' && !e.shiftKey) || (e.code === 'Space' && !!e.shiftKey));
/** Ctrl+B (no other modifier): the tmux prefix. */
export const isPrefixKey = (e) => e.code === 'KeyB' && !!e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
/** True for elements where the user types text (Ctrl+B belongs to them, not to tmux). `el` is a DOM element or null. */
export function isTextTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable || !!el.closest?.('.cm-editor, [contenteditable="true"], .xterm');
}

const DIRS = { KeyH: 'h', KeyJ: 'j', KeyK: 'k', KeyL: 'l', ArrowLeft: 'h', ArrowDown: 'j', ArrowUp: 'k', ArrowRight: 'l' };
const PLAIN = { Tab: 'next', KeyT: 'terminal', KeyQ: 'close', KeyM: 'minimize', KeyD: 'place', KeyU: 'dock', KeyS: 'toggledock', KeyF: 'maximize', KeyA: 'tile', KeyP: 'palette', KeyO: 'opacity', KeyR: 'reload', Escape: 'cancel' };
const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
// The key after the leader -> { action, dir?, n?, repeat } or null (unbound: cancels). Pure modifier presses return 'ignore'
// so Ctrl or Shift can be pressed before h/j/k/l without cancelling.
export function leaderAction(e) {
  if (MODIFIERS.has(e.key)) return { action: 'ignore' };
  if (e.metaKey) return null;
  const dir = DIRS[e.code];
  // Alt+h/j/k/l or Alt+arrow: fine nudge of the focused window, 1px (Alt+Shift: 10px). Plain and Shift keys keep their coarse meaning.
  if (e.altKey) return dir && !e.ctrlKey ? { action: 'nudge', dir, step: e.shiftKey ? 10 : 1, repeat: true } : null;
  if (dir) {
    if (e.ctrlKey && !e.shiftKey) return { action: 'resize', dir, repeat: true };
    if (e.shiftKey && !e.ctrlKey) return { action: 'move', dir, repeat: true };
    if (!e.ctrlKey && !e.shiftKey) return { action: 'focus', dir, repeat: true };
    return null;
  }
  if (e.ctrlKey) return null;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (digit && !e.shiftKey) return { action: 'number', n: Number(digit[1]), repeat: false };
  if (isEnter(e) && !e.shiftKey) return { action: 'terminal', repeat: false }; // same as t; the dock step handles its own Return before this
  if (!e.shiftKey && (e.code === 'BracketRight' || e.code === 'BracketLeft')) return { action: e.code === 'BracketRight' ? 'wsnext' : 'wsprev', repeat: true }; // workspaces: ] next, [ previous
  if (e.code === 'KeyW' && !e.shiftKey) return { action: 'wsjump', repeat: false }; // then 1-9 picks a workspace, like 1-9 picks a window
  if (e.code === 'KeyD' && e.shiftKey) return { action: 'desktop', repeat: false }; // Shift+d: show desktop (plain d docks or releases the focused window)
  const action = PLAIN[e.code];
  if (!action || (e.shiftKey && action !== 'next')) return null;
  return { action, repeat: action === 'next' };
}

// Hold-to-show window numbers: ONE modifier drives both the badges and the direct jump (modifier + 1..9). Switch to 'alt' to
// move it off Ctrl (browsers reserve Ctrl+digit for tab switching). Alt alone is also the peek key by default, so change one of them.
export const NUMBER_MODIFIER = 'ctrl'; // 'ctrl' | 'alt'
const MOD_KEY = { ctrl: 'Control', alt: 'Alt' };
const modFlag = (e, m) => !!e[`${m}Key`];
/** True for the bare press of the number modifier (no other modifier held): the badges should show. */
export const isNumberModKey = (e, m = NUMBER_MODIFIER) => e.key === MOD_KEY[m] && !['ctrl', 'alt'].filter((x) => x !== m).some((x) => modFlag(e, x)) && !e.metaKey && !e.shiftKey;
/** The window number 1-9 when `e` is modifier+digit (nothing else held), else 0. Main-row digits only. */
export function numberChordDigit(e, m = NUMBER_MODIFIER) {
  if (!modFlag(e, m) || e.shiftKey || e.metaKey || ['ctrl', 'alt'].filter((x) => x !== m).some((x) => modFlag(e, x))) return 0;
  const d = /^Digit([1-9])$/.exec(e.code || '');
  return d ? Number(d[1]) : 0;
}
/** True for modifier+0 (nothing else held): jumps to the terminal. Main-row 0 only. */
export function isNumberChordZero(e, m = NUMBER_MODIFIER) {
  return modFlag(e, m) && !e.shiftKey && !e.metaKey && !['ctrl', 'alt'].filter((x) => x !== m).some((x) => modFlag(e, x)) && e.code === 'Digit0';
}
/** Whether releasing this key ends the number display. */
export const isNumberModRelease = (e, m = NUMBER_MODIFIER) => e.key === MOD_KEY[m];
