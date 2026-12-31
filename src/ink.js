// The ink engine — Apple Notes / PencilKit-grade responsiveness on iPadOS Safari 26.
//
// Architecture:
//   .ink-page  — fixed 794×1123 A4 sheet + graph paper, moved purely via GPU translate3d/scale.
//   .ink-base  — committed strokes; GPU-transformed during pan/zoom/inertia, re-rasterized crisply
//                with spatial bbox culling on settle (zero synchronous gesture-start preview hitch).
//   #ink       — live layer: active variable-width ribbon/highlighter + ephemeral predicted tip,
//                Apple Pencil hover preview, eraser halo, and hold-to-snap shape preview.
//
// Persisted schema (strictly backward-compatible):
//   { strokes: [{ tool, pen, color, weight, dash, mode?, radius?, shape?, shades?,
//                 pts: [[x, y, pressure], ...] }], tool, updatedAt }
//
// mountInk(canvas, {module, unit, page, toolbarEl}) ->
//   {toPNG, toTutorImage, save, load, setPage, setTool, setTidy, undo, redo, clearPage,
//    tidyPoints, setZoom, zoomBy, resetView, fitPage, changeSeq, state}

const PALETTE = ['#14181f', '#2f6fed', '#dc2626', '#16a34a', '#f59e0b', '#7c3aed', '#db2777', '#64748b'];
const PAGE = { w: 794, h: 1123 };          // A4 at 96 dpi
const PEN_TYPES = [
  ['ballpoint', 'Ballpoint'], ['fountain', 'Fountain'], ['brush', 'Brush'],
  ['monoline', 'Monoline'], ['pencil', 'Pencil'], ['marker', 'Marker'],
];

// ---- Pure math & algorithm helpers (exported for headless unit verification) -------------------

export class OneEuroFilter {
  constructor({ minCutoff = 8.0, beta = 0.04, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }

  reset() {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }

  static alpha(dt, cutoff) {
    const r = 2 * Math.PI * cutoff * dt;
    return r / (r + 1);
  }

  filter(x, tMs, velocityScale = 1) {
    if (this.xPrev === null) {
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = tMs;
      return x;
    }
    const rawDt = (tMs - this.tPrev) / 1000;
    const dt = rawDt > 0.0005 ? Math.min(rawDt, 0.1) : 1 / 240;
    this.tPrev = tMs;
    const dx = (x - this.xPrev) / dt;
    const aD = OneEuroFilter.alpha(dt, this.dCutoff);
    const dxHat = this.dxPrev + aD * (dx - this.dxPrev);
    this.dxPrev = dxHat;
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat) * velocityScale;
    const aX = OneEuroFilter.alpha(dt, cutoff);
    const xHat = this.xPrev + aX * (x - this.xPrev);
    this.xPrev = xHat;
    return xHat;
  }
}

/** Isotropic 2D One-Euro filter: shared 2D speed prevents X/Y phase distortion around curves. */
export class OneEuroFilter2D {
  constructor({ minCutoff = 18.0, beta = 0.12, dCutoff = 4.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }

  reset() {
    this.xPrev = null;
    this.yPrev = null;
    this.dxPrev = 0;
    this.dyPrev = 0;
    this.tPrev = null;
  }

  filter(x, y, tMs, velocityScale = 1) {
    const tSafe = (typeof tMs === 'number' && Number.isFinite(tMs)) ? tMs : (this.tPrev != null ? this.tPrev + 1000 / 240 : 0);
    if (this.xPrev === null) {
      this.xPrev = x;
      this.yPrev = y;
      this.dxPrev = 0;
      this.dyPrev = 0;
      this.tPrev = tSafe;
      return [x, y, 0];
    }
    const rawDt = (tSafe - this.tPrev) / 1000;
    const dt = rawDt > 0.0005 ? Math.min(rawDt, 0.1) : 1 / 240;
    this.tPrev = rawDt > 0.0005 ? tSafe : (this.tPrev + dt * 1000);
    const dx = (x - this.xPrev) / dt;
    const dy = (y - this.yPrev) / dt;
    const aD = OneEuroFilter.alpha(dt, this.dCutoff);
    const dxHat = this.dxPrev + aD * (dx - this.dxPrev);
    const dyHat = this.dyPrev + aD * (dy - this.dyPrev);
    this.dxPrev = dxHat;
    this.dyPrev = dyHat;
    const speed = Math.hypot(dxHat, dyHat) * Math.max(1, velocityScale || 1);
    const cutoff = this.minCutoff + this.beta * speed;
    const a = OneEuroFilter.alpha(dt, cutoff);
    const xHat = this.xPrev + a * (x - this.xPrev);
    const yHat = this.yPrev + a * (y - this.yPrev);
    this.xPrev = xHat;
    this.yPrev = yHat;
    return [xHat, yHat, speed];
  }
}

/**
 * Safari iPadOS often returns coalesced PointerEvents with identical or non-increasing timestamps.
 * Interpolates strictly monotonic timestamps across the frame span so velocity & filtering stay smooth.
 */
export function normalizeCoalescedTimestamps(events, prevTs, fallbackTs) {
  const n = events ? events.length : 0;
  if (n === 0) return [];
  const lastEventTs = events[n - 1] && typeof events[n - 1].timeStamp === 'number' && Number.isFinite(events[n - 1].timeStamp)
    ? events[n - 1].timeStamp
    : fallbackTs;
  const endTs = (typeof lastEventTs === 'number' && Number.isFinite(lastEventTs) && lastEventTs > prevTs + 0.2)
    ? lastEventTs
    : prevTs + Math.max(1000 / 240, Math.min(16.67, (fallbackTs - prevTs) || (1000 / 240)));
  const span = Math.max(1, Math.min(20, endTs - prevTs));

  const out = new Array(n);
  let cursor = prevTs;
  for (let i = 0; i < n; i++) {
    const raw = events[i] && typeof events[i].timeStamp === 'number' && Number.isFinite(events[i].timeStamp)
      ? events[i].timeStamp
      : NaN;
    const interp = prevTs + (span * (i + 1)) / n;
    if (Number.isFinite(raw) && raw > cursor + 0.2 && raw <= endTs + 0.5) {
      out[i] = raw;
    } else {
      out[i] = Math.max(cursor + 0.5, interp);
    }
    cursor = out[i];
  }
  return out;
}

/** Pure pinch-to-zoom viewport math (exported for unit verification). */
export function computePinchStep({ pinch, ax, ay, bx, by, rectLeft = 0, rectTop = 0, minZoom = 0.25, maxZoom = 5 }) {
  const dist = Math.hypot(ax - bx, ay - by);
  if (dist <= 0 || !pinch || pinch.dist <= 0) return null;
  const cx = (ax + bx) * 0.5 - rectLeft;
  const cy = (ay + by) * 0.5 - rectTop;
  const zoom = Math.min(maxZoom, Math.max(minZoom, pinch.zoom * (dist / pinch.dist)));
  const panX = cx - pinch.pageX * zoom;
  const panY = cy - pinch.pageY * zoom;
  return { zoom, panX, panY, cx, cy, dist };
}

/** Rock-solid palm rejection state machine (exported for unit verification). */
export function createPalmRejector(opts = {}) {
  const postPenGraceMs = opts.postPenGraceMs ?? 280;
  const penLandCancelMs = opts.penLandCancelMs ?? 140;
  const hoverGuardMs = opts.hoverGuardMs ?? 120;
  // On iPadOS Safari, normal fingers report width/height ~40-58px (thumbs up to ~68px).
  // Real palm contacts are >80px wide/tall or >5600px² area.
  const maxPalmDim = opts.maxPalmDim ?? 80;
  const maxPalmArea = opts.maxPalmArea ?? 5600;
  const maxRevertMove = opts.maxRevertMove ?? 28;

  const state = {
    activePenId: null,
    lastPenAt: -Infinity,
    lastHoverAt: -Infinity,
    touchStartAt: -Infinity,
    touchMovedDist: 0,
  };

  function isPalmContact(ev, scale = 1) {
    if (!ev) return false;
    const w = typeof ev.width === 'number' ? ev.width : 0;
    const h = typeof ev.height === 'number' ? ev.height : 0;
    if (w <= 0 && h <= 0) return false;
    return w > maxPalmDim * scale || h > maxPalmDim * scale || (w * h > maxPalmArea * scale * scale);
  }

  function onPenHover(now) {
    state.lastHoverAt = now;
  }

  function onPenDown(now, pointerId) {
    state.activePenId = pointerId;
    state.lastPenAt = now;
    const recentTouch = (now - state.touchStartAt) <= penLandCancelMs;
    const smallDrift = state.touchMovedDist <= maxRevertMove;
    const revertPan = recentTouch || smallDrift;
    state.touchStartAt = -Infinity;
    state.touchMovedDist = 0;
    return { cancelTouchGesture: true, revertPan };
  }

  function onPenMove(now, pointerId) {
    if (state.activePenId === pointerId) state.lastPenAt = now;
  }

  function onPenUp(now, pointerId) {
    if (state.activePenId === pointerId || pointerId == null) {
      state.activePenId = null;
      state.lastPenAt = now;
    }
  }

  function shouldAcceptTouchDown(ev, now, activeTouchCount = 0) {
    if (state.activePenId !== null) return false;
    if ((now - state.lastPenAt) < postPenGraceMs) return false;
    // When a 2nd finger lands to start a 2-finger pinch-zoom, allow wider thumb contacts and ignore hover guard
    if (activeTouchCount >= 1) {
      if (isPalmContact(ev, 1.35)) return false;
      return true;
    }
    if (isPalmContact(ev)) return false;
    if ((now - state.lastHoverAt) < hoverGuardMs) return false;
    state.touchStartAt = now;
    state.touchMovedDist = 0;
    return true;
  }

  function shouldAcceptTouchMove(ev, isPinching = false) {
    if (state.activePenId !== null) return false;
    // Never interrupt an active 2-finger pinch when a thumb rolls slightly flatter
    if (isPinching) return true;
    if (isPalmContact(ev)) return false;
    return true;
  }

  function noteTouchMove(dist) {
    state.touchMovedDist += dist;
  }

  function clearTouch() {
    state.touchStartAt = -Infinity;
    state.touchMovedDist = 0;
  }

  return {
    state,
    isPalmContact,
    onPenHover,
    onPenDown,
    onPenMove,
    onPenUp,
    shouldAcceptTouchDown,
    shouldAcceptTouchMove,
    noteTouchMove,
    clearTouch,
  };
}

// ---- Geometry helpers -------------------------------------------------------------------------

function dist2ToSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  if (len === 0) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len;
  t = Math.max(0, Math.min(1, t));
  return (p[0] - (a[0] + t * dx)) ** 2 + (p[1] - (a[1] + t * dy)) ** 2;
}

