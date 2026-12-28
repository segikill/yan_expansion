"""Local fixtures only. No user browser, network or downloads."""
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chromium", headless=True)
    p = browser.new_page()
    p.route("https://**/*", lambda route: route.abort())
    p.goto((root/"tests/detail_parser.test.html").as_uri())
    assert p.locator("html").get_attribute("data-test-result") == "PASS", p.locator("#test-output").inner_text()[:1000]
    p.evaluate("window.chrome ||= {};chrome.runtime={onMessage:{addListener(){}}}")
    for file in ("google_content", "xlsx.full.min", "session_log", "session_export", "two_gis_detail_parser"):
        p.add_script_tag(path=str(root/(file+".js")))
    p.add_script_tag(content=(root/"enrichment.js").read_text("utf8").replace(
        '  document.addEventListener("DOMContentLoaded"', '  Object.assign(window,{detailRow,fillImportedSheet});document.addEventListener("DOMContentLoaded"'))
    p.evaluate("""() => {
      const check=(v,why)=>{if(!v) throw Error(why)};
      function parse(html) {
        const card=document.createElement('div');
        card.innerHTML='<a href="https://www.google.com/maps/place/test/" aria-label="Test 95"></a>'+html;
        return parsePlaceFromCard(card,0);
      }
      const ru=parse('<div>promo</div><span role="img" aria-label="4,7-звездочные Отзывов: 1 421"></span><div class="W4Efsd"><span><span>Кафе</span></span><span> · ул. Мира, 352</span></div>');
      check(ru.rating==='4.7' && ru.reviews==='1421' && ru.address==='ул. Мира, 352' && ru.categories_all==='Кафе','ru');
      const en=parse('<span aria-label="4.3 stars 2,128 reviews"></span>');
      check(en.rating==='4.3' && en.reviews==='2128' && !en.address,'en');
      const none=parse('Нет отзывов · цены 300,00');
      check(!none.rating && !none.reviews && !none.address,'absent');
      const pair=parse('Test 954,8(30 348)');
      check(pair.rating==='4.8' && pair.reviews==='30348','text');
      const attrs={'Номеров':'7','Кухня':'русская, грузинская','Средний счёт':'900 ₽','Количество столов в зале для посадки':'12','Способ оплаты':'СБП'};
      const row=detailRow({source:'yandex',categories_all:'Гостиница | Кафе'},{category_data:{raw_attributes:attrs}});
      check(row['Количество номеров']===7 && row['Кухня'].length===2 && !row['Посадочных мест'] && row['Способы оплаты'][0]==='СБП','mixed');
      const beds='Количество мест размещения';
      const raw='hotel_capacity: До 67 мест | hotel_class_2: 2 звезды';
      const old=XLSX.utils.aoa_to_sheet([['URL','Все особенности','Количество номеров'],['test',raw,'']]);
      for(let i=0;i<2;i++) fillImportedSheet(old,XLSX.utils.decode_range(old['!ref']),0,new Map([[1,{source:'2gis',status:'success'}]]),{});
      const [headers,values]=XLSX.utils.sheet_to_json(old,{header:1});
      check(headers.filter(h=>h===beds).length===1 && values[headers.indexOf(beds)]===67 && !values[2] && values[1]===raw,'hotel capacity');
      const sheet=XLSX.utils.aoa_to_sheet([['url','Все особенности','Кухня','Средний счёт','Тип заведения'],['test','Кухня: русская | Средний счёт: 700 ₽ | Тип заведения: бар','Своя']]);
      sheet.E2={t:'s',f:'"test"',v:''};
      const fill=()=>fillImportedSheet(sheet,XLSX.utils.decode_range(sheet['!ref']),0,new Map([[1,{source:'yandex',status:'success'}]]),{});
      fill();const ref=sheet['!ref'];fill();
      check(sheet.C2.v==='Своя' && sheet.D2.v==='700 ₽' && sheet.E2.f && ref===sheet['!ref'],'xlsx');
    }""")
    browser.close()
    print("PASS Yandex fixtures, mixed categories, Google RU/EN, legacy XLSX, formulas, second export")
