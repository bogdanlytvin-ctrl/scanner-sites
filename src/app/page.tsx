"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Activity, ArrowUpRight, CalendarClock, Check, ChevronDown, BarChart3, CircleHelp, ClipboardList, Copy, Download, FileText, Mail, MessageCircle, PenLine, Phone, Send, UserRound, ExternalLink, KeyRound, ListFilter, LoaderCircle, MapPin, Pause, Play, Plus, Radar, RefreshCw, Search, Trash2, X } from "lucide-react";
import { COUNTRIES, citiesForCountry, nicheChipsForCountry } from "@/lib/countries";
import { salesAnalytics } from "@/lib/analytics";
import type { Today, TodayPick } from "@/lib/today";
import { displayName, mobileUa, plural } from "@/lib/lead-rules";
import "./workspace.css";

const services = { website: "Сайт для бізнесу", booking: "Онлайн-запис" };
const cadences = { manual: "Вручну", daily: "Щодня", weekly: "Щотижня" };
const phases = { queued: "У черзі", discovering: "Шукаємо компанії", checking: "Перевіряємо сайти", done: "Завершено", retry: "Очікує повтору", error: "Потрібна увага" };
const priorities = { high: "Високий пріоритет", review: "Варто уточнити", low: "Низький пріоритет" };
const confidenceNames = { verified: "Підтверджено", partial: "Частково підтверджено", unknown: "Бракує даних" };
const statuses = { new: "Нова", in_progress: "У роботі", contacted: "Звернувся", replied: "Відповіли", won: "Є угода", skipped: "Пропущено" };

type Service = keyof typeof services;
type Cadence = keyof typeof cadences;
type Phase = keyof typeof phases;
type Priority = keyof typeof priorities;
type Confidence = keyof typeof confidenceNames;
type Status = keyof typeof statuses;
type Campaign = {
  id: string; city: string; country: string; query: string; radius: number; service: Service; cadence: Cadence;
  paused: boolean; phase: Phase; updatedAt: string; nextAt: string | null; checked: number; total: number; found?: number; known?: number; capped?: boolean; skipped?: number; nameless?: number; message: string; source?: string; sourceNote?: string; sourceDate?: string | null;
};
type Lead = {
  id: string; campaignId: string; name: string; website: string; phone: string; email: string; address: string;
  osmId: string; status: Status; notes: string; service: Service; priority: Priority; confidence: Confidence; checkedAt: string;
  summary: string; suggestion: string; evidence: { label: string; url: string }[];
  contact: { value: string; source: string; kind: "phone" | "email" | "social" } | null;
  branches?: number; branchAddresses?: string[]; gaps?: { label: string; strong: boolean }[]; shot?: boolean;
  draft?: { subject: string; text: string; source: "claude" | "template"; at: string; translation?: string; revision?: string };
  score?: number; expiry?: { what: "domain" | "ssl"; date: string };
  report?: { token: string; at: string };
  reportPending?: "publish" | "replace" | "revoke";
  kind?: string; statusAt?: string; history?: { status: string; at: string }[];
};
type Sender = { name: string; phone: string; email: string; telegram: string; site: string; priceWebsite?: string; priceBooking?: string };
type Snapshot = { campaigns: Campaign[]; leads: Lead[]; limits: { campaigns: number; perRun: number; perSearch?: number; draftsPerDay?: number; reportsPerDay?: number }; sender?: Sender | null; usage?: Usage; today?: Today };
type UsageRow = { resource: string; calls: number; failed: number; refused: number; denied: number; ms: number; input: number; output: number; cost?: number };
type Usage = {
  days: number; resources: UsageRow[]; today: { drafts: number; reports: number };
  cost: { currency: string; total: number; missing: string[]; campaigns: Record<string, { amount: number; complete: boolean }> } | null;
};
type Action = Record<string, unknown>;
const activePhases: Phase[] = ["queued", "discovering", "checking"];

