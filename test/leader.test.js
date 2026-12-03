import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChord, chordMatches, leaderAction, isEnter, isPaletteKey, isTermKey, isPrefixKey, isTextTarget, NUMBER_MODIFIER, isNumberModKey, numberChordDigit, isNumberChordZero, isNumberModRelease } from '../public/leader.js';

test('parseChord reads modifier chords and rejects unusable ones', () => {
  assert.deepEqual(parseChord('Ctrl+Space'), { ctrl: true, alt: false, shift: false, meta: false, code: 'Space' });
  assert.equal(parseChord('ctrl+a').code, 'KeyA');
  assert.equal(parseChord('Space'), null, 'a bare key would steal normal typing');
  assert.equal(parseChord('Shift+A'), null, 'shift alone would steal capital letters');
  assert.equal(parseChord('Hyper+A'), null);
  assert.equal(parseChord(''), null);
});

test('chordMatches is exact about modifiers', () => {
  const c = parseChord('Ctrl+Space');
  assert.ok(chordMatches(c, { code: 'Space', ctrlKey: true }));
  assert.ok(!chordMatches(c, { code: 'Space', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+Space is not the leader');
  assert.ok(!chordMatches(c, { code: 'Space' }));
});

test('leaderAction maps every key of the table', () => {
  const k = (code, o = {}) => leaderAction({ code, key: o.key || code, ...o });
  assert.deepEqual(k('KeyH'), { action: 'focus', dir: 'h', repeat: true });
  assert.deepEqual(k('ArrowDown'), { action: 'focus', dir: 'j', repeat: true });
  assert.deepEqual(k('KeyK', { shiftKey: true }), { action: 'move', dir: 'k', repeat: true });
  assert.deepEqual(k('ArrowLeft', { ctrlKey: true }), { action: 'resize', dir: 'h', repeat: true });
  assert.deepEqual(k('Digit3'), { action: 'number', n: 3, repeat: false });
  for (const [code, action] of [['KeyT', 'terminal'], ['KeyQ', 'close'], ['KeyM', 'minimize'], ['KeyD', 'place'], ['KeyU', 'dock'], ['KeyS', 'toggledock'], ['KeyF', 'maximize'], ['KeyA', 'tile'], ['KeyP', 'palette'], ['Tab', 'next']]) assert.equal(k(code).action, action);
  assert.equal(k('KeyT').repeat, false, 'action keys are one-shot');
  assert.equal(k('Control', { key: 'Control', ctrlKey: true }).action, 'ignore', 'pressing Ctrl before h must not cancel');
  assert.equal(k('KeyZ'), null, 'unbound keys cancel');
  assert.equal(k('KeyQ', { altKey: true }), null);
  assert.deepEqual(k('KeyH', { altKey: true }), { action: 'nudge', dir: 'h', step: 1, repeat: true });
  assert.deepEqual(k('ArrowDown', { altKey: true, shiftKey: true }), { action: 'nudge', dir: 'j', step: 10, repeat: true });
  assert.equal(k('KeyH', { altKey: true, ctrlKey: true }), null);
  assert.equal(k('Digit0'), null);
});

test('leader d docks or releases the focused window, Shift+d is show desktop', () => {
  assert.deepEqual(leaderAction({ code: 'KeyD', key: 'D', shiftKey: true }), { action: 'desktop', repeat: false });
  assert.deepEqual(leaderAction({ code: 'KeyD', key: 'd' }), { action: 'place', repeat: false });
  assert.equal(leaderAction({ code: 'KeyD', key: 'D', shiftKey: true, ctrlKey: true }), null);
  assert.equal(leaderAction({ code: 'KeyD', key: 'D', shiftKey: true, altKey: true }), null);
  assert.equal(leaderAction({ code: 'KeyU', key: 'U', shiftKey: true }), null, 'other shifted letters stay unbound');
});

test('leader o asks for the transparency of the focused window', () => {
  assert.deepEqual(leaderAction({ code: 'KeyO', key: 'o' }), { action: 'opacity', repeat: false });
  assert.equal(leaderAction({ code: 'KeyZ', key: 'z' }), null);
  assert.equal(leaderAction({ code: 'KeyO', key: 'O', shiftKey: true }), null);
});

test('isEnter accepts a key remapped to Return, real Return and numpad Enter', () => {
  assert.equal(isEnter({ key: 'Enter', code: 'KeyX' }), true, 'OS remap: key is Enter, code is the physical key');
  assert.equal(isEnter({ key: 'Enter', code: 'Enter' }), true);
  assert.equal(isEnter({ key: 'Enter', code: 'NumpadEnter' }), true);
  assert.equal(isEnter({ key: 'x', code: 'KeyX' }), false);
});

test('leader Return focuses the terminal like t, also for a key remapped to Return', () => {
  assert.deepEqual(leaderAction({ code: 'Enter', key: 'Enter' }), { action: 'terminal', repeat: false });
  assert.deepEqual(leaderAction({ code: 'NumpadEnter', key: 'Enter' }), { action: 'terminal', repeat: false });
  assert.deepEqual(leaderAction({ code: 'CapsLock', key: 'Enter' }), { action: 'terminal', repeat: false });
  assert.equal(leaderAction({ code: 'Enter', key: 'Enter', ctrlKey: true }), null);
});

test('isPaletteKey accepts Ctrl+Shift+P only', () => {
  assert.ok(!isPaletteKey({ code: 'KeyP', ctrlKey: true }), 'plain Ctrl+P goes to the terminal');
  assert.ok(isPaletteKey({ code: 'KeyP', ctrlKey: true, shiftKey: true }));
  assert.ok(!isPaletteKey({ code: 'KeyP' }), 'plain p is typing');
  assert.ok(!isPaletteKey({ code: 'KeyP', ctrlKey: true, shiftKey: true, altKey: true }));
  assert.ok(!isPaletteKey({ code: 'KeyP', metaKey: true, shiftKey: true }));
  assert.ok(!isPaletteKey({ code: 'KeyO', ctrlKey: true }));
});

test('leader s toggles the dock column; Shift+s and Ctrl+s stay unbound', () => {
  assert.deepEqual(leaderAction({ code: 'KeyS', key: 's' }), { action: 'toggledock', repeat: false });
  assert.equal(leaderAction({ code: 'KeyS', key: 'S', shiftKey: true }), null);
  assert.equal(leaderAction({ code: 'KeyS', key: 's', ctrlKey: true }), null);
});

test('leader ] [ w move between workspaces', () => {
  assert.deepEqual(leaderAction({ code: 'BracketRight', key: ']' }), { action: 'wsnext', repeat: true });
  assert.deepEqual(leaderAction({ code: 'BracketLeft', key: '[' }), { action: 'wsprev', repeat: true });
  assert.deepEqual(leaderAction({ code: 'KeyW', key: 'w' }), { action: 'wsjump', repeat: false });
  assert.equal(leaderAction({ code: 'KeyW', key: 'W', shiftKey: true }), null);
  assert.equal(leaderAction({ code: 'BracketRight', key: ']', ctrlKey: true }), null);
});

test('Ctrl+G (and the Ctrl+Shift+Space alias) and Ctrl+B are matched only without other modifiers', () => {
  assert.ok(isTermKey({ code: 'Space', ctrlKey: true, shiftKey: true }) && isTermKey({ code: 'KeyG', ctrlKey: true }));
  assert.ok(!isTermKey({ code: 'KeyG', ctrlKey: true, shiftKey: true }) && !isTermKey({ code: 'KeyG' }) && !isTermKey({ code: 'KeyG', ctrlKey: true, altKey: true }));
  assert.ok(!isTermKey({ code: 'Space', ctrlKey: true }) && !isTermKey({ code: 'Backquote', ctrlKey: true }) && !isTermKey({ code: 'Space', ctrlKey: true, shiftKey: true, altKey: true }) && !isTermKey({ code: 'KeyB', ctrlKey: true }));
  assert.ok(isPrefixKey({ code: 'KeyB', ctrlKey: true }));
  assert.ok(!isPrefixKey({ code: 'KeyB' }) && !isPrefixKey({ code: 'KeyB', ctrlKey: true, altKey: true }));
});

test('isTextTarget spots fields and editors', () => {
  assert.ok(isTextTarget({ tagName: 'TEXTAREA' }) && isTextTarget({ tagName: 'input' }) && isTextTarget({ tagName: 'DIV', isContentEditable: true }));
  assert.ok(isTextTarget({ tagName: 'DIV', closest: (s) => s.includes('.cm-editor') ? {} : null }));
  assert.ok(!isTextTarget({ tagName: 'DIV', closest: () => null }) && !isTextTarget(null));
});

test('number modifier: bare press shows numbers, modifier+digit jumps, other combos pass through', () => {
  assert.equal(NUMBER_MODIFIER, 'ctrl');
  assert.ok(isNumberModKey({ key: 'Control', ctrlKey: true }));
  assert.ok(!isNumberModKey({ key: 'Control', ctrlKey: true, shiftKey: true }));
  assert.ok(!isNumberModKey({ key: 'Alt', altKey: true }));
  assert.ok(isNumberModKey({ key: 'Alt', altKey: true }, 'alt'), 'switchable to Alt');
  assert.equal(numberChordDigit({ code: 'Digit3', ctrlKey: true }), 3);
  assert.equal(numberChordDigit({ code: 'Digit3', altKey: true }, 'alt'), 3);
  assert.equal(numberChordDigit({ code: 'Digit3', ctrlKey: true, shiftKey: true }), 0, 'Ctrl+Shift+digit is the workspace switch');
  assert.equal(numberChordDigit({ code: 'Digit0', ctrlKey: true }), 0);
  assert.equal(numberChordDigit({ code: 'KeyC', ctrlKey: true }), 0, 'Ctrl+C goes to the terminal');
  assert.equal(numberChordDigit({ code: 'Digit3' }), 0);
  assert.ok(isNumberModRelease({ key: 'Control' }));
});

test('Ctrl+0 (nothing else held) is the terminal chord, Ctrl+Shift+0 and plain 0 are not', () => {
  assert.equal(isNumberChordZero({ ctrlKey: true, code: 'Digit0' }), true);
  assert.equal(isNumberChordZero({ ctrlKey: true, shiftKey: true, code: 'Digit0' }), false);
  assert.equal(isNumberChordZero({ ctrlKey: true, altKey: true, code: 'Digit0' }), false);
  assert.equal(isNumberChordZero({ code: 'Digit0' }), false);
  assert.equal(isNumberChordZero({ ctrlKey: true, code: 'Digit1' }), false);
});

test('leader r reloads the page; Shift+r and Ctrl+r stay unbound', () => {
  assert.deepEqual(leaderAction({ code: 'KeyR', key: 'r' }), { action: 'reload', repeat: false });
  assert.equal(leaderAction({ code: 'KeyR', key: 'R', shiftKey: true }), null);
  assert.equal(leaderAction({ code: 'KeyR', key: 'r', ctrlKey: true }), null);
});
