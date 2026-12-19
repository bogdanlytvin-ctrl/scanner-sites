import { test } from "node:test";
import assert from "node:assert/strict";
import { storage } from "./support.mjs";
import { Workspace, workspaceRequest } from "../worker/workspace.js";
import { BUDGETS, SEARCHES_PER_DAY, Budget, Ledger, budgetClient, costOf, parseRates } from "../worker/usage.js";
import { SourceError, httpFailure } from "../src/lib/failures.ts";
import { reserveShared } from "../src/lib/shared-budget.ts";
import { reportClient } from "../worker/workspace.js";
import { assessLead } from "../src/lib/lead-assessment.ts";

const DAY = 86_400_000, MINUTE = 60_000;
const NOON = 20_000 * DAY + DAY / 2;
const params = { action: "create", city: "Львів", country: "ua", query: "стоматологія", radius: 5, cadence: "daily", service: "website" };
const place = n => ({ name: "Clinic " + n, osmId: "node/" + n, website: "https://c" + n + ".example", phone: "+38000000000" + n, address: "Street", email: "" });
const assessment = { priority: "review", confidence: "partial", checkedAt: new Date().toISOString(), evidence: [], contact: null, summary: "fine", suggestion: "" };
const fail = (status, headers) => httpFailure("test", new Response("", { status, headers }));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

/** Workspaces wired to one real "admission" budget, like in production. */
function service(overrides = {}) {
  const objects = new Map();
  const ns = {
    getByName(name) {
      if (!objects.has(name)) objects.set(name, new Workspace(storage(), {
        geocodeCity: async () => ({ lat: 1, lng: 1 }),
        discoverBusinessesAt: async () => ({ businesses: [place(1)], source: "Map" }),
        assessLead: async () => ({ ...assessment }),
        ...budgetClient(ns),
        ...overrides,
      }));
      // Letters need a sender's contacts.
      if (name.startsWith("user:") && !objects.get(name).setting("sender"))
        objects.get(name).sql.exec("INSERT INTO settings VALUES('sender',?)", JSON.stringify({ name: "Тест", phone: "+380501112233" }));
      return { fetch: (url, init) => objects.get(name).fetch(new Request(url, init)) };
    },
  };
  const object = name => { ns.getByName(name); return objects.get(name); };
  const today = () => Math.floor(Date.now() / DAY);
  const used = resource => resource === "search" ? Number(object("admission").transient("/budget" + today()) || 0) : object("budget").budget.used(today(), resource);
  const fill = (resource, free = 0) => {
    if (resource === "search") return object("admission").setTransient("/budget" + today(), String(SEARCHES_PER_DAY - free), (today() + 1) * DAY);
    for (let i = used(resource); i < BUDGETS[resource] - free; i++) assert.equal(object("budget").budget.reserve(resource, "fill:" + resource + i).ok, true);
  };
  async function open(body = params) {
    const before = new Set(objects.keys());
    const response = await workspaceRequest(new Request("https://scanner.example/api/workspace", {
      method: "POST", headers: { origin: "https://scanner.example", "content-type": "application/json" }, body: JSON.stringify(body),
    }), ns);
    const { campaigns: [c] } = await response.json();
    const w = objects.get([...objects.keys()].find(k => k.startsWith("user:") && !before.has(k)));
    const act = data => w.fetch(new Request("https://internal/workspace", data ? { method: "POST", body: JSON.stringify(data) } : undefined));
    return {
      w, id: c.id, act, campaign: () => w.get(c.id),
      tick: async () => { w.save(w.get(c.id), Date.now() - 50); await w.alarm(); },
      // Runs the queue until one more company has really been checked.
      check: async () => {
        const { assessLead: real } = w.services;
        let done = false;
        w.services.assessLead = async (...args) => { done = true; return real(...args); };
        try {
          for (let i = 0; i < 5 && !done; i++) { w.save(w.get(c.id), Date.now() - 50); await w.alarm(); }
        } finally { w.services.assessLead = real; }
        assert.ok(done, "a check really ran");
      },
      snapshot: async () => (await act()).json(),
    };
  }
  return { ns, objects, used, fill, open };
}
const wait = c => Date.parse(c.nextAt) - Date.now();
const row = (snapshot, resource) => snapshot.usage.resources.find(r => r.resource === resource);

// ─── Budget ────────────────────────────────────────────────

test("budget: the limit is exact, a repeated operation is free, a released unit returns once", () => {
  const budget = new Budget(storage());
  const limit = BUDGETS.manual;
  for (let i = 0; i < limit; i++) assert.equal(budget.reserve("manual", "op" + i, NOON).ok, true);
  const denied = budget.reserve("manual", "late", NOON);
  assert.deepEqual([denied.ok, denied.resetAt], [false, 20_001 * DAY]);
  assert.equal(budget.reserve("manual", "op5", NOON).repeat, true, "same key passes even at the limit");
  assert.equal(budget.used(20_000, "manual"), limit);

  budget.settle("op5", "released");
  budget.settle("op5", "released");
  assert.equal(budget.used(20_000, "manual"), limit - 1, "released once");
  assert.equal(budget.reserve("manual", "late", NOON).ok, true);
  assert.equal(budget.reserve("manual", "op5", NOON).ok, false, "a released key has to pay again");

  budget.settle("op6", "used");
  budget.settle("op6", "released");
  assert.equal(budget.used(20_000, "manual"), limit, "finished work cannot be refunded later");
  assert.equal(budget.reserve("ai", "ai1", NOON).ok, true, "resources are independent");
});

