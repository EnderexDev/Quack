import fs from "node:fs";
import path from "node:path";
import { loadProject, type AnalyzeReport, type Finding, type ParseCache } from "../analyze/analyze.js";
import { borrowedSourcemap } from "../analyze/locator.js";
import { treeFromProject } from "../analyze/project.js";
import { fileKey, loadTree, type GameTree } from "../analyze/tree.js";
import { findSpecs } from "../quacktest/project.js";
import { reached, requiresOf } from "../quacktest/reach.js";

/**
 * The analysis that stays loaded between runs (the hub's worker thread): per project, the parse of
 * every script and the place's tree are kept, so a run after an edit reads and parses only what
 * changed. Measured on 12/11/26 in the ANIME ASTRAL COPY (1,459 scripts): 2.4 to 3.3 s cold, 0.86
 * to 1.0 s for the whole place warm. The tree is loaded again only when the sourcemap's size or
 * time changes (rebuilding it costs ~0.25 s, and editing text never changes it).
 *
 * Text only: the keys a running play could tell (`quack analyze` slice 2) are never read here,
 * since a run happens on every edit and must not touch Studio.
 */
export interface ResidentRequest {
  /** The project folder (holding sync/, or a Rojo project file) */
  root: string;
  /** The files a review is about (absolute); none: the whole place */
  files?: string[];
  /** The registered places' folders, for a worktree's sourcemap */
  placeFolders: string[];
  /** Texts to read instead of the disk, by absolute path (the pre-commit check: what the commit stages) */
  texts?: Record<string, string>;
  /** Files on disk to leave out (the pre-commit check: untracked, not in the commit) */
  absent?: string[];
}

export interface ResidentAnswer {
  /** Every finding of the place (whole), or of the files asked for */
  findings: Finding[];
  /** Findings in other files that the place did not have at the last run (a caller the edit broke); empty on a project's first run */
  elsewhere: Finding[];
  /** Warnings of the files asked for that they did not have at the last run; empty on a project's first run */
  warnings: Finding[];
  stats: AnalyzeReport["stats"];
}

interface Entry {
  cache: ParseCache;
  tree?: GameTree;
  treeStamp?: string;
  /** A worktree's borrowed sourcemap (null: none), and the registered folders it was looked up among */
  borrowed?: string | null;
  borrowedAmong?: string;
  /**
   * The last runs' findings over the whole place (reviews and the panel's), by what they say
   * (lines move with every edit), with when each run started: a review compares with the newest
   * one that started before its edit, so neither a panel run nor another review that came after
   * the edit takes the edit's findings as already known
   */
  baselines: Baseline[];
  used: number;
}

/** Runs kept as baselines per project: a few edits can queue their reviews behind each other */
const BASELINES = 6;
const CLOCK_MARGIN_MS = 50;

interface Baseline {
  at: number;
  ids: Set<string>;
  /** How many of each warning there were: a second one that says the same is new */
  warned: Map<string, number>;
}

/** Projects kept at once: the Astral's parses take ~340 MB */
const MAX_PROJECTS = 3;

// a shadowing warning names the line of the other local, which moves with any edit above it
const identity = (f: Finding) => `${fileKey(f.file)}|${f.rule}|${f.message.replace(/ of line \d+$/, "")}`;

function stampOf(file: string | undefined): string {
  if (!file) return "none";
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "none";
  }
}

export class ResidentAnalysis {
  private readonly projects = new Map<string, Entry>();

  drop(root?: string): void {
    if (root) this.projects.delete(fileKey(path.resolve(root)));
    else this.projects.clear();
  }

  /** A project's kept state, made on its first run (the one used longest ago leaves past MAX_PROJECTS) */
  private entryFor(root: string): Entry {
    const key = fileKey(root);
    let entry = this.projects.get(key);
    if (!entry) {
      entry = { cache: new Map(), baselines: [], used: 0 };
      this.projects.set(key, entry);
      if (this.projects.size > MAX_PROJECTS) {
        const oldest = [...this.projects.entries()].filter(([k]) => k !== key).sort((a, b) => a[1].used - b[1].used)[0];
        if (oldest) this.projects.delete(oldest[0]);
      }
    }
    entry.used = Date.now();
    return entry;
  }

