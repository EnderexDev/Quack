import fs from "node:fs";
import path from "node:path";
import { productionErrorAt } from "../analyze/probe.js";
import { loadTree, type GameTree } from "../analyze/tree.js";
import { errorCounts, errorDetails, type ProductionError } from "../cloud/analytics.js";
import { OBSERVABILITY_OPS, searchSessionLogs, searchTextOf, SESSION_SAMPLE_MAX, windowStartHours, type ObservabilityCall, type PlaySession } from "../cloud/observability.js";
import type { CloudContext } from "../cloud/ops.js";
import type { RegisteredPlace } from "../hub/registry.js";
import type { LinkedGame } from "./linkedGames.js";

/**
 * The alert of a new production error (his call, 12/11/26), read-only: once an hour, for each
 * registered place whose experience the saved Open Cloud key can read, the hub counts the live
 * game's errors by MessageHash (one Analytics request) and fetches the message and stack only of
 * the hashes it has not seen (20 a request). The first check of a place only learns what is
 * already there (30 days back); the app is told of each hash that shows up after that, with the
 * file and line it points at in the place's folder. What was seen is kept on disk (one file per
 * flavor, next to the registry), so a hub restarted by an update alerts nothing twice.
 *
 * Linked games (Spec "App: primeira abertura...", section 3, 16/12/26): a registered game may
 * list other games whose errors it shows too (src/auto/linkedGames.ts), usually a test place
 * linked to the official game. Each linked universe is watched like the game's own one, with its
 * own seen hashes, new errors, cadence and problem, kept under the place's entry by universe id
 * (`places.<placeId>.linked.<universeId>`), so the test place's errors and the official game's
 * never mix. Its versions and example sessions are asked with the linked place's id; the file and
 * line still come from the registered place's folder (the code it syncs). An older hub keeps the
 * `linked` key as it is: it only rewrites the fields it knows.
 *
 * Cost: one or two requests a place an hour, against the key's 60 a minute. A key without
 * universe.analytics:read for that experience is said once and asked again only a day later; no
 * key at all is no alert, and nothing to say.
 *
 * The counts include warn(): a new hash may be a game's own warning. The alert carries the
 * message and the side (client or server) so the user tells them apart.
 *
 * Observability phase 2 (his call, 08/12/26): a new error also carries the place version it first
 * appeared in (one more log-details request, with the registered place id, only on a check that
 * found new errors), and a client error gets an example play session: once the alert is saved, the
 * hub looks for the error's text in the client logs of that version's sessions of the last 24
 * hours, crashed ones first (searchSessionLogs, the same search as session-logs --search), and
 * stops at the first hit. With none, each hourly check tries again while the error is not
 * dismissed, reading other sessions, up to EXAMPLE_ATTEMPTS_MAX searches. A server error gets its
 * version and no example. The example may never exist: the session logs keep less than Analytics
 * counts. Cost of the search, worst case per place per check: EXAMPLE_ERRORS_PER_CHECK errors x
 * (2 session queries + SESSION_SAMPLE_MAX log reads) = 6 + 60, against 50 and 100 a minute (the
 * hub's one retry on a 502, 503 or 504 or a failed connection on top). It never touches `problem`, which is about the
 * Analytics scope: a failed search is logged and tried again next check.
 */
/** A play session whose client log holds a new error's text (no player identity: Roblox sends none) */
export interface ErrorExample {
  sessionId: string;
  placeId: string;
  placeVersion: number | null;
  platform?: string;
  os?: string;
  exitReason?: string;
  startedTime?: string;
  durationMs?: number;
  /** The matching log line, at most 200 characters */
  line?: string;
}

/** Where the search for a new error's example session stands */
export interface ExampleSearch {
  /** Searches made (a search that failed outright is not one) */
  attempts: number;
  /** Session logs read over all of them */
  sessionsRead: number;
  lastAt: number;
  /** found: `example` is set; gaveUp: EXAMPLE_ATTEMPTS_MAX searches found nothing; server: a server error, not searched; noText: nothing in the message to search for */
  done?: "found" | "gaveUp" | "server" | "noText";
}

export interface NewProductionError extends ProductionError {
  /** The file and line it points at, from the place's folder (`sync/X.luau:12`), or the instance path */
  at?: string;
  /** When this hub first saw it */
  foundAt: number;
  example?: ErrorExample;
  exampleSearch?: ExampleSearch;
}

