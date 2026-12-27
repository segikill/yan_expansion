// The pre-existing v2 record is a checkpoint. Only write the new batch and
// its cursor together. A reader never needs to modify the checkpoint.
(() => {
  if (globalThis.MapsSessionLog) return;
  const api = globalThis.browser || globalThis.chrome;
  const BASE = "maps_export_session_v2", HEAD = "maps_export_cursor_v1";
  const key = (id,n) => "maps_export_batch_"+id+"_"+n;
  const keys = head => Array.from({length:head?.seq || 0},(_,i)=>key(head.id,i+1));

  const BASE_COLS = [
    "org_id", "title", "rating", "reviews",
    "categories_all", "address",
    "photos_count", "lat", "lon",
    "url", "scraped_at"
  ];

  function emptySession() {
    const now = new Date().toISOString();
    return { id: `session_${Date.now()}`, version: 2, created_at: now, updated_at: now,
      objects: {}, snapshots: [], observations: [] };
  }

  function restoreSession(state) {
    if (!state || typeof state !== 'object') return emptySession();
    return { ...emptySession(), ...state, objects: state.objects || {},
      snapshots: Array.isArray(state.snapshots) ? state.snapshots : [],
      observations: Array.isArray(state.observations) ? state.observations : [] };
  }

  function validCoordinatePair(latValue, lonValue) {
    const latitude = String(latValue ?? "").trim().replace(",", ".");
    const longitude = String(lonValue ?? "").trim().replace(",", ".");
    if (!latitude || !longitude) return null;
    const lat = Number(latitude);
    const lon = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (!lat && !lon)) return null;
    return { lat, lon };
  }

  function normalizeCoordinatePair(row) {
    return validCoordinatePair(row?.lat, row?.lon) || { lat: "", lon: "" };
  }

  function mergeObject(oldObj, newObj, snapshot) {
    const merged = { ...oldObj };

    for (const key of BASE_COLS) {
      if (key === "lat" || key === "lon") continue;
      const v = newObj[key];
      if (v !== "" && v != null) merged[key] = v;
    }

    const point = normalizeCoordinatePair(newObj);
    Object.assign(merged, point.lat === "" ? normalizeCoordinatePair(oldObj) : point);
    if (newObj.travel_offer) merged.travel_offer = newObj.travel_offer;
    if (newObj.room_count) merged.room_count = newObj.room_count;
    merged.source = oldObj.source || newObj.source;
    merged.last_snapshot_id = snapshot.snapshot_id;
    merged.last_seen_at = snapshot.created_at;
    merged.seen_count = Number(oldObj.seen_count || 0) + 1;

    const ids = Array.isArray(oldObj.snapshot_ids)
      ? oldObj.snapshot_ids
      : String(oldObj.snapshot_ids || "").split(" | ").filter(Boolean);
    ids.push(snapshot.snapshot_id);
    merged.snapshot_ids = ids;

    return merged;
  }



  function apply(session, batch) {
    if (session.id !== batch.id || (session.seq || 0)+1 !== batch.seq) return false;
    if (batch.snapshot) {
      const {snapshot,rows} = batch;
      const source = snapshot.source;
      snapshot.added_count = snapshot.duplicate_count = 0;
      for (const row of rows) {
        const key = row.object_key;
        if (!key) continue;

        if (!session.objects[key]) {
          session.objects[key] = {
            ...row,
            object_key: key,
            source,
            first_snapshot_id: snapshot.snapshot_id,
            last_snapshot_id: snapshot.snapshot_id,
            snapshot_ids: [snapshot.snapshot_id],
            seen_count: 1,
            first_seen_at: snapshot.created_at,
            last_seen_at: snapshot.created_at
          };
          snapshot.added_count++;
        } else {
          session.objects[key] = mergeObject(session.objects[key], row, snapshot);
          snapshot.duplicate_count++;
        }

        session.observations.push({
          snapshot_id: snapshot.snapshot_id,
          snapshot_index: snapshot.snapshot_index,
          object_key: key,
          source,
          org_id: row.org_id || "",
          title: row.title || "",
          lat: row.lat ?? "",
          lon: row.lon ?? "",
          url: row.url || "",
          seen_at: snapshot.created_at
        });
      }
      session.snapshots.push(snapshot);
    } else if (batch.coordinates && session.objects[batch.objectKey]) {
      Object.assign(session.objects[batch.objectKey],batch.coordinates);
    }
    session.seq = batch.seq;
    session.updated_at = batch.updated_at;
    return true;
  }

  let cached;
  async function current() {
    // For the background controller only. Follow appended batches without
    // repeatedly replaying the entire history for dashboard progress.
    const head=(await api.storage.local.get(HEAD))[HEAD];
    if (cached && head && head.id===cached.id && head.seq===(cached.seq||0)) return cached;
    if (cached && head && head.id===cached.id && head.seq>(cached.seq||0)) {
      const session = cached;
      session.observations ||= [];
      if (await applyThrough(session,head.seq)) return session;
    }
    cached=await read();
    return cached;
  }
  async function applyThrough(session,target) {
    // Keep at most 96 batches in flight. Consume in journal order even when
    // the second read finishes first. Small tails still use a single read.
    const start=(session.seq || 0)+1;
    const size=48;
    async function fetchPart(first) {
      const part=Array.from({length:Math.min(size,target-first+1)},(_,i)=>key(session.id,first+i));
      try {
        return {part,stored:await api.storage.local.get(part)};
      } catch (error) {
        // A missing earlier batch can abandon this speculative read.
        return {error};
      }
    }
    let pending;
    try {
      for(let first=start;first<=target;first+=size) {
        const current=pending || fetchPart(first);
        pending=first+size<=target ? fetchPart(first+size) : null;
        const result=await current;
        if ("error" in result) throw result.error;
        const {part,stored}=result;
        for(let i=0;i<part.length;i++){
          if (first+i <= session.seq) continue;
          const batch=stored[part[i]];
          if (!batch || !apply(session,batch)) return false;
        }
      }
    } finally {
      // Drain an outstanding read before retrying a failed or stale session.
      if (pending) await pending;
    }
    return true;
  }

  async function read() {
    for(let attempt=0;attempt<3;attempt++){
      const state=await api.storage.local.get([BASE,HEAD]);
      const session=state[BASE], head=state[HEAD];
      if (!session || !head?.seq) return session;
      if (head.id!==session.id) throw Error("Несовпадение версии сессии");
      session.observations ||= [];
      // Appends do not change earlier batches. Catch up only the tail
      // if another tab keeps saving while the checkpoint is being read.
      let target=head.seq;
      while (true) {
        if (!await applyThrough(session,target)) break;
        const latest=(await api.storage.local.get(HEAD))[HEAD];
        if (latest?.id!==head.id || latest.seq<target) break;
        if (latest.seq===target) return session;
        target=latest.seq;
      }
    }
    throw new Error("Сессия изменилась во время загрузки. Повторите чтение.");
  }

  function patch(id,seq,changes) {
    const batch={...changes,id,seq,updated_at:new Date().toISOString()};
    return {[HEAD]:{id,seq},[key(id,seq)]:batch};
  }

  // Called inside the service worker's serial queue.
  async function append(message) {
    let head=(await api.storage.local.get(HEAD))[HEAD];
    if (!head) {
      // An existing v2 session has no cursor. Resets always install a new
      // cursor under the same lock, so never re-read a multi-MB checkpoint.
      if (!(await api.storage.local.getBytesInUse(BASE))) return {ok:false,conflict:true};
      head={id:message.id,seq:0};
    }
    if (!head.id || head.id!==message.id || head.seq!==message.seq)
      return {ok:false, conflict:true};
    const values=patch(head.id,head.seq+1,{snapshot:message.snapshot,rows:message.rows});
    await api.storage.local.set(values);
    return {ok:true,updated_at:values[key(head.id,head.seq+1)].updated_at};
  }

  async function reset(fresh) {
    cached=undefined;
    const previous=(await api.storage.local.get(HEAD))[HEAD];
    await api.storage.local.set({[BASE]:fresh,[HEAD]:{id:fresh.id,seq:0}});
    if(previous?.seq) await api.storage.local.remove(keys(previous));
    return {ok:true};
  }
  globalThis.MapsSessionLog={emptySession,restoreSession,validCoordinatePair,normalizeCoordinatePair,HEAD,key,read,current,patch,append,reset,apply};
})();
