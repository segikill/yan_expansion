// Run in the extension service worker, independently of collection jobs.
globalThis.checkMapsRelease = (() => {
  const key = "maps_export_release_check_v1";
  const repo = "segikill/yan_expansion";
  const interval = 24 * 60 * 60 * 1000;
  const manifest = chrome.runtime.getManifest();
  const alarm = "maps-export-release";
  let pending, shown;

  function newer(tag) {
    if (!/^v?\d+(?:\.\d+){1,3}$/i.test(tag)) return false;
    const candidate = tag.replace(/^v/i, "").split(".").map(Number);
    const current = manifest.version.split(".").map(Number);
    for (let i = 0; i < 4; i++) {
      const diff = (candidate[i] || 0) - (current[i] || 0);
      if (diff) return diff > 0;
    }
    return false;
  }

  function valid(tag, url) {
    const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/`;
    return !!url && url.startsWith(base) && /^maps-export-overlay-[\w.-]+\.zip$/i.test(url.slice(base.length));
  }

  async function dottedIcon() {
    const imageData = {};
    for (const [size, path] of Object.entries(manifest.action.default_icon)) {
      const n = Number(size);
      const bitmap = await createImageBitmap(await (await fetch(chrome.runtime.getURL(path))).blob());
      const ctx = new OffscreenCanvas(n, n).getContext("2d");
      ctx.drawImage(bitmap, 0, 0, n, n);
      bitmap.close();
      ctx.beginPath();
      ctx.arc(n * .79, n * .21, n * .155, 0, 2 * Math.PI);
      ctx.strokeStyle = "#071728";
      ctx.lineWidth = n * .10;
      ctx.stroke();
      ctx.fillStyle = "#ffab32";
      ctx.fill();
      imageData[n] = ctx.getImageData(0, 0, n, n);
    }
    return {imageData};
  }

  async function check() {
    let cached = (await chrome.storage.local.get(key))[key];
    if (!cached || !(Date.now() - cached.checkedAt < interval)) {
      try {
        const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
          credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5000)
        });
        if (response.ok) {
          const release = await response.json();
          const tag = release.draft || release.prerelease ? "" : release.tag_name;
          const asset = release.assets?.find(a => valid(tag, a.browser_download_url) &&
            a.browser_download_url.endsWith("/" + encodeURIComponent(a.name)));
          cached = {checkedAt: Date.now(), tag, url: asset?.browser_download_url || ""};
          await chrome.storage.local.set({[key]: cached});
        }
      } catch { /* Keep the last confirmed result when offline. */ }
    }
    const update = cached && newer(cached.tag) && valid(cached.tag, cached.url) ? cached : null;
    const version = update ? update.tag.replace(/^v/i, "") : "";
    if (version !== shown) {
      try {
        await chrome.action.setIcon(update ? await dottedIcon() : {path: manifest.action.default_icon});
        await chrome.action.setTitle({title: version ? `Maps Export · Доступна версия ${version}` : manifest.name});
        shown = version;
      } catch { /* Keep the download link usable if toolbar icons are unavailable. */ }
    }
    return update;
  }
  function refresh() {
    return pending ||= check().finally(() => { pending = null; });
  }
  function start() {
    chrome.alarms.create(alarm, {periodInMinutes: 60});
    refresh().catch(() => {});
  }
  chrome.runtime.onInstalled.addListener(start);
  chrome.runtime.onStartup.addListener(start);
  chrome.alarms.onAlarm.addListener(event => {
    if (event.name === alarm) refresh().catch(() => {});
  });
  return refresh;
})();
