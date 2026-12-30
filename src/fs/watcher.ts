import * as chokidar from "chokidar";
import * as fs from "fs";
import * as path from "path";
import { log } from "../util/log.js";
import { config } from "../config.js";
import { diskText } from "../util/scriptFile.js";
import { loadBackstop, type BackstopSubscription } from "./backstopWatcher.js";

export type FileChangeHandler = (filePath: string, source: string) => void;

export type FileEventType =
  | "change"
  | "add"
  | "unlink"
  | "addDir"
  | "unlinkDir";

export type FileEventHandler = (
  event: FileEventType,
  filePath: string,
  source?: string,
) => void;

/**
 * Watches the filesystem for changes and notifies handlers
 */
export class FileWatcher {
  private watcher: chokidar.FSWatcher | null = null;
  private changeHandler: FileChangeHandler | null = null;
  private eventHandler: FileEventHandler | null = null;
  private debounceTimers: Map<string, NodeJS.Timeout | NodeJS.Immediate> =
    new Map();
  private suppressedUntil: Map<string, number> = new Map();
  private expectedContents: Map<string, string> = new Map();
  // Map of filePath -> Map of event type -> expiry timestamp.
  // TTL'd (unlike a bare Set) because a suppression registered for a directory created before watch() starts (e.g.
  // the initial writeTree()) will never be consumed (ignoreInitial means
  // chokidar never emits addDir for it) and would otherwise sit forever,
  // silently swallowing the first *unrelated* future addDir for that same path.
  private suppressedEvents: Map<string, Map<FileEventType, number>> = new Map();
  private static readonly SUPPRESSION_TTL_MS = 1000;
  private nativeWatcher: fs.FSWatcher | null = null;
  private nativeRoot = "";
  // Known file -> its last seen stat stamp. Windows reports last-access updates
  // (enabled by default) through the same watch, so a read alone raises an event:
  // a stamp that did not move means nobody wrote the file.
  private knownFiles: Map<string, string> = new Map();
  private knownDirs: Set<string> = new Set();
  private rescanTimer: NodeJS.Timeout | null = null;
  private static readonly RESCAN_DELAY_MS = 250;
  /** Events a running rescan emitted (null outside one): what the OS dropped and the rescan found */
  private rescanFound: number | null = null;
  /** The backstop watch (backstopWatcher.ts); set once it is live, which is when it covers overflows */
  private backstopSub: BackstopSubscription | null = null;
  private backstopPending: Promise<unknown> | null = null;
  /** Bumped on each start and stop: a callback or subscription of an older one is ignored */
  private backstopGeneration = 0;
  /** Set by a stop on the way out of the process: a watch that finishes starting is left alone */
  private exiting = false;
  // What Studio is believed to hold per script: the last content sent or written from Studio
  private lastKnownSource: Map<string, string> = new Map();
  private emptyRecheckTimers: Map<string, NodeJS.Timeout> = new Map();
  private static readonly EMPTY_RECHECK_MS = 30;
  private watchedRoot = "";

  /** True when already actively watching the exact same resolved directory */
  public isWatching(directory: string): boolean {
    return (this.watcher !== null || this.nativeWatcher !== null) && this.watchedRoot === path.resolve(directory);
  }

  /**
   * Start watching a directory
   */
  public watch(directory: string): void {
    if (this.watcher || this.nativeWatcher) {
      log.warn("Watcher already running, stopping it first");
      this.stop();
    }
    this.exiting = false;
    this.watchedRoot = path.resolve(directory);

    log.info(`Starting file watcher on: ${directory}`);

    if (config.liveFsSync.watcher === "native") {
      this.watchNative(directory);
      return;
    }

    // On Windows, native (fs.watch) watching holds an open handle on every
    // watched subdirectory, which makes the OS reject renaming any folder that
    // contains a watched subfolder (EPERM). Polling avoids those handles.
    const { usePolling, pollInterval } = config.liveFsSync;
    if (usePolling) {
      log.info(`Using polling mode (interval: ${pollInterval}ms)`);
    }

    this.watcher = chokidar.watch(directory, {
      persistent: true,
      ignoreInitial: true,
      usePolling,
      interval: pollInterval,
      binaryInterval: pollInterval,
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 50,
      },
    });

    this.watcher.on("change", (filePath) => {
      this.handleFileEvent("change", filePath);
    });

    this.watcher.on("add", (filePath) => {
      this.handleFileEvent("add", filePath);
    });

