import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { CLIENTS, SINGLE_FOLDER, connectClients, defaultClientsEnv, listClients, serverName, type ClientsEnv, type ClientStatus, type ServerCommand } from "./connect.js";
import { HubClient, HubError, HubOffline, type FlavorInfo } from "./hubClient.js";
import { PLAY_TAB_HINT } from "../play/overlay.js";
import { rule, rulePrompt } from "./rule.js";
import { summaryText } from "../util/rbxl.js";
import { BALANCE_SUBJECT } from "../util/luauNumbers.js";
import { liveCommand } from "./live.js";
import {
  assetDetails, assetThumbnail, detailsText, docsText, imageIdLua, rememberImageId, RobloxError, robloxDocs, robloxEnv, searchAssets, searchText,
  type RobloxEnv, cloudSettings, saveCloudSettings, versionsText,
} from "./roblox.js";
import { BADGE_COST } from "../cloud/economy.js";
import { lintTranslations, LOC_TABLE_MAX, quotaText } from "../cloud/localization.js";
import { ANALYTICS_KINDS, defaultAnalyticsBody } from "../cloud/analytics.js";
import { RobloxHttpError } from "../cloud/http.js";
import { counted, fmtCount, isRetryStatus, logClockOffMs, MEDIAN_MIN_SESSIONS, MEDIAN_SLICES, medianSlices, medianWindow, QUERY_MAX, unionSessions, rateWindows, relevantSessions, searchSessionLogs, SPAN_MAX_REQUESTS, SPAN_TOLERANCE, spanStarts, spanText, SESSION_SAMPLE_MAX, summarizeByVersion, TOTAL_CAP, versionColumn, WINDOW_DAYS_MAX, windowStart, windowStartHours, type LogLine, type PlaySession, type SpanKnown, type SpanStart, type VersionColumn, type VersionSummary } from "../cloud/observability.js";
import { projectRoot, runAnalyze } from "../analyze/command.js";
import { runTypes, type TypeReport } from "../types/check.js";
import { projectFileOf, sourcemapFromProject } from "../analyze/project.js";
import type { GameTree, SourcemapNode } from "../analyze/tree.js";
import { buttonsCode, installCode, probeErrorLine, productionErrorAt, probeErrors, readCode, removeCode, requireCode, signature, type CollectedError } from "../analyze/probe.js";
import { loadTree } from "../analyze/tree.js";
import { FINDINGS_EXIT, runPrecommit } from "../auto/precommit.js";
import { runTestCommand } from "../quacktest/command.js";
import { playText, type TestReport } from "../quacktest/text.js";

/**
 * `quack` / `quackdev`: the hub from a terminal. Every command is one or a few calls to the
 * hub's HTTP API, the same the app makes; nothing here syncs or keeps state of its own.
 */

export const EXIT = { ok: 0, error: 1, offline: 2, timeout: 3 } as const;
/** `queue unstick` ends a play: 9 to 13 s measured in the Dev hub (14/11/26), past the 5 s default */
const UNSTICK_TIMEOUT_MS = 45_000;

export interface ControlContext {
  info: FlavorInfo;
  client: HubClient;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Asks a yes/no question on the terminal; only called when `interactive` */
  confirm: (question: string) => Promise<boolean>;
  /** stdin is a terminal: a question can be answered */
  interactive: boolean;
  /** stdout is a terminal: colours and the daemon log's own colour codes */
  color: boolean;
  cwd: string;
  openUri: (uri: string) => Promise<void>;
  /** Where the app installed this command's files (BUILD, the plugins); unset from dist/ */
  bundleDir?: string;
  /** Poll interval for log -f, wait and restart-hub; shorter in tests */
  pollMs?: number;
  /** Who calls the Studio tools: each caller gets the play errors since its own previous call */
  caller?: string;
  /** How an AI client starts `mcp` (this same command); connect-ai needs it */
  server?: ServerCommand;
  /** Where the AI clients are; tests point it at a scratch home */
  clients?: ClientsEnv;
  /** The whole of stdin (cloud set --key-stdin: a key never goes on the command line) */
  readStdin?: () => Promise<string>;
  /** The Roblox web tools' fetch, data folder and environment; tests replace them */
  roblox?: Partial<RobloxEnv>;
  /** queue publish: runs the publish command (tests replace it); resolves to its exit code */
  runCommand?: (argv: string[], env: Record<string, string>) => { exit: Promise<number>; kill: () => void };
}

class UsageError extends Error {}
class Timeout extends Error {}
/** Said already, with its exit code: only the code is left to return */
class Done extends Error {
  constructor(readonly code: number) {
    super("done");
  }
}

interface Options {
  json: boolean;
  /** test: every test and what it printed, not only what failed */
  verbose: boolean;
  yes: boolean;
  follow: boolean;
  connected: boolean;
  /** wait: send the create of each script file with no instance in Studio again */
  fix: boolean;
  idle?: number;
  timeout?: number;
  name?: string;
  disk: boolean;
  keep: boolean;
  /** register: take a folder another place synced */
  move: boolean;
  refresh: boolean;
  wait: boolean;
  /** restart-hub: replace the daemons too (each hands its tree to its successor) */
  daemons: boolean;
  /** test --headless: in Studios with no window, on copies of --base, --workers at once */
  headless: boolean;
  /** test --engine: quack (default) or lune */
  engine?: "quack" | "lune";
  /** analyze --warnings and --linter */
  warnings: boolean;
  linter?: "quack" | "selene";
  /** types --new */
  onlyNew: boolean;
  base?: string;
  workers?: string;
  memoryStores: boolean;
  slotWait?: string;
  /** play: the worktrees to play (default: the folder you are in); several share one play */
  worktrees: string[];
  help: boolean;
  /** The Studio tools (eval-server, exec, key, device...): their own values, given as --name=value */
  code?: string;
  file?: string;
  out?: string;
  cursor?: string;
  tail?: string;
  filter?: string;
  peer?: string;
  text?: string;
  action?: string;
  duration?: string;
  run: boolean;
  id?: string;
  orientation?: string;
  resolution?: string;
  density?: string;
  scaling?: string;
  stop: boolean;
  list: boolean;
  /** queue submit: a play of its own start */
  fresh: boolean;
  /** click, wait-for, record */
  method?: string;
  pattern?: string;
  interval?: string;
  tryTimeout?: string;
  seconds?: string;
  fps?: string;
  width?: string;
  /** gui, mouse, and the tools after them */
  depth?: string;
  limit?: string;
  /** errors: how many days back */
  days?: string;
  /** play-sessions, session-logs: the window in hours instead of days */
  hours?: string;
  hidden: boolean;
  button?: string;
  space?: string;
  path?: string;
  focus?: string;
  files?: string;
  class?: string;
  under?: string;
  line?: string;
  message?: string;
  condition?: string;
  parent?: string;
  /** import: items of the file to keep */
  paths?: string;
  /** import: let the file's scripts land (a model's are left out without it, a place's refused) */
  scripts: boolean;
  /** A multiplayer test: which player's client; and how many players a start makes */
  player?: string;
  players?: string;
  /** inspect, set, simulate, tabs, devices, profile */
  all: boolean;
  props?: string;
  attrs?: string;
  network?: string;
  quality?: string;
  memory?: string;
  inbound?: string;
  outbound?: string;
  close?: string;
  closeEdited: boolean;
  /** changes: which of Studio's files differ from the commit only in numbers */
  numbersOnly: boolean;
  /** changes: the same, with the list of those files (the balance) */
  balance: boolean;
  /** changes: commit the balance alone, then push */
  commitBalance: boolean;
  devices?: string;
  /** rule: the rule with how an AI installs or updates it (what the app copies) */
  prompt: boolean;
  /** cloud set: the Open Cloud key comes on stdin */
  keyStdin: boolean;
  /** docs, asset, memory, profiler, scene */
  type?: string;
  section?: string;
  size?: string;
  at?: string;
  description?: string;
  user?: string;
  group?: string;
  force: boolean;
  roblox: boolean;
  tags?: string;
  frequency?: string;
  ms?: string;
  native: boolean;
  plugin: boolean;
  mode?: string;
  sort?: string;
  /** place, selection, generate, micro */
  version?: string;
  page?: string;
  open: boolean;
  from?: string;
  angle?: string;
  padding?: string;
  frames?: string;
  gpu: boolean;
  includeIdle: boolean;
  image?: string;
  triangles?: string;
  noTextures: boolean;
  schema?: string;
  groups?: string;
  /** datastore, config */
  universe?: string;
  prefix?: string;
  scope?: string;
  allScopes: boolean;
  fields?: string;
  value?: string;
  by?: string;
  start?: string;
  end?: string;
  oldestFirst: boolean;
  keys?: string;
  repository?: string;
  /** find in a live DataModel, move */
  attr?: string;
  tag?: string;
  exact: boolean;
  radius?: string;
  /** Open Cloud: badge, product, gamepass, loc, analytics */
  spend: boolean;
  price?: string;
  forSale?: string;
  icon?: string;
  dryRun: boolean;
  body?: string;
  kind?: string;
  locales?: string;
  unchecked: boolean;
  // Open Cloud on a live game (src/cloud)
  places?: string;
  bleed?: string;
  amount?: string;
  ttl?: string;
  sortKey?: string;
  numericSortKey?: string;
  stringSortKey?: string;
  etag?: string;
  noValues: boolean;
  incidents: boolean;
  firing: boolean;
  scorecard?: string;
  dump?: string;
  offset?: string;
  since?: string;
  priority?: string;
  count?: string;
  invisible?: string;
  min?: string;
  max?: string;
  inPlace?: string;
  reason?: string;
  display?: string;
  allVersions: boolean;
  allOrNothing: boolean;
  test: boolean;
  descending: boolean;
  ascending: boolean;
  upsert: boolean;
  keepAlts: boolean;
  /** queue publish: the commit that must go live, the line's level and task, and who asks */
  commit?: string;
  level?: string;
  task?: string;
  rush: boolean;
  client?: string;
  /** sessions, session-logs: the play session filters, two versions side by side, a log's text */
  search?: string;
  platform?: string;
  os?: string;
  crashed: boolean;
  minFpsBelow?: string;
  memoryAbove?: string;
  shorterThan?: string;
  event?: string;
  funnel?: string;
  step?: string;
  supportReport: boolean;
  compare?: string;
  server: boolean;
  severity?: string;
  /** What follows `--`: the command queue publish runs when Studio is its turn */
  command: string[];
}

function parse(full: string[]): { command?: string; args: string[]; options: Options } {
  // In queue publish, everything after `--` is a command of its own, never this one's options.
  // Anywhere else `--` keeps its usual meaning: what follows is positional even when it starts with -
  const dash = full[0] === "queue" && full[1] === "publish" ? full.indexOf("--") : -1;
  const argv = dash >= 0 ? full.slice(0, dash) : full;
  const trailing = dash >= 0 ? full.slice(dash + 1) : [];
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      verbose: { type: "boolean", short: "v" },
      yes: { type: "boolean", short: "y" },
      follow: { type: "boolean", short: "f" },
      connected: { type: "boolean" },
      headless: { type: "boolean" },
      engine: { type: "string" },
      warnings: { type: "boolean" },
      linter: { type: "string" },
      new: { type: "boolean" },
      base: { type: "string" },
      workers: { type: "string" },
      "memory-stores": { type: "boolean" },
      "slot-wait": { type: "string" },
      fix: { type: "boolean" },
      idle: { type: "string" },
      timeout: { type: "string" },
      name: { type: "string" },
      disk: { type: "boolean" },
      keep: { type: "boolean" },
      move: { type: "boolean" },
      refresh: { type: "boolean" },
      wait: { type: "boolean" },
      daemons: { type: "boolean" },
      worktree: { type: "string", short: "w", multiple: true },
      help: { type: "boolean", short: "h" },
      code: { type: "string" },
      file: { type: "string" },
      out: { type: "string" },
      cursor: { type: "string" },
      tail: { type: "string" },
      filter: { type: "string" },
      peer: { type: "string" },
      text: { type: "string" },
      action: { type: "string" },
      duration: { type: "string" },
      run: { type: "boolean" },
      id: { type: "string" },
      orientation: { type: "string" },
      resolution: { type: "string" },
      density: { type: "string" },
      scaling: { type: "string" },
      stop: { type: "boolean" },
      list: { type: "boolean" },
      fresh: { type: "boolean" },
      method: { type: "string" },
      pattern: { type: "string" },
      interval: { type: "string" },
      "try-timeout": { type: "string" },
      seconds: { type: "string" },
      fps: { type: "string" },
      width: { type: "string" },
      depth: { type: "string" },
      limit: { type: "string" },
      days: { type: "string" },
      hours: { type: "string" },
      hidden: { type: "boolean" },
      button: { type: "string" },
      space: { type: "string" },
      path: { type: "string" },
      focus: { type: "string" },
      files: { type: "string" },
      class: { type: "string" },
      under: { type: "string" },
      line: { type: "string" },
      message: { type: "string" },
      condition: { type: "string" },
      parent: { type: "string" },
      paths: { type: "string" },
      scripts: { type: "boolean" },
      player: { type: "string" },
      players: { type: "string" },
      all: { type: "boolean" },
      props: { type: "string" },
      attrs: { type: "string" },
      network: { type: "string" },
      quality: { type: "string" },
      memory: { type: "string" },
      inbound: { type: "string" },
      outbound: { type: "string" },
      close: { type: "string" },
      "close-edited": { type: "boolean" },
      "numbers-only": { type: "boolean" },
      balance: { type: "boolean" },
      "commit-balance": { type: "boolean" },
      devices: { type: "string" },
      prompt: { type: "boolean" },
      "key-stdin": { type: "boolean" },
      type: { type: "string" },
      section: { type: "string" },
      size: { type: "string" },
      at: { type: "string" },
      description: { type: "string" },
      user: { type: "string" },
      group: { type: "string" },
      force: { type: "boolean" },
      roblox: { type: "boolean" },
      tags: { type: "string" },
      frequency: { type: "string" },
      ms: { type: "string" },
      native: { type: "boolean" },
      plugin: { type: "boolean" },
      mode: { type: "string" },
      sort: { type: "string" },
      version: { type: "string" },
      page: { type: "string" },
      open: { type: "boolean" },
      from: { type: "string" },
      angle: { type: "string" },
      padding: { type: "string" },
      frames: { type: "string" },
      gpu: { type: "boolean" },
      "include-idle": { type: "boolean" },
      image: { type: "string" },
      triangles: { type: "string" },
      "no-textures": { type: "boolean" },
      schema: { type: "string" },
      groups: { type: "string" },
      universe: { type: "string" },
      prefix: { type: "string" },
      scope: { type: "string" },
      "all-scopes": { type: "boolean" },
      fields: { type: "string" },
      value: { type: "string" },
      by: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      "oldest-first": { type: "boolean" },
      keys: { type: "string" },
      repository: { type: "string" },
      attr: { type: "string" },
      tag: { type: "string" },
      exact: { type: "boolean" },
      radius: { type: "string" },
      spend: { type: "boolean" },
      price: { type: "string" },
      "for-sale": { type: "string" },
      icon: { type: "string" },
      "dry-run": { type: "boolean" },
      body: { type: "string" },
      kind: { type: "string" },
      locales: { type: "string" },
      unchecked: { type: "boolean" },
      places: { type: "string" },
      bleed: { type: "string" },
      amount: { type: "string" },
      ttl: { type: "string" },
      "sort-key": { type: "string" },
      "numeric-sort-key": { type: "string" },
      "string-sort-key": { type: "string" },
      etag: { type: "string" },
      "no-values": { type: "boolean" },
      incidents: { type: "boolean" },
      firing: { type: "boolean" },
      scorecard: { type: "string" },
      dump: { type: "string" },
      offset: { type: "string" },
      since: { type: "string" },
      priority: { type: "string" },
      count: { type: "string" },
      invisible: { type: "string" },
      min: { type: "string" },
      max: { type: "string" },
      "in-place": { type: "string" },
      reason: { type: "string" },
      display: { type: "string" },
      "all-versions": { type: "boolean" },
      "all-or-nothing": { type: "boolean" },
      test: { type: "boolean" },
      descending: { type: "boolean" },
      ascending: { type: "boolean" },
      upsert: { type: "boolean" },
      "keep-alts": { type: "boolean" },
      commit: { type: "string" },
      level: { type: "string" },
      task: { type: "string" },
      rush: { type: "boolean" },
      client: { type: "string" },
      search: { type: "string" },
      platform: { type: "string" },
      os: { type: "string" },
      crashed: { type: "boolean" },
      "min-fps-below": { type: "string" },
      "memory-above": { type: "string" },
      "shorter-than": { type: "string" },
      event: { type: "string" },
      funnel: { type: "string" },
      step: { type: "string" },
      "support-report": { type: "boolean" },
      compare: { type: "string" },
      server: { type: "boolean" },
      severity: { type: "string" },
    },
  });
  const number = (name: "idle" | "timeout"): number | undefined => {
    const raw = values[name];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new UsageError(`--${name} must be a number`);
    return value;
  };
  if (values.engine !== undefined && values.engine !== "quack" && values.engine !== "lune") throw new UsageError("--engine is quack or lune");
  if (values.linter !== undefined && values.linter !== "quack" && values.linter !== "selene") throw new UsageError("--linter is quack or selene");
  return {
    command: positionals[0],
    args: positionals.slice(1),
    options: {
      engine: values.engine as "quack" | "lune" | undefined,
      warnings: values.warnings === true,
      linter: values.linter as "quack" | "selene" | undefined,
      onlyNew: values.new === true,
      json: values.json === true,
      verbose: values.verbose === true,
      yes: values.yes === true,
      follow: values.follow === true,
      headless: values.headless === true,
      base: values.base,
      workers: values.workers,
      memoryStores: values["memory-stores"] === true,
      slotWait: values["slot-wait"],
      connected: values.connected === true,
      fix: values.fix === true,
      idle: number("idle"),
      timeout: number("timeout"),
      name: values.name,
      disk: values.disk === true,
      keep: values.keep === true,
      move: values.move === true,
      refresh: values.refresh === true,
      wait: values.wait === true,
      daemons: values.daemons === true,
      worktrees: values.worktree ?? [],
      help: values.help === true,
      code: values.code,
      file: values.file,
      out: values.out,
      cursor: values.cursor,
      tail: values.tail,
      filter: values.filter,
      peer: values.peer,
      text: values.text,
      action: values.action,
      duration: values.duration,
      run: values.run === true,
      id: values.id,
      orientation: values.orientation,
      resolution: values.resolution,
      density: values.density,
      scaling: values.scaling,
      stop: values.stop === true,
      list: values.list === true,
      fresh: values.fresh === true,
      method: values.method,
      pattern: values.pattern,
      interval: values.interval,
      tryTimeout: values["try-timeout"],
      seconds: values.seconds,
      fps: values.fps,
      width: values.width,
      depth: values.depth,
      limit: values.limit,
      days: values.days,
      hours: values.hours,
      hidden: values.hidden === true,
      button: values.button,
      space: values.space,
      path: values.path,
      focus: values.focus,
      files: values.files,
      class: values.class,
      under: values.under,
      line: values.line,
      message: values.message,
      condition: values.condition,
      parent: values.parent,
      paths: values.paths,
      scripts: values.scripts === true,
      player: values.player,
      players: values.players,
      all: values.all === true,
      props: values.props,
      attrs: values.attrs,
      network: values.network,
      quality: values.quality,
      memory: values.memory,
      inbound: values.inbound,
      outbound: values.outbound,
      close: values.close,
      closeEdited: values["close-edited"] === true,
      numbersOnly: values["numbers-only"] === true,
      balance: values.balance === true,
      commitBalance: values["commit-balance"] === true,
      devices: values.devices,
      prompt: values.prompt === true,
      keyStdin: values["key-stdin"] === true,
      type: values.type,
      section: values.section,
      size: values.size,
      at: values.at,
      description: values.description,
      user: values.user,
      group: values.group,
      force: values.force === true,
      roblox: values.roblox === true,
      tags: values.tags,
      frequency: values.frequency,
      ms: values.ms,
      native: values.native === true,
      plugin: values.plugin === true,
      mode: values.mode,
      sort: values.sort,
      version: values.version,
      page: values.page,
      open: values.open === true,
      from: values.from,
      angle: values.angle,
      padding: values.padding,
      frames: values.frames,
      gpu: values.gpu === true,
      includeIdle: values["include-idle"] === true,
      image: values.image,
      triangles: values.triangles,
      noTextures: values["no-textures"] === true,
      schema: values.schema,
      groups: values.groups,
      universe: values.universe,
      prefix: values.prefix,
      scope: values.scope,
      allScopes: values["all-scopes"] === true,
      fields: values.fields,
      value: values.value,
      by: values.by,
      start: values.start,
      end: values.end,
      oldestFirst: values["oldest-first"] === true,
      keys: values.keys,
      repository: values.repository,
      attr: values.attr,
      tag: values.tag,
      exact: values.exact === true,
      radius: values.radius,
      spend: values.spend === true,
      price: values.price,
      forSale: values["for-sale"],
      icon: values.icon,
      dryRun: values["dry-run"] === true,
      body: values.body,
      kind: values.kind,
      locales: values.locales,
      unchecked: values.unchecked === true,
      places: values["places"],
      bleed: values["bleed"],
      amount: values["amount"],
      ttl: values["ttl"],
      sortKey: values["sort-key"],
      numericSortKey: values["numeric-sort-key"],
      stringSortKey: values["string-sort-key"],
      etag: values["etag"],
      noValues: values["no-values"] === true,
      incidents: values.incidents === true,
      firing: values.firing === true,
      scorecard: values.scorecard,
      dump: values["dump"],
      offset: values["offset"],
      since: values["since"],
      priority: values["priority"],
      count: values["count"],
      invisible: values["invisible"],
      min: values["min"],
      max: values["max"],
      inPlace: values["in-place"],
      reason: values["reason"],
      display: values["display"],
      allVersions: values["all-versions"] === true,
      allOrNothing: values["all-or-nothing"] === true,
      test: values["test"] === true,
      descending: values["descending"] === true,
      ascending: values["ascending"] === true,
      upsert: values["upsert"] === true,
      keepAlts: values["keep-alts"] === true,
      commit: values.commit,
      level: values.level,
      task: values.task,
      rush: values.rush === true,
      client: values.client,
      search: values.search,
      platform: values.platform,
      os: values.os,
      crashed: values.crashed === true,
      minFpsBelow: values["min-fps-below"],
      memoryAbove: values["memory-above"],
      shorterThan: values["shorter-than"],
      event: values.event,
      funnel: values.funnel,
      step: values.step,
      supportReport: values["support-report"] === true,
      compare: values.compare,
      server: values.server === true,
      severity: values.severity,
      command: trailing,
    },
  };
}

export function helpText(info: FlavorInfo): string {
  const q = info.command;
  return `${info.appName}: the hub on port ${info.port}, from a terminal.

Usage: ${q} <command> [place] [options]
  [place] is a place id or (part of) its name; left out, the place whose folder you are in,
  or the only one registered.

See
  status                    Hub, AI merge and every place: Studio connected, instances, conflicts
  places                    Registered places and their folders
  sessions                  Running daemons, one per place in use
  log [place] [-f]          The place's daemon log; -f keeps following it
  merges [place]            Recent merges
  conflicts [place]         Conflicts waiting (every place when none is named)
  conflict <id> [place]     A conflict's saved disk version and the script as it is now
  choices                   Connections waiting for a choice (folder in use, second Studio, Set up)
  doctor                    Checks the hub, its build, the plugin and the registered folders
  types [file...] [--new] [--path <folder>] [--json]   The type errors of the scripts named, or of
                            the whole project, by Luau's own checker (luau-lsp, which Quack
                            carries, with Roblox's types and the place's tree). The hub keeps it
                            open: the first check takes seconds, the next ones milliseconds a
                            file. --new leaves out the errors the files had at git's HEAD. Exit 1
                            when it finds something
  analyze [file...] [--path <folder>] [--warnings] [--linter quack|selene] [--json]   A static check of the synced Luau: Quack's
                            own parser and linter (a syntax error, an undefined variable, a
                            wrong argument count...), and what only Quack knows (the tree, which
                            module each require reaches): a module member that is not there
                            (X:Removed()), a child the tree lacks (:WaitForChild("Typo")).
                            "-- quack: allow(rule)" silences one. Needs no Studio: it reads the
                            disk, a worktree borrows its checkout's sourcemap through the hub,
                            and a play already running (never one it starts) gives the keys of
                            modules the text cannot tell. Files: only those reported (the whole
                            place is still read). Exit 1 when it finds something. In a Rojo
                            project (a project file, no sync folder) the tree comes from the
                            project file. Warnings (a local that hides another, a global by a
                            missing "local", names and values that do not match, a deprecated
                            member) never fail it: listed for the files named, or with
                            --warnings. --linter selene gives the installed selene's findings in
                            place of Quack's linter's
  test [file...] [--path <folder>] [--filter <a,b>] [--timeout <s>] [--engine quack|lune] [--verbose] [--json]   Quack Test: the specs
                            of the project's tests/ (next to sync/, never in the game) run on
                            Quack's engine against the place's tree, no Studio needed. A spec is a module
                            named *Spec.luau returning { ["name"] = function() ... end }, with
                            require("@quack/test").expect(x).toBe(y); tests/setup.luau runs first.
                            Files: spec files to run, or scripts (only the specs whose requires
                            reach them run). Lists what failed and what did not run outside
                            Studio (a piece of Roblox it lacks, named), each with file:line;
                            --verbose lists every test and its prints; --timeout is each test's
                            limit (default 10 s). --engine lune runs them on Lune, the engine
                            before Quack's own (QUACK_TEST_ENGINE=lune: always). Exit 1 unless
                            all passed
  test --headless [--base <file.rbxl>] [--workers <n>] [--memory-stores] [--slot-wait <s>]   The
                            same specs in a real play, in Studios with no window (Windows, a
                            Studio build with headless mode, signed in): real server, client,
                            remotes and physics. Each Studio opens its own copy of --base (or of
                            "base" in tests/headless.json) with the disk's scripts in it, HTTP
                            and NextGenerationReplication off; the file is only read. A
                            *Headless.luau spec runs only here, and a test in it may be
                            { server = function(player) end, client = function(player) end }: each
                            half on its side, with T.input.type / key / click in the client's.
                            A spec that drives T.network runs over the real client and remotes, in
                            a play with the game's own scripts off, as outside Studio.
                            tests/setup.luau does not run. At most 8 Studios of small places or 3
                            of large ones on the machine, all runs together ("size": "small" in
                            tests/headless.json for a place between 1 and 5 MB); a run waits for
                            a slot --slot-wait seconds (default 600). --memory-stores: DataStore,
                            MemoryStore and Messaging in memory (a local file has none). A test
                            past its limit is "timed out", a Studio that died "crashed", and the
                            rest go on. Not here, use a play in Studio: several players,
                            EditableImage, text sizes, Premium, looks, device sizes
  sourcemap [folder] [--out <file>]   A Rojo project's sourcemap.json from its project file, by
                            Quack's own reader (no rojo binary): the scripts' files, and the
                            nodes whose children the disk does not say all marked _quack.open
                            (a $path not there, a binary model, a node Rojo lets keep unknown
                            instances). A folder Quack syncs already has one: Studio's tree
  precommit                 The pre-commit check Quack's settings put in a place's repository:
                            the staged Luau files' findings, exit ${FINDINGS_EXIT} when there are any
                            (the hook then stops the commit), 0 when the check is off or Quack
                            cannot answer

Wait
  wait [place]              Until Studio is connected and nothing has synced for a while
      --connected             only until Studio is connected
      --fix                   send the create of each script file with no instance in Studio again
      --idle <ms>             quiet this long (default 1500), counted from the call too
      --timeout <s>           give up after this long (default 120), exit ${EXIT.timeout}

Play
  play [place] [-w <folder>]  A playtest with the scripts a git worktree's branch changed since
                            it forked (default: the worktree you are in); every other script
                            runs as Studio has it. The place in edit mode keeps its own; Studio
                            holds the branch's only while it copies the place (~1 to 2 s)
      -w <a> -w <b>           several worktrees in one play, when no two change the same
                            script; the check answers for each one

Studio (through the ${info.appName} plugin; the code goes as --code=<luau> or --file <path>)
  eval-server [place]       Luau in the play server's game VM, with the game's require cache;
                            prints what it printed and what it returned
  eval-client [place]       The same in the play client
  probe <place> [--limit <clicks>] [--seconds <s>]   A robot in the play already running in a
                            TEST place: requires every module on the server and the client,
                            presses every button a player could press (and those the windows it
                            opens bring), then lists each new error with its file and line. It
                            changes the play as a player would: never where the play's data is real
  exec [place]              Luau in the edit plugin (Studio in edit mode)
  playtest start|stop|status [place] [--run] [--players <n>]   A solo play (--run: Run mode, no
                            client), or a multiplayer test with n players (Studio's Local Server);
                            stop returns once Studio is back in edit mode. In a multiplayer test,
                            --player <name> on any client command picks the player's client
  output [place] [--cursor <n>] [--tail <n>] [--filter <text>] [--peer server|client]
                            The play's output; the cursor it prints reads only what came after
  screenshot [place] [--out <file.png>] [--width <px>] [--focus <path>]
                            The viewport (the play client's while one runs); --focus on a GUI
                            object keeps only its part of the screen, on a part or model points
                            the camera at it for the capture
  key <KeyCode> [place] [--action tap|press|release] [--duration <s>] | key [place] --text=<text>
                            A key to the play client (edit mode when no play runs)
  device [place] [--id <device>] [--orientation <o>] [--resolution <w>x<h>] [--density <n>]
         [--scaling <mode>] [--stop] [--list]   The device simulator; no setting shows it
  click <path> [place] [--method auto|input|select]   A GUI button in the play client, by its
                            path (PlayerGui.Shop.Buy, StarterGui.Shop.Buy, Players.LocalPlayer...);
                            says whether its Activated fired and where it clicked
  wait-for [place] [--code=<luau> | --file <path>] [--pattern=<regex>] [--peer server|client]
           [--interval <ms>] [--timeout <s>] [--try-timeout <s>] [--cursor <n>]
                            Until the Luau (an expression, or code that returns) turns truthy in
                            the play, or a play output line matches; exit ${EXIT.timeout} once the
                            deadline (default 30 s, at most 600) passes
  record [place] [--seconds <s>] [--fps <n>] [--width <px>] [--out <file.gif>]
                            A GIF of the play view (default 3 s at 5 fps, 640 px wide; at most
                            15 s and 10 fps) and a contact sheet PNG of its frames
  gui [path] [place] [--depth <n>] [--limit <n>] [--hidden]
                            A GUI's tree as the player sees it (default PlayerGui in a play,
                            StarterGui in edit): class, text, image, place, hidden by what,
                            whether a button takes a click; deeper or hidden parts are counted
  verify [place] [--files <a,b>]   Whether Studio holds each synced script's disk text, in its
                            .Source and in an open tab (the text a play copies); the files
                            are paths from the sync folder (default every script)
  changes [place] [--balance | --commit-balance]   The files git sees as changed in the sync
                            folder, each marked: studio (Studio wrote it, untouched since), mixed
                            (Studio wrote it and something else changed it too) or other (not
                            from Studio). --balance (or --numbers-only) also lists the balance:
                            Studio's files whose only change from the commit is numbers (a
                            designer tuning values in Studio; comments ignored, a string only
                            when its whole text is a number). Commits nothing, except:
      --commit-balance      commits the balance alone ("${BALANCE_SUBJECT}"), leaving every
                            other change and whatever is staged as it was, then pushes; exit
                            ${EXIT.error} when git refuses the commit or the push
  logpoint add|remove <file> | --path=<path> --line <n> [place] [--message=<luau values>] [--condition=<luau>]
  logpoint list|clear [place]
                            A script line that prints values each time it runs in the play, with
                            no edit to the script (needs Studio's beta "Studio Debugger Luau API")
  export <path>[,<path>...] [place] [--out <file.rbxm>]   Instances saved as an .rbxm file
  import <file.rbxm|.rbxl> [place] [--parent <path>] [--paths <a,b>] [--scripts] [--list]
                            A model's or a place file's instances put in the place (edit mode,
                            a model under Workspace by default); their scripts sync to disk.
                            --paths keeps only those items of the file, each put back in its
                            own parent (Workspace.MapA, StarterGui.Shop); a whole place lands
                            under ServerStorage as Folders. Scripts land only with --scripts:
                            without it a model's are left out (the answer names them) and a
                            place's are refused; --list reads the file and calls no Studio
  perf [place] [--seconds <s>] [--peer server|client]
                            A few seconds of the play's performance in both peers: fps, frame
                            times p50 / p90 / p99 / max, hitches over 50 ms, memory by tag
  find [place] [--name <pattern>] [--class <A,B>] [--under <path>] [--limit <n>]
                            Instances of the synced tree (edit mode, as of the last sync) by
                            name (* and ?), class and where; scripts with their file
      --peer server|client|edit   a live DataModel instead (a running play's, or Studio in
                            edit mode): classes by IsA (--exact: the ClassName), also
                            --attr <name>[=<value>] and --tag <tag>; --limit defaults to 50
  move <path> [place] | move [place] --at=<x>,<y>,<z> [--mode teleport|walk|path] [--timeout <s>]
       [--radius <studs>] [--peer server|client]
                            The player's character in a running play teleported onto a part,
                            model or attachment (or its feet to a position), or walked there
                            (path: PathfindingService) until it arrives, gets no closer for
                            2 s, or --timeout (default 15)
  inspect <path> [place] [--peer edit|server|client] [--all] [--hidden]
                            One instance read whole: properties that differ from a new one of
                            its class (--all: every one), attributes, tags, children
  set <path> [place] [--props=<json>] [--attrs=<json>] [--peer edit|server|client]
                            Change properties and attributes together, all or nothing; a value
                            takes the type there now, or names it: {"Vector3":[1,2,3]}
  simulate [place] [--network off|great|good|poor] [--inbound=<ms>,<jitter ms>,<loss %>]
           [--outbound=...] [--quality auto|1..21] [--memory <MB>]
                            Studio's network and performance simulation; nothing to set shows it
  tabs [place] [--close=<path>,<path>] [--close-edited]   Script tabs open in Studio, and the
                            edited ones (an edited tab gives a play its own text)
  devices [place] [--devices=<id>,<id>] [--orientation <o>] [--width <px>]
                            The view on several devices in one picture (default a small phone,
                            an iPhone, an iPad and no simulation), the simulator put back after
  profile save|restore [name] [place] | profile list [place]   The player's test profile kept and
                            put back through the prelude's __quackSaveProfile / __quackRestoreProfile
  mouse <x> <y> [place] | mouse --path=<path> [place] [--action click|double|down|up]
        [--button left|right|middle] [--space screen]
                            The play client's mouse at a point on the last screenshot (or the
                            screen's own pixels), or at a GuiObject's or a part's center
  memory [place] [--peer edit|server|client] [--tags <A,B>]
                            Memory by DeveloperMemoryTag and the total, in edit mode and each
                            play peer (a solo play is one process: the same total in each)
  profiler [place] [--peer server|client] [--ms <n>] [--frequency <n>] [--limit <n>]
           [--filter <text>] [--native] [--plugin] [--out <file.json>]
                            The script profiler on the play server (or client) for --ms (default
                            1000, at most 15000): the functions that took the most time
  scene [place] [--mode all|instance_composition|script_memory|unparented_instances|
        triangle_composition|animation_memory|audio_memory] [--peer edit|server|client] [--limit <n>]
                            Studio's Scene Analysis (a beta feature): the biggest entries of each
  micro [place] [--peer edit|server|client] [--ms <n>] [--frames <n>] [--mode all|script|physics|
        render|network|jobs] [--filter <text>] [--sort self|inclusive] [--limit <n>] [--gpu] [--include-idle]
        [--keep] [--out <file.mpz>]  The MicroProfiler for --ms (default 1000, at most 5000), read
                            through LibMP: frame times, the scopes that took them (self and
                            inclusive ms a frame), groups and threads; a thread's Sleep is left out
                            unless --include-idle; the profiler is off again unless --keep
  result <request id> [place]   What became of a Studio call that timed out (its id is in the
                            timeout's message): pending, answered (with the answer), failed, lost
  place info [place]        The place in Studio: ids, version, owner, published name, edit or play
  selection [get] [place] | selection set <path>[,<path>] [place] [--mode set|add|remove]
  selection view [path] [place] [--from <deg>] [--angle <deg>] [--padding <n>]
                            Studio's selection; view points the edit camera at a path or the
                            selection and leaves it there (set none clears the selection)
  generate <prompt> [place] [--image <asset id | file.png>] [--size <x>,<y>,<z>] [--at <x>,<y>,<z>]
           [--parent <path>] [--name <name>] [--triangles <n>] [--no-textures] [--schema Body1|Car5]
           [--groups <a>,<b>]  A model from Roblox's generation, put in the place (edit mode, one
                            undo step, selected); minutes. A PNG is uploaded first as a Decal
  asset preview <id> [place] [--depth <n>]   A Creator Store asset loaded and read, not inserted:
                            its classes, scripts (and what they call), PackageLinks, sounds, tree
  asset insert <id> [place] [--parent <path>] [--at=<x>,<y>,<z>]   The asset put in the place
                            (edit mode, one undo step) with every script and PackageLink removed

Roblox (no hub needed)
  docs <Name> [--type classes|enums|datatypes|libraries|globals] [--section <name>]
                            The engine reference's page (TweenService, Enum.KeyCode, Color3),
                            each member's security level first; cached a day
  asset search [query] [--type Model|Decal|Image|Audio|MeshPart|Video|Plugin|FontFamily|Particle|VFX]
               [--limit <n>] [--sort <category>] [--roblox]   The Creator Store; --roblox: made by Roblox
  asset details <id>        One asset on the Creator Store: creator, scripts, mesh size, votes
  asset thumbnail <id> [--size 150x150|420x420|768x432] [--out <file.png>]   Its thumbnail as a PNG
  asset upload <file> [place] --type Decal|Audio|Model|Animation|Video --name <name>
               [--description <text>] [--user <id> | --group <id>] [--force]
                            Open Cloud, run by the hub with the key it keeps encrypted; the
                            creator is the one in the app's Settings unless --user or --group;
                            the same file uploaded again answers the asset it made
                            (--force posts anyway); a Decal also gets its image id
  place versions [place id] [--limit <n>] [--page <token>]   A place's saved versions, newest
                            first (Open Cloud, the key needs asset:read)
  place download [place id] [--version <n>] [--out <file.rbxl>] [--open]   One saved version (default
                            the latest) as an .rbxl; --open opens it in a Studio of its own
  open --file <file.rbxl>   A place file in a Studio of its own (no place id: the hub leaves it be)

Open Cloud through the hub (the key lives only there, encrypted; a write asks the user in
Quack's app first, and an AI asks the user before even proposing one). The experience is --universe,
or the place's (a registered place or a place id)
  datastore stores [place] [--prefix <p>]               A live game's DataStores
  datastore keys <store> [place] [--prefix <p>] [--scope <s> | --all-scopes]
  datastore get <store> <key> [place] [--fields a,b.c] [--version <id>] [--out <file.json>]
  datastore versions <store> <key> [place] [--start <iso>] [--end <iso>] [--oldest-first]
  datastore set <store> <key> [place] --value=<json> | --file <json>   (write)
  datastore increment <store> <key> [place] --by <n>    (write)
  datastore delete <store> <key> [place]                (write)
  config get [place] [--keys a,b]                       The experience's configs as published
  config draft [place]                                  The pending draft and what it changes
  config set [place] --value=<json object> | --file <json>   Merged into the draft (not live)
  config publish [place] [--message <text>]             The draft goes live (write)
  luau [place] --code=<luau> | --file <path> [--version <n>] [--timeout <s>]
                            Luau run by Roblox in a cloud server on the place's saved version, no
                            Studio needed (write: it can change DataStores)
  game-server list|start|run|tasks|task|stop [jobId] [taskId] [place] [--type team-test|team-create]
          [--version <n>] [--code=<luau> | --file <path>] [--timeout <s>]
                            A server of the place with no Studio (Game Server API, beta) that keeps its
                            state between scripts until stopped or 3 min idle. start: a Team Test
                            server (free); --type team-create joins the edit session (write). run: one
                            script on it, waited for (write). Stop it when done
  cloud check               What the saved key may do, and what each missing permission leaves out
Open Cloud (run by the hub with its key; a create, change or delete asks you in Quack's app first)
  badge quota|list <universeId>   Free badges left today (5 a UTC day, then ${BADGE_COST} Robux each) / every badge
  badge create <universeId> --name <name> [--description <text>] [--icon <file.png>] [--spend]
                            Never deleted, only disabled. Past the free quota it refuses unless
                            --spend; the cost is sent as expectedCost, so Roblox charges nothing else
  badge icon <badgeId> <file.png>   Replace a badge's icon
  product list|get|create|update <universeId> [productId] [--name] [--price <robux>]
          [--description] [--for-sale true|false] [--image <file.png>]
                            Developer products: never deleted, only taken off sale; create puts it
                            on sale, update changes only what is given
  gamepass list|get|create|update <universeId> [gamePassId] [same options]   Game passes, the same;
                            create --for-sale false keeps it off sale until its code is live
  loc info <universeId>     The localization table: entries (of 10,000), untranslated, settings
  loc dump <universeId> <out.json>   Every entry, to a file (a copy before a delete)
  loc push <universeId> <strings.json> [--dry-run]   Adds the English strings the table lacks,
                            untranslated: automatic translation fills them, spending the quota
  loc delete <universeId> <sources.json> [--dry-run]   Deletes those entries; no undo
  loc translate <universeId> <translations.json> [--locales <a,b>] [--dry-run] [--unchecked]
                            Writes our translations ({ "<source>": { "<locale>": "<text>" } }),
                            checked first as loc lint does; they spend no quota
  loc lint <translations.json> [--locales <a,b>]   The file alone: placeholders, tags, icons,
                            redeem codes, the 300-character source limit, the locales asked
  loc check <universeId> <source text> [--locales <a,b>]   The latest translation of one string
  loc langs <universeId> [pt=on de=off ...]   Which languages get automatic translation; a change asks
  analytics <universeId> [--body=<json> | --file <query.json>] [--kind metrics|dimension-values]
  analytics live <universeId> [--type custom|economy|progression|journey] [--limit <n>] [--page <t>]
                            The newest events TelemetryService sent, seconds after they happened
                            (the hourly data waits 1 to 2 h): proof an event arrives after a deploy
  analytics insights <universeId> [--type <BENCHMARK,...>] [--limit <n>] [--cursor <c>] | --id <id>
                            Roblox's insights on the experience, or one in detail
  analytics insights <universeId> --scorecard <metric|all>   Where it ranks on a metric (percentiles)
  analytics summary <universeId> --file <input.json> | --body=<json>   Roblox's written summary of metric queries
  alerts [place] [--firing] [--incidents] [--days <n>] [--universe <id>]   The experience's analytics
                            alert rules, or the incidents open in the last days (default 7)
  errors [place] [--days <n>] [--limit <n>] [--universe <id>]   The live game's errors, most
                            frequent first (Error Reporting, read-only): count, client or server,
                            the message, and the script file and line in the place's folder
                            The Analytics Query API, read-only (default: daily active users, 3 days)
  play-sessions [place] [--days <n> | --hours <n>] [--version <n|latest>] [--platform <Phone,...>] [--os <iOS,...>]
           [--crashed] [--min-fps-below <fps>] [--memory-above <MB>] [--shorter-than <s>]
           [--event <a,b>] [--funnel <name> [--step <n>]] [--support-report] [--limit <n>]
                            The live game's play sessions (Observability, read-only): how many
                            match, crash rate, median min fps, memory and duration per version,
                            and the sessions worth reading first (crashed, those with a log,
                            lowest fps)
  play-sessions [place] --compare <old>,<new> | --compare latest   Two versions of one place side by
                            side: crash rate from Roblox's exact counts, each version in its own
                            window ending where the medians end (a version with a count at
                            Roblox's 10,000 cap narrows its own window, down to an hour), and fps,
                            memory and duration medians over finished sessions; says the
                            requests it made
  session-logs <session id> [place] [--search <text>] [--server] [--severity <error,warning,...|all>]
                            One session's client log (warnings and errors), each line with its
                            script file and line; --server adds its game server's log in the
                            session's time
  session-logs [place] --search <text> [the play-sessions filters]   Looks for the text in the logs
                            of up to ${SESSION_SAMPLE_MAX} matching sessions, crashed ones first, then ended ones
                            (the same search as the new-error alert's example): in how many, on
                            which device and version
  crash-dumps [place] [--in-place <id>] [--version <n>] [--hours <n> | --days <n> | --since <iso>]
              [--limit <n>] [--offset <n>]   The live game's game server crash dumps (Experimental):
                            when, place, version, engine and uptime of each; --version keeps one
                            place version (it reads at most 100 and filters them here)
  crash-dumps --dump <id> [--out <file.json>]   One dump whole (its JSON goes to the file when
                            given, else its top-level keys and sizes are printed)
The live game (Open Cloud, run by the hub with its key; every change asks the user in Quack's app
and runs only after their Accept. [place] is the last argument and names the experience
through its place; --universe <id> names it instead. Left out: the place whose folder you run in,
else the only one registered; errors, play-sessions and session-logs also take a folder this hub
does not register, by the place its sourcemap.json names)
  universe [get] [place]    The experience's settings: visibility, voice, devices, private servers
  universe set [place] --props=<json>   Change them, by Open Cloud name: voiceChatEnabled,
                            desktopEnabled, mobileEnabled, tabletEnabled, consoleEnabled, vrEnabled,
                            visibility (PUBLIC|PRIVATE: PRIVATE removes every player at once),
                            privateServerPriceRobux (a new price cancels every private server
                            subscription; null turns private servers off)
  servers restart [place] [--places <id>,<id>] [--all-versions] [--bleed <minutes>]
                            Restart the servers on an older version (--all-versions: every
                            server); their players are disconnected. --bleed 1 to 60: they take
                            no new players and close after that long
  message publish <topic> [place] --message=<text>   MessagingService to every live server
                            (topic 80 characters, message 1,024)
  memory-store map list <map> [place] [--limit <n>] [--page <t>] [--descending] [--filter=<cel>]
  memory-store map get|delete <map> <item> [place]
  memory-store map create|update <map> <item> [place] --value=<json> --ttl <s> [--sort-key=<k>]
               [--upsert]   A sorted map's items (a value that is not JSON goes as text)
  memory-store hash list <map> [place] [--limit <n>] [--page <t>] [--no-values]
                            A hash map's keys (page after page past empty ones, each key once),
                            with their values unless --no-values (Experimental)
  memory-store hash get|delete <map> <item> [place]
  memory-store hash batch-get <map> [place] --keys=<json list>   Up to 200 items in one read
  memory-store hash create|update <map> <item> [place] --value=<json> --ttl <s> [--upsert]
               [--etag=<e>]   An update pins the etag read for the dialog: a change in between
                            makes Roblox refuse it
  memory-store queue read <queue> [place] [--count <n>] [--invisible <s>] [--all-or-nothing]
                            Takes items from the front: the game does not see them for --invisible
                            seconds (default 30), then they come back unless discarded
  memory-store queue add <queue> [place] --value=<json> --ttl <s> [--priority=<n>]
  memory-store queue discard <queue> <read id> [place]
  memory-store flush [place] [--test]   Erase every map, hash map and queue (LIVE; --test: Studio's)
  leaderboard list <store> [place] [--scope <name>] [--ascending] [--min=<n>] [--max=<n>] [--limit <n>]
  leaderboard get|delete <store> <entry> [place] [--scope <name>]
  leaderboard create|set <store> <entry> [place] --value=<n> [--upsert]
  leaderboard increment <store> <entry> [place] --amount=<n>
                            An ordered data store (default scope global), highest first
  ban list [place] [--in-place <place id>] | ban get <user id> [place]
  ban set <user id> [place] [--duration <90s|30m|12h|7d|2w>] [--display=<shown to them>]
          [--reason=<private>] [--keep-alts] [--in-place <place id>]
                            Bans the user (permanently without --duration) and kicks them if in
                            a server; their alt accounts too unless --keep-alts
  ban lift <user id> [place] [--reason=<private>]
  ban logs [place] [--user <id>] [--in-place <place id>]   Every ban and unban, newest first

Studio queue (one per place: test jobs, the Studio lock and who waits for it)
  queue [place]             Who holds Studio and for how long, who waits (level, wait), the jobs
                            queued and running, the play, and today's speed
  queue submit <job.luau> [place] [-w <folder>] [--fresh] [--name <name>] [--timeout <min>]
                            A test job (setup, client, check, cleanup with ctx), run in the
                            place's play or a worktree's branch (-w; default: the folder you are
                            in); waits for its verdict. Exit 0 pass, 1 fail, ${EXIT.timeout} infra or no verdict
  queue publish [place] [--commit <sha>] [--level <l>] [--task <text>] [--rush] [--client <id>]
                [--timeout <min>] -- <command...>
                            Publish the place through the queue: waits for Studio (the queue's
                            play stops first), then runs <command> to publish. One publish answers
                            every client waiting to publish that it covers (their --commit is in
                            what it shipped, or they asked before it took Studio): those exit 0
                            without running theirs. The command gets QUACK_PUBLISH_HEAD (the synced
                            checkout's commit) and QUACK_PUBLISH_RESULT, a file it may write
                            {"version": N, "commit": "<sha>"} to; exit 0 means published.
                            --level: critical|blocking|update|normal|low (default blocking)
  queue release [place]     Free the Studio lock, whoever holds it
  queue unstick [place]     Studio refuses to start a play ("a previous one is still in progress"), or a
                            play Quack did not start (a Local Server test) holds the queue:
                            the play's server ends the test Studio thinks is running, and the
                            queue tries a play at once. Never done by the queue on its own
  queue settings            The queue's timings (the app's Settings change them)

Change${info.flavor === "official" ? " (each asks first; --yes to skip, required without a terminal)" : ""}
  pause | resume            Stop every daemon and turn Studios away / allow them again
  register <placeId> [folder] [--name <name>] [--move]   Link a folder (default: here) to a place;
                                    --move takes a folder another place synced: its files become this place's
  unregister <place>
  rename <place> <name>     The name the app and the tools show for the place
  resolve <id> --disk|--keep [place]   Put the saved disk version back, or keep what is there
  choose <id> continue|cancel          Answer a waiting connection
  ai [on|off|claude|codex]  The AI merge (no argument: show it; --refresh checks the CLIs again)
  ai model [<name>|default] The merge model of the AI in use (no name: list them)
  open <place> [--wait]     Open the place in Studio; --wait until it connects. Already
                            connected: nothing opens (a second Studio closes the first's
                            place); --force opens it anyway
  restart-hub [--daemons]   Restart the hub (Studios stay connected); --daemons restarts the daemons too

AI
  mcp                       An MCP server on stdio for Claude Code, Grok Build, Codex: status, wait, log,
                            conflicts, doctor, play and the Studio commands as tools, with how
                            to use ${info.appName} as its instructions
  cloud                     The Open Cloud key and creator upload_asset uses (the key's last 4 only)
  cloud set [--user <id> | --group <id>] [--key-stdin]   Save them in open-cloud.env (the key read
                            from stdin, never the command line; the app's Settings do the same)
  cloud clear               Remove the saved key
  rule [--prompt]           How an AI uses ${info.appName}, for its instructions file (CLAUDE.md, AGENTS.md);
                            --prompt adds how the AI puts it there or swaps an older copy
                            (for an AI connect-ai does not know; the app's "Copy rule for another AI")
  ai-clients                Claude Code, Grok Build (formerly Cursor, id cursor), Codex, Antigravity
                            and Muse Code on this computer: the MCP, the rule, the guard
  connect-ai [claude|cursor|codex|antigravity|muse|<id>]...   Set up each one named (default: every
                            one installed): the MCP, the rule in CLAUDE.md / AGENTS.md / Antigravity's
                            rules/ (an older copy replaced where it is; Muse only into an AGENTS.md
                            of its own, else it reads Claude Code's or Codex's) and, in Claude Code,
                            Antigravity and Muse (a plugin it approves), Quack's guard hook.
                            Every config folder counts: CLAUDE_CONFIG_DIR / CODEX_HOME, ~/.claude-*,
                            ~/.codex-*, ~/.gemini/config, and each T3 Code provider's home. --exact: each name is
                            one folder's id ("claude" the default folder alone), as the app's
                            dialog sends the folders ticked

Every command takes --json. Exit codes: 0 ok, 1 error, ${EXIT.offline} hub not running, ${EXIT.timeout} wait timed out.
push, build and pack stay in the old command: node dist/cli.js.`;
}

