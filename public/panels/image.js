// An image is a usable terminal artifact: fit, inspect at actual size, zoom without clipping, and reuse its path.
import { el } from '../util.js';
import { copyText } from '../terminal.js';

const IMG_RE = /\.(png|jpe?g|gif|webp|svg)$/i;
const urlFor = (src) => (src.startsWith('/') ? `/api/file?path=${encodeURIComponent(src)}` : `/files/uploads/${encodeURIComponent(src)}`);

export default {
  create(panel, ctx) {
    // `cur` is the image being shown: the panel's own src, or a neighbour picked with next/prev (view state only, the window file is untouched)
    let cur = panel.props.src; let siblings = null; let sibFor = '';
    const sourcePath = () => cur.startsWith('/') || !ctx.uploadsDir?.() ? cur : `${ctx.uploadsDir()}/${cur}`;
    const img = el('img', { alt: panel.title, draggable: 'false', title: 'Double-click: fit / actual size · wheel or +/−: zoom · drag or arrows: pan · 0: fit · 1: actual size · [ / ]: previous / next image in the folder' });
    const name = el('span', { class: 'image-name' });
    const dimensions = el('span', { class: 'image-dimensions muted' });
    const zoom = el('button', { type: 'button', title: 'Toggle fit / actual size', disabled: true, onclick: () => setZoom(mode === 'fit' ? 1 : 'fit') }, 'Fit');
    const canvas = el('div', { class: 'image-canvas' }, img);
    const stage = el('div', { class: 'stage image-viewport' }, canvas);
    const error = el('div', { class: 'image-error muted', hidden: true, role: 'status' });
    let scale = 1; let mode = 'fit';
    const action = (label, fn) => el('button', { type: 'button', onclick: () => { menu.open = false; fn(); } }, label);
    const menu = el('details', { class: 'image-actions' }, el('summary', { title: 'Image actions' }, 'Actions'), el('div', { class: 'image-menu' },
      action('Copy path', async () => ctx.toast(await copyText(sourcePath()) ? 'Path copied' : 'Copy failed', 'info')),
      action('Fit to window', () => setZoom('fit')),
      action('Actual size', () => setZoom(1))));
    const prev = el('button', { type: 'button', title: 'Previous image in this folder ([)', disabled: true, onclick: () => step(-1) }, '‹');
    const next = el('button', { type: 'button', title: 'Next image in this folder (])', disabled: true, onclick: () => step(1) }, '›');
    const root = el('div', { class: 'imgview', tabindex: '-1' }, stage, error,
      el('div', { class: 'cap image-cap' }, prev, next, name, dimensions, zoom,
        el('button', { type: 'button', title: 'Paste this image path into the terminal', onclick: () => { ctx.typePath(sourcePath()); ctx.term.focus(); } }, 'Use path'), menu));

    // The images next to the current one, in the folder's listing order (names sorted case-insensitively here).
    async function loadSiblings() {
      const full = sourcePath(); const dir = full.slice(0, full.lastIndexOf('/')) || '/';
      if (siblings && sibFor === dir) return markNav();
      sibFor = dir;
      try {
        const d = await ctx.api('GET', `/api/fs/list?path=${encodeURIComponent(dir)}`);
        siblings = d.entries.filter((e) => e.type === 'file' && IMG_RE.test(e.name)).map((e) => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      } catch { siblings = null; }
      markNav();
    }
    function markNav() { const many = !!siblings && siblings.length > 1; prev.disabled = next.disabled = !many; }
    function step(dir) {
      if (!siblings || siblings.length < 2) return;
      const here = cur.split('/').pop(); const i = siblings.indexOf(here);
      const to = siblings[(i < 0 ? (dir > 0 ? 0 : siblings.length - 1) : (i + dir + siblings.length) % siblings.length)];
      cur = cur.includes('/') ? `${cur.slice(0, cur.lastIndexOf('/'))}/${to}` : to;
      showCurrent(true);
    }
    function pan(dx, dy) { stage.scrollLeft += dx; stage.scrollTop += dy; }
    function setZoom(value, pointer) {
      if (!img.naturalWidth || !stage.clientWidth) return;
      const oldWidth = img.naturalWidth * scale; const oldHeight = img.naturalHeight * scale;
      const x = pointer?.x ?? stage.clientWidth / 2; const y = pointer?.y ?? stage.clientHeight / 2;
      const oldLeft = Math.max(0, (canvas.clientWidth - oldWidth) / 2); const oldTop = Math.max(0, (canvas.clientHeight - oldHeight) / 2);
      const sourceX = (stage.scrollLeft + x - oldLeft) / scale; const sourceY = (stage.scrollTop + y - oldTop) / scale;
      mode = value === 'fit' ? 'fit' : 'zoom';
      scale = mode === 'fit' ? Math.min(1, stage.clientWidth / img.naturalWidth, stage.clientHeight / img.naturalHeight) : Math.max(0.05, Math.min(16, Number(value)));
      const width = img.naturalWidth * scale; const height = img.naturalHeight * scale;
      canvas.style.width = `${Math.max(stage.clientWidth, width)}px`; canvas.style.height = `${Math.max(stage.clientHeight, height)}px`;
      img.style.width = `${width}px`; img.style.height = `${height}px`;
      stage.scrollLeft = mode === 'fit' ? 0 : Math.max(0, (canvas.clientWidth - width) / 2 + sourceX * scale - x);
      stage.scrollTop = mode === 'fit' ? 0 : Math.max(0, (canvas.clientHeight - height) / 2 + sourceY * scale - y);
      zoom.textContent = `${Math.round(scale * 100)}%`; zoom.title = `${mode === 'fit' ? 'Fitted' : 'Zoomed'} · click for ${mode === 'fit' ? 'actual size' : 'fit'}`;
    }
    img.addEventListener('load', () => { loadSiblings(); zoom.disabled = false; error.hidden = true; dimensions.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; setZoom('fit'); });
    img.addEventListener('error', () => { zoom.disabled = true; dimensions.textContent = ''; error.hidden = false; error.textContent = `Could not display ${cur}. Check that the file exists and uses a supported image format.`; });
    // A single click never zooms (it is usually only meant to focus the window); double-click toggles fit / actual size.
    stage.addEventListener('dblclick', (e) => { const r = stage.getBoundingClientRect(); setZoom(mode === 'fit' ? 1 : 'fit', { x: e.clientX - r.left, y: e.clientY - r.top }); });
    // drag to pan a zoomed image
    let drag = null;
    stage.addEventListener('pointerdown', (e) => { if (e.button !== 0 || (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight)) return; drag = { x: e.clientX, y: e.clientY, l: stage.scrollLeft, t: stage.scrollTop }; stage.setPointerCapture(e.pointerId); stage.classList.add('panning'); });
    stage.addEventListener('pointermove', (e) => { if (drag) { stage.scrollLeft = drag.l - (e.clientX - drag.x); stage.scrollTop = drag.t - (e.clientY - drag.y); } });
    const endDrag = () => { drag = null; stage.classList.remove('panning'); };
    stage.addEventListener('pointerup', endDrag); stage.addEventListener('pointercancel', endDrag);
    stage.addEventListener('wheel', (e) => { e.preventDefault(); const r = stage.getBoundingClientRect(); setZoom(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), { x: e.clientX - r.left, y: e.clientY - r.top }); }, { passive: false });
    root.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('button,summary')) return;
      const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (arrows) { e.preventDefault(); const k = e.shiftKey ? 200 : 60; pan(arrows[0] * k, arrows[1] * k); return; }
      if (e.key === '[' || e.key === ']') { e.preventDefault(); step(e.key === ']' ? 1 : -1); return; }
      if (['+', '=', '-', '0', '1'].includes(e.key)) { e.preventDefault(); setZoom(e.key === '0' ? 'fit' : e.key === '1' ? 1 : scale * (e.key === '-' ? 1 / 1.15 : 1.15)); }
    });
    const observer = new ResizeObserver(() => setZoom(mode === 'fit' ? 'fit' : scale)); observer.observe(stage);
    const showCurrent = (changed) => {
      name.textContent = cur.split('/').pop(); name.title = sourcePath(); img.alt = name.textContent;
      if (changed || !img.getAttribute('src')) { zoom.disabled = true; dimensions.textContent = ''; error.hidden = true; canvas.style.width = canvas.style.height = ''; img.style.width = img.style.height = ''; img.src = urlFor(cur); }
    };
    const show = (p) => {
      const changed = p.props.src !== panel.props.src; panel = p;
      if (changed) cur = p.props.src;
      showCurrent(changed);
    };
    show(panel);
    return { el: root, update: show, focus() { root.focus({ preventScroll: true }); }, destroy() { observer.disconnect(); } };
  },
};
