import { SourceError, classify, retryDelay } from "../src/lib/failures.ts";
import { displayName, isEmptyEntry, isJunkName, isPublicBody, refreshSaved, withoutBlanks } from "../src/lib/lead-rules.ts";
import { todayList } from "../src/lib/today.ts";
import { Budget, Ledger, SEARCHES_PER_DAY } from "./usage.js";

// All user records live in a separate SQLite-backed Durable Object per private session.
// perSearch: cards one search may collect; discover: how many companies of the area are counted.
const LIMITS = { campaigns: 5, perRun: 12, perSearch: 120, discover: 500, draftsPerDay: 40, reportsPerDay: 60, rechecksPerDay: 200 };
const REPORT_DAYS = 180;
const REPORT_MAX_LENGTH = 600_000;
const reportToken = (value) => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const reportOwner = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const reportTokens = (lead) =>
  [lead.report?.token, lead.reportJob?.token, lead.reportPrevious].filter(Boolean);
const DAY = 86_400_000;
const MINUTE = 60_000;
const cookieName = "__Host-lead-workspace";
const activePhases = ["queued", "discovering", "checking", "retry"];
const hasWebsite = (b) => Boolean(b.website && b.website !== "N/A");
const statuses = [
  "new",
  "in_progress",
  "contacted",
  "replied",
  "won",
  "skipped",
];
const filled = (v) => Boolean(v && v !== "N/A");
const hasContact = (b) =>
  [b.phone, b.email, b.instagram, b.telegram, b.facebook].some(filled);
const genericWord =
  /^(піца|піци|пицца|піцерія|пиццерия|pizza|pizzeria|кафе|cafe|ресторан|restaurant|доставка|доставки|суші|sushi|бар|паб|кавярня|coffee|салон|студія|studio|клініка|клініки|клиника|clinic|стоматологія|стоматологічна|стоматологічний|стоматологічний|стоматология|стоматологическая|dental|dentistry|медична|медичний|медицинский|центр|center|centre|аптека|магазин|готель|hotel|кабінет|офіс|мережа|львів|львівська|львівський|київ|київська|київський|the|and|для|при|біля)$/;
