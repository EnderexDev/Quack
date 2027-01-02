import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { classifyScriptFileName } from "../util/scriptFile.js";

/**
 * Quack: a playtest of a git worktree's scripts (`quackdev play`). The place in edit mode stays on
 * the registered folder; for the moment Studio copies it into the play session, the plugin swaps
 * in the branch's scripts and then restores them. This works out what to swap: only what the
 * branch changed since it forked from the place's folder, so Studio keeps everyone else's text
 * (and the maps' scripts, ignored by git, are never touched).
 */

export interface PlayPatch {
  guid: string;
  source: string;
  /** Instance path, for the check inside the play session */
  path: string[];
  hash: string;
}

export interface PlayCreate {
  className: string;
  name: string;
  parentPath: string[];
  source: string;
  hash: string;
}

/** A script the branch deleted: turned off for the play (a ModuleScript nobody requires stays) */
export interface PlayDisable {
  guid: string;
  path: string[];
}

export interface PlayOverlay {
  patches: PlayPatch[];
  creates: PlayCreate[];
  disables: PlayDisable[];
  /** Branch changes the play cannot carry, said in the report */
  skipped: string[];
  /** Scripts the branch changed that Studio holds changed by someone else, said in the report */
  conflicts: string[];
  /** Every script file the branch changed since it forked (relative to the sync folder): what a
   *  play of several worktrees compares to keep them apart */
  files: string[];
}

/** What the overlay needs from the daemon's view of the place */
export interface PlaceView {
  /** The registered folder's sync directory (absolute) */
  syncDir: string;
  /** guid of the script mapped to this file, if any */
  guidByFile: (filePath: string) => string | undefined;
  /** The script's text in Studio and its instance path */
  node: (guid: string) => { source?: string; path: string[]; className: string } | undefined;
}

const SCRIPT_FILE = /\.(luau|lua)$/i;

/** FNV-1a 32 over the UTF-8 bytes, as hex; the plugin computes the same in Luau */
export function textHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text, "utf8")) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function git(cwd: string, args: string[]): string {
  // stderr piped: a `git show` of a file the commit lacks is an answer here, not a line for the log
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** The path as it is on disk: git prints long names, a registered folder may hold an 8.3 one (RUNNER~1) */
function onDisk(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" ? onDisk(a).toLowerCase() === onDisk(b).toLowerCase() : onDisk(a) === onDisk(b);

/** The worktree's root, or why it cannot be played */
export function worktreeOf(folder: string, registered: string): string {
  // One git for both answers: each start costs ~0.1 s on Windows, with the daemon waiting
  const repoOf = (dir: string) => git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]).split(/\r?\n/);
  let top: string;
  let common: string;
  let registeredTop: string;
  let registeredCommon: string;
  try {
    [top, common] = repoOf(folder);
  } catch {
    throw new Error(`${folder} is not inside a git repository`);
  }
  try {
    [registeredTop, registeredCommon] = repoOf(registered);
  } catch {
    throw new Error(`the place's folder ${registered} is not a git repository, so it has no worktrees`);
  }
  if (!samePath(common, registeredCommon)) {
    throw new Error(`${folder} belongs to another repository than the place's folder ${registered}`);
  }
  if (samePath(top, registeredTop)) throw new Error(`${folder} is the place's own folder: its scripts are already in Studio`);
  return path.resolve(top);
}

/**
 * Said when the play's check finds a script with the place's text. Measured 25/10/26 in Anime
 * Astral (Team Create): a script whose tab is open in the Studio running the swap, and was edited
 * through the editor there (by hand, or by the sync writing to the open tab), goes into the play
 * with the tab's text, not the .Source the swap set. The same tab open and not edited, or a
 * collaborator's tab even with edits, did not get in the way; closing the tab let the play through
 */
export const PLAY_TAB_HINT =
  "a script whose tab is open in the Studio running the play, and was edited there, goes into the play with the tab's text: close that tab and play again";

/**
 * The texts git holds for these files at a commit, without the ones the commit does not have. Throws
 * when git fails: "no text" must not read as "nothing to compare". One
 * git for all of them: a `git show` each held the daemon 19 s for a branch of 200 scripts (31/12/26).
 */
