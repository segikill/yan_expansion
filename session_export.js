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

  function travelOfferFields(base, detail) {
    const offer = base.travel_offer || detail?.travel_offer || {};
    const fields = {};
    for (const [label, key] of Object.entries(TRAVEL_COLS)) {
      fields[label] = offer[key] ?? "";
      if (detail && key === "room") {
        fields["Характеристики номеров"] = detail.category_data?.fields?.room_characteristics || [];
      }
    }
    return fields;
  }

  function cellValue(value) {
    if (Array.isArray(value)) return value.join(" | ");
    if (value && typeof value === "object") return JSON.stringify(value);
    return value ?? "";
  }

  function sheetFromRows(columns, rows, minWidth = 12, padding = 3) {
    const values = [columns];
    for (const row of rows) values.push(columns.map(key => cellValue(row[key])));
    const sheet = XLSX.utils.aoa_to_sheet(values);
    sheet["!cols"] = columns.map(key => ({ wch: Math.min(Math.max(key.length + padding, minWidth), 55) }));
    return sheet;
  }

  function safeFilePart(v) {
    const s = String(v || "").trim();
    if (!s) return "session";
    return s.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, "_").slice(0, 80);
  }

  globalThis.MapsSheet = { sheetFromRows, safeFilePart, travelOfferFields, cellValue };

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
      if (row.source === "travel") Object.assign(row, travelOfferFields(row), { "Количество номеров": row.room_count });
      return row;
    });
    XLSX.utils.book_append_sheet(wb, sheetFromRows(columns, rows, 10, 4), "objects");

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