// Brand identity of a name: its distinctive words, generic ones dropped, order ignored.
// "Піцерія «Челентано»" = "Челентано піца" = "Челентано", but "Дента плюс" ≠ "Дента люкс".
export const brandKey = (name) =>
  [
    ...new Set(
      (name || "")
        .toLowerCase()
        .normalize("NFKC")
        .replace(/['’ʼ`‘]/g, "")
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 3 && !genericWord.test(w)),
    ),
  ]
    .sort()
    .join(" ");
const socialHost =
  /(^|\.)(instagram\.com|facebook\.com|fb\.com|fb\.me|t\.me|linktr\.ee|wa\.me|tiktok\.com)$/i;
// Same website = same company. Social profiles share a host, so for them the whole address counts.
const siteKey = (website) => {
  try {
    const url = new URL(/^https?:\/\//i.test(website) ? website : "https://" + website);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    return socialHost.test(host)
      ? host + url.pathname.replace(/\/+$/, "").toLowerCase()
      : host;
  } catch {
    return "";
  }
};
// A chain branch often has no website on the map while another branch does.
// Borrow that brand site so the branch is not mistaken for a company without a site.
export function shareBrandSites(businesses) {
  const sites = new Map();
  for (const b of businesses) {
    const key = hasWebsite(b) && brandKey(b.name);
    if (key && !sites.has(key)) sites.set(key, b.website);
  }
  return businesses.map((b) => {
    const site = !hasWebsite(b) && sites.get(brandKey(b.name));
    return site ? { ...b, website: site } : b;
  });
}
// One card per chain: branches with the same site or the same brand name collapse into the
// first (nearest) one, which keeps the branch count, the other addresses and missing contacts.
export function groupBranches(businesses) {
  const groups = [];
  const index = new Map();
  for (const b of businesses) {
    if (!b.osmId || !b.name) continue;
    const keys = [
      hasWebsite(b) && "site:" + siteKey(b.website),
      brandKey(b.name) && "name:" + brandKey(b.name),
    ].filter((k) => k && !k.endsWith(":"));
    let group = keys.map((k) => index.get(k)).find(Boolean);
    // Same name but two different own websites: two companies, not branches.
    if (group && hasWebsite(b) && hasWebsite(group) && siteKey(b.website) !== siteKey(group.website))
      group = undefined;
    if (!group) {
      const head = { ...b, branches: 1, branchAddresses: [], branchIds: [] };
      groups.push(head);
      keys.forEach((k) => index.has(k) || index.set(k, head));
      continue;
    }
    group.branches++;
    group.branchIds.push(b.osmId);
    if (b.address && b.address !== "N/A" && group.branchAddresses.length < 8)
      group.branchAddresses.push(b.address);
    for (const field of ["phone", "email", "website"])
      if ((!group[field] || group[field] === "N/A") && b[field] && b[field] !== "N/A")
        group[field] = b[field];
    keys.forEach((k) => index.has(k) || index.set(k, group));
  }
  return groups;
}
// Least recently checked first. For "booking" sites go first (the check needs a site);
// for "website" half of the run goes to contactable companies without an own site — the hottest leads.
export function pickQueue(businesses, seen, service) {
  const fresh = (a, b) =>
    (seen.get(a.osmId) || "").localeCompare(seen.get(b.osmId) || "");
  const all = businesses.filter((b) => b.osmId && b.name);
  if (service !== "website")
    return all
      .sort((a, b) => fresh(a, b) || Number(hasWebsite(b)) - Number(hasWebsite(a)))
      .slice(0, LIMITS.perRun);
  const noSite = all.filter((b) => !hasWebsite(b) && hasContact(b)).sort(fresh);
  const rest = all
    .filter((b) => !noSite.includes(b))
    .sort((a, b) => fresh(a, b) || Number(hasWebsite(b)) - Number(hasWebsite(a)));
  const picked = [...noSite.slice(0, LIMITS.perRun / 2)];
  for (const b of [...rest, ...noSite.slice(LIMITS.perRun / 2)]) {
    if (picked.length >= LIMITS.perRun) break;
    picked.push(b);
  }
  return picked;
}
/**
 * Which companies of the area this run may check. An ordinary run collects up to 60 cards and then
 * re-checks them in turn; "more" adds only companies not checked yet, up to LIMITS.perSearch.
 */
export function runPool(groups, seen, more) {
  const checked = groups.filter((b) => seen.has(b.osmId));
  const limit = more ? LIMITS.perSearch : LIMITS.perRun * 5;
  const room = Math.max(0, limit - checked.length);
  const unseen = groups.filter((b) => !seen.has(b.osmId));
  if (more) return { pool: room ? unseen : [], size: Math.min(room, LIMITS.perRun), checked: checked.length };
  return { pool: room >= LIMITS.perRun || !checked.length ? groups : checked, size: LIMITS.perRun, checked: checked.length };
}
const iso = (ms = Date.now()) => new Date(ms).toISOString();
// Leads checked before scores existed sort by their priority until the next check scores them.
const legacyScore = (l) => l.score ?? { high: 70, review: 40, low: 15 }[l.priority] ?? 0;
const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
const failure = (message, status = 400) => json({ error: message }, status);
const randomKey = () =>
  crypto.randomUUID().replaceAll("-", "") +
  crypto.randomUUID().replaceAll("-", "");
const clean = (value, limit) =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";
const sha = async (value) =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** The language a company's first letter is written in; elsewhere English. */
export const LANGUAGES = {
  ua: { code: "uk", name: "українська" }, pl: { code: "pl", name: "польська" }, de: { code: "de", name: "німецька" }, at: { code: "de", name: "німецька" }, ch: { code: "de", name: "німецька" },
  cz: { code: "cs", name: "чеська" }, sk: { code: "sk", name: "словацька" }, fr: { code: "fr", name: "французька" }, be: { code: "fr", name: "французька" }, es: { code: "es", name: "іспанська" },
  it: { code: "it", name: "італійська" }, pt: { code: "pt", name: "португальська" }, nl: { code: "nl", name: "нідерландська" }, ro: { code: "ro", name: "румунська" }, md: { code: "ro", name: "румунська" },
  hu: { code: "hu", name: "угорська" }, lt: { code: "lt", name: "литовська" }, lv: { code: "lv", name: "латиська" }, ee: { code: "et", name: "естонська" }, bg: { code: "bg", name: "болгарська" },
};
const languageOf = (country) => LANGUAGES[country || "ua"] || { code: "en", name: "англійська" };
const PRICE_LINES = {
  uk: "Орієнтовна вартість: ", pl: "Orientacyjny koszt: ", de: "Ungefähre Kosten: ", cs: "Orientační cena: ", sk: "Orientačná cena: ", fr: "Prix indicatif : ", es: "Precio orientativo: ", it: "Prezzo indicativo: ",
  pt: "Preço indicativo: ", nl: "Indicatieve prijs: ", ro: "Preț orientativ: ", hu: "Tájékoztató ár: ", lt: "Orientacinė kaina: ", lv: "Orientējošā cena: ", et: "Ligikaudne hind: ", bg: "Ориентировъчна цена: ", en: "Approximate cost: ",
};
/** Facts about a lead for the offer writer: only what the check found, nothing invented. */
export function offerFacts(lead, campaign) {
  const site = filled(lead.website);
  // Cards saved before kinds existed: a hot lead whose site has no listed gaps is one whose site did not open.
  const broken = ["dead", "closed", "placeholder"].includes(lead.kind) || (!lead.kind && lead.priority === "high" && !lead.gaps?.length);
  const situation = !site
    ? lead.kind === "social" || lead.contact?.kind === "social" ? "немає власного сайту, лише сторінка в соцмережі" : "немає власного сайту"
    : lead.kind === "social" ? "немає власного сайту, лише сторінка на платформі"
    : lead.kind === "lost-domain" ? "посилання з карти веде на чужий сайт"
    : lead.kind === "foreign" ? "посилання з карти, можливо, веде на чужий сайт"
    : broken ? "сайт не працює"
    : "сайт працює, але є що покращити";
  return {
    name: displayName(lead),
    city: campaign?.city || "",
    niche: campaign?.query || "",
    language: languageOf(campaign?.country).name,
    website: site ? lead.website : "",
    situation,
    summary: lead.summary || "",
    gaps: (lead.gaps || []).slice(0, 8),
    branches: lead.branches > 1 ? lead.branches : undefined,
    hasShot: Boolean(lead.shot),
  };
}

/** Plain offer used when Claude on the VPS is unavailable. */
export function templateOffer(f) {
  // Without Claude there is no translator: abroad a short English letter is safer than a Ukrainian one.
  if (f.language && f.language !== "українська")
    return {
      subject: "Website for " + f.name,
      text: ["Hello! I am a web developer and I was looking at local companies" + (f.city ? " in " + f.city : "") + ".",
        f.situation.startsWith("немає власного") ? "I noticed that " + f.name + " does not seem to have its own website."
          : f.situation === "сайт не працює" ? "I noticed that the website of " + f.name + " does not open at the moment."
          : f.situation.startsWith("посилання") ? "I noticed that the website link of " + f.name + " on the map leads to a page without your name or phone number."
          : "I looked at the website of " + f.name + " and have a few ideas that could bring you more enquiries.",
        "If you are interested, I can show you for free how it could look.", "[Ваше ім'я], [телефон]"].join("\n\n"),
    };
  const where = f.city ? " у місті " + f.city : "";
  const lines = ["Добрий день! Я веб-розробник, переглядав компанії" + where + "."];
  if (!f.website || f.situation.startsWith("немає власного")) {
    lines.push(
      "Помітив, що в «" + f.name + "» немає власного сайту. Багато клієнтів спершу шукають у телефоні, і сайт з цінами, контактами та кнопкою «подзвонити» допомагає отримувати більше звернень.",
    );
  } else if (f.situation.startsWith("посилання з карти")) {
    lines.push(
      "Помітив, що посилання на сайт «" + f.name + "» на карті веде на " + f.website + ", але там я не знайшов ні вашої назви, ні телефону. Якщо це вже не ваш сайт, клієнти з карти потрапляють не до вас.",
    );
  } else if (f.situation.startsWith("сайт не працює")) {
    lines.push(
      "Помітив, що з вашим сайтом проблема: " + f.summary.charAt(0).toLowerCase() + f.summary.slice(1).replace(/\.$/, "") + ". Люди, які шукають вас в інтернеті, бачать помилку й можуть піти до інших.",
    );
  } else {
    const top = [...f.gaps].sort((a, b) => b.strong - a.strong).slice(0, 3);
    lines.push(
      top.length
        ? "Переглянув сайт «" + f.name + "» і помітив кілька моментів:\n" + top.map((g) => "— " + g.label).join("\n") + "\nЦе можна виправити, щоб більше відвідувачів телефонували й записувалися."
        : "Переглянув сайт «" + f.name + "» і маю кілька ідей, як отримувати з нього більше звернень.",
    );
  }
  if (f.hasShot) lines.push("Можу надіслати знімок, як сайт виглядає на телефоні.");
  lines.push("Якщо цікаво, безкоштовно покажу, як це могло б виглядати, або коротко зідзвонимося.");
  lines.push("[Ваше ім'я], [телефон]");
  return {
    subject: f.website && !f.situation.startsWith("немає власного") ? "Сайт «" + f.name + "»: що можна покращити" : "Сайт для «" + f.name + "»",
    text: lines.join("\n\n"),
  };
}

const STATUS_NAMES = { new: "Нова", in_progress: "У роботі", contacted: "Звернувся", replied: "Відповіли", won: "Є угода", skipped: "Пропущено" };
const PRIORITY_NAMES = { high: "Високий", review: "Уточнити", low: "Низький" };
// A cell that starts with = + - @ (or tab/CR) would run as a formula in Excel/Sheets: prefix it.
const cell = (value) => {
  let text = value == null ? "" : String(value).replace(/\r?\n/g, " ").trim();
  // A phone number (+380 …) is only digits and cannot run as a formula: leave it readable.
  if (/^[=+\-@\t\r]/.test(text) && !/^\+[\d\s().-]{6,}$/.test(text)) text = "'" + text;
  return /[",;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
};
/** Leads as a CSV table (UTF-8 with BOM so Excel shows Ukrainian correctly). */
export function leadsCsv(leads, campaigns) {
  const byId = new Map(campaigns.map((c) => [c.id, c]));
  const head = ["Назва", "Ніша", "Місто", "Пріоритет", "Оцінка", "Статус", "Телефон", "Пошта", "Контакт для звернення", "Сайт", "Адреса",
    "Висновок", "Чого не вистачає", "Строк домену/SSL", "Нотатка", "Звіт для клієнта", "Перевірено"];
  const rows = leads.map((l) => {
    const c = byId.get(l.campaignId) || {};
    return [displayName(l), c.query, c.city, PRIORITY_NAMES[l.priority] || l.priority, l.score ?? "", STATUS_NAMES[l.status] || l.status,
      filled(l.phone) ? l.phone : "", l.email || "", l.contact?.value || "", filled(l.website) ? l.website : "", filled(l.address) ? l.address : "",
      l.summary, (l.gaps || []).map((g) => g.label).join("; "), l.expiry ? (l.expiry.what === "domain" ? "домен до " : "SSL до ") + l.expiry.date.slice(0, 10) : "",
      l.notes || "", l.report ? "/r/" + l.report.token : "", (l.checkedAt || "").slice(0, 10)];
  });
  return "\ufeff" + [head, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export async function workspaceRequest(request, ns) {
  if (!["GET", "POST"].includes(request.method))
    return failure("Метод недоступний.", 405);
  const isPost = request.method === "POST";
  const cookie = (request.headers.get("Cookie") || "")
    .split(/;\s*/)
    .find((v) => v.startsWith(cookieName + "="))
    ?.split("=")[1];
  let token = /^[a-f0-9]{64}$/.test(cookie || "") ? cookie : randomKey();
  let data;
  const directory = () => ns.getByName("admission");
  if (isPost) {
    if (request.headers.get("Origin") !== new URL(request.url).origin)
      return failure("Оновіть сторінку й повторіть дію.", 403);
    if (!request.headers.get("content-type")?.includes("application/json"))
      return failure("Потрібен JSON.", 415);
    const reader = request.body?.getReader();
    if (!reader) return failure("Порожній запит.");
    let length = 0,
      raw = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 8192) {
        await reader.cancel();
        return failure("Завеликий запит.", 413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    try {
      data = JSON.parse(raw + decoder.decode());
    } catch {
      return failure("Некоректний JSON.");
    }
    if (!data || typeof data.action !== "string")
      return failure("Невідома дія.");
    if (
      ["create", "run", "more", "recheck", "resume", "transfer", "restore", "draft", "report"].includes(data.action)
    ) {
      const ip = await sha(request.headers.get("CF-Connecting-IP") || "local");
      const allowed = await directory().fetch("https://internal/admit", {
        method: "POST",
        // Offer drafts get their own hourly counter so they don't eat into search runs.
        body: (["draft", "report", "recheck"].includes(data.action) ? data.action + ":" : "") + ip,
      });
      if (!allowed.ok)
        return failure("Ліміт запусків. Спробуйте за годину.", 429);
    }
    if (data.action === "transfer") {
      if (cookie !== token) return failure("Спершу відкрийте кабінет.", 403);
      const code = randomKey().slice(0, 32);
      await directory().fetch("https://internal/issue", {
        method: "POST",
        body: JSON.stringify({ hash: await sha(code), token }),
      });
      return json({ code });
    }
    if (data.action === "restore") {
      const code = clean(data.code, 80).toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(code))
        return failure("Недійсний код підключення.");
      const result = await directory().fetch("https://internal/redeem", {
        method: "POST",
        body: await sha(code),
      });
      if (!result.ok) return failure("Код недійсний або строк дії минув.");
      token = await result.text();
      data = undefined;
    }
  }
  const stub = ns.getByName("user:" + token);
  // Phone screenshots are served only from the caller's own workspace (same cookie).
  const shot = !isPost && new URL(request.url).searchParams.get("shot");
  const exportCsv = !isPost && new URL(request.url).searchParams.get("export") === "csv";
  const campaign = (new URL(request.url).searchParams.get("campaign") || "").slice(0, 64);
  const response = await stub.fetch(
    shot
      ? "https://internal/shot?id=" + encodeURIComponent(shot.slice(0, 200))
      : exportCsv ? "https://internal/export?campaign=" + encodeURIComponent(campaign)
      : "https://internal/workspace",
    // The address for report links comes from the request itself, never from the page's data.
    data ? { method: "POST", body: JSON.stringify({ ...data, origin: new URL(request.url).origin }) } : {},
  );
  const out = new Response(response.body, response);
  out.headers.set(
    "Set-Cookie",
    cookieName +
      "=" +
      token +
      "; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict",
  );
  return out;
}

/** Workspace side of the public reports kept in the shared "admission" object. Resolves to true only when it is certainly done. */
export function reportClient(namespace) {
  const send = (path, body) => namespace.getByName("admission").fetch("https://internal" + path, { method: "POST", body });
  return async (path, payload) => {
    if (path !== "/report-del") return (await send(path, JSON.stringify(payload))).ok;
    const { tokens, owner } = payload;
    const first = await send(path, JSON.stringify({ ...payload, token: tokens[0] }));
    if (!first.ok) return false;
    if ((await first.json()).revoked === true) return true;
    // Mid-deploy the shared object may still run the previous release: it takes one "token" at a time
    // and says "ok" even when nothing was deleted, so make sure every link is really closed.
    for (const token of tokens.slice(1)) await send(path, JSON.stringify({ token, owner }));
    for (const token of tokens) if ((await send("/report-get", token)).status !== 404) return false;
    return true;
  };
}

export class Workspace {
  constructor(storage, services) {
    this.store = storage;
    this.sql = storage.sql;
    this.services = services;
    this.reportBusy = new Set();
    this.draftBusy = new Set();
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, body TEXT NOT NULL, due INTEGER)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, campaign TEXT NOT NULL, body TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS transient (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS shots (id TEXT PRIMARY KEY, campaign TEXT NOT NULL, data TEXT NOT NULL)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    // Public client reports (kept in the shared "admission" object, looked up by their unguessable token).
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS reports (token TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL)",
    );
    this.budget = new Budget(storage);
    this.ledger = new Ledger(storage.sql);
  }
  transient(key) {
    return this.sql
      .exec(
        "SELECT value FROM transient WHERE key=? AND expires>?",
        key,
        Date.now(),
      )
      .toArray()[0]?.value;
  }
  setTransient(key, value, expires) {
    this.sql.exec(
      "INSERT OR REPLACE INTO transient VALUES(?,?,?)",
      key,
      value,
      expires,
    );
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/shot") {
      const id = new URL(request.url).searchParams.get("id") || "";
      const row = this.sql.exec("SELECT data FROM shots WHERE id=?", id).toArray()[0];
      const match = row && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.data);
      if (!match) return failure("Знімка немає.", 404);
      const bytes = Uint8Array.from(atob(match[2]), (ch) => ch.charCodeAt(0));
      return new Response(bytes, {
        headers: { "Content-Type": match[1], "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (path === "/export") {
      const only = new URL(request.url).searchParams.get("campaign") || "";
      const { campaigns, leads } = await (await this.snapshot()).json();
      const rows = leads.filter((l) => !only || l.campaignId === only);
      return new Response(leadsCsv(rows, campaigns), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="leads-${new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" })}.csv"`,
          "Cache-Control": "private, no-store",
        },
      });
    }
    if (path !== "/workspace") {
      const body = await request.text(),
        now = Date.now();
      this.sql.exec("DELETE FROM transient WHERE expires<=?", now);
      if (path === "/issue") {
        const { hash, token } = JSON.parse(body);
        this.setTransient("transfer:" + hash, token, now + 10 * MINUTE);
        return json({ ok: true });
      }
      if (path === "/redeem") {
        const key = "transfer:" + body,
          token = this.transient(key);
        this.sql.exec("DELETE FROM transient WHERE key=?", key);
        return token ? new Response(token) : failure("Недійсний код", 404);
      }
      if (path === "/report-put") {
        const { token, owner, body: report, at } = JSON.parse(body);
        // Objects still running the previous release during a deploy send no date.
        const created = at === undefined ? now : Date.parse(at);
        if (!reportToken(token) || !reportOwner(owner) || typeof report !== "string" ||
            !report || report.length > REPORT_MAX_LENGTH ||
            !Number.isFinite(created) || created <= now - REPORT_DAYS * DAY)
          return failure("Некоректний або прострочений звіт.");
        this.sql.exec("DELETE FROM reports WHERE created<?", now - REPORT_DAYS * DAY);
        this.sql.exec("INSERT INTO reports VALUES(?,?,?,?) ON CONFLICT(token) DO NOTHING", token, owner, report, created);
        const stored = this.sql.exec("SELECT owner, body FROM reports WHERE token=?", token).toArray()[0];
        return stored?.owner === owner && stored.body === report
          ? json({ ok: true }) : failure("Звіт уже відкликано або він недоступний.", 409);
      }
      if (path === "/report-get") {
        const row = this.sql.exec("SELECT body FROM reports WHERE token=? AND created>=? AND body<>''", body, now - REPORT_DAYS * DAY).toArray()[0];
        return row ? new Response(row.body, { headers: { "Content-Type": "application/json" } }) : failure("Звіт не знайдено.", 404);
      }
      if (path === "/report-del") {
        // The previous release revokes one "token" at a time.
        const { token, tokens = [token], owner } = JSON.parse(body);
        if (!reportOwner(owner) || !Array.isArray(tokens) || !tokens.length || !tokens.every(reportToken))
          return failure("Некоректний запит відкликання.");
        const list = JSON.stringify(tokens);
        const foreign = this.sql.exec(
          "SELECT 1 FROM reports JOIN json_each(?) AS requested ON reports.token=requested.value WHERE reports.owner<>? LIMIT 1",
          list, owner,
        ).toArray()[0];
        if (foreign) return failure("Доступ до звіту обмежено.", 403);
        // Keep empty rows until expiry so a late retry cannot re-publish a revoked token.
        this.sql.exec(
          "INSERT INTO reports (token, owner, body, created) SELECT value, ?, '', ? FROM json_each(?) WHERE true " +
          "ON CONFLICT(token) DO UPDATE SET body='', created=excluded.created WHERE reports.body<>''",
          owner, now, list,
        );
        return json({ ok: true, revoked: true });
      }
      if (path === "/reserve") {
        const { resource, op } = JSON.parse(body);
        const grant = this.budget.reserve(resource, op, now);
        if (!grant) return failure("Некоректне резервування.");
        return json(grant, grant.ok ? 200 : 429);
      }
      if (path === "/settle") {
        const { op, outcome } = JSON.parse(body);
        return this.budget.settle(op, outcome) ? json({ ok: true }) : failure("Некоректне підтвердження.");
      }
      // The key and value format of "/budget" is shared with earlier releases: do not change it.
      const daily = path === "/budget";
      if (!daily && path !== "/admit") return failure("Невідомий шлях", 404);
      const window = daily ? DAY : 60 * MINUTE;
      const resetAt = (Math.floor(now / window) + 1) * window;
      const key = path + Math.floor(now / window) + body;
      const count = Number(this.transient(key) || 0);
      if (count >= (daily ? SEARCHES_PER_DAY : 25))
        return json({ error: "Ліміт запитів", resetAt }, 429);
      this.setTransient(key, String(count + 1), resetAt);
      return json({ ok: true, resetAt });
    }
    if (request.method === "GET") return this.snapshot();
    const data = await request.json();
    if (data?.action === "draft") {
      if (this.draftBusy.has(data.id))
        return failure("Пропозиція вже готується. Повторіть пізніше.", 409);
      this.draftBusy.add(data.id);
      try {
        return await this.draft(data.id, data.revision, data.origin);
      } finally {
        this.draftBusy.delete(data.id);
      }
    }
    if (data?.action === "report" || data?.action === "report-delete") {
      const lead = this.leadRow(data.id);
      if (!lead) return failure("Компанію не знайдено.", 404);
      const expected = data.previousToken;
      if (expected !== undefined && expected !== null && !reportToken(expected))
        return failure("Некоректне посилання звіту.");
      return this.withReportMutation(lead.campaignId, () => {
        const publishing = data.action === "report";
        const active = lead.report?.token ?? null;
        if (expected !== undefined && expected !== active) {
          if (publishing && expected !== lead.reportPrevious) return this.snapshot();
          if (!publishing)
            return reportTokens(lead).length ?
              failure("Посилання вже змінилося. Оновіть картку перед відкликанням.", 409) :
              this.snapshot();
        }
        return publishing ? this.report(lead) : this.unreport(lead);
      });
    }
    if (data?.action === "delete") {
      if (typeof data.id !== "string") return failure("Некоректний пошук.");
      return this.withReportMutation(data.id, () => this.deleteCampaign(data.id));
    }
    const result = this.change(data);
    if (result) return result;
    await this.schedule();
    return this.snapshot();
  }
  allCampaigns() {
    return this.sql
      .exec("SELECT body FROM campaigns ORDER BY rowid DESC")
      .toArray()
      .map((r) => JSON.parse(r.body));
  }
  get(id) {
    if (typeof id !== "string") return null;
    const row = this.sql
      .exec("SELECT body FROM campaigns WHERE id=?", id)
      .toArray()[0];
    return row ? JSON.parse(row.body) : null;
  }
  save(c, due) {
    c.nextAt = due == null ? null : iso(due);
    c.updatedAt = iso();
    this.sql.exec(
      "INSERT INTO campaigns VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,due=excluded.due",
      c.id,
      JSON.stringify(c),
      due ?? null,
    );
  }
  setting(key) {
    return this.sql.exec("SELECT value FROM settings WHERE key=?", key).toArray()[0]?.value;
  }
  sender() {
    try {
      return JSON.parse(this.setting("sender") || "null");
    } catch {
      return null;
    }
  }
  owner() {
    let id = this.setting("owner");
    if (!id) {
      id = randomKey();
      this.sql.exec("INSERT INTO settings VALUES('owner',?)", id);
    }
    return id;
  }
  async withReportMutation(campaignId, operation) {
    if (this.reportBusy.has(campaignId))
      return failure("Операція зі звітами цього пошуку вже триває. Повторіть пізніше.", 409);
    this.reportBusy.add(campaignId);
    try {
      return await operation();
    } finally {
      this.reportBusy.delete(campaignId);
    }
  }
  async reportStore(path, payload) {
    try {
      return await this.services.reportStore?.(path, { ...payload, owner: this.owner() }) === true;
    } catch {
      return false;
    }
  }
  saveLead(lead) {
    this.sql.exec("UPDATE leads SET body=? WHERE id=?", JSON.stringify(lead), lead.id);
  }
  reportBody(lead) {
    const campaign = this.get(lead.campaignId);
    const probe = (lead.evidence || []).find((e) => /Lighthouse/.test(e.label))?.label || "";
    const shot = this.sql.exec("SELECT data FROM shots WHERE id=?", lead.id).toArray()[0]?.data;
    return {
      v: 1,
      name: displayName(lead),
      city: campaign?.city || "",
      website: filled(lead.website) ? lead.website : "",
      kind: lead.kind || "",
      summary: lead.summary || "",
      gaps: (lead.gaps || []).slice(0, 12),
      speed: /· (\d{1,3})\/100/.test(probe) ? Number(probe.match(/· (\d{1,3})\/100/)[1]) : null,
      lcp: probe.match(/основний вміст за ([^·]+?)\s*(?:·|$)/)?.[1] || "",
      checkedAt: lead.checkedAt,
      shot: shot && shot.length < 450_000 ? shot : null,
      // Prices are for the letters only.
      sender: this.sender() && (({ priceWebsite, priceBooking, ...contacts }) => contacts)(this.sender()),
    };
  }
  async report(lead) {
    if (!this.services.reportStore) return failure("Звіти тимчасово недоступні.", 503);
    if (lead.reportRevoking)
      return failure("Спершу завершіть відкликання звіту.", 409);

    if (!lead.reportPrevious) {
      let job = lead.reportJob;
      if (!job) {
        const day = Math.floor(Date.now() / DAY);
        const key = "reports:" + day;
        const used = Number(this.transient(key) || 0);
        if (used >= LIMITS.reportsPerDay)
          return failure("На сьогодні вже створено " + LIMITS.reportsPerDay + " звітів. Завтра знову.", 429);
        const body = JSON.stringify(this.reportBody(lead));
        if (body.length > REPORT_MAX_LENGTH)
          return failure("Звіт перевищує дозволений розмір.", 413);
        job = { token: randomKey().slice(0, 32), at: iso(), body };
        this.setTransient(key, String(used + 1), (day + 1) * DAY);
        lead.reportJob = job;
        this.saveLead(lead);
      }
      // A retry reuses the same token and frozen payload even after a Worker restart.
      if (!(await this.reportStore("/report-put", job)))
        return failure("Не вдалося підтвердити новий звіт. Попереднє посилання збережено. Повторіть дію.", 502);
      lead = this.leadRow(lead.id);
      if (lead.report?.token) lead.reportPrevious = lead.report.token;
      lead.report = { token: job.token, at: job.at };
      delete lead.reportJob;
      this.saveLead(lead);
    }

    if (lead.reportPrevious) {
      if (!(await this.reportStore("/report-del", { tokens: [lead.reportPrevious] })))
        return failure("Новий звіт збережено. Попереднє посилання ще відкликається. Повторіть оновлення.", 502);
      lead = this.leadRow(lead.id);
      delete lead.reportPrevious;
      this.saveLead(lead);
    }
    return this.snapshot();
  }
  async unreport(lead) {
    const tokens = reportTokens(lead);
    if (!tokens.length) return this.snapshot();
    lead.reportRevoking = true;
    this.saveLead(lead);
    if (!(await this.reportStore("/report-del", { tokens })))
      return failure("Сховище не підтвердило відкликання звіту. Повторіть дію.", 502);
    lead = this.leadRow(lead.id);
    delete lead.report;
    delete lead.reportJob;
    delete lead.reportPrevious;
    delete lead.reportRevoking;
    this.saveLead(lead);
    return this.snapshot();
  }
  async deleteCampaign(id) {
    if (!this.get(id)) return this.snapshot();
    const tokens = this.sql.exec("SELECT body FROM leads WHERE campaign=?", id).toArray()
      .flatMap((row) => reportTokens(JSON.parse(row.body)));
    if (tokens.length && !(await this.reportStore("/report-del", { tokens })))
      return failure("Не вдалося підтвердити відкликання звітів. Пошук збережено. Повторіть видалення.", 502);
    this.store.transactionSync(() => {
      this.sql.exec("DELETE FROM transient WHERE key=?", "candidates:" + id);
      this.sql.exec("DELETE FROM leads WHERE campaign=?", id);
      this.sql.exec("DELETE FROM shots WHERE campaign=?", id);
      this.sql.exec("DELETE FROM campaigns WHERE id=?", id);
    });
    await this.schedule();
    return this.snapshot();
  }
  leadRow(id) {
    if (typeof id !== "string") return null;
    const row = this.sql.exec("SELECT body FROM leads WHERE id=?", id).toArray()[0];
    return row ? refreshSaved(JSON.parse(row.body)) : null;
  }
  /**
   * One call to a limited service: reserve a unit, work, settle, write the ledger.
   * `op` must be new whenever the provider may be called again, even after a crash.
   * `accept` says whether the answer is usable: a useless one is booked as failed, with the tokens it cost.
   * `wanted` is asked after the reservation: a search paused meanwhile gives the unit back unused.
   */
  async metered({ resource, op, campaign, wanted, accept }, call) {
    let answer;
    try {
      answer = await this.services.reserve(resource, op);
    } catch (error) {
      // No permission, no call: nothing was spent.
      throw new SourceError(classify(error).message, { kind: "temporary", source: "admission", unspent: true });
    }
    const grant = answer && typeof answer === "object" ? answer : { ok: answer === true };
    if (!grant.ok) {
      this.ledger.denied(campaign, resource);
      const resetAt = grant.resetAt || (Math.floor(Date.now() / DAY) + 1) * DAY;
      throw new SourceError("Денний ліміт: " + resource, {
        kind: "quota", source: "budget", unspent: true, retryAfterMs: Math.max(0, resetAt - Date.now()),
      });
    }
    // A lost confirmation only leaves the unit counted; it must not lose the result.
    const settle = async (outcome) => {
      try {
        await this.services.settle?.(op, outcome);
      } catch (error) {
        console.error("[usage] settle failed:", resource, classify(error).message);
      }
    };
    if (wanted && !wanted()) {
      await settle("released");
      throw new SourceError("Скасовано", { kind: "permanent", source: "cancelled", unspent: true });
    }
    const started = Date.now();
    const finished = this.ledger.begin(campaign, resource);
    try {
      const result = await call();
      finished(!accept || accept(result) ? "ok" : "failed", { ms: Date.now() - started, tokens: result?.usage });
      await settle("used");
      return result;
    } catch (error) {
      const problem = classify(error, resource);
      finished(problem.unspent ? "refused" : "failed", { ms: Date.now() - started });
      console.warn("[usage]", resource, problem.kind, problem.source || "", problem.status || "");
      await settle(problem.unspent ? "released" : "used");
      throw problem;
    }
  }
  async draft(id, seen, origin) {
    const lead = this.leadRow(id);
    if (!lead) return failure("Компанію не знайдено.", 404);
    // The page names the letter it shows: a stale tab must not replace a text it has never seen.
    if (lead.draft && (lead.draft.revision ?? lead.draft.at) !== seen)
      return failure("Лист уже змінено в іншій вкладці, тому його не перезаписано. Оновіть сторінку й перегляньте його.", 409);
    const sender = this.sender();
    const reachAt = sender && (sender.phone || sender.telegram || sender.email);
    if (!sender?.name || !reachAt)
      return failure("Спершу заповніть «Мої контакти для звітів»: ім'я і телефон, Telegram або пошту. Ними буде підписано лист.", 409);
    const day = Math.floor(Date.now() / DAY),
      key = "drafts:" + day,
      used = () => Number(this.transient(key) || 0);
    if (used() >= LIMITS.draftsPerDay)
      return failure("На сьогодні вже написано " + LIMITS.draftsPerDay + " листів. Завтра знову.", 429);
    const facts = offerFacts(lead, this.get(lead.campaignId));
    let written = null;
    if (this.services.writeOffer) {
      // Taken before the wait, so parallel requests for different leads cannot pass the limit together.
      this.setTransient(key, String(used() + 1), (day + 1) * DAY);
      try {
        written = await this.metered(
          {
            resource: "ai", op: "ai:" + crypto.randomUUID(), campaign: lead.campaignId,
            accept: (answer) => typeof answer?.text === "string" && Boolean(answer.text.trim()),
          },
          () => this.services.writeOffer(facts),
        );
      } catch (error) {
        // Claude never started: the template does not use up the day's letters.
        if (classify(error).unspent) this.setTransient(key, String(Math.max(0, used() - 1)), (day + 1) * DAY);
      }
    }
    const text = typeof written?.text === "string" ? written.text.trim().slice(0, 3000) : "";
    // Sign with the sender's own contacts when they are filled in.
    const campaign = this.get(lead.campaignId);
    const price = lead.service === "booking" ? sender.priceBooking : sender.priceWebsite;
    const signature = (price ? PRICE_LINES[languageOf(campaign?.country).code] + price + "\n\n" : "") + sender.name + ", " + reachAt;
    const draft = text
      ? { subject: clean(written.subject, 120), text, source: "claude", at: iso(), ...(clean(written.translation, 3000) && { translation: clean(written.translation, 3000) }) }
      : { ...templateOffer(facts), source: "template", at: iso() };
    draft.text = draft.text.includes("[Ваше ім'я], [телефон]")
      ? draft.text.replace("[Ваше ім'я], [телефон]", () => signature) : draft.text.trimEnd() + "\n\n" + signature;
    if (lead.report?.token && origin && !draft.text.includes(lead.report.token)) {
      const link = "\n\n" + (languageOf(campaign?.country).code === "uk" ? "Коротко, що саме я помітив: " : "") + origin + "/r/" + lead.report.token;
      draft.text = draft.text.slice(0, 3000 - link.length).trimEnd() + link;
    }
    // The lead may have been re-checked while Claude was writing: attach the draft to the current row.
    const current = this.leadRow(id);
    if (!current) return failure("Компанію не знайдено.", 404);
    if ((current.draft?.revision ?? current.draft?.at) !== (lead.draft?.revision ?? lead.draft?.at))
      return failure("Чернетку вже змінено. Збережені правки залишилися в картці.", 409);
    current.draft = { ...draft, revision: crypto.randomUUID() };
    this.saveLead(current);
    return this.snapshot();
  }
  snapshot() {
    const campaigns = this.allCampaigns().map(
      ({ queue, geo, attempt, version, lastStarted, limited, later, starts, more, recheck, dueAfter, ...c }) => c,
    );
    const leads = this.sql
      .exec("SELECT body FROM leads")
      .toArray()
      .map((r) => refreshSaved(JSON.parse(r.body)))
      // Saved by older rules: no company name, nobody to call, nothing written about it by the user.
      .filter((l) => !(l.status === "new" && !l.notes && !l.draft && !l.report && !l.contact && isJunkName(l.name) && isEmptyEntry(l)));
    const rank = { high: 0, review: 1, low: 2 };
    leads.sort(
      (a, b) =>
        rank[a.priority] - rank[b.priority] ||
        legacyScore(b) - legacyScore(a) ||
        b.checkedAt.localeCompare(a.checkedAt),
    );
    return json({
      campaigns,
      leads: leads.map(({ reportJob, reportPrevious, reportRevoking, triedAt, ...lead }) => ({
        ...lead,
        ...(reportRevoking ? { reportPending: "revoke" } :
          reportPrevious ? { reportPending: "replace" } :
          reportJob ? { reportPending: "publish" } : {}),
      })),
      today: todayList(leads, campaigns, this.sender()),
      limits: LIMITS,
      usage: {
        ...this.ledger.report(this.services.rates),
        today: {
          drafts: Number(this.transient("drafts:" + Math.floor(Date.now() / DAY)) || 0),
          reports: Number(this.transient("reports:" + Math.floor(Date.now() / DAY)) || 0),
        },
      },
      sender: this.sender(),
    });
  }
  /** `recheck`: ids of the saved companies to check again instead of looking for new ones. */
  queue(c, more = false, recheck = null) {
    c.more = more;
    c.recheck = recheck;
    // A re-check does not move the search's own schedule.
    c.dueAfter = recheck ? (c.phase === "done" && c.nextAt) || null : null;
    c.version = crypto.randomUUID();
    c.phase = "queued";
    c.queue = [];
    c.attempt = 0;
    c.total = 0;
    c.checked = 0;
    c.limited = 0;
    c.later = 0;
    c.starts = 0;
    c.message = recheck ? "Очікує повторної перевірки." : "Очікує фонового пошуку.";
    if (!recheck) c.lastStarted = Date.now();
    this.save(c, Date.now() + 500);
  }
  change(data) {
    if (data.action === "create") {
      if (this.allCampaigns().length >= LIMITS.campaigns)
        return failure("Можна зберегти до 5 пошуків.", 409);
      const city = clean(data.city, 100),
        query = clean(data.query, 100),
        country = clean(data.country, 3).toLowerCase();
      const radius = Number(data.radius);
      if (
        !city ||
        !query ||
        !/^[a-z]{2}$/.test(country) ||
        !Number.isInteger(radius) ||
        radius < 1 ||
        radius > 50 ||
        !["website", "booking"].includes(data.service) ||
        !["manual", "daily", "weekly"].includes(data.cadence)
      )
        return failure(
          "Перевірте місто, країну, нішу, послугу та радіус (1–50 км).",
        );
      const params = {
        city,
        query,
        country,
        radius,
        service: data.service,
        cadence: data.cadence,
      };
      const same = this.allCampaigns().find((c) =>
        Object.entries(params).every(
          ([k, v]) => String(c[k]).toLowerCase() === String(v).toLowerCase(),
        ),
      );
      if (same) return failure("Такий пошук уже збережено.", 409);
      this.queue({ id: crypto.randomUUID(), ...params, paused: false });
      return;
    }
    if (data.action === "settings") {
      const raw = data.sender && typeof data.sender === "object" ? data.sender : {};
      const stored = this.sender() || {};
      // The page sends every field (the previous release replaces them all) and names the ones the user changed.
      if (Array.isArray(data.changed)) for (const field of Object.keys(raw)) if (!data.changed.includes(field)) delete raw[field];
      for (const field of ["name", "phone", "email", "telegram", "site", "priceWebsite", "priceBooking"]) {
        if (!Object.hasOwn(raw, field)) raw[field] = stored[field] || "";
      }
      const sender = {
        name: clean(raw.name, 80),
        phone: clean(raw.phone, 40),
        email: /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(clean(raw.email, 120)) ? clean(raw.email, 120) : "",
        telegram: /^@?[A-Za-z0-9_]{4,40}$/.test(clean(raw.telegram, 41)) ? clean(raw.telegram, 41) : "",
        site: /^https?:\/\/[^\s<>"]+$/.test(clean(raw.site, 200)) ? clean(raw.site, 200) : "",
        priceWebsite: clean(raw.priceWebsite, 60),
        priceBooking: clean(raw.priceBooking, 60),
      };
      this.sql.exec("INSERT OR REPLACE INTO settings VALUES('sender',?)", JSON.stringify(sender));
      return;
    }
    if (data.action === "note" || data.action === "draft-save") {
      const lead = this.leadRow(data.id);
      if (!lead) return failure("Компанію не знайдено.", 404);
      if (data.action === "note") {
        if (typeof data.notes !== "string" || data.notes.length > 1600)
          return failure("Некоректна нотатка.");
        if ((lead.notes || "") !== data.previous)
          return failure("Нотатку вже змінено. Оновіть картку перед збереженням.", 409);
        lead.notes = clean(data.notes, 1600);
      } else {
        if (typeof data.text !== "string" || !data.text.trim() || data.text.length > 3000)
          return failure("Введіть текст пропозиції до 3000 символів.");
        if (!lead.draft || (lead.draft.revision ?? lead.draft.at) !== data.revision)
          return failure("Чернетку вже змінено. Оновіть картку перед збереженням.", 409);
        lead.draft = { ...lead.draft, text: data.text, revision: crypto.randomUUID(), at: iso() };
      }
      this.saveLead(lead);
      return;
    }
    if (data.action === "status") {
      if (!statuses.includes(data.status) || typeof data.id !== "string")
        return failure("Некоректний статус.");
      const row = this.sql
        .exec("SELECT body FROM leads WHERE id=?", data.id)
        .toArray()[0];
      if (!row) return failure("Компанію не знайдено.", 404);
      const lead = JSON.parse(row.body);
      // When each status was set: sales analytics and "no reply for 3 days" reminders use it.
      if (lead.status !== data.status) {
        lead.statusAt = iso();
        lead.history = [...(lead.history || []), { status: data.status, at: lead.statusAt }].slice(-20);
      }
      lead.status = data.status;
      if (typeof data.notes === "string") lead.notes = clean(data.notes, 1600);
      this.sql.exec(
        "UPDATE leads SET body=? WHERE id=?",
        JSON.stringify(lead),
        lead.id,
      );
      return;
    }
    const c = this.get(data.id);
    if (!c) return failure("Пошук не знайдено.", 404);
    if (data.action === "cadence") {
      if (!["manual", "daily", "weekly"].includes(data.cadence))
        return failure("Некоректний розклад.");
      c.cadence = data.cadence;
      const period = { daily: DAY, weekly: 7 * DAY }[c.cadence];
      // A running check keeps its own timer; an idle search gets the next run from now (or none for manual).
      if (!c.paused && activePhases.includes(c.phase))
        this.save(c, c.nextAt ? Date.parse(c.nextAt) : Date.now() + 500);
      else this.save(c, period && !c.paused ? Date.now() + period : null);
    } else if (data.action === "pause") {
      c.paused = true;
      c.version = crypto.randomUUID();
      c.queue = [];
      c.phase = "done";
      c.message = "Пошук призупинено.";
      this.save(c, null);
    } else if (data.action === "run" || data.action === "resume" || data.action === "more") {
      if (!c.paused && activePhases.includes(c.phase)) return;
      if (Date.now() - c.lastStarted < MINUTE)
        return failure("Наступний запуск доступний за хвилину.", 429);
      if (data.action === "more" && c.paused) return failure("Пошук на паузі. Спершу відновіть його.", 409);
      c.paused = false;
      this.queue(c, data.action === "more");
    } else if (data.action === "recheck") {
      if (c.paused) return failure("Пошук на паузі. Спершу відновіть його.", 409);
      if (activePhases.includes(c.phase)) return failure("Цей пошук ще працює. Дочекайтеся завершення й натисніть ще раз.", 409);
      const saved = this.sql.exec("SELECT body FROM leads WHERE campaign=?", c.id).toArray().map((r) => JSON.parse(r.body));
      const chosen = data.lead === undefined ? saved : saved.filter((l) => l.id === data.lead);
      if (!chosen.length) return failure("Компанію не знайдено.", 404);
      const key = "rechecks:" + Math.floor(Date.now() / DAY), used = Number(this.transient(key) || 0);
      if (used + chosen.length > LIMITS.rechecksPerDay)
        return failure("Денний ліміт повторних перевірок — " + LIMITS.rechecksPerDay + " компаній, сьогодні лишилося " + Math.max(0, LIMITS.rechecksPerDay - used) + ".", 429);
      this.setTransient(key, String(used + chosen.length), (Math.floor(Date.now() / DAY) + 1) * DAY);
      // The longest unchecked first, so an interrupted run still brings news.
      this.queue(c, false, chosen.sort((a, b) => (a.triedAt || a.checkedAt || "").localeCompare(b.triedAt || b.checkedAt || "")).map((l) => l.osmId));
    } else return failure("Невідома дія.");
  }
  async schedule() {
    const due = this.sql
      .exec("SELECT MIN(due) AS due FROM campaigns")
      .one().due;
    if (due != null) await this.store.setAlarm(Math.max(Date.now() + 150, due));
    else await this.store.deleteAlarm();
  }
  finish(c, phase, message, repeat = true) {
    c.phase = phase;
    c.message = message;
    c.queue = [];
    const period = repeat && { daily: DAY, weekly: 7 * DAY }[c.cadence];
    this.save(c, !period ? null : c.recheck && c.dueAfter ? Math.max(Date.now() + MINUTE, Date.parse(c.dueAfter)) : Date.now() + period);
  }
  /** The companies of a re-check as the map listed them; a card the list no longer has is taken from the cabinet. */
  recheckQueue(c, listed) {
    const byId = new Map(listed.map((b) => [b.osmId, b]));
    return c.recheck.flatMap((osmId) => {
      const row = this.sql.exec("SELECT body FROM leads WHERE id=?", c.id + "/" + osmId).toArray()[0];
      if (!row) return [];
      if (byId.has(osmId)) return [byId.get(osmId)];
      const l = withoutBlanks(JSON.parse(row.body));
      const social = l.contact?.kind === "social" ? l.contact.value : "";
      return [{
        osmId, name: l.name, website: l.foundWebsite ? "" : l.website, phone: l.phone, email: l.email, address: l.address,
        branches: l.branches, branchAddresses: l.branchAddresses,
        ...(social && { [/t\.me/.test(social) ? "telegram" : /facebook/.test(social) ? "facebook" : "instagram"]: social }),
      }];
    });
  }
  startRecheck(c, businesses) {
    c.queue = this.recheckQueue(c, groupBranches(shareBrandSites(businesses.map(withoutBlanks))));
    c.checked = 0;
    c.total = c.queue.length;
    c.attempt = 0;
    if (!c.total) return this.finish(c, "done", "Немає що перевіряти.");
    c.phase = "checking";
    c.message = "Перевіряємо збережені компанії ще раз.";
    this.save(c, Date.now() + 300);
  }
  async alarm() {
    const row = this.sql
      .exec(
        "SELECT body FROM campaigns WHERE due<=? ORDER BY due LIMIT 1",
        Date.now() + 150,
      )
      .toArray()[0];
    if (!row) {
      await this.schedule();
      return;
    }
    const c = JSON.parse(row.body);
    if (c.phase === "done" || c.phase === "error") {
      this.queue(c);
    } else if (c.phase === "checking") {
      await this.checkOne(c);
    } else {
      await this.discover(c);
    }
    await this.schedule();
  }
  syncCadence(c) {
    const latest = this.get(c.id);
    if (!latest || latest.version !== c.version) return false;
    // Cadence edits deliberately keep the job version so the current check can finish.
    c.cadence = latest.cadence;
    return true;
  }
  async discover(c) {
    c.phase = "discovering";
    c.message = "Шукаємо заклади на карті.";
    // Saved before the work, so a repeated alarm after a crash is counted as the new request it is.
    c.starts = (c.starts || 0) + 1;
    this.save(c, Date.now() + 3 * MINUTE);
    try {
      const cachedKey = "candidates:" + c.id;
      if (c.recheck) {
        // The list of the last search is enough; the map is not asked again.
        const list = this.transient(cachedKey);
        return this.startRecheck(c, list ? JSON.parse(list).businesses : []);
      }
      let discovery;
      try {
        discovery = await this.metered(
          { resource: "search", op: "search:" + c.version + ":" + c.starts, campaign: c.id, wanted: () => this.syncCadence(c) },
          async () => {
            c.geo ||= await this.services.geocodeCity(c.city, c.country);
            return this.services.discoverBusinessesAt(
              c.geo.lat,
              c.geo.lng,
              c.query,
              LIMITS.discover,
              c.radius,
              c.service === "booking",
            );
          },
        );
        if (!this.syncCadence(c)) return;
        this.setTransient(
          cachedKey,
          JSON.stringify({ ...discovery, savedAt: iso() }),
          Date.now() + 7 * DAY,
        );
      } catch (err) {
        const cached = classify(err).source !== "budget" && this.transient(cachedKey);
        if (!cached) throw err;
        discovery = JSON.parse(cached);
        discovery.note =
          "Джерело тимчасово недоступне. Використано список від " +
          discovery.savedAt.slice(0, 10) +
          ".";
      }
      const businesses = discovery.businesses.map(withoutBlanks);
      c.source = discovery.source;
      c.sourceNote = discovery.note || "";
      c.sourceDate = discovery.asOf || null;
      if (!this.syncCadence(c)) return;
      const seen = new Map(
        this.sql
          .exec("SELECT body FROM leads WHERE campaign=?", c.id)
          .toArray()
          .map((row) => {
            const lead = JSON.parse(row.body);
            return [lead.osmId, lead.triedAt || lead.checkedAt];
          }),
      );
      const everyone = groupBranches(shareBrandSites(businesses));
      const useful = everyone.filter((b) => seen.has(b.osmId) || !isPublicBody(b.name, b.type));
      c.skipped = everyone.length - useful.length;
      // Entries named "Стоматологія" or by a street, with nobody to call: nothing to work with.
      const groups = useful.filter((b) => seen.has(b.osmId) || !isEmptyEntry(b));
      c.nameless = useful.length - groups.length;
      // Cards of branches now folded into a chain card go away unless the user already worked on them.
      for (const g of groups)
        for (const osmId of g.branchIds) {
          const id = c.id + "/" + osmId;
          const row = this.sql.exec("SELECT body FROM leads WHERE id=?", id).toArray()[0];
          if (!row) continue;
          const old = JSON.parse(row.body);
          if (old.status === "new" && !old.notes && !old.statusAt && !old.history?.length &&
              !old.draft && !this.draftBusy.has(id) && !reportTokens(old).length) {
            this.sql.exec("DELETE FROM leads WHERE id=?", id);
            this.sql.exec("DELETE FROM shots WHERE id=?", id);
          }
        }
      const { pool, size, checked } = runPool(groups, seen, c.more);
      c.queue = pickQueue(pool, seen, c.service).slice(0, size);
      // Shown in the search card: how many companies the area has and how many of them already have a card.
      c.found = groups.length;
      c.capped = businesses.length >= LIMITS.discover;
      c.known = checked + c.queue.filter((b) => !seen.has(b.osmId)).length;
      c.checked = 0;
      c.total = c.queue.length;
      c.attempt = 0;
      if (!c.total) {
        this.finish(
          c,
          "done",
          c.more && groups.length
            ? checked >= LIMITS.perSearch ? "Зібрано найбільшу кількість карток для одного пошуку: " + LIMITS.perSearch + "." : "Усі знайдені компанії вже перевірено."
            : "У вибраному радіусі джерело не повернуло збігів.",
        );
        return;
      }
      c.phase = "checking";
      c.message = "Перевіряємо компанії й контактні дані.";
      this.save(c, Date.now() + 300);
    } catch (error) {
      if (!this.syncCadence(c)) return;
      const problem = classify(error);
      if (problem.source === "budget") {
        // Our own limit, not a failure: keeps the attempts and waits for the new day.
        c.phase = "retry";
        c.message = "Денний ліміт перевірок. Пошук продовжиться завтра.";
        this.save(c, Date.now() + problem.retryAfterMs + Math.random() * MINUTE);
        return;
      }
      if (problem.kind === "input") {
        // The same city will not appear by itself, so the schedule stops too.
        this.finish(c, "error", "Місто «" + c.city + "» не знайдено. Перевірте назву й країну та створіть пошук заново.", false);
        return;
      }
      c.attempt++;
      if (problem.kind === "permanent" || c.attempt >= 3)
        this.finish(
          c,
          "error",
          "Дані мапи або координати міста зараз недоступні. Запустіть пошук пізніше. Попередні картки збережено.",
        );
      else {
        c.phase = "retry";
        c.message = problem.kind === "quota"
          ? "Джерело просить зачекати. Сервер повторить пошук."
          : "Джерело тимчасово недоступне. Сервер повторить пошук.";
        this.save(c, Date.now() + retryDelay(c.attempt, problem.retryAfterMs));
      }
    }
  }
  async checkOne(c) {
    const b = c.queue[0];
    if (!b) {
      this.finish(c, "done", "Перевірку завершено.");
      return;
    }
    const id = c.id + "/" + b.osmId;
    // Saved before the work: a site that keeps crashing the check is skipped after 3 starts instead of blocking the queue.
    b.starts = (b.starts || 0) + 1;
    this.save(c, Date.now() + 5 * MINUTE);
    let problem = null, measured = false;
    const measure = async (resource, call) => {
      const helper = resource === "reach" || resource === "websearch";
      if (!helper) measured = true;
      try {
        const result = await this.metered({
          resource, op: [resource, c.version, b.osmId, b.retryAt ? 1 : 0, b.starts].join(":"), campaign: c.id,
          wanted: () => this.syncCadence(c),
        }, call);
        if (resource !== "websearch") problem = null;
        return result;
      } catch (error) {
        const failed = classify(error);
        // Without the web search the card just stays unconfirmed: not a reason to check everything again.
        if (resource === "websearch") console.warn("[check] websearch", failed.kind, failed.message);
        else problem = failed;
        throw failed;
      }
    };
    const started = Date.now();
    const finished = this.ledger.begin(c.id, "site");
    let assessment;
    try {
      if (b.starts > 3) throw new SourceError("Перевірка перервалася кілька разів", { kind: "permanent", source: "site" });
      assessment = await this.services.assessLead(b, c.service, measure, { city: c.city, country: c.country });
      finished(assessment.incomplete === "busy" ? "failed" : "ok", { ms: Date.now() - started });
    } catch (error) {
      problem = classify(error, "site");
      finished("failed", { ms: Date.now() - started });
      console.warn("[check]", problem.kind, problem.message);
      assessment = {
        checkedAt: iso(),
        priority: "review",
        confidence: "unknown",
        summary: "Автоматичну перевірку не завершено.",
        suggestion: "Відкрийте сайт і перевірте вручну.",
        evidence: [],
        contact: null,
      };
    }
    if (!this.syncCadence(c)) return;
    const old = this.sql
      .exec("SELECT body FROM leads WHERE id=?", id)
      .toArray()[0];
    const previous = old ? refreshSaved(JSON.parse(old.body)) : {};
    const { screenshot, incomplete, retryAfterMs, ...result } = assessment;
    if (incomplete === "busy") problem ||= new SourceError("Сайт тимчасово не відповідає", { kind: "temporary", source: "site", retryAfterMs });
    // A check cut short must not replace a complete earlier one of the same site; it is only noted for the rotation.
    const same = (previous.website === b.website || Boolean(previous.foundWebsite && !b.website)) && previous.service === c.service;
    // After a month the old measurement says little, so the partial but current one wins.
    const recent = Date.parse(previous.checkedAt) > Date.now() - 30 * DAY;
    // Only a check that reached the measuring step can be cut short: a dead or changed site is news, not a failure.
    const scored = (lead) => (lead.evidence || []).some((e) => /\(телефон, Lighthouse\) · \d{1,3}\/100/.test(e.label));
    // A verified verdict about the address itself (dead, lost, public) replaces any older measurement.
    const news = result.confidence === "verified" && !["site", "unclear"].includes(result.kind || "unclear");
    const keep = !news && same && recent && (measured || problem || incomplete) && !scored(result) &&
      (scored(previous) || Boolean(previous.shot && (problem || incomplete) && !screenshot));
    const keepShot = !news && same && Boolean(previous.shot) && !screenshot && (keep || measured);
    if (screenshot) this.sql.exec("INSERT OR REPLACE INTO shots VALUES(?,?,?)", id, c.id, screenshot);
    else if (!keepShot) this.sql.exec("DELETE FROM shots WHERE id=?", id);
    const lead = {
      ...(keep && previous),
      id,
      campaignId: c.id,
      service: c.service,
      osmId: b.osmId,
      name: b.name,
      website: (keep ? previous.foundWebsite : result.foundWebsite) || b.website,
      phone: b.phone,
      email: b.email,
      address: b.address,
      branches: b.branches || 1,
      branchAddresses: b.branchAddresses || [],
      ...(keep ? { triedAt: iso() } : result),
      shot: keepShot || Boolean(screenshot),
      status: previous.status || "new",
      notes: previous.notes || "",
      ...(previous.draft && { draft: previous.draft }),
      ...(previous.report && { report: previous.report }),
      ...(previous.reportJob && { reportJob: previous.reportJob }),
      ...(previous.reportPrevious && { reportPrevious: previous.reportPrevious }),
      ...(previous.reportRevoking && { reportRevoking: true }),
      ...(previous.statusAt && { statusAt: previous.statusAt }),
      ...(previous.history && { history: previous.history }),
    };
    this.sql.exec(
      "INSERT OR REPLACE INTO leads VALUES(?,?,?)",
      id,
      c.id,
      JSON.stringify(lead),
    );
    c.queue.shift();
    if (!b.retryAt) c.checked++;
    if (problem?.source === "budget") c.limited = (c.limited || 0) + 1;
    // The card is already shown; a check cut short by a passing failure gets one more try after the others.
    const wait = problem?.retryAfterMs || 0;
    if (problem && (problem.kind === "temporary" || problem.kind === "quota")) {
      if (!b.retryAt && wait <= 15 * MINUTE) {
        c.queue.push({ ...b, starts: 0, retryAt: Date.now() + Math.max(2 * MINUTE, wait) });
        // First the companies not checked yet, then the retries in the order they are due.
        c.queue.sort((x, y) => (x.retryAt || 0) - (y.retryAt || 0));
      } else if (incomplete === "busy") c.later = (c.later || 0) + 1;
    }
    if (c.queue.length) {
      const next = c.queue[0].retryAt || 0;
      if (next) c.message = "Повторюємо перевірки, що не завершилися.";
      this.save(c, Math.max(Date.now() + 1000, next));
    } else this.finish(c, "done", "Перевірено компаній: " + c.checked + "." +
      (c.limited ? " Денний ліміт перевірок у браузері вичерпано: без вимірювання швидкості — " + c.limited + "." : "") +
      (c.later ? " Сайтів, що просили зачекати: " + c.later + ". " +
        (c.cadence === "manual" ? "Запустіть пошук пізніше, щоб перевірити їх." : "Їх перевірить наступний запуск.") : ""));
  }
}
