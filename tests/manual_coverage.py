"""Verify the actual overlay buttons in a disposable Chromium profile."""
from pathlib import Path
import tempfile
from playwright.sync_api import sync_playwright

ext = Path(__file__).resolve().parents[1]
url = "https://yandex.ru/maps/?text=hotels&ll=30,0&z=14"
with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
    b = pw.chromium.launch_persistent_context(d, channel="chromium", headless=True,
        args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
    sw = b.service_workers[0] if b.service_workers else b.wait_for_event("serviceworker")
    t = b.new_page()
    t.set_default_timeout(6000)
    t.route("https://yandex.ru/**", lambda r: r.fulfill(content_type="text/html; charset=utf-8", body="""
      <div class="map-container" style="position:fixed;inset:0 0 0 420px"></div>
      <div class="search-list-view"><div class="business-snippet">
      <a href="/maps/org/hotel/999999/">Test</a></div></div>"""))
    t.goto(url)
    layer = t.locator("#maps-export-coverage")
    layer.wait_for()
    def snapshots():
        return sw.evaluate("async()=> (await MapsSessionLog.read()).snapshots")
    def fix(selector="#fix"):
        t.locator(selector).click()
        t.locator(selector+":enabled").wait_for()
        print(t.locator("#status").text_content())
    assert not snapshots()
    fix()
    first = snapshots()[0]["coverage"]["bounds"]
    assert abs((first[0]+first[2])/2 - 210/360) < 1e-10
    t.locator("#coverage").click()
    t.evaluate("""()=>{document.querySelector('.search-list-view').setAttribute('aria-busy','true');
      history.replaceState(null,'','?text=hotels&ll=31,0&z=15')}""")
    t.locator("#collapse").click()
    fix("#miniFix")
    second = snapshots()[1]["coverage"]["bounds"]
    assert abs((second[0]+second[2])/2 - 211/360) < 1e-10
    assert abs((first[2]-first[0])/2-(second[2]-second[0])) < 1e-10
    t.locator("#expand").click()
    t.locator("#coverage").click()
    t.goto(url)
    layer.wait_for()
    t.wait_for_function("""()=>{const c=document.querySelector('#maps-export-coverage');
      return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(x=>x)}""")
    fix()
    assert [s["coverage"]["bounds"] for s in snapshots()] == [first,second,first]
    t.locator(".search-list-view").evaluate("e=>e.remove()")
    fix()
    assert len(snapshots()) == 3
    b.close()
    print("PASS no footer, busy list, changed view, hidden layer, mini button, reload, duplicates and empty results")
