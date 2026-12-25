const assert=require("node:assert/strict");
const BASE="maps_export_session_v2", RESULTS="maps_export_enrichment_results_v1", JOB="maps_export_enrichment_job_v1";
const n=Number(process.argv[2]);
const db={[BASE]:{id:"s",objects:{},snapshots:[]},[RESULTS]:{}};
for(let i=100000;i<100000+n;i++){
  const key="yandex:"+i;
  db[BASE].objects[key]={source:"yandex",org_id:String(i),url:"https://yandex.ru/maps/org/"+i+"/",title:"Hotel "+i};
  if(i>100000) db[RESULTS][key]={status:"success",title:"Hotel "+i,description:"x".repeat(1024)};
}
db.maps_export_cursor_v1={id:"s",seq:0};
const events=[];
const size=obj=>Buffer.byteLength(JSON.stringify(obj??null));
let listener,url;
const event={addListener(){}};
global.chrome={
 storage:{local:{async getKeys(){return Object.keys(db)},async get(names){
    const keys=[].concat(names);
    for(const k of keys)events.push(["read",k,size(db[k])]);
    return structuredClone(Object.fromEntries(keys.map(k=>[k,db[k]])));
  },async set(values){
    for(const k of Object.keys(values))events.push(["write",k,size(values[k])]);
    Object.assign(db,structuredClone(values));
  }}},
 runtime:{getURL:name=>"chrome-extension://test/"+name,onMessage:{addListener(cb){listener=cb}}},
 tabs:{onUpdated:event,onRemoved:event,async create(){return {id:1}},async update(id,opt){url=opt.url},async sendMessage(id,m){return {ok:true,result:{org_id:m.org_id,source:"yandex",title:"New",description:"x".repeat(1024)}}},async remove(){}},
 alarms:{onAlarm:event,async create(){},async clear(){}},windows:{onRemoved:event}
};
const root=process.argv[3] || "..";
const path=require("node:path");
function boot(){
  for (const name of ["session_log.js","enrichment_store.js","worker_manager.js","background.js"]) {
    const file=path.resolve(__dirname,root,name);
    if (!require("node:fs").existsSync(file)) continue;
    delete require.cache[file];
    require(file);
  }
}
boot();
function measure(){
  const stats={read:0,write:0};
  for(const [op,key,bytes] of events) stats[op]+=bytes;
  events.length=0;
  return stats;
}
function call(type,args={},sender={}){return new Promise(resolve=>listener({type,...args},sender,resolve));}
(async()=>{
 const start=await call("ENRICHMENT_START",{options:{workers:1,scope:"all",source:"yandex"}});
 assert.ok(start.ok,start.error);
 assert.equal(db[JOB].totals.total,n);
 const launch=measure();
 const reply=await call("ENRICHMENT_WORKER_READY",{url},{tab:{id:1},url});
 assert.ok(reply.ok,reply.error);
 assert.equal(db[JOB].totals.success,1);
 const cycle=measure();
 if (db[JOB].schema_version===2) {
   assert.equal(db[RESULTS].baseCount,n);
   assert.ok(cycle.write<50000);
   assert.ok(!db[JOB].tasks);
 } else assert.equal(Object.keys(db[RESULTS]).length,n);
 boot();
 const state=await call("ENRICHMENT_GET_STATE");
 assert.ok(state.ok,state.error);
 assert.equal(state.saved_counts.yandex,n);
 assert.equal(Object.keys(state.job.tasks).length,n);
 assert.equal(state.job.totals.success,1);
 assert.equal(state.job.totals.active,1);
 const results=await call("ENRICHMENT_GET_RESULTS");
 assert.equal(results.results["yandex:100000"].title,"New");
 assert.equal(results.results["yandex:100001"].description.length,1024);
 console.log(JSON.stringify({n,root,launch,cycle,restart:measure()}));
})().catch(e=>{console.error(e);process.exitCode=1});
