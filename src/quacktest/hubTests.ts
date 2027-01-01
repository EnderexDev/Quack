import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "../analyze/locator.js";
import { fileKey } from "../analyze/tree.js";
import type { AnalysisService } from "../auto/service.js";
import type { AutoFeature } from "../auto/settings.js";
import type { RegisteredPlace } from "../hub/registry.js";
import { playTestFiles } from "../queue/disk.js";
import { executeTestsCore } from "./executeCore.js";
import { StandbyPool } from "./pool.js";
import { findSpecs, pruneTrees } from "./project.js";
import type { TestReport } from "./report.js";
import type { LateResult } from "./text.js";

/**
 * Quack Test in the hub: the runs `quack test` and the MCP tool ask for, and the two that run on
 * their own (his call, 23/11/26), each one on or off per place in automation.json:
 *  - tests: after an AI's edit, the specs the edited files reach (found by the analysis thread,
 *    which keeps the project's parses); the answer goes back to the AI with the review's
 *  - playTests: affected specs when a play starts (quack play, solo_playtest): a warning, never a
 *    reason not to play
 * The runs use the pool's ready processes, so the place's tree is loaded before they come.
 *
 * After an edit (item 21, 31/12/26) the hook's answer no longer waits for the specs once the
 * edit's analysis has answered: the specs wait for the analysis thread, so they came about 0.9 s
 * after it on a warm hub, and the hook held the AI's edit for them. When the hook names its session
 * and the edit, a run still going a moment after that edit's analysis answers is left running; its
 * result is kept for that session and goes with the answer to its next edit, once, naming the edit
 * it belongs to, and a play's start tells its failures too. Only where that play would: a project
 * with no place, or the play's specs off, waits as before, and so does a hook that names no session.
 */
export interface HubTestsOptions {
  places: () => Record<string, RegisteredPlace>;
  analysis: AnalysisService;
  enabled: (feature: AutoFeature, placeId?: string | null) => boolean;
  /** Whether this hub reviews an AI's edit in a project, and the project's place (hubAuto.reviewOwner) */
  owner: (root: string) => Promise<{ mine: boolean; placeId?: string }>;
  /** The registered place of a folder, with no question to the other hub (hubAuto.placeOf): a play's late failures */
  placeOf?: (root: string) => Promise<string | undefined>;
  log: (line: string) => void;
  /** Stop a ready process nobody used for this long (tests shorten it) */
  idleMs?: number;
  /** How long after an edit's analysis answered its specs may still answer with it */
  graceMs?: number;
  /** The longest an edit's answer waits for its specs when the analysis never says it answered (under the hook's own 8 s) */
  maxWaitMs?: number;
  /** From a play's request, the longest its answer waits for edits' runs still going (tests shorten it) */
  playLateWaitMs?: number;
}

export type { LateResult };

export interface EditAnswer {
  /** The setting is off for every project the edit touched, or none is this hub's */
  disabled?: boolean;
  reports: TestReport[];
  /** The specs were still running when this edit's analysis answered: their result goes with the session's next edit */
  deferred?: boolean;
  /** Deferred before the reach could say what the edit reaches (it failed, or took the longest wait) */
  waiting?: boolean;
  /** Earlier edits' runs of this session that ended after their answer, each told once */
  late?: LateResult[];
  /** How many more ended late and were dropped, the oldest, past the ones kept per session */
  lateDropped?: number;
}

export interface EditRequest {
  /** The AI client's session (Claude Code's session_id...): late results are kept per session */
  session?: string;
  /** This edit's id, the same one its /api/analyze names */
  edit?: string;
  /** Whether the answer can still reach the hook (its connection open): late results are taken only then */
  open?: () => boolean;
}

/** An edit's specs may still answer this long after its analysis did */
const EDIT_GRACE_MS = 150;
/** Under the hook's own 8 s: the hub always answers first, so a late run is never lost to the hook's timeout */
const EDIT_MAX_WAIT_MS = 7_000;
/** From a play's request, the longest its answer waits for edits' runs still going in its project (the client waits 10 s) */
const PLAY_LATE_WAIT_MS = 8_000;
/** Late results kept per session, and sessions kept */
const LATE_PER_SESSION = 10;
const LATE_SESSIONS = 64;
/** Results older than this are not told as fresh: the answer says they were not kept */
const LATE_KEEP_MS = 6 * 3600_000;
/** A session silent this long is forgotten (memory), even untold */
const LATE_FORGET_MS = 24 * 3600_000;

export class HubTests {
  readonly pool: StandbyPool;

