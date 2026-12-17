import { RobloxError } from "../control/roblox.js";
import { hasHiddenCharacters } from "./approve.js";
import { cloudRequest, networkFailure, RobloxHttpError, wholeId } from "./http.js";
import { universeLabel } from "./live-http.js";
import type { CloudContext, CloudOp } from "./ops.js";

/**
 * Roblox's Game Server API (Open Cloud beta, 17/12/26): a server of a place started with no Studio
 * open, that stays up between scripts (until stopped, or three minutes idle), so several Luau
 * tasks run one after the other on the same state. Two kinds: TEAM_TEST, a playtest server (up to
 * five per place, the latest version or one chosen), and TEAM_CREATE, the place's live edit
 * session (one per place, the same one Studio edits in), where a task's calls to Roblox's cloud
 * run with the key's own scopes (SavePlaceAsync today, DataStores later).
 *
 * What is a write (Quack's app asks first): every script run, since it runs as the experience and
 * may reach its DataStores, and joining or stopping the Team Create server, which is the place
 * itself. Starting and stopping a Team Test server changes nothing in the game: no Accept.
 */

const READ = "universe.place.luau-execution-session:read";
const WRITE = "universe.place.luau-execution-session:write";
const BASE = "https://apis.roblox.com/game-runtime/v1";
/** The approval dialog shows the script whole (the same limits as luau_run) */
const MAX_LINES = 40;
const MAX_CHARS = 4000;
const LOG_PAGES_MAX = 10;
/** A server's GET answers 404 for a few seconds after its create (Roblox's reference) */
const REGISTER_WAIT_MS = 60_000;
/** Every call but a create shares 45 a minute: a poll every 2 s is 30 of them */
const POLL_MS = 2000;
const SEVERITY = ["output", "info", "warning", "error"];
const TYPES = ["TEAM_TEST", "TEAM_CREATE"] as const;
type ServerType = (typeof TYPES)[number];

/** A job or task id for a URL: Roblox's ids are GUID-like, nothing else goes in */
function segment(raw: unknown, what: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!/^[\w-]{1,100}$/.test(s)) throw new RobloxError(`${what} must be the id Roblox gave (letters, digits, - and _)`);
  return s;
}

function serverType(raw: unknown): ServerType {
  const t = String(raw ?? "TEAM_TEST").trim().toUpperCase().replace(/[- ]/g, "_");
  if (!(TYPES as readonly string[]).includes(t)) throw new RobloxError(`type must be TEAM_TEST or TEAM_CREATE, not ${String(raw)}`);
  return t as ServerType;
}

function where(a: Record<string, any>) {
  const universeId = wholeId(a.universeId, "universeId");
  const placeId = wholeId(a.placeId, "placeId");
  return { universeId, placeId, servers: `${BASE}/universes/${universeId}/places/${placeId}/game-servers` };
}

/** The id at the end of a path Roblox answered (…/game-servers/{jobId}, …/tasks/{taskId}) */
function lastId(path: unknown, after: string): string | undefined {
  const m = typeof path === "string" ? new RegExp(`${after}/([\\w-]+)$`).exec(path) : null;
  return m?.[1];
}

interface ServerInfo { jobId?: string; type?: string; status?: string; version?: number; created?: string; path?: string }

/** A server as Roblox answered it; a field Roblox left out stays out (a merge never blanks one) */
function server(json: any): ServerInfo {
  const out: ServerInfo = {
    jobId: lastId(json?.path, "game-servers"),
    type: json?.serverType,
    status: json?.status,
    version: json?.placeVersion,
    created: json?.createTime,
    path: json?.path,
  };
  for (const k of Object.keys(out) as (keyof ServerInfo)[]) if (out[k] === undefined) delete out[k];
  return out;
}

