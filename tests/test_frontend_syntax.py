import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
APP_HTML = SRC / "app.html"
BOOKS_JS = SRC / "books.js"

ACTIVE_JS = (
    "ink.js",
    "books.js",
    "bookview.js",
    "notebooks.js",
    "tutor.js",
    "export.js",
    "sw.js",
)


class FrontendSyntaxTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_active_js_modules_pass_node_check(self):
        for name in ACTIVE_JS:
            path = SRC / name
            with self.subTest(module=name):
                self.assertTrue(path.is_file(), f"missing {path}")
                proc = subprocess.run(
                    ["node", "--check", str(path)],
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(proc.returncode, 0, f"{name}: {proc.stderr or proc.stdout}")

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_app_html_inline_module_script_passes_node_check(self):
        html = APP_HTML.read_text(encoding="utf-8")
        scripts = re.findall(
            r"<script[^>]*\btype=[\"']module[\"'][^>]*>(.*?)</script>",
            html,
            flags=re.S | re.I,
        )
        inline = [s for s in scripts if s.strip()]
        self.assertGreaterEqual(len(inline), 1, "expected inline <script type='module'> in src/app.html")
        for idx, code in enumerate(inline):
            with self.subTest(script=idx):
                with tempfile.NamedTemporaryFile("w", suffix=".mjs", encoding="utf-8", delete=False) as tf:
                    tf.write(code)
                    tmp_path = Path(tf.name)
                try:
                    proc = subprocess.run(
                        ["node", "--check", str(tmp_path)],
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                    self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
                finally:
                    tmp_path.unlink(missing_ok=True)

    def test_build_version_consistency_across_app_html_and_books_js(self):
        html = APP_HTML.read_text(encoding="utf-8")
        books_src = BOOKS_JS.read_text(encoding="utf-8")

        m = re.search(r"\bconst\s+BUILD\s*=\s*['\"]([^'\"]+)['\"]", html)
        self.assertIsNotNone(m, "missing const BUILD = '...' in src/app.html")
        build = m.group(1)

        preload_versions = re.findall(r"href=\"/src/[^\"?]+\.js\?v=([^\"]+)\"", html)
        self.assertGreaterEqual(len(preload_versions), 1, "expected modulepreload ?v= links in src/app.html")
        for ver in preload_versions:
            self.assertEqual(ver, build, f"app.html modulepreload ?v={ver} != BUILD {build}")

        bookview_match = re.search(r"from\s+['\"]\./bookview\.js\?v=([^'\"]+)['\"]", books_src)
        self.assertIsNotNone(bookview_match, "missing ./bookview.js?v= import in src/books.js")
        self.assertEqual(
            bookview_match.group(1),
            build,
            f"books.js bookview ?v={bookview_match.group(1)} != app.html BUILD {build}",
        )


if __name__ == "__main__":
    unittest.main()
