// The notebook: a subject holds units, a unit holds pages, and every page is its own ink file
// (data/ink/<module>-<unit>-<id>.json). This bar is the thing you actually work in — it names the
// book after the unit you are studying, turns its pages, adds pages, and carries the page note and
// the done/star marks.
//
// mountNotebooks(el, {getActive, open, state, initialNotebooks}) -> {refresh, nextPage, prevPage, books, openBook}

export function mountNotebooks(el, opts = {}) {
  const getActive = opts.getActive || (() => ({ module: 'MST124', unit: 1, page: 1 }));
  const open = opts.open || (() => {});

  let books = (opts.initialNotebooks && typeof opts.initialNotebooks === 'object')
    ? opts.initialNotebooks
    : null;
  let loading = null;
  let pendingOps = 0;
  let syncChain = Promise.resolve();

  el.innerHTML = `
    <style>
      .nb-wrap { position: relative; }
      .nb {
        display: flex; align-items: center; gap: 4px; padding: 0;
        background: transparent; font: 600 11.5px/1 var(--font); color: var(--text-muted);
        overflow-x: auto; scrollbar-width: none; scrollbar-color: transparent transparent;
      }
      .nb::-webkit-scrollbar { display: none; }
      .nb button {
        height: 26px; min-width: 22px; padding: 0 6px; border-radius: 7px;
        border: 1px solid transparent; background: transparent; color: var(--text-muted);
        font: 600 11.5px/1 var(--font); cursor: pointer; white-space: nowrap;
        transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease),
          border-color var(--fast) var(--ease), transform var(--fast) var(--ease);
      }
      .nb button:hover { background: var(--surface-2); color: var(--text); }
      .nb button:active:not(:disabled) { transform: scale(0.95); }
      .nb button.edge { border-color: var(--line-2); background: var(--surface-2); }
      .nb button[aria-pressed="true"] {
        background: var(--m140-soft); border-color: var(--m140-line); color: #b8f0cd;
      }
      .nb .nb-books {
        border-color: var(--line-2); background: var(--surface-2); color: var(--text);
        display: inline-flex; align-items: center; gap: 6px;
      }
      .nb .nb-title {
        color: var(--text); font-weight: 650; font-size: 12px;
        flex: 1 1 auto; min-width: 30px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 4px;
      }
      .nb .nb-title:empty { display: none; }
      .nb .nb-unit {
        flex: 0 0 auto; white-space: nowrap;
        font: 650 10.5px/1 var(--mono); color: var(--text-dim);
        letter-spacing: .06em; text-transform: uppercase; padding-right: 6px;
        border-right: 1px solid var(--line-2); margin-right: 4px;
      }
      .nb .nb-count {
        min-width: 40px; text-align: center; font-family: var(--mono); font-size: 11.5px;
        color: var(--text); font-variant-numeric: tabular-nums;
      }
      .nb .nb-jump {
        width: 62px; height: 30px; text-align: center; font-family: var(--mono); font-size: 12px;
        border: 1px solid var(--accent-line); border-radius: 7px;
        background: var(--surface-3, #0f1520); color: var(--text);
      }
      .nb .nb-pages { display: flex; gap: 5px; margin-left: auto; align-items: center; }
      .nb .chip {
        width: 26px; height: 26px; min-width: 26px; padding: 0; border-radius: 999px;
        border: 1px solid var(--line-2); color: var(--text-dim);
        font: 650 11px/1 var(--mono); display: inline-flex; align-items: center; justify-content: center;
      }
      .nb .chip[data-open="1"] { border-color: var(--accent-line); background: var(--accent-soft); color: #dfeaff; }
      .nb .chip[data-done="1"] { color: #b9f5d9; border-color: var(--m140-line); }
      .nb .chip[data-star="1"]::after { content: "★"; font-size: 9px; margin-left: 1px; color: var(--warn); }

      /* the books drawer */
      .nb-drawer {
        position: absolute; left: 8px; top: calc(100% + 6px); z-index: 45;
        width: min(420px, calc(100vw - 32px)); max-height: 62vh; overflow: auto;
        background: var(--surface); border: 1px solid var(--line-2); border-radius: var(--r-lg);
        box-shadow: 0 20px 50px rgba(0, 0, 0, .5); padding: 8px;
      }
      .nb-drawer[hidden] { display: none; }
      .nb-drawer h4 {
        margin: 6px 8px 4px; font: 650 10px/1.4 var(--font); letter-spacing: .1em;
        text-transform: uppercase; color: var(--text-dim);
      }
      .nb-drawer .row {
        display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
        padding: 8px 10px; border-radius: 9px; border: 1px solid transparent; background: transparent;
        color: var(--text-muted); font: 500 13px/1.3 var(--font); cursor: pointer;
      }
      .nb-drawer .row:hover { background: var(--surface-2); color: var(--text); }
      .nb-drawer .row[aria-current="true"] { background: var(--accent-soft); border-color: var(--accent-line); color: #eaf2ff; }
      .nb-drawer .row .u { font: 650 10.5px/1 var(--mono); color: var(--text-dim); min-width: 26px; }
      .nb-drawer .row .t { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .nb-drawer .row .n { font: 600 10.5px/1 var(--mono); color: var(--text-dim); }
      .nb-manage .prow {
        display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 9px;
      }
      .nb-manage .prow:hover { background: var(--surface-2); }
      .nb-manage .prow .pn { font: 650 12px/1 var(--mono); color: var(--text-dim); min-width: 22px; }
      .nb-manage .prow input {
        flex: 1; min-width: 0; height: 30px; padding: 0 8px; border-radius: 7px;
        border: 1px solid var(--line-2); background: var(--bg); color: var(--text);
        font: 500 12.5px/1 var(--font);
      }
      .nb-manage .prow button {
        height: 28px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line-2);
        background: var(--surface-2); color: var(--text-muted); font: 650 11px/1 var(--font); cursor: pointer;
      }
      .nb-manage .prow button:hover { color: var(--text); background: var(--surface-3); }
      .nb-manage .prow button.danger:hover { border-color: rgba(244,119,109,.5); color: #ffd9d5; background: rgba(244,119,109,.12); }
      .nb-drawer .row .dots { display: flex; gap: 3px; }
      .nb-drawer .row .d { width: 5px; height: 5px; border-radius: 50%; background: var(--line-3); }
      .nb-drawer .row .d.on { background: var(--m140); }

      /* note popover */
      .nb-note {
        position: absolute; left: 8px; top: calc(100% + 6px); z-index: 46;
        width: min(380px, calc(100vw - 32px));
        background: var(--surface); border: 1px solid var(--line-2); border-radius: var(--r-lg);
        box-shadow: 0 20px 50px rgba(0, 0, 0, .5); padding: 10px;
        display: flex; flex-direction: column; gap: 8px;
      }
      .nb-note[hidden] { display: none; }
      .nb-note label { font: 650 10px/1 var(--font); letter-spacing: .1em; text-transform: uppercase; color: var(--text-dim); }
      .nb-note textarea {
        width: 100%; min-height: 90px; resize: vertical; box-sizing: border-box;
        background: var(--bg); color: var(--text); border: 1px solid var(--line-2);
        border-radius: 9px; padding: 9px 10px; font: 400 13.5px/1.45 var(--font);
      }
      .nb-note .acts { display: flex; justify-content: flex-end; gap: 8px; }
      .nb-note .acts button {
        height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--line-2);
        background: var(--surface-2); color: var(--text); font: 650 12px/1 var(--font); cursor: pointer;
      }
      .nb-note .acts button.primary { background: var(--accent); border-color: var(--accent); color: #061225; }
    </style>
    <div class="nb-wrap">
      <div class="nb">
        <button type="button" class="nb-books" id="nb-books" aria-expanded="false" aria-controls="nb-drawer">Books</button>
        <span class="nb-title" id="nb-title">—</span>
        <button type="button" class="edge" id="nb-back10" title="Back 10 pages">«</button>
        <button type="button" class="edge" id="nb-prev" title="Previous page">‹</button>
        <button type="button" class="nb-count" id="nb-count" aria-label="Jump to page">– / –</button>
        <button type="button" class="edge" id="nb-next" title="Next page">›</button>
        <button type="button" class="edge" id="nb-fwd10" title="Forward 10 pages">»</button>
        <button type="button" class="edge" id="nb-add" title="Add a page to this book">+</button>
        <button type="button" class="edge" id="nb-pages-btn" aria-expanded="false" aria-controls="nb-manage" title="Manage the pages of this book">Pages</button>
        <button type="button" class="edge" id="nb-note" aria-expanded="false" aria-controls="nb-note-pop" title="Notes on this page">Note</button>
        <button type="button" class="edge" id="nb-done" aria-pressed="false" title="Mark this page finished">Done</button>
        <button type="button" class="edge" id="nb-star" aria-pressed="false" title="Star this page">Star</button>
      </div>
      <div class="nb-drawer" id="nb-drawer" hidden></div>
      <div class="nb-drawer nb-manage" id="nb-manage" hidden></div>
      <div class="nb-note" id="nb-note-pop" hidden>
        <label for="nb-note-text">Note on this page</label>
        <textarea id="nb-note-text" placeholder="Something to remember about this page…"></textarea>
        <div class="acts">
          <button type="button" id="nb-note-cancel">Close</button>
          <button type="button" class="primary" id="nb-note-save">Save note</button>
        </div>
      </div>
    </div>`;

  const $ = (id) => el.querySelector('#' + id);
  const titleEl = $('nb-title'), countEl = $('nb-count');
  const prevBtn = $('nb-prev'), nextBtn = $('nb-next'), addBtn = $('nb-add');
  const doneBtn = $('nb-done'), starBtn = $('nb-star');
  const booksBtn = $('nb-books');
  const noteBtn = $('nb-note');
  const drawer = $('nb-drawer'), notePop = $('nb-note-pop'), noteText = $('nb-note-text');
  const manage = $('nb-manage');
  const pagesBtn = $('nb-pages-btn');

  function load() {
    if (loading) return loading;
    loading = fetch('/api/notebooks')
      .then((r) => (r.ok ? r.json() : {}))
      .then((d) => { books = (d && typeof d === 'object') ? d : {}; })
      .catch(() => { books = books || {}; })
      .finally(() => { loading = null; });
    return loading;
  }

  function rec(a = getActive()) {
    books = books || {};
    const mod = (books[a.module] = books[a.module] || { title: a.module, units: {} });
    const units = (mod.units = mod.units || {});
    const key = String(a.unit);
    if (!units[key]) {
      units[key] = { title: `Unit ${a.unit}`, page: 1,
        pages: [{ id: 1, name: 'Working', note: '', done: false, star: false }] };
    }
    const r = units[key];
    if (!Array.isArray(r.pages) || !r.pages.length) r.pages = [{ id: 1, name: 'Working', note: '', done: false, star: false }];
    return r;
  }

  // Serialized background sync: UI updates are 0ms optimistic, server reconciles when queue drains,
  // and errors revert + re-sync from /api/notebooks.
  function sync(action, extra = {}, onError = null) {
    pendingOps += 1;
    const a = getActive();
    const payload = { module: a.module, unit: String(a.unit), action, ...extra };
    syncChain = syncChain.then(async () => {
      try {
        const res = await fetch('/api/notebook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const serverDoc = await res.json();
        if (pendingOps === 1 && serverDoc && typeof serverDoc === 'object') {
          books = serverDoc;
          render();
          if (manage && !manage.hidden) renderManage();
        }
        return books;
      } catch (err) {
        if (onError) onError(err);
        await load();
        render();
        if (manage && !manage.hidden) renderManage();
        return books;
      } finally {
        pendingOps = Math.max(0, pendingOps - 1);
      }
    });
    return syncChain;
  }

  const pageIndex = (a = getActive()) => rec(a).pages.findIndex((p) => Number(p.id) === Number(a.page));

  let corrected = false;
  function render() {
    if (!books) return;
    const a = getActive();
    const r = rec(a);
    const idx = pageIndex(a);
    // a page id restored from localStorage may no longer exist (deleted, or from an older scheme):
    // open the page the notebook says you were on rather than a page that is not in the book
    if (!corrected && idx < 0) {
      corrected = true;
      const fallback = r.page && r.pages.some((p) => Number(p.id) === Number(r.page)) ? r.page : r.pages[0].id;
      open(a.module, a.unit, fallback);
      return;
    }
    const i = Math.max(0, idx);
    const page = r.pages[i] || r.pages[0];
    const mod = books?.[a.module];

    countEl.textContent = `${i + 1} / ${r.pages.length}`;
    prevBtn.disabled = i <= 0;
    nextBtn.disabled = i >= r.pages.length - 1;
    doneBtn.setAttribute('aria-pressed', String(!!page?.done));
    starBtn.setAttribute('aria-pressed', String(!!page?.star));
    if (document.activeElement !== noteText) noteText.value = page?.note || '';

    countEl.title = page
      ? `${page.name || 'Page ' + (i + 1)}${page.note ? ' — ' + page.note : ''}${page.done ? ' (done)' : ''}`
      : '';
    // the bar is the only title: the unit, its name, and where you are in the book
    titleEl.textContent = `${a.module} U${a.unit} · ${r.title || mod?.title || ''}`;
    titleEl.title = page?.note ? `${page.name || 'Page ' + (i + 1)} — ${page.note}` : (page?.name || '');
  }

  function renderDrawer() {
    const frag = document.createDocumentFragment();
    const a = getActive();
    for (const [mod, entry] of Object.entries(books || {})) {
      const h = document.createElement('h4');
      h.textContent = entry.title || mod;
      frag.appendChild(h);
      for (const [unit, u] of Object.entries(entry.units || {})) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'row';
        row.setAttribute('aria-current', String(mod === a.module && String(unit) === String(a.unit)));
        const done = (u.pages || []).filter((p) => p.done).length;
        row.innerHTML = `<span class="u">U${unit}</span><span class="t">${u.title || 'Unit ' + unit}</span>
          <span class="n">${(u.pages || []).length}p</span>
          <span class="dots">${(u.pages || []).slice(0, 8).map((p) => `<span class="d${p.done ? ' on' : ''}"></span>`).join('')}</span>`;
        row.title = `${u.title || unit} — ${(u.pages || []).length} pages${done ? `, ${done} done` : ''}`;
        row.addEventListener('click', () => {
          closePanels();
          open(mod, unit, u.page || (u.pages?.[0]?.id ?? 1));
        });
        frag.appendChild(row);
      }
    }
    if (!frag.childNodes.length) {
      const p = document.createElement('div');
      p.className = 'row';
      p.textContent = 'No notebooks yet.';
      frag.appendChild(p);
    }
    drawer.replaceChildren(frag);
  }

  const closePanels = () => {
    drawer.hidden = true;
    notePop.hidden = true;
    if (manage) manage.hidden = true;
    booksBtn.setAttribute('aria-expanded', 'false');
    pagesBtn?.setAttribute('aria-expanded', 'false');
    noteBtn?.setAttribute('aria-expanded', 'false');
  };

  // ---- page management: rename, duplicate, delete (delete keeps a copy in data/ink-trash) ------
  function renderManage() {
    const a = getActive();
    const r = rec(a);
    const frag = document.createDocumentFragment();
    const head = document.createElement('h4');
    head.textContent = `${a.module} U${a.unit} — ${r.pages.length} page${r.pages.length === 1 ? '' : 's'}`;
    frag.appendChild(head);
    r.pages.forEach((pg, n) => {
      const row = document.createElement('div');
      row.className = 'prow';
      const nm = document.createElement('span'); nm.className = 'pn'; nm.textContent = String(n + 1);
      const input = document.createElement('input');
      input.value = pg.name || `Page ${n + 1}`;
      input.setAttribute('aria-label', `Name of page ${n + 1}`);
      input.addEventListener('change', () => {
        const prev = pg.name;
        pg.name = input.value;
        render();
        sync('rename', { id: pg.id, value: input.value }, () => { pg.name = prev; });
      });
      const dup = document.createElement('button');
      dup.type = 'button'; dup.textContent = 'Copy';
      dup.title = 'Duplicate this page (and its writing)';
      dup.addEventListener('click', async () => {
        saveNote();
        await sync('duplicate', { id: pg.id });
        const r2 = rec(); render(); renderManage();
        open(a.module, a.unit, r2.pages[r2.pages.length - 1].id);
      });
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'danger'; del.textContent = 'Delete';
      del.title = 'Delete this page — a copy is kept in data/ink-trash';
      // Two deliberate clicks, never a native confirm(): a dialog can be answered by a stray keystroke
      // or swallowed entirely, and this button is the one control in the app that removes work.
      del.addEventListener('click', () => {
        if (r.pages.length <= 1) { del.textContent = 'Last page'; return; }
        if (del.dataset.armed !== '1') {
          del.dataset.armed = '1';
          del.textContent = `Delete p${n + 1}?`;
          clearTimeout(del._t);
          del._t = setTimeout(() => { del.dataset.armed = ''; del.textContent = 'Delete'; }, 4000);
          return;
        }
        clearTimeout(del._t);
        saveNote();
        // Optimistic instant delete + page switch without blocking on network
        const prevPages = r.pages.slice();
        const prevPage = r.page;
        const removeIdx = r.pages.findIndex((p) => Number(p.id) === Number(pg.id));
        if (removeIdx < 0) return;
        r.pages.splice(removeIdx, 1);
        const nextActive = r.pages[Math.min(removeIdx, r.pages.length - 1)]?.id ?? r.pages[0]?.id ?? 1;
        r.page = nextActive;
        render();
        renderManage();
        open(a.module, a.unit, nextActive);
        sync('delete', { id: pg.id, confirm: true }, () => {
          r.pages = prevPages;
          r.page = prevPage;
        });
      });
      row.append(nm, input, dup, del);
      frag.appendChild(row);
    });
    manage.replaceChildren(frag);
  }

  pagesBtn?.addEventListener('click', () => {
    const show = manage.hidden;
    closePanels();
    if (show) { renderManage(); manage.hidden = false; pagesBtn.setAttribute('aria-expanded', 'true'); }
  });

  function goToPage(targetId) {
    saveNote();
    const a = getActive();
    const r = rec(a);
    r.page = targetId;
    open(a.module, a.unit, targetId);
  }

  function addPageOptimistic() {
    saveNote();
    const a = getActive();
    const r = rec(a);
    const newId = Math.max(0, ...r.pages.map((p) => Number(p.id) || 0)) + 1;
    const newPage = { id: newId, name: `Page ${r.pages.length + 1}`, note: '', done: false, star: false };
    const prevPage = r.page;
    r.pages.push(newPage);
    r.page = newId;
    render();
    open(a.module, a.unit, newId);
    sync('add', {}, () => {
      const idx = r.pages.indexOf(newPage);
      if (idx >= 0) r.pages.splice(idx, 1);
      r.page = prevPage;
    });
  }

  prevBtn.addEventListener('click', () => {
    const a = getActive(); const r = rec(a); const i = pageIndex(a);
    if (i > 0) goToPage(r.pages[i - 1].id);
  });
  nextBtn.addEventListener('click', () => {
    const a = getActive(); const r = rec(a); const i = pageIndex(a);
    if (i < r.pages.length - 1) goToPage(r.pages[i + 1].id);
    else addPageOptimistic();
  });

  /* ---- jump to a page by typing it, and hold the arrows to skip ------------------------- */
  function jumpToPage() {
    const a = getActive();
    const r = rec(a);
    if (countEl.tagName === 'INPUT') return;
    const box = document.createElement('input');
    box.type = 'number';
    box.min = '1';
    box.max = String(r.pages.length);
    box.value = String(pageIndex(a) + 1);
    box.inputMode = 'numeric';
    box.className = 'nb-jump';
    box.setAttribute('aria-label', 'Go to page');
    countEl.replaceWith(box);
    box.focus();
    box.select();
    let done = false;
    const finish = (go) => {
      if (done) return;
      done = true;
      const n = Number(box.value);
      box.replaceWith(countEl);
      if (go && Number.isFinite(n) && n >= 1 && n <= r.pages.length) {
        goToPage(r.pages[n - 1].id);
      }
      render();
    };
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    box.addEventListener('blur', () => finish(true));
  }
  countEl.addEventListener('click', jumpToPage);
  countEl.style.cursor = 'pointer';
  countEl.title = 'Tap to type a page number';

  // ±10 jumps, delegated so a rebuilt bar keeps working
  el.addEventListener('pointerdown', (e) => {
    const jump = e.target.closest('#nb-fwd10, #nb-back10');
    if (!jump) return;
    const a = getActive();
    const r = rec(a);
    const step = jump.id === 'nb-fwd10' ? 10 : -10;
    const i = Math.min(r.pages.length - 1, Math.max(0, pageIndex(a) + step));
    if (r.pages[i]) goToPage(r.pages[i].id);
  }, { passive: true });

  addBtn.addEventListener('click', addPageOptimistic);
  doneBtn.addEventListener('click', () => {
    const a = getActive();
    const page = rec(a).pages[pageIndex(a)];
    if (!page) return;
    const prev = !!page.done;
    const next = !prev;
    page.done = next;
    render();
    sync('done', { id: a.page, value: next }, () => { page.done = prev; });
  });
  starBtn.addEventListener('click', () => {
    const a = getActive();
    const page = rec(a).pages[pageIndex(a)];
    if (!page) return;
    const prev = !!page.star;
    const next = !prev;
    page.star = next;
    render();
    sync('star', { id: a.page, value: next }, () => { page.star = prev; });
  });

  booksBtn.addEventListener('click', () => {
    const openNow = drawer.hidden;
    closePanels();
    if (openNow) { renderDrawer(); drawer.hidden = false; booksBtn.setAttribute('aria-expanded', 'true'); }
  });

  // ---- notes ---------------------------------------------------------------------------------
  let noteDirty = false;
  noteText.addEventListener('input', () => { noteDirty = true; });
  function saveNote() {
    if (!noteDirty) return Promise.resolve();
    noteDirty = false;
    const a = getActive();
    const page = rec(a).pages[pageIndex(a)];
    const val = noteText.value;
    const prev = page ? page.note : '';
    if (page) page.note = val;
    render();
    return sync('note', { id: a.page, value: val }, () => { if (page) page.note = prev; });
  }
  noteBtn.addEventListener('click', () => {
    const show = notePop.hidden;
    closePanels();
    if (show) {
      notePop.hidden = false;
      noteBtn.setAttribute('aria-expanded', 'true');
      noteText.focus();
    }
  });
  $('nb-note-cancel').addEventListener('click', () => { saveNote(); closePanels(); noteBtn.focus(); });
  $('nb-note-save').addEventListener('click', () => { saveNote(); closePanels(); noteBtn.focus(); });

  // Escape closes open notebook popovers and restores focus to the trigger
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!notePop.hidden) { e.preventDefault(); e.stopPropagation(); saveNote(); closePanels(); noteBtn.focus(); }
    else if (!drawer.hidden) { e.preventDefault(); e.stopPropagation(); closePanels(); booksBtn.focus(); }
    else if (manage && !manage.hidden) { e.preventDefault(); e.stopPropagation(); closePanels(); pagesBtn?.focus(); }
  });

  // clicking outside closes the drawer / note
  document.addEventListener('pointerdown', (e) => {
    if (!el.contains(e.target)) closePanels();
  }, { passive: true });

  // remember which page of a unit you were on, so opening the book resumes there
  let pageTimer = null;
  let pendingSetPage = null;

  function flushSetPage(useBeacon = false) {
    if (!pendingSetPage) return;
    clearTimeout(pageTimer);
    pageTimer = null;
    const payload = pendingSetPage;
    pendingSetPage = null;
    if (useBeacon) {
      const body = JSON.stringify(payload);
      if (typeof navigator.sendBeacon === 'function') {
        try {
          if (navigator.sendBeacon('/api/notebook', new Blob([body], { type: 'application/json' }))) return;
        } catch {}
      }
      fetch('/api/notebook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
      return;
    }
    sync('setPage', { module: payload.module, unit: payload.unit, id: payload.id });
  }

  window.addEventListener('pagehide', () => flushSetPage(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSetPage(true);
  });

  window.addEventListener('study:unit-change', () => {
    render();
    const a = getActive();
    rec(a).page = a.page;
    pendingSetPage = { module: a.module, unit: String(a.unit), action: 'setPage', id: a.page };
    clearTimeout(pageTimer);
    pageTimer = setTimeout(() => flushSetPage(false), 600);
  });
  window.addEventListener('study:page', () => { render(); });

  const api = {
    refresh: () => load().then(render),
    render,
    get books() { return books; },
    openBook: (module, unit, pageId) => {
      if (pageId != null) {
        open(module, unit, pageId);
        if (!books) load().then(render);
        return;
      }
      (books ? Promise.resolve(books) : load()).then(() => open(module, unit, pageId));
    },
    nextPage: () => {
      const a = getActive(); const r = rec(a); const i = pageIndex(a);
      if (i < r.pages.length - 1) goToPage(r.pages[i + 1].id);
      else addPageOptimistic();
    },
    prevPage: () => {
      const a = getActive(); const r = rec(a); const i = pageIndex(a);
      if (i > 0) goToPage(r.pages[i - 1].id);
    },
  };

  if (books) render();
  else load().then(() => { render(); });
  return api;
}

export default mountNotebooks;
