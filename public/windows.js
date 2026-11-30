import { isViewOnly } from './util.js';
import { pickRestore } from './restore.js';
import { touch, pickAfterClose } from './focus-history.js';
import { focusWindowContent, wantsRetry } from './focus-target.js';
import { planShowDesktop, rememberMinimized } from './show-desktop.js';
import { step, listStep } from './direction.js';
import { dockEmptied, dockIds, moveBefore, insertBefore, inRect, floatLanding, gapAt, orderPatches } from './dock-order.js';
import { groupWindows, freeFolderName, folderOf, FOLDER_RE, joinPatches, reorderPatches, renamePatches } from './folders.js';
import { folderToggle, ctrlFolderPress, ctrlPromptKey, hidePlan, showPlan, subNumbers, windowLabel, folderLeaderOpen, folderLeaderKey } from './folder-keys.js';
import { dropZone, parseRow, reconcileRow, migrateRow, combineRow, joinRow, releaseRow, renameRow, moveEntry, placeEntry, chipSlots, slotNumber, chipBadges } from './taskbar-order.js';
import { chipIcon, iconKey } from './chip-icons.js';
import { chipClickAction, numberKeyAction, createChipPress, windowFocused } from './chip-click.js';
import { fitFloat, clampMove, clampResize } from './fit.js';
// Window manager, plain DOM. A panel is either `float` (draggable and resizable over the terminal) or `dock`
// (stacked in the right column). Geometry changes are written back to the panel file (debounced), so the layout
// survives reloads. New and restored widgets take focus; the terminal has an explicit focus shortcut.
const SAVE_MS = 300;
const MIN_W = 180; const MIN_H = 90;

