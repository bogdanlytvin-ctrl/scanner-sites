import "./setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { displayName, isEmptyEntry, isJunkName, isPublicSite, withoutBlanks, cleanAddress, isPublicBody, mobileUa, refreshSaved } = await import("../src/lib/lead-rules.ts");

test("an address names the city once and leaves out the country", () => {
  assert.equal(cleanAddress("вул. Зелена, 5, Львів, Україна, 79007, Львів"), "вул. Зелена, 5, Львів, 79007");
  assert.equal(cleanAddress("Katedralna Square 1, Lviv, Львів"), "Katedralna Square 1, Lviv");
  assert.equal(cleanAddress("вул. Київська 10, Київ"), "вул. Київська 10, Київ");
  assert.equal(cleanAddress("вул. Франка, 12, кв. 12, 12"), "вул. Франка, 12, кв. 12, 12");
  assert.equal(cleanAddress("N/A"), "N/A");
  assert.equal(cleanAddress(""), "");
});

test("public bodies are recognised, ordinary businesses with similar words are not", () => {
  for (const name of ["Кваліфікаційно-дисциплінарна комісія адвокатури", "Центр захисту прав людини", "КНП «Міська лікарня №4»", "Львівська міська рада",
    "Департамент освіти", "Головне управління юстиції", "Центр надання безоплатної вторинної правової допомоги", "Міська стоматологічна поліклініка №1",
    "ГО «Наше місто»", "Комунальне некомерційне підприємство «Центр»", "Рада адвокатів Львівської області", "Комітет Ради адвокатів Львівської області"]) assert.ok(isPublicBody(name), name);
  for (const name of ["Комісійний магазин", "Кафе «Рада»", "Радість", "Центр управління нерухомістю", "Адвокат Комісаренко", "Юридична компанія «Право»",
    "Міська стоматологія", "Стоматологічна клініка", "КПД Сервіс", "Гончарня", "Міська служба таксі", "Приватна лікарня «Добробут»", "Судовий адвокат Іваненко", "Фонд-Сервіс", "БФ Шина"])
    assert.ok(!isPublicBody(name), name);
  assert.ok(isPublicBody("Будь-що", "ngo"));
});

test("messenger buttons only for Ukrainian mobile numbers", () => {
  for (const phone of ["+380 67 123 45 67", "0671234567", "(067) 123-45-67", "380671234567", "8 067 123 45 67", "+380671234567; +380501112233"]) assert.equal(mobileUa(phone), "+380671234567", phone);
  for (const phone of ["+380322123456", "0322 12 34 56", "+48 512 345 678", "+0671234567", "N/A", "", null, "067"]) assert.equal(mobileUa(phone), "", String(phone));
});

const saved = { name: "Maxilla", website: "https://m.example", priority: "high", confidence: "verified", checkedAt: "2026-12-19T08:00:00Z", kind: "site", score: 59,
  evidence: [], contact: { kind: "phone", value: "+380671234567", source: "" }, suggestion: "Запропонуйте прискорити сайт на телефоні." };
test("a saved card rated on slowness alone steps down without a new check", () => {
  const slow = { label: "Повільний на телефоні: швидкість 35/100 (основний вміст за 9 с)", strong: true };
  const lead = { ...saved, summary: "На сайті немає: швидкості на телефоні (35/100).", gaps: [slow] };
  const fresh = refreshSaved(lead);
  assert.equal(fresh.priority, "low");
  assert.ok(fresh.score < 45);
  assert.equal(fresh.summary, "Сайт працює, але є що покращити (1 пункт).");
  assert.equal(lead.priority, "high", "the original is not changed");
  assert.deepEqual(refreshSaved(fresh), fresh, "repeating changes nothing");
});

