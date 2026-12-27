"""Verify vector path reuse and invalidation offline in a fresh Chromium process."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import base64, gzip, struct

def layer(offset):
    points = []
    for x in (offset, offset + 1100):
        points.append(5)
        for dx,dy in ((-40,-60),(40,-60),(40,60),(-40,60),(-40,-60)):
            points.extend((.5+(x+dx)/8192,.5+dy/8192))
    raw = struct.pack("<"+"d"*len(points), *points)
    return dict(name="Test", rings=2, features=2, crs="EPSG:4326",
                encoded=base64.b64encode(gzip.compress(raw)).decode())

with sync_playwright() as pw:
    browser=pw.chromium.launch(channel="chromium",headless=True)
    for dpr in (1,2):
        p=browser.new_page(device_scale_factor=dpr)
        p.set_content("<section>"+"".join(f'<button id="geo{k}"></button>' for k in
            ("Load","Delete","Fit","Toggle","Info","Name","Meta"))+"</section>")
        p.evaluate("""data=>{
          window.paths=0;const Native=Path2D;
          window.Path2D=class extends Native {constructor(){super();paths++}};
          window.chrome ||= {};
          chrome.storage={local:{get:async()=>({maps_boundary_v1:data})},
            onChanged:{addListener:cb=>window.notify=cb}};
        }""",layer(0))
        p.add_script_tag(path=str(Path(__file__).resolve().parents[1]/"geo/boundary.js"))
        p.evaluate("""()=>{
          const schedule=createMapsBoundary(document.querySelector('section'),console.error,()=>{});
          const c=document.querySelector('canvas'),ctx=c.getContext('2d');
          window.render=(x,k,moving=true)=>schedule({r:{width:800,height:500,left:0,top:0},
            x:.5+x/8192,y:.5,scale:8192*k},moving);
          window.edge=()=>{
            const d=devicePixelRatio, pixels=ctx.getImageData(0,0,c.width,c.height).data;
            let left=Infinity;
            for(let i=3;i<pixels.length;i+=4) if(pixels[i]>120)left=Math.min(left,((i>>2)%c.width)/d);
            return [paths,left,ctx.lineWidth*ctx.getTransform().a/d];
          };
          render(0,1,false);
        }""")
        p.locator("canvas").wait_for()
        def check(expr,n,x):
            paths,left,width=p.evaluate("()=>{"+expr+";return edge()}")
            assert paths==n and abs(left-x)<=1 and abs(width-2.3)<.001,(paths,left,width)
        check("",1,358)
        check("render(30,1)",1,328)
        check("render(30,1.2)",1,314)
        check("render(1100,1)",2,358)
        check("render(1100,1,false)",3,358)
        p.evaluate("d=>notify({maps_boundary_v1:{newValue:d}},'local')",layer(90))
        p.wait_for_function("paths===4")
        check("",4,448)
        check("document.querySelector('canvas').dispatchEvent(new Event('contextrestored'))",5,448)
        p.evaluate("notify({maps_boundary_v1:{}},'local')")
        assert p.locator('canvas').is_hidden()
        p.close()
    browser.close()
    print("PASS pan, zoom, culling, settled redraw, replacement, context restore, deletion, DPR 1/2")
