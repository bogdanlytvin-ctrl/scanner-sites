import { SourceError } from "./failures";

type Stub = { fetch: (url: string, init: RequestInit) => Promise<Response> };
export type BudgetNamespace = { getByName: (name: string) => Stub };

async function binding(): Promise<BudgetNamespace | undefined> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    return (getCloudflareContext().env as { WORKSPACES?: BudgetNamespace }).WORKSPACES;
  } catch { return undefined; /* A standalone Next.js server has no Cloudflare bindings. */ }
}

/**
 * Takes one unit of the service-wide daily budget for a public one-off route and returns a way to give it back.
 * Throws a quota SourceError when the day is used up, a temporary one when the counter cannot be reached.
 */
export async function reserveShared(resource: "manual" | "pagespeed", namespace?: BudgetNamespace): Promise<() => Promise<void>> {
  const ns = namespace ?? await binding();
  if (!ns) return async () => {};
  const op = resource + ":" + crypto.randomUUID();
  const send = (path: string, payload: unknown) =>
    ns.getByName("budget").fetch("https://internal" + path, { method: "POST", body: JSON.stringify(payload) });
  const answer = await send("/reserve", { resource, op }).catch(() => null);
  const grant = await answer?.json().catch(() => null) as { ok?: boolean; resetAt?: number } | null;
  if (answer?.status === 429)
    throw new SourceError("Денний ліміт сервісу вичерпано. Спробуйте завтра.", {
      kind: "quota", source: "budget", unspent: true, retryAfterMs: Math.max(1000, (grant?.resetAt ?? 0) - Date.now()),
    });
  if (!answer?.ok || grant?.ok !== true)
    throw new SourceError("Сервіс тимчасово недоступний. Спробуйте за хвилину.", { kind: "temporary", source: "budget", unspent: true });
  // An unconfirmed release only leaves the unit counted.
  return async () => { await send("/settle", { op, outcome: "released" }).catch(() => null); };
}