const MUTATING = new Set(["pause", "resume", "register", "unregister", "rename", "resolve", "choose", "restart-hub"]);

export async function runControl(argv: string[], ctx: ControlContext): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    ctx.err(`${(error as Error).message}\nRun ${ctx.info.command} --help.`);
    return EXIT.error;
  }
  const { command, args, options } = parsed;
  if (!command || options.help || command === "help") {
    ctx.out(helpText(ctx.info));
    return EXIT.ok;
  }
  const notes: string[] = [];
  NOTES.set(ctx, notes);
  if (options.player !== undefined) PLAYER.set(ctx, options.player);
  try {
    const mutates = MUTATING.has(command) || (command === "ai" && args.length > 0 && !(args[0] === "model" && args.length === 1));
    if (mutates && ctx.info.flavor === "official") await confirmOfficial(ctx, options, `${command} ${args.join(" ")}`.trim());
    const code = await dispatch(command, args, options, ctx);
    // After the command's own answer; --json carries them in its body instead
    if (!options.json) for (const note of notes) ctx.out(note);
    return code;
  } catch (error) {
    if (error instanceof Done) return error.code;
    if (options.json) ctx.out(JSON.stringify({ error: (error as Error).message }));
    else ctx.err((error as Error).message);
    if (error instanceof HubOffline) {
      if (!options.json) ctx.err(`Is ${ctx.info.appName} running?`);
      return EXIT.offline;
    }
    if (error instanceof Timeout) return EXIT.timeout;
    if (error instanceof RobloxError && error.pending) return EXIT.timeout;
    return EXIT.error;
  }
}

/** Official syncs the real games: a change there is the user's to make, never a script's by accident */
function headlessOptions(options: Options): { base?: string; workers?: number; memoryStores: boolean; wait?: number } {
  const whole = (name: string, raw: string | undefined, min: number) => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!raw.trim() || !Number.isInteger(value) || value < min) throw new UsageError(`--${name} must be a whole number, ${min} or more`);
    return value;
  };
  return { base: options.base, workers: whole("workers", options.workers, 1), memoryStores: options.memoryStores, wait: whole("slot-wait", options.slotWait, 0) };
}

async function confirmOfficial(ctx: ControlContext, options: Options, what: string): Promise<void> {
  if (options.yes) return;
  if (!ctx.interactive) throw new UsageError(`${what} changes the Official hub (the real games): pass --yes to do it without a terminal.`);
  if (!(await ctx.confirm(`${what}: this changes the Official hub (the real games). Go on?`))) throw new Done(EXIT.error);
}

async function dispatch(command: string, args: string[], options: Options, ctx: ControlContext): Promise<number> {
  const { client } = ctx;
  const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
  switch (command) {
    case "status": {
      const state = await client.get("/api/state");
      print(state, () => formatStatus(ctx, state));
      return EXIT.ok;
    }
    case "places":
    case "ls": {
      const state = await client.get("/api/state");
      print(state.places, () =>
        state.places.length === 0
          ? "No place registered."
          : table(["PLACE", "ID", "FOLDER"], state.places.map((p: any) => [p.name ?? "", p.placeId, p.folder])));
      return EXIT.ok;
    }
    case "sessions": {
      const { sessions } = await client.get("/api/sessions");
      const now = Date.now();
      print(sessions, () =>
        sessions.length === 0
          ? "No daemon running."
          : table(["PLACE", "ID", "STUDIO", "DAEMON", "PID", "PORT"], sessions.map((s: any) => [
              s.name ?? "", s.placeId, s.daemonAnswering === false ? "daemon not answering" : s.studioConnected ? `connected ${ago(now, s.studioSince)}` : "-",
              `up ${ago(now, s.daemonSince)}`, String(s.daemonPid ?? "-"), String(s.daemonPort),
            ])));
      return EXIT.ok;
    }
    case "log":
      return log(ctx, options, args[0]);
    case "merges": {
      const place = await resolvePlace(ctx, args[0]);
      const merges = await client.get("/api/merges", { placeId: place.placeId });
      print(merges, () =>
        merges.entries.length === 0
          ? `No merges in ${placeLabel(place)}.`
          : `${merges.today} today in ${placeLabel(place)}\n` + table(["WHEN", "FILE", "METHOD", ""], merges.entries.slice(0, 30).map((m: any) => [
              when(m.t), m.file, m.method, m.agentVersion ? (m.resolved ? "conflict, seen" : "CONFLICT") : m.error ? `error: ${m.error}` : "",
            ])));
      return EXIT.ok;
    }
    case "conflicts": {
      const state = await client.get("/api/state");
      const places = args[0] ? [await resolvePlace(ctx, args[0], state)] : state.places;
      const found: any[] = [];
      for (const place of places) {
        if (!args[0] && !place.conflicts) continue;
        const merges = await client.get("/api/merges", { placeId: place.placeId });
        for (const c of merges.conflicts) found.push({ placeId: place.placeId, place: place.name, ...c });
      }
      print(found, () =>
        found.length === 0
          ? "No conflicts waiting."
          : table(["PLACE", "WHEN", "FILE", "ID"], found.map((c) => [c.place ?? c.placeId, when(c.t), c.file, c.agentVersion])) +
            `\n${ctx.info.command} conflict <id> shows one; ${ctx.info.command} resolve <id> --disk|--keep settles it.`);
      return EXIT.ok;
    }
    case "conflict": {
      const id = need(args[0], "conflict <id> [place]");
      const place = await placeOfConflict(ctx, id, args[1]);
      const view = await client.get("/api/conflict", { placeId: place.placeId, id });
      print(view, () => [
        `${view.file}  (${view.path})`,
        "",
        "--- saved disk version (not kept by the merge) ---",
        view.saved,
        "--- the script now ---",
        view.current ?? "(deleted)",
      ].join("\n"));
      return EXIT.ok;
    }
    case "resolve": {
      const id = need(args[0], "resolve <id> --disk|--keep [place]");
      if (options.disk === options.keep) throw new UsageError("say --disk (put the saved disk version back) or --keep (keep the script as it is)");
      const place = await placeOfConflict(ctx, id, args[1]);
      await client.post("/api/conflict/resolve", { placeId: place.placeId, id, action: options.disk ? "useDisk" : "keep" });
      print({ ok: true }, () => options.disk ? "The saved disk version is back; the daemon sends it to Studio." : "Kept the script as it is.");
      return EXIT.ok;
    }
    case "choices": {
      const state = await client.get("/api/state");
      print(state.pending, () =>
        state.pending.length === 0
          ? "No connection is waiting for a choice."
          : table(["ID", "PLACE", "WHAT", "FOLDER"], state.pending.map((c: any) => [c.id, c.placeName ?? c.placeId, choiceText(c), c.folder])) +
            `\n${ctx.info.command} choose <id> continue|cancel answers one. Set up is finished in the app.`);
      return EXIT.ok;
    }
    case "choose": {
      const id = need(args[0], "choose <id> continue|cancel");
      const decision = args[1];
      if (decision !== "continue" && decision !== "cancel") throw new UsageError("choose <id> continue|cancel");
      await client.post("/api/choice", { id, decision });
      print({ ok: true }, () => decision === "continue" ? "Done: that Studio takes over on its next try." : "Done: the other connection keeps it.");
      return EXIT.ok;
    }
    case "pause":
    case "resume": {
      await client.post("/api/pause", { paused: command === "pause" });
      print({ ok: true, paused: command === "pause" }, () => command === "pause" ? "Paused: every daemon stopped, Studios are turned away." : "Resumed: Studios connect again on their own.");
      return EXIT.ok;
    }
    case "register": {
      const placeId = need(args[0], "register <placeId> [folder] [--name <name>] [--move]");
      if (!/^\d+$/.test(placeId)) throw new UsageError("register takes the place id first: register <placeId> [folder]");
      const folder = path.resolve(ctx.cwd, args[1] ?? ".");
      await client.post("/api/registry", { placeId, folder, ...(options.name ? { name: options.name } : {}), ...(options.move ? { move: true } : {}) }, 15_000);
      print({ ok: true, placeId, folder }, () => `Registered ${options.name ?? placeId} -> ${folder}`);
      return EXIT.ok;
    }
    case "rename": {
      const place = await resolvePlace(ctx, need(args[0], "rename <place> <name>"));
      const name = args.slice(1).join(" ").trim();
      if (!name) throw new UsageError("rename <place> <name>");
      await client.post("/api/rename", { placeId: place.placeId, name });
      print({ ok: true, placeId: place.placeId, name }, () => `Renamed ${placeLabel(place)} to ${name}`);
      return EXIT.ok;
    }
    case "unregister": {
      const place = await resolvePlace(ctx, need(args[0], "unregister <place>"));
      await client.post("/api/unregister", { placeId: place.placeId });
      print({ ok: true, placeId: place.placeId }, () => `Unregistered ${placeLabel(place)}; its folder stays as it is.`);
      return EXIT.ok;
    }
    case "ai":
      return ai(ctx, options, args[0], args[1]);
    case "open":
      return options.file !== undefined ? openFile(ctx, options) : open(ctx, options, need(args[0], "open <place> | open --file <file.rbxl>"));
    case "wait":
      return wait(ctx, options, args[0]);
    case "doctor":
      return doctor(ctx, options);
    case "restart-hub":
      return restartHub(ctx, options);
    case "play":
      return play(ctx, options, args[0]);
    case "cloud":
      return cloud(ctx, options, args);
    case "badge":
      return badgeCommand(ctx, options, args);
    case "product":
    case "gamepass":
      return saleCommand(ctx, options, command, args);
    case "loc":
      return locCommand(ctx, options, args);
    case "analytics":
      return analyticsCommand(ctx, options, args);
    case "errors":
      return errorsCommand(ctx, options, args[0]);
    case "play-sessions":
      return sessionsCommand(ctx, options, args[0]);
    case "session-logs":
      return sessionLogsCommand(ctx, options, args);
    case "crash-dumps":
      return crashDumpsCommand(ctx, options, args[0]);
    case "alerts":
      return alertsCommand(ctx, options, args[0]);
    case "rule": {
      const { version, text } = rule(ctx.info);
      const body = options.prompt ? rulePrompt(ctx.info) : text;
      ctx.out(options.json ? JSON.stringify({ version, text: body }, null, 2) : body);
      return EXIT.ok;
    }
    case "ai-clients":
    case "connect-ai":
      return aiClients(ctx, options, command === "connect-ai", args);
    case "eval-server":
    case "eval-client":
    case "exec":
      return runLuau(ctx, options, command, args[0]);
    case "playtest":
      return playtest(ctx, options, args[0], args[1]);
    case "output":
      return output(ctx, options, args[0]);
    case "screenshot":
      return screenshot(ctx, options, args[0]);
    case "key":
      return key(ctx, options, args);
    case "device":
      return device(ctx, options, args[0]);
    case "click":
      return click(ctx, options, args);
    case "probe":
      return probe(ctx, options, args[0]);
    case "wait-for":
      return waitFor(ctx, options, args[0]);
    case "record":
      return record(ctx, options, args[0]);
    case "queue":
      return queue(ctx, options, args);
    case "gui":
      return gui(ctx, options, args);
    case "mouse":
      return mouse(ctx, options, args);
    case "verify":
      return verifySync(ctx, options, args[0]);
    case "sourcemap":
      return sourcemapCommand(ctx, options, args[0]);
    case "precommit":
      // The git hook Quack's setting installs (auto/precommit.ts): 9 stops the commit
      return runPrecommit({
        cwd: ctx.cwd,
        out: ctx.err,
        registry: ctx.info.registry,
        ask: (files, texts, absent) => client.post("/api/analyze", { files, feature: "precommit", ...(texts ? { texts } : {}), ...(absent ? { absent } : {}) }, 60_000).catch(() => null),
      });
    case "analyze":
      return runAnalyze({
        cwd: ctx.cwd,
        root: options.path,
        files: [...args, ...(options.files ? options.files.split(",").map((f) => f.trim()).filter(Boolean) : [])],
        json: options.json,
        warnings: options.warnings,
        ...(options.linter ? { linter: options.linter } : {}),
        out: ctx.out,
        placeFolders: async () => ((await client.get("/api/state")).places as Place[]).map((p) => p.folder),
        // only a play already running is read: analyze never starts one
        live: {
          places: async () => ((await client.get("/api/state")).places as Place[]).map((p) => ({ folder: p.folder, name: placeLabel(p), id: p.placeId })),
          // no daemon or no Studio for the place: no play either
          playing: async (placeId) => {
            const status = await studio(ctx, { placeId, folder: "" }, "playtest", { action: "status" }, 5000).catch(() => null);
            return !!(status?.editConnected && status?.playing);
          },
          evalServer: (placeId, code, timeoutMs) => studio(ctx, { placeId, folder: "" }, "eval", { code, peer: "server", timeoutMs }, timeoutMs),
        },
      });
    case "types":
      return runTypes({
        cwd: ctx.cwd,
        root: options.path,
        files: [...args, ...(options.files ? options.files.split(",").map((f) => f.trim()).filter(Boolean) : [])],
        onlyNew: options.onlyNew,
        json: options.json,
        out: ctx.out,
        // the hub keeps the checker open; no hub (or an older one): this process starts one
        hub: async (body) => {
          try {
            return (await client.post("/api/types", { ...body }, 6 * 60_000)) as TypeReport;
          } catch (error) {
            if (error instanceof HubOffline || (error instanceof HubError && error.status === 404)) return null;
            throw error;
          }
        },
        placeFolders: async () => ((await client.get("/api/state")).places as Place[]).map((p) => p.folder),
      });
    case "test":
      if (!options.headless && (options.base !== undefined || options.workers !== undefined || options.memoryStores || options.slotWait !== undefined)) throw new UsageError("--base, --workers, --memory-stores and --slot-wait go with --headless");
      return runTestCommand({
        cwd: ctx.cwd,
        root: options.path,
        files: [...args, ...(options.files ? options.files.split(",").map((f) => f.trim()).filter(Boolean) : [])],
        filter: options.filter,
        testTimeout: options.timeout,
        ...(options.engine ? { engine: options.engine } : {}),
        json: options.json,
        verbose: options.verbose,
        out: ctx.out,
        ...(options.headless ? { headless: headlessOptions(options) } : {}),
        // the hub's process has the tree loaded already; no hub (or an older one): this process runs it
        hub: async (body) => {
          try {
            return (await client.post("/api/test", body, 15 * 60_000)) as TestReport;
          } catch (error) {
            if (error instanceof HubOffline || (error instanceof HubError && error.status === 404)) return null;
            throw error;
          }
        },
        placeFolders: async () => ((await client.get("/api/state")).places as Place[]).map((p) => p.folder),
      });
    case "changes":
      return changes(ctx, options, args[0]);
    case "perf":
      return perf(ctx, options, args[0]);
    case "logpoint":
      return logpoint(ctx, options, args);
    case "export":
      return exportRbxm(ctx, options, args);
    case "import":
      return importRbxm(ctx, options, args);
    case "inspect":
      return inspectInstance(ctx, options, args);
    case "set":
      return setProperties(ctx, options, args);
    case "simulate":
      return simulate(ctx, options, args[0]);
    case "tabs":
      return tabs(ctx, options, args[0]);
    case "devices":
      return devices(ctx, options, args[0]);
    case "profile":
      return profile(ctx, options, args);
    case "find":
      return findInstances(ctx, options, args[0]);
    case "docs":
      return docs(ctx, options, args);
    case "asset":
      return asset(ctx, options, args);
    case "memory":
      return memory(ctx, options, args[0]);
    case "profiler":
      return profiler(ctx, options, args[0]);
    case "scene":
      return scene(ctx, options, args[0]);
    case "result":
      return requestResult(ctx, options, args);
    case "place":
      return placeCommand(ctx, options, args);
    case "selection":
      return selectionCommand(ctx, options, args);
    case "generate":
      return generate(ctx, options, args);
    case "micro":
      return micro(ctx, options, args[0]);
    case "datastore":
      return datastoreCommand(ctx, options, args);
    case "config":
      return configCommand(ctx, options, args);
    case "luau":
      return luauCommand(ctx, options, args);
    case "game-server":
      return gameServerCommand(ctx, options, args);
    case "move":
      return move(ctx, options, args);
    case "universe":
    case "servers":
    case "message":
    case "memory-store":
    case "leaderboard":
    case "ban":
      return liveCommand({
        out: ctx.out, json: options.json, command: ctx.info.command,
        cloudCall: (op, opArgs) => cloudCall(ctx, op, opArgs),
        placeId: (query) => placeIdArg(ctx, query),
        roblox: () => rbx(ctx),
      }, options, command, args);
  }
  throw new UsageError(`unknown command ${command}. Run ${ctx.info.command} --help.`);
}

async function aiClients(ctx: ControlContext, options: Options, connect: boolean, names: string[]): Promise<number> {
  const env = ctx.clients ?? defaultClientsEnv();
  const unknown = names.filter((n) => !CLIENTS.some((kind) => n === kind || (!SINGLE_FOLDER.includes(kind) && n.startsWith(`${kind}:`))));
  if (unknown.length) throw new UsageError(`connect-ai takes ${CLIENTS.join(", ")}, not ${unknown.join(", ")}`);
  let found: ClientStatus[];
  if (options.exact && connect && !names.length) throw new UsageError("connect-ai --exact takes the id of each folder to set up");
  if (connect) {
    if (!ctx.server) throw new UsageError("connect-ai runs only from the installed command");
    found = await connectClients(ctx.info, ctx.server, env, names, options.exact);
  } else found = await listClients(ctx.info, env);
  const name = serverName(ctx.info);
  ctx.out(options.json ? JSON.stringify({ server: name, clients: found }, null, 2) : found.map((c) =>
    `${c.label}: ${!c.installed ? "not installed" : c.connected ? `has ${name}` : `no ${name}`}${c.guarded ? ", Quack's guard on" : ""}${c.rule ? `, rule ${c.rule}` : ""}${c.problem ? ` (${c.problem})` : ""}`).join("\n"));
  return found.some((c) => c.problem) ? EXIT.error : EXIT.ok;
}

/** A command's answer: its JSON with --json, else its text */
function printResult(ctx: ControlContext, options: Options, result: any, text: (result: any) => string): number {
  ctx.out(options.json ? JSON.stringify(result, null, 2) : text(result));
  return EXIT.ok;
}

/** --out: the picture an answer names copied where the user asked, and the answer names the copy */
function copyOut(ctx: ControlContext, out: string, result: any): void {
  const target = path.resolve(ctx.cwd, out);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(result.file, target);
  result.file = target;
}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new UsageError(`usage: ${usage}`);
  return value;
}

interface Place {
  placeId: string;
  name?: string;
  folder: string;
  conflicts?: number;
}

const placeLabel = (place: Place) => (place.name ? `${place.name} (${place.placeId})` : place.placeId);

