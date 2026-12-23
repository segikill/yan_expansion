const STORAGE_KEY = "maps_export_session_v2";

const OBJECT_COLS = [
  "object_key", "source", "org_id", "title", "rating", "reviews",
  "categories_all", "address", "photos_count",
  "lat", "lon", "url"
];

const $ = (id) => document.getElementById(id);

function setStatus(text) {
  $("status").textContent = text || "";
  $("status").hidden = !text;
}

function setBusy(flag) {
  for (const id of ["btnShowPanel", "btnEnrichment", "btnExport", "btnClear", "btnInstructions", "btnPrivacy"]) {
    const el = $(id);
    if (el) el.disabled = !!flag;
  }
}

function emptySession() {
  const now = new Date().toISOString();
  return {
    id: `session_${Date.now()}`,
    version: 2,
    created_at: now,
    updated_at: now,
    objects: {},
    snapshots: [],
    observations: []
  };
}

async function loadSession() {
  const s = await MapsSessionLog.read();
  if (s && typeof s === "object") {
    return {
      ...emptySession(),
      ...s,
      objects: s.objects || {},
      snapshots: Array.isArray(s.snapshots) ? s.snapshots : [],
      observations: Array.isArray(s.observations) ? s.observations : []
    };
  }
  const fresh = emptySession();
  return fresh;
}

function detectDomain(url) {
  if (!url) return "unknown";
  try {
    const u = new URL(url);
    const host = String(u.hostname || "").toLowerCase();
    const path = String(u.pathname || "");
    if (host === "travel.yandex.ru" && /^\/hotels(?:\/|$)/.test(path)) return "travel";
    if (host.includes("google.") && path.startsWith("/maps")) return "google";
    if (host.includes("2gis.")) return "2gis";
    if ((host.includes("yandex.") || host.includes("ya.")) && path.startsWith("/maps")) return "yandex";
  } catch {}
  return "unknown";
}

function sourceLabel(source) {
  if (source === "travel") return "Яндекс Путешествия";
  return source === "yandex" ? "Яндекс Карты" : source === "google" ? "Google Maps" : source === "2gis" ? "2ГИС" : "Сервис не выбран";
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function safeSend(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); } catch { return null; }
}

async function ping(tabId) {
  const resp = await safeSend(tabId, { type: "PING" });
  return resp?.ok === true;
}

async function ensureScripts(tab, source) {
  if (!tab?.id || source === "unknown") return false;
  if (await ping(tab.id)) return true;

  const files = source === "google"
    ? ["xlsx.full.min.js", "google_content.js", "session_log.js", "overlay.js"]
    : source === "travel"
      ? ["xlsx.full.min.js", "travel_parser.js", "travel_content.js", "session_log.js", "overlay.js"]
      : ["xlsx.full.min.js", "yandex_coordinates.js", "content.js", "geo/boundary.js", "coverage.js", "session_log.js", "overlay.js"];

  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files });
  } catch (e) {
    console.warn("Inject failed:", e);
  }
  return await ping(tab.id);
}

function normalizeForSheet(row, cols) {
  const out = {};
  for (const c of cols) {
    let v = row[c];
    if (Array.isArray(v)) v = v.join(" | ");
    out[c] = v == null ? "" : v;
  }
  return out;
}

function sheetFromRows(cols, rows) {
  const aoa = [cols];
  for (const r of rows) aoa.push(cols.map(c => {
    let v = r[c];
    if (Array.isArray(v)) v = v.join(" | ");
    return v == null ? "" : v;
  }));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = cols.map(c => ({ wch: Math.min(Math.max(String(c).length + 4, 10), 55) }));
  return ws;
}

function safeFilePart(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  return s.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, "_").slice(0, 80);
}