test("budget: a new day starts from zero, yesterday's operation stays paid and bad input is rejected", () => {
  const budget = new Budget(storage());
  budget.reserve("ai", "a", NOON);
  assert.equal(budget.reserve("ai", "b", NOON + DAY).ok, true);
  assert.equal(budget.used(20_001, "ai"), 1);
  assert.equal(budget.reserve("ai", "a", NOON + DAY).repeat, true);
  budget.settle("a", "released");
  assert.deepEqual([budget.used(20_000, "ai"), budget.used(20_001, "ai")], [0, 1], "returned to the day it was taken from");
  budget.reserve("ai", "c", NOON + 5 * DAY);
  assert.equal(budget.sql.exec("SELECT COUNT(*) AS n FROM budget_ops").one().n, 1, "old operations are cleaned up");

  assert.equal(budget.reserve("toString", "x"), null);
  assert.equal(budget.reserve("ai", ""), null);
  assert.equal(budget.reserve("manual", "c", NOON + 5 * DAY), null, "a key belongs to one resource");
  assert.equal(budget.settle("a", "stolen"), false);
});

test("parallel workspaces cannot pass the daily search limit together", async () => {
  let searches = 0;
  const s = service({ discoverBusinessesAt: async () => { searches++; await new Promise(r => setTimeout(r, 5)); return { businesses: [place(1)], source: "Map" }; } });
  const all = [];
  for (let i = 0; i < 8; i++) all.push(await s.open());
  s.fill("search", 3);
  await Promise.all(all.map(x => x.tick()));
  assert.equal(searches, 3);
  assert.equal(s.used("search"), SEARCHES_PER_DAY);
  const phases = all.map(x => x.campaign().phase).sort();
  assert.deepEqual(phases, [...Array(3).fill("checking"), ...Array(5).fill("retry")]);
  const waiting = all.find(x => x.campaign().phase === "retry");
  assert.match(waiting.campaign().message, /Денний ліміт/);
  assert.equal(waiting.campaign().attempt, 0, "our own limit does not burn the attempts");
  assert.equal(Math.floor(Date.parse(waiting.campaign().nextAt) / DAY), Math.floor(Date.now() / DAY) + 1);
  assert.equal(row(await waiting.snapshot(), "search").denied, 1);
  assert.equal(row(await waiting.snapshot(), "search").calls, 0);
});

// ─── Search ────────────────────────────────────────────────

test("every search attempt that reaches the source is counted", async () => {
  let broken = true;
  const s = service({ discoverBusinessesAt: async () => { if (broken) throw fail(504); return { businesses: [place(1)], source: "Map" }; } });
  const x = await s.open();
  await x.tick();
  assert.equal(x.campaign().phase, "retry");
  assert.ok(wait(x.campaign()) >= 4.9 * MINUTE && wait(x.campaign()) <= 6.1 * MINUTE);
  broken = false;
  await x.tick();
  assert.equal(x.campaign().phase, "checking");
  assert.equal(s.used("search"), 2);
  const search = row(await x.snapshot(), "search");
  assert.deepEqual([search.calls, search.failed], [2, 1]);
  await x.tick();
  assert.equal(x.campaign().phase, "done");
  await x.tick();
  await x.tick();
  assert.equal(s.used("search"), 3);
});

test("search waits as long as the provider asks", async () => {
  const s = service({ discoverBusinessesAt: async () => { throw fail(429, { "retry-after": "3600" }); } });
  const x = await s.open();
  await x.tick();
  assert.equal(x.campaign().phase, "retry");
  assert.match(x.campaign().message, /просить зачекати/);
  assert.ok(wait(x.campaign()) >= 59 * MINUTE);
});

test("an unknown city stops at once and is not scheduled again; a rejected request is not repeated", async () => {
  let calls = 0;
  const unknown = service({ geocodeCity: async () => { calls++; throw new SourceError("no", { kind: "input" }); } });
  const x = await unknown.open();
  await x.tick();
  assert.deepEqual([calls, x.campaign().phase, x.campaign().nextAt, x.w.store.due], [1, "error", null, null]);
  assert.match(x.campaign().message, /Місто «Львів» не знайдено/);

  const rejected = service({ discoverBusinessesAt: async () => { throw fail(400); } });
  const y = await rejected.open();
  await y.tick();
  assert.equal(y.campaign().phase, "error");
  assert.ok(wait(y.campaign()) > 23 * 60 * MINUTE, "a daily search still tries tomorrow");
});

test("a saved list is used when the source fails, but not to get around our own limit", async () => {
  let broken = false;
  const s = service({ discoverBusinessesAt: async () => { if (broken) throw fail(503); return { businesses: [place(1)], source: "Map" }; } });
  const x = await s.open();
  await x.tick();
  await x.tick();
  broken = true;
  await x.tick();
  await x.tick();
  assert.equal(x.campaign().phase, "checking");
  assert.match(x.campaign().sourceNote, /Використано список/);
  await x.tick();
  s.fill("search");
  await x.tick();
  await x.tick();
  assert.match(x.campaign().message, /Денний ліміт/);
});

