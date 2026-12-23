// Rules about a lead that need no network: the score, who is not a client, how an address and dates read.
// Shared by the checker, the workspace and the page, so a saved card follows the same rules as a new one.
import type { LeadAssessment } from "./lead-assessment";
import { genericOnly } from "./merge-sources";

const DAY_MS = 86_400_000;
const known = (value?: string | null) => Boolean(value && value.trim() && value !== "N/A");

// ─── Gaps ────────────────────────────────────────────────

const SLOW = /^(Повільний на телефоні|Сайт, ймовірно, повільний)/;
/** Listed and offered, but never a reason on its own to rank a working site higher. */
const EXTRA = /^(Немає аналітики|Немає пікселя)/;
/** A bonus for the pitch: many good sites live without it. */
const BONUS = /^(Немає онлайн-запису|Немає онлайн-бронювання)/;

// ─── Score ───────────────────────────────────────────────

/** Most domains are renewed in their last days: until the final week the date is a friendly reminder, not a hot lead. */
export const DOMAIN_URGENT_DAYS = 7;
const DOMAIN_GAP = /^Домен (закінчується|прострочено)/;
const daysTo = (iso: string, now: number) => (Date.parse(iso) - now) / DAY_MS;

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

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** 0–100: how worth a call the lead is. The table of cases agreed on 19.12; see leadPriority for what is "high". */
export function leadScore(a: LeadAssessment, facts: LeadFacts & { name?: string } = {}, now = Date.now()): number {
  const verified = a.confidence === "verified";
  const gaps = a.gaps || [];
  const bonus = factsBonus(facts);
  let score: number;
  switch (a.kind || "unclear") {
    case "public": return 0;
    case "dead": score = a.reason === "domain_gone" ? 92 : 90; break;
    case "closed": score = 90; break;
    case "placeholder": score = 88; break;
    case "lost-domain": score = 85; break;
    case "foreign": score = 56; break;
    // "No site" is only what the map says until a web search confirms it.
    case "no-site": case "social": {
      const social = a.kind === "social" ? 3 : 0;
      score = verified ? clamp(72 + social + Math.ceil(bonus / 3), 75, 80) : clamp(48 + social + bonus, 1, 65);
      if (isJunkName(facts.name || "")) score = Math.min(score, 50);
      break;
    }
    case "site": {
      const strong = gaps.filter(g => g.strong);
      const minor = gaps.length - strong.length;
      score = (gaps.length ? 22 : 12) + (a.contact ? 10 : 0) + (verified ? 3 : 0) + Math.min(4, minor) * 3
        + strong.reduce((sum, g) => sum + (OLD_CMS.test(g.label) ? 15 : 14), 0);
      // Nothing but speed (and the usual extras): almost every small site looks like this.
      if (!strong.length && gaps.every(g => SLOW.test(g.label) || EXTRA.test(g.label))) score = Math.min(score, 35);
      if (a.broken) score = Math.max(score, 72);
      if ((facts.branches || 1) > 1) score += 4;
      break;
    }
    default: score = 30;
  }
  if (a.expiry && verified) {
    const left = daysTo(a.expiry.date, now);
    if (left <= 30) score = Math.max(score, a.expiry.what === "ssl" ? 84 : left < 0 ? 95 : left <= DOMAIN_URGENT_DAYS ? 80 : 55);
  }
  if (!a.contact) score -= 30;
  if (/^Назви компанії на сторінці немає/.test(a.summary || "")) score = Math.min(score, 45);
  return clamp(Math.round(score), 1, 99);
}

/** "High" means a verified reason, a contact and 70+ points. Anything else is at most worth a look. */
export function leadPriority(a: LeadAssessment, score: number): LeadAssessment["priority"] {
  if (a.kind === "public") return "low";
  if (score >= 70 && a.confidence === "verified" && a.contact) return "high";
  return a.priority === "high" ? "review" : a.priority;
}

// ─── Not a client ────────────────────────────────────────

