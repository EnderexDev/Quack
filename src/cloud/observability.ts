import { RobloxError, type RobloxEnv } from "../control/roblox.js";
import { cloudRequest, rateLimitHeaders, RobloxHttpError } from "./http.js";
import type { CloudOp } from "./ops.js";

/**
 * Observability (read-only): the live game's play sessions (who crashed, low fps, high memory, on
 * which version and device), the places and versions they were played in, a session's client log
 * and a game server's log. Every field name, enum and limit below comes from Roblox's
 * creator-docs openapi.json, tag Observability (read 08/12/26), not from the guides' prose.
 *
 * Nothing here writes. Every argument is checked before it goes into a URL or a body: the hub
 * runs these for any local program, so a job id or a session id that could walk to another path
 * never leaves the hub.
 */

const SESSIONS_HOST = "https://apis.roblox.com/universe-session-metadata-service/v1";
const SERVERS_HOST = "https://apis.roblox.com/server-management/v1";

/**
 * The key's permission these routes need: `universe:read`, as the openapi says. Measured live on
 * 08/12/26 against the Anime Astral: a key with universe:read and nothing of
 * universe-session-metadata-service reads all four routes (the guide's QueryPlaySessions is not checked)
 */
export const OBSERVABILITY_SCOPE = "universe:read";

/** The statuses worth one more try (5 of 45 live log reads answered 504 and passed on a retry, 08/12/26) */
const RETRY_STATUSES = [502, 503, 504];
export const isRetryStatus = (status: number | undefined) => status !== undefined && RETRY_STATUSES.includes(status);
/** The wait before that one retry, unless Roblox's retry-after asks for longer (up to RETRY_WAIT_MAX_MS) */
export const RETRY_WAIT_MS = 1000;
const RETRY_WAIT_MAX_MS = 10_000;

/** Sessions whose log one sampled search reads at most: one request each, and the log routes allow 100 a minute */
export const SESSION_SAMPLE_MAX = 20;

/** The longest window the session query accepts, and how far back it reaches */
export const WINDOW_DAYS_MAX = 31;
/** Values one list filter takes at most */
export const LIST_MAX = 100;
/** totalCount stops here: 10,000 means 10,000 or more */
export const TOTAL_CAP = 10_000;
/** Sessions one query answers at most (no paging) */
export const QUERY_MAX = 500;
/** Log lines one page holds at most, and the pages one call reads at most */
const LOG_PAGE_MAX = 100;
const LOG_PAGES_MAX = 10;

const DAY_MS = 24 * 3600 * 1000;

export const PLATFORMS = ["Phone", "Tablet", "Computer", "Console", "VR", "TV", "Web"] as const;
export const OPERATING_SYSTEMS = ["Unknown", "Android", "iOS", "Windows", "OSX", "Xbox", "PlayStation"] as const;
export const EXIT_REASONS = ["Crashed", "Ended", "Active"] as const;
/** Output (0), Info (1), Warning (2), Error (3) */
export const SEVERITIES = { output: 0, info: 1, warning: 2, error: 3 } as const;
const LOG_ORDERS = ["message_timestamp", "message_timestamp desc", "log_severity", "log_severity desc"];

/** One play session as Roblox answers it (PlaySession) */
export interface PlaySession {
  playSessionId: string;
  firstPlaySessionId?: string | null;
  universeId: string;
  placeId: string;
  placeName?: string | null;
  placeVersion?: number | null;
  jobId: string;
  platform?: string | null;
  os?: string | null;
  clientRobloxVersion?: string | null;
  exitReason?: string | null;
  isActiveSession?: boolean | null;
  startedTime: string;
  stoppedTime?: string | null;
  durationMilliseconds?: number | null;
  minFps?: number | null;
  minFpsTime?: string | null;
  clientUsedMemoryMegabytes?: number | null;
  clientUsedMemoryPercentage?: number | null;
  clientUsedMemoryTime?: string | null;
  clientDeviceRamMegabytes?: number | null;
  customEventNames?: string[] | null;
  funnelProgresses?: { funnelName: string; step: number; stepName?: string | null }[] | null;
  playerSupportRequestIds?: string[] | null;
  hasSessionLog?: boolean;
  hasMicroProfiler?: boolean;
  hasSceneAnalysis?: boolean;
}

