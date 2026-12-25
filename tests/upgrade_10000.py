"""Two ZIPs, real Chromium storage, local map pages only. No user browser profiles."""
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from statistics import median
from zipfile import ZipFile
from playwright.sync_api import sync_playwright

from upgrade_worker import ensure_worker
root = Path(__file__).resolve().parents[1]
html = ('<h1>Test Hotel</h1><div class="business-features-view _view_tab">'
        '<div class="business-features-view__valued">'
        '<span class="business-features-view__valued-title">Wi-Fi:</span>'
        '<span class="business-features-view__valued-value">есть</span></div></div>' + 'Гостиница ' * 45)
seed = """async()=>{
 const objects={}, results={};
 for(let i=100000;i<110000;i++){
   const key='yandex:'+i;
   objects[key]={source:'yandex',object_key:key,org_id:String(i),url:'https://yandex.ru/maps/org/'+i+'/',title:'Hotel '+i};
   if(i>100000)results[key]={status:'success',title:'Hotel '+i,description:'x'.repeat(1024)};
 }
 await chrome.storage.local.set({maps_export_session_v2:{id:'s',objects,snapshots:[],observations:[]},
    maps_export_cursor_v1:{id:'s',seq:0},maps_export_enrichment_results_v1:results});
}"""

def launch(version, profile):
    with ZipFile(root/'release'/f'maps-export-overlay-{version}.zip') as z:
        z.extractall(ext)
    ctx = pw.chromium.launch_persistent_context(str(profile), channel="chromium", headless=True,
        args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
    ctx.set_default_timeout(30000)
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    sw = ensure_worker(ctx,sw,version)
    p = ctx.new_page()
    p.goto(sw.url.replace('background.js','worker-start.html'))
    return ctx,p

def command(name):
    result = page.evaluate("""async type=>{
      const r=await chrome.runtime.sendMessage({type:'ENRICHMENT_'+type,source:'yandex',
        options:{source:'yandex',workers:1,scope:'all',max_attempts:1}});
      if(!r.ok)throw Error(r.error);
      const j=r.job||r.state?.job;
      return j ? [j.status,j.totals.success,j.totals.queued,j.totals.total] : true;
    }""",name)
    return result

def snapshot():
    return page.evaluate("""async()=>{
      const {results}=await chrome.runtime.sendMessage({type:'ENRICHMENT_GET_RESULTS'});
      const {job}=await chrome.runtime.sendMessage({type:'ENRICHMENT_GET_STATE'});
      return {results, order:Object.keys(job.tasks), done:Object.keys(job.tasks).filter(k=>job.tasks[k].status==='success')};
    }""")

def sample(version,action):
    arrivals=[]
    def respond(route):
        if route.request.resource_type!='document':return route.abort()
        arrivals.append(monotonic())
        if len(arrivals)<=5:route.fulfill(content_type='text/html; charset=utf-8',body=html)
        else:route.fulfill(status=204,body='')
    context.route("https://**/*", respond)
    start=monotonic()
    command(action)
    while len(arrivals)<6 and monotonic()-start<100:page.wait_for_timeout(50)
    assert len(arrivals)==6,(len(arrivals),command("GET_STATE"))
    times=[round(b-a,3) for a,b in zip(arrivals,arrivals[1:])]
    print(version,action,'first page',round(arrivals[0]-start,3),'intervals',times,'median',median(times))
    command('STOP')
    state=command("GET_STATE")
    print(state)
    done=10 if action=='RESUME' else 5
    assert state==['stopped',done,10000-done,10000]

with TemporaryDirectory(ignore_cleanup_errors=True) as d, sync_playwright() as pw:
    ext=Path(d)/'extension'
    for version in ('1.15.4','1.16.0'):
        profile=Path(d)/version
        context,page=launch(version,profile)
        page.evaluate(seed)
        context.close()
        context,page=launch(version,profile)
        try:
            sample(version,'START')
            if version=='1.15.4':
                old=snapshot()
                assert len(old['results'])==10000 and len(old['done'])==5
        finally:context.close()
        if version=='1.15.4':
            (profile/'Default'/'Service Worker').rename(Path(d)/'old-worker')
            context,page=launch('1.16.0',profile)
            try:
                assert command('GET_STATE')==['stopped',5,9995,10000]
                assert snapshot()==old
                sample('1.16.0','RESUME')
            finally:context.close()
            context,page=launch('1.16.0',profile)
            assert command('GET_STATE')==['stopped',10,9990,10000]
            new=snapshot()
            assert new["order"]==old["order"] and len(new["done"])==10
            changed=set(new["done"])-set(old["done"])
            assert len(changed)==5 and new["results"].keys()==old["results"].keys()
            for key, row in old["results"].items():
                assert new["results"][key]["status"]=="success", key
                if key not in changed:
                    assert new["results"][key]==row, key
            print("PASS 10000 old results, order, 5 resumed, 9995 unchanged after restart")
            context.close()
