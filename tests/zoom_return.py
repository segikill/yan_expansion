from pathlib import Path
from playwright.sync_api import sync_playwright
import json
base=Path(__file__).resolve().parent
with sync_playwright() as pw:
 b=pw.chromium.launch(channel='chromium',headless=True)
 p=b.new_page(viewport={'width':1200,'height':900})
 p.route('**/*',lambda r:r.fulfill(content_type='text/html',body='<div class="map-container" style="position:fixed;inset:0"></div><button></button>'))
 p.goto('https://yandex.ru/maps/?text=hotels&ll=30,0&z=14')
 p.add_script_tag(path=str(base/'../coverage.js'))
 info=p.evaluate("""async()=>{
  const map=document.querySelector('div'),factor=256*2**14,x=210/360;
  const session={objects:{},snapshots:[{snapshot_id:'s',source:'yandex',coverage:{scope:'["hotels",null,null,null,null]',bounds:[x-100/factor,.5-100/factor,x+100/factor,.5+100/factor]}}]};
  createMapsCoverage(document.querySelector('button'),true,()=>{},()=>session);
  const c=document.querySelector('canvas').getContext('2d');
  const edge=()=>{const line=c.getImageData(600,485,500,1).data;for(let i=0;i<500;i++)if(line[4*i+3]>100)return i};
  const wheel=deltaY=>map.dispatchEvent(new WheelEvent('wheel',{clientX:600,clientY:450,deltaY,bubbles:true}));
  const frame=()=>new Promise(requestAnimationFrame);
  let base=edge(),results=[];
  for(let i=0;i<3;i++){
    wheel(-600);for(let j=0;j<15;j++)await frame();
    const before=edge(),t=performance.now(); wheel(600);let points=[];
    for(let j=0;j<35;j++){await frame();points.push([Math.round(performance.now()-t),edge()])}
    results.push({base,before,points});
  }
  return results
 }""")
 for r in info:
  assert r['before']>r['base']*1.8 and r['points'][5][1]<r['before'] and r['points'][15][1]==r['base'],r
 for r in info:print(r['base'],r['before'],r['points'][5],r['points'][15],next(pt for pt in r['points'] if pt[1]==r['base']))
 b.close()