async function exportSession() {
  const session = await loadSession();
  const objects = Object.values(session.objects || {});
  if (!objects.length) {
    setStatus("Нет данных для экспорта. Сначала зафиксируйте карточки на карте.");
    return false;
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheetFromRows(OBJECT_COLS, objects.map(r => normalizeForSheet(r, OBJECT_COLS))), "objects");

  const ts = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
  const last = session.snapshots[session.snapshots.length - 1];
  const fname = `maps_export_${safeFilePart(last?.source || "maps")}_${safeFilePart(last?.query || "session")}_${stamp}.xlsx`;

  if (typeof XLSX.writeFileXLSX === "function") {
    XLSX.writeFileXLSX(wb, fname, { compression: true });
  } else {
    XLSX.writeFile(wb, fname, { bookType: "xlsx", bookSST: true, compression: true });
  }
  return true;
}

async function refreshSource() {
  const tab = await activeTab();
  const source = detectDomain(tab?.url);
  $("source").textContent = sourceLabel(source);
  $("source").dataset.source = source;
  $("btnShowPanel").hidden = source === "unknown";
}

async function openEnrichment() {
  const tab = await activeTab();
  const response = await chrome.runtime.sendMessage({ type: "OPEN_ENRICHMENT", source_tab_id: tab?.id });
  if (!response?.ok) setStatus(response?.error || "Не удалось открыть досбор.");
  window.close();
}

async function openInstructions() {
  await chrome.tabs.create({ url: chrome.runtime.getURL("instructions.html") });
  window.close();
}

async function openPrivacy() {
  await chrome.tabs.create({ url: chrome.runtime.getURL("privacy.html") });
  window.close();
}

async function showPanel() {
  setBusy(true);
  try {
    const tab = await activeTab();
    const source = detectDomain(tab?.url || "");
    if (source === "unknown") {
      setStatus("Выберите сервис для сбора.");
      return;
    }
    const ok = await ensureScripts(tab, source);
    if (!ok) {
      setStatus("Панель недоступна на этой странице.");
      return;
    }
    const resp = await safeSend(tab.id, { type: "MAPS_EXPORT_OVERLAY_SHOW" });
    setStatus(resp?.ok ? "Панель открыта на странице." : "Обновите страницу и попробуйте снова.");
    await refreshSource();
  } finally {
    setBusy(false);
  }
}

async function clearSession() {
  if (!confirm("Удалить собранные объекты, контуры, очередь и результаты досбора? Перед сбросом сохраните нужные таблицы.")) return;
  const resetResponse = await chrome.runtime.sendMessage({ type: "ENRICHMENT_FORCE_RESET" });
  if (!resetResponse?.ok) {
    setStatus(resetResponse?.error || "Не удалось сбросить досбор.");
    return;
  }
  const fresh = emptySession();
  const reset=await chrome.runtime.sendMessage({type:"SESSION_RESET",fresh});
  if(!reset?.ok)return setStatus("Ошибка сброса сессии");
  setStatus("Основная сессия и досбор сброшены.");
  await refreshSource();
}

async function checkReleaseUpdate() {
  $("installedVersion").textContent = chrome.runtime.getManifest().version;
  try {
    const update = await chrome.runtime.sendMessage({type: "CHECK_MAPS_RELEASE"});
    if (!update?.url) return;
    $("releaseVersion").textContent = `Доступна версия ${update.tag.replace(/^v/i, "")}`;
    $("releaseZip").href = update.url;
    const button = $("releaseUpdate");
    const menu = $("releaseMenu");
    button.addEventListener("click", () => {
      menu.hidden = !menu.hidden;
      button.setAttribute("aria-expanded", String(!menu.hidden));
    });
    button.hidden = false;
  } catch { /* Collection remains available offline. */ }
}

document.addEventListener("DOMContentLoaded", async () => {
  void checkReleaseUpdate();
  $("btnShowPanel").addEventListener("click", showPanel);
  $("btnEnrichment").addEventListener("click", openEnrichment);
  $("btnExport").addEventListener("click", async () => {
    setBusy(true);
    try {
      const exported = await exportSession();
      if (exported) setStatus("XLSX подготовлен к скачиванию.");
    } finally {
      setBusy(false);
    }
  });
  $("btnClear").addEventListener("click", clearSession);
  $("btnInstructions").addEventListener("click", openInstructions);
  $("btnPrivacy").addEventListener("click", openPrivacy);
  try {
    await refreshSource();
  } catch (error) {
    setStatus(`Не удалось определить текущую вкладку: ${error?.message || error}`);
  }
});