    this.watcher.on("unlink", (filePath) => {
      this.handleFileEvent("unlink", filePath);
    });

    this.watcher.on("addDir", (dirPath) => {
      this.handleFileEvent("addDir", dirPath);
    });

    this.watcher.on("unlinkDir", (dirPath) => {
      this.handleFileEvent("unlinkDir", dirPath);
    });

    this.watcher.on("error", (error) => {
      log.error("File watcher error:", error);
    });

    this.watcher.on("ready", () => {
      log.success("File watcher ready");
    });
  }

  /**
   * Native mode: one recursive fs.watch on the root, translated into the same
   * add/change/unlink/addDir/unlinkDir events chokidar emits. The OS only says
   * "something happened at this path", so the known tree decides which event it was.
   */
  private watchNative(directory: string): void {
    const root = path.resolve(directory);
    this.knownFiles.clear();
    this.knownDirs.clear();
    this.nativeRoot = root;
    this.scanInto(root, false);

    this.nativeWatcher = fs.watch(
      root,
      { recursive: true, persistent: true },
      (_type, relative) => {
        if (relative === null) {
          // The backstop has the lost paths and reports them within 50 to 500 ms
          if (this.backstopSub) return;
          this.requestRescan(root);
          return;
        }
        this.classifyNative(path.join(root, relative.toString()));
      },
    );

    this.nativeWatcher.on("error", (error) => {
      log.error("File watcher error:", error);
    });

    this.startBackstop(root);
    log.success("File watcher ready (native)");
  }

  /**
   * The backstop (backstopWatcher.ts), loaded once per process. Tests replace the loader to run
   * without it.
   */
  static backstopLoader: () => ReturnType<typeof loadBackstop> = () => {
    if (FileWatcher.loadedBackstop === undefined) {
      try {
        FileWatcher.loadedBackstop = loadBackstop();
      } catch (error) {
        log.warn(`The backstop watcher did not load (${(error as Error).message}); lost events cost a rescan`);
        FileWatcher.loadedBackstop = null;
      }
    }
    return FileWatcher.loadedBackstop;
  };
  private static loadedBackstop: ReturnType<typeof loadBackstop> | undefined;

  /**
   * Subscribe the backstop. Until it is live an overflow still rescans, which also covers what
   * changed while it was starting. Its events go through classifyNative like fs.watch's, which
   * compares with the known tree: a path both report is acted on once.
   */
  private startBackstop(root: string): void {
    const started = performance.now();
    const backstop = FileWatcher.backstopLoader();
    if (!backstop) return;
    const loadMs = performance.now() - started;
    const generation = ++this.backstopGeneration;
    const callback = (error: Error | null, events: { path: string; type?: string }[]) => {
      if (generation !== this.backstopGeneration) return;
      if (error) {
        // An overflow of its 1 MB buffer: parcel drops the watch after reporting it
        log.warn(`Backstop watcher lost events (${error.message}), restarting it`);
        this.backstopSub = null;
        this.startBackstop(root);
        this.requestRescan(root);
        return;
      }
      // @parcel/watcher only fires "update" on real writes (not atime reads), so force a content
      // check even when two rapid equal-size writes land inside one Windows clock tick
      for (const event of events) this.classifyNative(event.path, event.type === "update");
    };
    this.backstopPending = backstop
      .subscribe(root, callback, [])
      .then((subscription) => {
        // Stopped while it started: closeBackends awaits this unsubscribe (none on the way out)
        if (generation !== this.backstopGeneration) return this.exiting ? undefined : subscription.unsubscribe().catch(() => {});
        this.backstopSub = subscription;
        log.info(
          `Backstop watch live (load ${Math.round(loadMs)} ms, ready ${Math.round(performance.now() - started)} ms): ` +
            "events the OS drops from the fast watch arrive through it",
        );
        return undefined;
      })
      .catch((error: Error) => {
        if (generation === this.backstopGeneration) {
          log.warn(`The backstop watcher did not start (${error.message}); lost events cost a rescan`);
        }
      });
  }

  /**
   * Stops both OS watches (stop() and tests that fake events the OS lost).
   *
   * With `exiting` the backstop is only disowned: its callbacks are ignored from here on (the
   * generation), and the process exit ends the watch. @parcel/watcher 2.6.0's unsubscribe frees
   * the native watch on a libuv thread while its watcher thread may still be reading events
   * from it (parcel-bundler/watcher issue 262), an access violation that ended 9 of 80 daemons
   * stopped while files were being saved (05/12/26). A process that goes on still unsubscribes:
   * a watch left behind there would hold the folder for good.
   */
  private async closeBackends(exiting = false): Promise<void> {
    this.nativeWatcher?.close();
    this.nativeWatcher = null;
    // Everything taken before the first await: watch() restarts without waiting for this
    this.backstopGeneration++;
    const pending = this.backstopPending;
    const subscription = this.backstopSub;
    this.backstopPending = null;
    this.backstopSub = null;
    if (exiting) return;
    await pending;
    await subscription?.unsubscribe().catch(() => {});
  }

  private classifyNative(fullPath: string, forceChangeCheck = false): void {
    // Ignore Quack's atomic write temp files before hitting statSync or polluting knownFiles
    if (path.basename(fullPath).includes(".quack-tmp-")) return;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      stat = null;
    }

    // On case-insensitive Windows NTFS, a case-only rename (foo.luau -> Foo.luau) still stats
    // under the old name. Compare with the real basename on disk (skipping symlinks) so the old casing unlinks cleanly
    if (stat && process.platform === "win32" && (this.knownFiles.has(fullPath) || this.knownDirs.has(fullPath))) {
      try {
        if (!fs.lstatSync(fullPath).isSymbolicLink()) {
          const real = fs.realpathSync.native(fullPath);
          if (path.basename(real) !== path.basename(fullPath)) stat = null;
        }
      } catch {
        // leave stat as is
      }
    }

    if (!stat) {
      if (this.knownDirs.has(fullPath)) {
        this.forgetDir(fullPath);
      } else if (this.knownFiles.has(fullPath)) {
        this.knownFiles.delete(fullPath);
        this.handleFileEvent("unlink", fullPath);
      }
      return;
    }

    this.ensureParentsKnown(fullPath);

    if (stat.isDirectory()) {
      // A folder's own "change" (a child was touched) arrives as its own event
      if (!this.knownDirs.has(fullPath)) {
        this.knownDirs.add(fullPath);
        this.handleFileEvent("addDir", fullPath);
        this.scanInto(fullPath, true);
      }
      return;
    }

    const stamp = FileWatcher.stampOf(stat);
    const knownStamp = this.knownFiles.get(fullPath);
    this.knownFiles.set(fullPath, stamp);
    if (knownStamp === undefined) {
      this.handleFileEvent("add", fullPath);
    } else if (knownStamp !== stamp || forceChangeCheck) {
      this.handleFileEvent("change", fullPath);
    }
  }

  /** Moves on any write (ctime too, so a tool that restores mtime still counts); not on a read */
  private static stampOf(stat: fs.Stats): string {
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  }

  /** A folder created inside a folder nobody announced yet (mkdir -p, a moved tree) */
  private ensureParentsKnown(fullPath: string): void {
    const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const rootKey = key(this.nativeRoot);
    const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep;
    const missing: string[] = [];
    let dir = path.dirname(fullPath);
    while (key(dir) !== rootKey && key(dir).startsWith(rootPrefix) && !this.knownDirs.has(dir)) {
      missing.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const parent of missing.reverse()) {
      this.knownDirs.add(parent);
      this.handleFileEvent("addDir", parent);
    }
  }

  /** Files first, then folders deepest first: the order chokidar reports a removed tree in */
  private forgetDir(dirPath: string): void {
    const prefix = dirPath + path.sep;
    for (const file of [...this.knownFiles.keys()]) {
      if (file.startsWith(prefix)) {
        this.knownFiles.delete(file);
        this.handleFileEvent("unlink", file);
      }
    }
    const dirs = [...this.knownDirs]
      .filter((d) => d === dirPath || d.startsWith(prefix))
      .sort((a, b) => b.length - a.length);
    for (const dir of dirs) {
      this.knownDirs.delete(dir);
      this.handleFileEvent("unlinkDir", dir);
    }
  }

  /**
   * Walk a folder into the known tree; announce what it finds when emit is set.
   * Known folders are walked too: a rescan after lost events has to find a new file in a
   * folder that already existed (a merge's new scripts in Config/ and Utils/ never reached
   * Studio when only unknown folders were walked: Astral, 27/10/26)
   */
  private scanInto(dirPath: string, emit: boolean): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (!this.knownDirs.has(full)) {
          this.knownDirs.add(full);
          if (emit) this.handleFileEvent("addDir", full);
        }
        this.scanInto(full, emit);
      } else if (!this.knownFiles.has(full)) {
        let stamp = "";
        try {
          stamp = FileWatcher.stampOf(fs.statSync(full));
        } catch {
          continue;
        }
        this.knownFiles.set(full, stamp);
        if (emit) this.handleFileEvent("add", full);
      }
    }
  }

  /** One rescan per burst: overflows repeat ~120 ms apart until it is over, so wait for the last */
  private requestRescan(root: string): void {
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      this.rescanNative(root);
    }, FileWatcher.RESCAN_DELAY_MS);
  }

  /**
   * The OS dropped the path (buffer overflow): diff the whole tree by stat alone.
   * Reading every file here would touch every last-access time and overflow again.
   */
  private rescanNative(root: string): void {
    this.rescanFound = 0;
    try {
      const before = [...this.knownFiles.keys(), ...this.knownDirs];
      for (const p of before) this.classifyNative(p);
      this.scanInto(root, true);
    } finally {
      const found = this.rescanFound;
      this.rescanFound = null;
      // Most overflows are a burst already delivered or last-access updates: say so, so the
      // log tells a harmless one from one that recovered changes
      if (found === 0) {
        log.info("Native watcher lost events; the rescan found nothing missed");
      } else {
        log.warn(`Native watcher lost events; the rescan found ${found} change(s) the OS did not report, now sent`);
      }
    }
  }

  /**
   * Handle a file event with debouncing
   */
  private handleFileEvent(event: FileEventType, filePath: string): void {
    if (this.rescanFound !== null) this.rescanFound++;
    // A new file's write lands as "add" then "change"; the add reads the final content anyway
    if (event === "change" && this.debounceTimers.has(`add:${filePath}`)) {
      return;
    }

    const debounceKey = `${event}:${filePath}`;

    // Already queued for this turn of the loop: that run reads the newest content
    if (config.fileWatchDebounce === 0 && this.debounceTimers.has(debounceKey)) {
      return;
    }

    // Clear existing timer for this event+file
    const existingTimer = this.debounceTimers.get(debounceKey);
    if (existingTimer) {
      clearTimeout(existingTimer as NodeJS.Timeout);
    }

    const run = () => {
      this.debounceTimers.delete(debounceKey);
      this.processFileEvent(event, filePath);
    };

    // 0 = next turn of the event loop. A Windows timer can't fire sooner than its
    // ~15.6 ms tick, so even setTimeout(1) costs a whole tick on every save.
    const timer =
      config.fileWatchDebounce === 0
        ? setImmediate(run)
        : setTimeout(run, config.fileWatchDebounce);

    this.debounceTimers.set(debounceKey, timer);
  }

  /**
   * An empty read is usually a write caught between its truncate and its write
   * (writeFileSync does both). Look again shortly; a second empty read is real.
   * Emptying a script on purpose is rare, so it is the one case that pays the wait.
   */
  private isTornEmptyRead(
    event: FileEventType,
    filePath: string,
    normalizedPath: string,
    source: string,
    isRecheck = false,
  ): boolean {
    if (source !== "") {
      const pending = this.emptyRecheckTimers.get(normalizedPath);
      if (pending) {
        clearTimeout(pending);
        this.emptyRecheckTimers.delete(normalizedPath);
      }
      return false;
    }

    if (isRecheck) {
      return false;
    }

    // Already waiting on the scheduled recheck: let that timer decide instead of
    // treating a duplicate OS or backstop event during the window as a second read.
    if (this.emptyRecheckTimers.has(normalizedPath)) {
      return true;
    }

    const timer = setTimeout(() => {
      if (this.emptyRecheckTimers.get(normalizedPath) === timer) {
        this.emptyRecheckTimers.delete(normalizedPath);
      }
      this.processFileEvent(event, filePath, true);
    }, FileWatcher.EMPTY_RECHECK_MS);
    this.emptyRecheckTimers.set(normalizedPath, timer);
    return true;
  }

  /**
   * Process a file event after debouncing
   */
  private processFileEvent(
    event: FileEventType,
    filePath: string,
    isRecheck = false,
  ): void {
    const normalizedPath = path.resolve(filePath);

    // For file events, only process script files
    if (event === "change" || event === "add" || event === "unlink") {
      if (!this.isScriptFile(filePath)) {
        return;
      }
    }

    // Check event-specific suppression (used for daemon-originated operations)
    const suppressedEventsForPath = this.suppressedEvents.get(normalizedPath);
    const suppressionExpiresAt = suppressedEventsForPath?.get(event);
    if (
      suppressedEventsForPath !== undefined &&
      suppressionExpiresAt !== undefined
    ) {
      // Always consume the entry on match (expired or not) so a stale
      // suppression can't linger and swallow a later, unrelated occurrence.
      suppressedEventsForPath.delete(event);
      if (suppressedEventsForPath.size === 0) {
        this.suppressedEvents.delete(normalizedPath);
      }

      if (suppressionExpiresAt > Date.now()) {
        log.debug(
          `File event suppressed (daemon-originated, event-specific): ${event} ${normalizedPath}`,
        );
        return;
      }

      // Quack: visible, since this is the daemon's own change read as someone else's
      log.info(
        `The echo of the daemon's own ${event} arrived after its suppression ran out; handled as a disk change: ${normalizedPath}`,
      );
    }

    // For unlink and unlinkDir, file no longer exists — skip content-based checks
    if (event === "unlink" || event === "unlinkDir") {
      const pending = this.emptyRecheckTimers.get(normalizedPath);
      if (pending) {
        clearTimeout(pending);
        this.emptyRecheckTimers.delete(normalizedPath);
      }
      this.lastKnownSource.delete(normalizedPath);
      log.debug(`File event: ${event} ${normalizedPath}`);
      this.dispatchEvent(event, normalizedPath);
      return;
    }

    // For addDir, no content to read
    if (event === "addDir") {
      log.debug(`File event: ${event} ${normalizedPath}`);
      this.dispatchEvent(event, normalizedPath);
      return;
    }

    // For change and add, read the file content
    try {
      const source = diskText(fs.readFileSync(filePath, "utf-8"));

      if (this.isTornEmptyRead(event, filePath, normalizedPath, source, isRecheck)) {
        return;
      }

      // The same content again (one save raising two OS events): Studio already has it
      if (
        event === "change" &&
        this.lastKnownSource.get(normalizedPath) === source
      ) {
        log.debug(`File event skipped (content unchanged): ${normalizedPath}`);
        return;
      }

      // Skip if this change was produced by a Studio-originated write.
      // Quack: only inside its window. A write the daemon skipped (the file already had that
      // text) left the entry behind with no event to consume it, and the same text coming back
      // later from outside (a merge recreating a deleted script) was taken for Studio's echo and
      // dropped: every other merge-and-reset cycle lost its new script (PA, 22/10/26)
      const expectedUntil = this.suppressedUntil.get(normalizedPath);
      if (this.expectedContents.has(normalizedPath) && (expectedUntil === undefined || expectedUntil <= Date.now())) {
        this.expectedContents.delete(normalizedPath);
        this.suppressedUntil.delete(normalizedPath);
      }
      const expectedSource = this.expectedContents.get(normalizedPath);
      if (expectedSource !== undefined) {
        if (source === expectedSource) {
          log.debug(
            `File event suppressed (Studio-originated content match): ${normalizedPath}`,
          );
          this.lastKnownSource.set(normalizedPath, source);
          this.suppressedUntil.delete(normalizedPath);
          this.expectedContents.delete(normalizedPath);
          return;
        }

        // Expected content mismatched, so this is an external change. Clear stale suppression.
        this.suppressedUntil.delete(normalizedPath);
        this.expectedContents.delete(normalizedPath);
      } else {
        // No expected content, but check if we're still within a suppression window
        const now = Date.now();
        const suppressUntil = this.suppressedUntil.get(normalizedPath);
        if (suppressUntil && suppressUntil > now) {
          log.debug(
            `File event suppressed (Studio-originated): ${normalizedPath}`,
          );
          return;
        }

        // Clear the suppression if it's expired
        if (suppressUntil && suppressUntil <= now) {
          this.suppressedUntil.delete(normalizedPath);
          this.expectedContents.delete(normalizedPath);
        }
      }

      log.debug(`File event: ${event} ${normalizedPath}`);
      this.lastKnownSource.set(normalizedPath, source);
      this.dispatchEvent(event, normalizedPath, source);
    } catch (error) {
      log.error(`Failed to read file for event ${event} ${filePath}:`, error);
    }
  }

  /**
   * Dispatch the event to the appropriate handler
   */
  private dispatchEvent(
    event: FileEventType,
    normalizedPath: string,
    source?: string,
  ): void {
    if (this.eventHandler) {
      this.eventHandler(event, normalizedPath, source);
    } else if (
      this.changeHandler &&
      event === "change" &&
      source !== undefined
    ) {
      // Legacy fallback for existing onChange handler
      this.changeHandler(normalizedPath, source);
    }
  }

  /**
   * Check if a file is a script file
   */
  private isScriptFile(filePath: string): boolean {
    return filePath.endsWith(".lua") || filePath.endsWith(".luau");
  }

  /**
   * Register a handler for file changes (legacy, content-change only)
   */
  public onChange(handler: FileChangeHandler): void {
    this.changeHandler = handler;
  }

  /**
   * Register a unified handler for all file events (change, add, unlink, addDir, unlinkDir)
   */
  public onEvent(handler: FileEventHandler): void {
    this.eventHandler = handler;
  }

  /**
   * Suppress the next change event for a specific file path (normalized)
   */
  public suppressNextChange(filePath: string, expectedSource?: string): void {
    const normalizedPath = path.resolve(filePath);
    const now = Date.now();
    // Prune stale unconsumed suppressions so full script texts don't accumulate forever
    if (this.suppressedUntil.size > 512) {
      for (const [p, exp] of this.suppressedUntil) {
        if (exp <= now) {
          this.suppressedUntil.delete(p);
          this.expectedContents.delete(p);
        }
      }
    }
    const until = now + 1000; // 1s window to absorb duplicate events
    this.suppressedUntil.set(normalizedPath, until);

    if (expectedSource !== undefined) {
      const normalized = diskText(expectedSource);
      this.expectedContents.set(normalizedPath, normalized);
      this.lastKnownSource.set(normalizedPath, normalized);
    } else {
      this.expectedContents.delete(normalizedPath);
      this.lastKnownSource.delete(normalizedPath);
    }
  }

  /**
   * Suppress the next occurrence of a specific event type for a file path.
   * Used when the daemon creates/deletes files and wants to avoid echo.
   */
  public suppressNextEvent(filePath: string, event: FileEventType): void {
    const normalizedPath = path.resolve(filePath);
    if (this.suppressedEvents.size > 512) {
      const now = Date.now();
      for (const [p, map] of this.suppressedEvents) {
        for (const [ev, exp] of map) if (exp <= now) map.delete(ev);
        if (map.size === 0) this.suppressedEvents.delete(p);
      }
    }
    let eventMap = this.suppressedEvents.get(normalizedPath);
    if (!eventMap) {
      eventMap = new Map();
      this.suppressedEvents.set(normalizedPath, eventMap);
    }
    // Quack: the window opens when the event loop is free, not now. The work that registers it
    // can hold the loop past 1 s in a big place (a Map moved in the Anime Astral copy), and every
    // echo queued behind it came back as a user's change: Workspace.Worlds.0 destroyed, empty
    // Folders created next to Models (06/11/26). setImmediate runs before the echo is processed:
    // the echo's own processing is queued by the watcher's callback after this one
    eventMap.set(event, Number.POSITIVE_INFINITY);
    const armed = eventMap;
    setImmediate(() => {
      if (armed.get(event) === Number.POSITIVE_INFINITY) {
        armed.set(event, Date.now() + FileWatcher.SUPPRESSION_TTL_MS);
      }
    });
  }

  /**
   * Stop watching. `exiting`: the process is about to exit, so the native backstop watch is
   * left for the exit to close instead of being unsubscribed (see closeBackends). Only for a
   * caller that ends in process.exit: a watch left behind keeps reading the folder until then.
   */
  public async stop(options: { exiting?: boolean } = {}): Promise<void> {
    if (options.exiting) this.exiting = true;
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }

    // Awaited only after the clears below: watch() restarts without waiting for stop(), and
    // clearing after an await would wipe what the new watch already queued
    let closing: Promise<void> | null = null;
    if (this.nativeWatcher) {
      closing = this.closeBackends(options.exiting === true);
      log.info("File watcher stopped");
    }

    let closingChokidar: Promise<void> | null = null;
    if (this.watcher) {
      const oldWatcher = this.watcher;
      this.watcher = null;
      closingChokidar = oldWatcher.close();
      log.info("File watcher stopped");
    }

    // Clear all pending timers
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer as NodeJS.Timeout);
      clearImmediate(timer as NodeJS.Immediate);
    }
    for (const timer of this.emptyRecheckTimers.values()) clearTimeout(timer);
    this.emptyRecheckTimers.clear();
    this.debounceTimers.clear();
    this.suppressedUntil.clear();
    this.expectedContents.clear();
    this.suppressedEvents.clear();
    this.lastKnownSource.clear();
    this.knownFiles.clear();
    this.knownDirs.clear();
    this.watchedRoot = "";
    await closing;
    await closingChokidar;
  }
}
