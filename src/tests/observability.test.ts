import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { counted, fmtCount, LOG_CLOCK_MARGIN_MS, logClockOffMs, logFilter, median, MEDIAN_MIN_SESSIONS, MEDIAN_SLICES, medianSlices, medianWindow, unionSessions, NARROW_FLOOR_MS, NARROW_MAX_REQUESTS, OBSERVABILITY_OPS, OBSERVABILITY_SCOPE, rateWindows, relevantSessions, RETRY_WAIT_MS, sampleSessions, SESSION_SAMPLE_MAX, SETTLE_MS, SPAN_MAX_REQUESTS, SPAN_TOLERANCE, spanStarts, summarizeByVersion, TOTAL_CAP, versionColumn, windowStart, windowStartHours, type PlaySession } from "../cloud/observability.js";
import { httpDetail, networkFailure, RobloxHttpError } from "../cloud/http.js";
import { keyInfoOps } from "../cloud/keyinfo.js";
import { cloudOpNames, isWrite } from "../cloud/ops.js";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const DAY = 24 * 3600 * 1000;
const GUID = "7b1a1a3c-8f1d-4f0a-9c2b-6d5e4f3a2b1c";

const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });

/** A fake Roblox that records every request; `answer` gives each one's response */
function fakeEnv(answer: (url: URL, init: RequestInit) => Response = () => json({ playSessions: [], totalCount: 0 })) {
  const calls: { url: URL; method: string; body?: any; key?: string }[] = [];
  const fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, key: (init.headers as any)?.["x-api-key"] });
    return answer(url, init);
  }) as typeof globalThis.fetch;
  const env = { fetch, dataDir: os.tmpdir(), env: {}, sleep: async () => {}, now: () => NOW, apiKey: async () => "key" };
  return { ctx: { env, approve: async () => true } as any, calls };
}

const run = (op: string, ctx: any, args: Record<string, unknown>) => OBSERVABILITY_OPS[op].run(ctx, args);

function session(over: Partial<PlaySession>): PlaySession {
  return { playSessionId: GUID, universeId: "42", placeId: "555", jobId: "j-1", startedTime: "2026-12-08T10:00:00Z", placeVersion: 121, hasSessionLog: true, ...over };
}