const sameOrInside = (folder: string, target: string) => {
  const rel = path.relative(folder, target);
  // "..cache" is a folder inside; only ".." itself or "../..." leaves
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The registered place whose folder holds the cwd (the innermost one) */
function placeHoldingCwd(ctx: ControlContext, places: Place[]): Place | undefined {
  const cwd = process.platform === "win32" ? ctx.cwd.toLowerCase() : ctx.cwd;
  return places
    .filter((p) => sameOrInside(process.platform === "win32" ? p.folder.toLowerCase() : p.folder, cwd))
    .sort((a, b) => b.folder.length - a.folder.length)[0];
}

/** Whether a checkout of its own (a .git file or folder) lies between `folder` and the cwd below it */
function nestedCheckout(folder: string, cwd: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const stop = norm(folder);
  for (let dir = path.resolve(cwd); norm(dir) !== stop; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  return false;
}

/**
 * What the cwd says about the place left out: the place whose folder holds it ("folder"), else the
 * one place whose repository a git worktree in the cwd belongs to ("worktree"), or the several that
 * share it. A worktree nested inside a synced checkout (.claude/worktrees/...) is a worktree, not
 * that checkout's folder. `elsewhere`: the cwd is inside some git checkout (git asked, or a .git on
 * the way up when git cannot answer) or some synced project (a sync/ folder or a project file), so
 * the only place registered is not taken for it.
 *
 * One rule past the first line: when the cwd sits in a checkout whose repository could not be told
 * (git missing, an error, the timeout, or a place's folder git could not read), no place is taken,
 * neither the folder holding it nor the only one. In doubt, asking wins.
 */
async function placeOfCwd(ctx: ControlContext, places: Place[]): Promise<{ place?: Place; how?: "folder" | "worktree"; several?: Place[]; elsewhere: boolean }> {
  const here = placeHoldingCwd(ctx, places);
  if (here && !nestedCheckout(here.folder, ctx.cwd)) return { place: here, how: "folder", elsewhere: false };
  const mine = await placesOfRepository(ctx.cwd, places, true);
  // Not told: `here` set means a .git lies between its folder and the cwd, so the cwd is in a checkout
  if (mine === undefined) return { elsewhere: here !== undefined || checkoutAbove(ctx.cwd) || projectRoot(ctx.cwd) !== null };
  if (mine.length === 1) return { place: mine[0], how: here && mine[0] === here ? "folder" : "worktree", elsewhere: false };
  if (mine.length > 1) return { several: mine, elsewhere: true };
  // A repository told apart that no place syncs, inside the folder (a submodule): still the folder's
  if (here) return { place: here, how: "folder", elsewhere: false };
  return { elsewhere: true };
}

/** Whether the cwd or a folder above it holds a .git (a checkout), with no git needed */
function checkoutAbove(cwd: string): boolean {
  for (let dir = path.resolve(cwd); ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/**
 * The place left out when the cwd named none: the only one registered, and only from a folder that
 * belongs to nothing else (no git checkout, no other synced project)
 */
function placeLeftOut(ctx: ControlContext, places: Place[], pick: { several?: Place[]; elsewhere: boolean }): Place {
  if (places.length === 0) throw new UsageError(`No place is registered with ${ctx.info.appName}.`);
  if (pick.several) throw new UsageError(`More than one place syncs this repository; name one:\n${pick.several.map((p) => `  ${placeLabel(p)}`).join("\n")}`);
  if (places.length === 1 && !pick.elsewhere) return places[0];
  throw new UsageError(`Which place? Name one, or run this inside its folder:\n${places.map((p) => `  ${placeLabel(p)}`).join("\n")}`);
}

/**
 * An id, a name or part of one; none: the place whose folder holds the cwd, else the one a git
 * worktree in the cwd belongs to, else the only one registered (never from inside another repository)
 */
async function resolvePlace(ctx: ControlContext, query: string | undefined, state?: any): Promise<Place> {
  state ??= await ctx.client.get("/api/state");
  const places: Place[] = state.places;
  if (places.length === 0) throw new UsageError(`No place is registered with ${ctx.info.appName}.`);
  const list = () => places.map((p) => `  ${placeLabel(p)}`).join("\n");
  if (!query) {
    const pick = await placeOfCwd(ctx, places);
    return pick.place ?? placeLeftOut(ctx, places, pick);
  }
  const byId = places.find((p) => p.placeId === query);
  if (byId) return byId;
  if (/^\d+$/.test(query)) throw new UsageError(`Place ${query} is not registered with ${ctx.info.appName}:\n${list()}`);
  const lower = query.toLowerCase();
  const exact = places.filter((p) => p.name?.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = places.filter((p) => p.name?.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new UsageError(`"${query}" names more than one place:\n${partial.map((p) => `  ${placeLabel(p)}`).join("\n")}`);
  throw new UsageError(`No place called "${query}":\n${list()}`);
}

/** A conflict id names no place: the one named, else the place whose merges hold it */
async function placeOfConflict(ctx: ControlContext, id: string, query: string | undefined): Promise<Place> {
  if (query) return resolvePlace(ctx, query);
  const state = await ctx.client.get("/api/state");
  for (const place of state.places as Place[]) {
    const merges = await ctx.client.get("/api/merges", { placeId: place.placeId });
    if (merges.conflicts.some((c: any) => c.agentVersion === id) || merges.entries.some((e: any) => e.agentVersion === id)) return place;
  }
  throw new UsageError(`No place has a conflict ${id}. ${ctx.info.command} conflicts lists them.`);
}

function choiceText(choice: any): string {
  if (choice.kind === "setup") return "Set up asked in Studio";
  if (choice.kind === "secondStudio") return "a second Studio wants this place";
  const other = choice.other ?? {};
  return other.kind === "standalone" ? `folder synced by a standalone Quack (pid ${other.pid})` : `folder synced by another hub (port ${other.port})`;
}

function aiText(ai: any): string {
  if (!ai) return "checking";
  switch (ai.state) {
    case "ready":
      return `on, ${ai.provider}`;
    case "off":
      return "off";
    case "none":
      return "off (neither Claude Code nor Codex is installed and logged in)";
    case "choose":
      return "waiting for a choice between claude and codex";
  }
  return String(ai.state);
}

function formatStatus(ctx: ControlContext, state: any): string {
  const now = Date.now();
  // A hub from an older install may not report its build or the AI yet
  const lines = [`${ctx.info.appName} hub on ${ctx.client.port}, build ${state.build ?? "unknown"}${state.paused ? ", PAUSED" : ""}`];
  if ("ai" in state) lines.push(`AI merge: ${aiText(state.ai)}`);
  lines.push("");
  const sessions = new Map<string, any>(state.sessions.map((s: any) => [s.placeId, s]));
  if (state.places.length === 0) lines.push("No place registered.");
  else {
    lines.push(table(["PLACE", "ID", "STUDIO", "INSTANCES", "SCRIPTS", "CONFLICTS"], state.places.map((p: any) => {
      const s = sessions.get(p.placeId);
      const studio = !s ? "-" : s.daemonAnswering === false ? "daemon not answering" : s.studioConnected ? `connected ${ago(now, s.studioSince)}` : "daemon only";
      return [p.name ?? "", p.placeId, studio, s?.instances?.toLocaleString("en-US") ?? "", s?.scripts?.toLocaleString("en-US") ?? "", p.conflicts ? String(p.conflicts) : ""];
    })));
  }
  for (const choice of state.pending) lines.push(`Waiting for a choice: ${choice.placeName ?? choice.placeId}, ${choiceText(choice)} (${ctx.info.command} choices)`);
  for (const refusal of state.refused) lines.push(`Refused ${ago(now, refusal.at)} ago: ${refusal.placeName ?? refusal.placeId}: ${refusal.why}`);
  return lines.join("\n");
}

async function log(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const ansi = ctx.color && !options.json ? 1 : undefined;
  let chunk = await ctx.client.get("/api/log", { placeId: place.placeId, ansi });
  const emit = (text: string) => {
    if (!text) return;
    if (!options.json) {
      ctx.out(text.replace(/\n$/, ""));
      return;
    }
    for (const line of text.split("\n")) if (line) ctx.out(JSON.stringify({ line }));
  };
  emit(chunk.text);
  if (!options.follow) return EXIT.ok;
  for (;;) {
    await sleep(ctx.pollMs ?? 500);
    chunk = await ctx.client.get("/api/log", { placeId: place.placeId, from: chunk.next, ansi });
    if (chunk.reset && !options.json) ctx.out("----- the log was cut or replaced -----");
    emit(chunk.text);
  }
}

async function ai(ctx: ControlContext, options: Options, choice: string | undefined, name: string | undefined): Promise<number> {
  let status;
  if (choice === undefined) status = await ctx.client.get("/api/ai", { refresh: options.refresh ? 1 : undefined });
  else if (choice === "on" || choice === "off") status = await ctx.client.post("/api/ai", { ai: choice === "on" });
  else if (choice === "claude" || choice === "codex") status = await ctx.client.post("/api/ai", { ai: true, provider: choice });
  else if (choice === "model") return aiModel(ctx, options, name);
  else throw new UsageError("ai [on|off|claude|codex|model [<name>|default]]");
  const detected = Object.entries(status.detected as Record<string, any>).map(([name, d]) =>
    `  ${name}: ${!d.installed ? "not installed" : !d.loggedIn ? "not logged in" : `ready${d.model ? `, ${d.model}` : ""}`}${d.problem ? ` (${d.problem})` : ""}`);
  ctx.out(options.json ? JSON.stringify(status, null, 2) : [`AI merge: ${aiText(status.effective)}`, ...detected, `Settings: ${status.file}`].join("\n"));
  return EXIT.ok;
}

/**
 * `ai model`: the models of the AI in use, the saved one starred; `ai model <name>` picks one
 * ("default": Sonnet for Claude Code, Codex's own default for Codex)
 */
async function aiModel(ctx: ControlContext, options: Options, name: string | undefined): Promise<number> {
  const status = await ctx.client.get("/api/ai");
  const provider = status.effective?.provider as "claude" | "codex" | null;
  if (!provider) throw new UsageError(`no AI in use (${aiText(status.effective)}): pick one with \`ai claude\` or \`ai codex\` first`);
  const field = provider === "claude" ? "model" : "codexModel";
  if (name === undefined) {
    const current = status.settings?.[field] ?? "";
    const models: string[] = [...(provider === "codex" ? [""] : []), ...(status.detected?.[provider]?.models ?? [])];
    const list = models.map((m) => `${m === current ? "*" : ""}${m || "default"}`).join(" ");
    ctx.out(options.json ? JSON.stringify({ provider, current, models }) : `${provider}: ${list}`);
    return EXIT.ok;
  }
  const value = name === "default" ? (provider === "claude" ? "sonnet" : "") : name;
  const saved = await ctx.client.post("/api/ai", { [field]: value });
  // A hub from before the model choice answers 200 and saves nothing
  if (saved.settings?.[field] !== value) throw new Error(`the hub did not save the model: it is older than this command (restart the hub from ${ctx.info.appName})`);
  ctx.out(options.json ? JSON.stringify(saved, null, 2) : `AI merge model (${provider}): ${saved.settings?.[field] || "default"}`);
  return EXIT.ok;
}

async function open(ctx: ControlContext, options: Options, query: string): Promise<number> {
  // An unregistered id opens too: the plugin's Set up registers it from there
  let place: Place;
  try {
    place = await resolvePlace(ctx, query);
  } catch (error) {
    if (!/^\d+$/.test(query) || error instanceof HubOffline) throw error;
    place = { placeId: query, folder: "" };
  }
  // Quack: a second Studio on a place already open takes it from the first one (Roblox keeps one
  // edit session per user: "disconnected because you have joined a game from another device"), and
  // its unsaved work goes to an auto-recovery file. Exxo place, 12/12/26: an AI that reopened
  // after a drop closed the Studio another one was building in. --force opens it anyway.
  if (!options.force) {
    const sessions: any[] = await ctx.client.get("/api/sessions").then((answer: any) => answer.sessions ?? [], () => []);
    const session = sessions.find((s) => s.placeId === place.placeId);
    if (session?.studioConnected) {
      const result = { ok: true, placeId: place.placeId, alreadyOpen: true };
      ctx.out(options.json ? JSON.stringify(result) : `${placeLabel(place)} is already open in Studio and connected: not opening a second one (it would close the place in the first). --force opens it anyway.`);
      return EXIT.ok;
    }
  }
  await ctx.openUri(`roblox-studio:1+task:EditPlace+placeId:${place.placeId}+universeId:0`);
  if (!options.json) ctx.out(`Opening ${placeLabel(place)} in Studio.`);
  if (!options.wait) {
    if (options.json) ctx.out(JSON.stringify({ ok: true, placeId: place.placeId }));
    return EXIT.ok;
  }
  return wait(ctx, { ...options, connected: true, timeout: options.timeout ?? 300 }, place.placeId);
}

/**
 * A place file (.rbxl / .rbxlx) in a Studio of its own: a saved version from `place download`,
 * or any local file. It has no place id, so the hub never takes it for a second Studio of a
 * registered place (measured with chrrxs 05/11/26: it shows as place 0).
 */
async function openFile(ctx: ControlContext, options: Options): Promise<number> {
  const file = path.resolve(ctx.cwd, options.file!);
  if (!/\.rbxlx?$/i.test(file)) throw new UsageError("--file must be an .rbxl or .rbxlx place file");
  if (!fs.existsSync(file)) throw new UsageError(`no such file: ${file}`);
  await ctx.openUri(file);
  if (options.json) ctx.out(JSON.stringify({ ok: true, file }));
  else ctx.out(`Opening ${file} in Studio.`);
  return EXIT.ok;
}

/**
 * Until the place's Studio is connected and, unless --connected, nothing has crossed between
 * it and its daemon for --idle ms. The quiet is counted from the call too: a save just made
 * waits out the watcher's debounce before its patch counts as the last activity.
 */
async function wait(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  let place: Place;
  try {
    place = await resolvePlace(ctx, query);
  } catch (error) {
    // A place id not registered yet (open --wait before Set up): its session shows up once it is
    if (!query || !/^\d+$/.test(query) || error instanceof HubOffline) throw error;
    place = { placeId: query, folder: "" };
  }
  const idle = options.idle ?? 1500;
  const timeoutMs = (options.timeout ?? 120) * 1000;
  const started = Date.now();
  let quietFrom = started;
  let fixed: string[] | undefined;
  let said = false;
  for (;;) {
    const { sessions } = await ctx.client.get("/api/sessions");
    const session = sessions.find((s: any) => s.placeId === place.placeId);
    const now = Date.now();
    if (session?.studioConnected) {
      const quietSince = Math.max(quietFrom, session.lastActivity ?? 0, session.studioSince ?? 0);
      // A hub from before syncedAt sends none (undefined): there only the quiet counts
      const synced = session.syncedAt === undefined || (session.syncedAt !== null && session.syncedAt >= (session.studioSince ?? 0));
      if (options.connected) {
        const result = { ok: true, placeId: place.placeId, instances: session.instances, scripts: session.scripts, waitedMs: now - started };
        ctx.out(options.json ? JSON.stringify(result) : `${placeLabel(place)} is connected.`);
        return EXIT.ok;
      }
      if (synced && now - quietSince >= idle) {
        // Script files with no instance in Studio: a new file the sync never created (a merge
        // whose watcher events were lost) shows here instead of at the next play. A hub from
        // before the check answers 404: nothing to list
        const unsynced: string[] | undefined = await ctx.client
          .get("/api/unsynced", { placeId: place.placeId })
          .then((answer: any) => answer.files, () => undefined);
        // --fix: the daemon sends their creates again, once; then the quiet is waited for anew
        if (options.fix && fixed === undefined && unsynced?.length) {
          await ctx.client.post("/api/unsynced", { placeId: place.placeId });
          fixed = unsynced;
          quietFrom = Date.now();
          if (!options.json) ctx.out(`Sending the create of ${unsynced.length} script file(s) again...`);
          await sleep(ctx.pollMs ?? 250);
          continue;
        }
        const repaired = fixed?.filter((file) => !unsynced?.includes(file));
        const result = { ok: true, placeId: place.placeId, instances: session.instances, scripts: session.scripts, waitedMs: now - started, unsynced, ...(fixed ? { repaired } : {}) };
        if (options.json) {
          ctx.out(JSON.stringify(result));
        } else if (unsynced?.length) {
          if (repaired?.length) ctx.out(`${repaired.length} script file(s) now have their instance in Studio.`);
          ctx.out(`${placeLabel(place)} is connected, but ${unsynced.length} script file(s) on disk have no instance in Studio the sync knows:`);
          for (const file of unsynced) ctx.out(`  ${file}`);
          // Saving it again is an edit of a file nothing maps: only a create maps it
          if (!options.fix) ctx.out(`Run \`${ctx.info.command} wait --fix\` to send their creates again (Studio reuses a script already there, no duplicate).`);
        } else {
          if (repaired?.length) ctx.out(`${repaired.length} script file(s) now have their instance in Studio.`);
          ctx.out(`${placeLabel(place)} is connected and in sync.`);
        }
        return EXIT.ok;
      }
    } else if (!said && !options.json) {
      ctx.out(`Waiting for Studio to connect ${placeLabel(place)}...`);
      said = true;
    }
    if (now - started > timeoutMs) {
      throw new Timeout(session?.studioConnected
        ? `${placeLabel(place)} kept syncing for ${options.timeout ?? 120} s.`
        : `Studio did not connect ${placeLabel(place)} within ${options.timeout ?? 120} s.`);
    }
    await sleep(ctx.pollMs ?? 250);
  }
}

interface Check {
  ok: boolean | "warn";
  what: string;
  detail?: string;
}

async function doctor(ctx: ControlContext, options: Options): Promise<number> {
  const checks: Check[] = [];
  const [major, minor] = process.versions.node.split(".").map(Number);
  // 22.15: its zlib reads zstd, how Roblox compresses newer .rbxl files (the import of a saved version)
  checks.push({ ok: major > 22 || (major === 22 && minor >= 15), what: `Node ${process.versions.node}`, detail: "Quack needs 22.15 or newer" });

  let state: any;
  try {
    state = await ctx.client.get("/api/state");
    checks.push({ ok: true, what: `Hub answers on ${ctx.client.port}, build ${state.build ?? "unknown"}` });
  } catch (error) {
    checks.push({ ok: false, what: `Hub on ${ctx.client.port}`, detail: `${(error as Error).message}. Is ${ctx.info.appName} running?` });
  }

  const installed = ctx.bundleDir ? readText(path.join(ctx.bundleDir, "BUILD")) : undefined;
  if (state && installed) {
    checks.push(state.build === installed
      ? { ok: true, what: "The hub is the one this install ships" }
      : { ok: "warn", what: "The hub running is from another install", detail: `running ${state.build}, installed ${installed}: Restart hub in the app, or ${ctx.info.command} restart-hub` });
  }

  const plugins = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Roblox", "Plugins");
  const pluginFile = path.join(plugins, ctx.info.plugin);
  const shipped = ctx.bundleDir ? path.join(ctx.bundleDir, "..", "plugin", ctx.info.plugin) : undefined;
  if (!fs.existsSync(pluginFile)) checks.push({ ok: false, what: `Plugin ${ctx.info.plugin}`, detail: `not in ${plugins}: ${ctx.info.appName} installs it when it starts` });
  else if (shipped && fs.existsSync(shipped) && !samePluginCode(fs.readFileSync(shipped, "utf8"), fs.readFileSync(pluginFile, "utf8"))) {
    checks.push({ ok: "warn", what: `Plugin ${ctx.info.plugin} differs from the one ${ctx.info.appName} ships`, detail: "restart the app to install it, then reopen the places in Studio" });
  } else checks.push({ ok: true, what: `Plugin ${ctx.info.plugin} installed` });

  if (state) {
    for (const place of state.places as Place[]) {
      if (!fs.existsSync(place.folder)) checks.push({ ok: false, what: `${placeLabel(place)}: folder missing`, detail: place.folder });
    }
    if (state.places.length) checks.push({ ok: true, what: `${state.places.length} place(s) registered` });
    if (state.paused) checks.push({ ok: "warn", what: "The hub is paused", detail: `${ctx.info.command} resume` });
    for (const choice of state.pending) checks.push({ ok: "warn", what: `${choice.placeName ?? choice.placeId} waits for a choice`, detail: choiceText(choice) });
    const conflicts = state.places.reduce((n: number, p: any) => n + (p.conflicts ?? 0), 0);
    if (conflicts) checks.push({ ok: "warn", what: `${conflicts} conflict(s) waiting`, detail: `${ctx.info.command} conflicts` });
  }

  if (options.json) ctx.out(JSON.stringify(checks, null, 2));
  else for (const c of checks) ctx.out(`${c.ok === true ? "ok  " : c.ok === "warn" ? "warn" : "FAIL"}  ${c.what}${c.detail && c.ok !== true ? `\n      ${c.detail}` : ""}`);
  return checks.some((c) => c.ok === false) ? EXIT.error : EXIT.ok;
}

/**
 * True when the installed plugin is the shipped one. The app writes its version over the
 * shipped placeholder when it installs the plugin (stamp_plugin in app/src-tauri/src/main.rs),
 * so the installed copy is compared with that one line put back.
 */
export function samePluginCode(shipped: string, installed: string): boolean {
  const unstamped = installed.replace(/(QuackService\.APP_VERSION = ")[^"]*"/, '$1@@quack-app-version@@"');
  return unstamped === shipped;
}

/** The hub stops with its daemons; the app sees it gone and starts the hub it ships */
async function restartHub(ctx: ControlContext, options: Options): Promise<number> {
  const before = await ctx.client.get("/api/state");
  try {
    // A restart: the daemons keep running, and a Studio connected to its daemon keeps syncing
    await ctx.client.post("/api/shutdown", { handoff: true, ...(options.daemons ? { replaceDaemons: true } : {}) });
  } catch (error) {
    if (error instanceof HubError && error.status === 404) throw new Error("This hub was not started by the app and cannot be stopped from here.");
    throw error;
  }
  if (!options.json) ctx.out(`Stopping the hub (build ${before.build})...`);
  const poll = ctx.pollMs ?? 250;
  const stopBy = Date.now() + 15_000;
  // Gone, or already replaced between two polls (a new hub has another startedAt)
  for (;;) {
    let state: any;
    try {
      state = await ctx.client.get("/api/state");
    } catch (error) {
      if (error instanceof HubOffline) break;
      throw error;
    }
    // A hub from before startedAt existed reports none: the new one reporting one is a change too
    if (state.startedAt !== before.startedAt) break;
    if (Date.now() > stopBy) throw new Error("The hub did not stop within 15 s.");
    await sleep(poll);
  }
  const startBy = Date.now() + (options.timeout ?? 30) * 1000;
  for (;;) {
    try {
      const state = await ctx.client.get("/api/state");
      ctx.out(options.json ? JSON.stringify({ ok: true, before: before.build, after: state.build }) : `The hub is back, build ${state.build}. Studios reconnect on their own.`);
      return EXIT.ok;
    } catch (error) {
      if (!(error instanceof HubOffline)) throw error;
    }
    if (Date.now() > startBy) throw new Timeout(`The hub stopped and nothing started it again: is ${ctx.info.appName} running?`);
    await sleep(poll);
  }
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function ago(now: number, since: number | undefined): string {
  if (!since) return "";
  const s = Math.max(0, Math.round((now - since) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
  return `${Math.floor(s / 86400)}d`;
}

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : (c ?? "").padEnd(widths[i]))).join("  ").trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}

/** A folder's git repository (its common dir, shared by every worktree) and the root of its checkout */
async function gitRepository(dir: string): Promise<{ common: string; top: string } | undefined> {
  // No --path-format: a git older than 2.31 echoes it back as a line. --git-common-dir is then
  // relative to `dir` in the main checkout (".git") and absolute in a worktree.
  const out = await gitOut(dir, ["rev-parse", "--git-common-dir", "--show-toplevel"]);
  const lines = out?.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!lines || lines.length !== 2 || !lines[0] || !path.isAbsolute(lines[1])) return undefined;
  return { common: realFolder(path.resolve(dir, lines[0])), top: realFolder(lines[1]) };
}

/**
 * Variables that point git at a repository other than the one `-C` finds: git exports GIT_DIR and
 * friends to its hooks and to `rebase --exec`, and a command run from one would otherwise see every
 * folder as part of that repository
 */
const GIT_LOCATORS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];

/**
 * git in `dir`: its output and exit code, or no exit code when git did not run to its end (missing,
 * killed at the timeout); never blocks the event loop (the MCP server)
 */
async function gitRun(dir: string, args: string[]): Promise<{ out: string; exit?: number }> {
  const { execFile } = await import("node:child_process");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (GIT_LOCATORS.includes(key.toUpperCase())) delete env[key];
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true, timeout: 10_000, env }, (error, stdout) => {
      if (!error) return resolve({ out: stdout, exit: 0 });
      const code = (error as NodeJS.ErrnoException & { killed?: boolean }).code;
      resolve({ out: stdout ?? "", exit: typeof code === "number" && !(error as { killed?: boolean }).killed ? code : undefined });
    });
  });
}

/** git's output in `dir`, or undefined when it fails */
async function gitOut(dir: string, args: string[]): Promise<string | undefined> {
  const r = await gitRun(dir, args);
  return r.exit === 0 ? r.out : undefined;
}

/** A folder's real path (links and Windows 8.3 names undone), lowercased on Windows, for comparing */
function realFolder(p: string): string {
  let real = path.resolve(p);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // gone: compared as given
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * The registered places whose folder belongs to the git repository holding `dir` (undefined: `dir`
 * is in none). `trackedOnly` counts only a folder that is its checkout's root or that the checkout's
 * HEAD tracks: a folder lying untracked inside some other repository would otherwise "belong" to it,
 * and so would every worktree of that one. With `trackedOnly` it is also undefined when git could not
 * answer for a place's folder that holds a checkout (git missing, an error, the timeout): that place
 * might be of this repository, and in doubt the caller asks.
 */
async function placesOfRepository(dir: string, places: Place[], trackedOnly: boolean): Promise<Place[] | undefined> {
  const mine = await gitRepository(dir);
  if (!mine) return undefined;
  let unsure = false;
  const belongs = async (place: Place): Promise<boolean> => {
    if (!fs.existsSync(place.folder)) return false;
    const theirs = await gitRepository(place.folder);
    if (!theirs) {
      if (checkoutAbove(place.folder)) unsure = true;
      return false;
    }
    if (theirs.common !== mine.common) return false;
    if (!trackedOnly || theirs.top === realFolder(place.folder)) return true;
    // exit 1: HEAD does not track the folder; anything else is no answer
    const tracked = await gitRun(place.folder, ["rev-parse", "--verify", "-q", "HEAD:./"]);
    if (tracked.exit !== 0 && tracked.exit !== 1) unsure = true;
    return tracked.exit === 0;
  };
  const found = await Promise.all(places.map(belongs));
  if (unsure && trackedOnly) return undefined;
  return places.filter((_, i) => found[i]);
}

/** The place a worktree belongs to: the registered folder of the same git repository */
async function placeOfWorktree(ctx: ControlContext, worktree: string): Promise<Place> {
  const state = await ctx.client.get("/api/state");
  const matches = await placesOfRepository(worktree, state.places as Place[], false);
  if (!matches) throw new UsageError(`${worktree} is not inside a git repository. Run ${ctx.info.command} play inside a worktree, or pass -w <folder>.`);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new UsageError(`No place registered with ${ctx.info.appName} syncs a folder of this repository.`);
  throw new UsageError(`More than one place syncs this repository; name one:\n${matches.map((p) => `  ${placeLabel(p)}`).join("\n")}`);
}

/** A hub or daemon from before 08/11/26 plays one worktree at a time: the executor reads this line */
export const ONE_AT_A_TIME = "plays one worktree at a time";

async function play(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const list = [...new Set((options.worktrees.length ? options.worktrees : ["."]).map((w) => path.resolve(ctx.cwd, w)))];
  const worktree = list[0];
  const several = list.length > 1;
  const place = query ? await resolvePlace(ctx, query) : await placeOfWorktree(ctx, worktree);
  // the branch's specs, with the branch's scripts, while the play swaps it in (one worktree)
  const tests = several ? { promise: Promise.resolve(""), cancel: () => {} } : testsBeforePlay(ctx, place.placeId, worktree);
  const said = async () => {
    const warning = await afterPlay(tests.promise, PLAY_TESTS_WAIT_MS, tests.cancel);
    if (warning) ctx.err(warning);
  };
  try {
    return await playWorktrees(ctx, options, place, list, worktree, several);
  } finally {
    await said();
  }
}

async function playWorktrees(ctx: ControlContext, options: Options, place: Place, list: string[], worktree: string, several: boolean): Promise<number> {
  let started: any;
  try {
    ({ play: started } = await ctx.client.post("/api/play", several ? { placeId: place.placeId, worktrees: list } : { placeId: place.placeId, worktree }, 70_000));
  } catch (error) {
    // A hub from before 08/11/26 reads only `worktree` and answers 400 to a list
    if (several && error instanceof HubError && error.status === 400 && /worktree must be an absolute path/.test(error.message)) {
      throw new Error(`The hub ${ONE_AT_A_TIME} (it is older than this command): restart the hub, or play each worktree on its own.`);
    }
    throw error;
  }
  if (several && !Array.isArray(started?.worktrees)) {
    // A daemon from before 08/11/26 behind a newer hub: it played the first worktree only
    ctx.err(`The place's daemon ${ONE_AT_A_TIME} (it is older than this command): only ${started?.worktree ?? worktree} is in this play.`);
  }
  if (!started?.result?.ok) {
    const why = started?.result?.error ?? "the swap did not finish";
    if (options.json) ctx.out(JSON.stringify({ play: started }, null, 2));
    else {
      ctx.err(`Play of ${list.join(", ")} in ${placeLabel(place)} failed: ${why}`);
      // Which scripts, as Studio said it (before 25/10/26 only "could not be swapped in" came out)
      for (const line of started?.result?.failed ?? []) ctx.err(`  ${line}`);
      for (const line of started?.conflicts ?? []) ctx.err(`  conflict: ${line}`);
      if (several) for (const part of started?.worktrees ?? []) if (part.swapFailed?.length) ctx.err(`  refused for ${part.worktree}: ${part.swapFailed.length} script(s)`);
    }
    return EXIT.error;
  }
  // The play session's check comes once its plugin loads (seconds after the game's scripts)
  const deadline = Date.now() + (options.timeout ?? 60) * 1000;
  let state = started;
  while (!state.verify && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, ctx.pollMs ?? 500));
    const latest = (await ctx.client.get("/api/play", { placeId: place.placeId })).play;
    // Another play of this place started meanwhile: its result is not this one's
    if (latest && latest.id !== started.id) throw new Error("another play of this place started before this one's check came back");
    if (latest) state = latest;
  }
  const parts: any[] = Array.isArray(state.worktrees) && state.worktrees.length > 1 ? state.worktrees : [];
  if (options.json) {
    ctx.out(JSON.stringify({ play: state }, null, 2));
  } else if (parts.length) {
    ctx.out(`Playing ${parts.length} worktrees in ${placeLabel(place)}: ${state.patches} changed, ${state.creates} new, ${state.disables} turned off.`);
    ctx.out(`The place in edit mode held the branches for ${Math.round(state.result.windowMs ?? 0)} ms, and has its own scripts again.`);
    if (state.result.closedTabs?.length) ctx.out(`Closed the Studio tab of ${state.result.closedTabs.join(", ")} first, so the play takes the branch's text.`);
    if (!state.verify) ctx.err("The play session did not report its check (closed early, or a plugin without play support).");
    for (const part of parts) {
      ctx.out(`${part.worktree}: ${part.patches} changed, ${part.creates} new, ${part.disables} turned off.`);
      if (part.checks === 0) ctx.out("  The branch brings no script change since it forked from the place's folder.");
      for (const line of part.skipped ?? []) ctx.out(`  not carried: ${line}`);
      for (const line of part.conflicts ?? []) ctx.out(`  conflict: ${line}`);
      if (!part.verify) continue;
      if (part.verify.ok) ctx.out(`  Checked inside the play: ${part.verify.passed} of ${part.checks} have the branch.`);
      else {
        ctx.err(`  The play session does NOT have ${part.worktree}'s branch: ${part.verify.failed.slice(0, 10).join("; ")}`);
        if (part.verify.failed.some((line: string) => line.includes("has the place's text"))) ctx.err(`  Likely cause: ${PLAY_TAB_HINT}.`);
      }
      if (part.verify.unverified?.length) ctx.out(`  ${part.verify.unverified.length} swapped script(s) were gone before the check (the game removed them), so not checked.`);
    }
  } else {
    ctx.out(`Playing ${state.worktree} in ${placeLabel(place)}: ${state.patches} changed, ${state.creates} new, ${state.disables} turned off.`);
    if (state.checks === 0) ctx.out("The branch brings no script change since it forked from the place's folder: this play runs the place as Studio has it.");
    ctx.out(`The place in edit mode held the branch for ${Math.round(state.result.windowMs ?? 0)} ms, and has its own scripts again.`);
    if (state.result.closedTabs?.length) ctx.out(`Closed the Studio tab of ${state.result.closedTabs.join(", ")} first, so the play takes the branch's text.`);
    for (const line of state.skipped ?? []) ctx.out(`  not carried: ${line}`);
    for (const line of state.conflicts ?? []) ctx.out(`  conflict: ${line}`);
    // A hub from before 25/10/26 does not say how many checks it sent
    const total = state.checks ?? state.verify?.passed;
    if (!state.verify) ctx.err("The play session did not report its check (closed early, or a plugin without play support).");
    else if (state.verify.ok) ctx.out(`Checked inside the play: ${state.verify.passed} of ${total} have the branch.`);
    else {
      ctx.err(`The play session does NOT have the branch: ${state.verify.failed.slice(0, 10).join("; ")}`);
      if (state.verify.failed.some((line: string) => line.includes("has the place's text"))) ctx.err(`  Likely cause: ${PLAY_TAB_HINT}.`);
    }
    if (state.verify?.unverified?.length) ctx.out(`  ${state.verify.unverified.length} swapped script(s) were gone before the check (the game removed them), so not checked.`);
  }
  if (!state.verify) return EXIT.timeout;
  // Several worktrees: ok only when every one of them is in the play
  if (several && !(Array.isArray(state.worktrees) && state.worktrees.length === list.length)) return EXIT.error;
  return state.verify.ok ? EXIT.ok : EXIT.error;
}

/**
 * One Studio tool call through the hub (`/api/studio`), answered by the place's daemon once
 * Studio has. `waitMs` is how long the tool itself may take; the hub and daemon add their margin.
 */
async function studio(ctx: ControlContext, place: Place, tool: string, args: Record<string, unknown>, waitMs = 60_000): Promise<any> {
  try {
    const player = PLAYER.get(ctx);
    const result = (await ctx.client.post("/api/studio", { placeId: place.placeId, tool, args: { ...args, caller: ctx.caller ?? "cli", ...(player ? { player } : {}) } }, waitMs + 40_000)).result;
    if ((Array.isArray(result?.newErrors) && result.newErrors.length) || result?.repeatedErrors) NOTES.get(ctx)?.push(newErrorsText(result.newErrors ?? [], result.repeatedErrors));
    return result;
  } catch (error) {
    if (error instanceof HubError && error.status === 404 && error.message === "not found") {
      throw new Error(`The hub is older than this command: restart it (${ctx.info.command} restart-hub).`);
    }
    if (error instanceof HubError && /daemon answered 404|no Studio tools/.test(error.message)) {
      throw new Error(`The daemon of ${placeLabel(place)} is older than this command: ${ctx.info.command} restart-hub --daemons.`);
    }
    if (error instanceof HubError) throw new Error(`${placeLabel(place)}: ${error.message}`);
    throw error;
  }
}

/** Lines a command prints after its own answer (the play's new errors), per call */
const NOTES = new WeakMap<ControlContext, string[]>();
/** --player: the client a multiplayer test's call goes to */
const PLAYER = new WeakMap<ControlContext, string>();

/** The play errors logged since the caller's previous Studio call, one line each */
export function newErrorsText(errors: { source: string; message: string; count: number; at?: string }[], repeated = 0): string {
  const again = repeated ? `${repeated} more of errors shown before` : "";
  if (!errors.length) return `The play logged ${again} since the last call.`;
  const lines = errors.map((e) => `  [${e.source}] ${e.message}${e.at && !e.message.includes(e.at) ? ` (at ${e.at})` : ""}${e.count > 1 ? ` (x${e.count})` : ""}`);
  if (again) lines.push(`  (and ${again})`);
  return [`New error${errors.length === 1 && errors[0].count === 1 ? "" : "s"} in the play since the last call (get_runtime_logs has the rest of each):`, ...lines].join("\n");
}

function luauCode(ctx: ControlContext, options: Options): string {
  if (options.code !== undefined && options.file !== undefined) throw new UsageError("give --code or --file, not both");
  if (options.file !== undefined) {
    try {
      return fs.readFileSync(path.resolve(ctx.cwd, options.file), "utf8");
    } catch (error) {
      throw new UsageError(`cannot read ${options.file}: ${(error as Error).message}`);
    }
  }
  if (options.code === undefined || options.code.trim() === "") throw new UsageError("give the Luau as --code=<luau> or --file <path>");
  return options.code;
}

const PEER_NAME: Record<string, string> = { server: "the play server", client: "the play client", edit: "the edit plugin" };

/** eval-server, eval-client and exec: what the code printed, then what it returned or its error */
async function runLuau(ctx: ControlContext, options: Options, command: string, query: string | undefined): Promise<number> {
  const code = luauCode(ctx, options);
  const place = await resolvePlace(ctx, query);
  const timeoutMs = (options.timeout ?? 30) * 1000;
  const result = command === "exec"
    ? await studio(ctx, place, "exec", { code, timeoutMs }, timeoutMs)
    : await studio(ctx, place, "eval", { code, peer: command === "eval-client" ? "client" : "server", timeoutMs }, timeoutMs);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return result.ok ? EXIT.ok : EXIT.error;
  }
  for (const line of result.output ?? []) ctx.out(String(line));
  if (result.ok) {
    const values: string[] = result.values ?? [];
    ctx.out(values.length ? `=> ${values.join(", ")}` : "=> (nothing returned)");
    ctx.out(`(${result.ms} ms in ${PEER_NAME[result.peer] ?? result.peer})`);
    return EXIT.ok;
  }
  ctx.err(`Luau error in ${PEER_NAME[result.peer] ?? result.peer}: ${result.error}`);
  return EXIT.error;
}

/**
 * Quack Test before a play (the playTests setting, his call 23/11/26): affected specs of the folder
 * that plays, run in the hub while Studio starts the play. Resolves the warning to print after the
 * play's own answer, "" when they all pass, the setting is off, there are no specs, or the hub
 * cannot run them. Never a reason not to play
 */
function testsBeforePlay(ctx: ControlContext, placeId: string, folder?: string): { promise: Promise<string>; cancel: () => void } {
  const controller = new AbortController();
  const promise = ctx.client
    .post("/api/test", { feature: "play", placeId, ...(folder ? { folder } : {}) }, 5 * 60_000, controller.signal)
    .then((answer: { disabled?: boolean; report?: TestReport }) => (answer?.report ? playText(answer.report) : ""))
    .catch(() => "");
  return { promise, cancel: () => controller.abort() };
}

/** After the play is up, the specs get this much longer: a stuck spec never holds the play's answer */
const PLAY_TESTS_WAIT_MS = 10_000;

/** The warning, or a line saying the specs were still running once the play's answer waited enough */
export function afterPlay(tests: Promise<string>, waitMs = PLAY_TESTS_WAIT_MS, onTimeout?: () => void): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve(`Quack Test was still running the specs ${Math.round(waitMs / 1000)} s after the play started: \`quack test\` runs them and waits.`);
    }, waitMs);
  });
  return Promise.race([tests, late]).finally(() => clearTimeout(timer));
}

