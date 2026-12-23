// Yandex Maps coverage: normalized ellipsoidal Mercator coordinates, independent of screen size.
(() => {
  if (globalThis.createMapsCoverage || !/(^|\.)(yandex\.ru|ya\.ru|yandex\.com)$/.test(location.hostname)) return;
  function project(lon,lat) {
    const s = Math.sin(lat * Math.PI / 180), e = 0.0818191908426;
    const x = (lon + 180) / 360;
    const y = .5 - (Math.atanh(s) - e * Math.atanh(e*s)) / (2*Math.PI);
    return {x,y};
  }

  // Count each organization's current point once across all completed views of this search.
  function counter(session) {
    const ids = new Set(session.snapshots.map(s => s.snapshot_id));
    if (!ids.size) return () => 0;
    const points = new Map(), counts = new Map();
    for (const row of Object.values(session.objects)) {
      if (row.source !== "yandex" || !row.org_id || !row.snapshot_ids?.some?.(id => ids.has(id))) continue;
      const {lat,lon} = row;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>=90 ||
          Math.abs(lon)>180 || (!lat && !lon)) continue;
      points.set(String(row.org_id),project(lon,lat));
    }
    const sorted = Array.from(points.values()).sort((a,b) => a.x-b.x);
    return (id,[west,north,east,south]) => {
      if (counts.has(id)) return counts.get(id);
      let count = 0;
      const mid = (west+east)/2;
      // Skip longitudes outside the visible zone, except across the date line.
      const wrap = west < 0 || east > 1;
      let lo = 0, hi = sorted.length;
      while (!wrap && lo < hi) {
        const i = (lo+hi) >>> 1;
        if (sorted[i].x < west) lo = i+1;
        else hi = i;
      }
      for (let i=lo; i<sorted.length; i++) {
        const {x,y} = sorted[i];
        if (!wrap && x>east) break;
        const u = x + Math.round(mid-x);
        if (u>=west && u<=east && y>=north && y<=south) count++;
      }
      counts.set(id,count);
      return count;
    };
  }

  function label(fragment, used, count, r, left, top, right, bottom) {
    const text = String(count);
    const w = Math.max(24,14+text.length*8), h = 20;
    const minX = Math.max(0,left), maxX = Math.min(r.width,right);
    const minY = Math.max(0,top), maxY = Math.min(r.height,bottom);
    // Keep the label on a real edge, even if the top edge has left the viewport.
    const positions = [];
    for (const y of [top,bottom]) {
      if (y < -0.01 || y > r.height+0.01) continue;
      for (const f of [.5,.25,.75,.1,.9])
        positions.push([minX+(maxX-minX)*f,y]);
    }
    for (const x of [left,right]) {
      if (x < -0.01 || x > r.width+0.01) continue;
      for (const f of [.5,.25,.75]) positions.push([x,minY+(maxY-minY)*f]);
    }
    for (const [cx,cy] of positions) {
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
      if (overlap) continue;
      if (!used.has(band)) used.set(band,[]);
      used.get(band).push({x,y,w});
      const tag = document.createElement("span");
      tag.textContent = text;
      tag.style.cssText = "position:absolute;z-index:1;box-sizing:border-box;background:#104da9;color:white;font:700 12px/18px system-ui;font-variant-numeric:tabular-nums;text-align:center;border:1px solid white;border-radius:7px;box-shadow:0 1px 3px #07204442;pointer-events:none;";
      Object.assign(tag.style,{left:x+"px",top:y+"px",width:w+"px",height:h+"px"});
      fragment.append(tag);
      return;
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
    const dx = r.width / (2*scale), dy = r.height / (2*scale);
    const scope = normalizeScope(JSON.stringify([url.pathname.split("/search/")[1] || p.get("text") || "",
      p.get("filter"),p.get("filters"),p.get("type"),p.get("mode")]));
    const bounds = [x-dx,y-dy,x+dx,y+dy];
    return {r,scale,x,y,lon,lat,z,bounds,scope,key:JSON.stringify([bounds,scope])};
  }

  function endOfList() {
    const list = document.querySelector(".search-list-view");
    const end = list?.querySelector(".add-business-view");
    if (!end || !end.getClientRects().length || getComputedStyle(end).visibility === "hidden" ||
        list.querySelector('[aria-busy="true"], [role="progressbar"]') ||
        !/добавьте организацию или объект,?\s*если не нашли их на карте/i.test(end.textContent.replace(/\s+/g," "))) return;
    return end;
  }

  globalThis.createMapsCoverage = (button, enabled, save, getSession) => {
    const layer = document.createElement("div");
    layer.id = "maps-export-coverage";
    layer.setAttribute("aria-hidden","true");
    layer.style.cssText = "position:fixed;overflow:hidden;pointer-events:none;z-index:1000;contain:strict;";
    document.documentElement.append(layer);
    const root = layer.attachShadow({mode:"open"});
    let lastKey, lastEnd, stableAt = 0, painted, lastSnapshots;
    let moving = false, countInside, countScope, zones;
    // A previous list may stay mounted after a pan, including its footer.
    const origins = new WeakMap();
    let changedAt = 0, recentSearch, failedKey;
    // Yandex can reuse both the list and its footer when the result IDs stay identical.
    // Observe only completion metadata. No extra requests or response bodies.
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
    const searches = new PerformanceObserver(batch => {
      for (const entry of batch.getEntries()) {
        if (!entry.name.startsWith(location.origin + "/maps/api/search?")) continue;
        const params = new URL(entry.name).searchParams;
        if (Number(params.get("skip")) > 0) continue;
        schedule();
        recentSearch = {ok:entry.responseStatus === 200,start:entry.startTime, finish:entry.responseEnd,
          ll:params.get("ll"), z:params.get("z")};
      }
    });
    searches.observe({type:"resource"});
    function tick() {
      const map = document.querySelector(".map-container");
      if (map !== watchedMap) {
        resize.disconnect();
        watchedMap = map;
        if (map) resize.observe(map);
      }
      const v = view(), end = endOfList();
      if (lastKey !== v?.key) changedAt = performance.now();
      if (lastKey !== v?.key || end !== lastEnd) {
        if (end && v && !origins.has(end)) origins.set(end, v.key);
        lastKey = v?.key;
        lastEnd = end;
        stableAt = performance.now();
      }

      if (v && recentSearch) {
        const {start,finish,ll,z} = recentSearch;
        const [lon,lat] = ll?.split(",").map(Number) || [];
        if (start >= changedAt - 1300 && finish >= changedAt - 500 &&
            ll && Math.abs(lon-v.lon)<0.00001 && Math.abs(lat-v.lat)<0.00001 &&
            z && Math.abs(Number(z)-v.z)<0.05) {
          failedKey = recentSearch.ok ? undefined : v.key;
          if (end && recentSearch.ok) origins.set(end,v.key);
          stableAt = performance.now();
          recentSearch = null;
        }
      }
      if (recentSearch && performance.now()-recentSearch.finish > 1000) recentSearch = null;
      const hide = !enabled || !v || moving;
      if (layer.hidden !== hide) layer.hidden = hide;
      if (layer.hidden) return;
      const {r,scale,x,y,scope} = v;
      const session = getSession(), list = session.snapshots;
      const key = v.key + "/" + r.left + "/" + r.top + "/" + scale;
      if (painted === key && list === lastSnapshots) return;
      if (!countInside || countScope !== scope || list !== lastSnapshots) {
        zones = list.filter(s => s.source === "yandex" && normalizeScope(s.coverage?.scope) === scope);
        countInside = counter({snapshots:zones,objects:session.objects});
        countScope = scope;
      }
      painted = key;
      lastSnapshots = list;
      Object.assign(layer.style,{left:r.left+"px",top:r.top+"px",width:r.width+"px",height:r.height+"px"});
      const used = new Map(), seen = new Set(), fragment = document.createDocumentFragment();
      for (const snap of zones) {
        const zone = snap.coverage;
        if (!Array.isArray(zone.bounds) ||
            zone.bounds.length !== 4 || !zone.bounds.every(Number.isFinite)) continue;
        const [w,n,e,s] = zone.bounds;
        const shift = Math.round(x-(w+e)/2);
        const left = r.width/2+(w+shift-x)*scale, top = r.height/2+(n-y)*scale;
        const width = (e-w)*scale, height = (s-n)*scale;
        if (left < -1 && top < -1 && left+width > r.width+1 && top+height > r.height+1) continue;
        if (left > r.width || top > r.height || left+width < 0 || top+height < 0) continue;
        const id = zone.bounds.join(",");
        if (seen.has(id)) continue;
        seen.add(id);
        const box = document.createElement("div");
        box.style.cssText = "position:absolute;box-sizing:border-box;border:2px solid #1472e6;box-shadow:inset 0 0 0 1px #fff9;pointer-events:none;";
        Object.assign(box.style,{left:left+"px",top:top+"px",width:width+"px",height:height+"px"});
        fragment.append(box);
        label(fragment,used,countInside(id,zone.bounds),r,left,top,left+width,top+height);
      }
      if (root.childNodes.length || fragment.childNodes.length) root.replaceChildren(fragment);
    }
    function syncButton() {
      button.setAttribute("aria-pressed",String(enabled));
      button.setAttribute("aria-label",enabled ? "Скрыть контуры" : "Показать контуры");
    }
    function update() {
      painted = null;
      countInside = null;
      lastSnapshots = zones = null;
      schedule(35);
    }
    button.hidden = false;
    button.addEventListener("click", () => {
      enabled = !enabled;
      syncButton();
      tick();
      save({showCoverage:enabled});
    });
    document.addEventListener("pointerdown", ev => {
      if (ev.target.closest?.(".map-container")) { moving = true; layer.hidden = true; }
    },true);
    function release() {
      if (moving) { moving = false; stableAt = performance.now(); schedule(180); }
    }
    for (const name of ["pointerup","pointercancel","blur"]) window.addEventListener(name, release,true);
    document.addEventListener("wheel", ev => {
      if (ev.target.closest?.(".map-container")) { stableAt = performance.now(); layer.hidden = true; schedule(200); }
    },{passive:true,capture:true});
    const navigate = () => schedule(110);
    window.navigation?.addEventListener("currententrychange",navigate);
    for (const event of ["resize","pageshow","popstate","hashchange"]) window.addEventListener(event,navigate);
    document.addEventListener("visibilitychange", navigate);
    syncButton();
    tick();
    return {
      update,
      changed: navigate,
      async settle() {
        tick();
        const delay = 660 - (performance.now() - stableAt);
        if (lastEnd && delay > 0) await new Promise(resolve => setTimeout(resolve,delay));
      },
      capture(rows) {
        tick();
        const v = view();
        if (v && failedKey === v.key) return {hint:"Ошибка поиска · без контура"};
        if (!lastEnd) return {hint:"Без контура · список не завершён"};
        if (v && origins.get(lastEnd) !== v.key) return {hint:"Обновите поиск в этой области"};
        if (!v || moving || performance.now()-stableAt < 650)
          return {hint:"Проверьте вид и выдачу"};
        const list = lastEnd.closest(".search-list-view");
        const ids = new Set(rows.map(r => String(r.org_id)));
        const links = [...list.querySelectorAll('a[href*="/maps/org/"]')];
        const expected = links.map(a => a.pathname.match(/\/maps\/org\/(?:[^/]+\/)?(\d{5,})(?:\/|$)/)?.[1]).filter(Boolean);
        if (!expected.length || expected.some(id => !ids.has(id))) return {hint:"Не все карточки"};
        return {zone:{scope:v.scope,bounds:v.bounds}};
      }
    };
  };
})();


