import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../merge/cli.js";
import { AI_CLIENTS_FILE, PROFILE_VAR, testProfile, type TestProfile } from "../testProfile.js";
import { GUARD_MATCHER } from "./guard.js";
import { CODEX_REVIEW_MATCHER, REVIEW_MATCHER } from "./review.js";
import { markers, rule } from "./rule.js";
import type { FlavorInfo } from "./hubClient.js";

/**
 * Connects `quack mcp` to the AI clients on this computer: Claude Code and Codex through their
 * own `mcp add`, Cursor through its ~/.cursor/mcp.json. The app's "Connect to AI" button runs
 * this, so a person who installs Quack never writes an MCP config by hand. The same click puts
 * Quack's rule in Claude Code's CLAUDE.md and Codex's AGENTS.md (an older copy is replaced
 * where it is), and Quack's guard in Claude Code's hooks. Cursor keeps its rules in its own
 * settings, not a file: it gets the MCP server's instructions (the rule's short form).
 *
 * Antigravity (agy, T3 Code's "Gemini") keeps everything in a config folder (~/.gemini/config,
 * and one per T3 Code profile): its MCP servers in mcp_config.json, written directly (agy has
 * no `mcp get`, and GEMINI_HOME does not move its `mcp add`, measured 19/12/26), Quack's rule
 * as rules/<server>.md, and the guard and the review under one named key of hooks.json.
 *
 * Claude Code and Codex keep their MCP servers in a config folder, and apps that run them
 * (T3 Code, a proxy like CLIProxyAPI) often give each account its own folder through
 * CLAUDE_CONFIG_DIR or CODEX_HOME. A server added to the default folder never reaches those,
 * so every folder found is its own target: the default, the ones in this environment, the
 * ~/.claude-* and ~/.codex-* folders a client has used, and each T3 Code provider's home.
 */

export type ClientKind = "claude" | "cursor" | "codex" | "antigravity";
export const CLIENTS: readonly ClientKind[] = ["claude", "cursor", "codex", "antigravity"];
const LABELS: Record<ClientKind, string> = { claude: "Claude Code", cursor: "Cursor", codex: "Codex", antigravity: "Antigravity" };

export interface ClientStatus {
  client: ClientKind;
  /** "claude", "codex", "cursor", "antigravity", or "<kind>:<folder>" for another config folder */
  id: string;
  label: string;
  /** The config folder (CLAUDE_CONFIG_DIR / CODEX_HOME / a T3 Code Antigravity profile); absent for the default one */
  dir?: string;
  installed: boolean;
  connected: boolean;
  /** Claude Code and Antigravity: Quack's guard is in this folder's hooks */
  guarded?: boolean;
  /** Quack's review after each edit is in the client's hooks (Claude Code's settings.json, Codex's and Cursor's hooks.json) */
  reviewed?: boolean;
  /** Claude Code, Codex and Antigravity: Quack's rule in the folder's instructions, as this Quack has it or older */
  rule?: "current" | "outdated" | "missing";
  problem?: string;
}

interface Target {
  client: ClientKind;
  id: string;
  label: string;
  dir?: string;
}

export interface ClientsEnv {
  home: string;
  claudeBin: string;
  codexBin: string;
  /** Where CLAUDE_CONFIG_DIR / CODEX_HOME are read from */
  env?: NodeJS.ProcessEnv;
  /** T3 Code's settings, for the config folder of each of its providers */
  t3Settings?: string;
}

/** How a client starts the MCP server: this same command, with `mcp` */
export interface ServerCommand {
  command: string;
  args: string[];
  /** Quack's guard (guard.ts), installed as a PreToolUse hook in each Claude Code and Antigravity folder */
  guard?: { command: string; args: string[] };
  /** Quack's review after each edit (review.ts), a PostToolUse hook in each client; it asks the hub on `port` */
  review?: { command: string; args: string[]; port: number };
}

export const defaultClientsEnv = (): ClientsEnv => ({
  home: os.homedir(),
  claudeBin: "claude",
  codexBin: "codex",
  env: process.env,
  t3Settings: path.join(os.homedir(), ".t3", "userdata", "settings.json"),
});

/** One name per flavor, so Official and Dev sit side by side in a client */
export const serverName = (info: FlavorInfo) => (info.flavor === "official" ? "quack" : "quack-dev");