function segmentsIntersect(a0, a1, b0, b1) {
  const ax = a1[0] - a0[0], ay = a1[1] - a0[1];
  const bx = b1[0] - b0[0], by = b1[1] - b0[1];
  const d = ax * by - ay * bx;
  if (Math.abs(d) < 1e-9) return false;
  const cx = b0[0] - a0[0], cy = b0[1] - a0[1];
  const t = (cx * by - cy * bx) / d;
  const u = (cx * ay - cy * ax) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

function segDist2(a0, a1, b0, b1) {
  if (segmentsIntersect(a0, a1, b0, b1)) return 0;
  return Math.min(
    dist2ToSegment(a0, b0, b1),
    dist2ToSegment(a1, b0, b1),
    dist2ToSegment(b0, a0, a1),
    dist2ToSegment(b1, a0, a1),
  );
}

function rdpIndices(pts, eps) {
  const n = pts.length;
  const keep = new Uint8Array(n);
  if (n === 0) return keep;
  keep[0] = 1;
  keep[n - 1] = 1;
  if (n < 3) return keep;
  const sq = eps * eps;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let best = -1, bestD = 0;
    for (let i = a + 1; i < b; i++) {
      const d = dist2ToSegment(pts[i], pts[a], pts[b]);
      if (d > bestD) { bestD = d; best = i; }
    }
    if (best > 0 && bestD > sq) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return keep;
}

function rdp(pts, eps) {
  if (pts.length < 3) return pts.slice();
  const keep = rdpIndices(pts, eps);
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function resampleClosed(pts, count) {
  const n = pts.length;
  if (n < 2) return pts.slice();
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const total = cum[n - 1];
  if (total < 1e-6) return pts.slice();
  const out = [];
  let j = 1;
  for (let k = 0; k < count; k++) {
    const target = (k / count) * total;
    while (j < n - 1 && cum[j] < target) j++;
    const prev = cum[j - 1], seg = cum[j] - prev || 1;
    const t = Math.max(0, Math.min(1, (target - prev) / seg));
    const a = pts[j - 1], b = pts[j];
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

function snapAxisEndpoint(p0, p1, snapDeg = 5) {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [p1[0], p1[1]];
  const ang = Math.atan2(dy, dx);
  const snapRad = (snapDeg * Math.PI) / 180;
  const nearest = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);
  if (Math.abs(ang - nearest) <= snapRad) {
    return [p0[0] + Math.cos(nearest) * len, p0[1] + Math.sin(nearest) * len];
  }
  return [p1[0], p1[1]];
}

/**
 * Hold-to-Snap smart shape recognizer.
 * Recognizes straight lines, arrows, circles/ellipses, rectangles, and triangles.
 * Always outputs clean [[x, y, pressure], ...] 3-tuples for 100% backend/export compatibility.
 */
export function recognizeShape(rawPts) {
  if (!Array.isArray(rawPts) || rawPts.length < 4) return null;

  // Compute total path length & average pressure
  let totalLen = 0;
  let pSum = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < rawPts.length; i++) {
    const p = rawPts[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
    pSum += (typeof p[2] === 'number' ? p[2] : 0.5);
    if (i > 0) totalLen += Math.hypot(p[0] - rawPts[i - 1][0], p[1] - rawPts[i - 1][1]);
  }
  const avgP = Math.round((pSum / rawPts.length) * 1000) / 1000;
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (totalLen < 28 || diag < 20) return null;

  const p0 = rawPts[0];
  const pLast = rawPts[rawPts.length - 1];
  const chord = Math.hypot(pLast[0] - p0[0], pLast[1] - p0[1]);

  // 1. Straight line
  if (chord > 20 && chord / totalLen >= 0.90) {
    let maxDev = 0;
    for (let i = 1; i < rawPts.length - 1; i++) {
      const d = Math.sqrt(dist2ToSegment(rawPts[i], p0, pLast));
      if (d > maxDev) maxDev = d;
    }
    if (maxDev <= Math.max(8, chord * 0.085)) {
      const [ex, ey] = snapAxisEndpoint(p0, pLast, 5);
      return {
        kind: 'line',
        pts: [[p0[0], p0[1], avgP], [ex, ey, avgP]],
      };
    }
  }

  // 2. Arrow: straight shaft followed by a sharp reversal barb/head near the tip
  if (rawPts.length >= 8 && chord > 24) {
    let tipIdx = -1;
    let tipDist = 0;
    const minTip = Math.floor(rawPts.length * 0.35);
    const maxTip = Math.floor(rawPts.length * 0.94);
    for (let i = minTip; i <= maxTip; i++) {
      const d = Math.hypot(rawPts[i][0] - p0[0], rawPts[i][1] - p0[1]);
      if (d > tipDist) { tipDist = d; tipIdx = i; }
    }
    if (tipIdx > 2 && tipIdx < rawPts.length - 2 && tipDist > 34) {
      const tip = rawPts[tipIdx];
      let shaftLen = 0, shaftMaxDev = 0;
      for (let i = 1; i <= tipIdx; i++) {
        shaftLen += Math.hypot(rawPts[i][0] - rawPts[i - 1][0], rawPts[i][1] - rawPts[i - 1][1]);
        const dev = Math.sqrt(dist2ToSegment(rawPts[i], p0, tip));
        if (dev > shaftMaxDev) shaftMaxDev = dev;
      }
      let headLen = 0, headMaxFromTip = 0;
      for (let i = tipIdx + 1; i < rawPts.length; i++) {
        headLen += Math.hypot(rawPts[i][0] - rawPts[i - 1][0], rawPts[i][1] - rawPts[i - 1][1]);
        const dt = Math.hypot(rawPts[i][0] - tip[0], rawPts[i][1] - tip[1]);
        if (dt > headMaxFromTip) headMaxFromTip = dt;
      }
      const ux = (tip[0] - p0[0]) / tipDist, uy = (tip[1] - p0[1]) / tipDist;
      const hx = pLast[0] - tip[0], hy = pLast[1] - tip[1];
      const hNorm = Math.hypot(hx, hy) || 1;
      const backDot = (hx * ux + hy * uy) / hNorm;
      if (
        shaftLen > 34 &&
        tipDist / shaftLen >= 0.88 &&
        shaftMaxDev <= Math.max(8, tipDist * 0.09) &&
        headLen >= Math.max(10, tipDist * 0.12) &&
        headLen <= tipDist * 0.85 &&
        headMaxFromTip <= tipDist * 0.45 &&
        headMaxFromTip >= Math.max(7, tipDist * 0.09) &&
        backDot < -0.15
      ) {
        const [ex, ey] = snapAxisEndpoint(p0, tip, 5);
        const ang = Math.atan2(ey - p0[1], ex - p0[0]);
        const headSize = Math.max(11, Math.min(28, tipDist * 0.17));
        const wingAng = 0.52; // ~30 degrees
        const lx = ex - Math.cos(ang - wingAng) * headSize;
        const ly = ey - Math.sin(ang - wingAng) * headSize;
        const rx = ex - Math.cos(ang + wingAng) * headSize;
        const ry = ey - Math.sin(ang + wingAng) * headSize;
        return {
          kind: 'arrow',
          pts: [
            [p0[0], p0[1], avgP],
            [ex, ey, avgP],
            [lx, ly, avgP],
            [ex, ey, avgP],
            [rx, ry, avgP],
          ],
        };
      }
    }
  }

  // 3. Closed shapes: Circle/Ellipse, Rectangle, Triangle
  const closeGap = Math.hypot(pLast[0] - p0[0], pLast[1] - p0[1]);
  if (closeGap > Math.max(30, diag * 0.36) || totalLen < diag * 1.75) return null;

  const M = 64;
  const ring = resampleClosed(rawPts, M);
  if (ring.length < 12) return null;

  let cx = 0, cy = 0;
  for (let i = 0; i < ring.length; i++) { cx += ring[i][0]; cy += ring[i][1]; }
  cx /= ring.length; cy /= ring.length;

  // Covariance principal angle
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < ring.length; i++) {
    const dx = ring[i][0] - cx, dy = ring[i][1] - cy;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  sxx /= ring.length; syy /= ring.length; sxy /= ring.length;
  let theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);

  // --- Candidate A: Circle / Ellipse ---
  let ellCand = null;
  {
    const cos = Math.cos(-theta), sin = Math.sin(-theta);
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (let i = 0; i < ring.length; i++) {
      const dx = ring[i][0] - cx, dy = ring[i][1] - cy;
      const u = dx * cos - dy * sin, v = dx * sin + dy * cos;
      if (u < uMin) uMin = u; if (u > uMax) uMax = u;
      if (v < vMin) vMin = v; if (v > vMax) vMax = v;
    }
    let rx = Math.max(4, (uMax - uMin) * 0.5);
    let ry = Math.max(4, (vMax - vMin) * 0.5);
    // Refine center to bounding center in principal frame
    const du = (uMin + uMax) * 0.5, dv = (vMin + vMax) * 0.5;
    const eCx = cx + du * Math.cos(theta) - dv * Math.sin(theta);
    const eCy = cy + du * Math.sin(theta) + dv * Math.cos(theta);
    const ratio = Math.min(rx, ry) / Math.max(rx, ry);
    let eTheta = theta;
    if (ratio >= 0.84) {
      const r = (rx + ry) * 0.5;
      rx = r; ry = r; eTheta = 0;
    } else {
      const snapRad = (8 * Math.PI) / 180;
      const nearest = Math.round(eTheta / (Math.PI / 2)) * (Math.PI / 2);
      if (Math.abs(eTheta - nearest) <= snapRad) eTheta = nearest;
    }
    const c2 = Math.cos(-eTheta), s2 = Math.sin(-eTheta);
    let sqErr = 0, maxErr = 0;
    for (let i = 0; i < ring.length; i++) {
      const dx = ring[i][0] - eCx, dy = ring[i][1] - eCy;
      const u = dx * c2 - dy * s2, v = dx * s2 + dy * c2;
      const f = (u * u) / (rx * rx) + (v * v) / (ry * ry) - 1;
      const grad = 2 * Math.hypot(u / (rx * rx), v / (ry * ry)) || 1e-6;
      const err = Math.abs(f) / grad;
      sqErr += err * err;
      if (err > maxErr) maxErr = err;
    }
    const rms = Math.sqrt(sqErr / ring.length) / diag;
    const maxN = maxErr / diag;
    if (rms < 0.052 && maxN < 0.14) {
      const segs = 48;
      const pts = [];
      const ct = Math.cos(eTheta), stt = Math.sin(eTheta);
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const u = Math.cos(a) * rx, v = Math.sin(a) * ry;
        pts.push([eCx + u * ct - v * stt, eCy + u * stt + v * ct, avgP]);
      }
      ellCand = { kind: 'ellipse', rms, pts };
    }
  }

  // --- Candidate B: Rectangle (OBB perimeter fit) ---
  let rectCand = null;
  {
    let bestRms = Infinity, bestMax = Infinity, bestBox = null;
    const candAngles = [0, theta];
    for (let deg = -42; deg <= 45; deg += 3) candAngles.push((deg * Math.PI) / 180);
    for (const ang of candAngles) {
      const c = Math.cos(-ang), s = Math.sin(-ang);
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (let i = 0; i < ring.length; i++) {
        const dx = ring[i][0] - cx, dy = ring[i][1] - cy;
        const u = dx * c - dy * s, v = dx * s + dy * c;
        if (u < u0) u0 = u; if (u > u1) u1 = u;
        if (v < v0) v0 = v; if (v > v1) v1 = v;
      }
      const bw = u1 - u0, bh = v1 - v0;
      if (bw < 14 || bh < 14) continue;
      let sqErr = 0, maxErr = 0;
      const sideHits = [0, 0, 0, 0];
      const tol = Math.max(8, Math.min(bw, bh) * 0.22);
      for (let i = 0; i < ring.length; i++) {
        const dx = ring[i][0] - cx, dy = ring[i][1] - cy;
        const u = dx * c - dy * s, v = dx * s + dy * c;
        const dL = u - u0, dR = u1 - u, dT = v - v0, dB = v1 - v;
        const dMin = Math.min(dL, dR, dT, dB);
        sqErr += dMin * dMin;
        if (dMin > maxErr) maxErr = dMin;
        if (dL <= tol) sideHits[0]++;
        if (dR <= tol) sideHits[1]++;
        if (dT <= tol) sideHits[2]++;
        if (dB <= tol) sideHits[3]++;
      }
      if (sideHits[0] < 3 || sideHits[1] < 3 || sideHits[2] < 3 || sideHits[3] < 3) continue;
      const rms = Math.sqrt(sqErr / ring.length) / diag;
      if (rms < bestRms) {
        bestRms = rms;
        bestMax = maxErr / diag;
        bestBox = { ang, u0, u1, v0, v1 };
      }
    }
    if (bestBox && bestRms < 0.046 && bestMax < 0.13) {
      let a = bestBox.ang;
      const snapRad = (8 * Math.PI) / 180;
      const nearest = Math.round(a / (Math.PI / 2)) * (Math.PI / 2);
      if (Math.abs(a - nearest) <= snapRad) {
        a = nearest;
        // Recompute bounds at snapped angle
        const c = Math.cos(-a), s = Math.sin(-a);
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
        for (let i = 0; i < ring.length; i++) {
          const dx = ring[i][0] - cx, dy = ring[i][1] - cy;
          const u = dx * c - dy * s, v = dx * s + dy * c;
          if (u < u0) u0 = u; if (u > u1) u1 = u;
          if (v < v0) v0 = v; if (v > v1) v1 = v;
        }
        bestBox = { ang: a, u0, u1, v0, v1 };
      }
      const { u0, u1, v0, v1 } = bestBox;
      const c = Math.cos(a), s = Math.sin(a);
      const toWorld = (u, v) => [cx + u * c - v * s, cy + u * s + v * c, avgP];
      const c0 = toWorld(u0, v0);
      rectCand = {
        kind: 'rect',
        rms: bestRms,
        pts: [c0, toWorld(u1, v0), toWorld(u1, v1), toWorld(u0, v1), [c0[0], c0[1], avgP]],
      };
    }
  }

  // --- Candidate C: Triangle (maximum-area inscribed triangle) ---
  let triCand = null;
  {
    let i0 = 0, bestD0 = -1;
    for (let i = 0; i < ring.length; i++) {
      const d = (ring[i][0] - cx) ** 2 + (ring[i][1] - cy) ** 2;
      if (d > bestD0) { bestD0 = d; i0 = i; }
    }
    let i1 = 0, bestD1 = -1;
    for (let i = 0; i < ring.length; i++) {
      const d = (ring[i][0] - ring[i0][0]) ** 2 + (ring[i][1] - ring[i0][1]) ** 2;
      if (d > bestD1) { bestD1 = d; i1 = i; }
    }
    const area2 = (a, b, c) => Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    let i2 = 0, bestA = -1;
    for (let i = 0; i < ring.length; i++) {
      const ar = area2(ring[i0], ring[i1], ring[i]);
      if (ar > bestA) { bestA = ar; i2 = i; }
    }
    // Refine all 3 vertices once to maximize triangle area
    const idxs = [i0, i1, i2];
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < 3; k++) {
        const a = ring[idxs[(k + 1) % 3]], b = ring[idxs[(k + 2) % 3]];
        let bestK = idxs[k], bestAr = area2(a, b, ring[bestK]);
        for (let i = 0; i < ring.length; i++) {
          const ar = area2(a, b, ring[i]);
          if (ar > bestAr) { bestAr = ar; bestK = i; }
        }
        idxs[k] = bestK;
      }
    }
    idxs.sort((a, b) => a - b);
    const v = [ring[idxs[0]], ring[idxs[1]], ring[idxs[2]]];
    const s0 = Math.hypot(v[1][0] - v[0][0], v[1][1] - v[0][1]);
    const s1 = Math.hypot(v[2][0] - v[1][0], v[2][1] - v[1][1]);
    const s2 = Math.hypot(v[0][0] - v[2][0], v[0][1] - v[2][1]);
    const minSide = Math.min(s0, s1, s2);
    if (minSide >= diag * 0.22) {
      let sqErr = 0, maxErr = 0;
      const edgeHits = [0, 0, 0];
      const tol = Math.max(8, diag * 0.14);
      for (let i = 0; i < ring.length; i++) {
        const d0 = Math.sqrt(dist2ToSegment(ring[i], v[0], v[1]));
        const d1 = Math.sqrt(dist2ToSegment(ring[i], v[1], v[2]));
        const d2 = Math.sqrt(dist2ToSegment(ring[i], v[2], v[0]));
        const dm = Math.min(d0, d1, d2);
        sqErr += dm * dm;
        if (dm > maxErr) maxErr = dm;
        if (d0 <= tol) edgeHits[0]++;
        if (d1 <= tol) edgeHits[1]++;
        if (d2 <= tol) edgeHits[2]++;
      }
      const rms = Math.sqrt(sqErr / ring.length) / diag;
      const maxN = maxErr / diag;
      if (rms < 0.046 && maxN < 0.13 && edgeHits[0] >= 4 && edgeHits[1] >= 4 && edgeHits[2] >= 4) {
        // Snap near-horizontal/vertical base edge if within 5 degrees
        const pts = [
          [v[0][0], v[0][1], avgP],
          [v[1][0], v[1][1], avgP],
          [v[2][0], v[2][1], avgP],
          [v[0][0], v[0][1], avgP],
        ];
        triCand = { kind: 'triangle', rms, pts };
      }
    }
  }

  // Pick the best-fitting closed shape by normalized geometric RMS error
  const candidates = [ellCand, rectCand, triCand].filter(Boolean);
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.rms - b.rms);
  return { kind: candidates[0].kind, pts: candidates[0].pts };
}

// ---- Procedural Graphite Paper-Grain Texture (zero external assets) ---------------------------

function hash2(x, y) {
  let n = (x * 374761393 + y * 668265263) ^ (x * 1274126177);
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function periodicNoise(x, y, cellSize, periodCells) {
  const gx = x / cellSize, gy = y / cellSize;
  const x0 = Math.floor(gx), y0 = Math.floor(gy);
  const fx = gx - x0, fy = gy - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const ix0 = ((x0 % periodCells) + periodCells) % periodCells;
  const iy0 = ((y0 % periodCells) + periodCells) % periodCells;
  const ix1 = (ix0 + 1) % periodCells;
  const iy1 = (iy0 + 1) % periodCells;
  const a = hash2(ix0, iy0), b = hash2(ix1, iy0);
  const c = hash2(ix0, iy1), d = hash2(ix1, iy1);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}

function parseColorRgb(color) {
  if (typeof color !== 'string') return [20, 24, 31];
  const hex = color.trim();
  if (hex.startsWith('#')) {
    if (hex.length === 4) {
      return [
        parseInt(hex[1] + hex[1], 16) || 20,
        parseInt(hex[2] + hex[2], 16) || 24,
        parseInt(hex[3] + hex[3], 16) || 31,
      ];
    }
    if (hex.length >= 7) {
      return [
        parseInt(hex.slice(1, 3), 16) || 0,
        parseInt(hex.slice(3, 5), 16) || 0,
        parseInt(hex.slice(5, 7), 16) || 0,
      ];
    }
  }
  const m = hex.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return [20, 24, 31];
}

const GRAIN_SIZE = 128;
let grainField = null;
const grainTileCache = new Map();             // `${color}|${shaded}` -> HTMLCanvasElement
const grainPatternCache = new WeakMap();      // ctx -> Map<key, CanvasPattern>

function getGrainField() {
  if (grainField) return grainField;
  grainField = new Float32Array(GRAIN_SIZE * GRAIN_SIZE);
  for (let y = 0; y < GRAIN_SIZE; y++) {
    for (let x = 0; x < GRAIN_SIZE; x++) {
      const f1 = hash2(x, y);
      const f2 = periodicNoise(x, y, 4, GRAIN_SIZE / 4);
      const f3 = periodicNoise(x + 17, y + 31, 16, GRAIN_SIZE / 16);
      grainField[y * GRAIN_SIZE + x] = 0.50 * f1 + 0.34 * f2 + 0.16 * f3;
    }
  }
  return grainField;
}

function getGraphitePattern(ctx, color, shaded = false) {
  if (typeof document === 'undefined' || typeof ctx.createPattern !== 'function') return null;
  const key = `${color}|${shaded ? 1 : 0}`;
  let perCtx = grainPatternCache.get(ctx);
  if (perCtx && perCtx.has(key)) return perCtx.get(key);

  let tile = grainTileCache.get(key);
  if (!tile) {
    tile = document.createElement('canvas');
    tile.width = GRAIN_SIZE;
    tile.height = GRAIN_SIZE;
    const tctx = tile.getContext('2d');
    if (!tctx) return null;
    const img = tctx.createImageData(GRAIN_SIZE, GRAIN_SIZE);
    const data = img.data;
    const [r, g, b] = parseColorRgb(color);
    const field = getGrainField();
    for (let i = 0; i < field.length; i++) {
      const gVal = field[i];
      const norm = shaded
        ? Math.max(0, Math.min(0.92, (gVal - 0.30) * 1.65))
        : Math.max(0.08, Math.min(1.0, (gVal - 0.14) * 1.48));
      const idx = i * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = Math.round(norm * (shaded ? 175 : 238));
    }
    tctx.putImageData(img, 0, 0);
    if (grainTileCache.size >= 24) {
      const oldest = grainTileCache.keys().next().value;
      grainTileCache.delete(oldest);
    }
    grainTileCache.set(key, tile);
  }

  const pat = ctx.createPattern(tile, 'repeat');
  if (!pat) return null;
  if (!perCtx) { perCtx = new Map(); grainPatternCache.set(ctx, perCtx); }
  if (perCtx.size >= 24) {
    const oldest = perCtx.keys().next().value;
    perCtx.delete(oldest);
  }
  perCtx.set(key, pat);
  return pat;
}

// ---- Tilt extraction --------------------------------------------------------------------------

function extractTilt(e) {
  let altitude = Math.PI / 2;
  let azimuth = 0;
  let hasTilt = false;
  if (
    typeof e.altitudeAngle === 'number' &&
    Number.isFinite(e.altitudeAngle) &&
    e.altitudeAngle > 0 &&
    e.altitudeAngle < Math.PI / 2 - 0.01
  ) {
    altitude = e.altitudeAngle;
    azimuth = (typeof e.azimuthAngle === 'number' && Number.isFinite(e.azimuthAngle)) ? e.azimuthAngle : 0;
    hasTilt = true;
  } else if (
    typeof e.tiltX === 'number' &&
    typeof e.tiltY === 'number' &&
    (e.tiltX !== 0 || e.tiltY !== 0)
  ) {
    const tx = (e.tiltX * Math.PI) / 180;
    const ty = (e.tiltY * Math.PI) / 180;
    const tanA = Math.hypot(Math.tan(tx), Math.tan(ty));
    altitude = Math.atan2(1, tanA);
    azimuth = Math.atan2(ty, tx);
    hasTilt = true;
  }
  // Natural upright Apple Pencil writing is ~55–80°; graphite tilt-to-shade kicks in smoothly < 54°.
  const shade = hasTilt ? Math.max(0, Math.min(1, (0.95 - altitude) / 0.62)) : 0;
  return { altitude, azimuth, shade, hasTilt };
}

// ---- Ribbon & stroke rendering ----------------------------------------------------------------

function smoothstep(t) {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function nibWidth(s, pressure, segStep, tangentAngle, shade) {
  const w = s.weight || 2.6;
  const p = Math.max(0.04, Math.min(1, typeof pressure === 'number' ? pressure : 0.5));
  if (s.tool !== 'pen') return w;

  // Subtle velocity thinning estimated from point spacing (works identically live & replayed)
  const velThin = segStep > 0 ? Math.max(0.80, Math.min(1.06, 1.04 - segStep * 0.0085)) : 1;

  switch (s.pen) {
    case 'fountain': {
      // Classic calligraphic chisel modulation at ~35 deg nib angle
      const nibMod = tangentAngle != null ? (0.76 + 0.34 * Math.abs(Math.sin(tangentAngle - 0.61))) : 1;
      return w * (0.28 + 1.52 * Math.pow(p, 1.08)) * nibMod * velThin;
    }
    case 'brush':
      return w * (0.32 + 2.15 * Math.pow(p, 1.12)) * Math.max(0.74, velThin);
    case 'monoline':
      return w;
    case 'marker':
      return w * (0.88 + 0.45 * p);
    case 'pencil': {
      const baseW = w * (0.52 + 0.78 * p);
      return baseW * (1 + (shade || 0) * 3.8);
    }
    default: // ballpoint
      return w * (0.56 + 0.96 * Math.pow(p, 0.88)) * velThin;
  }
}

function paintSmoothPath(ctx, pts, sharpCorners = false) {
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.moveTo(pts[0][0], pts[0][1]);
    ctx.lineTo(pts[0][0] + 0.01, pts[0][1] + 0.01);
    ctx.stroke();
    return;
  }
  if (sharpCorners || pts.length === 2) {
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    return;
  }
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    ctx.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last[0], last[1]);
  ctx.stroke();
}

/**
 * Renders a seamless variable-width filled ribbon polygon (zero round-cap overlap beads!).
 * Interpolates via quadratic-midpoint Bezier with velocity+pressure+taper dynamics and smooth
 * semicircular end-caps + outer-corner bevels.
 */
