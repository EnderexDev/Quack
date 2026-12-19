import { RobloxError } from "../control/roblox.js";
import type { CloudContext, CloudOp } from "./ops.js";
import { cloudRequest, idArg } from "./web.js";

/**
 * The Analytics Query API (read-only), ported from Anime Astral's analytics-query.mjs: the
 * numbers TelemetryService sends, which a game server cannot read itself. A query may answer
 * done: false with a path; that path is asked again every 2 s until it is done (at most 60
 * times).
 *
 * Daily data arrives about two days late; hourly (OneHour) within 1 to 2 hours. The Onboarding
 * funnel comes back empty through the API (use TutorialStep / TutorialSkipped). Metric and
 * dimension names: https://create.roblox.com/docs/cloud/guides/analytics/metrics
 */

const HOST = "https://apis.roblox.com/analytics-query-api";
const ERRORS_HOST = "https://apis.roblox.com/universe-performance-raqi/v1/events/logging";
const PERMISSION = "universe.analytics:read";
export const ANALYTICS_KINDS = ["metrics", "dimension-values"] as const;
const POLL_MS = 2000;
const POLLS = 60;

/** Daily active users for the last 3 days: the query when none is given */
export function defaultAnalyticsBody(now: number) {
  const day = 24 * 3600 * 1000;
  const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`;
  return { metric: "DailyActiveUsers", granularity: "OneDay", startTime: iso(now - 3 * day), endTime: iso(now + day) };
}

/** A query, asked again on its path until it is done */
async function analyticsQuery(env: CloudContext["env"], universeId: string, kind: string, body: object): Promise<any> {
      const what = `the analytics ${kind} of universe ${universeId}`;
      let answer = await cloudRequest(env, { method: "POST", url: `${HOST}/v1/universes/${universeId}/${kind}`, body, permission: PERMISSION, what });
      for (let i = 0; answer && answer.done === false && answer.path && i < POLLS; i++) {
        // Roblox's own path on the same host: never a URL of the caller's
        const next = String(answer.path);
        if (!/^[A-Za-z0-9_\-][A-Za-z0-9_\-/]*$/.test(next))throw new RobloxError(`${what}: an unexpected result path ${next.slice(0, 80)}`);
        await env.sleep(POLL_MS);
        answer = await cloudRequest(env, { method: "GET", url: `${HOST}/${next}`, permission: PERMISSION, what });
      }
      if (answer?.done === false) {
        const error = new RobloxError(`${what}: still computing after ${(POLLS * POLL_MS) / 1000} s; ask again in a moment`);
        error.pending = true;
        throw error;
      }
      return answer;
}

/** A production error: its hash, how many times it happened in the window, and (when the logs keep one) its message and stack */
export interface ProductionError {
  hash: string;
  count: number;
  message?: string;
  stacktrace?: string;
  source?: string;
  firstSeen?: string;
  firstSeenPlaceVersion?: number | null;
}

/** Hashes asked per error-details request (the URL repeats the parameter) */
const DETAILS_BATCH = 20;
/** Hashes counted (the kinds and the total cover these; the details only the --limit most frequent) */
const MAX_HASHES = 100;

// ---------------------------------------------------------------------------------------
// Routes of 14/12/26 (Experimental, openapi read 19/12/26): live events, insights, alert incidents.
// All read-only (metrics-summary is a POST that only reads); the insight snooze and every alert
// change are left out on purpose

const LIVE_HOST = "https://apis.roblox.com/creator-recommended-events-api/v1/live-stats/universes";
const INSIGHTS_HOST = "https://apis.roblox.com/universe-analytics-insights/v2/universes";
const ALERTS_HOST = "https://apis.roblox.com/analytics-alert-control-plane/v1/resource/Universe/id";
export const ALERT_PERMISSION = "universe.analytics.alert:read";
export const LIVE_EVENT_TYPES = { economy: "EconomyEvents", progression: "ProgressionEvents", custom: "CustomEvents", journey: "JourneyEvents" } as const;
export const ALERT_SEVERITIES = ["SEV_0", "SEV_1", "SEV_2"] as const;

/** An opaque token or id from a previous answer, for a query string or a path segment */
function tokenArg(raw: unknown, what: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 2000 || /[\s\u0000-\u001f]/.test(raw)) throw new RobloxError(`${what} must be the value a previous answer gave`);
  return raw;
}
const pathId = (raw: unknown, what: string) => {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(raw)) throw new RobloxError(`${what} must be an id from a previous answer (letters, digits, - _ . :)`);
  return raw;
};
function isoArg(raw: unknown, what: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const ms = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) throw new RobloxError(`${what} must be an ISO date and time (2026-12-01T00:00:00Z)`);
  return new Date(ms).toISOString();
}
function severitiesArg(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((v) => {
    const found = typeof v === "string" ? ALERT_SEVERITIES.find((x) => x.toLowerCase() === v.toLowerCase() || x.slice(4) === v) : undefined;
    if (!found) throw new RobloxError(`each severity must be ${ALERT_SEVERITIES.join(", ")}`);
    return found;
  });
}

/** A 403 that is no permission: the experience was never enrolled in analytics alerts (PA, 19/12/26) */
async function alertRead(ctx: CloudContext, url: string, what: string): Promise<any> {
  try {
    return await cloudRequest(ctx.env, { method: "GET", url, permission: ALERT_PERMISSION, what, idempotent: true });
  } catch (error) {
    if (/not enrolled in PerformanceMonitoring/i.test((error as Error).message)) throw new RobloxError(`${what}: the experience is not enrolled in Roblox's analytics alerts (no alert was ever made for it in the Creator Hub, Analytics, Alerts), so there is none to read`);
    throw error;
  }
}

