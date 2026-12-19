import { httpFailure } from "../src/lib/failures.ts";

// What the service spends: a shared daily budget per paid/limited resource, and a per-workspace
// ledger that turns real usage into a cost estimate.
const DAY = 86_400_000;
const KEEP_DAYS = 90;

// Calls per UTC day for the whole service. Every attempt that reaches a provider takes a unit.
// "manual" is the one-off search page; "probe" is the browser check on the VPS.
export const SEARCHES_PER_DAY = 120;
export const BUDGETS = { manual: 500, probe: 1500, pagespeed: 1500, ai: 400, reach: 1500, websearch: 150 };
export const RESOURCES = ["search", "site", "probe", "pagespeed", "ai", "reach", "websearch"];

/**
 * Reserve -> work -> settle. Lives in the single "budget" object; every method is synchronous,
 * so parallel callers can never push a counter past its limit.
 * A reservation that is never settled (crash, lost answer) stays counted: the provider may have done the work.
 */
export class Budget {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget_days (day INTEGER NOT NULL, resource TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY (day, resource))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget_ops (op TEXT PRIMARY KEY, day INTEGER NOT NULL, resource TEXT NOT NULL, state TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS budget_ops_day ON budget_ops (day)");
  }
  used(day, resource) {
    return this.sql.exec("SELECT used FROM budget_days WHERE day=? AND resource=?", day, resource).toArray()[0]?.used || 0;
  }
  add(day, resource, n) {
    this.sql.exec(
      "INSERT INTO budget_days VALUES(?,?,?) ON CONFLICT(day, resource) DO UPDATE SET used=MAX(0, used+?)",
      day, resource, Math.max(0, n), n,
    );
  }
  reserve(resource, op, now = Date.now()) {
    const limit = Object.hasOwn(BUDGETS, resource) ? BUDGETS[resource] : 0;
    if (!limit || typeof op !== "string" || !op || op.length > 200) return null;
    const day = Math.floor(now / DAY);
    const resetAt = (day + 1) * DAY;
    return this.store.transactionSync(() => {
      const known = this.sql.exec("SELECT resource, state FROM budget_ops WHERE op=?", op).toArray()[0];
      if (known && known.resource !== resource) return null;
      // The same reservation asked again (its answer was lost): already counted.
      if (known && known.state !== "released") return { ok: true, repeat: true, limit, resetAt };
      const used = this.used(day, resource);
      if (used >= limit) return { ok: false, limit, resetAt };
      if (!used) {
        this.sql.exec("DELETE FROM budget_ops WHERE day<?", day - 1);
        this.sql.exec("DELETE FROM budget_days WHERE day<?", day - KEEP_DAYS);
      }
      this.sql.exec("INSERT OR REPLACE INTO budget_ops VALUES(?,?,?,'held')", op, day, resource);
      this.add(day, resource, 1);
      return { ok: true, limit, resetAt };
    });
  }
  /** "used" keeps the unit, "released" gives it back. Only the first answer counts. */
  settle(op, outcome) {
    if (typeof op !== "string" || !["used", "released"].includes(outcome)) return false;
    this.store.transactionSync(() => {
      const known = this.sql.exec("SELECT day, resource, state FROM budget_ops WHERE op=?", op).toArray()[0];
      if (known?.state !== "held") return;
      this.sql.exec("UPDATE budget_ops SET state=? WHERE op=?", outcome, op);
      if (outcome === "released") this.add(known.day, known.resource, -1);
    });
    return true;
  }
}

/**
 * Workspace side of the budget. Searches keep the counter the live release already uses ("admission" /budget),
 * so updates and rollbacks never reset it. Newer limits live in their own "budget" object: it never ran older
 * code, so it understands every request even while other objects are still being updated.
 */
