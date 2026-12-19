import "./setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { cleanAddress, isPublicBody, mobileUa, refreshSaved } = await import("../src/lib/lead-rules.ts");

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
  const very = { ...lead, summary: "На сайті немає: швидкості на телефоні (14/100).", gaps: [{ ...slow, label: slow.label.replace("35", "14") }] };
  assert.equal(refreshSaved(very).priority, "high");
  const booking = { ...lead, summary: "На сайті немає: онлайн-запису, швидкості на телефоні (35/100).", gaps: [{ label: "Немає онлайн-запису", strong: true }, slow] };
  assert.equal(refreshSaved(booking).priority, "high");
});

test("a saved card loses the day count that was true only on the day of the check", () => {
  const r = refreshSaved({ ...saved, summary: "На сайті немає: продовженого домену (до 04.01.2027).", gaps: [{ label: "Домен закінчується 04.01.2027 (через 21 день) — якщо не продовжити, сайт зникне", strong: true }] });
  assert.equal(r.gaps[0].label, "Домен закінчується 04.01.2027 — якщо не продовжити, сайт зникне");
  assert.equal(r.priority, "high");
});

test("a saved public body steps down unless the user already works on it", () => {
  const body = { ...saved, name: "Комісія адвокатури", kind: "no-site", summary: "", status: "new" };
  assert.equal(refreshSaved(body).priority, "low");
  assert.equal(refreshSaved({ ...body, status: "contacted" }).priority, "high");
});

test("cards with missing fields survive", () => {
  assert.doesNotThrow(() => refreshSaved({ name: "X", priority: "review" }));
});
