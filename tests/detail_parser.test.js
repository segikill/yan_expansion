(function runDetailParserTest() {
  function fixture({ type = "LocalBusiness", name, category, features, status = "", schedule = "" }) {
    const doc = document.implementation.createHTMLDocument(name);
    doc.head.innerHTML = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": type,
      name,
      category
    })}<\/script>`;
    doc.body.innerHTML = `
      <nav><span class="breadcrumbs-view__breadcrumb">Карты</span><span class="breadcrumbs-view__breadcrumb">Ставрополь</span></nav>
      <h1 class="orgpage-header-view__header">${name}</h1>
      <div class="business-categories-view__category">${category}</div>
      <div class="business-working-status-view">${status}</div>
      <div class="schedule-fixture">${schedule}</div>
      <div class="business-features-view">${features}</div>`;
    return doc;
  }

  const valued = (label, value) => `
    <div class="business-features-view__valued">
      <span class="business-features-view__valued-title">${label}:</span>
      <span class="business-features-view__valued-value">${value}</span>
    </div>`;

  const base = globalThis.MapsDetailParser.parseDocument(document, "https://yandex.ru/maps/org/otel_sever/1234567890/");
  const food = globalThis.MapsDetailParser.parseDocument(fixture({
    type: "Restaurant",
    name: "Барбари",
    category: "Ресторан",
    features: valued("Средний счёт", "700–1500 ₽") + valued("Цены", "выше среднего") + valued("Кухня", "грузинская, кавказская")
  }), "https://yandex.ru/maps/org/barbari/1882043913/?tab=features");
  const hotel = globalThis.MapsDetailParser.parseDocument(fixture({
    type: "Hotel",
    name: "Центральный",
    category: "Гостиница",
    status: "Открыто до 19:00",
    schedule: "Понедельник 08:00–19:00 | Вторник 08:00–19:00 | Среда 08:00–19:00 | Четверг 08:00–19:00 | Пятница 08:00–19:00 | Суббота 10:00–17:00 | Воскресенье 10:00–17:00",
    features: valued("Количество звёзд", "3") + valued("Тип гостиницы", "бизнес-отель") + valued("Номеров", "85") +
      valued("Цена номера (час)", "3200–10900 ₽") + valued("Время заезда", "14:00") + valued("Дата постройки", "2016") + valued("Время выезда", "12:00")
  }), "https://yandex.ru/maps/org/tsentralny/114820473902/?tab=features");
  const parking = globalThis.MapsDetailParser.parseDocument(fixture({
    name: "Автомобильная парковка",
    category: "Автомобильная парковка",
    features: valued("Парковка", "неохраняемая, открытая, уличная, бесплатная")
  }), "https://yandex.ru/maps/org/avtomobilnaya_parkovka/63212781665/?tab=features");
  const lateFood = globalThis.MapsDetailParser.parseDocument(fixture({
    type: "Restaurant",
    name: "Позднее кафе",
    category: "Кафе",
    status: "Открыто до 00:00",
    schedule: "Понедельник 11:00–00:00 | Вторник 11:00–00:00",
    features: ""
  }), "https://yandex.ru/maps/org/late_food/9988776655/");

  const checks = {
    base_org_id: base.org_id === "1234567890",
    base_title: base.title === "\u041e\u0442\u0435\u043b\u044c \u0421\u0435\u0432\u0435\u0440",
    base_phone: base.phones.includes("+7 8152 000-000"),
    base_website: base.websites.includes("https://hotel.example/"),
    base_rating: base.rating === "4,8",
    base_reviews: base.reviews === "123",
    base_adapter: base.category_data.adapter_id === "hotel",
    base_categories_clean: JSON.stringify(base.categories) === JSON.stringify(["Гостиница"]),
    base_categories_all: JSON.stringify(base.categories_all) === JSON.stringify(["Гостиница"]),
    base_category_first: base.category_first === "Гостиница",
    base_room_count: base.category_data.fields.room_count === 48,
    food_adapter: food.category_data.adapter_id === "food",
    food_categories_clean: JSON.stringify(food.categories) === JSON.stringify(["Ресторан"]),
    average_bill: food.category_data.fields.average_bill === "700–1500 ₽",
    price_level: food.category_data.fields.price_level === "выше среднего",
    cuisine: food.category_data.fields.cuisine.length === 2,
    hotel_adapter: hotel.category_data.adapter_id === "hotel",
    hotel_stars: hotel.category_data.fields.star_rating === "3",
    hotel_type: hotel.category_data.fields.hotel_type === "бизнес-отель",
    hotel_rooms: hotel.category_data.fields.room_count === 85,
    hotel_price: hotel.category_data.fields.room_price === "3200–10900 ₽",
    hotel_checkin: hotel.category_data.fields.checkin_time === "14:00",
    hotel_year: hotel.category_data.fields.construction_year === 2016,
    hotel_checkout: hotel.category_data.fields.checkout_time === "12:00",
    hotel_opening_hours: hotel.opening_hours.includes("Понедельник 08:00–19:00"),
    hotel_working_status: hotel.working_status === "Открыто до 19:00",
    hotel_close_time: hotel.close_time === "19:00",
    midnight_opening_hours: lateFood.opening_hours.includes("Понедельник 11:00–00:00"),
    midnight_working_status: lateFood.working_status === "Открыто до 00:00",
    midnight_close_time: lateFood.close_time === "00:00",
    parking_adapter: parking.category_data.adapter_id === "parking",
    parking_free: parking.category_data.fields.paid === false,
    parking_unguarded: parking.category_data.fields.guarded === false,
    parking_open: parking.category_data.fields.open_air === true,
    parking_street: parking.category_data.fields.street === true,
    short_org_id: globalThis.MapsDetailParser.orgIdFromUrl("https://yandex.ru/maps/org/1234567890/?tab=features") === "1234567890",
    short_org_gallery: globalThis.MapsDetailParser.orgIdFromUrl("https://yandex.ru/maps/org/1234567890/gallery/") === "1234567890",
    short_org_no_slash: globalThis.MapsDetailParser.orgIdFromUrl("https://yandex.ru/maps/org/1234567890") === "1234567890",
    malformed_org_id: !globalThis.MapsDetailParser.orgIdFromUrl("https://yandex.ru/maps/org/123456abc/"),
    whatshere_org_id: globalThis.MapsDetailParser.orgIdFromUrl("https://yandex.ru/maps/36/stavropol/?whatshere%5Buri%5D=ymapsbm1%3A%2F%2Forg%3Foid%3D63212781665") === "63212781665"
  };
  const passed = Object.values(checks).every(Boolean);
  document.documentElement.dataset.testResult = passed ? "PASS" : "FAIL";
  const output = document.createElement("pre");
  output.id = "test-output";
  output.textContent = JSON.stringify({ passed, checks, results: { base, food, hotel, parking } }, null, 2);
  document.body.appendChild(output);
})();