/** One frame of a log line's structured stack (StructuredStackFrame) */
export interface StackFrame {
  line: number;
  function?: string | null;
  scriptPath?: string | null;
  scriptUniqueId?: string | null;
  isDynamic?: boolean | null;
}

/** One client or server log line (ClientLog / GameServerLog), the fields Quack reads */
export interface LogLine {
  messageTimestampMs: string;
  severity: number;
  message?: string | null;
  stackTrace?: string | null;
  structuredStackTrace?: StackFrame[] | null;
  skippedCount?: number;
  rateLimitedCount?: number;
  placeVersion?: string | null;
  jobId?: string | null;
}

// ---------------------------------------------------------------------------------------
// Arguments

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** A hyphenated GUID; the all-zero one is no session */
export function guidArg(raw: unknown, what: string): string {
  if (typeof raw !== "string" || !GUID.test(raw)) throw new RobloxError(`${what} must be a hyphenated GUID (aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)`);
  if (/^[0-]+$/.test(raw)) throw new RobloxError(`${what} cannot be the all-zero GUID`);
  return raw;
}

/** A game server's job id, for a URL: letters, digits and hyphens only (a GUID in practice), never a path */
export function jobIdArg(raw: unknown, what = "jobId"): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(raw)) throw new RobloxError(`${what} must be a game server's job id (letters, digits and hyphens)`);
  return raw;
}

/** A whole id above 0 that also fits a JSON number exactly (the body carries ids as numbers) */
function idNumber(raw: unknown, what: string, allowMinusOne = false): number {
  const n = typeof raw === "string" && /^-?\d{1,19}$/.test(raw.trim()) ? Number(raw) : raw;
  if (allowMinusOne && n === -1) return -1;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new RobloxError(`${what} must be a whole number above 0${allowMinusOne ? " (or -1, a place created while the experience runs)" : ""}`);
  return n;
}

/** A universe or place id for a URL, as digits */
export function urlId(raw: unknown, what: string): string {
  return String(idNumber(raw, what));
}

/** A place version: 0 or more */
function versionNumber(raw: unknown, what: string): number {
  const n = typeof raw === "string" && /^\d{1,19}$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new RobloxError(`${what} must be a whole number, 0 or more`);
  return n;
}

function list(raw: unknown, what: string): unknown[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new RobloxError(`${what} must be a list`);
  if (raw.length > LIST_MAX) throw new RobloxError(`${what} holds at most ${LIST_MAX} values (it has ${raw.length})`);
  return raw;
}

function oneOf<T extends string>(raw: unknown, values: readonly T[], what: string): T {
  // Case does not matter to the caller; Roblox gets its own spelling
  const found = typeof raw === "string" ? values.find((v) => v.toLowerCase() === raw.toLowerCase()) : undefined;
  if (!found) throw new RobloxError(`${what} must be one of ${values.join(", ")}`);
  return found;
}