function paintVariableRibbon(ctx, s, pts, shades, fillStyle) {
  const n = pts.length;
  if (n === 0) return;

  if (n === 1) {
    const p = pts[0];
    const sh = shades ? (shades[0] || 0) : 0;
    const r = Math.max(0.55, nibWidth(s, p[2], 0, null, sh) * 0.5);
    ctx.beginPath();
    ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
    ctx.fillStyle = fillStyle;
    ctx.fill();
    return;
  }

  // Compute cumulative arc length and raw target half-widths
  const arc = new Float64Array(n);
  const rawR = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    arc[i] = arc[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const totalLen = arc[n - 1];
  if (totalLen < 0.25) {
    const p = pts[0];
    const sh = shades ? (shades[0] || 0) : 0;
    const r = Math.max(0.55, nibWidth(s, p[2], 0, null, sh) * 0.5);
    ctx.beginPath();
    ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
    ctx.fillStyle = fillStyle;
    ctx.fill();
    return;
  }

  const shouldTaper = !s.shape && totalLen > 6 && s.pen !== 'marker' && s.pen !== 'monoline';
  const taperInLen = Math.min(totalLen * 0.22, Math.max(5, (s.weight || 2.6) * 2.4));
  const taperOutLen = Math.min(totalLen * 0.28, Math.max(7, (s.weight || 2.6) * 3.6));

  for (let i = 0; i < n; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(n - 1, i + 1)];
    const step = i > 0 ? Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) : 0;
    const ang = Math.atan2(next[1] - prev[1], next[0] - prev[0]);
    const sh = shades ? (shades[i] || 0) : 0;
    let r = Math.max(0.35, nibWidth(s, pts[i][2], step, ang, sh) * 0.5);
    if (shouldTaper) {
      const inT = taperInLen > 0 ? (0.58 + 0.42 * smoothstep(arc[i] / taperInLen)) : 1;
      const outT = taperOutLen > 0 ? (0.36 + 0.64 * smoothstep((totalLen - arc[i]) / taperOutLen)) : 1;
      r = Math.max(0.32, r * Math.min(inT, outT));
    }
    rawR[i] = r;
  }

  // Smooth half-widths with 1-pass binomial filter so radius transitions are seamless
  const radii = new Float64Array(n);
  radii[0] = rawR[0];
  radii[n - 1] = rawR[n - 1];
  for (let i = 1; i < n - 1; i++) {
    radii[i] = rawR[i - 1] * 0.25 + rawR[i] * 0.5 + rawR[i + 1] * 0.25;
  }

  // Densify via quadratic midpoint Bezier so curves are silky smooth at high zoom
  const sx = [], sy = [], sr = [];
  const pushSample = (x, y, r) => {
    const len = sx.length;
    if (len > 0) {
      const dx = x - sx[len - 1], dy = y - sy[len - 1];
      if (dx * dx + dy * dy < 0.04) return;
    }
    sx.push(x); sy.push(y); sr.push(r);
  };

  pushSample(pts[0][0], pts[0][1], radii[0]);
  if (n === 2) {
    pushSample(pts[1][0], pts[1][1], radii[1]);
  } else {
    let p0x = pts[0][0], p0y = pts[0][1], p0r = radii[0];
    for (let i = 1; i < n - 1; i++) {
      const cx = pts[i][0], cy = pts[i][1], cr = radii[i];
      const p2x = (cx + pts[i + 1][0]) * 0.5;
      const p2y = (cy + pts[i + 1][1]) * 0.5;
      const p2r = (cr + radii[i + 1]) * 0.5;
      const segLen = Math.hypot(cx - p0x, cy - p0y) + Math.hypot(p2x - cx, p2y - cy);
      const stepPx = Math.max(1.6, Math.min(5, cr * 0.65));
      const steps = Math.max(1, Math.min(12, Math.ceil(segLen / stepPx)));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps, mt = 1 - t;
        const x = mt * mt * p0x + 2 * mt * t * cx + t * t * p2x;
        const y = mt * mt * p0y + 2 * mt * t * cy + t * t * p2y;
        const r = mt * mt * p0r + 2 * mt * t * cr + t * t * p2r;
        pushSample(x, y, r);
      }
      p0x = p2x; p0y = p2y; p0r = p2r;
    }
    // Final half-segment to last point
    const lx = pts[n - 1][0], ly = pts[n - 1][1], lr = radii[n - 1];
    const tailLen = Math.hypot(lx - p0x, ly - p0y);
    const tailSteps = Math.max(1, Math.min(6, Math.ceil(tailLen / 2.2)));
    for (let k = 1; k <= tailSteps; k++) {
      const t = k / tailSteps;
      pushSample(p0x + (lx - p0x) * t, p0y + (ly - p0y) * t, p0r + (lr - p0r) * t);
    }
  }

  const m = sx.length;
  if (m < 2) {
    ctx.beginPath();
    ctx.arc(sx[0], sy[0], Math.max(0.55, sr[0]), 0, Math.PI * 2);
    ctx.fillStyle = fillStyle;
    ctx.fill();
    return;
  }

  // Build left and right boundary rails with smooth bevels on sharp corners
  const leftX = [], leftY = [], rightX = [], rightY = [];
  let prevTx = 0, prevTy = 0;

  for (let i = 0; i < m; i++) {
    let tx, ty;
    if (i === 0) {
      tx = sx[1] - sx[0]; ty = sy[1] - sy[0];
    } else if (i === m - 1) {
      tx = sx[m - 1] - sx[m - 2]; ty = sy[m - 1] - sy[m - 2];
    } else {
      tx = sx[i + 1] - sx[i - 1]; ty = sy[i + 1] - sy[i - 1];
    }
    const len = Math.hypot(tx, ty);
    if (len > 1e-6) { tx /= len; ty /= len; }
    else { tx = prevTx || 1; ty = prevTy || 0; }

    const r = sr[i];
    if (i > 0 && i < m - 1) {
      const inX = sx[i] - sx[i - 1], inY = sy[i] - sy[i - 1];
      const outX = sx[i + 1] - sx[i], outY = sy[i + 1] - sy[i];
      const inL = Math.hypot(inX, inY) || 1, outL = Math.hypot(outX, outY) || 1;
      const uix = inX / inL, uiy = inY / inL;
      const uox = outX / outL, uoy = outY / outL;
      const dot = uix * uox + uiy * uoy;
      if (dot < 0.35) {
        // Sharp corner: emit incoming & outgoing normals with midpoint round bevel (prevents spikes)
        const nx1 = -uiy, ny1 = uix;
        const nx2 = -uoy, ny2 = uox;
        leftX.push(sx[i] + nx1 * r); leftY.push(sy[i] + ny1 * r);
        rightX.push(sx[i] - nx1 * r); rightY.push(sy[i] - ny1 * r);
        const mx = nx1 + nx2, my = ny1 + ny2;
        const ml = Math.hypot(mx, my);
        if (ml > 1e-4) {
          leftX.push(sx[i] + (mx / ml) * r); leftY.push(sy[i] + (my / ml) * r);
          rightX.push(sx[i] - (mx / ml) * r); rightY.push(sy[i] - (my / ml) * r);
        }
        leftX.push(sx[i] + nx2 * r); leftY.push(sy[i] + ny2 * r);
        rightX.push(sx[i] - nx2 * r); rightY.push(sy[i] - ny2 * r);
        prevTx = uox; prevTy = uoy;
        continue;
      }
    }

    const nx = -ty, ny = tx;
    leftX.push(sx[i] + nx * r); leftY.push(sy[i] + ny * r);
    rightX.push(sx[i] - nx * r); rightY.push(sy[i] - ny * r);
    prevTx = tx; prevTy = ty;
  }

  // Emit single closed polygon with semicircular start & end caps
  ctx.beginPath();
  // Start cap from right[0] -> left[0] around (sx[0], sy[0])
  const startAng = Math.atan2(rightY[0] - sy[0], rightX[0] - sx[0]);
  ctx.moveTo(rightX[0], rightY[0]);
  const capSteps = 4;
  for (let k = 1; k < capSteps; k++) {
    const a = startAng - (Math.PI * k) / capSteps;
    ctx.lineTo(sx[0] + Math.cos(a) * sr[0], sy[0] + Math.sin(a) * sr[0]);
  }
  for (let i = 0; i < leftX.length; i++) ctx.lineTo(leftX[i], leftY[i]);

  // End cap from left[last] -> right[last] around (sx[m-1], sy[m-1])
  const endAng = Math.atan2(leftY[leftY.length - 1] - sy[m - 1], leftX[leftX.length - 1] - sx[m - 1]);
  for (let k = 1; k < capSteps; k++) {
    const a = endAng - (Math.PI * k) / capSteps;
    ctx.lineTo(sx[m - 1] + Math.cos(a) * sr[m - 1], sy[m - 1] + Math.sin(a) * sr[m - 1]);
  }
  for (let i = rightX.length - 1; i >= 0; i--) ctx.lineTo(rightX[i], rightY[i]);

  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

/**
 * Unified stroke renderer used for live drawing, committed base layer, and PNG/PDF export.
 * Supports optional ephemeral predicted points without mutating the stroke.
 */
export function renderStroke(ctx, s, opts = {}) {
  const basePts = opts.ptsOverride || s.pts;
  if (!basePts || basePts.length === 0) return;
  if (s.tool === 'eraser' && s.mode === 'stroke') return;

  const pred = opts.predicted;
  const pts = (pred && pred.length) ? basePts.concat(pred) : basePts;
  const shades = opts.shadesOverride !== undefined ? opts.shadesOverride : s.shades;
  const isLive = !!opts.isLive;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.setLineDash([]);

  // 1. Pixel eraser: continuous swept capsule stroke (zero gaps on fast swipes!)
  if (s.tool === 'eraser') {
    const er = Math.max(3, s.radius || 14);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.lineWidth = er * 2;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], er, 0, Math.PI * 2);
      ctx.fill();
    } else {
      paintSmoothPath(ctx, pts, true);
    }
    ctx.restore();
    return;
  }

  // 2. Highlighter: single-pass translucent flat-chisel stroke (zero frame-boundary dots or self-darkening)
  if (s.tool === 'highlighter') {
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(2, s.weight || 14);
    ctx.globalAlpha = 0.34;
    // On live canvas, CSS mix-blend-mode: multiply handles live blending over base + paper;
    // on base/export canvas, Canvas2D 'multiply' composites identically!
    ctx.globalCompositeOperation = isLive ? 'source-over' : 'multiply';
    const sharp = s.shape === 'line' || s.shape === 'arrow' || s.shape === 'rect' || s.shape === 'triangle';
    if (pts.length === 1) {
      const half = ctx.lineWidth * 0.5;
      ctx.fillStyle = s.color;
      ctx.fillRect(pts[0][0] - half * 0.35, pts[0][1] - half, half * 0.7, ctx.lineWidth);
    } else {
      paintSmoothPath(ctx, pts, sharp);
    }
    ctx.restore();
    return;
  }

  // 3. Dashed / dotted / monoline / geometric snapped crisp strokes
  const isDashed = s.dash === 'dashed' || s.dash === 'dotted';
  const isSharpShape = s.shape === 'line' || s.shape === 'arrow' || s.shape === 'rect' || s.shape === 'triangle';
  const isPencil = s.tool === 'pen' && s.pen === 'pencil';

  if (isDashed || (s.tool === 'pen' && s.pen === 'monoline') || (isSharpShape && !isPencil)) {
    const w = Math.max(0.6, s.weight || 2.6);
    if (s.dash === 'dashed') ctx.setLineDash([w * 3, w * 2]);
    else if (s.dash === 'dotted') ctx.setLineDash([1, w * 1.8]);
    ctx.lineWidth = w;
    ctx.lineJoin = (s.shape === 'rect' || s.shape === 'triangle') ? 'miter' : 'round';
    ctx.miterLimit = 4;
    if (isPencil) {
      const pat = getGraphitePattern(ctx, s.color, false);
      ctx.strokeStyle = pat || s.color;
      ctx.globalAlpha = pat ? 0.88 : 0.74;
    } else if (s.pen === 'marker') {
      ctx.strokeStyle = s.color;
      ctx.globalAlpha = 0.92;
    } else {
      ctx.strokeStyle = s.color;
    }
    paintSmoothPath(ctx, pts, isSharpShape);
    ctx.restore();
    return;
  }

  // 4. Pencil (Graphite): procedural paper-grain texture + Apple Pencil tilt-to-shade
  if (isPencil) {
    let avgShade = 0;
    if (shades && shades.length) {
      let sum = 0;
      for (let i = 0; i < shades.length; i++) sum += shades[i] || 0;
      avgShade = sum / shades.length;
    }
    const useShadedTile = avgShade > 0.28;
    const pat = getGraphitePattern(ctx, s.color, useShadedTile);
    const fillStyle = pat || s.color;
    // Upright graphite is crisp dark grain; tilted flat softens smoothly into airy graphite shading
    ctx.globalAlpha = pat
      ? Math.max(0.36, 0.92 * (1 - 0.50 * avgShade))
      : Math.max(0.28, 0.72 * (1 - 0.50 * avgShade));
    if (isSharpShape) {
      ctx.strokeStyle = fillStyle;
      ctx.lineWidth = Math.max(0.8, (s.weight || 2.6) * (1 + avgShade * 2.5));
      ctx.lineJoin = 'round';
      paintSmoothPath(ctx, pts, true);
    } else {
      paintVariableRibbon(ctx, s, pts, shades, fillStyle);
    }
    ctx.restore();
    return;
  }

  // 5. Pen / Ballpoint / Fountain / Brush / Marker: seamless variable-width filled ribbon
  ctx.globalAlpha = s.pen === 'marker' ? 0.92 : 1;
  paintVariableRibbon(ctx, s, pts, null, s.color);
  ctx.restore();
}

// ---- O(1) Incremental Live Stroke Renderer (zero full-stroke clears/redraws!) -----------------

/** Computes the live half-width for point `idx` matching `paintVariableRibbon` dynamics. */
export function computePointRadius(s, pts, shades, idx, arcLen = 0) {
  const p = pts[idx];
  const prev = pts[Math.max(0, idx - 1)];
  const step = idx > 0 ? Math.hypot(p[0] - prev[0], p[1] - prev[1]) : 0;
  const ang = idx > 0 ? Math.atan2(p[1] - prev[1], p[0] - prev[0]) : null;
  const sh = shades ? (shades[idx] || 0) : 0;
  let r = Math.max(0.35, nibWidth(s, p[2], step, ang, sh) * 0.5);
  const shouldTaper = !s.shape && s.pen !== 'marker' && s.pen !== 'monoline' && s.tool === 'pen';
  if (shouldTaper) {
    const taperInLen = Math.max(5, (s.weight || 2.6) * 2.4);
    if (arcLen < taperInLen) {
      const inT = 0.58 + 0.42 * smoothstep(arcLen / taperInLen);
      r = Math.max(0.32, r * inT);
    }
  }
  return r;
}

/**
 * Draws a single flush C¹ quadratic ribbon segment from (p0x,p0y,r0) via control (cx,cy,rc)
 * to (p2x,p2y,r2) with exact start tangent (t0x,t0y) and end tangent (t2x,t2y).
 * Adjacent segments share exact midpoint boundary edges -> zero beads, zero seams, O(1) work!
 */
function fillQuadRibbonStrip(ctx, p0x, p0y, r0, cx, cy, rc, p2x, p2y, r2, t0x, t0y, t2x, t2y, fillStyle, startCap = false, endCap = false) {
  const segLen = Math.hypot(cx - p0x, cy - p0y) + Math.hypot(p2x - cx, p2y - cy);
  if (segLen < 0.05) {
    if (startCap || endCap) {
      ctx.beginPath();
      ctx.arc(p2x, p2y, Math.max(0.45, Math.max(r0, r2)), 0, Math.PI * 2);
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }
    return;
  }
  const stepPx = Math.max(2.0, Math.min(6, Math.max(r0, rc, r2) * 0.75));
  const steps = Math.max(2, Math.min(8, Math.ceil(segLen / stepPx)));
  const lx = new Array(steps + 1);
  const ly = new Array(steps + 1);
  const rx = new Array(steps + 1);
  const ry = new Array(steps + 1);

  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const mt = 1 - t;
    const x = mt * mt * p0x + 2 * mt * t * cx + t * t * p2x;
    const y = mt * mt * p0y + 2 * mt * t * cy + t * t * p2y;
    const r = mt * mt * r0 + 2 * mt * t * rc + t * t * r2;
    let tx, ty;
    if (k === 0) {
      tx = t0x; ty = t0y;
    } else if (k === steps) {
      tx = t2x; ty = t2y;
    } else {
      tx = 2 * mt * (cx - p0x) + 2 * t * (p2x - cx);
      ty = 2 * mt * (cy - p0y) + 2 * t * (p2y - cy);
      const l = Math.hypot(tx, ty);
      if (l > 1e-6) { tx /= l; ty /= l; } else { tx = t0x; ty = t0y; }
    }
    const nx = -ty, ny = tx;
    lx[k] = x + nx * r;
    ly[k] = y + ny * r;
    rx[k] = x - nx * r;
    ry[k] = y - ny * r;
  }

  ctx.beginPath();
  ctx.moveTo(rx[0], ry[0]);
  if (startCap) {
    const a0 = Math.atan2(ry[0] - p0y, rx[0] - p0x);
    for (let c = 1; c < 4; c++) {
      const a = a0 - (Math.PI * c) / 4;
      ctx.lineTo(p0x + Math.cos(a) * r0, p0y + Math.sin(a) * r0);
    }
  }
  for (let k = 0; k <= steps; k++) ctx.lineTo(lx[k], ly[k]);
  if (endCap) {
    const a1 = Math.atan2(ly[steps] - p2y, lx[steps] - p2x);
    for (let c = 1; c < 4; c++) {
      const a = a1 - (Math.PI * c) / 4;
      ctx.lineTo(p2x + Math.cos(a) * r2, p2y + Math.sin(a) * r2);
    }
  }
  for (let k = steps; k >= 0; k--) ctx.lineTo(rx[k], ry[k]);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

/**
 * Strictly O(1) incremental live renderer for segment `idx` (1 <= idx < pts.length).
 * Paints ONLY the newly finalized midpoint-Bezier segment onto `live` canvas — NEVER clears or
 * re-walks previous points!
 */
