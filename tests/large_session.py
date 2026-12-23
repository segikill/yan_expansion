"""Run with Playwright Chromium + openpyxl, isolated temporary profile."""
from pathlib import Path
import tempfile
from playwright.sync_api import sync_playwright
from openpyxl import load_workbook

ext = Path(__file__).resolve().parents[1]
url = "https://yandex.ru/maps/?text=hotels&ll=30,0&z=14"
with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as d:
    def launch():
        browser = pw.chromium.launch_persistent_context(d, channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        worker = browser.service_workers[0] if browser.service_workers else browser.wait_for_event("serviceworker")
        page = browser.new_page()
        page.route("https://yandex.ru/**", lambda route: route.fulfill(content_type="text/html",
            body='<div class="map-container" style="position:fixed;inset:0 0 0 400px"></div>'))
        page.goto(url)
        page.locator("#maps-export-coverage").wait_for()
        popup = browser.new_page()
        popup.goto(worker.url.replace("background.js", "popup.html"))
        return browser, page, popup

    browser, page, popup = launch()
    popup.set_default_timeout(120000)
    info = popup.evaluate("""async () => {
      const session=await MapsSessionLog.read();
      const id=session.id, scale=256*2**14, x=210/360;
      for(let i=0;i<600;i++){
        const a=x+(i%25-12)*24/scale, b=.5+(Math.floor(i/25)-12)*20/scale;
        const snapshot={snapshot_id:"s"+i,snapshot_index:i+1,source:"yandex",created_at:new Date().toISOString(),
          coverage:{scope:'["hotels",null,null,null,null]',bounds:[a-100/scale,b-90/scale,a+100/scale,b+90/scale]}};
        const rows=Array.from({length:20},(_,j)=>{
          const org_id=String(100000+i*19+j);
          return {org_id,object_key:"yandex:"+org_id,title:"Test "+org_id,source:"yandex",
                  lat:(j-10)*.001,lon:30+(i%24-12)*.001,url:"https://yandex.ru/maps/org/test/"+org_id+"/"};
        });
        const r=await chrome.runtime.sendMessage({type:"SESSION_APPEND",id,seq:i,snapshot,rows});
        if(!r.ok) throw Error(JSON.stringify(r));
      }
      const stale=await chrome.runtime.sendMessage({type:"SESSION_APPEND",id,seq:50,rows:[]});
      const restored=await MapsSessionLog.read();
      return [restored.snapshots.length, Object.keys(restored.objects).length, restored.observations.length,
        restored.objects['yandex:100019'].seen_count, stale.conflict];
    }""")
    print("snapshots, unique, observations, repeats, conflict", info)
    assert info == [600, 11401, 12000, 2, True]
    browser.close()
    browser, page, popup = launch()
    page.bring_to_front()
    page.wait_for_timeout(700)
    assert page.locator("#snapshots").inner_text() == "600"
    assert page.locator("#total").inner_text() == "11401"
    assert page.evaluate("""()=>{const c=document.querySelector('#maps-export-coverage');
      return c.getContext("2d").getImageData(0,0,c.width,c.height).data.some(v=>v>0)}""")
    popup.bring_to_front()
    assert popup.evaluate("async()=> (await chrome.runtime.sendMessage({type:'ENRICHMENT_GET_STATE'})).base_count") == 11401
    with popup.expect_download(timeout=60000) as downloaded:
        popup.locator("#btnExport").click()
    dest = Path(d)/"result.xlsx"
    downloaded.value.save_as(dest)
    book=load_workbook(dest,read_only=True)
    assert sum(1 for _ in book["objects"].values)==11402
    book.close()
    page.bring_to_front()
    page.on("dialog",lambda dialog:dialog.accept())
    page.locator("#reset").click()
    page.wait_for_timeout(900)
    assert page.locator("#total").inner_text()=="0"
    assert popup.evaluate("async()=> (await MapsSessionLog.read()).snapshots.length")==0
    assert popup.evaluate("async()=> !(await chrome.storage.local.getKeys()).some(k=>k.startsWith('maps_export_batch_'))")
    browser.close()
    print("PASS restart, rendering, enrichment, popup XLSX and reset")

