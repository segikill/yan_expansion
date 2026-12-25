"""Run both map collectors and their regular enrichment against offline pages."""
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import json
import os
import sys
import time
from openpyxl import load_workbook
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
version = os.getenv("MAPS_ZIP_VERSION") or json.loads((root / "manifest.json").read_text("utf8"))["version"]


def download(page, selector, name):
    with page.expect_download() as event:
        page.locator(selector).click()
    dest = folder / (name + ".xlsx")
    event.value.save_as(dest)
    book = load_workbook(dest, data_only=True)
    table = list(book.active.values)
    book.close()
    return [dict(zip(table[0], row)) for row in table[1:]]


def check(source, ctx):
    gis = source == "2gis"
    ids = ["70000001052264802", "70000001052264803"] if gis else [str(1234567890+i) for i in range(24)]
    url = "https://2gis.ru/blagoveshensk/search/hotels" if gis else "https://yandex.ru/maps/?text=hotels&ll=127,50&z=14"
    prefix = "/blagoveshensk/firm/" if gis else "/maps/org/hotel/"
    names = {key: "Отель "+key for key in ids}
    cards = "".join(f'<div class="business-snippet"><a href="{prefix}{key}/">{name}</a><div>Гостиница</div></div>'
                    for key, name in names.items())
    hits = []

    def fixture(route):
        if route.request.resource_type != "document":
            return route.abort()
        key = next((k for k in ids if k in route.request.url), None)
        if not key:
            html = ('<div class="map-container" style="position:fixed;inset:0 0 0 420px"></div>'
                    f'<div class="search-list-view">{cards}</div>')
        else:
            hits.append(key)
            geo = dict(lat=50.25 + ids.index(key), lon=127.5)
            item = dict(id=key, type="branch", name=names[key], point=geo, address_name="ул. Лесная, 1",
                        rubrics=[dict(name="Гостиница")],
                        attribute_groups=[dict(name="Услуги", attributes=[dict(tag="wifi", name="Wi-Fi")])])
            ld = dict(stack=[dict(results=dict(items=[dict(type="business", id=key, coordinates=[geo["lon"], geo["lat"]])]))])
            html = (f'<h1 class="orgpage-header-view__header">{names[key]}</h1><p>Гостиница</p>'
                    f'<script>window.initialState={json.dumps(item)}</script>'
                    f'<script type="application/json">{json.dumps(ld)}</script>'
                    '<div class="business-features-view _view_tab"><div class="business-features-view__valued">'
                    '<span class="business-features-view__valued-title">Wi-Fi:</span>'
                    '<span class="business-features-view__valued-value">есть</span></div></div>'
                    + 'Описание гостиницы. ' * 25)
        route.fulfill(content_type="text/html; charset=utf-8", body=html)

    ctx.route("https://**/*", fixture)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    page = ctx.new_page()
    page.goto(url)
    for count in (1, 2):
        page.locator("#fix").click()
        expect(page.locator("#snapshots")).to_have_text(str(count))
    rows = download(page, "#xlsx", "primary")
    assert len(rows) == len(ids) and {r["org_id"] for r in rows} == set(ids), rows
    assert all(r["title"] == names[r["org_id"]] for r in rows), rows
    p = ctx.new_page()
    page.bring_to_front()
    p.goto(worker.url.replace("background.js", "popup.html"))
    assert rows == download(p, "#btnExport", "popup")
    print("PASS", source, "duplicate fixation, exact IDs, popup and overlay")
    p.goto(worker.url.replace("background.js", "enrichment.html"))
    p.bring_to_front()
    p.locator("#detailSource").select_option(source)
    if not gis:
        p.locator("#workers").fill("12")
        worker.evaluate("""()=>{
          self.counts={};
          for(const [api,key,name] of [[chrome.tabs,'get','tabs'],[chrome.storage.local,'set','writes'],[chrome.storage.local,'get','reads']]){
            const fn=api[key].bind(api);
            counts[name]=0;
            api[key]=(...args)=>{counts[name]++;return fn(...args)};
          }
        }""")

    def collect(previous=None):
        start=time.monotonic()
        peak=0
        groups=[]
        hits.clear()
        p.locator("#btnStart").click()
        for _ in range(240):
            state = p.evaluate("()=>chrome.runtime.sendMessage({type:'ENRICHMENT_GET_STATE'})")
            job = state.get("job") or {}
            workers=[w['tab_id'] for w in job.get('workers',[]) if w.get('tab_id')]
            if len(workers)>peak:
                peak=len(workers)
                groups=worker.evaluate("""async ids=>{
                  const wins=await chrome.windows.getAll({populate:true});
                  return wins.map(w=>w.tabs.filter(t=>ids.includes(t.id)).length).filter(Boolean).sort()
                }""",workers)
            if job.get("status") == "completed" and job.get("run_id") != previous:
                assert state["saved_counts"][source] == len(ids)
                print(version, round(time.monotonic()-start,2),peak,groups,worker.evaluate("self.counts"))
                assert sorted(hits)==ids and job["totals"]["error"]==0
                if not gis:
                    assert groups==[4,4,4]
                return job["run_id"]
            p.wait_for_timeout(200)
        raise AssertionError((hits, str(state)[:700]))
    run = collect()
    p.reload()
    p.locator("#detailSource").select_option(source)
    details = download(p, "#btnExport:enabled", "details")
    assert sorted(hits) == ids and len(details) == len(ids), (hits, details)
    assert {r["ID объекта"] for r in details} == set(ids)
    for row in details:
        key = row["ID объекта"]
        assert row["Статус досбора"] == "готово", row
        assert "Wi-Fi" in (row["Все особенности"] or ""), row
        assert (row["Широта"], row["Долгота"]) == (50.25 + ids.index(key), 127.5), row
    print("PASS", source, "regular queue, coordinates, features and detailed XLSX")


    cursor = "async()=> (await MapsSessionLog.read()).seq"
    before = worker.evaluate(cursor)
    p.locator("#scope").select_option("all")
    if not gis: p.locator("#workers").fill("12")
    collect(run)
    assert worker.evaluate(cursor) == before
    print("PASS", source, "unchanged coordinates create no new journal entries")
    if not gis:
        p.on("dialog", lambda dialog: dialog.accept())
        p.locator("#btnStart").click()
        def job_state():
            return p.evaluate("async()=> (await chrome.runtime.sendMessage({type:'ENRICHMENT_GET_STATE'})).job")
        for _ in range(100):
            job = job_state()
            if job["status"] == "running" and job["totals"]["active"] == 12:
                break
            p.wait_for_timeout(50)
        else:
            raise AssertionError(job["totals"])
        tabs = [w["tab_id"] for w in job["workers"]]
        start = time.monotonic()
        p.locator("#btnStop").click()
        def check_closed():
            for _ in range(60):
                remaining = worker.evaluate("async ids=>(await chrome.tabs.query({})).some(t=>ids.includes(t.id))", tabs)
                if (not remaining and len(ctx.pages) == 4 and
                        sum(t.url.endswith("/enrichment-summary.html") for t in ctx.pages) == 1):
                    return
                p.wait_for_timeout(100)
            print(job_state()["status"],tabs,worker.evaluate("async()=> (await chrome.tabs.query({})).map(t=>[t.id,t.windowId,t.url])"),[t.url for t in ctx.pages])
            raise AssertionError("Workers still open or summary missing")
        check_closed()
        stopped = job_state()
        assert stopped["status"] == "stopped"
        assert stopped["totals"]["queued"] + stopped["totals"]["success"] == len(ids)
        print("PASS stopped 12 workers, one summary",round(time.monotonic()-start,2),"s")
        p.locator("#btnResume").click()
        for _ in range(240):
            job = job_state()
            if job["status"] == "completed":
                break
            p.wait_for_timeout(100)
        assert job["totals"]["success"] == len(ids), job["totals"]
        tabs = [w["tab_id"] for w in job["workers"]]
        check_closed()
        print("PASS resumed queue and cleaned up")
        if os.getenv("MAPS_TEST_CLOSE_GROUP"):
            p.locator("#maxAttempts").select_option("2")
            p.locator("#btnStart").click()
            def wait_for_groups(excluded):
                for _ in range(120):
                    current = job_state()
                    live = [w["tab_id"] for w in current["workers"] if w["tab_id"]]
                    if current["status"] == "running" and len(live) == 12 and not excluded.intersection(live):
                        groups = worker.evaluate("""async ids=>(await chrome.windows.getAll({populate:true}))
                            .map(w=>({id:w.id,tabs:w.tabs.filter(t=>ids.includes(t.id)).map(t=>t.id)}))
                            .filter(w=>w.tabs.length)""",live)
                        if [len(g["tabs"]) for g in groups] == [4,4,4]:
                            return groups
                    p.wait_for_timeout(50)
                raise AssertionError(current["totals"])
            groups = wait_for_groups(set())
            worker.evaluate("g=>chrome.windows.remove(g.id)",groups[0])
            lost = set(groups[0]["tabs"])
            groups = wait_for_groups(lost)
            one = groups[1]["tabs"][0]
            worker.evaluate("id=>chrome.tabs.remove(id)",one)
            wait_for_groups(lost | {one})
            for _ in range(240):
                job = job_state()
                if job["status"] == "completed":
                    break
                p.wait_for_timeout(100)
            assert job["totals"]["success"] == len(ids), job["totals"]
            tabs = [w["tab_id"] for w in job["workers"]]
            check_closed()
            print("PASS restored 3x4 after closing a group and a tab, all cards saved")
    page.bring_to_front()
    page.reload()
    page.locator("#fix").click()
    expect(page.locator("#snapshots")).to_have_text("3")
    again = download(page, "#xlsx", "after_repeat")
    assert len(again) == len(ids)
    assert {r["org_id"]: (r["lat"], r["lon"]) for r in again} == {
        key: (50.25 + i, 127.5) for i, key in enumerate(ids)
    }, again
    print("PASS", source, "third fixation without coordinates preserves both points")


with TemporaryDirectory(ignore_cleanup_errors=True) as d, sync_playwright() as pw:
    folder = Path(d)
    ext = folder / "extension"
    with ZipFile(root / "release" / f"maps-export-overlay-{version}.zip") as z:
        z.extractall(ext)
    for service in sys.argv[1:] or ("yandex", "2gis"):
        browser = pw.chromium.launch_persistent_context(str(folder / service), channel="chromium", headless=False,
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        browser.set_default_timeout(20000)
        try:
            check(service, browser)
        finally:
            browser.close()
