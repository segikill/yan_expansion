const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const ctx={location:{hostname:"yandex.ru"}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../coverage.js"),"utf8")
  .replace("  function label(", "  Object.assign(globalThis,{spatialIndex,project});function label("), ctx);
const scope='["hotels",null,null,null,null]';
const session={objects:{},snapshots:[]};
let reads=0;
const index=ctx.spatialIndex(session,scope);
function add(bounds,source="yandex",search=scope){
 const snapshot={snapshot_id:"s"+session.snapshots.length,source,coverage:{bounds,scope:search}};
 session.snapshots.push(snapshot);
 index.update({snapshot,rows:[]});
}
function put(i,lon,lat,ids=["s0"]){
 const key="yandex:"+i;
 const row={object_key:key,org_id:String(i),lon,lat,snapshot_ids:ids,source:"yandex"};
 session.objects[key]=row;
 index.update({objectKey:key});
}
let seed=23;
const rand=()=>((seed=(seed*1664525+1013904223)>>>0)/4294967296);
for(let i=0;i<100;i++){
 const x=.53+rand()*.1,y=.26+rand()*.1;
 add([x,y,x+.03,y+.026]);
}
add([.52,.25,.68,.43]);
add([.535,.29,.62,.40]);
add([.535,.29,.62,.40]);
add([.99,.1,1.01,.9]);
add([-.01,.1,.01,.9]);
add([.1,.1,.9,.9]);
add([.1,.2,.3,.4],"yandex",'["other"]');
assert.equal(index.zones.size,105);
for(let i=0;i<3000;i++)put(i,10+rand()*55,30+rand()*36);
put(3001,179.5,50);put(3002,-179.5,50);
put(3003,30,50,["s106"]);put(3004,"",48);put(3005,30,50,["s106","s1"]);
put(3006,0,50);put(3007,20,0);
const pt=ctx.project(30,50);
add([pt.x,pt.y,pt.x+.001,pt.y+.001]);
function verify(){
 const all=new Map();
 for(const r of Object.values(session.objects)){
  if(r.lon==="" || !r.snapshot_ids.some(s=>s!=="s106"))continue;
  all.set(r.org_id,ctx.project(r.lon,r.lat));
 }
 for(const [key,b] of index.zones){
  let expected=0;
  for(const p of all.values()){
   const x=p.x+Math.round((b[0]+b[2])/2-p.x);
   if(x>=b[0]&&x<=b[2]&&p.y>=b[1]&&p.y<=b[3])expected++;
  }
  assert.equal(index.count(key,b),expected,key);
  reads++;
 }
}
verify();
for(let i=0;i<500;i++)put(i,29,53);
for(let i=0;i<500;i+=2)put(i,32,55);
for(let i=499;i>=1;i-=2)put(i,33,50);
add([.55,.3,.62,.4]);
session.objects.copy={...session.objects["yandex:3"]};
index.update({snapshot:session.snapshots.at(-1),rows:[{object_key:"copy"}]});
verify();
console.log("PASS",reads,"exact counts, moves, edges, date line, nested and repeated zones");
