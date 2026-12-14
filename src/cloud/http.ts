import { resolveKey, RobloxError, type RobloxEnv } from "../control/roblox.js";

/**
 * One Open Cloud request with the hub's key: the permission it needs named on a 401/403, the key
 * scrubbed from every message, a 404 kept apart (often "nothing there", not a failure).
 */
export interface CloudAnswer {
  status: number;
  headers: Headers;
  text: string;
  json?: any;
}

/**
 * What Roblox said with a refusal: its HTTP status, retry-after in seconds, and its rate limit
 * headers. `network` instead of a status: the request got no answer at all, "failed" (the
 * connection reset or closed, live 08/12/26: ECONNRESET, "other side closed", "fetch failed") or
 * "timeout" (no answer in the request's time)
 */
export interface HttpDetail {
  status?: number;
  retryAfter?: number;
  limits?: Record<string, string>;
  network?: "failed" | "timeout";
}

/**
 * Roblox's answer was an HTTP error. It carries the status, the retry-after and the rate limit
 * headers, so a caller can tell a timeout worth one retry from a refusal, and the hub can pass them
 * on to the CLI (`httpDetail`)
 */
export class RobloxHttpError extends RobloxError {
  status?: number;
  retryAfter?: number;
  limits?: Record<string, string>;
  network?: "failed" | "timeout";
  constructor(message: string, detail: HttpDetail = {}) {
    super(message);
    if (detail.status !== undefined) this.status = detail.status;
    if (detail.retryAfter !== undefined) this.retryAfter = detail.retryAfter;
    if (detail.limits !== undefined) this.limits = detail.limits;
    if (detail.network !== undefined) this.network = detail.network;
  }
}

/**
 * The request got no answer at all (see HttpDetail.network), timeout or not. A hub older than the
 * `network` field sent only the message: its "Roblox did not answer (...)" is read the same
 */
export function networkFailure(error: unknown): "failed" | "timeout" | undefined {
  if (error instanceof RobloxHttpError && error.network) return error.network;
  if (error instanceof Error && !(error instanceof RobloxHttpError && error.status !== undefined) && /: Roblox did not answer \(/.test(error.message)) {
    return /\(no answer in time\)/.test(error.message) ? "timeout" : "failed";
  }
  return undefined;
}

/** The fields of a RobloxHttpError worth sending on (nothing for any other error) */
export function httpDetail(error: unknown): HttpDetail {
  if (!(error instanceof RobloxHttpError)) return {};
  return {
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}),
    ...(error.limits !== undefined ? { limits: error.limits } : {}),
    ...(error.network !== undefined ? { network: error.network } : {}),
  };
}

/** The seconds a retry-after header asks to wait, when it names some */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const after = Number(headers.get("retry-after"));
  return Number.isFinite(after) && after > 0 ? after : undefined;
}

/** The rate limit headers Roblox sent (any x-ratelimit-* and retry-after), for measuring the limit */
export function rateLimitHeaders(headers: Headers): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (/ratelimit|retry-after/i.test(name)) out[name.toLowerCase()] = value;
  });
  return Object.keys(out).length ? out : undefined;
}

