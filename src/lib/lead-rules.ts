// Rules about a lead that need no network: the score, who is not a client, how an address and dates read.
// Shared by the checker, the workspace and the page, so a saved card follows the same rules as a new one.
import type { LeadAssessment, LeadKind } from "./lead-assessment";

const DAY_MS = 86_400_000;
const known = (value?: string | null) => Boolean(value && value.trim() && value !== "N/A");

// ─── Speed ───────────────────────────────────────────────

/** Most small sites score below 50 on a phone, so slowness alone is a reason to call only when it is extreme. */
export const VERY_SLOW = 25;
const SLOW = /^(Повільний на телефоні|Сайт, ймовірно, повільний)/;
/** Listed and offered, but never a reason on its own to rank a working site higher. */
const EXTRA = /^(Немає аналітики|Немає пікселя)/;

// ─── Score ───────────────────────────────────────────────

/** What the map says about a company: tells apart leads whose only finding is "no own site". */
export type LeadFacts = { branches?: number; phone?: string; email?: string; address?: string; instagram?: string; facebook?: string; telegram?: string; sources?: string[]; openingHours?: string };

/** 0–14: a bigger, better described and easier to reach company is more likely to pay for a site. */
function factsBonus(facts: LeadFacts): number {
  const branches = facts.branches || 1;
  return Math.min(6, (branches - 1) * 2)
    + (isMobileUa(facts.phone) ? 2 : 0)
    + (known(facts.email) ? 1 : 0)
    + ([facts.instagram, facts.facebook, facts.telegram].filter(known).length > 1 ? 1 : 0)
    + ((facts.sources || []).length > 1 ? 2 : 0)
    + (known(facts.address) ? 1 : 0)
    + (known(facts.openingHours) ? 1 : 0);
}

/** 0–100: how worth a call the lead is. Clear reason to sell + certainty + a way to reach them. */
export function leadScore(a: LeadAssessment, facts: LeadFacts = {}, now = Date.now()): number {
  const strong = (a.gaps || []).filter(g => g.strong).length;
  const minor = (a.gaps || []).length - strong;
  const base: Record<LeadKind, number> = {
    "no-site": 56, social: 62, placeholder: 80, closed: 82, dead: 78, foreign: 46, unclear: 20,
    site: a.priority === "low" && !strong ? 12 + Math.min(4, minor) * 3 : 30 + Math.min(4, strong) * 12 + Math.min(4, minor) * 3,
  };
  const kind = a.kind || "unclear";
  let score = base[kind];
  if (a.expiry) {
    const left = (Date.parse(a.expiry.date) - now) / DAY_MS;
    if (left <= 30) score = Math.max(score, a.expiry.what === "domain" ? 90 : 84);
  }
  if ((a.gaps || []).some(g => /^Повільний на телефоні/.test(g.label) && g.strong)) score += 4;
  score += !a.contact ? -30 : a.contact.kind === "phone" ? 10 : a.contact.kind === "email" ? 6 : 3;
  if (a.confidence === "verified") score += 3;
  if (kind === "no-site" || kind === "social") score += factsBonus(facts);
  else if ((facts.branches || 1) > 1) score += 4;
  if (/^Назви компанії на сторінці немає/.test(a.summary)) score = Math.min(score, 45);
  return Math.max(1, Math.min(99, Math.round(score)));
}

// ─── Not a client ────────────────────────────────────────

const PUBLIC_TYPES = new Set(["government", "ngo", "townhall", "courthouse", "police", "diplomatic", "political_party"]);
// Letters around the word: \b does not know Cyrillic.
const W = "(?<![\\p{L}\\p{N}])", E = "(?![\\p{L}\\p{N}])";
const PUBLIC_NAMES = [
  // Legal forms, written in capitals: КНП, КП, КЗ, ГО.
  new RegExp(W + "(КНП|КП|КЗ|ГО)" + E, "u"),
  new RegExp(W + "(комунальн\\p{L}*|коммунальн\\p{L}*)\\s+(некомерц|некоммерч|підприєм|предприят|заклад|учрежд|установ)", "iu"),
  new RegExp(W + "(комісія|комиссия|департамент|міністерство|министерство|прокуратура|держадміністрація|військкомат)" + E, "iu"),
  new RegExp(W + "(міська|сільська|селищна|обласна|районна|верховна|городская)\\s+рада" + E + "|" + W + "рад[аи]\\s+(адвокат|суддів|нотаріус|депутат)", "iu"),
  new RegExp(W + "(головн|державн|територіальн|обласн|міськ|районн)\\p{L}*\\s+(\\p{L}+\\s+)?(управління|інспекція)" + E + "|" + W + "державн\\p{L}*\\s+(\\p{L}+\\s+)?служба" + E, "iu"),
  new RegExp(W + "управління\\s+(юстиції|поліції|освіти|охорони|соціальн|праці|державн|культури|пенсійн)", "iu"),
  new RegExp(W + "захисту\\s+прав" + E + "|безоплатн\\p{L}*\\s+(вторинн\\p{L}*\\s+|первинн\\p{L}*\\s+)?(правов|правнич)", "iu"),
  new RegExp(W + "(громадськ\\p{L}*\\s+(організац|спілк|об.єднан)|благодійн\\p{L}*\\s+(фонд|організац))", "iu"),
  new RegExp(W + "(міськ|обласн|районн|державн|городск|областн)\\p{L}*\\s+(\\p{L}+\\s+){0,3}(поліклінік|лікарн|поликлиник|больниц|суд" + E + ")", "iu"),
];