test("pausing while the unit is being reserved starts nothing", async () => {
  const gate = deferred(), entered = deferred();
  let searches = 0;
  const s = service({ discoverBusinessesAt: async () => { searches++; return { businesses: [], source: "Map" }; } });
  const x = await s.open();
  const real = x.w.services.reserve;
  x.w.services.reserve = async (...args) => { const grant = await real(...args); entered.resolve(); await gate.promise; return grant; };
  const running = x.tick();
  await entered.promise;
  assert.equal(s.used("search"), 1);
  await x.act({ action: "pause", id: x.id });
  gate.resolve();
  await running;
  assert.deepEqual([searches, s.used("search"), x.campaign().paused], [0, 1, true]);
});

test("an unreachable counter blocks the call; a lost confirmation keeps the result", async () => {
  let searches = 0;
  const s = service({ discoverBusinessesAt: async () => { searches++; return { businesses: [place(1)], source: "Map" }; } });
  const x = await s.open();
  const { reserve } = x.w.services;
  x.w.services.reserve = async () => { throw new TypeError("network"); };
  await x.tick();
  assert.deepEqual([searches, x.campaign().phase], [0, "retry"]);
  x.w.services.reserve = reserve;
  x.w.services.settle = async () => { throw new TypeError("network"); };
  await x.tick();
  assert.deepEqual([searches, x.campaign().phase, s.used("search")], [1, "checking", 1]);
});

// ─── Site checks ───────────────────────────────────────────

const probing = probe => async (_b, _service, measure) => {
  const result = await measure("probe", probe).catch(() => null);
  return { ...assessment, summary: result ? "measured" : "not measured" };
};

test("a check cut short by a passing failure is shown at once and repeated once after the others", async () => {
  const seen = [];
  let down = true;
  const s = service({
    discoverBusinessesAt: async () => ({ businesses: [place(1), place(2)], source: "Map" }),
    assessLead: async (b, service, measure) => { seen.push(b.osmId); return probing(async () => { if (down && b.osmId === seen[0]) throw fail(502); return { score: 90 }; })(b, service, measure); },
  });
  const x = await s.open();
  await x.tick();
  await x.tick();
  const first = seen[0];
  const summary = async () => (await x.snapshot()).leads.find(l => l.osmId === first).summary;
  assert.equal(await summary(), "not measured");
  await x.tick();
  assert.equal(x.campaign().phase, "checking");
  assert.ok(wait(x.campaign()) > MINUTE, "waits before repeating");
  assert.equal(x.campaign().checked, 2);
  down = false;
  await x.tick();
  assert.equal(await summary(), "measured");
  assert.deepEqual([seen.length, x.campaign().phase, x.campaign().checked], [3, "done", 2]);
  assert.equal(s.used("probe"), 3, "a repeated browser run is real work and is counted");
});

test("a lasting outage ends after one repeat and refused calls give their units back", async () => {
  let calls = 0;
  const s = service({ assessLead: probing(async () => { calls++; throw fail(429); }) });
  const x = await s.open();
  for (let i = 0; i < 3; i++) await x.tick();
  assert.deepEqual([calls, x.campaign().phase, s.used("probe")], [2, "done", 0]);
  const probe = row(await x.snapshot(), "probe");
  assert.deepEqual([probe.calls, probe.refused], [0, 2]);
});

test("without browser budget the site is still checked and the message says what is missing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOON });
  let calls = 0;
  const s = service({ assessLead: probing(async () => { calls++; return { score: 1 }; }) });
  const x = await s.open();
  s.fill("probe");
  await x.tick();
  await x.tick();
  assert.deepEqual([calls, x.campaign().phase], [0, "done"]);
  assert.match(x.campaign().message, /Перевірено компаній: 1\. Денний ліміт перевірок у браузері вичерпано.* 1\./);
  const snapshot = await x.snapshot();
  assert.equal(snapshot.leads.length, 1);
  assert.equal(row(snapshot, "probe").denied, 1);
});

test("a repeated alarm after a crash is counted as new work and a crashing site is skipped", async () => {
  const s = service({
    discoverBusinessesAt: async () => ({ businesses: [place(1)], source: "Map" }),
    assessLead: async (b, _s, measure) => { await measure("probe", async () => ({ score: 1 })); return { ...assessment }; },
  });
  const x = await s.open();
  await x.tick();
  let before;
  const { assessLead: assess } = x.w.services;
  // What storage holds while the provider works; the object then dies before saving the result.
  x.w.services.assessLead = (...args) => { before = x.w.sql.exec("SELECT body FROM campaigns").one().body; return assess(...args); };
  await x.tick();
  assert.equal(s.used("probe"), 1);
  x.w.save(JSON.parse(before), Date.now() - 50);
  await x.w.alarm();
  assert.equal(s.used("probe"), 2, "the provider really worked twice");
  assert.equal((await x.snapshot()).leads.length, 1);

  const poisoned = JSON.parse(before);
  poisoned.queue[0].starts = 3;
  x.w.save(poisoned, Date.now() - 50);
  let started = false;
  x.w.services.assessLead = async () => { started = true; return assessment; };
  await x.w.alarm();
  assert.deepEqual([started, x.campaign().phase], [false, "done"]);
  assert.match((await x.snapshot()).leads[0].summary, /не завершено/);
});

