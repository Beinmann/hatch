// Widget actions: `hatch widget action NAME ACTION [JSON]` asks the server, the server relays the action to one open browser
// tab, that tab hands it to the widget's iframe (public/sdk.js: hatch.onAction), and the widget's answer travels back the same
// way. Same shape as screenshots.js; the widget decides what the action means and what it can honestly report.
import crypto from 'node:crypto';

const fail = (status, message) => Object.assign(new Error(message), { status });

export function createActions({ emit, timeoutMs = 8000 } = {}) {
  const pending = new Map();
  return {
    /** Sends the action to one browser tab (`pick` chooses which). Resolves with the widget's reply { handled, result? }. */
    request({ panel, action, payload }, pick) {
      const id = `a${crypto.randomBytes(6).toString('hex')}`;
      let taken = false;
      const sent = emit('widget-action', { id, panel, action, ...(payload !== undefined && { payload }) }, (c) => { if (taken || !pick(c)) return false; taken = true; return true; });
      if (!sent) return Promise.reject(fail(409, 'no Hatch browser tab is open to deliver the action (full access, showing that window\'s workspace); open the Hatch page in a browser and try again'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(fail(504, `the widget did not answer within ${Math.round(timeoutMs / 1000)} s; is the window minimized or the tab in the background, and does the widget load /sdk.js and call hatch.onAction?`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
    },
    /** The tab's answer: { handled, result } or { error }. */
    answer(id, body) {
      const p = pending.get(id); if (!p) throw fail(404, `no action request ${id} (it timed out, or was already answered)`);
      pending.delete(id); clearTimeout(p.timer);
      if (typeof body.error === 'string' && body.error) return p.reject(fail(502, `the widget could not run it: ${body.error.slice(0, 300)}`));
      p.resolve({ handled: body.handled === true, ...(body.result !== undefined && { result: body.result }) });
    },
    pending: () => pending.size,
  };
}