test("observability: the four operations only read, and a wrong argument is refused before any request", async () => {
  for (const op of ["sessions.query", "sessions.places", "sessions.clientLogs", "servers.logs"]) {
    assert.ok(cloudOpNames().includes(op), `${op} is registered`);
    assert.equal(isWrite(op), false, `${op} reads`);
  }
  const { ctx, calls } = fakeEnv();
  const refused = async (op: string, args: Record<string, unknown>, why: RegExp) => assert.rejects(run(op, ctx, { universeId: "42", ...args }), why);
  const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
  await refused("sessions.query", { query: { startTime: ago(32) } }, /cannot be more than 31 days ago/);
  await refused("sessions.query", { query: { startTime: ago(30), endTime: new Date(NOW + 2 * DAY).toISOString() } }, /window from startTime to endTime is at most 31 days/);
  await refused("sessions.query", { query: { startTime: new Date(NOW + 60_000).toISOString() } }, /cannot be in the future/);
  await refused("sessions.query", { query: { endTime: ago(32) } }, /endTime cannot be more than 31 days ago/);
  await refused("sessions.query", { query: { placeIds: Array.from({ length: 101 }, (_, i) => i + 1) } }, /placeIds holds at most 100 values \(it has 101\)/);
  await refused("sessions.query", { query: { customEventNames: Array.from({ length: 101 }, (_, i) => `e${i}`) } }, /at most 100/);
  await refused("sessions.query", { query: { playSessionIds: ["not-a-guid"] } }, /hyphenated GUID/);
  await refused("sessions.query", { query: { playSessionIds: ["00000000-0000-0000-0000-000000000000"] } }, /all-zero/);
  await refused("sessions.query", { query: { platforms: ["Fridge"] } }, /each platform must be one of Phone/);
  await refused("sessions.query", { query: { largestStep: 2 } }, /largestStep needs funnelName/);
  await refused("sessions.query", { query: { minFps: { min: 30, max: 10 } } }, /min cannot be above max/);
  await refused("sessions.query", { query: { durationMilliseconds: { min: 0 } } }, /durationMilliseconds\.min must be above 0/);
  await refused("sessions.query", { query: { userId: 1 } }, /userId is not a play session filter/);
  await refused("sessions.query", { universeId: "../1" }, /universe id must be a whole number/);
  await refused("sessions.clientLogs", { placeId: "555", jobId: "j-1", sessionId: "../../restarts" }, /sessionId must be a hyphenated GUID/);
  await refused("sessions.clientLogs", { placeId: "555", jobId: "a/../b", sessionId: GUID }, /jobId must be a game server's job id/);
  await refused("sessions.clientLogs", { placeId: "555", jobId: "j-1", sessionId: GUID, orderBy: "uptime; drop" }, /orderBy must be one of/);
  await refused("sessions.clientLogs", { placeId: "555", jobId: "j-1", sessionId: GUID, severities: ["fatal"] }, /each severity must be/);
  await refused("servers.logs", { placeId: "555", version: "1/../2", jobId: "j-1" }, /place version must be a whole number/);
  assert.equal(calls.length, 0, "nothing reached Roblox");
});

test("observability: a session query sends the openapi's fields, ids as numbers, and keeps the rate limit headers Roblox sent", async () => {
  const { ctx, calls } = fakeEnv(() => json({ playSessions: [session({})], totalCount: 1 }, { "x-ratelimit-remaining": "49", "x-ratelimit-limit": "50" }));
  const r: any = await run("sessions.query", ctx, {
    universeId: 42,
    query: { startTime: "2026-12-01T00:00:00.000Z", placeIds: ["555"], placeVersions: [121], platforms: ["phone"], exitReasons: ["crashed"], minFps: { max: 20 }, funnelName: "Onboarding", largestStep: 3, hasSessionLog: true },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url.toString(), "https://apis.roblox.com/universe-session-metadata-service/v1/universes/42/play-sessions/query");
  assert.equal(calls[0].key, "key");
  assert.deepEqual(calls[0].body, { startTime: "2026-12-01T00:00:00.000Z", placeIds: [555], placeVersions: [121], platforms: ["Phone"], exitReasons: ["Crashed"], funnelName: "Onboarding", largestStep: 3, hasSessionLog: true, minFps: { max: 20 } });
  assert.equal(r.totalCount, 1);
  assert.deepEqual(r.limits, { "x-ratelimit-limit": "50", "x-ratelimit-remaining": "49" });
  // Two bounds in the same second keep their milliseconds: never sent as equal
  const sameSecond = fakeEnv(() => json({ playSessions: [], totalCount: 0 }));
  await run("sessions.query", sameSecond.ctx, { universeId: "42", query: { startTime: "2026-12-08T11:00:00.100Z", endTime: "2026-12-08T11:00:00.900Z" } });
  assert.deepEqual([sameSecond.calls[0].body.startTime, sameSecond.calls[0].body.endTime], ["2026-12-08T11:00:00.100Z", "2026-12-08T11:00:00.900Z"]);
  assert.equal(windowStart(NOW, 31), new Date(NOW - 31 * DAY + 60_000).toISOString(), "a minute inside the 31-day reach");
  assert.throws(() => windowStart(NOW, 32), /days must be a whole number from 1 to 31/);
});

test("observability: a log read builds its CEL filter from typed values, reads pages up to the limit, and stops on a repeated token", async () => {
  assert.equal(logFilter([2, 3], 'nil "x" \\'), 'severity in [2, 3] && search == "nil \\"x\\" \\\\"');
  assert.equal(logFilter([3], undefined), "severity == 3");
  assert.equal(logFilter(undefined, undefined), undefined);
  let page = 0;
  const { ctx, calls } = fakeEnv(() => {
    page++;
    return json({ clientLogs: Array.from({ length: page === 1 ? 100 : 50 }, (_, i) => ({ messageTimestampMs: "2026-12-08T10:00:00Z", severity: 3, message: `m${page}.${i}`, stackTrace: "" })), nextPageToken: `t${page}` });
  });
  const r: any = await run("sessions.clientLogs", ctx, { universeId: "42", placeId: "555", jobId: "j-1", sessionId: GUID, search: "boom", limit: 150 });
  assert.equal(calls.length, 2, "two pages make 150 lines");
  assert.equal(calls[0].url.pathname, `/server-management/v1/universes/42/places/555/game-servers/j-1/client-sessions/${GUID}/logs`);
  assert.equal(calls[0].url.searchParams.get("Filter"), 'severity in [2, 3] && search == "boom"', "warnings and errors by default");
  assert.equal(calls[0].url.searchParams.get("OrderBy"), "message_timestamp desc");
  assert.equal(calls[0].url.searchParams.get("MaxPageSize"), "100");
  assert.equal(calls[1].url.searchParams.get("MaxPageSize"), "50");
  assert.equal(calls[1].url.searchParams.get("PageToken"), "t1");
  assert.equal(r.lines.length, 150);
  assert.equal(r.nextPageToken, "t2", "more is there: its token comes back");

  // A page holding more than asked is cut at the limit, and what is not an object is dropped
  const generous = fakeEnv(() => json({ clientLogs: [null, "x", ...Array.from({ length: 100 }, () => ({ messageTimestampMs: "2026-12-08T10:00:00Z", severity: 3, message: "m" }))] }));
  const cut: any = await run("sessions.clientLogs", generous.ctx, { universeId: "42", placeId: "555", jobId: "j-1", sessionId: GUID, limit: 30 });
  assert.equal(cut.lines.length, 30);
  assert.ok(cut.lines.every((l: any) => typeof l === "object" && l !== null));

  const stuck = fakeEnv(() => json({ gameServerLogs: [{ messageTimestampMs: "2026-12-08T10:00:00Z", severity: 3, message: "x" }], nextPageToken: "same" }));
  await assert.rejects(run("servers.logs", stuck.ctx, { universeId: "42", placeId: "555", version: 121, jobId: "j-1", pageToken: "same" }), /same page token twice/);
  const servers = fakeEnv(() => json({ gameServers: [{ jobId: "j-1" }], totalCount: 1, nextPageToken: "s2" }));
  const list: any = await run("servers.logs", servers.ctx, { universeId: "42", placeId: "555", version: "121" });
  assert.equal(list.nextPageToken, "s2", "the next page of servers can be asked");
  await run("servers.logs", servers.ctx, { universeId: "42", placeId: "555", version: "121", pageToken: "s2" });
  assert.equal(servers.calls[1].url.searchParams.get("PageToken"), "s2");
  assert.equal(servers.calls[0].url.pathname, "/server-management/v1/universes/42/places/555/versions/121/game-servers", "without a job: the version's servers");
  assert.equal(list.gameServers[0].jobId, "j-1");
});

test("observability: the summary per version counts crashes and takes medians over finished sessions only; a running one does not move them", () => {
  const sessions = [
    session({ placeVersion: 121, exitReason: "Crashed", minFps: 10, clientUsedMemoryMegabytes: 900, durationMilliseconds: 60_000 }),
    session({ placeVersion: 121, exitReason: "Ended", minFps: 30, clientUsedMemoryMegabytes: 1100, durationMilliseconds: 120_000 }),
    session({ placeVersion: 121, exitReason: "Ended", minFps: 50, clientUsedMemoryMegabytes: 1300, durationMilliseconds: 600_000 }),
    session({ placeVersion: 121, exitReason: "Active", minFps: 1, clientUsedMemoryMegabytes: 5000, durationMilliseconds: 1000 }),
    session({ placeVersion: 120, exitReason: "Ended", minFps: 40, clientUsedMemoryMegabytes: 800, durationMilliseconds: 30_000 }),
    session({ placeVersion: null, exitReason: null }),
  ];
  const [v121, v120, none] = summarizeByVersion(sessions);
  assert.deepEqual(v121, { placeId: "555", version: 121, sessions: 4, finished: 3, crashed: 1, crashRate: 1 / 3, medianMinFps: 30, medianMemoryMb: 1100, medianDurationMs: 120_000 });
  assert.equal(v120.version, 120);
  assert.equal(v120.crashRate, 0);
  assert.deepEqual([none.version, none.finished, none.crashRate, none.medianMinFps], [null, 0, null, null]);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  // A version number is per place: version 120 of two places stays two rows
  const twoPlaces = summarizeByVersion([
    session({ placeId: "1", placeName: "Lobby", placeVersion: 120, exitReason: "Ended", minFps: 10 }),
    session({ placeId: "2", placeName: "World", placeVersion: 120, exitReason: "Ended", minFps: 50 }),
    session({ placeId: "2", placeName: "World", placeVersion: 121, exitReason: "Ended", minFps: 60 }),
  ]);
  assert.deepEqual(twoPlaces.map((v) => [v.placeId, v.placeName, v.version, v.sessions, v.medianMinFps]), [["2", "World", 121, 1, 60], ["2", "World", 120, 1, 50], ["1", "Lobby", 120, 1, 10]], "the place with more sessions first, newest version first in it");
  assert.deepEqual(relevantSessions(sessions, 3).map((s) => [s.exitReason, s.minFps]), [["Crashed", 10], ["Active", 1], ["Ended", 30]], "crashed first, then the lowest fps, a running session included");
  // Right after crashed, a session Roblox kept a log for: session-logs reads nothing of the others
  const logs = relevantSessions([
    session({ exitReason: "Ended", minFps: 5, hasSessionLog: false }),
    session({ exitReason: "Ended", minFps: 40, hasSessionLog: true }),
    session({ exitReason: "Crashed", minFps: 50, hasSessionLog: false }),
    session({ exitReason: "Crashed", minFps: 60, hasSessionLog: true }),
    session({ exitReason: "Ended", minFps: 3, hasSessionLog: undefined }),
  ], 5);
  assert.deepEqual(logs.map((s) => [s.exitReason, s.minFps, s.hasSessionLog]), [["Crashed", 60, true], ["Crashed", 50, false], ["Ended", 40, true], ["Ended", 3, undefined], ["Ended", 5, false]]);
});

test("observability: compare takes the crash rate from Roblox's exact counts, and a count at the 10,000 cap gives no rate", () => {
  const sample = [session({ exitReason: "Active", minFps: 2 }), session({ exitReason: "Crashed", minFps: 20, clientUsedMemoryMegabytes: 1500, durationMilliseconds: 90_000 })];
  const old = versionColumn({ version: 120, total: 1000, crashed: 30, ended: 970, sample });
  assert.equal(old.exactCrashRate, 0.03, "30 of 1000 ended, not the sample's 1 of 1");
  assert.equal(old.crashRate, 1, "the sample alone would say 100%");
  assert.equal(old.medianMinFps, 20, "the running session is left out of the medians");
  assert.equal(old.totalSaturated, false);
  const big = versionColumn({ version: 121, total: 10_000, crashed: 120, ended: 10_000, sample: [] });
  assert.equal(big.exactCrashRate, null);
  assert.equal(big.totalSaturated, true);
  assert.match(big.crashRateNote!, /cap of 10,000: narrow the window/);
  const fresh = versionColumn({ version: 122, total: 5, crashed: 0, ended: 0, sample: [] });
  assert.equal(fresh.exactCrashRate, null);
  assert.match(fresh.crashRateNote!, /no session of this version has ended yet/);
});

test("observability: a log line outside its session past a 2-minute margin is the device's clock; the end is the stop, else start plus duration, else now", () => {
  const H = 3_600_000;
  // The live session c8f976d6 (08/12/26): 22:09 to 22:11 UTC, its lines at 11:08 the next day
  const live = { startedTime: "2026-12-08T22:09:18.453+00:00", stoppedTime: "2026-12-08T22:11:03.646+00:00", durationMilliseconds: 105193, isActiveSession: false };
  const off = logClockOffMs(live, "2026-12-09T11:08:53.966Z", NOW + 10 * DAY);
  assert.ok(Math.abs(off - 12.96 * H) < 0.01 * H, `${off / H} h`);
  assert.equal(LOG_CLOCK_MARGIN_MS, 2 * 60_000);
  assert.equal(logClockOffMs(live, "2026-12-08T22:10:00Z", NOW), 0, "inside");
  assert.equal(logClockOffMs(live, "2026-12-08T22:12:30Z", NOW), 0, "inside the margin after the end");
  assert.equal(logClockOffMs(live, "2026-12-08T22:07:30Z", NOW), 0, "inside the margin before the start");
  assert.ok(logClockOffMs(live, "2026-12-08T22:14:00Z", NOW) > 0, "past the margin after the end");
  assert.ok(logClockOffMs(live, "2026-12-08T20:00:00Z", NOW) < 0, "before the start: behind");
  // No stop sent: a finished session ends at start plus duration; a running one at now
  const noStop = { startedTime: "2026-12-08T10:00:00Z", durationMilliseconds: 60_000, isActiveSession: false };
  assert.ok(logClockOffMs(noStop, "2026-12-08T11:00:00Z", NOW) > 0, "the duration ends it, not now");
  assert.equal(logClockOffMs({ ...noStop, isActiveSession: true }, "2026-12-08T11:00:00Z", NOW), 0, "running: now ends it");
  assert.equal(logClockOffMs(live, "not a time", NOW), 0, "an unreadable time prints as before");
  assert.equal(logClockOffMs({ startedTime: "?" }, "2026-12-09T11:08:53Z", NOW), 0);
});

test("observability: a sampled search reads at most 20 sessions, only those with a log and a job", () => {
  assert.equal(SESSION_SAMPLE_MAX, 20);
  const many = Array.from({ length: 30 }, (_, i) => session({ playSessionId: `${GUID.slice(0, -2)}${String(i).padStart(2, "0")}` }));
  assert.equal(sampleSessions(many).length, 20);
  assert.equal(sampleSessions(many, 50).length, 20, "a bigger ask stays at the cap");
  assert.equal(sampleSessions(many, 0).length, 0);
  assert.equal(sampleSessions(many, -3).length, 0, "a negative size never reads from the end");
  const mixed = [session({ hasSessionLog: false }), session({ placeId: "-1" }), session({ jobId: "" }), session({})];
  assert.equal(sampleSessions(mixed).length, 1);
});

test("observability: a connection that fails with no answer is read again once, through the same retry as a 504; a timeout is not; a second failure is the error, marked as no answer", async () => {
  // Live 08/12/26: "read ECONNRESET" and "other side closed" in the middle of a search
  let n = 0;
  const reset = fakeEnv(() => {
    if (n++ === 0) throw new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
    return json({ playSessions: [], totalCount: 3 });
  });
  const r: any = await run("sessions.query", reset.ctx, { universeId: "42" });
  assert.deepEqual([reset.calls.length, r.totalCount, r.retried], [2, 3, 1], "tried once more, the answer says so");
  const always = fakeEnv(() => {
    throw new TypeError("fetch failed", { cause: new Error("other side closed") });
  });
  const failed = await run("sessions.clientLogs", always.ctx, { universeId: "42", placeId: "555", jobId: "j-1", sessionId: GUID }).then(() => undefined, (e) => e);
  assert.equal(always.calls.length, 2, "one retry, no more");
  assert.ok(failed instanceof RobloxHttpError && failed.network === "failed" && failed.status === undefined);
  assert.match(failed.message, /Roblox did not answer \(other side closed\)/);
  assert.deepEqual(httpDetail(failed), { network: "failed" }, "what the hub passes on to the CLI");
  const slow = fakeEnv(() => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });
  const timedOut = await run("sessions.query", slow.ctx, { universeId: "42" }).then(() => undefined, (e) => e);
  assert.deepEqual([slow.calls.length, timedOut.network], [1, "timeout"], "a timeout already waited its whole time: not tried again");
});

test("observability: a 502, 503 or 504 is read again once; a second one, or a 429, is the error, carrying its status, retry-after and rate limit headers", async () => {
  // Real shapes from the live run (08/12/26): the session routes' limit headers, an upstream timeout
  const limitHeaders = { "x-ratelimit-limit": "50, 1000;w=60, 50;w=60", "x-ratelimit-remaining": "48" };
  const statuses = [504, 200];
  const once = fakeEnv(() => {
    const status = statuses.shift() ?? 200;
    return status === 200 ? json({ playSessions: [], totalCount: 3 }, limitHeaders) : new Response("upstream request timeout", { status });
  });
  const slept: number[] = [];
  once.ctx.env.sleep = async (ms: number) => void slept.push(ms);
  const r: any = await run("sessions.query", once.ctx, { universeId: "10502841145" });
  assert.equal(once.calls.length, 2, "one retry");
  assert.equal(r.totalCount, 3);
  assert.equal(r.retried, 1, "the answer says it came from a retry");
  assert.deepEqual(slept, [RETRY_WAIT_MS]);
  assert.equal(((await run("sessions.query", fakeEnv().ctx, { universeId: "42" })) as any).retried, undefined, "no retry: no field");
  for (const status of [502, 503]) {
    const answers = [status, 200];
    const again = fakeEnv(() => ((answers.shift() ?? 200) === 200 ? json({ clientLogs: [] }) : new Response("", { status })));
    const log: any = await run("sessions.clientLogs", again.ctx, { universeId: "10502841145", placeId: "102072869879193", jobId: "32b0ecda-1f2e-4c3d-9a8b-000000000000", sessionId: GUID });
    assert.equal(again.calls.length, 2, `${status} is tried again`);
    assert.equal(log.retried, 1);
  }
  // Twice: the error, with its status, so a caller can count it as not read
  const twice = fakeEnv(() => new Response("upstream request timeout", { status: 504, headers: { "retry-after": "3" } }));
  const slept2: number[] = [];
  twice.ctx.env.sleep = async (ms: number) => void slept2.push(ms);
  const timedOut = await run("sessions.query", twice.ctx, { universeId: "42" }).then(() => undefined, (e) => e);
  assert.ok(timedOut instanceof RobloxHttpError);
  assert.equal(timedOut.status, 504);
  assert.match(timedOut.message, /HTTP 504 upstream request timeout/);
  assert.equal(twice.calls.length, 2, "never more than one retry");
  assert.deepEqual(slept2, [3000], "Roblox's retry-after, when it names longer than the default wait");
  // A 429 is not tried again; its retry-after and limit headers come with the error
  const limited = fakeEnv(() => new Response('{"error":"Too many requests"}', { status: 429, headers: { "retry-after": "7", ...limitHeaders } }));
  const refused = await run("sessions.query", limited.ctx, { universeId: "42" }).then(() => undefined, (e) => e);
  assert.equal(limited.calls.length, 1);
  assert.ok(refused instanceof RobloxHttpError);
  assert.deepEqual([refused.status, refused.retryAfter], [429, 7]);
  assert.deepEqual(refused.limits, { "retry-after": "7", ...limitHeaders });
  assert.match(refused.message, /rate limit \(HTTP 429\): try again in 7 s/);
  assert.deepEqual(httpDetail(refused), { status: 429, retryAfter: 7, limits: refused.limits }, "what the hub passes on to the CLI");
  // A refused key names the measured scope, universe:read, and nothing else
  const denied = fakeEnv(() => new Response('{"message":"Forbidden"}', { status: 403 }));
  const noScope = await run("sessions.query", denied.ctx, { universeId: "42" }).then(() => undefined, (e) => e);
  assert.equal(denied.calls.length, 1, "a refusal is not tried again");
  assert.match(noScope.message, /refused the key \(HTTP 403[^)]*\)\. It needs universe:read, for this experience/);
  assert.ok(!/QueryPlaySessions/.test(noScope.message));
});

