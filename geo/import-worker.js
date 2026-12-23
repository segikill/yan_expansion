// Only runs on the extension's local import page. No remote CRS lookups.
importScripts("proj4.js");
proj4.defs("EPSG:3395", "+proj=merc +lon_0=0 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs");
let db, geojson, layers;
const failure = msg => { throw new Error(msg); };
const quote = s => '"' + s.replaceAll('"','""') + '"';

function* rows(sql) {
  const statement = db.prepare(sql);
  try { while (statement.step()) yield statement.getAsObject(); }
  finally { statement.free(); }
}

function crsName(raw) {
  if (!raw) return "EPSG:4326";
  const name = raw.properties?.name || raw.properties?.code || "";
  if (/CRS84$/i.test(name)) return "EPSG:4326";
  const id = String(name).match(/(?:EPSG.*?[:/#]|^)(\d+)$/i)?.[1];
  if (!id) failure("Неизвестная система координат GeoJSON. Экспортируйте в EPSG:4326.");
  return "EPSG:"+id;
}

async function openFile(file) {
  if (file.size > 128*1024*1024) failure("Файл больше 128 МБ. Экспортируйте нужный слой отдельно.");
  if (/\.gpkg$/i.test(file.name)) {
    importScripts("sql-wasm-browser.js");
    const SQL = await initSqlJs();
    db = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
    db.run("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    layers = [...rows("SELECT g.table_name AS name, g.column_name AS col, g.srs_id AS srid, "+
      "g.geometry_type_name AS kind, s.organization AS org, s.organization_coordsys_id AS code, s.definition AS wkt "+
      "FROM gpkg_geometry_columns g JOIN gpkg_spatial_ref_sys s USING (srs_id) "+
      "JOIN gpkg_contents c ON c.table_name=g.table_name WHERE c.data_type='features' "+
      "AND upper(g.geometry_type_name) IN ('POLYGON','MULTIPOLYGON','GEOMETRY','GEOMETRYCOLLECTION') ORDER BY g.table_name")];
    for (const l of layers) l.crs = String(l.org).toUpperCase()+":"+l.code;
  } else {
    geojson = JSON.parse((await file.text()).replace(/^\uFEFF/,""));
    layers = [{name:file.name, crs:crsName(geojson.crs),kind:"GeoJSON"}];
  }
  if (!layers.length) failure("В файле нет полигональных слоёв.");
  postMessage({layers:layers.map(({name,crs,kind})=>({name,crs,kind}))});
}

// GeoPackageBinary header, followed by ISO WKB, including independent byte order and Z/M per part.
function gpkg(blob,srid,ring) {
  const d = new DataView(blob.buffer,blob.byteOffset,blob.byteLength);
  if (d.getUint16(0)!==0x4750 || d.getUint8(2)!==0) failure("Повреждён заголовок GeoPackage.");
  const flags=d.getUint8(3), envelope=(flags>>1)&7;
  if (flags&16) return;
  if (flags&32 || envelope>4) failure("Неподдерживаемое расширение GeoPackage.");
  if (d.getInt32(4,!!(flags&1))!==srid) failure("Система координат объекта отличается от системы слоя.");
  let pos=8+[0,32,48,48,64][envelope];
  function part(depth) {
    if (depth>24) failure("Слишком глубокая вложенность геометрии.");
    const endian=d.getUint8(pos++);
    if (endian>1) failure("Некорректный формат WKB.");
    const uint=()=>{const v=d.getUint32(pos,endian);pos+=4;return v;};
    const type=uint(), base=type%1000, dim=Math.floor(type/1000);
    if (dim>3) failure("Неподдерживаемые координаты WKB.");
    const stride=[16,24,24,32][dim];
    if (base===3) {
      const n=uint();
      for(let j=0;j<n;j++){
        const count=uint(), start=pos;
        pos+=stride*count;
        if(pos>d.byteLength) failure("Неполная геометрия.");
        ring(count,i=>[d.getFloat64(start+i*stride,endian),d.getFloat64(start+i*stride+8,endian)]);
      }
    } else if (base===6 || base===7 || base===4 || base===5) {
      const n=uint();
      for(let i=0;i<n;i++) part(depth+1);
    } else if(base===1 || base===2) { const points=base===1?1:uint(); pos+=stride*points; }
    else failure("Для кривых выполните преобразование в полигоны в ГИС.");
  }
  part(0);
  if(pos!==d.byteLength) failure("Неверная длина геометрии.");
}

function jsonGeometry(g,ring,depth=0) {
  if (!g) return;
  if (depth>24) failure("Слишком глубокая вложенность геометрии.");
  if (g.type==="Feature") return jsonGeometry(g.geometry,ring,depth+1);
  if (g.type==="GeometryCollection") {
    for(const child of g.geometries) jsonGeometry(child,ring,depth+1);
  }
  if (g.type==="Polygon" || g.type==="MultiPolygon") {
    for(const polygon of g.type==="Polygon"?[g.coordinates]:g.coordinates)
      for(const path of polygon) ring(path.length,i=>path[i]);
  }
}

async function convert(index) {
  const l=layers[index];
  const def=proj4.defs(l.crs) || (/^(PROJCS|GEOGCS|PROJCRS|GEOGCRS)\s*\[/i.test(l.wkt?.trim()) && l.wkt);
  if(!def) failure("Неизвестная проекция "+l.crs+". Экспортируйте слой в EPSG:4326.");
  const transform=l.crs==="EPSG:4326"?null:proj4(def,"EPSG:4326");
  let vertices=0, features=0, west=Infinity,north=Infinity,east=-Infinity,south=-Infinity;
  const paths=[];
  function ring(count,read) {
    if (!Number.isInteger(count) || count<4) failure("Неполное кольцо полигона.");
    vertices+=count;
    if(vertices>1000000) failure("Больше миллиона вершин. Упростите геометрию в ГИС.");
    const a=new Float64Array(1+count*2);
    a[0]=count;
    for(let i=0;i<count;i++){
      const [x,y]=read(i);
      if(!Number.isFinite(x)||!Number.isFinite(y)) failure("Некорректная координата.");
      const [lon,lat]=transform?transform.forward([x,y]):[x,y];
      if(!(Math.abs(lon)<=180 && Math.abs(lat)<85.09)) failure("Координаты вне диапазона Яндекс Карт. Проверьте проекцию.");
      const s=Math.sin(lat*Math.PI/180), e=0.0818191908426;
      let u=(lon+180)/360;
      const v=.5-(Math.atanh(s)-e*Math.atanh(e*s))/(2*Math.PI);
      if (i) u+=Math.round(a[2*i-1]-u);
      a[2*i+1]=u; a[2*i+2]=v;
      west=Math.min(west,u);east=Math.max(east,u);north=Math.min(north,v);south=Math.max(south,v);
    }
    if(Math.abs(a[1]-a.at(-2))>1e-10 || Math.abs(a[2]-a.at(-1))>1e-10) failure("Кольцо полигона не замкнуто.");
    paths.push(a);
  }
  if(db) {
    for(const {geom} of rows("SELECT "+quote(l.col)+" AS geom FROM "+quote(l.name))) {
      const before=vertices;
      if(geom) gpkg(geom,l.srid,ring);
      if(vertices>before) features++;
    }
  } else {
    for(const f of geojson.type==="FeatureCollection"?geojson.features:[geojson]) {
      const before=vertices;
      jsonGeometry(f,ring);
      if(vertices>before) features++;
    }
  }
  if(!features) failure("Нет непустых полигонов или мультиполигонов.");
  const data=new Float64Array(vertices*2+paths.length);
  let offset=0;
  for(const a of paths){data.set(a,offset);offset+=a.length;}
  const zipped=new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes=new Uint8Array(await new Response(zipped).arrayBuffer());
  let encoded="";
  for(let i=0;i<bytes.length;i+=24576) encoded+=btoa(String.fromCharCode(...bytes.subarray(i,i+24576)));
  postMessage({result:{name:l.name,crs:l.crs,features,vertices,rings:paths.length,bounds:[west,north,east,south],encoded}});
}
onmessage=async({data})=>{
  try { if(data.file) await openFile(data.file); else await convert(data.index); }
  catch(err){postMessage({error:String(err?.message||err).slice(0,220)});}
};

