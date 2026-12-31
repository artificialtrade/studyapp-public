import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"


class UiSmoothStaticAndSwTests(unittest.TestCase):
    def test_build_consistency_includes_styles_css_and_modules(self):
        html = (SRC / "app.html").read_text(encoding="utf-8")
        books_src = (SRC / "books.js").read_text(encoding="utf-8")
        sw_src = (SRC / "sw.js").read_text(encoding="utf-8")

        m = re.search(r"\bconst\s+BUILD\s*=\s*['\"]([^'\"]+)['\"]", html)
        self.assertIsNotNone(m)
        build = m.group(1)
        self.assertEqual(build, "20261229a")
        self.assertIn("study-shell-v15", sw_src)
        self.assertNotIn("study-shell-v14", sw_src)

        css_match = re.search(r'href="/src/styles\.css\?v=([^"]+)"', html)
        self.assertIsNotNone(css_match, "src/app.html must version /src/styles.css?v=<BUILD>")
        self.assertEqual(css_match.group(1), build)

        preload_versions = re.findall(r'href="/src/[^"?]+\.js\?v=([^"]+)"', html)
        self.assertGreaterEqual(len(preload_versions), 5)
        for ver in preload_versions:
            self.assertEqual(ver, build)

        bv_match = re.search(r"from\s+['\"]\./bookview\.js\?v=([^'\"]+)['\"]", books_src)
        self.assertIsNotNone(bv_match)
        self.assertEqual(bv_match.group(1), build)

    def test_no_global_is_drawing_or_synthetic_resize_or_non_passive_touch(self):
        html = (SRC / "app.html").read_text(encoding="utf-8")
        css = (SRC / "styles.css").read_text(encoding="utf-8")

        self.assertNotIn("is-drawing", html, "app.html must not toggle body.is-drawing")
        self.assertNotIn("is-drawing", css, "styles.css must not style body.is-drawing")
        self.assertNotRegex(
            html,
            r"new\s+Event\(\s*['\"]resize['\"]\s*\)",
            "app.html must not dispatch synthetic window resize events",
        )
        self.assertNotRegex(
            html,
            r"passive\s*:\s*false",
            "app.html must not register non-passive touch listeners",
        )
        self.assertIn("ResizeObserver", html)
        self.assertIn("translate3d(", html)
        self.assertIn("contain: layout style paint", css)

        # Graph-paper zoom buttons & crisp .ink-page CSS contract
        self.assertIn('id="zoom-out"', html)
        self.assertIn('id="zoom-in"', html)
        self.assertIn("zoomBy", html)
        ink_page_block = re.search(r"\.ink-page\s*\{([^}]*)\}", css, re.S)
        self.assertIsNotNone(ink_page_block)
        self.assertNotIn(
            "will-change: transform",
            ink_page_block.group(1),
            ".ink-page must not keep permanent will-change: transform (blurs zoomed CSS grid in WebKit)",
        )
        self.assertIn(".ink-pred", css)

    def test_tutor_and_books_batching_and_debouncing(self):
        tutor = (SRC / "tutor.js").read_text(encoding="utf-8")
        books = (SRC / "books.js").read_text(encoding="utf-8")
        notebooks = (SRC / "notebooks.js").read_text(encoding="utf-8")

        self.assertIn("createDocumentFragment()", tutor)
        self.assertIn("passive: true", tutor)
        self.assertIn("createStreamBubble", tutor)
        self.assertIn("sendBeacon", books)
        self.assertIn("pagehide", books)
        self.assertIn("createDocumentFragment()", notebooks)

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_service_worker_strategies_and_sync_waituntil_in_node(self):
        sw_path = SRC / "sw.js"
        script = r"""
const fs = require('fs');
const vm = require('vm');
const swCode = fs.readFileSync(process.argv[1], 'utf8');

const listeners = {};
const store = new Map();
const normKey = (req) => new URL(typeof req === 'string' ? req : req.url, 'https://study.local').href;
const cachesApi = {
  async open(name) {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name);
    return {
      async match(req) {
        return map.get(normKey(req)) || undefined;
      },
      async put(req, res) {
        map.set(normKey(req), res);
      },
    };
  },
  async keys() { return [...store.keys()]; },
  async delete(k) { return store.delete(k); },
  async match(req) {
    const key = normKey(req);
    for (const m of store.values()) if (m.has(key)) return m.get(key);
    return undefined;
  },
};

let fetchCount = 0;
let offline = false;
function makeResp(body, ok = true) {
  return { ok, body, clone() { return makeResp(body, ok); } };
}
const sandbox = {
  URL,
  Promise,
  Response: { error: () => ({ error: true }) },
  caches: cachesApi,
  fetch: async (req) => {
    if (offline) throw new Error('offline');
    fetchCount += 1;
    const url = typeof req === 'string' ? req : req.url;
    return makeResp(`net:${fetchCount}:${url}`, true);
  },
  self: {
    location: { origin: 'https://study.local' },
    addEventListener(type, fn) { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  },
};
vm.runInNewContext(swCode, sandbox);

function dispatchFetch(url, extra = {}) {
  let dispatching = true;
  let responded = null;
  const waitPromises = [];
  const ev = {
    request: { url, method: 'GET', cache: 'default', mode: 'cors', ...extra },
    respondWith(p) {
      if (!dispatching) throw new Error('respondWith called async!');
      responded = p;
    },
    waitUntil(p) {
      if (!dispatching) throw new Error('waitUntil called async (Safari InvalidStateError)!');
      waitPromises.push(p);
    },
  };
  listeners.fetch(ev);
  dispatching = false;
  return { responded, waitPromises };
}

(async () => {
  // 0. activate prunes old study-shell-* caches while keeping study-shell-v15
  await cachesApi.open('study-shell-v14');
  await cachesApi.open('study-shell-v15');
  const actWaits = [];
  listeners.activate({ waitUntil: (p) => actWaits.push(p) });
  await Promise.all(actWaits);
  const remainingCaches = await cachesApi.keys();
  if (remainingCaches.includes('study-shell-v14') || !remainingCaches.includes('study-shell-v15')) {
    throw new Error(`Unexpected caches after activate: ${JSON.stringify(remainingCaches)}`);
  }

  // 1. /api/ and /book/ must NOT be intercepted
  const apiRes = dispatchFetch('https://study.local/api/state');
  const bookRes = dispatchFetch('https://study.local/book/pdf1.pdf');
  if (apiRes.responded !== null || bookRes.responded !== null) {
    throw new Error('SW must not intercept /api/ or /book/');
  }

  // 2. Versioned ?v= asset and /src/vendor/*: first fetches network, second serves cache without network fetch
  const v1 = dispatchFetch('https://study.local/src/styles.css?v=20261229a');
  const r1 = await v1.responded;
  const countAfterFirst = fetchCount;
  const v2 = dispatchFetch('https://study.local/src/styles.css?v=20261229a');
  const r2 = await v2.responded;
  if (fetchCount !== countAfterFirst) throw new Error('Versioned asset must be cache-first');
  if (r1.body !== r2.body) throw new Error('Cached versioned asset mismatch');

  const ven1 = dispatchFetch('https://study.local/src/vendor/pdf.min.mjs');
  const vr1 = await ven1.responded;
  const countAfterVendor = fetchCount;
  const ven2 = dispatchFetch('https://study.local/src/vendor/pdf.min.mjs');
  const vr2 = await ven2.responded;
  if (fetchCount !== countAfterVendor) throw new Error('/src/vendor/* must be cache-first');
  if (vr1.body !== vr2.body) throw new Error('Cached vendor asset mismatch');

  // 3. App shell /: Network-First returns fresh network response on every online open
  const s1 = dispatchFetch('https://study.local/', { mode: 'navigate' });
  const sr1 = await s1.responded;
  await Promise.all(s1.waitPromises);

  const s2 = dispatchFetch('https://study.local/', { mode: 'navigate' });
  const sr2 = await s2.responded;
  await Promise.all(s2.waitPromises);
  if (sr2.body === sr1.body) throw new Error('Network-First shell must serve fresh network response when online');

  // 4. Offline fallback: when network fails, navigation falls back to latest cached shell
  offline = true;
  const s3 = dispatchFetch('https://study.local/', { mode: 'navigate' });
  const sr3 = await s3.responded;
  await Promise.all(s3.waitPromises);
  if (sr3.body !== sr2.body) throw new Error('Offline navigation must fall back to latest cached /');

  const s4 = dispatchFetch('https://study.local/other-nav', { mode: 'navigate' });
  const sr4 = await s4.responded;
  await Promise.all(s4.waitPromises);
  if (sr4.body !== sr2.body) throw new Error('Offline sub-navigation must fall back to cached /');

  console.log(JSON.stringify({ ok: true, fetchCount }));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
"""
        proc = subprocess.run(
            ["node", "-e", script, str(sw_path)],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        out = json.loads(proc.stdout.strip())
        self.assertTrue(out["ok"])


if __name__ == "__main__":
    unittest.main()
