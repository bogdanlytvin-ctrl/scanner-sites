import "./setup.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { todayList } = await import("../src/lib/today.ts");

const NOW = Date.parse("2026-12-23T10:00:00Z");
const camps = [{ id: "c", country: "ua" }, { id: "de", country: "de" }];
let n = 0;
const lead = over => ({ id: "l" + ++n, campaignId: "c", name: "Ромашка " + n, website: "https://www.romashka.example/", status: "new", priority: "high", confidence: "verified", kind: "dead", score: 90,
  checkedAt: "2026-12-23T08:00:00Z", summary: "Домен сайту romashka.example більше не існує (не продовжено).", gaps: [], evidence: [], suggestion: "", contact: { kind: "phone", value: "+38067" + String(1000000 + n), source: "" }, ...over });
const list = (leads, sender) => todayList(leads, camps, sender, NOW);

test("five a day: the best first; written ones count, skipped ones are replaced", () => {
  const all = Array.from({ length: 8 }, (_, i) => lead({ score: 80 + i }));
  assert.deepEqual(list(all).picks.map(p => p.rank), [287, 286, 285, 284, 283]);
  all[7] = { ...all[7], status: "contacted", history: [{ status: "contacted", at: "2026-12-23T09:00:00Z" }] };
  all[6] = { ...all[6], status: "skipped" };
  const after = list(all);
  assert.deepEqual([after.done, after.picks.length, after.picks[0].rank], [1, 4, 285]);
  // An answer on the same day does not give the place back; undo does; yesterday's letter does not count.
  assert.equal(list([{ ...all[7], status: "replied" }]).done, 1);
  assert.equal(list([{ ...all[7], status: "new" }]).done, 0);
  assert.equal(list([{ ...all[7], history: [{ status: "contacted", at: "2026-12-22T21:59:00Z" }] }]).done, 0);
  assert.equal(list([{ ...all[7], history: [{ status: "contacted", at: "2026-12-22T22:01:00Z" }] }]).done, 1, "the day starts at midnight in Kyiv");
});

test("no reason, no contact, a public body or another country: not in the list", () => {
  for (const over of [{ kind: "unclear" }, { kind: "public" }, { kind: "foreign" }, { contact: null }, { campaignId: "de" }, { status: "replied" }, { kind: "site", summary: "Сайт працює, явної проблеми не виявлено." },
    { kind: "site", summary: "Назви компанії на сторінці немає — перевірте, що сайт ще їхній. На сайті немає: HTTPS.", gaps: [{ label: "Немає HTTPS — x", strong: true }] }, { kind: "no-site", website: "", name: "Стоматологія" }])
    assert.equal(list([lead(over)]).picks.length, 0, JSON.stringify(over));
});

test("one phone in two searches is written to once", () => {
  const contact = { kind: "phone", value: "067 111 22 33", source: "" };
  assert.equal(list([lead({ contact }), lead({ contact })]).picks.length, 1);
  assert.equal(list([lead({ contact }), lead({ contact, status: "contacted" })]).picks.length, 0);
});

test("the message says only what was found", () => {
  const text = (over, sender) => list([lead({ name: "Ромашка", ...over })], sender).picks[0];
  assert.match(text({}, { name: "Богдан" }).text, /Мене звати Богдан, роблю сайти.*romashka\.example, але такої адреси вже немає/s);
  assert.match(text({}).text, /^Добрий день! Я роблю сайти/);
  const domain = text({ kind: "site", summary: "Сайт працює", expiry: { what: "domain", date: "2027-01-08T00:00:00Z" } });
  assert.equal(domain.reason, "Домен оплачено до 08.01.2027");
  assert.match(domain.text, /Може, ви вже плануєте продовжити/);
  const gaps = text({ kind: "site", summary: "На сайті немає: мобільної версії.", gaps: [{ label: "Не адаптований під телефон (x)", strong: true }, { label: "Немає аналітики", strong: false }] });
  assert.match(gaps.text, /як це виправити/);
  assert.match(domain.text, /як продовжити\.$/);
  assert.match(gaps.text, /помітив: на телефоні сторінка дрібна, її незручно читати\./);
  assert.doesNotMatch(gaps.text, /аналітик/);
  assert.match(text({ kind: "no-site", website: "", priority: "review" }).text, /на карті й не побачив вашого сайту/);
});

test("the way to reach: mobile, page, mail, landline; an old check is marked", () => {
  const one = over => list([lead(over)]).picks[0];
  assert.equal(one({}).channel, "mobile");
  assert.equal(one({ contact: { kind: "phone", value: "+380322611324", source: "" } }).channel, "phone");
  assert.equal(one({ contact: { kind: "phone", value: "+380322611324", source: "" }, email: "a@b.ua" }).channel, "email");
  assert.equal(one({ contact: { kind: "social", value: "https://instagram.com/x", source: "" } }).channel, "social");
  // A mailbox at the lost domain is lost too; the landline is what remains.
  assert.equal(one({ contact: { kind: "email", value: "info@romashka.example", source: "" }, phone: "+380322611324" }).channel, "phone");
  assert.equal(one({ contact: { kind: "email", value: "info@romashka.example", source: "" } }), undefined);
  assert.equal(one({ contact: { kind: "email", value: "romashka@gmail.com", source: "" } }).channel, "email");
  assert.equal(one({}).stale, false);
  assert.equal(one({ checkedAt: "2026-12-01T00:00:00Z" }).stale, true);
});