const TIMEOUT_MS = 30_000;
/** CLIProxyAPI's default port: a Claude folder whose ANTHROPIC_BASE_URL is there runs through it */
const CLIPROXY_PORT = "8317";
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const sameDir = (a: string, b: string) => {
  const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
};

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** T3 Code's providers that run in their own folder: [driver, folder, name] */
function t3Homes(env: ClientsEnv): { driver: string; dir: string; name: string }[] {
  const settings = env.t3Settings ? readJson(env.t3Settings) : undefined;
  const found: { driver: string; dir: string; name: string }[] = [];
  for (const [key, instance] of Object.entries<any>(settings?.providerInstances ?? {})) {
    for (const dir of [instance?.config?.homePath, instance?.config?.shadowHomePath]) {
      if (typeof dir === "string" && dir.trim()) found.push({ driver: String(instance.driver ?? ""), dir: dir.trim(), name: String(instance.displayName ?? key) });
    }
  }
  return found;
}

/**
 * T3 Code's Antigravity profiles: each provider instance runs agy in
 * <T3 userdata>/providers/antigravity/<sha256 of the instance's key>/config (read in T3 Code's
 * server, 19/12/26). Every profile folder found is a target, named by its instance when known.
 */
function t3AntigravityProfiles(env: ClientsEnv): { dir: string; name?: string }[] {
  if (!env.t3Settings) return [];
  const root = path.join(path.dirname(env.t3Settings), "providers", "antigravity");
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const settings = readJson(env.t3Settings);
  const byHash = new Map<string, string>();
  for (const [key, instance] of Object.entries<any>(settings?.providerInstances ?? {})) {
    if (instance?.driver === "antigravity") byHash.set(createHash("sha256").update(key).digest("hex"), String(instance.displayName ?? key));
  }
  return names
    .filter((n) => fs.existsSync(path.join(root, n, "config")))
    .map((n) => ({ dir: path.join(root, n, "config"), name: byHash.get(n.toLowerCase()) }))
    // the profiles of instances T3 Code still has come first, a leftover one after
    .sort((a, b) => Number(!a.name) - Number(!b.name));
}

/** Folders in home whose name starts with `prefix` and that hold one of `marks` */
function homeFolders(env: ClientsEnv, prefix: string, marks: string[]): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(env.home);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix))
    .map((n) => path.join(env.home, n))
    .filter((dir) => marks.some((m) => fs.existsSync(path.join(dir, m))));
}

/** "via CLIProxyAPI" when the folder's Claude Code talks to it */
function claudeVia(dir: string): string | undefined {
  const url = readJson(path.join(dir, "settings.json"))?.env?.ANTHROPIC_BASE_URL;
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    if (/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(parsed.hostname) && parsed.port === CLIPROXY_PORT) return "CLIProxyAPI";
  } catch {
    // not a URL: nothing to say
  }
  return undefined;
}

export function findTargets(env: ClientsEnv): Target[] {
  const t3 = t3Homes(env);
  const targets: Target[] = [];
  const extra = (client: "claude" | "codex", dirs: string[], isDefault: (dir: string) => boolean) => {
    const seen: string[] = [];
    for (const dir of dirs) {
      if (isDefault(dir) || seen.some((d) => sameDir(d, dir)) || !fs.existsSync(dir)) continue;
      seen.push(dir);
      const app = t3.find((h) => sameDir(h.dir, dir));
      const via = client === "claude" ? claudeVia(dir) : undefined;
      const where = [app ? `T3 Code: ${app.name}` : path.basename(dir), via].filter(Boolean).join(", ");
      targets.push({ client, id: `${client}:${dir}`, label: `${LABELS[client]} (${where})`, dir });
    }
  };

  targets.push({ client: "claude", id: "claude", label: LABELS.claude });
  // ~/.claude is the default folder's settings, not a CLAUDE_CONFIG_DIR of its own
  const claudeDefault = path.join(env.home, ".claude");
  extra("claude", [
    ...(env.env?.CLAUDE_CONFIG_DIR ? [env.env.CLAUDE_CONFIG_DIR] : []),
    ...t3.filter((h) => h.driver.startsWith("claude")).map((h) => h.dir),
    ...homeFolders(env, ".claude-", [".claude.json"]),
  ], (dir) => sameDir(dir, claudeDefault) && !env.env?.CLAUDE_CONFIG_DIR && !t3.some((h) => sameDir(h.dir, dir)));

  targets.push({ client: "cursor", id: "cursor", label: LABELS.cursor });

  const codexDefault = path.join(env.home, ".codex");
  targets.push({ client: "codex", id: "codex", label: LABELS.codex });
  extra("codex", [
    ...(env.env?.CODEX_HOME ? [env.env.CODEX_HOME] : []),
    ...t3.filter((h) => h.driver.startsWith("codex")).map((h) => h.dir),
    ...homeFolders(env, ".codex-", ["config.toml", "auth.json"]),
  ], (dir) => sameDir(dir, codexDefault));

  targets.push({ client: "antigravity", id: "antigravity", label: LABELS.antigravity });
  for (const profile of t3AntigravityProfiles(env)) {
    const where = profile.name ? `T3 Code: ${profile.name}` : `T3 Code ${path.basename(path.dirname(profile.dir)).slice(0, 8)}`;
    targets.push({ client: "antigravity", id: `antigravity:${profile.dir}`, label: `${LABELS.antigravity} (${where})`, dir: profile.dir });
  }
  return targets;
}