function scriptArg(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new RobloxError("script is required");
  if (raw.length > MAX_CHARS) throw new RobloxError(`the script has ${raw.length} characters: the approval shows the whole script, so at most ${MAX_LINES} lines and ${MAX_CHARS} characters`);
  if (hasHiddenCharacters(raw)) throw new RobloxError("the script has hidden characters (controls, bidi or other format characters, variation selectors): the approval must show exactly what runs, so they are refused");
  const lines = raw.replace(/(\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/).length;
  if (lines > MAX_LINES || raw.length > MAX_CHARS) {
    throw new RobloxError(`the script has ${lines} lines and ${raw.length} characters: the approval shows the whole script, so at most ${MAX_LINES} lines and ${MAX_CHARS} characters`);
  }
  return raw;
}

/** A script's time limit: 1 to 300 s, 60 when not given; anything else is refused before any dialog */
function timeoutArg(given: unknown): number {
  if (given === undefined || given === null) return 60;
  const n = Number(given);
  if (typeof given === "boolean" || !Number.isInteger(n) || n < 1 || n > 300) throw new RobloxError("timeoutSeconds must be a whole number from 1 to 300");
  return n;
}

/** The server is not there (stopped, idle, never started): told apart from a refusal or a wrong id */
class ServerNotFound extends RobloxError {}

async function getServer(ctx: CloudContext, a: Record<string, any>, waitForRegister: boolean) {
  const { placeId, servers } = where(a);
  const jobId = segment(a.jobId, "jobId");
  const until = ctx.env.now() + (waitForRegister ? REGISTER_WAIT_MS : 0);
  for (;;) {
    const answer = await cloudRequest(ctx.env, { url: `${servers}/${jobId}`, what: `game server ${jobId} of place ${placeId}`, permission: READ, allow404: true });
    if (answer.status !== 404) {
      if (!answer.json || typeof answer.json !== "object" || Array.isArray(answer.json) || (!answer.json.path && !answer.json.status)) throw new RobloxError(`game server ${jobId}: Roblox's answer is not a server (${String(answer.text ?? "").slice(0, 200) || "empty"})`);
      return server(answer.json);
    }
    if (ctx.env.now() >= until) throw new ServerNotFound(`game server ${jobId} of place ${placeId}: not found (stopped, idle for three minutes, or never started)`);
    await ctx.env.sleep(POLL_MS);
  }
}

/** A task has finished in one of these (Roblox's task states: QUEUED, PROCESSING, then one of them) */
const DONE = new Set(["COMPLETE", "FAILED", "CANCELLED"]);

async function taskLogs(ctx: CloudContext, servers: string, jobId: string, taskId: string) {
  const lines: { at?: string; level: string; message: string }[] = [];
  let pageToken = "";
  let pages = 0;
  for (; pages < LOG_PAGES_MAX; pages++) {
    const answer = await cloudRequest(ctx.env, {
      url: `${servers}/${jobId}/tasks/${taskId}/logs${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ""}`,
      what: `the logs of task ${taskId}`,
      permission: READ,
      allow404: true,
    });
    if (answer.status !== 404 && (!answer.json || typeof answer.json !== "object" || Array.isArray(answer.json))) throw new RobloxError(`the logs of task ${taskId}: Roblox's answer is not a log page (${answer.text.slice(0, 200) || "empty"})`);
    // A 404 is not "no lines": the logs could not be read (not there yet, or gone after 24 h)
    if (answer.status === 404) return { lines, more: "the logs could not be read (Roblox answered 404)" };
    const entries = answer.json?.gameServerLogs ?? [];
    if (!Array.isArray(entries)) throw new RobloxError(`the logs of task ${taskId}: Roblox's gameServerLogs is not a list`);
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const level = e.severity === undefined || e.severity === null ? "output" : SEVERITY[Number(e.severity)] ?? `severity ${String(e.severity)}`;
      lines.push({ at: e.messageTimestampMs, level, message: String(e.message ?? "") });
    }
    pageToken = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : "";
    if (!pageToken) break;
  }
  return { lines, more: pageToken ? `the logs go on past ${LOG_PAGES_MAX} pages: not read` : undefined };
}