function blobsAt(root: string, commit: string, rels: string[]): Map<string, string> {
  const texts = new Map<string, string>();
  // The request is a line per file: a name with a line break in it (never on Windows) is asked alone
  const asked = rels.filter((rel) => !/[\r\n]/.test(rel));
  for (const rel of rels) {
    if (!/[\r\n]/.test(rel)) continue;
    try {
      texts.set(rel, git(root, ["show", `${commit}:${rel.split(path.sep).join("/")}`]));
    } catch {
      // the commit has no such file
    }
  }
  if (asked.length === 0) return texts;
  const out = execFileSync("git", ["-C", root, "cat-file", "--batch"], {
    input: asked.map((rel) => `${commit}:${rel.split(path.sep).join("/")}\n`).join(""),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  // In the order asked: "<id> blob <size>", the bytes and a line break; or "<name> missing"
  let at = 0;
  for (const rel of asked) {
    const end = out.indexOf(10, at);
    if (end < 0) break;
    const found = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(out.toString("utf8", at, end));
    at = end + 1;
    if (!found) continue;
    const size = Number(found[2]);
    if (found[1] === "blob") texts.set(rel, out.toString("utf8", at, at + size));
    at += size + 1;
  }
  return texts;
}

const lfOf = (text: string) => text.replace(/\r\n/g, "\n");

/**
 * What the branch brings: the merge-base of the worktree's HEAD with the registered checkout's
 * HEAD, and every file under the sync folder the worktree changed since then (committed or not).
 * 24/10/26 on Anime Astral: comparing every tracked script with Studio swapped in any script
 * someone else had edited in Studio without a commit (the balancer's AccessoryConfig), so every
 * worktree's play tried to revert it, and every play failed its check on it (that script also
 * had a tab edited in the swapping Studio, which the copy takes over .Source: PLAY_TAB_HINT)
 */
function branchChanges(
  registeredRoot: string,
  worktreeRoot: string,
  syncRel: string,
): { base: string; registeredHead: string; changes: string[] } {
  let base: string;
  let registeredHead: string;
  try {
    registeredHead = git(registeredRoot, ["rev-parse", "HEAD"]).trim();
    base = git(worktreeRoot, ["merge-base", "HEAD", registeredHead]).trim();
  } catch {
    throw new Error("the worktree's branch shares no commit with the place's folder, so there is no telling what it brings");
  }
  // --no-renames: a moved script is the old one deleted and a new one created
  const changes = git(worktreeRoot, ["diff", "--name-only", "-z", "--no-renames", base, "--", syncRel ? syncRel.split(path.sep).join("/") : "."])
    .split("\0")
    .filter(Boolean)
    .map((file) => path.normalize(file));
  return { base, registeredHead, changes };
}

export function computePlayOverlay(registeredRoot: string, worktreeRoot: string, place: PlaceView): PlayOverlay {
  const syncRel = path.relative(registeredRoot, place.syncDir);
  // "..scripts" is a folder inside; only ".." itself or "../..." leaves
  if (syncRel === ".." || syncRel.startsWith(`..${path.sep}`) || path.isAbsolute(syncRel)) {
    throw new Error("the sync folder is outside the place's folder");
  }
  // When the registered place lives in a subfolder of a monorepo, git paths are relative to the repo top
  const registeredTop = git(registeredRoot, ["rev-parse", "--show-toplevel"]).trim();
  const repoSyncRel = path.relative(onDisk(registeredTop), onDisk(place.syncDir));
  const overlay: PlayOverlay = { patches: [], creates: [], disables: [], skipped: [], conflicts: [], files: [] };
  const { base, registeredHead, changes } = branchChanges(registeredRoot, worktreeRoot, repoSyncRel);
  /** The scripts the branch replaces or turns off, with Studio's text: compared with git's below */
  const replaced: { rel: string; repoRel: string; studio: string }[] = [];

  for (const repoRel of changes) {
    if (!SCRIPT_FILE.test(repoRel)) continue;
    const rel = path.relative(repoSyncRel, repoRel);
    overlay.files.push(rel);
    const file = path.join(worktreeRoot, repoRel);
    const guid = place.guidByFile(path.join(place.syncDir, rel));
    const node = guid ? place.node(guid) : undefined;

    const conflict = (studio: string | undefined) => {
      if (studio !== undefined) replaced.push({ rel, repoRel, studio });
    };

    // Read whatever git says: it calls a file turned into a folder a deletion too
    let raw: string | undefined;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      // Not there (deleted, committed or not) is a deletion. Any other failure is not one: the
      // script stays as the place has it, and the report says so
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        overlay.skipped.push(`${rel}: could not be read, left as the place has it (${(error as Error).message})`);
        continue;
      }
    }

    if (raw === undefined) {
      if (!guid || !node) continue;
      conflict(node.source);
      if (node.className === "ModuleScript") {
        overlay.skipped.push(`${rel}: deleted in the branch, a ModuleScript stays in the play (nothing in the branch requires it)`);
        continue;
      }
      overlay.disables.push({ guid, path: node.path });
      continue;
    }

    // git on Windows checks a worktree out with CRLF (core.autocrlf, no .gitattributes in the
    // games), while Studio and the synced folder hold LF: without this every script of a fresh
    // worktree differs (measured 22/10/26 on PA). A script whose Studio text has CR keeps it
    const lf = lfOf(raw);
    if (guid) {
      if (!node) continue;
      const source = node.source?.includes("\r\n") ? raw : lf;
      if (node.source === source) continue;
      conflict(node.source);
      overlay.patches.push({ guid, source, path: node.path, hash: textHash(source) });
      continue;
    }
    const segments = rel.split(/[/\\]/).filter(Boolean);
    const classified = classifyScriptFileName(segments[segments.length - 1], { stripDisambiguationSuffix: true });
    overlay.creates.push({
      className: classified.className,
      name: classified.scriptName,
      parentPath: segments.slice(0, -1),
      source: lf,
      hash: textHash(lf),
    });
  }

  // Studio holds someone else's text when it differs from the text the branch started from:
  // a later commit of the place's folder, or an edit made in Studio and not committed. The
  // branch's text replaces it in the play, and the report names the file
  let changed: typeof replaced = [];
  let headTexts = new Map<string, string>();
  try {
    const baseTexts = blobsAt(worktreeRoot, base, replaced.map((r) => r.repoRel));
    changed = replaced.filter((r) => {
      const text = baseTexts.get(r.repoRel);
      return text !== undefined && lfOf(text) !== lfOf(r.studio);
    });
  } catch (error) {
    overlay.conflicts.push(`git could not say what ${replaced.length} script(s) held when the branch forked, so an edit made to them in Studio would not be named here (${(error as Error).message.split("\n")[0]})`);
  }
  try {
    if (registeredHead !== base) headTexts = blobsAt(registeredRoot, registeredHead, changed.map((r) => r.repoRel));
  } catch {
    // The conflicts stand; a change the place's folder committed is then said as an edit in Studio
  }
  for (const { rel, repoRel, studio } of changed) {
    const headText = headTexts.get(repoRel);
    overlay.conflicts.push(
      headText !== undefined && lfOf(headText) === lfOf(studio)
        ? `${rel}: the place's folder committed a change to it after the branch forked; the play runs the branch's text without that change (rebase the branch to get both)`
        : `${rel}: changed in Studio and not committed (someone's edit there); the play runs the branch's text without that edit`,
    );
  }
  return overlay;
}