function cursorFile(env: ClientsEnv): string {
  return path.join(env.home, ".cursor", "mcp.json");
}

/** Cursor's config, or null when there is none; a file that is not JSON is never overwritten */
function readCursor(env: ClientsEnv): { mcpServers?: Record<string, unknown> } | null {
  let text: string;
  try {
    text = fs.readFileSync(cursorFile(env), "utf8");
  } catch (error) {
    // Only a missing file is no config: one that cannot be read must not be written over
    if (missing(error)) return null;
    throw error;
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${cursorFile(env)} is not a JSON object`);
  return parsed;
}

/** The binary and the environment that point a CLI at the target's folder */
function cli(target: Target, env: ClientsEnv): { bin: string; vars?: NodeJS.ProcessEnv } {
  const bin = target.client === "claude" ? env.claudeBin : env.codexBin;
  const variable = target.client === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  // The default target unsets a variable this process may carry, or it would land elsewhere
  return { bin, vars: { [variable]: target.dir } };
}

async function status(target: Target, info: FlavorInfo, env: ClientsEnv): Promise<ClientStatus> {
  const name = serverName(info);
  const base = { client: target.client, id: target.id, label: target.label, ...(target.dir ? { dir: target.dir } : {}) };
  try {
    if (target.client === "cursor") {
      if (!fs.existsSync(path.join(env.home, ".cursor"))) return { ...base, installed: false, connected: false };
      const config = readCursor(env);
      return { ...base, installed: true, connected: !!config?.mcpServers && Object.hasOwn(config.mcpServers, name), reviewed: hasReview(target, env, name) };
    }
    if (target.client === "antigravity") {
      const dir = configDir(target, env);
      // The default folder counts once agy has used ~/.gemini; a T3 Code profile exists already
      if (!fs.existsSync(target.dir ? dir : path.dirname(dir))) return { ...base, installed: false, connected: false };
      const servers = readObject(path.join(dir, MCP_CONFIG)).mcpServers;
      const hooks = agyHooks(dir, name);
      const found = findRule(dir, target.client, info);
      return {
        ...base, installed: true, connected: !!servers && typeof servers === "object" && Object.hasOwn(servers, name),
        guarded: hooks.guarded, reviewed: hooks.reviewed, rule: !found ? "missing" : found.version === rule(info).version ? "current" : "outdated",
      };
    }
    const { bin, vars } = cli(target, env);
    // `mcp get` exits 0 only when the server is there
    const r = await run(bin, ["mcp", "get", name], undefined, TIMEOUT_MS, os.tmpdir(), vars);
    const guarded = target.client === "claude" ? hasGuard(claudeSettings(target, env), name) : undefined;
    const found = findRule(configDir(target, env), target.client, info);
    const ruleState = !found ? "missing" : found.version === rule(info).version ? "current" : "outdated";
    return { ...base, installed: true, connected: r.code === 0, ...(guarded === undefined ? {} : { guarded }), reviewed: hasReview(target, env, name), rule: ruleState };
  } catch (error) {
    if (missing(error)) return { ...base, installed: false, connected: false };
    return { ...base, installed: true, connected: false, problem: (error as Error).message };
  }
}

export async function listClients(info: FlavorInfo, env: ClientsEnv): Promise<ClientStatus[]> {
  const test = testProfile(env.env ?? {});
  if (test) return testProfileClients(test);
  return Promise.all(findTargets(env).map((target) => status(target, info, env)));
}

/** In a test profile, no AI client is installed: the three default targets, each not installed */
export const TEST_PROFILE_CLIENTS: readonly ClientStatus[] = CLIENTS.map((client) => ({ client, id: client, label: LABELS[client], installed: false, connected: false }));

/**
 * What `ai-clients` answers in a test profile (testProfile.ts): the clients in the profile's
 * ai-clients.json (the harness writes one per state of the Connect to AI dialog it captures),
 * read on every call, or TEST_PROFILE_CLIENTS without one. No CLI runs and no real folder is read.
 * A profile that is not usable, or a file that is not a list of clients, is an error.
 */
export function testProfileClients(profile: TestProfile): ClientStatus[] {
  if (!("root" in profile)) throw new Error(profile.problem);
  const file = path.join(profile.root, AI_CLIENTS_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (missing(error)) return TEST_PROFILE_CLIENTS.map((c) => ({ ...c }));
    throw error;
  }
  const list = JSON.parse(text);
  const valid = Array.isArray(list) && list.every((c) => c && typeof c === "object" && CLIENTS.includes(c.client) && typeof c.id === "string" && typeof c.label === "string"
    && typeof c.installed === "boolean" && typeof c.connected === "boolean");
  if (!valid) throw new Error(`${file} is not a list of AI clients`);
  return list;
}

async function connectOne(target: Target, info: FlavorInfo, server: ServerCommand, env: ClientsEnv): Promise<void> {
  const name = serverName(info);
  if (target.client === "cursor") {
    const config = readCursor(env) ?? {};
    const servers = (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}) as Record<string, unknown>;
    // Every other server and key stays as it was
    const next = { ...config, mcpServers: { ...servers, [name]: { command: server.command, args: server.args } } };
    fs.mkdirSync(path.dirname(cursorFile(env)), { recursive: true });
    fs.writeFileSync(cursorFile(env), `${JSON.stringify(next, null, 2)}\n`);
    if (server.review) installReview(target, env, name, server.review);
    return;
  }
  if (target.client === "antigravity") {
    const dir = configDir(target, env);
    const file = path.join(dir, MCP_CONFIG);
    const config = readObject(file);
    const servers = config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers) ? config.mcpServers : {};
    writeJson(file, { ...config, mcpServers: { ...servers, [name]: { command: server.command, args: server.args } } });
    installAgyHooks(dir, name, server);
    installRule(dir, target.client, info);
    return;
  }
  const { bin, vars } = cli(target, env);
  const scope = target.client === "claude" ? ["--scope", "user"] : [];
  // Replaces an older entry (another install's path): add refuses a name already there
  await run(bin, ["mcp", "remove", name, ...scope], undefined, TIMEOUT_MS, os.tmpdir(), vars);
  const r = await run(bin, ["mcp", "add", ...scope, name, "--", server.command, ...server.args], undefined, TIMEOUT_MS, os.tmpdir(), vars);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `${target.label} answered ${r.code}`);
  if (target.client === "claude" && server.guard) installGuard(claudeSettings(target, env), name, server.guard);
  if (server.review) installReview(target, env, name, server.review);
  installRule(configDir(target, env), target.client, info);
}

/** The client's config folder (CLAUDE_CONFIG_DIR / CODEX_HOME, or the default one) */
function configDir(target: Target, env: ClientsEnv): string {
  if (target.dir) return target.dir;
  if (target.client === "antigravity") return path.join(env.home, ".gemini", "config");
  return path.join(env.home, target.client === "claude" ? ".claude" : ".codex");
}

const MCP_CONFIG = "mcp_config.json";

/** A JSON object file, {} when missing or empty (agy leaves 0-byte files); one that is not an object is never written over */
function readObject(file: string): Record<string, any> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if (missing(error)) return {};
    throw error;
  }
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Antigravity's rule file: its own file in rules/, so agy's 24,000-byte cap per file counts Quack's text alone */
const agyRuleFile = (dir: string, info: FlavorInfo) => path.join(dir, "rules", `${serverName(info)}.md`);
/** agy loads a rules/ file in every conversation only with this frontmatter */
export const AGY_RULE_HEAD = "---\ntrigger: always_on\ndescription: How to use Quack, the Roblox Studio and disk sync\n---\n";

/** The instructions file each client loads in every session, in its config folder */
const INSTRUCTIONS: Record<"claude" | "codex", string> = { claude: "CLAUDE.md", codex: "AGENTS.md" };
/** A client's own data, never instructions: not searched for the rule */
const NOT_INSTRUCTIONS = new Set(["projects", "plugins", "todos", "shell-snapshots", "statsig", "ide", "cache", "debug", "file-history", "sessions", "archived_sessions", "node_modules", "logs", "log", "tasks", "attachments", "backups", "downloads", "telemetry", "tmp", "worktrees"]);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface RuleBlock {
  file: string;
  text: string;
  start: number;
  stop: number;
  version: string;
}

/** This flavor's rule block in one file, or undefined */
function blockIn(file: string, info: FlavorInfo): RuleBlock | undefined {
  let text: string;
  try {
    if (fs.statSync(file).size > 2_000_000) return undefined;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const { begin, end } = markers(info);
  const open = new RegExp(`${escapeRegExp(begin)} ([0-9a-f]{8}) -->`).exec(text);
  if (!open) return undefined;
  const close = text.indexOf(end, open.index);
  if (close < 0) return undefined;
  return { file, text, start: open.index, stop: close + end.length, version: open[1] };
}

/**
 * Where this flavor's rule is: the instructions file first, then any .md the user keeps rules in
 * (rules/, a folder of their own), three levels down at most. A user who moved the block keeps
 * it where they put it.
 */
function findRule(dir: string, client: ClientKind, info: FlavorInfo): RuleBlock | undefined {
  if (client === "cursor") return undefined;
  if (client === "antigravity") {
    const own = blockIn(agyRuleFile(dir, info), info);
    if (own) return own;
    // A user who moved the block to another rules file keeps it there
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, "rules"));
    } catch {
      // no rules folder yet
    }
    for (const n of names) {
      const found = n.toLowerCase().endsWith(".md") ? blockIn(path.join(dir, "rules", n), info) : undefined;
      if (found) return found;
    }
    return undefined;
  }
  const main = blockIn(path.join(dir, INSTRUCTIONS[client]), info);
  if (main) return main;
  const walk = (folder: string, depth: number): RuleBlock | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const found = blockIn(path.join(folder, entry.name), info);
        if (found) return found;
      }
    }
    if (depth >= 3) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_INSTRUCTIONS.has(entry.name)) continue;
      const found = walk(path.join(folder, entry.name), depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return walk(dir, 0);
}

/**
 * Quack's rule in the client's instructions: an older copy is replaced where it is, with nothing
 * else in that file changed; without one it goes at the end of CLAUDE.md / AGENTS.md, or in its own
 * rules/<server>.md for Antigravity
 */
export function installRule(dir: string, client: ClientKind, info: FlavorInfo): void {
  if (client === "cursor") return;
  const { text: block } = rule(info);
  const found = findRule(dir, client, info);
  if (found) {
    const newline = found.text.includes("\r\n") ? "\r\n" : "\n";
    const next = found.text.slice(0, found.start) + block.replace(/\r?\n/g, newline) + found.text.slice(found.stop);
    if (next !== found.text) fs.writeFileSync(found.file, next);
    return;
  }
  if (client === "antigravity") {
    const file = agyRuleFile(dir, info);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${AGY_RULE_HEAD}${block}\n`);
    return;
  }
  const file = path.join(dir, INSTRUCTIONS[client]);
  let before = "";
  try {
    before = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  const gap = !before ? "" : before.endsWith(newline + newline) ? "" : before.endsWith(newline) ? newline : newline + newline;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, before + gap + block.replace(/\r?\n/g, newline) + newline);
}

