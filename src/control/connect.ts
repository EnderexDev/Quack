import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findOnPath, run } from "../merge/cli.js";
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
 * Muse (T3 Code's "Muse Code") keeps its MCP servers in $XDG_CONFIG_HOME/muse or ~/.config/muse
 * (settings.json, written through its own `mcp add`), runs hooks only from a plugin (Quack builds
 * one for the guard, installs and approves it), and reads Claude Code's CLAUDE.md or Codex's
 * AGENTS.md as its rules unless it has an AGENTS.md of its own: creating one would drop those
 * (measured 20/12/26, Muse 1.5.1), so the rule goes there only when the file already exists.
 *
 * Grok Build is Cursor's new name (T3 Code runs it as its "cursor" driver, on the same ~/.cursor
 * folder, read 20/12/26): its id stays "cursor" and only the label changed.
 *
 * Claude Code and Codex keep their MCP servers in a config folder, and apps that run them
 * (T3 Code, a proxy like CLIProxyAPI) often give each account its own folder through
 * CLAUDE_CONFIG_DIR or CODEX_HOME. A server added to the default folder never reaches those,
 * so every folder found is its own target: the default, the ones in this environment, the
 * ~/.claude-* and ~/.codex-* folders a client has used, and each T3 Code provider's home.
 */

export type ClientKind = "claude" | "cursor" | "codex" | "antigravity" | "muse";
export const CLIENTS: readonly ClientKind[] = ["claude", "cursor", "codex", "antigravity", "muse"];
/** Kinds with one config folder: their id never carries a folder */
export const SINGLE_FOLDER: readonly ClientKind[] = ["cursor", "muse"];
const LABELS: Record<ClientKind, string> = { claude: "Claude Code", cursor: "Grok Build (formerly Cursor)", codex: "Codex", antigravity: "Antigravity", muse: "Muse Code" };

export interface ClientStatus {
  client: ClientKind;
  /** "claude", "codex", "cursor", "antigravity", or "<kind>:<folder>" for another config folder */
  id: string;
  label: string;
  /** The config folder (CLAUDE_CONFIG_DIR / CODEX_HOME / a T3 Code Antigravity profile); absent for the default one */
  dir?: string;
  installed: boolean;
  connected: boolean;
  /** Claude Code, Antigravity and Muse: Quack's guard is in this folder's hooks (Muse: its plugin approved) */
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
  /** Muse's binary; by default the newest muse-bin-*.exe of its install folder on Windows, else muse */
  museBin?: string;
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

/**
 * Claude Code's command: on PATH, else where its own Windows installer puts it, since that
 * folder is not always on PATH (its setup docs, read 23/12/26)
 */
function claudeBinary(home: string): string {
  const own = path.join(home, ".local", "bin", "claude.exe");
  return process.platform === "win32" && !findOnPath("claude") && fs.existsSync(own) ? own : "claude";
}

export const defaultClientsEnv = (): ClientsEnv => ({
  home: os.homedir(),
  claudeBin: claudeBinary(os.homedir()),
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
  targets.push({ client: "muse", id: "muse", label: LABELS.muse });
  return targets;
}

function cursorFile(env: ClientsEnv): string {
  return path.join(env.home, ".cursor", "mcp.json");
}

/** Whether Antigravity has used ~/.gemini: the folder alone may be Gemini CLI's, which reads none of what Connect writes */
function usedByAntigravity(env: ClientsEnv): boolean {
  try {
    return fs.readdirSync(path.join(env.home, ".gemini")).some((n) => n === "config" || n.startsWith("antigravity"));
  } catch {
    return false;
  }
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
      const servers = readObject(cursorFile(env)).mcpServers;
      return { ...base, installed: true, connected: !!servers && typeof servers === "object" && Object.hasOwn(servers, name), reviewed: hasReview(target, env, name) };
    }
    if (target.client === "antigravity") {
      const dir = configDir(target, env);
      // A T3 Code profile exists already
      if (!(target.dir ? fs.existsSync(dir) : usedByAntigravity(env))) return { ...base, installed: false, connected: false };
      const servers = readObject(path.join(dir, MCP_CONFIG)).mcpServers;
      const hooks = agyHooks(dir, name);
      const found = findRule(dir, target.client, info);
      return {
        ...base, installed: true, connected: !!servers && typeof servers === "object" && Object.hasOwn(servers, name),
        guarded: hooks.guarded, reviewed: hooks.reviewed, rule: !found ? "missing" : found.version === rule(info).version ? "current" : "outdated",
      };
    }
    if (target.client === "muse") {
      const dir = museRoot(env);
      if (!fs.existsSync(dir)) return { ...base, installed: false, connected: false };
      const settings = readObject(path.join(dir, "settings.json"));
      const servers = settings.mcpServers;
      const ruleState = museRuleState(env, info);
      return {
        ...base, installed: true, connected: !!servers && typeof servers === "object" && Object.hasOwn(servers, name),
        guarded: settings.runtime_capabilities?.[`plugin:${musePlugin(name)}:hook:guard`]?.enabled === true,
        ...(ruleState ? { rule: ruleState } : {}),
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

/** In a test profile, no AI client is installed: each kind's default target, not installed */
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
    const config = readObject(cursorFile(env));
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
  if (target.client === "muse") return connectMuse(info, server, env);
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
  if (target.client === "muse") return museRoot(env);
  return path.join(env.home, target.client === "claude" ? ".claude" : ".codex");
}

const MCP_CONFIG = "mcp_config.json";

/**
 * A JSON object file, {} when missing or empty (agy leaves 0-byte files), a BOM accepted (Windows
 * PowerShell writes one); one that is not an object is never written over, and the error names it
 */
function readObject(file: string): Record<string, any> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if (missing(error)) return {};
    throw error;
  }
  if (!text.trim()) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${(error as Error).message}). Quack left it as it was: fix it by hand and connect again`);
  }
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

/**
 * The instructions file each client loads in every session, in its config folder. Codex reads
 * AGENTS.override.md instead of AGENTS.md when it has text (its docs; measured on 0.179, 23/12/26).
 */
function instructionsFile(dir: string, client: "claude" | "codex"): string {
  if (client === "claude") return path.join(dir, "CLAUDE.md");
  const override = path.join(dir, "AGENTS.override.md");
  try {
    if (fs.readFileSync(override, "utf8").trim()) return override;
  } catch {
    // none, the usual case
  }
  return path.join(dir, "AGENTS.md");
}

/** A text file's exact text (a BOM included). Bytes that are not UTF-8 would be lost on the way back, so they are an error */
function readText(file: string): string {
  const bytes = fs.readFileSync(file);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not UTF-8 text. Quack left it as it was: save it as UTF-8 and connect again`);
  }
}