  constructor(private readonly options: HubTestsOptions) {
    this.pool = new StandbyPool({ log: options.log, ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}) });
    // trees no run used for two weeks (a sourcemap rewritten leaves its old .rbxl behind)
    pruneTrees();
  }

  private folders(): string[] {
    return Object.values(this.options.places()).map((p) => p.folder);
  }

  /** Each project's runs, one after the other: two at once would each start a process and build its tree */
  private readonly queues = new Map<string, Promise<unknown>>();

  private execute(root: string, files?: string[], filter?: string[], testTimeout?: number, onStart?: () => void): Promise<TestReport> {
    const key = fileKey(root);
    const run = (this.queues.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      onStart?.();
      const started = Date.now();
      // a run going on: marks it may need once its failures are listed are kept meanwhile
      this.running.push(started);
      // the specs this run itself chose: the spec files it was given, and those its reach found
      let reachedSpecs: string[] = [];
      let report: TestReport;
      try {
        report = await this.executeNow(root, files, filter, testTimeout, (specs) => (reachedSpecs = specs));
      } finally {
        this.running.splice(this.running.indexOf(started), 1);
      }
      this.startedOf.set(report, started);
      const runKey = runKeyFor(root, files);
      this.runKeyOf.set(report, runKey);
      // a test seen passing: an older late failure of it is no longer told at a play
      for (const t of report.rows) {
        if (t.status !== "passed") continue;
        renew(this.passedSince, passKey(key, t), started);
      }
      // each spec run whole (no filter): the tests it has now; a late failure of a test it no longer has is not told
      if (!filter?.length && !report.error) {
        const bySpec = new Map<string, Set<string>>();
        for (const t of report.rows) bySpec.set(t.spec, (bySpec.get(t.spec) ?? new Set()).add(t.test ?? ""));
        for (const [spec, tests] of bySpec) renew(this.specTests, `${key}|${spec}`, { at: started, tests });
        // a run of every spec: one with no test left has no row, and its old failures are gone too
        if (!files?.length) renew(this.fullRuns, key, { at: started, specs: new Set(bySpec.keys()) });
        // a spec that ran with no row at all (every test removed): which ones, asked only then
        if (report.stats.specs > bySpec.size) {
          try {
            for (const spec of this.specsRun(root, files, reachedSpecs)) if (!bySpec.has(spec)) renew(this.specTests, `${key}|${spec}`, { at: started, tests: new Set() });
          } catch {
            // tests/ unreadable since: the marks wait for the next run, the report stands
          }
        }
      }
      // a run that could happen, of the same files or of every spec: an older late error of such a run is no longer told
      if (!report.error && report.stats.specs > 0 && !filter?.length) renew(this.cleanSince, runKey, started);
      // marks older than any late result they could clear go; still over, the oldest (at worst a fixed failure is told once more)
      // a mark older than every failure still to tell clears none of them: those go first, then (still over) the oldest
      const pending = this.oldestPending();
      for (const index of [this.passedSince, this.cleanSince]) trim(index, (at) => at, pending);
      trim(this.specTests, (v) => v.at, pending);
      trim(this.fullRuns, (v) => v.at, pending);
      return report;
    });
    this.queues.set(key, run);
    void run.finally(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    }).catch(() => {});
    return run;
  }

  private executeNow(root: string, files?: string[], filter?: string[], testTimeout?: number, reached?: (specs: string[]) => void): Promise<TestReport> {
    return executeTestsCore({
      root,
      ...(files?.length ? { files } : {}),
      ...(filter?.length ? { filter } : {}),
      ...(testTimeout ? { testTimeout } : {}),
      pool: this.pool,
      placeFolders: async () => this.folders(),
      reach: async (r, f) => {
        const specs = new Set((await this.options.analysis.reach({ root: r, files: f, placeFolders: this.folders() })).map((s) => path.resolve(s)));
        const chosen = findSpecs(r).filter((s) => specs.has(path.resolve(s.file)));
        reached?.(chosen.map((s) => s.file));
        return chosen;
      },
    });
  }

  /** `quack test` and the MCP tool */
  run(root: string, files?: string[], filter?: string[], testTimeout?: number): Promise<TestReport> {
    return this.execute(path.resolve(root), files, filter, testTimeout);
  }

  /** Each edit's analysis: answered yet, and who waits for it */
  private readonly analyses = new Map<string, { ended: boolean; at: number; waiters: (() => void)[] }>();
  /** By session: runs that ended after their edit's answer had gone */
  private readonly late = new Map<string, { at: number; results: LateResult[]; dropped: number }>();

  private analysisOf(edit: string) {
    const now = Date.now();
    let entry = this.analyses.get(edit);
    if (!entry) {
      if (this.analyses.size > 256) for (const [k, v] of this.analyses) if (now - v.at > 120_000) this.analyses.delete(k);
      entry = { ended: false, at: now, waiters: [] };
      this.analyses.set(edit, entry);
    }
    return entry;
  }

  /** The edit's /api/analyze has answered (or failed): its specs may answer for a moment more, then go late */
  analysisEnded(edit: string): void {
    const entry = this.analysisOf(edit);
    entry.ended = true;
    for (const w of entry.waiters.splice(0)) w();
  }

  /** Resolves when an edit's answer stops waiting for its specs: its analysis answered and the grace passed, or the longest wait */
  private deferPoint(edit: string): { promise: Promise<void>; cancel: () => void } {
    const timers: NodeJS.Timeout[] = [];
    const entry = this.analysisOf(edit);
    let go: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      timers.push(setTimeout(resolve, this.options.maxWaitMs ?? EDIT_MAX_WAIT_MS));
      go = () => timers.push(setTimeout(resolve, this.options.graceMs ?? EDIT_GRACE_MS));
      if (entry.ended) go();
      else entry.waiters.push(go);
    });
    return {
      promise,
      cancel: () => {
        for (const t of timers) clearTimeout(t);
        const i = entry.waiters.indexOf(go);
        if (i >= 0) entry.waiters.splice(i, 1);
      },
    };
  }

  private keepLate(session: string, result: LateResult): void {
    const now = Date.now();
    for (const [k, v] of this.late) if (now - v.at > LATE_FORGET_MS) this.late.delete(k);
    const kept = this.late.get(session) ?? { at: now, results: [], dropped: 0 };
    this.late.delete(session);
    kept.at = now;
    kept.results.push(result);
    // the oldest go first, and the answer says how many
    if (kept.results.length > LATE_PER_SESSION) kept.dropped += kept.results.splice(0, kept.results.length - LATE_PER_SESSION).length;
    this.late.set(session, kept);
    while (this.late.size > LATE_SESSIONS) this.late.delete(this.late.keys().next().value!);
  }

  /** A failure a play's start tells, as soon as its run ends, whether or not the session's next edit takes it first */
  private addForPlay(result: LateResult): void {
    if (!result.reports.some((rep) => rep.error || rep.rows.some((t) => t.status !== "passed"))) return;
    // a report already listed (a play's shared run) is listed once; the result's other reports still are
    const listed = new Set(this.forPlay.flatMap((r) => r.reports));
    const fresh = result.reports.filter((rep) => !listed.has(rep) && (rep.error || rep.rows.some((t) => t.status !== "passed")));
    if (!fresh.length) return;
    const entry = fresh.length === result.reports.length ? result : { ...result, reports: fresh };
    if (entry !== result) this.playCopy.set(result, entry);
    this.forPlay.push(entry);
    const over = this.forPlay.length - LATE_SESSIONS * LATE_PER_SESSION;
    if (over > 0) void this.countDropped(this.forPlay.splice(0, over));
  }

  /** Runs going on, by start; and results the play's list dropped that are still being counted */
  private readonly running: number[] = [];
  private readonly dropping = new Set<LateResult>();

  /** The start of the oldest run whose failure a play may still tell, running ones included (Infinity: none) */
  private oldestPending(): number {
    let oldest = Math.min(Infinity, ...this.running);
    for (const r of this.dropping) for (const rep of r.reports) oldest = Math.min(oldest, this.startedOf.get(rep) ?? r.at);
    for (const r of this.forPlay) for (const rep of r.reports) oldest = Math.min(oldest, this.startedOf.get(rep) ?? r.at);
    for (const entry of this.forPlayDropped.values()) for (const d of entry.dropped) oldest = Math.min(oldest, this.startedOf.get(d.rep) ?? d.at);
    return oldest;
  }

  /** The play's list over its size: what still fails in a project whose play tells it is counted, told at its next play */
  private async countDropped(gone: LateResult[]): Promise<void> {
    for (const result of gone) this.dropping.add(result);
    try {
      await this.countDroppedNow(gone);
    } finally {
      for (const result of gone) this.dropping.delete(result);
    }
  }

  private async countDroppedNow(gone: LateResult[]): Promise<void> {
    for (const result of gone) {
      for (const rep of result.reports) {
        if (this.toldAtPlay.has(rep) || !this.stillFailing(rep, result.at)) continue;
        // a project whose play tells nothing has nothing to lose
        const placeId = await this.options.placeOf?.(rep.root).catch(() => undefined);
        if (!placeId || !this.options.enabled("playTests", placeId)) continue;
        const k = fileKey(rep.root);
        // at most 64 projects are kept: the one longest without a new drop goes first
        while (this.forPlayDropped.size >= LATE_SESSIONS && !this.forPlayDropped.has(k)) this.forPlayDropped.delete(this.forPlayDropped.keys().next().value!);
        const entry = this.forPlayDropped.get(k) ?? { root: rep.root, dropped: [], more: new Map<number, number>() };
        entry.dropped.push({ rep, at: result.at });
        entry.last = Date.now();
        // past 100 kept to check, the oldest are only counted
        if (entry.dropped.length > 100) {
          // the oldest are only counted, each by its own result's time
          const minute = Math.floor(entry.dropped.shift()!.at / 60_000);
          entry.more.set(minute, (entry.more.get(minute) ?? 0) + 1);
          // a day of minutes at most: older counts join one total
          while (entry.more.size > 1440) {
            const oldest = [...entry.more.keys()].find((m) => m !== 0)!;
            entry.more.set(0, (entry.more.get(0) ?? 0) + entry.more.get(oldest)!);
            entry.more.delete(oldest);
          }
        }
        this.forPlayDropped.delete(k);
        this.forPlayDropped.set(k, entry);
      }
    }
  }

  /** The specs a run ran, from the project folder with /: every spec without files, else the spec files it was given and those its reach chose */
  private specsRun(root: string, files: string[] | undefined, reached: string[]): string[] {
    const all = findSpecs(root);
    const rel = (f: string) => path.relative(root, f).split(path.sep).join("/");
    if (!files?.length) return all.map((s) => rel(s.file));
    const chosen = new Set([...files.map((f) => fileKey(path.resolve(root, f))), ...reached.map((f) => fileKey(path.resolve(f)))]);
    return all.filter((s) => chosen.has(fileKey(path.resolve(s.file)))).map((s) => rel(s.file));
  }

  /** A late report's failures no later run has cleared: its error, or its tests that did not pass */
  private stillFailing(rep: TestReport, at: number, ranAgain?: Set<string>, playKey?: string, playStarted?: number): TestReport | undefined {
    // compared with the start of the run that failed: only a run begun after it counts
    const failedAt = this.startedOf.get(rep) ?? at;
    const rootKey = fileKey(rep.root);
    if (rep.error) {
      const runKey = this.runKeyOf.get(rep);
      const cleared = Math.max(runKey ? (this.cleanSince.get(runKey) ?? 0) : 0, this.cleanSince.get(`${rootKey}|*`) ?? 0);
      return cleared <= failedAt ? rep : undefined;
    }
    // not a spec this play ran again, nor a test a run begun after the failing one saw pass
    const gone = (t: { spec: string; test: string | null }) => {
      // the spec deleted or renamed since, or run whole since without this test
      if (!fs.existsSync(path.join(rep.root, t.spec))) return true;
      const full = this.fullRuns.get(rootKey);
      if (full && full.at > failedAt && !full.specs.has(t.spec)) return true;
      const now = this.specTests.get(`${rootKey}|${t.spec}`);
      return !!now && now.at > failedAt && !now.tests.has(t.test ?? "");
    };
    // the play's own run counts only when it began after the run that failed (a shared pending one may be older)
    const replayed = (t: { spec: string }) => rootKey === playKey && !!ranAgain?.has(t.spec) && (playStarted ?? 0) > failedAt;
    const bad = rep.rows.filter((t) => t.status !== "passed" && !replayed(t) && !((this.passedSince.get(passKey(rootKey, t)) ?? 0) > failedAt) && !gone(t));
    if (!bad.length) return undefined;
    const failed = bad.filter((t) => t.status === "failed").length;
    return { ...rep, rows: bad, stats: { ...rep.stats, passed: 0, failed, notRun: bad.length - failed, specs: new Set(bad.map((t) => t.spec)).size } };
  }

  /** The play's own copy of a result whose reports were partly listed already */
  private readonly playCopy = new WeakMap<LateResult, LateResult>();

  /** Results that went in an edit's own answer: not late, so no play tells them */
  private dropForPlay(results: (LateResult | undefined)[]): void {
    const gone = new Set(results.filter((r): r is LateResult => !!r).map((r) => this.playCopy.get(r) ?? r));
    if (gone.size) this.forPlay = this.forPlay.filter((r) => !gone.has(r));
  }

  /** Late results a play's start tells, kept apart from the sessions' (their next edit takes theirs) */
  private forPlay: LateResult[] = [];
  /** When a run last started that saw each test pass, by project, spec and test (kept while a late result may need it) */
  private readonly passedSince = new Map<string, number>();
  /** The specs with tests in the project's last run of every spec */
  private readonly fullRuns = new Map<string, { at: number; specs: Set<string> }>();
  /** The tests each spec had when a run last started that ran it whole, by project and spec */
  private readonly specTests = new Map<string, { at: number; tests: Set<string> }>();
  /** When the run behind each report started */
  private readonly startedOf = new WeakMap<TestReport, number>();
  /** Which files each report's run ran (its project, then the files, or * for every spec) */
  private readonly runKeyOf = new WeakMap<TestReport, string>();
  /** When a run last started that could happen (no error of its own), by project and files */
  private readonly cleanSince = new Map<string, number>();
  /** Failures the play's list dropped, the oldest, past its size: by project, told at its next play */
  private readonly forPlayDropped = new Map<string, { root: string; dropped: { rep: TestReport; at: number }[]; more: Map<number, number>; last?: number }>();

  /** The session's late results, taken: each is told once */
  private takeLate(session: string | undefined): { results: LateResult[]; dropped: number } {
    if (!session) return { results: [], dropped: 0 };
    const kept = this.late.get(session);
    this.late.delete(session);
    if (!kept) return { results: [], dropped: 0 };
    // each result past its time (from its own edit): counted, so the answer says it was not kept
    const now = Date.now();
    const fresh = kept.results.filter((r) => now - r.at <= LATE_KEEP_MS);
    return { results: fresh, dropped: kept.dropped + kept.results.length - fresh.length };
  }

  /**
   * After an AI's edit, as the review hook asks: the specs the edit reaches, and the session's
   * earlier runs that ended late. With a session and an edit id the answer goes once the edit's
   * analysis answered and the specs it reaches are known: none, the answer goes at once; some,
   * still running, they are kept for the session's next edit, but only where a play's start
   * would tell them too (a registered place with the play's specs on). Elsewhere a red spec
   * after the turn's last edit would reach no one, so the answer waits for the specs as before
   */
  async edited(files: string[], request: EditRequest = {}): Promise<EditAnswer> {
    const { session, edit } = request;
    const at = Date.now();
    // each project's run as it ends: before the answer goes they join it, after it they are kept one by one
    let answered = false;
    let runOver = false;
    const finished: { root: string; files: string[]; report?: TestReport; result?: LateResult }[] = [];
    const rootRuns = new Map<string, { promise: Promise<void>; resolve: () => void }>();
    const rootRun = (root: string) => {
      const key = fileKey(root);
      let entry = rootRuns.get(key);
      if (!entry) {
        let resolve: () => void = () => {};
        const promise = new Promise<void>((r) => (resolve = r));
        entry = { promise, resolve };
        rootRuns.set(key, entry);
        if (runOver) resolve();
      }
      return entry;
    };
    const run = this.afterEdit(files, (root, rootFiles, report) => {
      const result = report ? { files: this.names(rootFiles), at, reports: [report] } : undefined;
      // a play starting from now on tells it, unless this edit's own answer carries it
      if (result && session && edit) this.addForPlay(result);
      if (answered && session) {
        if (result) this.keepLate(session, result);
      } else finished.push({ root, files: rootFiles, ...(report ? { report } : {}), ...(result ? { result } : {}) });
      rootRun(root).resolve();
    });
    void run
      .finally(() => {
        runOver = true;
        for (const entry of rootRuns.values()) entry.resolve();
      })
      .catch(() => {});
    let answer: EditAnswer;
    if (session && edit) {
      // a play starting while it runs waits for its own project's run, to tell what it finds
      for (const root of byProject(files).keys()) this.trackInFlight(root, rootRun(root).promise);
      const ended = run.then((r) => ({ r, error: undefined }), (error: unknown) => ({ r: undefined, error }));
      const point = this.deferPoint(edit);
      let first: { r?: EditAnswer; error?: unknown } | null = await Promise.race([ended, point.promise.then(() => null)]);
      point.cancel();
      let deferred: EditAnswer | undefined;
      let plan: Promise<{ root: string; files: string[]; playTests: boolean }[]> = Promise.resolve([]);
      if (!first) {
        const maxWait = this.options.maxWaitMs ?? EDIT_MAX_WAIT_MS;
        const left = () => Math.max(0, maxWait - (Date.now() - at));
        // what the edit reaches, asked outside the project's queue (a run ahead never holds it), and only now: most runs end first
        plan = this.editPlan(files);
        const counts = new Map<string, number>();
        const reached = plan.then((p) => this.reachCount(p, counts)).catch(() => -1);
        const limit = timeout(left());
        const next = await Promise.race([ended, reached, limit.promise]);
        limit.cancel();
        if (typeof next === "object") first = next;
        // no spec reaches the edit: nothing to wait for (what the run says anyway is kept)
        else if (next === 0) deferred = { reports: [] };
        // a play must tell it in every project the edit reaches (all of them, when the reach could not say)
        else {
          // projects whose run ended already go in this answer: no play needs to tell them
          const verdict = await this.within(
            plan.then((p) => {
              const open = p.filter((e) => !finished.some((f) => fileKey(f.root) === fileKey(e.root)) && (!(typeof next === "number" && next > 0) || (counts.get(fileKey(e.root)) ?? 0) > 0));
              return !open.length ? "none" : open.every((e) => e.playTests) ? "tell" : "wait";
            }),
            left(),
            "wait" as const,
          );
          if (verdict === "none") deferred = { reports: [] };
          else if (verdict === "tell") {
            // the reach could not say (it failed, or took the longest wait): what the run finds, if anything, comes later
            deferred = { reports: [], deferred: true, ...(next === "max" || next < 0 ? { waiting: true } : {}) };
          } else {
            // nowhere to tell a late red spec but the next edit: wait as before, as long as the hook does
            // (if it gives up first, the result is kept for the session's next edit below). A caller that
            // cannot say whether its connection is open keeps the longest wait, then the result goes late
            if (request.open) first = await ended;
            else {
              const last = timeout(left());
              const then = await Promise.race([ended, last.promise]);
              last.cancel();
              if (typeof then === "object") first = then;
              else deferred = { reports: [], deferred: true, waiting: true };
            }
          }
        }
      }
      if (first) {
        // a run that failed before the answer went fails the answer, as without a session
        if (!first.r) {
          // the hook gave up already: the error goes with the session's next edit, not into a closed connection
          if (request.open && !request.open()) {
            this.keepLate(session, { files: this.names(files), at, reports: [lateError(files, first.error)] });
            return { reports: [] };
          }
          throw first.error;
        }
        answer = first.r;
        // the hook gave up first (its own timeout): the result would go into a closed connection
        if (request.open && !request.open() && answer.reports.length) {
          this.keepLate(session, { files: this.names(files), at, reports: answer.reports });
          return answer;
        }
        this.dropForPlay(finished.map((f) => f.result));
      } else {
        // projects that ended before the answer goes are in it; the others are kept one by one as they end
        answer = { ...deferred!, reports: [...deferred!.reports, ...finished.flatMap((f) => (f.report ? [f.report] : []))] };
        answered = true;
        // the hook gave up already: what ended before goes with the next edit instead
        if (request.open && !request.open()) {
          for (const f of finished) if (f.result) this.keepLate(session, f.result);
        } else this.dropForPlay(finished.map((f) => f.result));
        run.catch((error) => this.keepLate(session, { files: this.names(files), at, reports: [lateError(files, error)] }));
      }
    } else answer = await run;
    // taken only while the answer can still reach the hook: one that gave up leaves them for the next
    const late = request.open && !request.open() ? { results: [], dropped: 0 } : this.takeLate(session);
    return { ...answer, ...(late.results.length ? { late: late.results } : {}), ...(late.dropped ? { lateDropped: late.dropped } : {}) };
  }

  /** The projects an edit's specs run in here (this hub's, the setting on, with specs), each with its files and whether a play's start warns */
  private async editPlan(files: string[]): Promise<{ root: string; files: string[]; playTests: boolean }[]> {
    const out: { root: string; files: string[]; playTests: boolean }[] = [];
    for (const [root, mine] of byProject(files)) {
      const owner = await this.options.owner(root);
      if (!owner.mine || !this.options.enabled("tests", owner.placeId) || !hasSpecs(root)) continue;
      out.push({ root, files: mine, playTests: !!owner.placeId && this.options.enabled("playTests", owner.placeId) });
    }
    return out;
  }

  /** How many specs an edit reaches: the specs it edited, and those its other files reach (the analysis thread) */
  private async reachCount(plan: { root: string; files: string[] }[], counts?: Map<string, number>): Promise<number> {
    let count = 0;
    for (const { root, files } of plan) {
      const all = new Set(findSpecs(root).map((s) => fileKey(path.resolve(s.file))));
      const chosen = new Set(files.map((f) => fileKey(path.resolve(f))).filter((k) => all.has(k)));
      const others = files.filter((f) => !all.has(fileKey(path.resolve(f))));
      if (others.length) {
        for (const s of await this.options.analysis.reach({ root, files: others, placeFolders: this.folders() })) {
          const key = fileKey(path.resolve(s));
          if (all.has(key)) chosen.add(key);
        }
      }
      count += chosen.size;
      counts?.set(fileKey(root), chosen.size);
    }
    return count;
  }

  /** Runs whose edit's answer went before them, by project: a play's start waits for them */
  private readonly inFlight = new Map<string, { root: string; runs: Set<Promise<unknown>> }>();

  private trackInFlight(root: string, run: Promise<unknown>): void {
    const key = fileKey(root);
    const entry = this.inFlight.get(key) ?? { root, runs: new Set() };
    entry.runs.add(run);
    this.inFlight.set(key, entry);
    void run.finally(() => {
      entry.runs.delete(run);
      if (!entry.runs.size && this.inFlight.get(key) === entry) this.inFlight.delete(key);
    });
  }

  /** Late reports a play already told, or ran again: a later play does not tell them again (the sessions' next edits still do) */
  private readonly toldAtPlay = new WeakSet<TestReport>();

  /**
   * Every session's late results with a failure in this play's project (its folder, or, for the
   * place's own play, any worktree of the place), once the runs still going there ended. A spec the
   * play ran again is told by its own report instead. Each is told at one play; they stay for the
   * sessions' next edits
   */
  /** Edits' runs still going in this play's project (only its own: another game's specs never hold its start) */
  private async editRunsFor(here: (root: string) => Promise<boolean>, key: string): Promise<Promise<unknown>[]> {
    const waits: Promise<unknown>[] = [];
    for (const [k, entry] of this.inFlight) if (k === key || (await here(entry.root))) waits.push(...entry.runs);
    return waits;
  }

  private async lateFailures(placeId: string, root: string, ranAgain: Set<string>, placePlay: boolean, waitMs: number, playReport?: TestReport): Promise<{ late: LateResult[]; running: boolean; told: TestReport[] }> {
    const playStarted = playReport ? this.startedOf.get(playReport) : undefined;
    const key = fileKey(root);
    const places = new Map<string, string | undefined>();
    const placeOfRoot = async (r: string) => {
      const k = fileKey(r);
      if (!places.has(k)) places.set(k, this.options.placeOf ? await this.options.placeOf(r).catch(() => undefined) : (await this.options.owner(r).catch(() => ({ placeId: undefined }))).placeId);
      return places.get(k);
    };
    const here = async (r: string) => fileKey(r) === key || (placePlay && (await placeOfRoot(r)) === placeId);
    const waits = await this.editRunsFor(here, key);
    // never long: a run still going then is told at the next play, or with its session's next edit, and the play says so
    const settled = waits.length ? await this.within(Promise.allSettled(waits).then(() => true), waitMs, false) : true;
    const out: LateResult[] = [];
    const told: TestReport[] = [];
    for (const r of this.forPlay) {
      const reports: TestReport[] = [];
      for (const rep of r.reports) {
        if (this.toldAtPlay.has(rep) || !(await here(rep.root))) continue;
        // the play's own report (a pending run it shared): told by the report, not again as late
        if (rep === playReport) {
          told.push(rep);
          continue;
        }
        // told by this play (this list, or its own run of the same specs) once its answer goes out
        told.push(rep);
        const still = this.stillFailing(rep, r.at, ranAgain, key, playStarted);
        if (still) reports.push(still);
      }
      if (reports.length) out.push({ ...r, reports });
    }
    return { late: out, running: !settled, told };
  }

  /** An edit's files as the AI knows them: from their project's folder */
  private names(files: string[]): string[] {
    return files.filter((f) => /\.luau?$/i.test(f)).map((f) => {
      const root = projectRoot(f);
      return (root ? path.relative(root, f) : path.basename(f)).replace(/\\/g, "/");
    });
  }

  /** A promise's value, or the fallback once ms passed */
  private async within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    const limit = timeout(ms);
    try {
      return await Promise.race([promise.catch(() => fallback), limit.promise.then(() => fallback)]);
    } finally {
      limit.cancel();
    }
  }

  /** After an AI's edit: per project, the specs the edited files reach; nothing when none does. onRoot: each project's run as it ends */
  async afterEdit(files: string[], onRoot?: (root: string, files: string[], report?: TestReport) => void): Promise<{ disabled?: boolean; reports: TestReport[] }> {
    const byRoot = byProject(files);
    let ran = false;
    // each project at once (their queues are separate): one game's specs never hold another's
    const each = await Promise.all(
      [...byRoot].map(async ([root, mine]) => {
        let report: TestReport | undefined;
        try {
          // a project of the other flavor's place is reviewed by its hub, not here
          const owner = await this.options.owner(root);
          if (owner.mine && this.options.enabled("tests", owner.placeId)) {
            ran = true;
            if (hasSpecs(root)) report = await this.execute(root, mine);
          }
        } catch (error) {
          // one project failing says so, and never cuts the others' runs short
          report = lateError(mine, error);
          // marked like a run's own report, so a later run of the same files clears it
          this.startedOf.set(report, Date.now());
          this.runKeyOf.set(report, runKeyFor(root, mine));
        }
        // an edit no spec reaches has nothing to say
        const says = !!report && (report.rows.length > 0 || !!report.error);
        onRoot?.(root, mine, says ? report : undefined);
        return says ? report : undefined;
      }),
    );
    const reports = each.filter((r): r is TestReport => !!r);
    return { ...(byRoot.size && !ran ? { disabled: true } : {}), reports };
  }

  /** A play's run, shared with one of the same files still pending: plays whose client gave up never pile up runs */
  private readonly playRuns = new Map<string, Promise<TestReport>>();

  private playRun(root: string, files?: string[]): Promise<TestReport> {
    const key = [fileKey(root), ...(files ?? ["*"]).map((f) => fileKey(path.resolve(root, f))).sort()].join("|");
    const pending = this.playRuns.get(key);
    if (pending) return pending;
    // shared only until it starts: from then on it reads the disk, and a later play runs what is there then
    const run = this.execute(root, files, undefined, undefined, () => {
      if (this.playRuns.get(key) === run) this.playRuns.delete(key);
    }).catch((error: unknown) => {
      // marked like a run's own report, so a later run of the same files clears it
      const failed = errorReport(root, error);
      this.startedOf.set(failed, Date.now());
      this.runKeyOf.set(failed, runKeyFor(root, files));
      return failed;
    });
    this.playRuns.set(key, run);
    void run.finally(() => {
      if (this.playRuns.get(key) === run) this.playRuns.delete(key);
    });
    return run;
  }

  /**
   * Manual runs stay complete. A play checks the worktree diff, or local edits in the synced
   * folder, and tells the failures of edits whose answer went before their specs ended (even
   * committed since: a play is where a red spec after a turn's last edit is told)
   */
  async beforePlay(placeId: string, folder?: string, open?: () => boolean): Promise<{ disabled?: boolean; report?: TestReport; late?: LateResult[]; lateDropped?: number; lateRunning?: boolean }> {
    if (!this.options.enabled("playTests", placeId)) return { disabled: true };
    // the late failures' wait ends 8 s after this request at the latest, never cutting the play's own run
    const playAt = Date.now();
    const deadline = playAt + (this.options.playLateWaitMs ?? PLAY_LATE_WAIT_MS);
    const synced = this.options.places()[placeId]?.folder;
    const root = folder ?? synced;
    if (!root) return {};
    let report: TestReport | undefined;
    let own: Promise<TestReport> | undefined;
    // a folder with no specs runs nothing, and still tells its worktrees' late failures
    if (hasSpecs(root)) {
      // (a diff that fails: every spec, as with no synced folder)
      const files = synced ? await playTestFiles(root, synced).catch(() => null) : null;
      if (files?.length !== 0) own = this.playRun(root, files ?? undefined);
    }
    const placePlay = !folder || (!!synced && fileKey(folder) === fileKey(synced));
    let found: { late: LateResult[]; running: boolean; told: TestReport[] } | undefined;
    if (own) {
      // the play's own run waits behind the edits' runs of its project: their failures are told as soon as those
      // end, without waiting for it; with none going, it is waited for as before (the client gives it 10 s)
      const placeOfRoot = async (r: string) => (this.options.placeOf ? await this.options.placeOf(r).catch(() => undefined) : (await this.options.owner(r).catch(() => ({ placeId: undefined }))).placeId);
      const here = async (r: string) => fileKey(r) === fileKey(root) || (placePlay && (await placeOfRoot(r)) === placeId);
      const editsGoing = (await this.editRunsFor(here, fileKey(root))).length > 0;
      const early = editsGoing ? this.lateFailures(placeId, root, new Set(), placePlay, Math.max(0, deadline - Date.now())) : undefined;
      const first = await Promise.race([own.then((r) => ({ r, e: undefined })), ...(early ? [early.then((e) => ({ r: undefined, e }))] : [])]);
      if (first.r) report = first.r;
      else if (first.e && first.e.late.length) {
        found = { ...first.e, running: true };
        // its own run's failures are not in this answer: the next play tells them
        void own.then((r) => this.addForPlay({ files: [], at: playAt, reports: [r], play: true }));
      } else report = await own;
    }
    // a play's run that failed part way ran nothing for sure: its rows clear no older failure
    const ranAgain = new Set(report && !report.error ? report.rows.map((t) => t.spec) : []);
    const { late, running, told } = found ?? (await this.lateFailures(placeId, root, ranAgain, placePlay, Math.max(0, deadline - Date.now()), report));
    // the play's client gave up already (it waits 10 s): nothing counts as told, and this play's own failures go to the next one
    // the play's list dropped some of this play's projects past its size: counted first, consumed only once the answer can go
    let dropped = 0;
    const consumed: string[] = [];
    for (const [k, entry] of [...this.forPlayDropped]) {
      if (k !== fileKey(root) && !(placePlay && (await this.options.placeOf?.(entry.root).catch(() => undefined)) === placeId)) continue;
      // the ones a later run has not cleared since
      dropped += entry.dropped.filter((d) => this.stillFailing(d.rep, d.at)).length + [...entry.more.values()].reduce((n, count) => n + count, 0);
      consumed.push(k);
    }
    // the play's client gave up (after every wait above): nothing counts as told, and this play's own failures go to the next one
    if (open && !open()) {
      if (report) this.addForPlay({ files: [], at: playAt, reports: [report], play: true });
      return {};
    }
    for (const rep of told) this.toldAtPlay.add(rep);
    // this play's own report reached its client: a play sharing the run never tells it again as late
    if (report) this.toldAtPlay.add(report);
    for (const k of consumed) this.forPlayDropped.delete(k);
    return { ...(report ? { report } : {}), ...(late.length ? { late } : {}), ...(dropped ? { lateDropped: dropped } : {}), ...(running ? { lateRunning: true } : {}) };
  }

  stop(): void {
    this.pool.stop();
  }
}

