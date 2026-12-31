// The book pane — every unit of both modules in teaching order, with the book itself inline.
//
// mountBooks(el, state, {onUnitChange, session}) — owns #book-pane. The picker is a drawer that
// closes on select so the book gets the whole pane.

const LAST_KEY = 'study.bookLast';
import { mountBookView } from './bookview.js?v=20261229a';
const OPEN_KEY = 'study.bookPickerOpen';
const DRIVE_VIEW = (id) => `/book/${encodeURIComponent(id)}.pdf`;

export function mountBooks(el, state, opts = {}) {
  const books = state?.books || {};
  const week = state?.week || {};
  const onUnitChange = opts.onUnitChange || (() => {});

  const thisWeek = {};
  if (week.mst) thisWeek.MST124 = String(week.mst);
  if (week.m140) thisWeek.M140 = String(week.m140);

  el.innerHTML = `
    <style>
      .bp { display:grid; grid-template-rows:auto minmax(0,1fr); height:100%; min-height:0; }
      .bp-drawer { display:none; overflow:auto; border-bottom:1px solid var(--line); max-height:44%; contain:layout style; }
      .bp[data-open="true"] .bp-drawer { display:block; }
      .bp-head { padding:10px 12px 4px; font:650 10px/1.4 var(--font); letter-spacing:.08em;
                 text-transform:uppercase; color:var(--text-dim); }
      .bp-row { display:flex; align-items:center; gap:8px; width:100%; text-align:left; background:transparent;
                border:0; border-radius:8px; color:var(--text-muted); font:500 12.5px/1.25 var(--font);
                padding:7px 11px; cursor:pointer;
                transition:background-color var(--fast) var(--ease), color var(--fast) var(--ease); }
      .bp-row:hover { background:var(--surface-2); color:var(--text); }
      .bp-row[aria-current="true"] { background:var(--accent-soft); color:#eaf0ff; }
      .bp-row .u { font:600 11px/1 var(--mono); color:var(--text-dim); min-width:24px; }
      .bp-row .nm { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .bp-row .wk { font:650 9.5px/1 var(--font); color:var(--warn); border:1px solid var(--warn-line);
                    border-radius:999px; padding:2px 5px; }
      .bp-row .dot { width:6px; height:6px; border-radius:50%; box-shadow:inset 0 0 0 1px var(--line-3); }
      .bp-row .dot.has { background:var(--m140); box-shadow:none; }
      .bp-frame { position:relative; flex:1 1 auto; height:100%; min-height:0; background:var(--bg); }
      .bp-viewer { height:100%; min-height:0; }
      .bp-frame iframe { position:absolute; inset:0; width:100%; height:100%; border:0; display:block; }
      .bp-fallback { position:absolute; inset:0; display:none; place-content:center; text-align:center;
                     padding:18px; color:var(--text-muted); font:500 13px/1.6 var(--font); }
      .bp-fallback a { color:#8fb6ff; }
      .bp-fallback.show { display:grid; }
    </style>
    <div class="bp" data-open="false">
      <div class="bp-drawer" id="bp-drawer"></div>
      <div class="bp-frame">
        <div id="bp-frame" class="bp-viewer"></div>
        <div class="bp-fallback" id="bp-fallback">
          Drive will not embed this book.<br><a id="bp-open" target="_blank" rel="noopener">Open it in Drive</a>
        </div>
      </div>
    </div>`;

  const root = el.querySelector('.bp');
  const drawer = el.querySelector('#bp-drawer');
  const frame = el.querySelector('#bp-frame');
  const fallback = el.querySelector('#bp-fallback');
  const unitChip = document.getElementById('unit-chip');
  const setPickerOpen = (open, restoreFocus = false) => {
    root.dataset.open = String(open);
    unitChip?.setAttribute('aria-expanded', String(open));
    try { localStorage.setItem(OPEN_KEY, String(open)); } catch {}
    if (!open && restoreFocus) unitChip?.focus();
  };
  function togglePicker() {
    setPickerOpen(root.dataset.open !== 'true');
  }
  unitChip?.setAttribute('aria-expanded', 'false');
  unitChip?.setAttribute('aria-controls', 'bp-drawer');
  drawer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPickerOpen(false, true); }
  });

  // Which page of which unit's PDF we are on. The box remembers it per unit, so reopening the app
  // (or switching units and coming back) lands where you were instead of page 1.
  const initialSession = opts.session || state?.session || null;
  let session = initialSession || {};
  let sessionLoaded = Boolean(initialSession);
  let current = { mod: null, unit: null };
  let restoring = false;
  let selectSeq = 0;
  let notifying = false;

  const sessionReady = initialSession
    ? Promise.resolve(session)
    : fetch('/api/session', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : {}))
        .then((d) => { session = d || {}; sessionLoaded = true; return session; })
        .catch(() => { session = {}; sessionLoaded = true; return session; });

  // Debounced background session save for PDF page turns, flushed safely on pagehide/hide
  let pageSaveTimer = 0;
  let pendingBookPage = null;

  function flushBookSession(useBeacon = false) {
    if (!pendingBookPage) return;
    clearTimeout(pageSaveTimer);
    pageSaveTimer = 0;
    const payload = pendingBookPage;
    pendingBookPage = null;
    const body = JSON.stringify(payload);
    if (useBeacon && typeof navigator.sendBeacon === 'function') {
      try {
        if (navigator.sendBeacon('/api/session', new Blob([body], { type: 'application/json' }))) return;
      } catch {}
    }
    fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: useBeacon,
    }).catch(() => {});
  }

  function queueBookSession(key, page) {
    pendingBookPage = { bookKey: key, bookPage: page };
    clearTimeout(pageSaveTimer);
    pageSaveTimer = setTimeout(() => flushBookSession(false), 450);
  }

  window.addEventListener('pagehide', () => flushBookSession(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushBookSession(true);
  });

  const view = mountBookView(frame, {
    onPageChange: (page) => {
      if (restoring || !current.mod) return;
      const key = `${current.mod}:${current.unit}`;
      if (!session.books || typeof session.books !== 'object') session.books = {};
      session.books[key] = page;
      queueBookSession(key, page);
    },
  });

  // the moment he touches the book, the restore is over and page changes are his to record
  frame.addEventListener('pointerdown', () => { restoring = false; }, { capture: true, passive: true });
  frame.addEventListener('wheel', () => { restoring = false; }, { capture: true, passive: true });
  const openLink = el.querySelector('#bp-open');
  const rows = new Map();
  const hasInkUnits = Array.isArray(state?.inkUnits);
  const inkUnitSet = hasInkUnits ? new Set(state.inkUnits) : null;

  const drawerFrag = document.createDocumentFragment();
  for (const [mod, meta] of Object.entries(books)) {
    const head = document.createElement('div');
    head.className = 'bp-head';
    head.textContent = `${mod} · ${(meta.title || '').replace(/^(MST124|M140)\s*/, '')}`;
    drawerFrag.appendChild(head);
    for (const [unit, info] of Object.entries(meta.units || {})) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bp-row';
      btn.dataset.key = `${mod}:${unit}`;
      btn.innerHTML = `<span class="u">U${unit}</span><span class="nm">${info.name || ''}</span>
        ${thisWeek[mod] === unit ? '<span class="wk">this week</span>' : ''}<span class="dot"></span>`;
      btn.addEventListener('click', () => select(mod, unit, info, true));
      drawerFrag.appendChild(btn);
      rows.set(`${mod}:${unit}`, btn);
      if (hasInkUnits) {
        btn.querySelector('.dot')?.classList.toggle('has', inkUnitSet.has(`${mod}:${unit}`));
      } else {
        markInk(mod, unit, btn);
      }
    }
  }
  drawer.appendChild(drawerFrag);

  function markInk(mod, unit, btn) {
    fetch(`/api/ink/${encodeURIComponent(mod)}/${unit}/1`)
      .then((r) => (r.ok ? r.json() : { strokes: [] }))
      .then((d) => btn.querySelector('.dot')?.classList.toggle('has', (d.strokes || []).length > 0))
      .catch(() => {});
  }

  function select(mod, unit, info, notify) {
    const u = String(unit);
    const key = `${mod}:${u}`;
    const id = typeof info === 'string' ? info : info?.pdf;
    const name = info?.name || '';

    // Ignore re-entrant study:unit-change callbacks fired by our own onUnitChange call.
    if (notifying && current.mod === mod && current.unit === u) return;

    setPickerOpen(false);
    fallback.classList.remove('show');
    fallback.style.display = 'none';

    if (current.mod === mod && current.unit === u) {
      if (view.pageInfo().total > 0) {
        const savedPage = Number(session?.books?.[key] || 1);
        if (savedPage >= 1 && savedPage !== view.pageInfo().page) {
          restoring = true;
          view.goTo(savedPage);
        }
      }
      return;
    }

    const mySeq = ++selectSeq;
    for (const [k, btn] of rows) btn.setAttribute('aria-current', String(k === key));
    current = { mod, unit: u };
    restoring = true;   // stays true until the reader touches the book

    const openAtSaved = () => {
      if (mySeq !== selectSeq) return;
      const savedPage = Number(session?.books?.[key] || 1);
      return view.load(id, name, savedPage);
    };
    if (sessionLoaded) openAtSaved();
    else sessionReady.then(openAtSaved);

    if (id) openLink.href = DRIVE_VIEW(id);
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify({ mod, unit: u }));
      document.title = `${mod} U${u} — ${name}`;
    } catch {}
    if (notify) {
      notifying = true;
      try { onUnitChange(mod, u); } finally { notifying = false; }
    }
  }

  // follow the shell's unit changes (rail arrows / week chips / next-unit button)
  window.addEventListener('study:unit-change', (e) => {
    if (e.detail?.source === 'books') return;
    const { module, unit } = e.detail || {};
    const info = books?.[module]?.units?.[String(unit)];
    if (info) select(module, String(unit), info, false);
  });

  // Which unit should the book show on first paint? The shell's active unit wins, because it has
  // already restored the saved position; the book's own "last opened" is only a fallback.
  let start = null;
  try {
    const shellActive = window.StudyApp?.active;
    if (shellActive?.module && shellActive?.unit) start = { mod: shellActive.module, unit: String(shellActive.unit) };
  } catch {}
  if (!start) {
    try { start = JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); } catch {}
  }
  if (start?.unit != null) start = { mod: start.mod, unit: String(start.unit) };
  if (!start || !books[start.mod]?.units?.[start.unit]) {
    const mod = thisWeek.MST124 ? 'MST124' : Object.keys(books)[0];
    start = { mod, unit: thisWeek[mod] || Object.keys(books[mod]?.units || {})[0] };
  }
  if (books[start.mod]?.units?.[start.unit]) {
    select(start.mod, start.unit, books[start.mod].units[start.unit], false);
  }

  return {
    select,
    togglePicker,
    pageInfo: () => view.pageInfo(),
    refreshInk: () => { for (const [k, b] of rows) { const [m, u] = k.split(':'); markInk(m, u, b); } },
  };
}
