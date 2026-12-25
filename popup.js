const STORAGE_KEY = "maps_export_session_v2";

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
    ? ["xlsx.full.min.js", "google_content.js", "session_log.js", "session_export.js", "overlay.js"]
    : source === "travel"
      ? ["xlsx.full.min.js", "travel_parser.js", "travel_content.js", "session_log.js", "session_export.js", "overlay.js"]
      : ["xlsx.full.min.js", "yandex_coordinates.js", "content.js", "geo/boundary.js", "coverage.js", "session_log.js", "session_export.js", "overlay.js"];

  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files });
  } catch (e) {
    console.warn("Inject failed:", e);
  }
  return await ping(tab.id);
}

async function exportSession() {
  const exported = exportMapsSession(await loadSession());
  if (!exported) setStatus("Нет данных для экспорта. Сначала зафиксируйте карточки на карте.");
  return exported;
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
  if (!confirm("Очистить объекты карты, контуры и досбор по карте? Очередь из XLSX и её результаты сохранятся.")) return;
  const resetResponse = await chrome.runtime.sendMessage({ type: "ENRICHMENT_FORCE_RESET", source: "base" });
  if (!resetResponse?.ok) {
    setStatus(resetResponse?.error || "Не удалось сбросить досбор.");
    return;
  }
  const fresh = emptySession();
  const reset=await chrome.runtime.sendMessage({type:"SESSION_RESET",fresh});
  if(!reset?.ok)return setStatus("Ошибка сброса сессии");
  setStatus("Сбор и досбор по карте сброшены.");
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
    } catch (error) {
      setStatus(error.message);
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
