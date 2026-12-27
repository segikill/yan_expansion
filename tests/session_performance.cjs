const assert = require("node:assert/strict");
const BASE="maps_export_session_v2", RESULTS="maps_export_enrichment_results_v1";
const db={[BASE]:{id:"s",objects:{},snapshots:[]},[RESULTS]:{}};
for(let i=100000;i<111401;i++){
  const key="yandex:"+i;
  db[BASE].objects[key]={source:"yandex",org_id:String(i),url:"https://yandex.ru/maps/org/"+i+"/"};
  db[RESULTS][key]={status:"success",title:"Hotel "+i};
}
let reads=0,batches=0,listener;
const event={addListener(){}};
global.chrome={
  storage:{local:{async get(names){
    reads++;
    const keys=[].concat(names);
    batches+=keys.filter(k=>k.startsWith("maps_export_batch_")).length;
    return structuredClone(Object.fromEntries(keys.map(k=>[k,db[k]])));
  },async set(values){Object.assign(db,structuredClone(values));},async remove(keys){for(const k of keys) delete db[k];}}},
  runtime:{getURL:name=>"chrome-extension://test/"+name,onMessage:{addListener(cb){listener=cb}}},
  tabs:{onUpdated:event,onRemoved:event},alarms:{onAlarm:event},windows:{onRemoved:event}
};
require("../session_log.js");
require("../enrichment_store.js");
require("../worker_manager.js");
require("../background.js");
function call(type,args={}){return new Promise(resolve=>listener({type,...args},{},resolve));}
(async()=>{
  for(let i=1;i<=600;i++) Object.assign(db,MapsSessionLog.patch("s",i,{objectKey:"yandex:100000",coordinates:{lat:50,lon:127}}));
  const start=performance.now();
  for(let i=0;i<10;i++){
    const s=await call(i%2?"ENRICHMENT_GET_SUMMARY":"ENRICHMENT_GET_STATE");
    assert.equal(s.saved_counts.yandex,11401);
  }
  console.log("10 polls",Math.round(performance.now()-start),"ms",reads,"reads");
  const count=reads, firstBatches=batches;
  batches=0;
  for(let i=600;i<612;i++)assert.ok((await call("SESSION_APPEND",{id:"s",seq:i,snapshot:{snapshot_id:"s"+i,source:"yandex"},rows:[{object_key:"yandex:"+i,source:"yandex",org_id:String(i+200000),url:"https://yandex.ru/maps/org/"+(i+200000)+"/"}]})).ok);
  assert.equal((await call("ENRICHMENT_GET_STATE")).base_count,11413);
  console.log("new batches read",batches);
  assert.ok(count<25);
  assert.equal(firstBatches,600);
  assert.equal(batches,12);
  await call("SESSION_RESET",{fresh:{id:"new",objects:{},snapshots:[]}});
  assert.equal((await call("ENRICHMENT_GET_SUMMARY")).saved_counts.yandex,0);
})().catch(err=>{console.error(err);process.exitCode=1;});