function nonBlank(raw: unknown, what: string, max = 200): string {
  if (typeof raw !== "string" || !raw.trim()) throw new RobloxError(`${what} cannot be blank`);
  if (raw.length > max) throw new RobloxError(`${what} is at most ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new RobloxError(`${what} cannot hold control characters`);
  return raw;
}

function bool(raw: unknown, what: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "boolean") throw new RobloxError(`${what} must be true or false`);
  return raw;
}

function range(raw: unknown, what: string, duration = false): { min?: number; max?: number } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new RobloxError(`${what} must be { min, max }`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== "min" && k !== "max") throw new RobloxError(`${what} takes only min and max, not ${k}`);
  const out: { min?: number; max?: number } = {};
  for (const k of ["min", "max"] as const) {
    if (r[k] === undefined || r[k] === null) continue;
    const n = r[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new RobloxError(`${what}.${k} must be a number, 0 or more`);
    out[k] = n;
  }
  if (out.min === undefined && out.max === undefined) throw new RobloxError(`${what} needs min or max`);
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) throw new RobloxError(`${what}: min cannot be above max`);
  if (duration && out.min !== undefined && out.min <= 0) throw new RobloxError(`${what}.min must be above 0`);
  if (duration && out.min !== undefined && out.max !== undefined && out.max <= out.min) throw new RobloxError(`${what}.max must be above min`);
  return out;
}

function time(raw: unknown, what: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const ms = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) throw new RobloxError(`${what} must be an ISO date and time (2026-12-01T00:00:00Z)`);
  return ms;
}

/** Milliseconds kept: two bounds in the same second stay apart */
const iso = (ms: number) => new Date(ms).toISOString();

/** The session query's body fields (PlaySessionQueryRequest), each one checked; anything else is refused */
const QUERY_FIELDS = new Set([
  "startTime", "endTime", "playSessionIds", "placeIds", "placeVersions", "jobIds", "platforms", "operatingSystems", "exitReasons",
  "customEventNames", "funnelName", "largestStep", "hasPlayerSupportRequest", "hasSessionLog", "hasMicroProfiler", "hasSceneAnalysis",
  "minFps", "clientUsedMemoryMegabytes", "clientDeviceRamMegabytes", "durationMilliseconds",
]);

/**
 * The body of a play session query, checked as Roblox checks it (the openapi's rules), so a wrong
 * filter is refused here with its reason, before any request: lists of at most 100, GUID session
 * ids, a window of at most 31 days that starts no earlier than 31 days ago and not in the future.
 */
export function sessionQueryBody(raw: unknown, now: number): Record<string, unknown> {
  const given = raw === undefined || raw === null ? {} : raw;
  if (typeof given !== "object" || Array.isArray(given)) throw new RobloxError("the session query must be an object of filters");
  const b = given as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!QUERY_FIELDS.has(k)) throw new RobloxError(`${k} is not a play session filter; these are: ${[...QUERY_FIELDS].join(", ")}`);
  const out: Record<string, unknown> = {};
  const start = time(b.startTime, "startTime");
  const end = time(b.endTime, "endTime");
  const endMs = end ?? now;
  if (start !== undefined) {
    if (start > now) throw new RobloxError("startTime cannot be in the future");
    if (start < now - WINDOW_DAYS_MAX * DAY_MS) throw new RobloxError(`startTime cannot be more than ${WINDOW_DAYS_MAX} days ago`);
    if (start >= endMs) throw new RobloxError("startTime must be before endTime");
    if (endMs - start > WINDOW_DAYS_MAX * DAY_MS) throw new RobloxError(`the window from startTime to endTime is at most ${WINDOW_DAYS_MAX} days`);
    out.startTime = iso(start);
  }
  if (end !== undefined) {
    // The openapi bounds only an explicit startTime; an end older than the reach can match nothing
    if (end < now - WINDOW_DAYS_MAX * DAY_MS) throw new RobloxError(`endTime cannot be more than ${WINDOW_DAYS_MAX} days ago`);
    out.endTime = iso(end);
  }
  const ids = list(b.playSessionIds, "playSessionIds");
  if (ids) out.playSessionIds = ids.map((v) => guidArg(v, "each playSessionId"));
  const places = list(b.placeIds, "placeIds");
  if (places) out.placeIds = places.map((v) => idNumber(v, "each placeId", true));
  const versions = list(b.placeVersions, "placeVersions");
  if (versions) out.placeVersions = versions.map((v) => versionNumber(v, "each placeVersion"));
  const jobs = list(b.jobIds, "jobIds");
  if (jobs) out.jobIds = jobs.map((v) => jobIdArg(v, "each jobId"));
  const platforms = list(b.platforms, "platforms");
  if (platforms) out.platforms = platforms.map((v) => oneOf(v, PLATFORMS, "each platform"));
  const systems = list(b.operatingSystems, "operatingSystems");
  if (systems) out.operatingSystems = systems.map((v) => oneOf(v, OPERATING_SYSTEMS, "each operating system"));
  const exits = list(b.exitReasons, "exitReasons");
  if (exits) out.exitReasons = exits.map((v) => oneOf(v, EXIT_REASONS, "each exit reason"));
  const events = list(b.customEventNames, "customEventNames");
  if (events) out.customEventNames = events.map((v) => nonBlank(v, "each custom event name"));
  if (b.funnelName !== undefined && b.funnelName !== null) out.funnelName = nonBlank(b.funnelName, "funnelName");
  if (b.largestStep !== undefined && b.largestStep !== null) {
    if (out.funnelName === undefined) throw new RobloxError("largestStep needs funnelName");
    const step = b.largestStep;
    if (typeof step !== "number" || !Number.isInteger(step) || step < 0 || step > 2_147_483_647) throw new RobloxError("largestStep must be a whole number, 0 or more");
    out.largestStep = step;
  }
  for (const k of ["hasPlayerSupportRequest", "hasSessionLog", "hasMicroProfiler", "hasSceneAnalysis"] as const) {
    const v = bool(b[k], k);
    if (v !== undefined) out[k] = v;
  }
  for (const k of ["minFps", "clientUsedMemoryMegabytes", "clientDeviceRamMegabytes", "durationMilliseconds"] as const) {
    const v = range(b[k], k, k === "durationMilliseconds");
    if (v) out[k] = v;
  }
  return out;
}

/** The CEL Filter of a log read, built from typed values only: severities and a quoted search */
export function logFilter(severities: number[] | undefined, search: string | undefined): string | undefined {
  const parts: string[] = [];
  if (severities?.length) parts.push(severities.length === 1 ? `severity == ${severities[0]}` : `severity in [${severities.join(", ")}]`);
  if (search !== undefined) parts.push(`search == "${search.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  return parts.length ? parts.join(" && ") : undefined;
}

function severitiesArg(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null) return [SEVERITIES.warning, SEVERITIES.error];
  if (raw === "all") return undefined;
  const values = list(raw, "severities")!;
  if (!values.length) throw new RobloxError("severities needs at least one (or \"all\")");
  const out = values.map((v) => {
    if (typeof v === "number" && [0, 1, 2, 3].includes(v)) return v;
    if (typeof v === "string" && Object.hasOwn(SEVERITIES, v.toLowerCase())) return SEVERITIES[v.toLowerCase() as keyof typeof SEVERITIES];
    throw new RobloxError(`each severity must be output, info, warning or error (or 0 to 3)`);
  });
  return [...new Set(out)].sort();
}