test("the real assessment reports its browser and PageSpeed calls", async (t) => {
  const html = `<html><head><title>Clinic 1</title><meta name="viewport" content="width=device-width"></head><body><h1>Clinic 1</h1><p>${"Лікування зубів. ".repeat(30)}</p><a href="tel:+380000000001">+380000000001</a></body></html>`;
  let google = 200;
  t.mock.method(globalThis, "fetch", async url => String(url).includes("googleapis")
    ? (google === 200 ? Response.json({ lighthouseResult: { categories: { performance: { score: 0.4 } } } }) : new Response("", { status: google }))
    : String(url).includes("dns-query") ? Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] })
    : new Response(html, { headers: { "content-type": "text/html" } }));
  const calls = [];
  const measure = async (resource, call) => {
    try { const r = await call(); calls.push([resource, "ok"]); return r; } catch (e) { calls.push([resource, e.kind]); throw e; }
  };
  const options = { measure, pageSpeedKey: "test", probe: async () => { throw fail(503); } };
  const result = await assessLead(place(1), "website", options);
  assert.deepEqual(calls, [["probe", "temporary"], ["pagespeed", "ok"]]);
  assert.ok(result.gaps.some(g => /40\/100/.test(g.label)));
  google = 429;
  calls.length = 0;
  assert.equal((await assessLead(place(1), "website", options)).kind, "site");
  assert.deepEqual(calls, [["probe", "temporary"], ["pagespeed", "quota"]]);
});

// ─── Letters ───────────────────────────────────────────────

async function withLead(overrides) {
  const s = service(overrides);
  const x = await s.open();
  await x.tick();
  await x.tick();
  const lead = (await x.snapshot()).leads[0].id;
  return { ...s, ...x, draft: async () => (await (await x.act({ action: "draft", id: lead, revision: x.w.leadRow(lead).draft?.revision })).json()) };
}

test("letters: a refused Claude costs nothing, an uncertain timeout does, tokens are recorded", async () => {
  let writer = async () => { throw fail(429); };
  const x = await withLead({ writeOffer: () => writer() });
  let snapshot = await x.draft();
  assert.equal(snapshot.leads[0].draft.source, "template");
  assert.deepEqual([snapshot.usage.today.drafts, x.used("ai"), row(snapshot, "ai").refused], [0, 0, 1]);

  writer = async () => { throw new DOMException("late", "TimeoutError"); };
  snapshot = await x.draft();
  assert.deepEqual([snapshot.usage.today.drafts, x.used("ai"), row(snapshot, "ai").failed], [1, 1, 1], "Claude may have written it");

  writer = async () => ({ subject: "S", text: "Hello", usage: { input_tokens: 1200, output_tokens: 300 } });
  snapshot = await x.draft();
  assert.equal(snapshot.leads[0].draft.source, "claude");
  const ai = row(snapshot, "ai");
  assert.deepEqual([snapshot.usage.today.drafts, ai.calls, ai.input, ai.output, ai.measured], [2, 2, 1200, 300, 1]);

  x.fill("ai");
  snapshot = await x.draft();
  assert.equal(snapshot.leads[0].draft.source, "template");
  assert.deepEqual([snapshot.usage.today.drafts, row(snapshot, "ai").denied], [2, 1]);
});

test("letters for different companies sent together cannot pass the personal limit", async () => {
  const gate = deferred();
  let writes = 0;
  const s = service({
    discoverBusinessesAt: async () => ({ businesses: [place(1), place(2), place(3)], source: "Map" }),
    writeOffer: async () => { writes++; await gate.promise; return { subject: "S", text: "T" }; },
  });
  const x = await s.open();
  for (let i = 0; i < 4; i++) await x.tick();
  const { leads, limits } = await x.snapshot();
  assert.equal(leads.length, 3);
  x.w.setTransient("drafts:" + Math.floor(Date.now() / DAY), String(limits.draftsPerDay - 1), Date.now() + DAY);
  const answers = leads.map(l => x.act({ action: "draft", id: l.id }));
  setTimeout(gate.resolve, 20);
  assert.deepEqual((await Promise.all(answers)).map(r => r.status).sort(), [200, 429, 429]);
  assert.equal(writes, 1);
});

// ─── Cost ──────────────────────────────────────────────────

test("cost: priced work is summed per search, unknown prices are named instead of guessed", () => {
  const ledger = new Ledger(storage().sql);
  ledger.begin("a", "probe", NOON)("ok", { ms: 30_000 });
  ledger.begin("a", "probe", NOON)("failed", { ms: 10_000 });
  ledger.begin("a", "probe", NOON)("refused", { ms: 99_000 });
  ledger.begin("b", "ai", NOON)("ok", { tokens: { input_tokens: 1_000_000, output_tokens: 100_000 } });
  ledger.begin("b", "search", NOON)("ok");
  const rates = parseRates('{"currency":"USD","probe":{"second":0.001},"ai":{"inputMTok":2,"outputMTok":10}}');
  const { cost, resources } = ledger.report(rates, NOON);
  assert.deepEqual(resources.map(r => r.resource), ["search", "probe", "ai"]);
  assert.ok(Math.abs(cost.total - 3.04) < 1e-9, "refused work is free, failed work is not");
  assert.ok(Math.abs(cost.campaigns.a.amount - 0.04) < 1e-9);
  assert.deepEqual([cost.campaigns.a.complete, cost.campaigns.b.complete], [true, false]);
  assert.deepEqual(cost.missing, ["search"]);

  ledger.begin("b", "ai", NOON)("ok");
  assert.deepEqual(ledger.report(rates, NOON).cost.missing.sort(), ["ai", "search"], "a letter without token counts makes the sum a lower bound");
  assert.equal(ledger.report(null, NOON).cost, null);
  assert.deepEqual(ledger.report(rates, NOON + 31 * DAY).resources, []);
  ledger.begin("c", "site", NOON + 100 * DAY)("ok");
  assert.equal(ledger.sql.exec("SELECT COUNT(*) AS n FROM usage").one().n, 1, "old days are removed");
});

