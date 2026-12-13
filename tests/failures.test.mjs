import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSearch } from "./setup.mjs";
import { SourceError, classify, combineFailures, httpFailure, parseRetryAfter, retryDelay } from "../src/lib/failures.ts";

const MINUTE = 60_000;
const reply = (status, headers) => new Response("x", { status, headers });

test("HTTP answers are sorted into try again, wait, and give up", () => {
  const kind = (status, limited) => httpFailure("s", reply(status), limited).kind;
  for (const status of [408, 425, 500, 502, 503, 504]) assert.equal(kind(status), "temporary", String(status));
  for (const status of [400, 401, 402, 403, 404, 422]) assert.equal(kind(status), "permanent", String(status));
  assert.equal(kind(429), "quota");
  assert.equal(kind(403, [403]), "quota", "Nominatim reports its limit as 403");
  assert.equal(httpFailure("s", reply(429, { "retry-after": "90" })).retryAfterMs, 90_000);
  // Only a certain refusal gives a reserved unit back.
  assert.deepEqual([429, 503, 401, 500, 504, 408].map(s => httpFailure("s", reply(s)).unspent), [true, false, true, false, false, false]);
});

test("Retry-After accepts seconds and dates, ignores nonsense and is capped at a day", () => {
  const now = Date.parse("2026-12-13T10:00:00Z");
  assert.equal(parseRetryAfter("120", now), 120_000);
  assert.equal(parseRetryAfter("Sun, 13 Dec 2026 10:05:00 GMT", now), 5 * MINUTE);
  for (const bad of [null, "", "soon", "-5", "Sun, 13 Dec 2026 09:00:00 GMT"]) assert.equal(parseRetryAfter(bad, now), undefined);
  assert.equal(parseRetryAfter("99999999", now), 24 * 60 * MINUTE);
});

test("unknown errors are temporary; typed ones keep their kind", () => {
  assert.equal(classify(new TypeError("fetch failed")).kind, "temporary");
  assert.equal(classify(new DOMException("late", "TimeoutError")).kind, "temporary");
  assert.equal(classify("text").kind, "temporary");
  const typed = new SourceError("no city", { kind: "input" });
  assert.equal(classify(typed), typed);
});

test("backoff grows, obeys the provider and stays bounded", () => {
  const none = () => 0, full = () => 1;
  assert.deepEqual([1, 2, 3].map(n => retryDelay(n, 0, none) / MINUTE), [5, 10, 20]);
  assert.equal(retryDelay(1, 0, full), 6 * MINUTE);
  assert.equal(retryDelay(1, 30 * MINUTE, none), 30 * MINUTE);
  assert.equal(retryDelay(40, 0, full), 24 * 60 * MINUTE);
});

test("several mirrors: one hopeful failure is enough to try again", () => {
  const e = (kind, retryAfterMs) => new SourceError("x", { kind, retryAfterMs });
  assert.equal(combineFailures("m", "s", [e("permanent"), e("temporary")]).kind, "temporary");
  assert.equal(combineFailures("m", "s", [e("permanent"), e("permanent")]).kind, "permanent");
  const limited = combineFailures("m", "s", [e("quota", 9000), e("quota", 4000)]);
  assert.deepEqual([limited.kind, limited.retryAfterMs], ["quota", 9000]);
  assert.equal(combineFailures("m", "s", [e("temporary", 9000), e("temporary", 8000)]).retryAfterMs, 9000, "an outage may name a time too");
  assert.equal(combineFailures("m", "s", [e("temporary", 9000), e("temporary")]).retryAfterMs, 9000);
});

test("a wrong city is told apart from geocoders that are down or limiting us", async (t) => {
  const { geocodeCity } = await loadSearch();
  const answer = { photon: () => Response.json({ features: [] }), nominatim: () => Response.json([]) };
  t.mock.method(globalThis, "fetch", async url => String(url).includes("photon") ? answer.photon() : answer.nominatim());
  t.mock.method(console, "warn", () => {});
  const kind = () => geocodeCity("Qwertyville", "de").then(() => "found", e => e.kind);

  assert.equal(await kind(), "input");
  answer.photon = () => reply(500);
  assert.equal(await kind(), "temporary", "the service that failed may know the city");
  answer.nominatim = () => { throw new TypeError("fetch failed"); };
  assert.equal(await kind(), "temporary");
  answer.photon = () => reply(429, { "retry-after": "60" });
  answer.nominatim = () => reply(403);
  assert.equal(await kind(), "quota");
  answer.photon = () => Response.json({ features: [] });
  answer.nominatim = () => new Response("<html>", { headers: { "content-type": "text/html" } });
  assert.equal(await kind(), "temporary", "an empty Photon answer alone does not prove the city is wrong");
  answer.nominatim = () => Response.json({ error: "busy" });
  assert.equal(await kind(), "temporary", "an unexpected answer is not an empty one");
  answer.nominatim = () => Response.json([{ error: "busy" }]);
  assert.equal(await kind(), "temporary");
  answer.nominatim = () => Response.json([{ lat: "bad", lon: "30" }, { lat: "91", lon: "30" }]);
  assert.equal(await kind(), "temporary");
});

test("the map source passes on rate limits and outages", async (t) => {
  const { discoverBusinessesAt } = await loadSearch();
  let status = 429;
  t.mock.method(globalThis, "fetch", async url => String(url).includes("overpass") ? reply(status, { "retry-after": "300" }) : reply(404));
  const missing = async () => reply(404);
  const failure = () => discoverBusinessesAt(52.23, 21.01, "dentist", 5, 5, true, missing).then(() => null, e => e);
  const limited = await failure();
  assert.deepEqual([limited.kind, limited.retryAfterMs], ["quota", 300_000]);
  status = 504;
  assert.equal((await failure()).kind, "temporary");
});