/** The Claude Code folder's settings.json (its hooks live there) */
function claudeSettings(target: Target, env: ClientsEnv): string {
  return path.join(target.dir ?? path.join(env.home, ".claude"), "settings.json");
}

/** Marks the hook each flavor installs (by its MCP server's name), so a new connect replaces it */
const guardMark = (name: string) => `--quack-guard ${name}`;
const quote = (part: string) => `"${part.replace(/\\/g, "/")}"`;

function isGuardEntry(entry: any, name: string): boolean {
  // The mark ends the command: "--quack-guard quack" must not match Dev's "--quack-guard quack-dev"
  return Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => typeof h?.command === "string" && h.command.trimEnd().endsWith(` ${guardMark(name)}`));
}

/** Settings as JSON, {} when missing; a file that is not a JSON object is never written over */
function readSettings(file: string): Record<string, any> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (missing(error)) return {};
    throw error;
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

function hasGuard(file: string, name: string): boolean {
  try {
    const list = readSettings(file).hooks?.PreToolUse;
    return Array.isArray(list) && list.some((entry) => isGuardEntry(entry, name));
  } catch {
    return false;
  }
}

/**
 * Quack's guard as a PreToolUse hook in this settings.json: an older entry of this flavor is
 * replaced, every other hook and key stays as it was
 */