interface PlaceWatch {
  universeId?: string;
  seen: string[];
  /** When the first check learned what was there */
  baselineAt?: number;
  checkedAt?: number;
  fresh: NewProductionError[];
  problem?: { text: string; at: number };
  /** Per error hash still searched: the sessions whose log was read, so the next search reads others */
  exampleReads?: Record<string, string[]>;
  /** A registered place's entry only: the watch of each linked game, by universe id */
  linked?: Record<string, PlaceWatch>;
}

/** One universe watched for a registered place: its own one, or a linked game's */
interface Target {
  /** busy, searches and failures are kept by it: the place id, or place id:universe id */
  key: string;
  /** The registered place */
  placeId: string;
  own: boolean;
  /** Known before the first check for a linked game; the own one is resolved on its first check */
  universeId?: string;
  /** The place asked for versions and example sessions: the registered one, or the linked one */
  robloxPlaceId: string;
  /** The game's name, for logs, tabs and the alert */
  name: string;
}

/** A tab of a game's errors: its own universe first, then each linked game */
export interface ErrorsGame {
  placeId: string;
  universeId?: string;
  name: string;
  own: boolean;
  state: ErrorsView["state"];
  newErrors: number;
}

/** Errors searched for an example per place per check, the newest first */
export const EXAMPLE_ERRORS_PER_CHECK = 3;
/** Searches of one error before it is given up */
export const EXAMPLE_ATTEMPTS_MAX = 24;
/** How far back the sessions searched started */
export const EXAMPLE_WINDOW_HOURS = 24;
/** Session ids kept per error: every one its searches can read, so none is read twice */
const EXAMPLE_READS_MAX = EXAMPLE_ATTEMPTS_MAX * SESSION_SAMPLE_MAX;

export interface ErrorsView {
  state: "off" | "waiting" | "ready" | "problem";
  fresh: NewProductionError[];
  checkedAt?: number;
  universeId?: string;
  problem?: string;
  /** The game this view is of */
  game?: { placeId: string; name: string; own: boolean };
  /** Every universe watched for the registered place, its own first */
  games?: ErrorsGame[];
}

export interface ErrorsWatchOptions {
  file: string;
  env: CloudContext["env"];
  places: () => Record<string, RegisteredPlace>;
  enabled: (placeId: string) => boolean;
  /** The games whose errors a registered place shows too (none when left out) */
  linked?: (placeId: string) => LinkedGame[];
  log: (line: string) => void;
  /** Between two checks of a place (default an hour) */
  everyMs?: number;
  /** How often the due places are looked for (default a minute) */
  tickMs?: number;
}

const DAY = 24 * 3600 * 1000;

/** A new error's search state when it is found: a server error and a message with nothing to search are done at once */
function firstSearchState(e: ProductionError, now: number): ExampleSearch {
  const base = { attempts: 0, sessionsRead: 0, lastAt: now };
  if (typeof e.source === "string" && e.source.toLowerCase() === "server") return { ...base, done: "server" };
  if (!searchTextOf(e.message)) return { ...base, done: "noText" };
  return base;
}

/** The example the app and the AI show: the session's device, version and end, never who played */
function exampleOf(s: PlaySession, line: string | null | undefined): ErrorExample {
  const text = (k: keyof PlaySession) => (typeof s[k] === "string" && s[k] ? { [k]: s[k] as string } : {});
  return {
    sessionId: s.playSessionId,
    placeId: String(s.placeId),
    placeVersion: typeof s.placeVersion === "number" ? s.placeVersion : null,
    ...text("platform"),
    ...text("os"),
    ...text("exitReason"),
    ...text("startedTime"),
    ...(typeof s.durationMilliseconds === "number" ? { durationMs: s.durationMilliseconds } : {}),
    ...(typeof line === "string" && line ? { line: line.slice(0, 200) } : {}),
  };
}
/** Hashes kept as seen per place (the Analytics answer has at most 100 a check) */
const MAX_SEEN = 5000;
const MAX_FRESH = 50;

export class ErrorsWatch {
  private readonly busy = new Set<string>();
  /** Example searches running, per place: apart from `busy`, so a check never waits on one */
  private readonly searches = new Map<string, Promise<void>>();
  /** The last failure of a place's example search that was logged: the same one is not logged again */
  private readonly searchFailure = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private data: { places: Record<string, PlaceWatch> };

  constructor(private readonly options: ErrorsWatchOptions) {
    this.data = this.load();
  }