test("cost: broken token counts and price settings are ignored", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = new Ledger(storage().sql);
  ledger.begin("a", "ai", NOON)("ok", { tokens: { input_tokens: -5, output_tokens: "9" } });
  const { resources: [ai] } = ledger.report(null, NOON);
  assert.deepEqual([ai.input, ai.output, ai.measured], [0, 0, 0]);
  for (const bad of [undefined, "", "{", "null", '{"ai":{"call":1}}', '{"currency":"USD","ai":{"call":-1}}', '{"currency":"USD","ai":{"cal":1}}', '{"currency":"USD","magic":{"call":1}}'])
    assert.equal(parseRates(bad), null, String(bad));
  assert.deepEqual(costOf({ calls: 2, ms: 0, input: 0, output: 0, measured: 0 }, { call: 0 }), { amount: 0, complete: true }, "an explicit zero is a known price");
});

test("usage stays inside its own workspace and internal fields are not exposed", async () => {
  const s = service();
  const a = await s.open(), b = await s.open();
  await a.tick();
  assert.equal(row(await a.snapshot(), "search").calls, 1);
  const other = await b.snapshot();
  assert.deepEqual(other.usage.resources, []);
  assert.equal(other.usage.cost, null);
  for (const field of ["queue", "limited", "version", "attempt"]) assert.equal(field in (await a.snapshot()).campaigns[0], false);
});

test("data saved before this version still opens and runs", async () => {
  const store = storage();
  store.sql.exec("CREATE TABLE campaigns (id TEXT PRIMARY KEY, body TEXT NOT NULL, due INTEGER)");
  const old = { id: "old", ...params, action: undefined, paused: false, phase: "checking", version: "v", queue: [place(1)], total: 1, checked: 0, attempt: 0, lastStarted: 0, message: "" };
  store.sql.exec("INSERT INTO campaigns VALUES(?,?,?)", "old", JSON.stringify(old), Date.now() - 50);
  const w = new Workspace(store, { assessLead: async () => assessment, reserve: async () => true });
  await w.alarm();
  assert.equal(w.get("old").phase, "done");
  const snapshot = await (await w.fetch(new Request("https://internal/workspace"))).json();
  assert.equal(snapshot.leads.length, 1);
});

// ─── Public one-off routes ─────────────────────────────────

test("one-off pages share a daily budget across visitors and can return an unused unit", async () => {
  const s = service();
  const release = await reserveShared("manual", s.ns);
  assert.equal(s.used("manual"), 1);
  await release();
  await release();
  assert.equal(s.used("manual"), 0);
  s.fill("manual", 2);
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => reserveShared("manual", s.ns)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 2);
  const { reason } = results.find(r => r.status === "rejected");
  assert.deepEqual([reason.kind, reason.source], ["quota", "budget"]);
  assert.ok(reason.retryAfterMs > 0);
  const down = { getByName: () => ({ fetch: async () => { throw new TypeError("network"); } }) };
  await assert.rejects(reserveShared("manual", down), { kind: "temporary" });
  assert.equal(typeof await reserveShared("manual"), "function", "local development has no shared counter");
});

test("searches share one counter with earlier releases, before and after the update", async () => {
  const s = service();
  const { reserve, settle } = budgetClient(s.ns);
  const oldCall = async () => (await s.ns.getByName("admission").fetch("https://internal/budget", { method: "POST" })).status;
  s.fill("search", 3);
  assert.deepEqual([await oldCall(), (await reserve("search", "search:a")).ok, await oldCall()], [200, true, 200]);
  const denied = await reserve("search", "search:b");
  assert.equal(denied.ok, false);
  assert.ok(denied.resetAt > Date.now());
  await settle("search:a", "used");
  assert.equal(s.used("search"), SEARCHES_PER_DAY);
  await settle("search:a", "released");
  assert.equal(await oldCall(), 429, "a search is never given back: it could free a place in another day");
});

test("mid-deploy: searches and limits work while the shared object still runs the previous release", async () => {
  const s = service();
  const old = { getByName: name => name !== "admission" ? s.ns.getByName(name)
    : { fetch: async url => url.endsWith("/budget") ? Response.json({ ok: true }) : new Response("", { status: 404 }) } };
  const { reserve, settle } = budgetClient(old);
  assert.equal((await reserve("search", "search:a")).ok, true);
  await settle("search:a", "released");
  s.fill("ai");
  assert.equal((await reserve("ai", "ai:a")).ok, false, "new limits hold from the first minute");
  s.fill("manual");
  await assert.rejects(reserveShared("manual", old), { kind: "quota" });
});