const PUBLIC_TYPES = new Set(["government", "ngo", "townhall", "courthouse", "police", "diplomatic", "political_party"]);
// Letters around the word: \b does not know Cyrillic.
const W = "(?<![\\p{L}\\p{N}])", E = "(?![\\p{L}\\p{N}])";
const PUBLIC_NAMES = [
  // Legal forms, written in capitals.
  new RegExp(W + "(КНП|КП|КЗ|ГО|БФ(?!\\s+[Шш]ин))(?!-\\p{L})" + E, "u"),
  new RegExp(W + "(комунальн\\p{L}*|коммунальн\\p{L}*)\\s+(некомерц|некоммерч|підприєм|предприят|заклад|учрежд|установ)", "iu"),
  new RegExp(W + "(комісія|комиссия|департамент|міністерство|министерство|прокуратура|держадміністрація|військкомат)" + E, "iu"),
  new RegExp(W + "(міська|сільська|селищна|обласна|районна|верховна|городская)\\s+рада" + E + "|" + W + "рад[аи]\\s+(адвокат|суддів|нотаріус|депутат)", "iu"),
  new RegExp(W + "(головн|державн|територіальн|обласн|міськ|районн)\\p{L}*\\s+(\\p{L}+\\s+)?(управління|інспекція)" + E + "|" + W + "державн\\p{L}*\\s+(\\p{L}+\\s+)?служба" + E, "iu"),
  new RegExp(W + "управління\\s+(юстиції|поліції|освіти|охорони|соціальн|праці|державн|культури|пенсійн)", "iu"),
  new RegExp(W + "(центр|служба|спілка|організація)\\p{L}*\\s+(\\p{L}+\\s+){0,2}захисту\\s+прав" + E + "|" + W + "уповноважен\\p{L}*.{0,40}прав\\s+людини|безоплатн\\p{L}*\\s+(вторинн\\p{L}*\\s+|первинн\\p{L}*\\s+)?(правов|правнич)", "iu"),
  new RegExp(W + "(громадськ\\p{L}*\\s+(організац|спілк|об.єднан)|(благодійн|благотворительн)\\p{L}*)", "iu"),
  // Help for the military is the work of charities and state centres, but a private lawyer may offer it too.
  new RegExp("^(?!.*(адвокат|юрист|бюро))(?=.*" + W + "(допомоги|помощи)\\s+(військов|военн))", "iu"),
  // "Поліклініка №3", "Дитяча стоматологічна поліклініка": numbered and children's ones are municipal.
  // "24" is round-the-clock and a name of its own ("Дитяча поліклініка Добробут") is a private clinic.
  new RegExp(W + "(поліклінік|поликлиник)\\p{L}*\\s*((№|N|No\\.?)\\s*\\d|(?!24(?!\\d))\\d)|"
    + W + "(дитяч|детск)\\p{L}*\\s+(\\p{L}+\\s+){0,3}(поліклінік|поликлиник)\\p{L}*(\\s*$|\\s*[,(]|\\s+\\p{L}+\\s+(р-ну|район|міста|города|област))", "iu"),
  new RegExp(W + "(міськ|обласн|районн|державн|городск|областн)\\p{L}*\\s+(\\p{L}+\\s+){0,3}(поліклінік|лікарн|поликлиник|больниц|суд" + E + ")", "iu"),
  // Poland, Germany and Austria, English-speaking countries.
  new RegExp(W + "(urząd|gmina|starostwo|ministerstwo|samodzielny\\s+publiczny|komenda\\s+(miejska|powiatowa)|sąd\\s+(rejonowy|okręgowy))" + E, "iu"),
  new RegExp(W + "(stadtverwaltung|gemeindeamt|gemeindeverwaltung|landratsamt|bundesamt|finanzamt|ordnungsamt|bezirksamt|amtsgericht)" + E + "|^(altes |neues )?rathaus$", "iu"),
  new RegExp(W + "((city|county|borough|district|town|parish)\\s+council|municipality|department\\s+of\\s+(the\\s+)?(health|justice|education|transport|labou?r|defen[cs]e|agriculture|state|treasury|interior|finance|public|social|motor|environment|housing|revenue|veterans))" + E + "|" + W + "(town|city)\\s+hall(\\s+of" + E + "|\\s*$)", "iu"),
];

const PUBLIC_HOST = /(^|\.)(gov|gouv|gob|govt)\.[a-z]{2}$|\.gov$|\.gc\.ca$|\.gouv\.fr$|(^|\.)bund\.de$/i;
// «КНП "Поліклініка №1" ДМР»: the legal form right before the quoted name, as an organisation signs itself.
const SIGNED = new RegExp(W + "(?:КНП|КП|КЗ|комунальне\\s+(?:некомерційне\\s+)?підприємство|комунальний\\s+заклад|державне\\s+підприємство)\\s*[«\"“„]\\s*([^»\"”]{3,90})", "giu");
const stems = (text: string) => new Set((text.toLowerCase().match(/\p{L}{5,}/gu) || []).map(word => placeKey(word).slice(0, 6)));

