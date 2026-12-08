import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { logFilter, median, medianWindow, NARROW_FLOOR_MS, NARROW_MAX_REQUESTS, OBSERVABILITY_OPS, OBSERVABILITY_SCOPE, rateWindows, relevantSessions, RETRY_WAIT_MS, sampleSessions, SESSION_SAMPLE_MAX, SETTLE_MS, summarizeByVersion, TOTAL_CAP, versionColumn, windowStart, windowStartHours, type PlaySession } from "../cloud/observability.js";
import { httpDetail, RobloxHttpError } from "../cloud/http.js";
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

test("observability: compare gives each version its own rate window, all ending where the medians end; only a version with a count at the cap narrows its start, by halves, sharing one request ceiling", async () => {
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