async function playtest(ctx: ControlContext, options: Options, action: string | undefined, query: string | undefined): Promise<number> {
  if (action !== "start" && action !== "stop" && action !== "status") throw new UsageError("usage: playtest start|stop|status [place] [--run]");
  const place = await resolvePlace(ctx, query);
  const timeoutMs = options.timeout === undefined ? undefined : options.timeout * 1000;
  const players = action === "start" ? positiveInt(options.players, "players") : undefined;
  const tests = action === "start" ? testsBeforePlay(ctx, place.placeId) : { promise: Promise.resolve(""), cancel: () => {} };
  let result: any;
  try {
    result = await studio(ctx, place, "playtest", { action, ...(action === "start" ? { mode: options.run ? "run" : "play" } : {}), ...(players ? { players } : {}), ...(timeoutMs ? { timeoutMs } : {}) }, timeoutMs ?? (players ? 120_000 : 60_000));
  } catch (error) {
    tests.cancel();
    throw error;
  }
  const warning = await afterPlay(tests.promise, PLAY_TESTS_WAIT_MS, tests.cancel);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    if (warning) ctx.err(warning);
    return EXIT.ok;
  }
  if (warning) NOTES.get(ctx)?.push(warning);
  if (action === "status") {
    if (!result.editConnected) ctx.out(`${placeLabel(place)}: Studio is not connected.`);
    else if (!result.playing) ctx.out(`${placeLabel(place)}: no play is running.`);
    else ctx.out(`${placeLabel(place)}: a play is running (server: ${result.server}, client: ${result.client}).`);
    return EXIT.ok;
  }
  if (action === "start" && Array.isArray(result.players)) ctx.out(`${placeLabel(place)}: the multiplayer test is running, server and ${result.players.join(", ")} connected in ${result.ms} ms (--player <name> picks a client).`);
  else if (action === "start") ctx.out(`${placeLabel(place)}: the ${result.mode === "run" ? "Run-mode " : ""}play is running, server${result.mode === "run" ? "" : " and client"} connected in ${result.ms} ms.`);
  else ctx.out(`${placeLabel(place)}: the play stopped and Studio is back in edit mode (${result.ms} ms).`);
  return EXIT.ok;
}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--${name} must be a whole number above 0`);
  return n;
}

async function output(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  if (options.peer !== undefined && options.peer !== "server" && options.peer !== "client") throw new UsageError("--peer must be server or client");
  if (options.cursor !== undefined && !/^\d+$/.test(options.cursor)) throw new UsageError("--cursor must be the number a previous read printed");
  const result = await studio(ctx, place, "logs", { cursor: options.cursor, tail: positiveInt(options.tail, "tail"), filter: options.filter, peer: options.peer }, 5000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  if (result.dropped) ctx.out(`(${result.dropped} line(s) after the cursor were dropped from the buffer)`);
  if (result.skipped) ctx.out(`(${result.skipped} earlier line(s) left out; --tail or a newer --cursor reads fewer)`);
  const level: Record<string, string> = { MessageWarning: "WARN ", MessageError: "ERROR ", MessageInfo: "INFO " };
  for (const e of result.entries) {
    const time = new Date(e.t).toTimeString().slice(0, 8);
    ctx.out(`${time} ${e.source === "quack" ? "" : `[${e.source}] `}${level[e.type] ?? ""}${String(e.message).replace(/\r?\n/g, "\n    ")}`);
  }
  if (!result.entries.length) ctx.out(result.playing ? "(nothing new)" : "(nothing new; no play is running)");
  ctx.out(`cursor: ${result.cursor}`);
  return EXIT.ok;
}

async function screenshot(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const result = await studio(ctx, place, "screenshot", { focus: options.focus, width: positiveInt(options.width, "width") }, 40_000);
  if (options.out) copyOut(ctx, options.out, result);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  const scaled = !result.crop && result.width !== result.nativeWidth ? `, scaled down from ${result.nativeWidth}x${result.nativeHeight}` : "";
  const focused = result.focus ? ` (${result.crop ? "cropped to" : "camera on"} ${result.focus})` : "";
  ctx.out(`Screenshot of ${result.peer === "client" ? "the play client" : "Studio in edit mode"}${focused}: ${result.width}x${result.height}${scaled}, ${(result.bytes / 1024).toFixed(0)} KB PNG, ${result.ms} ms`);
  ctx.out(result.file);
  return EXIT.ok;
}

async function key(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  // key <KeyCode> [place], or key [place] --text=<text>
  const keyCode = options.text === undefined ? need(args[0], "key <KeyCode> [place] | key [place] --text=<text>") : undefined;
  const place = await resolvePlace(ctx, options.text === undefined ? args[1] : args[0]);
  const duration = options.duration === undefined ? undefined : Number(options.duration);
  if (duration !== undefined && !Number.isFinite(duration)) throw new UsageError("--duration must be a number of seconds");
  if (options.peer !== undefined && options.peer !== "client" && options.peer !== "edit") throw new UsageError("--peer must be client or edit");
  const result = await studio(ctx, place, "key", { keyCode, text: options.text, action: options.action, duration, peer: options.peer }, 15_000 + (duration ?? 0) * 1000);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else ctx.out(`${options.text !== undefined ? `Typed ${JSON.stringify(options.text)}` : `${options.action ?? "tap"} ${keyCode}`}: sent to ${PEER_NAME[result.peer] ?? result.peer}.`);
  return EXIT.ok;
}

async function device(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  let resolution: { width: number; height: number } | undefined;
  if (options.resolution !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(options.resolution);
    if (!match) throw new UsageError("--resolution is <width>x<height>, e.g. 1920x1080");
    resolution = { width: Number(match[1]), height: Number(match[2]) };
  }
  const density = options.density === undefined ? undefined : Number(options.density);
  if (density !== undefined && !(density > 0)) throw new UsageError("--density must be a number above 0");
  const result = await studio(ctx, place, "device", {
    deviceId: options.id, orientation: options.orientation, scalingMode: options.scaling, resolution, pixelDensity: density,
    stop: options.stop, list: options.list,
  }, 20_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  if (result.applied && Object.keys(result.applied).length) ctx.out(`Applied ${JSON.stringify(result.applied)}.`);
  const state = result.after ?? result;
  const resolutionText = state.resolution ? ` at ${state.resolution.width}x${state.resolution.height}` : "";
  ctx.out(state.isSimulating
    ? `Simulating ${state.activeDeviceId}${resolutionText}${state.orientation ? `, ${state.orientation}` : ""}${state.scalingMode ? `, ${state.scalingMode}` : ""}${state.pixelDensity ? `, density ${state.pixelDensity}` : ""}.`
    : "The device simulator is off.");
  if (Array.isArray(result.devices)) ctx.out(`Devices: ${result.devices.join(", ")}`);
  return EXIT.ok;
}

async function click(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const target = need(args[0], "click <path> [place]");
  if (options.method !== undefined && !["auto", "input", "select"].includes(options.method)) throw new UsageError("--method must be auto, input or select");
  const place = await resolvePlace(ctx, args[1]);
  const result = await studio(ctx, place, "click", { path: target, method: options.method }, 20_000);
  return printResult(ctx, options, result, clickSummary);
}

/**
 * probe: requires every module on both sides of a running play, presses every button a player
 * could press until none is new (or --limit clicks / --seconds), and lists the errors the game
 * raised meanwhile with their file and line. The place is never taken from the folder: the robot
 * changes the play's state, so the caller names the test place. It never starts a play
 */
async function probe(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (!query) throw new UsageError("usage: probe <place> [--limit <clicks>] [--seconds <s>]: name the test place; the robot presses every button of its running play");
  const place = await resolvePlace(ctx, query);
  const status = await studio(ctx, place, "playtest", { action: "status" }, 15_000);
  if (!status.editConnected) throw new Error(`${placeLabel(place)}: Studio is not connected.`);
  if (!status.playing || !status.client) throw new Error(`${placeLabel(place)}: no play with a client is running. Start one in the test place (playtest start); probe never starts one.`);
  const maxClicks = options.limit === undefined ? 150 : wholeOption(options.limit, "limit")!;
  const clickSeconds = secondsOption(options.seconds, "seconds") ?? 240;
  const started = Date.now();
  const evalIn = async (peer: "server" | "client", code: string, timeoutMs = 30_000): Promise<string | undefined> => {
    const r = await studio(ctx, place, "eval", { code, peer, timeoutMs }, timeoutMs);
    if (!r.ok) throw new Error(`the play ${peer}: ${String(r.error).split("\n")[0]}`);
    return r.values?.[0];
  };
  const collected: { side: "server" | "client"; errors: CollectedError[] }[] = [];
  let dropped = 0;
  /** The errors since the last read, and the tag of the next ones */
  const read = async (peer: "server" | "client", tag: string): Promise<CollectedError[]> => {
    const answer = JSON.parse((await evalIn(peer, readCode(tag))) ?? "{}");
    if (answer.missing) throw new Error(`the play ${peer} lost the error collector (did the play restart?)`);
    dropped += Number(answer.dropped ?? 0);
    return Array.isArray(answer.errors) ? answer.errors : [];
  };
  const sides = ["server", "client"] as const;
  for (const side of sides) await evalIn(side, installCode());
  const requires: Record<string, { p: string; r: string; e?: string }[]> = {};
  const clicked: string[] = [];
  let pressed = 0;
  try {
    // errors already repeating (a loop that errors every frame) are the game's before the robot: left out
    await sleep(3000);
    const baseline = new Set<string>();
    for (const side of sides) for (const e of await read(side, "require")) baseline.add(signature(side, e));
    for (const side of sides) {
      requires[side] = JSON.parse((await evalIn(side, requireCode(side, 2, 150), 240_000)) ?? "[]");
      collected.push({ side, errors: await read(side, "after requires") });
    }
    // a module whose require fails or raises an error (in a thread it starts, too) on one side and
    // is clean on the other is written for the other side
    const dirty = new Set<string>();
    for (const side of sides) for (const x of requires[side] ?? []) if (x.r !== "ok") dirty.add(`${side}|${x.p}`);
    for (const { side, errors } of collected) for (const e of errors) if (e.g.startsWith("require ")) dirty.add(`${side}|${e.g.slice(8)}`);
    const sideSpecific = new Set<string>();
    for (const side of sides) {
      const other = side === "server" ? "client" : "server";
      for (const x of requires[side] ?? []) {
        const there = requires[other]?.find((y) => y.p === x.p);
        if (dirty.has(`${side}|${x.p}`) && there?.r === "ok" && !dirty.has(`${other}|${x.p}`)) sideSpecific.add(`${side}|${x.p}`);
      }
    }
    // every button, again after each round: the windows the clicks opened bring new ones
    const seen = new Set<string>();
    let misses = 0;
    rounds: while (pressed < maxClicks && Date.now() - started < clickSeconds * 1000) {
      const buttons: string[] = JSON.parse((await evalIn("client", buttonsCode())) ?? "[]");
      const fresh = buttons.filter((b) => !seen.has(b));
      if (!fresh.length) break;
      for (const b of fresh) {
        if (pressed >= maxClicks || Date.now() - started >= clickSeconds * 1000) break rounds;
        seen.add(b);
        for (const side of sides) collected.push({ side, errors: await read(side, `click ${b}`) });
        try {
          const r = await studio(ctx, place, "click", { path: b }, 20_000);
          pressed++;
          clicked.push(b);
          misses = r.activated || r.mouseButton1Click ? 0 : misses + 1;
        } catch {
          misses++;
        }
        // three presses in a row that fired nothing: a prompt (a purchase, a teleport) took the input
        if (misses >= 3) {
          await studio(ctx, place, "key", { keyCode: "Escape" }, 15_000).catch(() => undefined);
          misses = 0;
        }
        await sleep(250);
      }
    }
    await sleep(1000);
    for (const side of sides) collected.push({ side, errors: await read(side, "after clicks") });
    const tree = loadTree(place.folder, path.join(place.folder, "sync"), path.join(place.folder, "sourcemap.json"));
    const errors = probeErrors(tree, collected, baseline, sideSpecific);
    const count = (side: string, r: string) => (requires[side] ?? []).filter((x) => x.r === r).length;
    if (options.json) {
      ctx.out(JSON.stringify({ place: placeLabel(place), errors, requires, clicked, dropped, ms: Date.now() - started }, null, 2));
    } else {
      for (const e of errors) ctx.out(probeErrorLine(e, place.folder));
      const req = sides.map((side) => `${side}: ${(requires[side] ?? []).filter((x) => x.r !== "budget").length} modules required (${count(side, "error")} failed, ${count(side, "wait")} did not return${count(side, "budget") ? ", stopped at the time budget" : ""})`).join("; ");
      ctx.out(`${errors.length ? `${errors.length} new error${errors.length === 1 ? "" : "s"}` : "No new error"} in ${placeLabel(place)}'s play. ${req}; ${pressed} buttons pressed in ${((Date.now() - started) / 1000).toFixed(0)} s.${dropped ? ` ${dropped} errors past the first 2000 were not kept.` : ""}`);
      const side = [...sideSpecific].length;
      if (side) ctx.out(`${side} module(s) failed or raised an error on one side and loaded clean on the other: written for the other side, their errors there left out.`);
    }
    return errors.length ? EXIT.error : EXIT.ok;
  } finally {
    for (const side of sides) await evalIn(side, removeCode()).catch(() => undefined);
    // the hub's "new errors" notes after each call repeat what the report says
    NOTES.get(ctx)?.splice(0);
  }
}

/** One line on a click: where, how, and which of the button's signals fired */
export function clickSummary(result: any): string {
  const signals = [result.activated ? "Activated" : "", result.mouseButton1Click ? "MouseButton1Click" : ""].filter(Boolean).join(" and ");
  const how = result.method === "select"
    ? "selected it and pressed Return"
    : `clicked at (${result.x}, ${result.y}) on a ${result.screen?.width}x${result.screen?.height} screen`;
  return `${result.path}: ${how}; ${signals} fired (${result.ms} ms).`;
}

/** The tree of the gui command, one line an object, indented by depth */
export function guiText(result: any): string {
  const lines: string[] = [];
  const screen = result.screen ? `, screen ${result.screen.width}x${result.screen.height}` : "";
  lines.push(`${result.root} (${result.peer === "edit" ? "edit mode" : "the play client"}${screen}; positions in GUI pixels, below the top bar)`);
  for (const node of result.nodes ?? []) {
    const parts = [`${"  ".repeat(node.d)}${node.n} [${node.c}]`];
    if (typeof node.t === "string") parts.push(JSON.stringify(node.t));
    if (node.img) parts.push(`img ${node.img}`);
    if (Array.isArray(node.r)) parts.push(`at ${node.r[0]},${node.r[1]} ${node.r[2]}x${node.r[3]}`);
    if (node.off) parts.push(`hidden (${node.off})`);
    else if (node.btn === true) parts.push("clickable");
    else if (typeof node.btn === "string" && node.btn !== "hidden") parts.push(`not clickable: ${node.btn}`);
    if (Array.isArray(node.scroll) && (node.scroll[0] || node.scroll[1])) parts.push(`scrolled to ${node.scroll[0]},${node.scroll[1]}`);
    if (node.m) parts.push(`{${node.m}}`);
    if (node.more) parts.push(`+${node.more} inside`);
    lines.push(parts.join("  "));
  }
  if (result.truncated) lines.push(`(stopped at ${result.nodes.length} objects: a higher limit, or a deeper path)`);
  return lines.join("\n");
}

async function gui(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  // gui [path] [place]: an argument with a dot, or a GUI root's name, is a path; else a place
  const looksLikePath = (value: string | undefined) => value !== undefined && /[.]|^(PlayerGui|StarterGui)$/.test(value);
  // A place name with a dot in it stays a place: the argument is a path only when no place answers to it
  let positional = options.path === undefined && looksLikePath(args[0]) ? args[0] : undefined;
  if (positional !== undefined && args[1] === undefined) {
    const isPlace = await resolvePlace(ctx, positional).then(() => true, () => false);
    if (isPlace) positional = undefined;
  }
  const target = options.path ?? positional;
  const place = await resolvePlace(ctx, positional === undefined ? args[0] : args[1]);
  const result = await studio(ctx, place, "gui", { path: target, depth: wholeOption(options.depth, "depth"), limit: positiveInt(options.limit, "limit"), hidden: options.hidden }, 20_000);
  return printResult(ctx, options, result, guiText);
}

function wholeOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a whole number, 0 or more`);
  return n;
}

/** One line on a mouse press: where it went and what was under it */
export function mouseSummary(result: any): string {
  const what = result.action === "double" ? "double-clicked" : result.action === "down" ? "pressed" : result.action === "up" ? "released" : "clicked";
  const target = result.target ? ` ${result.target}` : "";
  const under = [result.under ? `GUI under it: ${result.under}` : "no GUI under it", result.hit ? `world: ${result.hit}` : ""].filter(Boolean).join("; ");
  const button = result.button && result.button !== "left" ? `${result.button} button ` : "";
  return `${button}${what}${target} at (${result.x}, ${result.y}) on the ${result.screen?.width}x${result.screen?.height} screen (GUI ${result.gui?.x},${result.gui?.y}); ${under} (${result.ms} ms).`;
}

async function mouse(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  let x: number | undefined;
  let y: number | undefined;
  let rest = args;
  if (options.path === undefined) {
    x = Number(need(args[0], "mouse <x> <y> [place] | mouse --path=<path> [place]"));
    y = Number(need(args[1], "mouse <x> <y> [place]"));
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new UsageError("x and y must be numbers (pixels on the last screenshot)");
    rest = args.slice(2);
  }
  if (options.space !== undefined && options.space !== "screen" && options.space !== "screenshot") throw new UsageError("--space must be screenshot or screen");
  const place = await resolvePlace(ctx, rest[0]);
  const result = await studio(ctx, place, "mouse", { x, y, path: options.path, action: options.action, button: options.button, space: options.space }, 15_000);
  return printResult(ctx, options, result, mouseSummary);
}

/** verify's answer: a line per script that differs, then the count */
export function verifyText(result: any): string {
  const how: Record<string, string> = {
    source: "Studio's .Source is not the disk's text",
    tab: "the .Source matches, but an open tab in Studio holds other text (a play copies the tab's)",
    both: "neither the .Source nor the open tab is the disk's text",
    missing: "its instance is gone from Studio",
    unreadable: "Studio could not read its Source",
  };
  const lines: string[] = [];
  for (const d of result.differ ?? []) {
    const sizes = d.diskLen !== undefined ? ` (disk ${d.diskLen} bytes, Studio ${d.studioLen}${d.tabLen !== undefined ? `, tab ${d.tabLen}` : ""})` : "";
    lines.push(`${d.file}: ${how[d.state] ?? d.state}${sizes}${d.error ? `: ${d.error}` : ""}`);
  }
  for (const file of result.unmapped ?? []) lines.push(`${file}: no instance in Studio (wait --fix sends its create again)`);
  for (const file of result.unreadable ?? []) lines.push(`${file}: could not be read from disk`);
  const problems = (result.differ?.length ?? 0) + (result.unmapped?.length ?? 0) + (result.unreadable?.length ?? 0);
  lines.push(problems
    ? `${result.same} of ${result.checked} scripts match the disk; ${problems} do not (${result.ms} ms).`
    : `All ${result.checked} scripts in Studio match the disk (${result.ms} ms).`);
  return lines.join("\n");
}

async function verifySync(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const files = options.files === undefined ? undefined : options.files.split(",").map((f) => f.trim()).filter(Boolean);
  const result = await studio(ctx, place, "verify", { ...(files?.length ? { files } : {}) }, 150_000);
  const ok = !result.differ?.length && !result.unmapped?.length && !result.unreadable?.length;
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return ok ? EXIT.ok : EXIT.error;
  }
  ctx.out(verifyText(result));
  return ok ? EXIT.ok : EXIT.error;
}

/** Which uncommitted changes in the place's sync folder came from Studio */
async function changes(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const commit = options.commitBalance;
  const numbers = commit || options.balance || options.numbersOnly;
  // numbersOnly too: a daemon older than the balance still answers it
  // A commit runs the repo's hooks: the hub waits longer for it (timeoutMs) than for a listing
  const result = await studio(ctx, place, "changes", { ...(numbers ? { numbersOnly: true } : {}), ...(options.balance ? { balance: true } : {}), ...(commit ? { commitBalance: true, timeoutMs: 180_000 } : {}) }, commit ? 210_000 : 60_000);
  if (result.git && numbers && !Array.isArray(result.balance)) {
    // An older daemon lists no balance: it is Studio's numbers-only files. It also commits nothing
    if (commit) throw new Error(`The daemon of ${placeLabel(place)} is older than --commit-balance, and committed nothing: ${ctx.info.command} restart-hub --daemons.`);
    result.balance = (result.files ?? []).filter((f: any) => f.origin === "studio" && f.numbersOnly === true).map((f: any) => f.path);
  }
  // The push runs here, where the user's own git credentials answer, never in the hub
  const unjudged: string[] = result.committed?.unjudged ?? [];
  if (result.committed) result.pushed = unjudged.length ? { ok: false, error: "not pushed: a file changed again after it was judged" } : await gitPush(result.root);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else {
    ctx.out(changesText(result));
    if (result.pushed?.ok) ctx.out(`Pushed${result.pushed.out ? `: ${result.pushed.out}` : "."}`);
    else if (result.pushed && !unjudged.length) ctx.out(`The push failed, and stopped there (the commit stays): ${result.pushed.error}`);
  }
  return result.pushed && !result.pushed.ok ? EXIT.error : EXIT.ok;
}

/** git push in the repo, with no prompt (nobody may be at a terminal) and a deadline */
async function gitPush(root: string): Promise<{ ok: true; out: string } | { ok: false; error: string }> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("git", ["-C", root, "push"], { encoding: "utf8", timeout: 120_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      const text = `${stdout ?? ""}${stderr ?? ""}`.trim().split(/\r?\n/).filter(Boolean);
      if (error) resolve({ ok: false, error: text.join(" / ") || error.message });
      else resolve({ ok: true, out: text.slice(-1)[0] ?? "" });
    });
  });
}

/** A time as the local day and minute, YYYY-MM-DD HH:MM */
function localMinute(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** changes' answer: a line a file (who, git's status, the path from the repo's root, why), then the counts */
export function changesText(r: any): string {
  if (r.git === false) return `Nothing to compare in ${r.syncDir}: ${r.note}.`;
  const lines: string[] = [];
  if (r.committed === null) lines.push("No balance to commit: no file from Studio differs from the commit only in numbers.");
  else if (r.committed) {
    const c = r.committed;
    const sha = c.sha.slice(0, 7);
    lines.push(`Committed ${sha} "${c.subject}" with ${c.files.length} file${c.files.length === 1 ? "" : "s"} only Studio changed, numbers only:`);
    for (const p of c.files) lines.push(`  ${p}`);
    for (const p of c.unjudged) lines.push(`${p} changed again after it was judged (Studio wrote it while the commit ran), so the commit may hold more than numbers: read git show ${sha} -- "${p}" before pushing. Not pushed.`);
  }
  const files: any[] = r.files ?? [];
  if (!files.length) {
    lines.push(`Nothing changed in ${r.syncDir} since the last commit (${r.ms} ms).`);
    return lines.join("\n");
  }
  const width = Math.max(...files.map((f) => f.path.length));
  lines.push(`${files.length} file${files.length === 1 ? "" : "s"} ${r.committed ? "still " : ""}changed in ${r.syncDir} since the last commit (repo ${r.root}):`);
  for (const f of files) {
    const when = f.writtenAt !== undefined ? ` [Studio wrote it ${localMinute(f.writtenAt)}]` : "";
    const numbers = f.numbersOnly === true ? "; only numbers changed" : f.numbersOnly === false ? `; not only numbers: ${f.numbersNote}` : "";
    lines.push(`  ${f.origin.padEnd(6)} ${f.status}  ${f.path.padEnd(width)}  ${f.note}${when}${numbers}`);
  }
  lines.push(`${r.studio} from Studio, ${r.mixed} mixed, ${r.other} not from Studio (${r.ms} ms). Paths are from the repo's root, for git add.`);
  if (Array.isArray(r.balance) && r.committed === undefined) {
    const n = r.balance.length;
    lines.push(n ? `Balance: ${n} file${n === 1 ? "" : "s"} from Studio changed only in numbers (--commit-balance commits ${n === 1 ? "it" : "them"} alone).` : "Balance: none (no file from Studio changed only in numbers).");
  }
  return lines.join("\n");
}

/** perf's answer: two lines a peer */
export function perfText(result: any): string {
  const lines: string[] = [];
  for (const peer of ["server", "client"]) {
    const p = result[peer];
    if (!p) continue;
    const f = p.frameMs ?? {};
    const physics = p.physicsFps !== undefined ? `, physics ${p.physicsFps} fps` : "";
    lines.push(`${peer}: ${p.fps} ${p.signal === "Heartbeat" ? "heartbeats" : "frames"} a second over ${p.seconds} s${physics}; frame ms p50 ${f.p50}, p90 ${f.p90}, p99 ${f.p99}, max ${f.max}; ${p.hitches} over 50 ms${p.warning ? ` (${p.warning})` : ""}`);
    const tags = (p.memoryTags ?? []).slice(0, 5).map((t: any) => `${t.tag} ${t.mb}`).join(", ");
    const net = p.stats?.DataReceiveKbps !== undefined ? `; receive ${p.stats.DataReceiveKbps} kbps, send ${p.stats.DataSendKbps}` : "";
    lines.push(`  memory ${p.memoryMb} MB (${p.memoryChangeMb >= 0 ? "+" : ""}${p.memoryChangeMb} during)${tags ? `: ${tags}` : ""}; ${p.stats?.InstanceCount ?? "?"} instances${net}`);
  }
  if (result.note) lines.push(`(${result.note})`);
  return lines.join("\n");
}

async function perf(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const seconds = secondsOption(options.seconds, "seconds") ?? 3;
  if (options.peer !== undefined && options.peer !== "server" && options.peer !== "client") throw new UsageError("--peer must be server or client");
  const place = await resolvePlace(ctx, query);
  const result = await studio(ctx, place, "perf", { seconds, peer: options.peer }, seconds * 1000 + 20_000);
  return printResult(ctx, options, result, perfText);
}

async function logpoint(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], "logpoint add|remove|list|clear ...");
  if (!["add", "remove", "list", "clear"].includes(action)) throw new UsageError("logpoint add|remove <file or path> --line <n> [place], or logpoint list|clear [place]");
  const needsScript = action === "add" || action === "remove";
  // The script: a file from the sync folder as the argument, or --path=<instance path>
  const file = needsScript && options.path === undefined ? need(args[1], `logpoint ${action} <file> --line <n> [place], or --path=<instance path>`) : undefined;
  const place = await resolvePlace(ctx, file !== undefined ? args[2] : args[1]);
  const line = needsScript ? positiveInt(need(options.line, "--line <n>"), "line") : undefined;
  const result = await studio(ctx, place, "logpoint", {
    action, line, message: options.message, condition: options.condition,
    ...(file !== undefined ? { file } : needsScript ? { path: options.path } : {}),
  }, 20_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  if (action === "list") {
    for (const lp of result.logpoints ?? []) ctx.out(`${lp.path}:${lp.line}${lp.message ? `  ${lp.message}` : ""}${lp.condition ? `  if ${lp.condition}` : ""}`);
    if (!result.logpoints?.length) ctx.out("No logpoints set (by this plugin since Studio opened).");
  } else if (action === "clear") ctx.out(`Removed ${result.removed} logpoint(s).`);
  else if (action === "remove") ctx.out(`Removed the logpoint at ${result.path}:${result.line}.`);
  else {
    const moved = result.requestedLine ? ` (Studio moved it from line ${result.requestedLine})` : "";
    ctx.out(`Logpoint at ${result.path}:${result.line}${moved}: its lines show in the play's output as "[logpoint ...]".${result.note ? ` Studio: ${result.note}` : ""}`);
  }
  return EXIT.ok;
}

async function exportRbxm(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const paths = need(args[0], "export <path>[,<path>...] [place] [--out <file.rbxm>]").split(",").map((p) => p.trim()).filter(Boolean);
  const place = await resolvePlace(ctx, args[1]);
  if (options.out !== undefined && !/\.rbxm$/i.test(options.out)) throw new UsageError("--out must be an .rbxm file");
  const result = await studio(ctx, place, "exportRbxm", { paths, ...(options.out ? { out: path.resolve(ctx.cwd, options.out) } : {}) }, 130_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  ctx.out(`Saved ${result.instances.join(", ")} as ${(result.bytes / 1024).toFixed(0)} KB (${result.ms} ms):`);
  ctx.out(result.file);
  return EXIT.ok;
}

async function importRbxm(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const file = path.resolve(ctx.cwd, need(args[0], "import <file.rbxm|.rbxl> [place] [--parent <path>] [--paths <a,b>] [--scripts] [--list]"));
  const place = await resolvePlace(ctx, args[1]);
  const paths = options.paths === undefined ? undefined : options.paths.split(",").map((p) => p.trim()).filter(Boolean);
  if (paths && !paths.length) throw new UsageError("--paths takes paths in the file, comma-separated: Workspace.MapA,StarterGui.Shop");
  const result = await studio(ctx, place, "importRbxm", { file, parent: options.parent, paths, scripts: options.scripts || undefined, list: options.list || undefined }, 130_000);
  return printResult(ctx, options, result, importText);
}

/** import's answer: what landed, what the file kept back, its scripts (or, with --list, the file read) */
export function importText(r: any): string {
  if (!r.placed) return summaryText(r);
  const lines = [`Put ${r.placed.join(", ")} in the place${r.scripts ? `; its ${r.scripts} script(s) sync to disk` : ""} (${r.ms} ms).`];
  if (r.stripped) lines.push(`Left out, ${r.stripped} script(s) the file held, with anything parented under them (scripts: true brings them): ${(r.strippedList ?? []).join(", ")}${r.stripped > (r.strippedList?.length ?? 0) ? `, ... (${r.stripped})` : ""}`);
  if (r.alreadyThere?.length) lines.push(`Already there before, now twice: ${r.alreadyThere.join(", ")}`);
  if (r.leftOutCount) lines.push(`Left out of the file: ${r.leftOut.join(", ")}${r.leftOutCount > r.leftOut.length ? `, ... (${r.leftOutCount})` : ""}`);
  if (r.scriptList?.length) lines.push(`Scripts that came: ${r.scriptList.join(", ")}`);
  if (r.note) lines.push(r.note);
  if (r.terrain) lines.push(r.terrain);
  return lines.join("\n");
}

function jsonOption(value: string | undefined, name: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch (error) {
    throw new UsageError(`--${name} must be a JSON object of name: value (${(error as Error).message})`);
  }
}

/** inspect's answer: the instance, then a line a property, attribute and tag */
export function inspectText(result: any): string {
  const lines = [`${result.path} [${result.className}] in ${PEER_NAME[result.peer] ?? result.peer}`];
  if (result.pivot) lines.push(`  pivot: ${result.pivot}`);
  if (result.boundingBox) lines.push(`  bounding box: ${result.boundingBox}`);
  if (result.properties?.length) {
    lines.push(result.defaultsLeftOut ? "Properties (the ones not at their default):" : "Properties:");
    for (const p of result.properties) lines.push(`  ${p.name} = ${p.value}  (${p.type})`);
  }
  if (result.attributes?.length) {
    lines.push("Attributes:");
    for (const a of result.attributes) lines.push(`  ${a.name} = ${a.value}  (${a.type})`);
  }
  if (result.tags?.length) lines.push(`Tags: ${result.tags.join(", ")}`);
  if (result.childCount) lines.push(`Children (${result.childCount}): ${result.children.join(", ")}${result.childCount > result.children.length ? ", ..." : ""}`);
  if (result.unread) lines.push(`(${result.unread} properties a plugin cannot read were left out)`);
  return lines.join("\n");
}

async function inspectInstance(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const target = need(args[0], "inspect <path> [place]");
  const place = await resolvePlace(ctx, args[1]);
  const result = await studio(ctx, place, "inspect", { path: target, peer: options.peer, all: options.all, hidden: options.hidden }, 20_000);
  return printResult(ctx, options, result, inspectText);
}

async function setProperties(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const target = need(args[0], "set <path> [place] --props=<json> --attrs=<json>");
  const properties = jsonOption(options.props, "props");
  const attributes = jsonOption(options.attrs, "attrs");
  if (!properties && !attributes) throw new UsageError("give --props=<json> and/or --attrs=<json>");
  const place = await resolvePlace(ctx, args[1]);
  const result = await studio(ctx, place, "setProps", { path: target, peer: options.peer, properties, attributes }, 20_000);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else {
    ctx.out(`${result.path} in ${PEER_NAME[result.peer] ?? result.peer}:`);
    for (const c of result.changed) ctx.out(`  ${c.kind === "attribute" ? "attribute " : ""}${c.name}: ${c.before} -> ${c.after}`);
  }
  return EXIT.ok;
}

function sideOption(value: string | undefined, name: string): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  const [latencyMs, jitterMs, lossPercent] = value.split(",").map((v) => (v.trim() === "" ? undefined : Number(v)));
  const side: Record<string, number> = {};
  for (const [key, n] of Object.entries({ latencyMs, jitterMs, lossPercent })) {
    if (n === undefined) continue;
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} is <latency ms>,<jitter ms>,<loss %>, each a number 0 or more`);
    side[key] = n;
  }
  return side;
}

/** simulate's answer: the network both ways, the quality, the memory */
export function simulationText(state: any): string {
  if (!state) return "(no state)";
  const side = (prefix: string) => `${state[`${prefix}NetworkMinDelayMs`]} ms, jitter ${state[`${prefix}NetworkJitterMs`]} ms, loss ${state[`${prefix}NetworkLossPercent`]}%`;
  const memory = typeof state.EmulatedTotalMemoryInMB === "number" ? `${Math.round(state.EmulatedTotalMemoryInMB / 1024 * 10) / 10} GB` : "?";
  return `inbound ${side("Inbound")}; outbound ${side("Outbound")}; graphics ${state.QualityLevel}; device memory ${memory}`;
}

async function simulate(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const quality = options.quality === undefined ? undefined : options.quality === "auto" ? "auto" : Number(options.quality);
  const memoryMb = options.memory === undefined ? undefined : Number(options.memory);
  const result = await studio(ctx, place, "simulate", {
    network: options.network, inbound: sideOption(options.inbound, "inbound"), outbound: sideOption(options.outbound, "outbound"), quality, memoryMb,
  }, 20_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  const changed = JSON.stringify(result.edit?.before) !== JSON.stringify(result.edit?.after);
  ctx.out(`${changed ? "Now" : "Simulation"}: ${simulationText(result.edit?.after)}`);
  if (changed) ctx.out(`Was: ${simulationText(result.edit?.before)}`);
  if (result.client?.error) ctx.out(`The play client did not take it: ${result.client.error}`);
  else if (result.client) ctx.out("The play client has it too.");
  return EXIT.ok;
}

async function tabs(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const close = options.close === undefined ? undefined : options.close.split(",").map((p) => p.trim()).filter(Boolean);
  const result = await studio(ctx, place, "tabs", { close, closeEdited: options.closeEdited }, 40_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  for (const c of result.closed ?? []) ctx.out(`closed ${c.path}${c.edited ? " (it was edited)" : ""}${c.ok ? "" : `: failed, ${c.error}`}`);
  for (const t of result.tabs ?? []) ctx.out(`${t.edited ? "EDITED " : ""}${t.path}`);
  if (!result.tabs?.length && !result.closed?.length) ctx.out("No script tab is open in this Studio.");
  return EXIT.ok;
}

async function devices(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const list = options.devices === undefined ? undefined : options.devices.split(",").map((d) => d.trim()).filter(Boolean);
  const width = positiveInt(options.width, "width");
  const result = await studio(ctx, place, "devices", { devices: list, orientation: options.orientation, ...(width ? { width } : {}) }, 120_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  ctx.out(`${result.shots.length} devices in one picture, ${result.width}x${result.height}, left to right: ${result.shots.map((s: any) => `${s.device} (${s.width}x${s.height})`).join(", ")} (${result.ms} ms)`);
  ctx.out(result.sheet);
  return EXIT.ok;
}

async function profile(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], "profile save|restore [name] [place] | profile list [place]");
  if (!["save", "restore", "list"].includes(action)) throw new UsageError("profile save|restore [name] [place] | profile list [place]");
  // --name=<name> leaves the positional to the place (unambiguous even when name matches a place substring)
  let name = action === "list" ? undefined : (options.name ?? args[1]);
  let query = action === "list" ? args[1] : (options.name !== undefined ? args[1] : args[2]);
  if (options.name === undefined && name !== undefined && query === undefined && (await resolvePlace(ctx, name).then(() => true, () => false))) {
    query = name;
    name = undefined;
  }
  const place = await resolvePlace(ctx, query);
  const result = await studio(ctx, place, "profile", { action, ...(name ? { name } : {}) }, 60_000);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else if (action === "list") ctx.out(result.profiles.length ? result.profiles.join("\n") : "No profile kept yet.");
  else ctx.out(`${action === "save" ? "Kept" : "Put back"} the profile ${result.name} (${result.bytes} bytes): ${result.file}`);
  return EXIT.ok;
}

async function findInstances(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const place = await resolvePlace(ctx, query);
  const limit = positiveInt(options.limit, "limit");
  if (options.peer !== undefined && !["edit", "server", "client"].includes(options.peer)) throw new UsageError("--peer must be server or client (a running play), or edit");
  if (options.attr !== undefined && !options.attr.split("=")[0]) throw new UsageError("--attr is <name> or <name>=<value>");
  // --attr=Level=3: the name, then the value (an attribute's name has no "=")
  const at = options.attr?.indexOf("=") ?? -1;
  const attribute = options.attr === undefined ? {} : at < 0 ? { attribute: options.attr } : { attribute: options.attr.slice(0, at), attributeValue: options.attr.slice(at + 1) };
  const result = await studio(ctx, place, "find", {
    name: options.name, className: options.class, under: options.under, ...(limit ? { limit } : {}),
    peer: options.peer, ...attribute, tag: options.tag, ...(options.exact ? { exact: true } : {}),
  }, 30_000);
  return printResult(ctx, options, result, findText);
}

/** find's answer: one line an instance, then how many and where they were looked for */
export function findText(r: any): string {
  const lines = (r.found ?? []).map((f: any) => `${f.path} [${f.className}]${f.file ? `  ${f.file}` : ""}${f.attributes ? `  ${f.attributes} attribute${f.attributes === 1 ? "" : "s"}` : ""}`);
  const more = r.total > r.found.length ? `, the first ${r.found.length} shown (--limit for more)` : "";
  if (r.peer) {
    const unknown = r.unknownClasses?.length ? `, except ${r.unknownClasses.join(", ")}: no class the API knows, so matched by exact ClassName` : "";
    const classes = r.classMatch === "exact" ? "; classes by exact ClassName" : r.classMatch === "IsA" ? `; classes by IsA (subclasses too)${unknown}` : "";
    lines.push(`${r.total} found among ${r.scanned} instances of ${PEER_NAME[r.peer] ?? r.peer}${more}${classes}${r.unsorted ? "; too many to sort, so in tree order" : ""} (${r.ms} ms).`);
  } else lines.push(`${r.total} found among ${r.scanned} instances${more}${r.studioConnected ? "" : "; Studio is not connected, so this is the tree as last synced"} (${r.ms} ms).`);
  return lines.join("\n");
}

const MOVE_USAGE = "move <path> [place] | move [place] --at=<x>,<y>,<z>   [--mode teleport|walk|path] [--timeout <s>] [--radius <studs>] [--peer server|client] [--player <name>]";

/** The player's character teleported or walked to a position or an instance, in a running play */
async function move(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const position = vectorOption(options.at, "at");
  const target = position ? undefined : args[0];
  if (!position && !target) throw new UsageError(`usage: ${MOVE_USAGE}`);
  if (options.mode !== undefined && !["teleport", "walk", "path"].includes(options.mode)) throw new UsageError("--mode must be teleport, walk or path");
  if (options.peer !== undefined && options.peer !== "server" && options.peer !== "client") throw new UsageError("--peer must be server or client");
  const place = await resolvePlace(ctx, position ? args[0] : args[1]);
  const timeoutMs = (options.timeout ?? 15) * 1000;
  const result = await studio(ctx, place, "move", {
    ...(position ? { position } : { path: target }),
    mode: options.mode, peer: options.peer, timeoutMs, radius: numberOption(options.radius, "radius"),
  }, timeoutMs + 30_000);
  return printResult(ctx, options, result, moveText);
}

export function moveText(r: any): string {
  const where = r.target ? `${r.target} (its top at ${r.goal.join(", ")})` : r.goal.join(", ");
  const by = r.peer === "client" ? `the play client${r.owner ? ` (${r.owner} owns the character's physics)` : ""}` : `the play server${r.owner && r.owner !== "server" ? ` (the physics owner is ${r.owner})` : ""}`;
  if (r.how === "teleport") {
    return `Teleported ${r.player} to ${where} from ${r.from.join(", ")}, on ${by}: feet at ${r.at.join(", ")}, ${r.distanceLeft} studs from the goal${r.leftSeat ? "; it left its seat first" : ""} (${r.ms} ms).`;
  }
  const how = r.how === "path" ? `along a path of ${r.waypoints} waypoints` : "in a straight line (Humanoid:MoveTo)";
  const why: Record<string, string> = {
    arrived: "arrived",
    stuck: "stopped: no closer for 2 s (a wall, a gap, or the game holding it)",
    timeout: `stopped at the timeout (${r.timeoutSeconds} s)`,
    died: "stopped: the character died or left the Workspace",
  };
  const height = Math.abs(r.heightLeft ?? 0) > 3 ? `, ${r.heightLeft} studs of height left` : "";
  const waypoint = r.waypointReached !== undefined ? `, after waypoint ${r.waypointReached}` : "";
  return `${r.player} walked ${how} from ${r.from.join(", ")} toward ${where}, on ${by}: ${why[r.stopped] ?? r.stopped}${waypoint}. Feet at ${r.at.join(", ")}, ${r.distanceLeft} studs left${height}; ${r.seconds} s at WalkSpeed ${r.walkSpeed} (${r.ms} ms in all).`;
}

function secondsOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a number above 0`);
  return n;
}