test("observability: compare gives each version its own rate window, all ending where the medians end (with no bounds given); only a version with a count at the cap narrows its start, by halves, sharing one request ceiling", async () => {
  const H = 3600_000;
  // The windows end 3 hours back (the medians' end); counts grow with the window's hours and stop at 10,000
  const END = NOW - SETTLE_MS;
  const counter = (perHour: { crashed: number; ended: number }[]) => {
    const asked: string[] = [];
    const count = async (v: number, exit: "Crashed" | "Ended", startMs: number) => {
      const hours = (END - startMs) / H;
      asked.push(`${v}:${exit}:${hours}`);
      return Math.min(TOTAL_CAP, Math.round(hours * (exit === "Crashed" ? perHour[v].crashed : perHour[v].ended)));
    };
    return { asked, count };
  };
  const first = (perHour: { crashed: number; ended: number }[], hours: number) => perHour.map((p) => ({ crashed: Math.min(TOTAL_CAP, p.crashed * hours), ended: Math.min(TOTAL_CAP, p.ended * hours) }));
  // Nothing capped: no request at all, both keep the whole window
  const calm = counter([{ crashed: 1, ended: 10 }, { crashed: 1, ended: 10 }]);
  const none = await rateWindows(END - 24 * H, END, first([{ crashed: 1, ended: 10 }, { crashed: 1, ended: 10 }], 24), calm.count);
  assert.deepEqual([none.extraRequests, calm.asked.length], [0, 0]);
  assert.deepEqual(none.windows.map((w) => [w.startMs, w.endMs, w.narrowed]), [[END - 24 * H, END, false], [END - 24 * H, END, false]]);
  // One version's ended capped at 24 h: 12 h still capped, 6 h exact, then its crashed again at 6 h;
  // the other version keeps its 24 hours and is not asked again (v289 had 1 crash of 602 when it shared the narrow window)
  const rates = [{ crashed: 20, ended: 1000 }, { crashed: 2, ended: 100 }];
  const one = counter(rates);
  const w = await rateWindows(END - 24 * H, END, first(rates, 24), one.count);
  assert.deepEqual(one.asked, ["0:Ended:12", "0:Ended:6", "0:Crashed:6"]);
  assert.equal(w.extraRequests, 3);
  assert.deepEqual(w.windows.map((x) => [x.startMs, x.endMs, x.narrowed, x.crashed, x.ended, x.note]), [
    [END - 6 * H, END, true, 120, 6000, undefined],
    [END - 24 * H, END, false, 48, 2400, undefined],
  ]);
  // Both capped, at different rates: they narrow in turns, each to its own start
  const two = [{ crashed: 20, ended: 1000 }, { crashed: 50, ended: 3000 }];
  const both = counter(two);
  const b = await rateWindows(END - 24 * H, END, first(two, 24), both.count);
  assert.deepEqual(both.asked, ["0:Ended:12", "1:Ended:12", "0:Ended:6", "1:Ended:6", "1:Ended:3", "0:Crashed:6", "1:Crashed:3"], "a round each, in turns");
  assert.deepEqual(b.windows.map((x) => [(END - x.startMs) / H, x.ended]), [[6, 6000], [3, 9000]]);
  // Still capped at the hour: that version keeps its capped count (no rate), the other its whole window
  const hot = [{ crashed: 50, ended: 20_000 }, { crashed: 2, ended: 100 }];
  const floor = counter(hot);
  const f = await rateWindows(END - 4 * H, END, first(hot, 4), floor.count);
  assert.deepEqual(floor.asked, ["0:Ended:2", "0:Ended:1"]);
  assert.equal(f.windows[0].startMs, END - NARROW_FLOOR_MS, "never below an hour");
  assert.match(f.windows[0].note!, /still at Roblox's cap of 10,000 in the 1 h to 2026-12-08 09:00 UTC, and compare narrows no further than an hour/);
  assert.equal(f.windows[1].note, undefined);
  assert.equal(versionColumn({ version: 1, total: 10_000, ...f.windows[0], sample: [] }, f.windows[0].note).exactCrashRate, null);
  assert.equal(versionColumn({ version: 2, total: 408, ...f.windows[1], sample: [] }, f.windows[1].note).exactCrashRate, 8 / 408);
  // Every count capped over 31 days: narrowing stops at the shared ceiling, and says to give hours
  const flood = [{ crashed: 100_000, ended: 100_000 }, { crashed: 100_000, ended: 100_000 }];
  const many = counter(flood);
  const m = await rateWindows(END - 31 * 24 * H, END, first(flood, 744), many.count);
  assert.equal(m.extraRequests, NARROW_MAX_REQUESTS);
  assert.equal(many.asked.length, NARROW_MAX_REQUESTS, "a fixed ceiling of extra requests, both versions together");
  for (const x of m.windows) assert.match(x.note!, /narrowing stopped after 16 extra requests: give a shorter window \(hours\)/);
  // The most a compare's rate windows spend: both ended counts uncap on the last step the ceiling
  // allows (16), then each version's crashed count is asked once more in its final window: 18.
  // With 1 + 6 counts, the span search's SPAN_MAX_REQUESTS and 2 x MEDIAN_SLICES slices, 49
  // requests: under the session routes' 50 a minute (MEDIAN_SLICES' comment)
  const late = [{ crashed: 1, ended: 2000 }, { crashed: 1, ended: 2000 }];
  const last = counter(late);
  const worst = await rateWindows(END - 31 * 24 * H, END, first(late, 744), last.count);
  assert.equal(worst.extraRequests, NARROW_MAX_REQUESTS + 2);
  assert.ok(worst.windows.every((x) => x.note === undefined && x.ended < TOTAL_CAP), "both exact in the end");
  assert.equal(1 + 6 + worst.extraRequests + SPAN_MAX_REQUESTS + 2 * MEDIAN_SLICES, 49);
  assert.ok(1 + 6 + worst.extraRequests + SPAN_MAX_REQUESTS + 2 * MEDIAN_SLICES < 50);
});

// Live round 3 (09/12/26): v291 stopped getting sessions at 20:19, 3 h before the windows' end, with
// its ended count at the cap over its whole span. Halving toward the shared end went from a capped
// window straight past its last session: "- (0/0)" over a 2.6 h window shown as measured
test("observability: a capped version that stopped getting sessions narrows inside its span, to its newest session, and every window it shows holds sessions of it; within the same request ceiling", async () => {
  const H = 3600_000;
  const END = NOW - SETTLE_MS;
  const FROM = END - 7 * 24 * H;
  /** Versions played from `a` to `b` at so many finished sessions an hour, as Roblox counts them in [start, end) */
  const played = (sides: { a: number; b: number; crashed: number; ended: number }[], from = FROM) => {
    const asked: string[] = [];
    const n = (v: number, exit: "Crashed" | "Ended", start: number, end: number) => {
      const p = sides[v];
      const hours = Math.max(0, Math.min(end, p.b) - Math.max(start, p.a)) / H;
      return Math.min(TOTAL_CAP, Math.round(hours * (exit === "Crashed" ? p.crashed : p.ended)));
    };
    const count = async (v: number, exit: "Crashed" | "Ended", start: number, end: number) => {
      asked.push(`${v}:${exit}:${(end - start) / H}`);
      return n(v, exit, start, end);
    };
    const first = sides.map((_, v) => ({ crashed: n(v, "Crashed", from, END), ended: n(v, "Ended", from, END) }));
    return { asked, count, first, n };
  };
  // v291: 26 h of sessions stopping 3.1 h before the end, 6,000 ended an hour; v292: the last 5.6 h, to the end
  const v291 = { a: END - 29 * H, b: END - 3.1 * H, crashed: 30, ended: 6000 };
  const v292 = { a: END - 5.6 * H, b: END, crashed: 35, ended: 7000 };
  // Before: no bounds, so v291 halves toward the shared end and its 2.6 h window holds none of its
  // sessions. Its counts there are both 0: that step is undone, and the note says why
  const old = played([v291, v292]);
  const before = await rateWindows(FROM, END, old.first, old.count);
  assert.equal(before.windows[0].note?.includes("held none of those sessions"), true, before.windows[0].note);
  assert.ok(before.windows[0].ended >= TOTAL_CAP, "the capped window stays, never the empty one");
  assert.ok(old.n(0, "Ended", before.windows[0].startMs, before.windows[0].endMs) > 0, "the window shown holds sessions of it");
  assert.equal(versionColumn({ version: 291, total: TOTAL_CAP, ...before.windows[0], sample: [] }, before.windows[0].note).exactCrashRate, null);
  // With what the compare knows (its span's start, its newest session): the window ends at its
  // newest session, inside its span, and gives a real rate
  const now = played([v291, v292]);
  const bounds = [{ startMs: END - 29 * H - 10 * 60_000, newestMs: v291.b - 1 }, { startMs: END - 5.6 * H, newestMs: END - 60_000 }];
  const after = await rateWindows(FROM, END, now.first, now.count, bounds);
  const [w291, w292] = after.windows;
  assert.equal(w291.endMs, v291.b, "just after its newest session");
  assert.equal(w291.newestMs, v291.b - 1);
  assert.ok(w291.startMs >= bounds[0].startMs && w291.endMs - w291.startMs >= NARROW_FLOOR_MS, "inside its span, an hour at least");
  assert.ok(w291.ended > 0 && w291.ended < TOTAL_CAP && w291.crashed > 0, `${w291.crashed}/${w291.ended}`);
  assert.deepEqual([w291.crashed, w291.ended], [now.n(0, "Crashed", w291.startMs, w291.endMs), now.n(0, "Ended", w291.startMs, w291.endMs)], "the counts of the window shown");
  assert.equal(w291.note, undefined);
  assert.ok(Math.abs(versionColumn({ version: 291, total: TOTAL_CAP, ...w291, sample: [] }).exactCrashRate! - 30 / 6030) < 0.0005);
  // Halving from its span's 26 h instead of 7 days: 4 steps and a recount, not 8
  assert.deepEqual(now.asked.filter((x) => x.startsWith("0:")).map((x) => x.split(":").slice(0, 2).join(":")), ["0:Ended", "0:Ended", "0:Ended", "0:Ended", "0:Crashed"]);
  assert.ok(now.asked.filter((x) => x.startsWith("0:")).every((x) => Number(x.split(":")[2]) < 14), "the first step halves its 26 h span, not the 7 days");
  // v292 is still played (its newest session a minute before the end): its window ends at the shared end
  assert.equal(w292.endMs, END);
  assert.equal(w292.newestMs, undefined);
  assert.ok(w292.ended < TOTAL_CAP && w292.ended > 0);
  // A capped version still played keeps exactly what it had without bounds; an uncapped one is never bounded
  const plain = played([{ a: FROM, b: END, crashed: 20, ended: 1000 }, { a: FROM, b: END, crashed: 2, ended: 50 }]);
  const plainBefore = await rateWindows(FROM, END, plain.first, plain.count);
  const plainAfter = await rateWindows(FROM, END, plain.first, plain.count, [{ startMs: FROM, newestMs: END - 1000 }, { startMs: FROM + 2 * H, newestMs: END - 5 * H }]);
  assert.deepEqual(plainAfter, plainBefore);
  assert.deepEqual(plainAfter.windows[1], { startMs: FROM, endMs: END, narrowed: false, crashed: 2 * 168, ended: 50 * 168 }, "uncapped: the whole window");
  // The ceiling: both versions stopped long before the end and capped in any window down to the
  // floor. The rate windows still spend at most NARROW_MAX_REQUESTS + 2 (the compare's 49)
  const flood = played([{ a: FROM, b: END - 30 * H, crashed: 100_000, ended: 100_000 }, { a: FROM, b: END - 50 * H, crashed: 100_000, ended: 100_000 }]);
  const most = await rateWindows(FROM, END, flood.first, flood.count, [{ startMs: FROM, newestMs: END - 30 * H - 1 }, { startMs: FROM, newestMs: END - 50 * H - 1 }]);
  assert.equal(most.extraRequests, NARROW_MAX_REQUESTS);
  for (const w of most.windows) assert.ok(flood.n(most.windows.indexOf(w), "Ended", w.startMs, w.endMs) > 0, "every window holds sessions");
  // The most it spends: over 31 days, both stopped versions uncap on the last step the ceiling
  // allows (8 halvings each, 714 h and 694 h down to 2.8 h and 2.7 h), then a recount each: 18, as
  // before, so the compare's worst case stays 49
  const FROM31 = END - 31 * 24 * H;
  const late = played([{ a: FROM31, b: END - 30 * H, crashed: 1, ended: 2000 }, { a: FROM31, b: END - 50 * H, crashed: 1, ended: 2000 }], FROM31);
  const worst = await rateWindows(FROM31, END, late.first, late.count, [{ startMs: FROM31, newestMs: END - 30 * H - 1 }, { startMs: FROM31, newestMs: END - 50 * H - 1 }]);
  assert.equal(worst.extraRequests, NARROW_MAX_REQUESTS + 2);
  assert.equal(late.asked.length, NARROW_MAX_REQUESTS + 2);
  assert.deepEqual(worst.windows.map((w) => w.endMs), [END - 30 * H, END - 50 * H]);
  assert.ok(worst.windows.every((w, v) => w.note === undefined && w.ended > 0 && w.ended < TOTAL_CAP && w.ended === late.n(v, "Ended", w.startMs, w.endMs)), "both exact, both non-empty");
  assert.equal(1 + 6 + worst.extraRequests + SPAN_MAX_REQUESTS + 2 * MEDIAN_SLICES, 49, "the compare's worst case is unchanged");
});

test("observability: a window in hours, and the compare's medians over sessions that had time to end", () => {
  const H = 3600_000;
  assert.equal(windowStartHours(NOW, 6), new Date(NOW - 6 * H).toISOString());
  assert.equal(windowStartHours(NOW, 744), windowStart(NOW, 31), "31 days in hours is the same start");
  assert.throws(() => windowStartHours(NOW, 0), /hours must be a whole number from 1 to 744/);
  assert.throws(() => windowStartHours(NOW, 745), /hours must be a whole number from 1 to 744/);
  assert.deepEqual(medianWindow(NOW - 7 * DAY, NOW), { startTime: new Date(NOW - 7 * DAY).toISOString(), endTime: new Date(NOW - SETTLE_MS).toISOString() });
  assert.equal(SETTLE_MS, 3 * H);
  // A 2-hour window: its end stops half of it back, never before its start
  assert.deepEqual(medianWindow(NOW - 2 * H, NOW), { startTime: new Date(NOW - 2 * H).toISOString(), endTime: new Date(NOW - H).toISOString() });
});

test("observability: the medians' window in equal slices that follow each other, their union holds each session once, and a count of one reads as one", () => {
  const H = 3600_000;
  assert.equal(MEDIAN_SLICES, 6);
  // A window whose length does not divide by 6: whole milliseconds, no gap, the last slice ends at the end
  const start = NOW - 7 * DAY + 60_001;
  const end = NOW - SETTLE_MS;
  const slices = medianSlices(start, end);
  assert.equal(slices.length, 6);
  assert.equal(slices[0].startTime, new Date(start).toISOString());
  assert.equal(slices[5].endTime, new Date(end).toISOString());
  for (let i = 0; i < 5; i++) assert.equal(slices[i].endTime, slices[i + 1].startTime);
  const lengths = slices.map((s) => Date.parse(s.endTime) - Date.parse(s.startTime));
  assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1, String(lengths));
  assert.deepEqual(medianSlices(NOW - 2 * H, NOW, 2).map((s) => s.endTime), [new Date(NOW - H).toISOString(), new Date(NOW).toISOString()]);
  const a = session({ playSessionId: GUID });
  const b = session({ playSessionId: GUID.replace(/c$/, "d") });
  assert.deepEqual(unionSessions([[a], [a, b], []]), [a, b], "a session on a slice's edge counts once");
  assert.equal(MEDIAN_MIN_SESSIONS, 30);
  assert.deepEqual([counted(1, "session"), counted(2, "session"), counted(0, "line"), counted(1, "extra request")], ["1 session", "2 sessions", "0 lines", "1 extra request"]);
  // One number format in every play-sessions and session-logs line (live 08/12/26: "3000" beside "10,000+")
  assert.deepEqual([fmtCount(3000), fmtCount(999), counted(3000, "session")], ["3,000", "999", "3,000 sessions"]);
});

