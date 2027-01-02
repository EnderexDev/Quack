import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { borrowedSourcemap, projectFileOf } from "../analyze/locator.js";
import { sourcemapFromProject } from "../analyze/project.js";
import { scriptOfFile, treeFromSyncFolder, type SourcemapNode, type TreeNode } from "../analyze/tree.js";
import { cacheDir } from "./lune.js";

/**
 * What a Quack Test run needs from a project folder: its specs (tests/, next to sync/, never
 * synced to the game) and the tree they run against.
 *
 *  - A synced place: the sourcemap the daemon writes (Studio's whole tree, every instance), or in
 *    a git worktree the synced checkout's (its sourcemap is not committed). Built once into an
 *    .rbxl kept by the structure Lune uses. The scripts' text is always read
 *    from this project's own folder, and the scripts of its sync/ the sourcemap lacks go in (a
 *    file made since, a worktree's new file) while those the folder no longer has go out.
 *  - No sourcemap: the sync folder alone (scripts and their folders).
 *  - A Rojo project (a project file, no sync/): the tree its project file describes.
 */
export interface SpecFile {
  /** Absolute */
  file: string;
  /** From the project folder, with / */
  rel: string;
  /** From tests/, no extension ("Economy/CoinsSpec"): the start of each test's full name */
  name: string;
}

export interface TreeSource {
  kind: "sourcemap" | "sync folder" | "project file";
  /** The tree in the sourcemap's shape: the sourcemap itself, or a file Quack wrote */
  source: string;
  /** The built tree kept between runs (sourcemaps only) */
  cache?: string;
  /** Said in the report: which tree the specs ran against */
  label: string;
  /** The sourcemap structure, excluding Studio session identifiers. */
  stamp?: string;
}

/** A script of sync/: its file from the project folder and the instance path it becomes */
export interface PresentScript {
  rel: string;
  parts: string[];
  className: string;
}

export const TESTS_DIR = "tests";
export const SETUP_FILE = "setup.luau";
const SPEC = /Spec\.luau?$/;

const relOf = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

/**
 * Every spec under tests/, in a stable order; helpers and setup.luau are not specs. No tests/ is
 * no specs; a folder there that cannot be read throws (a run must never pass by not seeing them)
 */
export function findSpecs(root: string): SpecFile[] {
  const dir = path.join(root, TESTS_DIR);
  const out: SpecFile[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // no tests/ at all is no specs; a folder of it gone mid-read would hide its specs
      if (d === dir && (code === "ENOENT" || code === "ENOTDIR")) return;
      throw new Error(`${d} cannot be read (${code ?? (error as Error).message})`);
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) walk(p);
      } else if (SPEC.test(e.name)) {
        out.push({ file: p, rel: relOf(root, p), name: relOf(dir, p).replace(/\.luau?$/, "") });
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function setupFile(root: string): { file: string; rel: string } | undefined {
  const file = path.join(root, TESTS_DIR, SETUP_FILE);
  return fs.existsSync(file) ? { file, rel: relOf(root, file) } : undefined;
}

/**
 * Every script of sync/, as the instance it is in the place. A script left out would be taken out
 * of the tree, so a folder that cannot be read fails the run; one removed while it is walked (the
 * sync moving it) is simply gone
 */
export function presentScripts(root: string): PresentScript[] {
  const out: PresentScript[] = [];
  const walk = (d: string, parts: string[]) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (parts.length && (code === "ENOENT" || code === "ENOTDIR")) return;
      throw new Error(`${d} cannot be read (${code ?? (error as Error).message})`);
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) walk(path.join(d, e.name), [...parts, e.name]);
        continue;
      }
      const script = scriptOfFile(e.name);
      if (script) out.push({ rel: relOf(root, path.join(d, e.name)), parts: [...parts, script.name], className: script.className });
    }
  };
  walk(path.join(root, "sync"), []);
  return out;
}

/**
 * Trees Lune could not build. Use the sync folder until the structure changes.
 */
const unreadable = new Set<string>();

export function markUnreadable(tree: TreeSource): void {
  if (tree.stamp) unreadable.add(tree.stamp);
}

/** The sourcemap's size and time, or null when it is gone (removed between two reads) */
function stampOf(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? `${path.resolve(file)}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}` : null;
  } catch {
    return null;
  }
}