export async function cloudRequest(
  env: RobloxEnv,
  request: { method?: string; url: string; what: string; permission: string; body?: string; headers?: Record<string, string>; allow404?: boolean; timeoutMs?: number },
): Promise<CloudAnswer> {
  const { key, scrub } = await resolveKey(env, request.permission);
  let response: Response;
  try {
    response = await env.fetch(request.url, {
      method: request.method ?? "GET",
      headers: { "x-api-key": key, Accept: "application/json", ...(request.body !== undefined ? { "content-type": "application/json" } : {}), ...request.headers },
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
    });
  } catch (error) {
    const e = error as Error;
    const timeout = e.name === "TimeoutError";
    // An error with no status: `network` lets a read-only caller tell it from a refusal (one retry)
    throw new RobloxHttpError(`${request.what}: Roblox did not answer (${scrub(timeout ? "no answer in time" : ((e.cause as Error)?.message ?? e.message))})`, { network: timeout ? "timeout" : "failed" });
  }
  // A body that fails to arrive (a timeout or reset after the headers) is a network failure, never an empty answer
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    const e = error as Error;
    const timeout = e.name === "TimeoutError";
    throw new RobloxHttpError(
      `${request.what}: Roblox's answer did not arrive whole (${scrub(e.message)})`,
      { network: timeout ? "timeout" : "failed" },
    );
  }
  const text = scrub(raw);
  // Every refusal carries its status and the limit headers: read before the message is built
  const detail: HttpDetail = { status: response.status };
  const after = retryAfterSeconds(response.headers);
  if (after !== undefined) detail.retryAfter = after;
  const limits = rateLimitHeaders(response.headers);
  if (limits) detail.limits = limits;
  if (response.status === 401 || response.status === 403) {
    throw new RobloxHttpError(`${request.what}: Roblox refused the key (HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}). It needs ${request.permission}, for this experience: the user adds it to the key in the Creator Hub (Open Cloud, API Keys)`, detail);
  }
  if (response.status === 404 && request.allow404) return { status: 404, headers: response.headers, text };
  if (response.status === 404) throw new RobloxHttpError(`${request.what}: not found (404)`, detail);
  if (response.status === 429) throw new RobloxHttpError(`${request.what}: Roblox's rate limit (HTTP 429): ${after !== undefined ? `try again in ${after} s` : "wait a little and try again"}`, detail);
  if (!response.ok) throw new RobloxHttpError(`${request.what}: HTTP ${response.status} ${text.slice(0, 300)}`, detail);
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // a value that is not JSON (a DataStore string, a text answer)
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** A whole number id from the caller, for a URL */
export function wholeId(raw: unknown, what: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new RobloxError(`${what} must be a whole number above 0`);
  return n;
}

/** A name for a URL or a query: present, not too long, no control characters */
export function nameArg(raw: unknown, what: string, max = 200): string {
  if (typeof raw !== "string" || !raw.length) throw new RobloxError(`${what} is required`);
  if (raw.length > max) throw new RobloxError(`${what} is at most ${max} characters`);
  if (/[\u0000-\u001f]/.test(raw)) throw new RobloxError(`${what} has a control character`);
  return raw;
}

/** What the approval window holds at most: a write that changes more is done in parts */
export const DIALOG_MAX_CHANGES = 2000;
export const DIALOG_MAX_CHARS = 400_000;

/**
 * A write's changes as the approval window shows them: every one, whole, in the window itself
 * (it scrolls). More than the window can hold is refused, never cut: nothing approved goes unseen.
 */
export function changesForDialog(before: unknown, after: unknown): string {
  // A character budget too: building stops once the window could not hold it anyway
  const budget = { left: DIALOG_MAX_CHARS + 1 };
  const all = changedPaths(before, after, "", [], DIALOG_MAX_CHANGES + 1, Number.MAX_SAFE_INTEGER, budget);
  if (!all.length) return "Nothing changes: the value is the same.";
  const text = `What changes (${all.length}):\n${all.map((c) => `  ${c}`).join("\n")}`;
  if (all.length > DIALOG_MAX_CHANGES || text.length > DIALOG_MAX_CHARS || budget.left <= 0) {
    throw new RobloxError(`this write changes more than the approval window can show whole (${all.length > DIALOG_MAX_CHANGES ? `over ${DIALOG_MAX_CHANGES} fields` : `${text.length} characters`}): split it into smaller writes`);
  }
  return text;
}

/** The dot paths whose values differ between two JSON values, for a write's question */
export function changedPaths(before: unknown, after: unknown, prefix = "", out: string[] = [], max = 25, valueChars = 60, budget = { left: Number.MAX_SAFE_INTEGER }): string[] {
  if (out.length >= max || budget.left <= 0) return out;
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before as object), ...Object.keys(after as object)]);
    // A key that is not a plain name is quoted with its escapes: a line break in a key never
    // makes a fake line in the approval window
    for (const k of [...keys].sort()) {
      const segment = /^[\w$-]+$/.test(k) ? k : JSON.stringify(k);
      changedPaths((before as any)[k], (after as any)[k], prefix ? `${prefix}.${segment}` : segment, out, max, valueChars, budget);
    }
    return out;
  }
  const a = JSON.stringify(before);
  const b = JSON.stringify(after);
  if (a !== b) {
    const show = (v: string | undefined) => (v === undefined ? "(none)" : v.slice(0, valueChars));
    const line = `${prefix || "(the whole value)"}: ${show(a)} -> ${show(b)}`;
    budget.left -= line.length;
    out.push(line);
  }
  return out;
}
