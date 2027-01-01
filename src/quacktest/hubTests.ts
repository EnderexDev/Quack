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
 * it belongs to. A hook that names no session waits as before.
 */
export interface HubTestsOptions {
  places: () => Record<string, RegisteredPlace>;
  analysis: AnalysisService;
  enabled: (feature: AutoFeature, placeId?: string | null) => boolean;
  /** Whether this hub reviews an AI's edit in a project, and the project's place (hubAuto.reviewOwner) */
  owner: (root: string) => Promise<{ mine: boolean; placeId?: string }>;
  log: (line: string) => void;
  /** Stop a ready process nobody used for this long (tests shorten it) */
  idleMs?: number;
  /** How long after an edit's analysis answered its specs may still answer with it */
  graceMs?: number;
  /** The longest an edit's answer waits for its specs when the analysis never says it answered (under the hook's own 8 s) */
  maxWaitMs?: number;
}

export type { LateResult };

export interface EditAnswer {
  /** The setting is off for every project the edit touched, or none is this hub's */
  disabled?: boolean;
  reports: TestReport[];
  /** The specs were still running when this edit's analysis answered: their result goes with the session's next edit */
  deferred?: boolean;
  /** Deferred before the run had found its specs (a run ahead in the project's queue, or the reach still going) */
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

  private execute(root: string, files?: string[], filter?: string[], testTimeout?: number, onReach?: (specs: number) => void): Promise<TestReport> {
    const key = fileKey(root);
    const run = (this.queues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => this.executeNow(root, files, filter, testTimeout, onReach));
    this.queues.set(key, run);
    void run.finally(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    }).catch(() => {});
    return run;
  }

  private executeNow(root: string, files?: string[], filter?: string[], testTimeout?: number, onReach?: (specs: number) => void): Promise<TestReport> {
    return executeTestsCore({
      root,
      ...(files?.length ? { files } : {}),
      ...(filter?.length ? { filter } : {}),
      ...(testTimeout ? { testTimeout } : {}),
      pool: this.pool,
      placeFolders: async () => this.folders(),
      reach: async (r, f) => {
        const specs = new Set((await this.options.analysis.reach({ root: r, files: f, placeFolders: this.folders() })).map((s) => path.resolve(s)));
        const found = findSpecs(r).filter((s) => specs.has(path.resolve(s.file)));
        onReach?.(found.length);
        return found;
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
   * analysis answered; a run still going then is kept for the session's next edit
   */
  async edited(files: string[], request: EditRequest = {}): Promise<EditAnswer> {
    const { session, edit } = request;
    const at = Date.now();
    let specsFound: () => void = () => {};
    let running = false;
    const found = new Promise<null>((resolve) => (specsFound = () => resolve(null)));
    const run = this.afterEdit(files, (n) => {
      if (n <= 0) return;
      running = true;
      specsFound();
    });
    let answer: EditAnswer;
    if (session && edit) {
      const ended = run.then((r) => ({ r, error: undefined }), (error: unknown) => ({ r: undefined, error }));
      const point = this.deferPoint(edit);
      let first = await Promise.race([ended, point.promise.then(() => null)]);
      point.cancel();
      // the analysis answered: the answer goes once specs are known to run; while none is (the
      // reach still going, or a run ahead in the project's queue) the run is waited for, up to the longest wait
      if (!first) {
        let timer: NodeJS.Timeout | undefined;
        const max = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, (this.options.maxWaitMs ?? EDIT_MAX_WAIT_MS) - (Date.now() - at)))));
        first = await Promise.race([ended, found, max]);
        clearTimeout(timer);
      }
      if (first) {
        // a run that failed before the answer went fails the answer, as without a session
        if (!first.r) throw first.error;
        answer = first.r;
        // the hook gave up first (its own timeout): the result would go into a closed connection
        if (request.open && !request.open() && answer.reports.length) {
          this.keepLate(session, { files: this.names(files), at, reports: answer.reports });
          return answer;
        }
      } else {
        // past the longest wait with no spec found yet: what the run finds, if anything, comes later
        answer = { reports: [], deferred: true, ...(running ? {} : { waiting: true }) };
        void run.then(
          (r) => {
            // an edit no spec reaches has nothing to say later either
            if (r.reports.length) this.keepLate(session, { files: this.names(files), at, reports: r.reports });
          },
          (error) => this.keepLate(session, { files: this.names(files), at, reports: [lateError(files, error)] }),
        );
      }
    } else answer = await run;
    // taken only while the answer can still reach the hook: one that gave up leaves them for the next
    const late = request.open && !request.open() ? { results: [], dropped: 0 } : this.takeLate(session);
    return { ...answer, ...(late.results.length ? { late: late.results } : {}), ...(late.dropped ? { lateDropped: late.dropped } : {}) };
  }

  /** An edit's files as the AI knows them: from their project's folder */
  private names(files: string[]): string[] {
    return files.filter((f) => /\.luau?$/i.test(f)).map((f) => {
      const root = projectRoot(f);
      return (root ? path.relative(root, f) : path.basename(f)).replace(/\\/g, "/");
    });
  }

  /** After an AI's edit: per project, the specs the edited files reach; nothing when none does. onReach: how many each project's run found */
  async afterEdit(files: string[], onReach?: (specs: number) => void): Promise<{ disabled?: boolean; reports: TestReport[] }> {
    const byRoot = new Map<string, string[]>();
    for (const f of files) {
      if (!/\.luau?$/i.test(f) || !fs.existsSync(f)) continue;
      const root = projectRoot(f);
      if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), path.resolve(f)]);
    }
    const reports: TestReport[] = [];
    let ran = false;
    for (const [root, mine] of byRoot) {
      // a project of the other flavor's place is reviewed by its hub, not here
      const owner = await this.options.owner(root);
      if (!owner.mine || !this.options.enabled("tests", owner.placeId)) continue;
      ran = true;
      if (!hasSpecs(root)) continue;
      const report = await this.execute(root, mine, undefined, undefined, onReach);
      // an edit no spec reaches has nothing to say
      if (report.rows.length || report.error) reports.push(report);
    }
    return { ...(byRoot.size && !ran ? { disabled: true } : {}), reports };
  }

  /** Manual runs stay complete. A play checks the worktree diff, or local edits in the synced folder. */
  async beforePlay(placeId: string, folder?: string): Promise<{ disabled?: boolean; report?: TestReport }> {
    if (!this.options.enabled("playTests", placeId)) return { disabled: true };
    const synced = this.options.places()[placeId]?.folder;
    const root = folder ?? synced;
    if (!root || !hasSpecs(root)) return {};
    const files = synced ? await playTestFiles(root, synced) : null;
    if (files?.length === 0) return {};
    return { report: await this.execute(root, files ?? undefined) };
  }

  stop(): void {
    this.pool.stop();
  }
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
