import path from "node:path";
import { fileKey } from "../analyze/tree.js";
import { engine as findEngine, LUNE_VERSION } from "./lune.js";
import type { StandbyPool } from "./pool.js";
import { findSpecs, markUnreadable, pruneTrees, setupFile, syncFolderTree, treeSource, type SpecFile } from "./project.js";
import { buildReport, type TestReport } from "./report.js";
import { LuneProcess, touch, type RawResult } from "./runner.js";
import { againThrough, mergeResults, runShares, SPLIT_MIN, splitSpecs } from "./split.js";

/**
 * Core Quack Test runner without a static import of the Luau analyzer (`reach.ts`), so the hub
 * bundle can delegate reach to its worker thread without pulling the analyzer into `hub.mjs`.
 */
export interface ExecuteOptions {
  /** The project folder (holding sync/ and tests/, or a Rojo project file) */
  root: string;
  /**
   * Spec files run as named; any other script stands for the specs that reach it. None: every
   * spec
   */
  files?: string[];
  /** Only tests whose full name ("Group/CoinsSpec › adds") holds one of these, without case */
  filter?: string[];
  /** The registered places' folders: a worktree borrows its checkout's sourcemap */
  placeFolders?: () => Promise<string[]>;
  /** The hub's ready processes */
  pool?: StandbyPool;
  /** How the specs reaching files are found (the hub: its analysis thread) */
  reach?: (root: string, files: string[]) => Promise<SpecFile[]>;
  /** Seconds one test may take (default 10) */
  testTimeout?: number;
}

const empty = (root: string, tree: string, note: string): TestReport => ({ root, rows: [], stats: { passed: 0, failed: 0, notRun: 0, specs: 0, ms: 0, tree }, note });