/**
 * The site itself says it belongs to a public body: by its domain, its title or the signature in its footer.
 * Further up the page a public body may be only mentioned (a lawyer's client), so there its name has to match.
 */
export function isPublicSite(page: { host: string; title: string; text: string }, name: string): boolean {
  if (PUBLIC_HOST.test(page.host) || isPublicBody(page.title)) return true;
  const own = stems(name);
  return [...page.text.matchAll(SIGNED)].some(m =>
    m.index! > page.text.length - 400 || (m.index! < 6000 && [...stems(m[1])].some(stem => own.has(stem))));
}

/** State, municipal and non-profit bodies: they buy through tenders, so a cold offer of a site is wasted. */
export function isPublicBody(name: string, type = ""): boolean {
  return PUBLIC_TYPES.has(type) || PUBLIC_NAMES.some(re => re.test(name || ""));
}

// ─── Names that name nothing ─────────────────────────────

const JUNK_WORDS = /^(зуб|зубы|зуби|лікар|врач|юридичн|юридическ|фірма$|фирма$|приватн|частн|кабінет|кабинет|юрист|адвокат|нотаріус|нотариус|автосервіс|автосервис|шиномонтаж|перукарн|парикмахер|кавярн|кофейн|стоматолог)/;
const STREET_WORD = "(улица|ул\\.?|вулиця|вул\\.?|набережна|набережная|проспект|просп\\.?|провулок|переулок|площа|бульвар|St|Ave|Street|Avenue)";
// The street word just before the house number ("Сичеславская Набережная 27") or first ("вул. Зелена, 5").
const STREET_ONLY = new RegExp("^([\\p{L}\\d\\s.'’ʼ-]*(?<!\\p{L})" + STREET_WORD + "(?!\\p{L})|" + STREET_WORD + "(?!\\p{L})[\\p{L}\\s.'’ʼ-]*)[\\s,]*\\d+\\s?\\p{L}?$", "iu");

/** "Стоматологія", "Зубы", "Сичеславская Набережная 27": the niche or an address instead of a company name. */
export function isJunkName(name: string): boolean {
  return Boolean(name) && (STREET_ONLY.test(name.trim()) || genericOnly(name, JUNK_WORDS));
}

/** "Адвокат" says nothing on a card: the company's own domain does. */
export function displayName(lead: { name: string; website?: string; kind?: string }): string {
  if (!isJunkName(lead.name) || !known(lead.website) || ["social", "foreign", "lost-domain", "public"].includes(lead.kind || "")) return lead.name;
  try { return new URL(/^https?:/i.test(lead.website!) ? lead.website! : "https://" + lead.website).hostname.replace(/^www\./i, "") || lead.name; } catch { return lead.name; }
}