// Live 08/12/26: v291 got 500 sessions from 1 of 6 slices (5 minutes) with the default 7 days,
// because the slices tiled the whole window and v291 was played only in its last day. Each
// version's slices now tile the span it was played in, found from counts
test("observability: span search finds where each version's finished sessions start in the window, early by a few percent at worst, never late, within its request ceiling", async () => {
  const H = 3600_000;
  const END = NOW - SETTLE_MS;
  const FROM = END - 7 * 24 * H + 3 * H;
  /** A version's finished sessions: one every `everyMs` from `firstMs` to the end */
  const played = (firstMs: number, everyMs: number) => {
    const out: PlaySession[] = [];
    for (let t = firstMs, i = 0; t < END; t += everyMs, i++) out.push(session({ playSessionId: `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, startedTime: new Date(t).toISOString(), exitReason: "Ended" }));
    return out;
  };
  /** As Roblox: the count of [FROM, until) and the 500 most recently started of them */
  const prober = (lists: PlaySession[][]) => {
    const asked: [number, number][] = [];
    const probe = async (v: number, until: number) => {
      asked.push([v, until]);
      const inside = lists[v].filter((x) => Date.parse(x.startedTime) >= FROM && Date.parse(x.startedTime) < until);
      return { count: Math.min(TOTAL_CAP, inside.length), sessions: inside.slice(-500).reverse() };
    };
    return { asked, probe };
  };
  const newest = (list: PlaySession[]) => ({ sessions: list.slice(-500), complete: list.length <= 500 });

  // The live shape: v291 played the last 24 hours, every 10 s (8,640 finished, far over 500 per answer);
  // the other version the whole window. The whole-window one costs one count
  const lateFirst = END - 24 * H + 7 * 60_000;
  const live = [played(FROM + 20 * 60_000, 10_000), played(lateFirst, 10_000)];
  const a = prober(live);
  const r = await spanStarts(FROM, END, [newest(live[0]), newest(live[1])], a.probe);
  assert.ok(r.requests <= SPAN_MAX_REQUESTS, `${r.requests} counts`);
  assert.deepEqual([r.starts[0]!.startMs, r.starts[0]!.how, r.starts[0]!.requests], [FROM, "window", 1], "played the whole window: one count, the window's start");
  const late = r.starts[1]!;
  assert.ok(late.how === "search" || late.how === "exact", late.how);
  assert.ok(late.startMs <= lateFirst, "never late: no session of the span is left out");
  assert.ok(lateFirst - late.startMs <= SPAN_TOLERANCE * (END - late.startMs), `early by ${(lateFirst - late.startMs) / 60_000} min, within ${SPAN_TOLERANCE * 100}% of the span`);
  assert.equal(r.requests, a.asked.length);
  // Its MEDIAN_SLICES slices all hold sessions (before: 1 of 6)
  const slices = medianSlices(late.startMs, END);
  assert.ok(slices.every((sl) => live[1].some((x) => Date.parse(x.startedTime) >= Date.parse(sl.startTime) && Date.parse(x.startedTime) < Date.parse(sl.endTime))), "every slice of the span holds sessions");

  // What the compare already has: an answer that held every finished session gives the exact start, no count
  const few = played(END - 30 * H, 15 * 60_000);
  const free = await spanStarts(FROM, END, [{ sessions: few, complete: true }], async () => assert.fail("no count needed"));
  assert.deepEqual([free.starts[0], free.requests], [{ startMs: Date.parse(few[0].startedTime), how: "exact", requests: 0 }, 0]);
  // No finished session in the window: not searched
  assert.deepEqual((await spanStarts(FROM, END, [null], async () => assert.fail("not searched"))).starts, [null]);

  // An answer that never helps (a count above 0 with no session sent, the start at the very end):
  // the ceiling holds, both versions in turns, and the start is early, said with its uncertainty
  const asked: number[] = [];
  const stubborn = await spanStarts(FROM, END, [{ sessions: [], complete: false }, { sessions: [], complete: false }], async (v, until) => {
    asked.push(v);
    return { count: until > END - 60_000 ? 1 : 0, sessions: [] };
  });
  assert.equal(stubborn.requests, SPAN_MAX_REQUESTS, "never past its ceiling");
  assert.deepEqual(asked, Array.from({ length: SPAN_MAX_REQUESTS }, (_, i) => i % 2), "the versions in turns");
  for (const x of stubborn.starts) {
    assert.equal(x!.how, "budget");
    assert.ok(x!.startMs < END - 60_000 && x!.uncertainMs! > 0, "early, never late");
  }
  // A smaller budget (a count spent on a version with no finished session) is honoured too
  assert.equal((await spanStarts(FROM, END, [{ sessions: [], complete: false }], async () => ({ count: 1, sessions: [] }), 0)).requests, 0);
});

test("cloud check: a key without universe:read leaves out production_sessions and production_session_logs", async () => {
  const cases: [unknown[], boolean][] = [
    [[{ name: "universe", operations: ["write"] }], true],
    [[{ name: "universe", operations: ["read"], universeIds: ["10502841145"] }], false],
  ];
  for (const [scopes, missing] of cases) {
    const { ctx } = fakeEnv(() => json({ name: "k", enabled: true, expired: false, scopes }));
    const info: any = await keyInfoOps.keyInfo.run(ctx, {});
    const sessions = info.missing.find((t: any) => t.tool === "production_sessions / production_session_logs");
    assert.equal(!!sessions, missing, JSON.stringify(info.missing));
    if (missing) assert.deepEqual(sessions.missing, ["universe:read"]);
  }
  assert.equal(OBSERVABILITY_SCOPE, "universe:read");
});

// Observability phase 2 (his call, 08/12/26): one text search for session-logs and the alert's example

/** A fake call: crashed and ended sessions, the ids whose log holds the text, the ids whose log fails */
function searchFake(o: { crashed: number; ended: number; hits?: number[]; failing?: Record<number, number>; noAnswer?: Record<number, "failed" | "timeout">; endedQuery?: Error }) {
  const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const of = (i: number, exitReason: string): PlaySession => session({ playSessionId: sid(i), jobId: `job-${i}`, exitReason });
  const crashed = Array.from({ length: o.crashed }, (_, i) => of(i + 1, "Crashed"));
  const ended = Array.from({ length: o.ended }, (_, i) => of(i + 101, "Ended"));
  const calls: { op: string; args: any }[] = [];
  const call = async (op: string, args: any) => {
    calls.push({ op, args });
    if (op === "sessions.query") {
      if (args.query.exitReasons?.[0] === "Ended" && o.endedQuery) throw o.endedQuery;
      const list = args.query.exitReasons?.[0] === "Ended" ? ended : crashed;
      return { playSessions: list, totalCount: list.length };
    }
    const n = Number(args.sessionId.slice(-12));
    if (o.failing?.[n]) throw new RobloxHttpError(`HTTP ${o.failing[n]}`, { status: o.failing[n] });
    // As the hub's op throws it after its one retry: Roblox gave no answer at all
    if (o.noAnswer?.[n]) throw new RobloxHttpError(`the client log of session ${sid(n)}: Roblox did not answer (${o.noAnswer[n] === "timeout" ? "no answer in time" : "read ECONNRESET"})`, { network: o.noAnswer[n] });
    return { lines: o.hits?.includes(n) ? [{ messageTimestampMs: "x", severity: 3, message: `line of ${n}` }] : [] };
  };
  return { call, calls, sid, reads: () => calls.filter((c) => c.op === "sessions.clientLogs").map((c) => Number(c.args.sessionId.slice(-12))) };
}

test("log search: crashed sessions are read before ended ones, the ended query only when the budget is not spent, and an exit reason given keeps one query", async () => {
  const { searchSessionLogs } = await import("../cloud/observability.js");
  const f = searchFake({ crashed: 5, ended: 30, hits: [3, 104] });
  const all = await searchSessionLogs(f.call, { universeId: "42", text: "boom boom", query: { startTime: "t" } });
  assert.deepEqual(f.calls.filter((c) => c.op === "sessions.query").map((c) => c.args.query), [
    { startTime: "t", hasSessionLog: true, exitReasons: ["Crashed"] },
    { startTime: "t", hasSessionLog: true, exitReasons: ["Ended"] },
  ]);
  assert.deepEqual(f.reads(), [1, 2, 3, 4, 5, ...Array.from({ length: 15 }, (_, i) => 101 + i)], "the 5 crashed, then 15 ended: 20 in all");
  assert.deepEqual(all.hits.map((h) => h.session.playSessionId), [f.sid(3), f.sid(104)], "without stopAtFirst the whole budget is read");
  assert.deepEqual(all.groups, [{ exit: "Crashed", matching: 5, read: 5 }, { exit: "Ended", matching: 30, read: 15 }]);
  assert.equal(all.requests, 22);
  assert.equal(f.calls.find((c) => c.op === "sessions.clientLogs")!.args.search, "boom boom");
  assert.equal(f.calls.find((c) => c.op === "sessions.clientLogs")!.args.limit, 1);

  const full = searchFake({ crashed: 30, ended: 30 });
  const r = await searchSessionLogs(full.call, { universeId: "42", text: "boom boom", query: {} });
  assert.equal(full.calls.filter((c) => c.op === "sessions.query").length, 1, "the crashed ones fill the budget: no ended query");
  assert.deepEqual(r.groups.map((g) => g.exit), ["Crashed"]);

  const given = searchFake({ crashed: 30, ended: 30 });
  const g = await searchSessionLogs(given.call, { universeId: "42", text: "boom boom", query: { exitReasons: ["Crashed"] }, budget: 4 });
  assert.deepEqual(given.calls.filter((c) => c.op === "sessions.query").map((c) => c.args.query), [{ exitReasons: ["Crashed"], hasSessionLog: true }]);
  assert.deepEqual([g.groups, given.reads()], [[{ exit: null, matching: 30, read: 4 }], [1, 2, 3, 4]]);
});

test("log search: stopAtFirst stops at the first hit; ids already read are skipped; a log that fails after its retry is not read and the search goes on; a 429 stops it; other errors throw", async () => {
  const { searchSessionLogs } = await import("../cloud/observability.js");
  const f = searchFake({ crashed: 10, ended: 10, hits: [4, 7] });
  const first = await searchSessionLogs(f.call, { universeId: "42", text: "boom boom", query: {}, stopAtFirst: true, skip: [f.sid(1), f.sid(2)] });
  assert.deepEqual(f.reads(), [3, 4], "1 and 2 skipped, stopped at 4");
  assert.deepEqual([first.hits.length, first.read.map((s) => s.playSessionId), first.requests], [1, [f.sid(3), f.sid(4)], 3]);
  assert.equal(f.calls.filter((c) => c.op === "sessions.query").length, 1, "found among the crashed: no ended query");

  const flaky = searchFake({ crashed: 3, ended: 2, hits: [102], failing: { 2: 504 } });
  const r = await searchSessionLogs(flaky.call, { universeId: "42", text: "boom boom", query: {}, stopAtFirst: true });
  assert.deepEqual(flaky.reads(), [1, 2, 3, 101, 102]);
  assert.deepEqual(r.notRead, [{ sessionId: flaky.sid(2), status: 504 }]);
  assert.deepEqual(r.read.map((s) => s.playSessionId), [flaky.sid(1), flaky.sid(3), flaky.sid(101), flaky.sid(102)], "the failed one is not read");
  assert.equal(r.hits[0].session.playSessionId, flaky.sid(102));

  const limited = searchFake({ crashed: 5, ended: 5, failing: { 3: 429 } });
  const l = await searchSessionLogs(limited.call, { universeId: "42", text: "boom boom", query: {} });
  assert.deepEqual([limited.reads(), l.read.length, !!l.stopped], [[1, 2, 3], 2, true]);
  assert.equal(limited.calls.filter((c) => c.op === "sessions.query").length, 1, "stopped: no ended query");

  const refused = searchFake({ crashed: 5, ended: 5, failing: { 2: 403 } });
  await assert.rejects(searchSessionLogs(refused.call, { universeId: "42", text: "boom boom", query: {} }), /HTTP 403/);
  assert.equal((await searchSessionLogs(searchFake({ crashed: 5, ended: 5 }).call, { universeId: "42", text: "boom boom", query: {}, budget: 99 })).read.length, 10, "a budget above 20 is 20, and 10 is all there is");
});

// Live 08/12/26: ECONNRESET and "other side closed" in the middle of a search threw away every log
// already read, twice in three runs; and a 429 or a network error on the ended sessions' query
// failed the whole search
test("log search: a log with no answer at all after its retry is not read and the search goes on; the ended query failing keeps the crashed results", async () => {
  const { searchSessionLogs } = await import("../cloud/observability.js");
  const net = searchFake({ crashed: 4, ended: 3, hits: [3, 102], noAnswer: { 2: "failed", 4: "timeout" } });
  const r = await searchSessionLogs(net.call, { universeId: "42", text: "boom boom", query: {} });
  assert.deepEqual(net.reads(), [1, 2, 3, 4, 101, 102, 103], "the search went on past both");
  assert.deepEqual(r.notRead, [{ sessionId: net.sid(2), network: "failed" }, { sessionId: net.sid(4), network: "timeout" }]);
  assert.deepEqual([r.read.length, r.hits.map((h) => h.session.playSessionId), r.stopped, r.unasked], [5, [net.sid(3), net.sid(102)], undefined, undefined]);
  // An older hub sends only the message: read the same
  const old = new Error("the client log of session x: Roblox did not answer (other side closed)");
  assert.deepEqual([networkFailure(old), networkFailure(new Error("x: Roblox did not answer (no answer in time)")), networkFailure(new RobloxHttpError("HTTP 504", { status: 504 })), networkFailure(new Error("boom"))], ["failed", "timeout", undefined, undefined]);

  // The ended sessions' query answers 429: what the crashed ones gave is kept, the search stops
  const limited = searchFake({ crashed: 3, ended: 5, hits: [2], endedQuery: new RobloxHttpError("Roblox's rate limit (HTTP 429): try again in 9 s", { status: 429, retryAfter: 9 }) });
  const l = await searchSessionLogs(limited.call, { universeId: "42", text: "boom boom", query: {} });
  assert.deepEqual([limited.reads(), l.hits.length, l.groups.map((g) => g.exit), l.stopped], [[1, 2, 3], 1, ["Crashed"], { retryAfter: 9 }]);
  assert.deepEqual([l.unasked?.exit, l.unasked?.status, l.requests], ["Ended", 429, 5]);
  // ... or no answer at all: kept too, and not a stop (no rate limit)
  const cut = searchFake({ crashed: 2, ended: 5, endedQuery: new RobloxHttpError("the play sessions of universe 42: Roblox did not answer (fetch failed)", { network: "failed" }) });
  const c = await searchSessionLogs(cut.call, { universeId: "42", text: "boom boom", query: {} });
  assert.deepEqual([c.read.length, c.stopped, c.unasked?.network, c.unasked?.exit], [2, undefined, "failed", "Ended"]);
  // The first query failing leaves nothing: the error is the answer
  const firstFails = searchFake({ crashed: 2, ended: 2 });
  const failing = async (op: string, args: any) => {
    if (op === "sessions.query") throw new RobloxHttpError("HTTP 429", { status: 429 });
    return firstFails.call(op, args);
  };
  await assert.rejects(searchSessionLogs(failing, { universeId: "42", text: "boom boom", query: {} }), /HTTP 429/);
});

test("log search: the text of an Analytics message is its longest stretch between placeholders, at most 100 characters, quoted for the CEL filter", async () => {
  const { searchTextOf, SEARCH_TEXT_MAX } = await import("../cloud/observability.js");
  assert.equal(searchTextOf("[RemoteGuard] dropei GachaRoll de <Player>: 26/s acima do limite 25/s"), "[RemoteGuard] dropei GachaRoll de");
  assert.equal(searchTextOf("not enough memory"), "not enough memory");
  assert.equal(searchTextOf("The Parent property of RollItem_007 is locked, current parent: NULL, new parent Scroll"), "The Parent property of RollItem_007 is locked, current parent: NULL, new parent Scroll");
  assert.equal(searchTextOf(`${"x".repeat(150)} <Player>`)!.length, SEARCH_TEXT_MAX);
  assert.equal(searchTextOf("Script timeout\nStack Begin\nScript 'ServerScriptService.Loop', Line 3"), "Script 'ServerScriptService.Loop', Line 3", "a line break splits too: the log route refuses control characters");
  assert.equal(searchTextOf("<Player> left <Number>"), undefined, "under 8 characters: nothing to search for");
  assert.equal(searchTextOf(""), undefined);
  assert.equal(searchTextOf(undefined), undefined);
  // The raw text, quoted once by the filter
  assert.equal(logFilter([2, 3], searchTextOf('attempt to index nil with "Price" \\ here')), 'severity in [2, 3] && search == "attempt to index nil with \\"Price\\" \\\\ here"');
});