/** A client's own data, never instructions: not searched for the rule */
const NOT_INSTRUCTIONS = new Set(["projects", "plugins", "todos", "shell-snapshots", "statsig", "ide", "cache", "debug", "file-history", "sessions", "archived_sessions", "node_modules", "logs", "log", "tasks", "attachments", "backups", "downloads", "telemetry", "tmp", "worktrees"]);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface RuleBlock {
  file: string;
  text: string;
  /** Each whole block, in order: one, unless the file was pasted together or merged */
  spans: { start: number; stop: number }[];
  /** The block's version; "repeated" with more than one, so the file reads as outdated */
  version: string;
}

/**
 * This flavor's rule in one file, or undefined. A start marker whose end is missing is no
 * block: the next end belongs to a later one, and the text between them is the user's.
 */
function blockIn(file: string, info: FlavorInfo): RuleBlock | undefined {
  let text: string;
  try {
    if (fs.statSync(file).size > 2_000_000) return undefined;
    text = readText(file);
  } catch {
    return undefined;
  }
  const { begin, end } = markers(info);
  const spans: RuleBlock["spans"] = [];
  let version = "";
  for (const open of text.matchAll(new RegExp(`${escapeRegExp(begin)} ([0-9a-f]{8}) -->`, "g"))) {
    const close = text.indexOf(end, open.index);
    if (close < 0) break;
    const next = text.indexOf(`${begin} `, open.index + begin.length);
    if (next >= 0 && next < close) continue;
    version = spans.length ? "repeated" : open[1];
    spans.push({ start: open.index, stop: close + end.length });
  }
  return spans.length ? { file, text, spans, version } : undefined;
}

/** Puts the current rule where the first block is and takes any other block out; every byte outside them stays */
function replaceRule(found: RuleBlock, block: string): void {
  const newline = found.text.includes("\r\n") ? "\r\n" : "\n";
  let next = "";
  let at = 0;
  for (const [i, { start, stop }] of found.spans.entries()) {
    next += found.text.slice(at, start) + (i ? "" : block.replace(/\r?\n/g, newline));
    at = stop;
  }
  next += found.text.slice(at);
  if (next !== found.text) fs.writeFileSync(found.file, next);
}