/** Map entries nobody could be called or written to about. */
export function isEmptyEntry(b: LeadFacts & { name: string; website?: string }): boolean {
  if (known(b.phone) || known(b.website)) return false;
  if (isJunkName(b.name)) return true;
  return !/\s/.test(b.name.trim()) && ![b.email, b.instagram, b.facebook, b.telegram].some(known);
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
const OLD_CMS = /^(WordPress|Joomla|Drupal)/;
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

type SavedLead = LeadAssessment & LeadFacts & { name: string; website?: string; status?: string };

const FIELDS = ["website", "phone", "email", "address"] as const;
/** Sources write "N/A", "-" or "none" for "no value": the cabinet keeps an empty string. */
export function withoutBlanks<T extends { [K in typeof FIELDS[number]]?: string }>(record: T): T {
  const out = { ...record };
  for (const field of FIELDS)
    if (out[field] != null && /^\s*(n\/?a|null|undefined|none|-)?\s*$/i.test(String(out[field]))) out[field] = "" as T[typeof field];
  return out;
}

/** Label of the check made from the second server: a site is called dead only with it. */
export const SECOND_CHECK = "Друга перевірка з іншого сервера";
const SURE_DEATH = /не існує|DNS-сервери|business\.site/;

/** Bring a card saved under earlier rules up to the current ones, without a new check. */
export function refreshSaved<T extends SavedLead>(saved: T, now = Date.now()): T {
  const lead = withoutBlanks(saved);
  if (lead.address) lead.address = cleanAddress(lead.address);
  if (lead.evidence) lead.evidence = lead.evidence.map(e => ({ ...e, label: withoutDayCount(e.label) }));
  // The date passed after the check: the domain may well be renewed by now, so it says nothing until checked again.
  const stale = lead.expiry?.what === "domain" && Date.parse(lead.expiry.date) < now && Date.parse(lead.checkedAt || "") < Date.parse(lead.expiry.date);
  if (lead.expiry?.what === "domain" && lead.gaps) {
    const other = lead.gaps.some(g => g.strong && !DOMAIN_GAP.test(g.label) && !SLOW.test(g.label) && !BONUS.test(g.label));
    const strong = !stale && (other || daysTo(lead.expiry.date, now) <= DOMAIN_URGENT_DAYS);
    lead.gaps = stale ? lead.gaps.filter(g => !DOMAIN_GAP.test(g.label)) : lead.gaps.map(g => DOMAIN_GAP.test(g.label) ? { ...g, strong } : g);
    if (!strong) lead.summary = (lead.summary || "").replace(/продовженого домену \([^)]*\)(, )?/, "").replace(/, \.$/, ".");
  }
  if (stale) {
    delete lead.expiry;
    lead.suggestion = "Строк домену минув після перевірки, його могли продовжити. Натисніть «Перевірити ще раз».";
  }
  if (lead.gaps) {
    lead.gaps = lead.gaps.map(g => ({ strong: g.strong && !BONUS.test(g.label), label: withoutDayCount(g.label) }))
      // This version came from a bundled library, not from WordPress itself.
      .filter(g => !/^WordPress [\d.]+ — версія без оновлень безпеки/.test(g.label));
    if (!lead.gaps.some(g => g.strong && !SLOW.test(g.label))) lead.gaps = lead.gaps.map(g => ({ ...g, strong: false }));
    const summary = (lead.summary || "").replace(/(, )?оновлень безпеки \(WordPress [\d.]+\)/, "").replace("немає: , ", "немає: ");
    lead.summary = /^На сайті немає: ?\.$/.test(summary) || (/^На сайті немає: швидкості[^)]*\)\.$/.test(summary) && !lead.gaps.some(g => g.strong))
      ? lead.gaps.length ? workingSummary(lead.gaps.length) : "Явної проблеми з перевірених ознак не виявлено." : summary;
  }
  lead.summary = (lead.summary || "").replace(OPENED_LINK, NO_ISSUE);
  if (!lead.kind) {
    if (/^Замість власного сайту/.test(lead.summary || "")) lead.kind = "social";
    else if (/^На карті не вказано власного сайту/.test(lead.summary || "")) lead.kind = "no-site";
    else if (/ відкрився \(|^Сайт не відкривається|не існує/.test(lead.summary || "")) lead.kind = "dead";
    else if (lead.gaps?.length) lead.kind = "site";
  }
  if (lead.kind === "dead" && !SURE_DEATH.test(lead.summary) && !lead.evidence?.some(e => e.label.startsWith(SECOND_CHECK))) {
    lead.kind = "unclear";
    lead.confidence = "partial";
    lead.summary = "Сайт не відкрився під час перевірки, але з іншого сервера це ще не підтверджено.";
    lead.suggestion = "Натисніть «Перевірити ще раз» або відкрийте сайт самі.";
  }
  if (isPublicBody(lead.name) && (lead.status || "new") === "new") {
    lead.kind = "public";
    lead.suggestion = PUBLIC_HINT;
  }
  if (lead.kind) {
    const score = leadScore(lead, lead, now);
    if (lead.kind === "site" && lead.priority === "high" && !lead.gaps?.some(g => g.strong) && !lead.broken)
      lead.priority = (lead.gaps || []).filter(g => !EXTRA.test(g.label)).length >= 3 || (lead.expiry && daysTo(lead.expiry.date, now) <= 30) ? "review" : "low";
    lead.priority = leadPriority(lead, score);
    lead.score = score;
  }
  return lead;
}

/** What was checked is evidence; the card states the conclusion. */
export const NO_ISSUE = "Сайт працює, явної проблеми не виявлено.";
const OPENED_LINK = /^Сторінка за посиланням «.*» відкрилася\.$/;
export const PUBLIC_HINT = "Схоже на державну або громадську установу: такі замовляють через закупівлі, холодна пропозиція не спрацює.";
export const workingSummary = (count: number) =>
  "Сайт працює, але є що покращити (" + plural(count, "пункт", "пункти", "пунктів") + ").";

export function plural(n: number, one: string, few: string, many: string): string {
  const t = n % 10, teen = n % 100 >= 11 && n % 100 <= 14;
  return n + " " + (teen || t === 0 || t >= 5 ? many : t === 1 ? one : few);
}