async function waitFor(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const code = options.code !== undefined || options.file !== undefined ? luauCode(ctx, options) : undefined;
  if (code === undefined && !options.pattern) throw new UsageError("give the Luau as --code=<luau> or --file <path>, a --pattern=<regex> for a play output line, or both");
  if (options.peer !== undefined && options.peer !== "server" && options.peer !== "client") throw new UsageError("--peer must be server or client");
  if (options.cursor !== undefined && !/^\d+$/.test(options.cursor)) throw new UsageError("--cursor must be the number a previous read printed");
  const place = await resolvePlace(ctx, query);
  const timeoutMs = Math.min(options.timeout ?? 30, 600) * 1000;
  const intervalMs = secondsOption(options.interval, "interval");
  const tryTimeout = secondsOption(options.tryTimeout, "try-timeout");
  const result = await studio(ctx, place, "waitFor", {
    code,
    pattern: options.pattern,
    peer: options.peer,
    cursor: options.cursor,
    timeoutMs,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(tryTimeout !== undefined ? { tryTimeoutMs: tryTimeout * 1000 } : {}),
  }, timeoutMs);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return result.met ? EXIT.ok : EXIT.timeout;
  }
  const where = PEER_NAME[result.peer] ?? "the play";
  const tries = `${result.tries} ${result.tries === 1 ? "try" : "tries"}`;
  if (result.met && result.by === "pattern") {
    ctx.out(`Matched after ${result.ms} ms (${tries}): [${result.line.source}] ${result.line.message}`);
  } else if (result.met) {
    for (const line of result.output ?? []) ctx.out(String(line));
    ctx.out(`Truthy after ${result.ms} ms, ${tries} in ${where}${result.values?.length ? `: => ${result.values.join(", ")}` : ""}`);
  } else {
    ctx.err(`Not met in ${(result.ms / 1000).toFixed(1)} s (${tries}${code !== undefined ? ` in ${where}` : ""}).`);
    if (result.last?.error) ctx.err(`Last try: ${result.last.error}`);
    else if (result.last) ctx.err(`Last try: => ${result.last.values?.length ? result.last.values.join(", ") : "(nothing returned)"}`);
  }
  ctx.out(`cursor: ${result.cursor}`);
  return result.met ? EXIT.ok : EXIT.timeout;
}

async function record(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const span = secondsOption(options.seconds, "seconds") ?? 3;
  const fps = secondsOption(options.fps, "fps") ?? 5;
  const width = positiveInt(options.width, "width");
  if (options.out !== undefined && !/\.gif$/i.test(options.out)) throw new UsageError("--out must be a .gif file");
  const place = await resolvePlace(ctx, query);
  // The frames are read after the capture: ~0.1 s each in PA, more in a big place
  const timeoutMs = span * 1000 + 180_000;
  const result = await studio(ctx, place, "record", { seconds: span, fps, ...(width ? { width } : {}), timeoutMs }, timeoutMs);
  if (options.out) copyOut(ctx, options.out, result);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  ctx.out(recordSummary(result));
  ctx.out(result.file);
  ctx.out(result.sheet);
  return EXIT.ok;
}

/** One line on a recording: what was captured, how fast, how big */
export function recordSummary(result: any): string {
  const source = result.peer === "client" ? "the play client" : "Studio in edit mode";
  const skipped = result.skipped ? `, ${result.skipped} unreadable` : "";
  return `Recorded ${result.frames} frames of ${source} in ${result.seconds} s: ${result.fps} fps real (asked ${result.targetFps}${skipped}; ${result.peer === "client" ? "the game" : "Studio"} drew ${result.gameFps} fps meanwhile), ${result.width}x${result.height} GIF, ${(result.bytes / 1024).toFixed(0)} KB, ${result.ms} ms in all.`;
}

// ---------------------------------------------------------------------------------------
// Roblox: the engine reference and the Creator Store (no hub), and the Studio tools on assets,
// memory, the script profiler and scene analysis

/** The Roblox web tools' world: %APPDATA%\quack (next to the registry) unless a test says otherwise */
function rbx(ctx: ControlContext): RobloxEnv {
  return robloxEnv(ctx.roblox?.dataDir ?? path.dirname(ctx.info.registry), ctx.roblox);
}

/**
 * One Open Cloud operation, run by the hub: the key lives only in its process (src/cloud), so
 * nothing here ever holds it. A Roblox refusal comes back as a RobloxError (pending: still
 * processing on Roblox's side, exit as a timeout).
 */
async function cloudCall(ctx: ControlContext, op: string, args: Record<string, unknown>, timeoutMs = 600_000): Promise<any> {
  let answer: any;
  try {
    answer = await ctx.client.post("/api/cloud", { op, args }, timeoutMs);
  } catch (error) {
    if (error instanceof HubOffline) throw new HubOffline(`${ctx.info.appName} is not running: the Open Cloud key lives in its hub, so ${op} runs there. Start the app.`);
    if (error instanceof HubError && error.status === 404 && error.message === "not found") throw new Error(`The hub is older than this command: restart it (${ctx.info.command} restart-hub).`);
    throw error;
  }
  if (typeof answer?.error === "string") {
    // The status, retry-after and limit headers the hub passed on, when Roblox's answer was an HTTP error
  // (or the network failure, when there was no answer)
    const detail = {
      ...(typeof answer.status === "number" ? { status: answer.status } : {}),
      ...(typeof answer.retryAfter === "number" ? { retryAfter: answer.retryAfter } : {}),
      ...(answer.limits && typeof answer.limits === "object" ? { limits: answer.limits as Record<string, string> } : {}),
      // Roblox did not answer at all (the hub's fetch threw): a read-only search counts it as not read
      ...(answer.network === "failed" || answer.network === "timeout" ? { network: answer.network as "failed" | "timeout" } : {}),
    };
    const error = Object.keys(detail).length ? new RobloxHttpError(answer.error, detail) : new RobloxError(answer.error);
    error.pending = answer.pending === true;
    throw error;
  }
  return answer?.result;
}

/** The Open Cloud key and creator in open-cloud.env: shown (never the key), saved, cleared */
async function cloud(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const env = rbx(ctx);
  const action = args[0] ?? "show";
  if (action === "check") {
    // What the saved key may do, from Roblox (through the hub: only it holds the key)
    const info = await cloudCall(ctx, "keyInfo", {});
    if (options.json) {
      ctx.out(JSON.stringify(info, null, 2));
      return EXIT.ok;
    }
    ctx.out(`Key "${info.name}": ${info.enabled ? "enabled" : "DISABLED"}${info.expired ? ", EXPIRED" : ""}${info.expiration ? `, expires ${info.expiration}` : ""}`);
    for (const s of info.scopes) ctx.out(`  ${s.name}: ${s.operations.join(", ")}${s.experiences.length ? ` (experiences ${s.experiences.join(", ")})` : ""}`);
    if (info.missing.length) {
      ctx.out("Missing for Quack's tools (add them to the key in the Creator Hub, Open Cloud, API Keys):");
      for (const m of info.missing) ctx.out(`  ${m.tool}: ${m.missing.join(", ")}`);
    } else ctx.out("Every Quack tool has what it needs.");
    return EXIT.ok;
  }
  let result: ReturnType<typeof cloudSettings>;
  if (action === "show") result = cloudSettings(env);
  else if (action === "clear") result = await saveCloudSettings(env, { key: "" });
  else if (action === "set") {
    if (options.user !== undefined && options.group !== undefined) throw new UsageError("give --user or --group, not both");
    let key: string | undefined;
    if (options.keyStdin) {
      if (!ctx.readStdin) throw new UsageError("--key-stdin needs a key on stdin");
      key = (await ctx.readStdin()).trim();
      if (!key) throw new UsageError("no key came on stdin");
    }
    if (key === undefined && options.user === undefined && options.group === undefined) throw new UsageError("cloud set needs --key-stdin, --user <id> or --group <id>");
    result = await saveCloudSettings(env, { key, userId: options.user, groupId: options.group });
  } else throw new UsageError("cloud [show] | cloud set [--user <id> | --group <id>] [--key-stdin] | cloud clear");
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  const creator = result.groupId ? `group ${result.groupId}` : result.userId ? `user ${result.userId}` : "no creator";
  ctx.out(`${result.hasKey ? (result.keyEnd ? `Key saved (ends in ${result.keyEnd})` : "Key saved") : "No key saved"}, ${creator}: ${result.file}`);
  ctx.out(result.plainKey
    ? "The key is still in plain text in that file: the hub moves it into its encrypted vault the first time it uses it."
    : `The key is kept encrypted (${result.vaultFile}); only the hub decrypts it.`);
  if (result.fromEnvironment.length) ctx.out(`The environment sets ${result.fromEnvironment.join(", ")}, which wins over the file.`);
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------
// Open Cloud jobs (ported from ~/.claude/scripts/roblox-cloud.mjs and Anime Astral's
// analytics-query.mjs and loc-check.mjs): run by the hub with its key (src/cloud). Reads
// answer at once; every create, change or delete asks the user in Quack's app first.

/** A universe id from the command line: never a place's (badges, products and passes live in the universe) */
function universeArg(raw: string | undefined, usage: string): string {
  const id = need(raw, usage);
  if (!/^\d+$/.test(id)) throw new UsageError(`the universe id must be a number (Studio's game.GameId), not "${id}"`);
  return id;
}

function idArg(raw: string | undefined, what: string, usage: string): string {
  const id = need(raw, usage);
  if (!/^\d+$/.test(id)) throw new UsageError(`${what} must be a number, not "${id}"`);
  return id;
}

/** A file the hub reads: absolute, and there */
function hubFile(ctx: ControlContext, raw: string | undefined, usage: string): string {
  const file = path.resolve(ctx.cwd, need(raw, usage));
  if (!fs.existsSync(file)) throw new UsageError(`no file ${file}`);
  return file;
}

function forSaleOption(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "true" && raw !== "false") throw new UsageError("--for-sale must be true or false");
  return raw === "true";
}

function priceOption(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new UsageError("--price must be a whole number of Robux");
  return n;
}

/** Bulk localization writes run 50 entries a request with waits on 429: give them time */
const LONG_CLOUD_MS = 60 * 60_000;

const BADGE_USAGE = "badge quota|list <universeId> | badge create <universeId> --name <name> [--description <text>] [--icon <file.png>] [--spend] | badge icon <badgeId> <file.png>";

async function badgeCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], BADGE_USAGE);
  const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
  if (action === "quota") {
    const r = await cloudCall(ctx, "badge.quota", { universeId: universeArg(args[1], BADGE_USAGE) });
    print(r, () => `Free badges left today in universe ${r.universeId}: ${r.free} (past them, ${r.costPastQuota} Robux each).`);
    return EXIT.ok;
  }
  if (action === "list") {
    const r = await cloudCall(ctx, "badge.list", { universeId: universeArg(args[1], BADGE_USAGE) });
    print(r, () => (r.badges.length ? r.badges.map((b: any) => `${b.id} | ${b.name} | enabled=${b.enabled} | icon ${b.iconImageId}`).join("\n") : `Universe ${r.universeId} has no badge.`));
    return EXIT.ok;
  }
  if (action === "create") {
    const universeId = universeArg(args[1], BADGE_USAGE);
    if (!options.name?.trim()) throw new UsageError("--name is required");
    const icon = options.icon !== undefined ? hubFile(ctx, options.icon, BADGE_USAGE) : undefined;
    // The quota before the dialog: past it a badge costs Robux, which only --spend allows
    const quota = await cloudCall(ctx, "badge.quota", { universeId });
    const expectedCost = quota.free > 0 ? 0 : BADGE_COST;
    if (expectedCost > 0 && !options.spend) throw new UsageError(`No free badge is left today in universe ${universeId}: it would cost ${BADGE_COST} Robux. Pass --spend to pay (the dialog asks again); nothing was made.`);
    const universe = await cloudCall(ctx, "universe", { universeId });
    const r = await cloudCall(ctx, "badge.create", { universeId, universeName: universe.name, name: options.name, description: options.description, icon, expectedCost, spend: options.spend });
    print(r, () => `Created badge ${r.badgeId} "${r.name}" in ${universe.name} (enabled=${r.enabled}, icon ${r.iconImageId}), cost ${r.cost} Robux (paid by ${r.paidBy}; ${r.freeBefore} free before). A badge is never deleted: put its id in the game's config now.`);
    return EXIT.ok;
  }
  if (action === "icon") {
    const badgeId = idArg(args[1], "the badge id", BADGE_USAGE);
    const r = await cloudCall(ctx, "badge.icon", { badgeId, file: hubFile(ctx, args[2], BADGE_USAGE) });
    print(r, () => `Badge ${r.badgeId}: icon image ${r.iconImageId}.`);
    return EXIT.ok;
  }
  throw new UsageError(`usage: ${BADGE_USAGE}`);
}

async function saleCommand(ctx: ControlContext, options: Options, command: string, args: string[]): Promise<number> {
  const prefix = command === "product" ? "product" : "gamepass";
  const label = command === "product" ? "developer product" : "game pass";
  const idName = command === "product" ? "productId" : "gamePassId";
  const usage = `${command} list <universeId> | ${command} get <universeId> <${idName}> | ${command} create <universeId> --name <name> --price <robux> [--description <text>] [--image <file.png>]${command === "gamepass" ? " [--for-sale true|false]" : ""} | ${command} update <universeId> <${idName}> [--name] [--price] [--for-sale true|false] [--description] [--image]`;
  const action = need(args[0], usage);
  const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
  const universeId = universeArg(args[1], usage);
  const line = (p: any) => `${p.id} | ${p.name} | ${p.price ?? "?"} R$ | forSale=${p.forSale}${p.iconAssetId !== undefined ? ` | icon=${p.iconAssetId}` : ""}`;
  if (action === "list") {
    const r = await cloudCall(ctx, `${prefix}.list`, { universeId });
    print(r, () => (r.items.length ? r.items.map(line).join("\n") : `Universe ${universeId} has no ${label}.`));
    return EXIT.ok;
  }
  if (action === "get") {
    const r = await cloudCall(ctx, `${prefix}.get`, { universeId, id: idArg(args[2], `the ${label} id`, usage) });
    ctx.out(JSON.stringify(r, null, 2));
    return EXIT.ok;
  }
  const fields = {
    name: options.name,
    price: priceOption(options.price),
    description: options.description,
    forSale: forSaleOption(options.forSale),
    image: options.image !== undefined ? hubFile(ctx, options.image, usage) : undefined,
  };
  if (action === "create") {
    if (!fields.name?.trim() || fields.price === undefined) throw new UsageError(`${command} create <universeId> --name <name> --price <robux>`);
    if (command === "product" && fields.forSale === false) throw new UsageError("a developer product is made on sale; take it off after with update --for-sale false");
    const universe = await cloudCall(ctx, "universe", { universeId });
    const r = await cloudCall(ctx, `${prefix}.create`, { universeId, universeName: universe.name, ...fields });
    print(r, () => `Created ${label} ${line(r.created)} in ${universe.name}. It is never deleted: put its id in the game's config now.`);
    return EXIT.ok;
  }
  if (action === "update") {
    const id = idArg(args[2], `the ${label} id`, usage);
    if (Object.values(fields).every((v) => v === undefined)) throw new UsageError("nothing to change: --name, --price, --description, --for-sale or --image");
    const universe = await cloudCall(ctx, "universe", { universeId });
    const r = await cloudCall(ctx, `${prefix}.update`, { universeId, universeName: universe.name, id, ...fields });
    print(r, () => `Updated ${label} ${r.id} in ${universe.name}.`);
    return EXIT.ok;
  }
  throw new UsageError(`usage: ${usage}`);
}

const LOC_USAGE = "loc info <universeId> | loc dump <universeId> <out.json> | loc push|delete <universeId> <file.json> [--dry-run] | loc translate <universeId> <translations.json> [--locales <a,b>] [--dry-run] [--unchecked] | loc lint <translations.json> [--locales <a,b>] | loc check <universeId> <source text> [--locales <a,b>] | loc langs <universeId> [pt=on de=off ...]";

function localesOption(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = raw.split(",").map((l) => l.trim()).filter(Boolean);
  if (!list.length || list.some((l) => !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(l))) throw new UsageError("--locales is a list of locale codes, as --locales pt,es,zh-hans");
  return list;
}

function lintText(file: string, lint: ReturnType<typeof lintTranslations>): string {
  const lines = [`${path.basename(file)}: ${lint.strings} strings | locales ${lint.locales.join(", ") || "none"} | ${lint.translations} translations | ${lint.problems.length} problems`];
  for (const p of lint.problems.slice(0, 80)) lines.push(`  ${p}`);
  if (lint.problems.length > 80) lines.push(`  ... and ${lint.problems.length - 80} more`);
  return lines.join("\n");
}

async function locCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], LOC_USAGE);
  const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
  if (action === "lint") {
    // The file only: no hub, no key
    const file = hubFile(ctx, args[1], LOC_USAGE);
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new UsageError(`${file} is not JSON: ${(error as Error).message}`);
    }
    const lint = lintTranslations(data, localesOption(options.locales));
    print(lint, () => lintText(file, lint));
    return lint.problems.length ? EXIT.error : EXIT.ok;
  }
  const universeId = universeArg(args[1], LOC_USAGE);
  if (action === "info") {
    const r = await cloudCall(ctx, "loc.info", { universeId });
    print(r, () => [
      `table ${r.tableId} | ${r.entries} entries of ${r.max.toLocaleString("en-US")} | ${r.untranslated} with no translation yet | source ${r.sourceLanguage}`,
      `  auto-localization ${r.autoLocalization} | text capture ${r.textCapture} | capture cleanup ${r.captureCleanup} | uses table ${r.usesTable}`,
      `  ${quotaText(r)}`,
    ].join("\n"));
    return EXIT.ok;
  }
  if (action === "dump") {
    const out = path.resolve(ctx.cwd, need(args[2], "loc dump <universeId> <out.json>"));
    if (!/\.json$/i.test(out)) throw new UsageError("the dump goes to a .json file");
    const r = await cloudCall(ctx, "loc.dump", { universeId, out }, LONG_CLOUD_MS);
    print(r, () => `${r.entries} entries -> ${r.file}`);
    return EXIT.ok;
  }
  if (action === "push" || action === "delete") {
    const file = hubFile(ctx, args[2], LOC_USAGE);
    const plan = await cloudCall(ctx, "loc.plan", { universeId, file, action }, LONG_CLOUD_MS);
    if (action === "push") {
      if (!options.json) {
        ctx.out(`table read: ${plan.total} entries`);
        ctx.out(`${plan.strings} strings | ${plan.already} already in the table | ${plan.missing} to add | ${plan.tooLong.length} over 300 characters (skipped)`);
        for (const s of plan.tooLong) ctx.out(`  too long: ${s}`);
        if (plan.quota || plan.quotaError) ctx.out(`${quotaText(plan)}: each string added spends one per language with automatic translation on`);
        if (plan.overCap) ctx.out(`The table would pass ${LOC_TABLE_MAX.toLocaleString("en-US")} entries (${plan.total} + ${plan.missing}): Roblox refuses new entries past it, and a slot a delete frees takes minutes to count.`);
      }
      if (options.dryRun || plan.missing === 0) {
        if (options.json) ctx.out(JSON.stringify({ plan }, null, 2));
        else if (plan.missing === 0) ctx.out("Nothing to add.");
        return EXIT.ok;
      }
      const r = await cloudCall(ctx, "loc.push", { universeId, file, expected: plan.missing }, LONG_CLOUD_MS);
      print({ plan, ...r }, () => [...r.failures.map((f: string) => `  failed: ${f}`), `sent ${r.sent}, failed ${r.failed} | ${r.before} entries before the push (loc info in a few minutes shows them)`].join("\n"));
      return r.failed ? EXIT.error : EXIT.ok;
    }
    if (!options.json) ctx.out(`${plan.asked} sources asked | ${plan.found} found in the table of ${plan.total}`);
    if (options.dryRun || plan.found === 0) {
      if (options.json) ctx.out(JSON.stringify({ plan }, null, 2));
      else if (plan.found === 0) ctx.out("Nothing to delete.");
      return EXIT.ok;
    }
    const r = await cloudCall(ctx, "loc.delete", { universeId, file, expected: plan.found }, LONG_CLOUD_MS);
    print({ plan, ...r }, () => [...r.failures.map((f: string) => `  failed: ${f}`), `deleted ${r.deleted}, failed ${r.failed} (loc info reads the new total)`].join("\n"));
    return r.failed ? EXIT.error : EXIT.ok;
  }
  if (action === "translate") {
    const file = hubFile(ctx, args[2], LOC_USAGE);
    const locales = localesOption(options.locales);
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new UsageError(`${file} is not JSON: ${(error as Error).message}`);
    }
    // Checked here first: a file with problems never opens the dialog
    const lint = lintTranslations(data, locales);
    if (!options.json) ctx.out(lintText(file, lint));
    // --unchecked sends past content problems, never past an entry Roblox cannot take
    if (lint.problems.length && (!options.unchecked || lint.broken > 0)) {
      if (options.json) ctx.out(JSON.stringify({ lint }, null, 2));
      else ctx.out(lint.broken > 0 ? "Nothing was sent: fix the file (empty or malformed entries go nowhere, --unchecked or not)." : "Nothing was sent: fix the file (or pass --unchecked to send it anyway).");
      return EXIT.error;
    }
    if (options.dryRun) {
      if (options.json) ctx.out(JSON.stringify({ lint }, null, 2));
      return EXIT.ok;
    }
    const r = await cloudCall(ctx, "loc.translate", { universeId, file, ...(locales ? { locales } : {}), unchecked: options.unchecked }, LONG_CLOUD_MS);
    print({ lint, ...r }, () => [...r.failures.map((f: string) => `  failed: ${f}`), `sent ${r.sent}, failed ${r.failed} (check one from the middle with loc check)`].join("\n"));
    return r.failed ? EXIT.error : EXIT.ok;
  }
  if (action === "check") {
    const source = options.text ?? args.slice(2).join(" ");
    if (!source) throw new UsageError('loc check <universeId> "<source text>" (or --text=<source>)');
    const r = await cloudCall(ctx, "loc.check", { universeId, source, ...(options.locales ? { locales: localesOption(options.locales) } : {}) });
    print(r, () => r.translations.map((t: any) => `${t.locale}: ${t.text !== undefined ? `${t.text} (${t.by}, ${t.at})` : "no translation"}`).join("\n"));
    return EXIT.ok;
  }
  if (action === "langs") {
    const changes: Record<string, boolean> = {};
    for (const change of args.slice(2)) {
      const [code, state] = change.split("=");
      if (!code || (state !== "on" && state !== "off")) throw new UsageError(`"${change}" is not code=on or code=off`);
      changes[code] = state === "on";
    }
    const changed = Object.keys(changes).length ? await cloudCall(ctx, "loc.setLangs", { universeId, changes }) : undefined;
    const r = await cloudCall(ctx, "loc.langs", { universeId });
    print({ ...(changed ? { changed: changed.changed } : {}), ...r }, () => [
      ...(changed?.changed ?? []).map((c: any) => `${c.code}: automatic translation ${c.on ? "on" : "off"}`),
      `on (${r.on.length}): ${r.on.join(", ")}`,
      `off (${r.off.length}): ${r.off.join(", ")}`,
    ].join("\n"));
    return EXIT.ok;
  }
  throw new UsageError(`usage: ${LOC_USAGE}`);
}

const ANALYTICS_USAGE = "analytics <universeId> [--body=<json> | --file <query.json>] [--kind metrics|dimension-values] | analytics live <universeId> [--type custom] | analytics insights <universeId> [--id <id> | --scorecard <metric>] | analytics summary <universeId> --file <input.json>";

/** One live event in a line: when, and its data as JSON */
const liveEventLine = (e: any) => `  ${String(e.timestamp ?? "?").replace("T", " ").replace(/\.\d+Z$/, "Z")}  ${(JSON.stringify(e.data) ?? "").slice(0, 300)}`;

/** One insight in a line: its type, when, and its headline fields */
function insightLine(i: any): string {
  const type = String(i?.insightType ?? "?").replace(/^INSIGHT_TYPE_/, "");
  const when = String(i?.createTime ?? i?.createdUtcTime ?? i?.createdTime ?? "").slice(0, 10);
  const title = i?.title ?? i?.metric ?? i?.headline ?? "";
  return `  ${i?.id ?? "?"}  ${type}${when ? `  ${when}` : ""}${title ? `  ${String(title).slice(0, 160)}` : ""}`;
}

async function analyticsCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  if (args[0] === "live" || args[0] === "insights" || args[0] === "summary") {
    const sub = args[0];
    const universeId = universeArg(args[1], ANALYTICS_USAGE);
    const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
    if (sub === "live") {
      const r = await cloudCall(ctx, "analytics.liveEvents", { universeId, eventType: options.type ?? "custom", ...(options.limit ? { limit: positiveInt(options.limit, "limit") } : {}), ...(options.page ? { pageToken: options.page } : {}) });
      print(r, () => [`${r.eventType} of universe ${universeId}: ${fmtCount(r.total)} found, the newest ${r.events.length}:`, ...r.events.map(liveEventLine), ...(r.nextPageToken && r.events.length ? [`More: --page ${r.nextPageToken}`] : [])].join("\n"));
      return EXIT.ok;
    }
    if (sub === "summary") {
      if ((options.file === undefined) === (options.body === undefined)) throw new UsageError("analytics summary needs --file <input.json> or --body=<json>: { startUtcTime, endUtcTime, queries, pageKey }");
      let input: unknown;
      try {
        input = JSON.parse((options.body ?? fs.readFileSync(path.resolve(ctx.cwd, options.file!), "utf8")).replace(/^\uFEFF/, ""));
      } catch (error) {
        throw new UsageError(`the input is not JSON: ${(error as Error).message}`);
      }
      const r = await cloudCall(ctx, "insights.metricsSummary", { universeId, input });
      print(r, () => `${r.done ? "Summary ready" : "Roblox is still writing the summary: run it again in a little"} (id ${r.id ?? "?"}):\n${JSON.stringify(r.insight, null, 2)}`);
      return EXIT.ok;
    }
    if (options.id !== undefined) {
      if (!options.id.trim()) throw new UsageError("--id must be a non-empty insight id");
      const r = await cloudCall(ctx, "insights.detail", { universeId, id: options.id.trim() });
      print(r, () => JSON.stringify(r.insight, null, 2));
      return EXIT.ok;
    }
    if (options.scorecard !== undefined) {
      const r = await cloudCall(ctx, "insights.scorecard", { universeId, ...(options.scorecard !== "all" ? { metric: options.scorecard } : {}) });
      print(r, () => `Benchmark scorecard of universe ${universeId}${options.scorecard !== "all" ? ` for ${options.scorecard}` : ""}:\n${JSON.stringify(r.scorecard, null, 2)}`);
      return EXIT.ok;
    }
    const r = await cloudCall(ctx, "insights.list", { universeId, ...(options.type ? { types: options.type.split(",").map((t) => t.trim()).filter(Boolean) } : {}), ...(options.limit ? { limit: positiveInt(options.limit, "limit") } : {}), ...(options.cursor ? { cursor: options.cursor } : {}) });
    print(r, () => [`Insights of universe ${universeId}: ${r.insights.length}${r.insights.length ? ` (one in detail: ${ctx.info.command} analytics insights ${universeId} --id <id>)` : ""}`, ...r.insights.map(insightLine), ...(r.nextCursor ? [`More: --cursor ${r.nextCursor}`] : [])].join("\n"));
    return EXIT.ok;
  }
  const universeId = universeArg(args[0], ANALYTICS_USAGE);
  if (options.body !== undefined && options.file !== undefined) throw new UsageError("give --body or --file, not both");
  const kind = options.kind ?? "metrics";
  if (!(ANALYTICS_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind must be ${ANALYTICS_KINDS.join(" or ")}`);
  let body: unknown;
  const raw = options.body ?? (options.file !== undefined ? fs.readFileSync(path.resolve(ctx.cwd, options.file), "utf8") : undefined);
  if (raw !== undefined) {
    try {
      body = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new UsageError(`the query is not JSON: ${(error as Error).message}`);
    }
  }
  const r = await cloudCall(ctx, "analytics.query", { universeId, kind, ...(body !== undefined ? { body } : {}) });
  if (options.json) ctx.out(JSON.stringify(r, null, 2));
  else {
    ctx.out(`${kind} of universe ${universeId}${body === undefined ? ` (default: ${(defaultAnalyticsBody(Date.now()) as any).metric}, the last 3 days)` : ""}:`);
    ctx.out(JSON.stringify(r.result, null, 2));
  }
  return EXIT.ok;
}

/** sourcemap: a Rojo project's tree written as sourcemap.json, from its project file */
async function sourcemapCommand(ctx: ControlContext, options: Options, folder: string | undefined): Promise<number> {
  const root = path.resolve(ctx.cwd, folder ?? ".");
  const file = projectFileOf(root);
  if (!file) throw new UsageError(`no default.project.json (or single *.project.json) in ${root}`);
  // a sourcemap.json Quack (or Azul) wrote is Studio's tree, every instance included: never written over
  // without --out. Rojo's own, or one this command wrote, is the project file's tree and is made again
  const existing = path.join(root, "sourcemap.json");
  if (options.out === undefined && fs.existsSync(existing)) {
    let studios = true;
    try {
      const json = JSON.parse(fs.readFileSync(existing, "utf8"));
      studios = !!(json?._quack?.placeId ?? json?._azul?.placeId) || fs.existsSync(path.join(root, "sync"));
    } catch {
      // unreadable: not ours to throw away
    }
    if (studios) throw new UsageError(`${existing} is Studio's tree (written by Quack's daemon), or one this command cannot read. Give --out to write the project file's tree elsewhere`);
  }
  const map = await sourcemapFromProject(file);
  if (!map) throw new Error(`${path.basename(file)} has no DataModel at its root, or does not parse`);
  const out = path.resolve(ctx.cwd, options.out ?? path.join(root, "sourcemap.json"));
  fs.writeFileSync(out, JSON.stringify(map));
  let nodes = 0;
  let scripts = 0;
  let open = 0;
  const count = (n: SourcemapNode) => {
    nodes++;
    if (n.filePaths?.length) scripts++;
    if (n._quack?.open) open++;
    n.children?.forEach(count);
  };
  count(map);
  if (options.json) ctx.out(JSON.stringify({ file: out, project: file, nodes, scripts, open }));
  else ctx.out(`Wrote ${out}: ${nodes} instances, ${scripts} scripts, ${open} with children the disk does not say all, from ${path.basename(file)}.`);
  return EXIT.ok;
}

/**
 * errors: the live game's most frequent errors of the last days, each with its count, its side,
 * its message and the file and line it points at in the place's synced folder (the path in the
 * message or the stack, mapped as the probe maps a play's errors)
 */
/** One alert rule in a line */
const alertLine = (a: any) => `  ${a.alertId ?? a.id ?? "?"}  ${a.firingStatus === "Firing" ? "FIRING" : (a.firingStatus ?? "?")}  ${a.severity ?? "?"}  ${a.name ?? "?"}  (${a.metric ?? "?"}${a.condition ? ` ${a.condition.operator ?? ""} ${a.condition.threshold ?? ""}` : ""}, every ${a.interval ?? "?"}, ${a.configState ?? "?"})`;
/** One incident in a line: when it opened (and closed), its rule, the value that fired */
const incidentLine = (i: any) => `  ${String(i.openedAt ?? "?").slice(0, 16).replace("T", " ")}${i.closedAt ? ` to ${String(i.closedAt).slice(0, 16).replace("T", " ")}` : " (open)"}  ${i.status ?? "?"}  ${i.alertConfig?.severity ?? "?"}  ${i.alertConfig?.name ?? "?"} (${i.alertConfig?.metric ?? "?"})${Array.isArray(i.latestFiringMetadata?.firingCondition) && i.latestFiringMetadata.firingCondition[0] ? `  value ${i.latestFiringMetadata.firingCondition[0].firingValue}` : ""}`;

/** alerts: the experience's analytics alert rules, or the incidents of the last days (read-only) */
async function alertsCommand(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const { universeId, via } = await universeTarget(ctx, options, query, true);
  if (options.incidents) {
    const days = options.days === undefined ? 7 : wholeOption(options.days, "days")!;
    const r = await cloudCall(ctx, "alerts.incidents", { universeId, startTime: new Date(Date.now() - days * 86_400_000).toISOString() });
    if (options.json) ctx.out(JSON.stringify(r, null, 2));
    else ctx.out([`Universe ${universeId} (${via}): ${r.incidents.length ? `${r.incidents.length} alert incident${r.incidents.length === 1 ? "" : "s"} open at some time in the last ${days} days:` : `no alert incident in the last ${days} days.`}`, ...r.incidents.map(incidentLine)].join("\n"));
    return EXIT.ok;
  }
  const r = await cloudCall(ctx, "alerts.list", { universeId, firing: options.firing });
  if (options.json) ctx.out(JSON.stringify(r, null, 2));
  else ctx.out([`Universe ${universeId} (${via}): ${r.alerts.length ? `${r.alerts.length} ${options.firing ? "firing " : ""}alert rule${r.alerts.length === 1 ? "" : "s"}:` : options.firing ? "no alert firing." : "no alert rule (Creator Hub, Analytics, Alerts makes them)."}`, ...r.alerts.map(alertLine)].join("\n"));
  return EXIT.ok;
}

async function errorsCommand(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const { universeId, fromPlace } = await universeTarget(ctx, options, query, true);
  const days = options.days === undefined ? 3 : wholeOption(options.days, "days")!;
  const limit = options.limit === undefined ? 20 : positiveInt(options.limit, "limit")!;
  // The alerts firing now come with the errors when the key may read them; a refusal is one line, never the command's failure
  const [r, firing] = await Promise.all([
    cloudCall(ctx, "errors.list", { universeId, days, limit }),
    cloudCall(ctx, "alerts.list", { universeId, firing: true }).then((a) => ({ alerts: a.alerts as any[] }), (e: Error) => ({ error: e.message })),
  ]);
  const { folder, tree } = await productionTree(ctx, options, query, universeId);
  const alerted = await alertedErrors(ctx, fromPlace);
  const errors = (r.errors ?? []).map((e: any) => {
    const a = alerted.get(e.hash);
    const alert = a ? { ...(typeof a.firstSeenPlaceVersion === "number" ? { firstSeenPlaceVersion: a.firstSeenPlaceVersion } : {}), ...(a.example ? { example: a.example } : {}), ...(a.exampleSearch ? { exampleSearch: a.exampleSearch } : {}) } : undefined;
    return { ...e, at: productionErrorAt(tree, folder, e), ...(alert ? { alert } : {}) };
  });
  if (options.json) {
    ctx.out(JSON.stringify({ ...r, errors, firingAlerts: firing }, null, 2));
    return EXIT.ok;
  }
  // An experience with no analytics alerts at all (not enrolled) has nothing to say here
  if ("error" in firing) { if (!/not enrolled/i.test(firing.error)) ctx.out(`Alerts firing now: not read (${firing.error.slice(0, 200)})`); }
  else if (firing.alerts.length) ctx.out([`Alerts firing now (${ctx.info.command} alerts --incidents for their history):`, ...firing.alerts.map(alertLine)].join("\n"));
  ctx.out(`${r.kinds} kinds of error, ${r.total} in all, in universe ${universeId} since ${String(r.startTime).slice(0, 10)} (counted over the 100 most frequent kinds)${r.kinds > errors.length ? `; the ${errors.length} most frequent` : ""}:`);
  for (const e of errors) {
    const message = (e.message ?? "(no log kept for it in these days)").replace(/^.+?:\d+: /, "").split("\n")[0];
    ctx.out(`${String(e.count).padStart(7)}  ${(e.source ?? "?").toLowerCase().padEnd(6)}  ${e.at ?? "(no script)"}  ${message}`);
    const a = alerted.get(e.hash);
    if (a) ctx.out(`${" ".repeat(17)}${alertedErrorLine(a, ctx.info.command)}`);
  }
  return EXIT.ok;
}

/**
 * The new errors the hub's alert holds for a place (not dismissed in the app), by hash: the
 * version each first appeared in and its example session. None for a place the hub does not
 * register, a hub older than the alert, or any failure: the list is the same without them
 */
async function alertedErrors(ctx: ControlContext, placeId: string | undefined): Promise<Map<string, any>> {
  if (!placeId) return new Map();
  try {
    const view = await ctx.client.get("/api/production-errors", { placeId });
    return new Map((Array.isArray(view?.fresh) ? view.fresh : []).filter((e: any) => typeof e?.hash === "string").map((e: any) => [e.hash, e]));
  } catch {
    return new Map();
  }
}

/** The line under a new error the alert holds: since which version, and its example session or where the search for one stands */
export function alertedErrorLine(e: any, command: string): string {
  const since = typeof e?.firstSeenPlaceVersion === "number" ? `new, since v${e.firstSeenPlaceVersion}` : "new";
  const x = e?.example;
  if (x && typeof x.sessionId === "string" && x.sessionId) {
    const device = [x.platform, x.os].filter((v) => typeof v === "string" && v && v !== "Unknown").join("/") || "device ?";
    const ended = typeof x.exitReason === "string" && x.exitReason ? x.exitReason.toLowerCase() : "end ?";
    // With its place: session-logs run from another folder would look in another experience
    const place = typeof x.placeId === "string" && /^\d+$/.test(x.placeId) ? ` ${x.placeId}` : "";
    return `${since}; example session ${x.sessionId} (${device}, v${typeof x.placeVersion === "number" ? x.placeVersion : "?"}, ${ended}): ${command} session-logs ${x.sessionId}${place} reads its log`;
  }
  const s = e?.exampleSearch;
  const read = typeof s?.sessionsRead === "number" ? s.sessionsRead : 0;
  if (!s || s.done === "server") return since;
  if (s.done === "gaveUp") return `${since}; no session with it in its log (${counted(read, "session")} read, search given up)`;
  if (s.done === "noText") return `${since}; nothing in its message to look for in the session logs`;
  return `${since}; looking for an example session (${read} read so far)`;
}

/**
 * The tree a live game's errors are mapped against: the place's synced folder, or the project the
 * command runs in (a place the other hub syncs) when its sourcemap's stamped place is in the same
 * experience: another game's tree would name other files
 */
async function productionTree(ctx: ControlContext, options: Options, query: string | undefined, universeId: number): Promise<{ folder?: string; tree?: GameTree; why?: string }> {
  const place = options.universe === undefined ? (await targetPlace(ctx, query, true).catch(() => undefined))?.place : undefined;
  // The folder the command runs in, when its stamped place is in the same experience; else why not
  const own = async (): Promise<{ root?: string; why?: string }> => {
    const { root, placeId: stamped, why } = folderPlaceStamp(ctx.cwd);
    if (!root || stamped === undefined) return { why };
    let other: number;
    try {
      other = await universeOfPlace(ctx, String(stamped));
    } catch {
      return { why: `Roblox did not say which experience place ${stamped} (this folder's) is in` };
    }
    return other === universeId ? { root } : { why: `this folder syncs place ${stamped}, of universe ${other}, not universe ${universeId}` };
  };
  const mine = place?.folder && fs.existsSync(path.join(place.folder, "sync")) ? { root: place.folder } : await own();
  const folder = mine.root;
  const tree = folder ? loadTree(folder, path.join(folder, "sync"), path.join(folder, "sourcemap.json")) : undefined;
  return { folder, tree, ...(mine.why ? { why: mine.why } : {}) };
}

/**
 * The place the synced folder holding `from` was written for: its sourcemap.json's stamp
 * (Quack's _quack, or the older _azul), registered in this hub or not; else why there is none
 */
