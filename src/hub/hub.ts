import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { BUNDLED_BUILD } from "../bundled.js";
import { getUserConfigPath, isModelName, readMergeSettings, writeMergeSettings } from "../config.js";
import { CLAUDE_MODELS, codexModels, detectAiCached, resolveAi, usable, type Detected, type Effective } from "../merge/ai.js";
import { ApiError, readConflict, readLogChunk, readMerges, resolveConflict } from "./api.js";
import { findStampedFolders, folderNameFor, restampPlace, stampedPlace } from "./candidates.js";
import type { DaemonStatus } from "../hubLink.js";
import { pluginStamp } from "../ipc/messages.js";
import { clearHubLock, folderOwner, isAlive, readHubLock, stopOwner, writeHubLock, type FolderOwner, type HubLock } from "./owners.js";
import { loadRegistry, saveRegistry, type Registry } from "./registry.js";
import { HubQueues, QueueError } from "../queue/hubQueues.js";
import { APP_HEADER, APPROVAL_TOKEN_HEADER, AppApprovals, type Approver } from "../cloud/approve.js";
import { httpDetail } from "../cloud/http.js";
import { runCloudOp, type CloudContext } from "../cloud/ops.js";
import { Vault, type Dpapi } from "../cloud/vault.js";
import { CloudPolicy } from "../cloud/policy.js";
import { RobloxError, robloxEnv, type RobloxEnv } from "../control/roblox.js";
import type { StudioPort, Timings } from "../queue/queue.js";
import { AnalysisService } from "../auto/service.js";
import { HubAutomation, type OtherFlavor } from "../auto/hubAuto.js";
import { HubTests } from "../quacktest/hubTests.js";
import { AUTO_FEATURES, autoSettingsPath, flavorFile, type AutoFeature, type AutoPatch } from "../auto/settings.js";
import { ErrorsWatch } from "../auto/errorsWatch.js";
import { LINKED_MAX, readLinkedGames, updateLinkedGames } from "../auto/linkedGames.js";
import { GameInfoCache, parsePlaceRef } from "../cloud/gameInfo.js";
import type { PrecommitEntry } from "../auto/precommit.js";

/**
 * Quack hub: one port for every Studio. It reads the place from the plugin's handshake, starts
 * (or reuses) a regular Quack daemon for that place's registered folder on an internal port,
 * and relays the WebSocket both ways. Each game keeps its own daemon process, the same code
 * that runs alone today, so one game failing cannot take the others down.
 *
 * Only this machine may connect (Studio and the app are local): anything else is refused
 * before a byte is read.
 */

export interface HubOptions {
  port: number;
  registryFile: string;
  /** The daemon entry point (dist/cli.js) */
  daemonCli: string;
  /** Node executable for the daemons */
  node?: string;
  log?: (line: string) => void;
  /**
   * Called by POST /api/shutdown, so the app that started the hub can stop it. `handoff` (a
   * restart or an update) leaves the daemons running for the next hub to adopt; otherwise they
   * stop with it. Without it the endpoint does not exist.
   */
  onShutdownRequest?: (options: { handoff: boolean; replaceDaemons: boolean }) => void;
  /**
   * The content id of the daemon this hub starts (DAEMON_BUILD next to daemon.mjs). A running
   * daemon with another one is replaced instead of adopted. Defaults to "dist".
   */
  daemonBuild?: string;
  /**
   * Replace the hub running on this port: get ready first (adopt its daemons), then ask it to
   * step down (a handoff) and take the port the moment it is free. The port is closed for ~tens
   * of ms instead of the whole start of a new hub.
   */
  takeover?: boolean;
  /** Overrides for tests */
  configFile?: string;
  detectAi?: (settings: ReturnType<typeof readMergeSettings>, force: boolean) => Promise<Detected>;
  /** The models Codex lists (tests: never this machine's ~/.codex) */
  codexModels?: () => string[];
  handshakeDeadlineMs?: number;
  daemonStartTimeoutMs?: number;
  /** The Studio queue's own timings and clock (tests) */
  queue?: { timings?: Partial<Timings>; tickMs?: number; settingsFile?: string; alive?: (pid: number) => boolean };
  /**
   * Open Cloud. appExe: Quack's app, started with --hidden when a write waits and no app polls
   * this hub (main.ts finds it next to the bundled hub). Tests: the vault's DPAPI, the approver
   * itself, how the app is launched, the approval's timeout, Roblox's web.
   */
  cloud?: { dpapi?: Dpapi; approve?: Approver; appExe?: string; launchApp?: (exe: string) => void; approvalTimeoutMs?: number; env?: Partial<RobloxEnv> };
  /** The resident analysis (tests): its settings file, worker, idle stop and debounce */
  /** How a git pre-commit hook starts this flavor's CLI (main.ts); none: the hub installs no hook */
  precommit?: PrecommitEntry;
  auto?: { settingsFile?: string; workerFile?: string; idleMs?: number; debounceMs?: number; hooksFile?: string; errorsFile?: string; errorsEveryMs?: number };
  /** The other flavor's hub, so an AI's edit is reviewed only by the hub whose place it is (main.ts); none: every project */
  otherFlavor?: OtherFlavor;
  /** Quack Test after an edit: how long its specs may answer after the edit's analysis, and the longest wait (tests) */
  editTests?: { graceMs?: number; maxWaitMs?: number };
}

/** A daemon the last hub left running that this one replaces instead of adopting */
interface Replacement {
  placeId: string;
  folder: string;
  name?: string;
  lock: HubLock & { token: string };
  why: string;
}

/**
 * A place's daemon: one this hub started, or one a previous hub started and this one adopted.
 * Either way it is detached: it outlives the hub, so a hub restart does not drop its Studio.
 */
interface DaemonHandle {
  readonly pid: number | undefined;
  alive(): boolean;
  kill(): void;
  onExit(listener: (code: number | null) => void): void;
}

class OwnDaemon implements DaemonHandle {
  constructor(private readonly child: ChildProcess) {}
  get pid() {
    return this.child.pid;
  }
  alive() {
    // The process itself, not only Node's record of it: "exit" arrives a moment after a crash,
    // and a Studio routed in that moment was sent to the dead daemon's port
    return this.child.exitCode === null && !this.child.killed && isAlive(this.child.pid ?? 0);
  }
  kill() {
    this.child.kill();
  }
  onExit(listener: (code: number | null) => void) {
    this.child.on("exit", (code) => listener(code));
  }
}

/** Not this hub's child: its exit is seen by polling the pid (no "exit" event for it) */
class AdoptedDaemon implements DaemonHandle {
  private exited = false;
  private listeners: ((code: number | null) => void)[] = [];
  private readonly timer: NodeJS.Timeout;
  constructor(readonly pid: number) {
    this.timer = setInterval(() => {
      if (!isAlive(pid)) this.exit();
    }, 500);
    this.timer.unref();
  }
  private exit() {
    if (this.exited) return;
    this.exited = true;
    clearInterval(this.timer);
    for (const listener of this.listeners) listener(null);
  }
  alive() {
    return !this.exited && isAlive(this.pid);
  }
  kill() {
    try {
      process.kill(this.pid);
    } catch {
      // already gone
    }
  }
  onExit(listener: (code: number | null) => void) {
    this.listeners.push(listener);
  }
  /** Stop watching (the hub is closing and leaves it running) */
  release() {
    clearInterval(this.timer);
  }
}

interface Session {
  placeId: string;
  folder: string;
  name?: string;
  daemon: DaemonHandle;
  childPort: number;
  /** Every request to the daemon and every WebSocket to it carries this */
  token: string;
  ready: Promise<void>;
  startedAt: number;
  /** The daemon's last /status, polled while the session lives */
  status?: DaemonStatus;
  /** Quack: when the daemon last answered /status; one silent past DAEMON_SILENT_MS is not counted connected */
  statusAt?: number;
  statusTimer?: NodeJS.Timeout;
  studio?: WebSocket;
  studioSince?: number;
  /** The connected Studio's plugin session id (new plugins send one) and its relay to the daemon */
  studioSession?: string;
  /** The relayed Studio's plugin stamp (its handshake's `plugin`), null when it said none */
  studioPlugin?: string | null;
  studioUpstream?: WebSocket;
  /** From the daemon's last "Sync complete" line */
  instances?: number;
  scripts?: number;
  /** The last message either way between the Studio and its daemon, pings left out */
  lastActivity?: number;
  /** When the daemon last printed "Sync complete" (a full snapshot written) */
  syncedAt?: number;
}

export interface SessionInfo {
  placeId: string;
  name?: string;
  folder: string;
  daemonPid?: number;
  daemonPort: number;
  studioConnected: boolean;
  studioSince?: number;
  daemonSince: number;
  instances?: number;
  scripts?: number;
  /** For `quack wait --idle`: a sync is over once nothing has crossed for a while */
  lastActivity?: number;
  /**
   * The last full sync, null before the first. `quack wait` needs one after studioSince: right
   * after a connection nothing crosses while the plugin builds its snapshot (seconds in a big place)
   */
  syncedAt: number | null;
  /** False while the daemon has not answered its /status for DAEMON_SILENT_MS */
  daemonAnswering?: boolean;
  /**
   * The app version stamped on the connected Studio's plugin, null when the plugin says none
   * (never stamped, or older than 1.0.59). Absent with no Studio, and when its daemon is older
   * than the field (unknown, not old). The app compares it with the plugin in Studio's Plugins
   * folder: another one, or null, means "reopen the place"
   */
  studioPlugin?: string | null;
}

export interface Refusal {
  placeId: string;
  placeName?: string;
  why: string;
  at: number;
  /** The refused Studio's plugin stamp, null when it said none: the app's first-run checklist reads it */
  plugin?: string | null;
}

/**
 * A connection that would take a folder or a place from another one, waiting for the user to
 * choose in the app. The Studio is refused meanwhile (it cannot be held while someone thinks)
 * and retries on its own; its next attempt follows the choice.
 */
export interface PendingChoice {
  id: string;
  /** setup: an unregistered place whose Studio asked to be set up ("Set up" in the plugin) */
  kind: "folderInUse" | "secondStudio" | "setup";
  placeId: string;
  placeName?: string;
  folder: string;
  /** The connection that would be stopped: another Quack on the folder, or the other Studio */
  other: { kind: "standalone" | "hub" | "studio" | "none"; pid?: number; port?: number };
  /** The asking Studio's plugin stamp, as Refusal's */
  plugin?: string | null;
  since: number;
  lastSeen: number;
}

type Decision = { decision: "continue" | "cancel"; at: number };

/** A choice still waiting is dropped once its Studio has not retried for this long */
const PENDING_STALE_MS = 30_000;
/** "Continue" is good for the next attempt, "cancel" until the user connects by hand */
const CONTINUE_VALID_MS = 2 * 60_000;
const CANCEL_VALID_MS = 30 * 60_000;

interface Handshake {
  placeId: string;
  placeName?: string;
  /** Per plugin load; without it the old rules apply (a second Studio gets daemonBusy) */
  session?: string;
  /** True when the user clicked Connect, false for auto-connect retries */
  explicit: boolean;
  /** The plugin's "Set up" button: an unregistered place asks the app to register it */
  setup: boolean;
  /** The plugin follows a redirect to its daemon, so a hub restart does not drop it */
  redirect: boolean;
  /** The app version stamped on the plugin, when it says it */
  plugin?: string;
}

/** The app lists a refused place for this long after its last attempt */
const REFUSAL_SHOWN_MS = 10 * 60_000;
const MAX_BODY_BYTES = 64 * 1024;
/** A place's name as the app and the tools show it (Roblox caps a game's name at 50) */
const PLACE_NAME_MAX = 100;
/** /api/studio carries Luau code (an eval, execute_luau) */
const STUDIO_BODY_BYTES = 4 * 1024 * 1024;

