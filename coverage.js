// Yandex Maps coverage: normalized ellipsoidal Mercator coordinates, independent of screen size.
(() => {
  if (globalThis.createMapsCoverage || !/(^|\.)(yandex\.ru|ya\.ru|yandex\.com)$/.test(location.hostname)) return;
  function project(lon,lat) {
    const s = Math.sin(lat * Math.PI / 180), e = 0.0818191908426;
    const x = (lon + 180) / 360;
    const y = .5 - (Math.atanh(s) - e * Math.atanh(e*s)) / (2*Math.PI);
    return {x,y};
  }

  // One projected point per organization. Cache only counts for visible
  // rectangles and adjust them when a new batch moves or adds a point.
  function spatialIndex(session, scope) {
    const ids=new Set(), zones=new Map(), points=new Map(), counts=new Map();
    function addZone(s) {
      const area=s?.coverage;
      if(s?.source!=="yandex" || !area || normalizeScope(area.scope)!==scope) return;
      const b=area.bounds;
      if(!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite)||b[0]>=b[2]||b[1]>=b[3])return;
      ids.add(s.snapshot_id);
      zones.set(b.join(","),b);
    }
    function inside(p,b) {
      if(!p||p.y<b[1]||p.y>b[3])return 0;
      const x=p.x+Math.round((b[0]+b[2])*.5-p.x);
      return +(x>=b[0]&&x<=b[2]);
    }
    for(const snap of session.snapshots)addZone(snap);
    let scale, stride;
    const grid=new Map();
    function cell(p) {
      return Math.floor(p.y*scale)*stride+Math.floor(p.x*scale);
    }
    function put(row) {
      if(row?.source!=="yandex"||!row.org_id)return;
      const id=String(row.org_id), old=points.get(id);
      if(!old && !row.snapshot_ids?.some?.(s=>ids.has(s)))return;
      const lat=Number(row.lat), lon=Number(row.lon);
      if(!(Math.abs(lat)<90 && Math.abs(lon)<=180) || (!lat&&!lon) ||
         (!lat && !String(row.lat??"").trim()) || (!lon && !String(row.lon??"").trim()))return;
      if(old?.lat===lat && old.lon===lon)return;
      const p=project(lon,lat);
      p.lat=lat;
      p.lon=lon;
      if(old) {
        const previous=cell(old), bucket=grid.get(previous);
        // Swap with the last point so a move never shifts the rest of the bucket.
        const last=bucket.pop();
        if(last!==old) {
          bucket[old.slot]=last;
          last.slot=old.slot;
        }
        if(!bucket.length)grid.delete(previous);
      }
      points.set(id,p);
      const slot=cell(p);
      let bucket=grid.get(slot);
      if(!bucket) {
        bucket=[];
        grid.set(slot,bucket);
      }
      p.slot=bucket.length;
      bucket.push(p);
      if(!counts.size)return;
      for(const [key,n] of counts) {
        const bounds=zones.get(key);
        const delta=inside(p,bounds)-inside(old,bounds);
        if(delta)counts.set(key,n+delta);
      }
    }
    function prepare() {
      if(scale)return;
      // The session may start empty. Pick the resolution on the first visible
      // label, after the search has some zones, not when the panel opens.
      const widths=Array.from(zones.values(),b=>b[2]-b[0]).sort((a,b)=>a-b);
      scale=Math.min(2**24,Math.ceil(6/widths[widths.length>>1]));
      stride=scale+1;
      if(ids.size)for(const key in session.objects)put(session.objects[key]);
    }
    function count(key,b) {
      if(counts.has(key))return counts.get(key);
      prepare();
      const west=Math.floor(b[0]*scale),east=Math.floor(b[2]*scale);
      const north=Math.floor(b[1]*scale),south=Math.floor(b[3]*scale);
      let n=0;
      // Use wrapped longitude for date-line crossings. Avoid iterating a vast
      // empty rectangle when the session spans several zoom levels.
      if(b[0]>0 && b[2]<1 && b[1]>=0 && b[3]<=1 && (east-west+1)*(south-north+1)<=4096) {
        for(let y=north;y<=south;y++)for(let x=west;x<=east;x++){
          const bucket=grid.get(y*stride+x);
          if(!bucket)continue;
          if(x>west && x<east && y>north && y<south) n+=bucket.length;
          else for(const p of bucket)
            if(p.x>=b[0] && p.x<=b[2] && p.y>=b[1] && p.y<=b[3])n++;
        }
      } else {
        for(const p of points.values())n+=inside(p,b);
      }
      counts.set(key,n);
      return n;
    }
    function update(batch) {
      if(batch.snapshot) {
        addZone(batch.snapshot);
        if(scale)for(const row of batch.rows)put(session.objects[row.object_key]);
      } else if(scale && batch.objectKey)put(session.objects[batch.objectKey]);
    }
    return {zones,count,update};
  }

  function label(labels, used, count, r, left, top, right, bottom) {
    const text = String(count);
    const w = Math.max(24,14+text.length*8), h = 20;
    const minX = Math.max(0,left), maxX = Math.min(r.width,right);
    const minY = Math.max(0,top), maxY = Math.min(r.height,bottom);
    // Keep the label on a real edge, even if the top edge has left the viewport.
    for (const y of [top,bottom]) {
      if (y < -0.01 || y > r.height+0.01) continue;
      for (const f of [.5,.25,.75,.1,.9])
        if(place(minX+(maxX-minX)*f,y))return;
    }
    for (const x of [left,right]) {
      if (x < -0.01 || x > r.width+0.01) continue;
      for (const f of [.5,.25,.75]) if(place(x,minY+(maxY-minY)*f))return;
    }
    function place(cx,cy) {
      const x = Math.round(Math.max(0,Math.min(cx-w/2,r.width-w)));
      const y = Math.round(Math.max(0,Math.min(cy-h/2,r.height-h)));
      const band = Math.floor(y/(h+3));
      let overlap = false;
      for (let b = band-1; b<=band+1; b++) {
        if (used.get(b)?.some(a => x<a.x+a.w+3 && x+w+3>a.x && Math.abs(y-a.y)<h+3)) {
          overlap = true;
          break;
        }
      }
      if (overlap) return false;
      if (!used.has(band)) used.set(band,[]);
      used.get(band).push({x,y,w});
      labels.push({x,y,w,h,text});
      return true;
    }
  }

  function normalizeScope(key) {
    if (!key) return key;
    try {
      const parts = JSON.parse(key);
      // Yandex converts ?text= into /search/.../ and rewrites URL escaping.
      parts[0] = decodeURIComponent(parts[0]).replace(/\/+$/, "").trim().toLowerCase();
      return JSON.stringify(parts);
    } catch { return key; }
  }

  function view() {
    const url = new URL(location.href);
    const p = url.searchParams;
    const ll = p.get("ll")?.split(",");
    const z = Number(p.get("z"));
    if (!ll || ll.length !== 2 || !ll.every(v => v.trim()) || !(z > 0 && z <= 24) ||
        ["azimuth","tilt","rotation","pitch"].some(k => Number(p.get(k)) !== 0)) return;
    const [lon,lat] = ll.map(Number);
    const r = document.querySelector(".map-container")?.getBoundingClientRect();
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) < 85.09 && r?.width > 0 && r.height > 0)) return;
    const {x,y} = project(lon,lat);
    const scale = 256 * 2 ** z;
    const scope = normalizeScope(JSON.stringify([url.pathname.split("/search/")[1] || p.get("text") || "",
      p.get("filter"),p.get("filters"),p.get("type"),p.get("mode")]));
    return {r,scale,x,y,lon,lat,z,scope};
  }

  globalThis.createMapsCoverage = (button, enabled, save, getSession, drawBoundary) => {
    const layer = document.createElement("canvas");
    layer.addEventListener("contextrestored",()=>{painted=null;schedule(0);});
    layer.id = "maps-export-coverage";
    layer.setAttribute("aria-hidden","true");
    layer.style.cssText = "position:fixed;overflow:hidden;pointer-events:none;z-index:1000;contain:strict;";
    document.documentElement.append(layer);
    const display = layer.getContext("2d");
    let raster;
    function blit(v,d) {
      const {r,x,y,scale}=v;
      const ratio=scale/raster.scale;
      const left=r.width/2+(raster.x-x)*scale-raster.width*ratio/2;
      const top=r.height/2+(raster.y-y)*scale-raster.height*ratio/2;
      const w=raster.width*ratio,h=raster.height*ratio;
      if(left>.01 || top>.01 || left+w<r.width-.01 || top+h<r.height-.01 ||
          ratio>1.45 || ratio<.65)return false;
      display.setTransform(d,0,0,d,0,0);
      display.clearRect(0,0,r.width,r.height);
      display.drawImage(raster.canvas,left,top,w,h);
      return true;
    }
    let painted, lastSnapshots, moving = false, index, countScope;
    let pending, frame, watchedMap, deadline = 0;
    function schedule(delay=80) {
      clearTimeout(pending);
      if (frame || document.hidden) return;
      // Coalesce bursts but don't starve paints during continuous list updates.
      const now = performance.now();
      if (!deadline) deadline = now + 350;
      pending = setTimeout(() => {
        frame = requestAnimationFrame(() => { frame = 0; deadline = 0; tick(); });
      }, Math.min(delay, Math.max(0,deadline-now)));
    }
    const resize = new ResizeObserver(() => schedule());
    function tick() {
      const map = document.querySelector(".map-container");
      if (map !== watchedMap) {
        resize.disconnect();
        watchedMap = map;
        if (map) resize.observe(map);
      }
      if (!motion) paint(view());
    }
    function paint(v) {
      drawBoundary?.(v, !!motion);
      const hide = !enabled || !v;
      if (layer.hidden !== hide) layer.hidden = hide;
      if (layer.hidden) { raster=null;painted=null;return; }
      const {r:viewport,scale,x,y,scope} = v;
      const session = getSession(), list = session.snapshots;
      const d = Math.min(2,window.devicePixelRatio || 1);
      const key = [scope,x,y,scale,viewport.left,viewport.top,viewport.width,viewport.height,d,!!motion].join("|");
      if (painted === key && list === lastSnapshots) return;
      if (!index || countScope!==scope || list!==lastSnapshots) {
        raster=null;
        index=spatialIndex(session,scope);
        countScope=scope;
      }

      lastSnapshots = list;
      const widthPx=Math.round(viewport.width*d), heightPx=Math.round(viewport.height*d);
      if (layer.width!==widthPx) layer.width=widthPx;
      if (layer.height!==heightPx) layer.height=heightPx;
      Object.assign(layer.style,{left:viewport.left+"px",top:viewport.top+"px",width:viewport.width+"px",height:viewport.height+"px"});
      // Reuse a padded bitmap while dragging, including the newly exposed strip.
      // Rebuild at the exact settled scale so strokes and text stay sharp.
      const padded=index.zones.size>=80 && widthPx*heightPx<9000000;
      if(padded && motion && raster && raster.d===d && blit(v,d)) {
        painted=key;
        return;
      }
      let ctx=display, r=viewport;
      if(padded){
        const pad=Math.min(192,Math.ceil(Math.min(viewport.width,viewport.height)*.24));
        r={width:viewport.width+pad*2,height:viewport.height+pad*2};
        const canvas=raster?.canvas || document.createElement("canvas");
        if(canvas.width!==Math.ceil(d*r.width))canvas.width=Math.ceil(d*r.width);
        if(canvas.height!==Math.ceil(d*r.height))canvas.height=Math.ceil(d*r.height);
        ctx=canvas.getContext("2d");
        raster={canvas,x,y,scale,d,width:r.width,height:r.height};
      } else raster=null;
      ctx.setTransform(d,0,0,d,0,0);
      ctx.clearRect(0,0,r.width,r.height);
      const used = new Map(), labels = [];
      ctx.beginPath();
      const budget=Math.max(12,Math.floor(r.width*r.height/13800));
      let visible=0;
      const cells=new Set();
      for (const [id,bounds] of index.zones) {
        const [w,n,e,s] = bounds;
        const shift = Math.round(x-(w+e)/2);
        const left = r.width/2+(w+shift-x)*scale, top = r.height/2+(n-y)*scale;
        const width = (e-w)*scale, height = (s-n)*scale;
        if (left < -1 && top < -1 && left+width > r.width+1 && top+height > r.height+1) continue;
        if (left > r.width || top > r.height || left+width < 0 || top+height < 0) continue;
        // Clip each edge separately. Huge rectangles at high zoom can overflow
        // the rasterizer; clipping the rectangle itself would add false edges.
        visible++;
        const right=left+width,bottom=top+height;
        const x1=Math.max(-2,left),x2=Math.min(r.width+2,right);
        const y1=Math.max(-2,top),y2=Math.min(r.height+2,bottom);
        if(left>=-1){ctx.moveTo(left,y1);ctx.lineTo(left,y2);}
        if(right<=r.width+1){ctx.moveTo(right,y1);ctx.lineTo(right,y2);}
        if(top>=-1){ctx.moveTo(x1,top);ctx.lineTo(x2,top);}
        if(bottom<=r.height+1){ctx.moveTo(x1,bottom);ctx.lineTo(x2,bottom);}
        if(index.zones.size>budget){
          if(labels.length>=budget || width<22 || height<16)continue;
          const cell=Math.floor((x1+x2)/210)+":"+Math.floor((y1+y2)/140);
          if(cells.has(cell))continue;
          cells.add(cell);
        }
        label(labels,used,index.count(id,bounds),r,left,top,right,bottom);
      }
      if(visible<90) {
        ctx.lineWidth=4;
        ctx.strokeStyle="rgba(255,255,255,.8)";
        ctx.stroke();
      }
      ctx.lineWidth=visible>=180 ? 1 : visible>=90 ? 1.5 : 2;
      ctx.strokeStyle=visible>=180 ? "rgba(10,102,208,.54)" : "#1472e6";
      ctx.stroke();
      ctx.font="700 12px system-ui";
      ctx.textAlign="center";
      ctx.textBaseline="middle";
      ctx.lineWidth=1;
      ctx.strokeStyle="white";
      for (const {x,y,w,h,text} of labels) {
        ctx.beginPath();
        ctx.roundRect(x+.5,y+.5,w-1,h-1,7);
        ctx.fillStyle="#104da9";
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle="white";
        ctx.fillText(text,x+w/2,y+h/2);
      }
      if(padded)blit(v,d);
      painted=key;
    }
    function syncButton() {
      button.setAttribute("aria-pressed",String(enabled));
      button.setAttribute("aria-label",enabled ? "Скрыть контуры" : "Показать контуры");
    }
    function update(batch) {
      painted = null;
      raster=null;
      if(batch && index && lastSnapshots===getSession().snapshots) index.update(batch);
      else index=lastSnapshots=null;
      schedule(35);
    }
    button.hidden = false;
    button.addEventListener("click", () => {
      enabled = !enabled;
      syncButton();
      paint(motion?.pose || view());
      save({showCoverage:enabled});
    });
    // The URL lags the camera. Track two well-separated map markers while the
    // gesture is active, then reconcile once with the final ll/z. No idle loop.
    let motion=null, animation=0, finishTimer;
    function point(node) {
      if (!node.isConnected) return null;
      const t=node.style.transform;
      if (!t || t==="none") return null;
      try {
        const m=new DOMMatrixReadOnly(t);
        return {x:m.m41,y:m.m42};
      } catch { return null; }
    }
    function anchors() {
      const nodes=watchedMap?.querySelectorAll('ymaps[class$="--marker"]') || [];
      const samples=[];
      for (let i=0;i<Math.min(nodes.length,32);i++) {
        const p=point(nodes[i]);
        if (p) samples.push({...p,node:nodes[i]});
      }
      let a=samples[0], b, distance=0;
      for (let i=0;i<samples.length;i++) for(let j=i+1;j<samples.length;j++) {
        const u=samples[i],v=samples[j];
        const d=(u.x-v.x)**2+(u.y-v.y)**2;
        if(d>distance){distance=d;a=u;b=v;}
      }
      return {a,b,distance:Math.sqrt(distance)};
    }
    const markerUpdates=new MutationObserver(()=>{ if(motion && !animation) animation=requestAnimationFrame(animate); });
    function begin() {
      if (motion) return motion;
      const base=view();
      if (!base) return;
      motion={base,pose:base,...anchors(),panX:0,panY:0,factor:1,target:1,
        cx:base.r.width/2,cy:base.r.height/2,changed:false};
      for(const p of [motion.a,motion.b]) if(p)markerUpdates.observe(p.node,{attributes:true,attributeFilter:["style"]});
      return motion;
    }
    function finish() {
      if (moving) return;
      clearTimeout(finishTimer);
      cancelAnimationFrame(animation);
      animation=0;
      markerUpdates.disconnect();
      motion=null;
      tick();
    }
    function wake() {
      clearTimeout(finishTimer);
      if (!moving) finishTimer=setTimeout(finish,420);
      if (!animation) animation=requestAnimationFrame(animate);
    }
    function animate() {
      animation=0;
      const m=motion;
      if(!m || document.hidden)return;
      const {base,a,b,distance}=m;
      const {r}=base;
      const u=a && point(a.node), v=b && point(b.node);
      let dx=m.panX,dy=m.panY, factor=m.factor;
      // A reverse wheel step can restore the target before the drawn scale catches up.
      const zoom=m.target!==1 || m.zoom || factor!==1;
      if (u && v && distance>=40) {
        const ratio=Math.hypot(u.x-v.x,u.y-v.y)/distance;
        if (ratio>0 && zoom && Math.abs(ratio-1)*distance>1.5) m.zoom=true;
        if (m.zoom) factor=ratio || 1;
      } else if (zoom) {
        factor+=(m.target-factor)*.36;
        if (Math.abs(factor-m.target)<.001) factor=m.target;
      }
      if (u && (u.x!==a.x || u.y!==a.y || m.changed || m.zoom)) {
        m.changed=true;
        dx=u.x-r.width/2-(a.x-r.width/2)*factor;
        dy=u.y-r.height/2-(a.y-r.height/2)*factor;
      } else if (zoom) {
        dx+=(m.cx-r.width/2)*(1-factor);
        dy+=(m.cy-r.height/2)*(1-factor);
      }
      m.factor=factor;
      const scale=base.scale*factor;
      const pose={...base,scale,x:base.x-dx/scale,y:base.y-dy/scale};
      if (pose.x!==m.pose.x || pose.y!==m.pose.y || scale!==m.pose.scale) {
        m.pose=pose;
        paint(pose);
      }
      if (!moving || (zoom && factor!==m.target && !m.zoom)) animation=requestAnimationFrame(animate);
    }
    function onMap(ev) { return ev.target.closest?.(".map-container"); }
    document.addEventListener("pointerdown",ev=>{
      if(!onMap(ev) || ev.button!==0 || !ev.isPrimary)return;
      if(motion)finish();
      const m=begin();
      if(!m)return;
      moving=true;
      m.startX=ev.clientX;m.startY=ev.clientY;
      m.pointer=ev.pointerId;
    },true);
    window.addEventListener("pointermove",ev=>{
      if(!moving || motion?.pointer!==ev.pointerId)return;
      motion.panX=ev.clientX-motion.startX;
      motion.panY=ev.clientY-motion.startY;
      wake();
    },{capture:true,passive:true});
    function release(ev) {
      if (ev.type==="blur" && ev.target!==window) return;
      if (!moving || (ev.pointerId!=null && motion?.pointer!==ev.pointerId))return;
      moving=false;
      wake();
    }
    for(const name of ["pointerup","pointercancel","blur"])window.addEventListener(name,release,true);
    document.addEventListener("wheel",ev=>{
      if(!onMap(ev) || !ev.deltaY)return;
      const m=begin();
      if(!m)return;
      m.cx=ev.clientX-m.base.r.left;
      m.cy=ev.clientY-m.base.r.top;
      // Approximate wheel motion only if the page has no usable marker pair.
      const delta=ev.deltaMode===0?ev.deltaY:Math.sign(ev.deltaY)*120;
      m.target=Math.min(16,Math.max(1/16,m.target*2**(-Math.max(-1,Math.min(1,delta/600)))));
      wake();
    },{passive:true,capture:true});
    document.addEventListener("dblclick",ev=>{
      if (!onMap(ev))return;
      const m=begin();
      if(!m)return;
      m.cx=ev.clientX-m.base.r.left;m.cy=ev.clientY-m.base.r.top;m.target=2;
      wake();
    },true);


    const navigate = () => schedule(110);
    window.navigation?.addEventListener("currententrychange",navigate);
    for (const event of ["resize","pageshow","popstate","hashchange"]) window.addEventListener(event,navigate);
    document.addEventListener("visibilitychange", navigate);
    syncButton();
    tick();
    return {
      update,
      changed: navigate,
      capture() {
        // Freeze the viewport before reading cards. The results footer may
        // be virtualized, reused or missing even after the last result.
        const v = view();
        if (!v) return {hint:"Без контура · не определены границы карты"};
        const {base,pose} = motion || {};
        const {x,y,scale} = base && base.scope === v.scope && base.x === v.x &&
          base.y === v.y && base.scale === v.scale ? pose : v;
        const dx = v.r.width / (2*scale), dy = v.r.height / (2*scale);
        return {zone:{scope:v.scope,bounds:[x-dx,y-dy,x+dx,y+dy]}};
      }
    };
  };
})();
