import { test } from "node:test";
import assert from "node:assert/strict";
import { storage } from "./support.mjs";
import { Workspace, workspaceRequest } from "../worker/workspace.js";

const site = {
  name: "Clinic",
  osmId: "node/42",
  website: "https://example.org",
  phone: "+380000000000",
  address: "Street",
  email: "",
};
const params = {
  action: "create",
  city: "Львів",
  country: "ua",
  query: "стоматологія",
  radius: 5,
  cadence: "daily",
  service: "booking",
};
const assessment = {
  priority: "review",
  confidence: "partial",
  checkedAt: new Date().toISOString(),
  evidence: [],
  contact: null,
  summary: "test",
  suggestion: "",
};
function environment(extra) {
  const objects = new Map();
  const ns = {
    getByName(name) {
      if (!objects.has(name))
        objects.set(
          name,
          new Workspace(storage(), {
            geocodeCity: async () => ({ lat: 1, lng: 1 }),
            discoverBusinessesAt: async () => ({
              businesses: [site],
              source: "Map",
            }),
            assessLead: async () => assessment,
            reserve: async () => true,
            ...extra,
          }),
        );
      // Letters need a sender; tests of the contacts themselves replace it.
      if (name.startsWith("user:") && !objects.get(name).setting("sender"))
        objects.get(name).sql.exec("INSERT INTO settings VALUES('sender',?)", JSON.stringify({ name: "Тест", phone: "+380501112233", telegram: "", email: "", site: "" }));
      return {
        fetch: (url, init) => objects.get(name).fetch(new Request(url, init)),
      };
    },
  };
  return { objects, ns };
}
const makeReq = (body, cookie, origin = "https://scanner.example") =>
  new Request("https://scanner.example/api/workspace", {
    method: body ? "POST" : "GET",
    headers: {
      origin,
      "content-type": "application/json",
      cookie: cookie || "",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
const post = (w, data) =>
  w.fetch(
    new Request("https://internal/workspace", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  );
async function tick(w, id) {
  const c = w.get(id);
  w.save(c, Date.now() - 50);
  await w.alarm();
}
test("private workspace background discovery, recurring checks and status persistence", async () => {
  const { objects, ns } = environment();
  const r = await workspaceRequest(makeReq(params), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  assert.match(r.headers.get("set-cookie"), /HttpOnly; Secure/);
  const {
    campaigns: [c],
  } = await r.json();
  const w = [...objects.entries()].find(([name]) =>
    name.startsWith("user:"),
  )[1];
  assert.equal(c.phase, "queued");
  await tick(w, c.id);
  assert.equal(w.get(c.id).phase, "checking");
  await tick(w, c.id);
  assert.equal(w.get(c.id).phase, "done");
  assert.ok(w.store.due > Date.now() + 80000000);
  let snap = await (await workspaceRequest(makeReq(null, cookie), ns)).json();
  assert.equal(snap.leads.length, 1);
  const id = snap.leads[0].id;
  await post(w, {
    action: "status",
    id,
    status: "contacted",
    notes: "зателефонувати в четвер",
  });
  for (let i = 0; i < 3; i++) await tick(w, c.id);
  snap = await (await workspaceRequest(makeReq(null, cookie), ns)).json();
  assert.equal(snap.leads.length, 1);
  assert.equal(snap.leads[0].notes, "зателефонувати в четвер");
  assert.equal(snap.leads[0].status, "contacted");
  assert.equal(
    (await (await workspaceRequest(makeReq(null), ns)).json()).campaigns.length,
    0,
  );
  const { code } = await (
    await workspaceRequest(makeReq({ action: "transfer" }, cookie), ns)
  ).json();
  assert.equal(
    (
      await (
        await workspaceRequest(makeReq({ action: "restore", code }), ns)
      ).json()
    ).leads.length,
    1,
  );
  assert.equal(
    (await workspaceRequest(makeReq({ action: "restore", code }), ns)).status,
    400,
  );
  assert.equal(
    (
      await workspaceRequest(
        makeReq(
          { action: "delete", id: c.id },
          cookie,
          "https://other.example",
        ),
        ns,
      )
    ).status,
    403,
  );
  await post(w, { action: "pause", id: c.id });
  assert.equal(w.store.due, null);
  await post(w, { action: "delete", id: c.id });
  assert.equal((await w.snapshot().json()).leads.length, 0);
});
test("bounded retries preserve errors and manual jobs end unscheduled", async () => {
  const { ns, objects } = environment({
    discoverBusinessesAt: async () => {
      throw Error("timeout");
    },
  });
  const {
    campaigns: [c],
  } = await (
    await workspaceRequest(makeReq({ ...params, cadence: "manual" }), ns)
  ).json();
  const w = [...objects.values()].at(-1);
  await tick(w, c.id);
  assert.equal(w.get(c.id).phase, "retry");
  await tick(w, c.id);
  await tick(w, c.id);
  assert.equal(w.get(c.id).phase, "error");
  assert.equal(w.store.due, null);
});
test("a paused in-flight discovery cannot resurrect its queue", async () => {
  let release, started;
  const entered = new Promise((r) => (started = r));
  const { ns, objects } = environment({
    discoverBusinessesAt: () => {
      started();
      return new Promise((r) => (release = r));
    },
  });
  const {
    campaigns: [c],
  } = await (await workspaceRequest(makeReq(params), ns)).json();
  const w = [...objects.values()].at(-1);
  const running = tick(w, c.id);
  await entered;
  await post(w, { action: "pause", id: c.id });
  release({ businesses: [site], source: "Map" });
  await running;
  assert.equal(w.get(c.id).paused, true);
  assert.equal(w.store.due, null);
});

test("phone screenshots are stored apart from leads, served only to the owner and removed with the search", async () => {
  const jpeg = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const { objects, ns } = environment({ assessLead: async () => ({ ...assessment, screenshot: jpeg }) });
  const r = await workspaceRequest(makeReq(params), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  const snap = await (await workspaceRequest(makeReq(null, cookie), ns)).json();
  const lead = snap.leads[0];
  assert.equal(lead.shot, true);
  assert.equal(lead.screenshot, undefined, "the image is not inside the lead list");
  const shotReq = cookie => new Request("https://scanner.example/api/workspace?shot=" + encodeURIComponent(lead.id), { headers: { cookie } });
  const img = await workspaceRequest(shotReq(cookie), ns);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/jpeg");
  assert.deepEqual([...new Uint8Array(await img.arrayBuffer())], [0xff, 0xd8, 0xff, 0xd9]);
  assert.equal((await workspaceRequest(shotReq(""), ns)).status, 404, "another visitor gets nothing");
  await post(w, { action: "delete", id: c.id });
  assert.equal((await workspaceRequest(shotReq(cookie), ns)).status, 404);
});

test("offer drafts: Claude text when available, a template otherwise, kept across re-checks and capped per day", async () => {
  let facts = null;
  let writerUp = true;
  const { objects, ns } = environment({
    assessLead: async () => ({ ...assessment, priority: "low", gaps: [{ label: "Немає онлайн-запису", strong: true }] }),
    writeOffer: async (f) => { facts = f; if (!writerUp) throw new Error("down"); return { subject: "Тема", text: "  Лист від Claude  " }; },
  });
  const r = await workspaceRequest(makeReq(params), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  const id = w.snapshot && (await (await workspaceRequest(makeReq(null, cookie), ns)).json()).leads[0].id;

  let snap = await (await workspaceRequest(makeReq({ action: "draft", id }, cookie), ns)).json();
  assert.deepEqual(snap.leads[0].draft.text, "Лист від Claude\n\nТест, +380501112233");
  assert.equal(snap.leads[0].draft.source, "claude");
  assert.equal(facts.city, "Львів");
  assert.equal(facts.niche, "стоматологія");
  assert.equal(facts.situation, "сайт працює, але є що покращити");
  assert.deepEqual(facts.gaps, [{ label: "Немає онлайн-запису", strong: false }], "a bonus since the new rules");

  writerUp = false;
  snap = await (await workspaceRequest(makeReq({ action: "draft", id, revision: snap.leads[0].draft.revision }, cookie), ns)).json();
  assert.equal(snap.leads[0].draft.source, "template");
  assert.match(snap.leads[0].draft.text, /Немає онлайн-запису/);
  assert.match(snap.leads[0].draft.text, /Тест, \+380501112233$/);

  await post(w, { action: "run", id: c.id });
  await tick(w, c.id);
  await tick(w, c.id);
  snap = await (await workspaceRequest(makeReq(null, cookie), ns)).json();
  assert.equal(snap.leads[0].draft.source, "template", "a re-check keeps the draft");

  const missing = await workspaceRequest(makeReq({ action: "draft", id: "nope" }, cookie), ns);
  assert.equal(missing.status, 404);
  for (let i = 0; i < 40; i++) await post(w, { action: "draft", id, revision: w.leadRow(id).draft.revision });
  const capped = await post(w, { action: "draft", id, revision: w.leadRow(id).draft.revision });
  assert.equal(capped.status, 429);
});

test("offer templates cover a missing site and a dead site", async () => {
  const { templateOffer, offerFacts } = await import("../worker/workspace.js");
  const none = templateOffer(offerFacts({ name: "Ромашка", website: "N/A", summary: "", priority: "high" }, { city: "Львів", query: "кафе" }));
  assert.match(none.subject, /Сайт для «Ромашка»/);
  assert.match(none.text, /немає власного сайту/);
  const dead = templateOffer(offerFacts({ name: "Europa", website: "http://x.ua", summary: "Домен сайту x.ua більше не існує.", priority: "high" }, { city: "Ужгород" }));
  assert.match(dead.text, /проблема: домен сайту x\.ua більше не існує\./);
});


test("a saved search can switch between manual and daily runs", async () => {
  const { objects, ns } = environment();
  const r = await workspaceRequest(makeReq({ ...params, cadence: "manual" }), ns);
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  assert.equal(w.get(c.id).phase, "done");
  assert.equal(w.get(c.id).nextAt, null);
  await post(w, { action: "cadence", id: c.id, cadence: "daily" });
  const daily = w.get(c.id);
  assert.equal(daily.cadence, "daily");
  const wait = Date.parse(daily.nextAt) - Date.now();
  assert.ok(wait > 23 * 3600_000 && wait <= 24 * 3600_000, "next run in a day");
  await post(w, { action: "cadence", id: c.id, cadence: "manual" });
  assert.equal(w.get(c.id).nextAt, null);
  assert.equal((await post(w, { action: "cadence", id: c.id, cadence: "hourly" })).status, 400);
});

test("leads keep their score and expiry and are listed by score within a priority", async () => {
  const scores = { "node/1": 55, "node/2": 91, "node/3": 70 };
  const { objects, ns } = environment({
    discoverBusinessesAt: async () => ({ businesses: Object.keys(scores).map(osmId => ({ ...site, osmId, name: "Clinic " + osmId, website: "https://" + osmId.replace("/", "") + ".example" })), source: "Map" }),
    assessLead: async b => ({ ...assessment, priority: "high", score: scores[b.osmId], expiry: b.osmId === "node/2" ? { what: "domain", date: "2026-12-01T00:00:00.000Z" } : undefined }),
  });
  const r = await workspaceRequest(makeReq(params), ns);
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  for (let i = 0; i < 5; i++) await tick(w, c.id);
  const snap = await (await w.snapshot()).json();
  assert.deepEqual(snap.leads.map(l => l.score), [91, 70, 55]);
  assert.deepEqual(snap.leads[0].expiry, { what: "domain", date: "2026-12-01T00:00:00.000Z" });
});

test("leads checked before scores existed keep a sensible place in the list", async () => {
  const { objects, ns } = environment();
  await workspaceRequest(makeReq(params), ns);
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  const put = (id, body) => w.sql.exec("INSERT INTO leads VALUES(?,?,?)", id, "c", JSON.stringify({ id, checkedAt: "2026-11-01T00:00:00Z", ...body }));
  put("old-high", { priority: "high" });
  put("new-high", { priority: "high", score: 60 });
  put("new-hot", { priority: "high", score: 90 });
  const snap = await (await w.snapshot()).json();
  assert.deepEqual(snap.leads.map(l => l.id), ["new-hot", "old-high", "new-high"]);
});

test("client report: a public snapshot without notes, signed with the sender's contacts, removable and gone with its search", async () => {
  const jpeg = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const services = {
    assessLead: async () => ({ ...assessment, priority: "high", kind: "site", summary: "На сайті немає: HTTPS.", gaps: [{ label: "Немає HTTPS — браузер позначає сайт як «Не захищено»", strong: true }],
      evidence: [{ label: "Перевірка в браузері (телефон, Lighthouse) · 41/100 · основний вміст за 6,2 с · повний звіт Google", url: "https://pagespeed.web.dev/x" }], screenshot: jpeg }),
    writeOffer: async () => ({ subject: "Тема", text: "Добрий день!\n\n[Ваше ім'я], [телефон]" }),
  };
  const { objects, ns } = environment(services);
  services.reportStore = async (path, payload) => (await ns.getByName("admission").fetch("https://internal" + path, { method: "POST", body: JSON.stringify(payload) })).ok;
  const r = await workspaceRequest(makeReq(params), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  const id = (await (await w.snapshot()).json()).leads[0].id;
  await post(w, { action: "status", id, status: "in_progress", notes: "SECRET NOTE про ціну" });
  await post(w, { action: "settings", sender: { name: "Богдан <b>", phone: "+380 50 123 45 67", telegram: "@bogdan_web", email: "bad email", site: "javascript:alert(1)" } });
  let snap = await (await workspaceRequest(makeReq({ action: "report", id }, cookie), ns)).json();
  const token = snap.leads[0].report.token;
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.deepEqual(snap.sender, { name: "Богдан <b>", phone: "+380 50 123 45 67", email: "", telegram: "@bogdan_web", site: "", priceWebsite: "", priceBooking: "" }, "bad e-mail and non-http site are dropped");
  const stored = await ns.getByName("admission").fetch("https://internal/report-get", { method: "POST", body: token });
  const body = await stored.json();
  assert.equal(body.speed, 41);
  assert.equal(body.lcp, "6,2 с");
  assert.equal(body.shot, jpeg);
  assert.equal(body.sender.telegram, "@bogdan_web");
  assert.ok(!JSON.stringify(body).includes("SECRET"), "notes never reach the public report");
  assert.ok(!("score" in body) && !("status" in body));
  // The letter is signed with the saved contacts.
  snap = await (await workspaceRequest(makeReq({ action: "draft", id }, cookie), ns)).json();
  assert.match(snap.leads[0].draft.text, /Богдан <b>, \+380 50 123 45 67\n\nКоротко, що саме я помітив: https:\/\/scanner\.example\/r\//);
  assert.ok(snap.leads[0].draft.text.endsWith(token), "the letter carries the live report link");
  // A new report replaces the old link; deleting removes it.
  snap = await (await workspaceRequest(makeReq({ action: "report", id }, cookie), ns)).json();
  const second = snap.leads[0].report.token;
  assert.notEqual(second, token);
  assert.equal((await ns.getByName("admission").fetch("https://internal/report-get", { method: "POST", body: token })).status, 404, "old link stops working");
  await post(w, { action: "report-delete", id });
  assert.equal((await ns.getByName("admission").fetch("https://internal/report-get", { method: "POST", body: second })).status, 404);
  assert.equal((await (await w.snapshot()).json()).leads[0].report, undefined);
  // Deleting the search removes its reports too.
  snap = await (await workspaceRequest(makeReq({ action: "report", id }, cookie), ns)).json();
  const third = snap.leads[0].report.token;
  await post(w, { action: "delete", id: c.id });
  assert.equal((await ns.getByName("admission").fetch("https://internal/report-get", { method: "POST", body: third })).status, 404);
});

test("report page escapes everything, accepts only image data, and explains findings in plain words", async () => {
  const { renderReport, REPORT_HEADERS } = await import("../worker/report.js");
  const html = renderReport({
    name: '<img src=x onerror=alert(1)>"', kind: "site", website: "https://clinic.example/", city: "Львів",
    gaps: [{ label: "Повільний на телефоні: швидкість 41/100", strong: true }, { label: "Немає опису для Google (meta description)", strong: false }],
    speed: 41, lcp: "6,2 с", checkedAt: "2026-11-22T10:00:00Z", shot: "javascript:alert(1)",
    sender: { name: "<script>alert(1)</script>", phone: "+380501234567", telegram: "@bogdan_web", email: "", site: "" },
  });
  assert.ok(!/<script|<img src=x/.test(html), "no live markup from data");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!html.includes("javascript:"), "a non-image screenshot is dropped");
  assert.match(html, /понад половина відвідувачів з телефона/);
  assert.match(html, /href="tel:\+380501234567"/);
  assert.match(html, /href="https:\/\/t\.me\/bogdan_web"/);
  assert.match(REPORT_HEADERS["Content-Security-Policy"], /default-src 'none'/);
  assert.equal(REPORT_HEADERS["X-Robots-Tag"], "noindex, nofollow");
  assert.match(REPORT_HEADERS["Cache-Control"], /no-store/);
  const noSite = renderReport({ name: "Ромашка", kind: "no-site", summary: "На карті не вказано власного сайту компанії.", checkedAt: "2026-11-22T10:00:00Z" });
  assert.match(noSite, /У компанії немає власного сайту/);
});

test("status changes are dated and kept in a short history that survives re-checks", async () => {
  const { objects, ns } = environment();
  const r = await workspaceRequest(makeReq(params), ns);
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  const id = (await (await w.snapshot()).json()).leads[0].id;
  await post(w, { action: "status", id, status: "contacted" });
  await post(w, { action: "status", id, status: "contacted", notes: "та сама" });
  await post(w, { action: "status", id, status: "replied" });
  let lead = (await (await w.snapshot()).json()).leads[0];
  assert.deepEqual(lead.history.map(h => h.status), ["contacted", "replied"], "repeating a status adds nothing");
  assert.ok(Date.now() - Date.parse(lead.statusAt) < 5000);
  for (let i = 0; i < 30; i++) await post(w, { action: "status", id, status: i % 2 ? "in_progress" : "contacted" });
  lead = (await (await w.snapshot()).json()).leads[0];
  assert.equal(lead.history.length, 20, "history is capped");
  await post(w, { action: "run", id: c.id }).catch(() => {});
  w.save({ ...w.get(c.id), lastStarted: 0 }, null);
  await post(w, { action: "run", id: c.id });
  await tick(w, c.id);
  await tick(w, c.id);
  lead = (await (await w.snapshot()).json()).leads[0];
  assert.equal(lead.history.length, 20);
  assert.ok(lead.statusAt);
});

test("CSV export: the user's own leads, per search or all, Excel-safe and formula-safe", async () => {
  const { objects, ns } = environment({ assessLead: async () => ({ ...assessment, priority: "high", score: 88, summary: '=HYPERLINK("http://evil")', gaps: [{ label: "Немає HTTPS", strong: true }] }) });
  const r = await workspaceRequest(makeReq(params), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  await tick(w, c.id);
  await tick(w, c.id);
  const id = (await (await w.snapshot()).json()).leads[0].id;
  await post(w, { action: "status", id, status: "contacted", notes: "Дзвонив, кажуть \"передзвоніть\"; +380" });
  const get = (query, ck = cookie) => workspaceRequest(new Request("https://scanner.example/api/workspace?" + query, { headers: { cookie: ck } }), ns);
  const res = await get("export=csv");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/csv/);
  assert.match(res.headers.get("content-disposition"), /attachment; filename="leads-\d{4}-\d{2}-\d{2}\.csv"/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM for Excel");
  const text = new TextDecoder().decode(bytes);
  const [head, row] = text.trim().split("\r\n");
  assert.match(head, /^Назва,Ніша,Місто,Пріоритет,Оцінка,Статус/);
  assert.match(row, /^example\.org,стоматологія,Львів,Уточнити,\d+,Звернувся,/);
  assert.match(row, /,"'=HYPERLINK\(""http:\/\/evil""\)",/, "a formula is neutralised");
  assert.match(row, /,\+380000000000,/, "a phone stays a plain phone");
  assert.match(row, /"Дзвонив, кажуть ""передзвоніть""; \+380"/);
  assert.equal((await (await get("export=csv&campaign=nope")).text()).trim().split("\r\n").length, 1, "only the header for another search");
  const stranger = await (await get("export=csv", "")).text();
  assert.equal(stranger.trim().split("\r\n").length, 1, "a new visitor gets an empty table, never someone else's leads");
});

test("CSV cells: formula tricks are neutralised, plain phones are not", async () => {
  const { leadsCsv } = await import("../worker/workspace.js");
  const csv = leadsCsv([{ campaignId: "x", name: "+cmd|' /C calc'!A0", phone: "-2+3", notes: "@SUM(1)", summary: "\tx", status: "new", priority: "low" }], []);
  const row = csv.trim().split("\r\n")[1];
  assert.match(row, /^'\+cmd\|' \/C calc'!A0,/);
  assert.match(row, /,'-2\+3,/);
  assert.match(row, /,'@SUM\(1\),/);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function reportsFixture() {
  const other = { ...site, osmId: "node/43", name: "Other Clinic", website: "https://other.example" };
  const services = { discoverBusinessesAt: async () => ({ businesses: [site, other], source: "Fixture" }) };
  const { objects, ns } = environment(services);
  const admin = ns.getByName("admission");
  const dispatch = async (path, payload) => (await admin.fetch("https://internal" + path, {
    method: "POST", body: JSON.stringify(payload),
  })).ok;
  services.reportStore = dispatch;
  const result = await workspaceRequest(makeReq(params), ns);
  const { campaigns: [campaign] } = await result.json();
  const [key, workspace] = [...objects].find(([name]) => name.startsWith("user:"));
  await tick(workspace, campaign.id);
  await tick(workspace, campaign.id);
  await tick(workspace, campaign.id);
  return {
    workspace, services: workspace.services, dispatch, campaign, ids: [site, other].map(b => campaign.id + "/" + b.osmId),
    restart() {
      const restarted = new Workspace(objects.get(key).store, workspace.services);
      objects.set(key, restarted);
      return restarted;
    },
    readReport: async token => (await admin.fetch("https://internal/report-get", { method: "POST", body: token })).status,
  };
}

test("failed report revocation keeps the link until a confirmed retry", async () => {
  const { workspace, services, dispatch, ids: [id], readReport, restart } = await reportsFixture();
  assert.equal((await post(workspace, { action: "report", id })).status, 200);
  const { token } = workspace.leadRow(id).report;
  services.reportStore = async () => { throw new Error("unavailable"); };
  assert.equal((await post(workspace, { action: "report-delete", id })).status, 502);
  assert.equal(workspace.leadRow(id).report.token, token);
  assert.equal(await readReport(token), 200);
  services.reportStore = dispatch;
  const resumed = restart();
  assert.equal((await post(resumed, { action: "report-delete", id })).status, 200);
  assert.equal((await post(resumed, { action: "report-delete", id })).status, 200);
  assert.equal(resumed.leadRow(id).report, undefined);
  assert.equal(await readReport(token), 404);
});

test("replacement leaves the old link live on a failed or unconfirmed write", async () => {
  const { workspace, services, dispatch, ids: [id], readReport, restart } = await reportsFixture();
  assert.equal((await post(workspace, { action: "report", id })).status, 200);
  const old = workspace.leadRow(id).report.token;
  const attempted = [];
  services.reportStore = async (path, payload) => {
    assert.equal(path, "/report-put", "do not delete the old report first");
    attempted.push(payload.token);
    return false;
  };
  assert.equal((await post(workspace, { action: "report", id })).status, 502);
  assert.equal(workspace.leadRow(id).report.token, old);
  assert.equal(await readReport(old), 200);
  services.reportStore = async (path, payload) => {
    assert.equal(path, "/report-put");
    attempted.push(payload.token);
    assert.equal(await dispatch(path, payload), true);
    throw new Error("confirmation lost after writing");
  };
  const resumed = restart();
  assert.equal((await post(resumed, { action: "report", id })).status, 502);
  assert.equal(resumed.leadRow(id).report.token, old);
  assert.equal(await readReport(old), 200);
  assert.equal(attempted.length, 2);
  assert.equal(attempted[0], attempted[1]);
  assert.equal(await readReport(attempted[0]), 200);
  services.reportStore = dispatch;
  assert.equal((await post(resumed, { action: "report", id })).status, 200);
  assert.equal(resumed.leadRow(id).report.token, attempted[0]);
  assert.equal(await readReport(attempted[0]), 200);
  assert.equal(await readReport(old), 404);
});

test("retrying a partially acknowledged replacement retires the previous link once", async () => {
  const { workspace, services, dispatch, ids: [id], readReport, restart } = await reportsFixture();
  assert.equal((await post(workspace, { action: "report", id })).status, 200);
  const old = workspace.leadRow(id).report.token;
  services.reportStore = async (path, payload) => path !== "/report-del" && dispatch(path, payload);
  assert.equal((await post(workspace, { action: "report", id })).status, 502);
  const active = workspace.leadRow(id).report.token;
  assert.notEqual(active, old);
  assert.equal(await readReport(active), 200);
  assert.equal(await readReport(old), 200);
  services.reportStore = async (path, payload) => {
    assert.equal(path, "/report-del");
    return dispatch(path, payload);
  };
  const resumed = restart();
  assert.equal((await post(resumed, { action: "report", id })).status, 200);
  assert.equal(resumed.leadRow(id).report.token, active);
  assert.equal(await readReport(old), 404);
});

test("revocation preserves concurrent notes, status and history and serializes report operations", { timeout: 2000 }, async () => {
  const { workspace, services, dispatch, campaign, ids: [id] } = await reportsFixture();
  await post(workspace, { action: "report", id });
  const entered = deferred(), release = deferred();
  let hold = true;
  services.reportStore = async (path, payload) => {
    if (hold) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return dispatch(path, payload);
  };
  const revocation = post(workspace, { action: "report-delete", id });
  await entered.promise;
  try {
    assert.equal((await post(workspace, { action: "report", id })).status, 409);
    assert.equal((await post(workspace, { action: "delete", id: campaign.id })).status, 409);
    await post(workspace, { action: "status", id, status: "contacted", notes: "Нова нотатка" });
  } finally {
    release.resolve();
  }
  assert.equal((await revocation).status, 200);
  const updated = workspace.leadRow(id);
  assert.equal(updated.report, undefined);
  assert.equal(updated.notes, "Нова нотатка");
  assert.equal(updated.status, "contacted");
  assert.deepEqual(updated.history.map(item => item.status), ["contacted"]);
});

test("campaign deletion keeps all local data if the report batch is not acknowledged", async () => {
  const { workspace, services, dispatch, campaign, ids, readReport, restart } = await reportsFixture();
  for (const id of ids) await post(workspace, { action: "report", id });
  const tokens = ids.map(id => workspace.leadRow(id).report.token);
  services.reportStore = async (path, payload) => {
    assert.equal(await dispatch(path, payload), true);
    throw new Error("response lost after revocation");
  };
  assert.equal((await post(workspace, { action: "delete", id: campaign.id })).status, 502);
  assert.ok(workspace.get(campaign.id));
  assert.deepEqual(ids.map(id => workspace.leadRow(id).report.token), tokens);
  assert.deepEqual(await Promise.all(tokens.map(readReport)), [404, 404]);
  services.reportStore = dispatch;
  const resumed = restart();
  assert.equal((await post(resumed, { action: "delete", id: campaign.id })).status, 200);
  assert.equal(resumed.get(campaign.id), null);
  assert.deepEqual(ids.map(id => resumed.leadRow(id)), [null, null]);
});

test("an unconfirmed first publication can be revoked without allowing a late write", async () => {
  const { workspace, services, dispatch, ids: [id], readReport } = await reportsFixture();
  let pending;
  services.reportStore = async (path, payload) => {
    pending = payload;
    assert.equal(await dispatch(path, payload), true);
    return false;
  };
  assert.equal((await post(workspace, { action: "report", id })).status, 502);
  const { leads } = await workspace.snapshot().json();
  assert.equal(leads.find(lead => lead.id === id).reportPending, "publish");
  assert.ok(!JSON.stringify(leads).includes(pending.token), "pending tokens stay server-side");
  services.reportStore = dispatch;
  assert.equal((await post(workspace, { action: "report-delete", id })).status, 200);
  assert.equal(await readReport(pending.token), 404);
  assert.equal(await dispatch("/report-put", pending), false);
  assert.equal(await readReport(pending.token), 404);
});
test("regrouping preserves branch cards with independent drafts, reports and history", async () => {
  for (const kind of ["draft", "report", "history"]) {
    const { workspace, campaign, ids: [id, branchId], readReport } = await reportsFixture();
    if (kind === "history") {
      await post(workspace, { action: "status", id: branchId, status: "contacted" });
      await post(workspace, { action: "status", id: branchId, status: "new" });
    } else {
      await post(workspace, { action: kind, id: branchId });
    }
    const previous = workspace.leadRow(branchId);
    assert.equal(previous.status, "new");
    assert.equal(previous.notes || "", "");
    assert.ok(previous[kind]);
    workspace.services.discoverBusinessesAt = async () => ({
      businesses: [site, { ...site, osmId: "node/43" }], source: "Fixture",
    });
    await workspace.discover(workspace.get(campaign.id));
    assert.ok(workspace.leadRow(id));
    assert.deepEqual(workspace.leadRow(branchId), previous, kind);
    if (previous.report) assert.equal(await readReport(previous.report.token), 200);
  }
});

test("finishing a check or discovery respects the most recent cadence", { timeout: 2000 }, async () => {
  const { workspace, campaign } = await reportsFixture();
  const assessmentReady = deferred(), assessmentEntered = deferred();
  workspace.services.assessLead = async () => {
    assessmentEntered.resolve();
    return assessmentReady.promise;
  };
  const c = workspace.get(campaign.id);
  workspace.save({ ...c, phase: "checking", queue: [site] }, Date.now());
  const checking = workspace.checkOne(workspace.get(campaign.id));
  await assessmentEntered.promise;
  await post(workspace, { action: "cadence", id: c.id, cadence: "manual" });
  assessmentReady.resolve(assessment);
  await checking;
  assert.equal(workspace.get(c.id).cadence, "manual");
  assert.equal(workspace.get(c.id).nextAt, null);

  const discoveryReady = deferred(), discoveryEntered = deferred();
  workspace.services.discoverBusinessesAt = async () => {
    discoveryEntered.resolve();
    return discoveryReady.promise;
  };
  const discovering = workspace.discover(workspace.get(c.id));
  await discoveryEntered.promise;
  await post(workspace, { action: "cadence", id: c.id, cadence: "weekly" });
  discoveryReady.resolve({ businesses: [], source: "Fixture" });
  await discovering;
  assert.equal(workspace.get(c.id).cadence, "weekly");
  assert.ok(Date.parse(workspace.get(c.id).nextAt) > Date.now() + 6 * 86_400_000);
});

test("a manual draft edit survives a late generator response and is versioned", { timeout: 2000 }, async () => {
  const { workspace, ids: [id] } = await reportsFixture();
  await post(workspace, { action: "draft", id });
  const previous = workspace.leadRow(id).draft.revision;
  const entered = deferred(), result = deferred();
  workspace.services.writeOffer = async () => {
    entered.resolve();
    return result.promise;
  };
  const generating = post(workspace, { action: "draft", id, revision: previous });
  await entered.promise;
  try {
    assert.equal((await post(workspace, { action: "draft-save", id, text: "Ручна редакція", revision: previous })).status, 200);
    assert.equal((await post(workspace, { action: "draft-save", id, text: "Застаріла редакція", revision: previous })).status, 409);
  } finally {
    result.resolve({ subject: "test", text: "Delayed response" });
  }
  assert.equal((await generating).status, 409);
  await workspace.checkOne({ ...workspace.get(workspace.leadRow(id).campaignId), queue: [site], checked: 0 });
  assert.equal(workspace.leadRow(id).draft.text, "Ручна редакція");
});

test("saving just a note cannot revert a newer status or silently overwrite another note", async () => {
  const { workspace, ids: [id] } = await reportsFixture();
  await post(workspace, { action: "status", id, status: "contacted" });
  assert.equal((await post(workspace, { action: "note", id, notes: "Нотатка", previous: "" })).status, 200);
  assert.equal((await post(workspace, { action: "note", id, notes: "Застаріла нотатка", previous: "" })).status, 409);
  const lead = workspace.leadRow(id);
  assert.equal(lead.notes, "Нотатка");
  assert.equal(lead.status, "contacted");
  assert.deepEqual(lead.history.map(item => item.status), ["contacted"]);
});

test("retry after a lost browser response retains the published token and stale revocation is rejected", async () => {
  const { workspace, ids: [id], readReport } = await reportsFixture();
  const initialRequest = { action: "report", id, previousToken: null };
  assert.equal((await post(workspace, initialRequest)).status, 200);
  const initial = workspace.leadRow(id).report.token;
  assert.equal((await post(workspace, initialRequest)).status, 200);
  assert.equal(workspace.leadRow(id).report.token, initial);
  const replacing = { action: "report", id, previousToken: initial };
  assert.equal((await post(workspace, replacing)).status, 200);
  const current = workspace.leadRow(id).report.token;
  assert.notEqual(current, initial);
  assert.equal((await post(workspace, replacing)).status, 200);
  assert.equal(workspace.leadRow(id).report.token, current);
  assert.equal((await post(workspace, { action: "report-delete", id, previousToken: initial })).status, 409);
  assert.equal(await readReport(current), 200);
});

test("legacy reports remain readable and a batch containing a foreign report does not revoke any", async () => {
  const legacy = storage();
  legacy.sql.exec("CREATE TABLE reports (token TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL)");
  const mine = "a".repeat(32), foreign = "b".repeat(32);
  const owner = "1".repeat(64);
  for (const [token, createdBy] of [[mine, owner], [foreign, "2".repeat(64)]]) {
    legacy.sql.exec("INSERT INTO reports VALUES(?,?,?,?)", token, createdBy, JSON.stringify({ v: 1 }), Date.now());
  }
  const directory = new Workspace(legacy, {});
  const read = token => directory.fetch(new Request("https://internal/report-get", { method: "POST", body: token }));
  const revoke = tokens => directory.fetch(new Request("https://internal/report-del", {
    method: "POST", body: JSON.stringify({ tokens, owner }),
  }));
  assert.equal((await read(mine)).status, 200);
  assert.equal((await revoke([mine, foreign])).status, 403);
  assert.equal((await read(mine)).status, 200);
  assert.equal((await revoke([mine])).status, 200);
  assert.equal((await read(mine)).status, 404);
  assert.equal((await read(foreign)).status, 200);
});

test("a stale tab cannot replace a saved letter or spend a generation", async () => {
  const { workspace, ids: [id] } = await reportsFixture();
  let writes = 0;
  workspace.services.writeOffer = async () => { writes++; return { subject: "S", text: "Letter " + writes }; };
  assert.equal((await post(workspace, { action: "draft", id })).status, 200);
  const stale = workspace.leadRow(id).draft.revision;
  assert.equal((await post(workspace, { action: "draft-save", id, text: "Моя правка", revision: stale })).status, 200);
  for (const revision of [stale, undefined, null]) {
    const answer = await post(workspace, { action: "draft", id, revision });
    assert.equal(answer.status, 409);
    assert.match((await answer.json()).error, /іншій вкладці/);
  }
  assert.deepEqual([workspace.leadRow(id).draft.text, writes], ["Моя правка", 1]);
  const current = workspace.leadRow(id).draft.revision;
  assert.equal((await post(workspace, { action: "draft", id, revision: current })).status, 200);
  assert.equal(workspace.leadRow(id).draft.text, "Letter 2\n\nТест, +380501112233");
  // Letters written by the previous release have no revision: the page names their date.
  const lead = workspace.leadRow(id);
  delete lead.draft.revision;
  workspace.saveLead(lead);
  assert.equal((await post(workspace, { action: "draft", id, revision: lead.draft.at })).status, 200);
});

const many = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ ...site, osmId: "node/" + (100 + i), name: "Фірма" + "абвгдежзиклмнопрстуф"[i % 20] + "ко" + "абвгдежзик"[Math.floor(i / 20)], website: "https://f" + i + ".example", ...extra }));
async function opened(businesses, extra) {
  const { objects, ns } = environment({ discoverBusinessesAt: async () => ({ businesses, source: "Map" }), assessLead: async () => ({ ...assessment, checkedAt: new Date().toISOString() }), ...extra });
  const r = await workspaceRequest(makeReq({ ...params, cadence: "manual", service: "website" }), ns);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const { campaigns: [c] } = await r.json();
  const w = [...objects.entries()].find(([name]) => name.startsWith("user:"))[1];
  const work = async () => { do await tick(w, c.id); while (!["done", "error"].includes(w.get(c.id).phase)); };
  const again = async (action) => {
    w.save({ ...w.get(c.id), lastStarted: 0 }, null);
    const response = await workspaceRequest(makeReq({ action, id: c.id }, cookie), ns);
    assert.equal(response.status, 200);
    await work();
    return (await (await workspaceRequest(makeReq(null, cookie), ns)).json());
  };
  await work();
  return { w, id: c.id, again, ns, cookie };
}

test("«more» adds only companies not checked yet, shows how many are left and stops at the end", async () => {
  const { w, id, again } = await opened(many(30));
  assert.deepEqual([w.get(id).found, w.get(id).known], [30, 12]);
  let snap = await again("more");
  assert.equal(snap.leads.length, 24);
  assert.equal(snap.campaigns[0].known, 24);
  assert.ok(!("more" in snap.campaigns[0]));
  snap = await again("more");
  assert.equal(snap.leads.length, 30);
  assert.equal(snap.campaigns[0].known, 30);
  snap = await again("more");
  assert.equal(snap.leads.length, 30);
  assert.equal(snap.campaigns[0].message, "Усі знайдені компанії вже перевірено.");
  snap = await again("run");
  assert.equal(snap.campaigns[0].total, 12, "an ordinary run still re-checks");
});

test("an ordinary run keeps to 60 cards and «more» to 120", async () => {
  const { w, id, again } = await opened(many(200));
  let snap;
  for (let i = 0; i < 6; i++) snap = await again("run");
  assert.equal(snap.leads.length, 60);
  for (let i = 0; i < 6; i++) snap = await again("more");
  assert.equal(snap.leads.length, 120);
  assert.match(snap.campaigns[0].message, /120/);
  assert.equal(w.get(id).found, 200);
});

test("«more» obeys the pause and the one-minute limit", async () => {
  const { w, id, ns, cookie } = await opened(many(30));
  assert.equal((await workspaceRequest(makeReq({ action: "more", id }, cookie), ns)).status, 429);
  w.save({ ...w.get(id), lastStarted: 0, paused: true }, null);
  assert.equal((await workspaceRequest(makeReq({ action: "more", id }, cookie), ns)).status, 409);
  assert.equal((await workspaceRequest(makeReq({ action: "more", id }), ns)).status, 404, "another cabinet cannot touch the search");
});

test("state and non-profit bodies are left out and counted", async () => {
  const { w, id } = await opened([...many(3), { ...site, osmId: "node/1", name: "Кваліфікаційно-дисциплінарна комісія адвокатури" }, { ...site, osmId: "node/2", name: "Щось", type: "government", website: "https://gov.example" }]);
  assert.deepEqual([w.get(id).found, w.get(id).skipped], [3, 2]);
});

test("letters describe the real situation: a hot lead with a working site is not called broken", async () => {
  const { offerFacts, templateOffer } = await import("../worker/workspace.js");
  const facts = (lead) => offerFacts({ name: "Maxilla", website: "https://maxilla.example", summary: "", ...lead }, { city: "Дніпро" });
  const works = facts({ priority: "high", kind: "site", gaps: [{ label: "Немає онлайн-запису", strong: true }] });
  assert.equal(works.situation, "сайт працює, але є що покращити");
  assert.doesNotMatch(templateOffer(works).text, /бачать помилку/);
  assert.equal(facts({ priority: "high", gaps: [{ label: "Немає HTTPS", strong: true }] }).situation, "сайт працює, але є що покращити");
  assert.equal(facts({ priority: "high", kind: "dead" }).situation, "сайт не працює");
  assert.match(templateOffer(facts({ priority: "high", kind: "social" })).text, /немає власного сайту/);
  assert.match(templateOffer(facts({ priority: "review", kind: "foreign" })).text, /не знайшов ні вашої назви/);
});

test("the page cannot choose the address of the report link", async () => {
  const { w, ns, cookie } = await opened(many(1), { writeOffer: async () => ({ subject: "Т", text: "Лист" }) });
  const { leads: [lead] } = await w.snapshot().json();
  w.saveLead({ ...w.leadRow(lead.id), report: { token: "a".repeat(32), at: new Date().toISOString() } });
  const snap = await (await workspaceRequest(makeReq({ action: "draft", id: lead.id, origin: "https://evil.example" }, cookie), ns)).json();
  assert.match(snap.leads[0].draft.text, /https:\/\/scanner\.example\/r\/a{32}$/);
});

test("a letter is not written until the sender can sign it; the price goes to the letter, not to the report", async () => {
  let asked = 0;
  const { w, ns, cookie } = await opened(many(1), { writeOffer: async () => { asked++; return { subject: "Т", text: "Лист\n\n[Ваше ім'я], [телефон]" }; } });
  const { leads: [{ id }] } = await w.snapshot().json();
  const call = async (body) => workspaceRequest(makeReq(body, cookie), ns);
  for (const sender of [{ name: "", phone: "+380501112233" }, { name: "Богдан", phone: "" }]) {
    await call({ action: "settings", sender });
    const refused = await call({ action: "draft", id });
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /Мої контакти/);
  }
  assert.equal(asked, 0);
  await call({ action: "settings", sender: { name: "Богдан", phone: "+380501112233", priceWebsite: "від 8 000 грн" } });
  const snap = await (await call({ action: "draft", id })).json();
  assert.match(snap.leads[0].draft.text, /Орієнтовна вартість: від 8 000 грн\n\nБогдан, \+380501112233$/);
  assert.ok(!JSON.stringify(w.reportBody(w.leadRow(id))).includes("8 000"));
});

test("abroad the letter is in the local language, with a translation for the sender", async () => {
  const { offerFacts, templateOffer } = await import("../worker/workspace.js");
  const facts = (country) => offerFacts({ name: "Dent", website: "", summary: "", kind: "no-site" }, { city: "Kraków", country });
  assert.equal(facts("pl").language, "польська");
  assert.equal(facts("ua").language, "українська");
  assert.equal(facts("jp").language, "англійська");
  assert.match(templateOffer(facts("pl")).text, /^Hello!/);
  assert.match(templateOffer(facts("ua")).text, /^Добрий день!/);
  const { w } = await opened(many(1), { writeOffer: async () => ({ subject: "T", text: "Dzień dobry", translation: "Добрий день" }) });
  const { leads: [{ id }] } = await w.snapshot().json();
  await post(w, { action: "draft", id });
  assert.equal(w.leadRow(id).draft.translation, "Добрий день");
});

test("a verified dead site replaces an older measurement; an unconfirmed failure does not", async () => {
  const good = { ...assessment, kind: "site", confidence: "verified", priority: "low", summary: "ok", evidence: [{ label: "Перевірка в браузері (телефон, Lighthouse) · 60/100", url: "x" }] };
  let next = () => good;
  const { w, again } = await opened(many(1), { assessLead: async (_b, _s, measure) => ({ checkedAt: new Date().toISOString(), contact: null, evidence: [], ...(await next(measure)) }) });
  const service = () => w.snapshot().json().then(d => d.leads[0]);
  next = async (measure) => { await measure("reach", async () => { throw new Error("down"); }).catch(() => null); return { kind: "unclear", confidence: "unknown", priority: "review", summary: "ще не підтверджено", incomplete: "unreadable" }; };
  assert.equal((await service()).kind, "site");
  w.save({ ...w.get(w.allCampaigns()[0].id), lastStarted: 0 }, null);
  await post(w, { action: "run", id: w.allCampaigns()[0].id });
  await tick(w, w.allCampaigns()[0].id);
  await tick(w, w.allCampaigns()[0].id);
  assert.equal((await service()).kind, "site", "kept");
  next = async (measure) => { await measure("reach", async () => ({ status: 0, error: "timeout" })); return { kind: "dead", confidence: "verified", priority: "high", summary: "мертвий", evidence: [{ label: "Друга перевірка з іншого сервера · немає відповіді", url: "x" }] }; };
  await again("run");
  assert.equal((await service()).kind, "dead");
});

test("entries without a name and a contact are left out, N/A is stored as empty, a found site is kept", async () => {
  const { w, id } = await opened([{ ...site, osmId: "node/1", name: "Зубы", phone: "N/A", website: "N/A" }, { ...site, osmId: "node/2", name: "Leolex Group", website: "N/A", address: "N/A" }],
    { assessLead: async (_b, _s, _m, place) => ({ ...assessment, checkedAt: new Date().toISOString(), foundWebsite: "https://leolex.example/", summary: place.city + place.country }) });
  const { leads } = await w.snapshot().json();
  assert.deepEqual([leads.length, w.get(id).nameless], [1, 1]);
  assert.deepEqual([leads[0].address, leads[0].website, leads[0].summary], ["", "https://leolex.example/", "Львівua"]);
});

test("«check again»: one card or all of them, no new companies, the map is not asked, the schedule stays", async () => {
  let searches = 0, round = 1; const asked = [];
  const list = many(20, { instagram: "https://instagram.com/x" });
  const { w, id, ns, cookie } = await opened(list, {
    discoverBusinessesAt: async () => { searches++; return { businesses: list, source: "Map" }; },
    assessLead: async (b) => { asked.push(b); return { ...assessment, checkedAt: new Date().toISOString(), summary: "перевірка " + round }; },
  });
  const call = async (body) => workspaceRequest(makeReq(body, cookie), ns);
  const work = async () => { do await tick(w, id); while (!["done", "error"].includes(w.get(id).phase)); };
  const before = w.snapshot().json ? (await w.snapshot().json()).leads : [];
  assert.equal(before.length, 12);
  await call({ action: "cadence", id, cadence: "weekly" });
  const due = w.get(id).nextAt;
  const one = before[3];
  await post(w, { action: "note", id: one.id, notes: "моя нотатка", previous: "" });
  asked.length = 0; round = 2;
  assert.equal((await call({ action: "recheck", id, lead: one.id })).status, 200);
  assert.equal((await call({ action: "recheck", id })).status, 409, "still working");
  await work();
  assert.deepEqual(asked.map(b => b.osmId), [one.osmId]);
  assert.equal(asked[0].instagram, "https://instagram.com/x", "all the map knows is used");
  assert.deepEqual([w.leadRow(one.id).summary, w.leadRow(one.id).notes], ["перевірка 2", "моя нотатка"]);
  assert.equal(w.get(id).nextAt, due);

  asked.length = 0; round = 3;
  assert.equal((await call({ action: "recheck", id })).status, 200);
  await work();
  const after = (await w.snapshot().json()).leads;
  assert.deepEqual([asked.length, after.length, searches], [12, 12, 1]);
  assert.ok(after.every(l => l.summary === "перевірка 3"));

  // The saved list is gone: cards are checked by what they hold.
  w.sql.exec("DELETE FROM transient WHERE key=?", "candidates:" + id);
  asked.length = 0;
  await call({ action: "recheck", id, lead: one.id });
  await work();
  assert.deepEqual([asked[0].osmId, asked[0].website, searches], [one.osmId, one.website, 1]);

  assert.equal((await call({ action: "recheck", id, lead: "nope" })).status, 404);
  assert.equal((await call({ action: "recheck", id: "nope" })).status, 404);
  w.setTransient("rechecks:" + Math.floor(Date.now() / 86_400_000), "199", Date.now() + 1e6);
  const refused = await call({ action: "recheck", id });
  assert.equal(refused.status, 429);
  assert.match((await refused.json()).error, /лишилося 1\./);
});