export function paintIncrementalSegment(ctx, s, pts, radii, shades, idx, state = null) {
  if (!pts || idx < 1 || idx >= pts.length) return;
  if (s.tool === 'eraser') return;

  const isDashed = s.dash === 'dashed' || s.dash === 'dotted';
  const isPencil = s.tool === 'pen' && s.pen === 'pencil';
  const isHighlighter = s.tool === 'highlighter';
  const isConstantStroke = isHighlighter || isDashed || (s.tool === 'pen' && s.pen === 'monoline');

  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.setLineDash([]);

  // Constant-width O(1) stroked path (highlighter, monoline, dashed, dotted)
  if (isConstantStroke) {
    const w = isHighlighter ? Math.max(2, s.weight || 14) : Math.max(0.6, s.weight || 2.6);
    ctx.lineWidth = w;
    ctx.lineJoin = 'round';
    ctx.lineCap = isHighlighter ? 'butt' : (idx === 1 ? 'round' : 'butt');
    if (isHighlighter) {
      ctx.strokeStyle = s.color;
      ctx.globalAlpha = 0.34;
    } else {
      if (s.dash === 'dashed') ctx.setLineDash([w * 3, w * 2]);
      else if (s.dash === 'dotted') ctx.setLineDash([1, w * 1.8]);
      if (state && typeof state.dashOffset === 'number') ctx.lineDashOffset = state.dashOffset;
      if (isPencil) {
        const pat = getGraphitePattern(ctx, s.color, false);
        ctx.strokeStyle = pat || s.color;
        ctx.globalAlpha = pat ? 0.88 : 0.74;
      } else {
        ctx.strokeStyle = s.color;
        ctx.globalAlpha = s.pen === 'marker' ? 0.92 : 1;
      }
    }

    ctx.beginPath();
    let segLen = 0;
    if (idx === 1) {
      const p0 = pts[0], p1 = pts[1];
      const m1x = (p0[0] + p1[0]) * 0.5, m1y = (p0[1] + p1[1]) * 0.5;
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(m1x, m1y);
      segLen = Math.hypot(m1x - p0[0], m1y - p0[1]);
    } else {
      const pPrev = pts[idx - 2], pCtrl = pts[idx - 1], pCurr = pts[idx];
      const m0x = (pPrev[0] + pCtrl[0]) * 0.5, m0y = (pPrev[1] + pCtrl[1]) * 0.5;
      const m1x = (pCtrl[0] + pCurr[0]) * 0.5, m1y = (pCtrl[1] + pCurr[1]) * 0.5;
      ctx.moveTo(m0x, m0y);
      ctx.quadraticCurveTo(pCtrl[0], pCtrl[1], m1x, m1y);
      segLen = Math.hypot(pCtrl[0] - m0x, pCtrl[1] - m0y) + Math.hypot(m1x - pCtrl[0], m1y - pCtrl[1]);
    }
    ctx.stroke();
    if (state && typeof state.dashOffset === 'number') state.dashOffset -= segLen;
    ctx.restore();
    return;
  }

  // Variable-width flush C¹ quadratic ribbon strip (ballpoint, fountain, brush, marker, pencil)
  let fillStyle = s.color;
  if (isPencil) {
    const sh = shades ? (shades[idx - 1] || 0) : 0;
    const pat = getGraphitePattern(ctx, s.color, sh > 0.28);
    fillStyle = pat || s.color;
    ctx.globalAlpha = pat
      ? Math.max(0.36, 0.92 * (1 - 0.50 * sh))
      : Math.max(0.28, 0.72 * (1 - 0.50 * sh));
  } else {
    ctx.globalAlpha = s.pen === 'marker' ? 0.92 : 1;
  }

  if (idx === 1) {
    const p0 = pts[0], p1 = pts[1];
    const m1x = (p0[0] + p1[0]) * 0.5, m1y = (p0[1] + p1[1]) * 0.5;
    const r0 = radii[0], r1 = radii[1];
    const rMid = (r0 + r1) * 0.5;
    const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy);
    const tx = len > 1e-6 ? dx / len : 1;
    const ty = len > 1e-6 ? dy / len : 0;
    fillQuadRibbonStrip(
      ctx,
      p0[0], p0[1], r0,
      (p0[0] + m1x) * 0.5, (p0[1] + m1y) * 0.5, (r0 + rMid) * 0.5,
      m1x, m1y, rMid,
      tx, ty, tx, ty,
      fillStyle,
      true, false,
    );
  } else {
    const pPrev = pts[idx - 2], pCtrl = pts[idx - 1], pCurr = pts[idx];
    const m0x = (pPrev[0] + pCtrl[0]) * 0.5, m0y = (pPrev[1] + pCtrl[1]) * 0.5;
    const m1x = (pCtrl[0] + pCurr[0]) * 0.5, m1y = (pCtrl[1] + pCurr[1]) * 0.5;
    const rStart = (radii[idx - 2] + radii[idx - 1]) * 0.5;
    const rCtrl = radii[idx - 1];
    const rEnd = (radii[idx - 1] + radii[idx]) * 0.5;
    const inDx = pCtrl[0] - pPrev[0], inDy = pCtrl[1] - pPrev[1];
    const outDx = pCurr[0] - pCtrl[0], outDy = pCurr[1] - pCtrl[1];
    const inL = Math.hypot(inDx, inDy);
    const outL = Math.hypot(outDx, outDy);
    const t0x = inL > 1e-6 ? inDx / inL : 1, t0y = inL > 1e-6 ? inDy / inL : 0;
    const t2x = outL > 1e-6 ? outDx / outL : t0x, t2y = outL > 1e-6 ? outDy / outL : t0y;

    // On sharp corners (>~80deg bend), add a clean round corner fill on opaque pens to avoid inner pinch
    if (!isPencil && s.pen !== 'marker' && (t0x * t2x + t0y * t2y) < 0.2) {
      ctx.beginPath();
      ctx.arc(pCtrl[0], pCtrl[1], Math.max(0.4, rCtrl), 0, Math.PI * 2);
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }

    fillQuadRibbonStrip(
      ctx,
      m0x, m0y, rStart,
      pCtrl[0], pCtrl[1], rCtrl,
      m1x, m1y, rEnd,
      t0x, t0y, t2x, t2y,
      fillStyle,
      false, false,
    );
  }
  ctx.restore();
}

/**
 * Renders ONLY the ephemeral tip (final half-segment `lastMid -> lastPt` + clamped predicted points)
 * onto the `.ink-pred` overlay canvas and returns the tight page-space dirty bbox `[x0, y0, x1, y1]`.
 */