/** A task answer Roblox sent: an object with a state, or an error (never a task with every field empty) */
function taskAnswer(json: any, taskId: string): any {
  if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.state !== "string" || !json.state) throw new RobloxError(`task ${taskId}: Roblox's answer is not a task (no state)`);
  return json;
}

/**
 * A task's return values. Measured on PA (17/12/26): Roblox sends each one as its JSON text
 * (`return "a", 1` came back as ["\"a\"", "1"]), so each is decoded; a text that is not JSON stays as sent
 */
export function decodeResults(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((v) => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  });
}

function task(json: any) {
  return {
    taskId: lastId(json?.path, "tasks"),
    state: json?.state,
    created: json?.createTime,
    updated: json?.updateTime,
    timeoutSeconds: json?.timeoutSeconds,
    results: decodeResults(json?.output?.results),
    error: json?.error ? `${json.error.code ?? ""} ${json.error.message ?? ""}`.trim() : undefined,
  };
}

/** Starts a server and waits until Roblox knows it (a GET that answers) */
async function start(ctx: CloudContext, a: Record<string, any>, type: ServerType) {
  const { placeId, universeId } = where(a);
  const version = a.version === undefined || a.version === null ? undefined : wholeId(a.version, "version");
  if (version && type === "TEAM_CREATE") throw new RobloxError("a Team Create server always opens the place's current edit session: no version");
  const started = ctx.env.now();
  const url = `${BASE}/universes/${universeId}/places/${placeId}${version ? `/versions/${version}` : ""}/game-servers`;
  const created = await cloudRequest(ctx.env, { method: "POST", url, what: `a ${type} server of place ${placeId}`, permission: WRITE, body: JSON.stringify({ serverType: type }) });
  const made = server(created.json);
  if (!made.jobId) throw new RobloxError(`Roblox answered the start without a server path: ${(String(created.json ? JSON.stringify(created.json) : (created.text ?? "")).slice(0, 200) || "an empty answer")}`);
  let now: ServerInfo;
  try {
    now = await getServer(ctx, { ...a, jobId: made.jobId }, true);
  } catch (error) {
    // Created all the same: the jobId goes back so it can be used and stopped
    return { ...made, ms: ctx.env.now() - started, note: `started, but reading it back failed: ${(error as Error).message}` };
  }
  return { ...made, ...now, created: made.created ?? now.created, ms: ctx.env.now() - started, ...(made.version !== undefined ? { createdVersion: made.version } : {}) };
}

/** Every page of a list (10 at most), and a note when more pages were left unread */
async function pages<T>(ctx: CloudContext, url: string, what: string, field: string, map: (json: any) => T) {
  const items: T[] = [];
  let pageToken = "";
  for (let page = 0; page < 10; page++) {
    const answer = await cloudRequest(ctx.env, { url: `${url}${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ""}`, what, permission: READ });
    if (!answer.json || typeof answer.json !== "object" || Array.isArray(answer.json)) throw new RobloxError(`${what}: Roblox's answer is not a list page (${answer.text.slice(0, 200) || "empty"})`);
    const list = answer.json[field] ?? [];
    if (!Array.isArray(list)) throw new RobloxError(`${what}: Roblox's ${field} is not a list`);
    for (const item of list) items.push(map(item));
    pageToken = typeof answer.json?.nextPageToken === "string" ? answer.json.nextPageToken : "";
    if (!pageToken) break;
  }
  return { items, more: pageToken ? `${what}: more than 10 pages, the rest not read` : undefined };
}

async function stop(ctx: CloudContext, a: Record<string, any>) {
  const { servers } = where(a);
  const jobId = segment(a.jobId, "jobId");
  // Every caller read the server first (start waited for it to register): a 404 is a server gone
  const answer = await cloudRequest(ctx.env, { method: "DELETE", url: `${servers}/${jobId}`, what: `the stop of game server ${jobId}`, permission: WRITE, allow404: true });
  if (answer.status !== 404) return { jobId, stopped: true, answer: answer.json };
  return { jobId, stopped: false, note: "not found: already stopped or idle for three minutes" };
}