/**
 * Where this flavor's rule is: the instructions file first, then any .md the user keeps rules in
 * (rules/, a folder of their own), three levels down at most. A user who moved the block keeps
 * it where they put it.
 */
function findRule(dir: string, client: ClientKind, info: FlavorInfo): RuleBlock | undefined {
  // Cursor keeps rules in its settings; Muse's rule has its own path (museRuleFile, connectMuse)
  if (client === "cursor" || client === "muse") return undefined;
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
  const mainFile = instructionsFile(dir, client);
  const main = blockIn(mainFile, info);
  if (main) return main;
  /** The AGENTS.md an override stands in for: Codex does not read it */
  const skipped = path.basename(mainFile) === "AGENTS.override.md" ? path.join(dir, "AGENTS.md") : undefined;
  const walk = (folder: string, depth: number): RuleBlock | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md") && path.join(folder, entry.name) !== skipped) {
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
  if (client === "cursor" || client === "muse") return;
  const { text: block } = rule(info);
  const found = findRule(dir, client, info);
  if (found) return replaceRule(found, block);
  if (client === "antigravity") {
    const file = agyRuleFile(dir, info);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${AGY_RULE_HEAD}${block}\n`);
    return;
  }
  const file = instructionsFile(dir, client);
  let before = "";
  try {
    before = readText(file);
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
/** A hook's whole line, its `args` included (a form a user may have written by hand) */
const hookText = (h: any) => (typeof h?.command !== "string" ? "" : [h.command, ...(Array.isArray(h.args) ? h.args : [])].join(" ").trimEnd());
/**
 * Claude Code on Windows runs a hook's command in Git Bash, in PowerShell when Git is not there
 * (its hooks docs, read 23/12/26), and before 2.1.47 in cmd.exe. A quoted line alone is a syntax
 * error in PowerShell: the guard never runs. So the command is two lines that work in all three:
 * - `# & <line>`: a comment for Bash and PowerShell. cmd reads only the first line of a command;
 *   it does not know `#`, and then runs the line.
 * - the function and `exec <line>`: Bash only defines EXEC, never called, and `exec` is its own
 *   builtin. PowerShell ignores case, so `exec` calls the function, which passes the program's
 *   exit code on (1 when it could not start).
 * Not the `args` form: a Claude Code before 2.1.139 ignores `args` and runs the program alone, so
 * the guard silently stops (seen on 2.1.138), and one settings.json is read by every Claude Code
 * installed, updated or not. Windows only: a Unix sh may be dash, which cannot read the function.
 */
const everyShell = (line: string) => `${CMD_LINE}${line}\nfunction EXEC { $global:LASTEXITCODE = 1; $program, $rest = $args; . $program @rest; exit $LASTEXITCODE; }; exec ${line}`;
const CMD_LINE = "# & ";
/** Whether an entry is as this Quack writes it for Claude Code; an older one asks for a new connect */
const isCurrentLine = (entry: any) => Array.isArray(entry?.hooks)
  && entry.hooks.some((h: any) => typeof h?.command === "string" && h.args === undefined && (process.platform !== "win32" || h.command.startsWith(CMD_LINE)));

function isGuardEntry(entry: any, name: string): boolean {
  // The mark ends the command: "--quack-guard quack" must not match Dev's "--quack-guard quack-dev"
  return Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => hookText(h).endsWith(` ${guardMark(name)}`));
}

function hasGuard(file: string, name: string): boolean {
  try {
    const list = readObject(file).hooks?.PreToolUse;
    return Array.isArray(list) && list.some((entry) => isGuardEntry(entry, name) && isCurrentLine(entry));
  } catch {
    return false;
  }
}

/**
 * Quack's guard as a PreToolUse hook in this settings.json: an older entry of this flavor is
 * replaced, every other hook and key stays as it was
 */
export function installGuard(file: string, name: string, guard: { command: string; args: string[] }): void {
  const settings = readObject(file);
  const hooks = settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks) ? settings.hooks : {};
  const before = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse.filter((entry: any) => !isGuardEntry(entry, name)) : [];
  const command = hookLine([guard.command, ...guard.args], guardMark(name), "claude");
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
 * The hook's command line. Cursor takes every part quoted, Claude Code too (on Windows
 * through everyShell). Codex on Windows runs it as `cmd.exe /C <line>`, and cmd drops the first and the
 * last quote of a line that starts with one (`"C:/node.exe" "x.mjs"` becomes `C:/node.exe" "x.mjs`: "'C:' is not recognized").
 * There the executable goes bare when its path is plain, which is the line a user fixing it by
 * hand writes (Codex approves a hook by its exact text), and otherwise the whole line gets one
 * more pair of quotes, the pair cmd removes.
 */
