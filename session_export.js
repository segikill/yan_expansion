(() => {
  const OBJECT_COLS = [
    "object_key", "source", "org_id", "title", "rating", "reviews",
    "categories_all", "address", "photos_count",
    "lat", "lon", "url"
  ];

  const TRAVEL_COLS = {
    "Цена за ночь, ₽": "nightly_price",
    "Номер в предложении": "room",
    "Заезд для цены": "checkin",
    "Выезд для цены": "checkout",
    "Взрослых для цены": "adults",
    "Возраст детей для цены": "children_ages",
    "Номеров в поиске": "rooms"
  };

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

  globalThis.exportMapsSession = function(session) {
    if (typeof XLSX === "undefined") {
      throw new Error("Не удалось загрузить XLSX");
    }

    const objects = Object.values(session.objects || {});
    if (!objects.length) return false;

    const wb = XLSX.utils.book_new();
    const columns = [...OBJECT_COLS];
    if (objects.some((row) => row.source === "travel")) columns.push(...Object.keys(TRAVEL_COLS), "Количество номеров");
    const rows = objects.map((object) => {
      const row = { ...object, ...MapsSessionLog.normalizeCoordinatePair(object) };
      if (row.source !== "travel") return normalizeForSheet(row, columns);
      const offer = Object.fromEntries(Object.entries(TRAVEL_COLS).map(([label, key]) => [label, row.travel_offer?.[key]]));
      return normalizeForSheet({ ...row, ...offer, "Количество номеров": row.room_count }, columns);
    });
    XLSX.utils.book_append_sheet(wb, sheetFromRows(columns, rows), "objects");

    const ts = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${ts.getFullYear()}${pad(ts.getMonth()+1)}${pad(ts.getDate())}_${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
    const last = session.snapshots[session.snapshots.length - 1];
    const sourcePart = safeFilePart(last?.source || "maps");
    const queryPart = safeFilePart(last?.query || "session");
    const fname = `maps_export_${sourcePart}_${queryPart}_${stamp}.xlsx`;

    if (typeof XLSX.writeFileXLSX === "function") {
      XLSX.writeFileXLSX(wb, fname, { compression: true });
    } else {
      XLSX.writeFile(wb, fname, { bookType: "xlsx", bookSST: true, compression: true });
    }
    return true;
  };
})();