// One read per rewrite across all borrowing worktrees. A large place can exceed 100 MB,
// so parsing stays off the hub thread. Preserve sibling order (duplicate names use it).
type Snapshot = { stamp: string; source: string };
const versions = new Map<string, { version: string; result: Promise<Snapshot | null> }>();
function structure(file: string, version: string): Promise<Snapshot | null> {
  const dir = path.join(cacheDir(), "trees");
  const previous = versions.get(file);
  if (previous?.version === version) {
    return previous.result.then((snap) => {
      if (snap && fs.existsSync(snap.source)) return snap;
      if (versions.get(file) === previous) versions.delete(file);
      return structure(file, version);
    });
  }
  const result = new Promise<Snapshot | null>((resolve) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
      const map = JSON.parse(fs.readFileSync(workerData.file, "utf8"));
      const tree = JSON.stringify(map, ["name", "className", "filePaths", "children"]);
      const stamp = crypto.createHash("sha256").update(tree).digest("hex");
      // Lune may start after the next rewrite. Never build yesterday's cache from today's file.
      const source = path.join(workerData.dir, stamp + ".json");
      try {
        if (!fs.existsSync(source)) {
          fs.mkdirSync(workerData.dir, { recursive: true });
          const temp = source + "." + crypto.randomUUID() + ".tmp";
          fs.writeFileSync(temp, tree);
          fs.renameSync(temp, source);
        }
        parentPort.postMessage({ stamp, source });
      } catch {
        parentPort.postMessage({ stamp, source: workerData.file });
      }
    `, { eval: true, execArgv: [], workerData: { file, dir } });
    worker.once("message", (snapshot: Snapshot) => resolve(stampOf(file) === version ? snapshot : null));
    worker.once("error", () => resolve(null));
    worker.once("exit", () => resolve(null));
  });
  const entry = { version, result };
  versions.set(file, entry);
  // Don't poison the cache on a transient failure or race: retry on the next run
  result.then((snap) => {
    if (!snap && versions.get(file) === entry) versions.delete(file);
  });
  if (versions.size > 64) versions.delete(versions.keys().next().value!);
  return result;
}

/**
 * A tree Quack wrote, as a file named by its content in the cache; when the cache cannot be
 * written (a full disk, no permission), in the system's temporary folder
 */
function written(map: SourcemapNode, label: TreeSource["kind"]): TreeSource {
  const text = JSON.stringify(map);
  const name = `${createHash("sha256").update(text).digest("hex").slice(0, 16)}.json`;
  const describe = label === "project file" ? "tree from the project file" : "tree from the sync folder (no sourcemap: only scripts and their folders)";
  let failure: unknown;
  for (const dir of [path.join(cacheDir(), "trees"), path.join(os.tmpdir(), "quack-test-trees")]) {
    const source = path.join(dir, name);
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(source)) {
        const temp = `${source}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        fs.writeFileSync(temp, text);
        fs.renameSync(temp, source);
      }
      return { kind: label, source, label: describe };
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(`the tree could not be written for Lune (${(failure as Error).message})`);
}

/** The sync folder's tree in place of a sourcemap Lune could not read */
export function syncFolderTree(root: string, sourcemap?: string): TreeSource {
  const tree = written(toSourcemap(treeFromSyncFolder(path.join(root, "sync")).root, root), "sync folder");
  return sourcemap ? { ...tree, label: `tree from the sync folder (${sourcemap} could not be read)` } : tree;
}

function toSourcemap(node: TreeNode, root: string): SourcemapNode {
  const out: SourcemapNode = { name: node.name, className: node.className };
  if (node.file) out.filePaths = [relOf(root, node.file)];
  if (node.children.length) out.children = node.children.map((c) => toSourcemap(c, root));
  return out;
}

/**
 * The tree for a project folder. `placeFolders` lists the registered places (from the hub): a
 * worktree borrows the sourcemap of the one in its repository. Null with the reason when there
 * is none to run against.
 */
export async function treeSource(
  root: string,
  placeFolders?: () => Promise<string[]>,
  options?: { includePresent?: boolean },
): Promise<{ tree: TreeSource; present?: PresentScript[] } | { error: string }> {
  const includePresent = options?.includePresent !== false;
  const sync = path.join(root, "sync");
  if (fs.existsSync(sync)) {
    let sourcemap: string | undefined = path.join(root, "sourcemap.json");
    let borrowed = false;
    if (!fs.existsSync(sourcemap)) {
      sourcemap = placeFolders ? await borrowedSourcemap(root, placeFolders).catch(() => undefined) : undefined;
      borrowed = !!sourcemap;
    }
    const version = sourcemap ? stampOf(sourcemap) : null;
    const snapshot = sourcemap && version ? await structure(sourcemap, version) : null;
    if (sourcemap && snapshot && !unreadable.has(snapshot.stamp)) {
      const { stamp, source } = snapshot;
      const key = createHash("sha256").update(stamp).update("tree-v1").digest("hex").slice(0, 16);
      const cache = source === sourcemap ? undefined : path.join(cacheDir(), "trees", `${key}.rbxl`);
      return {
        tree: { kind: "sourcemap", source, ...(cache ? { cache } : {}), stamp, label: borrowed ? `tree from ${sourcemap}` : "tree from the sourcemap" },
        ...(includePresent ? { present: presentScripts(root) } : {}),
      };
    }
    // no sourcemap, or one cut or emptied: the sync folder, as the analyzer does
    return { tree: syncFolderTree(root, sourcemap) };
  }
  const projectFile = projectFileOf(root);
  if (projectFile) {
    const map = await sourcemapFromProject(projectFile);
    if (map) return { tree: written(map, "project file") };
  }
  return { error: `No sync folder or readable project file in ${root}` };
}

/** Trees and tree files not used for a while (a sourcemap rewritten leaves the old .rbxl behind) */
export function pruneTrees(maxAgeDays = 14): void {
  const dir = path.join(cacheDir(), "trees");
  const cutoff = Date.now() - maxAgeDays * 86400_000;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return; // no cache yet
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.rmSync(file, { force: true });
        if (/^[a-f0-9]{64}\.json$/.test(name)) versions.clear();
      }
    } catch {
      // removed by another process meanwhile, or in use: the others are still looked at
    }
  }
}
