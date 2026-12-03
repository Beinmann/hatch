import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Runs public/sdk.js against a minimal fake window to check which keys it forwards to the host page.
function sandbox() {
  const listeners = {}; const posted = []; const parent = { postMessage: (m) => posted.push(m) };
  const win = {
    parent, addEventListener: (t, f) => (listeners[t] ||= []).push(f), document: { createElement: () => ({}), documentElement: { style: { setProperty() {} }, prepend() {} } },
  };
  win.window = win; win.self = win; win.focus = () => {};
  vm.runInNewContext(fs.readFileSync(new URL('../public/sdk.js', import.meta.url), 'utf8'), win);
  const key = (o) => { let stopped = false; const e = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, preventDefault() { stopped = true; }, stopPropagation() {}, ...o }; for (const f of listeners.keydown) f(e); return stopped; };
  const message = (m) => { for (const f of listeners.message) f({ source: parent, data: m }); };
  return { key, message, posted, blur: () => listeners.blur.forEach((f) => f()) };
}
const LEADER = { ctrl: true, alt: false, shift: false, meta: false, code: 'Space' };

test('SDK forwards Ctrl+Shift+G and the leader chord, but not the removed Ctrl+Shift chords', () => {
  const s = sandbox(); s.message({ type: 'init', leader: LEADER });
  assert.ok(s.key({ code: 'KeyG', key: 'G', ctrlKey: true, shiftKey: true }));
  assert.ok(s.key({ code: 'KeyP', key: 'P', ctrlKey: true, shiftKey: true }));
  assert.ok(s.key({ code: 'Space', key: ' ', ctrlKey: true }));
  s.message({ type: 'hatch-leader', armed: false }); // the host disarmed it
  assert.ok(!s.key({ code: 'KeyP', key: 'p', ctrlKey: true }), 'plain Ctrl+P stays with the widget/terminal');
  for (const code of ['KeyX', 'KeyM', 'KeyH', 'Period']) assert.ok(!s.key({ code, key: code, ctrlKey: true, shiftKey: true }), code);
  assert.ok(!s.key({ code: 'KeyH', key: 'h' }), 'plain keys stay in the widget');
  assert.deepEqual(s.posted.filter((m) => m.type === 'hatch-shortcut').map((m) => m.code), ['KeyG', 'KeyP', 'Space']);
});

test('after the leader chord the SDK forwards the next keys until the host says it is disarmed', () => {
  const s = sandbox(); s.message({ type: 'init', leader: LEADER });
  s.key({ code: 'Space', key: ' ', ctrlKey: true });
  assert.ok(s.key({ code: 'KeyH', key: 'h' }));
  s.message({ type: 'hatch-leader', armed: false });
  assert.ok(!s.key({ code: 'KeyH', key: 'h' }), 'typing works again once disarmed');
  assert.deepEqual(s.posted.filter((m) => m.type === 'hatch-shortcut').map((m) => m.code), ['Space', 'KeyH']);
  assert.equal(s.posted.filter((m) => m.type === 'hatch-shortcut')[1].type, 'hatch-shortcut');
});

test('without a leader in init, or after blur, nothing is forwarded', () => {
  const s = sandbox(); s.message({ type: 'init' });
  assert.ok(!s.key({ code: 'Space', key: ' ', ctrlKey: true }));
  s.message({ type: 'init', leader: LEADER }); s.key({ code: 'Space', key: ' ', ctrlKey: true }); s.blur();
  assert.ok(!s.key({ code: 'KeyH', key: 'h' }));
});

test('SDK asks the host for init on start and takes window focus when told to', () => {
  const s = sandbox();
  assert.ok(s.posted.some((m) => m.type === 'hatch-hello'), 'a widget that missed init can get it again');
  assert.doesNotThrow(() => s.message({ type: 'hatch-take-focus' }));
});

test('SDK forwards Ctrl+G and Ctrl+Shift+Space always and Ctrl+B unless typing in a field', () => {
  const s = sandbox(); s.message({ type: 'init' });
  assert.ok(s.key({ code: 'Space', key: ' ', ctrlKey: true, shiftKey: true }));
  assert.ok(s.key({ code: 'KeyG', key: 'g', ctrlKey: true }));
  assert.ok(!s.key({ code: 'Backquote', key: '`', ctrlKey: true }), 'the old chord is no longer taken');
  assert.ok(s.key({ code: 'KeyB', key: 'b', ctrlKey: true, target: { tagName: 'DIV' } }));
  assert.ok(!s.key({ code: 'KeyB', key: 'b', ctrlKey: true, target: { tagName: 'TEXTAREA' } }));
  assert.ok(!s.key({ code: 'KeyB', key: 'b', ctrlKey: true, shiftKey: true, target: { tagName: 'DIV' } }));
});

test('with numberKeys the SDK reports bare Ctrl down/up and takes Ctrl+digit, nothing else new', () => {
  const s = sandbox(); s.message({ type: 'init', numberKeys: true });
  assert.ok(!s.key({ code: 'ControlLeft', key: 'Control', ctrlKey: true }), 'bare Ctrl still reaches the widget');
  assert.ok(s.key({ code: 'Digit3', key: '3', ctrlKey: true }), 'Ctrl+digit is taken');
  assert.ok(!s.key({ code: 'Digit3', key: '3', ctrlKey: true, shiftKey: true }));
  assert.ok(!s.key({ code: 'Digit3', key: '3' }));
  assert.ok(!s.key({ code: 'KeyC', key: 'c', ctrlKey: true }), 'other Ctrl combos stay in the widget');
  s.blur(); // releasing focus counts as releasing Ctrl, so the badges cannot stick
  const sent = s.posted.filter((m) => m.type === 'hatch-shortcut').map((m) => `${m.key}${m.up ? '-up' : ''}`);
  assert.deepEqual(sent, ['Control', '3', 'Control-up']);
});

test('without numberKeys (older host) Ctrl+digit and Ctrl stay in the widget', () => {
  const s = sandbox(); s.message({ type: 'init' });
  assert.ok(!s.key({ code: 'Digit3', key: '3', ctrlKey: true }));
  assert.ok(!s.key({ code: 'ControlLeft', key: 'Control', ctrlKey: true }));
  assert.equal(s.posted.filter((m) => m.type === 'hatch-shortcut').length, 0);
});

test('Ctrl+0 is taken like Ctrl+1..9, and while the host answers armed (folder prompt) bare digits and Escape are forwarded too', () => {
  const s = sandbox(); s.message({ type: 'init', numberKeys: true });
  assert.ok(s.key({ code: 'Digit0', key: '0', ctrlKey: true }), 'Ctrl+0 is taken');
  assert.ok(!s.key({ code: 'Digit1', key: '1' }), 'a bare digit stays in the widget while nothing waits');
  s.message({ type: 'hatch-leader', armed: true });
  assert.ok(s.key({ code: 'Digit1', key: '1' }), 'a bare digit is forwarded while the host waits for one');
  assert.ok(s.key({ code: 'Digit0', key: '0', ctrlKey: true }));
  assert.ok(s.key({ code: 'Escape', key: 'Escape' }));
});
