import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { projectRoot } from "../analyze/locator.js";
import type { Finding } from "../analyze/analyze.js";
import { fileKey } from "../analyze/tree.js";
import type { RegisteredPlace } from "../hub/registry.js";
import type { AnalysisService } from "./service.js";
import { hooksRepository, setPrecommitHook, type HookStatus, type PrecommitEntry } from "./precommitHook.js";
import { autoEnabled, readAutoSettings, writeAutoSettings, type AutoFeature, type AutoPatch, type AutoSettings } from "./settings.js";

/**
 * What the hub runs on its own (his call, 12/11/26), in the hub because it is the one process
 * always up: a place's daemon exists only while its Studio is open, and an AI edits with Studio
 * closed all the time.
 *  - review: an AI client's hook (review.ts) sends the files it just edited; the answer is the
 *    findings in them, and the ones the edit added elsewhere (a caller it broke)
 *  - panel: each registered place's folder is watched; a script or sourcemap change (from Studio
 *    through its daemon, or from the disk) runs the whole place again, and the app lists the result
 * Both go through the resident analysis (one worker thread, parses kept between runs).
 */
export interface PanelFinding {
  /** From the place's folder, with / */
  file: string;
  line: number;
  column: number;
  rule: string;
  message: string;
}

export interface PanelState {
  state: "off" | "waiting" | "running" | "ready" | "error";
  findings: PanelFinding[];
  /** When the findings were found, and what the run cost */
  at?: number;
  ms?: number;
  scripts?: number;
  error?: string;
}

export interface ReviewAnswer {
  /** The feature is off for this project (in the app's settings): nothing was run */
  disabled?: boolean;
  root?: string;
  placeId?: string;
  findings: PanelFinding[];
  elsewhere: PanelFinding[];
  ms?: number;
}

export interface HubAutoOptions {
  settingsFile: string;
  places: () => Record<string, RegisteredPlace>;
  service: AnalysisService;
  log: (line: string) => void;
  /** Wait after the last change before a run (default 1.5 s) */
  debounceMs?: number;
  /** How the pre-commit hook starts this flavor's CLI; none (tests): no hook is ever installed */
  precommit?: PrecommitEntry;
  /** Where the folders holding a hook are kept between hub runs */
  hooksFile?: string;
  /** Puts a hook in or takes it out (tests make it fail) */
  setHook?: typeof setPrecommitHook;
  /**
   * The other flavor's hub (Official for Dev, Dev for Official), so an AI's edit is reviewed by
   * one hub only: the one whose place it is. None (tests, a hub alone): every project is reviewed
   */
  otherFlavor?: OtherFlavor;
}

export interface OtherFlavor {
  /** Which flavor this hub is: a project no Quack registered is the Official's, or Dev's while no Official runs */
  self: "official" | "dev";
  /** The other flavor's registered places: its registry file, which loadRegistry parses again only when its size or time changes */
  places: () => Record<string, RegisteredPlace>;
  /** Whether the other flavor's hub is up (its port answers) */
  alive: () => Promise<boolean>;
}

/** Whose review a project is: this hub's (with its place, if any), or the other flavor's */
export interface ReviewOwner {
  mine: boolean;
  placeId?: string;
}

/** Where a folder sits in git: its repository (the common dir) and its path inside the checkout */
interface GitWhere {
  common: string;
  prefix: string;
}

const GIT_WHERE_ARGS = (dir: string) => ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-prefix"];

