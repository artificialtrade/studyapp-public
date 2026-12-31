import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"


class PdfSmoothTests(unittest.TestCase):
    def test_bookview_static_hotpath_and_safari_invariants(self):
        src = (SRC / "bookview.js").read_text(encoding="utf-8")
        code = re.sub(r"//[^\n]*|/\*.*?\*/", "", src, flags=re.S)

        # Dual-layer O(1) annotation canvases
        self.assertIn("bv-ink-base", src)
        self.assertIn("commitStrokeToBase", src)

        # Safe feature detection for Safari/non-supporting browsers
        self.assertIn("typeof e.getPredictedEvents === 'function'", src)
        self.assertIn("typeof e.getCoalescedEvents === 'function'", src)
        self.assertIn("typeof window.requestIdleCallback === 'function'", src)

        # Annotation fetch uses no-cache (enables ETag / 304 Not Modified)
        self.assertIn("cache: 'no-cache'", src)

        # Zero getBoundingClientRect() or refreshOverlayRect() inside any pointermove listener body
        for m in re.finditer(r"addEventListener\(\s*['\"]pointermove['\"]\s*,\s*\([^)]*\)\s*=>\s*\{", code):
            depth = 1
            pos = m.end()
            while pos < len(code) and depth > 0:
                ch = code[pos]
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                pos += 1
            body = code[m.end():pos - 1]
            self.assertNotIn(
                "getBoundingClientRect",
                body,
                "pointermove listener in bookview.js must never call getBoundingClientRect()",
            )
            self.assertNotIn(
                "refreshOverlayRect",
                body,
                "pointermove listener in bookview.js must use cached overlayRect",
            )

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_bookview_algorithms_in_node(self):
        bv_url = (SRC / "bookview.js").as_uri()
        script = f"""
import {{
  OneEuroFilter,
  PixelLruCache,
  calcRenderDpr,
  segmentDistSq,
}} from {json.dumps(bv_url)};

function assert(cond, msg) {{
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}}

// 1. OneEuroFilter: attenuates slow jitter while tracking fast strokes
{{
  const f = new OneEuroFilter(2.0, 0.018, 1.0);
  let jitterAmp = 0;
  for (let i = 0; i < 60; i++) {{
    const rawX = 500 + (i % 2 === 0 ? 3 : -3);
    const [ox] = f.filter(rawX, 500, i * 0.008);
    if (i > 20) jitterAmp = Math.max(jitterAmp, Math.abs(ox - 500));
  }}
  assert(jitterAmp < 1.0, `expected slow jitter < 1.0, got ${{jitterAmp}}`);

  const f2 = new OneEuroFilter(2.0, 0.018, 1.0);
  let lastX = 0;
  for (let i = 0; i < 20; i++) {{
    [lastX] = f2.filter(i * 40, 100, i * 0.008);
  }}
  assert(Math.abs(19 * 40 - lastX) < 18, `expected fast lag < 18, got ${{Math.abs(19 * 40 - lastX)}}`);
}}

// 2. PixelLruCache: enforces pixel budget, zeroes evicted canvases, updates LRU recency, deleteByPrefix
{{
  const cache = new PixelLruCache(10_000_000, 12);
  const mkCanvas = (w, h) => ({{ width: w, height: h }});

  const c1 = mkCanvas(2000, 2000); // 4M px
  const c2 = mkCanvas(2000, 2000); // 4M px
  const c3 = mkCanvas(2000, 2000); // 4M px -> must evict c2 after touching c1!

  assert(cache.set('docA:1:1000', {{ canvas: c1, width: 2000, height: 2000 }}), 'set c1');
  assert(cache.set('docA:2:1000', {{ canvas: c2, width: 2000, height: 2000 }}), 'set c2');
  assert(cache.pixels === 8_000_000, 'pixels should equal 8M');

  // Touch c1 so c2 becomes LRU
  assert(cache.get('docA:1:1000') !== null, 'c1 hit');

  assert(cache.set('docB:1:1000', {{ canvas: c3, width: 2000, height: 2000 }}), 'set c3');
  assert(cache.pixels === 8_000_000, 'pixels must stay within 10M budget');
  assert(cache.has('docA:1:1000'), 'recently-used c1 must survive');
  assert(!cache.has('docA:2:1000'), 'LRU c2 must be evicted');
  assert(c2.width === 0 && c2.height === 0, 'evicted canvas must be zeroed to release WebKit IOSurface');

  // Reject single entry larger than maxPixels
  const huge = mkCanvas(5000, 5000); // 25M > 10M
  assert(!cache.set('huge', {{ canvas: huge, width: 5000, height: 5000 }}), 'oversized canvas rejected');

  // deleteByPrefix releases matching entries
  cache.deleteByPrefix('docA:');
  assert(!cache.has('docA:1:1000') && c1.width === 0 && c1.height === 0, 'deleteByPrefix must evict & zero');
  assert(cache.size === 1 && cache.pixels === 4_000_000, 'only docB should remain');
}}

// 3. calcRenderDpr caps zoomed 4x canvases under Safari 16.7M pixel limit
{{
  const dprNormal = calcRenderDpr(600, 850, 2);
  assert(dprNormal === 2, `normal page should keep 2x DPR, got ${{dprNormal}}`);

  const dprZoomed = calcRenderDpr(2400, 3400, 2);
  const backingPixels = Math.floor(2400 * dprZoomed) * Math.floor(3400 * dprZoomed);
  assert(backingPixels <= 16_777_216, `4x zoomed canvas must stay <= 16.7M px, got ${{backingPixels}}`);
  assert(dprZoomed >= 1.0 && dprZoomed < 2, `expected capped DPR in [1, 2), got ${{dprZoomed}}`);
}}

// 4. segmentDistSq continuous swept capsule eraser math
{{
  // Crossing X segments -> exact distance 0
  assert(segmentDistSq(0, 0, 10, 10, 0, 10, 10, 0) === 0, 'crossing segments must have distSq === 0');
  // Parallel horizontal segments 3 units apart -> distSq === 9
  const d2 = segmentDistSq(0, 0, 10, 0, 0, 3, 10, 3);
  assert(Math.abs(d2 - 9) < 1e-9, `parallel segments distSq expected 9, got ${{d2}}`);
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
