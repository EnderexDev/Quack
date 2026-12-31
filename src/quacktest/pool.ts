import { fileKey } from "../analyze/tree.js";
import type { Engine } from "./lune.js";
import type { TreeSource } from "./project.js";
import { LuneProcess } from "./runner.js";

/**
 * The hub's Quack Test processes (his call, 23/11/26: kept ready instead of embedding Lune). Per
 * project folder, processes holding the place's tree loaded (0.6 s from the kept .rbxl for the
 * Astral copy's 272k instances, ~256 MB each, no CPU while they wait), so a run pays only for its
 * specs. A process runs one request and exits, since a test may change the tree; the next one
 * starts loading right after, while nobody waits. A project whose tree changed (a sourcemap
 * rewritten when a script is made or moved in Studio, or a newer runtime) gets new ones within
 * refreshMs, also while nobody waits. One left unused for idleMs is stopped.
 *
 * A project with a big suite keeps three (item 26, 31/12/26): a run of many specs splits them
 * between two ready processes (the Astral's 669 tests: 2.28 s in one, 1.57 s in two), and the third
 * is the reserve, ready for a run that comes while those two load again. The memory has a ceiling:
 * the processes past each project's first are capped across the pool (extraMax), a reserve nobody
 * used exits sooner, and one of them starts loading only while no other process of the pool is
 * loading (a load peaks at ~930 MB for the Astral copy, against ~256 MB once loaded).
 */
interface Kept {
  proc: LuneProcess;
  timer?: NodeJS.Timeout;
  /** When it stops if nobody uses it */
  expires: number;
  /** Counts its arms: a reserve's wait for its load belongs to the last one */
  arms?: number;
}

/** A project's ready processes, and how to make the ones it still lacks */
interface Project {
  root: string;
  key: string;
  engine: Engine;
  tree: TreeSource;
  /** The project's engine and tree as they are now, to see whether its processes' are still them */
  refresh?: Refresh;
  /** When the first two stop if nobody uses them (a refresh keeps this time) */
  expires: number;
  /** Processes it should have ready; a reserve that expires or a process that fails lowers it */
  want: number;
  entries: Kept[];
  /** Counts its prepares: a refresh whose answer comes after one is stale */
  version: number;
}

/** The engine and tree a project's next run would use; null when it has none now */
export type Refresh = () => Promise<{ engine: Engine; tree: TreeSource } | null>;

export interface PoolOptions {
  /** Stop a process nobody used for this long (default 10 minutes) */
  idleMs?: number;
  /** Projects kept ready at once; the one used longest ago goes first (default 3) */
  max?: number;
  /** How often a ready process's tree is compared with its project's (default 30 s) */
  refreshMs?: number;
  /**
   * Ready processes past each project's first, across every project: the second of a split run
   * and the reserve (default 2, one big project's; ~256 MB each for the Astral copy). The project
   * used longest ago gives its own up first
   */
  extraMax?: number;
  /** A reserve (a project's third ready process) unused this long exits (default 2 minutes) */
  reserveIdleMs?: number;
  log?: (line: string) => void;
}

export class StandbyPool {
  /** Each project's ready processes, the project used last at the end */
  private readonly kept = new Map<string, Project>();
  /** Processes taken for a run and not released yet */
  private readonly running = new Set<LuneProcess>();
  private stopped = false;
  private refreshing = false;
  private readonly refresher: NodeJS.Timeout;

  constructor(private readonly options: PoolOptions = {}) {
    this.refresher = setInterval(() => void this.refreshAll(), Math.min(options.refreshMs ?? 30_000, 2_147_483_647));
    this.refresher.unref();
  }

  /** Ready processes kept, every project's (the ones still waiting for their turn to load are not counted) */
  get size(): number {
    let n = 0;
    for (const project of this.kept.values()) n += project.entries.length;
    return n;
  }

  /** stop() was called: no run starts, none is retried */
  get isStopped(): boolean {
    return this.stopped;
  }

  private static key(engine: Engine, tree: TreeSource): string {
    // Include the structure even when the cache directory is unavailable.
    return `${engine.dir}|${tree.source}|${tree.cache ?? ""}|${tree.stamp ?? ""}`;
  }

  private drop(project: Project, entry: Kept): void {
    clearTimeout(entry.timer);
    entry.proc.kill();
    const at = project.entries.indexOf(entry);
    if (at >= 0) project.entries.splice(at, 1);
  }

