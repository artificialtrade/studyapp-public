// The unit book, rendered and annotated.
//
// PDF.js draws the real page into a canvas; a committed annotation layer (.bv-ink-base) and an
// active/live overlay layer (.bv-ink) sit exactly on top of it so marking the workbook is O(1)
// per frame. Annotation points are stored as fractions of the page box (0..1) so they survive
// zoom, rotation and reload. One annotation file per book page: data/annot/<fileId>-<page>.json.
//
// Fingers scroll/pinch the book; Apple Pencil annotates. At 100% (fit) the whole page is visible.
//
// mountBookView(el, {onPageChange}) -> {load, goTo, next, prev, pageInfo, annotationCount}

let pdfjs = null;
let enginePromise = null;
function engine() {
  if (!enginePromise) {
    enginePromise = import('/src/vendor/pdf.min.mjs').then((lib) => {
      pdfjs = lib;
      pdfjs.GlobalWorkerOptions.workerSrc = '/src/vendor/pdf.worker.min.mjs';
      return pdfjs;
    });
  }
  return enginePromise;
}
// Pre-warm PDF.js + worker on module load (non-blocking)
engine().catch(() => { enginePromise = null; });

const INKS = ['#14181f', '#dc2626', '#2f6fed', '#16a34a', '#f5c945', '#ff9ecd'];
const HL_COLORS = ['#f5c945', '#7ee787', '#ff9ecd', '#7cc4ff'];
const DOC_CACHE_MAX = 4;
const PAGE_CACHE_MAX_PIXELS = 28_000_000;   // ~112 MB RGBA ceiling across cached PDF canvases
const PAGE_CACHE_MAX_ENTRIES = 12;
const MAX_CANVAS_PIXELS = 16_777_216;       // Safe iPadOS Safari backing-store ceiling (4096^2)
const ANNOT_CACHE_MAX = 80;
const HIGHLIGHTER_ALPHA = 0.44;
const ERASER_RADIUS = 0.022;                // In width-normalized isotropic page units
const PEN_GRACE_MS = 450;                   // Crisp post-pen palm-rejection grace window
const PALM_LONG_GRACE_MS = 1200;            // Extended grace specifically for large palm contacts
const PALM_CONTACT_PX = 40;
const RETRO_CANCEL_MS = 140;                // Cancel accidental touch-start if pen lands right after

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const round4 = (n) => Math.round(n * 10000) / 10000;
const round3 = (n) => Math.round(n * 1000) / 1000;

// ---- Pure, testable algorithms -----------------------------------------------------------------

/**
 * 2D One-Euro filter (Casiez et al.) in isotropic virtual 1000-unit space.
 * Ultra-low lag at high writing speeds; zero tremor/jitter at slow speeds.
 */
export class OneEuroFilter {
  constructor(minCutoff = 2.0, beta = 0.018, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }

  reset() {
    this.lastT = null;
    this.x = 0;
    this.y = 0;
    this.dx = 0;
    this.dy = 0;
  }

  static _alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(x, y, tSec) {
    if (this.lastT === null) {
      this.lastT = tSec;
      this.x = x;
      this.y = y;
      this.dx = 0;
      this.dy = 0;
      return [x, y];
    }
    const rawDt = tSec - this.lastT;
    const dt = clamp(Number.isFinite(rawDt) && rawDt > 0 ? rawDt : 0.004, 0.001, 0.1);
    this.lastT = tSec;

    const aD = OneEuroFilter._alpha(this.dCutoff, dt);
    const edx = (x - this.x) / dt;
    const edy = (y - this.y) / dt;
    this.dx += aD * (edx - this.dx);
    this.dy += aD * (edy - this.dy);

    const speed = Math.hypot(this.dx, this.dy);
    const cutoff = this.minCutoff + this.beta * speed;
    const a = OneEuroFilter._alpha(cutoff, dt);
    this.x += a * (x - this.x);
    this.y += a * (y - this.y);
    return [this.x, this.y];
  }
}

/**
 * LRU cache bounded by BOTH total canvas pixels and entry count.
 * Actively zeroes evicted canvases so WebKit releases IOSurface GPU memory immediately.
 */
export class PixelLruCache {
  constructor(maxPixels = PAGE_CACHE_MAX_PIXELS, maxEntries = PAGE_CACHE_MAX_ENTRIES) {
    this.maxPixels = maxPixels;
    this.maxEntries = maxEntries;
    this._map = new Map();
    this._pixels = 0;
  }

  get pixels() { return this._pixels; }
  get size() { return this._map.size; }

  has(key) { return this._map.has(key); }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    this._map.delete(key);
    this._map.set(key, entry);
    return entry;
  }

  set(key, entry) {
    const px = Math.max(0, (entry.width || 0) * (entry.height || 0));
    if (px <= 0 || px > this.maxPixels) return false;
    if (this._map.has(key)) this.delete(key);
    while ((this._pixels + px > this.maxPixels || this._map.size >= this.maxEntries) && this._map.size > 0) {
      const oldestKey = this._map.keys().next().value;
      this.delete(oldestKey);
    }
    this._map.set(key, { ...entry, pixels: px });
    this._pixels += px;
    return true;
  }

  delete(key) {
    const old = this._map.get(key);
    if (!old) return false;
    this._map.delete(key);
    this._pixels = Math.max(0, this._pixels - (old.pixels || 0));
    if (old.canvas) {
      try { old.canvas.width = 0; old.canvas.height = 0; } catch { /* ignore */ }
    }
    return true;
  }

  deleteByPrefix(prefix) {
    for (const key of [...this._map.keys()]) {
      if (key.startsWith(prefix)) this.delete(key);
    }
  }

  clear() {
    for (const key of [...this._map.keys()]) this.delete(key);
  }
}

/**
 * Safe backing-store DPR capped at 2x and bounded so canvas pixels never exceed Safari's safe limit.
 */
export function calcRenderDpr(cssW, cssH, deviceDpr = 1, maxPixels = MAX_CANVAS_PIXELS) {
  const baseDpr = clamp(Number(deviceDpr) || 1, 1, 2);
  const area = Math.max(1, cssW * cssH);
  const capDpr = Math.sqrt(maxPixels / area);
  return Math.max(0.5, Math.min(baseDpr, capDpr));
}

function pointToSegDistSq(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-12) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1);
  const cx = ax + t * abx;
  const cy = ay + t * aby;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

function orient2d(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);
  if ((o1 > 0 && o2 < 0 || o1 < 0 && o2 > 0) && (o3 > 0 && o4 < 0 || o3 < 0 && o4 > 0)) return true;
  return false;
}

/**
 * Exact squared distance between two 2D line segments AB and CD (for continuous swept capsule eraser).
 */
export function segmentDistSq(ax, ay, bx, by, cx, cy, dx, dy) {
  if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegDistSq(ax, ay, cx, cy, dx, dy),
    pointToSegDistSq(bx, by, cx, cy, dx, dy),
    pointToSegDistSq(cx, cy, ax, ay, bx, by),
    pointToSegDistSq(dx, dy, ax, ay, bx, by),
  );
}

