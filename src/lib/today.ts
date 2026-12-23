// "Whom to write today": a few companies with a reason, a contact and a short ready message.
// Computed on the server, so the cabinet and the morning Telegram digest always show the same list.
import type { LeadAssessment } from "./lead-assessment";
import { NO_ISSUE, displayName, isJunkName, mobileUa, type LeadFacts } from "./lead-rules";

export const PER_DAY = 5;
const DAY_MS = 86_400_000;
/** After two weeks the site may have changed: look again before writing. */
const STALE_DAYS = 14;

export type TodayLead = LeadAssessment & LeadFacts & {
  id: string; campaignId: string; name: string; website?: string; status: string; checkedAt: string;
  history?: { status: string; at: string }[];
};
export type TodayPick = { id: string; name: string; reason: string; text: string; channel: "mobile" | "phone" | "email" | "social"; to: string; stale: boolean; rank: number };
export type Today = { goal: number; done: number; picks: TodayPick[] };
type Campaign = { id: string; country?: string };
const HELP = "Можу безкоштовно підказати, як це виправити. Цікаво?";
const RENEW = "Якщо потрібно, безкоштовно підкажу, як продовжити.";
const SHOW = "Можу безкоштовно показати, як міг би виглядати ваш сайт. Цікаво?";
type Sender = { name?: string } | null | undefined;