/**
 * A play of several worktrees at once (08/11/26: on Anime Astral 346 of 355 branch plays carried
 * one test job, each play ~13 s to start and the job ~3 s, so the queue lived on starts). The
 * branches go into one swap when none of them changes a script another one changes: each check
 * then answers for one worktree, and a failing worktree is not blamed on its neighbour's file.
 */
export interface PlayPart {
  worktree: string;
  overlay: PlayOverlay;
}

export interface MergedPlay {
  patches: PlayPatch[];
  creates: PlayCreate[];
  disables: PlayDisable[];
  /** In the plugin's order: every patch, then every create, then every disable (PlayOverlay.luau numbers its marks that way) */
  checks: { path: string[]; hash?: string; disabled?: boolean }[];
  /** For each check, the index of the part it answers for */
  owners: number[];
}

/** Two worktrees that change the same script cannot share a play: which one ran would be a guess */
export class PlayOverlapError extends Error {}

const fileKey = (rel: string) => {
  const unified = rel.split(/[/\\]/).filter(Boolean).join("/");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
};

export function mergeOverlays(parts: PlayPart[]): MergedPlay {
  // The same script reached two ways: by its file, and by the instance path it lands on
  // (Foo.luau in one branch and a new Foo.server.luau in another are one instance in the place)
  const byFile = new Map<string, number>();
  const byInstance = new Map<string, number>();
  const claim = (map: Map<string, number>, key: string, index: number, what: string) => {
    const other = map.get(key);
    if (other !== undefined && other !== index) {
      throw new PlayOverlapError(`${parts[other].worktree} and ${parts[index].worktree} both change ${what}: they cannot share a play`);
    }
    map.set(key, index);
  };
  parts.forEach((part, index) => {
    for (const rel of part.overlay.files) claim(byFile, fileKey(rel), index, rel);
    for (const p of part.overlay.patches) claim(byInstance, p.path.join("."), index, p.path.join("."));
    for (const c of part.overlay.creates) claim(byInstance, [...c.parentPath, c.name].join("."), index, [...c.parentPath, c.name].join("."));
    for (const d of part.overlay.disables) claim(byInstance, d.path.join("."), index, d.path.join("."));
  });

  const merged: MergedPlay = { patches: [], creates: [], disables: [], checks: [], owners: [] };
  parts.forEach((part, index) => {
    for (const p of part.overlay.patches) {
      merged.patches.push(p);
      merged.checks.push({ path: p.path, hash: p.hash });
      merged.owners.push(index);
    }
  });
  parts.forEach((part, index) => {
    for (const c of part.overlay.creates) {
      merged.creates.push(c);
      merged.checks.push({ path: [...c.parentPath, c.name], hash: c.hash });
      merged.owners.push(index);
    }
  });
  parts.forEach((part, index) => {
    for (const d of part.overlay.disables) {
      merged.disables.push(d);
      merged.checks.push({ path: d.path, disabled: true });
      merged.owners.push(index);
    }
  });
  return merged;
}