const NEW_OPS: Record<string, CloudOp> = {
  /** The newest events of one kind TelemetryService sent, seconds after they happened (the hourly data waits 1 to 2 h) */
  "analytics.liveEvents": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const key = typeof args.eventType === "string" ? args.eventType.toLowerCase().replace(/events$/, "") : "custom";
      const eventType = (LIVE_EVENT_TYPES as Record<string, string>)[key];
      if (!eventType) throw new RobloxError(`eventType must be ${Object.keys(LIVE_EVENT_TYPES).join(", ")}`);
      const pageSize = args.limit ?? 100;
      if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new RobloxError("limit must be a whole number from 1 to 1000");
      const url = new URL(`${LIVE_HOST}/${universeId}`);
      url.searchParams.set("eventType", eventType);
      url.searchParams.set("pageSize", String(pageSize));
      const token = tokenArg(args.pageToken, "pageToken");
      if (token) url.searchParams.set("pageToken", token);
      const body = await cloudRequest(ctx.env, { method: "GET", url: url.toString(), permission: PERMISSION, what: `the live ${key} events of universe ${universeId}`, idempotent: true });
      const events = (Array.isArray(body?.analyticsEvent) ? body.analyticsEvent : []).map((e: any) => {
        let data: unknown = e?.eventDataJson;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch {
            // kept as text
          }
        }
        return { timestamp: e?.timestamp, eventType: e?.eventType, data };
      });
      return { universeId, eventType, total: typeof body?.totalSize === "number" ? body.totalSize : events.length, events, ...(body?.nextPageToken ? { nextPageToken: String(body.nextPageToken) } : {}) };
    },
  },
  /** Roblox's insights on the experience (benchmarks, changes, reports), newest first */
  "insights.list": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const url = new URL(`${INSIGHTS_HOST}/${universeId}/insights`);
      const limit = args.limit ?? 20;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new RobloxError("limit must be a whole number from 1 to 100");
      url.searchParams.set("limit", String(limit));
      for (const t of Array.isArray(args.types) ? args.types : args.types ? [args.types] : []) {
        const type = String(t).toUpperCase().replace(/^(INSIGHT_TYPE_)?/, "INSIGHT_TYPE_");
        if (!/^INSIGHT_TYPE_[A-Z0-9_]{1,80}$/.test(type)) throw new RobloxError("each type must be an insight type, like BENCHMARK or PERCENT_CHANGE");
        url.searchParams.append("insightTypes", type);
      }
      const cursor = tokenArg(args.cursor, "cursor");
      if (cursor) url.searchParams.set("cursor", cursor);
      const before = isoArg(args.before, "before");
      if (before) url.searchParams.set("createdBeforeUtcTime", before);
      const body = await cloudRequest(ctx.env, { method: "GET", url: url.toString(), permission: PERMISSION, what: `the insights of universe ${universeId}`, idempotent: true });
      return { universeId, insights: Array.isArray(body?.insights) ? body.insights : [], ...(body?.nextCursor ? { nextCursor: String(body.nextCursor) } : {}) };
    },
  },
  "insights.detail": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const id = pathId(args.id, "id");
      const body = await cloudRequest(ctx.env, { method: "GET", url: `${INSIGHTS_HOST}/${universeId}/insights/${encodeURIComponent(id)}/detail`, permission: PERMISSION, what: `the insight ${id} of universe ${universeId}`, idempotent: true });
      return { universeId, insight: body?.insight ?? null };
    },
  },
  /** Where the experience ranks on a metric against similar ones (percentiles) */
  "insights.scorecard": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const url = new URL(`${INSIGHTS_HOST}/${universeId}/insights/benchmark-scorecard`);
      if (args.metric !== undefined) {
        if (typeof args.metric !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(args.metric)) throw new RobloxError("metric must be a metric name (letters, digits, _ . -)");
        url.searchParams.set("metric", args.metric);
      }
      const at = isoArg(args.at, "at");
      if (at) url.searchParams.set("benchmarkTime", at);
      const body = await cloudRequest(ctx.env, { method: "GET", url: url.toString(), permission: PERMISSION, what: `the benchmark scorecard of universe ${universeId}`, idempotent: true });
      return { universeId, scorecard: body ?? null };
    },
  },
  /** Roblox's written summary of metric queries (a POST that only reads; done: false means ask again) */
  "insights.metricsSummary": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const input = args.input;
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new RobloxError("input must be a JSON object: { startUtcTime, endUtcTime, queries: [...], pageKey }");
      for (const k of Object.keys(input)) if (!["startUtcTime", "endUtcTime", "queries", "pageKey"].includes(k)) throw new RobloxError(`input takes startUtcTime, endUtcTime, queries and pageKey, not ${k}`);
      if (JSON.stringify(input).length > 64 * 1024) throw new RobloxError("input is at most 64 KB as JSON");
      const body = await cloudRequest(ctx.env, { method: "POST", url: `${INSIGHTS_HOST}/${universeId}/insights/metrics-summary`, body: { universeId: Number(universeId), input }, permission: PERMISSION, what: `the metrics summary of universe ${universeId}`, idempotent: true });
      return { universeId, id: body?.id, done: body?.done === true, insight: body?.insight ?? null };
    },
  },
  /** The experience's alert rules (only the firing ones with firing: true) */
  "alerts.list": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const url = new URL(`${ALERTS_HOST}/${universeId}/alerts`);
      if (args.firing === true) url.searchParams.set("firingStatus", "Firing");
      for (const sev of severitiesArg(args.severities) ?? []) url.searchParams.append("severities", sev);
      const body = await alertRead(ctx, url.toString(), `the alerts of universe ${universeId}`);
      return { universeId, alerts: Array.isArray(body) ? body : [] };
    },
  },
  /** The incidents open at any time in a window (default the last 7 days), newest first as Roblox sends them */
  "alerts.incidents": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const now = ctx.env.now();
      const endTime = isoArg(args.endTime, "endTime") ?? new Date(now).toISOString();
      const startTime = isoArg(args.startTime, "startTime") ?? new Date(Date.parse(endTime) - 7 * 86_400_000).toISOString();
      if (Date.parse(startTime) >= Date.parse(endTime)) throw new RobloxError("startTime must be before endTime");
      const url = new URL(`${ALERTS_HOST}/${universeId}/alerts/incidents`);
      url.searchParams.set("startTime", startTime);
      url.searchParams.set("endTime", endTime);
      for (const sev of severitiesArg(args.severities) ?? []) url.searchParams.append("severities", sev);
      const body = await alertRead(ctx, url.toString(), `the alert incidents of universe ${universeId}`);
      return { universeId, startTime, endTime, incidents: Array.isArray(body) ? body : [] };
    },
  },
};