  /** A synced project's sourcemap (its own, or a worktree's borrowed one) and its tree, kept while the sourcemap is the same */
  private async syncTree(entry: Entry, root: string, placeFolders: string[]): Promise<{ sourcemap?: string; tree: GameTree }> {
    const syncDir = path.join(root, "sync");
    let sourcemap: string | undefined = path.join(root, "sourcemap.json");
    if (!fs.existsSync(sourcemap)) {
      // looked up again when the registered folders (or whether they have a sourcemap yet) change or the borrowed file is gone
      const among = JSON.stringify(placeFolders.map((f) => [f, fs.existsSync(path.join(f, "sourcemap.json"))]));
      if (entry.borrowed === undefined || entry.borrowedAmong !== among || (entry.borrowed && !fs.existsSync(entry.borrowed))) {
        entry.borrowed = (await borrowedSourcemap(root, async () => placeFolders).catch(() => undefined)) ?? null;
        entry.borrowedAmong = among;
      }
      sourcemap = entry.borrowed ?? undefined;
    }
    const stamp = stampOf(sourcemap);
    // a tree read from the sync folder (no sourcemap, or one cut mid-write) follows its files:
    // read again every run, so a module added since is found by the requires that name it
    if (!entry.tree || entry.treeStamp !== stamp || !entry.tree.complete) {
      entry.tree = loadTree(root, syncDir, sourcemap ?? path.join(root, "sourcemap.json"));
      entry.treeStamp = stamp;
    }
    return { sourcemap, tree: entry.tree };
  }

  /**
   * Quack Test's reach: the spec files whose requires reach one of `files`, read with this
   * project's kept tree and parses (the tests' files are parsed too, and leave the cache at the
   * next analysis, which does not read them). Never a review's baseline.
   */
  async reach(req: { root: string; files: string[]; placeFolders: string[] }): Promise<string[]> {
    const root = path.resolve(req.root);
    const specs = findSpecs(root);
    if (!specs.length) return [];
    const entry = this.entryFor(root);
    let requires: Map<string, string[]>;
    if (fs.existsSync(path.join(root, "sync"))) {
      const { sourcemap, tree } = await this.syncTree(entry, root, req.placeFolders);
      requires = requiresOf(root, { sourcemap, loadedTree: tree, cache: entry.cache });
    } else {
      const tree = await treeFromProject(root);
      if (!tree) return [];
      requires = requiresOf(root, { tree, cache: entry.cache });
    }
    return reached(root, specs, req.files, requires).map((s) => s.file);
  }

  async run(req: ResidentRequest): Promise<ResidentAnswer> {
    const root = path.resolve(req.root);
    const entry = this.entryFor(root);
    const started = Date.now();
    const syncDir = path.join(root, "sync");
    const texts = req.texts && Object.keys(req.texts).length ? new Map(Object.entries(req.texts).map(([f, t]) => [fileKey(path.resolve(f)), t])) : undefined;
    const given = { texts, textFiles: Object.keys(req.texts ?? {}), absent: new Set((req.absent ?? []).map((f) => fileKey(path.resolve(f)))) };
    const asCommitted = !!texts || given.absent.size > 0;
    let report: AnalyzeReport;
    if (fs.existsSync(syncDir)) {
      const { sourcemap, tree } = await this.syncTree(entry, root, req.placeFolders);
      report = loadProject(root, { sourcemap, loadedTree: tree, cache: entry.cache, ...given }).report();
    } else {
      // a Rojo project: its tree is its project file and the disk, read again each run
      const tree = await treeFromProject(root);
      if (!tree) throw new Error(`no sync folder or readable project file in ${root}`);
      report = loadProject(root, { tree, cache: entry.cache, ...given }).report();
    }
    // the whole place is checked every time (a run costs about the same either way, since the
    // binding is global): what the edit broke in a caller shows up too
    const wanted = req.files?.length ? new Set(req.files.map((f) => fileKey(path.resolve(f)))) : null;
    const findings = wanted ? report.findings.filter((f) => wanted.has(fileKey(f.file))) : report.findings;
    const ids = new Set(report.findings.map(identity));
    const warned = new Map<string, number>();
    for (const f of report.warnings) warned.set(identity(f), (warned.get(identity(f)) ?? 0) + 1);
    let elsewhere: Finding[] = [];
    let warnings: Finding[] = [];
    if (wanted) {
      const edited = Math.min(...[...(req.files ?? [])].map((f) => {
        try {
          return fs.statSync(f).mtimeMs;
        } catch {
          return started;
        }
      }));
      // A file's time runs ahead of Date.now() here (measured 12/11/26: 1.0 to 1.4 ms on NTFS), so a
      // run that started right after the write looks earlier than it: only one that started
      // CLOCK_MARGIN_MS before the edit counts as before it
      const before = entry.baselines.filter((b) => b.at < edited - CLOCK_MARGIN_MS).sort((a, b) => b.at - a.at)[0];
      if (before) {
        const left = new Map(before.warned);
        warnings = report.warnings.filter((f) => {
          if (!wanted.has(fileKey(f.file))) return false;
          const n = left.get(identity(f)) ?? 0;
          if (n) left.set(identity(f), n - 1);
          return !n;
        });
      }
      if (before) elsewhere = report.findings.filter((f) => !wanted.has(fileKey(f.file)) && !before.ids.has(identity(f)));
    }
    // a run over given texts is not the disk: never a later review's baseline
    if (!asCommitted) entry.baselines.push({ at: started, ids, warned });
    if (entry.baselines.length > BASELINES) entry.baselines.shift();
    return { findings, elsewhere, warnings, stats: report.stats };
  }
}