test("saved cards lose claims that the new checks would not make", () => {
  const wp = refreshSaved({ ...saved, summary: "На сайті немає: оновлень безпеки (WordPress 4.2), зворотного зв'язку.", gaps: [{ label: "WordPress 4.2 — версія без оновлень безпеки", strong: true }, { label: "Немає зворотного зв'язку: ні форми", strong: true }] });
  assert.equal(wp.summary, "На сайті немає: зворотного зв'язку.");
  assert.equal(wp.gaps.length, 1);
  const only = refreshSaved({ ...saved, summary: "На сайті немає: оновлень безпеки (WordPress 4.2).", gaps: [{ label: "WordPress 4.2 — версія без оновлень безпеки", strong: true }] });
  assert.deepEqual([only.priority, only.gaps.length], ["low", 0]);
  assert.match(only.summary, /Явної проблеми/);
  const dead = { ...saved, kind: "dead", summary: "Сайт компанії не відповів тричі поспіль.", evidence: [{ label: "Повторна перевірка · немає відповіді", url: "x" }] };
  assert.deepEqual([refreshSaved(dead).kind, refreshSaved(dead).priority], ["unclear", "review"]);
  assert.deepEqual(refreshSaved(refreshSaved(dead)), refreshSaved(dead));
  const proven = { ...dead, evidence: [{ label: "Друга перевірка з іншого сервера · немає відповіді", url: "x" }] };
  assert.deepEqual([refreshSaved(proven).kind, refreshSaved(proven).priority, refreshSaved(proven).score], ["dead", "high", 90]);
  const gone = { ...dead, summary: "Домен сайту x.ua більше не існує (не продовжено) — посилання з карти веде в нікуди." };
  assert.equal(refreshSaved(gone).kind, "dead");
  const social = refreshSaved({ ...saved, kind: undefined, website: "N/A", confidence: "partial", summary: "Замість власного сайту — лише сторінка в соцмережі." });
  assert.deepEqual([social.kind, social.priority, social.website, social.score <= 65], ["social", "review", "", true]);
});

test("empty values, nameless entries and street names", () => {
  assert.deepEqual(withoutBlanks({ website: "N/A", phone: " - ", email: "none", address: "null", name: "N/A" }), { website: "", phone: "", email: "", address: "", name: "N/A" });
  for (const name of ["Зубы", "Стоматология", "Стоматолог", "Сичеславская Набережная 27", "вул. Зелена, 5", "Приватний стоматологічний кабінет", "Адвокат"]) assert.ok(isJunkName(name), name);
  for (const name of ["Дентис", "Набережна", "Кафе 27", "Адвокат Іваненко", "Implant Academy", "Лабораторія 5", "Стоматологія Посмішка", "Street 21 Barbershop", "Зубна Фея"]) assert.ok(!isJunkName(name), name);
  assert.ok(isEmptyEntry({ name: "Зубы" }));
  assert.ok(isEmptyEntry({ name: "Дентис" }));
  assert.ok(!isEmptyEntry({ name: "Дентис", instagram: "https://instagram.com/d" }));
  assert.ok(!isEmptyEntry({ name: "Зубы", phone: "+380671234567" }));
});

test("public sites by domain, title and signature", () => {
  const site = (over) => ({ host: "x.ua", title: "Клініка", text: "", ...over });
  assert.ok(isPublicSite(site({ host: "www.dniprorada.gov.ua" }), "X"));
  assert.ok(isPublicSite(site({ host: "city.gov" }), "X"));
  assert.ok(!isPublicSite(site({ host: "govard.com.ua" }), "X"));
  assert.ok(isPublicSite(site({ title: "КНП Поліклініка №3" }), "X"));
  assert.ok(!isPublicSite(site({ title: "Адвокат: захисту прав споживачів" }), "X"));
  for (const name of ["Stadtverwaltung Köln", "Gmina Wieliczka", "Leeds City Council", "Rathaus"]) assert.ok(isPublicBody(name), name);
  for (const name of ["Rathaus Apotheke", "Restaurant Rathauskeller", "Council Coffee", "Адвокат із захисту прав споживачів"]) assert.ok(!isPublicBody(name), name);
});