const MAX_PAYLOAD = 256 * 1024 * 1024;
/** A Studio must name its place this fast, and send at most this much before it does */
const HANDSHAKE_DEADLINE_MS = 15_000;
const HANDSHAKE_MAX_BYTES = 1024 * 1024;
/** A relay whose receiver stops reading is cut once this much is queued for it */
const MAX_QUEUED_BYTES = 512 * 1024 * 1024;
const DAEMON_START_TIMEOUT_MS = 20_000;
/** How often the hub reads each daemon's /status (Studio connected, last sync) */
const STATUS_POLL_MS = 200;
/** A daemon that has not answered /status for this long is reported as not answering */
const DAEMON_SILENT_MS = 15_000;

const isLoopback = (address: string | undefined) =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

/**
 * A web page in a browser on this machine can open a WebSocket to localhost too, and the
 * browser always says where the page came from (Origin). Studio and the daemons are not
 * browsers: a connection that carries a web Origin is a page, and is refused.
 */
const isWebOrigin = (origin: string | undefined) => !!origin && /^(https?:|null$)/i.test(origin);

/** The Host header names this machine: localhost, 127.0.0.1 or [::1], with or without a port */
const isLoopbackHost = (host: string | undefined) =>
  !!host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);

/** Case-insensitive resolved path key on Windows NTFS, exact resolved path elsewhere */
const folderKey = (folder: string) => (process.platform === "win32" ? path.resolve(folder).toLowerCase() : path.resolve(folder));
const sameFolder = (a: string, b: string) => folderKey(a) === folderKey(b);

export class QuackHub {
  private server?: http.Server;
  private wss?: WebSocketServer;
  private sessions = new Map<string, Session>();
  /** Daemons being started, so two Studios of one place never start two daemons */
  private starting = new Map<string, Promise<Session>>();
  /** Places whose daemon is being replaced by a successor (started with this hub) */
  private replacing = new Map<string, Promise<void>>();
  private startingFolder = new Map<string, string>();
  private refusedLogged = new Map<string, number>();
  private refusals = new Map<string, Refusal>();
  private pending = new Map<string, PendingChoice>();
  private decisions = new Map<string, Decision>();
  /** Plugin sessions another Studio took the place from: refused quietly until they connect by hand */
  private displaced = new Set<string>();
  private paused = false;
  /** The last AI check, for /api/state (which never waits on the CLIs) */
  private aiSummary?: Effective;
  /** The CLIs that last check found usable; a choice outside them is refused */
  private aiLastUsable?: string[];
  private aiCheckedAt = 0;
  private stopping = false;
  /** Tells this hub from the one started after it, for `quack restart-hub` */
  private startedAt = 0;
  private readonly log: (line: string) => void;
  /** The Studio queue of every place: jobs, the lock and who waits for it */
  readonly queues: HubQueues;
  /** The resident analysis (a worker thread) and what runs on its own: the AI's review, the panel */
  readonly analysis: AnalysisService;
  readonly auto: HubAutomation;
  /** Quack Test: the runs asked for, the ones after an AI's edit and before a play, and the ready processes */
  readonly tests: HubTests;
  private autoTimer?: NodeJS.Timeout;

  constructor(private readonly options: HubOptions) {
    this.log = options.log ?? ((line) => console.log(`[${new Date().toISOString()}] ${line}`));
    this.analysis = new AnalysisService({ workerFile: options.auto?.workerFile, idleMs: options.auto?.idleMs, log: (line) => this.log(line) });
    this.auto = new HubAutomation({
      settingsFile: options.auto?.settingsFile ?? autoSettingsPath(options.registryFile),
      places: () => this.registry().places,
      service: this.analysis,
      log: (line) => this.log(line),
      ...(options.auto?.debounceMs !== undefined ? { debounceMs: options.auto.debounceMs } : {}),
      ...(options.precommit ? { precommit: options.precommit, hooksFile: options.auto?.hooksFile ?? flavorFile(options.registryFile, "precommit-hooks") } : {}),
      ...(options.otherFlavor ? { otherFlavor: options.otherFlavor } : {}),
    });
    this.tests = new HubTests({
      places: () => this.registry().places,
      analysis: this.analysis,
      enabled: (feature, placeId) => this.auto.enabled(feature, placeId),
      owner: (root) => this.auto.reviewOwner(root),
      placeOf: (root) => this.auto.placeOfAsync(root),
      log: (line) => this.log(line),
      ...(options.editTests?.graceMs !== undefined ? { graceMs: options.editTests.graceMs } : {}),
      ...(options.editTests?.maxWaitMs !== undefined ? { maxWaitMs: options.editTests.maxWaitMs } : {}),
    });
    this.queues = new HubQueues({
      registryFile: options.registryFile,
      places: () => this.registry().places,
      port: (placeId) => this.studioPort(placeId),
      log: (line) => this.log(line),
      ...(options.queue?.timings ? { timings: options.queue.timings } : {}),
      ...(options.queue?.tickMs ? { tickMs: options.queue.tickMs } : {}),
      ...(options.queue?.settingsFile ? { settingsFile: options.queue.settingsFile } : {}),
      ...(options.queue?.alive ? { alive: options.queue.alive } : {}),
    });
    this.approvals = new AppApprovals({
      appExe: options.cloud?.appExe,
      launch: options.cloud?.launchApp,
      timeoutMs: options.cloud?.approvalTimeoutMs,
      log: (line) => this.log(line),
    });
    // Open Cloud: the key is decrypted here and nowhere else (src/cloud/vault.ts)
    const dataDir = path.dirname(options.registryFile);
    const vault = new Vault(dataDir, options.cloud?.dpapi);
    const variables = options.cloud?.env?.env ?? process.env;
    this.cloud = {
      env: robloxEnv(dataDir, {
        ...options.cloud?.env,
        // The vault first; a key in the hub's own environment (CI, a machine with no DPAPI) after
        apiKey: async () => (await vault.get()) ?? (variables.ROBLOX_OPEN_CLOUD_API_KEY?.trim() || undefined),
        dpapi: options.cloud?.dpapi,
      }),
      approve: options.cloud?.approve ?? this.approvals.approver(),
      log: (line) => this.log(line),
    };
    // The user's write policy (Settings): one per flavor, signed with the key (src/cloud/policy.ts)
    this.cloudPolicy = new CloudPolicy({ file: flavorFile(options.registryFile, "cloud-policy"), env: this.cloud.env, log: (line) => this.log(line) });
    this.cloud.policy = this.cloudPolicy;
    this.gameInfo = new GameInfoCache(this.cloud.env);
    this.autoSettingsFile = options.auto?.settingsFile ?? autoSettingsPath(options.registryFile);
    this.errorsWatch = new ErrorsWatch({
      file: options.auto?.errorsFile ?? flavorFile(options.registryFile, "production-errors"),
      env: this.cloud.env,
      places: () => this.registry().places,
      enabled: (placeId) => this.auto.enabled("errors", placeId),
      linked: (placeId) => readLinkedGames(this.autoSettingsFile)[placeId] ?? [],
      log: (line) => this.log(line),
      ...(options.auto?.errorsEveryMs !== undefined ? { everyMs: options.auto.errorsEveryMs } : {}),
    });
  }

  /** The alert of a new production error, an hour apart per place */
  readonly errorsWatch: ErrorsWatch;
  /** Roblox's public game info (name, creator, icon) for Settings' register card and game rows */
  private readonly gameInfo: GameInfoCache;
  /** automation(-dev).json: the features of each place, and the games whose errors it shows too */
  private readonly autoSettingsFile: string;

  private readonly cloud: CloudContext;
  /** Which cloud writes run with no Accept, ask, or are refused: the app's Settings set it */
  private readonly cloudPolicy: CloudPolicy;
  /** The writes waiting for the user's answer in the app, and the token only the app holds */
  private readonly approvals: AppApprovals;

  /** The app's approval token, read from this hub's stdin (main.ts --token-stdin) */
  setApprovalToken(token: string): boolean {
    return this.approvals.setToken(token);
  }