function searchArg(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  return nonBlank(raw, "search", 200);
}

function logArgs(args: Record<string, any>) {
  const limit = args.limit === undefined ? 200 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LOG_PAGE_MAX * LOG_PAGES_MAX) throw new RobloxError(`limit must be a whole number from 1 to ${LOG_PAGE_MAX * LOG_PAGES_MAX}`);
  const orderBy = args.orderBy === undefined ? "message_timestamp desc" : oneOf(args.orderBy, LOG_ORDERS, "orderBy");
  let pageToken: string | undefined;
  if (args.pageToken !== undefined && args.pageToken !== null && args.pageToken !== "") {
    if (typeof args.pageToken !== "string" || args.pageToken.length > 2000 || /[\s\u0000-\u001f]/.test(args.pageToken)) throw new RobloxError("pageToken must be the nextPageToken a page gave");
    pageToken = args.pageToken;
  }
  return { severities: severitiesArg(args.severities), search: searchArg(args.search), limit, orderBy, pageToken };
}

// ---------------------------------------------------------------------------------------
// Requests

/**
 * One read, with the rate limit headers Roblox sent. A 502, 503 or 504 (Roblox's upstream timing
 * out) is tried once more after a short wait; a second one, and every other refusal, is the error.
 * `retried` says whether the answer came from that retry
 */