/** State, municipal and non-profit bodies: they buy through tenders, so a cold offer of a site is wasted. */
export function isPublicBody(name: string, type = ""): boolean {
  return PUBLIC_TYPES.has(type) || PUBLIC_NAMES.some(re => re.test(name || ""));
}

// ─── Contacts ────────────────────────────────────────────

const MOBILE_CODES = new Set("39 50 63 66 67 68 73 75 77 91 92 93 94 95 96 97 98 99".split(" "));
/** +380XXXXXXXXX for a Ukrainian mobile number, "" for a landline, a foreign or an unreadable one. */
export function mobileUa(phone?: string | null): string {
  if (!known(phone)) return "";
  const digits = phone!.split(/[;,/]/)[0].replace(/\D/g, "");
  const local = digits.length === 12 && digits.startsWith("380") ? digits.slice(3)
    : digits.length === 11 && digits.startsWith("80") ? digits.slice(2)
    : digits.length === 10 && digits.startsWith("0") && !phone!.trim().startsWith("+") ? digits.slice(1) : "";
  return local && MOBILE_CODES.has(local.slice(0, 2)) ? "+380" + local : "";
}
const isMobileUa = (phone?: string | null) => mobileUa(phone) !== "";

// ─── Address ─────────────────────────────────────────────

const LATIN: Record<string, string> = { а: "a", б: "b", в: "v", г: "h", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ь: "", ю: "iu", я: "ia", ё: "e", ы: "y", э: "e", ъ: "", "'": "", "’": "", "ʼ": "" };
const placeKey = (part: string) => [...part.toLowerCase().replace(/^(м|г|місто|город)\.?\s+/u, "")].map(ch => LATIN[ch] ?? ch).join("").replace(/[^a-z0-9]/g, "");

/** "вул. Зелена, 5, Львів, Україна, 79007, Львів" → "вул. Зелена, 5, Львів, 79007": each part once, no country. */
export function cleanAddress(address: string): string {
  if (!known(address)) return address;
  const seen = new Set<string>();
  const parts = address.split(",").map(part => part.trim()).filter(Boolean).filter(part => {
    if (/^(україна|украина|ukraine|ua)$/i.test(part)) return false;
    // House numbers may repeat a block or flat number: only words and postcodes are compared.
    const key = /\p{L}{3}/u.test(part) || /^\d{5}$/.test(part) ? placeKey(part) : "";
    if (key && seen.has(key)) return false;
    if (key) seen.add(key);
    return true;
  });
  return parts.join(", ") || address;
}

// ─── Saved cards ─────────────────────────────────────────

/** "(через 21 день)" was true only on the day of the check; the page counts the days itself. */
export const withoutDayCount = (text: string) => text.replace(/\s*\(через \d+ (?:день|дні|днів)\)/g, "");

type SavedLead = LeadAssessment & LeadFacts & { name: string; status?: string };

/** Bring a card saved under earlier rules up to the current ones, without a new check. */
export function refreshSaved<T extends SavedLead>(saved: T): T {
  const lead = { ...saved };
  if (lead.address) lead.address = cleanAddress(lead.address);
  if (lead.gaps) lead.gaps = lead.gaps.map(g => ({ ...g, label: withoutDayCount(g.label) }));
  if (lead.evidence) lead.evidence = lead.evidence.map(e => ({ ...e, label: withoutDayCount(e.label) }));
  const strong = (lead.gaps || []).filter(g => g.strong);
  const speed = Number(strong[0]?.label.match(/швидкість (\d{1,3})\/100/)?.[1] ?? 0);
  // Rated on slowness alone. The summary proves that no other serious reason was found.
  const onlySlow = strong.length === 1 && SLOW.test(strong[0].label) && !(speed > 0 && speed < VERY_SLOW)
    && /^На сайті немає: швидкості[^)]*\)\.$/.test(lead.summary || "");
  if (onlySlow) {
    lead.gaps = lead.gaps!.map(g => ({ ...g, strong: false }));
    lead.summary = workingSummary(lead.gaps.length);
    lead.priority = lead.gaps.filter(g => !EXTRA.test(g.label)).length >= 3 ? "review" : "low";
    if (typeof lead.score === "number") lead.score = leadScore({ ...lead, kind: "site" }, lead);
  }
  if (isPublicBody(lead.name) && (lead.status || "new") === "new") {
    lead.priority = "low";
    lead.suggestion = PUBLIC_HINT;
    if (typeof lead.score === "number") lead.score = Math.min(lead.score, 5);
  }
  return lead;
}

export const PUBLIC_HINT = "Схоже на державну або громадську установу: такі замовляють через закупівлі, холодна пропозиція не спрацює.";
export const workingSummary = (count: number) =>
  "Сайт працює, але є що покращити (" + plural(count, "пункт", "пункти", "пунктів") + ").";

export function plural(n: number, one: string, few: string, many: string): string {
  const t = n % 10, teen = n % 100 >= 11 && n % 100 <= 14;
  return n + " " + (teen || t === 0 || t >= 5 ? many : t === 1 ? one : few);
}