export const gameServerOps: Record<string, CloudOp> = {
  gameServerList: {
    write: false,
    run: async (ctx, a) => {
      const { servers } = where(a);
      const { items, more } = await pages(ctx, servers, "the place's game servers", "gameServers", server);
      return { servers: items, more };
    },
  },
  gameServerGet: {
    write: false,
    run: (ctx, a) => getServer(ctx, a, false),
  },
  gameServerTasks: {
    write: false,
    run: async (ctx, a) => {
      const { servers } = where(a);
      const jobId = segment(a.jobId, "jobId");
      const { items, more } = await pages(ctx, `${servers}/${jobId}/tasks`, `the tasks of game server ${jobId}`, "tasks", task);
      return { jobId, tasks: items, more };
    },
  },
  gameServerTask: {
    write: false,
    run: async (ctx, a) => {
      const { servers } = where(a);
      const jobId = segment(a.jobId, "jobId");
      const taskId = segment(a.taskId, "taskId");
      const answer = await cloudRequest(ctx.env, { url: `${servers}/${jobId}/tasks/${taskId}`, what: `task ${taskId}`, permission: READ });
      return { jobId, ...task(taskAnswer(answer.json, taskId)), ...(await taskLogs(ctx, servers, jobId, taskId)) };
    },
  },
  /** A Team Test server: a playtest copy of the place, nothing in the game changes by starting it */
  gameServerStart: {
    write: false,
    run: (ctx, a) => {
      if (serverType(a.type) !== "TEAM_TEST") throw new RobloxError("gameServerStart starts Team Test servers; the Team Create session is gameServerJoinTeamCreate (asks the user)");
      return start(ctx, a, "TEAM_TEST");
    },
  },
  gameServerJoinTeamCreate: {
    write: true,
    describe: async (a, ctx) => {
      const { universeId, placeId } = where(a);
      if (a.version !== undefined && a.version !== null) throw new RobloxError("a Team Create server always opens the place's current edit session: no version");
      const game = await universeLabel(ctx, String(universeId));
      return {
        title: `Quack: open the Team Create server of place ${placeId}`,
        text: `Open (or join) the live edit session of place ${placeId} in ${game.long} through the Game Server API? It is the same session Studio edits in: scripts run there later (each asked on its own) can change the place, and save it with the key's permissions.`,
      };
    },
    run: (ctx, a) => start(ctx, a, "TEAM_CREATE"),
  },
  /** Stops a Team Test server; the Team Create one is the place's own session: gameServerStopTeamCreate */
  gameServerStop: {
    write: false,
    run: async (ctx, a) => {
      const jobId = segment(a.jobId, "jobId");
      // No registration wait: start already waited, so a 404 here is a server gone (no 30 GETs on an old id)
      const now = await getServer(ctx, a, false).catch((error) => {
        if (error instanceof ServerNotFound) return undefined;
        throw error;
      });
      if (!now) return { jobId, stopped: false, note: "not found: already stopped or idle for three minutes" };
      // Only a server Roblox says is TEAM_TEST stops with no question; an unknown type is asked for
      if (now.type !== "TEAM_TEST") throw new RobloxError(`game server ${now.jobId ?? jobId} is ${now.type ?? "of a type Roblox did not say"}: only a Team Test server stops with no question; this one stops only with the user's yes (gameServerStopTeamCreate)`);
      return stop(ctx, a);
    },
  },
  gameServerStopTeamCreate: {
    write: true,
    describe: async (a, ctx) => {
      const { universeId, placeId } = where(a);
      const jobId = segment(a.jobId, "jobId");
      const now = await getServer(ctx, a, false);
      // The dialog says what the server is: a Team Test one goes through gameServerStop, no question
      if (now.type === "TEAM_TEST") throw new RobloxError(`game server ${jobId} is a Team Test server: it stops with no question (gameServerStop)`);
      const game = await universeLabel(ctx, String(universeId));
      const teamCreate = now.type === "TEAM_CREATE";
      return {
        title: `Quack: stop the ${teamCreate ? "Team Create" : "game"} server of place ${placeId}`,
        text: teamCreate
          ? `Stop game server ${jobId}, the live edit session of place ${placeId} in ${game.long}? Anyone editing the place in Studio right now is in that session.`
          : `Stop game server ${jobId} of place ${placeId} in ${game.long}? Roblox did not say its type (${now.type ?? "none"}): it may be the place's live edit session, where anyone editing in Studio is.`,
      };
    },
    run: (ctx, a) => stop(ctx, a),
  },
  /** One script on a running server, waited for: its return values, its error and every log line */
  gameServerRun: {
    write: true,
    describe: async (a, ctx) => {
      const { universeId, placeId } = where(a);
      const jobId = segment(a.jobId, "jobId");
      const script = scriptArg(a.script);
      timeoutArg(a.timeoutSeconds);
      const now = await getServer(ctx, a, false);
      const game = await universeLabel(ctx, String(universeId));
      const teamTest = now.type === "TEAM_TEST";
      return {
        title: `Quack: run Luau on a ${teamTest ? "Team Test" : now.type === "TEAM_CREATE" ? "Team Create" : "game"} server (place ${placeId})`,
        text: `Run this Luau on game server ${jobId} (${now.type ?? "type not said by Roblox"}, version ${now.version ?? "?"}) of place ${placeId} in ${game.long}? It runs as the experience.${teamTest ? "" : now.type === "TEAM_CREATE" ? " This is the place's live edit session: it can change the place, and save it with the key's permissions." : " Roblox did not say it is a Team Test server: it may be the place's live edit session, where a script can change and save the place."}\n\n${script}`,
        with: { serverType: now.type },
        // Anything but a Team Test server can save the place (a save there published PA, 17/12/26):
        // the user's Team Create choice holds, not the Luau one
        ...(teamTest ? {} : { kind: "teamCreate" }),
      };
    },
    run: async (ctx, a) => {
      const { placeId, servers } = where(a);
      const jobId = segment(a.jobId, "jobId");
      const script = scriptArg(a.script);
      const timeoutSeconds = timeoutArg(a.timeoutSeconds);
      const started = ctx.env.now();
      const created = await cloudRequest(ctx.env, {
        method: "POST",
        url: `${servers}/${jobId}/tasks`,
        what: `a script on game server ${jobId} of place ${placeId}`,
        permission: WRITE,
        body: JSON.stringify({ script, timeoutSeconds }),
      });
      const taskId = lastId(created.json?.path, "tasks");
      if (!taskId) throw new RobloxError(`Roblox answered the script without a task path: ${(String(created.json ? JSON.stringify(created.json) : (created.text ?? "")).slice(0, 200) || "an empty answer")}`);
      let json: any = created.json;
      const deadline = started + (timeoutSeconds + 60) * 1000;
      // An unknown or missing state keeps waiting (until the deadline): never a task taken as done early
      while (!DONE.has(String(json?.state ?? "")) && !json?.error) {
        if (ctx.env.now() > deadline) throw new RobloxError(`the script did not finish in ${timeoutSeconds + 60} s (task ${taskId} on server ${jobId}, state ${json?.state})`);
        await ctx.env.sleep(POLL_MS);
        try {
          json = taskAnswer((await cloudRequest(ctx.env, { url: `${servers}/${jobId}/tasks/${taskId}`, what: `task ${taskId}`, permission: READ })).json, taskId);
        } catch (error) {
          // The script runs whatever the read meets: a rate limit or a dropped answer waits and reads again
          const limited = error instanceof RobloxHttpError && error.status === 429;
          if (!limited && !networkFailure(error)) throw error;
          if (limited && error.retryAfter) await ctx.env.sleep(Math.min(error.retryAfter, 30) * 1000);
        }
      }
      const logs = await taskLogs(ctx, servers, jobId, taskId).catch((error) => ({ lines: [], more: `the logs were not read (${(error as Error).message}): ${"`"}game_server task${"`"} reads them again` }));
      return { jobId, serverType: a.serverType, ...task(json), ms: ctx.env.now() - started, ...logs };
    },
  },
};