async function read(env: RobloxEnv, url: string, what: string, body?: unknown): Promise<{ json: any; limits?: Record<string, string>; retried: number }> {
  const request = () => cloudRequest(env, {
    method: body === undefined ? "GET" : "POST",
    url,
    what,
    permission: OBSERVABILITY_SCOPE,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let answer;
  let retried = 0;
  try {
    answer = await request();
  } catch (error) {
    if (!(error instanceof RobloxHttpError) || !isRetryStatus(error.status)) throw error;
    await env.sleep(Math.min(RETRY_WAIT_MAX_MS, Math.max(RETRY_WAIT_MS, (error.retryAfter ?? 0) * 1000)));
    answer = await request();
    retried = 1;
  }
  return { json: answer.json, limits: rateLimitHeaders(answer.headers), retried };
}

/** The `retried` field of an answer: only when a read was tried again */
const retriedField = (n: number) => (n > 0 ? { retried: n } : {});

/** Reads log pages until `limit` lines or the last page; says the token of the next page when there is one */
async function readLog(env: RobloxEnv, base: string, what: string, field: "clientLogs" | "gameServerLogs", a: ReturnType<typeof logArgs>): Promise<{ lines: LogLine[]; nextPageToken?: string; filter?: string; limits?: Record<string, string>; retried?: number }> {
  const filter = logFilter(a.severities, a.search);
  const lines: LogLine[] = [];
  let token = a.pageToken;
  let limits: Record<string, string> | undefined;
  let retried = 0;
  for (let page = 0; page < LOG_PAGES_MAX && lines.length < a.limit; page++) {
    const url = new URL(base);
    url.searchParams.set("MaxPageSize", String(Math.min(LOG_PAGE_MAX, a.limit - lines.length)));
    url.searchParams.set("OrderBy", a.orderBy);
    if (filter) url.searchParams.set("Filter", filter);
    if (token) url.searchParams.set("PageToken", token);
    const answer = await read(env, url.toString(), what);
    limits = answer.limits ?? limits;
    retried += answer.retried;
    const got: LogLine[] = (Array.isArray(answer.json?.[field]) ? answer.json[field] : []).filter((l: unknown): l is LogLine => l !== null && typeof l === "object");
    // Never past the limit, even when a page holds more than it was asked
    lines.push(...got.slice(0, a.limit - lines.length));
    const next = typeof answer.json?.nextPageToken === "string" && answer.json.nextPageToken ? answer.json.nextPageToken : undefined;
    if (next && next === token) throw new RobloxError(`${what}: Roblox gave the same page token twice, stopped`);
    token = next;
    if (!token) break;
  }
  return { lines, ...(token ? { nextPageToken: token } : {}), ...(filter ? { filter } : {}), ...(limits ? { limits } : {}), ...retriedField(retried) };
}

export const OBSERVABILITY_OPS: Record<string, CloudOp> = {
  /** Play sessions matching the filters, most recently started first: at most 500, and how many matched (exact up to 10,000) */
  "sessions.query": {
    write: false,
    run: async (ctx, args) => {
      const universeId = urlId(args.universeId, "the universe id");
      const body = sessionQueryBody(args.query, ctx.env.now());
      const { json, limits, retried } = await read(ctx.env, `${SESSIONS_HOST}/universes/${universeId}/play-sessions/query`, `the play sessions of universe ${universeId}`, body);
      const sessions: PlaySession[] = Array.isArray(json?.playSessions) ? json.playSessions : [];
      return { universeId, query: body, totalCount: Number(json?.totalCount ?? sessions.length), playSessions: sessions, ...(limits ? { limits } : {}), ...retriedField(retried) };
    },
  },
  /** The places played in the last 30 days, most played first, each with up to 100 of its versions, newest first */
  "sessions.places": {
    write: false,
    run: async (ctx, args) => {
      const universeId = urlId(args.universeId, "the universe id");
      const { json, limits, retried } = await read(ctx.env, `${SESSIONS_HOST}/universes/${universeId}/places`, `the played places of universe ${universeId}`);
      const places = (Array.isArray(json?.places) ? json.places : []).map((p: any) => ({
        placeId: String(p?.placeId ?? ""),
        placeName: String(p?.placeName ?? ""),
        versions: Array.isArray(p?.versions) ? p.versions.filter((v: unknown) => typeof v === "number") : [],
      }));
      return { universeId, places, ...(limits ? { limits } : {}), ...retriedField(retried) };
    },
  },
  /** A play session's client log (warnings and errors unless severities says otherwise), newest first */
  "sessions.clientLogs": {
    write: false,
    run: async (ctx, args) => {
      const universeId = urlId(args.universeId, "the universe id");
      const placeId = urlId(args.placeId, "the place id");
      const jobId = jobIdArg(args.jobId);
      const sessionId = guidArg(args.sessionId, "sessionId");
      const a = logArgs(args);
      const base = `${SERVERS_HOST}/universes/${universeId}/places/${placeId}/game-servers/${jobId}/client-sessions/${sessionId}/logs`;
      const log = await readLog(ctx.env, base, `the client log of session ${sessionId}`, "clientLogs", a);
      return { universeId, placeId, jobId, sessionId, ...log };
    },
  },
  /**
   * A game server's log (with jobId), or the game servers of a place version (without it): fps,
   * memory, players, region and status of each
   */
  "servers.logs": {
    write: false,
    run: async (ctx, args) => {
      const universeId = urlId(args.universeId, "the universe id");
      const placeId = urlId(args.placeId, "the place id");
      const version = String(versionNumber(args.version, "the place version"));
      const base = `${SERVERS_HOST}/universes/${universeId}/places/${placeId}/versions/${version}/game-servers`;
      if (args.jobId === undefined || args.jobId === null || args.jobId === "") {
        const limit = args.limit === undefined ? 25 : args.limit;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > 100) throw new RobloxError("limit must be a whole number from 0 to 100");
        const url = new URL(base);
        url.searchParams.set("MaxPageSize", String(limit));
        const { pageToken } = logArgs({ pageToken: args.pageToken });
        if (pageToken) url.searchParams.set("PageToken", pageToken);
        const { json, limits, retried } = await read(ctx.env, url.toString(), `the game servers of place ${placeId} version ${version}`);
        const next = typeof json?.nextPageToken === "string" && json.nextPageToken ? json.nextPageToken : undefined;
        return { universeId, placeId, version, gameServers: Array.isArray(json?.gameServers) ? json.gameServers : [], totalCount: json?.totalCount ?? null, ...(next ? { nextPageToken: next } : {}), ...(limits ? { limits } : {}), ...retriedField(retried) };
      }
      const jobId = jobIdArg(args.jobId);
      const log = await readLog(ctx.env, `${base}/${jobId}/logs`, `the log of game server ${jobId}`, "gameServerLogs", logArgs(args));
      return { universeId, placeId, version, jobId, ...log };
    },
  },
};

// ---------------------------------------------------------------------------------------
// The summary per version, and two versions side by side

const finished = (s: PlaySession) => s.exitReason === "Crashed" || s.exitReason === "Ended";

export function median(values: number[]): number | null {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export interface VersionSummary {
  /** A version number belongs to its place: version 120 of two places is two rows */
  placeId: string | null;
  placeName?: string;
  version: number | null;
  /** Sessions of this version among those Roblox answered */
  sessions: number;
  /** Of those, how many ended (Crashed or Ended), and how many crashed */
  finished: number;
  crashed: number;
  /** crashed / finished, 0 to 1; null with nothing finished */
  crashRate: number | null;
  /** Over the finished sessions: a running one's numbers are not final yet */
  medianMinFps: number | null;
  medianMemoryMb: number | null;
  medianDurationMs: number | null;
}

/** One version's numbers from the sessions Roblox answered */
function summarize(version: number | null, sessions: PlaySession[]): VersionSummary {
  const done = sessions.filter(finished);
  const crashed = done.filter((s) => s.exitReason === "Crashed").length;
  const place = sessions[0];
  return {
    placeId: place?.placeId ?? null,
    ...(place?.placeName ? { placeName: place.placeName } : {}),
    version,
    sessions: sessions.length,
    finished: done.length,
    crashed,
    crashRate: done.length ? crashed / done.length : null,
    medianMinFps: median(done.map((s) => s.minFps as number)),
    medianMemoryMb: median(done.map((s) => s.clientUsedMemoryMegabytes as number)),
    medianDurationMs: median(done.map((s) => s.durationMilliseconds as number)),
  };
}

/**
 * The sessions answered, grouped by place and version (a version number is per place): the place
 * with the most sessions first, and in each place the newest version first
 */
export function summarizeByVersion(sessions: PlaySession[]): VersionSummary[] {
  const groups = new Map<string, { placeId: string | null; version: number | null; list: PlaySession[] }>();
  const perPlace = new Map<string | null, number>();
  for (const s of sessions) {
    const placeId = typeof s.placeId === "string" && s.placeId ? s.placeId : null;
    const version = typeof s.placeVersion === "number" ? s.placeVersion : null;
    const key = `${placeId}|${version}`;
    const group = groups.get(key);
    if (group) group.list.push(s);
    else groups.set(key, { placeId, version, list: [s] });
    perPlace.set(placeId, (perPlace.get(placeId) ?? 0) + 1);
  }
  return [...groups.values()]
    .sort((a, b) => (perPlace.get(b.placeId) ?? 0) - (perPlace.get(a.placeId) ?? 0) || String(a.placeId).localeCompare(String(b.placeId)) || (b.version ?? -1) - (a.version ?? -1))
    .map((g) => summarize(g.version, g.list));
}

/** What one side of a comparison measured: three exact counts and the most recent sessions */
export interface VersionCounts {
  version: number;
  total: number;
  crashed: number;
  ended: number;
  sample: PlaySession[];
}

export interface VersionColumn extends VersionSummary {
  /** Every session of the version in the window (10,000 means at least that) */
  total: number;
  totalSaturated: boolean;
  /** From the exact counts: crashed / (crashed + ended); null when a count is past 10,000 or nothing ended */
  exactCrashRate: number | null;
  exactCrashed: number;
  exactEnded: number;
  /** Why exactCrashRate is null, when it is */
  crashRateNote?: string;
}

/**
 * One version's column: the crash rate from Roblox's exact counts (the 500 sessions it answers
 * are the newest, so on a live version they lean to running and short sessions), the medians
 * from the finished sessions among those answered. `capNote` says why a count is still at the cap
 */
export function versionColumn(c: VersionCounts, capNote?: string): VersionColumn {
  const base = summarize(c.version, c.sample);
  const saturated = c.crashed >= TOTAL_CAP || c.ended >= TOTAL_CAP;
  const done = c.crashed + c.ended;
  return {
    ...base,
    total: c.total,
    totalSaturated: c.total >= TOTAL_CAP,
    exactCrashed: c.crashed,
    exactEnded: c.ended,
    exactCrashRate: saturated || !done ? null : c.crashed / done,
    ...(saturated ? { crashRateNote: capNote ?? `a count reached Roblox's cap of ${TOTAL_CAP.toLocaleString("en-US")}: narrow the window (days or hours)` } : !done ? { crashRateNote: "no session of this version has ended yet" } : {}),
  };
}

/** The narrowest window compare narrows to, and the extra count requests it spends at most halving */
export const NARROW_FLOOR_MS = 3600 * 1000;
export const NARROW_MAX_REQUESTS = 16;

/** One version's window for the crash rate, and its crashed and ended counts in it */
export interface VersionWindow {
  /** Where the window starts and ends: the end is the same for both versions */
  startMs: number;
  endMs: number;
  /** Whether a count at the cap moved the start toward the end */
  narrowed: boolean;
  crashed: number;
  ended: number;
  /** Why a count is still at the cap, when one is */
  note?: string;
}

export interface RateWindows {
  /** Per version, in the order given */
  windows: VersionWindow[];
  /** Count requests spent beyond the first ones, both versions together */
  extraRequests: number;
}

const fmtUtc = (ms: number) => `${iso(ms).slice(0, 16).replace("T", " ")} UTC`;

/** A window's length in words: hours under two days, days from there */
export function spanText(ms: number): string {
  const hours = ms / 3600_000;
  return hours >= 48 ? `${Number((hours / 24).toFixed(1))} days` : `${Number(hours.toFixed(1))} h`;
}

/**
 * The windows the crash rates come from, one per version. Both end at `endMs` (the medians'
 * end: the sessions had time to finish) and start at `fromMs`. Roblox's exact counts stop at
 * 10,000, and on a big game the ended sessions of one day pass it: while a crashed or ended count
 * of a version is at the cap, that version's window is halved by moving its start toward the end
 * and only its capped counts are asked again, down to an hour; a version with no capped count
 * keeps the whole window. The versions narrow in turns, sharing NARROW_MAX_REQUESTS. A narrowed
 * version's count that was below the cap is asked once more in its final window, so its rate
 * comes from one window; a version still capped gets no rate and its counts are left as they are.
 */
export async function rateWindows(
  fromMs: number,
  endMs: number,
  first: { crashed: number; ended: number }[],
  count: (version: number, exit: "Crashed" | "Ended", startMs: number) => Promise<number>,
): Promise<RateWindows> {
  const sides = first.map((c, v) => ({
    v,
    start: fromMs,
    stop: undefined as "floor" | "requests" | undefined,
    cells: (["Crashed", "Ended"] as const).map((exit) => ({ exit, n: exit === "Crashed" ? c.crashed : c.ended, at: fromMs })),
  }));
  const capped = (s: (typeof sides)[number]) => s.cells.filter((c) => c.n >= TOTAL_CAP);
  let extra = 0;
  for (;;) {
    const round = sides.filter((s) => !s.stop && capped(s).length);
    if (!round.length) break;
    for (const s of round) {
      if (endMs - s.start <= NARROW_FLOOR_MS) {
        s.stop = "floor";
        continue;
      }
      const ask = capped(s);
      if (extra + ask.length > NARROW_MAX_REQUESTS) {
        s.stop = "requests";
        continue;
      }
      s.start = endMs - Math.max(NARROW_FLOOR_MS, Math.round((endMs - s.start) / 2));
      for (const c of ask) {
        c.n = await count(s.v, c.exit, s.start);
        c.at = s.start;
        extra++;
      }
    }
  }
  // A version with nothing capped left: its count asked in a wider window is asked again in its own
  for (const s of sides) {
    if (capped(s).length) continue;
    for (const c of s.cells) {
      if (c.at === s.start) continue;
      c.n = await count(s.v, c.exit, s.start);
      c.at = s.start;
      extra++;
    }
  }
  const cap = TOTAL_CAP.toLocaleString("en-US");
  return {
    windows: sides.map((s) => ({
      startMs: s.start,
      endMs,
      narrowed: s.start !== fromMs,
      crashed: s.cells[0].n,
      ended: s.cells[1].n,
      ...(s.stop === "floor" ? { note: `a count is still at Roblox's cap of ${cap} in the ${spanText(endMs - s.start)} to ${fmtUtc(endMs)}, and compare narrows no further than an hour` } : {}),
      ...(s.stop === "requests" ? { note: `a count is still at Roblox's cap of ${cap} in the ${spanText(endMs - s.start)} to ${fmtUtc(endMs)}, where narrowing stopped after ${extra} extra requests: give a shorter window (hours)` } : {}),
    })),
    extraRequests: extra,
  };
}

/**
 * The sessions most worth reading first: crashed, then those Roblox kept a log for (session-logs
 * reads nothing of the others), then the lowest frame rate, then the highest share of the
 * device's memory
 */
export function relevantSessions(sessions: PlaySession[], limit: number): PlaySession[] {
  const rank = (s: PlaySession) => (s.exitReason === "Crashed" ? 0 : 1);
  // The same reading as the "no log" of each session's line
  const logged = (s: PlaySession) => (s.hasSessionLog ? 0 : 1);
  return [...sessions].sort((a, b) =>
    rank(a) - rank(b)
    || logged(a) - logged(b)
    || (a.minFps ?? Infinity) - (b.minFps ?? Infinity)
    || (b.clientUsedMemoryPercentage ?? -1) - (a.clientUsedMemoryPercentage ?? -1),
  ).slice(0, limit);
}

/** The start of a window `days` long ending now, a minute inside Roblox's 31-day reach */
export function windowStart(now: number, days: number): string {
  if (!Number.isInteger(days) || days < 1 || days > WINDOW_DAYS_MAX) throw new RobloxError(`days must be a whole number from 1 to ${WINDOW_DAYS_MAX}`);
  return iso(now - days * DAY_MS + 60_000);
}

/** The start of a window `hours` long ending now; at the 31-day reach, a minute inside it as windowStart */
export function windowStartHours(now: number, hours: number): string {
  const max = WINDOW_DAYS_MAX * 24;
  if (!Number.isInteger(hours) || hours < 1 || hours > max) throw new RobloxError(`hours must be a whole number from 1 to ${max}`);
  return iso(now - hours * 3600_000 + (hours === max ? 60_000 : 0));
}

/** How long before now the compare's median sample stops: its sessions have had this long to end */
export const SETTLE_MS = 3 * 3600 * 1000;

/**
 * The window the compare's medians come from: sessions that started from the window's start to
 * SETTLE_MS ago (half the window when it is shorter than twice that), finished ones only, so a
 * new version is not measured on the short sessions that ended first
 */
export function medianWindow(fromMs: number, nowMs: number): { startTime: string; endTime: string } {
  const settle = Math.min(SETTLE_MS, Math.floor((nowMs - fromMs) / 2));
  return { startTime: iso(fromMs), endTime: iso(nowMs - settle) };
}

/** The sessions a sampled search reads: those with a log, a job and a place the log route takes, at most SESSION_SAMPLE_MAX */
export function sampleSessions(sessions: PlaySession[], max = SESSION_SAMPLE_MAX): PlaySession[] {
  return sessions.filter((s) => s.hasSessionLog !== false && s.jobId && s.placeId && s.placeId !== "-1").slice(0, Math.max(0, Math.min(Math.trunc(max) || 0, SESSION_SAMPLE_MAX)));
}
