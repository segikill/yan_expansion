const assert = require("node:assert/strict");
const JOB="maps_export_enrichment_job_v1", RESULTS="maps_export_enrichment_results_v1";
const IMPORT="maps_export_enrichment_xlsx_v1";
const key="yandex:123456", other="yandex:456789", file="xlsx:old:yandex:123456";
const db={
  [JOB]:{schema_version:1,run_id:"old-map",status:"stopped",source:"yandex",totals:{total:2},
    tasks:{[other]:{object_key:other,status:"queued"},[key]:{object_key:key,status:"success"}}},
  [RESULTS]:{[key]:{status:"success",title:"Hotel",phones:["321"]},[file]:{status:"success",title:"File"}},
  [IMPORT]:{data:"workbook",runId:"old",job:{run_id:"old",source:"xlsx",status:"stopped",totals:{total:1},
    tasks:{[file]:{object_key:file,status:"success",rows:[2,8]}}}}
};
let fail=false, skipClean=false, written;
const local={
  async get(names) {
    return structuredClone(names===null ? db : Object.fromEntries([].concat(names).map(k=>[k,db[k]])));
  },
  async getKeys(){return Object.keys(db);},
  async set(patch){
    if(fail) throw Error("failed set");
    written=Object.keys(patch);
    Object.assign(db,structuredClone(patch));
  },
  async remove(keys){
    if(skipClean) throw Error("interrupted cleanup");
    for(const k of keys) delete db[k];
  }
};
global.chrome={storage:{local}};
function restart(){
  delete require.cache[require.resolve("../enrichment_store.js")];
  require("../enrichment_store.js");
  return MapsEnrichmentStore;
}
(async()=>{
  let store=restart();
  const old=structuredClone(db);
  let state=await store.state();
  assert.deepEqual(db,old);
  const job=store.draft(state.job);
  store.edit(job,job.tasks[other]).status="success";
  const update={job,result:[other,{title:"New",status:"success"}]};
  fail=true;
  await assert.rejects(store.commit(update),/failed set/);
  assert.deepEqual(db,old);
  assert.equal((await store.state()).job.tasks[other].status,"queued");
  fail=false;
  await store.commit(update);
  store=restart();
  state=await store.state();
  assert.deepEqual(Object.keys(state.job.tasks),[other,key]);
  assert.deepEqual(state.results[key],old[RESULTS][key]);
  assert.deepEqual(state.imported,old[IMPORT]);
  assert.equal(state.results[other].title,"New");
  const next=store.draft(state.job);
  store.edit(next,next.tasks[key]).status="error";
  const retry={job:next,result:[key,{...state.results[key],last_attempt_status:"error"}]};
  fail=true;
  await assert.rejects(store.commit(retry),/failed set/);
  assert.equal((await store.state()).job.tasks[key].status,"success");
  assert.equal((await store.state()).results[key].last_attempt_status,undefined);
  fail=false;
  await store.commit(retry);
  assert.equal(written.filter(k=>k.startsWith("mx_result:")).length,1);
  assert.equal(written.filter(k=>k.startsWith("mx_task:")).length,1);
  assert.ok(!written.some(k=>k.startsWith("mx_order:")));
  store=restart();
  state=await store.state();
  assert.deepEqual(state.results[key].phones,["321"]);
  await store.commit({job:store.draft(state.imported.job)});
  store=restart();
  state=await store.state();
  assert.deepEqual(state.job.tasks[file].rows,[2,8]);
  skipClean=true;
  await store.commit({clear:"base"});
  delete local.getKeys;
  store=restart();
  state=await store.state();
  assert.deepEqual(Object.keys(state.results),[file]);
  assert.equal(state.imported.data,"workbook");
  assert.equal(state.job.tasks[file].status,"success");
  delete db["mx_task:old:"+file];
  await assert.rejects(restart().state(),/Нет записи/);
  console.log("PASS legacy import, atomic failures, restart, isolated reset, interrupted cleanup and missing task");
})().catch(err=>{console.error(err);process.exitCode=1;});