export function hookLine(parts: string[], tail: string, client: ClientKind, platform: NodeJS.Platform = process.platform): string {
  if (client !== "codex" || platform !== "win32") {
    const line = `${parts.map(quote).join(" ")} ${tail}`;
    return client === "claude" && platform === "win32" ? everyShell(line) : line;
  }
  const [exe, ...rest] = parts.map((part) => part.replace(/\\/g, "/"));
  if (PLAIN_PATH.test(exe)) return [exe, ...rest.map(quote), tail].join(" ");
  return `"${[quote(exe), ...rest.map(quote), tail].join(" ")}"`;
}

/**
 * Antigravity's hooks.json maps a hook's name to its events, and each event to matcher groups.
 * Quack's guard and review sit under one key per flavor (its MCP server's name), every other key
 * kept. agy calls a hook with `toolCall {name, args}` and runs it through `cmd /c` on Windows,
 * where every part quoted works (measured 19/12/26).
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
const isReviewHook = (h: any, name: string) => [` ${reviewMark(name)}`, ` ${reviewMark(name)}"`].some((end) => hookText(h).endsWith(end));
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
    const list = readObject(file).hooks?.[event];
    return Array.isArray(list) && list.some((entry) => isReviewEntry(entry, name) && (target.client !== "claude" || isCurrentLine(entry)));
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
  const settings = readObject(file);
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

/** Muse's config root: $XDG_CONFIG_HOME/muse, else ~/.config/muse (its own docs, also on Windows) */
function museRoot(env: ClientsEnv): string {
  const xdg = env.env?.XDG_CONFIG_HOME;
  return path.join(xdg && xdg.trim() ? xdg : path.join(env.home, ".config"), "muse");
}

/**
 * Muse's binary. On Windows its muse.cmd needs a shell to start, so the newest muse-bin-*.exe of
 * its install folder runs instead (newest by time: a text sort puts 1.10 before 1.9).
 */
function museBin(env: ClientsEnv): string {
  if (env.museBin) return env.museBin;
  if (process.platform === "win32") {
    const dir = path.join(env.env?.LOCALAPPDATA || path.join(env.home, "AppData", "Local"), "Programs", "muse");
    try {
      const bins = fs.readdirSync(dir).filter((f) => /^muse-bin-.*\.exe$/i.test(f)).map((f) => {
        try {
          return [path.join(dir, f), fs.statSync(path.join(dir, f)).mtimeMs] as const;
        } catch {
          // an auto-update removed it mid-scan
          return undefined;
        }
      }).filter((b): b is readonly [string, number] => !!b).sort((a, b) => a[1] - b[1]);
      if (bins.length) return bins[bins.length - 1][0];
    } catch {
      // not installed there: muse on PATH
    }
  }
  return "muse";
}

/** The plugin that carries each flavor's guard into Muse */
const musePlugin = (name: string) => `${name}-guard`;

/**
 * The file Muse takes its rules from: its own AGENTS.md when there is one, else the first of
 * Claude Code's CLAUDE.md and Codex's AGENTS.md that exists (its fallback reads them in that
 * order), else none: then a new AGENTS.md of its own costs it no fallback. `own` says whether
 * Quack writes there: never into another client's file, which that client's target keeps (a
 * copy added for Muse would load twice in a Claude folder that imports CLAUDE.md elsewhere).
 */
function museRuleFile(env: ClientsEnv): { file: string; own: boolean } {
  const own = path.join(museRoot(env), "AGENTS.md");
  if (fs.existsSync(own)) return { file: own, own: true };
  const claude = path.join(env.env?.CLAUDE_CONFIG_DIR || path.join(env.home, ".claude"), "CLAUDE.md");
  const codex = path.join(env.env?.CODEX_HOME || path.join(env.home, ".codex"), "AGENTS.md");
  const fallback = [claude, codex].find((f) => fs.existsSync(f));
  return fallback ? { file: fallback, own: false } : { file: own, own: true };
}

/**
 * The rule's state for Muse: from its own file, or from the fallback it reads when that carries
 * the rule; a fallback without it gives no state, as for Cursor: Muse then has the rule's short
 * form from the MCP server's instructions
 */