const known = (value?: string | null) => (value && value.trim() && value !== "N/A" ? value.trim() : "");
const kyivDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "Europe/Kyiv" });
const dateUa = (iso: string) => new Date(iso).toLocaleDateString("uk-UA", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Kyiv" });
const hostOf = (site: string) => { try { return new URL(/^https?:/i.test(site) ? site : "https://" + site).hostname.replace(/^www\./i, ""); } catch { return site; } };

/** What a serious gap means for the owner, in words a person would use in a messenger. */
const PLAIN: [RegExp, string][] = [
  [/^Не адаптований під телефон/, "на телефоні сторінка дрібна, її незручно читати"],
  [/^Немає HTTPS/, "браузер позначає сайт як «Не захищено»"],
  [/^(WordPress|Joomla|Drupal)/, "сайт працює на дуже старій версії системи, її легше зламати"],
  [/^Немає зворотного зв'язку/, "немає ні кнопки дзвінка, ні форми, ні месенджерів"],
  [/^Застарілі технології/, "сайт зроблено на застарілій технології, частина браузерів її вже не показує"],
  [/^SSL-сертифікат закінчується/, "скоро закінчується сертифікат безпеки, після цього браузер лякатиме відвідувачів попередженням"],
  [/^Повільний на телефоні/, "на телефоні сайт відкривається повільно"],
  [/^Сайт давно не оновлювався/, "видно, що сайт давно не оновлювали"],
];
const plainGaps = (lead: TodayLead) => (lead.gaps || []).filter(g => g.strong)
  .flatMap(g => PLAIN.find(([re]) => re.test(g.label))?.[1] ?? []).slice(0, 2);

/** The reason for the list and the sentence for the company; null when there is nothing honest to say yet. */
function pitch(lead: TodayLead, now: number): { reason: string; line: string; offer?: string } | null {
  const name = "«" + displayName(lead) + "»";
  const site = known(lead.website), host = site && hostOf(site);
  const summary = lead.summary || "";
  const gaps = plainGaps(lead);
  if (lead.kind === "dead" || lead.kind === "closed") {
    if (/не існує/.test(summary)) return { reason: "Домену сайту вже немає", line: "Побачив, що на карті в компанії " + name + " вказано сайт " + host + ", але такої адреси вже немає. Хто натискає на посилання, бачить помилку." };
    if (/HTTPS/.test(summary)) return { reason: "Браузер не пускає на сайт", line: "Хотів відкрити ваш сайт " + host + ", а браузер показує попередження «Підключення не захищене». Частина клієнтів на цьому й закриває сторінку." };
    return { reason: "Сайт не відкривається", line: "Хотів відкрити сайт " + name + " (" + host + "), але він не відкривається. Клієнти, які шукають вас, бачать помилку." };
  }
  if (lead.kind === "placeholder") return { reason: "Замість сайту заглушка", line: "Відкрив сайт " + name + " (" + host + "), а там замість сторінки заглушка хостингу." };
  if (lead.kind === "lost-domain") return { reason: "Посилання веде на чужий сайт", line: "На карті в компанії " + name + " вказано сайт " + host + ", але там уже інший сайт, без вашої назви й телефону. Клієнти з карти потрапляють не до вас." };
  // The page never names the company: a person has to look first, no message is ready.
  if (/^Назви компанії на сторінці немає/.test(summary)) return null;
  if (lead.kind === "site") {
    const left = lead.expiry?.what === "domain" ? (Date.parse(lead.expiry.date) - now) / DAY_MS : Infinity;
    if (left <= 30) {
      const date = dateUa(lead.expiry!.date), also = gaps.length ? " І ще помітив: " + gaps.join("; ") + "." : "";
      return left < 0
        ? { reason: "Строк домену минув " + date, line: "За даними реєстру, строк домену " + host + " минув " + date + ". Якщо його не продовжити, сайт і пошта на ньому перестануть працювати." + also, offer: also ? HELP : RENEW }
        : { reason: "Домен оплачено до " + date, line: "Домен вашого сайту " + host + " оплачено до " + date + ". Може, ви вже плануєте продовжити, але про всяк випадок нагадую: без цього сайт перестане відкриватися." + also, offer: also ? HELP : RENEW };
    }
    return gaps.length && summary !== NO_ISSUE ? { reason: gaps[0].charAt(0).toUpperCase() + gaps[0].slice(1), line: "Подивився ваш сайт " + host + " і помітив: " + gaps.join("; ") + "." } : null;
  }
  if (isJunkName(lead.name)) return null;
  // Only the map says there is no site, so the message says exactly that.
  if (lead.kind === "social") return { reason: "Є лише соцмережа, сайту на карті немає", line: "Шукав " + name + " на карті й знайшов лише сторінку в соцмережі, власного сайту не побачив. З сайтом вас легше знайти в Google, а ціни й запис завжди під рукою.", offer: SHOW };
  if (lead.kind === "no-site") return { reason: "На карті немає сайту", line: "Шукав " + name + " на карті й не побачив вашого сайту. З ним вас легше знайти в Google, а ціни й контакти завжди під рукою.", offer: SHOW };
  return null;
}

function reach(lead: TodayLead): Pick<TodayPick, "channel" | "to"> | null {
  const c = lead.contact;
  const mobile = mobileUa(c?.kind === "phone" ? c.value : "") || mobileUa(lead.phone);
  if (mobile) return { channel: "mobile", to: mobile };
  if (c?.kind === "social" && /^https?:\/\//.test(c.value)) return { channel: "social", to: c.value };
  // Mail at a domain that is gone never arrives.
  const lost = lead.kind === "dead" || lead.kind === "closed" || lead.kind === "lost-domain" ? hostOf(known(lead.website)).toLowerCase() : "";
  const works = (value: string) => { const at = value.split("@")[1]?.toLowerCase() || ""; return Boolean(at) && !(lost && (at === lost || lost.endsWith("." + at))); };
  const email = [c?.kind === "email" ? c.value : "", known(lead.email)].find(works);
  if (email) return { channel: "email", to: email };
  const phone = c?.kind === "phone" ? c.value : known(lead.phone);
  return phone ? { channel: "phone", to: phone } : null;
}

const ORDER = { high: 200, review: 100, low: 0 };

/** Written today + suggested = PER_DAY. A written or skipped company leaves the list; skipped ones are replaced. */
export function todayList(leads: TodayLead[], campaigns: Campaign[], sender: Sender, now = Date.now()): Today {
  const country = new Map(campaigns.map(c => [c.id, c.country || "ua"]));
  const today = kyivDay(now);
  const done = leads.filter(l => l.status !== "new" && (l.history || []).some(h => h.status === "contacted" && kyivDay(Date.parse(h.at)) === today)).length;
  // The same number in two searches is one company: once is enough.
  const used = new Set(leads.filter(l => l.status !== "new").flatMap(l => reach(l)?.to ?? []));
  const name = known(sender?.name);
  const picks: TodayPick[] = [];
  for (const lead of leads) {
    // The messages are Ukrainian, and cold e-mail rules differ abroad.
    if (lead.status !== "new" || lead.kind === "public" || country.get(lead.campaignId) !== "ua") continue;
    const why = pitch(lead, now), to = reach(lead);
    if (!why || !to) continue;
    const soon = lead.expiry && Date.parse(lead.expiry.date) - now <= 30 * DAY_MS ? 10 : 0;
    picks.push({
      id: lead.id, name: displayName(lead), reason: why.reason, ...to,
      text: "Добрий день! " + (name ? "Мене звати " + name + ", роблю" : "Я роблю") + " сайти для місцевого бізнесу. " + why.line + "\n\n" + (why.offer || HELP),
      stale: now - Date.parse(lead.checkedAt) > STALE_DAYS * DAY_MS,
      rank: ORDER[lead.priority] + (lead.score ?? 0) + soon,
    });
  }
  picks.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name, "uk") || a.id.localeCompare(b.id));
  const unique = picks.filter(p => !used.has(p.to) && used.add(p.to));
  return { goal: PER_DAY, done, picks: unique.slice(0, Math.max(0, PER_DAY - done)) };
}
