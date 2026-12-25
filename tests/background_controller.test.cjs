"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SESSION_KEY = "maps_export_session_v2";
const JOB_KEY = "maps_export_enrichment_job_v1";
const RESULTS_KEY = "maps_export_enrichment_results_v1";
const storage = {
  [SESSION_KEY]: {
    objects: {
      "yandex:1234567890": {
        object_key: "yandex:1234567890",
        source: "yandex",
        org_id: "1234567890",
        title: "\u0422\u0435\u0441\u0442\u043e\u0432\u0430\u044f \u043e\u0440\u0433\u0430\u043d\u0438\u0437\u0430\u0446\u0438\u044f",
        url: "https://yandex.ru/maps/org/test/1234567890/"
      }
    },
    snapshots: [],
    observations: []
  }
};

let runtimeMessageHandler;
let tabsUpdatedHandler;
let nextTabId = 10;
let nextWindowId = 10;
const tabs = new Map();
let parseCalls = 0;
let parseGate;
let workerResponse = {
  ok: true,
  status: "success",
  result: {
    schema_version: 1,
    parser_version: "test",
    org_id: "1234567890",
    title: "\u0422\u0435\u0441\u0442\u043e\u0432\u0430\u044f \u043e\u0440\u0433\u0430\u043d\u0438\u0437\u0430\u0446\u0438\u044f",
    enriched_at: new Date().toISOString()
  }
};

const windowCreates = [];
const windowUpdates = [];
const removedWindows = [];
const event = () => ({ addListener() {} });
const browser = {
  runtime: {
    getURL: (name) => `chrome-extension://test/${name}`,
    onMessage: { addListener(handler) { runtimeMessageHandler = handler; } },
    onStartup: event(),
    onInstalled: event()
  },
  storage: {
    local: {
      async get(key) { return Object.fromEntries([].concat(key).map(k => [k, storage[k]])); },
      async getKeys() { return Object.keys(storage); },
      async remove(keys) { for (const k of keys) delete storage[k]; },
      async set(patch) { Object.assign(storage, structuredClone(patch)); }
    }
  },
  alarms: {
    onAlarm: event(),
    async create() {},
    async clear() { return true; }
  },
  windows: {
    onRemoved: event(),
    async getAll() { return Promise.all([...new Set([...tabs.values()].map((tab) => tab.windowId))].map((id) => this.get(id))); },
    async get(id) {
      if (removedWindows.includes(id) && ![...tabs.values()].some((tab) => tab.windowId === id)) throw new Error('No window');
      return { id, type: "normal", tabs: [...tabs.values()].filter((tab) => tab.windowId === id) };
    },
    async getLastFocused() { return { id: -1 }; },
    async create(properties) {
      windowCreates.push(properties);
      if (properties.type === "popup") throw new Error("Popup unsupported");
      if (properties.url) {
        const windowId = properties.url.endsWith("/worker-start.html") ? nextWindowId++ : 3;
        const tab = { id: nextTabId++, windowId, url: properties.url };
        tabs.set(tab.id, tab);
        return { id: windowId, tabs: [tab] };
      }
      tabs.get(properties.tabId).windowId = 2;
      return { id: 2 };
    },
    async update(id, properties) { windowUpdates.push({ id, properties }); },
    async remove(id) {
      removedWindows.push(id);
      for (const [tabId, tab] of tabs) if (tab.windowId === id) tabs.delete(tabId);
    }
  },
  tabs: {
    onUpdated: { addListener(handler) { tabsUpdatedHandler = handler; } },
    onRemoved: event(),
    async create(properties) {
      const tab = { id: nextTabId++, windowId: 1, ...properties };
      tabs.set(tab.id, tab);
      return tab;
    },
    async get(tabId) {
      if (!tabs.has(tabId)) throw new Error("No tab");
      return tabs.get(tabId);
    },
    async update(tabId, properties) {
      const tab = { ...tabs.get(tabId), ...properties };
      tabs.set(tabId, tab);
      return tab;
    },
    async sendMessage() {
      parseCalls++;
      await parseGate;
      return structuredClone(workerResponse);
    },
    async remove(tabIds) {
      for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) tabs.delete(tabId);
    },
    async query({ windowId } = {}) { return [...tabs.values()].filter((tab) => windowId == null || tab.windowId === windowId); }
  }
};

const context = vm.createContext({
  browser,
  chrome: undefined,
  console,
  Date,
  Math,
  Object,
  Promise,
  Set,
  URL,
  setTimeout,
  clearTimeout,
  structuredClone
});
context.globalThis = context;

vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "session_log.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "enrichment_store.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "worker_manager.js"), "utf8"), context);
function storedJob() {
  const summary=storage[JOB_KEY];
  const order=storage["mx_order:"+summary.run_id] || [];
  return {...summary, tasks:Object.fromEntries(order.map(key=>[key,storage["mx_task:"+summary.run_id+":"+key]]))};
}
function storedResults() {
  return Object.fromEntries(Object.entries(storage).filter(([k])=>k.startsWith("mx_result:"))
    .map(([k,v])=>[k.split(":").slice(3).join(":"),v]));
}
const backgroundPath = path.join(__dirname, "..", "background.js");
vm.runInContext(fs.readFileSync(backgroundPath, "utf8"), context, { filename: backgroundPath });

function message(message, sender = {}) {
  if (message.type === "ENRICHMENT_WORKER_READY") {
    sender = { url: tabs.get(sender.tab.id)?.url, ...sender };
  }
  return new Promise((resolve) => {
    const keepChannel = runtimeMessageHandler(message, sender, resolve);
    assert.equal(keepChannel, true);
  });
}

async function waitForJob(status) {
  const deadline = Date.now() + 2000;
  while (storage[JOB_KEY].status !== status && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(storage[JOB_KEY].status, status);
}

(async () => {
  const start = await message({
    type: "ENRICHMENT_START",
    options: { scope: "unprocessed", workers: 1, timeout_ms: 10000, max_attempts: 2, delay_ms: 300 }
  });
  assert.equal(start.ok, true);
  assert.equal(storage[JOB_KEY].status, "running");
  assert.equal(storage[JOB_KEY].totals.total, 1);
  assert.equal(storage[JOB_KEY].totals.active, 1);

  const workerTabId = storage[JOB_KEY].workers[0].tab_id;
  assert.equal(tabs.get(workerTabId).url, "https://yandex.ru/maps/org/object/1234567890/");
  const arrange = {
    type: "ENRICHMENT_ARRANGE_WINDOWS",
    area: { left: 0, top: 0, width: 1200, height: 800 }
  };
  const dashboard = { url: browser.runtime.getURL("enrichment.html") };
  const arrangement = await message(arrange, dashboard);
  assert.equal(arrangement.arranged, 1);
  assert.equal(arrangement.skipped, 0);
  assert.deepEqual(windowCreates.map(({ type }) => type), ["popup", "normal"]);
  assert.equal(windowCreates[1].tabId, workerTabId);
  assert.equal(storage[JOB_KEY].workers[0].tab_id, workerTabId);
  assert.equal((await message(arrange, dashboard)).arranged, 1);
  assert.equal(windowCreates.length, 2);
  assert.equal(windowUpdates.at(-1).id, 2);
  const withSummary = await message({ ...arrange, with_summary: true }, dashboard);
  assert.equal(withSummary.summary_opened, true);
  assert.equal(withSummary.arranged, 1);
  assert.equal(windowCreates.at(-1).url, browser.runtime.getURL("enrichment-summary.html"));
  assert.equal(windowCreates.at(-1).type, "normal");
  assert.equal(windowCreates.at(-1).tabId, undefined);
  const summaryFixture = [...tabs.values()].find((tab) => tab.windowId === 3);
  delete summaryFixture.url;
  const createsBeforeReuse = windowCreates.length;
  const updatesBeforeReuse = windowUpdates.length;
  assert.equal((await message({ ...arrange, with_summary: true }, dashboard)).summary_opened, true);
  assert.equal(windowCreates.length, createsBeforeReuse);
  const summaryUpdates = windowUpdates.slice(updatesBeforeReuse).filter(({ id }) => id === summaryFixture.windowId);
  assert.deepEqual(summaryUpdates.map(({ properties }) => ({ ...properties })), [{ focused: true }]);

  let releaseParse;
  parseGate = new Promise((resolve) => { releaseParse = resolve; });
  const ready = { type: "ENRICHMENT_WORKER_READY" };
  const sender = { tab: { id: workerTabId } };
  const firstParse = message(ready, sender);
  await message(ready, sender);
  assert.equal(parseCalls, 1);
  releaseParse();
  await firstParse;
  parseGate = undefined;

  const deadline = Date.now() + 2000;
  while (storage[JOB_KEY].status !== "completed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  assert.equal(storage[JOB_KEY].status, "completed");
  assert.equal(storage[JOB_KEY].totals.success, 1);
  assert.equal(storedResults()["yandex:1234567890"].status, "success");

  const originalResponse = workerResponse;
  const savedDetails = structuredClone(storedResults()["yandex:1234567890"]);
  workerResponse = { ok: false, error: "Timed out" };
  const repeatOptions = { scope: "all", workers: 1, max_attempts: 1 };
  assert.equal((await message({ type: "ENRICHMENT_START", options: repeatOptions })).ok, true);
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.yandex, 1);
  assert.equal(storage[JOB_KEY].totals.success, 0);
  tabsUpdatedHandler(storage[JOB_KEY].workers[0].tab_id, { status: "complete" }, tabs.get(storage[JOB_KEY].workers[0].tab_id));
  await waitForJob("completed");
  assert.equal(storage[JOB_KEY].totals.error, 1);
  assert.deepEqual(storedResults()["yandex:1234567890"], {
    ...savedDetails, last_attempt_status: "error", last_attempt_error: "Timed out"
  });
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.yandex, 1);

  workerResponse = originalResponse;
  assert.equal((await message({ type: "ENRICHMENT_START", options: { ...repeatOptions, scope: "errors" } })).ok, true);
  assert.equal((await message(arrange, dashboard)).arranged, 1);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  assert.deepEqual(removedWindows, [2, 3]);
  assert.ok(Date.parse(storage[JOB_KEY].completed_at));
  assert.equal(storage[JOB_KEY].status, "stopped");
  assert.equal(storedResults()["yandex:1234567890"].title, savedDetails.title);
  assert.equal((await message({ type: "ENRICHMENT_RESUME" })).ok, true);
  tabsUpdatedHandler(storage[JOB_KEY].workers[0].tab_id, { status: "complete" }, tabs.get(storage[JOB_KEY].workers[0].tab_id));
  await waitForJob("completed");
  assert.equal(storage[JOB_KEY].totals.success, 1);
  assert.deepEqual(storedResults()["yandex:1234567890"], savedDetails);

  const fileOptions = {
    ...repeatOptions,
    workbook: { data: "fixture", name: "hotels.xlsx", sheet: "Hotels", column: 0 },
    links: [
      { row: 1, url: "https://yandex.ru/maps/org/1234567890/" },
      { row: 2, url: "https://yandex.ru/maps/org/test/1234567890/" }
    ]
  };
  assert.equal((await message({ type: "ENRICHMENT_START", options: fileOptions })).ok, true);
  tabsUpdatedHandler(storage[JOB_KEY].workers[0].tab_id, { status: "complete" }, tabs.get(storage[JOB_KEY].workers[0].tab_id));
  await waitForJob("completed");
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.xlsx, 1);
  assert.deepEqual(Array.from(Object.values(storedJob().tasks)[0].rows), [1, 2]);
  const fileRun = storage[JOB_KEY].run_id;
  assert.equal((await message({ type: "ENRICHMENT_START", options: fileOptions })).ok, false);
  assert.equal(storage[JOB_KEY].run_id, fileRun);
  const fileResults = (await message({ type: "ENRICHMENT_GET_RESULTS", imported: true })).results;
  assert.equal((await message({ type: "ENRICHMENT_START", options: repeatOptions })).ok, true);
  let state = await message({ type: "ENRICHMENT_GET_STATE" });
  assert.equal(state.xlsx_queue.status, "completed");
  assert.equal(state.saved_counts.xlsx, 1);
  assert.deepEqual((await message({ type: "ENRICHMENT_GET_RESULTS", imported: true })).results, fileResults);
  assert.equal((await message({ type: "ENRICHMENT_RESUME", source: "xlsx" })).ok, false);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.xlsx, 1);
  assert.equal((await message({ type: "ENRICHMENT_START", options: { ...fileOptions, restartWorkbook: true } })).ok, true);
  assert.notEqual(storage[JOB_KEY].run_id, fileRun);
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.xlsx, 0);
  assert.deepEqual(storedResults()["yandex:1234567890"], savedDetails);
  const pendingFileRun = storage[JOB_KEY].run_id;
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  assert.equal((await message({ type: "ENRICHMENT_START", options: repeatOptions })).ok, true);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  assert.equal((await message({ type: "ENRICHMENT_RESUME", source: "xlsx" })).ok, true);
  assert.equal(storage[JOB_KEY].run_id, pendingFileRun);
  assert.equal(storage[JOB_KEY].totals.active, 1);
  assert.equal((await message({ type: "ENRICHMENT_FORCE_RESET", importOnly: true })).ok, true);

  storage[SESSION_KEY].objects = {
    "yandex:9876543210": {
      object_key: "yandex:9876543210",
      source: "yandex",
      org_id: "",
      title: "\u041e\u0433\u0440\u0430\u043d\u0438\u0447\u0435\u043d\u043d\u0430\u044f \u043a\u0430\u0440\u0442\u043e\u0447\u043a\u0430",
      url: "https://yandex.ru/maps/36/stavropol/?mode=whatshere&whatshere%5Buri%5D=ymapsbm1%3A%2F%2Forg%3Foid%3D9876543210"
    }
  };
  workerResponse = {
    ok: false,
    status: "rate_limited",
    error: "\u042f\u043d\u0434\u0435\u043a\u0441 \u0432\u0440\u0435\u043c\u0435\u043d\u043d\u043e \u043e\u0433\u0440\u0430\u043d\u0438\u0447\u0438\u043b \u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0443 \u0441\u0442\u0440\u0430\u043d\u0438\u0446"
  };
  const limitedStart = await message({
    type: "ENRICHMENT_START",
    options: { scope: "all", workers: 1, timeout_ms: 10000, max_attempts: 2, delay_ms: 300 }
  });
  assert.equal(limitedStart.ok, true);
  const limitedTabId = storage[JOB_KEY].workers[0].tab_id;
  assert.equal(tabs.get(limitedTabId).url, "https://yandex.ru/maps/org/object/9876543210/");
  tabsUpdatedHandler(limitedTabId, { status: "complete" }, tabs.get(limitedTabId));

  const limitedDeadline = Date.now() + 2000;
  while (storage[JOB_KEY].status !== "blocked" && Date.now() < limitedDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(storage[JOB_KEY].status, "blocked");
  assert.equal(storage[JOB_KEY].totals.rate_limited, 1);
  assert.equal(storedResults()["yandex:9876543210"].status, "rate_limited");

  workerResponse = { ok: false, status: "captcha" };
  assert.equal((await message({ type: "ENRICHMENT_RETRY_ERRORS" })).ok, true);
  assert.equal(storage[JOB_KEY].totals.active, 1);
  tabsUpdatedHandler(limitedTabId, { status: "complete" }, tabs.get(limitedTabId));
  await waitForJob("blocked");
  assert.equal(storage[JOB_KEY].totals.captcha, 1);
  workerResponse = { ok: false, status: "rate_limited" };
  assert.equal((await message({ type: "ENRICHMENT_RETRY_ERRORS" })).ok, true);
  assert.equal(storage[JOB_KEY].totals.active, 1);
  tabsUpdatedHandler(limitedTabId, { status: "complete" }, tabs.get(limitedTabId));
  await waitForJob("blocked");

  const blockedReset = await message({ type: "ENRICHMENT_FORCE_RESET" });
  assert.equal(blockedReset.ok, true);
  assert.equal(storage[JOB_KEY].status, "idle");
  assert.equal(Object.keys(storedJob().tasks).length, 0);
  assert.equal(Object.keys(storedResults()).length, 0);
  assert.equal(tabs.has(limitedTabId), false);

  const restarted = await message({
    type: "ENRICHMENT_START",
    options: { scope: "unprocessed", workers: 1, timeout_ms: 10000, max_attempts: 2, delay_ms: 300 }
  });
  assert.equal(restarted.ok, true);
  assert.equal(storage[JOB_KEY].totals.total, 1);
  const restartedTabId = storage[JOB_KEY].workers[0].tab_id;
  assert.equal(tabs.has(restartedTabId), true);

  const runningReset = await message({ type: "ENRICHMENT_FORCE_RESET" });
  assert.equal(runningReset.ok, true);
  assert.equal(storage[JOB_KEY].status, "idle");
  assert.equal(Object.keys(storedResults()).length, 0);
  assert.equal(tabs.has(restartedTabId), false);

  storage[SESSION_KEY].objects = {
    "2gis:70000001090062896": {
      object_key: "2gis:70000001090062896",
      source: "2gis",
      org_id: "70000001090062896",
      title: "Дружба",
      url: "https://2gis.ru/blagoveshensk/firm/70000001090062896"
    }
  };
  workerResponse = {
    ok: true,
    status: "success",
    result: {
      source: "2gis",
      org_id: "70000001090062896",
      title: "Дружба",
      lat: "50.258103",
      lon: "127.524379",
      enriched_at: new Date().toISOString()
    }
  };
  const gisStart = await message({
    type: "ENRICHMENT_START",
    options: { source: "2gis", scope: "all", workers: 1, timeout_ms: 10000, max_attempts: 2, delay_ms: 300 }
  });
  assert.equal(gisStart.ok, true);
  assert.equal(storage[JOB_KEY].source, "2gis");
  const gisTabId = storage[JOB_KEY].workers[0].tab_id;
  assert.equal(tabs.get(gisTabId).url, "https://2gis.ru/blagoveshensk/firm/70000001090062896/tab/info");
  tabsUpdatedHandler(gisTabId, { status: "complete" }, tabs.get(gisTabId));
  const gisDeadline = Date.now() + 2000;
  while (storage[JOB_KEY].status !== "completed" && Date.now() < gisDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(storage[JOB_KEY].totals.success, 1);
  assert.equal(storage[SESSION_KEY].objects["2gis:70000001090062896"].lat, "50.258103");
  assert.equal(storage[SESSION_KEY].objects["2gis:70000001090062896"].lon, "127.524379");

  const dashboardOpen = await message(
    { type: "OPEN_ENRICHMENT" },
    { tab: { id: 777, index: 3, windowId: 9 } }
  );
  assert.equal(dashboardOpen.ok, true);
  const dashboardTab = tabs.get(dashboardOpen.tab_id);
  assert.equal(dashboardTab.url, "chrome-extension://test/enrichment.html");
  assert.equal(dashboardTab.active, true);
  assert.equal(dashboardTab.windowId, 9);
  assert.equal(dashboardTab.index, 4);
  const links = Array.from({ length: 9 }, (_, row) => ({
    row, url: `https://yandex.ru/maps/org/test/${1234567890 + row}/`
  }));
  const startWindows = windowCreates.length;
  const batched = await message({
    type: "ENRICHMENT_START",
    area: { left: 0, top: 0, width: 1920, height: 1080 },
    options: {
      ...fileOptions, workers: 16, restartWorkbook: true,
      links: [...links, { ...links[0], row: 9 }]
    }
  }, dashboard);
  assert.equal(batched.ok, true);
  assert.equal(batched.layout_error, "");
  const workWindows = windowCreates.slice(startWindows, startWindows + 3);
  assert.equal(new Set(workWindows.map(w => w.left)).size, 3);
  for (const w of workWindows) {
    assert.equal(w.width, 800);
    assert.equal(w.height, 700);
    assert.ok(w.left >= 0 && w.left + w.width <= 1920 && w.top >= 0 && w.top + w.height <= 1080);
  }
  assert.equal(storage[JOB_KEY].workers.length, 12);
  assert.equal(batched.layout.working_window_ids.length, 3);
  assert.equal(storage[JOB_KEY].totals.total, 9);
  assert.equal(storage[JOB_KEY].totals.active, 4);
  const batchDeadline = Date.now() + 2200;
  while (storage[JOB_KEY].totals.active < 9 && Date.now() < batchDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const assignments = storage[JOB_KEY].journal.filter(({ type }) => type === "assigned");
  assert.equal(assignments.length, 9);
  const groupedCounts = batched.layout.working_window_ids.map((windowId) =>
    storage[JOB_KEY].workers.filter(({ tab_id }) => tabs.get(tab_id)?.windowId === windowId).length
  );
  assert.deepEqual(Array.from(groupedCounts), [4, 4, 1]);
  for (const [index, windowId] of batched.layout.working_window_ids.entries()) {
    const group = await browser.tabs.query({ windowId });
    assert.equal(group.length, groupedCounts[index]);
    assert.ok(group.every((tab) => tab.url.startsWith("https://yandex.ru/maps/")));
  }
  assert.equal(new Set(assignments.map(({ object_key }) => object_key)).size, 9);
  assert.equal(new Set(assignments.map(({ worker_id }) => worker_id)).size, 9);
  assert.ok(Date.parse(assignments[4].at) - Date.parse(assignments[0].at) >= 400);
  assert.ok(Date.parse(assignments[8].at) - Date.parse(assignments[4].at) >= 400);
  workerResponse = {ok:true, result:{title:"Batch"}, timings:{page_load_ms:100,features_ms:20}};
  const firstWorker = storage[JOB_KEY].workers.find(({ current_object_key }) => current_object_key);
  await message({ type: "ENRICHMENT_WORKER_READY" }, { tab: { id: firstWorker.tab_id } });
  const summary = await message({ type: "ENRICHMENT_GET_SUMMARY" });
  const saved = storage[JOB_KEY].journal.find(({ type }) => type === "saved");
  assert.equal(summary.job.last_saved_at, saved.at);
  assert.deepEqual(saved.timings, { page_load_ms: 100, features_ms: 20, activation_wait_ms: null });
  assert.equal(summary.job.totals.success, 1);
  const summaryTab = [...tabs.values()].find(({ windowId }) => windowId === batched.layout.summary_window_id);
  tabs.delete(summaryTab.id);
  await waitForJob("paused");
  assert.match(storage[JOB_KEY].pause_reason, /Сводка закрыта/);
  const benchArea = { left: 0, top: 0, width: 1920, height: 1080 };
  const reopened = await message({ type: "ENRICHMENT_RESUME", source: "xlsx", area: benchArea }, dashboard);
  assert.equal(reopened.ok, true);
  assert.equal(reopened.layout_error, "");
  assert.deepEqual(reopened.layout.working_window_ids, batched.layout.working_window_ids);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  assert.equal(batched.layout.working_window_ids.every((id) => removedWindows.includes(id)), true);
  const compactStart = windowCreates.length;
  const compact = await message({
    type: "ENRICHMENT_RESUME", source: "xlsx",
    area: { left: 0, top: 0, width: 400, height: 250 }
  }, dashboard);
  assert.equal(compact.ok, true);
  assert.equal(compact.layout_error, "");
  assert.equal(windowCreates[compactStart].width, 400);
  assert.equal(windowCreates[compactStart].height, 250);
  assert.equal(compact.layout.working_window_ids.length, 1);
  const activeTab = tabs.get(storage[JOB_KEY].workers.find(({ tab_id }) => Number.isInteger(tab_id)).tab_id);
  assert.equal(activeTab.windowId, compact.layout.working_window_ids[0]);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  const travelId = "himki/sample-hotel";
  const travelUrl = `https://travel.yandex.ru/hotels/${travelId}/`;
  const travelKey = `travel:${travelId}`;
  storage[SESSION_KEY].objects[travelKey] = {
    object_key: travelKey,
    source: "travel",
    title: "Example hotel",
    url: travelUrl + "?adults=2&checkinDate=2026-11-28",
    travel_offer: { checkin: "2026-11-28", checkout: "2026-11-29", adults: "2", rooms: "1" }
  };
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).base_counts.travel, 1);
  const travelStart = await message({ type: "ENRICHMENT_START", options: { source: "travel", workers: 1 } });
  assert.equal(travelStart.ok, true);
  assert.equal(storedJob().tasks[travelKey].org_id, travelId);
  const travelTab = storage[JOB_KEY].workers[0].tab_id;
  assert.equal(tabs.get(travelTab).url, travelUrl + "?checkinDate=2026-11-28&checkoutDate=2026-11-29&adults=2&roomCount=1");
  tabsUpdatedHandler(travelTab, { url: "https://travel.yandex.ru/showcaptcha?test=1" });
  await waitForJob("blocked");
  assert.equal(storedJob().tasks[travelKey].status, "captcha");
  assert.equal((await message({ type: "ENRICHMENT_RESUME" })).ok, true);
  workerResponse = { ok: true, result: { source: "travel", org_id: travelId, title: "Example hotel" } };
  await message({ type: "ENRICHMENT_WORKER_READY" }, { tab: { id: storage[JOB_KEY].workers[0].tab_id } });
  await waitForJob("completed");
  assert.equal((await message({ type: "ENRICHMENT_GET_STATE" })).saved_counts.travel, 1);

  const travelXlsx = await message({
    type: "ENRICHMENT_START",
    options: { workbook: {}, restartWorkbook: true, workers: 1, links: [
      { row: 1, url: travelUrl + "?adults=2" },
      { row: 2, url: travelUrl + "#rooms" },
      { row: 3, url: "https://travel.yandex.ru/hotels/himki/" },
      { row: 4, url: "https://travel.yandex.ru/hotels/himki/filter-pool/" },
      { row: 5, url: "https://travel.yandex.ru/hotels/himki/sample-hotel/reviews/" },
      { row: 6, url: "https://travel.yandex.ru.maps.example/hotels/himki/sample-hotel/" },
      { row: 7, url: "https://travel.yandex.ru/maps/org/object/1234567890/" },
      { row: 8, url: "https://yandex.ru/maps/org/object/1234567890/" }
    ] }
  });
  assert.equal(travelXlsx.ok, true);
  const importedTasks = Object.values(storedJob().tasks);
  assert.equal(importedTasks.length, 3);
  const travelTask = importedTasks.find(({ source }) => source === "travel");
  assert.equal(travelTask.url, travelUrl + "?adults=2");
  assert.deepEqual(travelTask.rows, [1]);
  assert.deepEqual(importedTasks.find(t => t.url === travelUrl).rows, [2]);
  assert.equal(importedTasks.some(({ source }) => source === "yandex"), true);
  assert.equal((await message({ type: "ENRICHMENT_STOP" })).ok, true);
  const cmd = (name, args={}) => message({ type:"ENRICHMENT_" + name, ...args });
  const activeJob = storedJob;
  const workerReady = (index=0) => message({type:"ENRICHMENT_WORKER_READY"},
    {tab:{id:activeJob().workers[index].tab_id}});
  const fixture = (n,workers=1) => ({
    ...fileOptions, restartWorkbook:true, workers, max_attempts:1,
    links:Array.from({length:n},(_,i)=>({row:i+1,url:"https://yandex.ru/maps/org/"+(1234567800+i)+"/"}))
  });
  const resetFile = () => cmd("FORCE_RESET",{importOnly:true});
  await resetFile();
  assert.ok((await cmd("START",{options:fixture(4)})).ok);
  workerResponse={ok:false,error:"timeout"};
  await workerReady();
  await cmd("STOP");
  assert.equal(activeJob().totals.error,1);
  assert.equal(activeJob().totals.queued,3);
  assert.equal((await cmd("RESUME",{source:"travel"})).ok,false);
  assert.equal((await cmd("RETRY_ERRORS",{source:"2gis"})).ok,false);
  assert.ok((await cmd("RETRY_ERRORS",{source:"xlsx"})).ok);
  workerResponse={ok:true,result:{title:"recovered"}};
  await workerReady();
  assert.equal(activeJob().status,"stopped");
  assert.equal(activeJob().totals.success,1);
  assert.equal(activeJob().totals.queued,3);
  assert.ok(Object.values(activeJob().tasks).slice(1).every(t=>t.attempts===0));
  const savedRun=activeJob().run_id;
  assert.ok((await cmd("START",{options:{...repeatOptions,source:"travel"}})).ok);
  await cmd("STOP");
  assert.equal((await cmd("RESUME",{source:"yandex"})).ok,false);
  await cmd("FORCE_RESET");
  assert.equal((await cmd("GET_STATE")).saved_counts.xlsx,1);
  assert.ok((await cmd("RESUME",{source:"xlsx"})).ok);
  assert.equal(activeJob().run_id,savedRun);
  await cmd("FORCE_RESET");
  assert.equal(activeJob().status,"running");
  for(let i=0;i<3;i++)await workerReady();
  assert.equal(activeJob().totals.success,4);
  console.log("PASS retry only one error, resume 3, source guard, base reset preserves XLSX");

  for(const status of ["captcha","rate_limited"]){
    assert.ok((await cmd("START",{options:fixture(2,2)})).ok);
    let release, started;
    const began=new Promise(resolve=>{started=resolve});
    const oldSend=browser.tabs.sendMessage;
    browser.tabs.sendMessage=()=>new Promise(resolve=>{release=resolve; started()});
    const late=workerReady(1);
    await began;
    browser.tabs.sendMessage=oldSend;
    workerResponse={ok:false,status};
    await workerReady(0);
    assert.equal(activeJob().status,"blocked");
    const realNow=Date.now;
    Date.now=()=>realNow()+120000;
    try {
      assert.ok((await cmd("RESUME",{source:"xlsx"})).ok);
      assert.equal(activeJob().totals.active,2);
      assert.ok(Object.values(activeJob().tasks).every(t=>t.attempts===1));
      release({ok:true,result:{title:"late"}});
      await late;
      assert.equal(activeJob().totals.success,0);
      workerResponse={ok:true,result:{title:"fresh"}};
      await workerReady(0);
      await workerReady(1);
      assert.equal(activeJob().totals.success,2);
      assert.equal(activeJob().totals.error,0);
    } finally { Date.now=realNow; }
  }
  console.log("PASS challenge and rate limit, 2 workers, stale response ignored");

  await cmd("START",{options:{...repeatOptions,source:"travel"}});
  await resetFile();
  assert.equal(activeJob().status,"running");
  assert.equal((await cmd("GET_STATE")).xlsx_queue,null);
  workerResponse={ok:true,result:{title:"Old",phones:["123"],lat:43,lon:40,feature_state:"collected",
    category_data:{fields:{amenities:["Wi-Fi"],room_count:15},raw_attributes:{pool:"yes"}}}};
  await workerReady();
  await cmd("START",{options:{...repeatOptions,source:"travel"}});
  workerResponse={ok:true,result:{title:"New",phones:[],lat:48,lon:"",feature_state:"empty",
    category_data:{fields:{amenities:[],room_count:""},raw_attributes:{}}}};
  await workerReady();
  const kept=storedResults()[travelKey];
  assert.equal(kept.title,"New");
  assert.deepEqual(kept.phones,["123"]);
  assert.deepEqual([kept.lat,kept.lon],["43","40"]);
  assert.equal(kept.feature_state,"collected");
  assert.equal(kept.category_data.fields.room_count,15);
  assert.deepEqual(kept.category_data.fields.amenities,["Wi-Fi"]);
  assert.equal(kept.category_data.raw_attributes.pool,"yes");
  console.log("PASS sparse success merge, XLSX reset preserves base");

  const dates="checkinDate=2026-12-01&checkoutDate=2026-12-03";
  const urls=[dates+"&adults=2","adults=2&"+dates+"&utm_source=a",dates+"&adults=3",
    dates.replace("12-03","12-04")+"&adults=2",dates+"&adults=2&roomCount=2&childrenAges=3,7"];
  assert.ok((await cmd("START",{options:{...fixture(5),links:urls.map((q,i)=>({row:i+1,url:travelUrl+"?"+q}))}})).ok);
  const variants=Object.values(activeJob().tasks);
  assert.equal(variants.length,4);
  assert.deepEqual(variants[0].rows,[1,2]);
  assert.equal(new URL(variants[3].url).searchParams.get("childrenAges"),"3,7");
  await cmd("STOP");
  console.log("PASS travel date, room and guest variants with tracking deduplication");

  await resetFile();
  for (const [first, second] of [
    ["https://yandex.ru/maps/org/1234567890/", "https://yandex.ru/maps/org/1234567891/"],
    ["https://2gis.ru/city/firm/70000001052264802", "https://2gis.ru/city/firm/70000001052264803"],
    ["https://travel.yandex.ru/hotels/amur-oblast/voronkova-23/", "https://travel.yandex.ru/hotels/amur-oblast/voronkova-25/"],
    [travelUrl+"?adults=2", travelUrl+"?adults=3"]
  ]) {
    const links = [first,second].map((url,row)=>({url,row}));
    assert.ok((await cmd("START",{options:{...fixture(2),links}})).ok);
    const id = activeJob().workers[0].tab_id;
    const old = {...tabs.get(id)};
    workerResponse={ok:true,result:{title:"First"}};
    await workerReady();
    assert.equal(activeJob().totals.success,1);
    assert.notEqual(tabs.get(id).url,old.url);
    const before = parseCalls;
    tabsUpdatedHandler(id,{status:"complete"},old);
    await message(ready,{tab:old,url:old.url});
    await message({...ready,org_id:"stale"},{tab:tabs.get(id)});
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(parseCalls,before);
    assert.equal(activeJob().totals.error,0);
    workerResponse={ok:true,result:{title:"Second"}};
    await workerReady();
    assert.equal(activeJob().totals.success,2);
    assert.equal(parseCalls,before+1);
  }
  console.log("PASS stale READY and complete, 3 services and same hotel with different guests");
  await resetFile();
  for (const source of ["yandex", "2gis"]) {
    await cmd("FORCE_RESET");
    const options = { ...repeatOptions, source };
    const prefix = source === "2gis" ? "https://2gis.ru/blagoveshensk/firm/" : "https://yandex.ru/maps/org/";
    const keys = [0,1,2,3].map(i => source === "2gis" ? "7000000105226480"+i : "123456789"+i);
    storage[SESSION_KEY].objects = Object.fromEntries(keys.map(org_id => {
      const object_key = source + ":" + org_id;
      return [object_key, {object_key, source, org_id, title:"Hotel "+org_id, url:prefix+org_id}];
    }));
    assert.ok((await cmd("START", {options})).ok);
    workerResponse = {ok:false, error:"timeout"};
    await workerReady();
    await cmd("STOP");
    assert.equal(activeJob().totals.error, 1);
    assert.ok((await cmd("RETRY_ERRORS", {source})).ok);
    workerResponse = {ok:true, result:{phones:["123"], lat:50, lon:127, feature_state:"collected",
      category_data:{raw_attributes:{wifi:"yes"}}}};
    await workerReady();
    assert.equal(activeJob().status, "stopped");
    assert.equal(activeJob().totals.success, 1);
    assert.equal(activeJob().totals.queued, 3);
    assert.ok((await cmd("RESUME", {source})).ok);
    for (let i=0; i<3; i++) await workerReady();
    assert.equal(activeJob().totals.success, 4);
    assert.ok((await cmd("START", {options:{...options, workers:2}})).ok);
    workerResponse = {ok:false, status:source === "yandex" ? "captcha" : "rate_limited"};
    await workerReady();
    assert.equal(activeJob().status, "blocked");
    const now = Date.now;
    Date.now = () => now()+120000;
    try {
      assert.ok((await cmd("RESUME", {source})).ok);
      assert.equal(activeJob().totals.active, 2);
      workerResponse = {ok:true, result:{phones:[], lat:0, lon:0, feature_state:"empty", category_data:{raw_attributes:{}}}};
      for (const index of [0,1,0,1]) await workerReady(index);
      assert.equal(activeJob().totals.success, 4);
      assert.equal(activeJob().totals.error, 0);
      for (const id of keys) {
        const saved = storedResults()[source+":"+id];
        assert.deepEqual([saved.lat,saved.lon], ["50","127"]);
        assert.deepEqual(saved.phones, ["123"]);
        assert.equal(saved.category_data.raw_attributes.wifi, "yes");
        assert.equal(saved.feature_state, "collected");
      }
    } finally { Date.now = now; }
    console.log("PASS", source, "regular retry, resume, block, sparse repeat and retained details");
  }

  console.log("PASS background controller: Yandex Maps, Yandex Travel, 2GIS, force-reset and adjacent dashboard paths");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