const strokeBBoxCache = new WeakMap();
function getStrokeBBox(s) {
  let box = strokeBBoxCache.get(s);
  if (box) return box;
  const pts = s.pts;
  if (!pts || !pts.length) {
    box = [0, 0, 0, 0];
    strokeBBoxCache.set(s, box);
    return box;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0], y = pts[i][1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const pad = (s.w || 0.0045) * 0.65;
  box = [minX - pad, minY - pad, maxX + pad, maxY + pad];
  strokeBBoxCache.set(s, box);
  return box;
}

// ---- Smooth Stroke Rendering (Ribbon Pen + Single-Pass Highlighter) ----------------------------

function pressureRadius(baseR, p, velocityNorm) {
  const pr = Number.isFinite(p) ? clamp(p, 0.05, 1) : 0.5;
  const pFactor = 0.44 + 0.84 * Math.pow(pr, 0.72);
  const vFactor = 1 - 0.14 * clamp(velocityNorm, 0, 1);
  return Math.max(0.6, baseR * pFactor * vFactor);
}

/**
 * Renders a pen stroke as a single seamless filled variable-width ribbon (zero overlap beads).
 * Supports both legacy [[x, y], ...] and pressure-aware [[x, y, p], ...] points.
 */
function paintPenRibbon(ctx, pts, baseW, w, h, color, predicted = null) {
  const nMain = pts.length;
  const nPred = predicted ? predicted.length : 0;
  const total = nMain + nPred;
  if (total === 0) return;

  const baseR = Math.max(0.75, ((baseW || 0.0045) * w) * 0.5);
  ctx.save();
  ctx.fillStyle = color || '#14181f';

  const getPt = (idx) => (idx < nMain ? pts[idx] : predicted[idx - nMain]);

  if (total === 1) {
    const p0 = getPt(0);
    const r = pressureRadius(baseR, p0[2], 0);
    ctx.beginPath();
    ctx.arc(p0[0] * w, p0[1] * h, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  // Evaluate smooth quadratic midpoint centerline samples in pixel space
  const sx = [];
  const sy = [];
  const sr = [];

  const pushSample = (px, py, r) => {
    const len = sx.length;
    if (len > 0) {
      const dx = px - sx[len - 1];
      const dy = py - sy[len - 1];
      if (dx * dx + dy * dy < 0.25) return; // dedupe sub-half-pixel duplicates
    }
    sx.push(px);
    sy.push(py);
    sr.push(r);
  };

  // Precompute per-vertex smoothed radii (pressure + gentle spacing velocity + start/end taper)
  const vr = new Float32Array(total);
  const maxRefStep = Math.max(8, w * 0.035);
  for (let i = 0; i < total; i++) {
    const cur = getPt(i);
    let step = 0;
    if (i > 0) {
      const prev = getPt(i - 1);
      step = Math.hypot((cur[0] - prev[0]) * w, (cur[1] - prev[1]) * h);
    }
    let r = pressureRadius(baseR, cur[2], step / maxRefStep);
    // Natural Apple Notes nib taper at entry/exit for multi-point strokes
    if (total >= 4) {
      if (i < 3) r *= 0.52 + 0.48 * ((i + 1) / 3);
      else if (i >= total - 3) r *= 0.52 + 0.48 * ((total - i) / 3);
    }
    vr[i] = r;
  }

  const p0 = getPt(0);
  pushSample(p0[0] * w, p0[1] * h, vr[0]);

  if (total === 2) {
    const p1 = getPt(1);
    pushSample(p1[0] * w, p1[1] * h, vr[1]);
  } else {
    for (let i = 1; i < total; i++) {
      const a = getPt(i - 1);
      const b = getPt(i);
      const ax = a[0] * w, ay = a[1] * h;
      const bx = b[0] * w, by = b[1] * h;
      const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5;
      const ra = vr[i - 1], rb = vr[i];
      const rMid = (ra + rb) * 0.5;

      let px0, py0, r0;
      if (i === 1) {
        px0 = ax; py0 = ay; r0 = ra;
      } else {
        const prev = getPt(i - 2);
        px0 = (prev[0] * w + ax) * 0.5;
        py0 = (prev[1] * h + ay) * 0.5;
        r0 = (vr[i - 2] + ra) * 0.5;
      }

      const spanLen = Math.hypot(ax - px0, ay - py0) + Math.hypot(mx - ax, my - ay);
      const steps = Math.min(8, Math.max(1, Math.ceil(spanLen / Math.max(3, baseR * 1.6))));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const qx = u * u * px0 + 2 * u * t * ax + t * t * mx;
        const qy = u * u * py0 + 2 * u * t * ay + t * t * my;
        const qr = u * u * r0 + 2 * u * t * ra + t * t * rMid;
        pushSample(qx, qy, qr);
      }
    }
    const last = getPt(total - 1);
    pushSample(last[0] * w, last[1] * h, vr[total - 1]);
  }

  const m = sx.length;
  if (m === 1) {
    ctx.beginPath();
    ctx.arc(sx[0], sy[0], sr[0], 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  // Compute left/right contour normals (with fallback tangent for sharp hairpin turns)
  const lx = new Float32Array(m);
  const ly = new Float32Array(m);
  const rx = new Float32Array(m);
  const ry = new Float32Array(m);
  let startAngle = 0;
  let endAngle = 0;
  let prevTx = 1;
  let prevTy = 0;

  for (let i = 0; i < m; i++) {
    let tx, ty;
    if (i === 0) {
      tx = sx[1] - sx[0];
      ty = sy[1] - sy[0];
    } else if (i === m - 1) {
      tx = sx[m - 1] - sx[m - 2];
      ty = sy[m - 1] - sy[m - 2];
    } else {
      tx = sx[i + 1] - sx[i - 1];
      ty = sy[i + 1] - sy[i - 1];
    }
    let len = Math.hypot(tx, ty);
    if (len < 1e-4 && i > 0) {
      tx = sx[i] - sx[i - 1];
      ty = sy[i] - sy[i - 1];
      len = Math.hypot(tx, ty);
    }
    if (len >= 1e-4) {
      tx /= len;
      ty /= len;
      prevTx = tx;
      prevTy = ty;
    } else {
      tx = prevTx;
      ty = prevTy;
    }
    const nx = -ty;
    const ny = tx;
    const r = sr[i];
    lx[i] = sx[i] + nx * r;
    ly[i] = sy[i] + ny * r;
    rx[i] = sx[i] - nx * r;
    ry[i] = sy[i] - ny * r;
    if (i === 0) startAngle = Math.atan2(ny, nx);
    if (i === m - 1) endAngle = Math.atan2(ny, nx);
  }

  // Emit ONE closed path with round start/end caps
  ctx.beginPath();
  ctx.moveTo(lx[0], ly[0]);
  for (let i = 1; i < m; i++) ctx.lineTo(lx[i], ly[i]);
  ctx.arc(sx[m - 1], sy[m - 1], sr[m - 1], endAngle, endAngle + Math.PI, true);
  for (let i = m - 2; i >= 0; i--) ctx.lineTo(rx[i], ry[i]);
  ctx.arc(sx[0], sy[0], sr[0], startAngle + Math.PI, startAngle, true);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Draws a highlighter stroke as ONE continuous quadratic path at alpha = 1.0 (zero self-darkening).
 * Caller handles uniform translucency via CSS opacity + multiply (live) or single-pass drawImage (commit).
 */
function paintHighlighterSolid(ctx, pts, baseW, w, h, color, predicted = null) {
  const nMain = pts.length;
  const nPred = predicted ? predicted.length : 0;
  const total = nMain + nPred;
  if (total === 0) return;

  const lineW = Math.max(2, (baseW || 0.022) * w);
  const getPt = (idx) => (idx < nMain ? pts[idx] : predicted[idx - nMain]);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.strokeStyle = color || '#f5c945';
  ctx.fillStyle = color || '#f5c945';
  ctx.lineWidth = lineW;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const p0 = getPt(0);
  if (total === 1) {
    ctx.beginPath();
    ctx.arc(p0[0] * w, p0[1] * h, lineW * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(p0[0] * w, p0[1] * h);
  if (total === 2) {
    const p1 = getPt(1);
    ctx.lineTo(p1[0] * w, p1[1] * h);
  } else {
    for (let i = 1; i < total; i++) {
      const a = getPt(i - 1);
      const b = getPt(i);
      const ax = a[0] * w, ay = a[1] * h;
      const mx = (ax + b[0] * w) * 0.5;
      const my = (ay + b[1] * h) * 0.5;
      ctx.quadraticCurveTo(ax, ay, mx, my);
    }
    const last = getPt(total - 1);
    ctx.lineTo(last[0] * w, last[1] * h);
  }
  ctx.stroke();
  ctx.restore();
}

// ---- Idle callback helper (safe Safari fallback) -----------------------------------------------
const scheduleIdle = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
  ? (fn) => window.requestIdleCallback(fn, { timeout: 350 })
  : (fn) => setTimeout(fn, 110);

const cancelIdle = typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function'
  ? (id) => window.cancelIdleCallback(id)
  : (id) => clearTimeout(id);

// ---- Main Component ----------------------------------------------------------------------------

export function mountBookView(el, opts = {}) {
  el.innerHTML = `
    <style>
      .bv { display:grid; grid-template-rows:auto minmax(0,1fr); height:100%; min-height:0; }
      .bv-bar button[data-bv-tool] { min-width:30px; }
      .bv-bar::-webkit-scrollbar { display:none; }
      .bv-bar { display:flex; flex-wrap:wrap; align-items:center; gap:3px; padding:3px 5px;
                border-bottom:1px solid var(--line); background:var(--surface);
                font:600 11.5px/1 var(--font); color:var(--text-muted); }
      .bv-bar button { min-width:22px; min-height:24px; padding:0 5px; border-radius:6px;
                       border:1px solid var(--line-2); background:var(--surface-2); color:var(--text-muted);
                       font:650 11.5px var(--font); cursor:pointer;
                       transition:background-color var(--fast) var(--ease), color var(--fast) var(--ease); }
      .bv-bar button:hover { background:var(--surface-3); color:var(--text); }
      .bv-bar button:disabled { opacity:.35; }
      .bv-bar button[aria-pressed="true"] { background:var(--accent-soft); border-color:var(--accent-line); color:#dfeaff; }
      .bv-bar .sp { flex:0 0 auto; min-width:48px; text-align:center; font-family:var(--mono); font-size:10.5px;
                    color:var(--text-dim); font-variant-numeric:tabular-nums; background:transparent; border:0; }
      .bv-jump { width:66px; height:30px; text-align:center; font-family:var(--mono); font-size:12px;
                 border:1px solid var(--accent-line); border-radius:7px; background:var(--surface-3, #0f1520);
                 color:var(--text, #eaf0ff); }
      .bv-bar .grp { display:inline-flex; align-items:center; gap:2px; padding-left:4px;
                     margin-left:1px; border-left:1px solid var(--line-2); }
      .bv-bar .zoom { font-family:var(--mono); font-size:10px; min-width:34px; text-align:center; color:var(--text-dim); }
      .bv-bar .sw { width:14px; height:14px; min-width:14px; border-radius:50%; padding:0;
                    border:1px solid rgba(255,255,255,.25); }
      .bv-bar .sw[aria-pressed="true"] { box-shadow:0 0 0 2px var(--surface), 0 0 0 3.5px var(--accent); }
      .bv-bar .fade { position:sticky; right:0; flex:0 0 14px; width:14px; margin-left:-14px; align-self:stretch;
                      pointer-events:none; background:linear-gradient(to right, rgba(0,0,0,0), var(--surface-2)); }
      .bv-stage { position:relative; height:100%; min-height:0; overflow:auto; background:#eef1f6;
                  -webkit-overflow-scrolling:touch; touch-action:pan-x pan-y;
                  display:flex; justify-content:center; align-items:flex-start; padding:8px; }
      .bv-page { position:relative; margin:auto; flex:0 0 auto; transform-origin:0 0; isolation:isolate; }
      .bv-page canvas { display:block; box-shadow:0 4px 18px rgba(8,12,20,.18); border-radius:3px; }
      .bv-page .bv-ink-base { box-shadow:none; position:absolute; inset:0; pointer-events:none;
                              z-index:2; border-radius:3px; mix-blend-mode:multiply; }
      .bv-page .bv-ink { box-shadow:none; position:absolute; inset:0; touch-action:none; cursor:crosshair;
                         z-index:3; border-radius:3px; user-select:none; -webkit-user-select:none;
                         -webkit-touch-callout:none; }
      .bv-page .bv-ink.is-pen { mix-blend-mode:multiply; opacity:1; }
      .bv-page .bv-ink.is-hl { mix-blend-mode:multiply; opacity:${HIGHLIGHTER_ALPHA}; }
      .bv-msg { position:absolute; inset:0; display:grid; place-content:center; color:#5b6675;
                font:600 12.5px var(--font); text-align:center; padding:16px; }
      .bv-load { opacity:.55; transition:opacity 140ms ease-out; }
      .bv-note { position:absolute; left:8px; right:8px; top:40px; z-index:6;
                 background:var(--surface); border:1px solid var(--line-2); border-radius:12px;
                 box-shadow:0 18px 44px rgba(0,0,0,.5); padding:10px; display:flex; flex-direction:column; gap:8px; }
      .bv-note[hidden] { display:none; }
      .bv-note label { font:650 10px/1 var(--font); letter-spacing:.1em; text-transform:uppercase; color:var(--text-dim); }
      .bv-note textarea { width:100%; min-height:80px; resize:vertical; box-sizing:border-box;
        background:var(--bg); color:var(--text); border:1px solid var(--line-2); border-radius:9px;
        padding:9px 10px; font:400 13px/1.45 var(--font); }
      .bv-note .acts { display:flex; justify-content:flex-end; gap:8px; }
      .bv-note .acts button { height:30px; padding:0 11px; border-radius:8px; border:1px solid var(--line-2);
        background:var(--surface-2); color:var(--text); font:650 12px/1 var(--font); cursor:pointer; }
      .bv-note .acts button.primary { background:var(--accent); border-color:var(--accent); color:#061225; }
    </style>
    <div class="bv">
      <div class="bv-bar">
        <button type="button" id="bv-back10" title="Back 10 pages">«</button>
        <button type="button" id="bv-prev" title="Previous page">‹</button>
        <button type="button" class="sp" id="bv-count" aria-label="Jump to page">—</button>
        <button type="button" id="bv-next" title="Next page">›</button>
        <button type="button" id="bv-fwd10" title="Forward 10 pages">»</button>
        <span class="grp">
          <button type="button" data-bv-tool="pen" aria-pressed="true" title="Mark the book">Pen</button>
          <button type="button" data-bv-tool="highlighter" aria-pressed="false" title="Highlight the book">High</button>
          <button type="button" data-bv-tool="eraser" aria-pressed="false" title="Erase marks">Erase</button>
        </span>
        <span class="grp" id="bv-colors"></span>
        <span class="grp">
          <button type="button" id="bv-undo" title="Undo the last mark">Undo</button>
        </span>
        <button type="button" class="zoom" id="bv-zoomout" title="Zoom out">−</button>
        <button type="button" class="zoom" id="bv-zoom" title="Tap to reset the zoom">100%</button>
        <button type="button" class="zoom" id="bv-zoomin" title="Zoom in">+</button>
        <button type="button" id="bv-fit" title="Fit the page / fit the width">Fit</button>
        <button type="button" id="bv-full" title="Full screen the book">Full</button>
        <span class="grp">
          <button type="button" id="bv-mark" aria-pressed="false" title="Bookmark this book page">Mark</button>
          <button type="button" id="bv-note" aria-expanded="false" aria-controls="bv-note-pop" title="Note on this book page">Note</button>
        </span>
        <span class="fade" aria-hidden="true"></span>
      </div>
      <div class="bv-note" id="bv-note-pop" hidden>
        <label for="bv-note-text">Note on this book page</label>
        <textarea id="bv-note-text" placeholder="What matters on this page…"></textarea>
        <div class="acts">
          <button type="button" id="bv-note-close">Close</button>
          <button type="button" class="primary" id="bv-note-save">Save note</button>
        </div>
      </div>
      <div class="bv-stage" id="bv-stage">
        <div class="bv-msg" id="bv-msg" role="status" aria-live="polite">Open a unit to read it here.</div>
      </div>
    </div>`;

  const stage = el.querySelector('#bv-stage');
  const count = el.querySelector('#bv-count');
  const prevBtn = el.querySelector('#bv-prev');
  const nextBtn = el.querySelector('#bv-next');
  const fitBtn = el.querySelector('#bv-fit');
  const zoomLabel = el.querySelector('#bv-zoom');
  const msg = el.querySelector('#bv-msg');
  const colorsEl = el.querySelector('#bv-colors');

  const docCache = new Map();            // fileId -> PDFDocumentProxy (LRU, max 4)
  const pageCache = new PixelLruCache(PAGE_CACHE_MAX_PIXELS, PAGE_CACHE_MAX_ENTRIES);
  const annotCache = new Map();          // `${fileId}:${pageNo}` -> { strokes, note, bookmarked }
  const annotInFlight = new Map();       // `${fileId}:${pageNo}` -> Promise (dedupe prefetch + load)

  let doc = null;
  let pageNo = 1;
  let fit = 'page';
  let zoom = 1;
  let renderedZoom = 1;                  // Zoom of the currently displayed PDF canvas bitmap
  let renderedKey = '';                  // `${fileId}:${pageNo}` currently displayed on canvas
  let renderedCssW = 0;
  let renderedCssH = 0;

  let pageEl = null;                     // .bv-page wrapper
  let canvas = null;                     // PDF page bitmap
  let baseCanvas = null;                 // Committed annotations (cached offscreen/base layer)
  let overlay = null;                    // Active stroke + predicted tip + hover/eraser cursor
  let baseCtx = null;
  let liveCtx = null;
  let overlayRect = null;                // Cached DOMRect (NEVER refreshed inside pointermove loop)

  // Palm rejection state
  let activePenId = null;
  let lastPenAt = -Infinity;
  let lastPenHoverAt = -Infinity;

  // Render & prefetch scheduling
  let renderSeq = 0;
  let renderTask = null;
  let prefetchRenderTask = null;
  let prefetchIdleId = 0;
  let prefetchTimer = 0;
  let prefetchToken = 0;
  let liveRaf = 0;
  let currentId = null;
  let loadSeq = 0;
  let activeLoadingTask = null;
  let inFlight = null;
  let needsRender = false;
  let lastStageW = 0;
  let lastStageH = 0;

  // Annotation state
  let strokes = [];                      // [{tool, color, w, pts:[[x,y] or [x,y,p], ...]}]
  let note = '';
  let bookmarked = false;
  let renderedAnnotKey = '';             // `${fileId}:${pageNo}` currently painted on baseCanvas
  let draft = null;                      // Active stroke state
  let eraserActive = null;               // { id, prevX, prevY }
  let hoverPt = null;                    // { x, y } for Apple Pencil hover / eraser cursor
  let tool = 'pen';
  let color = INKS[0];
  let saveTimer = null;
  let dirty = false;

  // Preview transform state (for zero-drift, zero-flash pinch & wheel zoom)
  let previewTx = 0;
  let previewTy = 0;
  let previewScale = 1;
  let previewAnchor = null;              // { fx, fy, px, py } viewport anchor for zero-jump settle
  let transformRaf = 0;
  let wheelSettleTimer = 0;

  // Swipe / touch-pan state
  let swipeTrack = null;                 // { id, x, y, sl, st, maxL, maxT, at, moved }

  function setMsg(text) {
    msg.textContent = text;
    msg.style.display = text ? 'grid' : 'none';
  }

  function cacheDoc(fileId, loadedDoc) {
    if (docCache.has(fileId)) docCache.delete(fileId);
    docCache.set(fileId, loadedDoc);
    while (docCache.size > DOC_CACHE_MAX) {
      const oldestId = docCache.keys().next().value;
      const oldestDoc = docCache.get(oldestId);
      docCache.delete(oldestId);
      pageCache.deleteByPrefix(`${oldestId}:`);
      try { oldestDoc?.destroy?.(); } catch { /* ignore */ }
    }
  }

  function getCachedDoc(fileId) {
    const cached = docCache.get(fileId);
    if (!cached) return null;
    docCache.delete(fileId);
    docCache.set(fileId, cached);
    return cached;
  }

  function cloneStrokes(list) {
    if (!Array.isArray(list)) return [];
    return list.map((s) => ({
      tool: s.tool,
      color: s.color,
      w: s.w,
      pts: Array.isArray(s.pts)
        ? s.pts.map((p) => (p.length >= 3 && Number.isFinite(p[2])
          ? [round4(p[0]), round4(p[1]), round3(p[2])]
          : [round4(p[0]), round4(p[1])]))
        : [],
    }));
  }

  function setAnnotCache(fileId, pNo, data) {
    const k = `${fileId}:${pNo}`;
    if (annotCache.has(k)) annotCache.delete(k);
    annotCache.set(k, {
      strokes: cloneStrokes(data.strokes),
      note: typeof data.note === 'string' ? data.note : '',
      bookmarked: !!data.bookmarked,
    });
    while (annotCache.size > ANNOT_CACHE_MAX) {
      annotCache.delete(annotCache.keys().next().value);
    }
  }

  // ---- Palm rejection helpers -------------------------------------------------------------------
  function penFresh() {
    return (performance.now() - lastPenAt) < PEN_GRACE_MS;
  }

  function isLargePalmContact(e) {
    const w = e.width || 0;
    const h = e.height || 0;
    if (Math.max(w, h) >= PALM_CONTACT_PX) return true;
    if (e.changedTouches && e.changedTouches.length) {
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        if (Math.max(t.radiusX || 0, t.radiusY || 0) * 2 >= PALM_CONTACT_PX) return true;
      }
    }
    return false;
  }

  function shouldRejectTouch(e) {
    if (activePenId !== null) return true;
    const now = performance.now();
    if (now - lastPenAt < PEN_GRACE_MS) return true;
    if (isLargePalmContact(e) && (now - lastPenAt < PALM_LONG_GRACE_MS || now - lastPenHoverAt < 600)) {
      return true;
    }
    return false;
  }

  function hasStylusTouch(touchEvent) {
    const list = touchEvent.changedTouches || touchEvent.touches;
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      if (list[i].touchType === 'stylus') return true;
    }
    return false;
  }

  // ---- Geometry & Cached Rect -------------------------------------------------------------------
  function refreshOverlayRect() {
    if (!overlay) { overlayRect = null; return null; }
    const r = overlay.getBoundingClientRect();
    overlayRect = r.width > 0 && r.height > 0 ? r : null;
    return overlayRect;
  }

  function pointFromRect(ev, r) {
    return [
      clamp((ev.clientX - r.left) / (r.width || 1), 0, 1),
      clamp((ev.clientY - r.top) / (r.height || 1), 0, 1),
    ];
  }

  function samplePressure(ev) {
    if (ev.pointerType === 'pen' && Number.isFinite(ev.pressure) && ev.pressure > 0) {
      return clamp(ev.pressure, 0.05, 1);
    }
    return 0.5;
  }

  function updateOverlayTouchAction() {
    if (!overlay) return;
    const canScroll = zoom > 1.02
      || (stage.scrollHeight > stage.clientHeight + 4)
      || (stage.scrollWidth > stage.clientWidth + 4);
    overlay.style.touchAction = canScroll ? 'pan-x pan-y' : 'none';
  }

  // ---- Dual-Layer O(1) Annotation Rendering -----------------------------------------------------
  function ensureOverlayBackingSize() {
    if (!overlay || !baseCanvas || !canvas) return false;
    const cssW = renderedCssW || canvas.clientWidth || 1;
    const cssH = renderedCssH || canvas.clientHeight || 1;
    const dpr = calcRenderDpr(cssW, cssH, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    let resized = false;
    if (baseCanvas.width !== w || baseCanvas.height !== h) {
      baseCanvas.width = w;
      baseCanvas.height = h;
      resized = true;
    }
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
      resized = true;
    }
    return resized;
  }

  function clearLiveLayer() {
    if (liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }
    if (!overlay || !liveCtx) return;
    liveCtx.setTransform(1, 0, 0, 1, 0, 0);
    liveCtx.clearRect(0, 0, overlay.width, overlay.height);
  }

  function setLiveOverlayMode(mode) {
    if (!overlay) return;
    overlay.classList.toggle('is-pen', mode === 'pen');
    overlay.classList.toggle('is-hl', mode === 'highlighter');
  }

  /**
   * Rebuilds ONLY the committed baseCanvas (called on page load, undo, erase, resize/zoom — NEVER on pointermove).
   */
  function rebuildBase() {
    if (!baseCanvas || !baseCtx) return;
    ensureOverlayBackingSize();
    const w = baseCanvas.width;
    const h = baseCanvas.height;
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.clearRect(0, 0, w, h);

    if (!strokes.length) return;
    // Never paint new page's annotations onto a dimmed previous page before the new page swaps in
    if (currentId && renderedKey && renderedKey !== `${currentId}:${pageNo}`) return;

    let hlScratch = null;
    let hlCtx = null;

    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      if (!s || !s.pts || !s.pts.length) continue;
      if (s.tool === 'highlighter') {
        if (!hlScratch) {
          hlScratch = document.createElement('canvas');
          hlScratch.width = w;
          hlScratch.height = h;
          hlCtx = hlScratch.getContext('2d');
        } else {
          hlCtx.setTransform(1, 0, 0, 1, 0, 0);
          hlCtx.clearRect(0, 0, w, h);
        }
        paintHighlighterSolid(hlCtx, s.pts, s.w, w, h, s.color);
        baseCtx.save();
        baseCtx.globalAlpha = HIGHLIGHTER_ALPHA;
        baseCtx.globalCompositeOperation = 'multiply';
        baseCtx.drawImage(hlScratch, 0, 0);
        baseCtx.restore();
      } else {
        baseCtx.save();
        baseCtx.globalAlpha = 1;
        baseCtx.globalCompositeOperation = 'source-over';
        paintPenRibbon(baseCtx, s.pts, s.w, w, h, s.color);
        baseCtx.restore();
      }
    }

    if (hlScratch) {
      hlScratch.width = 0;
      hlScratch.height = 0;
    }
  }

  /**
   * O(1) commit of a single finished stroke directly onto baseCanvas without redrawing any prior strokes.
   */
  function commitStrokeToBase(s) {
    if (!baseCanvas || !baseCtx || !s || !s.pts || !s.pts.length) return;
    if (ensureOverlayBackingSize()) {
      rebuildBase();
      return;
    }
    const w = baseCanvas.width;
    const h = baseCanvas.height;
    if (s.tool === 'highlighter') {
      // Paint clean solid path (no predicted tip) on live overlay, then blit once at uniform alpha
      liveCtx.setTransform(1, 0, 0, 1, 0, 0);
      liveCtx.clearRect(0, 0, overlay.width, overlay.height);
      paintHighlighterSolid(liveCtx, s.pts, s.w, w, h, s.color);
      baseCtx.save();
      baseCtx.globalAlpha = HIGHLIGHTER_ALPHA;
      baseCtx.globalCompositeOperation = 'multiply';
      baseCtx.drawImage(overlay, 0, 0);
      baseCtx.restore();
      clearLiveLayer();
    } else {
      baseCtx.save();
      baseCtx.globalAlpha = 1;
      baseCtx.globalCompositeOperation = 'source-over';
      paintPenRibbon(baseCtx, s.pts, s.w, w, h, s.color);
      baseCtx.restore();
      clearLiveLayer();
    }
  }

  /**
   * O(1) per-frame live overlay draw: renders ONLY the active stroke + ephemeral predicted tip (or hover/eraser halo).
   * Never redraws committed strokes on baseCanvas.
   */
  function drawLiveFrame() {
    liveRaf = 0;
    if (!overlay || !liveCtx) return;
    if (ensureOverlayBackingSize()) rebuildBase();
    const w = overlay.width;
    const h = overlay.height;
    liveCtx.setTransform(1, 0, 0, 1, 0, 0);
    liveCtx.clearRect(0, 0, w, h);

    if (draft) {
      if (draft.tool === 'highlighter') {
        paintHighlighterSolid(liveCtx, draft.pts, draft.w, w, h, draft.color, draft.predicted);
      } else {
        paintPenRibbon(liveCtx, draft.pts, draft.w, w, h, draft.color, draft.predicted);
      }
      return;
    }

    if (hoverPt) {
      const cx = hoverPt.x * w;
      const cy = hoverPt.y * h;
      liveCtx.save();
      if (tool === 'eraser') {
        const r = Math.max(6, ERASER_RADIUS * w);
        liveCtx.beginPath();
        liveCtx.arc(cx, cy, r, 0, Math.PI * 2);
        liveCtx.fillStyle = eraserActive ? 'rgba(220, 38, 38, 0.14)' : 'rgba(15, 23, 42, 0.08)';
        liveCtx.fill();
        liveCtx.lineWidth = Math.max(1.5, w * 0.002);
        liveCtx.strokeStyle = eraserActive ? 'rgba(220, 38, 38, 0.72)' : 'rgba(15, 23, 42, 0.45)';
        liveCtx.stroke();
      } else {
        const r = Math.max(2.5, ((tool === 'highlighter' ? 0.022 : 0.0045) * w) * 0.5);
        liveCtx.beginPath();
        liveCtx.arc(cx, cy, r, 0, Math.PI * 2);
        liveCtx.fillStyle = color || '#14181f';
        liveCtx.globalAlpha = tool === 'highlighter' ? 0.35 : 0.45;
        liveCtx.fill();
        liveCtx.globalAlpha = 0.7;
        liveCtx.lineWidth = Math.max(1, w * 0.0014);
        liveCtx.strokeStyle = '#ffffff';
        liveCtx.stroke();
      }
      liveCtx.restore();
    }
  }

  function scheduleLiveDraw() {
    if (liveRaf) return;
    liveRaf = requestAnimationFrame(drawLiveFrame);
  }

  // ---- Persistence (Non-blocking background save + Zero-flash deduplicated load) ----------------
  let annotDebug = { at: 0, status: 0, count: 0, book: '', page: 0 };

  function fetchAnnotDedup(fileId, pNo) {
    const key = `${fileId}:${pNo}`;
    let p = annotInFlight.get(key);
    if (p) return p;
    p = fetch(`/api/annot/${encodeURIComponent(fileId)}/${pNo}`, { cache: 'no-cache' })
      .then(async (r) => {
        const d = r.ok ? await r.json() : { strokes: [] };
        const entry = {
          strokes: Array.isArray(d.strokes) ? d.strokes : [],
          note: typeof d.note === 'string' ? d.note : '',
          bookmarked: !!d.bookmarked,
        };
        if (r.ok) setAnnotCache(fileId, pNo, entry);
        return { ok: r.ok, status: r.status, entry };
      })
      .finally(() => {
        if (annotInFlight.get(key) === p) annotInFlight.delete(key);
      });
    annotInFlight.set(key, p);
    return p;
  }

  async function loadAnnot(force = false) {
    const reqBook = currentId;
    const reqPage = pageNo;
    const cacheKey = reqBook ? `${reqBook}:${reqPage}` : '';

    if (!reqBook) {
      strokes = [];
      note = '';
      bookmarked = false;
      renderedAnnotKey = '';
      annotDebug = { at: Date.now(), status: -1, count: 0, book: '', page: reqPage };
      rebuildBase();
      syncMeta();
      return;
    }

    if (force) annotCache.delete(cacheKey);
    const cached = !force ? annotCache.get(cacheKey) : null;
    if (cached) {
      strokes = cloneStrokes(cached.strokes);
      note = cached.note;
      bookmarked = cached.bookmarked;
      renderedAnnotKey = cacheKey;
      annotDebug = { at: Date.now(), status: 200, count: strokes.length, book: reqBook.slice(0, 8), page: reqPage };
      rebuildBase();
      syncMeta();
      return;
    }

    // Avoid blank-flashing existing annotations on same-page reload; only clear stale marks when moving to a new page
    if (renderedAnnotKey !== cacheKey) {
      strokes = [];
      note = '';
      bookmarked = false;
      renderedAnnotKey = '';
      rebuildBase();
      syncMeta();
    }

    try {
      const { status, entry } = await fetchAnnotDedup(reqBook, reqPage);
      if (reqBook !== currentId || reqPage !== pageNo) return;
      annotDebug = { at: Date.now(), status, count: entry.strokes.length, book: reqBook.slice(0, 8), page: reqPage };
      strokes = cloneStrokes(entry.strokes);
      note = entry.note;
      bookmarked = entry.bookmarked;
      renderedAnnotKey = cacheKey;
    } catch {
      if (reqBook !== currentId || reqPage !== pageNo) return;
      if (renderedAnnotKey !== cacheKey) {
        strokes = []; note = ''; bookmarked = false;
      }
    }
    rebuildBase();
    syncMeta();
  }

  function prefetchAnnot(fileId, pNo) {
    if (!fileId || pNo < 1) return;
    const key = `${fileId}:${pNo}`;
    if (annotCache.has(key) || annotInFlight.has(key)) return;
    fetchAnnotDedup(fileId, pNo).catch(() => {});
  }

  function queueSave() {
    dirty = true;
    if (currentId) setAnnotCache(currentId, pageNo, { strokes, note, bookmarked });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { flushSaveInBackground(false); }, 500);
  }

  function postAnnotPayload(payload, useKeepalive = false) {
    const body = JSON.stringify(payload);
    if (useKeepalive && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon('/api/annot', blob)) return Promise.resolve(true);
      } catch { /* fall through to fetch */ }
    }
    return fetch('/api/annot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: useKeepalive,
    }).then((r) => r.ok).catch(() => false);
  }

  /**
   * Snapshots dirty page state synchronously and posts in the background so page turns NEVER block on network.
   */
  function flushSaveInBackground(useKeepalive = false) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty || !currentId) return Promise.resolve(true);
    dirty = false;
    const payload = {
      book: currentId,
      page: pageNo,
      strokes: cloneStrokes(strokes),
      note,
      bookmarked,
    };
    setAnnotCache(payload.book, payload.page, payload);
    return postAnnotPayload(payload, useKeepalive).then((ok) => {
      if (!ok) {
        // Retry if still on the same page, or fire a single delayed background retry for the old page
        if (currentId === payload.book && pageNo === payload.page) {
          dirty = true;
        } else {
          setTimeout(() => { postAnnotPayload(payload, false); }, 1500);
        }
      }
      return ok;
    });
  }

  async function save() {
    return flushSaveInBackground(false);
  }

  // ---- Preview Transform Helpers (GPU translate3d + scale, zero layout thrash) ------------------
  function flushPreviewTransform() {
    transformRaf = 0;
    if (!pageEl) return;
    if (previewScale === 1 && previewTx === 0 && previewTy === 0) {
      pageEl.style.transform = '';
      pageEl.style.willChange = '';
      return;
    }
    pageEl.style.willChange = 'transform';
    pageEl.style.transformOrigin = '0 0';
    pageEl.style.transform = `translate3d(${previewTx.toFixed(2)}px, ${previewTy.toFixed(2)}px, 0) scale(${previewScale.toFixed(5)})`;
  }

  function schedulePreviewTransform() {
    if (transformRaf) return;
    transformRaf = requestAnimationFrame(flushPreviewTransform);
  }

  function clearPreviewTransform() {
    if (transformRaf) { cancelAnimationFrame(transformRaf); transformRaf = 0; }
    previewTx = 0;
    previewTy = 0;
    previewScale = 1;
    previewAnchor = null;
    if (pageEl) {
      pageEl.style.transform = '';
      pageEl.style.transformOrigin = '';
      pageEl.style.willChange = '';
    }
  }

  // ---- PDF Rendering (Offscreen Double-Buffered, Zero-Flash, Pixel-Budget LRU, Idle Prefetch) ---
  function ensurePageElements() {
    if (!pageEl) {
      pageEl = document.createElement('div');
      pageEl.className = 'bv-page';
      stage.appendChild(pageEl);
    }
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'bv-load';
      pageEl.appendChild(canvas);
    }
    if (!baseCanvas) {
      baseCanvas = document.createElement('canvas');
      baseCanvas.className = 'bv-ink-base';
      pageEl.appendChild(baseCanvas);
      baseCtx = baseCanvas.getContext('2d');
    }
    if (!overlay) {
      overlay = document.createElement('canvas');
      overlay.className = 'bv-ink';
      pageEl.appendChild(overlay);
      liveCtx = overlay.getContext('2d');
      wireOverlay();
    }
  }

  function syncChrome(redrawAnnotations = false) {
    if (redrawAnnotations) rebuildBase();
    if (doc) {
      count.textContent = `${pageNo} / ${doc.numPages}`;
      prevBtn.disabled = pageNo <= 1;
      nextBtn.disabled = pageNo >= doc.numPages;
      opts.onPageChange?.(pageNo, doc.numPages);
    }
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }

  function cancelPrefetch() {
    clearTimeout(prefetchTimer);
    prefetchTimer = 0;
    if (prefetchIdleId) { cancelIdle(prefetchIdleId); prefetchIdleId = 0; }
    prefetchToken++;
    if (prefetchRenderTask) {
      try { prefetchRenderTask.cancel(); } catch { /* ignore */ }
      prefetchRenderTask = null;
    }
  }

  function schedulePrefetch(fileId, targetDoc, basePage, seq) {
    cancelPrefetch();
    const token = prefetchToken;
    const run = () => {
      prefetchIdleId = 0;
      if (token !== prefetchToken || seq !== renderSeq || doc !== targetDoc || currentId !== fileId) return;
      if (draft || pinch) return;
      const nextP = basePage + 1;
      const prevP = basePage - 1;
      if (nextP <= targetDoc.numPages) prefetchAnnot(fileId, nextP);
      if (prevP >= 1) prefetchAnnot(fileId, prevP);
      const targets = [];
      if (nextP <= targetDoc.numPages) targets.push(nextP);
      if (prevP >= 1) targets.push(prevP);
      prefetchPages(fileId, targetDoc, targets, seq, token);
    };
    prefetchTimer = setTimeout(() => {
      prefetchTimer = 0;
      if (token !== prefetchToken || seq !== renderSeq) return;
      prefetchIdleId = scheduleIdle(run);
    }, 90);
  }

  async function prefetchPages(fileId, targetDoc, pages, seq, token) {
    for (const pNo of pages) {
      if (token !== prefetchToken || seq !== renderSeq || doc !== targetDoc || currentId !== fileId) return;
      if (draft || pinch) return;
      const stageW = stage.clientWidth - 16;
      const stageH = stage.clientHeight - 16;
      if (stageW <= 0 || stageH <= 0) return;
      try {
        const page = await targetDoc.getPage(pNo);
        if (token !== prefetchToken || seq !== renderSeq || doc !== targetDoc || currentId !== fileId) return;
        const base = page.getViewport({ scale: 1 });
        const fitScale = fit === 'width'
          ? stageW / base.width
          : Math.min(stageW / base.width, stageH / base.height);
        const scale = fitScale * zoom;
        const cssW = Math.max(1, Math.floor(base.width * scale));
        const cssH = Math.max(1, Math.floor(base.height * scale));
        const dpr = calcRenderDpr(cssW, cssH, window.devicePixelRatio || 1);
        const estPixels = Math.floor(cssW * dpr) * Math.floor(cssH * dpr);
        // Never let idle prefetch evict the active page at extreme zoom
        if (estPixels > PAGE_CACHE_MAX_PIXELS * 0.45) continue;

        const scaleKey = Math.round(scale * dpr * 1000);
        const cacheKey = `${fileId}:${pNo}:${scaleKey}`;
        if (pageCache.has(cacheKey)) continue;

        const vp = page.getViewport({ scale: scale * dpr });
        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.floor(vp.width));
        off.height = Math.max(1, Math.floor(vp.height));
        const task = page.render({ canvasContext: off.getContext('2d'), viewport: vp });
        prefetchRenderTask = task;
        try {
          await task.promise;
        } finally {
          if (prefetchRenderTask === task) prefetchRenderTask = null;
        }
        if (token !== prefetchToken || seq !== renderSeq || doc !== targetDoc || currentId !== fileId) {
          off.width = 0; off.height = 0;
          return;
        }
        pageCache.set(cacheKey, {
          canvas: off,
          width: off.width,
          height: off.height,
          cssW,
          cssH,
        });
      } catch { /* ignore cancelled/prefetch errors */ }
    }
  }

  function applySwappedPage(srcCanvas, w, h, cssW, cssH, targetZoom, targetKey, anchor) {
    // Atomic single-frame swap: clear preview transform, resize layers, blit bitmap, re-render ink, anchor scroll
    clearPreviewTransform();
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    baseCanvas.style.width = `${cssW}px`;
    baseCanvas.style.height = `${cssH}px`;
    overlay.style.width = `${cssW}px`;
    overlay.style.height = `${cssH}px`;
    canvas.getContext('2d').drawImage(srcCanvas, 0, 0);
    canvas.classList.remove('bv-load');

    renderedZoom = targetZoom;
    renderedKey = targetKey;
    renderedCssW = cssW;
    renderedCssH = cssH;
    overlayRect = null;

    if (anchor) {
      const maxL = Math.max(0, stage.scrollWidth - stage.clientWidth);
      const maxT = Math.max(0, stage.scrollHeight - stage.clientHeight);
      const targetL = pageEl.offsetLeft + anchor.fx * cssW - anchor.px;
      const targetT = pageEl.offsetTop + anchor.fy * cssH - anchor.py;
      stage.scrollLeft = stage.scrollWidth <= stage.clientWidth ? 0 : clamp(targetL, 0, maxL);
      stage.scrollTop = stage.scrollHeight <= stage.clientHeight ? 0 : clamp(targetT, 0, maxT);
    } else if (targetZoom <= 1.01) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }

    refreshOverlayRect();
    updateOverlayTouchAction();
    rebuildBase();
    if (draft || hoverPt) drawLiveFrame();
    setMsg('');
  }

  async function render(anchorOverride = null) {
    if (!doc) return;
    const my = ++renderSeq;
    const renderDoc = doc;
    const renderId = currentId;
    const renderPageNo = pageNo;
    const targetZoom = zoom;
    const targetKey = `${renderId}:${renderPageNo}`;
    const anchor = anchorOverride || previewAnchor;

    cancelPrefetch();
    if (renderTask) {
      try { renderTask.cancel(); } catch { /* cancelled render is fine */ }
      renderTask = null;
    }

    const stageW0 = stage.clientWidth - 16;
    const stageH0 = stage.clientHeight - 16;
    if (stageW0 <= 0 || stageH0 <= 0) {
      needsRender = true;
      syncChrome(false);
      return;
    }

    // Update page counter & navigation immediately (never wait on PDF.js!)
    syncChrome(false);

    const page = await renderDoc.getPage(renderPageNo);
    if (my !== renderSeq || doc !== renderDoc || currentId !== renderId) return;

    const stageW = stage.clientWidth - 16;
    const stageH = stage.clientHeight - 16;
    if (stageW <= 0 || stageH <= 0) {
      needsRender = true;
      return;
    }
    needsRender = false;
    lastStageW = stage.clientWidth;
    lastStageH = stage.clientHeight;

    const base = page.getViewport({ scale: 1 });
    const fitScale = fit === 'width'
      ? stageW / base.width
      : Math.min(stageW / base.width, stageH / base.height);
    const scale = fitScale * targetZoom;
    const cssW = Math.max(1, Math.floor(base.width * scale));
    const cssH = Math.max(1, Math.floor(base.height * scale));
    const dpr = calcRenderDpr(cssW, cssH, window.devicePixelRatio || 1);
    const vp = page.getViewport({ scale: scale * dpr });
    const bmpW = Math.max(1, Math.floor(vp.width));
    const bmpH = Math.max(1, Math.floor(vp.height));
    const scaleKey = Math.round(scale * dpr * 1000);
    const cacheKey = `${renderId}:${renderPageNo}:${scaleKey}`;

    ensurePageElements();

    const cached = pageCache.get(cacheKey);
    if (cached) {
      applySwappedPage(cached.canvas, cached.width, cached.height, cached.cssW, cached.cssH, targetZoom, targetKey, anchor);
      schedulePrefetch(renderId, renderDoc, renderPageNo, my);
      return;
    }

    // If switching to a brand-new uncached page (not zooming the same page), clear any stale transform
    // and gently dim while the offscreen render completes; if zooming the SAME page, keep the scaled preview
    // visible untouched so there is ZERO unscaled white/size flash!
    const samePageZoom = renderedKey === targetKey && renderedCssW > 0;
    if (!samePageZoom) {
      clearPreviewTransform();
      if (renderedCssW === 0) {
        // First ever paint: give elements layout size immediately so chrome/tests see geometry
        canvas.width = bmpW;
        canvas.height = bmpH;
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        baseCanvas.style.width = `${cssW}px`;
        baseCanvas.style.height = `${cssH}px`;
        overlay.style.width = `${cssW}px`;
        overlay.style.height = `${cssH}px`;
        renderedCssW = cssW;
        renderedCssH = cssH;
        renderedZoom = targetZoom;
      }
      canvas.classList.add('bv-load');
    }

    // Render offscreen so the visible canvas NEVER blanks white while PDF.js rasterizes
    const off = document.createElement('canvas');
    off.width = bmpW;
    off.height = bmpH;
    const task = page.render({ canvasContext: off.getContext('2d'), viewport: vp });
    renderTask = task;

    try {
      await task.promise;
    } catch {
      off.width = 0; off.height = 0;
      return;
    } finally {
      if (renderTask === task) renderTask = null;
    }
    if (my !== renderSeq || doc !== renderDoc || currentId !== renderId) {
      off.width = 0; off.height = 0;
      return;
    }

    applySwappedPage(off, bmpW, bmpH, cssW, cssH, targetZoom, targetKey, anchor);

    // Keep `off` directly in the pixel-budget LRU cache (zero redundant snap copy); release if rejected
    const stored = pageCache.set(cacheKey, {
      canvas: off,
      width: bmpW,
      height: bmpH,
      cssW,
      cssH,
    });
    if (!stored) {
      off.width = 0; off.height = 0;
    }
    schedulePrefetch(renderId, renderDoc, renderPageNo, my);
  }

  // ---- Annotation Input (O(1) Coalesced + Predicted + One-Euro + Capsule Eraser + Palm Reject) --
  function cancelPendingSwipeIfRetroactive() {
    if (!swipeTrack) return;
    const age = performance.now() - swipeTrack.at;
    if (age < RETRO_CANCEL_MS && swipeTrack.moved < 18) {
      // Restore minor accidental palm nudge
      stage.scrollLeft = swipeTrack.sl;
      stage.scrollTop = swipeTrack.st;
    }
    swipeTrack = null;
  }

  function eraseSegment(ax, ay, bx, by) {
    if (!strokes.length) return false;
    const aspect = (renderedCssH || overlay?.clientHeight || 1) / (renderedCssW || overlay?.clientWidth || 1);
    const segMinX = Math.min(ax, bx) - ERASER_RADIUS;
    const segMaxX = Math.max(ax, bx) + ERASER_RADIUS;
    const segMinY = Math.min(ay, by) - ERASER_RADIUS / aspect;
    const segMaxY = Math.max(ay, by) + ERASER_RADIUS / aspect;

    const aIsoY = ay * aspect;
    const bIsoY = by * aspect;

    let removed = false;
    const kept = [];
    for (let i = 0; i < strokes.length; i++) {
      const s = strokes[i];
      const box = getStrokeBBox(s);
      // O(1) bbox rejection
      if (box[2] < segMinX || box[0] > segMaxX || box[3] < segMinY || box[1] > segMaxY) {
        kept.push(s);
        continue;
      }
      const r = ERASER_RADIUS + (s.w || 0.0045) * 0.5;
      const rSq = r * r;
      const pts = s.pts;
      let hit = false;
      if (pts.length === 1) {
        const px = pts[0][0], py = pts[0][1] * aspect;
        hit = pointToSegDistSq(px, py, ax, aIsoY, bx, bIsoY) <= rSq;
      } else {
        for (let j = 1; j < pts.length; j++) {
          const p0 = pts[j - 1], p1 = pts[j];
          if (segmentDistSq(ax, aIsoY, bx, bIsoY, p0[0], p0[1] * aspect, p1[0], p1[1] * aspect) <= rSq) {
            hit = true;
            break;
          }
        }
      }
      if (hit) removed = true;
      else kept.push(s);
    }

    if (removed) {
      strokes = kept;
      rebuildBase();
      queueSave();
    }
    return removed;
  }

  function finishDraft() {
    if (!draft) return;
    const finished = draft;
    draft = null;
    if (activePenId === finished.id) {
      activePenId = null;
      lastPenAt = performance.now();
    }
    if (finished.pts.length === 1) {
      const p0 = finished.pts[0];
      finished.pts.push([clamp(p0[0] + 0.0004, 0, 1), clamp(p0[1] + 0.0004, 0, 1), p0[2] ?? 0.5]);
    }
    const stored = {
      tool: finished.tool,
      color: finished.color,
      w: finished.w,
      pts: finished.pts.map((p) => (p.length >= 3 ? [round4(p[0]), round4(p[1]), round3(p[2])] : [round4(p[0]), round4(p[1])])),
    };
    strokes.push(stored);
    commitStrokeToBase(stored);
    setLiveOverlayMode('normal');
    queueSave();
  }

  function wireOverlay() {
    updateOverlayTouchAction();

    // Targeted touchstart/touchmove guard on overlay ONLY: blocks Safari scroll-hijack for Apple Pencil,
    // resting palms, and 2-finger pinch while letting 1-finger touches scroll natively when zoomed in!
    overlay.addEventListener('touchstart', (e) => {
      if (hasStylusTouch(e)) {
        lastPenAt = performance.now();
        cancelPendingSwipeIfRetroactive();
        e.preventDefault();
        return;
      }
      if (activePenId !== null || shouldRejectTouch(e)) {
        e.preventDefault();
        return;
      }
      if (e.touches.length >= 2) {
        e.preventDefault();
        ensureTouchPinchFallback(e);
      }
    }, { passive: false });

    overlay.addEventListener('touchmove', (e) => {
      if (activePenId !== null || hasStylusTouch(e)) {
        e.preventDefault();
        return;
      }
      if (e.touches.length >= 2) {
        e.preventDefault();
        updateTouchPinchFallback(e);
        return;
      }
      if (shouldRejectTouch(e)) {
        e.preventDefault();
      }
    }, { passive: false });

    overlay.addEventListener('touchend', (e) => {
      if (!pinch || pinch.source !== 'touch') return;
      if (e.touches.length < 2) {
        settlePinch();
        return;
      }
      let hasA = false, hasB = false;
      for (let i = 0; i < e.touches.length; i++) {
        const id = e.touches[i].identifier;
        if (id === pinch.idA) hasA = true;
        else if (id === pinch.idB) hasB = true;
      }
      if (!hasA || !hasB) {
        const t0 = e.touches[0], t1 = e.touches[1];
        beginPinch('touch', t0.identifier, [t0.clientX, t0.clientY], t1.identifier, [t1.clientX, t1.clientY]);
      }
    }, { passive: true });

    overlay.addEventListener('touchcancel', () => {
      if (pinch && pinch.source === 'touch') settlePinch();
    }, { passive: true });

    overlay.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'pen') {
        lastPenHoverAt = performance.now();
        refreshOverlayRect();
      }
    }, { passive: true });

    overlay.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'pen' && !draft && !eraserActive) {
        hoverPt = null;
        clearLiveLayer();
      }
    }, { passive: true });

    overlay.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;      // fingers scroll/pinch the book
      if (e.pointerType === 'pen') {
        activePenId = e.pointerId;
        lastPenAt = performance.now();
        cancelPendingSwipeIfRetroactive();
        cancelPrefetch();
      }
      const rect = refreshOverlayRect();
      if (!rect) return;
      const [x, y] = pointFromRect(e, rect);
      const aspect = (rect.height || 1) / (rect.width || 1);

      if (tool === 'eraser') {
        eraserActive = { id: e.pointerId, prevX: x, prevY: y };
        hoverPt = { x, y };
        setLiveOverlayMode('normal');
        try { overlay.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
        eraseSegment(x, y, x, y);
        scheduleLiveDraw();
        e.preventDefault();
        return;
      }

      const p0 = samplePressure(e);
      const filter = new OneEuroFilter(2.0, 0.018, 1.0);
      const tSec = (Number.isFinite(e.timeStamp) ? e.timeStamp : performance.now()) / 1000;
      filter.filter(x * 1000, y * 1000 * aspect, tSec);

      hoverPt = null;
      draft = {
        id: e.pointerId,
        tool,
        color,
        w: tool === 'highlighter' ? 0.022 : 0.0045,
        pts: [[x, y, p0]],
        predicted: null,
        filter,
        aspect,
        smoothP: p0,
        minDistSq: (0.65 / Math.max(200, rect.width)) ** 2,
      };
      setLiveOverlayMode(tool);
      try { overlay.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
      scheduleLiveDraw();
      e.preventDefault();
    }, { passive: false });

    overlay.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      const isPen = e.pointerType === 'pen';

      // Apple Pencil hover preview (pen hovering with no button pressed)
      if (isPen && e.buttons === 0 && !draft && !eraserActive) {
        lastPenHoverAt = performance.now();
        const rect = overlayRect;
        if (!rect) return;
        const [hx, hy] = pointFromRect(e, rect);
        hoverPt = { x: hx, y: hy };
        setLiveOverlayMode('normal');
        scheduleLiveDraw();
        return;
      }

      if (isPen) lastPenAt = performance.now();

      // Continuous swept capsule eraser using cached overlayRect
      if (tool === 'eraser' && (eraserActive && e.pointerId === eraserActive.id || e.buttons)) {
        const rect = overlayRect;
        if (!rect) return;
        const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
        const evs = coalesced && coalesced.length ? coalesced : [e];
        let prevX = eraserActive ? eraserActive.prevX : null;
        let prevY = eraserActive ? eraserActive.prevY : null;
        for (let i = 0; i < evs.length; i++) {
          const [nx, ny] = pointFromRect(evs[i], rect);
          if (prevX !== null) eraseSegment(prevX, prevY, nx, ny);
          else eraseSegment(nx, ny, nx, ny);
          prevX = nx;
          prevY = ny;
        }
        if (eraserActive) {
          eraserActive.prevX = prevX;
          eraserActive.prevY = prevY;
        }
        hoverPt = { x: prevX, y: prevY };
        scheduleLiveDraw();
        e.preventDefault();
        return;
      }

      if (!draft || e.pointerId !== draft.id) return;
      const rect = overlayRect;
      if (!rect) return;

      const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
      const evs = coalesced && coalesced.length ? coalesced : [e];
      const aspect = draft.aspect;
      const invAspect = 1 / (aspect || 1);

      for (let i = 0; i < evs.length; i++) {
        const ev = evs[i];
        const [rx, ry] = pointFromRect(ev, rect);
        const tSec = (Number.isFinite(ev.timeStamp) ? ev.timeStamp : performance.now()) / 1000;
        const [fxU, fyU] = draft.filter.filter(rx * 1000, ry * 1000 * aspect, tSec);
        const fx = clamp(fxU / 1000, 0, 1);
        const fy = clamp((fyU / 1000) * invAspect, 0, 1);

        const rawP = samplePressure(ev);
        draft.smoothP += 0.35 * (rawP - draft.smoothP);

        const last = draft.pts[draft.pts.length - 1];
        const dx = fx - last[0];
        const dy = (fy - last[1]) * aspect;
        if (dx * dx + dy * dy >= draft.minDistSq) {
          draft.pts.push([fx, fy, draft.smoothP]);
        }
      }

      // Feature-detected ephemeral getPredictedEvents() for sub-frame 120Hz Apple Pencil tip
      let predictedPts = null;
      if (typeof e.getPredictedEvents === 'function') {
        try {
          const pe = e.getPredictedEvents();
          if (pe && pe.length) {
            const last = draft.pts[draft.pts.length - 1];
            const out = [];
            const cap = Math.min(3, pe.length);
            let prevX = last[0], prevY = last[1];
            for (let i = 0; i < cap; i++) {
              const [px, py] = pointFromRect(pe[i], rect);
              // Reject wild overshoot outliers on sharp corners
              if (Math.hypot(px - prevX, (py - prevY) * aspect) > 0.08) break;
              out.push([px, py, draft.smoothP]);
              prevX = px;
              prevY = py;
            }
            if (out.length) predictedPts = out;
          }
        } catch { /* ignore unsupported browser/synthetic event */ }
      }
      draft.predicted = predictedPts;

      scheduleLiveDraw();
      e.preventDefault();
    }, { passive: false });

    const onPointerEnd = (e) => {
      if (eraserActive && e.pointerId === eraserActive.id) {
        eraserActive = null;
        if (activePenId === e.pointerId) {
          activePenId = null;
          lastPenAt = performance.now();
        }
        hoverPt = null;
        clearLiveLayer();
        return;
      }
      if (draft && e.pointerId === draft.id) {
        finishDraft();
        return;
      }
      if (activePenId === e.pointerId) {
        activePenId = null;
        lastPenAt = performance.now();
      }
    };
    overlay.addEventListener('pointerup', onPointerEnd);
    overlay.addEventListener('pointercancel', onPointerEnd);
  }

  // ---- Zero-Drift, Zero-Flash Pinch-Zoom, Trackpad Wheel Zoom & Buttons -------------------------
  function computeViewportAnchor(cx, cy) {
    if (!pageEl || !renderedCssW || !renderedCssH) return null;
    const stageRect = stage.getBoundingClientRect();
    const px = typeof cx === 'number' ? cx - stageRect.left : stage.clientWidth * 0.5;
    const py = typeof cy === 'number' ? cy - stageRect.top : stage.clientHeight * 0.5;
    const pageRect = pageEl.getBoundingClientRect();
    const visLeft = pageRect.left;
    const visTop = pageRect.top;
    const visW = Math.max(1, pageRect.width);
    const visH = Math.max(1, pageRect.height);
    const fx = clamp(((stageRect.left + px) - visLeft) / visW, 0, 1);
    const fy = clamp(((stageRect.top + py) - visTop) / visH, 0, 1);
    return { fx, fy, px, py, pageRect };
  }

  function setZoom(z, cx, cy) {
    const next = clamp(Number(z) || 1, 1, 4);
    if (Math.abs(next - zoom) < 0.002 && previewScale === 1) return;

    const anchorInfo = computeViewportAnchor(cx, cy);
    zoom = next;
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;

    if (anchorInfo && pageEl && renderedCssW > 0) {
      // Immediately preview the new zoom via GPU transform while offscreen PDF.js renders crisply
      const { fx, fy, px, py, pageRect } = anchorInfo;
      const stageRect = stage.getBoundingClientRect();
      const targetCx = stageRect.left + px;
      const targetCy = stageRect.top + py;
      const p0Left = pageRect.left - previewTx;
      const p0Top = pageRect.top - previewTy;
      const localX = fx * renderedCssW;
      const localY = fy * renderedCssH;
      previewScale = next / (renderedZoom || 1);
      previewTx = targetCx - p0Left - localX * previewScale;
      previewTy = targetCy - p0Top - localY * previewScale;
      previewAnchor = { fx, fy, px, py };
      schedulePreviewTransform();
    } else {
      previewAnchor = null;
    }

    render(previewAnchor);
  }

  const pointers = new Map();
  let pinch = null;

  function beginPinch(source, idA, ptA, idB, ptB) {
    if (!pageEl || !renderedCssW || !renderedCssH) return;
    if (activePenId !== null) return;   // NEVER interrupt an active Apple Pencil stroke
    cancelPrefetch();
    clearTimeout(wheelSettleTimer);
    wheelSettleTimer = 0;
    swipeTrack = null;

    const dist = Math.hypot(ptA[0] - ptB[0], ptA[1] - ptB[1]) || 1;
    const startCx = (ptA[0] + ptB[0]) * 0.5;
    const startCy = (ptA[1] + ptB[1]) * 0.5;

    // Snapshot untransformed layout origin ONCE at gesture start (NEVER read inside pointermove!)
    const stageRect = stage.getBoundingClientRect();
    const pageRect = pageEl.getBoundingClientRect();
    const s0 = previewScale || 1;
    const tx0 = previewTx || 0;
    const ty0 = previewTy || 0;
    const p0Left = pageRect.left - tx0;
    const p0Top = pageRect.top - ty0;
    const localX = (startCx - (p0Left + tx0)) / s0;
    const localY = (startCy - (p0Top + ty0)) / s0;

    pinch = {
      source,
      idA,
      idB,
      startDist: dist,
      startZoom: (renderedZoom || 1) * s0,
      p0Left,
      p0Top,
      stageLeft: stageRect.left,
      stageTop: stageRect.top,
      localX,
      localY,
      targetZoom: (renderedZoom || 1) * s0,
      cx: startCx,
      cy: startCy,
    };
  }

  function updatePinchCoords(ptA, ptB) {
    if (!pinch) return;
    const dist = Math.hypot(ptA[0] - ptB[0], ptA[1] - ptB[1]);
    if (dist <= 0) return;

    const cx = (ptA[0] + ptB[0]) * 0.5;
    const cy = (ptA[1] + ptB[1]) * 0.5;
    const targetZoom = clamp(pinch.startZoom * (dist / pinch.startDist), 1, 4);
    const s = targetZoom / (renderedZoom || 1);

    // Exact zero-drift translate3d + scale keeping (localX, localY) pinned directly under (cx, cy)
    previewScale = s;
    previewTx = cx - pinch.p0Left - pinch.localX * s;
    previewTy = cy - pinch.p0Top - pinch.localY * s;
    pinch.targetZoom = targetZoom;
    pinch.cx = cx;
    pinch.cy = cy;

    zoomLabel.textContent = `${Math.round(targetZoom * 100)}%`;
    schedulePreviewTransform();
  }

  function settlePinch() {
    if (!pinch) return;
    const p = pinch;
    pinch = null;
    const nextZoom = clamp(p.targetZoom || zoom, 1, 4);
    const anchor = renderedCssW > 0 && renderedCssH > 0 ? {
      fx: clamp(p.localX / renderedCssW, 0, 1),
      fy: clamp(p.localY / renderedCssH, 0, 1),
      px: p.cx - p.stageLeft,
      py: p.cy - p.stageTop,
    } : null;

    zoom = nextZoom;
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    previewAnchor = anchor;
    // Keep GPU preview visible until offscreen PDF.js re-render swaps atomically (ZERO flash!)
    render(anchor);
  }

  function ensureTouchPinchFallback(e) {
    if (pinch || e.touches.length < 2) return;
    const t0 = e.touches[0], t1 = e.touches[1];
    beginPinch('touch', t0.identifier, [t0.clientX, t0.clientY], t1.identifier, [t1.clientX, t1.clientY]);
  }

  function updateTouchPinchFallback(e) {
    if (!pinch || pinch.source !== 'touch' || e.touches.length < 2) return;
    let a = null, b = null;
    for (let i = 0; i < e.touches.length; i++) {
      const t = e.touches[i];
      if (t.identifier === pinch.idA) a = [t.clientX, t.clientY];
      else if (t.identifier === pinch.idB) b = [t.clientX, t.clientY];
    }
    if (a && b) updatePinchCoords(a, b);
  }

  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'pen') { lastPenAt = performance.now(); return; }
    if (e.pointerType !== 'touch') return;
    if (shouldRejectTouch(e)) return;

    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 2 && !pinch) {
      const entries = [...pointers.entries()];
      beginPinch('pointer', entries[0][0], entries[0][1], entries[1][0], entries[1][1]);
      return;
    }
    if (pointers.size === 1 && !pinch) {
      swipeTrack = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        sl: stage.scrollLeft,
        st: stage.scrollTop,
        maxL: Math.max(0, stage.scrollWidth - stage.clientWidth),
        maxT: Math.max(0, stage.scrollHeight - stage.clientHeight),
        at: performance.now(),
        moved: 0,
      };
    } else if (pointers.size > 1) {
      // 3rd finger or pinch: never trigger a single-finger swipe
      swipeTrack = null;
    }
  }, { passive: true });

  stage.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'pen') { lastPenAt = performance.now(); return; }
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, [e.clientX, e.clientY]);

    if (pinch && pinch.source === 'pointer') {
      // Track primary pair (idA, idB) explicitly so a 3rd finger NEVER breaks the pinch!
      const a = pointers.get(pinch.idA);
      const b = pointers.get(pinch.idB);
      if (a && b) updatePinchCoords(a, b);
      return;
    }

    if (swipeTrack && e.pointerId === swipeTrack.id && pointers.size === 1) {
      const dx = e.clientX - swipeTrack.x;
      const dy = e.clientY - swipeTrack.y;
      swipeTrack.moved = Math.max(swipeTrack.moved, Math.hypot(dx, dy));
    }
  }, { passive: true });

  const dropPointer = (e) => {
    if (e.pointerType === 'pen') { lastPenAt = performance.now(); return; }
    const wasTracked = pointers.delete(e.pointerId);

    if (pinch && pinch.source === 'pointer') {
      if (e.pointerId === pinch.idA || e.pointerId === pinch.idB) {
        if (pointers.size >= 2) {
          // Gracefully re-anchor to remaining 2 fingers without flashing
          const entries = [...pointers.entries()];
          beginPinch('pointer', entries[0][0], entries[0][1], entries[1][0], entries[1][1]);
        } else {
          settlePinch();
        }
      }
      swipeTrack = null;
      return;
    }

    if (wasTracked && swipeTrack && e.pointerId === swipeTrack.id && e.type === 'pointerup') {
      const s = swipeTrack;
      swipeTrack = null;
      if (shouldRejectTouch(e)) return;

      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      const isZoomed = zoom > 1.02 || s.maxL > 4 || s.maxT > 4;

      if (!isZoomed) {
        // At 1x Fit (whole page visible): horizontal book swipe or vertical flick turns pages
        if (absX > 56 && absX > absY * 1.4) {
          if (dx < 0) next();
          else prev();
        } else if (absY > 64 && absY > absX * 1.4) {
          if (dy < 0) prev();
          else next();
        }
      } else {
        // Zoomed in: vertical scrolling NEVER turns the page; only intentional horizontal edge swipe turns page
        const horizDominant = absX > 80 && absX > absY * 2.2;
        if (horizDominant) {
          if (dx > 0 && s.sl <= 2 && stage.scrollLeft <= 2) prev();
          else if (dx < 0 && s.sl >= s.maxL - 2 && stage.scrollLeft >= s.maxL - 2) next();
        }
      }
    } else if (swipeTrack && e.pointerId === swipeTrack.id) {
      swipeTrack = null;
    }
  };
  stage.addEventListener('pointerup', dropPointer, { passive: true });
  stage.addEventListener('pointercancel', dropPointer, { passive: true });

  // Passive scroll listener: invalidate cached overlayRect and refresh once scroll settles
  let scrollRectTimer = 0;
  stage.addEventListener('scroll', () => {
    overlayRect = null;
    clearTimeout(scrollRectTimer);
    scrollRectTimer = setTimeout(() => {
      scrollRectTimer = 0;
      if (overlay) refreshOverlayRect();
    }, 80);
  }, { passive: true });

  // Trackpad pinch & Cmd/Ctrl+wheel zoom: GPU preview at 120fps + debounced zero-flash settle
  stage.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    if (!pageEl || !renderedCssW) return;

    const factor = clamp(Math.exp(-e.deltaY * 0.008), 0.8, 1.25);
    const currentVisualZoom = (renderedZoom || 1) * (previewScale || 1);
    const nextZoom = clamp(currentVisualZoom * factor, 1, 4);
    if (Math.abs(nextZoom - currentVisualZoom) < 0.0005 && previewScale === 1) return;

    const stageRect = stage.getBoundingClientRect();
    const pageRect = pageEl.getBoundingClientRect();
    const s0 = previewScale || 1;
    const tx0 = previewTx || 0;
    const ty0 = previewTy || 0;
    const p0Left = pageRect.left - tx0;
    const p0Top = pageRect.top - ty0;
    const localX = (e.clientX - (p0Left + tx0)) / s0;
    const localY = (e.clientY - (p0Top + ty0)) / s0;

    const s = nextZoom / (renderedZoom || 1);
    previewScale = s;
    previewTx = e.clientX - p0Left - localX * s;
    previewTy = e.clientY - p0Top - localY * s;
    previewAnchor = {
      fx: clamp(localX / renderedCssW, 0, 1),
      fy: clamp(localY / renderedCssH, 0, 1),
      px: e.clientX - stageRect.left,
      py: e.clientY - stageRect.top,
    };

    zoom = nextZoom;
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    schedulePreviewTransform();

    clearTimeout(wheelSettleTimer);
    wheelSettleTimer = setTimeout(() => {
      wheelSettleTimer = 0;
      render(previewAnchor);
    }, 140);
  }, { passive: false });

  // ---- Book Lifecycle ---------------------------------------------------------------------------
  async function load(fileId, name = '', initialPage = 1) {
    const reqPage = Math.max(1, Number(initialPage) || 1);
    if (fileId === currentId && doc) {
      const target = Math.min(reqPage, doc.numPages);
      if (target !== pageNo) await goTo(target);
      return;
    }
    if (inFlight && inFlight.fileId === fileId) {
      inFlight.targetPage = reqPage;
      return inFlight.promise;
    }

    const myLoad = ++loadSeq;
    cancelPrefetch();
    try { activeLoadingTask?.destroy?.(); } catch { /* ignore */ }
    activeLoadingTask = null;

    const job = { fileId, seq: myLoad, targetPage: reqPage, promise: null };
    job.promise = (async () => {
      try {
        if (draft) finishDraft();
        flushSaveInBackground(false);          // Non-blocking background save!
        if (myLoad !== loadSeq) return;

        currentId = fileId;
        zoom = 1;
        renderedZoom = 1;
        renderedKey = '';
        renderedAnnotKey = '';
        renderedCssW = 0;
        renderedCssH = 0;
        needsRender = false;
        overlayRect = null;
        pinch = null;
        pointers.clear();
        clearPreviewTransform();
        pageEl?.remove();
        pageEl = null; canvas = null; baseCanvas = null; overlay = null;
        baseCtx = null; liveCtx = null;
        doc = null;

        const cachedDoc = getCachedDoc(fileId);
        if (cachedDoc) {
          doc = cachedDoc;
          pageNo = Math.min(Math.max(1, Number(job.targetPage) || 1), doc.numPages);
          render();
          await loadAnnot();
          const finalTarget = Math.min(Math.max(1, Number(job.targetPage) || 1), doc.numPages);
          if (myLoad === loadSeq && finalTarget !== pageNo) await goTo(finalTarget);
          return;
        }

        setMsg(`Loading ${name || 'book'}…`);
        count.textContent = '—';
        const lib = await engine();
        if (myLoad !== loadSeq) return;

        const task = lib.getDocument({
          url: `/book/${fileId}.pdf`,
          rangeChunkSize: 65536,
          disableAutoFetch: true,
          disableStream: false,
          enableXfa: false,
        });
        activeLoadingTask = task;
        const loadedDoc = await task.promise;
        if (myLoad !== loadSeq) {
          try { loadedDoc?.destroy?.(); } catch { /* ignore */ }
          return;
        }
        activeLoadingTask = null;
        cacheDoc(fileId, loadedDoc);
        doc = loadedDoc;
        pageNo = Math.min(Math.max(1, Number(job.targetPage) || 1), doc.numPages);
        render();
        await loadAnnot();
        const finalTarget = Math.min(Math.max(1, Number(job.targetPage) || 1), doc.numPages);
        if (myLoad === loadSeq && finalTarget !== pageNo) await goTo(finalTarget);
      } catch (err) {
        if (myLoad !== loadSeq) return;
        activeLoadingTask = null;
        setMsg(`Could not open this book (${err.message}).`);
      } finally {
        if (inFlight && inFlight.seq === myLoad) inFlight = null;
      }
    })();
    inFlight = job;
    return job.promise;
  }

  async function goTo(n) {
    if (!doc) return;
    const target = clamp(Number(n) || 1, 1, doc.numPages);
    if (target === pageNo) return;
    if (draft) finishDraft();
    // Never block page rendering awaiting network save() — fire background save immediately!
    flushSaveInBackground(false);
    cancelPrefetch();
    clearTimeout(wheelSettleTimer);
    wheelSettleTimer = 0;
    pinch = null;
    pageNo = target;
    render();
    await loadAnnot();
  }
  const next = () => goTo(pageNo + 1);
  const prev = () => goTo(pageNo - 1);

  prevBtn.addEventListener('click', prev);
  nextBtn.addEventListener('click', next);

  // ---- Jump to page by typing -------------------------------------------------------------------
  function editPage() {
    if (!doc) return;
    const box = document.createElement('input');
    box.type = 'number';
    box.min = '1';
    box.max = String(doc.numPages);
    box.value = String(pageNo);
    box.inputMode = 'numeric';
    box.className = 'bv-jump';
    box.setAttribute('aria-label', 'Go to page');
    count.replaceWith(box);
    box.focus();
    box.select();
    let done = false;
    const finish = (go) => {
      if (done) return;
      done = true;
      const n = Number(box.value);
      box.replaceWith(count);
      if (go && Number.isFinite(n) && n >= 1) goTo(n);
    };
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    box.addEventListener('blur', () => finish(true));
  }
  count.addEventListener('click', editPage);
  count.style.cursor = 'pointer';
  count.title = 'Tap to type a page number';

  // ---- ±10 jumps --------------------------------------------------------------------------------
  el.addEventListener('pointerdown', (e) => {
    const jump = e.target.closest('#bv-fwd10, #bv-back10');
    if (!jump || !doc) return;
    const step = jump.id === 'bv-fwd10' ? 10 : -10;
    const target = clamp(pageNo + step, 1, doc.numPages);
    count.textContent = `${target} / ${doc.numPages}`;
    goTo(target);
  }, { passive: true });

  // ---- Zoom buttons -----------------------------------------------------------------------------
  fitBtn.textContent = 'Fit';
  fitBtn.addEventListener('click', () => setZoom(1));
  el.querySelector('#bv-zoom').addEventListener('click', () => setZoom(1));
  el.querySelector('#bv-zoomin')?.addEventListener('click', () => setZoom(zoom * 1.15));
  el.querySelector('#bv-zoomout')?.addEventListener('click', () => setZoom(zoom / 1.15));

  // ---- Page metadata: bookmark + note -----------------------------------------------------------
  const markBtn = el.querySelector('#bv-mark');
  const noteBtn = el.querySelector('#bv-note');
  const notePop = el.querySelector('#bv-note-pop');
  const noteText = el.querySelector('#bv-note-text');
  function syncMeta() {
    markBtn?.setAttribute('aria-pressed', String(bookmarked));
    if (noteBtn) noteBtn.textContent = note ? 'Note •' : 'Note';
    if (noteText && document.activeElement !== noteText) noteText.value = note;
  }
  markBtn?.addEventListener('click', () => {
    bookmarked = !bookmarked;
    syncMeta();
    queueSave();
  });
  noteBtn?.addEventListener('click', () => {
    const show = notePop.hidden;
    notePop.hidden = !show;
    noteBtn.setAttribute('aria-expanded', String(show));
    if (show) { noteText.focus(); }
  });
  const commitNote = (restoreFocus = false) => {
    note = noteText.value.trim();
    syncMeta();
    queueSave();
    notePop.hidden = true;
    noteBtn?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) noteBtn?.focus();
  };
  el.querySelector('#bv-note-save')?.addEventListener('click', () => commitNote(true));
  el.querySelector('#bv-note-close')?.addEventListener('click', () => commitNote(true));
  notePop?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commitNote(true); }
  });

  // ---- Undo, Tools & Colors ---------------------------------------------------------------------
  el.querySelector('#bv-undo').addEventListener('click', () => {
    if (!strokes.length) return;
    strokes.pop();
    rebuildBase();
    queueSave();
  });

  el.querySelectorAll('[data-bv-tool]').forEach((b) => {
    b.addEventListener('click', () => {
      tool = b.dataset.bvTool;
      // Pick a highlight colour when switching to highlighter from a dark pen ink
      if (tool === 'highlighter' && !HL_COLORS.includes(color)) {
        color = HL_COLORS[0];
        colorsEl.querySelectorAll('.sw').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.color === color)));
      }
      el.querySelectorAll('[data-bv-tool]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    });
  });

  for (const c of INKS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.style.background = c;
    b.dataset.color = c;
    b.setAttribute('aria-pressed', String(c === color));
    b.setAttribute('aria-label', `Marking colour ${c}`);
    b.title = `Marking colour ${c}`;
    b.addEventListener('click', () => {
      color = c;
      colorsEl.querySelectorAll('.sw').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.color === c)));
    });
    colorsEl.appendChild(b);
  }

  el.querySelector('#bv-full').addEventListener('click', async () => {
    const box = el.closest('.rail-book') || el;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await box.requestFullscreen();
    } catch {
      box.classList.toggle('is-max');
    }
    setTimeout(() => { if (doc) render(); }, 250);
  });

  window.__bv = {
    get strokes() { return strokes.length; },
    get page() { return pageNo; },
    get book() { return currentId; },
    get annot() { return annotDebug; },
    get overlaySize() { return overlay ? [overlay.width, overlay.height, overlay.clientWidth, overlay.clientHeight] : null; },
    get cachePixels() { return pageCache.pixels; },
    get cacheCount() { return pageCache.size; },
    loadAnnot,
    save,
  };

  let rt = null;
  new ResizeObserver(() => {
    overlayRect = null;
    if (!doc) return;
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (needsRender && w > 16 && h > 16) {
      clearTimeout(rt);
      render();
      return;
    }
    if (w === lastStageW && h === lastStageH) return;
    clearTimeout(rt);
    rt = setTimeout(() => { if (doc) render(); }, 180);
  }).observe(stage);

  window.addEventListener('pagehide', () => { flushSaveInBackground(true); });
  window.addEventListener('beforeunload', () => { flushSaveInBackground(true); });

  return {
    load, goTo, next, prev,
    pageInfo: () => ({ page: pageNo, total: doc?.numPages || 0 }),
    annotationCount: () => strokes.length,
  };
}

export default mountBookView;