export const ANALYTICS_OPS: Record<string, CloudOp> = {
  "analytics.query": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const kind = args.kind ?? "metrics";
      if (!(ANALYTICS_KINDS as readonly string[]).includes(kind)) throw new RobloxError(`kind must be ${ANALYTICS_KINDS.join(" or ")}`);
      const body = args.body ?? defaultAnalyticsBody(ctx.env.now());
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new RobloxError("body must be a JSON object (metric, granularity, startTime, endTime, breakdown, filter)");
      const answer = await analyticsQuery(ctx.env, universeId, kind, body);
      return { universeId, kind, query: body, result: answer };
    },
  },
  /**
   * The live game's errors (Error Reporting, read-only): the most frequent message hashes of the
   * last days (ErrorCount by MessageHash), then each one's message and stack from the error
   * logs. A hash with no log in the window comes back with its count only
   */
  "errors.list": {
    write: false,
    run: async (ctx, args) => {
      const universeId = idArg(args.universeId, "the universe id");
      const days = Number(args.days ?? 3);
      const limit = Number(args.limit ?? 20);
      if (!Number.isInteger(days) || days < 1 || days > 30) throw new RobloxError("days must be a whole number from 1 to 30");
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RobloxError("limit must be a whole number from 1 to 100");
      const placeId = args.placeId === undefined ? undefined : idArg(args.placeId, "the place id");
      const { startTime, endTime, errors } = await errorCounts(ctx.env, universeId, days);
      const top = errors.slice(0, limit);
      await errorDetails(ctx.env, universeId, top, startTime, placeId);
      return { universeId, days, startTime, endTime, total: errors.reduce((s, e) => s + e.count, 0), kinds: errors.length, errors: top };
    },
  },
  ...NEW_OPS,
};