export function installGuard(file: string, name: string, guard: { command: string; args: string[] }): void {
  const settings = readSettings(file);
  const hooks = settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks) ? settings.hooks : {};
  const before = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse.filter((entry: any) => !isGuardEntry(entry, name)) : [];
  const command = [guard.command, ...guard.args].map(quote).join(" ") + ` ${guardMark(name)}`;
  const next = {
    ...settings,
    hooks: { ...hooks, PreToolUse: [...before, { matcher: GUARD_MATCHER, hooks: [{ type: "command", command, timeout: 10 }] }] },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

/** A path cmd.exe reads as one word with no quotes: letters, digits and path signs, no space or & ^ | < > ( ) % ! */
const PLAIN_PATH = /^[\w.:\\/-]+$/;

/**
 * The hook's command line. Claude Code (bash) and Cursor take every part quoted. Codex on Windows
 * runs it as `cmd.exe /C <line>`, and cmd drops the first and the last quote of a line that starts
 * with one (`"C:/node.exe" "x.mjs"` becomes `C:/node.exe" "x.mjs`: "'C:' is not recognized").
 * There the executable goes bare when its path is plain, which is the line a user fixing it by
 * hand writes (Codex approves a hook by its exact text), and otherwise the whole line gets one
 * more pair of quotes, the pair cmd removes.
 */
export function hookLine(parts: string[], tail: string, client: ClientKind, platform: NodeJS.Platform = process.platform): string {
  if (client !== "codex" || platform !== "win32") return `${parts.map(quote).join(" ")} ${tail}`;
  const [exe, ...rest] = parts.map((part) => part.replace(/\\/g, "/"));
  if (PLAIN_PATH.test(exe)) return [exe, ...rest.map(quote), tail].join(" ");
  return `"${[quote(exe), ...rest.map(quote), tail].join(" ")}"`;
}

/**
 * Antigravity's hooks.json maps a hook's name to its events, and each event to matcher groups.
 * Quack's guard and review sit under one key per flavor (its MCP server's name), every other key
 * kept. agy calls a hook with `toolCall {name, args}` and runs it through `cmd /c` on Windows,
 * where every part quoted works (measured 19/12/26), so the line is Claude Code's.
 */
function agyHooks(dir: string, name: string): { guarded: boolean; reviewed: boolean } {
  let entry: any;
  try {
    entry = readObject(path.join(dir, "hooks.json"))[name];
  } catch {
    return { guarded: false, reviewed: false };
  }
  const has = (event: string, mark: string) => Array.isArray(entry?.[event]) && entry[event].some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => typeof h?.command === "string" && h.command.trimEnd().endsWith(` ${mark}`)));
  return { guarded: has("PreToolUse", guardMark(name)), reviewed: has("PostToolUse", reviewMark(name)) };
}

