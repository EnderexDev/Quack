import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { TreeNode } from "./treeManager.js";
import type { FileEventType } from "./watcher.js";
import { config } from "../config.js";
import { diskText } from "../util/scriptFile.js";
import { log } from "../util/log.js";

/** Case-insensitive resolved path key on Windows NTFS, exact resolved path elsewhere */
const pathKey = (filePath: string): string =>
  process.platform === "win32" ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);

/**
 * Quack: write through a temp file and a rename, so a reader (an agent, an editor, the
 * watcher) sees the old text or the new one, never the empty file writeFileSync leaves
 * between its truncate and its write (caught by an outside reader on 19/10/26).
 * Falls back to a direct write if the rename is refused (a file held open on Windows).
 */
export function writeFileAtomic(filePath: string, text: string | Buffer): void {
  // Unpredictable name, created exclusively ("wx" fails on an existing path, a planted
  // symlink included, instead of following it)
  const temp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.quack-tmp-${randomBytes(6).toString("hex")}`,
  );
  // The rename replaces the file: the temp file is born with the destination's
  // permissions (POSIX; Windows ignores the mode, so skip the extra statSync there)
  let mode: number | undefined;
  if (process.platform !== "win32") {
    try {
      mode = fs.statSync(filePath).mode & 0o7777;
    } catch {
      mode = undefined; // a new file: default permissions, as writeFileSync would give it
    }
  }
  try {
    fs.writeFileSync(temp, text, { encoding: "utf-8", flag: "wx", mode: mode ?? 0o666 });
    // The umask may have narrowed the mode at creation; set it exactly, or do not replace
    if (mode !== undefined && process.platform !== "win32") fs.chmodSync(temp, mode);
    fs.renameSync(temp, filePath);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // nothing to clean
    }
    log.debug(`Atomic write fell back to a direct write for ${filePath}:`, error);
    fs.writeFileSync(filePath, text, "utf-8");
  }
}

/**
 * Mapping of GUID to file path
 */
export interface FileMapping {
  guid: string;
  filePath: string;
  className: string;
}

/**
 * Handles writing the virtual tree to the filesystem
 */
export class FileWriter {
  private baseDir: string;
  private fileMappings: Map<string, FileMapping> = new Map();
  private pathToGuid: Map<string, string> = new Map(); // Reverse index for O(1) path lookups
  private eventSuppressor:
    | ((filePath: string, event: FileEventType) => void)
    | null = null;

  constructor(baseDir: string = config.syncDir) {
    this.baseDir = path.resolve(baseDir);
    this.ensureDirectory(this.baseDir);
  }

  /**
   * Register a callback used to suppress watcher echo events for filesystem
   * mutations the daemon performs itself (create/delete of files and folders).
   * Without this, a daemon-originated write/delete is re-observed by the watcher
   * and mistaken for a user action.
   */
  public setEventSuppressor(
    fn: (filePath: string, event: FileEventType) => void,
  ): void {
    this.eventSuppressor = fn;
  }

  private suppressEvent(filePath: string, event: FileEventType): void {
    this.eventSuppressor?.(filePath, event);
  }

  // Quack: whether a folder on disk stands for an instance Studio still has
  private liveDir: ((dirPath: string) => boolean) | null = null;

  /**
   * A folder of a live instance is left on disk when its last script moves out. Removing it
   * raised an unlinkDir the watcher, behind a stalled event loop, delivered after its 1 s
   * suppression, and the daemon took it for a deletion: Workspace.Worlds.0 of the Anime
   * Astral copy (82 instances, no script) was destroyed twice on 06/11/26
   */
  public setLiveDirCheck(fn: (dirPath: string) => boolean): void {
    this.liveDir = fn;
  }

  // Quack: told of every script file this writer really writes or removes (not one it left as it
  // was), with the text written (null for a removal) and what the file held just before
  private writeRecorder: ((filePath: string, written: string | null, before: string | undefined) => void) | null = null;

  /** The daemon notes each write as Studio's, for `changes` */
  public setWriteRecorder(fn: (filePath: string, written: string | null, before: string | undefined) => void): void {
    this.writeRecorder = fn;
  }

  private noteWrite(filePath: string, written: string | null, before: string | undefined): void {
    try {
      this.writeRecorder?.(filePath, written, before);
    } catch (error) {
      log.warn(`Could not note the write of ${this.getRelativePath(filePath)}:`, error);
    }
  }

  /** A file's text before this writer removes it, read only when someone notes writes */
  private textBeforeRemoval(filePath: string): string | undefined {
    if (!this.writeRecorder) return undefined;
    try {
      return fs.readFileSync(filePath, "utf-8");
    } catch {
      return undefined;
    }
  }

  // Quack: files and folders this writer removed, by path, with when. The watcher's suppression
  // lasts 1 s, but the OS can drop the event and a rescan delivers it later: in the Anime Astral
  // copy (06/11/26) a renamed script's old file came back 1.8 s after its removal, was read as
  // deleted by someone, and the path delete it sent destroyed a same-named sibling in Studio
  private removed: Map<string, number> = new Map();
  private static readonly REMOVED_MEMORY_MS = 60_000;

  private noteRemoved(filePath: string): void {
    const now = Date.now();
    if (this.removed.size > 10_000) {
      for (const [p, at] of this.removed) if (now - at > FileWriter.REMOVED_MEMORY_MS) this.removed.delete(p);
    }
    this.removed.set(pathKey(filePath), now);
  }

  /** This writer removed the path itself, lately: its unlink is an echo, never a user's delete */
  public removedByDaemon(filePath: string): boolean {
    const at = this.removed.get(pathKey(filePath));
    return at !== undefined && Date.now() - at <= FileWriter.REMOVED_MEMORY_MS;
  }

  /** The path exists again (created on disk): a later removal of it is someone's */
  public forgetRemoved(filePath: string): void {
    this.removed.delete(pathKey(filePath));
  }

  /**
   * Write all script nodes to the filesystem
   */
  public writeTree(nodes: Map<string, TreeNode>, options: { preferDisk?: boolean; mapOnly?: boolean } = {}): { guid: string; source: string }[] {
    log.info("Writing tree to filesystem...");

    // Clear existing mappings
    this.fileMappings.clear();
    this.pathToGuid.clear();

    // Collect all script nodes for batch writing
    const scriptNodes: TreeNode[] = [];
    for (const node of nodes.values()) {
      if (this.isScriptNode(node)) {
        scriptNodes.push(node);
      }
    }

    const diskNewer = this.writeBatch(scriptNodes, options);

    log.success(`Wrote ${this.fileMappings.size} scripts to filesystem`);
    return diskNewer;
  }

  /**
   * Write multiple scripts in a batch for improved I/O efficiency. With `preferDisk` (a daemon
   * starting from its predecessor's tree) a file that differs was edited on disk since that tree
   * was taken: it is kept, the node takes its text, and it is returned for Studio to receive.
   */
  public writeBatch(nodes: TreeNode[], options: { preferDisk?: boolean; mapOnly?: boolean } = {}): { guid: string; source: string }[] {
    const diskNewer: { guid: string; source: string }[] = [];
    if (options.mapOnly) {
      // A successor on standby: where each script lives, without touching the disk another
      // daemon is still writing
      const batchPathToGuid = new Map<string, string>();
      for (const node of nodes) {
        if (!this.isScriptNode(node) || node.source === undefined) continue;
        const filePath = this.getFilePathWithCollisionMap(node, batchPathToGuid);
        const key = pathKey(filePath);
        batchPathToGuid.set(key, node.guid);
        this.fileMappings.set(node.guid, { guid: node.guid, filePath, className: node.className });
        this.pathToGuid.set(key, node.guid);
      }
      return diskNewer;
    }
    // Pre-compute all file paths and collect writes
    const writes: { node: TreeNode; filePath: string; dirPath: string }[] = [];
    const dirsToCreate = new Set<string>();
    const batchPathToGuid = new Map<string, string>();

    for (const node of nodes) {
      if (!this.isScriptNode(node) || node.source === undefined) continue;
      const filePath = this.getFilePathWithCollisionMap(node, batchPathToGuid);
      const dirPath = path.dirname(filePath);
      writes.push({ node, filePath, dirPath });
      dirsToCreate.add(dirPath);
      batchPathToGuid.set(pathKey(filePath), node.guid);
    }

    // Batch create all directories first (sorted by depth to ensure parents exist)
    const sortedDirs = Array.from(dirsToCreate).sort(
      (a, b) => a.length - b.length,
    );
    for (const dir of sortedDirs) {
      this.ensureDirectory(dir);
    }

    for (const { node, filePath } of writes) {
      try {
        // Quack: skip files already identical, as writeScript does. A reconnect to a big game
        // rewrote all 1380 scripts (1.6 s) and woke every editor and luau-lsp watching them.
        let onDisk: string | undefined;
        let raw: string | undefined;
        try {
          raw = fs.readFileSync(filePath, "utf-8");
          onDisk = diskText(raw);
        } catch (error) {
          onDisk = undefined;
          // Missing is fine to write; unreadable is not, when the disk may hold a newer edit
          if (options.preferDisk && (error as NodeJS.ErrnoException).code !== "ENOENT") {
            log.warn(`Left ${this.getRelativePath(filePath)} alone: could not read it (${(error as NodeJS.ErrnoException).code})`);
            this.fileMappings.set(node.guid, { guid: node.guid, filePath, className: node.className });
            this.pathToGuid.set(pathKey(filePath), node.guid);
            continue;
          }
        }
        // Quack: both sides without CR. A script that reached Studio with CRLF (from git, before
        // the watcher kept CRs out) differed from its own file on every connect and was rewritten
        const changed = onDisk !== diskText(node.source!);
        if (onDisk !== undefined && changed && options.preferDisk) {
          node.source = onDisk;
          diskNewer.push({ guid: node.guid, source: onDisk });
          log.info(`Kept ${this.getRelativePath(filePath)}: edited on disk during the handoff`);
        } else if (changed) {
          writeFileAtomic(filePath, node.source!);
          log.script(this.getRelativePath(filePath), "updated");
          this.noteWrite(filePath, node.source!, raw);
        }

        this.fileMappings.set(node.guid, {
          guid: node.guid,
          filePath: filePath,
          className: node.className,
        });
        this.pathToGuid.set(pathKey(filePath), node.guid);
      } catch (error) {
        log.error(`Failed to write script ${filePath}:`, error);
      }
    }
    return diskNewer;
  }

  /**
   * Write or update a single script
   */
  public writeScript(node: TreeNode): string | null {
    if (!this.isScriptNode(node)) {
      return null;
    }

    // Allow empty-string sources on new scripts; only skip if source is truly undefined
    if (node.source === undefined) {
      return null;
    }

    const existingMapping = this.fileMappings.get(node.guid);
    const filePath = this.getFilePath(node);
    const dirPath = path.dirname(filePath);
    const previousPath = existingMapping?.filePath;
    const pathChanged = Boolean(previousPath && previousPath !== filePath);
    // On Windows NTFS, a case-only rename points to the exact same underlying file: unlinking
    // previousPath after writing filePath would delete the script just written
    const sameFileOnDisk = Boolean(pathChanged && previousPath && pathKey(previousPath) === pathKey(filePath));

    // Ensure directory exists
    this.ensureDirectory(dirPath);

    // Write file, skipping identical content so editors and luau-lsp aren't
    // triggered to re-check a file that didn't change
    try {
      if (sameFileOnDisk && previousPath && pathKey(path.dirname(previousPath)) === pathKey(dirPath) && fs.existsSync(previousPath)) {
        try {
          this.suppressEvent(previousPath, "unlink");
          this.suppressEvent(filePath, "add");
          fs.renameSync(previousPath, filePath);
        } catch {
          // locked: leave existing casing on disk, content check below still runs
        }
      }
      // Quack: the same text with CRLF (git wrote it) counts as unchanged; rewriting it as LF
      // left git showing the file modified with no content change, which blocked the next merge
      let before: string | undefined;
      let existed = false;
      try {
        before = fs.readFileSync(filePath, "utf-8");
        existed = true;
      } catch {
        before = undefined;
      }
      const unchanged =
        (!pathChanged || sameFileOnDisk) &&
        before !== undefined &&
        diskText(before) === diskText(node.source ?? "");
      if (!unchanged) {
        writeFileAtomic(filePath, node.source);
        log.script(this.getRelativePath(filePath), existed ? "updated" : "created");
        this.noteWrite(filePath, node.source, before);
      }

      // If the target path changed to a different file on disk, remove the old copy
      if (pathChanged && !sameFileOnDisk && previousPath && fs.existsSync(previousPath)) {
        // Suppress the watcher echo for our own delete so it isn't mistaken
        // for a user-initiated removal (which would delete the instance in Studio).
        this.suppressEvent(previousPath, "unlink");
        this.noteRemoved(previousPath);
        const oldText = this.textBeforeRemoval(previousPath);
        fs.unlinkSync(previousPath);
        this.noteWrite(previousPath, null, oldText);
        this.pathToGuid.delete(pathKey(previousPath));
        this.cleanupParentsIfEmpty(path.dirname(previousPath));
      } else if (pathChanged && !sameFileOnDisk && previousPath) {
        this.pathToGuid.delete(pathKey(previousPath));
      }

      // Update mapping and reverse index
      this.fileMappings.set(node.guid, {
        guid: node.guid,
        filePath: filePath,
        className: node.className,
      });
      this.pathToGuid.set(pathKey(filePath), node.guid);

      return filePath;
    } catch (error) {
      log.error(`Failed to write script ${filePath}:`, error);
      return null;
    }
  }

  /**
   * Delete a script file
   */
  public deleteScript(guid: string): boolean {
    const mapping = this.fileMappings.get(guid);
    if (!mapping) {
      return false;
    }

    try {
      const deleted = this.deleteFilePathInternal(mapping.filePath);
      this.fileMappings.delete(guid);
      this.pathToGuid.delete(pathKey(mapping.filePath));
      return deleted;
    } catch (error) {
      log.error(`Failed to delete script ${mapping.filePath}:`, error);
      return false;
    }
  }

  /**
   * Delete a script file by path even if the mapping is missing
   */
  public deleteFilePath(filePath: string): boolean {
    try {
      return this.deleteFilePathInternal(filePath);
    } catch (error) {
      log.error(`Failed to delete script ${filePath}:`, error);
      return false;
    }
  }

  /**
   * Get the filesystem path for a node
   */
  public getFilePath(node: TreeNode): string {
    return this.getFilePathWithCollisionMap(node);
  }

  /**
   * Get the filesystem path for a node, with optional collision map for batch operations
   */
  private getFilePathWithCollisionMap(
    node: TreeNode,
    batchCollisionMap?: Map<string, string>,
  ): string {
    // Build the path from the node's hierarchy. For scripts, we only use the parent path
    // as directories, then add the script file name. This prevents creating an extra
    // folder named after the script itself.
    const parts: string[] = [];

    const dirSegments = this.isScriptNode(node)
      ? node.path.slice(0, Math.max(0, node.path.length - 1))
      : node.path;

    for (const segment of dirSegments) {
      parts.push(this.sanitizeName(segment));
    }

    // If this is a script, add the script name as a file
    if (this.isScriptNode(node)) {
      const scriptName = this.getScriptFileName(node);
      parts.push(scriptName);
    }

    const desiredPath = path.join(this.baseDir, ...parts);
    const desiredKey = pathKey(desiredPath);

    // Check for collisions in both the persistent mappings and the batch collision map
    const existingGuid = this.pathToGuid.get(desiredKey);
    const batchGuid = batchCollisionMap?.get(desiredKey);
    const collision = existingGuid || batchGuid;

    // If another GUID already owns this path, disambiguate with a suffix that holds across sessions
    if (collision && collision !== node.guid) {
      const dir = path.dirname(desiredPath);
      // Keep an existing disambiguated mapping for this guid in the same directory/class/name
      // so concurrent disk/Studio edits find the right file instead of recomputing by content
      if (!batchCollisionMap) {
        const mapped = this.fileMappings.get(node.guid);
        if (mapped && mapped.className === node.className && pathKey(path.dirname(mapped.filePath)) === pathKey(dir) && !this.ownedByOther(mapped.filePath, node.guid)) {
          const baseFileName = this.getScriptFileName(node);
          const ext = config.scriptExtension;
          let rawName = baseFileName;
          let tail = "";
          if (baseFileName.endsWith(ext)) {
            const stem = baseFileName.slice(0, -ext.length);
            const classSuffix = stem.match(/(\.(?:server|client|module))$/)?.[1] ?? "";
            rawName = stem.slice(0, stem.length - classSuffix.length);
            tail = `${classSuffix}${ext}`;
          }
          const base = path.basename(mapped.filePath);
          const prefix = `${rawName}__`;
          if (base.startsWith(prefix) && base.endsWith(tail) && base.length > prefix.length + tail.length) {
            return mapped.filePath;
          }
        }
      }
      const uniqueName = this.getDisambiguatedScriptFileName(node, dir, batchCollisionMap);
      return path.join(dir, uniqueName);
    }

    return desiredPath;
  }

  /** Whether a path is mapped to another instance, in this batch or from before */
  private ownedByOther(filePath: string, guid: string, batchCollisionMap?: Map<string, string>): boolean {
    const key = pathKey(filePath);
    const owner = batchCollisionMap?.get(key) ?? this.pathToGuid.get(key);
    return owner !== undefined && owner !== guid;
  }

  /**
   * Get the appropriate filename for a script node
   */
  private getScriptFileName(node: TreeNode): string {
    const ext = config.scriptExtension;

    // If the script has the same name as its parent, use init pattern
    // const parentName = node.path[node.path.length - 2]; // 2 to get parent
    // if (node.name === parentName) {
    //   log.info(
    //     `Using init file pattern for script ${node.name} because it matches its parent directory name (${parentName}).`
    //   );
    //   return `init${ext}`;
    // }

    let name = this.sanitizeName(node.name);

    if (node.className === "Script") {
      name = `${name}.server`;
    } else if (node.className === "LocalScript") {
      name = `${name}.client`;
    } else if (node.className === "ModuleScript") {
      if (config.suffixModuleScripts) {
        name = `${name}.module`;
      }
    }

    return `${name}${ext}`;
  }

  /**
   * The file name of a script whose plain name a same-named sibling already took, keeping its
   * .server/.client/.module suffix: Name__<x>.server.luau.
   *
   * Quack: the suffix was the instance's guid, which is Studio's debug id and changes when the
   * place is opened again, so these files were renamed on disk at every session (4 of the 5 in
   * the Anime Astral copy, 20/10/26). Now, in order:
   *  1. a file of this name pattern already in the folder, not mapped to another instance, whose
   *     text is this script's: last session's file keeps its name (old guid-suffixed names too)
   *  2. the lowest free number from 2: Name__2, Name__3
   */
  private getDisambiguatedScriptFileName(
    node: TreeNode,
    dir: string,
    batchCollisionMap?: Map<string, string>,
  ): string {
    const baseFileName = this.getScriptFileName(node);
    const ext = config.scriptExtension;

    let rawName = baseFileName;
    let tail = "";
    if (baseFileName.endsWith(ext)) {
      const stem = baseFileName.slice(0, -ext.length);
      const classSuffix = stem.match(/(\.(?:server|client|module))$/)?.[1] ?? "";
      rawName = stem.slice(0, stem.length - classSuffix.length);
      tail = `${classSuffix}${ext}`;
    }
    const named = (suffix: string) => `${rawName}__${suffix}${tail}`;

    if (node.source !== undefined) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        // the folder does not exist yet
      }
      const prefix = `${rawName}__`;
      const candidates = entries
        .filter((entry) => entry.startsWith(prefix) && entry.endsWith(tail) && entry.length > prefix.length + tail.length)
        .filter((entry) => /^[A-Za-z0-9]+$/.test(entry.slice(prefix.length, entry.length - tail.length)))
        .sort();
      for (const entry of candidates) {
        const candidate = path.join(dir, entry);
        if (this.ownedByOther(candidate, node.guid, batchCollisionMap)) continue;
        try {
          if (diskText(fs.readFileSync(candidate, "utf-8")) === diskText(node.source ?? "")) return entry;
        } catch {
          // unreadable: not a match
        }
      }
    }

    for (let n = 2; ; n++) {
      const name = named(String(n));
      if (!this.ownedByOther(path.join(dir, name), node.guid, batchCollisionMap)) return name;
    }
  }

  /**
   * Sanitize a name for use in filesystem
   */
  private sanitizeName(name: string): string {
    // Replace invalid filesystem characters and path separators; never allow traversal segments
    const cleaned = name.replace(/[<>:"/\\|?*]/g, "_");
    if (cleaned === ".") return "_";
    if (cleaned === "..") return "__";
    return cleaned;
  }

  /**
   * Public accessor for sanitizeName, so callers building directory paths from
   * raw instance-name segments (e.g. matching against the on-disk tree) apply
   * the same transformation this class uses when it writes those directories.
   */
  public sanitizeSegment(name: string): string {
    return this.sanitizeName(name);
  }

  /**
   * Compute the on-disk directory path for a DataModel path (e.g. a script's
   * own path, to find its nested-scripts children-container directory).
   * Sanitizes each segment the same way script/folder paths are written.
   * Does not check existence or create the directory.
   */
  public getDirPathForSegments(segments: string[]): string {
    return path.join(
      this.baseDir,
      ...segments.map((s) => this.sanitizeName(s)),
    );
  }

  /**
   * Check if a node is a script
   */
  private isScriptNode(node: TreeNode): boolean {
    return (
      node.className === "Script" ||
      node.className === "LocalScript" ||
      node.className === "ModuleScript"
    );
  }

  /**
   * Ensure a directory exists
   */
  private ensureDirectory(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      // Suppress addDir echoes for every directory this recursive mkdir creates,
      // so daemon-created folders don't loop back as user-created folders.
      if (this.eventSuppressor) {
        let current = path.resolve(dirPath);
        while (!fs.existsSync(current)) {
          this.suppressEvent(current, "addDir");
          const parent = path.dirname(current);
          if (parent === current) break;
          current = parent;
        }
      }
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  /**
   * Internal helper to remove a file and clean mapping
   */
  private deleteFilePathInternal(filePath: string): boolean {
    const normalized = path.resolve(filePath);
    let deleted = true;

    if (fs.existsSync(normalized)) {
      try {
        this.suppressEvent(normalized, "unlink");
        this.noteRemoved(normalized);
        const oldText = this.textBeforeRemoval(normalized);
        fs.unlinkSync(normalized);
        log.script(this.getRelativePath(normalized), "deleted");
        this.noteWrite(normalized, null, oldText);
      } catch (error) {
        log.warn(`Failed to delete file ${filePath}:`, error);
        deleted = false;
      }
    }

    const key = pathKey(normalized);
    const guid = this.pathToGuid.get(key);
    if (guid) {
      this.fileMappings.delete(guid);
      this.pathToGuid.delete(key);
    }

    return deleted;
  }

  /**
   * Get path relative to base directory
   */
  private getRelativePath(filePath: string): string {
    return path.relative(this.baseDir, filePath);
  }

  /**
   * Get file mapping by GUID
   */
  public getMapping(guid: string): FileMapping | undefined {
    return this.fileMappings.get(guid);
  }

  /**
   * Get GUID by file path
   */
  public getGuidByPath(filePath: string): string | undefined {
    return this.pathToGuid.get(pathKey(filePath));
  }

  /**
   * Update a script's mapping to reflect a file that was already moved/renamed
   * externally (e.g. by an OS-level rename the daemon detected and turned into
   * an instance move). The physical file itself doesn't need touching — it's
   * already at newFilePath — only the internal bookkeeping is stale.
   */
  public remapScript(
    guid: string,
    newFilePath: string,
    className: string,
  ): void {
    const existing = this.fileMappings.get(guid);
    if (existing) {
      this.pathToGuid.delete(pathKey(existing.filePath));
    }
    this.fileMappings.set(guid, { guid, filePath: newFilePath, className });
    this.pathToGuid.set(pathKey(newFilePath), guid);
  }

  /**
   * Get all file mappings
   */
  public getAllMappings(): Map<string, FileMapping> {
    return this.fileMappings;
  }

  /**
   * Get the base directory
   */
  public getBaseDir(): string {
    return this.baseDir;
  }

  /**
   * Clean up empty directories that do not correspond to active instances.
   * Accepts either a precomputed Set of active relative paths or a lazy predicate checked
   * only for directories that are actually empty on disk (avoids scanning 262k tree nodes).
   */
  public cleanupEmptyDirectories(
    activeFolderPaths?: Set<string> | ((relPath: string, dirPath: string) => boolean),
  ): void {
    this.cleanupEmptyDirsRecursive(this.baseDir, activeFolderPaths);
  }

  private cleanupEmptyDirsRecursive(
    dirPath: string,
    activeFolderPaths?: Set<string> | ((relPath: string, dirPath: string) => boolean),
  ): boolean {
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      let remaining = entries.length;

      // Recursively check subdirectories
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const subPath = path.join(dirPath, entry.name);
          if (this.cleanupEmptyDirsRecursive(subPath, activeFolderPaths)) {
            remaining--;
          }
        }
      }

      // Remove directory if empty (without a redundant second readdirSync)
      if (remaining === 0 && dirPath !== this.baseDir) {
        if (activeFolderPaths) {
          const relPath = path
            .relative(this.baseDir, dirPath)
            .replace(/\\/g, "/");
          const isActive =
            typeof activeFolderPaths === "function"
              ? activeFolderPaths(relPath, dirPath)
              : activeFolderPaths.has(relPath);
          if (isActive) {
            return false; // Preserve folder instance in Roblox DataModel
          }
        }

        try {
          this.suppressEvent(dirPath, "unlinkDir");
          this.noteRemoved(dirPath);
          fs.rmdirSync(dirPath);
          return true;
        } catch {
          return false;
        }
      }
    } catch {
      // Ignore read errors (including ENOENT)
    }

    return false;
  }

  /**
   * Walk up from a directory and remove empty parents until baseDir is reached.
   */
  private cleanupParentsIfEmpty(startDir: string): void {
    let current = path.resolve(startDir);
    const root = this.baseDir;
    const rootPrefix = pathKey(root.endsWith(path.sep) ? root : root + path.sep);

    while (pathKey(current).startsWith(rootPrefix)) {
      if (pathKey(current) === pathKey(root)) {
        break;
      }

      try {
        const entries = fs.existsSync(current)
          ? fs.readdirSync(current, { withFileTypes: true })
          : [];

        if (entries.length === 0) {
          if (this.liveDir?.(current)) break;
          this.suppressEvent(current, "unlinkDir");
          this.noteRemoved(current);
          fs.rmdirSync(current);
          current = path.dirname(current);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }
}