function gitWhere(dir: string): GitWhere | undefined {
  try {
    return parseWhere(execFileSync("git", GIT_WHERE_ARGS(dir), { encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return undefined;
  }
}

/** The same question without holding the hub's event loop */
function gitWhereAsync(dir: string): Promise<GitWhere | undefined> {
  return new Promise((resolve) => {
    execFile("git", GIT_WHERE_ARGS(dir), { encoding: "utf8", windowsHide: true, timeout: 10_000 }, (error, stdout) => resolve(error ? undefined : parseWhere(stdout)));
  });
}

function parseWhere(out: string): GitWhere | undefined {
  try {
    const [common, prefix = ""] = out.split(/\r?\n/);
    // only the line breaks go: a folder's name may start or end with a space. A git before 2.31 echoes
    // --path-format back instead of a path: no answer then, rather than every folder in one repository
    return common && path.isAbsolute(common) ? { common: fileKey(common), prefix: ((p) => (process.platform === "win32" ? p.toLowerCase() : p))(prefix.replace(/\\/g, "/")) } : undefined;
  } catch {
    return undefined;
  }
}

/** A path relative to a place's folder that may change what the analysis says */
export function panelCounts(rel: string, folder?: string): boolean {
  const parts = rel.split(/[\\/]/);
  // the sync folder itself removed or replaced whole names only "sync"
  if (parts.length === 1) return parts[0] === "sourcemap.json" || parts[0] === "sync";
  if (parts[0] !== "sync" || parts.some((p) => p.startsWith("."))) return false;
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".luau" || ext === ".lua" || ext === "") return true;
  // a folder renamed or removed moves every script in it, and its name may have a dot
  // (sync/Version.2): a folder there now, or a path gone, counts
  if (!folder) return false;
  try {
    return fs.statSync(path.join(folder, rel)).isDirectory();
  } catch {
    return true;
  }
}

interface Watched {
  folder: string;
  rootWatcher?: fs.FSWatcher;
  syncWatcher?: fs.FSWatcher;
  timer?: NodeJS.Timeout;
  running: boolean;
  dirty: boolean;
  /** Size and time of each path an event named, so a read (which Windows reports as a change) is no change */
  stamps: Map<string, string>;
  state: PanelState;
}

const stampOf = (file: string): string => {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "gone";
  }
};

export class HubAutomation {
  private readonly watched = new Map<string, Watched>();
  /** Each place's pre-commit hook, as the last reconcile left it */
  private readonly hooks = new Map<string, HookStatus>();
  /** The folder each installed hook went into, to take it out after the place leaves or moves (kept on disk: hooksFile) */
  private readonly hookFolders: Map<string, string>;
  /** Folders whose hook has to come out (a place gone or moved) and did not yet: tried on every reconcile, kept on disk */
  private readonly staleHooks = new Set<string>();
  /** The registry as the last refresh saw it: a change made from a terminal reconciles the hooks too */
  private placesKey = "";
  private hooksChain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: HubAutoOptions) {
    this.hookFolders = this.loadHookFolders();
  }

  settings(): AutoSettings {
    return readAutoSettings(this.options.settingsFile);
  }

  setSettings(patch: AutoPatch): AutoSettings {
    if (patch.place && !this.options.places()[patch.place.placeId]) throw new Error(`place ${patch.place.placeId} is not registered`);
    const next = writeAutoSettings(this.options.settingsFile, patch);
    this.options.log(`Automation settings: ${JSON.stringify(patch)}`);
    this.refresh();
    void this.reconcileHooks();
    return next;
  }

  enabled(feature: AutoFeature, placeId?: string | null): boolean {
    return autoEnabled(this.settings(), feature, placeId);
  }

  /** The registered place a project folder belongs to: its own folder, or the one checkout of the same repository (a worktree) */
  placeOf(root: string): string | undefined {
    const found = this.locate(this.options.places(), root, this.worktreePlaces);
    return found.exact ?? found.relative ?? (found.repo.length === 1 ? found.repo[0] : undefined);
  }

  /** The place registered at this very folder, and the places in the same git repository (its worktrees' checkouts) */
  /** cachedOnly: after warmWhere, git's answers come from the cache whatever their age, never from a blocking call */
  private locate(registered: Record<string, RegisteredPlace>, root: string, kept: Map<string, { repo: string[]; relative?: string; at: number }>, answers?: Map<string, GitWhere | undefined>): { exact?: string; relative?: string; repo: string[] } {
    const cachedOnly = !!answers;
    const places = Object.entries(registered);
    // a place registered, removed or moved: the worktrees' answers are asked again
    const placesKey = JSON.stringify(places.map(([id, p]) => [id, p.folder]));
    if (this.placesKeys.get(kept) !== placesKey) {
      kept.clear();
      this.placesKeys.set(kept, placesKey);
    }
    const rootKey = fileKey(root);
    const own = places.find(([, p]) => fileKey(path.resolve(p.folder)) === rootKey);
    if (own) return { exact: own[0], relative: own[0], repo: [own[0]] };
    const now = Date.now();
    // a worktree: git answers once a minute per folder
    const known = kept.get(rootKey);
    if (known && now - known.at < 60_000) return { repo: known.repo, ...(known.relative ? { relative: known.relative } : {}) };
    if (kept.size > 128) {
      for (const [k, v] of kept) if (now - v.at >= 60_000) kept.delete(k);
    }
    const whereOf = (dir: string): GitWhere | undefined => {
      const key = fileKey(path.resolve(dir));
      // a warm-up's own answers first: the cache's size never takes them away from this lookup
      if (answers?.has(key)) return answers.get(key);
      const c = this.gitWhereCache.get(key);
      if (c && (cachedOnly || now - c.at < 60_000)) return c.where;
      if (cachedOnly) return undefined;
      const where = fs.existsSync(dir) ? gitWhere(dir) : undefined;
      this.keepWhere(key, where);
      return where;
    };
    const mine = whereOf(root);
    const same = mine ? places.filter(([, p]) => whereOf(p.folder)?.common === mine.common) : [];
    const repo = same.map(([id]) => id);
    // the place at the same path inside another checkout of the repository (Feature/Game for Repo/Game)
    const atSamePath = mine ? same.filter(([, p]) => whereOf(p.folder)?.prefix === mine.prefix).map(([id]) => id) : [];
    const relative = atSamePath.length === 1 ? atSamePath[0] : undefined;
    kept.set(rootKey, { repo, ...(relative ? { relative } : {}), at: now });
    return { repo, ...(relative ? { relative } : {}) };
  }

  /**
   * Whose review an AI's edit in this project is (item 21, 31/12/26): both flavors' hooks run after
   * every edit, and both hubs analysed and ran specs of every project. Now a hub reviews its own
   * places; a place only the other flavor registered is left to it while its hub is up; a project
   * no Quack registered is the Official's, or Dev's while no Official hub is up. A folder
   * registered exactly wins over a guess by repository; a worktree of a repository holding places
   * of this hub is this hub's, however many; one holding only the other flavor's is left to it;
   * one holding both flavors' places is the Official's, like nobody's
   */
  async reviewOwner(root: string): Promise<ReviewOwner> {
    // a folder registered exactly, in either flavor, needs no git
    const rootKey = fileKey(root);
    const exactIn = (places: Record<string, RegisteredPlace>) => Object.entries(places).find(([, p]) => fileKey(path.resolve(p.folder)) === rootKey)?.[0];
    const ownExact = exactIn(this.options.places());
    if (ownExact) return { mine: true, placeId: ownExact };
    const other = this.options.otherFlavor;
    if (other && exactIn(this.otherPlacesSafe())) return { mine: !(await this.otherAlive(other)) };
    // otherwise git is asked for every folder at once and off the event loop, and locate reads the answers
    const answers = await this.warmWhere([root, ...Object.values(this.options.places()).map((p) => p.folder), ...Object.values(this.otherPlacesSafe()).map((p) => p.folder)]);
    const own = this.locate(this.options.places(), root, this.worktreePlaces, answers);
    const placeId = own.exact ?? own.relative ?? (own.repo.length === 1 ? own.repo[0] : undefined);
    if (own.exact) return { mine: true, placeId };
    if (!other) return { mine: true, ...(placeId ? { placeId } : {}) };
    let theirs: { exact?: string; relative?: string; repo: string[] } = { repo: [] };
    try {
      theirs = this.locate(other.places(), root, this.otherWorktreePlaces, answers);
    } catch {
      // the other registry unreadable: as if it had none
    }
    // the other flavor's place while its hub is down: nobody else would review it
    if (theirs.exact) return { mine: !(await this.otherAlive(other)) };
    // a worktree's folder at the same path as a registered place's: that place's, before any guess by repository
    if (own.relative && !theirs.relative) return { mine: true, placeId: own.relative };
    if (theirs.relative && !own.relative) return { mine: !(await this.otherAlive(other)) };
    // a repository with places of both flavors: one reviews it, as with nobody's project
    if (own.repo.length && theirs.repo.length) return other.self === "official" || !(await this.otherAlive(other)) ? { mine: true, ...(placeId ? { placeId } : {}) } : { mine: false };
    if (own.repo.length) return { mine: true, ...(placeId ? { placeId } : {}) };
    if (theirs.repo.length) return { mine: !(await this.otherAlive(other)) };
    if (other.self === "official") return { mine: true };
    return { mine: !(await this.otherAlive(other)) };
  }

  private readonly otherWorktreePlaces = new Map<string, { repo: string[]; relative?: string; at: number }>();
  private readonly placesKeys = new WeakMap<Map<string, unknown>, string>();
  private otherLiveness?: Promise<boolean>;

  /**
   * The other hub's liveness, asked on every review (a local connect: 0.3 ms answered or refused,
   * measured 01/01/27), so a hub that stopped or came back is seen at once. One question at a time
   */
  private otherAlive(other: OtherFlavor): Promise<boolean> {
    if (!this.otherLiveness) {
      const asking = other.alive().catch(() => false);
      this.otherLiveness = asking;
      void asking.finally(() => {
        if (this.otherLiveness === asking) this.otherLiveness = undefined;
      });
    }
    return this.otherLiveness;
  }

  private readonly worktreePlaces = new Map<string, { repo: string[]; relative?: string; at: number }>();
  private readonly gitWhereCache = new Map<string, { where: GitWhere | undefined; at: number }>();

  /** The other flavor's places, or none when its registry cannot be read */
  private otherPlacesSafe(): Record<string, RegisteredPlace> {
    try {
      return this.options.otherFlavor?.places() ?? {};
    } catch {
      return {};
    }
  }

  /** placeOf with git asked off the event loop first (a play's and the Quack Test's callers) */
  async placeOfAsync(root: string): Promise<string | undefined> {
    const rootKey = fileKey(root);
    const exact = Object.entries(this.options.places()).find(([, p]) => fileKey(path.resolve(p.folder)) === rootKey);
    if (exact) return exact[0];
    const answers = await this.warmWhere([root, ...Object.values(this.options.places()).map((p) => p.folder)]);
    const found = this.locate(this.options.places(), root, this.worktreePlaces, answers);
    return found.exact ?? found.relative ?? (found.repo.length === 1 ? found.repo[0] : undefined);
  }

  /** Questions to git still going, by folder: two callers at once share one */
  private readonly whereAsking = new Map<string, Promise<GitWhere | undefined>>();

  /** Asks git, in parallel and without blocking, about the folders whose answer is not fresh, for locate to find */
  private async warmWhere(dirs: string[]): Promise<Map<string, GitWhere | undefined>> {
    const now = Date.now();
    const answers = new Map<string, GitWhere | undefined>();
    const asks: Promise<void>[] = [];
    for (const d of new Set(dirs.map((x) => path.resolve(x)))) {
      const key = fileKey(d);
      const c = this.gitWhereCache.get(key);
      if (c && now - c.at < 60_000) {
        answers.set(key, c.where);
        continue;
      }
      if (!fs.existsSync(d)) {
        answers.set(key, undefined);
        continue;
      }
      let asking = this.whereAsking.get(key);
      if (!asking) {
        const ask: Promise<GitWhere | undefined> = gitWhereAsync(d).then((where) => {
          this.keepWhere(key, where);
          this.whereAsking.delete(key);
          return where;
        });
        asking = ask;
        this.whereAsking.set(key, ask);
      }
      asks.push(asking.then((where) => void answers.set(key, where)));
    }
    await Promise.all(asks);
    return answers;
  }

  /** One folder's git answer, kept under the cache's size: past 1024, the answers past their minute go, then the oldest */
  private keepWhere(key: string, where: GitWhere | undefined): void {
    const now = Date.now();
    this.gitWhereCache.delete(key);
    this.gitWhereCache.set(key, { where, at: now });
    if (this.gitWhereCache.size <= 1024) return;
    for (const [k, v] of this.gitWhereCache) if (now - v.at >= 60_000) this.gitWhereCache.delete(k);
    for (const k of this.gitWhereCache.keys()) {
      if (this.gitWhereCache.size <= 1024) break;
      this.gitWhereCache.delete(k);
    }
  }

  /** The review an AI client's hook (or the pre-commit check) asks for, on files of one project */
  async review(files: string[], feature: "review" | "precommit", texts?: Record<string, string>, absent?: string[]): Promise<ReviewAnswer> {
    // a file given with its text (the commit's copy) counts even when the disk no longer has it
    const given = new Set(Object.keys(texts ?? {}).map((f) => fileKey(f)));
    const scripts = files.map((f) => path.resolve(f)).filter((f) => /\.luau?$/i.test(f) && (fs.existsSync(f) || given.has(fileKey(f))));
    // one edit may touch several projects (a patch over two games): each is reviewed on its own
    const byRoot = new Map<string, string[]>();
    for (const f of scripts) {
      const root = projectRoot(f);
      if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), f]);
    }
    if (!byRoot.size) return { findings: [], elsewhere: [] };
    const started = Date.now();
    const several = byRoot.size > 1;
    const out: ReviewAnswer = { findings: [], elsewhere: [] };
    let ran = false;
    for (const [root, mine] of byRoot) {
      // the pre-commit check is this flavor's own hook in the place's repository: always its own
      const owner = feature === "review" ? await this.reviewOwner(root) : { mine: true, placeId: await this.placeOfAsync(root) };
      const placeId = owner.placeId;
      if (!out.root) Object.assign(out, { root, ...(placeId ? { placeId } : {}) });
      if (!owner.mine || !this.enabled(feature, placeId)) continue;
      ran = true;
      // this project's texts and absent files (a dependency the commit holds otherwise than the disk)
      const inRoot = (f: string) => fileKey(projectRoot(f) ?? "") === fileKey(root);
      const ownTexts = texts ? Object.fromEntries(Object.entries(texts).filter(([f]) => inRoot(f))) : undefined;
      const ownAbsent = absent?.filter(inRoot);
      const answer = await this.options.service.run({
        root,
        files: mine,
        placeFolders: Object.values(this.options.places()).map((p) => p.folder),
        ...(ownTexts ? { texts: ownTexts } : {}),
        ...(ownAbsent?.length ? { absent: ownAbsent } : {}),
      });
      // from its own project; with several, the whole path says which project
      const rel = (f: Finding) => (several ? { ...this.relative(root, f), file: f.file.replace(/\\/g, "/") } : this.relative(root, f));
      out.findings.push(...answer.findings.map(rel));
      out.elsewhere.push(...answer.elsewhere.map(rel));
    }
    if (!ran) return { ...out, disabled: true };
    return { ...out, ms: Date.now() - started };
  }

  private relative(root: string, f: Finding): PanelFinding {
    return { file: path.relative(root, f.file).replace(/\\/g, "/"), line: f.line, column: f.column, rule: f.rule, message: f.message };
  }

  /** The panel of one place */
  panel(placeId: string): PanelState {
    return this.watched.get(placeId)?.state ?? { state: "off", findings: [] };
  }

  /** The findings count of each place whose panel has run (the app's place list and tray) */
  counts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [id, w] of this.watched) if (w.state.at !== undefined) out.set(id, w.state.findings.length);
    return out;
  }

  /** Runs one place's panel now (the app's "Run again") */
  rerun(placeId: string): void {
    const w = this.watched.get(placeId);
    if (!w) throw new Error(`the panel is off for place ${placeId}`);
    this.schedule(placeId, w, 0);
  }

  start(): void {
    this.refresh();
    // every place once: a check turned off while the hub was down has its hook taken out
    void this.reconcileHooks(true);
  }

  /** Once the reconciles asked so far are done (tests) */
  hooksSettled(): Promise<void> {
    return this.hooksChain;
  }

  /** Where each place's pre-commit hook stands */
  hookStatus(): Record<string, HookStatus> {
    return Object.fromEntries(this.hooks);
  }

  /**
   * Puts the pre-commit hook in the repository of each place whose check is on, and takes it out
   * where it is off. One reconcile at a time; it waits for the one before
   */
  reconcileHooks(everyPlace = false): Promise<void> {
    const entry = this.options.precommit;
    if (!entry || this.stopped) return this.hooksChain;
    this.hooksChain = this.hooksChain.then(async () => {
      const settings = this.settings();
      const places = this.options.places();
      const same = (a: string, b: string) => fileKey(path.resolve(a)) === fileKey(path.resolve(b));
      // Places of one repository share its hook (worktrees, or several places of one game): it
      // stays while any of them has the check on. A place never turned on and never given a
      // hook is not looked at: nothing of Quack's can be there
      const groups = new Map<string, { folder: string; ids: string[]; on: boolean }>();
      for (const [id, place] of Object.entries(places)) {
        const on = autoEnabled(settings, "precommit", id);
        const before = this.hooks.get(id);
        if (!on && !everyPlace && !this.hookFolders.has(id) && (before === undefined || before === "not installed")) continue;
        const repo = await hooksRepository(place.folder);
        const key = repo ? fileKey(repo) : `folder:${fileKey(path.resolve(place.folder))}`;
        const group = groups.get(key) ?? { folder: place.folder, ids: [], on: false };
        group.ids.push(id);
        group.on ||= on;
        groups.set(key, group);
      }
      // a place unregistered or moved (also while the hub was down: the folders are on disk):
      // its hook leaves the folder it went in, unless a place still on shares that repository.
      // Forgotten only once it is out, so a removal that failed is tried again
      // a removal that failed waits in its own list, apart from the place's current folder
      for (const [id, folder] of [...this.hookFolders]) {
        if (places[id] && same(places[id].folder, folder)) continue;
        this.hookFolders.delete(id);
        if (!places[id]) this.hooks.delete(id);
        if (![...this.staleHooks].some((f) => same(f, folder))) this.staleHooks.add(folder);
      }
      for (const folder of [...this.staleHooks]) {
        const repo = await hooksRepository(folder);
        if (repo && groups.get(fileKey(repo))?.on) {
          this.staleHooks.delete(folder);
          continue;
        }
        try {
          await (this.options.setHook ?? setPrecommitHook)(folder, false, entry);
          this.staleHooks.delete(folder);
        } catch (error) {
          this.options.log(`${folder}: pre-commit hook not taken out, tried again later (${(error as Error).message})`);
        }
      }
      for (const group of groups.values()) {
        let status: HookStatus;
        try {
          status = await (this.options.setHook ?? setPrecommitHook)(group.folder, group.on, entry);
        } catch (error) {
          this.options.log(`${group.folder}: pre-commit hook not changed (${(error as Error).message})`);
          status = "failed";
        }
        for (const id of group.ids) {
          if (status !== this.hooks.get(id)) this.options.log(`${places[id].name ?? id}: pre-commit check ${status}`);
          this.hooks.set(id, status);
          if (status === "installed") this.hookFolders.set(id, places[id].folder);
          else if (status !== "failed") this.hookFolders.delete(id);
        }
      }
      this.saveHookFolders();
    });
    return this.hooksChain;
  }

  private loadHookFolders(): Map<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.options.hooksFile ?? "", "utf8"));
      for (const f of Array.isArray(parsed?.stale) ? parsed.stale : []) if (typeof f === "string") this.staleHooks.add(f);
      return new Map(Object.entries(parsed?.folders ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return new Map();
    }
  }

  private saveHookFolders(): void {
    const file = this.options.hooksFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(temp, `${JSON.stringify({ folders: Object.fromEntries(this.hookFolders), stale: [...this.staleHooks] }, null, 2)}\n`);
        fs.renameSync(temp, file);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
    } catch (error) {
      this.options.log(`Could not save ${file} (${(error as Error).message})`);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const w of this.watched.values()) this.unwatch(w);
    this.watched.clear();
  }

  /**
   * Watches the places whose panel is on, stops watching the others. Called at start, on every
   * settings change and on the hub's registry changes
   */
  refresh(): void {
    if (this.stopped) return;
    const places = this.options.places();
    const settings = this.settings();
    // a place registered, removed or moved since (also from a terminal): its hook follows
    const placesKey = JSON.stringify(Object.entries(places).map(([id, p]) => [id, p.folder]));
    if (this.placesKey && placesKey !== this.placesKey) void this.reconcileHooks();
    this.placesKey = placesKey;
    for (const [id, w] of this.watched) {
      const place = places[id];
      if (place && autoEnabled(settings, "panel", id) && fileKey(path.resolve(place.folder)) === fileKey(w.folder)) continue;
      this.unwatch(w);
      this.watched.delete(id);
      void this.options.service.drop(w.folder).catch(() => {});
    }
    for (const [id, place] of Object.entries(places)) {
      if (this.watched.has(id) || !autoEnabled(settings, "panel", id)) continue;
      const folder = path.resolve(place.folder);
      if (!fs.existsSync(path.join(folder, "sync"))) continue;
      const w: Watched = { folder, running: false, dirty: false, stamps: new Map(), state: { state: "waiting", findings: [] } };
      this.watched.set(id, w);
      const onChange = (rel: string) => {
        if (!panelCounts(rel, folder)) return;
        const now = stampOf(path.join(folder, rel));
        if (now === "gone") {
          const prev = w.stamps.get(rel);
          if (prev === undefined) {
            // Might be a file removed before we ever saw an event for it
            this.schedule(id, w);
            return;
          }
          w.stamps.delete(rel);
          this.schedule(id, w);
          return;
        }
        if (w.stamps.get(rel) === now) return;
        if (w.stamps.size > 10_000) w.stamps.clear();
        w.stamps.set(rel, now);
        this.schedule(id, w);
      };
      const attachSync = () => {
        w.syncWatcher?.close();
        w.syncWatcher = undefined;
        const syncDir = path.join(folder, "sync");
        if (!fs.existsSync(syncDir)) return;
        try {
          w.syncWatcher = fs.watch(syncDir, { recursive: true }, (_event, name) => {
            if (!name) return this.schedule(id, w);
            onChange(path.join("sync", name.toString()));
          });
          w.syncWatcher.on("error", (error) => this.options.log(`${place.name ?? id}: the panel's sync watcher stopped (${error.message})`));
        } catch (error) {
          this.options.log(`${place.name ?? id}: the panel cannot watch ${syncDir} (${(error as Error).message})`);
        }
      };
      try {
        // Watch project root non-recursively so .git/, .quack/daemon.log and node_modules/ never overflow ReadDirectoryChangesW
        w.rootWatcher = fs.watch(folder, { recursive: false }, (_event, name) => {
          if (!name) return this.schedule(id, w);
          const rel = name.toString();
          if (rel === "sync") attachSync();
          onChange(rel);
        });
        w.rootWatcher.on("error", (error) => this.options.log(`${place.name ?? id}: the panel's watcher stopped (${error.message})`));
      } catch (error) {
        this.options.log(`${place.name ?? id}: the panel cannot watch ${folder} (${(error as Error).message})`);
      }
      attachSync();
      this.schedule(id, w, 0);
    }
  }

  private unwatch(w: Watched): void {
    w.rootWatcher?.close();
    w.syncWatcher?.close();
    if (w.timer) clearTimeout(w.timer);
    w.state = { state: "off", findings: [] };
  }

  private schedule(placeId: string, w: Watched, delay = this.options.debounceMs ?? 1500): void {
    if (this.stopped || this.watched.get(placeId) !== w) return;
    if (w.running) {
      w.dirty = true;
      return;
    }
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => void this.runPanel(placeId, w), delay);
    w.timer.unref();
  }

  private async runPanel(placeId: string, w: Watched): Promise<void> {
    if (this.watched.get(placeId) !== w) return;
    w.running = true;
    w.dirty = false;
    w.state = { ...w.state, state: "running" };
    const started = Date.now();
    try {
      const answer = await this.options.service.run({ root: w.folder, placeFolders: Object.values(this.options.places()).map((p) => p.folder) });
      if (this.watched.get(placeId) !== w) return;
      w.state = { state: "ready", findings: answer.findings.map((f) => this.relative(w.folder, f)), at: Date.now(), ms: Date.now() - started, scripts: answer.stats.scripts };
    } catch (error) {
      if (this.watched.get(placeId) !== w) return;
      w.state = { ...w.state, state: "error", error: (error as Error).message };
    } finally {
      w.running = false;
      if (w.dirty) this.schedule(placeId, w);
    }
  }
}