/** The 100 most frequent error hashes of the last `days` days (and today), most frequent first: one request */
export async function errorCounts(env: CloudContext["env"], universeId: string, days: number): Promise<{ startTime: string; endTime: string; errors: ProductionError[] }> {
  const day = 24 * 3600 * 1000;
  const now = env.now();
  const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`;
  const startTime = iso(now - days * day);
  const endTime = iso(now + day);
  const answer = await analyticsQuery(env, universeId, "metrics", { metric: "ErrorCount", granularity: "None", startTime, endTime, breakdown: ["MessageHash"], limit: MAX_HASHES });
  const errors: ProductionError[] = [];
  for (const v of answer?.response?.values ?? []) {
    const hash = v?.breakdowns?.find((b: any) => b?.dimension === "MessageHash")?.value;
    const count = (v?.dataPoints ?? []).reduce((sum: number, p: any) => sum + (Number(p?.value) || 0), 0);
    if (typeof hash === "string" && /^-?\d+$/.test(hash)) errors.push({ hash, count });
  }
  errors.sort((a, b) => b.count - a.count);
  return { startTime, endTime, errors };
}

/** Fills each error's message, stack, side and first sighting from the error logs, 20 hashes a request */
export async function errorDetails(env: CloudContext["env"], universeId: string, list: ProductionError[], startTime: string, placeId?: string): Promise<void> {
  // the logs window: the same days as the counts, ending now
  const detailsEnd = new Date(env.now()).toISOString().replace(/\.\d+Z$/, "Z");
  for (let i = 0; i < list.length; i += DETAILS_BATCH) {
    const batch = list.slice(i, i + DETAILS_BATCH);
    const query = [...batch.map((e) => `messageHashIds=${encodeURIComponent(e.hash)}`), `startTime=${startTime}`, `endTime=${detailsEnd}`, ...(placeId ? [`placeId=${placeId}`] : [])].join("&");
    const details = await cloudRequest(env, { method: "GET", url: `${ERRORS_HOST}/universe/${universeId}/log-details?${query}`, permission: PERMISSION, what: `the error logs of universe ${universeId}` });
    for (const d of details?.values ?? []) {
      const e = batch.find((x) => x.hash === String(d?.id));
      if (!e) continue;
      e.message = typeof d.message === "string" ? d.message : undefined;
      e.stacktrace = typeof d.stacktrace === "string" ? d.stacktrace : undefined;
      e.source = typeof d.logSource === "string" ? d.logSource : undefined;
      e.firstSeen = typeof d.firstSeenUtc === "string" ? d.firstSeenUtc : undefined;
      if (placeId) e.firstSeenPlaceVersion = typeof d.firstSeenPlaceVersion === "number" ? d.firstSeenPlaceVersion : null;
    }
  }
}
