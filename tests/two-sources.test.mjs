import { loadSearch } from "./setup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
const readAsset = async path => new Response(await readFile(new URL("../public" + path, import.meta.url)));
const tileOf = (cell, rows) => ({
  city: "tile:" + cell, asOf: "2026-11-19T01:48:17Z",
  groups: { '{"amenity":"dentist"}': gzipSync(JSON.stringify(rows)).toString("base64") },
});

test("OSM and Overture tiles are merged: shared places once, Overture-only places added with their own ids", async t => {
  const { discoverBusinessesAt } = await loadSearch();
  const osmRows = [["n", 501, 47.8388, 35.1396, { amenity: "dentist", name: "Посмішка" }]];
  const ovRows = [
    ["o", "aaaa-1111-overture", 47.8392, 35.1397, { amenity: "dentist", healthcare: "dentist", name: 'Стоматологія "Посмішка"', phone: "+380612223344", website: "https://posmishka.zp.ua/", source: "overture" }],
    ["o", "bbbb-2222-overture", 47.8450, 35.1500, { amenity: "dentist", healthcare: "dentist", name: "Перлина", phone: "+380613334455", "contact:facebook": "https://www.facebook.com/42", source: "overture" }],
  ];
  const ovTile = { city: "tile:47_35", asOf: "2026-11-18T00:00:00Z", groups: { '{"amenity":"dentist","healthcare":"dentist"}': gzipSync(JSON.stringify(ovRows)).toString("base64") } };
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    const overture = url.includes("overture-tiles");
    if (url.endsWith("index.json")) return Response.json({ asOf: overture ? "2026-11-18T00:00:00Z" : "2026-11-19T01:48:17Z", tiles: { "47_35": 1 } });
    if (url.endsWith("tiles/47_35.json")) return Response.json(overture ? ovTile : tileOf("47_35", osmRows));
    return new Response(null, { status: 503 });
  });
  const found = await discoverBusinessesAt(47.8388, 35.1396, "стоматологія", 20, 5, false, readAsset);
  assert.equal(found.businesses.length, 2);
  const merged = found.businesses.find(b => b.osmId === "node/501");
  assert.equal(merged.phone, "+380612223344");
  assert.equal(merged.website, "https://posmishka.zp.ua/");
  const added = found.businesses.find(b => b.osmId === "overture/bbbb-2222-overture");
  assert.ok(added, "Overture-only place is added");
  assert.equal(added.socialOnly, true);
  assert.equal(added.facebook, "https://www.facebook.com/42");
  assert.match(found.source, /OpenStreetMap · 2026-11-19 \+ Overture Maps · 2026-11-18/);
  assert.match(found.note, /Overture Maps/);
});

test("a Russian map name gives way to the Ukrainian one, Latin brands stay; addresses name the city once", async t => {
  const { discoverBusinessesAt } = await loadSearch();
  const rows = [
    ["n", 1, 47.8388, 35.1396, { amenity: "dentist", name: "Жемчужина", "name:uk": "Перлина", "addr:street": "Соборна, 5, Запоріжжя", "addr:city": "Запоріжжя" }],
    ["n", 2, 47.8488, 35.1496, { amenity: "dentist", name: "Dentis Line", "name:uk": "Дентіс Лайн" }],
  ];
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    if (url.includes("overture-tiles")) return new Response(null, { status: 503 });
    if (url.endsWith("index.json")) return Response.json({ asOf: "2026-11-19T01:48:17Z", tiles: { "47_35": 1 } });
    return Response.json(tileOf("47_35", rows));
  });
  const { businesses } = await discoverBusinessesAt(47.8388, 35.1396, "стоматологія", 500, 5, false, readAsset);
  const [a, b] = [1, 2].map(id => businesses.find(x => x.osmId === "node/" + id));
  assert.deepEqual([a.name, a.altName, a.address], ["Перлина", "Жемчужина", "Соборна, 5, Запоріжжя"]);
  assert.deepEqual([b.name, b.altName], ["Dentis Line", undefined]);
});