  /**
   * How the Studio queue reaches a place's daemon: its Studio tools and its worktree play. The
   * daemon of the moment, looked up on each call (a restart or a takeover replaces it).
   */
  private studioPort(placeId: string): StudioPort {
    const session = () => {
      const s = this.sessions.get(placeId);
      if (!s) throw new Error("no daemon runs for this place: open it in Studio");
      return s;
    };
    return {
      studio: async (tool, args, waitMs = 60_000) => {
        const s = session();
        const answer = await daemonRequest<{ result: unknown }>(s.childPort, s.token, "POST", "/studio", { tool, args }, waitMs + 30_000);
        return answer.result;
      },
      play: async (worktrees) => {
        const s = session();
        const request = worktrees.length > 1 ? { worktree: worktrees[0], worktrees } : { worktree: worktrees[0] };
        this.log(`${s.name ?? placeId}: queue play of ${worktrees.join(", ")}`);
        const { play } = await daemonRequest<{ play: any }>(s.childPort, s.token, "POST", "/play", request, 60_000);
        if (!play?.result?.ok) return play;
        // The play session's check comes once its plugin loads, seconds after the game's scripts
        const deadline = Date.now() + 60_000;
        let state = play;
        while (!state.verify && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 300));
          const latest = (await daemonRequest<{ play: any }>(session().childPort, session().token, "GET", "/play", undefined, 5000)).play;
          if (latest && latest.id !== play.id) throw new Error("another play of this place started before this one's check came back");
          if (latest) state = latest;
        }
        return state;
      },
    };
  }

  private registry(): Registry {
    // Read on every connection: a place registered while the hub runs works at once
    return loadRegistry(this.options.registryFile);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({
      server: this.server,
      maxPayload: MAX_PAYLOAD,
      verifyClient: (info: { req: http.IncomingMessage; origin?: string }) => {
        if (!isLoopback(info.req.socket.remoteAddress)) return false;
        if (isWebOrigin(info.origin)) {
          this.log(`Refused a connection from a web page (Origin ${info.origin})`);
          return false;
        }
        return true;
      },
    });
    this.wss.on("connection", (ws, req) => {
      if (process.env.QUACK_HUB_LOG_HEADERS) {
        this.log(`Connection ${req.url} origin=${req.headers.origin ?? "(none)"} user-agent=${req.headers["user-agent"] ?? "(none)"}`);
      }
      // Before anything else: a bad frame from a client must never crash the hub
      ws.on("error", () => ws.terminate());
      try {
        this.handleConnection(ws, req);
      } catch (error) {
        this.log(`Dropped a connection: ${(error as Error).message}`);
        ws.terminate();
      }
    });
    this.wss.on("error", (error) => this.log(`WebSocket server error: ${error.message}`));
    // Before any Studio arrives: the daemons the last hub left running are this hub's now
    const replacements = await this.adoptDaemons();
    if (this.options.takeover) await this.askRunningHubToStepDown();
    await this.listenWhenFree();
    this.startedAt = Date.now();
    this.log(`Quack hub listening on ${this.options.port} (registry ${this.options.registryFile})`);
    // The Studio queues saved by the last hub: their jobs run again, their plays are adopted
    this.queues.start();
    // Daemons that need replacing are replaced now, all at once, with the hub already answering;
    // a Studio of one of those places waits in route() for its own replacement only
    for (const replacement of replacements) {
      const done = this.replaceDaemon(replacement).finally(() => this.replacing.delete(replacement.placeId));
      this.replacing.set(replacement.placeId, done);
    }
    // Known before the app asks: a place with both AIs and no choice shows it at once
    this.aiStatus().catch(() => {});
    // The findings panel of each place; a place registered or moved from a terminal shows up within 30 s
    this.auto.start();
    this.autoTimer = setInterval(() => this.auto.refresh(), 30_000);
    this.autoTimer.unref();
    this.errorsWatch.start();
  }

  /** The hub on this port leaves its daemons (already adopted by this one) and closes its port */
  private async askRunningHubToStepDown(): Promise<void> {
    await new Promise<void>((resolve) => {
      const body = JSON.stringify({ handoff: true });
      const req = http.request(
        { host: "127.0.0.1", port: this.options.port, method: "POST", path: "/api/shutdown", timeout: 3000, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (res) => {
          res.resume();
          res.on("end", resolve);
          res.on("error", () => resolve());
        },
      );
      // None running, or it would not answer: the port tells (listenWhenFree)
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve());
      req.end(body);
    });
  }

  /** Listens on the hub port; while another hub still holds it, tries again every 5 ms */
  private async listenWhenFree(): Promise<void> {
    const deadline = Date.now() + (this.options.takeover ? 15_000 : 0);
    for (;;) {
      try {
        await new Promise<void>((resolve, reject) => {
          // Each try removes both of its listeners, so thousands of tries leave none behind
          const onListening = () => {
            this.server!.off("error", onError);
            resolve();
          };
          const onError = (error: Error) => {
            this.server!.off("listening", onListening);
            reject(error);
          };
          this.server!.once("error", onError);
          this.server!.once("listening", onListening);
          this.server!.listen(this.options.port);
        });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() > deadline) throw error;
        await new Promise((r) => setTimeout(r, 5));
      }
    }
  }

  /**
   * Stops the hub. With `handoff` (a restart, an update) its daemons keep running, and a Studio
   * connected to one directly keeps syncing; the next hub adopts them. Without it they stop too.
   */
  async stop(options: { handoff?: boolean; replaceDaemons?: boolean } = {}): Promise<void> {
    this.stopping = true;
    this.queues.stop();
    this.approvals.close();
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.auto.stop();
    this.tests.stop();
    this.analysis.stop();
    this.errorsWatch.stop();
    // A start or replacement already under way finishes first, so its daemon is in the list below
    await Promise.allSettled([...this.replacing.values()]);
    await Promise.allSettled([...this.starting.values()]);
    // A daemon still coming up is listening (adoptable) before the hub leaves, or was stopped
    await Promise.allSettled([...this.sessions.values()].map((s) => s.ready));
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    for (const session of this.sessions.values()) {
      if (session.statusTimer) clearInterval(session.statusTimer);
      if (!options.handoff) session.daemon.kill();
      else if (session.daemon instanceof AdoptedDaemon) session.daemon.release();
      if (options.handoff && options.replaceDaemons) {
        const lock = readHubLock(session.folder);
        if (lock && lock.daemonPid === session.daemon.pid) writeHubLock(session.folder, { ...lock, replace: true });
      }
    }
    if (options.handoff && this.sessions.size > 0) this.log(`Leaving ${this.sessions.size} daemon(s) running for the next hub`);
    this.sessions.clear();
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
    // Drop idle keep-alive sockets immediately so takeover/shutdown never stalls 5 s on keepAliveTimeout
    this.server?.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  /**
   * Takes over the daemons a previous hub on this port left running: alive, answering /status
   * with the token from its lock, for the same folder. One built from other code is stopped
   * instead (its Studio reconnects and gets a new one). Anything doubtful is left alone.
   */
  private async adoptDaemons(): Promise<Replacement[]> {
    const want = this.options.daemonBuild ?? "dist";
    // Those to replace are returned and replaced once the hub listens (replaceDaemon)
    const replacements: Replacement[] = [];
    const entries = Object.entries(this.registry().places);
    // A legacy registry can list two places for one folder: adopt/replace each daemon once
    const claimedDaemons = new Set<number>();
    const claimedFolders = new Set<string>();
    await Promise.all(entries.map(async ([placeId, entry]) => {
      const lock = readHubLock(entry.folder);
      if (!lock?.token || lock.hubPort !== this.options.port) return;
      if (lock.placeId && lock.placeId !== placeId) return;
      const key = folderKey(entry.folder);
      if (claimedDaemons.has(lock.daemonPid) || claimedFolders.has(key)) return;
      claimedDaemons.add(lock.daemonPid);
      claimedFolders.add(key);
      // The hub before this one is still exiting: its port was free, so it is on its way out.
      // (One in this same process, as in tests, has already stopped: this hub is starting.) A
      // takeover adopts while that hub still runs, and asks it to step down right after.
      if (lock.hubPid !== process.pid && !this.options.takeover) {
        const until = Date.now() + 3000;
        while (isAlive(lock.hubPid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
        if (isAlive(lock.hubPid)) return;
      }
      if (!isAlive(lock.daemonPid)) {
        clearHubLock(entry.folder, lock.daemonPid);
        return;
      }
      const status = await daemonRequest<DaemonStatus>(lock.daemonPort, lock.token, "GET", "/status").catch(() => undefined);
      // A pid Windows gave to another process, or another folder's daemon: not this one
      if (!status || status.pid !== lock.daemonPid || !sameFolder(status.folder, entry.folder)) return;
      const name = entry.name ?? placeId;
      if (status.build !== want || lock.replace) {
        const why = status.build !== want ? `runs other code (${status.build}, this hub ships ${want})` : "was asked to restart";
        // Adopted for now all the same: its orphan countdown stops while it waits its turn
        await daemonRequest(lock.daemonPort, lock.token, "POST", "/adopt", { hubPid: process.pid }).catch(() => undefined);
        replacements.push({ placeId, folder: entry.folder, name: entry.name, lock: lock as HubLock & { token: string }, why });
        return;
      }
      try {
        await daemonRequest(lock.daemonPort, lock.token, "POST", "/adopt", { hubPid: process.pid });
      } catch {
        return;
      }
      const daemon = new AdoptedDaemon(lock.daemonPid);
      const session: Session = {
        placeId,
        folder: entry.folder,
        name: entry.name,
        daemon,
        childPort: lock.daemonPort,
        token: lock.token,
        ready: Promise.resolve(),
        startedAt: lock.since,
        status,
        statusAt: Date.now(),
        // Known at once: `quack wait` and the app need no new sync to see this place is synced
        syncedAt: status.syncedAt ?? undefined,
        scripts: status.scripts,
        instances: status.instances,
      };
      this.sessions.set(placeId, session);
      this.watchSession(session);
      writeHubLock(entry.folder, { ...lock, placeId, hubPid: process.pid, hubPort: this.options.port });
      this.log(`Adopted the daemon for ${name} (pid ${lock.daemonPid}, port ${lock.daemonPort}${status.studio.connected ? ", Studio connected" : ""})`);
    }));

    return replacements;
  }

  /**
   * The successor starts from the old daemon's tree, and its Studio resumes on it without a
   * snapshot. If the old one cannot hand it over, it is stopped and the Studio resyncs.
   */
  private async replaceDaemon({ placeId, folder, name, lock, why }: Replacement): Promise<void> {
    this.log(`${name ?? placeId}: its daemon ${why}; replacing it`);
    // Two steps: the successor builds itself from the old daemon's tree while the old one keeps
    // syncing (~1.4 s on a 262k-instance place, measured 21/10/26), and only then the switch,
    // where the Studio waits for nothing but the changes made meanwhile
    const prepared = await daemonRequest<{ file: string }>(lock.daemonPort, lock.token, "POST", "/export", { phase: "prepare" }, 30_000).catch(() => undefined);
    if (prepared) {
      let successor: Session | undefined;
      try {
        successor = await this.sessionFor(placeId, folder, name, prepared.file, true);
        await successor.ready;
      } catch (error) {
        this.log(`${name ?? placeId}: the successor did not start (${(error as Error).message}); handing over in one step`);
        successor = undefined;
      }
      if (successor) {
        const final = await daemonRequest<{ file: string }>(lock.daemonPort, lock.token, "POST", "/export", { phase: "final", successorUrl: daemonUrl(successor) }, 30_000).catch(() => undefined);
        if (!final && isAlive(lock.daemonPid)) {
          // No last word, and the old one may still be syncing: it must be gone before the
          // successor writes, or both would. One that will not stop keeps the place.
          try {
            process.kill(lock.daemonPid);
          } catch {
            // gone meanwhile
          }
          const killBy = Date.now() + 2000;
          while (isAlive(lock.daemonPid) && Date.now() < killBy) await new Promise((r) => setTimeout(r, 25));
          if (isAlive(lock.daemonPid)) {
            this.log(`${name ?? placeId}: the old daemon would neither hand over nor stop; it keeps the place`);
            if (this.sessions.get(placeId) === successor) this.sessions.delete(placeId);
            if (successor.statusTimer) clearInterval(successor.statusTimer);
            successor.daemon.kill();
            // The folder is the old one's again: its lock, not the dropped successor's
            setTimeout(() => writeHubLock(folder, lock), 500);
            return;
          }
        }
        // Without the old one's last word, the successor goes by what changed on disk since it built
        const tookOver = await daemonRequest(successor.childPort, successor.token, "POST", "/takeover", final ? { file: final.file } : {}, 30_000).then(
          () => true,
          (error: Error) => {
            this.log(`${name ?? placeId}: the successor did not take over (${error.message})`);
            return false;
          },
        );
        if (!tookOver) {
          if (this.sessions.get(placeId) === successor) this.sessions.delete(placeId);
          if (successor.statusTimer) clearInterval(successor.statusTimer);
          successor.daemon.kill();
        }
        await this.waitForOldDaemon(lock, folder, name ?? placeId);
        return;
      }
    }
    const handed = await daemonRequest<{ file: string }>(lock.daemonPort, lock.token, "POST", "/export", {}, 30_000).catch(() => undefined);
    // Handed over: the old daemon no longer writes the folder (its watcher and Studio are gone,
    // it is only closing down), so the successor starts now; waiting cost 0.6 s (21/10/26)
    const successor = handed ? this.sessionFor(placeId, folder, name, handed.file).catch(() => undefined) : undefined;
    if (!handed) await daemonRequest(lock.daemonPort, lock.token, "POST", "/shutdown", {}).catch(() => undefined);
    await this.waitForOldDaemon(lock, folder, name ?? placeId);
    // Its Studio is reconnecting: it waits for this in route() and lands on the successor
    if (successor) await successor;
  }

  /** The replaced daemon stops on its own after handing over; one that does not is killed */
  private async waitForOldDaemon(lock: HubLock, folder: string, label: string): Promise<void> {
    const until = Date.now() + 5000;
    while (isAlive(lock.daemonPid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    if (isAlive(lock.daemonPid)) {
      try {
        process.kill(lock.daemonPid);
      } catch {
        // gone meanwhile, or not ours to kill (checked below)
      }
      const killBy = Date.now() + 2000;
      while (isAlive(lock.daemonPid) && Date.now() < killBy) await new Promise((r) => setTimeout(r, 25));
    }
    // Still alive: its lock stays, so the folder keeps counting as taken (claimFolder asks)
    if (!isAlive(lock.daemonPid)) clearHubLock(folder, lock.daemonPid);
    else this.log(`${label}: the old daemon (pid ${lock.daemonPid}) would not stop`);
  }

  /** Polls the daemon's /status (the Studio, the last sync) and forgets the session when it exits */
  private watchSession(session: Session): void {
    session.daemon.onExit((code) => {
      if (session.statusTimer) clearInterval(session.statusTimer);
      clearHubLock(session.folder, session.daemon.pid);
      if (this.sessions.get(session.placeId) === session) this.sessions.delete(session.placeId);
      this.log(`Daemon for ${session.name ?? session.placeId} exited (${code})`);
    });
    let polling = false;
    const poll = () => {
      if (polling) return;
      polling = true;
      daemonRequest<DaemonStatus>(session.childPort, session.token, "GET", "/status")
        .then(
          (status) => {
            session.status = status;
            session.statusAt = Date.now();
            if (status.syncedAt !== null) {
              session.syncedAt = status.syncedAt;
              session.scripts = status.scripts;
              session.instances = status.instances;
            }
          },
          () => {},
        )
        .finally(() => {
          polling = false;
        });
    };
    poll();
    session.statusTimer = setInterval(poll, STATUS_POLL_MS);
    session.statusTimer.unref();
  }

  /** What the app shows: one entry per running game daemon */
  listSessions(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => {
      // A Studio relayed by this hub (an older plugin), or one talking to its daemon directly
      const relayed = s.studio?.readyState === WebSocket.OPEN;
      // Quack: a daemon stuck in a loop keeps its port but answers nothing, and its last /status
      // ("connected") was shown for good (Exxo, 12/12/26: 15 min of "connected", every call refused)
      const answering = Date.now() - (s.statusAt ?? s.startedAt) < DAEMON_SILENT_MS;
      const direct = answering ? s.status?.studio : undefined;
      const activity = Math.max(s.lastActivity ?? 0, direct?.lastActivity ?? 0);
      // undefined: a daemon older than the field cannot say (the app then shows no notice)
      const plugin = relayed ? (s.studioPlugin ?? null) : direct?.connected ? direct.plugin : undefined;
      return {
        placeId: s.placeId,
        name: s.name,
        folder: s.folder,
        daemonPid: s.daemon.pid,
        daemonPort: s.childPort,
        studioConnected: relayed || direct?.connected === true,
        daemonAnswering: answering,
        studioSince: relayed ? s.studioSince : direct?.since,
        daemonSince: s.startedAt,
        instances: s.instances,
        scripts: s.scripts,
        lastActivity: activity || undefined,
        syncedAt: s.syncedAt ?? null,
        ...(plugin !== undefined ? { studioPlugin: plugin } : {}),
      };
    });
  }

  /** A place's errors of one universe for the API; a universe it does not watch is a 400 */
  private errorsView(placeId: string, universe: string | null) {
    if (universe !== null && !/^\d+$/.test(universe)) throw new ApiError(400, "universe must be a universe id");
    try {
      return this.errorsWatch.view(placeId, universe);
    } catch (error) {
      throw new ApiError(400, (error as Error).message);
    }
  }

  /**
   * Links a game to a registered one for its production errors: a place id or a roblox.com link,
   * resolved through Roblox's public endpoints (src/cloud/gameInfo.ts). Refused: text that is
   * neither, a place Roblox does not know, Roblox unreachable, the place's own experience, a game
   * already linked, and more than LINKED_MAX. Its errors are checked at once (the first check only
   * learns what is there)
   */
  private async linkGame(placeId: string, text: unknown) {
    const ref = parsePlaceRef(text);
    if (!ref) throw new ApiError(400, "game must be a place id or a roblox.com game link");
    const [info, own] = await Promise.all([this.gameInfo.get(ref), this.gameInfo.get(placeId)]);
    if (info.state === "unknown") throw new ApiError(400, `Roblox knows no place ${ref}`);
    if (info.state !== "found" || !info.universeId) throw new ApiError(503, "Roblox could not be asked which game that is; try again in a moment");
    const ownUniverse = this.errorsWatch.view(placeId).universeId ?? own.universeId;
    if (info.universeId === ownUniverse) throw new ApiError(400, "that is this game's own experience: its errors are already here");
    // From the file as it is now: a list read from a cache, or a read that failed, never overwrites the saved one
    updateLinkedGames(this.autoSettingsFile, placeId, (list) => {
      if (list.some((g) => g.universeId === info.universeId)) throw new ApiError(400, `${info.name ?? `place ${ref}`} is already linked`);
      if (list.length >= LINKED_MAX) throw new ApiError(400, `at most ${LINKED_MAX} games are linked to one`);
      return [...list, { placeId: ref, universeId: info.universeId!, name: info.name ?? `Place ${ref}` }];
    });
    if (this.auto.enabled("errors", placeId)) void this.errorsWatch.check(placeId, info.universeId).catch(() => {});
    return this.errorsWatch.games(placeId);
  }

  /** Everything the app's tray and window show, in one poll */
  state() {
    const registry = this.registry();
    const now = Date.now();
    for (const [id, refusal] of this.refusals) if (now - refusal.at > REFUSAL_SHOWN_MS) this.refusals.delete(id);
    const findings = this.auto.counts();
    const places = Object.entries(registry.places).map(([placeId, entry]) => {
      let merges = { today: 0, conflicts: 0 };
      try {
        const summary = readMerges(entry.folder);
        merges = { today: summary.today, conflicts: summary.conflicts.length };
      } catch {
        // an unreadable folder shows no merges
      }
      return { placeId, name: entry.name, folder: entry.folder, ...merges, ...(findings.has(placeId) ? { findings: findings.get(placeId) } : {}), ...this.errorsWatch.summary(placeId) };
    });
    for (const [id, choice] of this.pending) if (now - choice.lastSeen > PENDING_STALE_MS) this.pending.delete(id);
    return {
      build: BUNDLED_BUILD ?? "dist",
      // What this hub can do beyond syncing: clients look here before using an API. "game-info":
      // GET /api/game-info, and /api/registry taking a roblox.com link; "linked-errors": the
      // production errors of linked games (/api/production-errors/link, unlink, ?universe=). The
      // app hides what a hub left running by an older install lacks (app/ui/oldhub.js)
      capabilities: ["queue", "approvals", "publish", "analysis", "automation", "production-errors", "game-info", "linked-errors", "cloud-policy"],
      queues: this.queues.summary(),
      startedAt: this.startedAt,
      paused: this.paused,
      sessions: this.listSessions(),
      places,
      pending: [...this.pending.values()].sort((a, b) => a.since - b.since),
      // A place registered after its refusal is no longer refused
      refused: [...this.refusals.values()].filter((r) => !registry.places[r.placeId]).sort((a, b) => b.at - a.at),
      ai: this.aiSummaryFresh(now),
      // Writes waiting for the user's answer in the app (GET /api/approvals has them)
      approvals: this.approvals.list().length,
    };
  }

  /**
   * The last AI check, with a new one started in the background once it is five minutes old: a
   * CLI installed later, or a choice made in the other hub's app (same file), shows up on its own
   */
  private aiSummaryFresh(now: number): Effective | undefined {
    if (now - this.aiCheckedAt > 5 * 60_000) {
      this.aiCheckedAt = now;
      this.aiStatus().catch(() => {});
    }
    return this.aiSummary;
  }

  /** The AI merge: what this machine has, what the user set, and what a merge would use */
  async aiStatus(force = false) {
    this.aiCheckedAt = Date.now();
    const file = this.options.configFile ?? getUserConfigPath();
    const settings = readMergeSettings(file);
    const detected = await (this.options.detectAi ?? detectAiCached)(settings, force);
    const effective = resolveAi(settings, detected);
    this.aiSummary = effective;
    this.aiLastUsable = usable(detected);
    // The models the app offers for each; codexModel "" is Codex's own default
    const withModels = {
      claude: { ...detected.claude, models: [...CLAUDE_MODELS] },
      codex: { ...detected.codex, models: (this.options.codexModels ?? codexModels)() },
    };
    const shown = { ai: settings.ai, provider: settings.provider, model: settings.model, codexModel: settings.codexModel };
    return { detected: withModels, usable: usable(detected), settings: shown, effective, file };
  }

  /** Paused: every daemon stops and every Studio is turned away until resumed */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.log(paused ? "Paused: daemons stopped, Studios refused" : "Resumed");
    if (!paused) return;
    for (const session of this.sessions.values()) {
      if (session.statusTimer) clearInterval(session.statusTimer);
      session.studio?.close();
      session.daemon.kill();
    }
    this.sessions.clear();
  }

  /**
   * The live session `quackdev play` goes through. Whether a Studio is synced is the daemon's to
   * say: a Studio sent to its daemon directly is not one the hub relays
   */
  private playSession(placeId: string | null): Session {
    this.folderOf(placeId);
    const session = this.sessions.get(placeId!);
    if (!session) throw new ApiError(409, `place ${placeId} has no daemon running (open it in Studio first)`);
    return session;
  }

  private folderOf(placeId: string | null): string {
    const entry = placeId ? this.registry().places[placeId] : undefined;
    if (!entry) throw new ApiError(404, `place ${placeId} is not registered`);
    return entry.folder;
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    // The app is the only HTTP client. A browser page on this machine can reach localhost too,
    // so a web Origin is refused here as on the WebSocket, and a POST must be JSON: a page
    // cannot send that without a preflight, which this server never answers
    // A same-origin GET carries no Origin, so a page whose own name was rebound to 127.0.0.1
    // (DNS rebinding) would pass that check: the Host it sends still names its own site
    if (!isLoopback(req.socket.remoteAddress) || isWebOrigin(req.headers.origin) || !isLoopbackHost(req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    const send = (status: number, body: unknown) => {
      if (res.headersSent) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      send(400, { error: "bad request target" });
      return;
    }
    const fail = (error: unknown) => {
      if (error instanceof ApiError || error instanceof QueueError) send(error.status, { error: error.message });
      else {
        this.log(`API ${url.pathname} failed: ${(error as Error).message}`);
        send(500, { error: (error as Error).message });
      }
    };

    if (req.method === "GET") {
      try {
        const q = url.searchParams;
        switch (url.pathname) {
          case "/api/sessions":
            return send(200, { sessions: this.listSessions() });
          case "/api/state":
            // The app's own poll: an app is there to ask the user, no need to start one
            if (req.headers[APP_HEADER] === "1") this.approvals.sawApp();
            return send(200, this.state());
          case "/api/cloud-policy":
            // Open: the choices and the writes they let through hold no secret
            this.cloudPolicy.view().then((view) => send(200, view), fail);
            return;
          case "/api/approvals":
            // Open: a question holds only what its asker sent. `answerable`: the token sent
            // with this call is this hub's (the app learns whether its answers will count)
            return send(200, { approvals: this.approvals.list(), tokenSet: this.approvals.hasToken(), answerable: this.approvals.tokenMatches(req.headers[APPROVAL_TOKEN_HEADER]) });
          case "/api/log": {
            const from = q.get("from");
            const offset = from === null ? undefined : Number(from);
            if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0)) throw new ApiError(400, "bad from");
            return send(200, readLogChunk(this.folderOf(q.get("placeId")), offset, q.get("ansi") === "1"));
          }
          case "/api/merges":
            return send(200, readMerges(this.folderOf(q.get("placeId"))));
          case "/api/setup-candidates": {
            // Folders already stamped with the place, under the roots the app names plus the
            // folders that hold registered games; and where a new one would go
            const placeId = q.get("placeId") ?? "";
            if (!/^\d+$/.test(placeId)) throw new ApiError(400, "placeId must be a place id");
            const roots = q.getAll("root").filter((r) => path.isAbsolute(r));
            for (const entry of Object.values(this.registry().places)) roots.push(path.dirname(entry.folder));
            const name = q.get("name") ?? undefined;
            return send(200, { existing: findStampedFolders(placeId, roots), folderName: folderNameFor(name, placeId) });
          }
          case "/api/folder-place": {
            // Whose folder it is already: the app asks before a registration moves it
            const placeId = parsePlaceRef(q.get("placeId"));
            const folder = q.get("folder") ?? "";
            if (!placeId) throw new ApiError(400, "placeId must be a place id or a roblox.com game link");
            if (!path.isAbsolute(folder)) throw new ApiError(400, "folder must be an absolute path");
            return send(200, { others: this.otherPlacesOf(folder, placeId) });
          }
          case "/api/conflict":
            return send(200, readConflict(this.folderOf(q.get("placeId")), q.get("id") ?? ""));
          case "/api/ai":
            this.aiStatus(q.get("refresh") === "1").then((status) => send(200, status), fail);
            return;
          case "/api/play": {
            const session = this.playSession(q.get("placeId"));
            daemonRequest<{ play: unknown }>(session.childPort, session.token, "GET", "/play").then((answer) => send(200, answer), fail);
            return;
          }
          case "/api/queue":
          case "/api/queue/job":
          case "/api/queue/settings":
            return send(200, this.queues.handleGet(url.pathname, q));
          case "/api/automation":
            return send(200, this.automationView());
          case "/api/analysis": {
            const placeId = q.get("placeId");
            this.folderOf(placeId);
            return send(200, this.auto.panel(placeId!));
          }
          case "/api/game-info": {
            // A place id or a pasted roblox.com link; no Open Cloud key (src/cloud/gameInfo.ts)
            const placeId = parsePlaceRef(q.get("placeId"));
            if (!placeId) throw new ApiError(400, "placeId must be a place id or a roblox.com game link");
            this.gameInfo.get(placeId).then((info) => send(200, info), fail);
            return;
          }
          case "/api/production-errors": {
            // universe: one of the place's linked games (left out: the place's own experience)
            const placeId = q.get("placeId");
            this.folderOf(placeId);
            return send(200, this.errorsView(placeId!, q.get("universe")));
          }
          case "/api/unsynced": {
            const session = this.playSession(q.get("placeId"));
            daemonRequest<{ files: string[] }>(session.childPort, session.token, "GET", "/unsynced").then((answer) => send(200, answer), fail);
            return;
          }
        }
      } catch (error) {
        return fail(error);
      }
      return send(404, { error: "not found" });
    }

    if (req.method === "POST") {
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        send(415, { error: "send JSON" });
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      // A Studio tool call carries Luau code
      // A cloud call can carry a player's whole save
      // and the pre-commit check, the staged text of its scripts
      const maxBody = url.pathname === "/api/studio" || url.pathname === "/api/queue/submit" || url.pathname === "/api/cloud" || url.pathname === "/api/analyze" ? STUDIO_BODY_BYTES : MAX_BODY_BYTES;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBody) {
          send(413, { error: "too large" });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("error", () => res.destroy());
      req.on("end", () => {
        if (size > maxBody) return;
        try {
          let body: any;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          } catch {
            throw new ApiError(400, "body is not JSON");
          }
          if (!body || typeof body !== "object") throw new ApiError(400, "body must be an object");
          if (url.pathname === "/api/approvals/answer") {
            // Only the app answers: any local program can call this API, so the answer carries
            // the token the app gave this hub on its stdin
            if (!this.approvals.tokenMatches(req.headers[APPROVAL_TOKEN_HEADER])) throw new ApiError(403, "only Quack's app answers a write");
            if (typeof body.id !== "string") throw new ApiError(400, "id is required");
            if (typeof body.approve !== "boolean") throw new ApiError(400, "approve must be true or false");
            if (!this.approvals.answer(body.id, body.approve)) throw new ApiError(404, "that write is no longer waiting");
            this.log(`Approval ${body.id}: ${body.approve ? "accepted" : "refused"} in the app`);
            return send(200, { ok: true });
          }
          if (url.pathname === "/api/cloud-policy") {
            // Only the app changes which writes skip the user's Accept: the same token as an answer
            // A save that does not land says why in the log: the app's toast is gone by the time anyone looks
            if (!this.approvals.tokenMatches(req.headers[APPROVAL_TOKEN_HEADER])) {
              this.log(`Cloud write policy not saved: the request did not carry the app's token (${req.headers[APPROVAL_TOKEN_HEADER] ? "another token" : "no token"})`);
              throw new ApiError(403, "only Quack's app changes the cloud write policy");
            }
            this.cloudPolicy.save(body.policy).then(
              () => this.cloudPolicy.view().then((view) => send(200, view)),
              (error) => {
                this.log(`Cloud write policy not saved: ${(error as Error).message}`);
                return error instanceof RobloxError ? send(400, { error: error.message }) : fail(error);
              },
            );
            return;
          }
          if (url.pathname === "/api/shutdown" && this.options.onShutdownRequest) {
            const handoff = body.handoff === true;
            const replaceDaemons = handoff && body.replaceDaemons === true;
            this.log(
              !handoff ? "Shutdown requested by the app"
              : replaceDaemons ? "Restart requested with the daemons: the next hub replaces them"
              : "Restart requested: the daemons keep running for the next hub",
            );
            res.once("finish", () => this.options.onShutdownRequest?.({ handoff, replaceDaemons }));
            send(200, { ok: true });
            return;
          }
          if (url.pathname === "/api/ai") {
            // Checked first, so a choice right after start is held to what is really here
            const checked = this.aiLastUsable ? Promise.resolve() : this.aiStatus();
            checked.then(() => this.setAi(body)).then(() => this.aiStatus()).then((status) => send(200, status), fail);
            return;
          }
          if (url.pathname.startsWith("/api/queue")) {
            const answer = this.queues.handlePost(url.pathname, body);
            if (answer instanceof Promise) return void answer.then((value) => send(200, value), fail);
            return send(200, answer);
          }
          if (url.pathname === "/api/cloud") {
            // One named Open Cloud operation, run with the key only this process holds; a
            // Roblox refusal or a pending upload is an answer, not a hub failure
            if (typeof body.op !== "string") throw new ApiError(400, "op is required");
            const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
            runCloudOp(this.cloud, body.op, args).then(
              (result) => send(200, { result }),
              (error) => {
                // Roblox's status, retry-after and limit headers go along: the CLI tells a 504 from a 429
                if (error instanceof RobloxError) send(200, { error: error.message, ...(error.pending ? { pending: true } : {}), ...httpDetail(error) });
                else fail(error);
              },
            );
            return;
          }
          if (url.pathname === "/api/analyze") {
            // An AI client's hook after an edit (review.ts), or the pre-commit check: the files'
            // findings, from the resident analysis. Read-only, like `quack analyze`
            const files: unknown[] = Array.isArray(body.files) ? body.files : [];
            if (!files.length || files.length > 200 || files.some((f) => typeof f !== "string" || !path.isAbsolute(f))) throw new ApiError(400, "files must be absolute paths");
            const feature = body.feature === "precommit" ? "precommit" : "review";
            // The pre-commit check sends the place as the commit holds it: the index's text of each
            // script that differs on disk (the commit's files and their dependencies), and the
            // untracked scripts, which the commit does not have
            const script = (f: unknown): f is string => typeof f === "string" && path.isAbsolute(f) && /\.luau?$/i.test(f);
            let texts: Record<string, string> | undefined;
            if (body.texts !== undefined) {
              if (!body.texts || typeof body.texts !== "object" || Array.isArray(body.texts)) throw new ApiError(400, "texts must map a script to its text");
              texts = {};
              for (const [f, t] of Object.entries(body.texts as Record<string, unknown>)) {
                if (typeof t !== "string" || !script(f)) throw new ApiError(400, "texts must map a script's absolute path to its text");
                texts[f] = t;
              }
            }
            const absent: unknown[] | undefined = body.absent === undefined ? undefined : Array.isArray(body.absent) ? body.absent : [null];
            if (absent && !absent.every(script)) throw new ApiError(400, "absent must list scripts' absolute paths");
            // the review hook names its edit: that edit's specs stop holding the answer once this one is out
            const edit = typeof body.edit === "string" && body.edit.length <= 100 ? body.edit : undefined;
            this.auto
              .review(files as string[], feature, texts, absent as string[] | undefined)
              .then((answer) => send(200, answer), fail)
              .finally(() => {
                if (edit) this.tests.analysisEnded(edit);
              });
            return;
          }
          if (url.pathname === "/api/test") {
            // Quack Test. feature "edit": an AI client's hook after an edit (the specs the files
            // reach); "play": a play starting (every spec, a warning only); none: quack test
            const absolute = (f: unknown): f is string => typeof f === "string" && path.isAbsolute(f);
            const files: unknown[] = body.files === undefined ? [] : Array.isArray(body.files) ? body.files : [null];
            if (files.length > 200 || !files.every(absolute)) throw new ApiError(400, "files must be absolute paths");
            if (body.feature === "edit") {
              // session and edit: from a review hook that takes a late result with the session's next edit
              const id = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
              const session = id(body.session, 200);
              const edit = id(body.edit, 100);
              const open = () => !res.destroyed && !res.writableEnded && !req.socket.destroyed;
              this.tests.edited(files as string[], { ...(session ? { session } : {}), ...(edit ? { edit } : {}), open }).then((answer) => send(200, answer), fail);
              return;
            }
            if (body.feature === "play") {
              const placeId = typeof body.placeId === "string" ? body.placeId : null;
              this.folderOf(placeId);
              if (body.folder !== undefined && !absolute(body.folder)) throw new ApiError(400, "folder must be an absolute path");
              const open = () => !res.destroyed && !res.writableEnded && !req.socket.destroyed;
              this.tests.beforePlay(placeId!, body.folder as string | undefined, open).then((answer) => send(200, answer), fail);
              return;
            }
            if (!absolute(body.root)) throw new ApiError(400, "root must be the project folder's absolute path");
            const filter: unknown[] = body.filter === undefined ? [] : Array.isArray(body.filter) ? body.filter : [null];
            if (!filter.every((f) => typeof f === "string")) throw new ApiError(400, "filter must be a list of texts");
            const limit = body.testTimeout;
            if (limit !== undefined && (typeof limit !== "number" || !(limit > 0 && limit <= 600))) throw new ApiError(400, "testTimeout must be seconds, 600 at most");
            this.tests.run(body.root as string, files as string[], filter as string[], limit as number | undefined).then((report) => send(200, report), fail);
            return;
          }
          if (url.pathname === "/api/automation") {
            return send(200, this.setAutomation(body));
          }
          if (url.pathname === "/api/production-errors/dismiss" || url.pathname === "/api/production-errors/check") {
            const placeId = typeof body.placeId === "string" ? body.placeId : null;
            this.folderOf(placeId);
            const universe = body.universe === undefined || body.universe === null ? null : String(body.universe);
            this.errorsView(placeId!, universe);
            if (url.pathname.endsWith("/dismiss")) {
              this.errorsWatch.dismiss(placeId!, universe);
              return send(200, this.errorsWatch.view(placeId!, universe));
            }
            if (!this.auto.enabled("errors", placeId)) throw new ApiError(409, "the production errors alert is off for this place");
            this.errorsWatch.check(placeId!, universe).then((view) => send(200, view), fail);
            return;
          }
          if (url.pathname === "/api/production-errors/link") {
            const placeId = typeof body.placeId === "string" ? body.placeId : null;
            this.folderOf(placeId);
            this.linkGame(placeId!, body.game).then((games) => send(200, { games }), fail);
            return;
          }
          if (url.pathname === "/api/production-errors/unlink") {
            const placeId = typeof body.placeId === "string" ? body.placeId : null;
            this.folderOf(placeId);
            const universe = typeof body.universe === "string" && /^\d+$/.test(body.universe) ? body.universe : null;
            if (!universe) throw new ApiError(400, "universe must be a universe id");
            updateLinkedGames(this.autoSettingsFile, placeId!, (list) => list.filter((g) => g.universeId !== universe));
            this.errorsWatch.forget(placeId!, universe);
            return send(200, { games: this.errorsWatch.games(placeId!) });
          }
          if (url.pathname === "/api/analysis/run") {
            const placeId = typeof body.placeId === "string" ? body.placeId : null;
            this.folderOf(placeId);
            this.auto.rerun(placeId!);
            return send(200, { ok: true });
          }
          if (url.pathname === "/api/unsynced") {
            const session = this.playSession(typeof body.placeId === "string" ? body.placeId : null);
            daemonRequest<{ files: string[] }>(session.childPort, session.token, "POST", "/unsynced", {}).then((answer) => send(200, answer), fail);
            return;
          }
          if (url.pathname === "/api/studio") {
            // Quack: one Studio tool call (eval, exec, playtest, screenshot, logs, key, device),
            // answered by the place's daemon once Studio has
            const session = this.playSession(typeof body.placeId === "string" ? body.placeId : null);
            if (typeof body.tool !== "string") throw new ApiError(400, "tool is required");
            const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
            // The daemon's own timeout answers first; this one only covers a daemon that hangs
            const waitMs = Math.min(Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : 60_000, 600_000) + 30_000;
            daemonRequest<{ result: unknown }>(session.childPort, session.token, "POST", "/studio", { tool: body.tool, args }, waitMs).then(
              (answer) => send(200, answer),
              fail,
            );
            return;
          }
          if (url.pathname === "/api/play") {
            // Quack: `quackdev play`. The daemon answers once the swap is over (~2 s)
            const session = this.playSession(typeof body.placeId === "string" ? body.placeId : null);
            // One worktree (`worktree`), or several in one play (`worktrees`, 08/11/26)
            const list: unknown[] = Array.isArray(body.worktrees) ? body.worktrees : [body.worktree];
            if (list.length === 0 || list.some((w) => typeof w !== "string" || !path.isAbsolute(w))) throw new ApiError(400, "worktree must be an absolute path");
            const worktrees = (list as string[]).map((w) => path.resolve(w));
            this.log(`${session.name ?? session.placeId}: play of ${worktrees.join(", ")}`);
            const request = Array.isArray(body.worktrees) ? { worktree: worktrees[0], worktrees } : { worktree: worktrees[0] };
            daemonRequest<{ play: unknown }>(session.childPort, session.token, "POST", "/play", request, 60_000).then(
              (answer) => send(200, answer),
              fail,
            );
            return;
          }
          const pending = this.handlePost(url.pathname, body);
          if (pending) return void pending.then(() => send(200, { ok: true }), fail);
          send(200, { ok: true });
        } catch (error) {
          fail(error);
        }
      });
      return;
    }
    send(405, { error: "method not allowed" });
  }

  /**
   * Turns the AI merge on or off, picks Claude or Codex, and the model of each. Only what this
   * machine can run: turning it on with nothing installed, or picking a CLI that is not here, is
   * refused. The file is shared by every game and both hubs, so every daemon follows at its next
   * merge.
   */
  private setAi(body: Record<string, unknown>): void {
    const file = this.options.configFile ?? getUserConfigPath();
    const known = ["ai", "provider", "model", "codexModel"];
    const keys = Object.keys(body);
    if (!keys.length || keys.some((k) => !known.includes(k))) throw new ApiError(400, `send one or more of ${known.join(", ")}`);
    const patch: { ai?: boolean; provider?: "claude" | "codex"; model?: string; codexModel?: string } = {};
    // Checked here: the file's reader turns a bad name into the default without a word
    if (body.model !== undefined) {
      if (!isModelName(body.model)) throw new ApiError(400, "model must be a model name (letters, digits, . : _ -)");
      patch.model = body.model;
    }
    if (body.codexModel !== undefined) {
      if (body.codexModel !== "" && !isModelName(body.codexModel)) throw new ApiError(400, "codexModel must be a model name, or empty for Codex's default");
      patch.codexModel = body.codexModel;
    }
    if (body.ai !== undefined) {
      if (typeof body.ai !== "boolean") throw new ApiError(400, "ai must be true or false");
      patch.ai = body.ai;
    }
    if (body.provider !== undefined) {
      if (body.provider !== "claude" && body.provider !== "codex") throw new ApiError(400, "provider must be claude or codex");
      patch.provider = body.provider;
    }
    const last = this.aiLastUsable;
    if (patch.ai === true && last && last.length === 0) throw new ApiError(409, "no AI here: install Claude Code or Codex and log in");
    if (patch.provider && last && !last.includes(patch.provider)) throw new ApiError(409, `${patch.provider} is not installed or not logged in here`);
    writeMergeSettings(patch, file);
    const models = [patch.model !== undefined ? `model ${patch.model}` : "", patch.codexModel !== undefined ? `codex model ${patch.codexModel || "default"}` : ""];
    this.log(`AI merge: ${[patch.ai === undefined ? "" : patch.ai ? "on" : "off", patch.provider ?? "", ...models].filter(Boolean).join(" ")}`);
  }

  /** The automation settings and what each registered place gets from them */
  private automationView() {
    const settings = this.auto.settings();
    const places: Record<string, Record<AutoFeature, boolean>> = {};
    for (const id of Object.keys(this.registry().places)) {
      places[id] = Object.fromEntries(AUTO_FEATURES.map((f) => [f, this.auto.enabled(f, id)])) as Record<AutoFeature, boolean>;
    }
    return { features: AUTO_FEATURES, settings, effective: places, precommitHooks: this.auto.hookStatus() };
  }

  /** { global: { panel: false } } or { placeId, values: { panel: true | false | null } } */
  private setAutomation(body: Record<string, unknown>) {
    const patch: AutoPatch = {};
    const pick = (value: unknown, allowNull: boolean) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "values must be an object");
      const out: Record<string, boolean | null> = {};
      for (const [k, v] of Object.entries(value)) {
        if (!(AUTO_FEATURES as readonly string[]).includes(k)) throw new ApiError(400, `unknown feature ${k}`);
        if (typeof v !== "boolean" && !(allowNull && v === null)) throw new ApiError(400, `${k} must be true or false${allowNull ? " or null" : ""}`);
        out[k] = v;
      }
      return out;
    };
    if (body.global !== undefined) patch.global = pick(body.global, false) as Partial<Record<AutoFeature, boolean>>;
    if (body.placeId !== undefined) {
      if (typeof body.placeId !== "string" || !this.registry().places[body.placeId]) throw new ApiError(404, `place ${String(body.placeId)} is not registered`);
      patch.place = { placeId: body.placeId, values: pick(body.values, true) };
    }
    if (!patch.global && !patch.place) throw new ApiError(400, "send global or placeId with values");
    this.auto.setSettings(patch);
    return this.automationView();
  }

  /**
   * The places other than `placeId` a folder belongs to: the one stamped in its sourcemap (it stays
   * after that place leaves Quack), and any registered on it. A folder syncs one place: the daemon
   * refuses every other.
   */
  private otherPlacesOf(folder: string, placeId: string): { placeId: string; name?: string }[] {
    const { places } = this.registry();
    const ids = new Set(Object.keys(places).filter((id) => sameFolder(places[id].folder, folder)));
    const stamp = stampedPlace(folder);
    if (stamp) ids.add(stamp);
    ids.delete(placeId);
    return [...ids].map((id) => ({ placeId: id, ...(places[id]?.name ? { name: places[id].name } : {}) }));
  }

  /** Takes a place out of the registry and stops its daemon, which must not serve its folder any more */
  private unregister(placeId: string): Session | undefined {
    const registry = this.registry();
    delete registry.places[placeId];
    saveRegistry(this.options.registryFile, registry);
    const session = this.sessions.get(placeId);
    if (session) {
      this.sessions.delete(placeId);
      if (session.statusTimer) clearInterval(session.statusTimer);
      session.studio?.close();
      session.daemon.kill();
    }
    this.log(`Unregistered ${placeId}`);
    return session;
  }

  /**
   * Hands a folder from the places it had to `placeId`. The stamp changes only once their daemons
   * are gone (a last sourcemap write would put the old id back), and the new place is registered
   * after it: its Studio retries on its own and must not find the old stamp.
   */
  private async moveFolder(folder: string, placeId: string, others: { placeId: string }[]): Promise<void> {
    // Wait for any in-flight start/replacement of the old places before checking/killing their daemons
    await Promise.allSettled(others.flatMap((o) => [this.replacing.get(o.placeId), this.starting.get(o.placeId)].filter(Boolean)));
    const { places } = this.registry();
    const serving = new Set([...this.sessions.values()].filter((s) => sameFolder(s.folder, folder)).map((s) => s.daemon.pid));
    const owner = await folderOwner(folder, process.pid).catch(() => undefined);
    if (owner && !serving.has(owner.pid)) {
      throw new ApiError(409, `another Quack (pid ${owner.pid}, port ${owner.port}) is syncing ${folder}: stop it there first`);
    }
    const stopping = others.filter((o) => places[o.placeId]).map((o) => this.unregister(o.placeId)?.daemon.pid);
    const until = Date.now() + 3000;
    // The process itself: a handle that was told to stop already says it is not alive
    while (stopping.some((pid) => pid !== undefined && isAlive(pid))) {
      if (Date.now() > until) throw new ApiError(500, `the daemon of ${folder} did not stop; the folder was not moved`);
      await new Promise((r) => setTimeout(r, 25));
    }
    restampPlace(folder, placeId);
    this.log(`Moved ${folder} from ${others.map((o) => o.placeId).join(", ")} to ${placeId}`);
  }

  private register(placeId: string, folder: string, name: string | undefined): void {
    const registry = this.registry();
    registry.places[placeId] = { folder: path.resolve(folder), ...(name ? { name } : {}) };
    saveRegistry(this.options.registryFile, registry);
    this.refusals.delete(placeId);
    // Registered: its setup request is answered
    this.pending.delete(`setup:${placeId}`);
    this.log(`Registered ${name ?? placeId} -> ${folder}`);
    // its panel, and its pre-commit hook (refresh sees the registry changed)
    this.auto.refresh();
    // Moved to another folder while syncing: its daemon must not keep writing the old one.
    // Its Studio, talking to that daemon directly, reconnects and lands on the new folder.
    const running = this.sessions.get(placeId);
    if (running && !sameFolder(running.folder, folder)) {
      this.sessions.delete(placeId);
      if (running.statusTimer) clearInterval(running.statusTimer);
      running.studio?.close();
      running.daemon.kill();
      this.log(`${name ?? placeId}: stopped its daemon for ${running.folder}`);
    }
  }

  private handlePost(pathname: string, body: Record<string, unknown>): void | Promise<void> {
    switch (pathname) {
      case "/api/pause":
        if (typeof body.paused !== "boolean") throw new ApiError(400, "paused must be true or false");
        this.setPaused(body.paused);
        return;
      case "/api/conflict/resolve": {
        if (body.action !== "useDisk" && body.action !== "keep") throw new ApiError(400, "action must be useDisk or keep");
        if (typeof body.id !== "string") throw new ApiError(400, "id is required");
        resolveConflict(this.folderOf(typeof body.placeId === "string" ? body.placeId : null), body.id, body.action);
        return;
      }
      case "/api/registry": {
        const { folder, name } = body;
        // A pasted roblox.com link registers its place, the same as the id
        const placeId = parsePlaceRef(body.placeId);
        if (!placeId) throw new ApiError(400, "placeId must be a place id or a roblox.com game link");
        if (typeof folder !== "string" || !path.isAbsolute(folder)) throw new ApiError(400, "folder must be an absolute path");
        if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new ApiError(400, `folder ${folder} does not exist`);
        if (name !== undefined && typeof name !== "string") throw new ApiError(400, "name must be text");
        const others = this.otherPlacesOf(folder, placeId);
        if (others.length && body.move !== true) {
          const whose = others.map((o) => (o.name ? `${o.name} (${o.placeId})` : `place ${o.placeId}`)).join(", ");
          throw new ApiError(409, `${folder} holds the files of ${whose}. Moving it to place ${placeId} makes the first sync replace them with that place's scripts and delete the ones it does not have. To do that, confirm it in Quack's Settings or run register with --move`);
        }
        if (others.length) return this.moveFolder(folder, placeId, others).then(() => this.register(placeId, folder, name));
        this.register(placeId, folder, name);
        return;
      }
      case "/api/choice": {
        if (typeof body.id !== "string") throw new ApiError(400, "id is required");
        if (body.decision !== "continue" && body.decision !== "cancel") throw new ApiError(400, "decision must be continue or cancel");
        const choice = this.pending.get(body.id);
        if (!choice) throw new ApiError(404, "no such choice waiting");
        this.pending.delete(body.id);
        const now = Date.now();
        if (this.decisions.size > 64) {
          for (const [k, d] of this.decisions) {
            if (now - d.at > (d.decision === "continue" ? CONTINUE_VALID_MS : CANCEL_VALID_MS)) this.decisions.delete(k);
          }
        }
        this.decisions.set(body.id, { decision: body.decision, at: now });
        this.log(`${choice.placeName ?? choice.placeId}: ${body.decision === "continue" ? "take over" : "keep the other connection"} (${choice.kind})`);
        return;
      }
      case "/api/rename": {
        // Only the name: the folder and the running daemon stay as they are
        if (typeof body.placeId !== "string") throw new ApiError(400, "placeId is required");
        if (typeof body.name !== "string") throw new ApiError(400, "name must be text");
        const name = body.name.trim();
        if (!name) throw new ApiError(400, "name must not be empty");
        if (name.length > PLACE_NAME_MAX) throw new ApiError(400, `name must be at most ${PLACE_NAME_MAX} characters`);
        const registry = this.registry();
        const entry = registry.places[body.placeId];
        if (!entry) throw new ApiError(404, `place ${body.placeId} is not registered`);
        const before = entry.name ?? body.placeId;
        entry.name = name;
        saveRegistry(this.options.registryFile, registry);
        const session = this.sessions.get(body.placeId);
        if (session) session.name = name;
        this.log(`Renamed ${before} -> ${name}`);
        return;
      }
      case "/api/unregister": {
        if (typeof body.placeId !== "string") throw new ApiError(400, "placeId is required");
        this.unregister(body.placeId);
        // its panel, and its pre-commit hook (refresh sees the registry changed)
        this.auto.refresh();
        return;
      }
    }
    throw new ApiError(404, "not found");
  }

  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      ws.terminate();
      return;
    }
    if (url.pathname === "/studio-output") {
      this.relayOutput(ws, url.searchParams.get("placeId") ?? "");
      return;
    }

    // Everything the Studio sends is held, in order, until its daemon is ready; that covers the
    // wait for the handshake and the wait for the daemon to start
    const held: RawData[] = [];
    let heldBytes = 0;
    let upstream: WebSocket | undefined;
    let routed = false;

    const deadline = setTimeout(() => {
      if (!routed) ws.terminate();
    }, this.options.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS);
    ws.on("close", () => clearTimeout(deadline));

    ws.on("message", (data) => {
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        sendBounded(upstream, data, ws);
        return;
      }
      held.push(data);
      heldBytes += rawLength(data);
      if (heldBytes > (routed ? MAX_QUEUED_BYTES : HANDSHAKE_MAX_BYTES)) {
        ws.terminate();
        return;
      }
      if (routed) return;

      let message: { type?: string; placeId?: unknown; placeName?: unknown; session?: unknown; explicit?: unknown; setup?: unknown; redirect?: unknown; plugin?: unknown } | undefined;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (message?.type !== "handshakeStudio") return;
      routed = true;
      clearTimeout(deadline);
      const handshake: Handshake = {
        placeId: typeof message.placeId === "number" ? String(message.placeId) : "",
        placeName: typeof message.placeName === "string" ? message.placeName.slice(0, 200) : undefined,
        session: typeof message.session === "string" && message.session.length <= 100 ? message.session : undefined,
        explicit: message.explicit === true,
        setup: message.setup === true,
        redirect: message.redirect === true,
        plugin: pluginStamp(message.plugin),
      };
      void this.route(ws, handshake, held, (socket) => (upstream = socket)).catch((error) => {
        this.log(`Routing failed: ${(error as Error).message}`);
        ws.terminate();
      });
    });
  }

  private refuse(ws: WebSocket, placeId: string, placeName: string | undefined, why: string, plugin?: string): void {
    // Auto-connect retries every few seconds: log a refused place once a minute, not every time
    const now = Date.now();
    if (this.refusals.size > 200) this.refusals.clear();
    this.refusals.set(placeId, { placeId, placeName, why, at: now, plugin: plugin ?? null });
    if (this.refusedLogged.size > 200) {
      for (const [id, at] of this.refusedLogged) if (now - at > 60_000) this.refusedLogged.delete(id);
      if (this.refusedLogged.size > 200) this.refusedLogged.clear();
    }
    const last = this.refusedLogged.get(placeId) ?? 0;
    if (now - last > 60_000) {
      this.log(`Refused ${placeName ?? "a place"} (${placeId || "no place id"}): ${why}`);
      this.refusedLogged.set(placeId, now);
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "error", message: `Quack hub: ${why}` }));
    ws.send(JSON.stringify({ type: "daemonDisconnect" }), () => ws.close());
  }

  /** Refused for good: the plugin stops retrying (daemonBusy) and shows `why` */
  private refuseQuietly(ws: WebSocket, why: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "daemonBusy", message: `Quack hub: ${why}` }), () => ws.close());
  }

  /** Records or refreshes a choice for the app; the Studio is told to wait and retries */
  private ask(ws: WebSocket, choice: Omit<PendingChoice, "since" | "lastSeen">, why: string): void {
    const now = Date.now();
    const existing = this.pending.get(choice.id);
    if (!existing) this.log(`${choice.placeName ?? choice.placeId}: waiting for a choice in the app (${choice.kind})`);
    this.pending.set(choice.id, { ...choice, since: existing?.since ?? now, lastSeen: now });
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "error", message: `Quack hub: ${why}` }));
    ws.send(JSON.stringify({ type: "daemonDisconnect" }), () => ws.close());
  }

  /** The user's choice for a pending id, if one is still valid; "continue" is used up here */
  private takeDecision(id: string, explicit: boolean): "continue" | "cancel" | undefined {
    const found = this.decisions.get(id);
    if (!found) return undefined;
    const age = Date.now() - found.at;
    if (found.decision === "continue") {
      this.decisions.delete(id);
      return age < CONTINUE_VALID_MS ? "continue" : undefined;
    }
    // A cancel holds until the user connects by hand, which asks again
    if (explicit || age > CANCEL_VALID_MS) {
      this.decisions.delete(id);
      return undefined;
    }
    return "cancel";
  }

  /** Before a daemon starts on a folder: another Quack syncing it is stopped only if the user says so */
  private async claimFolder(ws: WebSocket, handshake: Handshake, folder: string, name: string | undefined): Promise<boolean> {
    const { placeId, explicit } = handshake;
    const running = this.sessions.get(placeId);
    if (running && sameFolder(running.folder, folder)) return true;
    let owner: FolderOwner | undefined;
    try {
      owner = await folderOwner(folder, process.pid);
    } catch {
      owner = undefined;
    }
    if (!owner) return true;
    const id = `folder:${placeId}`;
    const decision = this.takeDecision(id, explicit);
    const label = owner.kind === "standalone" ? `a standalone Quack (pid ${owner.pid}, port ${owner.port})` : `another Quack hub (port ${owner.port})`;
    if (decision === "continue") {
      this.log(`${name ?? placeId}: stopping ${label} on ${folder}`);
      await stopOwner(folder, owner);
      return true;
    }
    if (decision === "cancel") {
      this.refuseQuietly(ws, `${folder} stays with ${label}. Connect again to choose again.`);
      return false;
    }
    this.ask(ws, { id, kind: "folderInUse", placeId, placeName: name, folder, other: { kind: owner.kind, pid: owner.pid, port: owner.port }, plugin: handshake.plugin ?? null },
      `${folder} is already synced by ${label}. Choose in the Quack app whether this Studio takes it over.`);
    return false;
  }

  /** A second Studio of a place already syncing: it takes over only if the user says so */
  private async claimStudio(ws: WebSocket, handshake: Handshake, session: Session): Promise<boolean> {
    const { placeId, explicit } = handshake;
    const sessionId = handshake.session;
    // The Studio syncing now: relayed by this hub, or connected to the daemon directly
    const relayed = session.studio?.readyState === WebSocket.OPEN ? session.studio : undefined;
    const status = relayed ? undefined : await this.refreshStatus(session);
    const direct = status?.studio.connected ? status.studio : undefined;
    const currentSession = relayed ? session.studioSession : direct?.session;
    // Old plugins send no session id: the daemon answers daemonBusy, as before
    if (!sessionId || (!relayed && !direct)) return true;
    if (currentSession === sessionId) {
      // The same plugin again while its old direct socket is still open: that one is stale
      if (direct) await this.kickDirect(session, "reconnecting.");
      return true;
    }
    if (this.displaced.has(sessionId)) {
      if (!explicit) {
        this.refuseQuietly(ws, "another Studio took this place over. Connect again to choose again.");
        return false;
      }
      this.displaced.delete(sessionId);
    }
    const id = `studio:${placeId}:${sessionId}`;
    const decision = this.takeDecision(id, explicit);
    if (decision === "cancel") {
      this.refuseQuietly(ws, "the other Studio keeps this place. Connect again to choose again.");
      return false;
    }
    if (decision !== "continue") {
      this.ask(ws, { id, kind: "secondStudio", placeId, placeName: session.name ?? handshake.placeName, folder: session.folder, other: { kind: "studio" }, plugin: handshake.plugin ?? null },
        "another Studio is syncing this place. Choose in the Quack app whether this one takes over.");
      return false;
    }
    // Take over: the old Studio is told why and stops retrying; its daemon link closes before the
    // new one opens, or the daemon would still see it and answer daemonBusy
    if (currentSession) this.displaced.add(currentSession);
    if (this.displaced.size > 200) this.displaced.clear();
    const why = "another Studio took this place over. Connect again to take it back.";
    if (relayed) {
      this.refuseQuietly(relayed, why);
      const oldUpstream = session.studioUpstream;
      oldUpstream?.close();
      const deadline = Date.now() + 3000;
      while (oldUpstream && oldUpstream.readyState !== WebSocket.CLOSED && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    } else {
      await this.kickDirect(session, why);
    }
    this.log(`${session.name ?? placeId}: a new Studio took over`);
    return true;
  }

  /**
   * The daemon's /status now, not the last poll's. A daemon that does not answer has no Studio:
   * an old "connected" kept the hub waiting 3 s to kick a socket of a daemon that had died
   * (measured 21/10/26, every daemon crash).
   */
  private async refreshStatus(session: Session): Promise<DaemonStatus | undefined> {
    try {
      session.status = await daemonRequest<DaemonStatus>(session.childPort, session.token, "GET", "/status");
      return session.status;
    } catch {
      return undefined;
    }
  }

  /** Drops the Studio connected to the daemon directly, and waits until the daemon is free */
  private async kickDirect(session: Session, why: string): Promise<void> {
    await daemonRequest(session.childPort, session.token, "POST", "/kick", { why: `Quack hub: ${why}` }).catch(() => undefined);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (await this.refreshStatus(session))?.studio.connected) await new Promise((r) => setTimeout(r, 50));
  }

  private async route(
    ws: WebSocket,
    handshake: Handshake,
    held: RawData[],
    setUpstream: (socket: WebSocket) => void,
  ): Promise<void> {
    const { placeId, placeName } = handshake;
    if (this.paused) {
      this.refuse(ws, placeId, placeName, "Quack is paused", handshake.plugin);
      return;
    }
    if (!placeId || placeId === "0") {
      this.refuse(ws, placeId, placeName, "this place is not saved to Roblox yet (no place id)", handshake.plugin);
      return;
    }
    const entry = this.registry().places[placeId];
    if (!entry) {
      // "Set up" in the plugin (or a retry while that setup is open in the app) waits for the app
      const id = `setup:${placeId}`;
      if (handshake.setup || this.pending.has(id)) {
        const decision = this.takeDecision(id, handshake.explicit);
        if (decision !== "cancel") {
          this.ask(ws, { id, kind: "setup", placeId, placeName, folder: "", other: { kind: "none" }, plugin: handshake.plugin ?? null },
            "finish setting this place up in the Quack app; it connects on its own after.");
          return;
        }
      }
      this.refuse(ws, placeId, placeName, `place ${placeId} is not registered with the hub`, handshake.plugin);
      return;
    }

    // Its daemon is handing over to a successor: the old one still holds the folder until then
    await this.replacing.get(placeId);
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!(await this.claimFolder(ws, handshake, entry.folder, entry.name ?? placeName))) return;
    if (ws.readyState !== WebSocket.OPEN) return;

    let session: Session;
    try {
      session = await this.sessionFor(placeId, entry.folder, entry.name ?? placeName);
      await session.ready;
    } catch (error) {
      this.refuse(ws, placeId, placeName, this.paused ? "Quack is paused" : `the daemon for ${entry.folder} did not start: ${(error as Error).message}`, handshake.plugin);
      return;
    }
    if (this.paused) {
      this.refuse(ws, placeId, placeName, "Quack is paused", handshake.plugin);
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!(await this.claimStudio(ws, handshake, session))) return;
    if (ws.readyState !== WebSocket.OPEN) return;
    // It died while this Studio was being routed (a crash): the Studio goes to a new one, not
    // to the port of the dead one
    if (!session.daemon.alive()) {
      try {
        session = await this.sessionFor(placeId, entry.folder, entry.name ?? placeName);
        await session.ready;
      } catch (error) {
        this.refuse(ws, placeId, placeName, `the daemon for ${entry.folder} did not start: ${(error as Error).message}`, handshake.plugin);
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
    }

    if (handshake.redirect) {
      // The plugin talks to its daemon from here on: a hub restart no longer touches that link.
      // The handshake it sent here is dropped; it sends it again to the daemon.
      held.length = 0;
      ws.send(JSON.stringify({ type: "redirect", url: daemonUrl(session) }), () => ws.close());
      this.log(`${session.name ?? placeId}: sent to its daemon directly (port ${session.childPort})`);
      return;
    }

    const upstream = new WebSocket(daemonUrl(session), { maxPayload: MAX_PAYLOAD });
    upstream.on("open", () => {
      // Flush what the Studio sent while waiting, in order, then relay directly
      for (const data of held.splice(0)) sendBounded(upstream, data, ws);
      setUpstream(upstream);
    });
    let accepted = false;
    upstream.on("message", (data) => {
      // This Studio owns the session only once its daemon acknowledges the handshake; a second
      // Studio of the same place gets daemonBusy and must not displace the first in the list
      if (!accepted) {
        try {
          if (JSON.parse(data.toString())?.type === "handshakeAck") {
            accepted = true;
            session.studio = ws;
            session.studioSince = Date.now();
            session.studioSession = handshake.session;
            session.studioPlugin = handshake.plugin ?? null;
            session.studioUpstream = upstream;
            this.log(`${session.name ?? placeId} connected -> ${session.folder}`);
          }
        } catch {
          // not JSON: relay as is
        }
      }
      if (accepted && isActivity(data)) session.lastActivity = Date.now();
      sendBounded(ws, data, upstream);
    });
    ws.on("message", (data) => {
      if (accepted && isActivity(data)) session.lastActivity = Date.now();
    });

    const closeBoth = () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close();
      if (session.studio === ws) {
        session.studio = undefined;
        session.studioSince = undefined;
        session.studioSession = undefined;
        session.studioPlugin = undefined;
        session.studioUpstream = undefined;
        this.log(`${session.name ?? placeId} disconnected (its daemon keeps running)`);
      }
    };
    ws.on("close", closeBoth);
    ws.on("error", closeBoth);
    upstream.on("close", closeBoth);
    upstream.on("error", closeBoth);
  }

  private relayOutput(ws: WebSocket, placeId: string): void {
    const session = this.sessions.get(placeId);
    if (!session) {
      ws.close();
      return;
    }
    const upstream = new WebSocket(daemonUrl(session, "/studio-output"));
    const pending: RawData[] = [];
    let pendingBytes = 0;
    ws.on("message", (data) => {
      if (upstream.readyState === WebSocket.OPEN) {
        sendBounded(upstream, data, ws);
        return;
      }
      pending.push(data);
      pendingBytes += rawLength(data);
      if (pendingBytes > HANDSHAKE_MAX_BYTES) ws.terminate();
    });
    upstream.on("open", () => {
      for (const data of pending.splice(0)) sendBounded(upstream, data, ws);
    });
    upstream.on("message", (data) => sendBounded(ws, data, upstream));
    const closeBoth = () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close();
    };
    ws.on("close", closeBoth);
    ws.on("error", closeBoth);
    upstream.on("close", closeBoth);
    upstream.on("error", closeBoth);
  }

  /** The running daemon for a place, started on first use */
  private sessionFor(placeId: string, folder: string, name?: string, seed?: string, standby = false): Promise<Session> {
    const existing = this.sessions.get(placeId);
    if (existing && existing.daemon.alive()) {
      if (sameFolder(existing.folder, folder)) {
        if (name) existing.name = name;
        return Promise.resolve(existing);
      }
      // Re-registered to another folder: the old daemon must not keep serving this place
      this.log(`${name ?? placeId} now points to ${folder}; stopping its daemon for ${existing.folder}`);
      this.sessions.delete(placeId);
      if (existing.statusTimer) clearInterval(existing.statusTimer);
      existing.daemon.kill();
    }

    const inFlight = this.starting.get(placeId);
    if (inFlight) {
      if (sameFolder(this.startingFolder.get(placeId) ?? "", folder)) return inFlight;
      // A start for the old folder is under way: let it land, then this call replaces it
      return inFlight.then(
        () => this.sessionFor(placeId, folder, name, seed, standby),
        () => this.sessionFor(placeId, folder, name, seed, standby),
      );
    }
    const startup = this.startDaemon(placeId, folder, name, seed, standby).finally(() => {
      this.starting.delete(placeId);
      this.startingFolder.delete(placeId);
    });
    this.starting.set(placeId, startup);
    this.startingFolder.set(placeId, folder);
    return startup;
  }

  private async startDaemon(placeId: string, folder: string, name?: string, seed?: string, standby = false): Promise<Session> {
    if (this.stopping) throw new Error("the hub is stopping");
    if (!fs.existsSync(folder)) throw new Error(`folder ${folder} does not exist`);
    if (this.paused) throw new Error("Quack is paused");
    const childPort = await freePort();
    if (this.stopping) throw new Error("the hub is stopping");
    // Paused while the port was being found: setPaused already stopped what was running, and
    // this start must not add a daemon after it
    if (this.paused) throw new Error("Quack is paused");
    // Unregistered (or moved to another folder) meanwhile: no daemon for a folder it left
    const entry = this.registry().places[placeId];
    if (!entry || !sameFolder(entry.folder, folder)) throw new Error(`${folder} is no longer registered for this place`);
    const quackDir = path.join(folder, ".quack");
    fs.mkdirSync(quackDir, { recursive: true });
    const logFile = path.join(quackDir, "daemon.log");
    fs.appendFileSync(logFile, `\n===== quack hub start ${new Date().toISOString()} (internal port ${childPort}) =====\n`);
    // The daemon writes its log itself: a pipe through the hub would break when the hub restarts
    const logFd = fs.openSync(logFile, "a");
    const token = randomBytes(24).toString("hex");

    let child: ChildProcess;
    try {
      // Detached: on Windows a non-detached child sits in libuv's job object and dies with the
      // hub, even on a hard kill (measured 21/10/26). This one outlives a hub restart.
      child = spawn(this.options.node ?? process.execPath, [this.options.daemonCli, "--port", String(childPort), "--no-warn"], {
        cwd: folder,
        windowsHide: true,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: { ...process.env, QUACK_HUB_TOKEN: token, QUACK_HUB_PID: String(process.pid), ...(seed ? { QUACK_HUB_SEED: seed } : {}), ...(standby ? { QUACK_HUB_STANDBY: "1" } : {}) },
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();

    let spawnError = false;
    const spawnFailed = new Promise<never>((_, reject) => {
      child.once("error", (error) => {
        spawnError = true;
        reject(error);
      });
    });
    const session: Session = {
      placeId,
      folder,
      name,
      daemon: new OwnDaemon(child),
      childPort,
      token,
      startedAt: Date.now(),
      ready: Promise.race([waitForPort(childPort, this.options.daemonStartTimeoutMs ?? DAEMON_START_TIMEOUT_MS, child, () => spawnError), spawnFailed]),
    };
    // A failed start leaves nothing behind: the next connection tries again from scratch
    session.ready.catch((error) => {
      this.log(`Daemon for ${name ?? placeId} did not start: ${(error as Error).message}`);
      if (this.sessions.get(placeId) === session) this.sessions.delete(placeId);
      child.kill();
    });
    this.sessions.set(placeId, session);
    // Marks the folder as this hub's, so another hub asks before taking it; the next hub on this
    // port adopts the daemon from it (token, build). Written at once: a hub restarting while this
    // daemon still starts must leave its successor a way to find it. A failed start clears it.
    writeHubLock(folder, {
      hubPid: process.pid,
      hubPort: this.options.port,
      daemonPid: child.pid ?? 0,
      daemonPort: childPort,
      since: session.startedAt,
      placeId,
      token,
      daemonBuild: this.options.daemonBuild ?? "dist",
    });
    // Its exit clears the lock and the session; its /status feeds the app (Studio, last sync)
    this.watchSession(session);
    this.log(`Started the daemon for ${name ?? placeId} in ${folder} (pid ${child.pid}, port ${childPort})`);
    return session;
  }
}

/** Where a Studio (or this hub's relay) reaches a session's daemon; only this machine, with the token */
function daemonUrl(session: Session, pathname = "/"): string {
  return `ws://127.0.0.1:${session.childPort}${pathname}?token=${session.token}`;
}

/** One request to a daemon's hub API, JSON both ways; rejects on any status but 200 */
function daemonRequest<T = unknown>(port: number, token: string, method: "GET" | "POST", pathname: string, body?: unknown, timeoutMs = 1500): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathname,
        timeout: timeoutMs,
        headers: { "x-quack-token": token, ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        // A daemon that dies mid-answer must fail this request, never the hub
        res.on("error", reject);
        res.on("aborted", () => reject(new Error("daemon hung up mid-answer")));
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            // The daemon's own reason, when it gave one (a refused `quackdev play` says why)
            let why: unknown;
            try {
              why = JSON.parse(text)?.error;
            } catch {
              // not JSON
            }
            return reject(new ApiError(res.statusCode === 409 ? 409 : 502, typeof why === "string" ? why : `daemon answered ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error("daemon answered something other than JSON"));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("daemon did not answer")));
    req.on("error", reject);
    req.end(payload);
  });
}

/** Pings and pongs are small: only those are parsed, a snapshot never is */
function isActivity(data: RawData): boolean {
  if (rawLength(data) > 256) return true;
  try {
    const type = JSON.parse(data.toString())?.type;
    return type !== "ping" && type !== "pong";
  } catch {
    return true;
  }
}

function rawLength(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0);
  return (data as Buffer | ArrayBuffer).byteLength;
}

/** Send, or cut both ends if the receiver has stopped reading and too much is queued */
function sendBounded(to: WebSocket, data: RawData, from: WebSocket): void {
  if (to.readyState !== WebSocket.OPEN) return;
  if (to.bufferedAmount > MAX_QUEUED_BYTES) {
    to.terminate();
    from.terminate();
    return;
  }
  to.send(data, { binary: false });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function waitForPort(port: number, timeoutMs: number, child: ChildProcess, cancelled: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.off("exit", onExit);
      if (err) reject(err);
      else resolve();
    };
    const onExit = (code: number | null) => finish(new Error(`daemon exited with code ${code}`));
    child.once("exit", onExit);
    const attempt = () => {
      if (settled) return;
      if (cancelled()) return finish(new Error("daemon failed to spawn"));
      if (child.exitCode !== null) return finish(new Error(`daemon exited with code ${child.exitCode}`));
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        finish();
      });
      socket.once("error", () => {
        socket.destroy();
        if (settled) return;
        if (Date.now() > deadline) finish(new Error(`no answer on port ${port} after ${timeoutMs} ms`));
        else timer = setTimeout(attempt, 25);
      });
    };
    attempt();
  });
}