test("work cut off by a restart stays in the books", () => {
  const ledger = new Ledger(storage().sql);
  ledger.begin("a", "ai", NOON);
  ledger.begin("a", "ai", NOON)("ok", { ms: 5 });
  ledger.begin("a", "ai", NOON)("refused");
  const { resources: [ai] } = ledger.report(null, NOON);
  assert.deepEqual([ai.calls, ai.failed, ai.refused], [2, 1, 1]);
  assert.equal(ledger.report({ currency: "USD", ai: { second: 1 } }, NOON).cost.missing[0], "ai", "its length is unknown");
  const done = new Ledger(storage().sql);
  done.begin("a", "ai", NOON)("ok", { ms: 5 });
  done.begin("a", "ai", NOON)("refused");
  assert.deepEqual(done.report({ currency: "USD", ai: { second: 1 } }, NOON).cost.missing, []);
});

test("a provider that answers without a measurement counts as a failed check", async (t) => {
  const html = `<html><head><title>Волошка</title></head><body><h1>Клініка Волошка</h1><p>${"Лікування зубів. ".repeat(30)}</p></body></html>`;
  t.mock.method(globalThis, "fetch", async url => String(url).includes("googleapis") ? Response.json({ lighthouseResult: {} })
    : new Response(html, { headers: { "content-type": "text/html" } }));
  const failed = [];
  const measure = async (resource, call) => { try { return await call(); } catch (e) { failed.push([resource, e.kind]); throw e; } };
  await assessLead({ ...place(1), name: "Клініка Волошка" }, "website", { measure, pageSpeedKey: "test", probe: async () => ({ score: null }) });
  assert.deepEqual(failed, [["probe", "temporary"], ["pagespeed", "temporary"]]);
});

