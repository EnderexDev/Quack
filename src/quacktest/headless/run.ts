import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { borrowedSourcemap } from "../../analyze/locator.js";
import { treeFromProject } from "../../analyze/project.js";
import { fileKey, isScript, loadTree, type GameTree, type TreeNode } from "../../analyze/tree.js";
import { cacheDir, engine as findEngine, LUNE_VERSION } from "../lune.js";
import { findSpecs, presentScripts, SETUP_FILE, TESTS_DIR, type SpecFile } from "../project.js";
import { reached, requiresOf, testFiles } from "../reach.js";
import { list, type RawFailure } from "../runner.js";
import type { HeadlessInfo, TestReport, TestRow } from "../text.js";
import { findHeadlessStudio, type StudioPrograms } from "./find.js";
import { StudioMcpClient } from "./mcp.js";
import { CAPS, placeSize, realSystem, Slots, type PlaceSize, type Slot, type SlotSystem } from "./slots.js";
import { HeadlessStudio, LIMITS, running, SIGNED_OUT, sleep, StudioFailure, type Limits } from "./studio.js";

/**
 * `quack test --headless`: the project's specs inside a real play, in Studios with no window that
 * this run starts and ends. Each one opens its own copy of a local place file, with the scripts of
 * the disk put in when the run starts, so no run ever sees an older module; the file itself is only
 * read. One play serves the specs a worker takes, as one Lune process does.
 */
export interface HeadlessOptions {
  root: string;
  files?: string[];
  filter?: string[];
  testTimeout?: number;
  placeFolders?: () => Promise<string[]>;
  /** The .rbxl the copies are made from; default: "base" in tests/headless.json */
  base?: string;
  /** Studios at once (default 1) */
  workers?: number;
  /** The game's DataStore, MemoryStore and Messaging calls go to in-memory ones */
  memoryStores?: boolean;
  /** How long to wait for a free slot, seconds (default 600) */
  wait?: number;
  /** Tests replace these */
  programs?: StudioPrograms;
  system?: SlotSystem;
  limits?: Partial<Limits>;
  /** How a Studio's sign-in is waited for */
  pastSignIn?: (studio: { alive: boolean }) => Promise<void>;
  slotsDir?: string;
  copiesDir?: string;
}

/** Specs only a headless run takes (real client halves): not named *Spec, so Lune never loads them */
const HEADLESS_SPEC = /Headless\.luau?$/;
export const HEADLESS_CONFIG = "headless.json";

const relOf = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

function headlessSpecs(root: string): SpecFile[] {
  const dir = path.join(root, TESTS_DIR);
  return testFiles(root)
    .filter((f) => HEADLESS_SPEC.test(f))
    .map((file) => ({ file, rel: relOf(root, file), name: relOf(dir, file).replace(/\.luau?$/, "") }));
}

interface Config {
  base?: string;
  size?: PlaceSize;
}

