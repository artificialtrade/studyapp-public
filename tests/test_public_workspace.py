import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path


class PublicWorkspace(unittest.TestCase):
    def test_clean_start(self):
        # Run a disposable copy so imports and saves never touch real notebooks.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(__file__).resolve().parents[1]
            target = Path(folder)
            (target / "server.py").write_bytes((root / "server.py").read_bytes())
            (target / "src").symlink_to(root / "src", target_is_directory=True)
            subprocess.run([sys.executable, "-c", CHECK], cwd=folder, check=True,
                           env={"HOME": folder, "PATH": os.environ["PATH"]}, timeout=20)


CHECK = """
import json, threading, http.client, server
assert not server.book_library()
with server.StudyHTTPServer(('127.0.0.1', 0), server.Handler) as app:
    threading.Thread(target=app.serve_forever, daemon=True).start()
    def request(path, body=None, expected=200):
        c = http.client.HTTPConnection(*app.server_address, timeout=4)
        c.request('GET' if body is None else 'POST', path, body, {'Content-Type':'application/json'})
        res = c.getresponse()
        raw = res.read()
        c.close()
        assert res.status == expected, (path, res.status, raw[:120])
        return raw
    assert b'<html' in request('/').lower()
    assert json.loads(request('/api/state'))['books']['MST124']['units']['1']['pdf'] == 'practice'
    assert request('/book/practice.pdf').startswith(b'%PDF')
    request('/api/session', json.dumps(dict(module='MST124',unit=1,page=2)))
    assert int(json.loads(request('/api/session'))['page']) == 2
    for route in ('chat','mark','live/session','speak','hear'):
        request('/api/'+route, '{}', 503)
    app.shutdown()
"""