  /** A project's processes go, and it is no longer kept */
  private forget(id: string, project: Project): void {
    for (const entry of [...project.entries]) this.drop(project, entry);
    if (this.kept.get(id) === project) this.kept.delete(id);
  }

  /** A process of the pool (kept or running) is still loading its tree */
  private loading(): boolean {
    for (const project of this.kept.values()) if (project.entries.some((e) => e.proc.alive && !e.proc.loaded)) return true;
    for (const proc of this.running) if (proc.alive && !proc.loaded) return true;
    return false;
  }

  /** (Re)arms a kept process's stop: the first two at the project's time, a reserve sooner */
  private arm(project: Project, entry: Kept, slot: number): void {
    const arm = (entry.arms = (entry.arms ?? 0) + 1);
    entry.expires = project.expires;
    this.schedule(project, entry);
    if (slot < 2) return;
    // a reserve's shorter time counts from its load's end: a slow load is never stopped for idling
    const short = () => {
      if (entry.arms !== arm || !project.entries.includes(entry)) return;
      entry.expires = Math.min(project.expires, Date.now() + (this.options.reserveIdleMs ?? 2 * 60_000));
      this.schedule(project, entry);
    };
    if (entry.proc.loaded) short();
    else entry.proc.ready.then(short, () => {});
  }