/** Set again at the end of the map's order, so the oldest marks are the first a trim removes */
function renew<V>(index: Map<string, V>, key: string, value: V): void {
  index.delete(key);
  index.set(key, value);
}

/** An index past 2048 entries: marks older than every pending failure go, then the oldest (at worst a fixed failure is told once more) */
function trim<V>(index: Map<string, V>, at: (v: V) => number, pending: number): void {
  if (index.size <= 2048) return;
  for (const [k, v] of index) if (at(v) < pending) index.delete(k);
  for (const k of index.keys()) {
    if (index.size <= 2048) break;
    index.delete(k);
  }
}

/** One test of one spec in one project */
const passKey = (rootKey: string, t: { spec: string; test: string | null }) => `${rootKey}|${t.spec}|${t.test ?? ""}`;

/** A timer to race, cancelled once the race is over */
function timeout(ms: number): { promise: Promise<"max">; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<"max">((resolve) => (timer = setTimeout(() => resolve("max"), ms)));
  return { promise, cancel: () => clearTimeout(timer) };
}

/** An edit's Luau files that exist, by project folder */
function byProject(files: string[]): Map<string, string[]> {
  const byRoot = new Map<string, string[]>();
  for (const f of files) {
    if (!/\.luau?$/i.test(f) || !fs.existsSync(f)) continue;
    const root = projectRoot(f);
    if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), path.resolve(f)]);
  }
  return byRoot;
}

/** What a run ran: its project, then its files, or * for every spec */
const runKeyFor = (root: string, files?: string[]) => `${fileKey(root)}|${files?.length ? files.map((f) => fileKey(path.resolve(root, f))).sort().join("|") : "*"}`;

/** A run that failed, as a report the AI reads */
function errorReport(root: string, error: unknown): TestReport {
  return { root, rows: [], stats: { passed: 0, failed: 0, notRun: 0, specs: 0, ms: 0, tree: "" }, error: (error as Error)?.message ?? String(error) };
}

/** A run that failed after its answer had gone, as a report the AI reads */
function lateError(files: string[], error: unknown): TestReport {
  const root = (files[0] && projectRoot(files[0])) || "";
  return { root, rows: [], stats: { passed: 0, failed: 0, notRun: 0, specs: 0, ms: 0, tree: "" }, error: (error as Error)?.message ?? String(error) };
}

/** Whether a project has specs; a tests/ that cannot be read counts, so its run says why */
function hasSpecs(root: string): boolean {
  try {
    return findSpecs(root).length > 0;
  } catch {
    return true;
  }
}
