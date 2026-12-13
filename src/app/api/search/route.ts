import { NextRequest, NextResponse } from "next/server";
import { discoverBusinessesAt, geocodeCity, validCoordinates } from "@/lib/osm-search";
import { rateLimit, clientIp } from "@/lib/rate-limit";
import { classify } from "@/lib/failures";
import { reserveShared } from "@/lib/shared-budget";

export const maxDuration = 60; // Vercel: Overpass API can take 30+ seconds

function parseCoordinate(value: unknown): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && value.trim() ? Number(value) : NaN;
}

export async function POST(request: NextRequest) {
  try {
    const rl = rateLimit(`search:${clientIp(request)}`, 20, 60_000);
    if (!rl.ok) {
      return NextResponse.json(
        { error: `Забагато запитів. Спробуйте через ${rl.retryAfter}с.`, businesses: [], total: 0 },
        { status: 429, headers: { "Retry-After": String(rl.retryAfter) } }
      );
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Некоректний запит.", businesses: [], total: 0 }, { status: 400 });
    }
    const { city, query, maxResults = 20, radius = 10, lat, lng, displayName, country } = body;

    const trimmedCity = String(city || "").trim();
    const trimmedQuery = String(query || "").trim();
    const trimmedCountry = String(country || "").trim().toLowerCase();

    if (!trimmedCity || !trimmedQuery) {
      return NextResponse.json(
        { error: "Вкажіть місто та ключове слово" },
        { status: 400 }
      );
    }
    if (trimmedCountry && !/^[a-z]{2}$/.test(trimmedCountry)) {
      return NextResponse.json({ error: "Некоректний код країни." }, { status: 400 });
    }
    const parsedMax = Math.min(Math.max(parseInt(maxResults) || 20, 1), 200);
    const parsedRadius = Math.min(Math.max(parseInt(radius) || 10, 1), 50);

    // Both the geocoders and the map servers are public and shared, so the whole search takes one unit.
    await reserveShared("manual");

    // If the client picked a city from autocomplete it sends exact coordinates,
    // so we skip geocoding entirely (more accurate, one less round-trip).
    const numLat = parseCoordinate(lat);
    const numLng = parseCoordinate(lng);
    const hasCoords = validCoordinates(numLat, numLng);

    const geo = hasCoords
      ? { lat: numLat, lng: numLng, displayName: String(displayName || trimmedCity) }
      : await geocodeCity(trimmedCity, trimmedCountry);

    async function readAsset(path: string) {
      const canonical = new URL(path, "https://scanner-sites.b-litvin2023.workers.dev");
      try {
        const { getCloudflareContext } = await import("@opennextjs/cloudflare");
        const { env } = getCloudflareContext();
        const assets = (env as { ASSETS?: { fetch: typeof fetch } }).ASSETS;
        if (assets) return await assets.fetch(new Request(canonical));
      } catch { /* A standalone Next.js server has no Cloudflare bindings. */ }
      const local = new URL(request.url);
      const base = ["localhost", "127.0.0.1", "[::1]"].includes(local.hostname) ? local.origin : canonical.origin;
      return fetch(new URL(path, base), { redirect: "manual", signal: AbortSignal.timeout(4000) });
    }
    const discovery = await discoverBusinessesAt(geo.lat, geo.lng, trimmedQuery, parsedMax, parsedRadius, false, readAsset);
    const results = discovery.businesses;

    const businesses = results.slice(0, parsedMax).map((r) => ({
      osmId: r.osmId,
      lat: r.lat,
      lng: r.lng,
      name: r.name,
      phone: r.phone,
      website: r.website,
      address: r.address,
      email: r.email,
      facebook: r.facebook,
      instagram: r.instagram,
      telegram: r.telegram,
      socialOnly: r.socialOnly,
      openingHours: r.openingHours,
      description: r.description,
      rating: null,
      reviews: 0,
      type: r.type,
    }));

    const note =
      businesses.length === 0
        ? `Не знайдено збігів для «${trimmedQuery}» у радіусі ${parsedRadius} км. ` +
          "Дані OpenStreetMap можуть бути неповними. Спробуйте іншу назву категорії або більший радіус."
        : discovery.note;

    return NextResponse.json({
      businesses,
      total: businesses.length,
      note,
      query: `${trimmedQuery} in ${trimmedCity}`,
      source: discovery.source,
      asOf: discovery.asOf,
      geoLocation: {
        lat: geo.lat,
        lng: geo.lng,
        displayName: geo.displayName,
      },
    });
  } catch (error) {
    const problem = classify(error);
    console.error("[Search API] Error:", problem.kind, problem.message);
    const known = problem === error;
    const payload = { error: known ? problem.message : "Пошук тимчасово недоступний. Спробуйте пізніше.", code: problem.kind, businesses: [], total: 0 };
    if (problem.kind === "input") return NextResponse.json(payload, { status: 422 });
    if (problem.kind === "permanent") return NextResponse.json(payload, { status: 502 });
    const wait = Math.max(60, Math.ceil((problem.retryAfterMs || 0) / 1000));
    return NextResponse.json(payload, { status: problem.source === "budget" && problem.kind === "quota" ? 429 : 503, headers: { "Retry-After": String(wait) } });
  }
}
