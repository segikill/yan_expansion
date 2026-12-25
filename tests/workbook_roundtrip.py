"""Isolated test of the packaged extension. All hotel pages are local fixtures."""
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlparse, parse_qs
from zipfile import ZipFile
import json, sys
from openpyxl import Workbook, load_workbook
from playwright.sync_api import sync_playwright

from upgrade_worker import ensure_worker
root = Path(__file__).resolve().parents[1]
version = json.loads((root / "manifest.json").read_text("utf8"))["version"]
upgrade = "--upgrade" in sys.argv
initial = "1.15.4" if upgrade else version
with TemporaryDirectory(ignore_cleanup_errors=True) as d, sync_playwright() as pw:
    folder = Path(d)
    ext = folder / "extension"
    with ZipFile(root / "release" / f"maps-export-overlay-{initial}.zip") as z:
        z.extractall(ext)
    book = Workbook()
    book.active["A1"] = "untouched"
    sheet = book.create_sheet("Отели")
    sheet.append(["ID", "Ссылка", "Название", "Цена за ночь, ₽", "Формула"])
    url = "https://travel.yandex.ru/hotels/gagra/sample/?checkinDate=2026-12-01&checkoutDate=2026-12-03&adults="
    for i, n in enumerate([2, 2, 3], 1):
        sheet.append([i, url + str(n), "Исходное" if i == 1 else None, 5258 if i == 1 else None, "=1+2"])
    sheet.append([4, None, "Без ссылки"])
    file = folder / "hotels.xlsx"
    book.save(file)
    def launch(expected):
        ctx = pw.chromium.launch_persistent_context(str(folder / "profile"), channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        worker = ensure_worker(ctx,worker,expected)
        return ctx, worker
    ctx, worker = launch(initial)
    hits = []
    def fixture(route):
        params = parse_qs(urlparse(route.request.url).query)
        adults = params["adults"][0]
        hits.append(adults)
        route.fulfill(content_type="text/html; charset=utf-8",
            body=f"<main><h1>Отель {adults}</h1><h2>Удобства</h2><ul><li>Wi-Fi</li><li>Парковка</li></ul></main>")
    ctx.route("https://travel.yandex.ru/**", fixture)
    p = ctx.new_page()
    p.set_default_timeout(12000)
    p.goto(worker.url.replace("background.js", "enrichment.html"))
    p.locator("#detailSource").select_option("xlsx")
    p.locator("#xlsxFile").set_input_files(file)
    p.locator("#xlsxSheet").select_option("Отели")
    p.locator("#xlsxColumn").select_option("1")
    p.locator("#workers").fill("2")
    p.locator("#btnStart").click()
    for _ in range(80):
        state = p.evaluate("() => chrome.runtime.sendMessage({type:'ENRICHMENT_GET_SUMMARY'})")
        if state["job"]["status"] == "completed":
            break
        p.wait_for_timeout(200)
    else:
        raise AssertionError((state, hits, p.locator("#statusText").inner_text()))
    p.bring_to_front()
    assert sorted(hits) == ["2","3"], hits
    if upgrade:
        ctx.close()
        # Cold worker cache in this temporary profile only. Retain extension storage.
        (folder/"profile"/"Default"/"Service Worker").rename(folder/"old-worker")
        with ZipFile(root / "release" / f"maps-export-overlay-{version}.zip") as z:
            z.extractall(ext)
        ctx, worker = launch(version)
        p = ctx.new_page()
        p.goto(worker.url.replace("background.js", "enrichment.html"))
        # Saving a completed queue must migrate it without changing its status.
        state = p.evaluate("() => chrome.runtime.sendMessage({type:'ENRICHMENT_PAUSE'})")
        assert state['ok'] and state['state']['job']['status'] == 'completed'
        assert p.evaluate("async()=> (await chrome.storage.local.get('maps_export_enrichment_job_v1')).maps_export_enrichment_job_v1.schema_version") == 2
        ctx.close()
        ctx, worker = launch(version)
        p = ctx.new_page()
        p.goto(worker.url.replace("background.js", "enrichment.html"))
        p.locator("#detailSource").select_option("xlsx")
    else:
        p.reload()
    p.locator("#btnExport:enabled").wait_for()
    with p.expect_download() as downloaded:
        p.locator("#btnExport").click()
    dest = folder / "out.xlsx"
    downloaded.value.save_as(dest)
    out = load_workbook(dest)
    assert out.sheetnames == book.sheetnames and out.active["A1"].value == "untouched"
    table = list(out["Отели"].values)
    header = table[0]
    rows = [dict(zip(header,r)) for r in table[1:]]
    assert len(header) == len(set(header)) and len(rows) == 4
    assert [r["Название"] for r in rows] == ["Исходное","Отель 2","Отель 3","Без ссылки"]
    assert rows[0]["Цена за ночь, ₽"] == 5258
    assert [str(r["Взрослых для цены"]) for r in rows[:3]] == ["2","2","3"]
    assert all(r["Формула"] == "=1+2" and "Wi-Fi" in r["Все особенности"] for r in rows[:3])
    print("PASS XLSX round trip, 2 sheets, 4 rows, 2 offers, 1 duplicate, formula and original price preserved")
    ctx.close()
