// Порядок колонок такой же, как у Яндекса / popup.js
const COLUMN_ORDER = [
  "org_id", "title", "rating", "reviews",
  "categories_all", "address",
  "photos_count",
  "lat", "lon",
  "url", "scraped_at"
];

// Небольшая задержка
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function stableHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function cleanGoogleIdPart(value) {
  return String(value || "").replace(/[^a-zA-Z0-9_:.%-]+/g, "_").slice(0, 160);
}

function makeStableGoogleOrgId(url, title, lat, lon, address) {
  const raw = String(url || "");
  const decoded = (() => {
    try { return decodeURIComponent(raw); } catch { return raw; }
  })();

  try {
    const u = new URL(raw);
    const cid = u.searchParams.get("cid") || u.searchParams.get("ludocid");
    if (cid) return `cid_${cleanGoogleIdPart(cid)}`;
  } catch {}

  // Частый внутренний идентификатор Google в URL: !1s0x...:0x...
  let m = decoded.match(/!1s([^!]+)/);
  if (m && m[1]) return `place_${cleanGoogleIdPart(m[1])}`;

  // Иногда place_id встречается в query/data.
  m = decoded.match(/place_id[:=]([A-Za-z0-9_-]+)/i);
  if (m && m[1]) return `placeid_${cleanGoogleIdPart(m[1])}`;

  // Последний устойчивый fallback: URL без volatile-параметров + имя/координаты.
  let normalizedUrl = raw;
  try {
    const u = new URL(raw);
    u.searchParams.delete("entry");
    u.searchParams.delete("g_ep");
    normalizedUrl = u.toString();
  } catch {}

  return `hash_${stableHash([normalizedUrl, title, lat, lon, address].join("|"))}`;
}

// Автоскролл панели результатов Google Maps
async function autoScrollResults(maxSteps = 20) {
  const panel =
    document.querySelector('div[role="feed"]') ||
    document.querySelector('div[aria-label*="результаты" i]') ||
    document.querySelector('div[aria-label*="results" i]');

  if (!panel) return;

  let lastHeight = -1;
  let sameCounter = 0;

  for (let i = 0; i < maxSteps; i++) {
    panel.scrollBy(0, 800);
    await sleep(700);

    const h = panel.scrollHeight;
    if (h === lastHeight) {
      sameCounter++;
      if (sameCounter >= 3) break;
    } else {
      sameCounter = 0;
      lastHeight = h;
    }
  }
}

