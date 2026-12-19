import nextWorker from "../.open-next/worker.js";
import { DurableObject } from "cloudflare:workers";
import { LANGUAGES, Workspace, reportClient, workspaceRequest } from "./workspace.js";
import { renderReport, REPORT_HEADERS } from "./report.js";
import { geocodeCity, discoverBusinessesAt } from "../src/lib/osm-search.ts";
import { assessLead, domainExpiry } from "../src/lib/lead-assessment.ts";
import { SourceError, httpFailure } from "../src/lib/failures.ts";
import { budgetClient, parseRates } from "./usage.js";

export * from "../.open-next/worker.js";

// Real Chromium + Lighthouse on the VPS (/opt/ScannerProbe). Checks queue there one by one, so allow a long wait.
async function probeSite(env, url) {
  const response = await fetch(env.PROBE_URL.replace(/\/$/, "") + "/probe", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.PROBE_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw httpFailure("probe", response);
  return response.json();
}

// The same address opened from the VPS: proof that a site is down for everyone, not only for Cloudflare.
async function reachSite(env, url) {
  const response = await fetch(env.PROBE_URL.replace(/\/$/, "") + "/reach", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.PROBE_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(40_000),
  });
  if (!response.ok) throw httpFailure("reach", response);
  return response.json();
}

// Google results through serper.dev; works only when the owner has set the SERPER_API_KEY secret.
async function searchWeb(key, query, country) {
  const response = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": key, "Content-Type": "application/json" },
    body: JSON.stringify({ q: query, gl: country, hl: country === "ua" ? "uk" : LANGUAGES[country]?.code || "en" }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw httpFailure("websearch", response);
  const { organic } = await response.json();
  if (!Array.isArray(organic)) throw new SourceError("websearch: неочікувана відповідь", { kind: "temporary", source: "websearch" });
  return organic.map((hit) => ({ url: String(hit.link || ""), title: String(hit.title || ""), snippet: String(hit.snippet || "") }));
}

// Offer letter drafted by Claude on the VPS (/home/claude/writer, no tools). A failure -> the workspace uses a template.
async function writeOffer(env, lead) {
  const response = await fetch(env.PROBE_URL.replace(/\/$/, "") + "/write", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.PROBE_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ lead }),
    signal: AbortSignal.timeout(150_000),
  });
  if (!response.ok) throw httpFailure("writer", response);
  return response.json();
}

export class LeadWorkspace extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.workspace = new Workspace(ctx.storage, {
      geocodeCity,
      assessLead: (business, service, measure, place) =>
        assessLead(business, service, {
          ...place,
          measure,
          reach: env.PROBE_URL && env.PROBE_TOKEN ? (url) => reachSite(env, url) : undefined,
          findSite: env.SERPER_API_KEY ? (query, country) => searchWeb(env.SERPER_API_KEY, query, country) : undefined,
          pageSpeedKey: env.GOOGLE_PAGESPEED_API_KEY,
          probe: env.PROBE_URL && env.PROBE_TOKEN ? (url) => probeSite(env, url) : undefined,
          domainInfo: domainExpiry,
        }),
      writeOffer: env.PROBE_URL && env.PROBE_TOKEN ? (lead) => writeOffer(env, lead) : undefined,
      discoverBusinessesAt: (...args) =>
        discoverBusinessesAt(...args, (path) =>
          env.ASSETS.fetch(
            new Request(
              new URL(path, "https://scanner-sites.b-litvin2023.workers.dev"),
            ),
          ),
        ),
      // Client reports live in the shared "admission" object so a public link can find them.
      reportStore: reportClient(env.WORKSPACES),
      rates: parseRates(env.COST_RATES),
      // Shared daily budget, see worker/usage.js.
      ...budgetClient(env.WORKSPACES),
    });
  }

  fetch(request) {
    return this.workspace.fetch(request);
  }
  alarm() {
    return this.workspace.alarm();
  }
}

const worker = {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/workspace") {
      return workspaceRequest(request, env.WORKSPACES);
    }
    const report = pathname.match(/^\/r\/([a-f0-9]{32})$/);
    if (report) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      const found = await env.WORKSPACES.getByName("admission").fetch("https://internal/report-get", { method: "POST", body: report[1] });
      if (!found.ok)
        return new Response("<!doctype html><meta charset=utf-8><title>Звіт не знайдено</title><p style=\"font:16px system-ui;padding:24px\">Звіт не знайдено або строк його дії минув.</p>",
          { status: 404, headers: REPORT_HEADERS });
      return new Response(renderReport(await found.json()), { headers: REPORT_HEADERS });
    }
    return nextWorker.fetch(request, env, ctx);
  },
};

export default worker;