export async function executeTestsCore(o: ExecuteOptions): Promise<TestReport> {
  const root = path.resolve(o.root);
  let all: SpecFile[];
  try {
    all = findSpecs(root);
  } catch (error) {
    return { ...empty(root, "", ""), note: undefined, error: (error as Error).message };
  }
  if (!all.length) return empty(root, "", `No specs in ${path.join(root, "tests")}: a spec is a module named *Spec.luau that returns its tests ({ ["name"] = function() ... end }).`);
  let specs = all;
  if (o.files?.length) {
    const byKey = new Map(all.map((s) => [fileKey(s.file), s]));
    const named = o.files.map((f) => byKey.get(fileKey(f))).filter((s): s is SpecFile => !!s);
    const others = o.files.filter((f) => !byKey.has(fileKey(f)));
    let reachedBy: SpecFile[] = [];
    try {
      if (others.length) {
        if (!o.reach) throw new Error("reach resolver is required for non-spec files");
        reachedBy = await o.reach(root, others);
      }
    } catch (error) {
      return { ...empty(root, "", ""), note: undefined, error: `the specs these files reach could not be found: ${(error as Error).message}` };
    }
    const chosen = new Set([...named, ...reachedBy].map((s) => fileKey(s.file)));
    specs = all.filter((s) => chosen.has(fileKey(s.file)));
    if (!specs.length) return empty(root, "", `No spec reaches ${others.map((f) => path.relative(root, f).split(path.sep).join("/")).join(", ")}.`);
  }
  let source: Awaited<ReturnType<typeof treeSource>>;
  try {
    source = await treeSource(root, o.placeFolders);
  } catch (error) {
    return { ...empty(root, "", ""), note: undefined, error: `the place's tree could not be read: ${(error as Error).message}` };
  }
  if ("error" in source) return { ...empty(root, "", ""), note: undefined, error: source.error };
  let engine: ReturnType<typeof findEngine>;
  try {
    engine = findEngine();
  } catch (error) {
    return { ...empty(root, source.tree.label, ""), note: undefined, error: (error as Error).message };
  }
  if (!engine) {
    return { ...empty(root, source.tree.label, ""), note: undefined, error: `Lune ${LUNE_VERSION} is not installed with this Quack (a checkout gets it with \`node scripts/fetch-lune.mjs\`)` };
  }
  const started = Date.now();
  // the hub keeps two ready processes (and a reserve) for a project whose suite is big enough to
  // split, and a run of that many specs takes both; the CLI with no hub starts one
  const want = all.length >= SPLIT_MIN ? 3 : 1;
  let taken: { procs: LuneProcess[]; warm: boolean };
  try {
    taken = o.pool ? o.pool.take(root, engine, source.tree, specs.length >= SPLIT_MIN ? 2 : 1) : { procs: [new LuneProcess(engine, source.tree)], warm: false };
  } catch (error) {
    return { ...empty(root, source.tree.label, ""), note: undefined, error: (error as Error).message };
  }
  const { procs, warm } = taken;
  const shares = splitSpecs(specs, procs.length);
  // 0 or less is no limit Luau would keep (0 is true there): the default
  const testTimeout = o.testTimeout !== undefined && o.testTimeout > 0 ? o.testTimeout : 10;
  // the runtime says when each test ends (and when the tree is loaded): a gap past twice a
  // test's limit, or two minutes for a big tree's first build, is a stuck process
  const idleMs = Math.max(120_000, testTimeout * 2000 + 30_000);
  const request = (present: typeof source.present, share = specs) => ({
    root,
    specs: share,
    setup: setupFile(root),
    ...(o.filter?.length ? { filter: o.filter } : {}),
    ...(present ? { present } : {}),
    testTimeout,
  });
  let label = source.tree.label;
  // the tree this run ended up using: the next ready process loads the same one
  let used = source.tree;
  try {
    let raw: RawResult;
    const ran = await runShares(
      procs,
      shares.map((share) => request(source.present, share)),
      idleMs,
    );
    if ("results" in ran) {
      raw = ran.results.length === 1 ? ran.results[0] : mergeResults(specs, ran.results);
      const through = o.pool && shares.length > 1 ? againThrough(specs, shares, ran.results, raw) : 0;
      if (o.pool && through > 0) {
        // a red past the first block may come from the state the blocks before it leave: the specs
        // through the last red run again in one process (the reserve), and their answers replace the
        // split run's. A failure of that run (Lune exits, goes silent, the hub stops) keeps the split
        // run's rows: real answers, the first block's exact
        let again: LuneProcess | undefined;
        try {
          again = o.pool.take(root, engine, source.tree, 1).procs[0];
          const second = await again.run(request(source.present, specs.slice(0, through)), idleMs);
          raw = through === specs.length || second.crashed || (second.setup && !second.setup.ok) ? second : mergeResults(specs, [raw, second]);
        } catch {
          // raw stays the split run's
        } finally {
          if (again) o.pool.release(again);
        }
      }
      touch(source.tree.cache);
      if (source.tree.cache && source.tree.source !== source.tree.cache) touch(source.tree.source);
    } else {
      const { error, failed } = ran;
      // a sourcemap Lune could not build from (cut mid-write in a way the quick check missed):
      // the sync folder's tree, once. Only when Lune exited by itself before its tree was
      // loaded: never after a stop, the silence limit, or a failure of the tests themselves
      if (failed.loaded || !failed.exitedAlone || source.tree.kind !== "sourcemap" || o.pool?.isStopped) throw error;
      markUnreadable(source.tree);
      const fallback = syncFolderTree(root, source.tree.source);
      label = fallback.label;
      used = fallback;
      const retry = o.pool ? o.pool.take(root, engine, fallback).procs[0] : new LuneProcess(engine, fallback);
      try {
        raw = await retry.run(request(undefined), idleMs);
      } finally {
        if (o.pool) o.pool.release(retry);
        else retry.kill();
      }
    }
    const report = buildReport(root, raw, label, o.pool ? warm : undefined);
    // the whole run as the caller waited for it, the tree's load included when it was not ready
    report.stats.ms = Date.now() - started;
    return report;
  } catch (error) {
    return { ...empty(root, label, ""), note: undefined, error: (error as Error).message };
  } finally {
    for (const proc of procs) {
      if (o.pool) o.pool.release(proc);
      else proc.kill();
    }
    if (o.pool) {
      // the next run's process, made again by the pool when the project's tree changes before it
      const refresh = async () => {
        // Skip recursive presentScripts() scan: refresh only checks whether the tree/sourcemap stamp changed
        const now = await treeSource(root, o.placeFolders, { includePresent: false });
        const next = findEngine();
        return "error" in now || !next ? null : { engine: next, tree: now.tree };
      };
      o.pool.prepare(root, engine, used, refresh, undefined, want);
    } else pruneTrees();
  }
}