test("the shared object accepts report calls from workspaces of the previous release", async () => {
  const s = service();
  const call = (path, body) => s.ns.getByName("admission").fetch("https://internal" + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  const token = "a".repeat(32), owner = "b".repeat(64);
  assert.equal((await call("/report-put", { token, owner, body: "{}" })).status, 200);
  assert.equal((await call("/report-get", token)).status, 200);
  assert.equal((await call("/report-del", { token, owner: "c".repeat(64) })).status, 403);
  assert.equal((await (await call("/report-del", { token, owner })).json()).revoked, true);
  assert.equal((await call("/report-get", token)).status, 404);
});

test("a check without the browser keeps the earlier complete result, screenshot and the user's work", async () => {
  const jpeg = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  let fallback = false;
  const s = service({
    assessLead: async (_b, _s, measure) => {
      const shot = await measure("probe", async () => jpeg).catch(() => null);
      if (!shot && fallback) await measure("pagespeed", async () => ({ score: 50 }));
      return { ...assessment, checkedAt: new Date().toISOString(), summary: shot ? "complete" : "partial", ...(shot && { screenshot: shot }) };
    },
  });
  const x = await s.open();
  await x.check();
  const [first] = (await x.snapshot()).leads;
  await x.act({ action: "note", id: first.id, notes: "call", previous: "" });
  s.fill("probe");
  await x.check();
  let [lead] = (await x.snapshot()).leads;
  assert.deepEqual([lead.summary, lead.shot, lead.notes, lead.checkedAt, "triedAt" in lead], ["complete", true, "call", first.checkedAt, false]);
  assert.ok(x.w.leadRow(first.id).triedAt, "the queue still rotates");
  const shots = () => x.w.sql.exec("SELECT COUNT(*) AS n FROM shots").one().n;
  assert.equal(shots(), 1);

  // A stale measurement gives way to the current, if partial, check.
  const stale = x.w.leadRow(first.id);
  x.w.saveLead({ ...stale, checkedAt: new Date(Date.now() - 31 * DAY).toISOString() });
  fallback = true;
  await x.check();
  [lead] = (await x.snapshot()).leads;
  assert.deepEqual([lead.summary, lead.shot, shots()], ["partial", true, 1], "PageSpeed completed the check, the old picture stays");
});

test("a newer check without a score never replaces a recent one with a score", async () => {
  const jpeg = n => "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, n, 0xff, 0xd9]).toString("base64");
  const score = { label: "Перевірка в браузері (телефон, Lighthouse) · 31/100", url: "https://c1.example" };
  let next;
  const s = service({ assessLead: async (_b, _s, measure) => next(measure) });
  const x = await s.open();
  const result = extra => ({ ...assessment, checkedAt: new Date().toISOString(), evidence: [], ...extra });
  const cycle = async fn => { next = fn; await x.check(); return (await x.snapshot()).leads[0]; };
  const shot = () => x.w.sql.exec("SELECT data FROM shots").toArray()[0]?.data;

  await cycle(async m => { await m("probe", async () => 1); return result({ summary: "full", evidence: [score], screenshot: jpeg(1) }); });
  let lead = await cycle(async m => { await m("probe", async () => 1); return result({ summary: "html only" }); });
  assert.deepEqual([lead.summary, lead.shot, shot()], ["full", true, jpeg(1)]);

  lead = await cycle(async m => {
    await m("probe", async () => 1);
    await m("pagespeed", async () => { throw fail(502); }).catch(() => {});
    return result({ summary: "picture only", screenshot: jpeg(2) });
  });
  assert.deepEqual([lead.summary, lead.shot, shot()], ["full", true, jpeg(2)], "the newer picture is still welcome");

  lead = await cycle(async () => result({ summary: "site is dead" }));
  assert.deepEqual([lead.summary, lead.shot, shot()], ["site is dead", false, undefined], "a real change is news and replaces everything");
});

test("revoking works, and is verified, while the shared object still runs the previous release", async () => {
  const rows = new Map([["a".repeat(32), "me"], ["b".repeat(32), "me"], ["c".repeat(32), "other"]]);
  const old = { getByName: () => ({ fetch: async (url, { body }) => {
    if (url.endsWith("/report-get")) return new Response("{}", { status: rows.has(body) ? 200 : 404 });
    const { token, owner } = JSON.parse(body);
    if (rows.get(token) === owner) rows.delete(token);
    return Response.json({ ok: true });
  } }) };
  const store = reportClient(old);
  assert.equal(await store("/report-del", { tokens: ["a".repeat(32), "b".repeat(32)], owner: "me" }), true);
  assert.equal(rows.size, 1);
  assert.equal(await store("/report-del", { tokens: ["c".repeat(32)], owner: "me" }), false, "still public: not confirmed");
});

test("contacts: the page sends every field but only the changed ones are applied", async () => {
  const x = await service().open();
  await x.act({ action: "settings", sender: { name: "A", phone: "+380501234567" } });
  await x.act({ action: "settings", sender: { name: "B", phone: "", email: "", telegram: "", site: "" }, changed: ["name"] });
  const { sender } = await x.snapshot();
  assert.deepEqual([sender.name, sender.phone], ["B", "+380501234567"]);
});

test("a busy site or a look-alike link does not erase a recent score; the busy site is tried again", async (t) => {
  let home = () => new Response("busy", { status: 503 });
  t.mock.method(globalThis, "fetch", async url => {
    const { hostname } = new URL(url);
    if (hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    return hostname === "www.googleapis.com" ? new Response("", { status: 503 }) : home();
  });
  const page = () => new Response(`<html><head><title>Волошка</title></head><body><h1>Клініка Волошка</h1><p>${"Лікування зубів. ".repeat(30)}</p><a href="/contact">Contact Lighthouse Dental</a></body></html>`, { headers: { "content-type": "text/html" } });
  let calls = 0;
  const s = service({ assessLead: (b, kind, measure) => { calls++; return assessLead({ ...b, name: "Клініка Волошка" }, kind, { measure, pageSpeedKey: "test", probe: async () => { throw fail(503); } }); } });
  const x = await s.open();
  const full = { ...assessment, checkedAt: new Date().toISOString(), summary: "full", evidence: [{ label: "Перевірка в браузері (телефон, Lighthouse) · 77/100", url: "https://c1.example" }] };
  const real = x.w.services.assessLead;
  x.w.services.assessLead = async () => full;
  await x.check();
  x.w.services.assessLead = real;
  await x.check();
  assert.equal((await x.snapshot()).leads[0].summary, "full");
  assert.notEqual(x.campaign().phase, "done", "one more try is planned");
  home = page;
  await x.check();
  const [lead] = (await x.snapshot()).leads;
  assert.deepEqual([lead.summary, "incomplete" in lead, calls], ["full", false, 2]);
  const site = row(await x.snapshot(), "site");
  assert.deepEqual([site.calls, site.failed], [3, 1], "the busy answer is not booked as a success");
});

test("only a real measurement counts as a score", async () => {
  const s = service({ assessLead: async (_b, _s, measure) => next(measure) });
  let next = async () => ({ ...assessment, checkedAt: new Date().toISOString(), summary: "full", evidence: [{ label: "Google PageSpeed (телефон, Lighthouse) · 31/100 · повний звіт Google", url: "x" }] });
  const x = await s.open();
  await x.check();
  next = async measure => {
    await measure("pagespeed", async () => { throw fail(503); }).catch(() => {});
    return { ...assessment, checkedAt: new Date().toISOString(), summary: "partial", evidence: [{ label: "Contact Lighthouse Dental", url: "x" }] };
  };
  await x.check();
  assert.equal((await x.snapshot()).leads[0].summary, "full");
});

test("one geocoder down while the other finds nothing: a daily search keeps its schedule and recovers", async (t) => {
  let photon = () => new Response("", { status: 503 });
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async url => String(url).includes("photon") ? photon() : Response.json([]));
  const { geocodeCity } = await import("../src/lib/osm-search.ts");
  const s = service({ geocodeCity });
  const x = await s.open({ ...params, city: "Qwertyville", country: "de", cadence: "daily" });
  for (let i = 0; i < 4; i++) {
    await x.tick();
    assert.ok(x.campaign().nextAt, "still scheduled after attempt " + (i + 1));
  }
  photon = () => Response.json({ features: [{ geometry: { coordinates: [13.4, 52.5] }, properties: { name: "Qwertyville", osm_key: "place", osm_value: "city", type: "city", countrycode: "DE", country: "Germany" } }] });
  for (let i = 0; i < 4 && x.campaign().phase !== "checking"; i++) await x.tick();
  assert.equal(x.campaign().phase, "checking");
});

test("a busy site is tried again no earlier than it asked", async (t) => {
  let after = "600";
  t.mock.method(globalThis, "fetch", async url => new URL(url).hostname === "cloudflare-dns.com"
    ? Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] })
    : new Response("busy", { status: 429, headers: { "retry-after": after } }));
  const s = service({ assessLead: (b, kind, measure) => assessLead(b, kind, { measure }) });
  const x = await s.open();
  await x.check();
  const { retryAt } = x.w.get(x.id).queue[0];
  assert.ok(Math.abs(retryAt - Date.now() - 600_000) < 5000, "10 minutes");
  assert.ok(!("retryAfterMs" in (await x.snapshot()).leads[0]));
  after = "7200";
  const y = await s.open();
  await y.check();
  assert.equal(y.campaign().phase, "done", "too long to keep this run open");
  assert.match(y.campaign().message, /просили зачекати: 1/);
  assert.ok(!("later" in (await y.snapshot()).campaigns[0]), "not sent to the page");
});