function installAgyHooks(dir: string, name: string, server: ServerCommand): void {
  if (!server.guard && !server.review) return;
  const file = path.join(dir, "hooks.json");
  const hooks = readObject(file);
  const ours: Record<string, unknown> = {};
  if (server.guard) ours.PreToolUse = [{ matcher: "*", hooks: [{ type: "command", command: hookLine([server.guard.command, ...server.guard.args], guardMark(name), "antigravity"), timeout: 10 }] }];
  if (server.review) {
    const line = hookLine([server.review.command, ...server.review.args], `--port ${server.review.port} --client antigravity ${reviewMark(name)}`, "antigravity");
    ours.PostToolUse = [{ matcher: "*", hooks: [{ type: "command", command: line, timeout: 30 }] }];
  }
  writeJson(file, { ...hooks, [name]: ours });
}

/** Marks the review hook of each flavor, apart from the guard's, so each is replaced on its own */
const reviewMark = (name: string) => `--quack-review ${name}`;

/** The mark ends the line, or ends it just before the closing quote of a line hookLine wrapped for cmd.exe */
const isReviewHook = (h: any, name: string) => typeof h?.command === "string" && [` ${reviewMark(name)}`, ` ${reviewMark(name)}"`].some((end) => h.command.trimEnd().endsWith(end));
/** Claude Code and Codex nest the commands in each entry's hooks; Cursor lists them directly */
const isReviewEntry = (entry: any, name: string) => isReviewHook(entry, name) || (Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => isReviewHook(h, name)));

