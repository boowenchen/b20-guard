"""Exercise the shipping desk, exact-quote receipts, replay and usage ledger."""
import argparse
import csv
import hashlib
import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from browser_run import DIST, EVIDENCE, ROOT, SCRATCH, launch, serve
from playwright.sync_api import expect, sync_playwright


def verify_saved(page, output):
    with page.expect_download() as info:
        page.locator("#receipt-download").click()
    info.value.save_as(output)
    document = json.loads(output.read_text(encoding="utf-8"))
    key = DIST / "data/public-key.json"
    cli = ROOT.parent / "verify-receipt.mjs"
    result = subprocess.run(["node", str(cli), str(output), "--key", str(key)], cwd=ROOT.parent,
                            capture_output=True, check=True, text=True, encoding="utf-8")
    assert document["verdict"] == "BLOCK" and document["reasonCode"] == "MULTIPLIER_CHANGED"
    return {"requestHash": document["requestHash"], "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
            "offlineVerifierExit": result.returncode}


def snap(page, path):
    page.screenshot(path=path, animations="disabled")


def measure(page, url, kind, suffix, live, matrix):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
    page.goto(url, wait_until="domcontentloaded")
    expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true",timeout=45000)
    expect(page.locator("#quote-rows tr")).to_have_count(8)
    expect(page.locator("#stamp-time")).to_have_attribute("datetime",matrix["blockTime"])
    expect(page.locator("#stamp-time")).to_contain_text("Block time")
    expect(page.locator("#error")).to_be_hidden()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.locator("#revised").bounding_box()["y"] + page.locator("#revised").bounding_box()["height"] < page.viewport_size["height"]
    expect(page.locator("#proposed-cost")).to_have_text("1,791.59 USDC")
    expect(page.locator("#proposed")).to_have_attribute("aria-pressed","true")
    expect(page.locator("#receipt-order")).to_have_text("5 TSLAc")
    expect(page.locator("#receipt-cost")).to_have_text("1791.587226 USDC")
    expect(page.locator("#receipt-limit")).to_have_text("500 USDC")
    expect(page.locator("#receipt-reason")).to_have_text("NOTIONAL_LIMIT")
    initial_hash = page.locator("#receipt-hash").get_attribute("title")
    snap(page, EVIDENCE / (kind + suffix + ".png"))
    page.locator("#revised").click()
    expect(page.locator("#revised")).to_have_attribute("aria-pressed","true")
    expect(page.locator("#receipt-order")).to_have_text("0.1 TSLAc")
    expect(page.locator("#receipt-cost")).to_have_text("35.824975 USDC")
    expect(page.locator("#receipt-verdict")).to_have_text("ALLOW")
    expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
    revised_hash = page.locator("#receipt-hash").get_attribute("title")
    page.locator('a[href="#dividend"]').click()
    page.locator("#run-replay").click()
    expect(page.locator('[data-case="afterOld"]')).to_have_attribute("aria-pressed","true")
    expect(page.locator("#receipt-reason")).to_have_text("MULTIPLIER_CHANGED")
    expect(page.locator("#case-list .case")).to_have_count(4)
    cases = {}
    for key in ("before", "afterOld", "afterAcknowledged", "current"):
        page.locator(f'[data-case="{key}"]').click()
        expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
        cases[key] = [page.locator("#receipt-verdict").inner_text(), page.locator("#receipt-reason").inner_text()]
    assert [cases[k][0] for k in ("before", "afterOld", "afterAcknowledged")] == ["ALLOW", "BLOCK", "ALLOW"]
    page.locator('[data-case="afterOld"]').click()
    proof = verify_saved(page, SCRATCH / (kind + suffix + "-receipt.json"))
    kit = page.request.get(page.locator("#verify-kit").evaluate("a => a.href"))
    assert kit.ok and hashlib.sha256(kit.body()).digest() == hashlib.sha256((DIST / "data/replay-kit.zip").read_bytes()).digest()
    page.locator("#replay-results").scroll_into_view_if_needed()
    snap(page, EVIDENCE / (kind + suffix + "-replay.png"))
    checked = []
    for row in matrix["rows"]:
        button = page.get_by_role("button", name=f'Inspect {row["quantity"]} {row["symbol"]} quote')
        button.click()
        expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
        expect(page.locator("#receipt-order")).to_have_text(row["quantity"] + " " + row["symbol"])
        expect(page.locator("#receipt-hash")).to_have_attribute("title", row["receipt"]["requestHash"])
        checked.append(row["receipt"]["requestHash"])
    page.locator("#asset").select_option("TSLAc")
    page.locator("#quantity").fill("5")
    page.locator("#check-order").click()
    expect(page.locator("#receipt-order")).to_have_text("5 TSLAc")
    page.locator("#route-detail summary").click()
    expect(page.locator("#route-fields")).to_contain_text("Exact USDC in")
    page.locator("#quotes").scroll_into_view_if_needed()
    snap(page, EVIDENCE / (kind + suffix + "-quotes.png"))
    page.locator("#copy-request").click()
    if page.context.browser.browser_type.name == "chromium":
        mcp = json.loads(page.evaluate("navigator.clipboard.readText()"))
        assert mcp["params"]["name"] == "b20_preflight"
        args = mcp["params"]["arguments"]
        assert args["quantity"] == "5" and args["symbol"] == "TSLAc" and args["blockNumber"] == matrix["blockNumber"]
        assert set(args) <= {"quantity","symbol","policy","blockNumber"}
    new_receipt = None
    if live and kind == "desktop":
        page.locator("#block-mode").select_option("latest")
        page.locator("#quantity").fill("0.015")
        page.locator("#check-order").click()
        expect(page.locator("#receipt-order")).to_have_text("0.015 TSLAc", timeout=150000)
        expect(page.locator("#receipt-signature")).to_have_attribute("data-valid","true")
        new_receipt = page.locator("#receipt-json").get_attribute("href")
        response = page.request.get(new_receipt)
        assert response.ok and response.json()["chainId"] == 8453
    page.get_by_role("navigation", name="Main").get_by_role("link", name="Analytics").click()
    expect(page.locator("#source")).to_have_text("Worker decision ledger" if live else "Packaged demo & replay ledger")
    expect(page.locator("#window-range")).to_contain_text("UTC")
    expect(page.locator("#error")).to_be_hidden()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    snap(page, EVIDENCE / (kind + suffix + "-analytics.png"))
    page.locator("#last72h").click()
    expect(page.locator("#last72h")).to_have_attribute("aria-pressed","true")
    page.locator("#method summary").click()
    expect(page.locator("#formulas")).to_contain_text("Eligible decisions / distinct external clients")
    downloads = {}
    for kind_of_file in ("json","csv"):
        dest = SCRATCH / (kind + suffix + "-ledger." + kind_of_file)
        with page.expect_download() as download:
            page.locator("#export-" + kind_of_file).click()
        download.value.save_as(dest)
        downloads[kind_of_file] = dest
    export = json.loads(downloads["json"].read_text(encoding="utf-8"))
    with downloads["csv"].open(encoding="utf-8", newline="") as csvfile:
        csvrows = list(csv.DictReader(csvfile))
    assert len(csvrows) == len(export["rows"])
    window = export["windows"]["last72h"]
    eligible = [r for r in export["rows"] if window["start"] <= r["at"] < window["end"] and r["eligible"] and r["source"] == "external"]
    assert len(eligible) == window["decisions"] == int(page.locator("#decisions").inner_text())
    assert not errors, errors
    return {"viewport":page.viewport_size,"signedMatrixReceipts":checked,"replay":cases,"downloadedReceipt":proof,
            "agentProposal":{"blockedHash":initial_hash,"revisedAllowHash":revised_hash,"blockNumber":matrix["blockNumber"]},
            "newLiveReceiptPath":urlsplit(new_receipt).path if new_receipt else None, "ledgerExportRows":len(csvrows),
            "externalDecisions":len(eligible),"consoleErrors":errors,"horizontalOverflow":False}


