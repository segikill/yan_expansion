"use strict";
// Own browser resources only. Queue writes stay in the serialized controller.
globalThis.createWorkerManager = function createWorkerManager({
  api, serial, loadJob, stopping, onSummaryClosed, onTabRemoved, onTabUpdated
}) {

  const DASHBOARD_URL = api.runtime.getURL("enrichment.html");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const firstActivationByWorker = new Map();

  async function restoreWorkingLayout(area, sender) {
    if (!area) return {};
    try {
      return { layout: await serial(() => startWorkerRotation(area, sender, true)), layout_error: "" };
    } catch (error) {
      return { layout_error: String(error?.message || error) };
    }
  }

  async function tabExists(tabId) {
    if (!Number.isInteger(tabId)) return false;
    try {
      await api.tabs.get(tabId);
      return true;
    } catch {
      return false;
    }
  }

  async function openDashboard(sourceTab = null) {
    let source = sourceTab;
    if (source?.id && (!Number.isInteger(source.index) || !Number.isInteger(source.windowId))) {
      try { source = await api.tabs.get(source.id); } catch { source = null; }
    }
    const hasSourcePosition = Number.isInteger(source?.index) && Number.isInteger(source?.windowId);
    const existing = await api.tabs.query({ url: DASHBOARD_URL });
    if (existing?.[0]?.id) {
      const dashboard = existing.find((tab) => tab.windowId === source?.windowId) || existing[0];
      if (hasSourcePosition && typeof api.tabs.move === "function") {
        const movesInsideSameWindow = dashboard.windowId === source.windowId;
        const wasBeforeSource = movesInsideSameWindow && Number.isInteger(dashboard.index) && dashboard.index < source.index;
        const targetIndex = source.index + (wasBeforeSource ? 0 : 1);
        try {
          await api.tabs.move(dashboard.id, { windowId: source.windowId, index: targetIndex });
        } catch {}
      }
      await api.tabs.update(dashboard.id, { active: true });
      return { ok: true, tab_id: dashboard.id };
    }
    const createProperties = { url: DASHBOARD_URL, active: true };
    if (hasSourcePosition) {
      createProperties.windowId = source.windowId;
      createProperties.index = source.index + 1;
    }
    const tab = await api.tabs.create(createProperties);
    return { ok: true, tab_id: tab.id };
  }

  function workerWindowBounds(area, count, withSummary) {
    const { left, top, width, height } = area || {};
    if (![left, top, width, height].every(Number.isInteger) ||
        width < 320 || height < 220 || width > 32768 || height > 32768) return [];
    const gap = 12;
    const capacity = Math.floor((width + gap) / (420 + gap)) * Math.floor((height + gap) / (260 + gap));
    count = Math.min(count, Math.max(1, capacity - Number(withSummary)));
    const w = Math.min(800, width), h = Math.min(700, height);
    const summary = { width: Math.min(width, 520), height: Math.min(height, 320) };
    // Reserve room for the summary where possible. Cascade when a grid
    // would otherwise shrink the cards or drop a group of workers.
    const bottom = withSummary && height >= h + gap + summary.height;
    const right = withSummary && !bottom && width >= w + gap + summary.width;
    const availableWidth = width - (right ? summary.width + gap : 0);
    const availableHeight = height - (bottom ? summary.height + gap : 0);
    const cols = Math.floor((availableWidth + gap) / (w + gap));
    const rows = Math.floor((availableHeight + gap) / (h + gap));
    const grid = cols * rows >= count;
    const dx = Math.min(w + gap, (availableWidth - w) / Math.max(1, count - 1));
    const dy = Math.min(42, (availableHeight - h) / Math.max(1, count - 1));
    const slots = Array.from({ length: count }, (_, i) => ({
      left: left + (grid ? (i % cols) * (w + gap) : Math.round(i * dx)),
      top: top + (grid ? Math.floor(i / cols) * (h + gap) : Math.round(i * dy)),
      width: w, height: h
    }));
    if (withSummary) slots.push({
      ...summary, left: left + width - summary.width, top: top + height - summary.height
    });
    return slots;
  }

  const arrangedWorkerWindowIds = new Set();
  api.windows?.onRemoved?.addListener((windowId) => arrangedWorkerWindowIds.delete(windowId));

  let summaryTab;
  const summaryUrl = api.runtime.getURL("enrichment-summary.html");

  async function summaryTabs() {
    const windows = await api.windows.getAll({ populate: true });
    return windows.flatMap((window) => window.tabs || []).filter((tab) =>
      tab.id === summaryTab?.id || [tab.url, tab.pendingUrl].includes(summaryUrl));
  }

  async function openSummaryWindow(bounds) {
    const [existing, ...duplicates] = await summaryTabs();
    const window = existing ? await api.windows.get(existing.windowId).catch(() => null) : null;
    if (window?.type === "normal") {
      await Promise.allSettled(duplicates.map(({ id }) => api.tabs.remove(id)));
      if (window.state === "minimized") await api.windows.update(window.id, { state: "normal" });
      await api.windows.update(window.id, { focused: true });
      summaryTab = existing;
      return existing;
    }

    const created = await api.windows.create({
      ...bounds, url: summaryUrl, type: "normal", focused: true
    });
    const [tab] = created.tabs?.length ? created.tabs : await api.tabs.query({ windowId: created.id });
    if (!tab) {
      await api.windows.remove(created.id).catch(() => {});
      throw new Error("Не удалось найти вкладку сводки.");
    }
    summaryTab = tab;
    // Upgrade a popup created by earlier versions only after the new summary is available.
    await Promise.allSettled([existing, ...duplicates].filter(Boolean).map(({ id }) => api.tabs.remove(id)));
    return tab;
  }

  let rotation;
  const rotationDwellMs = 900;

  const placeholderUrl = api.runtime.getURL("worker-start.html");
  async function takeWindowPlaceholder(lane) {
    const id = lane.placeholderTabId;
    if (!Number.isInteger(id)) return null;
    lane.placeholderTabId = null;
    const tab = await api.tabs.get(id).catch(() => null);
    if (tab?.windowId === lane.windowId) {
      // Without the tabs permission Chromium can omit the URL even for our own page.
      if ((tab.pendingUrl || tab.url) === placeholderUrl) return tab;
      if (!tab.pendingUrl && !tab.url && api.runtime.getContexts) {
        for (let i=0; i<5; i++) {
          const contexts = await api.runtime.getContexts({tabIds:[id], documentUrls:[placeholderUrl]});
          if (contexts.length) return tab;
          await sleep(40);
        }
      }
    }
    lane.ownedTabs.delete(id);
    return null;
  }

  async function removeWindowPlaceholder(lane) {
    const tab = await takeWindowPlaceholder(lane);
    if (tab) await api.tabs.remove(tab.id).catch(() => {});
  }

  async function closeRotationWindows(runId, mode = rotation) {
    if (mode?.runId !== runId) return { closed: new Set(), pending: [] };
    if (mode.cleanup) return mode.cleanup;
    mode.closing = true;
    mode.cleanup = cleanupRotationWindows(mode);
    return mode.cleanup;
  }

  async function cleanupRotationWindows(mode) {
    const closed = new Set();
    const pending = [];
    await Promise.all(mode.lanes.map(async (lane) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const window = await api.windows.get(lane.windowId, { populate: true }).catch(() => null);
        if (!window) return;
        const tabs = window.tabs || await api.tabs.query({ windowId: lane.windowId }).catch(() => null);
        if (!tabs || tabs.some(({ id }) => !lane.ownedTabs.has(id))) {
          if (tabs) await removeWindowPlaceholder(lane);
          return;
        }
        try {
          await api.windows.remove(lane.windowId);
          for (const { id } of tabs) closed.add(id);
        } catch {}
        await sleep(250);
      }
      if (await api.windows.get(lane.windowId).catch(() => null)) pending.push(lane.windowId);
    }));
    if (!pending.length && rotation === mode) rotation = undefined;
    if (pending.length) mode.cleanup = undefined;
    return { closed, pending };
  }

  async function pauseWithoutSummary(mode) {
    await serial(async () => {
      if (rotation !== mode || mode.closing) return;
      if (await api.tabs.get(mode.summaryTabId).catch(() => null)) return;
      await onSummaryClosed(mode.runId);
    });
  }

  async function rotateWorkerTabs(mode, lane) {
    let previousWorkerId = "";
    try {
      while (rotation === mode && !mode.closing && !stopping()) {
        const job = await loadJob();
        if (job.run_id !== mode.runId || !["running", "paused", "blocked"].includes(job.status)) break;
        const summary = await api.tabs.get(mode.summaryTabId).catch(() => null);
        if (!summary) {
          if (job.status === "running") await pauseWithoutSummary(mode);
          await sleep(500);
          continue;
        }
        const focused = await api.windows.getLastFocused();
        if (job.status !== "running" || !(focused.id === summary.windowId || (!mode.split && focused.id === lane.windowId))) {
          await sleep(500);
          continue;
        }
        const activeWorkers = job.workers.slice(lane.first, lane.last).filter((worker) =>
          worker.current_object_key && Number.isInteger(worker.tab_id));
        if (!activeWorkers.length) {
          await sleep(300);
          continue;
        }
        const index = activeWorkers.findIndex((worker) => worker.worker_id === previousWorkerId);
        const worker = activeWorkers[(index + 1) % activeWorkers.length];
        previousWorkerId = worker.worker_id;
        try {
          if (rotation !== mode || mode.closing || stopping()) break;
          const grouped = new Set((await api.tabs.query({ windowId: lane.windowId })).map(({ id }) => id));
          if (rotation !== mode || mode.closing || stopping()) break;
          for (const { tab_id } of activeWorkers) {
            if (!grouped.has(tab_id)) {
              if (rotation !== mode || mode.closing || stopping()) break;
              lane.ownedTabs.add(tab_id);
              const moved = await api.tabs.move(tab_id, { windowId: lane.windowId, index: -1 }).catch(() => null);
              if (moved && Number.isInteger(lane.placeholderTabId)) {
                await serial(() => removeWindowPlaceholder(lane));
              }
            }
          }
          if (rotation !== mode || mode.closing || stopping()) break;
          await api.tabs.update(worker.tab_id, { active: true });
          if (!mode.split) await api.windows.update(lane.windowId, { focused: true });
          const assignedAt = job.tasks[worker.current_object_key]?.assigned_at;
          if (assignedAt && !firstActivationByWorker.has(worker.worker_id)) {
            firstActivationByWorker.set(worker.worker_id, { runId: job.run_id, assignedAt, at: Date.now() });
          }
          await sleep(rotationDwellMs);
          if (rotation !== mode || mode.closing || stopping()) break;
          if (!mode.split && (await api.windows.getLastFocused()).id === lane.windowId) {
            await api.windows.update(summary.windowId, { focused: true });
          }
        } catch {
          // A worker can disappear while its card is completing.
        }
        await sleep(150);
      }
    } finally {
      if (!mode.closing) {
        const job = await loadJob();
        if (job.run_id !== mode.runId || !["completed", "stopped"].includes(job.status)) {
          await serial(() => removeWindowPlaceholder(lane));
        }
      }
    }
  }

  async function createLaneWindow(lane) {
    const working = await api.windows.create({ ...lane.bounds, type: "normal", url: placeholderUrl, focused: false });
    const [seed] = working.tabs?.length ? working.tabs : await api.tabs.query({ windowId: working.id });
    if (!seed) {
      await api.windows.remove(working.id).catch(() => {});
      throw new Error("Не удалось найти рабочее окно.");
    }
    lane.windowId = working.id;
    lane.placeholderTabId = seed.id;
    lane.ownedTabs = new Set([seed.id]);
  }

  async function startWorkerRotation(area, sender, split) {
    if (sender.url?.split(/[?#]/)[0] !== api.runtime.getURL("enrichment.html")) {
      throw new Error("Режим доступен из окна досбора.");
    }
    const job = await loadJob();
    if (job.status !== "running" || stopping()) throw new Error("Сначала запустите досбор.");
    const desiredCount = split ? Math.ceil(job.workers.length / 4) : 1;
    const bounds = workerWindowBounds(area, desiredCount, true);
    if (!bounds.length) throw new Error("На экране недостаточно места для рабочих окон и сводки.");
    const siteCount = bounds.length - 1;
    const parallel = split && siteCount === desiredCount && bounds[0] !== bounds.at(-1) &&
      (bounds[0].left !== bounds.at(-1).left || bounds[0].top !== bounds.at(-1).top);
    const current = rotation;
    if (current?.runId === job.run_id && !current.closing) {
      const summary = await openSummaryWindow(current.summaryBounds);
      current.summaryTabId = summary.id;
      return { ok: true, working_window_ids: current.lanes.map(({ windowId }) => windowId), summary_window_id: summary.windowId };
    }
    const groupSize = Math.ceil(job.workers.length / siteCount);
    const lanes = [];
    try {
      for (let index = 0; index < siteCount; index++) {
        const lane = { bounds: bounds[index], first: index * groupSize, last: (index + 1) * groupSize };
        await createLaneWindow(lane);
        lanes.push(lane);
      }
      const summary = await openSummaryWindow(bounds.at(-1));
      const mode = { runId: job.run_id, split: parallel, summaryTabId: summary.id, summaryBounds: bounds.at(-1), lanes };
      rotation = mode;
      Promise.allSettled(lanes.map((lane) => rotateWorkerTabs(mode, lane))).then(() => {
        if (rotation === mode && !mode.closing) {
          loadJob().then((current) => {
            if (rotation === mode && !mode.closing && !["completed", "stopped"].includes(current.status)) rotation = undefined;
          }).catch(() => {});
        }
      });
      return { ok: true, working_window_ids: lanes.map(({ windowId }) => windowId), summary_window_id: summary.windowId };
    } catch (error) {
      await Promise.allSettled(lanes.map(({ windowId }) => api.windows.remove(windowId)));
      throw error;
    }
  }

  async function arrangeWorkerWindows(area, sender, withSummary) {
    rotation = undefined;
    if (sender.url?.split(/[?#]/)[0] !== api.runtime.getURL("enrichment.html")) {
      throw new Error("Раскладка доступна из окна досбора.");
    }
    // Read the queue only. Moving tabs keeps their IDs and in-flight work.
    const job = await loadJob();
    const tabs = job.workers.map((worker) => worker.tab_id).filter(Number.isInteger);
    if (!tabs.length || !["running", "paused", "blocked"].includes(job.status)) {
      throw new Error("Сначала запустите досбор.");
    }
    const bounds = workerWindowBounds(area, tabs.length, withSummary);
    if (!bounds.length) throw new Error("На этом экране недостаточно места для рабочего окна.");
    let summaryOpened = false;
    let summaryError = "";
    if (withSummary && !stopping()) {
      const slot = bounds.pop();
      try {
        await openSummaryWindow(slot);
        summaryOpened = true;
      } catch (error) {
        bounds.push(slot);
        summaryError = String(error?.message || error);
      }
    }
    let arranged = 0;
    let skipped = 0;
    let firstError = "";
    for (const tabId of tabs) {
      if (stopping() || arranged >= bounds.length) break;
      try {
        const current = await api.tabs.get(tabId);
        const window = await api.windows.get(current.windowId, { populate: true });
        const slot = bounds[arranged];
        if (window.tabs?.length === 1 && (window.type === "popup" || arrangedWorkerWindowIds.has(window.id))) {
          await api.windows.update(window.id, { state: "normal" });
          await api.windows.update(window.id, { ...slot, focused: true });
        } else {
          try {
            await api.windows.create({ ...slot, tabId, type: "popup", focused: true });
          } catch (popupError) {
            try {
              const created = await api.windows.create({ ...slot, tabId, type: "normal", focused: true });
              arrangedWorkerWindowIds.add(created.id);
            } catch (normalError) {
              throw new Error(`Всплывающее окно: ${popupError.message || popupError}. Обычное окно: ${normalError.message || normalError}.`);
            }
          }
        }
        arranged++;
      } catch (error) {
        skipped++;
        firstError ||= String(error?.message || error);
      }
    }
    return { ok: true, arranged, background: tabs.length - arranged, skipped, first_error: firstError, summary_opened: summaryOpened, summary_error: summaryError };
  }

  async function openWorker(workerId, objectKey) {
    const job = await loadJob();
    const worker = workerId
      ? job.workers.find((item) => item.worker_id === workerId)
      : job.workers.find((item) => ["captcha", "rate_limited"].includes(item.status));
    if (objectKey && worker?.current_object_key !== objectKey) throw new Error("Эта вкладка уже обрабатывает другую карточку.");
    if (!worker?.tab_id) throw new Error("\u0420\u0430\u0431\u043e\u0447\u0430\u044f \u0432\u043a\u043b\u0430\u0434\u043a\u0430 \u043d\u0435 \u043d\u0430\u0439\u0434\u0435\u043d\u0430");
    await api.tabs.update(worker.tab_id, { active: true });
    return { ok: true };
  }

  async function resizeRunWindows(message, sender) {
    if (sender.url !== summaryUrl || !Number.isInteger(sender.tab?.windowId)) {
      throw new Error("Изменение размеров доступно из сводки.");
    }
    const summaryId = sender.tab.windowId;
    const ids = [summaryId, ...(rotation && !rotation.closing ? rotation.lanes.map(({ windowId }) => windowId) : [])];
    if (message.type === "ENRICHMENT_RESIZE_WINDOW") {
      const { window_id: id, width, height } = message;
      if (!ids.includes(id) || ![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 32768)) {
        throw new Error("Проверьте окно и размеры.");
      }
      const current = await api.windows.get(id);
      if (current.state !== "normal") await api.windows.update(id, { state: "normal" });
      await api.windows.update(id, { width, height });
    }
    const windows = await Promise.all(ids.map((id) => api.windows.get(id).catch(() => null)));
    return {
      ok: true,
      windows: windows.flatMap((window, index) => window ? [{
        id: window.id, width: window.width, height: window.height,
        label: index === 0 ? "Сводка" : `Рабочее окно ${index}`
      }] : [])
    };
  }

  async function acquireTab(runId, workerIndex) {
    const lane = rotation?.runId === runId && !rotation.closing
      ? rotation.lanes.find(({ first, last }) => workerIndex >= first && workerIndex < last) : null;
    const props = { url: "about:blank", active: false };
    let tab;
    if (lane) {
      tab = await takeWindowPlaceholder(lane);
      tab ||= await api.tabs.create({ ...props, windowId: lane.windowId }).catch(() => null);
      // Rebuild a closed group only when the queue assigns it another card.
      if (!tab && !stopping() && !await api.windows.get(lane.windowId).catch(() => null)) {
        await createLaneWindow(lane);
        tab = await takeWindowPlaceholder(lane);
      }
      if (tab) lane.ownedTabs.add(tab.id);
    }
    tab ||= await api.tabs.create(props);
    return tab.id;
  }

  function cancelRotation() {
    if (rotation) rotation.closing = true;
  }

  async function closeWorkers(runId, tabIds, stop = false) {
    const closeOne = async (tab, isSummary = false) => {
      const window = await api.windows?.get(tab.windowId, { populate: true }).catch(() => null);
      if (window?.tabs?.length === 1 && window.tabs[0].id === tab.id &&
          (isSummary || window.type === "popup" || arrangedWorkerWindowIds.has(window.id))) {
        try {
          await api.windows.remove(window.id);
          return;
        } catch {
          // Fall back to closing the tab if closing the window is rejected.
        }
      }
      await api.tabs.remove(tab.id);
    };
    const keepSummary = !stop || rotation?.runId === runId;
    const { closed, pending } = await closeRotationWindows(runId);
    const remaining = tabIds.filter(id => !closed.has(id));
    if (!stop) {
      await Promise.allSettled(remaining.map(id => api.tabs.remove(id)));
      return;
    }
    const failed = await Promise.allSettled([
      ...remaining.map(async (tabId) => {
        const tab = await api.tabs.get(tabId).catch(() => null);
        if (tab) await closeOne(tab);
      }),
      ...(keepSummary ? [] : [summaryTabs().then((tabs) => Promise.all(tabs.map((tab) => closeOne(tab, true))))])
    ]);
    if (pending.length || failed.some((result) => result.status === "rejected")) {
      throw new Error("Досбор остановлен. Некоторые рабочие вкладки не удалось закрыть.");
    }
  }

  api.tabs.onUpdated.addListener(onTabUpdated);
  api.tabs.onRemoved.addListener(tabId => {
    if (summaryTab?.id === tabId) summaryTab = undefined;
    onTabRemoved(tabId);
  });

  return {
    restoreWorkingLayout, tabExists, acquireTab, cancelRotation, closeWorkers,
    openDashboard, startWorkerRotation, arrangeWorkerWindows, openWorker, resizeRunWindows,
    rememberSummary(sender) {
      if (sender.url === summaryUrl && sender.tab) summaryTab = sender.tab;
    },
    navigate: (id, url) => api.tabs.update(id, { url, active: false }),
    resetActivation: id => firstActivationByWorker.delete(id),
    activation: id => firstActivationByWorker.get(id)
  };
};