/** Where a client keeps its hooks, and under which event the review goes */
function reviewPlace(target: Target, env: ClientsEnv): { file: string; event: string } {
  if (target.client === "claude") return { file: claudeSettings(target, env), event: "PostToolUse" };
  if (target.client === "codex") return { file: path.join(configDir(target, env), "hooks.json"), event: "PostToolUse" };
  return { file: path.join(env.home, ".cursor", "hooks.json"), event: "postToolUse" };
}

function hasReview(target: Target, env: ClientsEnv, name: string): boolean {
  try {
    const { file, event } = reviewPlace(target, env);
    const list = readSettings(file).hooks?.[event];
    return Array.isArray(list) && list.some((entry) => isReviewEntry(entry, name));
  } catch {
    return false;
  }
}

/**
 * Quack's review as a hook run after each edit: Claude Code's PostToolUse on its edit tools,
 * Codex's PostToolUse on apply_patch (hooks.json in its folder; Codex asks the user to trust it
 * once in /hooks), Cursor's postToolUse (~/.cursor/hooks.json). An older entry of this flavor is
 * replaced, every other hook and key stays as it was.
 */
function installReview(target: Target, env: ClientsEnv, name: string, review: { command: string; args: string[]; port: number }): void {
  const { file, event } = reviewPlace(target, env);
  const settings = readSettings(file);
  const hooks = settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks) ? settings.hooks : {};
  const before = Array.isArray(hooks[event]) ? hooks[event].filter((entry: any) => !isReviewEntry(entry, name)) : [];
  const command = hookLine([review.command, ...review.args], `--port ${review.port} --client ${target.client} ${reviewMark(name)}`, target.client);
  // A cold analysis of a big place takes a few seconds; the hook gives up quietly before this
  const entry = target.client === "cursor"
    ? { command, timeout: 30 }
    : { matcher: target.client === "claude" ? REVIEW_MATCHER : CODEX_REVIEW_MATCHER, hooks: [{ type: "command", command, timeout: 30 }] };
  const next = { ...(target.client === "cursor" && settings.version === undefined ? { version: 1 } : {}), ...settings, hooks: { ...hooks, [event]: [...before, entry] } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * Connects every target named (a kind like "claude" names each of its folders; an id names one;
 * default: every one installed), then reads back what each has. `exact` reads each name as one
 * target's id: "claude" is then the default folder alone, and no name connects nothing. The app's
 * dialog sends the folders the user ticked this way, so an account folder left unticked is never
 * written.
 */
export async function connectClients(info: FlavorInfo, server: ServerCommand, env: ClientsEnv, only: string[] = [], exact = false): Promise<ClientStatus[]> {
  // A test profile never writes into the AI clients' real config folders
  const test = testProfile(env.env ?? {});
  if (test) throw new Error(`not in a test profile (${"root" in test ? PROFILE_VAR : test.problem})`);
  const targets = findTargets(env);
  const before = await Promise.all(targets.map((t) => status(t, info, env)));
  const problems = new Map<string, string>();
  const chosen = (found: ClientStatus) => exact ? only.includes(found.id) : !only.length || only.includes(found.client) || only.includes(found.id);
  for (const [i, found] of before.entries()) {
    if (!found.installed || !chosen(found)) continue;
    try {
      await connectOne(targets[i], info, server, env);
    } catch (error) {
      problems.set(found.id, (error as Error).message);
    }
  }
  const after = await listClients(info, env);
  return after.map((s) => (problems.has(s.id) ? { ...s, problem: problems.get(s.id) } : s));
}