function museRuleState(env: ClientsEnv, info: FlavorInfo): ClientStatus["rule"] {
  const { file, own } = museRuleFile(env);
  const found = blockIn(file, info);
  if (!found) return own ? "missing" : undefined;
  return found.version === rule(info).version ? "current" : "outdated";
}

/** Quack's rule in one file: an older copy replaced where it is, else added at the end */
function putRule(file: string, info: FlavorInfo): void {
  const { text: block } = rule(info);
  let before = "";
  try {
    before = readText(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const found = blockIn(file, info);
  if (found) return replaceRule(found, block);
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  const gap = !before ? "" : before.endsWith(newline + newline) ? "" : before.endsWith(newline) ? newline : newline + newline;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, before + gap + block.replace(/\r?\n/g, newline) + newline);
}

/**
 * Muse runs a hook only from an installed plugin, and only once approved (by the hook's content,
 * so every rebuild is approved again). The plugin's one hook runs Quack's guard: Muse sends
 * Claude Code's PreToolUse input with its own tool names, which guard.ts reads, and passes
 * Claude Code's deny back to the model (measured on Muse 1.5.0, 17/12/26).
 */
function buildMusePlugin(dir: string, plugin: string, guard: { command: string; args: string[] }): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, ".muse-plugin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  // Generated: the guard reads the call on stdin and answers on stdout when imported
  fs.writeFileSync(path.join(dir, "hooks", "guard.mjs"), `// Written by Quack's Connect to AI: changes here are replaced on the next connect\nimport ${JSON.stringify(pathToFileURL(guard.args[0]).href)};\n`);
  fs.writeFileSync(path.join(dir, ".muse-plugin", "plugin.json"), `${JSON.stringify({
    schemaVersion: 1,
    name: plugin,
    displayName: plugin === "quack-guard" ? "Quack guard" : "Quack Dev guard",
    version: "1.0.0",
    description: "Stops the AI from reading Quack's Open Cloud key or answering Quack's approvals for the user.",
    compat: { source: "native", manifestDir: ".muse-plugin" },
    capabilities: { skills: [], commands: [], mcpServers: [], reminders: [], hooks: [
      { id: "guard", event: "PreToolUse", command: [guard.command, "hooks/guard.mjs"], timeoutMs: 10000, statusMessage: "Quack's guard" },
    ] },
  }, null, 2)}\n`);
}

async function connectMuse(info: FlavorInfo, server: ServerCommand, env: ClientsEnv): Promise<void> {
  const name = serverName(info);
  const bin = museBin(env);
  const muse = async (...args: string[]) => {
    // The folder status reads (museRoot) is the one the CLI writes
    const r = await run(bin, args, undefined, TIMEOUT_MS, os.tmpdir(), { XDG_CONFIG_HOME: env.env?.XDG_CONFIG_HOME?.trim() || undefined }).catch((error) => {
      throw missing(error) ? new Error(`Muse Code's command was not found, only its folder ${museRoot(env)}: install Muse Code and connect again`) : error;
    });
    if (r.code !== 0) throw new Error(`muse ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim() || `answered ${r.code}`}`);
    return r.stdout;
  };
  // Replaces an older entry (another install's path): add refuses a name already there
  if (Object.hasOwn(readObject(path.join(museRoot(env), "settings.json")).mcpServers ?? {}, name)) await muse("mcp", "remove", name, "--user");
  await muse("mcp", "add", name, "--user", "--", server.command, ...server.args);
  if (server.guard) {
    const plugin = musePlugin(name);
    const dir = path.join(museRoot(env), "quack", plugin);
    buildMusePlugin(dir, plugin, server.guard);
    await muse("plugins", "validate", dir);
    const text = await muse("plugins", "list", "--json");
    let listed: unknown;
    try {
      listed = JSON.parse(text.replace(/^\uFEFF/, "")).plugins;
    } catch {
      throw new Error(`muse plugins list --json gave no JSON: ${text.trim().slice(0, 200)}`);
    }
    const installed = Array.isArray(listed) && listed.some((p: any) => p?.plugin?.id === plugin || p?.plugin?.name === plugin);
    if (installed) await muse("plugins", "update", plugin);
    else await muse("plugins", "install", dir, "--scope", "user");
    await muse("plugins", "enable", plugin);
    await muse("plugins", "approve", plugin);
  }
  // Into Muse's own AGENTS.md only: while a fallback exists a new one would stop Muse reading it
  const ruleFile = museRuleFile(env);
  if (ruleFile.own) putRule(ruleFile.file, info);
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
