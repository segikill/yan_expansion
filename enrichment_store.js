// Only the background controller writes these keys, under its serial lock.
(() => {
  "use strict";
  const local = (globalThis.browser || globalThis.chrome).storage.local;
  const JOB = "maps_export_enrichment_job_v1";
  const RESULTS = "maps_export_enrichment_results_v1";
  const IMPORT = "maps_export_enrichment_xlsx_v1";
  const orderKey = id => "mx_order:" + id;
  const taskKey = (id, key) => "mx_task:" + id + ":" + key;
  const scope = key => key.startsWith("xlsx:") ? "xlsx" : "base";
  const prefix = (meta, group) => "mx_result:" + group + ":" + meta[group] + ":";
  const resultKey = (meta, key) => prefix(meta, scope(key)) + key;
  const drafts = new WeakMap();
  let cached;

  async function readRows(names, accept) {
    for (let i = 0; i < names.length; i += 256) {
      const part = names.slice(i, i + 256);
      const rows = await local.get(part);
      for (const name of part) {
        if (!rows[name]) throw Error("Нет записи досбора: " + name);
        accept(name, rows[name]);
      }
    }
  }

  async function hydrate(job) {
    if (!job || job.schema_version !== 2) return job;
    const name = orderKey(job.run_id);
    const order = job.run_id ? (await local.get(name))[name] : [];
    if (!Array.isArray(order) || order.length !== job.totals.total) {
      throw Error("Нарушен порядок сохранённой очереди");
    }
    const tasks = {};
    await readRows(order.map(key => taskKey(job.run_id, key)), (name, task) => {
      if (name !== taskKey(job.run_id, task.object_key) || Object.hasOwn(tasks, task.object_key)) {
        throw Error("Несовпадение ключа задания");
      }
      tasks[task.object_key] = task;
    });
    return { ...job, tasks };
  }

  async function restore() {
    const raw = await local.get([JOB, RESULTS, IMPORT]);
    const job = await hydrate(raw[JOB]);
    const imported = raw[IMPORT];
    if (imported?.job) {
      imported.job = job?.run_id === imported.runId ? job : await hydrate(imported.job);
    }
    const stored = raw[RESULTS] || {};
    if (stored.schema_version !== 2) return { job, imported, results: stored };
    const keys = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
    const results = {};
    for (const group of ["base", "xlsx"]) {
      const start = prefix(stored, group);
      const names = keys.filter(name => name.startsWith(start));
      if (names.length !== stored[group + "Count"]) throw Error("Неполный набор результатов досбора");
      await readRows(names, (name, row) => { results[name.slice(start.length)] = row; });
    }
    return { job, imported, results, meta: stored };
  }

  function state() {
    return cached ||= restore().catch(error => { cached = undefined; throw error; });
  }

  // Readers share task records. Copy only the tasks modified in this operation.
  function draft(job) {
    if (!job) return job;
    const { tasks, ...summary } = job;
    return { ...structuredClone(summary), tasks };
  }

  function edit(job, task) {
    if (!task) return task;
    let changes = drafts.get(job);
    if (!changes) {
      changes = new Set();
      drafts.set(job, changes);
      job.tasks = { ...job.tasks };
    }
    const key = task.object_key;
    if (!changes.has(key)) {
      job.tasks[key] = { ...task };
      changes.add(key);
    }
    return job.tasks[key];
  }

  function pack(job, patch, initial) {
    const { tasks, ...summary } = job;
    if (job.run_id) {
      const keys = initial ? Object.keys(tasks) : drafts.get(job) || [];
      if (initial) patch[orderKey(job.run_id)] = keys;
      for (const key of keys) patch[taskKey(job.run_id, key)] = tasks[key];
    }
    return { ...summary, schema_version: 2 };
  }

  async function commit(change) {
    const before = await state();
    const patch = { ...change.extra };
    const obsolete = [];
    let results = before.results;
    const meta = before.meta ? { ...before.meta } :
      { schema_version: 2, base: 0, xlsx: 0, baseCount: 0, xlsxCount: 0 };
    if (change.clear) {
      const group = change.clear;
      results = {};
      for (const [key, row] of Object.entries(before.results)) {
        if (scope(key) !== group) results[key] = row;
        else if (before.meta) obsolete.push(resultKey(meta, key));
      }
      meta[group]++;
      meta[group + "Count"] = 0;
    }
    if (!before.meta) {
      for (const [key, row] of Object.entries(results)) {
        patch[resultKey(meta, key)] = row;
        meta[scope(key) + "Count"]++;
      }
    }
    if (change.result) {
      const [key, row] = change.result;
      if (!Object.hasOwn(results, key)) meta[scope(key) + "Count"]++;
      patch[resultKey(meta, key)] = row;
    }
    if (!before.meta || change.clear || change.result) patch[RESULTS] = meta;

    let imported = Object.hasOwn(change, "imported") ? change.imported : before.imported;
    const job = change.job || before.job;
    const previous = [before.job, before.imported?.job].filter(Boolean);
    const isNew = j => !previous.some(old => old.run_id === j.run_id && old.schema_version === 2);
    if (change.job) patch[JOB] = pack(job, patch, isNew(job));
    if (Object.hasOwn(change, "imported")) {
      patch[IMPORT] = imported?.job
        ? { ...imported, job: pack(imported.job, patch, isNew(imported.job)) } : imported;
    }
    if (job?.source === "xlsx" && imported?.job && imported.runId === job.run_id) {
      imported = { ...imported, job };
    }
    for (const old of previous) {
      if (old.schema_version !== 2 || !old.run_id || old.run_id === job?.run_id ||
          old.run_id === imported?.job?.run_id) continue;
      obsolete.push(orderKey(old.run_id));
      for (const key of Object.keys(old.tasks)) obsolete.push(taskKey(old.run_id, key));
    }

    // Publish the new generation before removing unreachable records.
    await local.set(patch);
    if (change.job) job.schema_version = 2;
    if (change.result) results[change.result[0]] = change.result[1];
    cached = Promise.resolve({ job, results, imported, meta });
    if (obsolete.length) await local.remove([...new Set(obsolete)]).catch(() => {});
  }

  globalThis.MapsEnrichmentStore = { state, draft, edit, commit };
})();