function folderPlaceStamp(from: string): { root?: string; placeId?: number; why?: string } {
  const root = projectRoot(from);
  if (!root) return { why: `${from} is not inside a synced place's folder` };
  let stamped: unknown;
  try {
    const map = JSON.parse(fs.readFileSync(path.join(root, "sourcemap.json"), "utf8"));
    stamped = map?._quack?.placeId ?? map?._azul?.placeId;
  } catch {
    return { root, why: `${root} has no readable sourcemap.json` };
  }
  if (typeof stamped !== "number" || !Number.isSafeInteger(stamped) || stamped <= 0) return { root, why: `the sourcemap.json of ${root} names no place` };
  return { root, placeId: stamped };
}

/**
 * The place a live-game read is about, and how it was picked: the one named (a number as is,
 * registered or not); else the registered place whose folder (or a git worktree of it) holds the cwd;
 * else, for a read (`stamp`), the place the cwd's synced folder is stamped with (a folder another hub
 * syncs); else the only registered place, unless the cwd is in another git repository
 */
async function targetPlace(ctx: ControlContext, query: string | undefined, stamp: boolean): Promise<{ placeId: string; place?: Place; how: "named" | "folder" | "worktree" | "stamp" | "only" }> {
  if (query && /^\d+$/.test(query)) return { placeId: query, place: await resolvePlace(ctx, query).catch(() => undefined), how: "named" };
  if (query) {
    const place = await resolvePlace(ctx, query);
    return { placeId: place.placeId, place, how: "named" };
  }
  const state = await ctx.client.get("/api/state");
  const places: Place[] = state.places ?? [];
  // A registered folder holding the cwd first, then the cwd's own stamp (a folder another hub syncs,
  // even a worktree of a repository this hub syncs too), and only then the repository. A stamp found
  // above a checkout nested in between (.claude/worktrees/...) is the outer checkout's, not the cwd's.
  const here = placeHoldingCwd(ctx, places);
  if (here && !nestedCheckout(here.folder, ctx.cwd)) return { placeId: here.placeId, place: here, how: "folder" };
  if (stamp) {
    const stamped = folderPlaceStamp(ctx.cwd);
    if (stamped.placeId !== undefined && !(stamped.root && nestedCheckout(stamped.root, ctx.cwd))) return { placeId: String(stamped.placeId), how: "stamp" };
  }
  const pick = await placeOfCwd(ctx, places);
  if (pick.place) return { placeId: pick.place.placeId, place: pick.place, how: pick.how ?? "folder" };
  const only = placeLeftOut(ctx, places, pick);
  return { placeId: only.placeId, place: only, how: "only" };
}

/** A comma list from an option: "Phone, Tablet" is ["Phone", "Tablet"] */
const commaList = (value: string | undefined) => (value === undefined ? undefined : value.split(",").map((s) => s.trim()).filter(Boolean));

function amountOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a number, 0 or more`);
  return n;
}

/**
 * The play session filters of play-sessions and session-logs, from their simple names to the query's
 * own fields (the hub checks each one again). The version is added by the caller, with its place
 */
function sessionFilters(options: Options, now: number): Record<string, unknown> {
  if (options.days !== undefined && options.hours !== undefined) throw new UsageError("give --days or --hours, not both");
  const days = options.days === undefined ? 7 : wholeOption(options.days, "days")!;
  const q: Record<string, unknown> = { startTime: options.hours !== undefined ? windowStartHours(now, wholeOption(options.hours, "hours")!) : windowStart(now, days) };
  if (options.platform !== undefined) q.platforms = commaList(options.platform);
  if (options.os !== undefined) q.operatingSystems = commaList(options.os);
  if (options.crashed) q.exitReasons = ["Crashed"];
  const fps = amountOption(options.minFpsBelow, "min-fps-below");
  if (fps !== undefined) q.minFps = { max: fps };
  const memory = amountOption(options.memoryAbove, "memory-above");
  if (memory !== undefined) q.clientUsedMemoryMegabytes = { min: memory };
  const shorter = amountOption(options.shorterThan, "shorter-than");
  if (shorter !== undefined) q.durationMilliseconds = { max: shorter * 1000 };
  if (options.event !== undefined) q.customEventNames = commaList(options.event);
  if (options.step !== undefined && options.funnel === undefined) throw new UsageError("--step needs --funnel");
  if (options.funnel !== undefined) q.funnelName = options.funnel;
  if (options.step !== undefined) q.largestStep = wholeOption(options.step, "step");
  if (options.supportReport) q.hasPlayerSupportRequest = true;
  return q;
}

/**
 * The place a version number belongs to (a version is per place: version 120 alone would match
 * every place's 120) and the numbers asked: --in-place, else the place the universe came from
 * (named, or the folder's), else the most played place of the experience. "latest" and "previous"
 * are its two newest played versions. `requests` and `retried`: what it asked Roblox
 */
async function versionsOfPlace(ctx: ControlContext, options: Options, fromPlace: string | undefined, universeId: number, wanted: string[]): Promise<{ placeId: number; placeName?: string; versions: number[]; requests: number; retried: number }> {
  let placeId: number | undefined;
  if (options.inPlace !== undefined) {
    placeId = Number(options.inPlace);
    if (!Number.isSafeInteger(placeId) || placeId <= 0) throw new UsageError("--in-place must be a place id");
  } else if (fromPlace !== undefined) placeId = Number(fromPlace);
  const named = wanted.every((w) => /^\d+$/.test(w));
  if (named && placeId !== undefined) return { placeId, versions: wanted.map(Number), requests: 0, retried: 0 };
  const played = await cloudCall(ctx, "sessions.places", { universeId });
  const place = placeId !== undefined ? played.places.find((p: any) => Number(p.placeId) === placeId) : played.places[0];
  if (!place) throw new Error(placeId !== undefined ? `place ${placeId} has no play session in the last 30 days of universe ${universeId}` : `universe ${universeId} has no play session in the last 30 days`);
  const versions = wanted.map((w) => {
    if (/^\d+$/.test(w)) return Number(w);
    const at = w === "latest" ? 0 : w === "previous" ? 1 : -1;
    if (at < 0) throw new UsageError(`a version is a number, latest or previous (not ${w})`);
    const v = place.versions[at];
    if (typeof v !== "number") throw new Error(`place ${place.placeId} has no ${w} version among those played in the last 30 days`);
    return v;
  });
  return { placeId: Number(place.placeId), placeName: place.placeName || undefined, versions, requests: 1, retried: played.retried ?? 0 };
}

/**
 * A place's name with no request of its own: the played places' answer when the command read it,
 * else the sessions it read of that place (a version given with its place skips the played places)
 */
const placeNameOf = (placeId: number, known: string | undefined, sessions: PlaySession[]) =>
  known ?? (sessions.find((s) => Number(s.placeId) === placeId && s.placeName)?.placeName || undefined);

/**
 * The name this hub registers a place under, when Roblox sent none (live 08/12/26: sessions came
 * with no placeName): a read of the hub's state, no request to Roblox, made at most once per
 * command and only when a name is asked. A place it does not register keeps its id
 */
function registeredPlaceNames(ctx: ControlContext): (placeId: number | string) => Promise<string | undefined> {
  let places: Promise<Place[]> | undefined;
  return async (placeId) => {
    places ??= ctx.client.get("/api/state").then((state: any) => (Array.isArray(state?.places) ? state.places : []), () => []);
    return (await places).find((p) => String(p.placeId) === String(placeId))?.name || undefined;
  };
}

const fmtTotal = (n: number) => (n >= TOTAL_CAP ? `${fmtCount(TOTAL_CAP)}+` : fmtCount(n));
const fmtPct = (r: number | null) => (r === null ? "-" : `${(r * 100).toFixed(1)}%`);
/** A window's start: the day, or the day and time (UTC) when the window is in hours or was narrowed */
const fmtSince = (iso: unknown, withTime: boolean) => (withTime ? `${String(iso).slice(0, 16).replace("T", " ")} UTC` : String(iso).slice(0, 10));
/** A measured number (fps, MB) in the same format as the counts: 2,233, never 2233 */
const fmtNum = (n: number | null | undefined, digits = 0) => (n === null || n === undefined ? "-" : n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }));
function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "-";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}
/** How long a median sample's start times spread: seconds and minutes under an hour, then hours or days */
const sampleSpan = (ms: number) => (ms < 3600_000 ? fmtDuration(ms) : spanText(ms));

/** One session in a line: what it was played on, how it ended, its worst moments */
function sessionLine(s: PlaySession): string {
  const device = [s.platform, s.os].filter(Boolean).join("/") || "?";
  const memory = typeof s.clientUsedMemoryMegabytes === "number"
    // clientUsedMemoryPercentage is a fraction, 0 to 1 (measured live 08/12/26: 1726 MB of 8125 MB is 0.2124)
    ? `mem ${fmtNum(s.clientUsedMemoryMegabytes)} MB${typeof s.clientUsedMemoryPercentage === "number" ? ` (${Math.round(s.clientUsedMemoryPercentage * 100)}% of ${typeof s.clientDeviceRamMegabytes === "number" ? fmtNum(s.clientDeviceRamMegabytes) : "?"} MB)` : ""}`
    : "mem -";
  const extra = [
    s.customEventNames?.length ? `events ${s.customEventNames.slice(0, 5).join(",")}` : "",
    s.funnelProgresses?.length ? `funnel ${s.funnelProgresses.map((f) => `${f.funnelName}@${f.step}`).join(",")}` : "",
    s.playerSupportRequestIds?.length ? `support ${s.playerSupportRequestIds.join(",")}` : "",
    s.hasSessionLog ? "" : "no log",
  ].filter(Boolean).join("  ");
  return `${s.playSessionId}  ${String(s.startedTime).slice(0, 16).replace("T", " ")}  v${s.placeVersion ?? "?"}  ${device}  ${s.exitReason ?? "?"}  ${fmtDuration(s.durationMilliseconds)}  min fps ${fmtNum(s.minFps)}  ${memory}${extra ? `  ${extra}` : ""}`;
}

/**
 * play-sessions: the live game's play sessions (Observability): how many match, a summary per
 * version, the ones worth reading first; or two versions side by side (--compare)
 */
async function sessionsCommand(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  const target = await universeTarget(ctx, options, query, true);
  const { universeId } = target;
  const limit = options.limit === undefined ? 10 : positiveInt(options.limit, "limit")!;
  if (limit > 50) throw new UsageError("--limit is at most 50");
  const now = Date.now();
  const filters = sessionFilters(options, now);
  const since = (iso: unknown, withTime = options.hours !== undefined) => fmtSince(iso, withTime);
  if (options.compare !== undefined) {
    if (options.crashed) throw new UsageError("--compare measures the crash rate itself: leave --crashed out");
    if (options.version !== undefined) throw new UsageError("give --compare or --version, not both");
    const wanted = options.compare.trim() === "latest" ? ["previous", "latest"] : commaList(options.compare)!;
    if (wanted.length !== 2) throw new UsageError("--compare takes two versions: <old>,<new> (or latest: the two newest)");
    const where = await versionsOfPlace(ctx, options, target.fromPlace, universeId, wanted);
    const { placeId, versions } = where;
    let placeName = where.placeName;
    const base = (version: number) => ({ ...filters, placeIds: [placeId], placeVersions: [version] });
    let limits: Record<string, string> | undefined;
    // Every request the compare makes, and the hub's retries of them (each one more request Roblox counts)
    let requests = where.requests;
    let retried = where.retried;
    const ask = async (q: Record<string, unknown>) => {
      const r = await cloudCall(ctx, "sessions.query", { universeId, query: q });
      requests++;
      retried += r.retried ?? 0;
      limits = r.limits ?? limits;
      return r;
    };
    // The medians: finished sessions only, that started early enough to have ended (the newest
    // 500 of a live version are mostly short ones that ended first), the same window for both.
    // The crash rates end where the medians end, for the same reason (a capped version that stopped
    // getting sessions earlier: at its newest finished session, rateWindows)
    const fromMs = Date.parse(String(filters.startTime));
    const medians = { ...medianWindow(fromMs, now), exitReasons: ["Crashed", "Ended"] };
    const endMs = Date.parse(medians.endTime);
    const countAnswer = async (version: number, exit: "Crashed" | "Ended", startMs: number, untilMs = endMs) =>
      ask({ ...base(version), startTime: new Date(startMs).toISOString(), endTime: new Date(untilMs).toISOString(), exitReasons: [exit] });
    const count = async (version: number, exit: "Crashed" | "Ended", startMs: number, untilMs: number) => (await countAnswer(version, exit, startMs, untilMs)).totalCount as number;
    const startOf = (x: PlaySession) => Date.parse(x.startedTime);
    // Every session of each version in the window (to now), and its crashed and ended counts in the
    // rate window. What those answers sent is kept: the span search starts from it, for free
    const totals: number[] = [];
    const totalSessions: PlaySession[][] = [];
    const first: { crashed: number; ended: number }[] = [];
    const known: (SpanKnown | null)[] = [];
    const sent = (r: any): PlaySession[] => (Array.isArray(r?.playSessions) ? r.playSessions : []);
    for (const version of versions) {
      const all = await ask(base(version));
      totals.push(all.totalCount);
      totalSessions.push(sent(all));
      const crashed = await countAnswer(version, "Crashed", fromMs);
      const ended = await countAnswer(version, "Ended", fromMs);
      first.push({ crashed: crashed.totalCount, ended: ended.totalCount });
      // No finished session in the medians' window: no span, no slices to ask
      known.push(crashed.totalCount + ended.totalCount > 0
        ? { sessions: [...sent(crashed), ...sent(ended)], complete: crashed.totalCount <= sent(crashed).length && ended.totalCount <= sent(ended).length }
        : null);
    }
    // A version with no finished session in the window: newer than the window's end (no session
    // started before it), or with sessions there that all still run. The totals' answer tells when
    // it held every session; else one count of any exit to the end, from the span search's budget
    let spanBudget = SPAN_MAX_REQUESTS;
    const newer: ({ firstStartedFrom: string; firstStartedTo: string } | null)[] = [];
    const startedBefore: (boolean | null)[] = [];
    for (const [i, version] of versions.entries()) {
      newer.push(null);
      startedBefore.push(null);
      if (known[i] || !totals[i]) continue;
      const answered = totalSessions[i].filter((x) => Number.isFinite(startOf(x)));
      const all = totals[i] <= answered.length;
      let before: boolean;
      if (all) before = answered.some((x) => startOf(x) < endMs);
      else {
        spanBudget--;
        before = (await ask({ ...base(version), startTime: new Date(fromMs).toISOString(), endTime: medians.endTime })).totalCount > 0;
      }
      startedBefore[i] = before;
      if (before) continue;
      // Its first session started from the window's end to the oldest the totals sent (exact when they sent all)
      const oldest = answered.length ? Math.min(...answered.map(startOf)) : now;
      newer[i] = { firstStartedFrom: new Date(all ? oldest : endMs).toISOString(), firstStartedTo: new Date(oldest).toISOString() };
    }
    // Each version's span: from its first finished session in the window to the window's end
    const spans = await spanStarts(fromMs, endMs, known, async (v, untilMs) => {
      const r = await ask({ ...base(versions[v]), startTime: new Date(fromMs).toISOString(), endTime: new Date(untilMs).toISOString(), exitReasons: medians.exitReasons });
      return { count: Number(r.totalCount ?? 0), sessions: sent(r) };
    }, spanBudget);
    const spanRequests = SPAN_MAX_REQUESTS - spanBudget + spans.requests;
    // A count at Roblox's 10,000 cap: that version's window narrows until its crashed and ended are
    // exact, inside where its sessions are: from its span's start to its newest finished session
    // (the newest the first counts sent: Roblox answers the most recently started first), for no request
    const bounds = known.map((k, i) => {
      if (!k) return undefined;
      const starts = k.sessions.map(startOf).filter((t) => Number.isFinite(t) && t >= fromMs && t < endMs);
      return { startMs: spans.starts[i]?.startMs, newestMs: starts.length ? Math.max(...starts) : undefined };
    });
    const rate = await rateWindows(fromMs, endMs, first, (v, exit, startMs, untilMs) => count(versions[v], exit, startMs, untilMs), bounds);
    type FailedSlice = { slice: number; startTime: string; endTime: string; status: number };
    type Span = { startTime: string; endTime: string; how: SpanStart["how"]; requests: number; uncertainMs?: number };
    type MedianSample = { span: Span | null; medianSlices: { startTime: string; endTime: string }[]; sessions: number; slices: number; slicesAnswered: number; slicesWithSessions: number; fullSlices: number; failedSlices: FailedSlice[]; oldestStartedTime: string | null; newestStartedTime: string | null };
    const columns: (VersionColumn & { medianSample: MedianSample; newer?: { firstStartedFrom: string; firstStartedTo: string } })[] = [];
    const ago = (at: string) => spanText(now - Date.parse(at));
    for (const [i, version] of versions.entries()) {
      const lists: PlaySession[][] = [];
      const failedSlices: FailedSlice[] = [];
      let fullSlices = 0;
      // The version's span in MEDIAN_SLICES equal slices by start time: one query answers only the
      // 500 that started last before its end, so each slice is asked and the medians use the union
      const start = spans.starts[i];
      const slices = start ? medianSlices(start.startMs, endMs) : [];
      const span: Span | null = start ? { startTime: new Date(start.startMs).toISOString(), endTime: medians.endTime, how: start.how, requests: start.requests, ...(start.uncertainMs !== undefined ? { uncertainMs: start.uncertainMs } : {}) } : null;
      for (const [n, slice] of slices.entries()) {
        try {
          const got: PlaySession[] = (await ask({ ...base(version), ...slice, exitReasons: medians.exitReasons })).playSessions ?? [];
          if (got.length >= QUERY_MAX) fullSlices++;
          lists.push(got);
        } catch (error) {
          // A slice still answering 502, 503 or 504 after the hub's retry: two requests Roblox
          // counted, said in the answer; the medians cover the other slices
          const status = error instanceof RobloxHttpError ? error.status : undefined;
          if (!isRetryStatus(status)) throw error;
          requests++;
          retried++;
          failedSlices.push({ slice: n + 1, ...slice, status: status! });
        }
      }
      const sample = unionSessions(lists);
      placeName = placeNameOf(placeId, placeName, sample);
      // When the sample's sessions started: a live check that endTime filters on the start time
      const starts = sample.map((s) => s.startedTime).filter((t) => Number.isFinite(Date.parse(t))).sort((x, y) => Date.parse(x) - Date.parse(y));
      const w = rate.windows[i];
      const settle = spanText(now - endMs);
      const n = newer[i];
      // Why a version has no exact rate when nothing of it ended in its window: none started, it is
      // newer than the window's end (the settle time), or all its sessions there still run
      const noneEnded = !totals[i]
        ? `no session of this version started since ${since(filters.startTime)}`
        : n
          ? `the version is newer than the windows' end (${since(medians.endTime, true)}, ${settle} back): its first session started ${n.firstStartedFrom === n.firstStartedTo ? `${ago(n.firstStartedTo)} ago` : `${ago(n.firstStartedTo)} to ${ago(n.firstStartedFrom)} ago`}, and its numbers come once it has sessions that started more than ${settle} ago`
          : startedBefore[i]
            ? `none of its sessions that started before ${since(medians.endTime, true)} has ended yet`
            // It has finished sessions in the window, so the default "none has ended" would be false
            : known[i]
              ? `its rate window, ${since(new Date(w.startMs).toISOString(), true)} to ${since(new Date(w.endMs).toISOString(), true)}, held none of its ${fmtCount(first[i].crashed + first[i].ended)}${first[i].crashed + first[i].ended >= TOTAL_CAP ? "+" : ""} finished sessions in the window`
              : undefined;
      columns.push({
        ...versionColumn({ version, total: totals[i], crashed: w.crashed, ended: w.ended, sample }, w.note, noneEnded),
        ...(n ? { newer: n } : {}),
        medianSample: { span, medianSlices: slices, sessions: sample.length, slices: slices.length, slicesAnswered: lists.length, slicesWithSessions: lists.filter((l) => l.length).length, fullSlices, failedSlices, oldestStartedTime: starts[0] ?? null, newestStartedTime: starts.at(-1) ?? null },
      });
    }
    placeName ??= await registeredPlaceNames(ctx)(placeId);
    // A version newer than the windows' end has no session in its rate window: the window is
    // marked, never shown as one that measured something (live 08/12/26: "12-01 23:10, 6.9 days")
    // A version that stopped getting sessions: its window ends just after its newest finished session (newestStartedTime)
    const windows = rate.windows.map((w, i) => ({ version: versions[i], startTime: new Date(w.startMs).toISOString(), endTime: new Date(w.endMs).toISOString(), narrowed: w.narrowed, ...(w.newestMs !== undefined ? { newestStartedTime: new Date(w.newestMs).toISOString() } : {}), ...(w.note ? { note: w.note } : {}), ...(newer[i] ? { noSessionInWindow: true } : {}) }));
    if (options.json) {
      ctx.out(JSON.stringify({
        universeId, universeFrom: target.via, placeId, placeName, since: filters.startTime, filters,
        rateWindows: windows, extraRequests: rate.extraRequests, spanRequests, requests, ...(retried ? { retried } : {}),
        medianWindow: medians, columns, ...(limits ? { limits } : {}),
      }, null, 2));
      return EXIT.ok;
    }
    const [a, b] = columns;
    const row = (label: string, x: string, y: string) => ctx.out(`  ${label.padEnd(24)}${x.padStart(24)}${y.padStart(24)}`);
    // Where a version's rate window starts (UTC), and how long it is: every window ends at endMs
    const windowCell = (i: number) => (windows[i].noSessionInWindow ? "no session in it yet" : `${new Date(rate.windows[i].startMs).toISOString().slice(5, 16).replace("T", " ")}, ${spanText(rate.windows[i].endMs - rate.windows[i].startMs)}`);
    ctx.out(`Universe ${universeId} (${target.via}), place ${placeName ? `${placeName} (${placeId})` : placeId}, sessions started since ${since(filters.startTime)}:`);
    row("", `v${a.version}`, `v${b.version}`);
    row("sessions", fmtTotal(a.total), fmtTotal(b.total));
    row("crashed (exact)", `${fmtPct(a.exactCrashRate)} (${fmtTotal(a.exactCrashed)}/${fmtTotal(a.exactCrashed + a.exactEnded)})`, `${fmtPct(b.exactCrashRate)} (${fmtTotal(b.exactCrashed)}/${fmtTotal(b.exactCrashed + b.exactEnded)})`);
    row("rate window from (UTC)", windowCell(0), windowCell(1));
    row("median min fps", fmtNum(a.medianMinFps), fmtNum(b.medianMinFps));
    row("median memory MB", fmtNum(a.medianMemoryMb), fmtNum(b.medianMemoryMb));
    row("median duration", fmtDuration(a.medianDurationMs), fmtDuration(b.medianDurationMs));
    row("medians over (finished)", fmtCount(a.finished), fmtCount(b.finished));
    // Where each window ends: the shared end, or a stopped version's newest finished session
    const stoppedAt = rate.windows.map((w, i) => (w.newestMs !== undefined ? `v${versions[i]}'s ends at its newest finished session, started ${since(new Date(w.newestMs).toISOString(), true)}, ${spanText(now - w.newestMs)} back: no finished session of it started from then to the windows' end, ${since(medians.endTime, true)}` : undefined));
    const shared = versions.filter((_, i) => !stoppedAt[i]).map((v) => `v${v}'s`);
    const sharedEnd = `${since(medians.endTime, true)}, ${spanText(now - endMs)} back, so those sessions had time to end`;
    ctx.out(`Each crash rate counts the sessions of its version that started in its rate window; ${!stoppedAt.some(Boolean) ? `both windows end ${sharedEnd}` : [...(shared.length ? [`${shared.join(" and ")} ${shared.length > 1 ? "end" : "ends"} ${sharedEnd}`] : []), ...stoppedAt.filter(Boolean)].join("; ")}.`);
    const narrowed = windows.filter((w) => w.narrowed).map((w) => `v${w.version}`);
    const kept = windows.filter((w) => !w.narrowed && !w.noSessionInWindow).map((w) => `v${w.version}`);
    if (narrowed.length) {
      const differ = (windows[0].startTime !== windows[1].startTime || windows[0].endTime !== windows[1].endTime) && !windows.some((w) => w.noSessionInWindow);
      ctx.out(`${differ ? "The two windows differ: " : ""}${narrowed.join(" and ")} had a count at Roblox's cap of ${TOTAL_CAP.toLocaleString("en-US")}, so ${narrowed.length > 1 ? "their windows were" : "its window was"} narrowed (${counted(rate.extraRequests, "more request")})${kept.length ? `; ${kept.join(" and ")} kept the whole window` : ""}.`);
    }
    for (const c of columns) if (c.crashRateNote) ctx.out(`v${c.version}: no exact crash rate, ${c.crashRateNote}.`);
    // Each slice answers at most 500, the most recently started in it: each version says the span
    // its slices tile, how many sessions and slices its medians come from, and the span its
    // sessions' starts really cover
    ctx.out(`The medians are over each version's finished sessions (crashed or ended) that started ${since(medians.startTime, true)} to ${since(medians.endTime, true)}, each version's from the span it was played in there (its first finished session to the end), asked in ${MEDIAN_SLICES} equal slices (Roblox answers at most ${QUERY_MAX} per slice, the most recently started in it):`);
    const sliceText = (f: { startTime: string; endTime: string }) => `${f.startTime.slice(5, 16).replace("T", " ")} to ${fmtSince(f.endTime, true).slice(5)}`;
    const settleText = spanText(now - endMs);
    for (const c of columns) {
      const { span, sessions: n, slicesWithSessions: held, slices: all, fullSlices, failedSlices, oldestStartedTime: oldest, newestStartedTime: newest } = c.medianSample;
      if (!span) {
        ctx.out(c.newer
          ? `  v${c.version}: no finished session to measure: the version is newer than the medians' end, and its medians come once it has sessions that started more than ${settleText} ago`
          : `  v${c.version}: no finished session that started in the window, so no span to ask`);
        continue;
      }
      const spanMs = endMs - Date.parse(span.startTime);
      const how = span.how === "window" ? "the whole window"
        : span.how === "exact" ? "from its first finished session"
          : span.how === "search" ? `its start found by ${counted(span.requests, "count")}, at most ${Math.round(SPAN_TOLERANCE * 100)}% early`
            : `its start found to within ${sampleSpan(span.uncertainMs ?? 0)} by ${counted(span.requests, "count")}, the search's most: it may start that much early`;
      ctx.out(`  v${c.version}: span ${sliceText(span)} (${spanText(spanMs)}, ${how}), in slices of ${sampleSpan(spanMs / all)}`);
      // The slices that held a session: a version whose span holds gaps comes from fewer
      const from = `from ${held === all ? "" : `${held} of `}${counted(all, "slice")}`;
      if (!n || oldest === null || newest === null) ctx.out(`  v${c.version}: no finished session (${from})`);
      else if (n === 1) ctx.out(`  v${c.version}: 1 session ${from}, started ${fmtSince(oldest, true)}`);
      else ctx.out(`  v${c.version}: ${counted(n, "session")} ${from}, started ${String(oldest).slice(0, 16).replace("T", " ")} to ${fmtSince(newest, true)} (${sampleSpan(Date.parse(newest) - Date.parse(oldest))})`);
      for (const f of failedSlices) ctx.out(`  v${c.version}: slice ${f.slice} of ${all} (${sliceText(f)}) not read: Roblox answered HTTP ${f.status} twice (tried again once); the medians cover the other ${counted(all - failedSlices.length, "slice")}.`);
      if (fullSlices) ctx.out(`  v${c.version}: ${fullSlices === 1 ? "1 slice" : `${fullSlices} slices`} answered ${QUERY_MAX}, Roblox's most: ${fullSlices === 1 ? "it covers" : "they cover"} only the sessions that started last in ${fullSlices === 1 ? "it" : "them"}.`);
      if (n > 0 && n < MEDIAN_MIN_SESSIONS) ctx.out(`  v${c.version}: only ${counted(n, "finished session")} in all, under ${MEDIAN_MIN_SESSIONS}: its medians can move a lot with a few sessions.`);
    }
    ctx.out(`${counted(requests, "request")} to Roblox${spanRequests ? ` (${fmtCount(spanRequests)} of them to find where each version starts)` : ""}${retried ? `, and ${fmtCount(retried)} more: the hub's retries after an HTTP 502, 503 or 504 or a failed connection` : ""}.`);
    return EXIT.ok;
  }
  let retried = 0;
  let where: Awaited<ReturnType<typeof versionsOfPlace>> | undefined;
  if (options.version !== undefined) {
    where = await versionsOfPlace(ctx, options, target.fromPlace, universeId, [options.version.trim()]);
    retried += where.retried;
    filters.placeIds = [where.placeId];
    filters.placeVersions = where.versions;
  }
  const r = await cloudCall(ctx, "sessions.query", { universeId, query: filters });
  retried += r.retried ?? 0;
  const sessions: PlaySession[] = r.playSessions ?? [];
  let placeNote = ", every place,";
  const registered = registeredPlaceNames(ctx);
  if (where) {
    const placeName = placeNameOf(where.placeId, where.placeName, sessions) ?? await registered(where.placeId);
    placeNote = ` in place ${placeName ? `${placeName} (${where.placeId})` : where.placeId} version ${where.versions[0]}`;
  }
  const byVersion = summarizeByVersion(sessions);
  // A row whose sessions came with no place name: the hub's registry names it (one read for all rows)
  for (const v of byVersion) {
    if (v.placeName || v.placeId === null) continue;
    const name = await registered(v.placeId);
    if (name) v.placeName = name;
  }
  const top = relevantSessions(sessions, limit);
  if (options.json) {
    ctx.out(JSON.stringify({ universeId, universeFrom: target.via, query: r.query, totalCount: r.totalCount, answered: sessions.length, byVersion, sessions: top, ...(r.limits ? { limits: r.limits } : {}), ...(retried ? { retried } : {}) }, null, 2));
    return EXIT.ok;
  }
  const startedAt = (s: PlaySession) => String(s.startedTime).slice(0, 16).replace("T", " ");
  const answered = sessions.length === 1
    ? `answered 1, started ${startedAt(sessions[0])}`
    : `answered the ${sessions.length} most recently started${sessions.length ? ` (started ${startedAt(sessions[sessions.length - 1])} to ${startedAt(sessions[0])})` : ""}`;
  ctx.out(`${fmtTotal(r.totalCount)} ${r.totalCount === 1 ? "session matches" : "sessions match"} in universe ${universeId} (${target.via})${placeNote} since ${since(filters.startTime)}; Roblox ${answered}.`);
  if (retried) ctx.out(retriedLine(retried));
  if (!sessions.length) return EXIT.ok;
  // A version number is per place: each row names its place
  const label = (v: VersionSummary) => `${v.placeId === null ? "?" : v.placeName ? `${v.placeName} (${v.placeId})` : v.placeId} ${v.version === null ? "v?" : `v${v.version}`}`;
  const width = Math.max(13, ...byVersion.map((v) => label(v).length + 2));
  // A query that asks only some exit reasons (--crashed) would show the same share on every row: no crash column then
  const exits = Array.isArray(filters.exitReasons) ? (filters.exitReasons as string[]) : undefined;
  const crashCell = (text: string) => (exits ? "" : text.padStart(9));
  ctx.out(`By place and version (${sessions.length === 1 ? "over that one session" : `over those ${sessions.length}`}; ${exits ? `medians over the finished ones; no crash rate: the query asks only ${exits.join(" and ").toLowerCase()} sessions` : "crash rate and medians over the finished ones"}):`);
  ctx.out(`  ${"place version".padEnd(width)}${"sessions".padStart(9)}${"finished".padStart(10)}${crashCell("crashed")}${"min fps".padStart(9)}${"memory MB".padStart(11)}${"duration".padStart(10)}`);
  for (const v of byVersion) {
    ctx.out(`  ${label(v).padEnd(width)}${fmtCount(v.sessions).padStart(9)}${fmtCount(v.finished).padStart(10)}${crashCell(fmtPct(v.crashRate))}${fmtNum(v.medianMinFps).padStart(9)}${fmtNum(v.medianMemoryMb).padStart(11)}${fmtDuration(v.medianDurationMs).padStart(10)}`);
  }
  ctx.out(`The ${top.length === 1 ? "one" : top.length} worth reading first (crashed, then those with a log, then lowest fps; ${ctx.info.command} session-logs <id> reads one):`);
  for (const s of top) ctx.out(`  ${sessionLine(s)}`);
  return EXIT.ok;
}

const SEVERITY_NAMES = ["output", "info", "warning", "error"];

/** The line that says a read passed only on the hub's retry (Roblox's upstream timing out) */
const retriedLine = (n: number) => `(${counted(n, "request")} passed only on the hub's retry, after Roblox answered HTTP 502, 503 or 504 or the connection failed.)`;

/** A log line with the script file and line it points at; its date too when its time is off the session's */
function logLineText(l: LogLine & { at?: string }, withDate = false): string {
  const when = String(l.messageTimestampMs).slice(withDate ? 0 : 11, 19).replace("T", " ");
  const message = String(l.message ?? "").replace(/^.+?:\d+: /, "").split("\n")[0];
  const repeats = (l.skippedCount ?? 0) > 0 ? `  (x${(l.skippedCount ?? 0) + 1})` : "";
  return `${when}  ${(SEVERITY_NAMES[l.severity] ?? "?").padEnd(7)}  ${l.at ?? "(no script)"}  ${message}${repeats}`;
}

/** How far the device's clock is off the session's, in words: "about 13 h ahead of the session's" */
const deviceClockText = (offMs: number) => `about ${sampleSpan(Math.abs(offMs))} ${offMs > 0 ? "ahead of" : "behind"} the session's`;

/**
 * A session's client log lines as text. A client line carries the player's device time: a line
 * whose time lies outside the session (LOG_CLOCK_MARGIN_MS of margin) prints its date, and `offMs`
 * is the farthest such line's distance from the session, for one note per log. Lines inside print as before
 */
function clientLogText(session: PlaySession, lines: (LogLine & { at?: string })[], nowMs: number): { texts: string[]; offMs: number } {
  let offMs = 0;
  const texts = lines.map((l) => {
    const off = logClockOffMs(session, l.messageTimestampMs, nowMs);
    if (Math.abs(off) > Math.abs(offMs)) offMs = off;
    return logLineText(l, off !== 0);
  });
  return { texts, offMs };
}

function severityArg(options: Options): string | string[] | undefined {
  if (options.severity === undefined) return undefined;
  return options.severity.trim() === "all" ? "all" : commaList(options.severity);
}

const isGuid = (s: string | undefined) => !!s && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/**
 * session-logs: one play session's client log, each line mapped to its script file, with the
 * game server's log of the same time (--server); or, with --search and no session, in how many of
 * up to SESSION_SAMPLE_MAX matching sessions the text appears
 */
/** Seconds as "3 h 12 min" */
function uptimeText(s: unknown): string {
  if (typeof s !== "number" || !Number.isFinite(s) || s < 0) return "?";
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  return h < 48 ? `${h} h ${Math.round((s % 3600) / 60)} min` : `${(s / 86400).toFixed(1)} d`;
}

/**
 * crash-dumps: the live game's game server crash dumps (Experimental), or one of them whole.
 * A dump is a server's (no job id, no player session): it lines up with a session only by place,
 * version and time, which the hint line says how to ask
 */
async function crashDumpsCommand(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (options.dump !== undefined) {
    if (!options.dump.trim()) throw new UsageError("--dump must be a non-empty dump id");
    const r = await cloudCall(ctx, "crashDumps.get", { dumpId: options.dump.trim() });
    if (options.out !== undefined) {
      const file = path.resolve(ctx.cwd, options.out);
      fs.writeFileSync(file, JSON.stringify(r.dump, null, 2));
      ctx.out(options.json ? JSON.stringify({ dumpId: r.dumpId, file }, null, 2) : `Crash dump ${r.dumpId}: ${file} (${Math.round(fs.statSync(file).size / 1024)} KB).`);
      return EXIT.ok;
    }
    if (options.json) {
      ctx.out(JSON.stringify(r, null, 2));
      return EXIT.ok;
    }
    const dump = r.dump;
    const lines = [`Crash dump ${r.dumpId}:`];
    if (dump && typeof dump === "object" && !Array.isArray(dump)) {
      for (const [k, v] of Object.entries(dump)) {
        const text = JSON.stringify(v) ?? "null";
        lines.push(`  ${k}: ${text.length <= 160 ? text : `${Array.isArray(v) ? `a list of ${v.length}` : typeof v === "object" && v ? `an object of ${Object.keys(v).length} keys` : typeof v}, ${fmtCount(text.length)} characters as JSON`}`);
      }
      lines.push(`The whole dump: ${ctx.info.command} crash-dumps --dump ${r.dumpId} --out <file.json>`);
    } else lines.push(`  ${JSON.stringify(dump)?.slice(0, 2000)}`);
    ctx.out(lines.join("\n"));
    return EXIT.ok;
  }
  const target = await universeTarget(ctx, options, query, true);
  const { universeId } = target;
  const now = Date.now();
  if ([options.days, options.hours, options.since].filter((x) => x !== undefined).length > 1) throw new UsageError("give one of --days, --hours or --since");
  const startTime = options.since !== undefined ? options.since
    : options.hours !== undefined ? windowStartHours(now, wholeOption(options.hours, "hours")!)
    : options.days !== undefined ? windowStart(now, wholeOption(options.days, "days")!) : undefined;
  const version = options.version === undefined ? undefined : wholeOption(options.version, "version");
  const placeId = options.inPlace;
  if (version !== undefined && placeId === undefined) throw new UsageError("--version needs --in-place <place id>: a version number is per place");
  const limit = version !== undefined ? 100 : options.limit === undefined ? 25 : positiveInt(options.limit, "limit")!;
  if (limit > 100) throw new UsageError("--limit is at most 100");
  const offset = options.offset === undefined ? undefined : wholeOption(options.offset, "offset");
  const r = await cloudCall(ctx, "crashDumps.list", { universeId, ...(placeId ? { placeId } : {}), ...(startTime ? { startTime } : {}), limit, ...(offset ? { offset } : {}) });
  const dumps: any[] = version === undefined ? r.dumps : r.dumps.filter((d: any) => d.place_version === version);
  if (options.json) {
    ctx.out(JSON.stringify({ ...r, ...(version !== undefined ? { version, dumps } : {}), via: target.via }, null, 2));
    return EXIT.ok;
  }
  const where = `${placeId ? `place ${placeId}` : "every place"}${version !== undefined ? ` version ${version}` : ""}${startTime ? ` since ${String(startTime).slice(0, 16).replace("T", " ")} UTC` : ""}`;
  ctx.out(`Universe ${universeId} (${target.via}).`);
  ctx.out(r.total === 0 || !dumps.length
    ? `No game server crash dump for ${where}${version !== undefined && r.dumps.length ? ` among the ${r.dumps.length} newest read` : ""}.`
    : `${fmtCount(r.total)} game server crash dump${r.total === 1 ? "" : "s"} for ${placeId ? `place ${placeId}` : "every place"}${startTime ? ` since ${String(startTime).slice(0, 16).replace("T", " ")} UTC` : ""}${version !== undefined ? `; ${dumps.length} of the ${r.dumps.length} read are version ${version}` : `; ${dumps.length} shown from ${r.offset}`}:`);
  for (const d of dumps) ctx.out(`  ${d.dump_id}  ${String(d.timestamp ?? "?").slice(0, 19).replace("T", " ")}  place ${d.place_id ?? "?"} v${d.place_version ?? "?"}  engine ${d.engine_version ?? "?"}  up ${uptimeText(d.server_uptime)}`);
  if (dumps.length) {
    const d = dumps[0];
    ctx.out(`One whole: ${ctx.info.command} crash-dumps --dump ${d.dump_id}. A dump is a game server's (no job or player session): the players' sessions of that version that crashed are ${ctx.info.command} play-sessions --in-place ${d.place_id ?? "<place>"} --version ${d.place_version ?? "<n>"} --crashed.`);
    if (version === undefined && r.offset + r.dumps.length < r.total) ctx.out(`More: --offset ${r.offset + r.dumps.length}`);
  }
  return EXIT.ok;
}