function parsePlaceFromCard(card, index) {
  if (!card) return null;

  // основной линк карточки
  const link =
    card.querySelector('a[href*="/maps/place/"]') ||
    card.closest('a[href*="/maps/place/"]');

  if (!link) return null;
  const url = link.href || "";

  // ===== title =====
  const title =
    (link.getAttribute("aria-label") || "").trim() ||
    (card.querySelector('div[role="heading"], span[role="heading"]')?.textContent || "").trim();

  const meta = card.querySelector(".UaQhfb") || card;
  const stars = meta.querySelector('[role="img"][aria-label*="звезд"], [aria-label*="звёзд"], [aria-label*="star" i], [aria-label*="из 5"], [aria-label*="of 5"]');
  const label = stars?.getAttribute("aria-label") || "";
  let score = label.match(/^\s*([1-5](?:[.,]\d)?)(?=\s|-|$)/)?.[1]
    || meta.querySelector(".MW4etd")?.textContent.trim();
  let count = label.match(/(?:отзывов|оценок|reviews?)\s*:\s*(\d+(?:[\s,.]\d{3})*)/i)?.[1]
    || label.match(/(\d+(?:[\s,.]\d{3})*)\s*(?:отзыв|оценк|reviews?)/i)?.[1]
    || meta.querySelector(".UY7F9")?.textContent.trim().match(/^\(?(\d+(?:[\s,.]\d{3})*)\)?$/)?.[1];
  if (!score || !count) {
    const visible = (meta.innerText || meta.textContent || "").replaceAll(title, "").trim();
    const pair = visible.match(/(?:^|\s)([1-5](?:[.,]\d)?)\s*\((\d+(?:[\s,.]\d{3})*)\)/);
    score ||= pair?.[1];
    count ||= pair?.[2] || visible.match(/(\d+(?:[\s,.]\d{3})*)\s*(?:отзыв|оценк|reviews?)/i)?.[1];
  }
  const rating = /^(?:[1-4](?:[.,]\d)?|5(?:[.,]0)?)$/.test(score) ? score.replace(",", ".") : "";
  const reviews = count?.replace(/\D/g, "") || "";

  // A metadata row can also contain accessibility icons, opening hours and prices.
  const info = Array.from(meta.querySelectorAll(".W4Efsd")).find(row =>
    row.querySelector(":scope > span:first-child > span") &&
    !row.querySelector(".MW4etd, .UY7F9, [role=img][aria-label*='отзывов:']") &&
    !/^(?:открыт|закрыт|круглосуточно|opens?|closed|no reviews|нет отзывов)/i.test(row.textContent.trim()));
  const clean = value => (value || "").replace(/[\uE000-\uF8FF]/g, "").trim();
  const parts = Array.from(info?.children || [], el => clean(el.textContent).replace(/^·\s*/, "")).filter(Boolean);
  if (!parts.length) {
    const lines = (meta.innerText || "").split("\n").map(clean);
    const i = lines.findIndex(line => /^[1-5](?:[.,]\d)?\s*\([\d\s,.]+\)/.test(line));
    const line = lines[i + 1] || "";
    if (i >= 0 && line.includes("·") && !/^(?:открыт|закрыт|opens?|closed|["«])/i.test(line))
      parts.push(...line.split("·").map(clean).filter(Boolean));
  }
  const category = parts.shift() || "";
  const categories_all = /^\d\s*(?:зв[её]зд|stars?)|(?:край|область)$/i.test(category) ? "" : category;
  const address = clean(meta.querySelector('[itemprop="streetAddress"]')?.textContent)
    || parts.find(text => !/^(?:открыт|закрыт|круглосуточно|opens?|closed)|[₽$€£]|(?:^|\s)\d+([.,]\d+)?\s*(км|м|km|mi)$/i.test(text)) || "";

  // ===== координаты из URL =====
  let lat = "";
  let lon = "";

  // Формат 1: .../@LAT,LON,zoom
  let mCoord = url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),/);
  if (mCoord) {
    lat = mCoord[1];
    lon = mCoord[2];
  } else {
    // Формат 2: ...!3dLAT!4dLON... (как в твоём примере)
    mCoord = url.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
    if (mCoord) {
      lat = mCoord[1];
      lon = mCoord[2];
    }
  }

  const org_id = makeStableGoogleOrgId(url, title, lat, lon, address) || `gmaps_${index}`;

  return {
    org_id,
    title,
    rating,
    reviews,
    categories_all,
    address,
    photos_count: "",
    lat,
    lon,
    url,
    scraped_at: new Date().toISOString()
  };
}

async function collectPlaces(doAutoScroll = false) {
  if (doAutoScroll) await autoScrollResults(25);

  const panel =
    document.querySelector('div[role="feed"]') ||
    document.querySelector('div[aria-label*="результаты" i]') ||
    document.querySelector('div[aria-label*="results" i]');

  if (!panel) return [];

  const cards = Array.from(
    panel.querySelectorAll('div[role="article"], div[jsaction][data-result-index]')
  );

  const stores = [];
  cards.forEach((card, idx) => {
    const s = parsePlaceFromCard(card, idx);
    if (s && s.org_id) stores.push(s);
  });

  return stores;
}

function parseGoogleMapStateFromUrl() {
  const state = { center_lat: "", center_lon: "", zoom: "", raw_url: location.href };
  try {
    const decoded = decodeURIComponent(location.href);
    const m = decoded.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),([\d.]+)z/);
    if (m) {
      state.center_lat = m[1] || "";
      state.center_lon = m[2] || "";
      state.zoom = m[3] || "";
    }
  } catch {}
  return state;
}

function detectGoogleSearchQuery() {
  try {
    const el =
      document.querySelector("input#searchboxinput") ||
      document.querySelector('input[aria-label*="Search"]') ||
      document.querySelector('input[aria-label*="Поиск"]');
    return el ? String(el.value || el.textContent || "").trim() : "";
  } catch {
    return "";
  }
}

function getSnapshotContext() {
  return {
    source: "google",
    query: detectGoogleSearchQuery(),
    title: document.title || "",
    page_url: location.href,
    map_state: parseGoogleMapStateFromUrl(),
    captured_at: new Date().toISOString()
  };
}

// ===== shared API for floating overlay =====
window.__MAPS_EXPORT_COLLECTOR__ = {
  source: "google",
  columns: COLUMN_ORDER,
  collect: (opts = {}) => collectPlaces(Boolean(opts.autoScroll)),
  context: getSnapshotContext
};

// === протокол, совместимый с popup.js ===
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "PING") {
    sendResponse({ ok: true });
    return;
  }

  if (msg?.type === "GET_CONTEXT") {
    try {
      sendResponse({ ok: true, context: getSnapshotContext() });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }

  if (msg?.type === "COLLECT") {
    (async () => {
      try {
        const rows = await collectPlaces();
        sendResponse({
          ok: true,
          rows,
          columns: COLUMN_ORDER
        });
      } catch (e) {
        console.error("Google Maps collector error:", e);
        sendResponse({
          ok: false,
          error: String(e),
          rows: [],
          columns: COLUMN_ORDER
        });
      }
    })();
    return true;
  }
});
