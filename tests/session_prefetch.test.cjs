const assert = require("node:assert/strict");
const BASE="maps_export_session_v2", HEAD="maps_export_cursor_v1";
let active=0, peak=0, fail=false, finished=[];
const db={ [BASE]: {id:"test",objects:{},snapshots:[],observations:[]} };
global.chrome={storage:{local:{async get(names){
  const keys=[].concat(names);
  if(keys[0].startsWith("maps_export_batch_")){
    active++;
    peak=Math.max(peak,active);
    const seq=db[keys[0]].seq;
    await new Promise(resolve=>setTimeout(resolve,seq===1?20:1));
    active--;
    finished.push(seq);
    if(fail && seq>1) throw Error("storage read failed");
  }
  return structuredClone(Object.fromEntries(keys.map(k=>[k,db[k]])));
}}}};
require("../session_log.js");
const log=MapsSessionLog;
(async()=>{
  for(let i=1;i<=110;i++){
    const snapshot={snapshot_id:"s"+i,snapshot_index:i,source:"yandex"};
    const rows=[{object_key:"yandex:123456",org_id:"123456",title:"Hotel "+i}];
    Object.assign(db,log.patch("test",i,{snapshot,rows}));
  }
  fail=true;
  await assert.rejects(log.read(),/storage read failed/);
  assert.equal(db[BASE].snapshots.length,0);
  fail=false;
  finished=[];
  const data=await log.read();
  assert.equal(peak,2);
  assert.ok(finished[0]>1);
  assert.equal(data.seq,110);
  assert.equal(data.objects["yandex:123456"].seen_count,110);
  assert.equal(data.objects["yandex:123456"].title,"Hotel 110");
  assert.deepEqual(data.observations.map(o=>o.snapshot_index),Array.from({length:110},(_,i)=>i+1));
  assert.deepEqual(data.objects["yandex:123456"].snapshot_ids,data.snapshots.map(s=>s.snapshot_id));
  console.log("PASS ordered replay, duplicate sightings, read failure and retry");
})().catch(err=>{console.error(err);process.exitCode=1;});
