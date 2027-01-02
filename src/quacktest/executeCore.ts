import path from "node:path";
import { fileKey } from "../analyze/tree.js";
import { engine as findEngine, LUNE_VERSION, preferredEngine, type Engine, type EngineKind } from "./lune.js";
import type { StandbyPool } from "./pool.js";
import { findSpecs, markUnreadable, pruneTrees, setupFile, syncFolderTree, treeSource, type SpecFile } from "./project.js";
import { buildReport, type TestReport } from "./report.js";
import { EngineProcess, touch } from "./runner.js";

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
  /** The engine to run on (default: QUACK_TEST_ENGINE, else Quack's own) */
  engine?: EngineKind;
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
  const want = o.engine ?? preferredEngine();
  let engine: Engine | null;
  try {
    engine = findEngine(want);
  } catch (error) {
    return { ...empty(root, source.tree.label, ""), note: undefined, error: (error as Error).message };
  }
  if (!engine) {
    return { ...empty(root, source.tree.label, ""), note: undefined, error: `no engine for the specs is installed with this Quack: a checkout builds Quack's own with \`node scripts/build-engine.mjs\`, or gets Lune ${LUNE_VERSION} with \`node scripts/fetch-lune.mjs\`` };
  }
  const started = Date.now();
  // Quack's engine gone before it loaded anything (a blocked or damaged exe, a processor it was
  // not built for): the same run on Lune, once, and the report says so
  let fellBack = false;
  const onLune = async (error: unknown, proc?: EngineProcess): Promise<TestReport | null> => {
    if (engine!.kind !== "quack" || (proc && (proc.loaded || !proc.exitedAlone)) || o.pool?.isStopped || !findEngine("lune")) return null;
    fellBack = true;
    const report = await executeTestsCore({ ...o, engine: "lune" });
    return { ...report, note: [`${(error as Error).message}: these ran on Lune instead`, report.note].filter(Boolean).join("\n") };
  };
  let taken: { proc: EngineProcess; warm: boolean };
  try {
    taken = o.pool ? o.pool.take(root, engine, source.tree) : { proc: new EngineProcess(engine, source.tree), warm: false };
  } catch (error) {
    // Windows refuses a damaged exe here, before there is a process
    return (await onLune(error).catch(() => null)) ?? { ...empty(root, source.tree.label, ""), note: undefined, error: (error as Error).message };
  }
  const { proc, warm } = taken;
  // 0 or less is no limit Luau would keep (0 is true there): the default
  const testTimeout = o.testTimeout !== undefined && o.testTimeout > 0 ? o.testTimeout : 10;
  // the runtime says when each test ends (and when the tree is loaded): a gap past twice a
  // test's limit, or two minutes for a big tree's first build, is a stuck process
  const idleMs = Math.max(120_000, testTimeout * 2000 + 30_000);
  const request = (present: typeof source.present) => ({
    root,
    specs,
    setup: setupFile(root),
    ...(o.filter?.length ? { filter: o.filter } : {}),
    ...(present ? { present } : {}),
    testTimeout,
  });
  let label = source.tree.label;
  // the tree this run ended up using: the next ready process loads the same one
  let used = source.tree;
  // the process whose failure ends the run
  let last = proc;
  try {
    let raw;
    try {
      raw = await proc.run(request(source.present), idleMs);
      touch(source.tree.cache);
      if (source.tree.cache && source.tree.source !== source.tree.cache) touch(source.tree.source);
    } catch (error) {
      // a sourcemap the engine could not build from (cut mid-write in a way the quick check missed):
      // the sync folder's tree, once. Only when it exited by itself before its tree was
      // loaded: never after a stop, the silence limit, or a failure of the tests themselves
      if (proc.loaded || !proc.exitedAlone || source.tree.kind !== "sourcemap" || o.pool?.isStopped) throw error;
      // Quack's engine names the tree it could not read; gone for another reason, the tree is good
      if (engine.kind === "quack" && !(error as Error).message.includes(path.basename(source.tree.source))) throw error;
      markUnreadable(source.tree);
      const fallback = syncFolderTree(root, source.tree.source);
      label = fallback.label;
      used = fallback;
      const retry = (last = o.pool ? o.pool.take(root, engine, fallback).proc : new EngineProcess(engine, fallback));
      try {
        raw = await retry.run(request(undefined), idleMs);
      } finally {
        if (o.pool) o.pool.release(retry);
        else retry.kill();
      }
    }
    const report = buildReport(root, raw, label, o.pool ? warm : undefined);
    report.stats.engine = engine.kind;
    // the whole run as the caller waited for it, the tree's load included when it was not ready
    report.stats.ms = Date.now() - started;
    return report;
  } catch (error) {
    return (await onLune(error, last).catch(() => null)) ?? { ...empty(root, label, ""), note: undefined, error: (error as Error).message };
  } finally {
    if (o.pool) o.pool.release(proc);
    else proc.kill();
    // after a run on Lune the process kept ready is Lune's, made by that run
    if (o.pool && !fellBack) {
      // the next run's process, made again by the pool when the project's tree changes before it
      const refresh = async () => {
        // Skip recursive presentScripts() scan: refresh only checks whether the tree/sourcemap stamp changed
        const now = await treeSource(root, o.placeFolders, { includePresent: false });
        const next = findEngine(want);
        return "error" in now || !next ? null : { engine: next, tree: now.tree };
      };
      o.pool.prepare(root, engine, used, refresh);
    } else if (!o.pool) pruneTrees();
  }
}