function paintLiveTip(ctx, s, pts, radii, shades, predicted) {
  const n = pts.length;
  if (n === 0 || s.tool === 'eraser') return null;

  const isDashed = s.dash === 'dashed' || s.dash === 'dotted';
  const isPencil = s.tool === 'pen' && s.pen === 'pencil';
  const isHighlighter = s.tool === 'highlighter';
  const isConstantStroke = isHighlighter || isDashed || (s.tool === 'pen' && s.pen === 'monoline');

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const expand = (x, y, pad) => {
    if (x - pad < minX) minX = x - pad;
    if (y - pad < minY) minY = y - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  ctx.save();
  ctx.globalCompositeOperation = 'source-over';
  ctx.setLineDash([]);

  // Single-point tap preview before any movement
  if (n === 1) {
    const p = pts[0];
    const r = Math.max(0.6, radii[0] || (s.weight || 2.6) * 0.5);
    if (isHighlighter) {
      const w = Math.max(2, s.weight || 14);
      const half = w * 0.5;
      ctx.globalAlpha = 0.34;
      ctx.fillStyle = s.color;
      ctx.fillRect(p[0] - half * 0.35, p[1] - half, half * 0.7, w);
      expand(p[0], p[1], half + 2);
    } else {
      const sh = shades ? (shades[0] || 0) : 0;
      const pat = isPencil ? getGraphitePattern(ctx, s.color, sh > 0.28) : null;
      ctx.fillStyle = pat || s.color;
      ctx.globalAlpha = isPencil
        ? (pat ? Math.max(0.36, 0.92 * (1 - 0.50 * sh)) : 0.72)
        : (s.pen === 'marker' ? 0.92 : 1);
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
      expand(p[0], p[1], r + 2);
    }
    ctx.restore();
    return [minX, minY, maxX, maxY];
  }

  // Tail starts flush at lastMid = midpoint(pts[n-2], pts[n-1]) -> pts[n-1] -> predicted...
  const prev = pts[n - 2], last = pts[n - 1];
  const mStartX = (prev[0] + last[0]) * 0.5;
  const mStartY = (prev[1] + last[1]) * 0.5;
  const rStart = (radii[n - 2] + radii[n - 1]) * 0.5;
  const rLast = radii[n - 1];

  const tailPts = [[mStartX, mStartY], [last[0], last[1]]];
  if (predicted && predicted.length) {
    for (let k = 0; k < predicted.length; k++) tailPts.push([predicted[k][0], predicted[k][1]]);
  }

  if (isConstantStroke) {
    const w = isHighlighter ? Math.max(2, s.weight || 14) : Math.max(0.6, s.weight || 2.6);
    const pad = w * 0.65 + 2;
    ctx.lineWidth = w;
    ctx.lineJoin = 'round';
    ctx.lineCap = isHighlighter ? 'butt' : 'round';
    if (isHighlighter) {
      ctx.strokeStyle = s.color;
      ctx.globalAlpha = 0.34;
    } else {
      if (s.dash === 'dashed') ctx.setLineDash([w * 3, w * 2]);
      else if (s.dash === 'dotted') ctx.setLineDash([1, w * 1.8]);
      const pat = isPencil ? getGraphitePattern(ctx, s.color, false) : null;
      ctx.strokeStyle = pat || s.color;
      ctx.globalAlpha = isPencil ? (pat ? 0.88 : 0.74) : (s.pen === 'marker' ? 0.92 : 1);
    }
    ctx.beginPath();
    ctx.moveTo(tailPts[0][0], tailPts[0][1]);
    expand(tailPts[0][0], tailPts[0][1], pad);
    for (let i = 1; i < tailPts.length; i++) {
      ctx.lineTo(tailPts[i][0], tailPts[i][1]);
      expand(tailPts[i][0], tailPts[i][1], pad);
    }
    ctx.stroke();
    ctx.restore();
    return [minX, minY, maxX, maxY];
  }

  // Variable-width tip strip (flush at mStart, round end-cap at final tip)
  const sh = shades ? (shades[n - 1] || 0) : 0;
  const pat = isPencil ? getGraphitePattern(ctx, s.color, sh > 0.28) : null;
  const fillStyle = pat || s.color;
  ctx.globalAlpha = isPencil
    ? (pat ? Math.max(0.36, 0.92 * (1 - 0.50 * sh)) : Math.max(0.28, 0.72 * (1 - 0.50 * sh)))
    : (s.pen === 'marker' ? 0.92 : 1);

  const inDx = last[0] - prev[0], inDy = last[1] - prev[1];
  const inL = Math.hypot(inDx, inDy);
  const t0x = inL > 1e-6 ? inDx / inL : 1;
  const t0y = inL > 1e-6 ? inDy / inL : 0;
  const tipEnd = tailPts[tailPts.length - 1];
  const outDx = tipEnd[0] - last[0], outDy = tipEnd[1] - last[1];
  const outL = Math.hypot(outDx, outDy);
  const t2x = outL > 1e-6 ? outDx / outL : t0x;
  const t2y = outL > 1e-6 ? outDy / outL : t0y;

  const ctrlX = tailPts.length > 2 ? last[0] : (mStartX + last[0]) * 0.5;
  const ctrlY = tailPts.length > 2 ? last[1] : (mStartY + last[1]) * 0.5;
  const rEnd = tailPts.length > 2 ? rLast * 0.92 : rLast;

  fillQuadRibbonStrip(
    ctx,
    mStartX, mStartY, rStart,
    ctrlX, ctrlY, rLast,
    tipEnd[0], tipEnd[1], rEnd,
    t0x, t0y, t2x, t2y,
    fillStyle,
    false, true,
  );
  const pad = Math.max(rStart, rLast) + 3;
  expand(mStartX, mStartY, pad);
  expand(ctrlX, ctrlY, pad);
  expand(tipEnd[0], tipEnd[1], pad);
  ctx.restore();
  return [minX, minY, maxX, maxY];
}

// ---- Main mountInk ----------------------------------------------------------------------------

export function mountInk(canvas, opts = {}) {
  const stage = canvas.parentElement;
  if (!stage) throw new Error('ink canvas needs a positioned parent');

  // ---- layers -------------------------------------------------------------------------------
  const pageEl = document.createElement('div');
  pageEl.className = 'ink-page';
  pageEl.setAttribute('aria-hidden', 'true');
  // Set fixed page dimensions & grid spacing ONCE at mount; pan/zoom only mutates GPU transform!
  pageEl.style.width = `${PAGE.w}px`;
  pageEl.style.height = `${PAGE.h}px`;
  pageEl.style.backgroundSize = '24px 24px, 24px 24px, 120px 120px, 120px 120px';
  pageEl.style.backgroundPosition = '0 0';
  stage.insertBefore(pageEl, canvas);

  const base = document.createElement('canvas');
  base.className = 'ink-base';
  base.setAttribute('aria-hidden', 'true');

  const predCanvas = document.createElement('canvas');
  predCanvas.className = 'ink-pred';
  predCanvas.setAttribute('aria-hidden', 'true');

  const layerCss =
    'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;' +
    'transform-origin:0 0;';
  base.style.cssText = layerCss + 'will-change:transform;z-index:1';
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  canvas.style.zIndex = '2';
  predCanvas.style.cssText = layerCss + 'z-index:3';
  // Permanent drawing-safe touch/selection rules on canvas & stage — zero body.is-drawing needed!
  canvas.style.touchAction = 'none';
  canvas.style.userSelect = 'none';
  canvas.style.webkitUserSelect = 'none';
  canvas.style.webkitTouchCallout = 'none';
  stage.style.touchAction = 'none';
  stage.style.userSelect = 'none';
  stage.style.webkitUserSelect = 'none';
  if (getComputedStyle(stage).position === 'static') stage.style.position = 'relative';
  stage.insertBefore(base, canvas);
  stage.appendChild(predCanvas);

  const live = canvas.getContext('2d');
  const bctx = base.getContext('2d');
  const pctx = predCanvas.getContext('2d');
  let dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
  let loadToken = 0;
  let drawnSeq = 0;
  let predDirty = null;        // [dx0, dy0, dx1, dy1] in device px on predCanvas
  let pageLayoutZoom = 1;      // zoom level at which pageEl CSS box/grid was last settled

  // Cached bounding rect — refreshed ONLY on pointerdown, resize, sync, never inside pointermove!
  let cachedRect = null;
  function refreshRect() {
    cachedRect = canvas.getBoundingClientRect();
    return cachedRect;
  }

  // Per-tool remembered stroke weights so switching Pen <-> Highlighter feels effortless
  const toolWeights = { pen: 2.6, highlighter: 14, eraser: 2.6 };

  // ---- state --------------------------------------------------------------------------------
  const st = {
    module: opts.module || 'MST124',
    unit: String(opts.unit || '1'),
    page: String(opts.page || '1'),
    tool: 'pen',
    pen: 'ballpoint',
    color: PALETTE[0],
    weight: 2.6,
    dash: 'solid',
    tidy: true,
    eraserMode: 'pixel',
    strokes: [],       // committed, in page px at zoom 1
    redo: [],
    history: [[]],
    histIndex: 0,
    zoom: 1,
    panX: 0,
    panY: 0,
    drawing: null,     // stroke currently under the pen
    panning: null,     // active single-pointer pan state
    extent: null,
    drawnTo: 0,
    lastPenAt: 0,
    dirty: false,
    saveTimer: null,
    rebuilds: 0,
  };

  // Transient active-draw session state (kept separate from persisted stroke object!)
  let activeDraw = null;
  let hoverState = null;       // { x, y, shade, azimuth } while Apple Pencil hovers
  let hoverRaf = 0;
  let liveRaf = 0;
  let snapPulseUntil = 0;
  const palm = createPalmRejector();

  function applyTransform(ctx) {
    ctx.setTransform(dpr * st.zoom, 0, 0, dpr * st.zoom, dpr * st.panX, dpr * st.panY);
  }

  // ---- spatial bounds cache -----------------------------------------------------------------
  const strokeBounds = new WeakMap();
  let allStrokesBounds = null;   // [minX, minY, maxX, maxY] across all committed strokes

  function getStrokeBounds(s) {
    let bb = strokeBounds.get(s);
    if (bb) return bb;
    const pts = s.pts;
    if (!pts || !pts.length) {
      bb = [0, 0, -1, -1];
      strokeBounds.set(s, bb);
      return bb;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const x = pts[i][0], y = pts[i][1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const maxShadePad = (s.pen === 'pencil' && s.shades) ? (s.weight || 2.6) * 5.2 : (s.weight || 2.6) * 2.5;
    const pad = s.tool === 'eraser' ? Math.max(4, s.radius || 14) : Math.max(3, maxShadePad);
    bb = [minX - pad, minY - pad, maxX + pad, maxY + pad];
    strokeBounds.set(s, bb);
    return bb;
  }

  function recomputeAllStrokesBounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < st.strokes.length; i++) {
      const s = st.strokes[i];
      if (s.tool === 'eraser' && s.mode === 'stroke') continue;
      const bb = getStrokeBounds(s);
      if (bb[2] < bb[0]) continue;
      if (bb[0] < x0) x0 = bb[0];
      if (bb[1] < y0) y0 = bb[1];
      if (bb[2] > x1) x1 = bb[2];
      if (bb[3] > y1) y1 = bb[3];
    }
    allStrokesBounds = isFinite(x0) ? [x0, y0, x1, y1] : null;
  }

  function expandAllStrokesBounds(s) {
    if (s.tool === 'eraser' && s.mode === 'stroke') return;
    const bb = getStrokeBounds(s);
    if (bb[2] < bb[0]) return;
    if (!allStrokesBounds) {
      allStrokesBounds = bb.slice();
    } else {
      if (bb[0] < allStrokesBounds[0]) allStrokesBounds[0] = bb[0];
      if (bb[1] < allStrokesBounds[1]) allStrokesBounds[1] = bb[1];
      if (bb[2] > allStrokesBounds[2]) allStrokesBounds[2] = bb[2];
      if (bb[3] > allStrokesBounds[3]) allStrokesBounds[3] = bb[3];
    }
  }

  // ---- sizing: one owner --------------------------------------------------------------------
  let gestureActive = false;
  let pendingSync = false;
  let syncedOnce = false;
  let renderedView = { zoom: 1, panX: 0, panY: 0, vx0: 0, vy0: 0, vx1: PAGE.w, vy1: PAGE.h };

  function sync() {
    if (gestureActive || inertiaRaf) { pendingSync = true; return; }
    const r = refreshRect();
    const cssW = Math.max(1, Math.round(r.width));
    const cssH = Math.max(1, Math.round(r.height));
    dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
    if (
      syncedOnce &&
      canvas.width === bw && canvas.height === bh &&
      base.width === bw && base.height === bh &&
      predCanvas.width === bw && predCanvas.height === bh
    ) {
      return;
    }
    syncedOnce = true;
    for (const cv of [base, canvas, predCanvas]) {
      if (cv.width !== bw) cv.width = bw;
      if (cv.height !== bh) cv.height = bh;
    }
    applyTransform(live);
    applyTransform(bctx);
    applyTransform(pctx);
    live.lineCap = live.lineJoin = 'round';
    bctx.lineCap = bctx.lineJoin = 'round';
    pctx.lineCap = pctx.lineJoin = 'round';
    predDirty = null;
    recomputeExtent();
    clampPan();
    layoutPage(true);
    rebuild();
    clearLive();
    clearPredFull();
  }

  function rebuild() {
    st.rebuilds = (st.rebuilds || 0) + 1;
    base.style.transform = '';
    bctx.save();
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, base.width, base.height);
    bctx.restore();
    applyTransform(bctx);
    const cssW = base.width / dpr, cssH = base.height / dpr;
    const vx0 = (0 - st.panX) / st.zoom;
    const vy0 = (0 - st.panY) / st.zoom;
    const vx1 = (cssW - st.panX) / st.zoom;
    const vy1 = (cssH - st.panY) / st.zoom;
    renderedView = { zoom: st.zoom, panX: st.panX, panY: st.panY, vx0, vy0, vx1, vy1 };

    for (let i = 0; i < st.strokes.length; i++) {
      const s = st.strokes[i];
      if (s.tool === 'eraser' && s.mode === 'stroke') continue;
      const bb = getStrokeBounds(s);
      if (bb[2] < vx0 || bb[0] > vx1 || bb[3] < vy0 || bb[1] > vy1) continue;
      renderStroke(bctx, s, { isLive: false });
    }
  }

  function clearLive() {
    live.save();
    live.setTransform(1, 0, 0, 1, 0, 0);
    live.clearRect(0, 0, canvas.width, canvas.height);
    live.restore();
    applyTransform(live);
  }

  function clearPredFull() {
    predDirty = null;
    pctx.save();
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.clearRect(0, 0, predCanvas.width, predCanvas.height);
    pctx.restore();
    applyTransform(pctx);
  }

  function clearPredDirty() {
    if (!predDirty) return;
    const [dx0, dy0, dx1, dy1] = predDirty;
    predDirty = null;
    pctx.save();
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.clearRect(dx0, dy0, dx1 - dx0, dy1 - dy0);
    pctx.restore();
    applyTransform(pctx);
  }

  function recordPredDirtyPageBox(box) {
    if (!box) return;
    const padDev = Math.ceil(6 * dpr);
    const x0 = Math.max(0, Math.floor((box[0] * st.zoom + st.panX) * dpr) - padDev);
    const y0 = Math.max(0, Math.floor((box[1] * st.zoom + st.panY) * dpr) - padDev);
    const x1 = Math.min(predCanvas.width, Math.ceil((box[2] * st.zoom + st.panX) * dpr) + padDev);
    const y1 = Math.min(predCanvas.height, Math.ceil((box[3] * st.zoom + st.panY) * dpr) + padDev);
    if (x1 <= x0 || y1 <= y0) return;
    if (!predDirty) {
      predDirty = [x0, y0, x1, y1];
    } else {
      if (x0 < predDirty[0]) predDirty[0] = x0;
      if (y0 < predDirty[1]) predDirty[1] = y0;
      if (x1 > predDirty[2]) predDirty[2] = x1;
      if (y1 > predDirty[3]) predDirty[3] = y1;
    }
  }

  // ---- live overlay rendering (active stroke + predicted tip + hover/eraser halo) -----------

  function drawEraserHalo(ctx, x, y, radius, isStrokeMode) {
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.lineWidth = Math.max(1.2, 1.5 / st.zoom);
    if (isStrokeMode) ctx.setLineDash([4 / st.zoom, 3 / st.zoom]);
    else ctx.setLineDash([]);
    // High-contrast dual ring (visible on both white graph paper and dark ink)
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, radius - 1.1 / st.zoom), 0, Math.PI * 2);
    ctx.strokeStyle = isStrokeMode ? 'rgba(220, 38, 38, 0.78)' : 'rgba(20, 24, 31, 0.58)';
    ctx.fillStyle = isStrokeMode ? 'rgba(220, 38, 38, 0.06)' : 'rgba(20, 24, 31, 0.05)';
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function drawHoverPreview(ctx, hv) {
    if (!hv) return null;
    const { x, y, shade, azimuth } = hv;
    if (st.tool === 'eraser') {
      const er = Math.max(6, st.weight * 4);
      drawEraserHalo(ctx, x, y, er, st.eraserMode === 'stroke');
      const pad = er + 4 / st.zoom;
      return [x - pad, y - pad, x + pad, y + pad];
    }
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    if (st.tool === 'highlighter') {
      const w = Math.max(4, st.weight);
      ctx.globalAlpha = 0.32;
      ctx.fillStyle = st.color;
      ctx.fillRect(x - w * 0.22, y - w * 0.5, w * 0.44, w);
      ctx.globalAlpha = 0.55;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = 1 / st.zoom;
      ctx.strokeRect(x - w * 0.22, y - w * 0.5, w * 0.44, w);
      ctx.restore();
      const pad = w * 0.65 + 4 / st.zoom;
      return [x - pad, y - pad, x + pad, y + pad];
    }
    if (st.tool === 'pen' && st.pen === 'pencil' && shade > 0.12) {
      // Oriented soft ellipse showing exact graphite tilt-to-shade footprint
      const rMinor = Math.max(1.2, st.weight * 0.55);
      const rMajor = rMinor * (1 + shade * 3.8);
      ctx.translate(x, y);
      ctx.rotate(azimuth || 0);
      ctx.beginPath();
      ctx.ellipse(0, 0, rMajor, rMinor, 0, 0, Math.PI * 2);
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = st.color;
      ctx.fill();
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = 1 / st.zoom;
      ctx.stroke();
      ctx.restore();
      const pad = rMajor + 4 / st.zoom;
      return [x - pad, y - pad, x + pad, y + pad];
    }
    // Crisp Apple Pencil nib preview ring
    const r = Math.max(1.5, (st.weight || 2.6) * 0.55);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.globalAlpha = 0.24;
    ctx.fillStyle = st.color;
    ctx.fill();
    ctx.globalAlpha = 0.72;
    ctx.strokeStyle = st.color;
    ctx.lineWidth = Math.max(0.8, 1.1 / st.zoom);
    ctx.stroke();
    // Tiny center crosshair dot for sub-millimeter maths precision
    ctx.beginPath();
    ctx.arc(x, y, Math.max(0.6, 1.2 / st.zoom), 0, Math.PI * 2);
    ctx.fillStyle = st.color;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.restore();
    const pad = r + 4 / st.zoom;
    return [x - pad, y - pad, x + pad, y + pad];
  }

  /**
   * Synchronous O(1) live stroke flush called directly inside pointermove (zero rAF frame delay!).
   * - Never clears `live` canvas mid-stroke; paints ONLY newly finalized midpoint segments [drawnTo..N).
   * - Updates ONLY the tiny dirty rect on `predCanvas` for the live tip + clamped predicted points.
   */
  function flushIncrementalLive() {
    const s = st.drawing;
    if (!s || !activeDraw) return;

    if (s.tool === 'eraser') {
      if (s.mode === 'pixel' && s.pts.length > st.drawnTo) {
        const startIdx = Math.max(0, st.drawnTo - 1);
        const slice = s.pts.slice(startIdx);
        renderStroke(bctx, s, { ptsOverride: slice, isLive: false });
        st.drawnTo = s.pts.length;
      }
      clearPredDirty();
      const last = s.pts[s.pts.length - 1];
      if (last) {
        const er = Math.max(3, s.radius || 14);
        drawEraserHalo(pctx, last[0], last[1], er, s.mode === 'stroke');
        const pad = er + 4 / st.zoom;
        recordPredDirtyPageBox([last[0] - pad, last[1] - pad, last[0] + pad, last[1] + pad]);
      }
      return;
    }

    if (activeDraw.snapped) {
      renderSnapFrame();
      return;
    }

    // 1. O(1) incremental segments onto `live` (ZERO clears, ZERO full-stroke re-walk!)
    const shades = activeDraw.hasShade ? activeDraw.shades : null;
    const fromIdx = Math.max(1, st.drawnTo);
    for (let i = fromIdx; i < s.pts.length; i++) {
      paintIncrementalSegment(live, s, s.pts, activeDraw.radii, shades, i, activeDraw);
    }
    st.drawnTo = s.pts.length;

    // 2. Tiny dirty-rect update on `predCanvas` for live tail (`lastMid -> lastPt -> predicted`)
    clearPredDirty();
    const tipBox = paintLiveTip(pctx, s, s.pts, activeDraw.radii, shades, activeDraw.predicted);
    recordPredDirtyPageBox(tipBox);
  }

  function renderSnapFrame() {
    liveRaf = 0;
    const s = st.drawing;
    if (!s || !activeDraw || !activeDraw.snapped) return;
    clearLive();
    clearPredFull();
    const snapStroke = { ...s, shape: activeDraw.snapped.kind, pts: activeDraw.snapped.pts };
    renderStroke(pctx, snapStroke, {
      isLive: true,
      shadesOverride: null,
    });
    const now = performance.now();
    if (now < snapPulseUntil) {
      const t = (snapPulseUntil - now) / 220;
      pctx.save();
      pctx.globalAlpha = 0.26 * t;
      pctx.strokeStyle = '#2f6fed';
      pctx.lineWidth = Math.max(3, (s.weight || 2.6) + 5 / st.zoom);
      pctx.lineJoin = 'round';
      pctx.lineCap = 'round';
      paintSmoothPath(pctx, activeDraw.snapped.pts, activeDraw.snapped.kind !== 'ellipse');
      pctx.restore();
      scheduleLive();
    }
  }

  function scheduleLive() {
    if (liveRaf) return;
    liveRaf = requestAnimationFrame(renderSnapFrame);
  }

  function scheduleHover() {
    if (hoverRaf || st.drawing) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (st.drawing || st.panning || pinch) return;
      clearPredDirty();
      if (hoverState) {
        const box = drawHoverPreview(pctx, hoverState);
        recordPredDirtyPageBox(box);
      }
    });
  }

  function clearHover() {
    if (!hoverState) return;
    hoverState = null;
    if (hoverRaf) { cancelAnimationFrame(hoverRaf); hoverRaf = 0; }
    if (!st.drawing) clearPredDirty();
  }

  // ---- tidy (kept backward-compatible on public API; live One-Euro eliminates snap jumps) -----

  function tidyPoints(pts) {
    if (!Array.isArray(pts) || pts.length < 3) return pts;

    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const a = out[out.length - 1], b = pts[i];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 0.8) out.push(b);
    }
    if (out.length < 2) out.push(pts[pts.length - 1]);

    const pinned = new Uint8Array(out.length);
    pinned[0] = 1; pinned[out.length - 1] = 1;
    for (let i = 1; i < out.length - 1; i++) {
      const a = out[i - 1], b = out[i], c = out[i + 1];
      const v1x = b[0] - a[0], v1y = b[1] - a[1];
      const v2x = c[0] - b[0], v2y = c[1] - b[1];
      const l1 = Math.hypot(v1x, v1y) || 1e-6, l2 = Math.hypot(v2x, v2y) || 1e-6;
      if ((v1x * v2x + v1y * v2y) / (l1 * l2) < 0.5) pinned[i] = 1;
    }

    let sm = out.map((v) => v.slice());
    for (let pass = 0; pass < 2; pass++) {
      const next = sm.map((v) => v.slice());
      for (let i = 1; i < sm.length - 1; i++) {
        if (pinned[i] || pinned[i - 1] || pinned[i + 1]) continue;
        for (let k = 0; k < 3; k++) next[i][k] = (sm[i - 1][k] + 2 * sm[i][k] + sm[i + 1][k]) / 4;
      }
      sm = next;
    }

    let res = rdp(sm, 0.35);
    const a = res[0], b = res[res.length - 1];
    if (res.length > 2 && Math.hypot(b[0] - a[0], b[1] - a[1]) > 10) {
      let dev = 0;
      for (const p of res) dev = Math.max(dev, Math.sqrt(dist2ToSegment(p, a, b)));
      if (dev <= 1.1) res = [a, b];
    }
    if (res.length < 2) res = [res[0], [res[0][0] + 0.01, res[0][1] + 0.01, res[0][2]]];
    return res.map((p) => [p[0], p[1], p[2]]);
  }

  /**
   * Gentle post-lift point decimation: preserves the exact live-filtered curve (<0.22px tolerance)
   * with ZERO visual snap jump while keeping saved JSON lean and synced with optional `shades`.
   */
  function decimateLiveStroke(pts, shades) {
    if (!pts || pts.length < 3) return { pts, shades };
    const keep = rdpIndices(pts, 0.22);
    const outPts = [];
    const outShades = shades ? [] : null;
    for (let i = 0; i < pts.length; i++) {
      if (!keep[i]) continue;
      outPts.push([
        Math.round(pts[i][0] * 100) / 100,
        Math.round(pts[i][1] * 100) / 100,
        Math.round(pts[i][2] * 1000) / 1000,
      ]);
      if (outShades) outShades.push(Math.round((shades[i] || 0) * 100) / 100);
    }
    return { pts: outPts, shades: outShades };
  }

  // ---- coordinate conversion (NEVER calls getBoundingClientRect() in pointermove!) ------------

  function rawPointFrom(e) {
    const r = cachedRect || refreshRect();
    const pressure = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5)
      : e.pointerType === 'touch' ? Math.max(0.2, e.pressure || 0.35) : 0.55;
    const x = (e.clientX - r.left - st.panX) / st.zoom;
    const y = (e.clientY - r.top - st.panY) / st.zoom;
    return [x, y, pressure];
  }

  // ---- 120fps GPU-composited zoom / pan + natural iPadOS momentum/inertia --------------------

  let viewRaf = 0;
  let viewDirty = false;
  let zoomIdle = 0;
  let shownZoom = 1;
  let lastMidRebuildAt = 0;
  let inertiaRaf = 0;
  let panVelX = 0, panVelY = 0, lastPanSampleAt = 0;

  function stopInertia() {
    if (inertiaRaf) {
      cancelAnimationFrame(inertiaRaf);
      inertiaRaf = 0;
    }
    panVelX = 0;
    panVelY = 0;
  }

  function recomputeExtent() {
    st.extent = { x0: 0, y0: 0, x1: PAGE.w, y1: PAGE.h };
    return st.extent;
  }

  const PAN_SLACK = 0;

  function layoutPage(settled = false) {
    if (!pageEl) return;
    if (settled) {
      // Snap exact page dimensions & grid spacing ONCE on settle so WebKit re-rasterizes
      // 1px graph paper lines razor-sharp at any zoom (0.25x..5x) with zero subpixel drift!
      pageLayoutZoom = st.zoom;
      const dprS = dpr || 1;
      const snap = (v) => Math.round(v * dprS) / dprS;
      const minor = 24 * st.zoom;
      const major = 120 * st.zoom;
      pageEl.style.willChange = '';
      pageEl.style.width = `${snap(PAGE.w * st.zoom)}px`;
      pageEl.style.height = `${snap(PAGE.h * st.zoom)}px`;
      pageEl.style.backgroundSize =
        `${minor}px ${minor}px, ${minor}px ${minor}px, ${major}px ${major}px, ${major}px ${major}px`;
      pageEl.style.backgroundPosition = '0 0';
      pageEl.style.transform = `translate3d(${snap(st.panX)}px, ${snap(st.panY)}px, 0)`;
      return;
    }
    // Pure GPU compositor transform during active pan/zoom/inertia — zero DOM layout thrash!
    const rel = st.zoom / (pageLayoutZoom || 1);
    pageEl.style.willChange = 'transform';
    if (Math.abs(rel - 1) < 1e-5) {
      pageEl.style.transform = `translate3d(${st.panX}px, ${st.panY}px, 0)`;
    } else {
      pageEl.style.transform = `translate3d(${st.panX}px, ${st.panY}px, 0) scale(${rel})`;
    }
  }

  function applyBaseGpuTransform() {
    const rz = renderedView.zoom || 1;
    const s = st.zoom / rz;
    const tx = st.panX - renderedView.panX * s;
    const ty = st.panY - renderedView.panY * s;
    if (Math.abs(s - 1) < 1e-5 && Math.abs(tx) < 0.05 && Math.abs(ty) < 0.05) {
      base.style.transform = '';
    } else {
      base.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${s})`;
    }
  }

  function exposedOffscreenStrokes() {
    if (!allStrokesBounds) return false;
    const cssW = base.width / dpr, cssH = base.height / dpr;
    const vx0 = (0 - st.panX) / st.zoom;
    const vy0 = (0 - st.panY) / st.zoom;
    const vx1 = (cssW - st.panX) / st.zoom;
    const vy1 = (cssH - st.panY) / st.zoom;
    const rv = renderedView;
    const ab = allStrokesBounds;
    const leftExposed = vx0 < rv.vx0 - 24 && ab[0] < rv.vx0;
    const rightExposed = vx1 > rv.vx1 + 24 && ab[2] > rv.vx1;
    const topExposed = vy0 < rv.vy0 - 24 && ab[1] < rv.vy0;
    const bottomExposed = vy1 > rv.vy1 + 24 && ab[3] > rv.vy1;
    return leftExposed || rightExposed || topExposed || bottomExposed;
  }

  function flushView() {
    viewRaf = 0;
    if (!viewDirty) return;
    viewDirty = false;
    applyTransform(live);
    applyTransform(pctx);
    layoutPage(false);
    applyBaseGpuTransform();

    // If a long pan while zoomed in exposes strokes outside the last raster, re-rasterize
    // throttled (at most ~9Hz) with bbox culling so off-screen ink appears smoothly without hitching
    const now = performance.now();
    if (exposedOffscreenStrokes() && (now - lastMidRebuildAt) > 110) {
      lastMidRebuildAt = now;
      rebuild();
    }

    if (Math.abs(st.zoom - shownZoom) > 1e-4) {
      shownZoom = st.zoom;
      document.dispatchEvent(new CustomEvent('study:zoom', { detail: { zoom: st.zoom } }));
    }
  }

  function scheduleView(autoSettleMs = 150) {
    viewDirty = true;
    if (!viewRaf) viewRaf = requestAnimationFrame(flushView);
    clearTimeout(zoomIdle);
    if (autoSettleMs > 0) {
      zoomIdle = setTimeout(settleView, autoSettleMs);
    }
  }

  function settleView() {
    clearTimeout(zoomIdle);
    zoomIdle = 0;
    gestureActive = false;
    if (viewRaf) { cancelAnimationFrame(viewRaf); viewRaf = 0; }
    viewDirty = false;
    applyTransform(live);
    applyTransform(pctx);
    layoutPage(true);
    rebuild();
    if (!st.drawing) {
      clearLive();
      clearPredFull();
    }
    if (Math.abs(st.zoom - shownZoom) > 1e-4) {
      shownZoom = st.zoom;
      document.dispatchEvent(new CustomEvent('study:zoom', { detail: { zoom: st.zoom } }));
    }
    if (pendingSync) { pendingSync = false; sync(); }
  }

  function clampPan() {
    const cssW = base.width / dpr, cssH = base.height / dpr;
    const e = st.extent || recomputeExtent();
    const x0 = e.x0 - PAN_SLACK, x1 = e.x1 + PAN_SLACK;
    const y0 = e.y0 - PAN_SLACK, y1 = e.y1 + PAN_SLACK;
    const visW = cssW / st.zoom, visH = cssH / st.zoom;
    const prevX = st.panX, prevY = st.panY;
    st.panX = (x1 - x0) <= visW
      ? (cssW - (x1 - x0) * st.zoom) / 2 - x0 * st.zoom
      : Math.min(-x0 * st.zoom, Math.max(cssW - x1 * st.zoom, st.panX));
    st.panY = (y1 - y0) <= visH
      ? (cssH - (y1 - y0) * st.zoom) / 2 - y0 * st.zoom
      : Math.min(-y0 * st.zoom, Math.max(cssH - y1 * st.zoom, st.panY));
    return { clampedX: st.panX !== prevX, clampedY: st.panY !== prevY };
  }

  function fitPage() {
    stopInertia();
    const cssW = base.width / dpr, cssH = base.height / dpr;
    st.zoom = Math.min(5, Math.max(0.25, Math.min((cssW - 24) / PAGE.w, (cssH - 24) / PAGE.h)));
    st.panX = (cssW - PAGE.w * st.zoom) / 2;
    st.panY = (cssH - PAGE.h * st.zoom) / 2;
    settleView();
    shownZoom = st.zoom;
    document.dispatchEvent(new CustomEvent('study:zoom', { detail: { zoom: st.zoom } }));
    return st.zoom;
  }

  function setZoom(z, cx, cy) {
    stopInertia();
    const r = cachedRect || refreshRect();
    const px = (typeof cx === 'number') ? cx : r.width / 2;
    const py = (typeof cy === 'number') ? cy : r.height / 2;
    const next = Math.min(5, Math.max(0.25, Number(z) || 1));
    const pageX = (px - st.panX) / st.zoom;
    const pageY = (py - st.panY) / st.zoom;
    gestureActive = true;
    st.zoom = next;
    st.panX = px - pageX * st.zoom;
    st.panY = py - pageY * st.zoom;
    clampPan();
    scheduleView(150);
    return st.zoom;
  }

  const zoomBy = (f) => setZoom(st.zoom * f);
  const resetView = () => fitPage();

  function panBy(dx, dy, autoSettleMs = 150) {
    gestureActive = true;
    st.panX += dx;
    st.panY += dy;
    clampPan();
    scheduleView(autoSettleMs);
  }

  function recordPanVelocity(dx, dy, now) {
    const dt = now - lastPanSampleAt;
    if (dt > 0 && dt < 90) {
      const ivx = dx / dt, ivy = dy / dt;
      panVelX = panVelX * 0.55 + ivx * 0.45;
      panVelY = panVelY * 0.55 + ivy * 0.45;
    } else {
      panVelX = 0;
      panVelY = 0;
    }
    lastPanSampleAt = now;
  }

  function startInertia() {
    const now = performance.now();
    // If finger paused before lifting (>75ms), do not fling
    if (now - lastPanSampleAt > 75 || Math.hypot(panVelX, panVelY) < 0.14) {
      panVelX = 0; panVelY = 0;
      settleView();
      return;
    }
    // Cap max fling speed for comfort
    const spd = Math.hypot(panVelX, panVelY);
    if (spd > 3.2) { panVelX *= 3.2 / spd; panVelY *= 3.2 / spd; }

    gestureActive = true;
    let lastT = now;
    const step = (t) => {
      const dt = Math.min(34, Math.max(1, t - lastT));
      lastT = t;
      st.panX += panVelX * dt;
      st.panY += panVelY * dt;
      const { clampedX, clampedY } = clampPan();
      if (clampedX) panVelX = 0;
      if (clampedY) panVelY = 0;

      // Authentic iOS UIScrollView exponential deceleration
      const decay = Math.pow(0.95, dt / 16.67);
      panVelX *= decay;
      panVelY *= decay;

      viewDirty = true;
      flushView();

      if (Math.hypot(panVelX, panVelY) < 0.03) {
        inertiaRaf = 0;
        panVelX = 0; panVelY = 0;
        settleView();
      } else {
        inertiaRaf = requestAnimationFrame(step);
      }
    };
    inertiaRaf = requestAnimationFrame(step);
  }

  // ---- Unified pointer router (Palm Rejection + Pinch/Pan + Pen Drawing + Hover) -------------

  const pointers = new Map();
  let pinch = null;
  let panOrigin = null;   // snapshot of panX/panY before touch pan started (for 140ms pen-land undo)
  let wasPinchGesture = false;

  function cancelTouchGestures(revertPan = false) {
    stopInertia();
    pointers.clear();
    pinch = null;
    wasPinchGesture = false;
    st.panning = null;
    palm.clearTouch();
    if (revertPan && panOrigin) {
      st.panX = panOrigin.panX;
      st.panY = panOrigin.panY;
      st.zoom = panOrigin.zoom;
      clampPan();
      layoutPage(false);
      applyBaseGpuTransform();
      applyTransform(live);
      applyTransform(pctx);
    }
    panOrigin = null;
    if (gestureActive) settleView();
  }

  function startPinch() {
    // NEVER interrupt an active pen stroke!
    if (st.drawing || palm.state.activePenId !== null) return;
    const ids = [...pointers.keys()].slice(0, 2);
    if (ids.length < 2) return;
    stopInertia();
    const [a, b] = ids.map((id) => pointers.get(id));
    const r = cachedRect || refreshRect();
    const cx = (a[0] + b[0]) * 0.5 - r.left;
    const cy = (a[1] + b[1]) * 0.5 - r.top;
    pinch = {
      ids,
      dist: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1,
      zoom: st.zoom,
      pageX: (cx - st.panX) / st.zoom,
      pageY: (cy - st.panY) / st.zoom,
      lastCx: cx,
      lastCy: cy,
    };
    wasPinchGesture = true;
    gestureActive = true;
    st.panning = null;
    panVelX = 0;
    panVelY = 0;
    clearHover();
  }

  function ensureSize() {
    const r = refreshRect();
    if (Math.round(r.width * dpr) !== canvas.width || Math.round(r.height * dpr) !== canvas.height) sync();
  }

  function startPan(e, isTouch = false) {
    stopInertia();
    if (isTouch && !panOrigin) {
      panOrigin = { panX: st.panX, panY: st.panY, zoom: st.zoom };
    }
    st.panning = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      startX: e.clientX,
      startY: e.clientY,
      isTouch,
      engaged: !isTouch,   // touches wait for 6px slop to avoid micro-jitter when palm lands
    };
    panVelX = 0; panVelY = 0; lastPanSampleAt = performance.now();
    if (!isTouch) {
      canvas.style.cursor = 'grabbing';
      try { canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
    }
    clearHover();
    e.preventDefault();
  }

  // ---- Hold-to-Snap timer & logic -----------------------------------------------------------

  function clearHoldTimer() {
    if (activeDraw && activeDraw.holdTimer) {
      clearTimeout(activeDraw.holdTimer);
      activeDraw.holdTimer = 0;
    }
  }

  function resetHoldTimer(pt) {
    if (!activeDraw || activeDraw.snapped) return;
    const s = st.drawing;
    if (!s || (s.tool !== 'pen' && s.tool !== 'highlighter')) return;
    const stillRadius = Math.max(3, Math.min(9, 5.5 / st.zoom));
    if (activeDraw.holdAnchor) {
      const d = Math.hypot(pt[0] - activeDraw.holdAnchor[0], pt[1] - activeDraw.holdAnchor[1]);
      if (d <= stillRadius) return; // still holding steady inside anchor!
    }
    activeDraw.holdAnchor = [pt[0], pt[1]];
    clearHoldTimer();
    activeDraw.holdTimer = setTimeout(() => {
      if (!activeDraw || !st.drawing || activeDraw.snapped) return;
      activeDraw.holdTimer = 0;
      const shape = recognizeShape(st.drawing.pts);
      if (!shape) return;
      activeDraw.snapped = shape;
      activeDraw.predicted = null;
      snapPulseUntil = performance.now() + 220;
      badge(`snapped ${shape.kind}`, 'snap');
      scheduleLive();
    }, 450);
  }

  // ---- Stroke eraser live bbox-culled swept hit test ----------------------------------------

  function eraseStrokesAlongSegment(a, b, radius) {
    const r2 = radius * radius;
    const ex0 = Math.min(a[0], b[0]) - radius;
    const ey0 = Math.min(a[1], b[1]) - radius;
    const ex1 = Math.max(a[0], b[0]) + radius;
    const ey1 = Math.max(a[1], b[1]) + radius;

    let hitAny = false;
    const kept = [];
    for (let i = 0; i < st.strokes.length; i++) {
      const cand = st.strokes[i];
      const bb = getStrokeBounds(cand);
      if (bb[2] < ex0 || bb[0] > ex1 || bb[3] < ey0 || bb[1] > ey1) {
        kept.push(cand);
        continue;
      }
      const cpts = cand.pts;
      let hit = false;
      if (cpts.length === 1) {
        hit = dist2ToSegment(cpts[0], a, b) <= r2;
      } else {
        for (let j = 1; j < cpts.length; j++) {
          if (segDist2(a, b, cpts[j - 1], cpts[j]) <= r2) { hit = true; break; }
        }
      }
      if (hit) hitAny = true;
      else kept.push(cand);
    }
    if (hitAny) {
      st.strokes = kept;
      recomputeAllStrokesBounds();
      rebuild();
    }
    return hitAny;
  }

  function hitsStroke(stroke, erasePts, radius) {
    if (!erasePts.length || !stroke.pts.length) return false;
    const r2 = radius * radius;
    let ex0 = Infinity, ey0 = Infinity, ex1 = -Infinity, ey1 = -Infinity;
    for (let i = 0; i < erasePts.length; i++) {
      const p = erasePts[i];
      if (p[0] < ex0) ex0 = p[0]; if (p[0] > ex1) ex1 = p[0];
      if (p[1] < ey0) ey0 = p[1]; if (p[1] > ey1) ey1 = p[1];
    }
    const bb = getStrokeBounds(stroke);
    if (bb[2] < ex0 - radius || bb[0] > ex1 + radius || bb[3] < ey0 - radius || bb[1] > ey1 + radius) {
      return false;
    }
    if (erasePts.length === 1) {
      const p = erasePts[0];
      if (stroke.pts.length === 1) return dist2ToSegment(p, stroke.pts[0], stroke.pts[0]) <= r2;
      for (let i = 1; i < stroke.pts.length; i++) {
        if (dist2ToSegment(p, stroke.pts[i - 1], stroke.pts[i]) <= r2) return true;
      }
      return false;
    }
    for (let k = 1; k < erasePts.length; k++) {
      const ea = erasePts[k - 1], eb = erasePts[k];
      if (stroke.pts.length === 1) {
        if (dist2ToSegment(stroke.pts[0], ea, eb) <= r2) return true;
      } else {
        for (let i = 1; i < stroke.pts.length; i++) {
          if (segDist2(ea, eb, stroke.pts[i - 1], stroke.pts[i]) <= r2) return true;
        }
      }
    }
    return false;
  }

  // ---- Input event handlers -----------------------------------------------------------------

  const accepts = (e) => e.pointerType === 'pen' || e.pointerType === 'mouse';

  function begin(e) {
    const now = performance.now();
    ensureSize();

    // 1. Touch handling (pan / 2-finger pinch) with realistic iPadOS palm rejection
    if (e.pointerType === 'touch') {
      if (!palm.shouldAcceptTouchDown(e, now, pointers.size)) return;
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      if (pointers.size >= 2 && !pinch) {
        startPinch();
        e.preventDefault();
      } else if (pointers.size === 1 && !pinch) {
        wasPinchGesture = false;
        startPan(e, true);
      } else {
        e.preventDefault();
      }
      return;
    }

    // 2. Pen or mouse handling
    if (st.tool === 'pan') { startPan(e, false); return; }
    if (!accepts(e)) return;

    // If a pen lands while an accidental touch/palm gesture just started (<140ms), cancel & revert it!
    if (e.pointerType === 'pen') {
      const res = palm.onPenDown(now, e.pointerId);
      st.lastPenAt = Date.now();
      if (pointers.size > 0 || pinch || st.panning || inertiaRaf) {
        cancelTouchGestures(res.revertPan);
      } else if (gestureActive) {
        settleView();
      }
    } else {
      stopInertia();
      if (gestureActive) settleView();
    }

    clearHover();
    drawnSeq++;
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }

    // Support stylus hardware eraser end (buttons === 32) seamlessly
    const barrelEraser = e.pointerType === 'pen' && (e.buttons & 32) !== 0;
    const activeTool = barrelEraser ? 'eraser' : st.tool;
    const rawPt = rawPointFrom(e);
    const tilt = extractTilt(e);

    // Ultra-responsive low-lag One-Euro filter tuned for 240Hz Apple Pencil (zero rubber-band feel)
    const filter2d = new OneEuroFilter2D(
      e.pointerType === 'pen'
        ? { minCutoff: 20.0, beta: 0.14, dCutoff: 4.5 }
        : { minCutoff: 16.0, beta: 0.10, dCutoff: 3.5 },
    );
    const ts = (typeof e.timeStamp === 'number' && Number.isFinite(e.timeStamp) && e.timeStamp > 0) ? e.timeStamp : now;
    const [fx, fy] = filter2d.filter(rawPt[0], rawPt[1], ts, Math.max(1, st.zoom));

    const s = {
      tool: activeTool,
      pen: st.pen,
      color: st.color,
      weight: st.weight,
      dash: st.dash,
      pts: [[fx, fy, rawPt[2]]],
    };
    if (activeTool === 'eraser') {
      s.mode = st.eraserMode;
      s.radius = Math.max(6, st.weight * 4);
    }

    // Multiply live & pred canvases ONLY while highlighting; keep normal compositing for Pen/Pencil!
    const blend = activeTool === 'highlighter' ? 'multiply' : '';
    canvas.style.mixBlendMode = blend;
    predCanvas.style.mixBlendMode = blend;

    const initShades = (activeTool === 'pen' && st.pen === 'pencil') ? [tilt.shade] : null;
    const initR = computePointRadius(s, s.pts, initShades, 0, 0);

    st.drawing = s;
    st.drawnTo = 1;
    activeDraw = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      filter2d,
      pSmooth: rawPt[2],
      shadeSmooth: tilt.shade,
      shades: initShades,
      hasShade: (activeTool === 'pen' && st.pen === 'pencil' && tilt.shade > 0.08),
      radii: [initR],
      arcLen: 0,
      dashOffset: 0,
      predicted: null,
      holdTimer: 0,
      holdAnchor: [fx, fy],
      snapped: null,
      erasedAny: false,
      lastRawX: rawPt[0],
      lastRawY: rawPt[1],
      lastTs: ts,
    };

    if (activeTool === 'eraser' && s.mode === 'pixel') {
      renderStroke(bctx, s, { isLive: false });
      clearPredDirty();
      drawEraserHalo(pctx, fx, fy, s.radius, false);
      const pad = s.radius + 4 / st.zoom;
      recordPredDirtyPageBox([fx - pad, fy - pad, fx + pad, fy + pad]);
    } else if (activeTool === 'eraser' && s.mode === 'stroke') {
      if (eraseStrokesAlongSegment([fx, fy], [fx, fy], s.radius)) activeDraw.erasedAny = true;
      clearPredDirty();
      drawEraserHalo(pctx, fx, fy, s.radius, true);
      const pad = s.radius + 4 / st.zoom;
      recordPredDirtyPageBox([fx - pad, fy - pad, fx + pad, fy + pad]);
    } else {
      flushIncrementalLive();
    }
    e.preventDefault();
  }

  function move(e) {
    const now = performance.now();

    // 1. Touch move (pinch or single-finger pan)
    if (e.pointerType === 'touch') {
      if (!palm.shouldAcceptTouchMove(e, !!pinch)) return;
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId);
      const stepDist = Math.hypot(e.clientX - prev[0], e.clientY - prev[1]);
      palm.noteTouchMove(stepDist);
      pointers.set(e.pointerId, [e.clientX, e.clientY]);

      if (pinch) {
        const a = pointers.get(pinch.ids[0]), b = pointers.get(pinch.ids[1]);
        if (!a || !b) return;
        const r = cachedRect || refreshRect();
        const step = computePinchStep({
          pinch,
          ax: a[0], ay: a[1], bx: b[0], by: b[1],
          rectLeft: r.left, rectTop: r.top,
          minZoom: 0.25, maxZoom: 5,
        });
        if (!step) return;
        pinch.lastCx = step.cx;
        pinch.lastCy = step.cy;
        panVelX = 0;
        panVelY = 0;
        gestureActive = true;
        st.zoom = step.zoom;
        st.panX = step.panX;
        st.panY = step.panY;
        clampPan();
        scheduleView(0);
        e.preventDefault();
        return;
      }

      if (st.panning && e.pointerId === st.panning.id) {
        if (!st.panning.engaged) {
          const totalMoved = Math.hypot(e.clientX - st.panning.startX, e.clientY - st.panning.startY);
          if (totalMoved < 6) { e.preventDefault(); return; }
          st.panning.engaged = true;
          st.panning.x = e.clientX;
          st.panning.y = e.clientY;
          e.preventDefault();
          return;
        }
        const dx = e.clientX - st.panning.x;
        const dy = e.clientY - st.panning.y;
        st.panning.x = e.clientX;
        st.panning.y = e.clientY;
        recordPanVelocity(dx, dy, now);
        panBy(dx, dy, 0);
        e.preventDefault();
      }
      return;
    }

    // 2. Non-touch Pan tool drag
    if (st.panning && !st.panning.isTouch) {
      if (e.pointerId !== st.panning.id) return;
      const dx = e.clientX - st.panning.x;
      const dy = e.clientY - st.panning.y;
      st.panning.x = e.clientX;
      st.panning.y = e.clientY;
      recordPanVelocity(dx, dy, now);
      panBy(dx, dy, 0);
      e.preventDefault();
      return;
    }

    // 3. Apple Pencil Hover Preview (pointerType === 'pen' && e.buttons === 0)
    if (!st.drawing) {
      if (e.pointerType === 'pen' && e.buttons === 0 && !pinch && !st.panning) {
        palm.onPenHover(now);
        const [hx, hy] = rawPointFrom(e);
        const tilt = extractTilt(e);
        hoverState = { x: hx, y: hy, shade: tilt.shade, azimuth: tilt.azimuth };
        scheduleHover();
      }
      return;
    }

    // 4. Active drawing stroke — synchronous O(1) incremental draw (zero rAF frame lag!)
    if (!activeDraw || e.pointerId !== activeDraw.pointerId) return;
    if (e.pointerType === 'pen') {
      palm.onPenMove(now, e.pointerId);
      st.lastPenAt = Date.now();
    }

    const s = st.drawing;
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    const list = (events && events.length) ? events : [e];
    const timestamps = normalizeCoalescedTimestamps(list, activeDraw.lastTs, now);
    const minStep = Math.max(0.35, 0.7 / st.zoom);
    const velScale = Math.max(1, st.zoom);

    for (let i = 0; i < list.length; i++) {
      const ev = list[i];
      const [rx, ry, rawP] = rawPointFrom(ev);
      const ts = timestamps[i];
      const [fx, fy, speedCss] = activeDraw.filter2d.filter(rx, ry, ts, velScale);

      // Smooth EMA pressure (plus subtle velocity modulation for mouse testing)
      let targetP = rawP;
      if (activeDraw.pointerType === 'mouse') {
        targetP = Math.max(0.32, Math.min(0.68, 0.62 - speedCss * 0.00018));
      }
      activeDraw.pSmooth = activeDraw.pSmooth + 0.42 * (targetP - activeDraw.pSmooth);

      // Smooth EMA tilt-to-shade for graphite pencil
      const tilt = extractTilt(ev);
      activeDraw.shadeSmooth = activeDraw.shadeSmooth + 0.28 * (tilt.shade - activeDraw.shadeSmooth);
      if (activeDraw.shades && activeDraw.shadeSmooth > 0.08) activeDraw.hasShade = true;

      // Live endpoint adjustment after snapping a line or arrow (Apple Notes behavior!)
      if (activeDraw.snapped && (activeDraw.snapped.kind === 'line' || activeDraw.snapped.kind === 'arrow')) {
        const startPt = activeDraw.snapped.pts[0];
        const [ex, ey] = snapAxisEndpoint(startPt, [fx, fy], 5);
        const avgP = startPt[2];
        if (activeDraw.snapped.kind === 'line') {
          activeDraw.snapped.pts = [startPt, [ex, ey, avgP]];
        } else {
          const dist = Math.hypot(ex - startPt[0], ey - startPt[1]) || 1;
          const ang = Math.atan2(ey - startPt[1], ex - startPt[0]);
          const headSize = Math.max(11, Math.min(28, dist * 0.17));
          const wingAng = 0.52;
          activeDraw.snapped.pts = [
            startPt,
            [ex, ey, avgP],
            [ex - Math.cos(ang - wingAng) * headSize, ey - Math.sin(ang - wingAng) * headSize, avgP],
            [ex, ey, avgP],
            [ex - Math.cos(ang + wingAng) * headSize, ey - Math.sin(ang + wingAng) * headSize, avgP],
          ];
        }
        activeDraw.lastRawX = rx;
        activeDraw.lastRawY = ry;
        activeDraw.lastTs = ts;
        continue;
      }

      const prevPt = s.pts[s.pts.length - 1];
      const d = Math.hypot(fx - prevPt[0], fy - prevPt[1]);
      if (d < minStep && i < list.length - 1) continue;

      const pt = [fx, fy, activeDraw.pSmooth];
      s.pts.push(pt);
      activeDraw.arcLen += d;
      if (activeDraw.shades) activeDraw.shades.push(activeDraw.shadeSmooth);
      const rawR = computePointRadius(s, s.pts, activeDraw.shades, s.pts.length - 1, activeDraw.arcLen);
      const prevR = activeDraw.radii[activeDraw.radii.length - 1] ?? rawR;
      activeDraw.radii.push(prevR * 0.35 + rawR * 0.65);

      // Live stroke-eraser hit test (bbox-culled swept segment)
      if (s.tool === 'eraser' && s.mode === 'stroke') {
        if (eraseStrokesAlongSegment(prevPt, pt, Math.max(3, s.radius || 14))) {
          activeDraw.erasedAny = true;
        }
      }

      resetHoldTimer(pt);
      activeDraw.lastRawX = rx;
      activeDraw.lastRawY = ry;
      activeDraw.lastTs = ts;
    }

    // Collect tightly-clamped, forward-aligned ephemeral predicted points (zero corner jitter!)
    if (s.tool !== 'eraser' && !activeDraw.snapped && s.pts.length >= 2 && typeof e.getPredictedEvents === 'function') {
      const predEvs = e.getPredictedEvents();
      if (predEvs && predEvs.length) {
        const lastPt = s.pts[s.pts.length - 1];
        const prevPt = s.pts[s.pts.length - 2];
        const mvDx = lastPt[0] - prevPt[0], mvDy = lastPt[1] - prevPt[1];
        const mvLen = Math.hypot(mvDx, mvDy);
        if (mvLen > 0.8 / st.zoom) {
          const ux = mvDx / mvLen, uy = mvDy / mvLen;
          const maxStep = Math.min(40 / st.zoom, Math.max(6 / st.zoom, mvLen * 2.2));
          const predPts = [];
          let anchor = lastPt;
          const count = Math.min(2, predEvs.length);
          for (let k = 0; k < count; k++) {
            const pr = rawPointFrom(predEvs[k]);
            const pdx = pr[0] - anchor[0], pdy = pr[1] - anchor[1];
            const pd = Math.hypot(pdx, pdy);
            if (pd < 0.4 / st.zoom || pd > maxStep) break;
            if ((pdx * ux + pdy * uy) / pd < 0.35) break;
            predPts.push([pr[0], pr[1], activeDraw.pSmooth]);
            anchor = pr;
          }
          activeDraw.predicted = predPts.length ? predPts : null;
        } else {
          activeDraw.predicted = null;
        }
      } else {
        activeDraw.predicted = null;
      }
    } else {
      activeDraw.predicted = null;
    }

    flushIncrementalLive();
    e.preventDefault();
  }

  function dropTouch(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const now = performance.now();

    if (pinch && pinch.ids.includes(e.pointerId)) {
      pinch = null;
      panVelX = 0;
      panVelY = 0;
      if (pointers.size >= 2 && palm.state.activePenId === null) {
        startPinch();
      } else if (pointers.size === 1 && palm.state.activePenId === null && (now - palm.state.lastPenAt) >= 280) {
        const [id, pt] = [...pointers.entries()][0];
        st.panning = { id, x: pt[0], y: pt[1], startX: pt[0], startY: pt[1], isTouch: true, engaged: true };
      }
    }
    if (st.panning && st.panning.id === e.pointerId) {
      st.panning = null;
    }
    if (pointers.size === 0) {
      palm.clearTouch();
      panOrigin = null;
      const shouldFling = !wasPinchGesture;
      wasPinchGesture = false;
      if (gestureActive) {
        if (shouldFling) startInertia();
        else settleView();
      }
    }
  }

  function end(e) {
    const now = performance.now();

    if (e && e.pointerType === 'touch') {
      dropTouch(e);
      return;
    }

    if (st.panning && !st.panning.isTouch) {
      if (e && e.pointerId != null && e.pointerId !== st.panning.id) return;
      st.panning = null;
      canvas.style.cursor = st.tool === 'pan' ? 'grab' : 'crosshair';
      startInertia();
      return;
    }

    const s = st.drawing;
    const draw = activeDraw;
    if (!s || !draw) return;
    if (e && e.pointerId != null && e.pointerId !== draw.pointerId) return;

    clearHoldTimer();
    if (draw.pointerType === 'pen') {
      palm.onPenUp(now, draw.pointerId);
      st.lastPenAt = Date.now();
    }

    st.drawing = null;
    activeDraw = null;
    canvas.style.mixBlendMode = '';
    predCanvas.style.mixBlendMode = '';
    if (liveRaf) { cancelAnimationFrame(liveRaf); liveRaf = 0; }

    // 1. Eraser commit
    if (s.tool === 'eraser') {
      if (s.mode === 'stroke') {
        const before = st.strokes.length;
        st.strokes = st.strokes.filter((cand) => !hitsStroke(cand, s.pts, Math.max(3, s.radius || 14)));
        const changed = draw.erasedAny || st.strokes.length !== before;
        if (changed) {
          recomputeAllStrokesBounds();
          rebuild();
          clearLive();
          clearPredFull();
          snapshot();
          queueSave();
        } else {
          clearLive();
          clearPredFull();
        }
      } else {
        if (s.pts.length > st.drawnTo) {
          const slice = s.pts.slice(Math.max(0, st.drawnTo - 1));
          renderStroke(bctx, s, { ptsOverride: slice, isLive: false });
        }
        const dec = decimateLiveStroke(s.pts, null);
        s.pts = dec.pts;
        st.strokes.push(s);
        clearLive();
        clearPredFull();
        snapshot();
        queueSave();
      }
      st.redo.length = 0;
      return;
    }

    // 2. Pen / Highlighter commit
    if (draw.snapped) {
      s.pts = draw.snapped.pts;
      s.shape = draw.snapped.kind;
    } else {
      if (e && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        const [ux, uy] = rawPointFrom(e);
        const last = s.pts[s.pts.length - 1];
        if (last && Math.hypot(ux - last[0], uy - last[1]) >= 0.4) {
          s.pts.push([ux, uy, draw.pSmooth]);
          if (draw.shades) draw.shades.push(draw.shadeSmooth);
        }
      }
      if (s.pts.length < 2) {
        s.pts.push([s.pts[0][0] + 0.01, s.pts[0][1] + 0.01, s.pts[0][2]]);
        if (draw.shades) draw.shades.push(draw.shades[0] || 0);
      }
      if (st.tidy && s.pts.length > 2) {
        const dec = decimateLiveStroke(s.pts, draw.hasShade ? draw.shades : null);
        s.pts = dec.pts;
        if (dec.shades) s.shades = dec.shades;
      } else if (draw.hasShade && draw.shades) {
        s.shades = draw.shades.map((v) => Math.round(v * 100) / 100);
      }
    }

    strokeBounds.delete(s);
    st.strokes.push(s);
    expandAllStrokesBounds(s);
    recomputeExtent();
    renderStroke(bctx, s, { isLive: false });
    clearLive();
    clearPredFull();
    snapshot();
    queueSave();
  }

  canvas.addEventListener('wheel', (e) => {
    stopInertia();
    const r = cachedRect || refreshRect();
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(st.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08), e.clientX - r.left, e.clientY - r.top);
      return;
    }
    if (!e.deltaX && !e.deltaY) return;
    e.preventDefault();
    panBy(-e.deltaX, -e.deltaY, 150);
  }, { passive: false });

  // ---- persistence ---------------------------------------------------------------------------
  const PENDING_KEY = 'study.pendingInk';
  const pending = new Map();
  const PAGE_CACHE_MAX = 24;
  const pageCache = new Map();
  let pendingWriteTimer = 0;

  function cacheGet(key) {
    if (!pageCache.has(key)) return null;
    const val = pageCache.get(key);
    pageCache.delete(key);
    pageCache.set(key, val);
    return val;
  }

  function cacheSet(key, strokes) {
    if (pageCache.has(key)) pageCache.delete(key);
    pageCache.set(key, strokes.slice());
    while (pageCache.size > PAGE_CACHE_MAX) {
      const oldest = pageCache.keys().next().value;
      pageCache.delete(oldest);
    }
  }

  function readPending() {
    try {
      const arr = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
      for (const p of arr) if (p && p.url && Array.isArray(p.strokes)) pending.set(p.url, { strokes: p.strokes, tool: p.tool });
    } catch { /* corrupt backup: start clean rather than refuse to boot */ }
  }

  function flushPendingStorage() {
    clearTimeout(pendingWriteTimer);
    pendingWriteTimer = 0;
    st.dirty = pending.size > 0;
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(
        [...pending].map(([u, v]) => ({ url: u, strokes: v.strokes, tool: v.tool }))));
    } catch { /* quota or private mode: keep the in-memory copy */ }
  }

  function writePending() {
    st.dirty = pending.size > 0;
    clearTimeout(pendingWriteTimer);
    pendingWriteTimer = setTimeout(flushPendingStorage, 400);
  }

  function url(page = st.page, module = st.module, unit = st.unit) {
    return `/api/ink/${encodeURIComponent(module)}/${encodeURIComponent(unit)}/${encodeURIComponent(page)}`;
  }

  function queueSave() {
    const target = url();
    pending.set(target, { strokes: st.strokes, tool: st.tool });
    cacheSet(target, st.strokes);
    writePending();
    clearTimeout(st.saveTimer);
    st.saveTimer = setTimeout(() => { save(); }, 700);
  }

  async function save() {
    if (!pending.size) return true;
    badge('saving…');
    let allOk = true;
    for (const [target, v] of [...pending]) {
      try {
        const r = await fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strokes: v.strokes, tool: v.tool, updatedAt: new Date().toISOString() }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        pending.delete(target);
        badge('saved');
      } catch {
        allOk = false;
        badge('unsaved');
      }
    }
    if (!pending.size) flushPendingStorage();
    else writePending();
    return allOk;
  }

  async function flushSave() {
    clearTimeout(st.saveTimer);
    return save();
  }

  function prefetchAdjacent(module, unit, page) {
    const p = Number(page);
    if (!Number.isFinite(p)) return;
    setTimeout(() => {
      for (const adj of [p + 1, p - 1]) {
        if (adj < 1) continue;
        const u = url(adj, module, unit);
        if (pending.has(u) || pageCache.has(u)) continue;
        fetch(u)
          .then((r) => (r.ok ? r.json() : { strokes: [] }))
          .then((d) => {
            const strokes = Array.isArray(d.strokes) ? d.strokes : [];
            if (!pageCache.has(u)) cacheSet(u, strokes);
          })
          .catch(() => {});
      }
    }, 80);
  }

  async function load(seqAtRequest = drawnSeq) {
    const token = ++loadToken;
    const mod = st.module, unit = st.unit, page = st.page;
    const target = url(page, mod, unit);
    const stashed = pending.get(target);
    const commit = (strokes) => {
      st.strokes = strokes;
      st.history = [st.strokes.slice()];
      st.histIndex = 0;
      recomputeAllStrokesBounds();
      recomputeExtent();
      fitToInk();
      rebuild();
      clearLive();
    };
    if (stashed) {
      commit(stashed.strokes.slice());
      prefetchAdjacent(mod, unit, page);
      return;
    }
    const cached = cacheGet(target);
    if (cached) {
      commit(cached.slice());
      prefetchAdjacent(mod, unit, page);
      return;
    }
    let loaded = null;
    try {
      const r = await fetch(target);
      const d = r.ok ? await r.json() : { strokes: [] };
      loaded = Array.isArray(d.strokes) ? d.strokes : [];
    } catch {
      loaded = [];
    }
    if (token !== loadToken) return;
    cacheSet(target, loaded);
    if (seqAtRequest !== drawnSeq) {
      commit([...loaded, ...st.strokes]);
      queueSave();
      prefetchAdjacent(mod, unit, page);
      return;
    }
    commit(loaded);
    prefetchAdjacent(mod, unit, page);
  }

  function fitToInk() {
    const cssW = base.width / dpr, cssH = base.height / dpr;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of st.strokes) {
      if (s.tool === 'eraser') continue;
      for (const p of s.pts) {
        if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1];
        if (p[1] > y1) y1 = p[1];
      }
    }
    if (!isFinite(x0) || x1 < x0) return;
    const vx0 = (0 - st.panX) / st.zoom, vx1 = (cssW - st.panX) / st.zoom;
    const vy0 = (0 - st.panY) / st.zoom, vy1 = (cssH - st.panY) / st.zoom;
    if (x0 >= vx0 - 4 && x1 <= vx1 + 4 && y0 >= vy0 - 4 && y1 <= vy1 + 4) return;
    const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
    st.zoom = Math.min(1, Math.max(0.35, Math.min((cssW * 0.94) / w, (cssH * 0.94) / h)));
    st.panX = (cssW - w * st.zoom) / 2 - x0 * st.zoom;
    st.panY = (cssH - h * st.zoom) / 2 - y0 * st.zoom;
    clampPan();
    applyTransform(live);
    applyTransform(bctx);
    applyTransform(pctx);
    layoutPage(true);
    shownZoom = st.zoom;
    document.dispatchEvent(new CustomEvent('study:zoom', { detail: { zoom: st.zoom } }));
  }

  function badge(text, kind = '') {
    const el = document.getElementById('ink-badge');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-warn', text === 'unsaved');
    el.classList.toggle('is-snap', kind === 'snap');
    clearTimeout(badge.t);
    if (text === 'unsaved') return;
    badge.t = setTimeout(() => {
      el.textContent = '';
      el.classList.remove('is-warn', 'is-snap');
    }, 1400);
  }

  // ---- public API ----------------------------------------------------------------------------
  async function setPage(module, unit, page = 1) {
    const changed = module !== st.module || String(unit) !== st.unit || String(page) !== st.page;
    st.module = module || st.module;
    st.unit = String(unit || st.unit);
    st.page = String(page || st.page);
    if (!changed) return;
    const seq = drawnSeq;
    flushSave();
    load(seq);
  }

  function snapshot() {
    st.history = st.history.slice(0, st.histIndex + 1);
    st.history.push(st.strokes.slice());
    if (st.history.length > 40) st.history.shift();
    st.histIndex = st.history.length - 1;
  }

  function undo() {
    if (st.histIndex <= 0) return;
    st.histIndex -= 1;
    st.strokes = st.history[st.histIndex].slice();
    recomputeAllStrokesBounds();
    recomputeExtent();
    rebuild(); clearLive(); queueSave();
  }

  function redo() {
    if (st.histIndex >= st.history.length - 1) return;
    st.histIndex += 1;
    st.strokes = st.history[st.histIndex].slice();
    recomputeAllStrokesBounds();
    recomputeExtent();
    rebuild(); clearLive(); queueSave();
  }

  function clearPage() {
    if (!st.strokes.length) return;
    st.strokes = [];
    recomputeAllStrokesBounds();
    recomputeExtent();
    snapshot();
    rebuild(); clearLive(); queueSave();
  }

  function setTool(tool) {
    if (tool !== st.tool) {
      if (st.tool in toolWeights) toolWeights[st.tool] = st.weight;
      if (tool in toolWeights) {
        st.weight = toolWeights[tool];
        const wInput = toolbar.querySelector('#ink-weight');
        if (wInput) wInput.value = String(st.weight);
      }
    }
    st.tool = tool;
    if (tool !== 'pan' && st.panning) { st.panning = null; settleView(); }
    canvas.style.cursor = tool === 'pan' ? 'grab' : 'crosshair';
    toolbar.querySelectorAll('[data-tool]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
    });
    toolbar.dataset.tool = tool;
  }

  function setTidy(on) {
    st.tidy = !!on;
    const b = toolbar.querySelector('#ink-tidy');
    if (b) b.setAttribute('aria-pressed', String(st.tidy));
  }

  function inkCropBounds(pad = 16) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of st.strokes) {
      if (s.tool === 'eraser') continue;
      const bb = getStrokeBounds(s);
      if (bb[2] < bb[0]) continue;
      if (bb[0] < x0) x0 = bb[0];
      if (bb[1] < y0) y0 = bb[1];
      if (bb[2] > x1) x1 = bb[2];
      if (bb[3] > y1) y1 = bb[3];
    }
    if (!isFinite(x0) || x1 < x0) return null;
    return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  }

  function renderCropped(bounds, scale) {
    const [x0, y0, x1, y1] = bounds;
    const w = Math.max(1, Math.round((x1 - x0) * scale));
    const h = Math.max(1, Math.round((y1 - y0) * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const s of st.strokes) {
      if (s.tool === 'eraser' && s.mode === 'stroke') continue;
      renderStroke(ctx, s, { isLive: false });
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    return c;
  }

  function toPNG() {
    const bounds = inkCropBounds(16);
    if (!bounds) {
      const out = document.createElement('canvas');
      out.width = base.width || PAGE.w;
      out.height = base.height || PAGE.h;
      const c = out.getContext('2d');
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, out.width, out.height);
      return out.toDataURL('image/png');
    }
    const bw = Math.max(1, bounds[2] - bounds[0]);
    const bh = Math.max(1, bounds[3] - bounds[1]);
    const maxScale = Math.min(2.5, 4096 / Math.max(bw, bh));
    const scale = Math.max(1, Math.min(dpr, maxScale));
    return renderCropped(bounds, scale).toDataURL('image/png');
  }

  function toTutorImage(maxDim = 1024, quality = 0.78) {
    const bounds = inkCropBounds(16);
    if (!bounds) return null;
    const bw = Math.max(1, bounds[2] - bounds[0]);
    const bh = Math.max(1, bounds[3] - bounds[1]);
    const scale = Math.min(2, maxDim / Math.max(bw, bh));
    return renderCropped(bounds, scale).toDataURL('image/jpeg', quality);
  }

  // ---- toolbar --------------------------------------------------------------------------------
  const toolbar = document.createElement('div');
  toolbar.className = 'ink-toolbar';
  toolbar.innerHTML = `
    <style>
      .ink-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 6px;
        padding: 4px 6px;
        overflow: visible;
        scrollbar-width: none;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior-x: contain;
        background: var(--surface);
        border-bottom: 1px solid var(--line);
        font-family: var(--font);
        position: relative;
      }
      .ink-toolbar .tk-row {
        display: flex;
        align-items: center;
        flex: 1 1 100%;
        flex-wrap: wrap;
        gap: 4px;
        min-width: 0;
      }
      .ink-toolbar::-webkit-scrollbar { display: none; }
      .ink-toolbar .tk-spacer { flex: 1 1 auto; min-width: 8px; }
      .ink-toolbar .tk-sheet {
        position: absolute; right: 6px; top: calc(100% + 4px); z-index: 45;
        display: flex; align-items: center; gap: 8px; padding: 7px 9px;
        background: var(--surface-2); border: 1px solid var(--line-2);
        border-radius: var(--r); box-shadow: 0 12px 30px rgba(0,0,0,.45);
      }
      .ink-toolbar .tk-sheet[hidden] { display: none; }
      .ink-toolbar .tk-fade {
        position: sticky; right: 0; flex: 0 0 16px; width: 16px; margin-left: -16px;
        align-self: stretch; pointer-events: none;
        background: linear-gradient(to right, rgba(0,0,0,0), var(--surface));
      }

      .ink-toolbar .tk-seg {
        display: inline-flex;
        align-items: center;
        gap: 1px;
        padding: 2px;
        border-radius: 9px;
        background: var(--surface-2);
        border: 1px solid var(--line-2);
      }
      .ink-toolbar button,
      .ink-toolbar select {
        height: 30px;
        min-width: 32px;
        padding: 0 8px;
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--text-muted);
        font: 600 12px/1 var(--font);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        cursor: pointer;
        transition: background-color var(--fast) var(--ease), color var(--fast) var(--ease),
          border-color var(--fast) var(--ease);
      }
      .ink-toolbar .tk-seg button { height: 28px; }
      .ink-toolbar button:hover,
      .ink-toolbar select:hover { background: rgba(255, 255, 255, 0.05); color: var(--text); }
      .ink-toolbar button[aria-pressed="true"] {
        background: var(--surface-3);
        border-color: var(--line-3);
        color: #ffffff;
        box-shadow: 0 1px 0 rgba(255, 255, 255, 0.04) inset;
      }
      .ink-toolbar select {
        appearance: none;
        -webkit-appearance: none;
        padding-right: 26px;
        background-image: linear-gradient(45deg, transparent 50%, var(--text-dim) 50%),
          linear-gradient(135deg, var(--text-dim) 50%, transparent 50%);
        background-position: calc(100% - 14px) 17px, calc(100% - 9px) 17px;
        background-size: 5px 5px, 5px 5px;
        background-repeat: no-repeat;
        background-color: var(--surface-2);
        border-color: var(--line-2);
      }
      .ink-toolbar .tk-out {
        background: var(--surface-2);
        border-color: var(--line-2);
      }
      .ink-toolbar .tk-danger:hover { background: rgba(244, 119, 109, 0.14); color: #ffd9d5; }

      .ink-toolbar .tk-colors {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        padding: 3px 5px;
        border-radius: 999px;
        background: var(--surface-2);
        border: 1px solid var(--line-2);
      }
      .ink-toolbar .sw {
        width: 20px;
        height: 20px;
        min-width: 20px;
        padding: 0;
        border-radius: 50%;
        border: 1px solid rgba(255, 255, 255, 0.22);
        transition: transform var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
      }
      .ink-toolbar .sw:hover { transform: scale(1.08); }
      .ink-toolbar .sw[aria-pressed="true"] {
        box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent);
        transform: scale(1.04);
      }
      .ink-toolbar .tk-custom {
        width: 22px;
        height: 22px;
        min-width: 22px;
        padding: 0;
        border-radius: 50%;
        border: 1px dashed rgba(255, 255, 255, 0.28);
        background: conic-gradient(#f4776d, #f5b544, #34d399, #5b8def, #a855f7, #f4776d);
        cursor: pointer;
        overflow: hidden;
      }
      .ink-toolbar .tk-custom::-webkit-color-swatch-wrapper { padding: 0; }
      .ink-toolbar .tk-custom::-webkit-color-swatch { border: 0; opacity: 0; }

      .ink-toolbar .tk-width {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 32px;
        padding: 0 10px 0 9px;
        border-radius: 9px;
        background: var(--surface-2);
        border: 1px solid var(--line-2);
        color: var(--text-dim);
        font: 600 11px/1 var(--font);
        letter-spacing: 0.06em;
        text-transform: uppercase;
      }
      .ink-toolbar .tk-width input[type=range] {
        width: 88px;
        height: 20px;
        accent-color: var(--accent);
        background: transparent;
      }
    </style>
    <div class="tk-row">
    <button type="button" id="ink-undo" class="tk-out" title="Undo">Undo</button>
    <button type="button" id="ink-redo" class="tk-out" title="Redo">Redo</button>
    <div class="tk-seg" role="group" aria-label="Tools">
        <button type="button" data-tool="pen" aria-pressed="true">Pen</button>
        <select id="ink-pen-type" aria-label="Pen type">${PEN_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
        <button type="button" data-tool="highlighter" aria-pressed="false">Highlight</button>
        <button type="button" data-tool="eraser" aria-pressed="false">Eraser</button>
        <button type="button" id="ink-eraser-mode" title="Switch eraser mode">Pixel</button>
      </div>
      <button type="button" id="ink-more" class="tk-out" aria-expanded="false" aria-controls="ink-sheet" title="Stroke width, style, tidy and clear">More</button>
      <div class="tk-colors" id="ink-colors" role="group" aria-label="Ink colour"></div>

    </div>
    <div class="tk-sheet" id="ink-sheet" hidden>
      <label class="tk-width"><span>Width</span>
        <input type="range" id="ink-weight" min="1" max="24" step="0.5" value="2.6" aria-label="Stroke weight">
      </label>
      <select id="ink-dash" aria-label="Stroke style">
        <option value="solid">Solid</option><option value="dashed">Dashed</option><option value="dotted">Dotted</option>
      </select>
      <button type="button" id="ink-tidy" aria-pressed="true" class="tk-out" title="Smooth handwriting & compact curves">Tidy</button>
      <button type="button" id="ink-clear" class="tk-out tk-danger" title="Clear page">Clear</button>
    </div>`;

  (opts.toolbarEl || stage.parentElement || stage).appendChild(toolbar);

  toolbar.querySelectorAll('[data-tool]').forEach((b) => {
    b.addEventListener('click', () => setTool(b.dataset.tool));
  });
  toolbar.querySelector('#ink-pen-type').addEventListener('change', (e) => {
    st.pen = e.target.value;
    if (st.tool !== 'pen') setTool('pen');
  });
  toolbar.querySelector('#ink-weight').addEventListener('input', (e) => {
    st.weight = Number(e.target.value);
    if (st.tool in toolWeights) toolWeights[st.tool] = st.weight;
  });
  toolbar.querySelector('#ink-dash').addEventListener('change', (e) => { st.dash = e.target.value; });
  const sheet = toolbar.querySelector('#ink-sheet');
  const moreBtn = toolbar.querySelector('#ink-more');
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = sheet.hidden;
    sheet.hidden = !open;
    moreBtn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!sheet.hidden && !sheet.contains(e.target) && e.target !== moreBtn && !moreBtn.contains(e.target)) {
      sheet.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
    }
  });
  toolbar.querySelector('#ink-tidy').addEventListener('click', () => setTidy(!st.tidy));
  toolbar.querySelector('#ink-undo').addEventListener('click', undo);
  toolbar.querySelector('#ink-redo').addEventListener('click', redo);
  const clear = toolbar.querySelector('#ink-clear');
  let clearTimer;
  const disarmClear = () => { clearTimeout(clearTimer); clearTimer = null; clear.textContent = 'Clear'; };
  clear.addEventListener('click', () => {
    if (clearTimer) { disarmClear(); clearPage(); return; }
    clear.textContent = 'Clear page?';
    clearTimer = setTimeout(disarmClear, 3500);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !sheet.hidden) { moreBtn.click(); moreBtn.focus(); }
  });
  new MutationObserver(() => { if (sheet.hidden) disarmClear(); }).observe(sheet, { attributes: true, attributeFilter: ['hidden'] });
  const modeBtn = toolbar.querySelector('#ink-eraser-mode');
  modeBtn.addEventListener('click', () => {
    st.eraserMode = st.eraserMode === 'pixel' ? 'stroke' : 'pixel';
    modeBtn.textContent = st.eraserMode === 'pixel' ? 'Pixel' : 'Stroke';
  });

  const swatches = toolbar.querySelector('#ink-colors');
  const paintSwatches = () => {
    swatches.querySelectorAll('.sw').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.color === st.color)));
  };
  for (const c of PALETTE) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.style.background = c;
    b.dataset.color = c;
    b.setAttribute('aria-pressed', String(c === st.color));
    b.setAttribute('aria-label', `Ink colour ${c}`);
    b.addEventListener('click', () => {
      st.color = c;
      paintSwatches();
      if (st.tool === 'eraser') setTool('pen');
    });
    swatches.appendChild(b);
  }
  const custom = document.createElement('input');
  custom.type = 'color';
  custom.id = 'ink-color';
  custom.className = 'tk-custom';
  custom.value = PALETTE[1];
  custom.title = 'Any colour';
  custom.setAttribute('aria-label', 'Custom ink colour');
  custom.addEventListener('input', () => {
    st.color = custom.value;
    paintSwatches();
    if (st.tool === 'eraser') setTool('pen');
  });
  swatches.appendChild(custom);

  // ---- wiring ---------------------------------------------------------------------------------
  // Tightly canvas/stage-scoped iPadOS Safari touch & gesture guards (NEVER document-wide!):
  // stops Safari native pinch-zoom hijacking, Scribble/callout delay, and scroll-bounce on #ink.
  const preventCanvasTouch = (e) => { e.preventDefault(); };
  canvas.addEventListener('touchstart', preventCanvasTouch, { passive: false });
  canvas.addEventListener('touchmove', preventCanvasTouch, { passive: false });
  const pruneOrphanTouches = (e) => {
    if (e.touches && e.touches.length === 0 && pointers.size > 0) {
      pointers.clear();
      pinch = null;
      st.panning = null;
      palm.clearTouch();
      panOrigin = null;
      wasPinchGesture = false;
      if (gestureActive) settleView();
    }
  };
  canvas.addEventListener('touchend', pruneOrphanTouches, { passive: true });
  canvas.addEventListener('touchcancel', pruneOrphanTouches, { passive: true });

  const preventStageGesture = (e) => { e.preventDefault(); };
  stage.addEventListener('gesturestart', preventStageGesture, { passive: false });
  stage.addEventListener('gesturechange', preventStageGesture, { passive: false });
  stage.addEventListener('gestureend', preventStageGesture, { passive: false });

  canvas.addEventListener('pointerdown', begin, { passive: false });
  canvas.addEventListener('pointermove', move, { passive: false });
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  // Catch touch fingers lifted outside #ink so pointers Map can NEVER leak a stale touch
  const endWindowTouch = (e) => {
    if (e.pointerType === 'touch' && pointers.has(e.pointerId)) dropTouch(e);
  };
  window.addEventListener('pointerup', endWindowTouch, { passive: true });
  window.addEventListener('pointercancel', endWindowTouch, { passive: true });

  canvas.addEventListener('pointerleave', (e) => {
    clearHover();
    if (st.drawing && e.pointerType !== 'pen') end(e);
  });
  canvas.addEventListener('pointerout', (e) => {
    if (e.pointerType === 'pen' && e.buttons === 0) clearHover();
  });

  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod) {
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      if ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
      return;
    }
    const tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
    const step = e.shiftKey ? 220 : 70;
    const nudge = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (!nudge) return;
    e.preventDefault();
    stopInertia();
    panBy(nudge[0], nudge[1], 150);
  });

  const ro = new ResizeObserver(() => { sync(); });
  ro.observe(stage);
  ro.observe(canvas);
  window.addEventListener('study:stage-resize', sync);
  window.addEventListener('resize', sync);
  window.addEventListener('orientationchange', () => setTimeout(sync, 150));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', sync);
  window.addEventListener('pageshow', sync);

  readPending();
  sync();
  fitPage();
  requestAnimationFrame(ensureSize);
  load();
  setInterval(() => { if (pending.size) save(); }, 4000);
  window.addEventListener('beforeunload', flushPendingStorage);
  window.addEventListener('pagehide', flushPendingStorage);
  window.addEventListener('online', () => { if (pending.size) save(); });
  if (pending.size) save();

  const api = {
    toPNG, toTutorImage, save, load, setPage, setTool, setTidy, undo, redo, clearPage,
    tidyPoints, setZoom, zoomBy, resetView, fitPage,
    get changeSeq() { return drawnSeq; },
    get state() { return st; },
  };
  window.__ink = api;
  return api;
}

export default mountInk;