async function sessionLogsCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const sessionId = isGuid(args[0]) ? args[0] : undefined;
  const query = sessionId ? args[1] : args[0];
  const target = await universeTarget(ctx, options, query, true);
  const { universeId } = target;
  const severities = severityArg(options);
  const search = options.search;
  const { folder, tree, why } = await productionTree(ctx, options, query, universeId);
  // Without the folder's tree a line keeps its instance path: the answer says so, and why
  const mapping = tree ? { folder } : { note: `errors are not mapped to files: ${why ?? "no synced folder of this experience"}` };
  const mappingLine = () => {
    if (mapping.note) ctx.out(`(${mapping.note[0].toUpperCase()}${mapping.note.slice(1)}.)`);
  };
  const map = <T extends LogLine>(lines: T[]) => lines.map((l) => ({ ...l, at: productionErrorAt(tree, folder, { message: l.message, stacktrace: l.stackTrace, frames: l.structuredStackTrace }) }));
  if (!sessionId) {
    if (!search) throw new UsageError(`session-logs <session id> [place], or session-logs [place] --search <text> to look for it in up to ${SESSION_SAMPLE_MAX} sessions`);
    const size = options.limit === undefined ? SESSION_SAMPLE_MAX : positiveInt(options.limit, "limit")!;
    if (size > SESSION_SAMPLE_MAX) throw new UsageError(`--limit is at most ${SESSION_SAMPLE_MAX} sessions here: each one is a request`);
    const filters: Record<string, unknown> = { ...sessionFilters(options, Date.now()), hasSessionLog: true };
    // Reads Roblox answered only on the hub's retry (a 502, 503 or 504 first)
    let retried = 0;
    let where: Awaited<ReturnType<typeof versionsOfPlace>> | undefined;
    if (options.version !== undefined) {
      where = await versionsOfPlace(ctx, options, target.fromPlace, universeId, [options.version.trim()]);
      retried += where.retried;
      filters.placeIds = [where.placeId];
      filters.placeVersions = where.versions;
    }
    // The same search, in the same order, as the new-error alert's example session: crashed
    // sessions first, then ended ones (--crashed keeps Roblox's order of the crashed ones)
    const found = await searchSessionLogs((op, args) => cloudCall(ctx, op, args), { universeId, text: search, query: filters, budget: size, ...(severities ? { severities } : {}) });
    retried += found.retried;
    let placeText = "every place";
    if (where) {
      const placeName = placeNameOf(where.placeId, where.placeName, found.read) ?? await registeredPlaceNames(ctx)(where.placeId);
      placeText = `place ${placeName ? `${placeName} (${where.placeId})` : where.placeId} version ${where.versions[0]}`;
    }
    const hits = found.hits.map((h) => ({ session: h.session, line: map([h.line])[0] }));
    const read = found.read.length;
    const { notRead } = found;
    const tried = read + notRead.length;
    const stopped = found.stopped ? `Roblox's rate limit stopped the reading after ${counted(read, "session")}${found.stopped.retryAfter !== undefined ? ` (Roblox asked to wait ${found.stopped.retryAfter} s)` : ""}` : undefined;
    const matching = found.groups.reduce((sum, g) => sum + g.matching, 0);
    // A floor, not a count: a group's count at Roblox's 10,000 cap, or the ended sessions never
    // asked (the crashed ones filled the budget, or a 429 stopped the search first)
    const atCap = found.groups.some((g) => g.matching >= TOTAL_CAP) || (found.groups[0]?.exit === "Crashed" && found.groups.length < 2);
    if (options.json) {
      ctx.out(JSON.stringify({ universeId, universeFrom: target.via, search, matching, ...(atCap ? { matchingAtLeast: true } : {}), groups: found.groups, ...(found.unasked ? { unasked: found.unasked } : {}), sampled: tried, read, notRead, found: hits.length, ...(stopped ? { stopped } : {}), ...(retried ? { retried } : {}), mapping, hits: hits.map((h) => ({ session: h.session, line: h.line })) }, null, 2));
      return EXIT.ok;
    }
    ctx.out(`Universe ${universeId} (${target.via}), ${placeText}, sessions with a log started since ${fmtSince(filters.startTime, options.hours !== undefined)}.`);
    mappingLine();
    // The groups really asked, and why the ended ones were not when only the crashed ones were
    const groupText = (g: (typeof found.groups)[number]) => `${fmtCount(g.read)} of ${fmtTotal(g.matching)} ${g.exit === "Crashed" ? "crashed" : "ended"}`;
    const endedSkipped = found.unasked
      ? `the ended ones could not be asked (${found.unasked.status === 429 ? "Roblox's rate limit, HTTP 429" : found.unasked.status !== undefined ? `Roblox answered HTTP ${found.unasked.status}` : found.unasked.network === "timeout" ? "Roblox gave no answer in time" : "the connection to Roblox failed"})`
      : found.stopped
        ? "the ended ones were not read: Roblox's rate limit stopped the search first"
        : `the ended ones were not read: the budget of ${counted(size, "log")} went to crashed ones`;
    const order = found.groups.length === 1 && found.groups[0].exit === null
      ? `${tried === 1 ? "the one" : `the ${fmtCount(tried)}`} most recently started of ${fmtTotal(found.groups[0].matching)} matching with a log`
      : found.groups.length === 1
        ? `the newest crashed sessions first: ${groupText(found.groups[0])} with a log; ${endedSkipped}`
        : `crashed sessions first, then ended ones, the newest of each first: ${found.groups.map(groupText).join(", ")} with a log`;
    const inLog = read === 0
      ? `"${search}": no session's log was read`
      : read === 1
        ? `"${search}" is ${hits.length ? "" : "not "}in the log of the one session read`
        : `"${search}" is in the log of ${fmtCount(hits.length)} of the ${counted(read, "session")} read`;
    ctx.out(`${inLog} (${order}).`);
    if (notRead.length) {
      // Why each was not read: an HTTP status twice, or no answer at all
      const statuses = [...new Set(notRead.filter((n) => n.status !== undefined).map((n) => n.status))];
      const why = [
        ...(statuses.length ? [`Roblox answered HTTP ${statuses.join(" or ")} twice (tried again once)`] : []),
        ...(notRead.some((n) => n.network === "failed") ? ["the connection to Roblox failed twice (tried again once)"] : []),
        ...(notRead.some((n) => n.network === "timeout") ? ["Roblox gave no answer in time"] : []),
      ];
      ctx.out(`${fmtCount(notRead.length)} more not read: ${why.join("; or ")}: the count covers the ${fmtCount(read)} read only.`);
    }
    // A 429 on the ended sessions' query is said in the order above
    if (stopped && !found.unasked) ctx.out(`${stopped}: the count covers those only.`);
    if (retried) ctx.out(retriedLine(retried));
    for (const h of hits) {
      const { texts, offMs } = clientLogText(h.session, [h.line], Date.now());
      ctx.out(`  ${sessionLine(h.session)}\n      ${texts[0]}`);
      if (offMs) ctx.out(`      (this line's time comes from the player's device clock, ${deviceClockText(offMs)})`);
    }
    return EXIT.ok;
  }
  const found = await cloudCall(ctx, "sessions.query", { universeId, query: { playSessionIds: [sessionId] } });
  const session: PlaySession | undefined = (found.playSessions ?? [])[0];
  if (!session) throw new Error(`no session ${sessionId} in universe ${universeId} in the last ${WINDOW_DAYS_MAX} days`);
  if (session.placeId === "-1" || !session.jobId) throw new Error(`session ${sessionId} was played in a place created while the experience ran (or has no game server): Roblox has no log route for it`);
  const client = await cloudCall(ctx, "sessions.clientLogs", { universeId, placeId: session.placeId, jobId: session.jobId, sessionId, ...(search ? { search } : {}), ...(severities ? { severities } : {}) });
  const clientLines = map(client.lines as LogLine[]);
  let retried = (found.retried ?? 0) + (client.retried ?? 0);
  let server: { lines: (LogLine & { at?: string })[]; note?: string } | undefined;
  if (options.server) {
    if (typeof session.placeVersion !== "number") server = { lines: [], note: "the session has no place version, so its server's log cannot be asked" };
    else {
      // The server ran longer than the session: its lines from the session's start to its end, newest first
      const from = Date.parse(session.startedTime) - 60_000;
      const to = (session.stoppedTime ? Date.parse(session.stoppedTime) : Date.now()) + 60_000;
      const log = await cloudCall(ctx, "servers.logs", { universeId, placeId: session.placeId, version: session.placeVersion, jobId: session.jobId, limit: 500, ...(search ? { search } : {}), ...(severities ? { severities } : {}) });
      const lines = (log.lines as LogLine[]).filter((l) => {
        const t = Date.parse(l.messageTimestampMs);
        return t >= from && t <= to;
      });
      retried += log.retried ?? 0;
      const oldest = (log.lines as LogLine[]).length ? Date.parse((log.lines as LogLine[])[(log.lines as LogLine[]).length - 1].messageTimestampMs) : undefined;
      const short = log.nextPageToken && oldest !== undefined && oldest > from;
      server = { lines: map(lines), ...(short ? { note: `the server log was read back to ${new Date(oldest!).toISOString().slice(0, 19)} only (500 lines): older lines of the session were not read` } : {}) };
    }
  }
  if (options.json) {
    ctx.out(JSON.stringify({ universeId, universeFrom: target.via, session, mapping, client: { ...client, lines: clientLines }, ...(server ? { server } : {}), ...(retried ? { retried } : {}) }, null, 2));
    return EXIT.ok;
  }
  const placeName = session.placeName || await registeredPlaceNames(ctx)(session.placeId);
  ctx.out(`Universe ${universeId} (${target.via}), place ${placeName ? `${placeName} (${session.placeId})` : session.placeId}, job ${session.jobId}, client ${session.clientRobloxVersion ?? "?"}`);
  mappingLine();
  ctx.out(`Session ${sessionLine(session)}`);
  if (retried) ctx.out(retriedLine(retried));
  const which = severities === "all" ? "every line" : Array.isArray(severities) ? severities.join(" and ") : "warnings and errors";
  ctx.out(`Client log (${which}${search ? `, with "${search}"` : ""}, newest first): ${counted(clientLines.length, "line")}${client.nextPageToken ? " (more not read)" : ""}`);
  if (!clientLines.length && session.hasSessionLog === false) ctx.out("  Roblox kept no log for this session.");
  const clientText = clientLogText(session, clientLines, Date.now());
  if (clientText.offMs) ctx.out(`  (These line times come from the player's device clock, ${deviceClockText(clientText.offMs)}: a line outside the session shows its date.)`);
  for (const t of clientText.texts) ctx.out(`  ${t}`);
  if (server) {
    ctx.out(`Server log of job ${session.jobId} in the session's time: ${counted(server.lines.length, "line")}`);
    if (server.note) ctx.out(`  (${server.note})`);
    for (const l of server.lines) ctx.out(`  ${logLineText(l)}`);
  }
  return EXIT.ok;
}

async function docs(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const name = need(args[0], "docs <Name> [--type classes|enums|datatypes|libraries|globals] [--section <name>]");
  const answer = await robloxDocs(rbx(ctx), { name, type: options.type, section: options.section });
  ctx.out(options.json ? JSON.stringify(answer, null, 2) : docsText(answer));
  return answer.suggestions ? EXIT.error : EXIT.ok;
}

const ASSET_USAGE = "asset search|details|thumbnail|preview|insert|upload ... (see --help)";

async function asset(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], ASSET_USAGE);
  const print = (value: unknown, text: () => string) => ctx.out(options.json ? JSON.stringify(value, null, 2) : text());
  switch (action) {
    case "search": {
      const limit = positiveInt(options.limit, "limit");
      const result = await searchAssets(rbx(ctx), { type: options.type, query: args.slice(1).join(" "), limit, sort: options.sort, robloxOnly: options.roblox });
      print(result, () => searchText(result));
      return EXIT.ok;
    }
    case "details": {
      const result = await assetDetails(rbx(ctx), need(args[1], "asset details <id>"));
      print(result, () => detailsText(result));
      return EXIT.ok;
    }
    case "thumbnail": {
      const result: Record<string, unknown> = await assetThumbnail(rbx(ctx), { id: need(args[1], "asset thumbnail <id> [--size 150x150|420x420|768x432] [--out <file.png>]"), size: options.size });
      if (options.out) {
        if (!/\.png$/i.test(options.out)) throw new UsageError("--out must be a .png file");
        copyOut(ctx, options.out, result);
      }
      print(result, () => `Thumbnail of asset ${result.assetId} (${result.size}), ${Math.round(Number(result.bytes) / 1024)} KB PNG:\n${result.file}`);
      return EXIT.ok;
    }
    case "preview": {
      const id = need(args[1], "asset preview <id> [place] [--depth <n>]");
      const place = await resolvePlace(ctx, args[2]);
      const result = await studio(ctx, place, "assetPreview", { assetId: Number(id), depth: wholeOption(options.depth, "depth") }, 60_000);
      print(result, () => previewText(result));
      return EXIT.ok;
    }
    case "insert": {
      const id = need(args[1], "asset insert <id> [place] [--parent <path>] [--at=<x>,<y>,<z>]");
      let position: number[] | undefined;
      if (options.at !== undefined) {
        position = options.at.split(",").map((v) => Number(v.trim()));
        if (position.length !== 3 || !position.every(Number.isFinite)) throw new UsageError("--at is <x>,<y>,<z> in studs, as --at=0,5,-10");
      }
      const place = await resolvePlace(ctx, args[2]);
      const result = await studio(ctx, place, "assetInsert", { assetId: Number(id), parent: options.parent, ...(position ? { position } : {}) }, 60_000);
      print(result, () => insertText(result));
      return EXIT.ok;
    }
    case "upload":
      return uploadCommand(ctx, options, args);
  }
  throw new UsageError(`usage: ${ASSET_USAGE}`);
}

async function uploadCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const file = path.resolve(ctx.cwd, need(args[1], "asset upload <file> [place] --type Decal|Audio|Model|Animation|Video --name <display name> [--description <text>] [--user <id> | --group <id>] [--force]"));
  if (!options.type) throw new UsageError("--type is required: Decal, Audio, Model, Animation or Video");
  if (!options.name) throw new UsageError("--name is required: the asset's display name on Roblox");
  if (options.user !== undefined && options.group !== undefined) throw new UsageError("give --user or --group, not both");
  const env = rbx(ctx);
  const result: Record<string, any> = await cloudCall(ctx, "upload", {
    file, assetType: options.type, displayName: options.name, description: options.description, userId: options.user, groupId: options.group, force: options.force,
  });
  // A Decal's own id is not the image's: scripts and ImageLabels need the image id inside it
  if (options.type === "Decal" && result.assetId && !result.imageId) {
    const found = await decalImageId(ctx, env, String(result.assetId), args[2]);
    if (found.imageId) {
      result.imageId = found.imageId;
      rememberImageId(env, result.key, found.imageId);
    } else result.imageIdHow = found.how;
  }
  delete result.key;
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  const what = `${result.assetType} "${result.displayName}" for ${result.creator}`;
  if (result.reused === "done") ctx.out(`Already uploaded (the upload log knows this file as ${what}): asset ${result.assetId}. --force uploads it again.`);
  else ctx.out(`Uploaded ${path.basename(file)} as ${what}${result.reused === "resumed" ? " (an earlier upload of it finished processing)" : ""}: asset ${result.assetId} (operation ${result.operationId}).`);
  if (options.type === "Decal") {
    ctx.out(result.imageId
      ? `Image id ${result.imageId} (rbxassetid://${result.imageId}): what an ImageLabel or a Decal's Texture takes; ${result.assetId} is the Decal.`
      : `The image id is not known yet (${result.imageIdHow}). With the place open in Studio, run the same upload again (it is not posted twice), or read InsertService:LoadAsset(${result.assetId})'s Decal.Texture.`);
  }
  return EXIT.ok;
}

/** A decal's image id: the Creator Store says it for a public one, else the place's Studio loads the decal */
async function decalImageId(ctx: ControlContext, env: RobloxEnv, decalId: string, query: string | undefined): Promise<{ imageId?: string; how: string }> {
  try {
    const details = await assetDetails(env, decalId);
    if (details.imageId) return { imageId: String(details.imageId), how: "the Creator Store" };
  } catch {
    // a fresh decal is often not on the store yet: Studio next
  }
  try {
    const place = await resolvePlace(ctx, query);
    const result = await studio(ctx, place, "exec", { code: imageIdLua(decalId), prelude: false, timeoutMs: 30_000 }, 30_000);
    const value = result?.ok ? String(result.values?.[0] ?? "") : "";
    if (/^\d+$/.test(value)) return { imageId: value, how: `Studio (${placeLabel(place)})` };
    return { how: `Studio could not read it: ${result?.ok ? value.replace(/^error: /, "") : result?.error}` };
  } catch (error) {
    return { how: (error as Error).message.split("\n")[0] };
  }
}

/** preview's answer: what the asset holds, its scripts first */
export function previewText(r: any): string {
  const classes = (r.classes ?? []).slice(0, 12).map((c: any) => `${c.class} ${c.count}`).join(", ");
  const lines = [`Asset ${r.assetId}: ${r.total} instances (${classes}${(r.classes?.length ?? 0) > 12 ? ", ..." : ""}), ${r.ms} ms`];
  if (r.scripts?.length) {
    lines.push(`Scripts (${r.scripts.length}; insert_asset removes every one):`);
    for (const s of r.scripts) lines.push(`  ${s.path} [${s.className}]${s.lines !== undefined ? `, ${s.lines} lines` : ""}${s.enabled === false ? ", disabled" : ""}${s.uses?.length ? `, uses ${s.uses.join(", ")}` : ""}`);
  } else lines.push("No scripts.");
  if (r.packageLinks?.length) lines.push(`PackageLinks (${r.packageLinks.length}; removed on insert): ${r.packageLinks.join(", ")}`);
  if (r.sounds?.length) lines.push(`Sounds (${r.sounds.length}): ${r.sounds.slice(0, 10).map((s: any) => `${s.path} ${s.soundId}`).join(", ")}${r.sounds.length > 10 ? ", ..." : ""}`);
  lines.push("Tree:");
  for (const n of r.nodes ?? []) lines.push(`  ${"  ".repeat(n.d)}${n.n} [${n.c}]${n.more ? ` +${n.more} inside` : ""}`);
  if (r.truncated) lines.push(`  (stopped at ${r.nodes.length} objects)`);
  return lines.join("\n");
}

/** insert's answer: what came in, where, and what was taken out */
export function insertText(r: any): string {
  const inserted = (r.inserted ?? []).map((i: any) => `${i.path} (${i.className})`).join(", ");
  const moved = Array.isArray(r.moved) ? ` at ${r.moved.join(", ")}` : "";
  const removed = [r.removedScripts?.length ? `${r.removedScripts.length} script(s): ${r.removedScripts.join(", ")}` : "", r.removedPackageLinks?.length ? `${r.removedPackageLinks.length} PackageLink(s)` : ""].filter(Boolean).join("; ");
  return `Inserted ${inserted} under ${r.parent}${moved}, one undo step, selected (${r.ms} ms).\n${removed ? `Removed before the insert: ${removed}. Quack never inserts a Store asset's scripts: they would sync to disk and run in the game.` : "It held no script."}`;
}

async function memory(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (options.peer !== undefined && !["edit", "server", "client"].includes(options.peer)) throw new UsageError("--peer must be edit, server or client");
  const place = await resolvePlace(ctx, query);
  const tags = options.tags === undefined ? undefined : options.tags.split(",").map((t) => t.trim()).filter(Boolean);
  const result = await studio(ctx, place, "memory", { peer: options.peer, ...(tags?.length ? { tags } : {}) }, 20_000);
  return printResult(ctx, options, result, memoryText);
}

export function memoryText(result: any): string {
  const lines: string[] = [];
  for (const peer of ["edit", "server", "client"]) {
    const p = result[peer];
    if (!p) continue;
    if (p.error) {
      lines.push(`${peer}: ${p.error}`);
      continue;
    }
    const tracking = p.trackingEnabled === false ? " (memory tracking is off: tags may read 0)" : "";
    lines.push(`${peer}: ${p.totalMb} MB in all${tracking}; ${(p.tags ?? []).slice(0, 12).map((t: any) => `${t.tag} ${t.mb}`).join(", ") || "no tag above 0"}`);
  }
  if (result.note) lines.push(`(${result.note})`);
  return lines.join("\n");
}

async function profiler(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (options.peer !== undefined && options.peer !== "server" && options.peer !== "client") throw new UsageError("--peer must be server or client");
  if (options.out !== undefined && !/\.json$/i.test(options.out)) throw new UsageError("--out must be a .json file");
  const durationMs = positiveInt(options.ms, "ms") ?? 1000;
  const place = await resolvePlace(ctx, query);
  const result = await studio(ctx, place, "profiler", {
    peer: options.peer, durationMs, frequency: positiveInt(options.frequency, "frequency"), maxFunctions: positiveInt(options.limit, "limit"),
    filter: options.filter, includeNative: options.native, includePlugin: options.plugin, ...(options.out ? { out: path.resolve(ctx.cwd, options.out) } : {}),
    timeoutMs: durationMs + 30_000,
  }, durationMs + 30_000);
  return printResult(ctx, options, result, profilerText);
}

export function profilerText(r: any): string {
  const omitted = Object.entries(r.omitted ?? {}).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${n} ${k === "quack" ? "Quack's own" : k}`).join(", ");
  const lines = [`${PEER_NAME[r.peer] ?? r.peer}${r.player ? ` (${r.player})` : ""}: ${r.durationMs} ms at ${r.frequency} samples a second; ${r.counted} functions, ${r.kept} kept${omitted ? ` (left out: ${omitted})` : ""}`];
  for (const f of r.functions ?? []) {
    const where = f.source ? `  ${f.source}${f.line ? `:${f.line}` : ""}` : "";
    lines.push(`${String(f.rank).padStart(3)}. ${String(f.pct).padStart(6)}%  ${(f.totalUs / 1000).toFixed(2).padStart(9)} ms  ${f.name}${f.native ? " (native)" : ""}${where}`);
  }
  if (!r.functions?.length) lines.push("  (no function sampled: the game ran almost no Luau, or the filter left none)");
  if (r.file) lines.push(`Raw profile: ${r.file}`);
  return lines.join("\n");
}

async function scene(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (options.peer !== undefined && !["edit", "server", "client"].includes(options.peer)) throw new UsageError("--peer must be edit, server or client");
  const place = await resolvePlace(ctx, query);
  const all = options.mode === undefined || options.mode === "all";
  const timeoutMs = (options.timeout ?? (all ? 300 : 120)) * 1000;
  const result = await studio(ctx, place, "scene", { mode: options.mode, peer: options.peer, topN: positiveInt(options.limit, "limit"), timeoutMs }, timeoutMs);
  const failed = Object.values(result.modes ?? {}).some((m: any) => m?.error);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else ctx.out(sceneText(result));
  return failed && Object.values(result.modes ?? {}).every((m: any) => m?.error) ? EXIT.error : EXIT.ok;
}

export function sceneText(r: any): string {
  const lines = [`Scene analysis of ${PEER_NAME[r.peer] ?? r.peer} (${r.ms} ms):`];
  const size = (s: any) => (typeof s === "number" ? `${Math.round(s * 100) / 100}` : s === undefined || s === null ? "" : JSON.stringify(s));
  for (const mode of r.order ?? Object.keys(r.modes ?? {})) {
    const m = r.modes?.[mode];
    if (!m) continue;
    if (m.error) {
      lines.push(`${mode}: ${m.error}`);
      continue;
    }
    lines.push(`${mode}: ${m.root?.leaves ?? 0} entries${m.root?.size !== undefined ? `, ${size(m.root.size)} in all` : ""}${m.root?.sizes ? ` ${size(m.root.sizes)}` : ""} (${m.ms} ms)`);
    for (const e of m.top ?? []) lines.push(`  ${e.name ?? "?"}  ${mode === "triangle_composition" && e.sizes ? size(e.sizes) : size(e.size)}${e.assetId ? `  asset ${e.assetId}` : ""}`);
  }
  return lines.join("\n");
}

/** What became of a Studio call that timed out, by the request id its timeout named */
async function requestResult(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const id = need(args[0], "result <request id> [place]");
  const place = await resolvePlace(ctx, args[1]);
  const result = await studio(ctx, place, "requestStatus", { id }, 5000);
  if (options.json) ctx.out(JSON.stringify(result, null, 2));
  else ctx.out(requestStatusText(result));
  return result.state === "failed" || result.state === "lost" ? EXIT.error : EXIT.ok;
}

export function requestStatusText(r: any): string {
  if (r.state === "unknown") return `Request ${r.id}: unknown. ${r.note}`;
  const who = `${r.tool} to ${PEER_NAME[r.peer] ?? r.peer}${r.player ? ` (${r.player})` : ""}`;
  const after = r.answeredAfterTimeoutMs !== undefined ? `, ${Math.round(r.answeredAfterTimeoutMs / 1000)} s after its timeout` : "";
  if (r.state === "pending") return `Request ${r.id} (${who}): no answer yet, ${Math.round(r.timedOutAgoMs / 1000)} s after its timeout. ${r.note}`;
  if (r.state === "failed" || r.state === "lost") return `Request ${r.id} (${who}): ${r.state === "lost" ? "lost" : "failed"}${after}: ${r.error}`;
  if (r.note) return `Request ${r.id} (${who}): answered${after}; ${r.note}`;
  const res = r.result;
  // An eval or exec reads as the commands print it; anything else as its JSON
  if (res && typeof res === "object" && Array.isArray(res.output) && "ok" in res) {
    const lines = [`Request ${r.id} (${who}): answered${after}.`, ...res.output.map(String)];
    lines.push(res.ok ? (res.values?.length ? `=> ${res.values.join(", ")}` : "=> (nothing returned)") : `Luau error: ${res.error}`);
    return lines.join("\n");
  }
  return `Request ${r.id} (${who}): answered${after}.\n${JSON.stringify(res, null, 2)}`;
}

/** A place id from the command line: a number as is (registered or not), else a registered place's */
async function placeIdArg(ctx: ControlContext, query: string | undefined): Promise<string> {
  if (query && /^\d+$/.test(query)) return query;
  return (await resolvePlace(ctx, query)).placeId;
}

const PLACE_USAGE = "place info [place] | place versions [place id] [--limit <n>] [--page <token>] | place download [place id] [--version <n>] [--out <file.rbxl>] [--open]";

/** The place in Studio, and a place's saved versions on Roblox (one downloaded as an .rbxl) */
async function placeCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], PLACE_USAGE);
  if (action === "info") {
    const place = await resolvePlace(ctx, args[1]);
    // Roblox's side of the place, asked while Studio answers: it never fails nor holds up Studio's answer
    const roblox = placeCloudState(ctx, place.placeId);
    const result = await studio(ctx, place, "placeInfo", {}, 15_000);
    const cloud = await roblox;
    if (options.json) ctx.out(JSON.stringify({ ...result, ...cloud }, null, 2));
    else ctx.out([placeInfoText(result), ...placeCloudLines(cloud)].join("\n"));
    return EXIT.ok;
  }
  if (action === "versions") {
    const placeId = await placeIdArg(ctx, args[1]);
    const result = await cloudCall(ctx, "versions", { placeId, limit: positiveInt(options.limit, "limit"), pageToken: options.page });
    ctx.out(options.json ? JSON.stringify(result, null, 2) : versionsText(result));
    return EXIT.ok;
  }
  if (action === "download") {
    const placeId = await placeIdArg(ctx, args[1]);
    const result = await cloudCall(ctx, "download", { placeId, version: positiveInt(options.version, "version"), out: options.out ? path.resolve(ctx.cwd, options.out) : undefined });
    if (options.open) await ctx.openUri(result.file);
    if (options.json) ctx.out(JSON.stringify({ ...result, opened: options.open }, null, 2));
    else {
      ctx.out(`Place ${result.placeId}${result.version ? ` version ${result.version}` : " (its latest saved version)"}: ${result.file} (${Math.round(result.bytes / 1024)} KB).`);
      ctx.out(`See what it holds with ${ctx.info.command} import "${result.file}" --list, then bring back what is missing with --paths (Workspace.MapA,StarterGui.Shop): each item goes back in its own parent.`);
      if (options.open) ctx.out("Opening it in a Studio of its own too: no place id there, so Quack neither syncs it nor reaches it with its tools.");
    }
    return EXIT.ok;
  }
  throw new UsageError(`usage: ${PLACE_USAGE}`);
}

/** How long get_place_info waits for Roblox's side of the place, from the start (Studio's own wait is as long) */
const PLACE_CLOUD_WAIT_MS = 15_000;

export interface PlaceCloudState {
  /** The place's content safety status as Roblox exposes it, or why it could not be read */
  moderation?: { status: Record<string, unknown> | null } | { error: string };
  /** Who is in its Team Create session now, or why it could not be read */
  teamCreate?: { members: { id: number; name?: string; displayName?: string }[]; more?: boolean } | { error: string };
}

/** Both reads at once, each capped; a refusal becomes its line's text, never a throw */
async function placeCloudState(ctx: ControlContext, placeId: string): Promise<PlaceCloudState> {
  const capped = (op: string, args: Record<string, unknown>) => Promise.race([
    cloudCall(ctx, op, args, PLACE_CLOUD_WAIT_MS).then((r) => r, (e: Error) => ({ error: e.message })),
    new Promise<{ error: string }>((resolve) => setTimeout(() => resolve({ error: `Roblox did not answer in ${PLACE_CLOUD_WAIT_MS / 1000} s` }), PLACE_CLOUD_WAIT_MS).unref()),
  ]);
  const [safety, team] = await Promise.all([capped("place.safety", { placeId }), capped("teamCreate.placeMembers", { placeId })]);
  return {
    moderation: "error" in safety ? { error: safety.error } : { status: safety.status ?? null },
    teamCreate: "error" in team ? { error: team.error } : { members: team.members ?? [], ...(team.more ? { more: true } : {}) },
  };
}

/** A safety status value in one short phrase */
const statusValue = (v: unknown): string => (v === null || v === undefined ? "none" : typeof v === "object" ? JSON.stringify(v).slice(0, 200) : String(v));

export function placeCloudLines(c: PlaceCloudState): string[] {
  const lines: string[] = [];
  const m = c.moderation;
  if (m && "error" in m) lines.push(`Moderation status: not read (${m.error.slice(0, 300)})`);
  else if (m) {
    // Measured 19/12/26 on PA and the Astral copy: seven "...Blocked"/"...Restrictions" keys, each null when nothing holds
    const entries = m.status ? Object.entries(m.status) : [];
    const set = entries.filter(([, v]) => v !== null && v !== undefined && v !== false);
    lines.push(!entries.length ? "Moderation status: Roblox reports nothing for this place"
      : set.length ? `Moderation status: ${set.map(([k, v]) => `${k} ${statusValue(v)}`).join("; ")} (the rest of ${entries.map(([k]) => k).join(", ")} clear)`
      : `Moderation status: nothing blocked (${entries.map(([k]) => k).join(", ")} all clear)`);
  }
  const t = c.teamCreate;
  if (t && "error" in t) lines.push(`Team Create: not read (${t.error.slice(0, 300)})`);
  else if (t) {
    const who = t.members.map((u) => (u.displayName && u.name && u.displayName !== u.name ? `${u.displayName} (@${u.name}, ${u.id})` : `${u.name ?? u.displayName ?? "user"} (${u.id})`));
    lines.push(who.length ? `In Team Create now: ${who.join(", ")}${t.more ? " and more" : ""}` : "In Team Create now: nobody");
  }
  return lines;
}

export function placeInfoText(r: any): string {
  const lines = [`${r.name ?? r.dataModelName} (place ${r.placeId}, experience ${r.gameId}), version ${r.placeVersion}, owned by ${r.creatorType === "Group" ? "group" : "user"} ${r.creatorId}`];
  lines.push(`Studio is ${r.editMode ? "in edit mode" : "running a play"}; StreamingEnabled ${r.streamingEnabled}, gravity ${r.gravity}${r.jobId ? `, job ${r.jobId}` : ""}`);
  if (r.updated) lines.push(`Published ${r.updated}`);
  if (r.description) lines.push(`Description: ${r.description}`);
  if (r.nameError) lines.push(`(its published name could not be read: ${r.nameError})`);
  return lines.join("\n");
}

const SELECTION_USAGE = "selection [get] [place] | selection set <path>[,<path>...] [place] [--mode set|add|remove] | selection view [path] [place] [--from <deg>] [--angle <deg>] [--padding <n>]";

function numberOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number`);
  return n;
}

/** Studio's selection: read, set, or the edit camera pointed at it */
async function selectionCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = ["get", "set", "view"].includes(args[0]) ? args[0] : "get";
  const rest = ["get", "set", "view"].includes(args[0]) ? args.slice(1) : args;
  let request: Record<string, unknown> = { action };
  let query: string | undefined;
  if (action === "set") {
    const list = need(rest[0], SELECTION_USAGE);
    request = { action, paths: list === "none" ? [] : list.split(",").map((p) => p.trim()).filter(Boolean), mode: options.mode ?? "set" };
    query = rest[1];
  } else if (action === "view") {
    // A path has dots or names a service; a place is an id or a registered name
    const first = rest[0];
    const isPath = first !== undefined && (first.includes(".") || /^(Workspace|workspace)$/.test(first));
    request = { action, ...(isPath ? { path: first } : {}), from: numberOption(options.from, "from"), angleY: numberOption(options.angle, "angle"), padding: numberOption(options.padding, "padding") };
    query = isPath ? rest[1] : first;
  } else query = rest[0];
  const place = await resolvePlace(ctx, query);
  const result = await studio(ctx, place, "selection", request, 15_000);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  if (result.action === "view") {
    ctx.out(`The edit camera frames ${result.framed} object(s): center ${result.center.join(", ")}, size ${result.size.join(" x ")}, from ${result.distance} studs away. It stays there.`);
  } else {
    const list = (result.selected ?? []).map((s: any) => `  ${s.path} (${s.className})`);
    ctx.out(result.count ? [`${result.count} selected:`, ...list.slice(0, 50), ...(list.length > 50 ? [`  ... and ${list.length - 50} more`] : [])].join("\n") : "Nothing is selected.");
  }
  return EXIT.ok;
}

const GENERATE_USAGE = "generate <prompt> [place] | generate [place] --text=<prompt> [--image <asset id | file.png>] [--size <x>,<y>,<z>] [--at <x>,<y>,<z>] [--parent <path>] [--name <name>] [--triangles <n>] [--no-textures] [--schema Body1|Car5] [--groups <a>,<b>]";

function vectorOption(value: string | undefined, name: string): number[] | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(",").map((v) => Number(v.trim()));
  if (parts.length !== 3 || !parts.every(Number.isFinite)) throw new UsageError(`--${name} must be <x>,<y>,<z>`);
  return parts;
}

/**
 * A model from Roblox's generation, put in the place in edit mode. --image takes an image asset
 * id, or a PNG that is uploaded first as a Decal (the same file is never uploaded twice).
 */
async function generate(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  // --text=<prompt> (or empty --text= for image-only from MCP) leaves args[0] to the place
  let prompt: string | undefined;
  let query: string | undefined;
  if (options.text !== undefined) {
    prompt = options.text.trim() || undefined;
    query = args[0];
  } else if (options.image !== undefined && args.length === 1 && (await resolvePlace(ctx, args[0]).then(() => true, () => false))) {
    prompt = undefined;
    query = args[0];
  } else {
    prompt = args[0];
    query = args[1];
  }
  if (!prompt && !options.image) throw new UsageError(`usage: ${GENERATE_USAGE}`);
  const place = await resolvePlace(ctx, query);
  let imageAssetId: string | undefined;
  if (options.image !== undefined) {
    if (/^\d+$/.test(options.image)) imageAssetId = options.image;
    else {
      const file = path.resolve(ctx.cwd, options.image);
      if (!/\.png$/i.test(file)) throw new UsageError("--image must be an image asset id or a .png file");
      const env = rbx(ctx);
      const uploaded = await cloudCall(ctx, "upload", { file, assetType: "Decal", displayName: path.basename(file, path.extname(file)).slice(0, 50) });
      if (!uploaded.assetId) throw new Error(`the PNG's upload is still processing on Roblox: run the same command again in a minute (it resumes that upload, never a second one)`);
      let imageId = uploaded.imageId;
      if (!imageId) {
        const found = await decalImageId(ctx, env, uploaded.assetId, place.placeId);
        if (!found.imageId) throw new Error(`the PNG was uploaded as Decal ${uploaded.assetId}, but its image id is not known yet (${found.how}): try again in a minute`);
        imageId = found.imageId;
        rememberImageId(env, uploaded.key, imageId);
      }
      imageAssetId = imageId;
      if (!options.json) ctx.out(`Image ${file}: Decal ${uploaded.assetId}, image ${imageAssetId}${uploaded.reused ? " (uploaded before)" : ""}.`);
    }
  }
  const timeoutMs = (options.timeout ?? 300) * 1000;
  const result = await studio(ctx, place, "generate", {
    ...(prompt ? { prompt } : {}),
    ...(imageAssetId ? { imageAssetId: Number(imageAssetId) } : {}),
    size: vectorOption(options.size, "size"),
    position: vectorOption(options.at, "at"),
    parent: options.parent,
    name: options.name,
    maxTriangles: positiveInt(options.triangles, "triangles"),
    ...(options.noTextures ? { textures: false } : {}),
    schema: options.schema,
    groups: options.groups?.split(",").map((g) => g.trim()).filter(Boolean),
    timeoutMs,
  }, timeoutMs);
  return printResult(ctx, options, result, generateText);
}