def run(base=None):
    EVIDENCE.mkdir(exist_ok=True)
    evidence = {"observedAt":datetime.now(timezone.utc).isoformat(),"states":{}}
    matrix = json.loads((DIST / "data/benchmark.json").read_text(encoding="utf-8"))
    suffix = "-worker" if base else ""
    with serve(base) as url, sync_playwright() as pw:
        browser = launch(pw)
        try:
            evidence["browser"] = browser.version
            evidence["runtime"] = "local Cloudflare Worker" if base else "packaged static assets"
            for kind, width, height in [("desktop",1440,960), ("mobile",390,844)]:
                context = browser.new_context(viewport={"width":width,"height":height}, device_scale_factor=1,
                    reduced_motion="reduce", permissions=["clipboard-read","clipboard-write"], accept_downloads=True,
                    is_mobile=kind=="mobile", has_touch=kind=="mobile")
                try:
                    evidence["states"][kind] = measure(context.new_page(),url,kind,suffix,bool(base),matrix)
                finally:
                    context.close()
        finally:
            browser.close()
    evidence["exitCode"] = 0
    target = EVIDENCE / ("browser" + suffix + ".json")
    target.write_text(json.dumps(evidence,indent=2)+"\n",encoding="utf-8")
    print(f"{evidence['runtime']} · 2 viewports, 8 pinned quotes each, 4 signed replay cases, JSON/CSV, 0 console errors")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", help="Loopback wrangler dev URL")
    run(parser.parse_args().url)
