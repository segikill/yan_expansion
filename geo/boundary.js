(() => {
  const KEY="maps_boundary_v1", SHOW="maps_boundary_visible";
  async function unpack(encoded) {
    const bytes=Uint8Array.fromBase64 ? Uint8Array.fromBase64(encoded) :
      Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const data=new Float64Array(await new Response(stream).arrayBuffer());
    const rings=[];
    for(let i=0;i<data.length;){
      const size=data[i++]*2;
      if(!Number.isInteger(size)||size<8||i+size>data.length) throw Error("Повреждён слой");
      const xy=data.subarray(i,i+size);
      let w=Infinity,n=Infinity,e=-Infinity,s=-Infinity;
      for(let j=0;j<size;j+=2){
        w=Math.min(w,xy[j]);e=Math.max(e,xy[j]);n=Math.min(n,xy[j+1]);s=Math.max(s,xy[j+1]);
      }
      // Two display resolutions. Retain the full geometry for detailed zooms.
      let overview;
      if(size>4000){
        const points=[xy[0],xy[1]];
        const step=.35/(256*2**15);
        for(let j=2;j<size-2;j+=2){
          if(Math.abs(xy[j]-points[points.length-2])>=step || Math.abs(xy[j+1]-points[points.length-1])>=step)
            points.push(xy[j],xy[j+1]);
        }
        points.push(xy[0],xy[1]);
        if(points.length>=8 && points.length<size*.8)overview=new Float64Array(points);
      }
      rings.push({xy,w,n,e,s,overview});
      i+=size;
    }
    return rings;
  }

  globalThis.createMapsBoundary=(panel,status,resizePanel)=>{
    const $=id=>panel.querySelector("#"+id);
    const canvas=document.createElement("canvas");
    canvas.id="maps-export-boundary";
    canvas.style.cssText="position:fixed;pointer-events:none;z-index:999;contain:strict";
    canvas.hidden=true;
    document.documentElement.append(canvas);
    let meta, rings, view, visible=true, last, generation=0, cached;
    function buildPath({r,x,y,scale}) {
      // Include nearby rings so panning across an edge needs no new projection.
      const pad=Math.min(512,Math.max(r.width,r.height)*.4)+4;
      const path=new Path2D();
      for(const {xy:full,w,n,e,s,overview} of rings){
        const xy=overview && scale<=256*2**15 ? overview : full;
        const shift=Math.round(x-(w+e)/2);
        const px=u=>(u+shift-x)*scale+r.width/2;
        const py=v=>(v-y)*scale+r.height/2;
        if(px(e)<-pad||px(w)>r.width+pad||py(s)<-pad||py(n)>r.height+pad)continue;
        let a=px(xy[0]),b=py(xy[1]);
        path.moveTo(a,b);
        for(let i=2;i<xy.length-2;i+=2){
          const u=px(xy[i]),v=py(xy[i+1]);
          if(Math.abs(u-a)<.45 && Math.abs(v-b)<.45) continue;
          path.lineTo(u,v);a=u;b=v;
        }
        path.closePath();
      }
      return {path,x,y,scale,width:r.width,height:r.height,pad};
    }
    function draw(moving=false){
      if(!visible||!rings||!view||document.hidden){canvas.hidden=true;return;}
      const {r,x,y,scale}=view;
      const d=Math.min(2,window.devicePixelRatio||1);
      const key=[r.width,r.height,r.left,r.top,x,y,scale,d,moving].join(",");
      canvas.hidden=false;
      if(key===last)return;
      last=key;
      Object.assign(canvas.style,{left:r.left+"px",top:r.top+"px",width:r.width+"px",height:r.height+"px"});
      const width=Math.round(d*r.width),height=Math.round(d*r.height);
      if(canvas.width!==width)canvas.width=width;
      if(canvas.height!==height)canvas.height=height;
      const ctx=canvas.getContext("2d");
      let ratio=1,tx=0,ty=0;
      // Rebuild at rest for the exact simplification threshold of the final zoom.
      if(moving && cached){
        ratio=scale/cached.scale;
        tx=(cached.x-x)*scale+(r.width-cached.width*ratio)/2;
        ty=(cached.y-y)*scale+(r.height-cached.height*ratio)/2;
        const margin=cached.pad*ratio-3;
        if(ratio<.65 || ratio>1.45 || tx>margin || ty>margin ||
           tx+cached.width*ratio+margin<r.width || ty+cached.height*ratio+margin<r.height ||
           (scale<=256*2**15)!==(cached.scale<=256*2**15)) cached=null;
      }
      if(!moving || !cached){
        cached=buildPath(view);
        ratio=1;tx=ty=0;
      }
      ctx.resetTransform();
      ctx.clearRect(0,0,width,height);
      ctx.setTransform(d*ratio,0,0,d*ratio,d*tx,d*ty);
      ctx.lineJoin="round";
      ctx.setLineDash([9/ratio,5/ratio]);
      ctx.strokeStyle="#ffffffed";ctx.lineWidth=4/ratio;ctx.stroke(cached.path);
      ctx.strokeStyle="#ed640a";ctx.lineWidth=2.3/ratio;ctx.stroke(cached.path);
    }
    canvas.addEventListener("contextrestored",()=>{last=cached=null;draw();});
    function schedule(v,moving=false){
      view=v;
      if(!meta)return;
      if(!v||!visible){canvas.hidden=true;last=cached=null;return;}
      draw(moving);
    }
    function sync(){
      $("geoInfo").hidden=!meta;
      $("geoLoad").textContent=meta?"Заменить":"Загрузить границу";
      $("geoToggle").textContent=visible?"Скрыть":"Показать";
      $("geoToggle").setAttribute("aria-pressed",String(visible));
      $("geoName").textContent=meta?.name||"";
      $("geoName").title=meta?.name||"";
      $("geoMeta").textContent=meta?meta.crs+" · объектов "+meta.features+" · колец "+meta.rings:"";
      resizePanel();
    }
    async function apply(data){
      const id=++generation;
      meta=data;
      rings=last=cached=null;
      canvas.hidden=true;
      sync();
      if(!data)return;
      try{
        const result=await unpack(data.encoded);
        if(id!==generation)return;
        rings=result;
        schedule(view);
      }catch{if(id===generation)status("Не удалось прочитать границу");}
    }
    $("geoLoad").onclick=async()=>{
      const reply=await chrome.runtime.sendMessage({type:"OPEN_BOUNDARY"});
      if(!reply?.ok)status("Не удалось открыть импорт");
    };
    $("geoToggle").onclick=()=>chrome.storage.local.set({[SHOW]:!visible});
    $("geoDelete").onclick=()=>{
      if(confirm("Удалить загруженную границу? Фиксации и карточки останутся.")) chrome.storage.local.remove(KEY);
    };
    $("geoFit").onclick=async()=>{
      const r=document.querySelector(".map-container")?.getBoundingClientRect();
      if(!r?.width || !meta)return status("Карта ещё загружается");
      const [w,n,e,s]=meta.bounds;
      const lon=(((w+e)/2%1+1)%1)*360-180;
      const m=Math.PI*(1-n-s), ecc=0.0818191908426;
      let lat=0;
      for(let i=0;i<8;i++) lat=Math.atan(Math.sinh(m+ecc*Math.atanh(ecc*Math.sin(lat))));
      const z=Math.log2(.82*Math.min(r.width/(e-w),r.height/(s-n))/256);
      const url=new URL(location.href);
      url.searchParams.set("ll",lon.toFixed(7)+","+(lat*180/Math.PI).toFixed(7));
      url.searchParams.set("z",Math.min(20,Math.max(1,z)).toFixed(2));
      for(const p of ["azimuth","tilt","rotation","pitch","spn","bbox"])url.searchParams.delete(p);
      if(!visible)await chrome.storage.local.set({[SHOW]:true});
      location.assign(url.href);
    };
    chrome.storage.onChanged.addListener((changes,area)=>{
      if(area!=="local")return;
      if(changes[SHOW])visible=changes[SHOW].newValue!==false;
      if(changes[KEY])apply(changes[KEY].newValue);
      else if(changes[SHOW]){sync();schedule(view);}
    });
    panel.hidden=false;
    chrome.storage.local.get([KEY,SHOW]).then(stored=>{
      if(generation)return;
      visible=stored[SHOW]!==false;
      apply(stored[KEY]);
    });
    return schedule;
  };
})();