  /** The stop at entry.expires; a delay past what a timer holds (~24.8 days) is waited in parts */
  private schedule(project: Project, entry: Kept): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (!project.entries.includes(entry)) return;
      if (Date.now() < entry.expires) return this.schedule(project, entry);
      this.drop(project, entry);
      project.want = Math.min(project.want, project.entries.length);
      if (!project.entries.length && this.kept.get(fileKey(project.root)) === project) this.kept.delete(fileKey(project.root));
    }, Math.min(2_147_483_647, Math.max(0, entry.expires - Date.now())));
    entry.timer.unref();
  }

  /**
   * Starts the processes projects lack: a project's first at once; one past it only while no
   * process of the pool is loading, so two loads never add up their peaks
   */
  private fill(): void {
    if (this.stopped) return;
    for (const [id, project] of this.kept) {
      while (project.entries.length < project.want) {
        if (project.entries.length > 0 && this.loading()) break;
        const proc = new LuneProcess(project.engine, project.tree);
        const entry: Kept = { proc, expires: project.expires };
        project.entries.push(entry);
        this.arm(project, entry, project.entries.length - 1);
        proc.ready.then(
          () => this.fill(),
          (error: Error) => {
            if (project.entries.includes(entry)) {
              this.drop(project, entry);
              project.want = Math.min(project.want, project.entries.length);
              if (!project.entries.length && this.kept.get(id) === project) this.kept.delete(id);
            }
            // the pool's own stops (a cap, a refresh, an idle reserve, the hub stopping) are no failure
            if (proc.exitedAlone) this.options.log?.(`Quack Test: a ready process for ${project.root} failed (${error.message})`);
            this.fill();
          },
        );
      }
    }
  }

  /**
   * Up to `count` of the project's ready processes, or a new one; `warm` says whether the first was
   * started before this run. A process past the first is taken only when its tree is loaded already
   * (waiting for one would cost more than the split saves), so a run may get fewer than it asked
   * for. They stay the pool's until the run ends (stop() ends them too); none once the pool is stopped
   */
  take(root: string, engine: Engine, tree: TreeSource, count = 1): { procs: LuneProcess[]; warm: boolean } {
    if (this.stopped) throw new Error("the hub is stopping");
    const id = fileKey(root);
    const key = StandbyPool.key(engine, tree);
    const project = this.kept.get(id);
    const chosen: Kept[] = [];
    if (project) {
      if (project.key !== key) this.forget(id, project);
      else {
        for (const entry of [...project.entries]) if (!entry.proc.alive) this.drop(project, entry);
        // the loaded ones first; one still loading serves only as the first
        chosen.push(...project.entries.filter((e) => e.proc.loaded).slice(0, Math.max(1, count)));
        if (!chosen.length && project.entries.length) chosen.push(project.entries[0]);
        for (const entry of chosen) {
          clearTimeout(entry.timer);
          project.entries.splice(project.entries.indexOf(entry), 1);
        }
        // the rest wait for this run's end (prepare), not filled in under it; a reserve left
        // first now stops as a first one does
        project.want = project.entries.length;
        project.entries.forEach((entry, slot) => this.arm(project, entry, slot));
        if (!project.entries.length) this.kept.delete(id);
      }
    }
    const procs = chosen.map((e) => e.proc);
    const warm = procs.length > 0;
    if (!warm) procs.push(new LuneProcess(engine, tree));
    for (const proc of procs) {
      this.running.add(proc);
      proc.ready.then(
        () => this.fill(),
        () => {
          this.running.delete(proc);
          this.fill();
        },
      );
    }
    return { procs, warm };
  }

  /** A taken process's run is over */
  release(proc: LuneProcess): void {
    this.running.delete(proc);
    proc.kill();
    this.fill();
  }

  /**
   * Keeps `want` processes ready for a project (the ones it has with this tree, and new ones loading
   * while nobody waits); the first two stop at `expires`, a reserve sooner
   */
  prepare(root: string, engine: Engine, tree: TreeSource, refresh?: Refresh, expires = Date.now() + (this.options.idleMs ?? 10 * 60_000), want = 1): void {
    this.keep(root, engine, tree, refresh, expires, want, true);
  }

  /** prepare(); `used` (a run just ended) moves the project to the end of the order the caps drop from, a refresh keeps its place */
  private keep(root: string, engine: Engine, tree: TreeSource, refresh: Refresh | undefined, expires: number, want: number, used: boolean): void {
    if (this.stopped) return;
    const id = fileKey(root);
    const key = StandbyPool.key(engine, tree);
    want = Math.max(1, Math.min(want, 1 + (this.options.extraMax ?? 2)));
    let project = this.kept.get(id);
    if (project && project.key !== key) {
      // the same place in the order, with new processes
      for (const entry of [...project.entries]) this.drop(project, entry);
      project.key = key;
    }
    project ??= { root, key, engine, tree, expires, want, entries: [], version: 0 };
    project.version++;
    for (const entry of [...project.entries]) if (!entry.proc.alive) this.drop(project, entry);
    Object.assign(project, { root, engine, tree, expires, want, ...(refresh ? { refresh } : {}) });
    while (project.entries.length > want) this.drop(project, project.entries[project.entries.length - 1]);
    project.entries.forEach((entry, slot) => this.arm(project, entry, slot));
    if (used) this.kept.delete(id);
    this.kept.set(id, project);
    this.cap();
    this.fill();
  }

  /** The caps: projects kept, then the processes past each project's first, the project used longest ago first */
  private cap(): void {
    const max = this.options.max ?? 3;
    while (this.kept.size > Math.max(0, max) && this.kept.size > 0) {
      const [first, project] = this.kept.entries().next().value as [string, Project];
      this.forget(first, project);
    }
    let extra = 0;
    for (const project of this.kept.values()) extra += project.want - 1;
    const extraMax = this.options.extraMax ?? 2;
    for (const project of this.kept.values()) {
      while (extra > extraMax && project.want > 1) {
        project.want--;
        extra--;
        if (project.entries.length > project.want) this.drop(project, project.entries[project.entries.length - 1]);
      }
    }
  }

  /** Replaces a project's ready processes when its tree is no longer theirs */
  async refreshAll(): Promise<void> {
    if (this.refreshing || this.stopped) return;
    this.refreshing = true;
    try {
      for (const [id, project] of [...this.kept]) {
        if (!project.refresh) continue;
        const version = project.version;
        const next = await project.refresh().catch(() => null);
        // a run's prepare while it read: that one's tree is the newer
        if (!next || this.kept.get(id) !== project || project.version !== version || StandbyPool.key(next.engine, next.tree) === project.key) continue;
        this.options.log?.(`Quack Test: the tree of ${project.root} changed, its ready process is made again`);
        this.keep(project.root, next.engine, next.tree, project.refresh, project.expires, Math.max(1, project.want), false);
      }
    } finally {
      this.refreshing = false;
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.refresher);
    for (const project of this.kept.values()) {
      for (const entry of project.entries) {
        clearTimeout(entry.timer);
        entry.proc.kill();
      }
    }
    this.kept.clear();
    // a run going on now ends with its process (its caller gets "Lune exited")
    for (const proc of this.running) proc.kill();
    this.running.clear();
  }
}
