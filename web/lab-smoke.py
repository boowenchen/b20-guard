"""Exercise the built console under a nested path with a local Chromium browser."""
import json
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
EVIDENCE = ROOT / "evidence" / "lab"


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if not path.startswith("/b20-guard/"):
            self.send_error(404)
            return
        self.path = path.removeprefix("/b20-guard")
        super().do_GET()

    def log_message(self, *_):
        pass


def blocked(page, scenario, reason):
    page.locator("#scenario").select_option(scenario)
    page.get_by_role("button", name="Check intent").click()
    expect(page.locator("#verdict h3")).to_have_text("Intent blocked")
    expect(page.locator("#verdict p")).to_contain_text(reason)


def run():
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    scratch = ROOT / ".cache"
    scratch.mkdir(exist_ok=True)
    for key in ["TMP", "TEMP", "TMPDIR"]:
        os.environ[key] = str(scratch)
    tempfile.tempdir = str(scratch)
    handler = partial(Handler, directory=DIST)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}/b20-guard/lab.html"
    registry = json.loads((DIST / "b20_registry.json").read_text(encoding="utf-8"))
    evidence = {"observedAt": datetime.now(timezone.utc).isoformat(), "states": {}}
    try:
        with sync_playwright() as pw:
            chrome = Path(os.environ.get("PROGRAMFILES", "")) / "Google/Chrome/Application/chrome.exe"
            browser = pw.chromium.launch(headless=True, executable_path=str(chrome) if chrome.is_file() else None)
            for kind, width, height in [("desktop", 1440, 960), ("mobile", 390, 844)]:
                page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=1)
                errors = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
                page.goto(url, wait_until="domcontentloaded")
                rows = page.locator(".asset-row")
                expect(rows).to_have_count(len(registry["tokens"]))
                expect(page.locator("#refresh")).to_be_enabled(timeout=50000)
                expect(page.locator(".asset-title span")).not_to_have_text("Reading live RPC…", timeout=50000)
                page.locator("#attested").check()
                page.get_by_role("button", name="Check intent").click()
                expect(page.locator("#verdict h3")).to_have_text(re.compile("^Intent (allowed|blocked)$"))
                observed_verdict = page.locator("#verdict").inner_text()
                page.locator("#attested").uncheck()
                rows.last.click()
                symbol = registry["tokens"][-1]["symbol"]
                expect(page.locator("#symbol")).to_have_value(symbol)
                expect(page.locator(".asset-title h3")).to_have_text(symbol + " record")
                rows.first.click()
                expect(page.locator(".asset-title span")).not_to_have_text("Reading live RPC…", timeout=50000)
                if registry["tokens"][0].get("feed"):
                    assert float(page.locator("#reference").input_value()) > 0
                assert float(page.locator("#base-multiplier").input_value()) > 0
                page.locator("#reference").fill("100")
                blocked(page, "normal", "attestation required")
                page.locator("#attested").check()
                page.get_by_role("button", name="Check intent").click()
                expect(page.locator("#verdict h3")).to_have_text("Intent allowed")
                blocked(page, "split", "multiplier changed")
                blocked(page, "stale", "stale feed")
                blocked(page, "closed", "market closed")
                blocked(page, "spread", "spread exceeded")
                page.locator("#quantity").fill("100")
                blocked(page, "normal", "daily limit")
                page.locator("#quantity").fill("1")
                rows.first.click()
                expect(page.locator(".asset-title span")).not_to_have_text("Reading live RPC…", timeout=50000)
                blocked(page, "split", "multiplier changed")
                expect(page.locator(".asset-title span")).not_to_have_text("Reading live RPC…", timeout=50000)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "Horizontal overflow"
                page.evaluate("window.scrollTo({top:0, behavior:'instant'})")
                page.screenshot(path=EVIDENCE / f"{kind}.png", full_page=True, animations="disabled")
                evidence["states"][kind] = {
                    "viewport": [width, height],
                    "head": page.locator("#head").inner_text(),
                    "utilization": page.locator("#util").inner_text(),
                    "inspection": page.locator(".asset-title span").inner_text(),
                    "session": page.locator("#session").inner_text(),
                    "observedVerdict": observed_verdict,
                    "consoleErrors": errors,
                }
                assert not errors, errors
                page.close()
            page = browser.new_page()
            page.route("https://mainnet.base.org/**", lambda route: route.abort())
            page.goto(url, wait_until="domcontentloaded")
            expect(page.locator("#head")).to_have_text("Unavailable")
            expect(page.locator(".asset-title span")).to_have_text("RPC unavailable · snapshot")
            expect(page.locator(".asset-row")).to_have_count(len(registry["tokens"]))
            page.locator("#attested").check()
            blocked(page, "observed", "source unavailable")
            evidence["offlineSnapshot"] = True
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
    (EVIDENCE / "browser.json").write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    run()