const DOMAIN_CARD = { ...saved, summary: "На сайті немає: продовженого домену (до 04.01.2027).", gaps: [{ label: "Домен закінчується 04.01.2027 (через 21 день) — якщо не продовжити, сайт зникне", strong: true }], expiry: { what: "domain", date: "2027-01-04T00:00:00Z" } };
test("a saved domain date: a reminder until the last week, then hot; nothing once it passed unchecked", () => {
  const early = refreshSaved(DOMAIN_CARD, Date.parse("2026-12-19T10:00:00Z"));
  assert.equal(early.gaps[0].label, "Домен закінчується 04.01.2027 — якщо не продовжити, сайт зникне");
  assert.deepEqual([early.priority, early.score, early.summary], ["review", 55, "Сайт працює, але є що покращити (1 пункт)."]);
  const last = refreshSaved(DOMAIN_CARD, Date.parse("2026-12-30T10:00:00Z"));
  assert.deepEqual([last.priority, last.score], ["high", 80]);
  const passed = refreshSaved(DOMAIN_CARD, Date.parse("2027-01-20T10:00:00Z"));
  assert.equal(passed.expiry, undefined);
  assert.equal(passed.gaps.length, 0);
  assert.notEqual(passed.priority, "high");
  assert.match(passed.suggestion, /Перевірити ще раз/);
  const lapsed = refreshSaved({ ...DOMAIN_CARD, checkedAt: "2027-01-10T00:00:00Z" }, Date.parse("2027-01-20T10:00:00Z"));
  assert.deepEqual([lapsed.priority, lapsed.score], ["high", 95]);
  const both = refreshSaved({ ...DOMAIN_CARD, summary: "На сайті немає: продовженого домену (до 04.01.2027), мобільної версії.", gaps: [...DOMAIN_CARD.gaps, { label: "Не адаптований під телефон", strong: true }] }, Date.parse("2026-12-19T10:00:00Z"));
  assert.ok(both.gaps.every(g => g.strong));
  for (const now of ["2026-12-19", "2026-12-30", "2027-01-20"]) { const once = refreshSaved(DOMAIN_CARD, Date.parse(now)); assert.deepEqual(refreshSaved(once, Date.parse(now)), once, now); }
});

test("private places are not taken for public ones", () => {
  for (const name of ["Дитяча поліклініка Добробут", "Дитяча поліклініка «Добробут»", "Поліклініка 24", "City Hall Barbershop", "Department of Coffee", "КП-Сервіс"]) assert.ok(!isPublicBody(name), name);
  for (const name of ["Дитяча поліклініка", "Дитяча поліклініка Деснянського району", "Дитяча поліклініка № 24", "Поліклініка №24", "Поліклініка 241", "City Hall", "Town Hall of Leeds", "Department of Health", "КП «Водоканал»"]) assert.ok(isPublicBody(name), name);
});

test("a saved public body steps down unless the user already works on it", () => {
  const body = { ...saved, name: "Комісія адвокатури", kind: "no-site", summary: "", status: "new" };
  assert.equal(refreshSaved(body).priority, "low");
  assert.equal(refreshSaved({ ...body, status: "contacted" }).kind, "no-site");
});

test("cards with missing fields survive", () => {
  assert.doesNotThrow(() => refreshSaved({ name: "X", priority: "review" }));
});

test("municipal clinics and charities by name; private lawyers and clinics are not", () => {
  for (const name of ["Стоматологическая поликлиника 1", "Стоматологическая поликлиника №1", "Дитяча стоматологічна поліклініка №3", "Детская поликлиника", "Поліклініка № 5", "Центр юридичної допомоги військовослужбовцям", "БФ Надія", "ГО Разом", "Благодійна організація Світло"]) assert.ok(isPublicBody(name), name);
  for (const name of ["Поліклініка Оберіг", "Дитяча стоматологія", "Стоматологія 32", "Адвокат з допомоги військовим", "Адвокатське бюро допомоги військовослужбовцям", "Центр юридичної допомоги", "Голуб"]) assert.ok(!isPublicBody(name), name);
  const old = refreshSaved({ ...saved, name: "Стоматологическая поликлиника 1", priority: "high", score: 97, status: "new" });
  assert.deepEqual([old.kind, old.priority, old.score], ["public", "low", 0]);
});

test("a card named only by its niche shows the company's domain", () => {
  assert.equal(displayName({ name: "Адвокат", website: "http://www.prolex.net.ua/", kind: "dead" }), "prolex.net.ua");
  assert.equal(displayName({ name: "Юридична фірма", website: "https://firma.example" }), "firma.example");
  assert.equal(displayName({ name: "Зубы", website: "" }), "Зубы");
  assert.equal(displayName({ name: "Стоматолог", website: "https://facebook.com/x", kind: "social" }), "Стоматолог");
  assert.equal(displayName({ name: "Адвокат Іваненко", website: "https://x.ua" }), "Адвокат Іваненко");
});

test("a saved «the link opened» summary becomes a conclusion", () => {
  assert.equal(refreshSaved({ ...saved, summary: "Сторінка за посиланням «Контакти» відкрилася." }).summary, "Сайт працює, явної проблеми не виявлено.");
});
