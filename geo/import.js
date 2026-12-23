const $=id=>document.getElementById(id);
let worker;
function status(text,error=false){
  $("status").classList.toggle("error",error);
  $("status").textContent=text;
}
function failed(msg){
  status(msg,true);
  $("pick").disabled=false;
  $("apply").disabled=$("options").hidden;
  $("layer").disabled=false;
  $("cancel").disabled=false;
}
function start(file){
  if(!file || $("pick").disabled) return;
  worker?.terminate();
  $("options").hidden=true;
  $("apply").disabled=true;
  $("layer").replaceChildren();
  $("filename").textContent=file.name;
  if(!/\.(geojson|json|gpkg)$/i.test(file.name))return failed("Выберите GeoJSON или GeoPackage.");
  status("Читаю список слоёв…");
  worker=new Worker("import-worker.js");
  worker.onerror=()=>failed("Не удалось запустить обработку. Проверьте файл и сборку.");
  worker.onmessage=async({data})=>{
    if(data.error)return failed(data.error);
    if(data.layers){
      data.layers.forEach((l,i)=>$("layer").add(new Option(l.name+" · "+l.crs+" · "+l.kind,i)));
      $("options").hidden=false;
      $("apply").disabled=false;
      status("Координаты будут преобразованы автоматически. Точки и линии пропускаются.");
      return;
    }
    $("cancel").disabled=true;
    try{
      await chrome.storage.local.set({maps_boundary_v1:data.result,maps_boundary_visible:true});
      status("Граница сохранена");
      window.close();
    }catch(e){failed(e.message);}
  };
  worker.postMessage({file});
}
$("file").onchange=e=>{start(e.target.files[0]);e.target.value="";};
$("pick").onclick=()=>$("file").click();
window.ondragover=e=>{e.preventDefault();$("pick").classList.add("drag");};
window.ondragleave=()=>$("pick").classList.remove("drag");
window.ondrop=e=>{e.preventDefault();$("pick").classList.remove("drag");start(e.dataTransfer.files[0]);};
$("cancel").onclick=()=>window.close();
$("apply").onclick=()=>{
  $("pick").disabled=$("layer").disabled=$("apply").disabled=true;
  status("Преобразую координаты…");
  worker.postMessage({index:$("layer").selectedIndex});
};