function readConfig(root: string): Config {
  const file = path.join(root, TESTS_DIR, HEADLESS_CONFIG);
  if (!fs.existsSync(file)) return {};
  let json: any;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${file} is not JSON (${(error as Error).message})`);
  }
  if (json?.size !== undefined && json.size !== "small" && json.size !== "large") throw new Error(`${file}: "size" is "small" or "large"`);
  if (json?.base !== undefined && typeof json.base !== "string") throw new Error(`${file}: "base" is the path of a .rbxl`);
  return json ?? {};
}

const hashOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** A name, which of the siblings with that name and kind, and the kind ("any": the sync folder alone cannot tell) */
type Step = [string, number, "script" | "other" | "any"];

/** A spec that drives T.network's client or listens to a remote: it runs in a play with the game's own scripts off */
export function drivesNetwork(text: string): boolean {
  const code = text.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*/g, "");
  return /@quack\/test/.test(code) && /\bnetwork\b/.test(code) && /[.:]\s*(?:client|spy)\s*\(/.test(code);
}

/** Where a script is in the place, from its service down */
function stepsOf(node: TreeNode, complete: boolean): Step[] {
  const steps: Step[] = [];
  for (let n = node; n.parent; n = n.parent) {
    // the service itself is found by its class; same-named siblings are counted in order
    const twins = n.parent.children.filter((c) => c.name === n.name && isScript(c) === isScript(n));
    steps.unshift(n.parent.parent ? [n.name, twins.indexOf(n) + 1, isScript(n) ? "script" : complete ? "other" : "any"] : [n.className === "Folder" ? n.name : n.className, 1, "any"]);
  }
  return steps;
}

async function projectTree(root: string, placeFolders?: () => Promise<string[]>): Promise<{ tree: GameTree; sourcemap?: string; sync: boolean }> {
  const sync = path.join(root, "sync");
  if (!fs.existsSync(sync)) {
    const tree = await treeFromProject(root);
    if (!tree) throw new Error(`No sync folder or readable project file in ${root}`);
    return { tree, sync: false };
  }
  const own = path.join(root, "sourcemap.json");
  const sourcemap = fs.existsSync(own) ? own : placeFolders ? await borrowedSourcemap(root, placeFolders).catch(() => undefined) : undefined;
  return { tree: loadTree(root, sync, sourcemap ?? own), sourcemap, sync: true };
}

interface DiskScript {
  steps: Step[];
  className: string;
  file: string;
  rel: string;
}

function diskScripts(root: string, project: { tree: GameTree; sync: boolean }): { scripts: DiskScript[]; synced: string[] } {
  const scripts: DiskScript[] = [];
  for (const node of project.tree.byFile.values()) {
    if (isScript(node) && fs.existsSync(node.file!)) scripts.push({ steps: stepsOf(node, project.tree.complete), className: node.className, file: node.file!, rel: relOf(root, node.file!) });
  }
  const services = new Set<string>();
  if (project.sync) {
    // a service whose last script left the disk has no folder there: the sourcemap still knows it was synced
    for (const node of project.tree.byFile.values()) if (relOf(root, node.file!).startsWith("sync/")) services.add(stepsOf(node, true)[0][0]);
    // a file made since the sourcemap (a worktree's new one) goes where its folder says
    for (const p of presentScripts(root)) {
      const file = path.join(root, p.rel);
      if (!project.tree.byFile.has(fileKey(file))) scripts.push({ steps: p.parts.map((name): Step => [name, 1, "any"]), className: p.className, file, rel: p.rel });
    }
    for (const e of fs.readdirSync(path.join(root, "sync"), { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".")) services.add(e.name);
  }
  // a parent before its children, so a folder named like a script is that script
  scripts.sort((a, b) => a.steps.length - b.steps.length);
  return { scripts, synced: [...services] };
}

interface Prepared {
  names: Record<string, string>;
  instances: number;
  emptied: number;
  /** Rojo only: scripts of the base the project does not have */
  unknown?: number;
  replication: string;
  sourceReplication: string;
  http: boolean;
  /** The game's scripts turned off in the copy for T.network */
  quieted?: number;
  stores?: { calls: number; scripts: number; missed: number };
}

const LUNE_LINE = /^(.*?):(\d+)\b/;

/** A failure's place on disk: the spec's line, the innermost script line, and its message with file names */
export function located(failure: RawFailure & { traceback?: string }, rel: string, names: Record<string, string>): Pick<TestRow, "line" | "where" | "message"> {
  const at = (text: string): { rel: string; line: number; rest: string } | undefined => {
    const m = LUNE_LINE.exec(text.trim());
    const file = m && names[m[1]];
    return file ? { rel: file, line: Number(m[2]), rest: text.trim().slice(m[0].length) } : undefined;
  };
  let message = failure.message ?? "failed";
  const own = at(message);
  if (own) message = `${own.rel}:${own.line}${own.rest}`;
  const stack = [own, ...String(failure.traceback ?? "").split("\n").map(at), ...list(failure.output).map((o) => at(o.replace(/^(\[\w+\] )+/, "")))].filter((x) => x !== undefined);
  const line = stack.find((s) => s.rel === rel)?.line;
  return { message, ...(line !== undefined ? { line } : {}), ...(stack[0] ? { where: `${stack[0].rel}:${stack[0].line}` } : {}) };
}

const NOT_HERE: [RegExp, string][] = [
  [/\[outside Studio\] ([^\n]*)/, "$1"],
  [/must publish this place|StudioAccessToApisNotAllowed|(?:DataStore|MemoryStore|MessagingService)[^\n]*(?:not published|unpublished)/i, "a local place file reaches no DataStore, MemoryStore or Messaging: --memory-stores runs with them in memory"],
  [/NoValidUser/, "EditableImage does not load in a headless play: test it in Studio with its window"],
];

export function classify(failure: RawFailure): { status: TestRow["status"]; reason?: string } {
  const message = failure.message ?? "";
  if (failure.timeout || /exhausted allowed execution time/i.test(message)) return { status: "timedOut" };
  if (failure.expect) return { status: "failed" };
  for (const [pattern, reason] of NOT_HERE) {
    const m = pattern.exec(message);
    if (m) return { status: "notRun", reason: reason.replace("$1", m[1] ?? "") };
  }
  return { status: "failed" };
}

/** What a run in progress would leave behind; the exit handlers clear it without waiting */
const leftovers = new Set<string>();
function cleanNow(): void {
  for (const studio of running) {
    if (studio.pid === undefined || !studio.alive) continue;
    try {
      if (process.platform === "win32") execFileSync("taskkill.exe", ["/PID", String(studio.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
      else process.kill(studio.pid, "SIGKILL");
    } catch {
      // it ended meanwhile
    }
  }
  for (const dir of leftovers) removeDir(dir);
}
/** A run's folder is flat, and removed file by file: Node 24's rmSync skips a path with an accent, silently */
function removeDir(dir: string): boolean {
  try {
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  } catch {
    // Studio lets go of its file a moment after it ends
  }
  return !fs.existsSync(dir);
}
function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // never made, or held a moment longer: it goes with the folder
  }
}
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const;
let guarding = 0;
const onSignal = () => process.exit(130); // the exit handler cleans up
function guard(on: boolean): void {
  guarding += on ? 1 : -1;
  if (on ? guarding !== 1 : guarding !== 0) return;
  for (const s of SIGNALS) on ? process.on(s, onSignal) : process.off(s, onSignal);
  on ? process.on("exit", cleanNow) : process.off("exit", cleanNow);
}

/** Copies of runs whose process died */
function pruneCopies(dir: string, alive: (pid: number) => boolean): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const pid = Number(/^run-(\d+)-/.exec(name)?.[1]);
    if (pid && pid !== process.pid && !alive(pid)) removeDir(path.join(dir, name));
  }
}

export async function executeHeadless(o: HeadlessOptions): Promise<TestReport> {
  const root = path.resolve(o.root);
  const started = Date.now();
  const system = o.system ?? realSystem;
  const testTimeout = o.testTimeout && o.testTimeout > 0 ? o.testTimeout : 10;
  const rows: TestRow[] = [];
  const info: HeadlessInfo = { base: "", size: "large", workers: 0, launches: 0, waitedMs: 0, memoryStores: o.memoryStores === true, timedOut: 0, crashed: 0, notes: [] };
  const report = (extra: Partial<TestReport> = {}): TestReport => {
    const count = (s: TestRow["status"]) => rows.filter((r) => r.status === s).length;
    info.timedOut = count("timedOut");
    info.crashed = count("crashed");
    rows.sort((a, b) => a.spec.localeCompare(b.spec));
    return {
      root,
      rows,
      stats: { passed: count("passed"), failed: count("failed"), notRun: count("notRun"), specs: new Set(rows.map((r) => r.spec)).size, ms: Date.now() - started, tree: info.base },
      headless: info,
      ...extra,
    };
  };

  // ---- what to run, and with what: every refusal comes before anything starts
  let programs: ReturnType<typeof findHeadlessStudio>;
  try {
    programs = o.programs ?? findHeadlessStudio(cacheDir());
  } catch (error) {
    return report({ error: `Roblox Studio's folder could not be read (is Studio updating?): ${(error as Error).message}` });
  }
  if ("error" in programs) return report({ error: programs.error });
  let specs: SpecFile[];
  let config: Config;
  let project: Awaited<ReturnType<typeof projectTree>>;
  try {
    const all = [...findSpecs(root), ...headlessSpecs(root)];
    if (!all.length) return report({ note: `No specs in ${path.join(root, TESTS_DIR)}: *Spec.luau (Lune and headless) or *Headless.luau (headless only).` });
    config = readConfig(root);
    project = await projectTree(root, o.placeFolders);
    specs = all;
    if (o.files?.length) {
      const wanted = new Set(o.files.map(fileKey));
      const others = o.files.filter((f) => !all.some((s) => fileKey(s.file) === fileKey(f)));
      const reaching = others.length ? reached(root, all, others, requiresOf(root, project.sync ? { sourcemap: project.sourcemap } : { tree: project.tree })) : [];
      for (const s of reaching) wanted.add(fileKey(s.file));
      specs = all.filter((s) => wanted.has(fileKey(s.file)));
      if (!specs.length) return report({ note: `No spec reaches ${others.map((f) => relOf(root, f)).join(", ")}.` });
    }
  } catch (error) {
    return report({ error: (error as Error).message });
  }
  const said = o.base ?? config.base;
  if (!said) return report({ error: `a headless run needs a local place file to copy: --base <file.rbxl>, or { "base": "<file.rbxl>" } in ${TESTS_DIR}/${HEADLESS_CONFIG} (Studio saves one with File > Save to File)` });
  // what was typed is from where the command ran, the setting from the project
  const base = path.resolve(root, said);
  if (!/\.rbxlx?$/i.test(base) || !fs.existsSync(base)) return report({ error: `the base place ${base} ${fs.existsSync(base) ? "is not a .rbxl or .rbxlx" : "does not exist"}` });
  info.base = base;
  const lune = findEngine();
  if (!lune) return report({ error: `Lune ${LUNE_VERSION}, which writes the copies, is not installed with this Quack (a checkout gets it with \`node scripts/fetch-lune.mjs\`)` });

  const slots = new Slots(o.slotsDir ?? path.join(cacheDir(), "headless"), system);
  const copies = o.copiesDir ?? path.join(os.tmpdir(), "quack-headless");
  const id = `${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const dir = path.join(copies, `run-${id}`);
  let mcp: StudioMcpClient | undefined;
  let sourceHash: string;
  guard(true);
  leftovers.add(dir);
  try {
    await slots.recover();
    pruneCopies(copies, system.alive);

    // ---- the copy every Studio of this run opens its own duplicate of
    fs.mkdirSync(dir, { recursive: true });
    sourceHash = hashOf(base);
    const disk = diskScripts(root, project);
    const tests = testFiles(root)
      .filter((f) => path.basename(f) !== SETUP_FILE || path.dirname(f) !== path.join(root, TESTS_DIR))
      .map((file) => ({ file, rel: relOf(root, file), parts: relOf(path.join(root, TESTS_DIR), file).replace(/\.luau?$/, "").split("/") }));
    const master = path.join(dir, "master.rbxl");
    const quietMaster = path.join(dir, "quiet.rbxl");
    const quiet = new Set(specs.filter((s) => drivesNetwork(fs.readFileSync(s.file, "utf8"))));
    const job = { base, out: master, ...(quiet.size ? { quiet: quietMaster } : {}), result: path.join(dir, "prepared.json"), runtime: lune.dir, scripts: disk.scripts, synced: disk.synced, tests, memoryStores: o.memoryStores === true };
    const jobFile = path.join(dir, "job.json");
    fs.writeFileSync(jobFile, JSON.stringify(job));
    await new Promise<void>((resolve, reject) => {
      execFile(lune.exe, ["run", path.join(lune.dir, "headless-prep.luau"), jobFile], { cwd: lune.dir, windowsHide: true, timeout: 180_000 }, (error, _out, stderr) =>
        error ? reject(new Error(`the copy of the place could not be made: ${String(stderr || error.message).replace(/\x1b\[[0-9;]*m/g, "").trim().slice(0, 600)}`)) : resolve(),
      );
    });
    const prepared: Prepared = JSON.parse(fs.readFileSync(job.result, "utf8"));
    if (prepared.http !== false || prepared.replication !== "Disabled") {
      throw new Error(`the copy's settings did not read back (HttpEnabled ${prepared.http}, NextGenerationReplication ${prepared.replication}): not opened`);
    }
    if (prepared.sourceReplication === "Enabled") info.notes.push("The place has NextGenerationReplication on and this run turned it off (a headless play crashes with it): replication here is not the game's.");
    if (prepared.emptied) info.notes.push(`${prepared.emptied} script${prepared.emptied === 1 ? "" : "s"} of the base place ${prepared.emptied === 1 ? "is" : "are"} no longer on disk and did nothing here.`);
    if (fs.existsSync(path.join(root, TESTS_DIR, SETUP_FILE))) info.notes.push(`${TESTS_DIR}/${SETUP_FILE} did not run: it makes for Lune what a real play has. A spec that needs something from it fails here.`);
    if (prepared.unknown) info.notes.push(`${prepared.unknown} script${prepared.unknown === 1 ? "" : "s"} of the base place ${prepared.unknown === 1 ? "is" : "are"} not in the Rojo project and ran as the base has ${prepared.unknown === 1 ? "it" : "them"}: a base saved again drops the ones you deleted.`);
    if (prepared.stores) {
      info.stores = prepared.stores;
      info.notes.push(`In-memory data: calls to DataStoreService, MemoryStoreService and MessagingService replaced: ${prepared.stores.calls}, in ${prepared.stores.scripts} script${prepared.stores.scripts === 1 ? "" : "s"}; nothing here was saved${prepared.stores.missed ? `. Scripts that also name one some other way, and there still get the real one, which fails in a local file: ${prepared.stores.missed}` : ""}.`);
    }
    if (quiet.size) info.notes.push(`${quiet.size} spec${quiet.size === 1 ? "" : "s"} that drive${quiet.size === 1 ? "s" : ""} T.network ran in a play with the game's own scripts off (${prepared.quieted}), as outside Studio; the client and the remotes are the real ones.`);
    const size = (info.size = placeSize(fs.statSync(base).size, prepared.instances, config.size));
    const limits: Limits = { ...LIMITS[size], ...o.limits };
    const asked = Number.isFinite(o.workers) ? Math.max(1, Math.floor(o.workers!)) : 1;
    if (asked > CAPS[size]) info.notes.push(`--workers ${asked}: at most ${CAPS[size]} Studios of a ${size} place run at once.`);
    const workers = Math.min(asked, CAPS[size], specs.length);

    // ---- the workers: each takes a slot, then specs until none is left
    const queue = [...specs];
    const open: SpecFile[] = [];
    let stopped: string | undefined;
    let launchFailures = 0;
    const patience = Number.isFinite(o.wait) ? o.wait! : 600;
    const waitUntil = Date.now() + patience * 1000;
    let whyWaiting: string | undefined;

    const client = async (): Promise<StudioMcpClient> => {
      if (!mcp?.alive) {
        const made = (mcp = new StudioMcpClient(programs.mcp));
        ready = made.initialize(15_000).catch((error) => {
          made.kill(); // the next launch starts a session of its own
          throw new StudioFailure("timedOut", `Roblox's StudioMCP.exe did not start a session: ${(error as Error).message}`);
        });
      }
      await ready;
      return mcp;
    };
    let ready: Promise<void> = Promise.resolve();

    const takeSlot = async (): Promise<Slot | null> => {
      const from = Date.now();
      for (;;) {
        if (stopped || !queue.length) return null;
        const got = await slots.tryTake(size);
        if (!("full" in got)) {
          if (whyWaiting) info.waitedMs = Math.max(info.waitedMs, Date.now() - from);
          return got;
        }
        whyWaiting = got.full;
        if (Date.now() > waitUntil) {
          // another worker of this run may still finish the queue
          if (!info.workers) stopped = `no headless Studio could start in ${patience} s: ${got.full}`;
          return null;
        }
        await sleep(500);
      }
    };

    const worker = async (index: number): Promise<void> => {
      const slot = await takeSlot();
      if (!slot) return;
      if (!queue.length) return slot.release();
      info.workers++;
      let studio: HeadlessStudio | undefined;
      // which copy it has open: the game's, or the one with the game's scripts off
      let studioQuiet = false;
      let copy = "";
      const dispose = async (s: HeadlessStudio, politely: boolean) => {
        if (politely) {
          const why = await s.close();
          if (why) info.notes.push(`A Studio had to be killed at the end, after its tests: ${why}.`);
        } else await s.kill();
        for (const f of [copy, `${copy}.lock`]) removeFile(f);
      };
      const launch = async (spec: SpecFile): Promise<HeadlessStudio> => {
        studioQuiet = quiet.has(spec);
        for (let attempt = 1; ; attempt++) {
          let session: StudioMcpClient;
          try {
            session = await client();
          } catch (error) {
            if (attempt === 2) throw error;
            continue;
          }
          const listed = await session.call("list_roblox_studios", {}, 10_000).catch(() => null);
          let before = new Set<string>();
          try {
            before = new Set(JSON.parse(listed?.text ?? "").studios.map((s: { id: string }) => s.id));
          } catch {
            // none listed: the copy's own name is still unique
          }
          copy = path.join(dir, `quack-headless-${id}-${index}-${++info.launches}.rbxl`);
          fs.copyFileSync(studioQuiet ? quietMaster : master, copy);
          const s = await slots.signIn(async () => {
            // another worker may have found there is no sign-in while this one waited
            if (stopped) return undefined;
            const started = new HeadlessStudio(programs.studio, session, copy, limits, system.killTree);
            try {
              if (started.pid !== undefined) await slot.studio(started.pid, copy);
              await (o.pastSignIn ?? ((x: HeadlessStudio) => x.pastSignIn()))(started);
            } catch (error) {
              if (error instanceof StudioFailure && error.kind === "refused") stopped = error.message;
              await dispose(started, false);
              throw error;
            }
            // said before the next Studio of this run gets its turn to start
            if (!started.alive && started.signedOut) stopped = SIGNED_OUT;
            return started;
          });
          if (!s) throw new StudioFailure("refused", stopped!);
          try {
            await s.open(before);
            await s.play();
            launchFailures = 0;
            return s;
          } catch (error) {
            await dispose(s, false);
            if ((error as StudioFailure).kind === "refused") stopped = (error as Error).message;
            if (stopped || attempt === 2 || !(error instanceof StudioFailure)) throw error;
          }
        }
      };
      const failed = (spec: SpecFile, test: string | null, error: unknown, ms?: number) => {
        const kind = error instanceof StudioFailure && error.kind === "timedOut" ? "timedOut" : "crashed";
        rows.push({ spec: spec.rel, test, status: kind, message: (error as Error).message, ...(ms !== undefined ? { ms } : {}) });
      };
      const finished = (spec: SpecFile, test: string | null, failure: any, output: string[], ms?: number) => {
        if (!failure) {
          rows.push({ spec: spec.rel, test, status: "passed", ...(ms !== undefined ? { ms } : {}), ...(output.length ? { output } : {}) });
          return;
        }
        const place = located(failure, spec.rel, prepared.names);
        // a module that failed to load: require says only that, the error itself was printed
        const cause = /experienced an error while loading/.test(place.message!) && list<string>(failure.output).find((l) => l.startsWith("[error] "));
        if (cause) place.message = located({ message: cause.slice(8) }, spec.rel, prepared.names).message;
        const c = classify({ ...failure, message: place.message! });
        rows.push({ spec: spec.rel, test, status: c.status, ...place, ...(failure.side === "client" ? { message: `[client] ${place.message}` } : {}), ...(c.reason ? { reason: c.reason } : {}), ...(output.length ? { output } : {}), ...(ms !== undefined ? { ms } : {}) });
      };

      const runTest = async (s: HeadlessStudio, spec: SpecFile, parts: string[], name: string) => {
        const from = Date.now();
        try {
          const event = await s.step(`running the test (limit ${testTimeout} s)`, testTimeout * 1000 + limits.grace, async (left) => {
            await s.bridge({ op: "start", parts, name, limit: testTimeout }, left());
            for (;;) {
              const next = await s.bridge({ op: "next", wait: 5 }, left());
              if (next.type === "result") return next;
              if (next.type === "input") {
                const error = await s.input(next, left());
                await s.bridge({ op: "sent", id: next.id, ...(error ? { error } : {}) }, left());
              }
            }
          });
          finished(spec, name, event.failure, list<string>(event.output), event.ms ?? Date.now() - from);
          return s;
        } catch (error) {
          failed(spec, name, error, Date.now() - from);
          await dispose(s, false);
          return undefined;
        }
      };

      try {
        while (!stopped) {
          // first the ones the open Studio can take: another copy is another launch
          const same = studio ? queue.findIndex((s) => quiet.has(s) === studioQuiet) : 0;
          const [spec] = queue.splice(Math.max(0, same), 1);
          if (!spec) break;
          open.push(spec);
          if (studio && quiet.has(spec) !== studioQuiet) {
            await dispose(studio, true);
            studio = undefined;
          }
          const parts = relOf(path.join(root, TESTS_DIR), spec.file).replace(/\.luau?$/, "").split("/");
          let names: string[] | undefined;
          try {
            studio ??= await launch(spec);
            const live = studio;
            const answer = await live.step("loading the spec", testTimeout * 1000 + limits.grace, (left) => live.bridge({ op: "list", parts, limit: testTimeout }, left()));
            if (answer.failure) finished(spec, null, answer.failure, list<string>(answer.failure.output));
            else names = list<string>(answer.names).filter((n) => !o.filter?.length || o.filter.some((f) => `${spec.name} › ${n}`.toLowerCase().includes(f.toLowerCase())));
          } catch (error) {
            if (stopped) {
              open.splice(open.indexOf(spec), 1); // counted with the specs that did not run
              break;
            }
            failed(spec, null, error);
            if (studio) await dispose(studio, false);
            else if (++launchFailures >= 2) stopped = `Studio did not get to a play twice in a row: ${(error as Error).message}`;
            studio = undefined;
          }
          for (const name of names ?? []) {
            if (stopped) {
              rows.push({ spec: spec.rel, test: name, status: "notRun", reason: "the run stopped before it" });
              continue;
            }
            if (!studio) {
              // the test before this one took its Studio down: the rest go on in a new one
              try {
                studio = await launch(spec);
              } catch (error) {
                failed(spec, name, error);
                if (++launchFailures >= 2) stopped = `Studio did not get to a play twice in a row: ${(error as Error).message}`;
                continue;
              }
            }
            studio = await runTest(studio, spec, parts, name);
          }
        }
      } finally {
        if (studio) await dispose(studio, true);
        await slot.release();
      }
    };
    const ended = await Promise.allSettled(Array.from({ length: workers }, (_, i) => worker(i)));
    const broke = ended.find((e): e is PromiseRejectedResult => e.status === "rejected");
    if (broke) stopped ??= (broke.reason as Error).message;
    if (info.workers && info.workers < workers && whyWaiting) info.notes.push(`${info.workers} of ${workers} Studios started: ${whyWaiting}.`);
    else if (info.waitedMs > 1000) info.notes.push(`Waited ${(info.waitedMs / 1000).toFixed(1)} s for a free slot: ${whyWaiting}.`);
    let now: string | undefined;
    try {
      now = hashOf(base);
    } catch {
      // moved or held by another program: the results stand
    }
    if (now !== sourceHash) info.notes.push("The base place file changed during the run (someone saved, moved or is holding it): the copies are of the file as it was at the start.");
    const left = specs.length - open.length;
    return report(stopped ? { error: `${stopped}${left ? ` (${left} spec${left === 1 ? "" : "s"} did not run)` : ""}` } : {});
  } catch (error) {
    return report({ error: (error as Error).message });
  } finally {
    mcp?.kill();
    let gone = removeDir(dir);
    for (const until = Date.now() + 10_000; !gone && Date.now() < until; gone = removeDir(dir)) await sleep(200);
    if (gone) leftovers.delete(dir);
    guard(false);
  }
}

