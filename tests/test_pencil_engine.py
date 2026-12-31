import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"


class PencilEngineTests(unittest.TestCase):
    def test_ink_static_hotpath_and_safari_invariants(self):
        ink = (SRC / "ink.js").read_text(encoding="utf-8")
        export = (SRC / "export.js").read_text(encoding="utf-8")

        # Zero body.is-drawing or old synchronous buildPreview in executable code
        ink_code = re.sub(r"//[^\n]*|/\*.*?\*/", "", ink, flags=re.S)
        self.assertNotIn("is-drawing", ink_code)
        self.assertNotIn("buildPreview", ink_code)

        # getBoundingClientRect must ONLY appear once inside refreshRect()
        bcr_matches = re.findall(r"getBoundingClientRect\s*\(", ink_code)
        self.assertEqual(len(bcr_matches), 1, f"Expected exactly 1 getBoundingClientRect() in ink.js, got {len(bcr_matches)}")

        # getPredictedEvents and getCoalescedEvents must be safely feature-detected
        self.assertIn("typeof e.getPredictedEvents === 'function'", ink)
        self.assertIn("typeof e.getCoalescedEvents === 'function'", ink)

        # Permanent touch-action & GPU translate3d
        self.assertIn("touchAction = 'none'", ink)
        self.assertIn("translate3d(", ink)

        # Canvas/stage-scoped Safari touch & gesture guards (NEVER document/window passive: false)
        self.assertRegex(ink_code, r"canvas\.addEventListener\(\s*['\"]touchstart['\"]")
        self.assertRegex(ink_code, r"canvas\.addEventListener\(\s*['\"]touchmove['\"]")
        self.assertRegex(ink_code, r"stage\.addEventListener\(\s*['\"]gesturestart['\"]")
        self.assertNotRegex(
            ink_code,
            r"(?:document|window)\.addEventListener\([^)]*passive\s*:\s*false",
            "ink.js must never register document- or window-wide passive:false listeners",
        )

        # O(1) incremental live pipeline + dedicated .ink-pred overlay + crisp settled grid
        self.assertIn("paintIncrementalSegment", ink_code)
        self.assertIn("flushIncrementalLive", ink_code)
        self.assertIn("ink-pred", ink_code)
        self.assertIn("layoutPage(true)", ink_code)

        # export.js guards ClipboardItem safely for older/restricted browsers
        self.assertIn("typeof ClipboardItem", export)

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_ink_algorithms_and_renderer_in_node(self):
        ink_url = (SRC / "ink.js").as_uri()
        script = f"""
import {{
  OneEuroFilter,
  OneEuroFilter2D,
  normalizeCoalescedTimestamps,
  computePinchStep,
  computePointRadius,
  paintIncrementalSegment,
  createPalmRejector,
  recognizeShape,
  renderStroke,
}} from {json.dumps(ink_url)};

function assert(cond, msg) {{
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}}

// 1. OneEuroFilter: attenuates slow jitter while tracking fast motion with low lag
{{
  const f = new OneEuroFilter({{ minCutoff: 6.0, beta: 0.04, dCutoff: 1.0 }});
  let jitterAmp = 0;
  for (let i = 0; i < 60; i++) {{
    const raw = 100 + (i % 2 === 0 ? 1.5 : -1.5);
    const out = f.filter(raw, i * 8);
    if (i > 20) jitterAmp = Math.max(jitterAmp, Math.abs(out - 100));
  }}
  assert(jitterAmp < 0.75, `expected jitter < 0.75, got ${{jitterAmp}}`);

  const fFast = new OneEuroFilter({{ minCutoff: 6.0, beta: 0.04, dCutoff: 1.0 }});
  let last = 0;
  for (let i = 0; i < 20; i++) {{
    last = fFast.filter(i * 40, i * 8);
  }}
  const target = 19 * 40;
  assert(Math.abs(target - last) < 15, `expected fast lag < 15px, got ${{Math.abs(target - last)}}`);
}}

// 2. OneEuroFilter2D & Safari coalesced dt === 0 handling (smooth, valid, low-lag tip tracking)
{{
  const f2 = new OneEuroFilter2D();
  const [x0, y0] = f2.filter(10, 20, 100, 1);
  assert(x0 === 10 && y0 === 20, 'initial sample must pass through unchanged');
  const [x1, y1, spd] = f2.filter(50, 60, 108, 2);
  assert(Number.isFinite(x1) && Number.isFinite(y1) && spd > 0, '2D filter must produce finite coords & speed');

  // Coalesced batch with identical timeStamp (dt === 0, common on iPadOS Safari 26)
  const dupBatch = [
    {{ timeStamp: 200 }},
    {{ timeStamp: 200 }},
    {{ timeStamp: 200 }},
    {{ timeStamp: 200 }},
  ];
  const normTs = normalizeCoalescedTimestamps(dupBatch, 192, 200);
  assert(normTs.length === 4, 'must preserve coalesced count');
  for (let i = 0; i < normTs.length; i++) {{
    assert(Number.isFinite(normTs[i]), 'normalized timestamp must be finite');
    if (i > 0) assert(normTs[i] > normTs[i - 1], `timestamps must strictly increase: ${{normTs}}`);
  }}
  assert(normTs[0] > 192 && normTs[3] <= 212, `timestamps must stay within bounded frame span: ${{normTs}}`);

  // Feed 10 frames x 4 identical-timestamp coalesced points (fast writing) -> low lag, no NaN
  const fPen = new OneEuroFilter2D({{ minCutoff: 20.0, beta: 0.14, dCutoff: 4.5 }});
  let prevTs = 1000;
  let lastFx = 0, lastFy = 0;
  fPen.filter(0, 0, prevTs, 1);
  let targetX = 0, targetY = 0;
  for (let frame = 1; frame <= 10; frame++) {{
    const frameTs = 1000 + frame * 8.33;
    const rawEvs = [];
    for (let k = 1; k <= 4; k++) {{
      targetX += 3.5;
      targetY += 1.5;
      rawEvs.push({{ x: targetX, y: targetY, timeStamp: frameTs }}); // identical timestamp within batch
    }}
    const tsList = normalizeCoalescedTimestamps(rawEvs, prevTs, frameTs);
    for (let k = 0; k < rawEvs.length; k++) {{
      const [fx, fy, sp] = fPen.filter(rawEvs[k].x, rawEvs[k].y, tsList[k], 1);
      assert(Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(sp), 'coalesced output must be finite');
      assert(fx >= lastFx - 0.01 && fy >= lastFy - 0.01, 'coalesced trajectory must remain smooth & monotonic');
      lastFx = fx; lastFy = fy;
      prevTs = tsList[k];
    }}
  }}
  const tipLag = Math.hypot(targetX - lastFx, targetY - lastFy);
  assert(tipLag < 6.0, `expected low-lag Apple Pencil tip (<6px), got ${{tipLag.toFixed(2)}}px`);
}}

// 3. Palm Rejection state machine + 2-finger pinch compatibility on real iPad finger sizes
{{
  const palm = createPalmRejector();
  // Active pen must NEVER be interrupted by touch
  palm.onPenDown(1000, 1);
  assert(!palm.shouldAcceptTouchDown({{ width: 10, height: 10 }}, 1010, 0), 'touch during active pen must be rejected');
  assert(!palm.shouldAcceptTouchMove({{ width: 10, height: 10 }}, false), 'touch move during active pen must be rejected');
  assert(!palm.shouldAcceptTouchMove({{ width: 10, height: 10 }}, true), 'pinch move during active pen must still be rejected');
  palm.onPenUp(1200, 1);

  // Within post-pen grace (280ms) -> rejected; after grace -> accepted
  assert(!palm.shouldAcceptTouchDown({{ width: 12, height: 12 }}, 1350, 0), 'touch inside 280ms post-pen grace must be rejected');
  assert(palm.shouldAcceptTouchDown({{ width: 12, height: 12 }}, 1600, 0), 'deliberate touch after 280ms grace must be accepted');

  // Realistic iPadOS finger & thumb sizes (44-58px) MUST be accepted for 2-finger pinch!
  assert(palm.shouldAcceptTouchDown({{ width: 48, height: 48 }}, 5000, 0), 'normal 48px iPad finger must be accepted');
  assert(palm.shouldAcceptTouchDown({{ width: 58, height: 58 }}, 5020, 1), '2nd finger (58px thumb) for 2-finger pinch must be accepted');
  // Even if a thumb flattens slightly during an active pinch, pinch move must NOT drop
  assert(palm.shouldAcceptTouchMove({{ width: 88, height: 88 }}, true), 'active 2-finger pinch must not drop when thumb rolls');

  // Genuine large palm contact (>80px / >5600px^2) -> always rejected
  assert(!palm.shouldAcceptTouchDown({{ width: 92, height: 92 }}, 5200, 0), 'large palm contact (92x92) must be rejected');
  assert(!palm.shouldAcceptTouchMove({{ width: 95, height: 85 }}, false), 'large palm drag must be rejected');

  // Accidental touch-start < 140ms before pen lands -> cancel & revert pan
  palm.clearTouch();
  assert(palm.shouldAcceptTouchDown({{ width: 44, height: 44 }}, 6000, 0), 'touch starts');
  palm.noteTouchMove(10);
  const res = palm.onPenDown(6090, 2);
  assert(res.cancelTouchGesture && res.revertPan, 'pen landing <140ms after touch must cancel & revert pan');
  palm.onPenUp(6200, 2);
}}

// 3b. Graph-paper 2-finger pinch-to-zoom math (computePinchStep)
{{
  // Start with zoom=1, pan=(50, 40), grabbing page point (200, 300) at screen (250, 340)
  const pinch = {{
    dist: 100,
    zoom: 1.0,
    pageX: 200,
    pageY: 300,
  }};
  // Spread fingers 2x wider (dist=200) centered at (260, 350) with stage offset (10, 20)
  const zIn = computePinchStep({{
    pinch,
    ax: 170, ay: 370,
    bx: 370, by: 370,
    rectLeft: 10, rectTop: 20,
    minZoom: 0.25, maxZoom: 5,
  }});
  assert(zIn && Math.abs(zIn.zoom - 2.0) < 1e-6, `expected 2x zoom, got ${{zIn?.zoom}}`);
  // Grabbed page point must remain glued under finger midpoint: pageX * zoom + panX === cx
  assert(Math.abs(pinch.pageX * zIn.zoom + zIn.panX - zIn.cx) < 1e-6, 'pinch anchor X must stay locked');
  assert(Math.abs(pinch.pageY * zIn.zoom + zIn.panY - zIn.cy) < 1e-6, 'pinch anchor Y must stay locked');

  // Pinch fingers together to 0.5x -> zooms out cleanly and clamps at bounds
  const zOut = computePinchStep({{ pinch, ax: 225, ay: 340, bx: 275, by: 340 }});
  assert(zOut && Math.abs(zOut.zoom - 0.5) < 1e-6, `expected 0.5x zoom, got ${{zOut?.zoom}}`);
  const zMax = computePinchStep({{ pinch, ax: 0, ay: 0, bx: 2000, by: 0, minZoom: 0.25, maxZoom: 5 }});
  assert(zMax && zMax.zoom === 5, 'zoom must clamp at maxZoom=5');
  const zMin = computePinchStep({{ pinch, ax: 0, ay: 0, bx: 5, by: 0, minZoom: 0.25, maxZoom: 5 }});
  assert(zMin && zMin.zoom === 0.25, 'zoom must clamp at minZoom=0.25');
}}

// 3c. O(1) incremental live stroke drawing (200-point stroke must NOT scale O(N^2) or clear canvas!)
{{
  function runIncrementalStroke(pointCount, pen = 'ballpoint', tool = 'pen') {{
    const counts = {{ clearRect: 0, fill: 0, stroke: 0, lineTo: 0, quad: 0 }};
    const mockCtx = {{
      save() {{}},
      restore() {{}},
      beginPath() {{}},
      closePath() {{}},
      moveTo() {{}},
      lineTo() {{ counts.lineTo++; }},
      quadraticCurveTo() {{ counts.quad++; }},
      arc() {{}},
      clearRect() {{ counts.clearRect++; }},
      fill() {{ counts.fill++; }},
      stroke() {{ counts.stroke++; }},
      setLineDash() {{}},
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      lineCap: 'round',
      lineJoin: 'round',
      lineWidth: 1,
      lineDashOffset: 0,
      fillStyle: '#14181f',
      strokeStyle: '#14181f',
    }};
    const s = {{ tool, pen, color: '#14181f', weight: tool === 'highlighter' ? 14 : 2.6, dash: 'solid', pts: [] }};
    const radii = [];
    const shades = pen === 'pencil' ? [] : null;
    const drawState = {{ dashOffset: 0 }};
    let arcLen = 0;
    for (let i = 0; i < pointCount; i++) {{
      const x = 40 + i * 3.2;
      const y = 120 + Math.sin(i * 0.12) * 35;
      const p = 0.35 + 0.5 * Math.abs(Math.sin(i * 0.08));
      s.pts.push([x, y, p]);
      if (shades) shades.push(0.2);
      if (i > 0) arcLen += Math.hypot(x - s.pts[i - 1][0], y - s.pts[i - 1][1]);
      radii.push(computePointRadius(s, s.pts, shades, i, arcLen));
      if (i >= 1) {{
        paintIncrementalSegment(mockCtx, s, s.pts, radii, shades, i, drawState);
      }}
    }}
    return counts;
  }}

  const c50 = runIncrementalStroke(50, 'ballpoint', 'pen');
  const c200 = runIncrementalStroke(200, 'ballpoint', 'pen');
  assert(c50.clearRect === 0 && c200.clearRect === 0, 'incremental live drawing must perform 0 clearRect calls');
  assert(c200.fill === 199, `expected exactly 199 fills for 200-pt stroke, got ${{c200.fill}}`);
  const ratio = c200.lineTo / Math.max(1, c50.lineTo);
  assert(ratio < 5.0, `expected O(N) linear scaling (ratio ~4x for 200 vs 50 pts), got ${{ratio.toFixed(2)}}x`);

  // Also verify highlighter & monoline incremental paths stay O(1) per segment with 0 clears
  const hl = runIncrementalStroke(100, 'ballpoint', 'highlighter');
  assert(hl.clearRect === 0 && hl.stroke === 99 && hl.quad === 98, 'highlighter incremental path must be O(1)');
  const mono = runIncrementalStroke(100, 'monoline', 'pen');
  assert(mono.clearRect === 0 && mono.stroke === 99, 'monoline incremental path must be O(1)');
}}

// 4. Hold-to-Snap Smart Shapes (line, arrow, circle, rect, triangle, negative S-curve)
{{
  // Straight line
  const linePts = Array.from({{ length: 20 }}, (_, i) => [10 + i * 10, 50 + Math.sin(i) * 1.2, 0.5]);
  const line = recognizeShape(linePts);
  assert(line && line.kind === 'line' && line.pts.length === 2, 'should recognize straight line');
  assert(line.pts.every((p) => p.length === 3), 'snapped line pts must remain 3-tuples');

  // Arrow
  const arrowPts = [];
  for (let i = 0; i <= 20; i++) arrowPts.push([10 + i * 8, 100, 0.5]);
  for (let i = 1; i <= 6; i++) arrowPts.push([170 - i * 4, 100 - i * 3, 0.5]);
  const arrow = recognizeShape(arrowPts);
  assert(arrow && arrow.kind === 'arrow' && arrow.pts.length === 5, `should recognize arrow, got ${{arrow?.kind}}`);

  // Circle
  const circPts = Array.from({{ length: 48 }}, (_, i) => {{
    const a = (i / 47) * Math.PI * 2;
    return [200 + Math.cos(a) * 60, 200 + Math.sin(a) * 60, 0.6];
  }});
  const circ = recognizeShape(circPts);
  assert(circ && circ.kind === 'ellipse' && circ.pts.every((p) => p.length === 3), `should recognize circle/ellipse, got ${{circ?.kind}}`);

  // Rectangle
  const rectPts = [];
  for (let i = 0; i < 15; i++) rectPts.push([50 + i * 10, 50, 0.5]);
  for (let i = 0; i < 10; i++) rectPts.push([200, 50 + i * 10, 0.5]);
  for (let i = 0; i < 15; i++) rectPts.push([200 - i * 10, 150, 0.5]);
  for (let i = 0; i <= 10; i++) rectPts.push([50, 150 - i * 10, 0.5]);
  const rect = recognizeShape(rectPts);
  assert(rect && rect.kind === 'rect' && rect.pts.length === 5, `should recognize rect, got ${{rect?.kind}}`);

  // Triangle
  const triPts = [];
  const v0 = [100, 20], v1 = [200, 180], v2 = [20, 180];
  const lerp = (a, b, n) => Array.from({{ length: n }}, (_, i) => [a[0] + (b[0] - a[0]) * (i / n), a[1] + (b[1] - a[1]) * (i / n), 0.5]);
  triPts.push(...lerp(v0, v1, 15), ...lerp(v1, v2, 15), ...lerp(v2, v0, 15), [v0[0], v0[1], 0.5]);
  const tri = recognizeShape(triPts);
  assert(tri && tri.kind === 'triangle' && tri.pts.length === 4, `should recognize triangle, got ${{tri?.kind}}`);

  // Non-shape S-curve -> null
  const sPts = Array.from({{ length: 40 }}, (_, i) => [20 + i * 5, 100 + Math.sin(i * 0.35) * 45, 0.5]);
  assert(recognizeShape(sPts) === null, 'S-curve must not falsely snap');
}}

// 5. renderStroke backward compatibility (legacy 2-tuples, 3-tuples, pencil shades, highlighter, eraser)
{{
  const ops = [];
  const mockCtx = {{
    save() {{ ops.push('save'); }},
    restore() {{ ops.push('restore'); }},
    beginPath() {{ ops.push('beginPath'); }},
    closePath() {{ ops.push('closePath'); }},
    moveTo() {{}},
    lineTo() {{}},
    quadraticCurveTo() {{}},
    arc() {{}},
    fillRect() {{ ops.push('fillRect'); }},
    fill() {{ ops.push('fill'); }},
    stroke() {{ ops.push('stroke'); }},
    setLineDash() {{}},
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineCap: 'round',
    lineJoin: 'round',
    lineWidth: 1,
    miterLimit: 10,
    fillStyle: '#000',
    strokeStyle: '#000',
  }};

  // Legacy 2-tuple stroke with missing pen field
  renderStroke(mockCtx, {{ tool: 'pen', color: '#14181f', weight: 2.5, pts: [[10, 10], [50, 50], [90, 60]] }});
  // Standard 3-tuple ballpoint + ephemeral predicted points
  renderStroke(mockCtx, {{ tool: 'pen', pen: 'ballpoint', color: '#2f6fed', weight: 2.6, pts: [[10, 10, 0.4], [40, 30, 0.8]] }}, {{ predicted: [[55, 42, 0.7]] }});
  // Pencil with shades
  renderStroke(mockCtx, {{ tool: 'pen', pen: 'pencil', color: '#14181f', weight: 2.6, shades: [0.5, 0.7], pts: [[10, 20, 0.5], [80, 20, 0.5]] }});
  // Highlighter live vs committed
  renderStroke(mockCtx, {{ tool: 'highlighter', color: '#f59e0b', weight: 14, pts: [[10, 80, 0.5], [120, 80, 0.5]] }}, {{ isLive: true }});
  renderStroke(mockCtx, {{ tool: 'highlighter', color: '#f59e0b', weight: 14, pts: [[10, 80, 0.5], [120, 80, 0.5]] }}, {{ isLive: false }});
  // Pixel eraser & stroke eraser
  renderStroke(mockCtx, {{ tool: 'eraser', mode: 'pixel', radius: 14, pts: [[20, 20, 0.5], [60, 60, 0.5]] }});
  renderStroke(mockCtx, {{ tool: 'eraser', mode: 'stroke', radius: 14, pts: [[20, 20, 0.5], [60, 60, 0.5]] }});

  assert(ops.includes('fill') && ops.includes('stroke'), 'renderStroke must emit fill and stroke calls');
}}

console.log(JSON.stringify({{ ok: true }}));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertTrue(json.loads(proc.stdout.strip())["ok"])


if __name__ == "__main__":
    unittest.main()