export function generateText(r: any): string {
  const lines = [`Generated ${r.path} in ${r.seconds} s: ${r.parts?.length ?? 0} mesh part(s), ${r.size?.join(" x ")} studs${r.scaled ? ` (scaled x${r.scaled} to the size asked)` : ""}${r.position ? `, resting at ${r.position.join(", ")}` : ""}; anchored, one undo step, selected.`];
  for (const p of r.parts ?? []) lines.push(`  ${p.name}: ${p.size.join(" x ")}${p.meshId ? `, mesh ${p.meshId}` : p.mesh ? `, ${p.mesh} mesh` : ""}`);
  if (r.opaqueMeshes) lines.push(`Its mesh is generated (Opaque) content with no asset id: an export_rbxm of it comes back with no mesh (measured), so do not copy it between places that way; whether a save of the place keeps it was not measured.`);
  return lines.join("\n");
}

/** The MicroProfiler for a moment, read through LibMP */
async function micro(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  if (options.peer !== undefined && !["edit", "server", "client"].includes(options.peer)) throw new UsageError("--peer must be edit, server or client");
  if (options.out !== undefined && !/\.mpz$/i.test(options.out)) throw new UsageError("--out must be a .mpz file (the capture, LZ4-compressed)");
  if (options.sort !== undefined && options.sort !== "self" && options.sort !== "inclusive") throw new UsageError("--sort must be self or inclusive");
  const place = await resolvePlace(ctx, query);
  const durationMs = positiveInt(options.ms, "ms") ?? 1000;
  const timeoutMs = (options.timeout ?? Math.ceil(durationMs / 1000) + 60) * 1000;
  const result = await studio(ctx, place, "micro", {
    peer: options.peer, durationMs, frames: positiveInt(options.frames, "frames"), maxTimers: positiveInt(options.limit, "limit"),
    focus: options.mode, sort: options.sort, filter: options.filter, includeGpu: options.gpu, includeIdle: options.includeIdle, keep: options.keep,
    ...(options.out ? { out: path.resolve(ctx.cwd, options.out) } : {}), timeoutMs,
  }, timeoutMs);
  return printResult(ctx, options, result, microText);
}

export function microText(r: any): string {
  const f = r.frames ?? {};
  const lines = [
    `MicroProfiler in ${PEER_NAME[r.peer] ?? r.peer} for ${r.durationMs} ms: ${f.count} frames (ids ${f.firstId} to ${f.lastId}), frame ms avg ${f.msAvg}, p50 ${f.msP50}, p90 ${f.msP90}, p99 ${f.msP99}, max ${f.msMax}; ${f.over50ms} over 50 ms`,
  ];
  if (f.slowest?.length) lines.push(`Slowest frames: ${f.slowest.map((s: any) => `${s.ms} ms (id ${s.id}, absolute ${s.absoluteId})`).join(", ")}`);
  lines.push(`Scopes by ${r.sort === "inclusive" ? "inclusive" : "self"} time, ms a frame (self / inclusive / worst frame / calls):`);
  for (const t of r.timers ?? []) lines.push(`${String(t.rank).padStart(3)}. ${String(t.selfMsPerFrame).padStart(8)} / ${String(t.inclusiveMsPerFrame).padStart(8)} / ${String(t.maxFrameMs).padStart(7)} / ${String(t.calls).padStart(6)}  ${t.name} [${t.group}]`);
  if (!r.timers?.length) lines.push("  (no scope matched)");
  if (r.groups?.length) lines.push(`Groups, self ms a frame: ${r.groups.slice(0, 10).map((g: any) => `${g.name} ${g.selfMsPerFrame} (${g.pct}%)`).join(", ")}`);
  if (r.threads?.length) lines.push(`Threads, busy ms a frame: ${r.threads.slice(0, 8).map((t: any) => `${t.name} ${t.busyMsPerFrame}`).join(", ")}`);
  if (r.earlierCaptureLeftOut) lines.push("(frames of an earlier capture still in the profiler's buffer were left out)");
  if (r.idleLeftOut) lines.push(`(${r.idleLeftOut} idle scope(s) left out: a thread waiting for work; --include-idle keeps them)`);
  if (r.truncated) lines.push(`(stopped after ${r.steps} log entries: fewer --frames reads all of them)`);
  if (r.note) lines.push(`(${r.note})`);
  if (r.profilerLeftOn) lines.push("(the MicroProfiler was left on)");
  if (r.file) lines.push(`Capture: ${r.file}`);
  return lines.join("\n");
}

/**
 * The experience (universe) a cloud command works on: --universe, else the place's (a registered
 * place or a place id) through Roblox's public places API, which needs no key.
 */
async function universeOf(ctx: ControlContext, options: Options, query: string | undefined): Promise<number> {
  return (await universeTarget(ctx, options, query)).universeId;
}

/**
 * The universe a live-game read asks, and where it came from: --universe, or the experience of the
 * place named (the folder's place when none is): a production answer says which, in its first line.
 * `stamp`: a folder this hub does not register counts by its sourcemap.json's place; only the
 * production reads (errors, play-sessions, session-logs) take it, never a command that can write
 */
async function universeTarget(ctx: ControlContext, options: Options, query: string | undefined, stamp = false): Promise<{ universeId: number; fromPlace?: string; via: string }> {
  if (options.universe !== undefined) {
    const n = Number(options.universe);
    if (!Number.isSafeInteger(n) || n <= 0) throw new UsageError("--universe must be an experience (universe) id");
    return { universeId: n, via: "given with --universe" };
  }
  const { placeId, how } = await targetPlace(ctx, query, stamp);
  const from = {
    named: "",
    folder: ", this folder's place",
    worktree: ", the place this git worktree's repository syncs",
    stamp: `, this folder's place (from its sourcemap.json: not registered with ${ctx.info.appName})`,
    only: `, the only place registered with ${ctx.info.appName}`,
  }[how];
  return { universeId: await universeOfPlace(ctx, placeId), fromPlace: placeId, via: `the experience of place ${placeId}${from}` };
}

async function universeOfPlace(ctx: ControlContext, placeId: string): Promise<number> {
  const env = rbx(ctx);
  let response: Response;
  try {
    response = await env.fetch(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(`could not ask Roblox which experience place ${placeId} is in (${(error as Error).message}): give --universe`);
  }
  const json: any = await response.json().catch(() => undefined);
  const id = Number(json?.universeId);
  if (!response.ok || !Number.isSafeInteger(id) || id <= 0) throw new Error(`Roblox did not say which experience place ${placeId} is in (HTTP ${response.status}): give --universe`);
  return id;
}

/** A JSON value from --value=<json> or --file <path> (a string that is not JSON stays a string) */
function valueOption(ctx: ControlContext, options: Options): unknown {
  if (options.value !== undefined && options.file !== undefined) throw new UsageError("give --value or --file, not both");
  const text = options.file !== undefined ? fs.readFileSync(path.resolve(ctx.cwd, options.file), "utf8") : options.value;
  if (text === undefined) throw new UsageError("give the value as --value=<json> or --file <path>");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const DATASTORE_USAGE = "datastore stores|keys <store>|get <store> <key>|versions <store> <key>|set <store> <key>|increment <store> <key>|delete <store> <key> [place] [--universe <id>] (see --help)";

/** A live game's DataStores (Open Cloud, through the hub): reads free, writes after the user's yes */
async function datastoreCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], DATASTORE_USAGE);
  const needsStore = action !== "stores";
  const needsKey = !["stores", "keys"].includes(action);
  const store = needsStore ? need(args[1], DATASTORE_USAGE) : undefined;
  const key = needsKey ? need(args[2], DATASTORE_USAGE) : undefined;
  const query = args[needsKey ? 3 : needsStore ? 2 : 1];
  const universeId = await universeOf(ctx, options, query);
  const common = { universeId, ...(store ? { store } : {}), ...(key ? { key } : {}), ...(options.scope ? { scope: options.scope } : {}) };
  const ops: Record<string, [string, Record<string, unknown>]> = {
    stores: ["dsStores", { universeId, prefix: options.prefix, limit: positiveInt(options.limit, "limit"), cursor: options.cursor }],
    keys: ["dsKeys", { ...common, prefix: options.prefix, allScopes: options.allScopes, limit: positiveInt(options.limit, "limit"), cursor: options.cursor }],
    get: ["dsGet", { ...common, fields: options.fields, version: options.version, ...(options.out ? { out: path.resolve(ctx.cwd, options.out) } : {}) }],
    versions: ["dsVersions", { ...common, start: options.start, end: options.end, limit: positiveInt(options.limit, "limit"), oldestFirst: options.oldestFirst, cursor: options.cursor }],
    set: ["dsSet", { ...common, value: action === "set" ? valueOption(ctx, options) : undefined, parsed: true }],
    increment: ["dsIncrement", { ...common, by: options.by === undefined ? undefined : Number(options.by) }],
    delete: ["dsDelete", common],
  };
  const chosen = ops[action];
  if (!chosen) throw new UsageError(`usage: ${DATASTORE_USAGE}`);
  if (action === "increment" && options.by === undefined) throw new UsageError("--by <n> is required");
  const result = await cloudCall(ctx, chosen[0], chosen[1]);
  ctx.out(options.json ? JSON.stringify(result, null, 2) : datastoreText(action, result));
  return EXIT.ok;
}

export function datastoreText(action: string, r: any): string {
  const where = r.store ? `${r.store}${r.key ? `/${r.key}` : ""}${r.scope && r.scope !== "global" ? ` (scope ${r.scope})` : ""}` : `experience ${r.universeId}`;
  const more = r.cursor ? `\nMore: --cursor ${r.cursor}` : "";
  switch (action) {
    case "stores":
      return `${r.stores.length} DataStore(s) in experience ${r.universeId}:\n${r.stores.map((s: any) => `  ${s.name}`).join("\n")}${more}`;
    case "keys":
      return `${r.keys.length} key(s) in ${where}:\n${r.keys.map((k: string) => `  ${k}`).join("\n")}${more}`;
    case "get": {
      if (!r.exists) return `${where}: no such entry.`;
      const head = `${where}: version ${r.version}, ${r.bytes} bytes, saved ${r.versionCreatedTime ?? "?"}${r.userIds?.length ? `, users ${r.userIds.join(", ")}` : ""}`;
      if (r.fields) return `${head}\n${Object.entries(r.fields).map(([k, v]) => `  ${k} = ${JSON.stringify(v)}`).join("\n")}`;
      if (r.file) return `${head}\nThe value is in ${r.file}${r.note ? ` (${r.note})` : ""}${r.topLevelKeys ? `\nTop-level keys: ${r.topLevelKeys.join(", ")}` : ""}`;
      return `${head}\n${JSON.stringify(r.value, null, 2)}`;
    }
    case "versions":
      return `${r.versions.length} version(s) of ${where}:\n${r.versions.map((v: any) => `  ${v.createdTime}  ${v.version}  ${v.contentLength} bytes${v.deleted ? "  (deleted)" : ""}`).join("\n")}${more}`;
    case "set":
      return `Saved ${where} (version ${r.version}, ${r.bytes} bytes).`;
    case "increment":
      return `${where} is now ${JSON.stringify(r.value)}.`;
    case "delete":
      return `Deleted ${where} (its versions stay readable for 30 days).`;
  }
  return JSON.stringify(r, null, 2);
}

/** Luau run by Roblox in a cloud server against a saved version of a place (a write: the dialog shows it) */
async function luauCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const script = luauCode(ctx, options);
  const placeId = Number(await placeIdArg(ctx, args[0]));
  const universeId = await universeOf(ctx, options, String(placeId));
  const result = await cloudCall(ctx, "luauRun", {
    universeId, placeId, script, ...(options.version ? { version: positiveInt(options.version, "version") } : {}), ...(options.timeout ? { timeoutSeconds: options.timeout } : {}),
  });
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return result.state === "COMPLETE" ? EXIT.ok : EXIT.error;
  }
  for (const line of result.output ?? []) ctx.out(line);
  if (result.state === "COMPLETE") ctx.out(`=> ${(result.results ?? []).map((v: unknown) => JSON.stringify(v)).join(", ") || "(nothing returned)"}`);
  else ctx.err(`The cloud run ${result.state.toLowerCase()}${result.error ? `: ${result.error}` : ""}`);
  ctx.out(`(${result.ms} ms on place ${result.placeId}${result.version ? ` version ${result.version}` : ""})`);
  return result.state === "COMPLETE" ? EXIT.ok : EXIT.error;
}

const GAME_SERVER_USAGE = "game-server list [place] | start [place] [--type team-test|team-create] [--version <n>] | run <jobId> [place] --code=<luau> | --file <path> [--timeout <s>] | tasks <jobId> [place] | task <jobId> <taskId> [place] | stop <jobId> [place]";

/** A place's game servers through the Game Server API: started, scripts run on them in turn, stopped */
async function gameServerCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], GAME_SERVER_USAGE);
  const ids = action === "task" ? 2 : ["run", "tasks", "stop"].includes(action) ? 1 : 0;
  const [jobId, taskId] = [args[1], args[2]].slice(0, ids);
  if (ids >= 1 && !jobId) throw new UsageError(`usage: ${GAME_SERVER_USAGE}`);
  if (ids === 2 && !taskId) throw new UsageError(`usage: ${GAME_SERVER_USAGE}`);
  const placeId = Number(await placeIdArg(ctx, args[1 + ids]));
  const universeId = await universeOf(ctx, options, String(placeId));
  const base = { universeId, placeId };
  const teamCreate = (options.type ?? "").toLowerCase().replace(/[_ ]/g, "-") === "team-create";
  if (options.type !== undefined && !teamCreate && (options.type ?? "").toLowerCase().replace(/[_ ]/g, "-") !== "team-test") throw new UsageError("--type is team-test or team-create");
  let result: any;
  if (action === "list") result = await cloudCall(ctx, "gameServerList", base);
  else if (action === "start") {
    const version = options.version ? { version: positiveInt(options.version, "version") } : {};
    result = await cloudCall(ctx, teamCreate ? "gameServerJoinTeamCreate" : "gameServerStart", { ...base, ...version });
  } else if (action === "run") {
    result = await cloudCall(ctx, "gameServerRun", { ...base, jobId, script: luauCode(ctx, options), ...(options.timeout ? { timeoutSeconds: options.timeout } : {}) });
  } else if (action === "tasks") result = await cloudCall(ctx, "gameServerTasks", { ...base, jobId });
  else if (action === "task") result = await cloudCall(ctx, "gameServerTask", { ...base, jobId, taskId });
  else if (action === "stop") result = await cloudCall(ctx, teamCreate ? "gameServerStopTeamCreate" : "gameServerStop", { ...base, jobId });
  else throw new UsageError(`usage: ${GAME_SERVER_USAGE}`);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return result?.error || (result?.state && result.state !== "COMPLETE" && action === "run") ? EXIT.error : EXIT.ok;
  }
  const serverLine = (s: any) => `${s.jobId}  ${s.type ?? "?"}  ${s.status ?? "?"}  version ${s.version ?? "?"}  since ${s.created ?? "?"}`;
  if (action === "list") ctx.out(result.servers.length ? result.servers.map(serverLine).join("\n") : `No game server running on place ${placeId}.`);
  else if (action === "start") ctx.out(`${serverLine(result)}\n(${result.ms} ms) Run scripts with: ${ctx.info.command} game-server run ${result.jobId} ${placeId} --code=...; stop it with: ${ctx.info.command} game-server stop ${result.jobId} ${placeId}${teamCreate ? " --type team-create" : ""}`);
  else if (action === "tasks") ctx.out(result.tasks.length ? result.tasks.map((t: any) => `${t.taskId}  ${t.state}  ${t.created ?? ""}`).join("\n") : "No task on that server.");
  else if (action === "stop") ctx.out(result.stopped ? `Stopped game server ${result.jobId}.` : `Game server ${result.jobId}: ${result.note}`);
  if (result?.more && (action === "list" || action === "tasks")) ctx.out(`(${result.more})`);
  if (action === "run" || action === "task") {
    for (const l of result.lines ?? []) (l.level === "error" || l.level === "warning" ? ctx.err : ctx.out)(`${l.level === "output" ? "" : `[${l.level}] `}${l.message}`);
    if (result.more) ctx.out(`(${result.more})`);
    if (result.state === "COMPLETE") ctx.out(`=> ${(result.results ?? []).map((v: unknown) => JSON.stringify(v)).join(", ") || "(nothing returned)"}`);
    else ctx.err(`The script ${String(result.state ?? "?").toLowerCase()}${result.error ? `: ${result.error}` : ""}`);
    ctx.out(`(task ${result.taskId} on server ${result.jobId}${result.ms !== undefined ? `, ${result.ms} ms` : ""})`);
    return result.state === "COMPLETE" ? EXIT.ok : EXIT.error;
  }
  return EXIT.ok;
}

const CONFIG_USAGE ="config get|draft|set|publish [place] [--universe <id>] [--keys a,b] [--value=<json object> | --file <json>] [--message <text>] [--repository <name>]";

/** An experience's configs: read, the draft read and merged (free), the publish after the user's yes */
async function configCommand(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const action = need(args[0], CONFIG_USAGE);
  const universeId = await universeOf(ctx, options, args[1]);
  const base = { universeId, ...(options.repository ? { repository: options.repository } : {}) };
  let result: any;
  if (action === "get") result = await cloudCall(ctx, "configGet", { ...base, ...(options.keys ? { keys: options.keys } : {}) });
  else if (action === "draft") result = await cloudCall(ctx, "configDraft", base);
  else if (action === "set") {
    const entries = valueOption(ctx, options);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new UsageError("config set takes an object of key: value (--value='{\"Key\": 1}')");
    result = await cloudCall(ctx, "configSet", { ...base, entries });
  } else if (action === "publish") result = await cloudCall(ctx, "configPublish", { ...base, message: options.message });
  else throw new UsageError(`usage: ${CONFIG_USAGE}`);
  if (options.json) {
    ctx.out(JSON.stringify(result, null, 2));
    return EXIT.ok;
  }
  if (action === "get") ctx.out(`Configs of experience ${result.universeId} (${result.repository}), version ${result.version ?? "?"}, ${result.count} keys:\n${Object.entries(result.entries).map(([k, v]) => `  ${k} = ${JSON.stringify(v)}`).join("\n")}`);
  else if (action === "draft") ctx.out(result.draft ? `A draft is pending (${result.changes.length} change(s) from what is published):\n${result.changes.map((c: string) => `  ${c}`).join("\n")}` : `No draft is pending in experience ${result.universeId}.`);
  else if (action === "set") ctx.out(`Merged ${result.merged.join(", ")} into the draft (not live: config publish ships it, after the user's yes).`);
  else ctx.out(`Published the configs of experience ${result.universeId}${result.version ? ` (version ${result.version})` : ""}.`);
  return EXIT.ok;
}

// ---------------------------------------------------------------------------------------
// The Studio queue

const minutes = (ms: number | null | undefined) => (ms == null ? "-" : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 6000) / 10} min`);
const clientLabel = (c: any) => (c?.name ? `${c.name} (${c.id})` : (c?.id ?? "?"));

export function queueText(q: any): string {
  const lines: string[] = [`${q.name ?? q.placeId}: ${q.phase}`];
  if (q.holder) {
    const asked = q.holder.requestedMin ? `, asked ${q.holder.requestedMin} min` : "";
    lines.push(`  Studio: held by ${q.holder.runner ? "the queue" : clientLabel(q.holder.client)} for ${minutes(q.holder.heldMs)}${asked}, last call ${minutes(q.holder.idleMs)} ago (${q.holder.tool})`);
  } else lines.push("  Studio: free");
  if (q.cap?.active) lines.push(`  capped: ${q.cap.clientId} gets Studio again after the queue's next batch`);
  if (q.waiters?.length) {
    lines.push(`  waiting for Studio (${q.waiters.length}), next first:`);
    q.waiters.forEach((w: any, i: number) =>
      lines.push(
        `    ${i + 1}. ${w.rush ? "RUSH " : ""}${w.effectiveLevel}${w.effectiveLevel !== w.level ? ` (was ${w.level})` : ""}, ~${w.holdMin} min, waiting ${minutes(w.waitedMs)}${w.publish ? `, publish${w.publish.commit ? ` ${w.publish.commit.slice(0, 8)}` : ""}` : w.exclusive ? ", live" : ""}: ${clientLabel(w.client)}${w.task ? `: ${w.task}` : ""}`,
      ),
    );
  }
  const pub = q.publish;
  if (pub?.current) {
    const riders = pub.current.riders?.length ?? 0;
    lines.push(`  publishing: ${clientLabel(pub.current.client)} for ${minutes(pub.current.ms)}${pub.current.head ? `, synced checkout at ${pub.current.head.slice(0, 8)}` : ""}${riders ? `, ${riders} more ride on it` : ""}`);
  }
  if (pub?.last) {
    const covered = pub.last.covered?.length ?? 0;
    lines.push(`  last publish: ${pub.last.version !== undefined ? `version ${pub.last.version}` : "a new version"} by ${clientLabel(pub.last.client)}, ${minutes(Date.now() - pub.last.at)} ago${pub.last.head ? ` (${pub.last.head.slice(0, 8)})` : ""}${covered ? `, answered ${covered} more` : ""}`);
  }
  if (q.stuck?.kind === "foreign-play") lines.push(`  STUCK: ${q.stuck.error} (for ${minutes(Date.now() - q.stuck.since)}); no job is answered for it. \`queue unstick\` ends it`);
  else if (q.stuck) lines.push(`  STUCK: Studio refused ${q.stuck.tries} play start(s) in the last ${minutes(Date.now() - q.stuck.since)} (${q.stuck.error}); no try spent. \`queue unstick\` ends the test Studio thinks is running`);
  if (q.running) lines.push(`  running: ${q.running.name} (${clientLabel(q.running.client)}), ${minutes(q.running.ms)}`);
  const queued = (q.jobs ?? []).filter((j: any) => j.state === "pending");
  if (queued.length) {
    lines.push(`  jobs queued (${queued.length}):`);
    for (const j of queued) lines.push(`    ${j.name} (${clientLabel(j.client)}), ${minutes(j.waitedMs)}${j.stuck ? `, waiting: Studio refuses plays (${minutes(Date.now() - j.stuck.since)})` : j.infra ? `, infra try ${j.infra.tries}, again in ${minutes(j.infra.retryInMs)}` : ""}${j.alone ? ", again alone" : ""}`);
  }
  if (q.play) lines.push(`  play: ${q.play.roots.join(", ")}, ${q.play.jobs} job(s), up ${minutes(Date.now() - q.play.since)}${q.play.held ? `, held for ${q.play.held.client} (${minutes(q.play.held.leftMs)} left)` : ""}`);
  const t = q.today;
  if (t) {
    const fails = Object.entries(t.failures ?? {})
      .map(([k, n]) => `${k} ${n}`)
      .join(", ");
    lines.push(
      `  today: ${t.jobs} job(s), ${t.passed} passed${t.notRun ? `, ${t.notRun} did not run (infra)` : ""}, ${t.plays} play(s) (${t.sharedPlays} shared), ${t.jobsPerPlay ?? "-"} jobs per play, queue p50 ${minutes(t.queueP50Ms)} p90 ${minutes(t.queueP90Ms)}${fails ? `, failed: ${fails}` : ""}, ${t.grants} hold(s) by clients${t.grantsCapped ? ` (${t.grantsCapped} capped)` : ""}`,
    );
  }
  return lines.join("\n");
}

/** A verdict as the CLI prints it */
export function verdictText(r: any): string {
  const checked = Object.values<any>(r.phases ?? {}).some(p => p.checks?.length);
  const status = r.pass ? (checked ? "PASS" : "NO CHECKS") : r.infra ? "INFRA" : r.dropped ? "DROPPED" : "FAIL";
  const lines = [`${status}  ${r.name}${r.play ? `  (${r.play})` : ""}`];
  if (r.dropped) lines.push(`  ${r.dropped}`);
  if (r.reason) lines.push(`  reason: ${r.reason}`);
  if (r.infra) lines.push("  not a verdict on the job: Studio, the daemon or the play failed (retried first). Submit again once the reason is gone.");
  if (r.infraRetried) lines.push(`  ran after infra failures: ${r.infraRetried}`);
  if (r.held) lines.push(`  the play is held ${r.held} s for this client: fix the job and submit it again now to run in the same play`);
  if (r.sharedWith) lines.push(`  ran in a play shared with ${r.sharedWith.join(", ")} and was not run again alone (no error outside this job's files; sharedRetry: foreign)`);
  if (r.firstRun) {
    lines.push(`  first run FAILED in a play shared with ${r.firstRun.with.join(", ")}: ${r.firstRun.reason || "see the phases"}`);
    lines.push(`  this verdict is the run in a play of this branch alone${r.pass ? ": the shared failure came from the other branch(es)" : ""}`);
  }
  if (r.notYours) lines.push(`  NOT YOURS: ${r.notYours}`);
  for (const [phase, p] of Object.entries<any>(r.phases ?? {})) {
    const checks = p.checks ?? [];
    const bad = checks.filter((c: any) => !c.ok);
    lines.push(`  ${phase}: ${p.ok === false ? "ERROR" : "ok"}${checks.length ? `, ${checks.length - bad.length}/${checks.length} checks` : ""}${p.value != null ? `, returned ${p.value}` : ""}`);
    if (p.error) lines.push(`    ${String(p.error).split("\n").slice(0, 6).join("\n    ")}`);
    for (const c of bad) lines.push(`    FAILED ${c.label}${c.expected !== undefined ? `: expected ${c.expected}, got ${c.actual}` : c.detail ? `: ${c.detail}` : ""}`);
  }
  for (const q of r.quackPlay ?? []) lines.push(`  quack play: ${q}`);
  for (const w of r.syncWarnings ?? []) lines.push(`  warning: ${w}`);
  if (r.console?.length) {
    lines.push(`  console (${r.console.length} lines during this job):`);
    for (const l of r.console.slice(0, 40)) lines.push(`    ${l}`);
    if (r.console.length > 40) lines.push(`    ... ${r.console.length - 40} more in the result file`);
  }
  lines.push(`  ${r.ms ?? 0} ms running, ${Math.round((r.queuedMs ?? 0) / 1000)} s in the queue`);
  return lines.join("\n");
}

async function queue(ctx: ControlContext, options: Options, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const showStatus = async (query: string | undefined) => {
    const place = await resolvePlace(ctx, query);
    const status = await ctx.client.get("/api/queue", { placeId: place.placeId });
    ctx.out(options.json ? JSON.stringify(status, null, 2) : queueText(status));
    return EXIT.ok;
  };
  if (sub === "status") return showStatus(rest[0]);
  if (sub === "settings") {
    const answer = await ctx.client.get("/api/queue/settings");
    ctx.out(
      options.json
        ? JSON.stringify(answer, null, 2)
        : `${Object.entries(answer.settings)
            .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
            .join("\n")}\n(${answer.file})`,
    );
    return EXIT.ok;
  }
  if (sub === "release") {
    const place = await resolvePlace(ctx, rest[0]);
    if (ctx.info.flavor === "official") await confirmOfficial(ctx, options, `queue release ${placeLabel(place)}`);
    const answer = await ctx.client.post("/api/queue/force-release", { placeId: place.placeId });
    ctx.out(
      options.json
        ? JSON.stringify(answer, null, 2)
        : answer.released
          ? `Studio lock of ${placeLabel(place)} freed (was ${clientLabel(answer.was.client)}).`
          : `Studio lock of ${placeLabel(place)} was already free.`,
    );
    return EXIT.ok;
  }
  if (sub === "unstick") {
    const place = await resolvePlace(ctx, rest[0]);
    if (ctx.info.flavor === "official") await confirmOfficial(ctx, options, `queue unstick ${placeLabel(place)}`);
    const answer = await ctx.client.post("/api/queue/unstick", { placeId: place.placeId }, UNSTICK_TIMEOUT_MS);
    ctx.out(options.json ? JSON.stringify(answer, null, 2) : `${placeLabel(place)}: ${answer.message}`);
    return answer.ok ? EXIT.ok : EXIT.error;
  }
  if (sub === "publish") return queuePublish(ctx, options, rest);
  if (sub !== "submit") return showStatus(sub);
  const file = need(rest[0], "queue submit <job.luau> [place] [-w <folder>]");
  let source: string;
  try {
    source = fs.readFileSync(path.resolve(ctx.cwd, file), "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${file}: ${(error as Error).message}`);
  }
  const root = path.resolve(ctx.cwd, options.worktrees[0] ?? ".");
  const place = await placeOfFolder(ctx, rest[1], root);
  // A job runs the folder it names: the place's own, or a worktree's top folder (its branch)
  const folder = sameOrInside(place.folder, root) ? place.folder : worktreeTop(root);
  // No pid: the job is not this process's, so it stays queued when the command gives up waiting
  const client = { id: `cli-${process.pid}`, name: "quack queue submit" };
  const job = { root: folder, source, ...(options.fresh ? { fresh: true } : {}), ...(options.name ? { name: options.name } : {}) };
  const { id } = await ctx.client.post("/api/queue/submit", { placeId: place.placeId, client, job });
  if (!options.json) ctx.out(`Submitted to ${placeLabel(place)}${folder !== place.folder ? ` (the branch of ${folder})` : ""}. Waiting for the verdict...`);
  const deadline = Date.now() + (options.timeout ?? 20) * 60_000;
  for (;;) {
    const answer = await ctx.client.get("/api/queue/job", { placeId: place.placeId, id });
    if (answer.state === "done") {
      const verdict = answer.verdict;
      ctx.out(options.json ? JSON.stringify(verdict, null, 2) : verdictText(verdict));
      return verdict.pass ? EXIT.ok : verdict.infra ? EXIT.timeout : EXIT.error;
    }
    if (Date.now() > deadline) {
      ctx.err(`No verdict yet; the job stays queued (${id}).`);
      return EXIT.timeout;
    }
    await new Promise((r) => setTimeout(r, ctx.pollMs ?? 500));
  }
}

/** The place named, or the one whose folder (or a worktree of it) holds `root` */
async function placeOfFolder(ctx: ControlContext, query: string | undefined, root: string): Promise<Place> {
  if (query) return resolvePlace(ctx, query);
  const state = await ctx.client.get("/api/state");
  const inside = (state.places as Place[]).find((p) => sameOrInside(p.folder, root));
  return inside ?? (await placeOfWorktree(ctx, root));
}

/** One argument of a cmd.exe line: quoted when it holds a space or a character cmd reads as its own */
const cmdQuoted = (arg: string) => (arg !== "" && !/[\s"&|<>^()%!,;=]/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`);

/**
 * The publish command, as a child with the terminal: a .cmd or .bat needs cmd.exe on Windows. The
 * whole line goes in one more pair of quotes: cmd /s strips that pair, where without it the first
 * and the last quote of the line went, and a path with a space broke at the space
 */
export function spawnCommand(argv: string[], env: Record<string, string>): { exit: Promise<number>; kill: () => void } {
  const viaCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(argv[0]);
  const child = spawn(viaCmd ? "cmd.exe" : argv[0], viaCmd ? ["/d", "/s", "/c", `"${argv.map(cmdQuoted).join(" ")}"`] : argv.slice(1), { stdio: "inherit", windowsVerbatimArguments: viaCmd, env: { ...process.env, ...env } });
  const exit = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`could not start ${argv[0]}: ${error.message}\n`);
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  return { exit, kill: () => void child.kill() };
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 8) : "?");

function publishedText(p: any, mine: boolean): string {
  if (!p) return "Published.";
  const what = `${p.version !== undefined ? `version ${p.version}` : "a new version"}${p.head ? ` (synced checkout at ${short(p.head)})` : ""}`;
  return mine ? `Published ${what}.` : `Published by ${clientLabel(p.client)}: ${what}, ${minutes(Date.now() - p.at)} ago. Nothing to run.`;
}

/**
 * queue publish: a ticket in the place's Studio line. When Studio is its turn, the command runs and
 * its exit code says whether it published; when another client's publish covers it first, it ends
 * with that one's answer and runs nothing.
 */
async function queuePublish(ctx: ControlContext, options: Options, rest: string[]): Promise<number> {
  const usage = "queue publish [place] [--commit <sha>] [--level <l>] [--task <text>] [--rush] [--client <id>] [--timeout <min>] -- <command...>";
  if (!options.command.length) throw new UsageError(`${usage}\n(the command that publishes goes after --)`);
  if (options.level !== undefined && !["critical", "blocking", "update", "normal", "low"].includes(options.level)) throw new UsageError("--level must be critical, blocking, update, normal or low");
  const place = await placeOfFolder(ctx, rest[0], ctx.cwd);
  // This process is the client's life: it ending frees its place in line and its hold
  const client = { id: options.client ?? `publish-${process.pid}`, name: options.name ?? "quack queue publish", pid: process.pid };
  const call = (op: string, body: Record<string, unknown> = {}) => ctx.client.post("/api/queue/publish", { placeId: place.placeId, op, ...body });
  const joined = await call("join", {
    client,
    ...(options.commit ? { commit: options.commit } : {}),
    ...(options.task ? { task: options.task } : {}),
    ...(options.level ? { level: options.level } : {}),
    ...(options.rush ? { rush: true } : {}),
  });
  if (joined.state === "published") {
    ctx.out(options.json ? JSON.stringify(joined, null, 2) : `Already live: ${short(options.commit)} went out in an earlier publish. ${publishedText(joined.publish, false)}`);
    return EXIT.ok;
  }
  const ticket: string = joined.ticket;
  const deadline = Date.now() + (options.timeout ?? 30) * 60_000;
  let said = "";
  const say = (line: string) => {
    if (line === said || options.json) return;
    said = line;
    ctx.out(line);
  };
  let child: { exit: Promise<number>; kill: () => void } | null = null;
  let finished = false;
  const giveUp = () => {
    if (finished) return;
    finished = true;
    child?.kill();
    // Best effort: the hub also frees the place once this process is gone
    void call("leave", { ticket }).catch(() => {});
  };
  process.once("SIGINT", giveUp);
  process.once("SIGTERM", giveUp);
  try {
    for (;;) {
      let answer: any;
      try {
        answer = await call("claim", { ticket });
      } catch (error) {
        // A hub restarting: the ticket is saved with the queue, so it is asked again
        if (!(error instanceof HubOffline) || Date.now() > deadline) throw error;
        say("The hub does not answer (restarting?): asking again.");
        await new Promise((r) => setTimeout(r, ctx.pollMs ?? 1000));
        continue;
      }
      if (answer.state === "covered" || answer.state === "published") {
        finished = true;
        ctx.out(options.json ? JSON.stringify(answer, null, 2) : publishedText(answer.publish, answer.state === "published"));
        return EXIT.ok;
      }
      if (answer.state === "failed" || answer.state === "dropped" || answer.state === "left") {
        finished = true;
        ctx.err(`Not published: ${answer.reason ?? answer.state}`);
        return EXIT.error;
      }
      if (answer.state === "yours") {
        const riders = answer.riders?.length ? `; ${answer.riders.length} more client(s) waiting to publish ride on it` : "";
        if (!options.json) ctx.out(`Studio is this ticket's: publishing${answer.head ? ` the synced checkout at ${short(answer.head)}` : ""}${riders}.`);
        const resultFile = path.join(os.tmpdir(), `quack-publish-${ticket}.json`);
        fs.rmSync(resultFile, { force: true });
        child = (ctx.runCommand ?? spawnCommand)(options.command, {
          QUACK_PUBLISH_TICKET: ticket,
          QUACK_PUBLISH_HEAD: answer.head ?? "",
          QUACK_PUBLISH_RESULT: resultFile,
          QUACK_PUBLISH_RIDERS: String(answer.riders?.length ?? 0),
        });
        // Its Studio hold must not idle out while the command runs
        const keep = setInterval(() => void call("touch", { ticket }).catch(() => {}), 20_000);
        let code: number;
        try {
          code = await child.exit;
        } finally {
          clearInterval(keep);
        }
        let result: any = {};
        try {
          result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
        } catch {
          // the command wrote nothing: its exit code says it all
        }
        fs.rmSync(resultFile, { force: true });
        const done = await call("done", {
          ticket,
          ok: code === 0,
          ...(result && (typeof result.version === "number" || typeof result.version === "string") ? { version: result.version } : {}),
          ...(result && typeof result.commit === "string" ? { commit: result.commit } : {}),
          ...(code === 0 ? {} : { reason: `the publish command exited ${code}` }),
        });
        finished = true;
        if (options.json) ctx.out(JSON.stringify(done, null, 2));
        else if (done.state === "published") {
          const covered = done.publish?.covered ?? [];
          ctx.out(`${publishedText(done.publish, true)}${covered.length ? ` It answered ${covered.length} more: ${covered.map((c: any) => clientLabel(c.client)).join(", ")}.` : ""}`);
        } else ctx.err(`Not published: ${done.reason ?? done.state}. The next client waiting to publish takes Studio.`);
        return done.state === "published" ? EXIT.ok : code || EXIT.error;
      }
      if (Date.now() > deadline) {
        ctx.err(`Studio did not come to this ticket in ${options.timeout ?? 30} min; it leaves the line.`);
        return EXIT.timeout;
      }
      const pub = answer.publishing;
      if (pub) say(`${clientLabel(pub.client)} is publishing now${pub.rides ? ": what it ships covers this ticket" : ""}. Waiting for its answer.`);
      else if (answer.capped) say("Capped: Studio comes back after the queue's next batch.");
      else if (answer.holder) say(`Waiting for Studio (place ${answer.position || "?"} in line), held by ${answer.holder.runner ? "the queue (its play stops first)" : clientLabel(answer.holder.client)}.`);
      else say(`Waiting for Studio (place ${answer.position || "?"} in line).`);
      await new Promise((r) => setTimeout(r, ctx.pollMs ?? 1000));
    }
  } finally {
    process.removeListener("SIGINT", giveUp);
    process.removeListener("SIGTERM", giveUp);
    if (!finished) giveUp();
  }
}

/** The top folder of the git checkout holding `dir` */
function worktreeTop(dir: string): string {
  let at = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(at, ".git"))) return at;
    const up = path.dirname(at);
    if (up === at) return path.resolve(dir);
    at = up;
  }
}
