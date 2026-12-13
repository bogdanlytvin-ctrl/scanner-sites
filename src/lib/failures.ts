// One vocabulary for everything that can go wrong with an outside service, so a retry is
// scheduled only when it can help.
//   temporary - timeout, network, 5xx: try again soon
//   quota     - the provider (or our own daily budget) said "too many": wait as long as asked
//   input     - the user's data is wrong (no such city): repeating changes nothing
//   permanent - rejected request or bad settings: repeating changes nothing
export type FailureKind = "temporary" | "quota" | "input" | "permanent";

type Details = { kind: FailureKind; source?: string; status?: number; retryAfterMs?: number; unspent?: boolean };

const KINDS = new Set<unknown>(["temporary", "quota", "input", "permanent"]);
const MINUTE = 60_000;
const MAX_WAIT = 24 * 60 * MINUTE;

export class SourceError extends Error {
  kind: FailureKind;
  source?: string;
  status?: number;
  retryAfterMs?: number;
  /** The provider certainly did no work, so a reserved unit may be given back. */
  unspent: boolean;
  constructor(message: string, details: Details) {
    super(message);
    this.name = "SourceError";
    this.kind = details.kind;
    this.source = details.source;
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
    this.unspent = details.unspent === true;
  }
}

/** Retry-After is either seconds or an HTTP date. Nonsense is ignored, a huge value is capped at a day. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const text = (value || "").trim();
  if (!text) return undefined;
  const wait = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(wait) && wait >= 0 ? Math.min(wait, MAX_WAIT) : undefined;
}

// Refused before any work was done. 408 and every 5xx are ambiguous and count as spent.
const REFUSED = new Set([400, 401, 403, 404, 413, 429]);

/** Describe a non-2xx answer. `limited` lists extra statuses this provider uses for rate limiting. */
export function httpFailure(source: string, response: Response, limited: number[] = []): SourceError {
  const { status } = response;
  const kind: FailureKind = status === 429 || limited.includes(status) ? "quota"
    : status === 408 || status === 425 || status >= 500 || status < 400 ? "temporary" : "permanent";
  return new SourceError(`${source}: HTTP ${status}`, {
    kind, source, status, unspent: REFUSED.has(status),
    retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
  });
}

/** Anything thrown -> a SourceError. Unknown errors (timeouts, dropped connections) are temporary; callers bound the attempts. */
export function classify(error: unknown, source?: string): SourceError {
  // Checked by shape: the class may be loaded twice in different bundles.
  if (error instanceof Error && KINDS.has((error as SourceError).kind)) return error as SourceError;
  const message = error instanceof Error ? error.message : String(error);
  return new SourceError(message, { kind: "temporary", source });
}

/** Several services failed for one request: what does that mean for the request as a whole? */
export function combineFailures(message: string, source: string, errors: unknown[]): SourceError {
  const all = errors.map(error => classify(error));
  const every = (kind: FailureKind) => all.length > 0 && all.every(f => f.kind === kind);
  const kind: FailureKind = every("permanent") ? "permanent" : every("quota") ? "quota" : "temporary";
  // The next attempt asks all of them again, so it has to respect the longest wait.
  const waits = all.map(f => f.retryAfterMs).filter(ms => ms !== undefined);
  return new SourceError(message, { kind, source, retryAfterMs: waits.length ? Math.max(...waits) : undefined });
}

/** 5, 10, 20… minutes plus up to 20% of jitter, never earlier than the provider asked. */
export function retryDelay(attempt: number, retryAfterMs = 0, random = Math.random): number {
  const step = 5 * MINUTE * 2 ** (Math.max(1, attempt) - 1);
  return Math.min(MAX_WAIT, Math.round(Math.max(step, retryAfterMs) * (1 + random() * 0.2)));
}
