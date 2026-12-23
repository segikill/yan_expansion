const assert=require("node:assert/strict");
const BASE="maps_export_session_v2", HEAD="maps_export_cursor_v1";
const db={[BASE]:{id:"s",objects:{a:{}},snapshots:[]}};
let baseReads=0, batchReads=0;
function add(seq){
  Object.assign(db,MapsSessionLog.patch("s",seq,{objectKey:"a",coordinates:{lat:seq/10}}));
}
globalThis.chrome={storage:{local:{async get(names){
  if(names===HEAD && db[HEAD].seq<604) add(db[HEAD].seq+1);
  if(Array.isArray(names) && names.includes(BASE))baseReads++;
  else if(Array.isArray(names))batchReads+=names.length;
  return structuredClone(Object.fromEntries([].concat(names).map(k=>[k,db[k]])));
}}}};
require("../session_log.js");
(async()=>{
  for(let i=1;i<=600;i++)add(i);
  const s=await MapsSessionLog.read();
  assert.equal(s.seq,604);
  assert.equal(s.objects.a.lat,60.4);
  assert.equal(baseReads,1);
  assert.equal(batchReads,604);
  console.log("PASS concurrent appends: 1 checkpoint, 604 batches read once");
})().catch(err=>{console.error(err);process.exitCode=1;});