  private load(): { places: Record<string, PlaceWatch> } {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.file, "utf8"));
      if (parsed && typeof parsed.places === "object") return { places: parsed.places };
    } catch {
      // first run
    }
    return { places: {} };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
      const temp = `${this.options.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`);
      fs.renameSync(temp, this.options.file);
    } catch (error) {
      this.options.log(`Production errors: could not save ${this.options.file} (${(error as Error).message})`);
    }
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? 60_000);
    this.timer.unref();
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** The universes watched for a registered place: its own one, then each linked game not the same experience */
  private targets(placeId: string): Target[] {
    const place = this.options.places()[placeId];
    const own: Target = { key: placeId, placeId, own: true, robloxPlaceId: placeId, name: place?.name ?? placeId, universeId: this.data.places[placeId]?.universeId };
    const out = [own];
    for (const g of this.options.linked?.(placeId) ?? []) {
      if (g.universeId === own.universeId || out.some((t) => t.universeId === g.universeId)) continue;
      out.push({ key: `${placeId}:${g.universeId}`, placeId, own: false, universeId: g.universeId, robloxPlaceId: g.placeId, name: g.name });
    }
    return out;
  }

  /** The target of a universe: none or the own universe's id is the own one; undefined when the place does not watch it */
  private targetOf(placeId: string, universeId?: string | null): Target | undefined {
    const all = this.targets(placeId);
    if (!universeId) return all[0];
    return all.find((t) => t.universeId === universeId);
  }

  /** The state kept for a target, if any */
  private existing(t: Target): PlaceWatch | undefined {
    const root = this.data.places[t.placeId];
    return t.own ? root : root?.linked?.[t.universeId!];
  }

  /** The state kept for a target, made when missing */
  private watchOf(t: Target): PlaceWatch {
    const root = (this.data.places[t.placeId] ??= { seen: [], fresh: [] });
    if (t.own) return root;
    return ((root.linked ??= {})[t.universeId!] ??= { universeId: t.universeId, seen: [], fresh: [] });
  }

  /** Checks every place and linked game that is due */
  tick(): void {
    const now = this.options.env.now();
    const every = this.options.everyMs ?? 3600_000;
    for (const placeId of Object.keys(this.options.places())) {
      if (!this.options.enabled(placeId)) continue;
      for (const t of this.targets(placeId)) {
        if (this.busy.has(t.key)) continue;
        const w = this.existing(t);
        const wait = w?.problem ? DAY : every;
        if (w?.checkedAt !== undefined && now - w.checkedAt < wait) continue;
        void this.checkTarget(t);
      }
    }
  }

  private viewOf(t: Target): ErrorsView {
    const game = { game: { placeId: t.robloxPlaceId, name: t.name, own: t.own } };
    if (!this.options.enabled(t.placeId)) return { state: "off", fresh: [], ...game };
    const w = this.existing(t);
    if (!w) return { state: "waiting", fresh: [], ...game, ...(t.universeId ? { universeId: t.universeId } : {}) };
    return {
      state: w.problem ? "problem" : w.checkedAt === undefined ? "waiting" : "ready",
      fresh: w.fresh,
      ...(w.checkedAt !== undefined ? { checkedAt: w.checkedAt } : {}),
      ...(w.universeId ? { universeId: w.universeId } : {}),
      ...(w.problem ? { problem: w.problem.text } : {}),
      ...game,
    };
  }

  /**
   * A place's errors of one universe (left out: its own), with the list of every universe it
   * watches for the tabs. Throws for a universe the place does not watch
   */
  view(placeId: string, universeId?: string | null): ErrorsView {
    const t = this.targetOf(placeId, universeId);
    if (!t) throw new Error(`place ${placeId} does not watch the errors of universe ${universeId}`);
    return { ...this.viewOf(t), games: this.games(placeId) };
  }

  /** The tabs: each universe watched for the place, its own first, with how many new errors */
  games(placeId: string): ErrorsGame[] {
    return this.targets(placeId).map((t) => {
      const v = this.viewOf(t);
      return { placeId: t.robloxPlaceId, ...(v.universeId ? { universeId: v.universeId } : {}), name: t.name, own: t.own, state: v.state, newErrors: v.fresh.length };
    });
  }

  /**
   * For /api/state: the new errors not yet dismissed over every universe the place watches, the
   * newest one (with the linked game's name when it came from one), the own universe's problem
   * and the linked games whose errors the key cannot read
   */
  summary(placeId: string): { newErrors?: number; latestError?: { message?: string; at?: string; source?: string; version?: number; game?: string }; errorsProblem?: string; linkedProblems?: { universeId: string; name: string }[] } {
    if (!this.options.enabled(placeId)) return {};
    let count = 0;
    let latest: { e: NewProductionError; t: Target } | undefined;
    let ownProblem: string | undefined;
    const linkedProblems: { universeId: string; name: string }[] = [];
    for (const t of this.targets(placeId)) {
      const w = this.existing(t);
      if (!w) continue;
      count += w.fresh.length;
      const last = w.fresh.at(-1);
      if (last && (!latest || (last.foundAt ?? 0) >= (latest.e.foundAt ?? 0))) latest = { e: last, t };
      if (w.problem) {
        if (t.own) ownProblem = w.problem.text;
        else linkedProblems.push({ universeId: t.universeId!, name: t.name });
      }
    }
    const e = latest?.e;
    const version = typeof e?.firstSeenPlaceVersion === "number" ? { version: e.firstSeenPlaceVersion } : {};
    return {
      ...(count ? { newErrors: count } : {}),
      ...(e ? { latestError: { message: e.message?.slice(0, 200), at: e.at, source: e.source, ...version, ...(latest!.t.own ? {} : { game: latest!.t.name }) } } : {}),
      ...(ownProblem ? { errorsProblem: ownProblem } : {}),
      ...(linkedProblems.length ? { linkedProblems } : {}),
    };
  }

  /** The user saw them in the app: one universe's (left out: the own one) */
  dismiss(placeId: string, universeId?: string | null): void {
    const t = this.targetOf(placeId, universeId);
    const w = t && this.existing(t);
    if (!w || !w.fresh.length) return;
    w.fresh = [];
    delete w.exampleReads;
    this.save();
  }

  /** A linked game removed: what was kept of it goes too, so its errors no longer count */
  forget(placeId: string, universeId: string): void {
    const root = this.data.places[placeId];
    if (!root?.linked?.[universeId]) return;
    delete root.linked[universeId];
    if (!Object.keys(root.linked).length) delete root.linked;
    this.save();
  }

  /** The example search of a place's universe started by its last check, for tests and callers that wait on it */
  examplesSettled(placeId: string, universeId?: string): Promise<void> {
    const t = this.targetOf(placeId, universeId);
    return (t && this.searches.get(t.key)) ?? Promise.resolve();
  }

  /** Checks one universe of a place now (left out: its own) */
  async check(placeId: string, universeId?: string | null): Promise<ErrorsView> {
    const t = this.targetOf(placeId, universeId);
    if (!t) throw new Error(`place ${placeId} does not watch the errors of universe ${universeId}`);
    await this.checkTarget(t);
    return this.view(placeId, t.own ? undefined : t.universeId);
  }

  private async checkTarget(t: Target): Promise<void> {
    const { placeId } = t;
    if (this.busy.has(t.key)) return;
    this.busy.add(t.key);
    const place = this.options.places()[placeId];
    const w = this.watchOf(t);
    const env = this.options.env;
    // The name a log line goes by: the place, and the linked game when it is one
    const who = t.own ? (place?.name ?? placeId) : `${place?.name ?? placeId} (errors of ${t.name})`;
    let searchAfter = false;
    try {
      // no key saved: nothing to read and nothing to say, and no request at all
      if (!env.apiKey || !(await env.apiKey())) {
        w.checkedAt = env.now();
        return;
      }
      w.universeId ??= await this.universeOf(placeId);
      const baseline = w.baselineAt === undefined;
      const { startTime, errors } = await errorCounts(env, w.universeId, baseline ? 30 : 1);
      const now = env.now();
      if (baseline) {
        w.seen = errors.map((e) => e.hash);
        w.baselineAt = now;
      } else {
        const seen = new Set(w.seen);
        const unknown = errors.filter((e) => !seen.has(e.hash));
        if (unknown.length) {
          await errorDetails(env, w.universeId, unknown, startTime);
          // out of the 100 most frequent at the baseline, back in now: an old error, not a new one
          const isNew = (e: ProductionError) => !(e.firstSeen && Date.parse(e.firstSeen) < w.baselineAt! - DAY);
          await this.versionsOf(t, w.universeId, unknown.filter(isNew), startTime, who);
          // Load sourcemap once for the whole batch of new errors instead of per error
          let treeLoaded = false;
          let cachedTree: GameTree | undefined;
          const getTree = () => {
            if (!treeLoaded) {
              treeLoaded = true;
              if (place) {
                try {
                  cachedTree = loadTree(place.folder, path.join(place.folder, "sync"), path.join(place.folder, "sourcemap.json"));
                } catch {
                  // the instance path is all there is
                }
              }
            }
            return cachedTree;
          };
          for (const e of unknown) {
            w.seen.push(e.hash);
            if (!isNew(e)) continue;
            const at = place ? this.fileOf(place.folder, e, getTree) : undefined;
            w.fresh.push({ ...e, ...(at ? { at } : {}), foundAt: now, exampleSearch: firstSearchState(e, now) });
            this.options.log(`${who}: new production error ${e.hash}${typeof e.firstSeenPlaceVersion === "number" ? ` (since v${e.firstSeenPlaceVersion})` : ""}${at ? ` at ${at}` : ""}: ${(e.message ?? "").slice(0, 120)}`);
          }
          if (w.seen.length > MAX_SEEN) w.seen = w.seen.slice(-MAX_SEEN);
          if (w.fresh.length > MAX_FRESH) w.fresh = w.fresh.slice(-MAX_FRESH);
        }
      }
      w.checkedAt = now;
      delete w.problem;
      searchAfter = true;
    } catch (error) {
      const message = (error as Error).message;
      w.checkedAt = env.now();
      if (/no Open Cloud key|used only inside the Quack hub/.test(message)) {
        // no key saved: nothing to read, nothing to say
      } else if (/refused the key \(HTTP 40[13]/.test(message)) {
        if (!w.problem) this.options.log(`${who}: production errors not read: ${message}`);
        w.problem = { text: message, at: w.checkedAt };
      } else {
        this.options.log(`${who}: production errors check failed (${message}); next try in an hour`);
      }
    } finally {
      this.busy.delete(t.key);
      // The alert first: saved, and visible in view() and /api/state, before any example search
      this.save();
    }
    if (searchAfter && !this.stopped && !this.searches.has(t.key)) {
      const run = this.searchExamples(t, who).finally(() => this.searches.delete(t.key));
      this.searches.set(t.key, run);
    }
  }

  /**
   * The place version each new error first appeared in: Error Reporting gives firstSeenPlaceVersion
   * only for a place (a version number is per place), so the new ones are asked once more with
   * the registered place id (a linked game's: the place linked). Only the version is taken from
   * that answer; a failure leaves them without one and the alert goes out as before
   */
  private async versionsOf(t: Target, universeId: string, errors: ProductionError[], startTime: string, who: string): Promise<void> {
    const placeId = t.robloxPlaceId;
    if (!errors.length || !/^\d+$/.test(placeId)) return;
    const copies: ProductionError[] = errors.map((e) => ({ hash: e.hash, count: e.count }));
    try {
      await errorDetails(this.options.env, universeId, copies, startTime, placeId);
    } catch (error) {
      this.options.log(`${who}: the version of the new production errors was not read (${(error as Error).message})`);
      return;
    }
    for (const e of errors) {
      const v = copies.find((c) => c.hash === e.hash)?.firstSeenPlaceVersion;
      if (typeof v === "number") e.firstSeenPlaceVersion = v;
    }
  }

  /**
   * One round of example searches for a universe of a place: the newest EXAMPLE_ERRORS_PER_CHECK
   * errors not dismissed that have no example and are not done, each searched at most once an
   * hour. The state is saved after each error; a failure is logged (once while it repeats) and
   * leaves the error as it was, for the next check
   */
  private async searchExamples(t: Target, name: string): Promise<void> {
    const w = this.existing(t);
    const universeId = w?.universeId;
    if (!w || !universeId) return;
    const env = this.options.env;
    const placeId = t.robloxPlaceId;
    const every = this.options.everyMs ?? 3600_000;
    // An error saved by an older hub has no search state yet: its side and text decide it now
    let mutated = false;
    for (const e of w.fresh) {
      if (!e.exampleSearch) {
        e.exampleSearch = firstSearchState(e, e.foundAt ?? env.now());
        mutated = true;
      }
    }
    // Read ids of errors no longer in `fresh` (dismissed, or by an older hub): dropped
    if (w.exampleReads) {
      const kept = new Set(w.fresh.filter((e) => !e.exampleSearch?.done).map((e) => e.hash));
      for (const hash of Object.keys(w.exampleReads)) {
        if (!kept.has(hash)) {
          delete w.exampleReads[hash];
          mutated = true;
        }
      }
    }
    const now = env.now();
    const pending = w.fresh
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => !e.example && !e.exampleSearch?.done && (!e.exampleSearch?.attempts || now - e.exampleSearch.lastAt >= every - 60_000))
      .sort((a, b) => (b.e.foundAt ?? 0) - (a.e.foundAt ?? 0) || b.i - a.i)
      .slice(0, EXAMPLE_ERRORS_PER_CHECK)
      .map(({ e }) => e);
    const ctx = { env, approve: async () => false, log: this.options.log };
    // Only the named read ops, run here with the hub's key: nothing that writes
    const call: ObservabilityCall = (op, args) => {
      const run = OBSERVABILITY_OPS[op];
      if (!run || run.write) throw new Error(`${op} is not a read`);
      return run.run(ctx, args) as Promise<any>;
    };
    for (const e of pending) {
      if (this.stopped) return;
      const text = searchTextOf(e.message)!;
      const version = typeof e.firstSeenPlaceVersion === "number" && /^\d+$/.test(placeId) ? e.firstSeenPlaceVersion : undefined;
      const query: Record<string, unknown> = {
        startTime: windowStartHours(now, EXAMPLE_WINDOW_HOURS),
        ...(version !== undefined ? { placeIds: [Number(placeId)], placeVersions: [version] } : {}),
      };
      let result;
      try {
        result = await searchSessionLogs(call, { universeId, text, query, stopAtFirst: true, skip: w.exampleReads?.[e.hash] ?? [] });
      } catch (error) {
        const message = (error as Error).message;
        if (this.searchFailure.get(t.key) !== message) this.options.log(`${name}: no example session searched for production error ${e.hash} (${message}); next try at the next check`);
        this.searchFailure.set(t.key, message);
        return;
      }
      this.searchFailure.delete(t.key);
      // Dismissed while the search ran: nothing to write on
      if (!this.existing(t)?.fresh.includes(e)) continue;
      // lastAt is the round's start, not this search's end: a round of 66 requests takes minutes,
      // and the next hourly check's round must find every error of this one due again
      const state: ExampleSearch = { ...e.exampleSearch!, sessionsRead: (e.exampleSearch?.sessionsRead ?? 0) + result.read.length, lastAt: now };
      // A search Roblox's rate limit stopped midway is not counted as one
      if (!result.stopped) state.attempts = (e.exampleSearch?.attempts ?? 0) + 1;
      const hit = result.hits[0];
      if (hit) {
        e.example = exampleOf(hit.session, hit.line.message);
        state.done = "found";
        this.options.log(`${name}: production error ${e.hash}: example session ${hit.session.playSessionId} (${state.sessionsRead} read)`);
      } else if (state.attempts >= EXAMPLE_ATTEMPTS_MAX) state.done = "gaveUp";
      e.exampleSearch = state;
      if (state.done) {
        if (w.exampleReads) delete w.exampleReads[e.hash];
      } else {
        const reads = [...(w.exampleReads?.[e.hash] ?? []), ...result.read.map((s) => s.playSessionId)];
        (w.exampleReads ??= {})[e.hash] = reads.slice(-EXAMPLE_READS_MAX);
      }
      if (w.exampleReads && !Object.keys(w.exampleReads).length) delete w.exampleReads;
      mutated = false;
      this.save();
      if (result.stopped) return;
    }
    if (mutated) this.save();
  }

  private async universeOf(placeId: string): Promise<string> {
    const response = await this.options.env.fetch(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, { signal: AbortSignal.timeout(15_000) });
    const json: any = await response.json().catch(() => undefined);
    const id = Number(json?.universeId);
    if (!response.ok || !Number.isSafeInteger(id) || id <= 0) throw new Error(`Roblox did not say which experience place ${placeId} is in (HTTP ${response.status})`);
    return String(id);
  }

  /** The file and line an error points at, in the place's folder */
  private fileOf(folder: string, e: ProductionError, getTree?: () => GameTree | undefined): string | undefined {
    const error = { message: e.message, stacktrace: e.stacktrace };
    // no path in the message or the stack: no tree to load
    if (!productionErrorAt(undefined, undefined, error)) return undefined;
    let tree: GameTree | undefined;
    if (getTree) {
      tree = getTree();
    } else {
      try {
        tree = loadTree(folder, path.join(folder, "sync"), path.join(folder, "sourcemap.json"));
      } catch {
        // the instance path is all there is
      }
    }
    return productionErrorAt(tree, folder, error);
  }
}