export function budgetClient(namespace) {
  const send = (name, path, payload) =>
    namespace.getByName(name).fetch("https://internal" + path, { method: "POST", ...(payload && { body: JSON.stringify(payload) }) });
  return {
    reserve: async (resource, op) => {
      const result = resource === "search" ? await send("admission", "/budget") : await send("budget", "/reserve", { resource, op });
      if (!result.ok && result.status !== 429) throw httpFailure("budget", result);
      return result.json().then((grant) => ({ ...grant, ok: result.ok }));
    },
    settle: async (op, outcome) => {
      // The shared search counter knows no operations, so every started search stays counted.
      if (op.startsWith("search:")) return;
      const result = await send("budget", "/settle", { op, outcome });
      if (!result.ok) throw httpFailure("budget", result);
    },
  };
}

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/** Daily totals per search and resource, kept in the owner's own workspace. No addresses or names. */
export class Ledger {
  constructor(sql) {
    this.sql = sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS usage (day INTEGER NOT NULL, campaign TEXT NOT NULL, resource TEXT NOT NULL, " +
      "calls INTEGER NOT NULL, failed INTEGER NOT NULL, refused INTEGER NOT NULL, denied INTEGER NOT NULL, " +
      "ms INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, measured INTEGER NOT NULL, unfinished INTEGER NOT NULL, " +
      "PRIMARY KEY (day, campaign, resource))",
    );
  }
  add(day, campaign, resource, d) {
    this.sql.exec(
      "INSERT INTO usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(day, campaign, resource) DO UPDATE SET " +
      "calls=calls+excluded.calls, failed=failed+excluded.failed, refused=refused+excluded.refused, denied=denied+excluded.denied, " +
      "ms=ms+excluded.ms, input=input+excluded.input, output=output+excluded.output, measured=measured+excluded.measured, unfinished=unfinished+excluded.unfinished",
      day, campaign, resource, d.calls || 0, d.failed || 0, d.refused || 0, d.denied || 0, d.ms || 0, d.input || 0, d.output || 0, d.measured || 0, d.unfinished || 0,
    );
  }
  /** Our own daily budget said no: nothing was sent. */
  denied(campaign, resource, now = Date.now()) {
    this.add(Math.floor(now / DAY), campaign, resource, { denied: 1 });
  }
  /**
   * Written before the call as a failed one, so work cut off by a restart is not lost from the books.
   * The returned function corrects it: "ok" | "failed" (work may have been done, so it costs) | "refused" (the provider did nothing).
   */
  begin(campaign, resource, now = Date.now()) {
    const day = Math.floor(now / DAY);
    this.sql.exec("DELETE FROM usage WHERE day<?", day - KEEP_DAYS);
    this.add(day, campaign, resource, { calls: 1, failed: 1, unfinished: 1 });
    return (outcome, { ms = 0, tokens } = {}) => {
      if (outcome === "refused") return this.add(day, campaign, resource, { calls: -1, failed: -1, refused: 1, unfinished: -1 });
      const input = count(tokens?.input_tokens), output = count(tokens?.output_tokens);
      this.add(day, campaign, resource, {
        unfinished: -1, failed: outcome === "ok" ? -1 : 0, ms: Math.max(0, Math.round(ms)), input, output, measured: input || output ? 1 : 0,
      });
    };
  }
  report(rates, now = Date.now(), days = 30) {
    const rows = this.sql.exec(
      "SELECT campaign, resource, SUM(calls) AS calls, SUM(failed) AS failed, SUM(refused) AS refused, SUM(denied) AS denied, " +
      "SUM(ms) AS ms, SUM(input) AS input, SUM(output) AS output, SUM(measured) AS measured, SUM(unfinished) AS unfinished FROM usage WHERE day>? GROUP BY campaign, resource",
      Math.floor(now / DAY) - days,
    ).toArray();
    const fields = ["calls", "failed", "refused", "denied", "ms", "input", "output", "measured", "unfinished"];
    const totals = new Map(), campaigns = new Map(), missing = new Set();
    for (const row of rows) {
      const total = totals.get(row.resource) || { resource: row.resource, ...Object.fromEntries(fields.map((f) => [f, 0])) };
      for (const f of fields) total[f] += row[f];
      totals.set(row.resource, total);
      if (!rates) continue;
      const { amount, complete } = costOf(row, rates[row.resource]);
      total.cost = (total.cost || 0) + amount;
      const own = campaigns.get(row.campaign) || { amount: 0, complete: true };
      campaigns.set(row.campaign, { amount: own.amount + amount, complete: own.complete && complete });
      if (!complete) missing.add(row.resource);
    }
    const resources = RESOURCES.filter((r) => totals.has(r)).map((r) => totals.get(r));
    return {
      days, resources,
      cost: rates ? {
        currency: rates.currency,
        total: resources.reduce((sum, r) => sum + r.cost, 0),
        // Resources whose price or token count is unknown: the total is a lower bound.
        missing: [...missing],
        campaigns: Object.fromEntries(campaigns),
      } : null,
    };
  }
}

export function costOf(row, rate) {
  if (!row.calls) return { amount: 0, complete: true };
  if (!rate) return { amount: 0, complete: false };
  const perToken = rate.inputMTok || rate.outputMTok;
  return {
    amount: row.calls * (rate.call || 0) + (row.ms / 1000) * (rate.second || 0) +
      (row.input * (rate.inputMTok || 0) + row.output * (rate.outputMTok || 0)) / 1_000_000,
    // The length of a call cut off by a restart is unknown.
    complete: (!perToken || row.measured >= row.calls) && !(rate.second && row.unfinished),
  };
}

/**
 * COST_RATES (a plain, non-secret variable), e.g.
 * {"currency":"USD","search":{"call":0},"site":{"second":0.0000016},"probe":{"second":0.0001},"ai":{"inputMTok":2,"outputMTok":10}}
 * Unset or malformed -> null: usage is still counted, money is shown as unknown rather than invented.
 */
export function parseRates(text) {
  if (!text) return null;
  try {
    const raw = JSON.parse(text);
    if (!/^[A-Z]{3}$/.test(raw?.currency)) throw new Error("currency");
    const rates = { currency: raw.currency };
    for (const [resource, rate] of Object.entries(raw)) {
      if (resource === "currency") continue;
      if (!RESOURCES.includes(resource) || !rate || typeof rate !== "object") throw new Error(resource);
      for (const [unit, price] of Object.entries(rate))
        if (!["call", "second", "inputMTok", "outputMTok"].includes(unit) || !Number.isFinite(price) || price < 0)
          throw new Error(resource + "." + unit);
      rates[resource] = { ...rate };
    }
    return rates;
  } catch (error) {
    console.error("[usage] COST_RATES ignored:", error instanceof Error ? error.message : "invalid");
    return null;
  }
}