test("an empty letter from the generator is booked as a failure", async () => {
  const answers = [{ usage: { input_tokens: 1200, output_tokens: 10 } }, { text: "  " }, null];
  const x = await withLead({ writeOffer: async () => answers.shift() });
  for (let failed = 1; failed <= 3; failed++) {
    const snapshot = await x.draft();
    assert.equal(snapshot.leads[0].draft.source, "template");
    const ai = row(snapshot, "ai");
    assert.deepEqual([ai.calls, ai.failed, x.used("ai"), ai.input, ai.output], [failed, failed, failed, 1200, 10], "known tokens are kept");
  }
});

test("a missing branch page on a busy site: the site is left alone and its wait is kept", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async url => {
    const { hostname, pathname } = new URL(url);
    if (hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    asked.push(pathname);
    return pathname === "/" ? new Response("busy", { status: 429, headers: { "retry-after": "600" } }) : new Response("", { status: 404 });
  });
  const result = await assessLead({ ...place(1), website: "https://c1.example/branch" }, "website", {});
  assert.deepEqual([result.incomplete, result.retryAfterMs, asked], ["busy", 600_000, ["/branch", "/"]]);
});

test("retries run in the order they are due", async () => {
  const waits = { "node/1": 600_000, "node/2": 120_000 };
  const s = service({
    discoverBusinessesAt: async () => ({ businesses: [place(1), place(2), place(3)], source: "Map" }),
    assessLead: async b => ({ ...assessment, ...(waits[b.osmId] && { incomplete: "busy", retryAfterMs: waits[b.osmId] }) }),
  });
  const x = await s.open();
  const queue = () => x.w.get(x.id).queue.map(b => b.osmId);
  await x.check();
  assert.deepEqual(queue(), ["node/2", "node/3", "node/1"], "new companies go first");
  await x.check();
  await x.check();
  assert.deepEqual(queue(), ["node/2", "node/1"]);
  assert.ok(wait(x.campaign()) < 125_000, "the shorter wait is not held up by the longer one");
});

test("a busy contact page is asked once and does not spoil the conclusions about the site", async (t) => {
  const home = `<html><head><title>Волошка</title></head><body><h1>Клініка Волошка</h1><p>${"Лікування зубів. ".repeat(30)}</p><a href="/contact">Контакти</a></body></html>`;
  let answer;
  const asked = [];
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    if (u.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    asked.push(u.protocol + u.pathname);
    return answer(u);
  });
  const limited = () => new Response("", { status: 429, headers: { "retry-after": "600" } });
  const page = () => new Response(home, { headers: { "content-type": "text/html" } });
  const company = { ...place(1), name: "Клініка Волошка", phone: "" };

  answer = u => u.pathname === "/contact" ? limited() : page();
  let result = await assessLead({ ...company, website: "http://c1.example" }, "website", { probe: async () => ({ score: 90 }) });
  assert.equal(asked.filter(a => a.endsWith("/contact")).length, 1);
  assert.deepEqual([result.incomplete, result.kind], [undefined, "site"]);
  assert.ok(asked.includes("https:/"), "HTTPS was really checked");
  assert.ok(result.evidence.some(e => /по https:\/\/ · HTTP 200/.test(e.label)));

  answer = u => u.protocol === "http:" ? limited() : new Response("", { status: 502 });
  result = await assessLead(company, "website", {});
  assert.deepEqual([result.incomplete, result.retryAfterMs], ["busy", 600_000]);
  assert.notEqual(result.kind, "dead", "a site that asks to wait is not a dead one");
});

test("a plain 503 of the home page does not stop the check of a branch page", async (t) => {
  let branch = 0;
  t.mock.method(globalThis, "fetch", async url => {
    const u = new URL(url);
    if (u.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    if (u.pathname === "/") return new Response("", { status: 503 });
    return ++branch === 1 ? new Response("", { status: 404 })
      : new Response(`<html><head><title>Волошка</title></head><body><h1>Клініка Волошка</h1><p>${"Лікування зубів. ".repeat(30)}</p></body></html>`, { headers: { "content-type": "text/html" } });
  });
  const result = await assessLead({ ...place(1), name: "Клініка Волошка", website: "https://c1.example/branch" }, "website", {});
  assert.deepEqual([result.incomplete, result.kind], [undefined, "site"]);
});

test("a site that asks to wait again during the retry is named in the summary", async () => {
  let waitMs = 120_000;
  const s = service({
    discoverBusinessesAt: async () => ({ businesses: [place(1), place(2)], source: "Map" }),
    assessLead: async b => ({ ...assessment, ...(b.osmId === "node/1" && { incomplete: "busy", retryAfterMs: waitMs }) }),
  });
  const x = await s.open();
  await x.check();
  await x.check();
  waitMs = 7_200_000;
  await x.check();
  const { phase, message } = x.campaign();
  assert.equal(phase, "done");
  assert.match(message, /Перевірено компаній: 2\..*просили зачекати: 1\./);
});