export interface PartVerify {
  ok: boolean;
  passed: number;
  failed: string[];
  unverified: string[];
}

/**
 * The play session's one answer, split by worktree. Its lines name the check's path
 * (`<path> has the place's text...`, `<path> still runs`; unverified ones are the bare path).
 * A line no check of a part names goes to every part: nobody is cleared by a line nobody owns.
 */
export function splitVerify(merged: MergedPlay, partCount: number, verify: { failed: string[]; unverified?: string[] }): PartVerify[] {
  const out: PartVerify[] = Array.from({ length: partCount }, () => ({ ok: true, passed: 0, failed: [], unverified: [] }));
  const ownerOf = (line: string, bare: boolean): number[] => {
    const owners = new Set<number>();
    if (bare) {
      merged.checks.forEach((check, i) => {
        if (line === check.path.join(".")) owners.add(merged.owners[i]);
      });
      return owners.size ? [...owners] : out.map((_, i) => i);
    }
    // Match exact PlayOverlay.luau verify messages first so "Foo Bar ..." is never attributed to "Foo"
    merged.checks.forEach((check, i) => {
      const where = check.path.join(".");
      if (line === `${where} still runs` || line.startsWith(`${where} has the place's text`)) {
        owners.add(merged.owners[i]);
      }
    });
    if (owners.size) return [...owners];
    // Fallback for any other future message shape: prefer the longest matching path prefix
    let bestLen = -1;
    merged.checks.forEach((check, i) => {
      const where = check.path.join(".");
      if (line.startsWith(`${where} `)) {
        if (where.length > bestLen) {
          bestLen = where.length;
          owners.clear();
          owners.add(merged.owners[i]);
        } else if (where.length === bestLen) {
          owners.add(merged.owners[i]);
        }
      }
    });
    return owners.size ? [...owners] : out.map((_, i) => i);
  };
  for (const line of verify.failed) for (const i of ownerOf(line, false)) out[i].failed.push(line);
  for (const line of verify.unverified ?? []) for (const i of ownerOf(line, true)) out[i].unverified.push(line);
  merged.owners.forEach((owner) => out[owner].passed++);
  for (const part of out) {
    part.passed = Math.max(0, part.passed - part.failed.length - part.unverified.length);
    part.ok = part.failed.length === 0;
  }
  return out;
}

/**
 * The swap Studio refused, split by worktree: `<full name>: <error>` for a patch,
 * `script <guid> is not in the place any more`, `new <Class> <parent path>.<name>: <error>`
 * (PlayOverlay.luau). What names no part goes to every part.
 */
export function splitSwapFailures(parts: PlayPart[], failed: string[]): string[][] {
  const out: string[][] = parts.map(() => []);
  for (const line of failed) {
    const owners = new Set<number>();
    parts.forEach((part, index) => {
      for (const p of part.overlay.patches) {
        if (line.startsWith(`${p.path.join(".")}: `) || line === `script ${p.guid} is not in the place any more`) owners.add(index);
      }
      for (const c of part.overlay.creates) {
        if (line.startsWith(`new ${c.className} ${c.parentPath.join(".")}.${c.name}: `)) owners.add(index);
      }
    });
    for (const i of owners.size ? owners : parts.map((_, i) => i)) out[i].push(line);
  }
  return out;
}
