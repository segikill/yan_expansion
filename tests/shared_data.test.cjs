const assert = require("node:assert/strict");
const legacy = {objects:{a:{title:"Север"}}};
global.chrome = {storage:{local:{async get(){return {maps_export_session_v2: legacy};}}}};
require("../session_log.js");
require("../session_export.js");

(async () => {
  const log = MapsSessionLog;
  for (let i=0; i<2; i++) {
    const restored = log.restoreSession(await log.current());
    assert.equal(restored.objects.a.title, "Север");
    assert.deepEqual(restored.snapshots, []);
    assert.deepEqual(restored.observations, []);
  }
  assert.notEqual(log.emptySession().objects, log.emptySession().objects);
  for (const [lat, lon] of [[0,0], [91,0], [50,-181], ["",45], [50,null], ["bad",50]]) {
    assert.equal(log.validCoordinatePair(lat,lon),null);
    assert.deepEqual(log.normalizeCoordinatePair({lat,lon}),{lat:"",lon:""});
  }
  for (const [lat,lon] of [[0,120],[-45,0],[90,180],[-90,-180]]) {
    assert.deepEqual(log.validCoordinatePair(lat,lon),{lat,lon});
  }
  assert.deepEqual(log.validCoordinatePair(" 50,1 ","127.2"),{lat:50.1,lon:127.2});
  const base={travel_offer:{nightly_price:1234,room:"Стандарт"}};
  const primary=MapsSheet.travelOfferFields(base);
  const detailed=MapsSheet.travelOfferFields(base,{category_data:{fields:{room_characteristics:["Wi-Fi","Балкон"]}}});
  for (const key of Object.keys(primary)) assert.equal(primary[key],detailed[key]);
  assert.equal(MapsSheet.cellValue(detailed["Характеристики номеров"]),"Wi-Fi | Балкон");
  assert.equal(MapsSheet.cellValue(0),0);
  assert.equal(MapsSheet.cellValue(false),false);
  assert.equal(MapsSheet.safeFilePart("Отели/Юг"),"Отели_Юг");
  console.log("PASS legacy sessions, coordinates, travel columns and Excel values");
})().catch(err=>{console.error(err);process.exitCode=1;});