function dateLabel(value: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "—" : date.toLocaleString("uk-UA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function known(value?: string | null) {
  return value && value.trim() && value !== "N/A" ? value : "";
}

function publicLink(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

async function api<T>(body?: Action): Promise<T> {
  const response = await fetch("/api/workspace", {
    method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store",
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || "Кабінет тимчасово недоступний. Спробуйте оновити дані.");
  return data as T;
}

function SearchForm({ onCreate, busy }: { onCreate: (form: Action) => void; busy: boolean }) {
  const [country, setCountry] = useState("ua");
  const [city, setCity] = useState("");
  const [query, setQuery] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query.trim() || !city.trim()) return;
    const fields = new FormData(event.currentTarget);
    onCreate({ country, city: city.trim(), query: query.trim(), radius: Number(fields.get("radius")), service: fields.get("service"), cadence: fields.get("cadence") });
  }
  return <form className="lf-form" onSubmit={submit}>
    <div className="lf-field-pair">
      <label>Країна<select value={country} onChange={(e) => { setCountry(e.target.value); setCity(""); }}>{COUNTRIES.map((item) => <option key={item.code} value={item.code}>{item.name}</option>)}</select></label>
      <label>Радіус<select name="radius" defaultValue="5">{[1, 3, 5, 10, 20, 50].map(r => <option value={r} key={r}>{r} км</option>)}</select></label>
    </div>
    <label>Місто<input list="lf-cities" placeholder="Наприклад, Львів" value={city} maxLength={90} required onChange={e => setCity(e.target.value)} /></label>
    <datalist id="lf-cities">{citiesForCountry(country).map(name => <option key={name} value={name} />)}</datalist>
    <label>Вид бізнесу<input list="lf-niches" placeholder="Наприклад, стоматологія" value={query} maxLength={80} required onChange={e => setQuery(e.target.value)} /></label>
    <datalist id="lf-niches">{nicheChipsForCountry(country, "ua").map(chip => <option key={chip.token} value={chip.label} />)}</datalist>
    <label>Що пропоную<select name="service">{Object.entries(services).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
    <label>Повторювати пошук<select name="cadence" defaultValue="manual">{Object.entries(cadences).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
    <button className="lf-btn lf-primary" type="submit" disabled={busy || !city.trim() || !query.trim()}><Play size={16} /> Зберегти й запустити</button>
  </form>;
}

function CampaignItem({ item, cards, perRun, perSearch, busy, selected, select, act, setCadence }: { item: Campaign; perRun: number; perSearch: number; busy: boolean; selected: boolean; select: () => void; act: (action: string) => void; setCadence: (cadence: Cadence) => void; cards: number }) {
  const running = [...activePhases, "retry"].includes(item.phase) && !item.paused;
  const nextLabel = item.phase === "retry" ? "Повтор після збою" : activePhases.includes(item.phase) ? "Наступний етап перевірки" : "Наступний пошук";
  const [confirm, setConfirm] = useState(false);
  const left = item.found === undefined ? null : Math.max(0, Math.min(item.found, perSearch) - (item.known ?? 0));
  return <article className={'lf-campaign' + (selected ? ' selected' : '')}>
    <button className="lf-campaign-select" aria-pressed={selected} onClick={select}>
      <strong>{item.query}</strong><span><MapPin size={14} /> {item.city} · {item.radius} км</span>
    </button>
    <div className="lf-campaign-info">
      <div className="lf-inline"><span className={'lf-phase ' + item.phase}>{item.paused ? "На паузі" : phases[item.phase]}</span><select className="lf-cadence" aria-label={"Розклад пошуку " + item.query} value={item.cadence} disabled={busy} onChange={e => setCadence(e.target.value as Cadence)}>{Object.entries(cadences).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></div>
      <div>{services[item.service]}</div>
      {item.message && <p>{item.message}</p>}
      {item.total > 0 && <p>Перевірено {item.checked} із {item.total}</p>}
      {!!item.found && !running && <p>В окрузі знайдено {item.capped ? "щонайменше " : ""}{plural(item.found, "компанію", "компанії", "компаній")}, із них у кабінеті {item.known ?? 0}{item.skipped ? ` · держустанов пропущено: ${item.skipped}` : ""}{item.nameless ? ` · записів без назви й контакту: ${item.nameless}` : ""}</p>}
      {item.nextAt && !item.paused && <p>{nextLabel} · {dateLabel(item.nextAt)}</p>}
      {item.source && <details className="lf-source"><summary>Джерело списку <ChevronDown size={13}/></summary>
        <p><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">{item.source}</a></p>
        {/Overture/.test(item.source) && <p><a href="https://docs.overturemaps.org/attribution/" target="_blank" rel="noreferrer">Overture Maps Foundation, CDLA-Permissive-2.0</a></p>}
        {item.sourceNote && <p>{item.sourceNote}</p>}
        {item.sourceDate && <p>Дані станом на {item.sourceDate.slice(0, 10)}</p>}
      </details>}
      <div className="lf-tools">
        <button className="lf-btn lf-small" disabled={busy || running || item.paused} title="Знайти нові компанії" onClick={() => act("run")}><Play /> Запустити</button>
        {cards > 0 && !running && !item.paused && <button className="lf-btn lf-small" disabled={busy} title={"Перевірити ще раз усі картки цього пошуку: " + cards + ". До пів хвилини на кожну, сторінку можна закрити."} onClick={() => act("recheck")}><RefreshCw /> Перевірити всі ще раз</button>}
        {left !== 0 && !running && !item.paused && <button className="lf-btn lf-small" disabled={busy} title="Перевірити наступні компанії, яких ще немає в кабінеті" onClick={() => act("more")}><Plus /> Ще {left === null ? perRun : Math.min(perRun, left)}</button>}
        {item.cadence !== "manual" && <button className="lf-btn lf-small" disabled={busy} onClick={() => act(item.paused ? "resume" : "pause")}>{item.paused ? <Play /> : <Pause />}{item.paused ? "Відновити" : "Пауза"}</button>}
        <button className="lf-icon-btn" aria-label={'Видалити пошук ' + item.query} title="Видалити пошук" disabled={busy} onClick={() => setConfirm(v => !v)}><Trash2 size={15}/></button>
      </div>
      {confirm && <div className="lf-confirm"><p>Видалити цей пошук і його результати?</p><div className="lf-tools"><button className="lf-btn lf-small" disabled={busy} onClick={() => act("delete")}>Так, видалити</button><button className="lf-btn lf-small" onClick={() => setConfirm(false)}>Скасувати</button></div></div>}
    </div>
  </article>;
}

/** Leads checked before scores existed sort by priority until their next check. */
const legacyScore = (l: Lead) => l.score ?? { high: 70, review: 40, low: 15 }[l.priority] ?? 0;

function expiryLabel(e: NonNullable<Lead["expiry"]>) {
  const days = Math.floor((Date.parse(e.date) - Date.now()) / 86_400_000);
  const what = e.what === "domain" ? "Домен" : "SSL-сертифікат";
  const date = new Date(e.date).toLocaleDateString("uk-UA", { day: "2-digit", month: "2-digit", year: "numeric" });
  return days < 0 ? "⏳ " + what + " закінчився " + date
    : "⏳ " + what + " закінчується " + date + (days ? " (через " + plural(days, "день", "дні", "днів") + ")" : " (лишилося менше доби)");
}

const percent = (v: number | null) => (v === null ? "—" : v + "%");

/** Sales funnel and what works: computed from the statuses you set on the leads. */
function AnalyticsPanel({ data }: { data: Snapshot }) {
  const a = salesAnalytics(data.leads, data.campaigns);
  const t = a.total;
  const stage = (label: string, value: number, hint?: string) => <div className="lf-stat"><strong>{value}</strong><span>{label}</span>{hint && <small>{hint}</small>}</div>;
  return <section className="lf-panel lf-analytics" aria-labelledby="lf-analytics-title">
    <h2 id="lf-analytics-title">Аналітика продажів</h2>
    <div className="lf-stats">
      {stage("лідів", t.leads)}{stage("гарячих", t.hot)}{stage("написав", t.contacted)}
      {stage("відповіли", t.replied, t.contacted ? percent(t.replyRate) + " від написаних" : undefined)}
      {stage("угод", t.won, t.contacted ? percent(Math.round(t.won / t.contacted * 100)) + " від написаних" : undefined)}
    </div>
    <p className="lf-muted">За 7 днів: написав {a.activity.contacted7}, відповіли {a.activity.replied7}, угод {a.activity.won7} · за 30 днів: написав {a.activity.contacted30}, відповіли {a.activity.replied30}, угод {a.activity.won30}{a.waiting ? ` · чекають нагадування: ${a.waiting}` : ""}</p>
    {!t.contacted && <p className="lf-muted">Цифри з'являться, коли почнете ставити статуси «Звернувся», «Відповіли», «Є угода».</p>}
    {a.byCampaign.length > 0 && <div className="lf-table-wrap"><table className="lf-table"><caption>Які пошуки працюють</caption>
      <thead><tr><th>Пошук</th><th>Лідів</th><th>Гарячих</th><th>Написав</th><th>Відповіли</th><th>Угод</th><th>% відповідей</th></tr></thead>
      <tbody>{a.byCampaign.map(r => <tr key={r.key}><td>{r.label}</td><td>{r.leads}</td><td>{r.hot}</td><td>{r.contacted}</td><td>{r.replied}</td><td>{r.won}</td><td>{percent(r.replyRate)}</td></tr>)}</tbody></table></div>}
    {a.byKind.length > 0 && <div className="lf-table-wrap"><table className="lf-table"><caption>З якою причиною звернення відповідають частіше</caption>
      <thead><tr><th>Причина</th><th>Написав</th><th>Відповіли</th><th>Угод</th><th>% відповідей</th></tr></thead>
      <tbody>{a.byKind.map(r => <tr key={r.key}><td>{r.label}</td><td>{r.contacted}</td><td>{r.replied}</td><td>{r.won}</td><td>{percent(r.replyRate)}</td></tr>)}</tbody></table></div>}
  </section>;
}

const resourceNames: Record<string, string> = {
  search: "Пошук на карті", site: "Перевірка сайту", probe: "Перевірка в браузері", pagespeed: "Google PageSpeed", ai: "Листи від Claude", reach: "Друга перевірка «мертвих» сайтів", websearch: "Пошук сайту в Google",
};

/** Real work done by this workspace. Money appears only when the owner has set the prices. */
function UsagePanel({ data }: { data: Snapshot }) {
  const usage = data.usage;
  if (!usage) return null;
  const { cost } = usage;
  const money = (value: number) => (value > 0 && value < 0.0001 ? "< 0.0001" : value > 0 && value < 0.01 ? value.toFixed(4) : value.toFixed(2)) + " " + cost?.currency;
  return <section className="lf-panel lf-analytics" aria-labelledby="lf-usage-title">
    <h2 id="lf-usage-title">Використання за {usage.days} днів</h2>
    <p className="lf-muted">Сьогодні: листи Claude {usage.today.drafts}/{data.limits.draftsPerDay ?? "—"}, звіти {usage.today.reports}/{data.limits.reportsPerDay ?? "—"}</p>
    {!usage.resources.length ? <p className="lf-muted">Дані з’являться після першого пошуку.</p> :
      <div className="lf-table-wrap"><table className="lf-table"><caption>Фактично виконана робота</caption>
        <thead><tr><th>Що</th><th>Спроб</th><th>З них збій</th><th>Відхилив сервіс</th><th>Не пустив ліміт</th><th>Хвилин</th>{cost && <th>Вартість</th>}</tr></thead>
        <tbody>{usage.resources.map(r => <tr key={r.resource}><td>{resourceNames[r.resource] ?? r.resource}</td><td>{r.calls}</td><td>{r.failed}</td><td>{r.refused}</td><td>{r.denied}</td><td>{(r.ms / 60_000).toFixed(1)}</td>{cost && <td>{cost.missing.includes(r.resource) ? (r.cost ? "від " + money(r.cost) : "невідомо") : money(r.cost ?? 0)}</td>}</tr>)}</tbody></table></div>}
    {cost ? <>
      <p className="lf-muted">Змінна собівартість: {cost.missing.length ? "щонайменше " : ""}{money(cost.total)}{data.leads.length > 0 && <> · на компанію в кабінеті: {money(cost.total / data.leads.length)}</>}. Постійні витрати на сервер сюди не входять.</p>
      {cost.missing.length > 0 && <p className="lf-muted">Немає ціни або кількості токенів для: {cost.missing.map(r => resourceNames[r] ?? r).join(", ")}.</p>}
      {data.campaigns.some(c => cost.campaigns[c.id] !== undefined) && <div className="lf-table-wrap"><table className="lf-table"><caption>Собівартість за пошуками</caption>
        <thead><tr><th>Пошук</th><th>Вартість</th></tr></thead>
        <tbody>{data.campaigns.filter(c => cost.campaigns[c.id] !== undefined).map(c => <tr key={c.id}><td>{c.query} · {c.city}</td><td>{cost.campaigns[c.id].complete ? "" : cost.campaigns[c.id].amount ? "від " : "невідомо"}{(cost.campaigns[c.id].complete || cost.campaigns[c.id].amount > 0) && money(cost.campaigns[c.id].amount)}</td></tr>)}</tbody></table></div>}
    </> : <p className="lf-muted">Собівартість не показано: ціни ще не задано.</p>}
  </section>;
}

function daysAgo(iso?: string) {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86_400_000) : null;
}

function pointsLabel(n: number) {
  const tail = n % 10, teen = n % 100 >= 11 && n % 100 <= 14;
  return n + (teen || tail === 0 || tail >= 5 ? " точок" : tail === 1 ? " точка" : " точки");
}

/** One-click manual lookups for companies the map has no contact for (automated Google search is not allowed). */
function lookupLinks(lead: Lead, city?: string) {
  const place = [known(lead.address), city].filter(Boolean).join(", ");
  return {
    google: "https://www.google.com/search?q=" + encodeURIComponent('"' + lead.name + '" ' + (city || "") + " телефон"),
    maps: "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(lead.name + (place ? ", " + place : "")),
  };
}

const reportUrl = (lead: Lead) => lead.report ? window.location.origin + "/r/" + lead.report.token : "";

/** Shareable client report: a public snapshot page (no notes or statuses), created and removed on request. */
function ReportBox({ lead, busy, act }: { lead: Lead; busy: boolean; act: (action: "report" | "report-delete") => void }) {
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const pending = lead.reportPending;
  const revoke = () => {
    if (confirm || pending === "revoke") {
      setConfirm(false);
      act("report-delete");
    } else {
      setConfirm(true);
    }
  };
  if (!lead.report) return <div className="lf-report">
    <div className="lf-tools">
      <button className="lf-btn lf-small" disabled={busy || pending === "revoke"} onClick={() => act("report")}><FileText /> {pending ? "Повторити публікацію" : "Звіт для клієнта"}</button>
      {pending && <button className="lf-btn lf-small" disabled={busy} onClick={revoke}><Trash2 /> {confirm || pending === "revoke" ? "Підтвердити відкликання" : "Скасувати публікацію"}</button>}
    </div>
    {pending && <p className="lf-draft-hint" role="status">Операцію зі звітом ще не підтверджено.</p>}
  </div>;
  const url = reportUrl(lead);
  return <div className="lf-report">
    <p><strong>Звіт для клієнта:</strong> <a href={url} target="_blank" rel="noreferrer">{url.replace(/^https?:\/\//, "")} <ExternalLink size={13} /></a></p>
    <div className="lf-tools">
      <button className="lf-btn lf-small" onClick={async () => { try { await navigator.clipboard.writeText(url); setCopied(true); window.setTimeout(() => setCopied(false), 2000); } catch { /* the link stays selectable */ } }}>{copied ? <Check /> : <Copy />}{copied ? "Скопійовано" : "Копіювати посилання"}</button>
      <button className="lf-btn lf-small" disabled={busy || pending === "revoke"} onClick={() => act("report")} title="Створити новий звіт з останньої перевірки"><RefreshCw /> {pending ? "Повторити оновлення" : "Оновити"}</button>
      <button className="lf-btn lf-small" disabled={busy} onClick={revoke}><Trash2 />{pending === "revoke" ? "Повторити відкликання" : confirm ? "Так, видалити" : "Видалити"}</button>
    </div>
    {pending && <p className="lf-draft-hint" role="status">{pending === "replace" ? "Новий звіт збережено. Попереднє посилання ще відкликається." : "Операцію зі звітом ще не підтверджено."}</p>}
    <p className="lf-draft-hint">Посилання бачить кожен, кому ви його надішлете. Нотатки, статуси й оцінка в звіт не потрапляють.</p>
  </div>;
}

/** What the letter ends with until the sender fills in the contacts. */
const SIGNATURE = "[Ваше ім'я], [телефон]";

/** Offer letter: drafted on request, edited and sent by a person (never sent automatically). */
function DraftBox({ lead, sender, busy, drafting, write, save }: { lead: Lead; sender?: Sender | null; busy: boolean; drafting: boolean; write: () => void; save: (text: string, revision: string) => Promise<boolean> }) {
  const [edit, setEdit] = useState<{ text: string; revision: string } | null>(null);
  const [copied, setCopied] = useState(false);
  if (drafting) return <div className="lf-draft"><p className="lf-draft-wait"><LoaderCircle className="animate-spin" size={15}/> Claude пише лист… це 5–30 секунд.</p></div>;
  if (!lead.draft && !(sender?.name && (sender.phone || sender.telegram || sender.email)))
    return <div className="lf-draft"><p className="lf-draft-hint">Щоб написати пропозицію, заповніть «Мої контакти для звітів»: ім&apos;я і телефон, Telegram або пошту. Ними буде підписано лист.</p></div>;
  if (!lead.draft) return <div className="lf-draft"><button className="lf-btn lf-small" disabled={busy} onClick={write}><PenLine /> Написати пропозицію</button></div>;
  const email = known(lead.email);
  const revision = lead.draft.revision ?? lead.draft.at;
  const text = edit?.text ?? lead.draft.text;
  const changeText = (value: string) => setEdit({ text: value, revision: edit?.revision ?? revision });
  const unsigned = text.includes(SIGNATURE);
  const signature = sender?.name && (sender.phone || sender.telegram || sender.email) ? sender.name + ", " + (sender.phone || sender.telegram || sender.email) : "";
  // A report link stops working once the report is replaced or removed, while the letter may still carry it.
  const oldLink = text.match(/https?:\/\/\S+\/r\/([a-f0-9]{32})/);
  const deadLink = oldLink && oldLink[1] !== lead.report?.token ? oldLink[0] : "";
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 2000); } catch { /* clipboard blocked: the text stays selectable */ }
  };
  return <details className="lf-draft" open>
    <summary>Лист-пропозиція{lead.draft.source === "template" ? " (шаблон)" : ""} <ChevronDown size={15}/></summary>
    {lead.draft.subject && <p className="lf-draft-subject"><strong>Тема:</strong> {lead.draft.subject}</p>}
    <label><span className="sr-only">Текст пропозиції для {lead.name}</span><textarea value={text} disabled={busy} maxLength={3000} rows={9} onChange={e => changeText(e.target.value)} /></label>
    {lead.draft.translation && <details><summary>Переклад українською (для вас) <ChevronDown size={15}/></summary><p style={{ whiteSpace: "pre-wrap" }}>{lead.draft.translation}</p></details>}
    <p className="lf-draft-hint">{unsigned && !signature ? "Заповніть «Мої контакти для звітів» — підпис підставлятиметься сам. " : ""}{unsigned ? "Перечитайте, підставте своє ім'я й телефон і надішліть самі." : "Перечитайте й надішліть самі."}{lead.draft.source === "template" ? " Claude зараз недоступний, тому це шаблон." : ""}</p>
    {deadLink && <p className="lf-draft-hint" role="alert"><strong>Посилання на звіт у листі вже не працює.</strong> {lead.report ? "Оновіть його кнопкою нижче." : "Приберіть його з тексту або створіть звіт знову."}</p>}
    <div className="lf-tools">
      {deadLink && lead.report && <button className="lf-btn lf-small" disabled={busy} onClick={() => changeText(text.replaceAll(deadLink, reportUrl(lead)))}><RefreshCw /> Оновити посилання на звіт</button>}
      <button className="lf-btn lf-small" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? "Скопійовано" : "Копіювати"}</button>
      {email && <a className="lf-btn lf-small" href={"mailto:" + encodeURIComponent(email) + "?subject=" + encodeURIComponent(lead.draft.subject || "") + "&body=" + encodeURIComponent(text)}><Mail /> Відкрити в пошті</a>}
      {unsigned && signature && <button className="lf-btn lf-small" disabled={busy} onClick={() => changeText(text.replace(SIGNATURE, signature))}><UserRound /> Підставити мій підпис</button>}
      {lead.report && !deadLink && !text.includes(reportUrl(lead)) && <button className="lf-btn lf-small" disabled={busy} onClick={() => changeText(text.trimEnd() + "\n\n" + (lead.draft?.translation ? "" : "Коротко, що саме я помітив: ") + reportUrl(lead))}><FileText /> Додати посилання на звіт</button>}
      {edit && <button className="lf-btn lf-small" disabled={busy || !text.trim() || text.length > 3000} onClick={async () => { if (await save(edit.text, edit.revision)) setEdit(null); }}>Зберегти чернетку</button>}
      {edit && <button className="lf-btn lf-small" disabled={busy} onClick={() => setEdit(null)}>Скасувати правки</button>}
      <button className="lf-btn lf-small" disabled={busy || !!edit} onClick={write}><RefreshCw /> Написати інакше</button>
    </div>
  </details>;
}

function LeadCard({ lead, recheck, running, sender, campaign, busy, drafting, saveStatus, saveNote, saveDraft, write, reportAct }: {
  lead: Lead; sender?: Sender | null; campaign?: Campaign; busy: boolean; drafting: boolean;
  saveStatus: (status: Status) => void;
  saveNote: (notes: string, previous: string) => Promise<boolean>;
  saveDraft: (text: string, revision: string) => Promise<boolean>;
  write: () => void;
  recheck: () => void;
  running: boolean;
  reportAct: (action: "report" | "report-delete") => void;
}) {
  const [note, setNote] = useState<{ text: string; previous: string } | null>(null);
  const savedNotes = lead.notes || "";
  const notes = note?.text ?? savedNotes;
  const rawSite = known(lead.website);
  const website = publicLink(rawSite) || (/^[\da-z.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(rawSite) ? publicLink("https://" + rawSite) : undefined);
  const source = publicLink(lead.contact?.source);
  const osm = /^(node|way|relation)\/\d+$/.test(lead.osmId) ? "https://www.openstreetmap.org/" + lead.osmId : undefined;
  const lookup = lookupLinks(lead, campaign?.city);
  // Overture has no page for a company, only a point: Google Maps shows the company itself.
  const isPin = (url?: string) => Boolean(url?.startsWith("https://www.openstreetmap.org/?mlat="));
  const mobile = mobileUa(lead.contact?.kind === "phone" ? lead.contact.value : "") || mobileUa(lead.phone);
  // Outside Ukraine WhatsApp is the usual messenger; it needs the full international number.
  const foreignPhone = (lead.contact?.kind === "phone" ? lead.contact.value : lead.phone || "").split(/[;,/]/)[0].replace(/[^\d+]/g, "");
  const abroad = campaign && campaign.country !== "ua" && /^\+(?!380)\d{8,15}$/.test(foreignPhone) ? foreignPhone : "";
  return <article className="lf-lead">
    <div className="lf-lead-head"><span className={'lf-priority ' + lead.priority}>{priorities[lead.priority]}</span>
      {typeof lead.score === "number" && <span className={"lf-score " + (lead.score >= 75 ? "hot" : lead.score >= 50 ? "warm" : "cold")} title="Наскільки перспективний лід: причина звернутися, впевненість перевірки й наявність контакту">{lead.score}<small>/100</small></span>}
      <time dateTime={lead.checkedAt}>{dateLabel(lead.checkedAt)}</time></div>
    {lead.expiry && <div className="lf-expiry">{expiryLabel(lead.expiry)}</div>}
    {lead.status === "contacted" && (daysAgo(lead.statusAt) ?? 0) >= 3 && <div className="lf-remind">🔔 Написали {daysAgo(lead.statusAt)} дн. тому, відповіді ще немає — час нагадати про себе.</div>}
    <h3>{displayName(lead)}</h3>
    {displayName(lead) !== lead.name && <div className="lf-muted">На карті: «{lead.name}»</div>}
    <div className="lf-place"><MapPin size={15} /> {known(lead.address) || campaign?.city || "Адресу не вказано"}</div>
    {(lead.branches || 1) > 1 && <div className="lf-branches">Мережа · {pointsLabel(lead.branches || 1)} у радіусі пошуку</div>}
    <p className="lf-summary">{lead.summary}</p>
    {!!lead.gaps?.length && <div className="lf-gaps"><strong>Чого не вистачає на сайті</strong><ul>{lead.gaps.map((g, i) => <li key={i} className={g.strong ? "strong" : undefined}>{g.label}</li>)}</ul></div>}
    {lead.shot && (() => { const src = "/api/workspace?shot=" + encodeURIComponent(lead.id); return <details className="lf-shot"><summary>Як сайт виглядає на телефоні <ChevronDown size={15} /></summary>
      <a href={src} target="_blank" rel="noreferrer"><img src={src} loading="lazy" alt={"Знімок сайту " + lead.name + " на телефоні"} /></a>
      <p>Знімок з перевірки в браузері — можна показати клієнту.</p>
    </details>; })()}
    {!lead.contact && <div className="lf-lookup" aria-label="Знайти контакт компанії">
      <a className="lf-btn lf-small" href={lookup.google} target="_blank" rel="noreferrer"><Search /> Знайти телефон у Google</a>
      <a className="lf-btn lf-small" href={lookup.maps} target="_blank" rel="noreferrer"><MapPin /> Google Карти</a>
    </div>}
    {!mobile && abroad && <div className="lf-lookup" aria-label={"Написати компанії на " + abroad}>
      <a className="lf-btn lf-small" href={"https://wa.me/" + abroad.slice(1)} target="_blank" rel="noreferrer" title="Спрацює, якщо на цьому номері є WhatsApp"><MessageCircle /> WhatsApp</a>
      <a className="lf-btn lf-small" href={"tel:" + abroad}><Phone /> {abroad}</a>
    </div>}
    {mobile && <div className="lf-lookup" aria-label={"Написати компанії на " + mobile}>
      <a className="lf-btn lf-small" href={"viber://chat?number=" + encodeURIComponent(mobile)} title="Відкриється Viber на цьому пристрої"><MessageCircle /> Viber</a>
      <a className="lf-btn lf-small" href={"https://t.me/" + mobile} target="_blank" rel="noreferrer" title="Спрацює, якщо компанія є в Telegram і дозволяє знаходити себе за номером"><Send /> Telegram</a>
      <a className="lf-btn lf-small" href={"tel:" + mobile}><Phone /> {mobile}</a>
    </div>}
    {lead.suggestion && <p className="lf-suggestion"><strong>{lead.priority === "high" ? "Що запропонувати" : "Наступна дія"}</strong> {lead.suggestion}</p>}
    <div className="lf-tools"><button className="lf-btn lf-small" disabled={busy || running || campaign?.paused} title={running ? "Цей пошук зараз працює: дочекайтеся завершення" : "Перевірити сайт цієї компанії за поточними правилами"} onClick={recheck}><RefreshCw /> Перевірити ще раз</button></div>
    <ReportBox lead={lead} busy={busy} act={reportAct}/>
    <DraftBox lead={lead} sender={sender} busy={busy} drafting={drafting} write={write} save={saveDraft}/>
    <details><summary>Докази й контакти <ChevronDown size={15} /></summary>
      <div className="lf-proof"><strong>{confidenceNames[lead.confidence]}</strong>
        {lead.evidence.map((item, i) => <div key={i}>{publicLink(item.url) ? <a href={isPin(item.url) ? lookup.maps : publicLink(item.url)} target="_blank" rel="noreferrer">{item.label} <ExternalLink size={13}/></a> : item.label}</div>)}
        {!lead.evidence.length && <div>Підтверджених спостережень поки немає.</div>}
        {website && <div><a href={website} target="_blank" rel="noreferrer">Сайт компанії <ExternalLink size={13} /></a></div>}
        {osm && <div><a href={osm} target="_blank" rel="noreferrer">Картка в OpenStreetMap <ExternalLink size={13}/></a></div>}
        <div><a href={lookup.maps} target="_blank" rel="noreferrer">Знайти в Google Картах <ExternalLink size={13}/></a></div>
        {!!lead.branchAddresses?.length && <div>Інші точки мережі · {lead.branchAddresses.join("; ")}</div>}
        {known(lead.phone) && <div>Телефон · {lead.phone}</div>}
        {known(lead.email) && <div>Пошта · {lead.email}</div>}
        {lead.contact && <div>Контакт для звернення · {lead.contact.kind === "social" && publicLink(lead.contact.value) ? <a href={publicLink(lead.contact.value)} target="_blank" rel="noreferrer">написати в соцмережі ({new URL(lead.contact.value).hostname.replace(/^www\./, "")}) <ExternalLink size={13}/></a> : lead.contact.value} {source && !isPin(source) && <a href={source} target="_blank" rel="noreferrer">Джерело <ExternalLink size={13}/></a>}</div>}
        {!lead.contact && !known(lead.phone) && !known(lead.email) && <div>Публічний контакт поки не підтверджено.</div>}
      </div>
    </details>
    <div className="lf-status-row"><label>Мій статус<select aria-label={'Статус компанії ' + lead.name} value={lead.status} disabled={busy} onChange={e => saveStatus(e.target.value as Status)}>{Object.entries(statuses).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
      <details className="lf-note"><summary>Нотатка{lead.notes && <Check size={14}/>}</summary><label><span className="sr-only">Нотатка про компанію</span><textarea value={notes} disabled={busy} maxLength={1600} onChange={e => setNote({ text: e.target.value, previous: note?.previous ?? savedNotes })} /></label><div className="lf-tools"><button className="lf-btn lf-small" disabled={busy || !note || notes === savedNotes} onClick={async () => { if (note && await saveNote(note.text, note.previous)) setNote(null); }}>Зберегти нотатку</button>{note && <button className="lf-btn lf-small" disabled={busy} onClick={() => setNote(null)}>Скасувати правки</button>}</div></details>
    </div>
  </article>;
}

/** The messengers get the text through the clipboard; Telegram and mail can also open with it. */
function TodayItem({ pick, busy, running, written, skip, recheck }: { pick: TodayPick; busy: boolean; running: boolean; written: () => void; skip: () => void; recheck: () => void }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const text = edit ?? pick.text;
  const copy = async (after = "") => {
    try { await navigator.clipboard.writeText(text); setNote("Текст скопійовано." + after); } catch { setNote("Не вдалося скопіювати: виділіть текст і скопіюйте вручну."); }
  };
  return <li className="lf-today-item">
    <h3>{pick.name}</h3>
    <p className="lf-today-reason">{pick.reason}</p>
    {pick.stale && <p className="lf-today-stale">Перевіряли понад два тижні тому. <button disabled={busy || running} onClick={recheck}>{running ? "Перевіряємо…" : "Перевірити ще раз"}</button></p>}
    <label><span className="sr-only">Повідомлення для {pick.name}</span><textarea rows={6} maxLength={1500} value={text} onChange={e => { setEdit(e.target.value); setNote(""); }}/></label>
    <div className="lf-today-send">
      {pick.channel === "mobile" && <>
        <a className="lf-btn" href={"viber://chat?number=" + encodeURIComponent(pick.to)} onClick={() => void copy(" Вставте його в чат Viber.")}><MessageCircle size={16}/> Viber</a>
        <a className="lf-btn" href={"https://t.me/" + pick.to + "?text=" + encodeURIComponent(text)} target="_blank" rel="noreferrer" onClick={() => void copy(" Якщо чат порожній, вставте його.")}><Send size={16}/> Telegram</a>
      </>}
      {pick.channel === "social" && publicLink(pick.to) && <a className="lf-btn" href={publicLink(pick.to)} target="_blank" rel="noreferrer" onClick={() => void copy(" Вставте його в повідомлення.")}><MessageCircle size={16}/> Відкрити сторінку</a>}
      {pick.channel === "email" && <a className="lf-btn" href={"mailto:" + encodeURIComponent(pick.to) + "?subject=" + encodeURIComponent("Сайт «" + pick.name + "»") + "&body=" + encodeURIComponent(text)}><Mail size={16}/> Лист</a>}
      {(pick.channel === "mobile" || pick.channel === "phone") && <a className="lf-btn" href={"tel:" + pick.to.replace(/[^\d+]/g, "")}><Phone size={16}/> Подзвонити</a>}
      <button className="lf-btn" onClick={() => void copy()}><Copy size={16}/> Копіювати</button>
    </div>
    <p className="lf-today-note" role="status">{note}</p>
    <div className="lf-today-done"><button className="lf-btn lf-primary" disabled={busy} onClick={written}><Check size={16}/> {pick.channel === "phone" ? "Подзвонив" : "Написав"}</button>
      <button className="lf-btn" disabled={busy} onClick={skip}>Не підходить</button></div>
  </li>;
}

function TodayPanel({ today, busy, running, mark, recheck }: { today: Today; busy: boolean; running: (id: string) => boolean; mark: (id: string, status: Status) => Promise<boolean>; recheck: (id: string) => void }) {
  const [last, setLast] = useState<{ id: string; name: string; status: Status } | null>(null);
  const set = async (pick: TodayPick, status: Status) => { if (await mark(pick.id, status)) setLast({ id: pick.id, name: pick.name, status }); };
  const finished = today.done >= today.goal;
  return <section className="lf-panel lf-today" aria-labelledby="lf-today-title">
    <div className="lf-today-head"><h2 id="lf-today-title">Кому написати сьогодні</h2><p>{finished ? "На сьогодні все" : "Написано " + today.done + " з " + today.goal}</p></div>
    {last && <p className="lf-today-undo" role="status">«{last.name}»: {last.status === "contacted" ? "позначено як «Звернувся»" : "пропущено"}. <button disabled={busy} onClick={async () => { if (await mark(last.id, "new")) setLast(null); }}>Скасувати</button></p>}
    {today.picks.length > 0 ? <ol className="lf-today-list">{today.picks.map(p => <TodayItem key={p.id} pick={p} busy={busy} running={running(p.id)} written={() => void set(p, "contacted")} skip={() => void set(p, "skipped")} recheck={() => recheck(p.id)}/>)}</ol>
      : <p className="lf-today-empty">{finished ? "Завтра тут буде нова п'ятірка. Хто не відповість, про тих нагадаємо через 3 дні." : "Більше немає компаній із причиною написати й контактом. Додайте пошук в іншому місті або ніші."}</p>}
  </section>;
}

/** The contacts shown at the end of every client report and used to sign letters. */
function SenderPanel({ sender, busy, save }: { sender?: Sender | null; busy: boolean; save: (s: Sender, changed: string[]) => Promise<boolean> }) {
  const empty: Sender = { name: "", phone: "", email: "", telegram: "", site: "", priceWebsite: "", priceBooking: "" };
  const [changes, setChanges] = useState<Partial<Sender>>({});
  const form = { ...empty, ...sender, ...changes };
  const field = (key: keyof Sender, label: string, placeholder: string) =>
    <label key={key}>{label}<input value={form[key]} placeholder={placeholder} maxLength={key === "site" ? 200 : 80} disabled={busy} onChange={e => setChanges({ ...changes, [key]: e.target.value })} /></label>;
  return <details className="lf-access"><summary><UserRound size={15} /> Мої контакти для звітів <ChevronDown size={15} /></summary>
    <p>Їх побачить клієнт унизу звіту, ними ж підписуються листи.</p>
    {field("name", "Ім'я", "Богдан")}{field("phone", "Телефон", "+380…")}{field("telegram", "Telegram", "@username")}{field("email", "Пошта", "name@example.com")}{field("site", "Сайт-портфоліо", "https://…")}
    <p>Ціни підуть лише в листи. Порожнє поле — ціни в листі не буде.</p>
    {field("priceWebsite", "Ціна сайту", "від 8 000 грн")}{field("priceBooking", "Ціна онлайн-запису", "від 3 000 грн")}
    <button className="lf-btn lf-small" disabled={busy || !Object.keys(changes).length} onClick={async () => { if (await save(form, Object.keys(changes))) setChanges({}); }}>Зберегти контакти</button>
  </details>;
}

function AccessPanel({ busy, transfer, restore }: { busy: boolean; transfer: () => Promise<string | null>; restore: (code: string) => Promise<boolean> }) {
  const [code, setCode] = useState("");
  const [input, setInput] = useState("");
  const [confirm, setConfirm] = useState(false);
  return <details className="lf-access"><summary><KeyRound size={15} /> Доступ з іншого пристрою <ChevronDown size={15} /></summary>
    <p>Цей браузер має доступ до кабінету. Очищення cookie прибере доступ із цього браузера. Для входу з іншого пристрою отримайте тут одноразовий код і введіть його там протягом 10 хвилин.</p>
    <button className="lf-btn lf-small" disabled={busy} onClick={async () => { const value = await transfer(); if (value) setCode(value); }}>Отримати код</button>
    {code && <p className="lf-code"><code>{code}</code></p>}
    <label>Код з іншого пристрою<input autoComplete="off" value={input} onChange={e => { setInput(e.target.value); setConfirm(false); }} /></label>
    {confirm && <p>Цей браузер відкриє кабінет, з якого отримано код. Збережіть код поточного кабінету, якщо хочете повернутися до нього.</p>}
    <button className="lf-btn lf-small" disabled={busy || !input.trim()} onClick={async () => {
      if (!confirm) { setConfirm(true); return; }
      if (await restore(input.trim())) { setInput(""); setCode(""); setConfirm(false); }
    }}>{confirm ? "Підтвердити вхід" : "Увійти за кодом"}</button>
  </details>;
}

export default function Home() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [workspaceVersion, setWorkspaceVersion] = useState(0);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [selected, setSelected] = useState("");
  const [priority, setPriority] = useState<Priority | "all">("all");
  const [status, setStatus] = useState<Status | "all">("all");
  const [drafting, setDrafting] = useState("");
  const [showPublic, setShowPublic] = useState(false);
  const [showAnalytics, setShowAnalytics] = useState(false);
  const currentRequest = useRef(0);
  const locked = useRef(false);
  const read = useRef(false);

  const refresh = useCallback(async () => {
    if (locked.current || read.current) return;
    read.current = true;
    const id = ++currentRequest.current;
    try {
      const next = await api<Snapshot>();
      if (id === currentRequest.current) { setData(next); setError(""); }
    } catch (e) {
      if (id === currentRequest.current) setError(e instanceof Error ? e.message : "Не вдалося отримати дані.");
    } finally {
      read.current = false;
      if (id === currentRequest.current) setLoading(false);
    }
  }, []);
  const running = data?.campaigns.some(c => !c.paused && activePhases.includes(c.phase));
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh() sets state only after the server answers
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, running ? 4000 : 30000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [refresh, running]);

  async function mutate(action: Action) {
    if (locked.current) return false;
    locked.current = true; ++currentRequest.current; setMutating(true); setError("");
    try {
      const next = await api<Snapshot>(action);
      setData(next);
      if (action.action === "create") { setShowForm(false); setSelected(""); setPriority("all"); setStatus("all"); }
      if (action.action === "restore") setWorkspaceVersion(version => version + 1);
      if (action.action === "restore" || (action.action === "delete" && action.id === selected)) setSelected("");
      return true;
    } catch (e) { setError(e instanceof Error ? e.message : "Не вдалося зберегти зміни."); return false; }
    finally { locked.current = false; setMutating(false); setLoading(false); }
  }
  async function transfer() {
    if (locked.current) return null;
    locked.current = true; ++currentRequest.current; setMutating(true); setError("");
    try { return (await api<{ code: string }>({ action: "transfer" })).code; }
    catch (e) { setError(e instanceof Error ? e.message : "Не вдалося отримати код."); return null; }
    finally { locked.current = false; setMutating(false); }
  }
  const campaigns = data?.campaigns ?? [];
  const leads = data?.leads ?? [];
  // Public bodies are not clients: hidden unless asked for or already in work.
  const inSearch = leads.filter(l => !selected || l.campaignId === selected);
  const hiddenPublic = inSearch.filter(l => l.kind === "public" && l.status === "new").length;
  const scoped = inSearch.filter(l => showPublic || l.kind !== "public" || l.status !== "new");
  const byStatus = scoped.filter(l => status === "all" || l.status === status);
  const ranks: Record<Priority, number> = { high: 0, review: 1, low: 2 };
  const visible = byStatus.filter(l => priority === "all" || priority === l.priority).sort((a, b) => ranks[a.priority] - ranks[b.priority] || legacyScore(b) - legacyScore(a) || b.checkedAt.localeCompare(a.checkedAt));
  const chosen = campaigns.find(c => c.id === selected);
  const checkingSelection = chosen ? !chosen.paused && activePhases.includes(chosen.phase) : running;
  const formVisible = showForm || !campaigns.length;
  return <div className="lf-app">
    <header className="lf-header"><div className="lf-container lf-head-inner">
      <a href="/" className="lf-brand"><span><Radar size={22} /></span>Lead Finder</a>
      <nav aria-label="Навігація"><a href="/" aria-current="page">Кабінет</a><a href="/manual">Разовий пошук <ArrowUpRight size={14}/></a></nav>
    </div></header>
    <main className="lf-container lf-main">
      <div className="lf-title-row"><div><h1>Пошук клієнтів</h1><p>Задайте нішу та місто. Перевірки продовжаться, коли ви закриєте сайт.</p></div><div className="lf-tools"><button className="lf-btn" aria-pressed={showAnalytics} disabled={!data} onClick={() => setShowAnalytics(v => !v)}><BarChart3 size={15}/> Аналітика</button><button className="lf-btn" disabled={mutating || loading} onClick={() => void refresh()}><RefreshCw size={15}/> Оновити</button></div></div>
      {showAnalytics && data && <><AnalyticsPanel data={data}/><UsagePanel data={data}/></>}
      {data?.today && leads.length > 0 && <TodayPanel today={data.today} busy={mutating}
        running={id => campaigns.some(c => c.id === leads.find(l => l.id === id)?.campaignId && !c.paused && [...activePhases, "retry"].includes(c.phase))}
        mark={(id, value) => mutate({ action: "status", id, status: value })}
        recheck={id => void mutate({ action: "recheck", id: leads.find(l => l.id === id)?.campaignId, lead: id })}/>}
      <div className="lf-metrics" aria-label="Зведення кабінету">
        <div><span><CalendarClock /> Збережені пошуки</span><strong>{data ? campaigns.length : "—"}</strong></div>
        <div><span><ClipboardList /> Компанії в кабінеті</span><strong>{data ? leads.length : "—"}</strong></div>
        <div><span><Activity /> Високий пріоритет</span><strong>{data ? leads.filter(l => l.priority === "high").length : "—"}</strong></div>
      </div>
      {error && <div className="lf-error" role="alert"><span>{error}</span><button onClick={() => void refresh()}>Повторити</button></div>}
      {leads.length > 0 && <a className="lf-skip" href="#lf-results-title">До списку компаній ({leads.length})</a>}
      <div className="lf-columns">
        <aside className="lf-sidebar"><section className="lf-panel">
          <div className="lf-panel-head"><div><h2>Мої пошуки</h2>{data && <p className="lf-limit">До {data.limits.perRun} компаній за запуск · {campaigns.length}/{data.limits.campaigns} пошуків</p>}</div>{campaigns.length > 0 && <button className="lf-icon-btn" aria-label={showForm ? "Закрити форму пошуку" : "Додати пошук"} title={showForm ? "Закрити" : "Додати пошук"} disabled={!showForm && !!data && campaigns.length >= data.limits.campaigns} onClick={() => setShowForm(!showForm)}>{showForm ? <X size={18}/> : <Plus size={18}/>}</button>}</div>
          {formVisible && <SearchForm onCreate={form => void mutate({ action: "create", ...form })} busy={mutating || !data}/>}
          {campaigns.length > 0 && <div className="lf-campaigns">
            <button className={'lf-all ' + (!selected ? "selected" : "")} onClick={() => setSelected("")} aria-pressed={!selected}>Усі пошуки <span>{campaigns.length}</span></button>
            {campaigns.map(c => <CampaignItem key={c.id} item={c} cards={leads.filter(l => l.campaignId === c.id).length} perRun={data?.limits.perRun ?? 12} perSearch={data?.limits.perSearch ?? 120} selected={selected === c.id} select={() => setSelected(c.id)} busy={mutating} act={action => void mutate({ action, id: c.id })} setCadence={cadence => void mutate({ action: "cadence", id: c.id, cadence })} />)}
          </div>}
        </section>{data && <SenderPanel key={workspaceVersion} sender={data.sender} busy={mutating} save={(sender, changed) => mutate({ action: "settings", sender, changed })}/>}{data && <AccessPanel busy={mutating} transfer={transfer} restore={code => mutate({ action: "restore", code })}/>}</aside>
        <section className="lf-panel lf-results" aria-labelledby="lf-results-title">
          <div className="lf-panel-head"><div><h2 id="lf-results-title">Компанії <span className="lf-count">{scoped.length}</span></h2>{chosen && <p>{chosen.query} · {chosen.city}</p>}</div><a className="lf-btn lf-small" href={"/api/workspace?export=csv" + (selected ? "&campaign=" + encodeURIComponent(selected) : "")} download title="Завантажити таблицю для Excel або Google Таблиць"><Download size={15}/> Таблиця</a><label className="lf-status-filter"><ListFilter size={16}/><span className="sr-only">Фільтр за статусом</span><select value={status} onChange={e => setStatus(e.target.value as Status | "all")}><option value="all">Усі статуси</option>{Object.entries(statuses).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label></div>
          <div className="lf-tabs" aria-label="Пріоритет компаній">{(["all", "high", "review", "low"] as const).map(id => <button key={id} aria-pressed={priority === id} onClick={() => setPriority(id)}>{id === "all" ? "Усі" : id === "high" ? "Високий" : id === "review" ? "Уточнити" : "Низький"} <span>{id === "all" ? byStatus.length : byStatus.filter(l => l.priority === id).length}</span></button>)}{hiddenPublic > 0 && <button aria-pressed={showPublic} onClick={() => setShowPublic(v => !v)}>{showPublic ? "Сховати" : "Показати"} держустанови <span>{hiddenPublic}</span></button>}</div>
          {visible.length ? <div className="lf-lead-list">{visible.map(l => <LeadCard key={l.id} lead={l} sender={data?.sender} campaign={campaigns.find(c => c.id === l.campaignId)} busy={mutating} drafting={drafting === l.id} running={campaigns.some(c => c.id === l.campaignId && !c.paused && [...activePhases, "retry"].includes(c.phase))} recheck={() => void mutate({ action: "recheck", id: l.campaignId, lead: l.id })} write={() => { setDrafting(l.id); void mutate({ action: "draft", id: l.id, revision: l.draft?.revision ?? l.draft?.at }).finally(() => setDrafting("")); }} reportAct={action => void mutate({ action, id: l.id, previousToken: l.report?.token ?? null })} saveStatus={value => void mutate({ action: "status", id: l.id, status: value })} saveNote={(notes, previous) => mutate({ action: "note", id: l.id, notes, previous })} saveDraft={(text, revision) => mutate({ action: "draft-save", id: l.id, text, revision })}/>)}</div> :
            <div className="lf-empty" aria-live="polite"><span className="lf-empty-icon">{loading || checkingSelection ? <LoaderCircle className="animate-spin"/> : <Search/>}</span>
              <h3>{loading ? "Відкриваємо кабінет" : !data ? "Не вдалося відкрити кабінет" : scoped.length ? "За цими фільтрами компаній немає" : checkingSelection ? "Пошук триває" : campaigns.length ? "Для цього пошуку ще немає компаній" : "Тут з’являться знайдені компанії"}</h3>
              <p>{loading ? "Завантажуємо збережені пошуки та результати." : !data ? "Спробуйте оновити дані." : scoped.length ? "Змініть пріоритет або статус, щоб побачити інші результати." : checkingSelection ? "Результати з’являтимуться в міру перевірки сайтів." : campaigns.length ? "Стан останньої перевірки вказано в картці пошуку." : "Створіть перший пошук. У кожній картці будуть висновок перевірки, його джерела та статус роботи."}</p>
              {scoped.length > 0 && <button className="lf-btn lf-small" onClick={() => { setPriority("all"); setStatus("all"); }}>Скинути фільтри</button>}
            </div>}
          <details className="lf-ranking"><summary><CircleHelp size={16}/> Як визначається пріоритет <ChevronDown size={15}/></summary><p>Високий пріоритет — це 70 балів і більше, підтверджена причина й контакт. Спершу йдуть домени, що зникли, прострочені або спливають за тиждень, і сайти, які не відкрилися з двох різних серверів. Компанії без сайту стають високими лише після пошуку в Google, доти вони в «Уточнити». Домен, що спливає протягом місяця, — привід дружньо нагадати, тому він в «Уточнити». Лише повільний сайт або відсутність онлайн-запису — не привід, а доповнення. Державні установи приховано.</p></details>
        </section>
      </div>
    </main><footer className="lf-foot"><div className="lf-container">Lead Finder <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a></div></footer>
  </div>;
}
