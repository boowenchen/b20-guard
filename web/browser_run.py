"""Confine browser profiles, downloads, traces and temporary files to this workspace."""
import os
import tempfile
import threading
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
EVIDENCE = ROOT / "evidence"
SCRATCH = ROOT / ".cache" / "apex-browser"
SCRATCH.mkdir(parents=True, exist_ok=True)
for name in ("TEMP", "TMP", "TMPDIR"):
    os.environ[name] = str(SCRATCH)
tempfile.tempdir = str(SCRATCH)


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


@contextmanager
def serve(base=None):
    if base:
        yield base.rstrip("/") + "/"
        return
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=DIST))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def launch(pw):
    chrome = Path(os.environ.get("PROGRAMFILES", "")) / "Google/Chrome/Application/chrome.exe"
    return pw.chromium.launch(
        headless=True,
        executable_path=str(chrome) if chrome.is_file() else None,
        args=["--disable-breakpad", "--disable-crash-reporter", "--disable-component-update",
              "--disable-domain-reliability", "--disable-background-networking"],
        downloads_path=str(SCRATCH),
    )