export function createWindows({ floats, dock, split, chips, el, patch, close, kinds, ctx, onDockChange, dockOpen = () => true, openDock = () => {} }) {
  const wins = new Map(); // id -> { panel, node, body, view, tb }
  let current = 'main'; // the workspace being shown
  const wsOf = (p) => p.ws || 'main';
  const shown = (w) => !w.panel.minimized && (w.panel.sticky || wsOf(w.panel) === current);
  let z = 10; // unbounded is fine: #floats isolates its stacking context, so this can never reach #palette
  let focusHistory = []; // window ids, most recently focused first (per page load)
  const minOrder = new Map(); let minSeq = 0; // id -> when it was minimized, for restoreNext
  const timers = new Map();
  const visibilitySaves = new Map(); const visibilityPending = new Map();

  // Debounced per window; fields of calls inside the delay are merged (a keyboard move then resize must save both).
  const pendingFields = new Map();
  const save = (id, fields) => {
    clearTimeout(timers.get(id));
    pendingFields.set(id, { ...pendingFields.get(id), ...fields });
    timers.set(id, setTimeout(() => { const f = pendingFields.get(id); pendingFields.delete(id); patch(id, f).catch(() => {}); }, SAVE_MS));
  };

  function focus(w, keyboard = true) {
    if (!shown(w)) return;
    for (const o of wins.values()) o.node.classList.toggle('focus', o === w);
    focusHistory = touch(focusHistory, w.panel.id);
    if (w.panel.placement === 'float') w.node.style.zIndex = String(++z);
    if (keyboard && !focusWindowContent(w, document)) {
      // Layout or visibility may not be settled yet (a window just restored, the dock just opened): try once more next frame.
      requestAnimationFrame(() => {
        if (wantsRetry({ stillFocused: w.node.classList.contains('focus') && wins.get(w.panel.id) === w && shown(w), active: document.activeElement, body: document.body, node: w.node })) focusWindowContent(w, document);
      });
    }
    if (typeof paintChips === 'function') paintChips();
  }

  // Fit at render time from the stored geometry (which stays the user's intent), so a closed dock gives the old place back.
  function layoutFloat(w) {
    const p = w.panel; const n = w.node;
    const g = fitFloat({ x: p.x ?? 40, y: p.y ?? 40, w: p.w || 420, h: p.h || 300 }, { width: floats.clientWidth || 800, height: floats.clientHeight || 600 }, { minW: MIN_W, minH: MIN_H });
    n.style.width = `${g.w}px`; n.style.height = `${g.h}px`; n.style.left = `${g.x}px`; n.style.top = `${g.y}px`;
  }
  // Every path that shows or places a floating window ends here: area is the floats layer (the dock is a separate column).
  const refit = () => { for (const w of wins.values()) if (w.panel.placement !== 'dock' && !w.panel.maximized && !w.node.classList.contains('dragging') && !w.node.classList.contains('resizing')) layoutFloat(w); };
  // The floating area changes size when the dock opens, closes or is dragged, and when the window is resized.
  new ResizeObserver(refit).observe(floats);
  const area = () => ({ width: floats.clientWidth || 800, height: floats.clientHeight || 600 });
  function layoutDock(w) { w.node.style.cssText = `height:${Math.max(MIN_H, w.panel.h || 260)}px`; paintDockOrder(); }
  // Dock order is CSS `order` (even numbers; the drop indicator uses the odd ones), so reordering never moves a node and iframes do not reload.
  function paintDockOrder() { dockIds([...wins.values()].map((w) => w.panel)).forEach((id, i) => { const w = wins.get(id); if (w) w.node.style.order = String(i * 2); }); }

  function mount(w) {
    const p = w.panel;
    w.node.className = `win ${p.placement === 'dock' ? 'docked' : 'float'}${p.maximized ? ' max' : ''}`;
    (p.placement === 'dock' ? dock : floats).append(w.node);
    if (p.placement === 'dock') layoutDock(w); else layoutFloat(w);
    w.node.hidden = !shown(w); applyOpacity(w);
  }

  // Small popover under a title-bar button with a file path and a Copy action; one at a time, closed by Escape or an outside click.
  let pathPop = null;
  function closePathPop() { pathPop?.remove(); pathPop = null; }
  function showPath(anchor, text) {
    const again = pathPop && pathPop.anchor === anchor; closePathPop(); if (again || !text) return;
    const copy = el('button', { type: 'button', onclick: async () => { const { copyText } = await import('./terminal.js'); ctx.toast((await copyText(text)) ? 'Path copied' : 'Copy failed: the browser denied clipboard access', 'info', 2500); } }, 'Copy');
    const pop = el('div', { class: 'pathpop', role: 'dialog', 'aria-label': 'File path' }, el('code', {}, text), copy);
    pop.anchor = anchor; document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${Math.round(r.bottom + 4)}px`; pop.style.right = `${Math.max(8, Math.round(innerWidth - r.right))}px`;
    pathPop = pop;
    const off = (e) => { if (e.type === 'keydown' ? e.key === 'Escape' : !pop.contains(e.target) && e.target !== anchor) { closePathPop(); removeEventListener('pointerdown', off, true); removeEventListener('keydown', off, true); } };
    addEventListener('pointerdown', off, true); addEventListener('keydown', off, true);
  }

  function build(panel) {
    const kind = kinds[panel.type];
    const w = { panel, node: el('div', { class: 'win', tabindex: '-1', role: 'region', 'aria-label': panel.title, 'data-id': panel.id }), view: null };
    const title = el('span', { class: 't' }, panel.title);
    w.title = title;
    const mkBtn = (label, tip, fn) => el('button', { type: 'button', title: tip, 'aria-label': tip, onclick: (e) => { e.stopPropagation(); fn(); } }, label);
    w.tb = el('div', { class: 'tb', 'data-type': iconKey(panel) }, chipIcon(iconKey(panel)), title,
      mkBtn(panel.placement === 'dock' ? '⇱' : '⇲', 'Move between dock and floating', () => {
        const to = w.panel.placement === 'dock' ? 'float' : 'dock';
        patch(w.panel.id, { placement: to }).catch(() => {});
      }),
      mkBtn('–', 'Minimize', () => setMinimized(w.panel.id, true).catch((e) => ctx.toast(e.message, 'bad'))),
      mkBtn('×', 'Close', () => requestClose(w.panel.id).catch((e) => ctx.toast(e.message, 'bad'))));
    w.body = el('div', { class: 'body' });
    w.rz = el('div', { class: 'rz', title: 'Resize' });
    // thin edge zones: the right edge resizes the width, the bottom edge the height (the corner grip does both)
    w.rzr = el('div', { class: 'rz-edge rz-r' }); w.rzb = el('div', { class: 'rz-edge rz-b' });
    w.node.append(w.tb, w.body, w.rzr, w.rzb, w.rz);
    w.view = kind.create(panel, ctx);
    w.body.append(w.view.el);
    // generic title-bar action: a view that shows a file offers onPath(cb); the button appears while it has a path
    if (w.view.onPath) {
      const btn = mkBtn('⎘', 'Show the file path', () => showPath(btn, w.pathText));
      btn.hidden = true; btn.classList.add('pathbtn'); w.tb.insertBefore(btn, w.title.nextSibling);
      w.view.onPath((p) => { w.pathText = p; btn.hidden = !p; if (!p) closePathPop(); });
    }
    // double-click the title bar: maximize over the terminal and back (in the page only, geometry is not saved)
    w.tb.addEventListener('dblclick', (e) => { if (!isViewOnly() && !e.target.closest('button') && w.panel.placement === 'float') patch(w.panel.id, { maximized: !w.panel.maximized }).catch((e) => ctx.toast(e.message, 'bad')); });
    drag(w); dockDrag(w); resize(w);
    // remember whether the window was already focused, so a panel can tell a focusing click from a later one (image zoom)
    w.node.addEventListener('pointerdown', () => { w.node.dataset.hadFocus = w.node.classList.contains('focus') ? '1' : ''; focus(w, false); }, true);
    w.node.addEventListener('focusin', () => focus(w, false));
    wins.set(panel.id, w);
    mount(w);
    if (panel.autoFocus !== false) focus(w);
    return w;
  }

  // Drag previews. dockGap: where in the dock a pointer at `y` would insert (skipping `skip`), plus a translucent outline of
  // that slot. floatGhost: translucent outline of the rect a released docked window would take as a floating one.
  function dockGap(y, skip, height) {
    const others = dockIds([...wins.values()].map((o) => o.panel)).filter((id) => id !== skip).map((id) => wins.get(id)).filter((o) => o && !o.node.hidden);
    const rects = others.map((o) => o.node.getBoundingClientRect());
    const gap = gapAt(rects.map((q) => q.top + q.height / 2), y);
    const at = rects.length === 0 ? dock.getBoundingClientRect().top + 10 : gap < rects.length ? rects[gap].top - 4 : rects[rects.length - 1].bottom + 4;
    return { before: gap < others.length ? others[gap].panel.id : null, at, height };
  }
  function showSlot(ind, g) {
    const r = dock.getBoundingClientRect();
    ind.style.top = `${g.at - r.top + dock.scrollTop - (g.height ? 4 : 0)}px`; ind.style.height = g.height ? `${g.height}px` : '';
    ind.classList.toggle('slot', !!g.height);
  }
  const overDock = (m) => !dock.hidden && inRect(dock.getBoundingClientRect(), m.clientX, m.clientY);

  function drag(w) {
    w.tb.addEventListener('pointerdown', (e) => {
      if (isViewOnly() || w.panel.placement !== 'float' || e.target.closest('button')) return;
      e.preventDefault();
      w.tb.setPointerCapture(e.pointerId);
      const sx = e.clientX; const sy = e.clientY; const ox = w.node.offsetLeft; const oy = w.node.offsetTop;
      let moved = false; let ind = null; let target = null; // target: dock slot the window would take if released now
      w.node.classList.add('dragging');
      const move = (m) => {
        moved = true;
        const { x, y } = clampMove({ x: ox + m.clientX - sx, y: oy + m.clientY - sy }, { w: w.node.offsetWidth, h: w.node.offsetHeight }, area());
        w.node.style.left = `${x}px`; w.node.style.top = `${y}px`;
        if (overDock(m)) {
          if (!ind) { ind = el('div', { class: 'dock-drop' }); dock.append(ind); dock.classList.add('reordering'); }
          target = dockGap(m.clientY, w.panel.id, Math.min(Math.max(MIN_H, w.panel.h || 260), 160)); showSlot(ind, target);
        } else if (ind) { ind.remove(); ind = null; target = null; dock.classList.remove('reordering'); }
      };
      const done = () => {
        w.tb.removeEventListener('pointermove', move); w.tb.removeEventListener('pointerup', up); w.tb.removeEventListener('pointercancel', cancel);
        document.removeEventListener('keydown', key, true);
        w.node.classList.remove('dragging');
        if (ind) { ind.remove(); dock.classList.remove('reordering'); }
      };
      const up = () => {
        done();
        if (target) { // dropped on the dock: dock it at the previewed slot
          const ids = insertBefore(dockIds([...wins.values()].map((o) => o.panel)), w.panel.id, target.before);
          const patches = orderPatches(ids, [...wins.values()].map((o) => o.panel));
          for (const u of patches) { const o = wins.get(u.id); o.panel = { ...o.panel, dockOrder: u.dockOrder }; }
          for (const u of patches) patch(u.id, u.id === w.panel.id ? { placement: 'dock', dockOrder: u.dockOrder } : { dockOrder: u.dockOrder }).catch((err) => ctx.toast(err.message, 'bad'));
          if (!patches.some((u) => u.id === w.panel.id)) patch(w.panel.id, { placement: 'dock' }).catch((err) => ctx.toast(err.message, 'bad'));
          return;
        }
        // a plain click (or double-click) must not save: a maximized window reports offset 0,0, which would overwrite its real spot
        if (!moved || w.panel.maximized) return;
        const { x, y } = clampMove({ x: w.node.offsetLeft, y: w.node.offsetTop }, { w: w.node.offsetWidth, h: w.node.offsetHeight }, area()); // also on release
        w.node.style.left = `${x}px`; w.node.style.top = `${y}px`;
        w.panel = { ...w.panel, x, y };
        save(w.panel.id, { x, y });
      };
      const cancel = () => { done(); layoutFloat(w); };
      const key = (k) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); cancel(); } };
      w.tb.addEventListener('pointermove', move); w.tb.addEventListener('pointerup', up); w.tb.addEventListener('pointercancel', cancel);
      document.addEventListener('keydown', key, true);
    });
  }

  // Drag a docked window by its title bar to reorder the dock. A small threshold keeps plain clicks and button presses
  // from starting a drag; Escape cancels. The order is applied at once and saved as dockOrder on the panels that changed.
  function dockDrag(w) {
    w.tb.addEventListener('pointerdown', (e) => {
      if (isViewOnly() || w.panel.placement !== 'dock' || e.button !== 0 || e.target.closest('button')) return;
      const sx = e.clientX; const sy = e.clientY; let on = false; let g = null; let ind = null; let ghost = null; let land = null;
      const tbr = w.tb.getBoundingClientRect(); const grab = { x: Math.min(sx - tbr.left, 120), y: sy - tbr.top };
      const start = () => {
        on = true; w.node.classList.add('dock-dragging'); dock.classList.add('reordering');
        ind = el('div', { class: 'dock-drop' }); dock.append(ind);
      };
      const move = (m) => {
        if (!on) { if (Math.hypot(m.clientX - sx, m.clientY - sy) < 5) return; start(); }
        if (overDock(m)) {
          land = null; ghost?.remove(); ghost = null; ind.hidden = false;
          const r = dock.getBoundingClientRect();
          if (m.clientY < r.top + 30) dock.scrollTop -= 12; else if (m.clientY > r.bottom - 30) dock.scrollTop += 12; // edge auto-scroll
          g = dockGap(m.clientY, w.panel.id, 0); showSlot(ind, g);
        } else { // outside the dock: preview the floating rect it would become
          g = null; ind.hidden = true;
          land = floatLanding({ x: m.clientX, y: m.clientY }, grab, { w: w.panel.w || 420, h: Math.max(MIN_H, w.panel.h || 300) }, floats.getBoundingClientRect(), area());
          if (!ghost) { ghost = el('div', { class: 'float-drop' }); floats.append(ghost); }
          ghost.style.cssText = `left:${land.x}px;top:${land.y}px;width:${land.w}px;height:${land.h}px`;
        }
      };
      const finish = (apply) => {
        w.tb.removeEventListener('pointermove', move); w.tb.removeEventListener('pointerup', up); w.tb.removeEventListener('pointercancel', cancel);
        document.removeEventListener('keydown', key, true);
        if (!on) return;
        w.node.classList.remove('dock-dragging'); dock.classList.remove('reordering'); ind.remove(); ghost?.remove();
        if (!apply) return;
        if (land) { // released outside the dock: float at the previewed rect
          w.panel = { ...w.panel, ...land };
          patch(w.panel.id, { placement: 'float', ...land }).catch((err) => ctx.toast(err.message, 'bad'));
          return;
        }
        if (!g) return;
        const all = dockIds([...wins.values()].map((o) => o.panel));
        const ids = moveBefore(all, w.panel.id, g.before);
        const patches = orderPatches(ids, [...wins.values()].map((o) => o.panel));
        for (const u of patches) { const o = wins.get(u.id); o.panel = { ...o.panel, dockOrder: u.dockOrder }; }
        paintDockOrder();
        for (const u of patches) patch(u.id, { dockOrder: u.dockOrder }).catch((err) => ctx.toast(err.message, 'bad'));
      };
      const up = () => finish(true);
      const cancel = () => finish(false);
      const key = (k) => { if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); finish(false); } };
      try { w.tb.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      w.tb.addEventListener('pointermove', move); w.tb.addEventListener('pointerup', up); w.tb.addEventListener('pointercancel', cancel);
      document.addEventListener('keydown', key, true);
    });
  }

  // Resize by a handle: the corner grip (both axes) or an edge zone (one axis). Docked windows only ever change height.
  function resize(w) {
    const bind = (handle, axes) => handle.addEventListener('pointerdown', (e) => {
      if (isViewOnly()) return;
      e.preventDefault(); e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      const sx = e.clientX; const sy = e.clientY; const ow = w.node.offsetWidth; const oh = w.node.offsetHeight;
      const docked = w.panel.placement === 'dock';
      w.node.classList.add('resizing');
      const move = (m) => {
        const want = { w: axes.w ? ow + m.clientX - sx : ow, h: axes.h ? oh + m.clientY - sy : oh };
        if (docked) { if (axes.h) w.node.style.height = `${Math.max(MIN_H, want.h)}px`; return; }
        const g = clampResize({ x: w.node.offsetLeft, y: w.node.offsetTop }, want, area(), { minW: MIN_W, minH: MIN_H });
        if (axes.w) w.node.style.width = `${g.w}px`;
        if (axes.h) w.node.style.height = `${g.h}px`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
        w.node.classList.remove('resizing');
        const f = { h: w.node.offsetHeight, ...(!docked && { w: w.node.offsetWidth }) };
        w.panel = { ...w.panel, ...f };
        save(w.panel.id, { ...f, remember: true });
      };
      handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    });
    bind(w.rz, { w: true, h: true }); bind(w.rzr, { w: true, h: false }); bind(w.rzb, { w: false, h: true });
  }

  // On screen right now: shown, and (when docked) the dock column is open. Minimized, folded-dock and other-workspace
  // windows are not; other-workspace windows get no chip at all.
  const onScreen = (w) => shown(w) && (w.panel.placement !== 'dock' || dockOpen());
  // Taskbar chips. A window in a folder has no chip of its own: its folder shows as one chip (name and count) whose
  // popover lists the members. Chips can be dragged onto each other (HTML5 drag and drop): onto a folder to join it,
  // onto a loose window to make a new folder of the two.
  // The taskbar is one row of slots per workspace (a loose window, a folder or an open spot; see taskbar-order.js), kept in
  // localStorage like the other per-browser layout bits. Window numbers are the slot positions. The row is reconciled with the
  // live windows on every paint; the user's actions (combine, join, take out, drag) decide positions first via setRow.
  const rowKey = () => `hatch.taskbar.row.${current}`;
  const rows = new Map();
  const setRow = (row) => {
    rows.set(current, row);
    try { localStorage.setItem(rowKey(), JSON.stringify(row)); } catch { /* storage may be blocked: the row lasts until reload */ }
  };
  const currentRow = () => rows.get(current) || [];
  // Before the row existed the taskbar saved a loose order (ids) and a folder order (names) per workspace; read once for the migration.
  const readOld = (k) => { try { const v = JSON.parse(localStorage.getItem(`${k}.${current}`)); return Array.isArray(v) ? v : []; } catch { return []; } };
  const dropOld = () => { try { localStorage.removeItem(`hatch.taskbar.${current}`); localStorage.removeItem(`hatch.taskbar.folders.${current}`); } catch { /* ignore */ } };
  const groupsNow = () => groupWindows([...wins.values()].map((x) => x.panel), current);
  const winEntry = (id) => ({ w: id });
  function moveChip(entry, before) { setRow(moveEntry(currentRow(), entry, before)); paintChips(); }
  // The row entry a chip element stands for: a loose window or a folder.
  const entryOfChip = (n) => (n.dataset.folder ? { f: n.dataset.folder } : n.dataset.id ? winEntry(n.dataset.id) : null);
  let dragFolder = null; // the folder chip being dragged
  let dragId = null; // the window being dragged (dataTransfer content is unreadable during dragover)
  const clearMarks = () => chips.querySelectorAll('.ins-before,.ins-after,.drop').forEach((n) => n.classList.remove('ins-before', 'ins-after', 'drop'));
  const looseDrag = () => dragId && wins.has(dragId) && !folderOf(wins.get(dragId).panel);
  // Joining puts the windows at the end of the folder's member order; leaving clears it (the server drops folderOrder without a folder).
  // Slots are decided first (the patches arrive later): a new folder takes the lowest slot of the windows combined, joining frees the
  // window's slot, taking out puts it into the first open spot, and a folder whose last member leaves frees its own slot.
  const setFolder = (ids, folder, { from = null, isNew = false } = {}) => {
    const all = [...wins.values()].map((x) => x.panel);
    if (folder === null) { const f = from && groupsNow().folders.find((x) => x.name === from); setRow(releaseRow(currentRow(), ids, f && f.ids.every((i) => ids.includes(i)) ? from : null)); }
    else setRow(isNew ? combineRow(currentRow(), folder, ids) : joinRow(currentRow(), ids));
    const patches = folder === null ? ids.map((id) => ({ id, folder: null })) : joinPatches(all, current, folder, ids);
    return Promise.all(patches.map(({ id, ...f }) => patch(id, f))).catch((e) => ctx.toast(e.message, 'bad'));
  };
  // Ask for a folder name; null = cancelled or unusable (a toast says why).
  function askFolderName(title, fallback, own) {
    const to = (window.prompt(title, fallback) || '').trim();
    if (!to) return null;
    if (!FOLDER_RE.test(to)) { ctx.toast('A folder name is letters, digits, - and _', 'bad'); return null; }
    if (groupsNow().folders.some((x) => x.name.toLowerCase() === to.toLowerCase() && x.name !== own)) { ctx.toast(`Folder ${to} already exists`, 'bad'); return null; }
    return to;
  }
  function renameFolder(f) {
    if (isViewOnly()) return;
    const to = askFolderName('Rename folder', f.name, f.name);
    if (!to || to === f.name) return;
    const all = () => [...wins.values()].map((x) => x.panel);
    setRow(renameRow(currentRow(), f.name, to));
    if (openFolder === f.name) openFolder = to;
    Promise.all(renamePatches(all(), current, f.name, to).map(({ id, ...x }) => patch(id, x))).catch((e) => ctx.toast(e.message, 'bad'));
  }
  const dropOnChip = (btn, folderName) => {
    if (isViewOnly()) return;
    // A dragged folder chip only reorders (edges); a dragged window reorders at the edges of a loose chip and joins/combines in the middle.
    const zoneOf = (e) => (dragFolder ? (dropZone(btn.getBoundingClientRect(), e.clientX) === 'before' ? 'before' : 'after') : folderName || !looseDrag() ? 'mid' : dropZone(btn.getBoundingClientRect(), e.clientX));
    btn.addEventListener('dragover', (e) => {
      if (dragFolder ? folderName === dragFolder : !e.dataTransfer?.types.includes('text/x-hatch-window')) return;
      e.preventDefault(); clearMarks(); const z = zoneOf(e);
      btn.classList.add(z === 'mid' ? 'drop' : `ins-${z}`);
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('drop', 'ins-before', 'ins-after'));
    btn.addEventListener('drop', (e) => {
      const z = zoneOf(e); clearMarks();
      const reorder = (entry) => { // drop before or after this chip, in the one row
        const here = [...btn.parentElement.querySelectorAll('.chip')].map(entryOfChip);
        const at = here.findIndex((x) => x && (x.f ? x.f === folderName : x.w === btn.dataset.id));
        moveChip(entry, z === 'before' ? here[at] : (here[at + 1] || null));
      };
      if (dragFolder) { if (folderName === dragFolder) return; e.preventDefault(); reorder({ f: dragFolder }); return; }
      const id = e.dataTransfer?.getData('text/x-hatch-window'); if (!id || !wins.has(id)) return;
      e.preventDefault();
      if (z !== 'mid') { reorder(winEntry(id)); return; }
      const all = [...wins.values()].map((x) => x.panel);
      if (folderName) { if (folderOf(wins.get(id).panel) !== folderName) setFolder([id], folderName); return; }
      const other = btn.dataset.id; if (!other || other === id) return;
      const name = askFolderName('Name the new folder', freeFolderName(all, current)); if (name) setFolder([other, id], name, { isNew: true });
    });
  };
  const draggable = (btn, id) => { if (isViewOnly()) return; btn.draggable = true; btn.addEventListener('dragend', () => { dragId = null; clearMarks(); }); btn.addEventListener('dragstart', (e) => { dragId = id; e.dataTransfer.setData('text/x-hatch-window', id); e.dataTransfer.effectAllowed = 'move'; }); };
  const chipPress = createChipPress();
  // Capture before focus moves (pointerdown precedes it); end the press after the click has run, then catch up on repaints.
  chips.addEventListener('pointerdown', (e) => {
    const b = e.target.closest?.('.chip[data-id]'); const w = b && wins.get(b.dataset.id);
    if (w) chipPress.down(w.panel.id, windowFocused(w.node, document.activeElement));
  }, true);
  const endPress = () => setTimeout(() => { if (chipPress.up()) paintChips(); }, 0);
  for (const ev of ['pointerup', 'pointercancel', 'dragstart']) chips.addEventListener(ev, endPress);
  function chipFor(w) {
    const hidden = !onScreen(w);
    const btn = el('button', { type: 'button', class: `chip${w.panel.minimized ? ' min' : ''}${hidden ? ' off' : ''}${w.node.classList.contains('focus') ? ' ok' : ''}${w.panel.id === dockSel ? ' sel' : ''}`, 'data-id': w.panel.id, 'data-type': iconKey(w.panel), title: w.panel.title, disabled: isViewOnly() && w.panel.minimized,
      onclick: () => {
        const act = chipClickAction({ minimized: !!w.panel.minimized, onScreen: !hidden, focused: chipPress.focusedAt(w.panel.id, windowFocused(w.node, document.activeElement)) });
        if (act === 'restore') { setMinimized(w.panel.id, false).catch((e) => ctx.toast(e.message, 'bad')); return; }
        if (act === 'minimize') { setMinimized(w.panel.id, true).catch((e) => ctx.toast(e.message, 'bad')); return; }
        if (w.panel.placement === 'dock' && !dockOpen()) { openDock(); paintDock(); } // the dock must be on screen before focusing into it
        focus(w); w.node.classList.add('flash'); setTimeout(() => w.node.classList.remove('flash'), 600);
      } }, chipIcon(iconKey(w.panel)), el('span', { class: 'nm' }, w.panel.title));
    if (w.panel.minimized) btn.setAttribute('aria-label', `${w.panel.title} (minimized)`);
    draggable(btn, w.panel.id); dropOnChip(btn, null);
    return btn;
  }
  let openFolder = null; let pop = null;
  let popWait = null; // leader + N opened the popover: member ids while it waits for a digit
  let ctrlPrompt = null; // Ctrl+N opened the popover: { n, timer }; digits (with or without Ctrl) pick a member, 0 hides all
  const closePop = () => { openFolder = null; popWait = null; if (ctrlPrompt) { clearTimeout(ctrlPrompt.timer); ctrlPrompt = null; } pop?.remove(); pop = null; };
  const toastBad = (e) => ctx.toast(e.message, 'bad');
  const folderMembers = (f) => f.ids.map((id) => wins.get(id)).filter(Boolean).map((w) => ({ id: w.panel.id, minimized: !!w.panel.minimized }));
  const raise = (w) => { if (w.panel.placement === 'dock' && !dockOpen()) { openDock(); paintDock(); } focus(w); };
  // Show all: restore every hidden member and leave the last-focused one on top. Hide all: minimize the visible ones.
  async function showFolder(f) {
    if (isViewOnly()) return;
    const plan = showPlan(folderMembers(f), focusHistory);
    try { for (const id of plan.restore) await setMinimized(id, false); } catch (e) { return toastBad(e); }
    const top = wins.get(plan.top); if (top && !top.panel.minimized) raise(top);
  }
  const hideFolder = (f) => { if (!isViewOnly()) for (const id of hidePlan(folderMembers(f))) setMinimized(id, true).catch(toastBad); };
  const folderByName = (name) => groupsNow().folders.find((x) => x.name === name);
  function folderChip(f) {
    const members = f.ids.map((id) => wins.get(id)).filter(Boolean);
    const btn = el('button', { type: 'button', class: `chip folder${members.some((w) => w.node.classList.contains('focus')) ? ' ok' : ''}${openFolder === f.name ? ' sel' : ''}${members.every((w) => w.panel.minimized) ? ' min' : ''}`, 'data-folder': f.name, title: `Folder ${f.name} (${members.length}): click to list its windows, Shift+click shows all, Ctrl+click hides all, double-click renames, drag to reorder`,
      onclick: (e) => {
        if (e.shiftKey) { closePop(); paintChips(); showFolder(f); return; }
        if (e.ctrlKey) { closePop(); paintChips(); hideFolder(f); return; }
        if (openFolder === f.name) closePop(); else { openFolder = f.name; popWait = null; paintChips(); }
      },
      ondblclick: () => { closePop(); renameFolder(f); } }, chipIcon('folder'), el('span', { class: 'nm' }, `${f.name} (${members.length})`));
    if (!isViewOnly()) { btn.draggable = true; btn.addEventListener('dragstart', (e) => { dragFolder = f.name; e.dataTransfer.setData('text/x-hatch-folder', f.name); e.dataTransfer.effectAllowed = 'move'; }); btn.addEventListener('dragend', () => { dragFolder = null; clearMarks(); }); }
    dropOnChip(btn, f.name);
    return btn;
  }
  // The bubble above a folder chip: a header with the name and Rename, one row per member (click restores or raises it; the arrow takes it
  // out of the folder; rows drag to reorder, or onto another folder chip), then Show all / Hide all / Ungroup all. Each row carries its
  // fixed sub number (N.m, the first 9 members); a leader + N opens it and waits for that digit.
  function paintPop(groups, anchor) {
    pop?.remove(); pop = null;
    const f = groups.folders.find((x) => x.name === openFolder);
    if (!f || !anchor) { openFolder = null; popWait = null; return; }
    const ro = isViewOnly();
    const slotN = slotNumber(slots, f.ids[0]);
    const subs = new Map(subNumbers(f.ids).map((x) => [x.id, x.n]));
    const rows = f.ids.map((id) => wins.get(id)).filter(Boolean).map((w) => {
      const sub = subs.get(w.panel.id);
      const row = el('div', { class: `frow${w.panel.minimized ? ' min' : ''}`, 'data-id': w.panel.id },
        ...(sub ? [el('span', { class: 'fnum', 'aria-hidden': 'true' }, slotN ? `${slotN}.${sub}` : String(sub))] : []),
        el('button', { type: 'button', class: 'fgo', title: w.panel.minimized ? 'Restore' : 'Bring to front', disabled: ro && w.panel.minimized, onclick: () => {
          if (w.panel.minimized) setMinimized(w.panel.id, false).catch(toastBad);
          else raise(w);
          closePop(); paintChips();
        } }, w.panel.title + (w.panel.minimized ? ' (minimized)' : '')),
        ...(ro ? [] : [el('button', { type: 'button', class: 'fout', title: 'Take out of the folder (back to the main bar)', onclick: () => setFolder([w.panel.id], null, { from: f.name }) }, '↗')]));
      draggable(row, w.panel.id);
      if (!ro) { // reorder among this folder's rows: the upper half of a row drops before it, the lower half after it
        const half = (e) => { const r = row.getBoundingClientRect(); return e.clientY < r.top + r.height / 2 ? 'before' : 'after'; };
        const mine = () => dragId && f.ids.includes(dragId) && dragId !== w.panel.id;
        row.addEventListener('dragover', (e) => { if (!mine()) return; e.preventDefault(); pop.querySelectorAll('.ins-before,.ins-after').forEach((n) => n.classList.remove('ins-before', 'ins-after')); row.classList.add(`ins-${half(e)}`); });
        row.addEventListener('dragleave', () => row.classList.remove('ins-before', 'ins-after'));
        row.addEventListener('drop', (e) => {
          if (!mine()) return; e.preventDefault(); row.classList.remove('ins-before', 'ins-after');
          const at = f.ids.indexOf(w.panel.id);
          const before = half(e) === 'before' ? w.panel.id : (f.ids[at + 1] || null);
          Promise.all(reorderPatches([...wins.values()].map((x) => x.panel), f.ids, dragId, before).map(({ id, ...x }) => patch(id, x))).catch(toastBad);
        });
      }
      return row;
    });
    const mem = folderMembers(f); const anyShown = mem.some((m) => !m.minimized); const anyHidden = mem.some((m) => m.minimized);
    const tools = ro ? [] : [el('div', { class: 'ftools' },
      el('button', { type: 'button', disabled: !anyHidden, title: 'Restore every member; the last-focused one ends up on top', onclick: () => { closePop(); paintChips(); showFolder(f); } }, 'Show all'),
      el('button', { type: 'button', disabled: !anyShown, title: 'Minimize every member', onclick: () => { closePop(); paintChips(); hideFolder(f); } }, 'Hide all'),
      el('button', { type: 'button', title: 'Members go back to the main bar; no window is closed', onclick: () => { closePop(); setFolder(f.ids, null, { from: f.name }); } }, 'Ungroup all'))];
    const head = el('div', { class: 'fhead' }, el('span', { class: 'fname' }, f.name), ...(ro ? [] : [el('button', { type: 'button', class: 'frename', title: 'Rename this folder (double-click its chip does the same)', onclick: () => { closePop(); paintChips(); renameFolder(f); } }, 'Rename')]));
    pop = el('div', { class: 'folderpop', role: 'dialog', 'aria-label': `Folder ${f.name}` }, head, ...rows, ...tools);
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - pop.offsetWidth - 4))}px`; pop.style.bottom = `${window.innerHeight - r.top + 4}px`;
  }
  document.addEventListener('pointerdown', (e) => { if (pop && !pop.contains(e.target) && !e.target.closest?.('.chip.folder')) { closePop(); paintChips(); } }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop) { closePop(); paintChips(); } });
  // Dropping in the empty part of the bar moves the chip to the end of the row; dropping on an open spot moves it there.
  if (!isViewOnly()) {
    const dragging = () => (dragFolder ? { f: dragFolder } : looseDrag() ? winEntry(dragId) : null);
    const gapOf = (e) => e.target.closest?.('.chipgap');
    const slotOfGap = (g) => [...chips.children].indexOf(g);
    chips.addEventListener('dragover', (e) => {
      if (e.target.closest('.chip') || !dragging() || (!dragFolder && !e.dataTransfer?.types.includes('text/x-hatch-window'))) return;
      e.preventDefault(); clearMarks();
      const g = gapOf(e); if (g) g.classList.add('drop'); else [...chips.querySelectorAll('.chip')].pop()?.classList.add('ins-after');
    });
    chips.addEventListener('dragleave', (e) => { if (!chips.contains(e.relatedTarget)) clearMarks(); });
    chips.addEventListener('drop', (e) => {
      if (e.target.closest('.chip')) return;
      const entry = dragging(); const g = gapOf(e); clearMarks();
      if (!entry) return;
      e.preventDefault();
      if (g) { setRow(placeEntry(currentRow(), entry, slotOfGap(g))); paintChips(); } else moveChip(entry, null);
    });
  }
  let slots = []; // chip positions as last painted (see chipSlots); window numbers index into it
  let numbersOn = false;
  let alwaysNumbers = true; // Settings: number on every shown window's title bar, dimmed (emphasised while numbersOn)
  // Title-bar numbers of shown windows: always (dimmed) when alwaysNumbers, else only while Ctrl/leader numbers are on (emphasised).
  // A small badge on every chip (minimized ones too), slots 1-9: dim, bright while numbersOn.
  function paintNumbers() {
    chips.querySelectorAll('.cnum').forEach((n) => n.remove());
    for (const w of wins.values()) delete w.tb.dataset.n;
    document.body.classList.toggle('numbers', numbersOn);
    // The chip badge is always there (dim); Ctrl/leader held only emphasises it (body.numbers), so a chip never shows two.
    for (const { slot, n } of chipBadges(slots)) {
      const s = slots[slot];
      const btn = s.kind === 'win' ? chips.querySelector(`.chip[data-id="${CSS.escape(s.id)}"]`) : chips.querySelector(`.chip.folder[data-folder="${CSS.escape(s.name)}"]`);
      btn?.append(el('span', { class: 'cnum', 'aria-hidden': 'true' }, String(n)));
    }
    if (!numbersOn && !alwaysNumbers) return;
    for (const w of wins.values()) { const n = windowLabel(slots, w.panel.id, shown(w)); if (n) w.tb.dataset.n = n; }
  }
  const hiddenCount = chips.parentElement?.querySelector('#hiddencount');
  // A batch (the first snapshot) paints once at the end, so the saved row is not reconciled against a half-loaded window list.
  let hold = 0; let heldPaint = false;
  function batch(fn) { hold++; try { fn(); } finally { if (--hold === 0 && heldPaint) { heldPaint = false; paintChips(); } } }
  function paintChips() {
    if (hold) { heldPaint = true; return; }
    if (chipPress.deferPaint()) return;
    // Taskbar: one row of slots (loose windows and folders in the user's arrangement), minimized windows just greyed out.
    const mine = [...wins.values()].filter((w) => w.panel.sticky || wsOf(w.panel) === current);
    chips.parentElement.hidden = !mine.length;
    const groups = groupWindows(mine.map((w) => w.panel), current);
    if (wins.size || rows.has(current)) { // before the first window ever arrives there is nothing to reconcile with: keep the saved row
      let prev = rows.get(current);
      if (!prev) {
        let saved = null; try { saved = parseRow(JSON.parse(localStorage.getItem(rowKey()))); } catch { /* none or malformed: migrate */ }
        if (!saved) {
          const old = readOld('hatch.taskbar'); const known = new Set(groups.folders.map((f) => f.name));
          const oldNames = readOld('hatch.taskbar.folders').filter((n) => known.has(n));
          saved = migrateRow(old, mine.map((w) => w.panel.id), groups.loose, [...oldNames, ...groups.folders.map((f) => f.name).filter((n) => !oldNames.includes(n))]);
          dropOld();
        }
        prev = saved;
      }
      const row = reconcileRow(prev, [...groups.loose.map(winEntry), ...groups.folders.map((f) => ({ f: f.name }))]);
      if (rows.get(current) === undefined || JSON.stringify(row) !== JSON.stringify(rows.get(current))) setRow(row);
    }
    slots = chipSlots(currentRow(), groups.folders);
    // open spots stay visible (inert, not a .chip) so the chips after a closed window do not slide left
    chips.replaceChildren(...slots.map((s) => (s.kind === 'empty' ? el('span', { class: 'chipgap', 'aria-hidden': 'true' }) : s.kind === 'win' ? chipFor(wins.get(s.id)) : folderChip(s))));
    const nHidden = mine.filter((w) => w.panel.minimized).length;
    if (hiddenCount) { hiddenCount.textContent = `${nHidden} hidden`; hiddenCount.hidden = !nHidden; }
    if (openFolder) paintPop(groups, chips.querySelector('.chip.folder.sel'));
    paintNumbers();
  }
  // `quiet` (workspace switch) only records the state: another workspace having no docked windows is not "the last one left".
  let hadDocked;
  function paintDock(quiet = false) {
    const any = [...wins.values()].some((w) => w.panel.placement === 'dock' && shown(w));
    const emptied = !quiet && dockEmptied(hadDocked, any); hadDocked = any;
    onDockChange(any, emptied);
  }

  function upsert(panel) {
    const pending = visibilityPending.get(panel.id);
    if (pending) panel = { ...panel, ...pending.fields };
    const w = wins.get(panel.id);
    if (panel.minimized && !(w && w.panel.minimized)) minOrder.set(panel.id, ++minSeq);
    if (!w) { build(panel); paintChips(); paintDock(); return; }
    const old = w.panel; const heldFocus = w.node.contains(document.activeElement); w.panel = panel;
    if (old.title !== panel.title) w.title.textContent = panel.title;
    if (old.placement !== panel.placement) {
      // Preserve the view: rebuilding discards unsaved editor buffers and other local widget state.
      w.tb.querySelector('button').textContent = panel.placement === 'dock' ? '⇱' : '⇲';
      mount(w); if (panel.autoFocus !== false) focus(w);
    } else {
      if (panel.placement === 'float' && !w.node.classList.contains('dragging') && !w.node.classList.contains('resizing')) {
        if (['x', 'y', 'w', 'h', 'minimized', 'ws', 'sticky', 'maximized'].some((k) => old[k] !== panel[k])) layoutFloat(w); // also on restore: the area may have changed while it was hidden
      } else if (panel.placement === 'dock') {
        if (old.h !== panel.h && !w.node.classList.contains('resizing')) layoutDock(w);
        if (old.dockOrder !== panel.dockOrder) paintDockOrder();
      }
      w.node.hidden = !shown(w);
      if (panel.minimized && heldFocus) ctx.term?.focus();
      if (JSON.stringify(old.props) !== JSON.stringify(panel.props)) w.view.update(panel);
    }
    w.node.classList.toggle('max', !!panel.maximized); applyOpacity(w);
    if (panel.autoFocus !== false && ((old.minimized && !panel.minimized) || old.activation !== panel.activation)) focus(w);
    if (panel.placement === 'dock' && !panel.minimized && panel.autoFocus !== false && (old.placement !== 'dock' || old.activation !== panel.activation || old.minimized)) openDock();
    paintChips(); paintDock();
  }

  async function setMinimized(id, minimized) {
    if (isViewOnly()) return;
    const w = wins.get(id); if (!w) return;
    const before = w.panel;
    const fields = { minimized, ...(!minimized && { autoFocus: true }) };
    const intent = { fields };
    visibilityPending.set(id, intent);
    // Restore locally before saving; serialize writes so rapid toggles persist the last intention.
    upsert({ ...before, ...fields });
    if (!minimized) focus(w);
    const saving = (visibilitySaves.get(id) || Promise.resolve()).catch(() => {}).then(() => patch(id, fields));
    visibilitySaves.set(id, saving);
    try { await saving; }
    catch (e) {
      if (visibilityPending.get(id) === intent && wins.get(id) === w) {
        visibilityPending.delete(id); upsert(before);
      }
      throw e;
    } finally {
      if (visibilityPending.get(id) === intent) visibilityPending.delete(id);
      if (visibilitySaves.get(id) === saving) visibilitySaves.delete(id);
    }
  }

  async function requestClose(id) {
    if (isViewOnly()) return false;
    const w = wins.get(id);
    if (!w) return false;
    if (w.view.beforeClose && !await w.view.beforeClose()) { w.view.focus?.(); return false; }
    await close(id); return true;
  }

  function remove(id) {
    const w = wins.get(id);
    if (!w) return;
    const hadFocus = w.node.contains(document.activeElement) || w.node.classList.contains('focus');
    try { w.view.destroy(); } catch (e) { console.error('window destroy failed', e); } // a broken view must not keep the window open
    w.node.remove(); wins.delete(id); visibilityPending.delete(id);
    focusHistory = focusHistory.filter((h) => h !== id);
    if (hadFocus) {
      // Back to what was focused before; the terminal only when no other window is open and visible.
      const prev = wins.get(pickAfterClose(focusHistory, id, (h) => { const o = wins.get(h); return o && shown(o); }));
      if (prev) focus(prev); else ctx.term?.focus();
    }
    paintChips(); paintDock();
  }

  // Dock splitter: drag to resize, width is remembered per browser.
  split.addEventListener('pointerdown', (e) => {
    e.preventDefault(); split.setPointerCapture(e.pointerId); split.classList.add('on');
    const move = (m) => { dock.style.width = `${Math.max(120, Math.min(window.innerWidth * 0.7, window.innerWidth - m.clientX ))}px`; };
    const up = () => {
      split.classList.remove('on'); split.removeEventListener('pointermove', move); split.removeEventListener('pointerup', up);
      try { localStorage.setItem('hatch.dockw', dock.style.width); } catch { /* storage may be blocked */ }
    };
    split.addEventListener('pointermove', move); split.addEventListener('pointerup', up);
  });
  try { const sw = localStorage.getItem('hatch.dockw'); if (sw) dock.style.width = sw; } catch { /* ignore */ }

  function setWorkspace(name) { closePop(); current = name || 'main'; for (const w of wins.values()) w.node.hidden = !shown(w); refit(); paintChips(); paintDock(true); }
  // Leader h/j/k/l: move focus to the nearest visible window (or the terminal) in that direction.
  // Selection lives in direction.js (deterministic, and the opposite key retraces the path).
  let trail = [];
  const TERM = '\u0000term';
  function focusDirection(dir, termEl, focusTerm) {
    const src = [...wins.values()].find((w) => shown(w) && w.node.classList.contains('focus'));
    const rect = (id, n) => { const r = n.getBoundingClientRect(); return { id, x: r.left + r.width / 2, y: r.top + r.height / 2, empty: !r.width || !r.height }; };
    const items = [...wins.values()].filter((w) => shown(w)).map((w) => rect(w.panel.id, w.node)); items.push(rect(TERM, termEl));
    const r = step(trail, items, src ? src.panel.id : TERM, dir);
    trail = r.trail;
    if (r.id === null) return false;
    if (r.id === TERM) { blur(); focusTerm(); } else focus(wins.get(r.id));
    return true;
  }
  function blur() { for (const w of wins.values()) w.node.classList.remove('focus'); paintChips(); }
  const focused = () => [...wins.values()].find((o) => shown(o) && o.node.classList.contains('focus'));
  // Windows that Leader Tab cycles through: visible and not minimized, in taskbar order.
  const numbered = () => selectableIds().map((id) => wins.get(id)).filter((w) => w && shown(w));
  // Number n = the n-th chip of the taskbar, minimized or not (a folder chip counts as one). Ctrl+N on a minimized chip restores it;
  // on a folder chip it raises the folder's first shown window, or restores its first window when all are minimized.
  function showNumbers(on) { numbersOn = on; paintNumbers(); }
  function setAlwaysNumbers(on) { alwaysNumbers = !!on; paintNumbers(); }
  // With toggle (the Ctrl+N hotkey), a window that is open and already focused is minimized instead of refocused (an open one without focus is just raised).
  function focusNumber(n, toggle = false) {
    const s = slots[n - 1]; if (!s || s.kind === 'empty') return false;
    if (s.kind === 'folder' && toggle && s.ids.length > 1) { // Ctrl+N: all hidden -> show all; any visible -> ask for a sub number (see promptKey)
      const f = folderByName(s.name); if (!f) return false;
      if (ctrlFolderPress(folderMembers(f)) === 'show') showFolder(f); else startPrompt(n, f);
      return true;
    }
    const ws = (s.kind === 'win' ? [s.id] : s.ids).map((id) => wins.get(id)).filter(Boolean);
    const w = ws.find((x) => shown(x)) || ws[0]; if (!w) return false;
    const act = numberKeyAction({ minimized: !!w.panel.minimized, onScreen: onScreen(w), focused: windowFocused(w.node, document.activeElement), toggle });
    if (act === 'restore' || act === 'minimize') { setMinimized(w.panel.id, act === 'restore' ? false : true).catch((e) => ctx.toast(e.message, 'bad')); return true; }
    if (w.panel.placement === 'dock' && !dockOpen()) { openDock(); paintDock(); }
    focus(w); return true;
  }
  // Ctrl+N prompt: the numbered popover waits 5 s for a digit (pick N.m, 0 hides the folder, Esc cancels; Ctrl+N again picks member N).
  const promptTimer = () => setTimeout(() => { if (ctrlPrompt) { closePop(); paintChips(); } }, 5000);
  function startPrompt(n, f) {
    closePop(); openFolder = f.name; popWait = f.ids.slice(); paintChips();
    if (pop) ctrlPrompt = { n, timer: promptTimer() };
  }
  // A key while the Ctrl+N prompt waits. 'handled' = the page should swallow the key, 'pass' = let it through, false = no prompt open.
  function promptKey(e) {
    if (!ctrlPrompt || !popWait || !pop) return false;
    const a = ctrlPromptKey(popWait, ctrlPrompt.n, e);
    if (a.action === 'ignore') { // a modifier alone passes; a digit with no member is swallowed and restarts the wait
      if (!/^(Digit|Numpad)/.test(e.code || '')) return 'pass';
      clearTimeout(ctrlPrompt.timer); ctrlPrompt.timer = promptTimer(); return 'handled';
    }
    const f = folderByName(openFolder);
    closePop(); paintChips();
    if (a.action === 'pick') openMember(a.id);
    else if (a.action === 'hide' && f) hideFolder(f);
    return a.action === 'pass' ? 'pass' : 'handled';
  }
  // Leader + N: a loose chip as before; a folder with one member goes straight to it; with several it opens the numbered popover
  // and waits for a digit (see folderKey). Never hides anything. Returns 'wait' when a digit is expected next, else 'done' / false.
  function leaderNumber(n) {
    const s = slots[n - 1]; if (!s || s.kind === 'empty') return false;
    if (s.kind !== 'folder') return focusNumber(n, false) ? 'done' : false;
    const f = folderByName(s.name); if (!f) return false;
    const open = folderLeaderOpen(f.ids);
    if (open.kind === 'none') return false;
    if (open.kind === 'go') { openMember(open.id); return 'done'; }
    openFolder = f.name; popWait = f.ids.slice(); paintChips(); return pop ? 'wait' : 'done';
  }
  function openMember(id) { const w = wins.get(id); if (!w) return; if (w.panel.minimized) setMinimized(id, false).catch(toastBad); else raise(w); }
  // A key while the numbered popover waits: a digit picks that member, 0 shows all, Escape or another key cancels.
  function folderKey(e) {
    if (!popWait || !pop) return 'done';
    const a = folderLeaderKey(popWait, e);
    if (a.action === 'ignore') return 'wait';
    const f = folderByName(openFolder);
    closePop(); paintChips();
    if (a.action === 'pick') openMember(a.id);
    else if (a.action === 'all' && f) showFolder(f);
    return 'done';
  }
  // Palette: folder new | rename | show | hide. New puts the focused window in a folder of the name you give.
  const folderApi = {
    names: () => groupsNow().folders.map((f) => f.name),
    show: (name) => { const f = folderByName(name); if (f) showFolder(f); },
    hide: (name) => { const f = folderByName(name); if (f) hideFolder(f); },
    rename: (name) => { const f = folderByName(name); if (f) renameFolder(f); },
    create: () => {
      const w = focused(); if (!w || isViewOnly()) return ctx.toast('Focus a window first; it becomes the first member', 'info', 2000);
      const name = askFolderName('Name the new folder', freeFolderName([...wins.values()].map((x) => x.panel), current)); if (name) setFolder([w.panel.id], name, { isNew: true });
    },
  };
  const closeFolderPop = () => { if (pop) { closePop(); paintChips(); } };
  // Leader Tab: raise the next visible window, docked ones included.
  function focusNext() { const list = numbered(); if (!list.length) return false; const i = list.findIndex((w) => w.node.classList.contains('focus')); focus(list[(i + 1) % list.length]); return true; }
  // Leader d: the title-bar dock/release button for the focused window. Returns 'dock', 'float', or null when no window is focused.
  function togglePlacement() {
    const w = focused();
    if (!w || isViewOnly()) return null;
    const to = w.panel.placement === 'dock' ? 'float' : 'dock';
    patch(w.panel.id, { placement: to }).catch((e) => ctx.toast(e.message, 'bad'));
    return to;
  }
  // Leader f: maximize or restore the focused floating window (page only, like the title-bar double-click).
  function toggleMaximize() {
    const w = focused();
    if (!w || isViewOnly() || w.panel.placement !== 'float') return false;
    patch(w.panel.id, { maximized: !w.panel.maximized }).catch((e) => ctx.toast(e.message, 'bad')); return true;
  }
  // Leader u: every window of this workspace, in taskbar order; one is marked as the selection.
  let dockSel = null;
  const selectableIds = () => {
    const mine = [...wins.values()].filter((w) => w.panel.sticky || wsOf(w.panel) === current).map((w) => w.panel.id);
    const rowOrder = slots.flatMap((s) => (s.kind === 'win' ? [s.id] : s.kind === 'folder' ? s.ids : [])).filter((id) => mine.includes(id));
    return [...rowOrder, ...mine.filter((id) => !rowOrder.includes(id))];
  };
  // Minimized windows come first when picking, so the old "restore one" use stays one keypress away.
  const startSelection = () => {
    const ids = selectableIds(); const min = ids.find((id) => wins.get(id).panel.minimized);
    const foc = ids.find((id) => wins.get(id).node.classList.contains('focus'));
    return min || foc || ids[0] || null;
  };
  function selectWindow(id) {
    dockSel = id;
    for (const w of wins.values()) w.node.classList.toggle('pick', w.panel.id === id);
    paintChips();
  }
  // Next selection from `id` for h/j/k/l: between windows on screen by geometry (nearest centre in that direction),
  // otherwise h/l step through the list (which is how minimized chips are reached) and j/k stay put.
  function moveSelection(id, dir) {
    const ids = selectableIds(); if (!ids.length) return null;
    const i = Math.max(0, ids.indexOf(id)); const cur = wins.get(ids[i]);
    if (cur && onScreen(cur)) {
      const c = cur.node.getBoundingClientRect(); const cx = c.left + c.width / 2; const cy = c.top + c.height / 2;
      let best = null; let bestScore = Infinity;
      for (const o of ids.map((x) => wins.get(x))) {
        if (o === cur || !onScreen(o)) continue;
        const r = o.node.getBoundingClientRect(); const dx = r.left + r.width / 2 - cx; const dy = r.top + r.height / 2 - cy;
        const [along, across] = dir === 'h' ? [-dx, dy] : dir === 'l' ? [dx, dy] : dir === 'k' ? [-dy, dx] : [dy, dx];
        if (along <= 0) continue;
        const score = along + 2 * Math.abs(across);
        if (score < bestScore) { bestScore = score; best = o.panel.id; }
      }
      if (best) return best;
    }
    if (dir === 'h' || dir === 'l') return listStep(ids, ids.filter((x) => !onScreen(wins.get(x))), ids[i], dir);
    return ids[i];
  }
  // Enter in the picker: restore a minimized window, otherwise bring the window to front like its chip does.
  function activate(id) {
    const w = wins.get(id); if (!w) return;
    if (w.panel.minimized) { if (!isViewOnly()) setMinimized(id, false).catch((e) => ctx.toast(e.message, 'bad')); return; }
    if (w.panel.placement === 'dock' && !dockOpen()) { openDock(); paintDock(); }
    focus(w); w.node.classList.add('flash'); setTimeout(() => w.node.classList.remove('flash'), 600);
  }
  // Leader Shift+h/j/k/l (40px) and Alt+h/j/k/l or Alt+arrows (1px, 10px with Shift): move the focused floating window by a step, clamped like a drag, and persist like one.
  // Docked, minimized, maximized or hidden windows are left alone.
  function moveFocused(dir, step = 40) {
    const w = [...wins.values()].find((o) => shown(o) && o.node.classList.contains('focus'));
    if (!w || isViewOnly() || w.panel.placement !== 'float' || w.panel.minimized || w.panel.maximized) return false;
    const [dx, dy] = { h: [-1, 0], l: [1, 0], k: [0, -1], j: [0, 1] }[dir];
    const { x, y } = clampMove({ x: w.node.offsetLeft + dx * step, y: w.node.offsetTop + dy * step }, { w: w.node.offsetWidth, h: w.node.offsetHeight }, area());
    w.node.style.left = `${x}px`; w.node.style.top = `${y}px`;
    w.panel = { ...w.panel, x, y }; save(w.panel.id, { x, y });
    return true;
  }
  // Leader Ctrl+h/j/k/l: grow or shrink the focused floating window (h/k shrink, l/j grow), clamped to the viewport, saved like a drag.
  function resizeFocused(dir, step = 40) {
    const w = focused();
    if (!w || isViewOnly() || w.panel.placement !== 'float' || w.panel.minimized || w.panel.maximized) return false;
    const [dw, dh] = { h: [-1, 0], l: [1, 0], k: [0, -1], j: [0, 1] }[dir];
    const { w: width, h: height } = clampResize({ x: w.node.offsetLeft, y: w.node.offsetTop }, { w: w.node.offsetWidth + dw * step, h: w.node.offsetHeight + dh * step }, area(), { minW: MIN_W, minH: MIN_H });
    w.node.style.width = `${width}px`; w.node.style.height = `${height}px`;
    w.panel = { ...w.panel, w: width, h: height }; save(w.panel.id, { w: width, h: height, remember: true });
    return true;
  }
  // Leader o: the focused window's transparency, asked as a number 0-100 (0 = not transparent, the default). Stored as
  // `opacity` (100 - transparency, floored at 20 so a window cannot vanish); 0 stores 100 = fully opaque, ignoring the
  // global transparency (--opa pinned to 100% on the window); only a window never set follows the global setting.
  // Values below 100 are applied as CSS opacity on top of that.
  const OPA_MIN = 20;
  // A window never set one by one uses the instance default (transparency.json "windows", pushed by the server): 0 = opaque unless it is "follow".
  let defaultTransparency = 0; // number, or 'follow' = same as the page (no per-window override)
  let forceOpaque = false; // presenter mode: every window opaque, without touching the saved per-window values
  const applyOpacity = (w) => { if (forceOpaque) { w.node.style.opacity = ''; w.node.style.setProperty('--opa', '100%'); return; } const o = w.panel.opacity ?? (defaultTransparency === 'follow' ? undefined : Math.max(OPA_MIN, 100 - defaultTransparency)); w.node.style.opacity = o && o < 100 ? String(o / 100) : ''; if (o) w.node.style.setProperty('--opa', '100%'); else w.node.style.removeProperty('--opa'); };
  const setDefaultTransparency = (t) => { const next = t === 'follow' ? 'follow' : Number.isFinite(t) ? t : 0; if (next === defaultTransparency) return; defaultTransparency = next; for (const w of wins.values()) applyOpacity(w); };
  const setForceOpaque = (on) => { if (forceOpaque === !!on) return; forceOpaque = !!on; for (const w of wins.values()) applyOpacity(w); };
  const focusedTransparency = () => { const w = focused(); return w ? 100 - (w.panel.opacity ?? 100) : null; };
  function setTransparency(t) {
    const w = focused();
    if (!w || isViewOnly()) return null;
    const next = Math.max(OPA_MIN, Math.min(100, 100 - t));
    w.panel = { ...w.panel, opacity: next }; applyOpacity(w); save(w.panel.id, { opacity: next });
    return 100 - next;
  }
  const workspaces = () => ['main', ...[...new Set([current, ...[...wins.values()].map((w) => wsOf(w.panel))])].filter((n) => n !== 'main').sort()]; // stable: main first, the rest alphabetical

  // Show desktop (leader Shift+d): minimize every floating window; again before anything changed: bring them back (see show-desktop.js).
  let desktopMemo = null;
  function showDesktop() {
    if (isViewOnly()) return 'none';
    const panels = [...wins.values()].map((w) => w.panel);
    const plan = planShowDesktop(panels, current, desktopMemo, focusHistory);
    desktopMemo = null;
    if (plan.action === 'none') return 'none';
    const done = (e) => ctx.toast(e.message, 'bad');
    if (plan.action === 'restore') { for (const id of plan.ids) setMinimized(id, false).catch(done); return 'restored'; }
    for (const id of plan.ids) setMinimized(id, true).catch(done); // each call updates the local state before it awaits
    desktopMemo = rememberMinimized([...wins.values()].map((w) => w.panel), current, plan.ids);
    return 'minimized';
  }

  return {
    showDesktop,
    focusPanel(id, keyboard = true) { const w = wins.get(id); if (w) focus(w, keyboard); },
    blur,
    dismiss(minimize = false) {
      const w = [...wins.values()].find((w) => shown(w) && w.node.classList.contains('focus'));
      if (!w) return;
      Promise.resolve(minimize ? setMinimized(w.panel.id, true) : requestClose(w.panel.id)).catch((e) => ctx.toast(e.message, 'bad'));
    },
    // Leader u: restore the most recently minimized widget of this workspace; false when there is none.
    restoreNext() {
      if (isViewOnly()) return false;
      const p = pickRestore([...wins.values()].map((w) => w.panel), minOrder, current); if (!p) return false;
      setMinimized(p.id, false).catch((e) => ctx.toast(e.message, 'bad')); return true;
    },
    restore: (id) => setMinimized(id, false), minimize: (id) => setMinimized(id, true),
    close: requestClose, hasUnsavedChanges: () => [...wins.values()].some((w) => w.view.isDirty?.()),
    focusDirection, setDefaultTransparency, setForceOpaque, focusedTransparency, setTransparency, moveFocused, resizeFocused, folderApi, focusNumber, leaderNumber, folderKey, promptKey, promptOpen: () => !!(ctrlPrompt && pop), closeFolderPop, focusNext, toggleMaximize, togglePlacement, showNumbers, setAlwaysNumbers, selectableIds, startSelection, selectWindow, moveSelection, activate, setWorkspace, workspaces, current: () => current, focusedPanel: () => focused()?.panel || null,
    // a window was just opened live (not from a snapshot): unfold the dock when it is docked
    revealDock(id) { const w = wins.get(id); if (w && w.panel.placement === 'dock' && !w.panel.minimized && w.panel.autoFocus !== false) { openDock(); paintChips(); paintDock(); } },
    refit,
    refresh() { paintChips(); paintDock(); },
    upsert, remove, batch, get: (id) => wins.get(id),
    widgetChanged(info) { for (const w of wins.values()) w.view.widgetChanged?.(info); },
    all: () => [...wins.values()].map((w) => w.panel),
  };
}
