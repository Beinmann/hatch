// iframe panel: for a live dev server. The URL is loaded by the BROWSER, so `localhost` means the user's own machine.
import { el } from '../util.js';
import { parseFrameZoom, applyFrameZoom, zoomControl } from '../frame-zoom.js';

export default {
  create(panel, ctx) {
    const frame = el('iframe', { title: panel.title, referrerpolicy: 'no-referrer' });
    const banner = el('div', { class: 'banner', hidden: true });
    let id = panel.id;
    const zc = zoomControl((z) => ctx.patch(id, { props: { zoom: z } }).catch((e) => ctx.toast(e.message, 'bad')));
    const zbar = el('div', { class: 'zoombar' }, zc.el);
    const root = el('div', { style: 'display:flex;flex-direction:column;height:100%;position:relative' }, banner, zbar, el('div', { style: 'flex:1;min-height:0' }, frame));
    const show = (p) => {
      const url = p.props.url; id = p.id;
      const z = parseFrameZoom(p.props.zoom); applyFrameZoom(frame, z); zc.set(z);
      let u = null; try { u = new URL(url, location.href); } catch { /* shown as is */ }
      const local = u && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !['localhost', '127.0.0.1'].includes(location.hostname);
      banner.hidden = !local;
      if (local) {
        banner.replaceChildren(`"${u.hostname}" points at your own machine, not at this box. `,
          u.port ? el('button', { type: 'button', title: 'Hatch forwards to the box\'s own port', onclick: () => ctx.patch(p.id, { props: { url: `/proxy/${u.port}${u.pathname}${u.search}` } }) }, 'Use the Hatch proxy') : null,
          el('button', { type: 'button', onclick: () => { u.hostname = location.hostname; ctx.patch(p.id, { props: { url: u.href } }); } }, `Use ${location.hostname}`));
      }
      // Only http(s) and /proxy/ are shown (a javascript: or data: URL would run in Hatch's page). A page on Hatch's own origin gets no
      // allow-same-origin, so it cannot reach the API even if it is a proxied app; foreign sites keep their own origin (cookies, storage).
      const ok = u && /^https?:$/.test(u.protocol);
      frame.setAttribute('sandbox', `allow-scripts allow-forms allow-popups allow-modals allow-downloads${ok && u.origin !== location.origin ? ' allow-same-origin' : ''}`);
      if (!ok) { banner.hidden = false; banner.replaceChildren(`This window's URL is not http(s) and is not shown: ${String(url).slice(0, 80)}`); frame.removeAttribute('src'); return; }
      if (frame.getAttribute('src') !== url) frame.src = url; // a zoom change must not reload the page
    };
    show(panel);
    return { el: root, update: show, destroy() { frame.src = 'about:blank'; } };
  },
};
