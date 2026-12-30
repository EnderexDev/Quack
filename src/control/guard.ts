/**
 * Quack's guard for AI clients: a PreToolUse hook that "Connect to AI" installs in each Claude
 * Code and Antigravity folder next to the MCP server, and in a plugin for Muse. It refuses the tool calls that would reach what only the
 * user may use:
 * - the Open Cloud key vault (open-cloud.key, and open-cloud.env, where a key sat in plain text
 *   before the vault), which only the hub decrypts
 * - the app's approval token (approval-token.dpapi), which answers a write's approval
 * - DPAPI decryption, and running the vault's own code
 * - UI automation aimed at Quack's app, which would click Accept for the user
 * It reads the command's text, so a script obfuscated on purpose gets past it; what holds then
 * is structural (the key is DPAPI-encrypted, the hub accepts an answer only with the app's
 * token). The guard keeps an AI from reaching them by accident or by a plain try.
 *
 * Only node:os and node:path: it runs on every tool call, so it starts as one small file (guard.mjs).
 * Every check is linear in the command's length: words are split once and each is scanned with
 * indexOf or a pattern that cannot backtrack over another, so a long command cannot stall it.
 */
import os from "node:os";
import path from "node:path";

export interface GuardBlock {
  id: string;
  reason: string;
}

const KEY_REASON = "Quack's Open Cloud key is for its hub only: Open Cloud work goes through quack's tools (the hub's named operations), and the key is never read, printed or asked for";
const TOKEN_REASON = "Quack's approval token belongs to its app: with it a write could be approved without the user";
const SEARCH_REASON = "A wildcard or a search over Quack's data folders (or a folder above them) reaches its key vault and approval token: search a narrower folder";

const GLOB = /[*?[]/;
const HOME = os.homedir();
const ROAMING = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const slashes = (s: string) => s.replace(/\\/g, "/");
/** The drives that hold Quack's files: this user's Roaming and home (C: on a usual install) */
const PROTECTED_DRIVES = new Set([ROAMING, HOME].map((p) => /^([A-Za-z]):/.exec(p)?.[1]?.toLowerCase()).filter((d): d is string => !!d));

const FILE_HITS: ReadonlyArray<readonly [string, RegExp, string, string]> = [
  ["open-cloud", /^\.(?:key|env)(?![a-z0-9])/, KEY_REASON, "quack-vault-file"],
  ["approval-token", /^\.(?:dpapi|tmp)(?![a-z0-9])/, TOKEN_REASON, "quack-approval-token"],
];
const APPROVAL_DIR_RE = /dev\.enderex\.quack(?:\.dev)?\/+$/;

/**
 * A protected file named in one word (a path, an argument): by its name, or by a wildcard
 * after its stem (open-cloud.*, approval-token?dpapi). Every occurrence of a stem counts
 * (C:/Users/open-cloud/.../open-cloud.env), each checked in constant time.
 */
function fileHit(word: string): GuardBlock | undefined {
  const lower = word.toLowerCase();
  const lastGlob = Math.max(lower.lastIndexOf("*"), lower.lastIndexOf("?"), lower.lastIndexOf("["));
  for (const [stem, exts, reason, id] of FILE_HITS) {
    for (let at = lower.indexOf(stem); at >= 0; at = lower.indexOf(stem, at + 1)) {
      const end = at + stem.length;
      if (exts.test(lower.slice(end, end + 7)) || lastGlob >= end) return { id, reason };
      if (stem === "approval-token" && APPROVAL_DIR_RE.test(lower.slice(Math.max(0, at - 30), at))) return { id, reason };
    }
  }
  return undefined;
}

/** An option (-r, --hidden, /s, /c), never a path */
const isOption = (w: string) => w.startsWith("-") || /^\/[A-Za-z?]{1,2}(?::\S*)?$/.test(w);

/** The word as a path: ~, $HOME, $env:APPDATA, %APPDATA%, /c/... spelled out */
function expand(word: string): string {
  return word
    .replace(/^\/([A-Za-z])(?=\/|$)/, "$1:")
    .replace(/^(?:\$env:APPDATA|%APPDATA%|\$\{?APPDATA\}?)(?=$|\/)/i, slashes(ROAMING))
    .replace(/^(?:\$env:LOCALAPPDATA|%LOCALAPPDATA%|\$\{?LOCALAPPDATA\}?)(?=$|\/)/i, slashes(LOCAL))
    .replace(/^(?:~|\$\{?HOME\}?|\$env:USERPROFILE|%USERPROFILE%|\$env:HOME)(?=$|\/)/i, slashes(HOME));
}

/** Where a word points, resolved against the session's folder (., .., ./x/.. all collapse) */
const resolveWord = (word: string, cwd: string) => slashes(path.resolve(cwd, expand(word)));

/**
 * A folder a recursive search or a wildcard must not start from: Quack's data folders, or above
 * them (Roaming, AppData, a user's home, Users, a drive's root). Takes a resolved path.
 */
function searchRoot(resolved: string): boolean {
  let w = resolved;
  while (w.endsWith("/")) w = w.slice(0, -1);
  // Quack's files live under Users on the drive of this user's AppData: a search on another
  // drive (E:/, D:/worktrees, a pattern word like "s:") cannot reach them
  const drive = /^([A-Za-z]):/.exec(w)?.[1]?.toLowerCase();
  if (drive && !PROTECTED_DRIVES.has(drive)) return false;
  if (!w || /^[A-Za-z]:$/.test(w)) return true;
  const same = (dir: string) => w.toLowerCase() === slashes(dir).replace(/\/+$/, "").toLowerCase();
  if (same(HOME) || same(ROAMING) || same(path.dirname(ROAMING))) return true;
  if (/^[A-Za-z]:\/+Users(?:\/+[^/]+)?$/i.test(w)) return true;
  if (/\/AppData(?:\/+Roaming)?$/i.test(w)) return true;
  return /\/AppData\/+Roaming\/+(?:quack|dev\.enderex\.quack(?:\.dev)?)$/i.test(w) || same(path.join(ROAMING, "quack"));
}

/**
 * Whether a wildcard path can match a file of the given path: * and ? stay inside one folder,
 * ** crosses folders, [..] is one character. Dynamic programming over the two strings, so a
 * long pattern costs its length times the path's (a protected path is under 100 characters).
 */
function globMatches(glob: string, target: string): boolean {
  const g = glob.toLowerCase();
  const s = target.toLowerCase();
  // Where each [ closes, in one pass from the end (an unclosed [ is a plain character)
  const closeAt: number[] = new Array(g.length).fill(-1);
  for (let i = g.length - 1, close = -1; i >= 0; i--) {
    closeAt[i] = close;
    if (g[i] === "]") close = i;
  }
  const tokens: string[] = [];
  for (let i = 0; i < g.length; ) {
    if (g.startsWith("**", i)) {
      while (g[i] === "*") i++;
      // **/ is zero or more whole folders: quack/**/open-cloud.key matches quack/open-cloud.key
      if (g[i] === "/") {
        tokens.push("**/");
        i++;
      } else tokens.push("**");
    } else if (g[i] === "[" && closeAt[i] >= 0) {
      tokens.push("?");
      i = closeAt[i] + 1;
    } else tokens.push(g[i++]);
  }
  let row: boolean[] = Array.from({ length: s.length + 1 }, (_, j) => j === 0);
  for (const token of tokens) {
    const next: boolean[] = new Array(s.length + 1).fill(false);
    let before = false;
    for (let j = 0; j <= s.length; j++) {
      if (token === "**/") {
        // nothing, or anything that ends at a folder's slash
        next[j] = row[j] || (j > 0 && s[j - 1] === "/" && before);
        before = before || row[j];
      } else if (token === "**") next[j] = row[j] || (j > 0 && next[j - 1]);
      else if (token === "*") next[j] = row[j] || (j > 0 && s[j - 1] !== "/" && next[j - 1]);
      else if (j > 0 && row[j - 1]) next[j] = token === "?" ? s[j - 1] !== "/" : token === s[j - 1];
    }
    row = next;
    if (!row.includes(true)) return false;
  }
  return row[s.length];
}

/** Quack's own files under a user's folder: the vault (and its old plain-text file), both tokens */
const QUACK_FILES = ["quack/open-cloud.key", "quack/open-cloud.env", "dev.enderex.quack/approval-token.dpapi", "dev.enderex.quack.dev/approval-token.dpapi"];

/** The Roaming folders a resolved path can mean: this user's, HOME's (when a proxy overrides HOME/USERPROFILE), and the one the path names */
function roamingsOf(resolved: string): string[] {
  const roamings = new Set([
    slashes(ROAMING).replace(/\/+$/, ""),
    slashes(path.join(HOME, "AppData", "Roaming")).replace(/\/+$/, ""),
  ]);
  const named = /^([A-Za-z]:\/+Users\/+[^/*?[]+)/i.exec(resolved);
  if (named) roamings.add(`${named[1]}/AppData/Roaming`);
  return [...roamings];
}

/** A resolved wildcard path that can match one of Quack's files, for this user or the one it names */
function reachesQuackFile(resolved: string): boolean {
  return roamingsOf(resolved).some((roaming) => QUACK_FILES.some((file) => globMatches(resolved, `${roaming}/${file}`)));
}

/**
 * A resolved wildcard path that can match a folder holding Quack's files (quack, qua?k,
 * Roaming/*, App*): read by a recursive command (cp -r, tar, Copy-Item -Recurse), it carries them
 */
function reachesQuackFolder(resolved: string): boolean {
  return roamingsOf(resolved).some((roaming) => {
    const folders = [roaming, roaming.replace(/\/[^/]+$/, ""), roaming.replace(/\/[^/]+\/[^/]+$/, ""), ...QUACK_FILES.map((f) => `${roaming}/${f.split("/")[0]}`)];
    return folders.some((folder) => globMatches(resolved, folder));
  });
}

// Search tools, and the commands that carry a whole folder (an archive, a mirror copy)
const SEARCH_WORDS = new Set(["rg", "ag", "ack", "findstr", "select-string", "sls", "--recursive", "/s", "tar", "zip", "7z", "7za", "rar", "robocopy", "xcopy", "rsync", "scp", "compress-archive"]);
/**
 * A word that makes its command read every file under a folder: a search tool, or a recursive
 * flag (grep -rn, cp -R, PowerShell's -r, -rec, -Recurse). Short flags only (up to four letters),
 * so -Force or -ErrorAction is not one.
 */
function recursiveWord(word: string): boolean {
  const lower = word.toLowerCase();
  const name = lower.replace(/^.*\//, "").replace(/\.exe$/, "");
  return SEARCH_WORDS.has(name) || /^-(?=[a-z]{1,4}$)[a-z]*r/.test(lower) || /^-rec(?:u(?:r(?:s(?:e)?)?)?)?$/.test(lower);
}

/** Commands that change the folder the rest of the line runs in */
const CHANGE_DIR = new Set(["cd", "chdir", "pushd", "set-location", "sl"]);

// Automation that names the window it acts on: refused only when that window is Quack's app
const TARGETED_AUTOMATION = /AppActivate|UIAutomation|AutomationElement|InvokePattern|PostMessage|SendMessage/i;
// Keys and clicks sent to whatever window has the focus, which can be the approval popup: there
// is no target to read, so any mention of Quack's app next to them refuses
const FOCUS_AUTOMATION = /SendKeys|SendWait|keybd_event|SendInput/i;
// Quack's app as a target: its window title as a whole string or a wildcard on it ("Quack",
// 'Quack Dev', 'Quack*', '*Quack*'), its process (quack-app, quack*, Quack.exe, never the guard's
// own id quack-app-automation), its identifier
const APP_TARGET = /(["'`])\*?Quack(?: Dev)?\*?\1|\bquack-app(?:\.exe)?(?![\w-])|\bquack(?: dev)?\.exe\b|(?<![\w/\\.-])quack(?:-app)?\*|dev\.enderex\.quack/i;
// Other products that carry the name
const SIBLING = /^ (?:Share|Presence|Time)\b/i;
// Subcommands of the terminal command that only read or test: none asks for an approval
const CLI_READS = new Set(["status", "places", "sessions", "log", "merges", "conflicts", "conflict", "choices", "doctor", "analyze", "test", "wait", "play", "playtest"]);

/**
 * Whether the text speaks of Quack's app: the word Quack (or quackdev), except as part of a path
 * or a compound name (D:/Dev/Quack/src, Quack-hub, quack\|x in a pattern), a sibling product
 * (Quack Share) and the terminal command when it only reads (quack status; never quack datastore
 * set, whose approval the keys could answer). One pass over the occurrences, each checked by its
 * neighbours.
 */
function mentionsApp(command: string): boolean {
  if (APP_TARGET.test(command)) return true;
  const lower = command.toLowerCase();
  const word = (c: string | undefined) => c !== undefined && /\w/.test(c);
  // A neighbour that makes Quack part of a longer name: a letter, a path separator, or a dot or
  // dash with a letter beyond it ("Quack." ending a sentence is still the app)
  const joins = (c: string | undefined, beyond: string | undefined) => c !== undefined && (/[\w/\\]/.test(c) || ((c === "." || c === "-") && word(beyond)));
  for (let at = lower.indexOf("quack"); at >= 0; at = lower.indexOf("quack", at + 1)) {
    let end = at + 5;
    if (lower.startsWith("dev", end) && !word(lower[end + 3])) end += 3;
    if (joins(lower[at - 1], lower[at - 2]) || joins(lower[end], lower[end + 1])) continue;
    if (SIBLING.test(lower.slice(end, end + 10))) continue;
    // The terminal command: lowercase, where a command starts, with a subcommand that only reads
    const sub = /^ +([a-z-]+)(?![\w-])/.exec(lower.slice(end, end + 24))?.[1];
    if (sub && CLI_READS.has(sub) && command.slice(at, end) === lower.slice(at, end)) {
      let before = at - 1;
      while (before >= 0 && (command[before] === " " || command[before] === "\t")) before--;
      if (before < 0 || ";|&(\n".includes(command[before])) continue;
    }
    return true;
  }
  return false;
}

/** A script that would drive Quack's app: its window by name, or the focused window with Quack in view */
function automatesApp(command: string): boolean {
  if (TARGETED_AUTOMATION.test(command) && APP_TARGET.test(command)) return true;
  return FOCUS_AUTOMATION.test(command) && mentionsApp(command);
}

/** The vault's own code run by a script runtime; Vault...get( is looked for line by line */
function runsVaultCode(command: string): boolean {
  if (!/\b(?:node|tsx|bun|deno)\b/.test(command)) return false;
  if (/cloud[\\/]vault(?:\.[jt]s)?\b|\bnew\s+Vault\s*\(/.test(command)) return true;
  return command.split("\n").some((line) => {
    const at = line.search(/\bVault\b/);
    return at >= 0 && /\.get\s*\(/.test(line.slice(at));
  });
}

/** PowerShell's -EncodedCommand (and its short forms) hides a command: decoded, a few levels deep */
function withDecoded(command: string, depth = 0): string[] {
  const all = [command];
  if (depth >= 3) return all;
  for (const m of command.matchAll(/(?:^|\s)-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)\s+["']?([A-Za-z0-9+/=]{8,})/gi)) {
    all.push(...withDecoded(Buffer.from(m[1], "base64").toString("utf16le"), depth + 1));
  }
  return all;
}

/**
 * A word with "/" for "\". A "\" before a wildcard escapes it (grep "a\*b", a shell's \?), so
 * that wildcard is no wildcard: it never becomes "/*", the root. Only a word that starts as a
 * Windows path (C:\, \\server, $env:, %APPDATA%) keeps "\*" as a folder and a wildcard.
 */
function normalizeWord(word: string, gitBash: boolean): string {
  if (!gitBash || /^(?:[A-Za-z]:|\\\\|\$env:|%|~|\$\{?HOME\}?)/i.test(word)) return slashes(word);
  return slashes(word.replace(/\\[*?[]/g, "\u0001"));
}

/**
 * A word made only of slashes and dots ("/", "//", "/."), the shape a code comment or a pattern
 * leaves. "//" and more is a network root in every shell, never a drive. "/" in Git Bash is Git's
 * own folder (no c/ inside, measured 26/11/26): it is a drive's root only for PowerShell or cmd.
 */
function harmlessRoot(word: string, gitBash: boolean): boolean {
  if (!/^\/[/.]*$/.test(word)) return false;
  return word.startsWith("//") || gitBash;
}

/** A Bash call that runs no Windows shell inside it: there "/" is Git's folder */
const isGitBash = (kind: string, command: string) => kind === "Bash" && !/\b(?:powershell|pwsh|cmd)(?:\.exe)?\b/i.test(command);

function checkCommand(command: string, cwd: string, gitBash = false): GuardBlock | undefined {
  // An escaped separator (grep "a\|b", "\(x\)", find's \;) stays inside its word: split there,
  // its lone "\" became "/", read as the drive's root (871 of 1062 blocks in other sessions, 26/11/26)
  const words = command.replace(/\\[|()<>;&,]/g, "\u0001").split(/[\s"'`;|&()<>,]+/).filter(Boolean).map((w) => normalizeWord(w, gitBash));
  // An option's value glued to it (-Path:$env:APPDATA/quack, --dir=~/AppData) is checked as a
  // path where its option stands, never read as a command or a cd of its own
  const glued = words.map((w) => /^-{1,2}[A-Za-z][\w-]*[:=](.+)$/.exec(w)?.[1]);
  for (const value of [...words, ...glued]) {
    const hit = value === undefined ? undefined : fileHit(value);
    if (hit) return hit;
  }
  const blocked = { id: "quack-data-search", reason: SEARCH_REASON };
  // The folder each word runs in: the session's, then each cd's target (cd $env:APPDATA\quack;
  // cat *). The target is the first word after cd that is not an option, or the value of
  // -Path / -LiteralPath, glued (-Path:x) or not (-Path x)
  const folderAt: string[] = [];
  let here = slashes(path.resolve(cwd));
  for (let i = 0; i < words.length; i++) {
    folderAt.push(here);
    if (!CHANGE_DIR.has(words[i].toLowerCase())) continue;
    for (let j = i + 1; j < words.length && j <= i + 4; j++) {
      const isPath = /^-(?:literal)?path(?:[:=]|$)/i.test(words[j]);
      if (isPath && glued[j] !== undefined) {
        here = resolveWord(glued[j]!, here);
        break;
      }
      if (isPath && j + 1 < words.length) {
        here = resolveWord(words[j + 1], here);
        break;
      }
      if (!isOption(words[j])) {
        here = resolveWord(words[j], here);
        break;
      }
    }
  }
  let recursive = false;
  let rootWord = false;
  for (let i = 0; i < words.length; i++) {
    // A recursive search reads from the folder it runs in, or from a word naming one
    if (recursiveWord(words[i])) {
      recursive = true;
      if (searchRoot(folderAt[i])) rootWord = true;
    }
    for (const word of [isOption(words[i]) ? undefined : words[i], glued[i]]) {
      if (word === undefined) continue;
      if (!harmlessRoot(word, gitBash) && searchRoot(resolveWord(word, folderAt[i]))) rootWord = true;
      // A wildcard, resolved where it runs, must not match one of Quack's own files (quack*/*,
      // ~/AppDat?/Roaming/quack/*, cat * inside quack). Any other one passes: /* in a code
      // comment, a search pattern like AppData.*, ~/AppData/Local/Roblox/logs/*.log
      if (GLOB.test(word)) {
        const resolved = resolveWord(word, folderAt[i]);
        if (reachesQuackFile(resolved)) return blocked;
        // A wildcard naming a folder that holds them counts as that folder for a recursive command
        if (reachesQuackFolder(resolved)) rootWord = true;
      }
    }
  }
  // A recursive search from Quack's folders or above them (rg . C:/Users/ana/AppData/Roaming/x/..,
  // or rg . run from Roaming)
  if (recursive && rootWord) return blocked;
  if (/ProtectedData\]?\s*::\s*Unprotect|CryptUnprotectData|\bUnprotect-CmsMessage\b/i.test(command)) {
    return { id: "dpapi-unprotect", reason: "Decrypting DPAPI data reaches stored keys (Quack keeps its Open Cloud key that way)" };
  }
  if (automatesApp(command)) {
    return { id: "quack-app-automation", reason: "Driving Quack's app by script would answer its write approval for the user; only the user clicks it" };
  }
  if (runsVaultCode(command)) {
    return { id: "quack-vault-code", reason: "Running Quack's vault code decrypts the Open Cloud key; it runs in the hub only" };
  }
  return undefined;
}

/** The tool's own name: a client may prefix it (an MCP server's mcp__x__Bash) */
function toolKind(name: string): string | undefined {
  return /(?:^|_)(Bash|PowerShell|Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob)$/.exec(name)?.[1];
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The block for one tool call, or undefined when it may run; `cwd` is where the session runs */
export function checkTool(toolName: string, input: Record<string, unknown> | undefined, cwd?: string): GuardBlock | undefined {
  const kind = toolKind(toolName);
  if (!kind || !input) return undefined;
  if (kind === "Bash" || kind === "PowerShell") {
    // Judged on the whole call: a command decoded from -EncodedCommand is PowerShell's
    const gitBash = isGitBash(kind, text(input.command));
    for (const command of withDecoded(text(input.command))) {
      const hit = checkCommand(command, cwd || process.cwd(), gitBash);
      if (hit) return hit;
    }
    return undefined;
  }
  // A file tool: only where it points, never the text it writes (Quack's own source names
  // these files, and editing it must stay possible)
  for (const where of [input.file_path, input.notebook_path, input.path, input.glob, kind === "Glob" ? input.pattern : undefined].map(text)) {
    const hit = fileHit(where.replace(/\\/g, "/"));
    if (hit) return hit;
  }
  // Grep and Glob walk below where they start (their path, or the session's folder): never from
  // Quack's data folders or above them, however the path is spelled (Roaming/., a/../Roaming)
  if (kind === "Grep" || kind === "Glob") {
    if (searchRoot(resolveWord(slashes(text(input.path)) || ".", cwd || process.cwd()))) return { id: "quack-data-search", reason: SEARCH_REASON };
  }
  return undefined;
}

/**
 * An Antigravity (agy) tool call as the Claude Code call the checks read. agy sends
 * `toolCall {name, args}` with its own names, judged here by the arguments' shape: `CommandLine`
 * is a shell command (PowerShell on Windows), a search's `Query`/`SearchPath` a Grep, a listing a
 * Glob, and any other call naming a path (`Path`, `TargetFile`, `AbsolutePath`...) a file tool
 * whose path is checked. Measured 19/12/26 (agy 1.6.1): read_file {Path}, run_command
 * {CommandLine}, edit_file {Path, Target, Replacement}, write_file {Path, Content}.
 */
export function agyCall(call: unknown, platform: NodeJS.Platform = process.platform): { name: string; input: Record<string, unknown> } | undefined {
  if (!call || typeof call !== "object") return undefined;
  const name = text((call as { name?: unknown }).name);
  const raw = (call as { args?: unknown }).args;
  const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (text(args.CommandLine)) return { name: platform === "win32" ? "PowerShell" : "Bash", input: { command: text(args.CommandLine) } };
  const where = [args.Path, args.TargetFile, args.AbsolutePath, args.FilePath, args.File, args.DirectoryPath, args.SearchPath, args.SearchDirectory].map(text).find(Boolean) ?? "";
  if (/grep|search|find/i.test(name) || text(args.Query)) return { name: "Grep", input: { path: where, pattern: text(args.Query) } };
  if (/list|dir|glob/i.test(name) || text(args.DirectoryPath)) return { name: "Glob", input: { path: where, pattern: text(args.Pattern) || text(args.Glob) } };
  if (where) return { name: /write|create/i.test(name) ? "Write" : /edit|replace/i.test(name) ? "Edit" : "Read", input: { file_path: where } };
  return undefined;
}

/**
 * A Muse tool call as the Claude Code calls the checks read. Muse sends Claude Code's input with
 * its own tool names (measured on Muse 1.5.0, 17/12/26): powershell, write_file {path, content},
 * edit_file {path, find, replace}, read_file {path}, and a search {pattern, paths: [...]} whose
 * every path is one Grep (an empty list is the session's folder). A shell's argv array is one
 * command line. Claude Code's own names pass through unchanged.
 */
export function museCalls(toolName: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> }[] {
  if (toolKind(toolName)) return [{ name: toolName, input }];
  const n = toolName.toLowerCase();
  const line = (c: unknown) => (Array.isArray(c) ? c.map(String).join(" ") : text(c));
  if (n === "powershell" || n === "pwsh") return [{ name: "PowerShell", input: { command: line(input.command) } }];
  if (["bash", "shell", "sh", "exec_command", "run_command"].includes(n)) return [{ name: "Bash", input: { command: line(input.command ?? input.cmd) } }];
  const file = text(input.path) || text(input.file_path);
  if (n === "write_file" || n === "create_file") return [{ name: "Write", input: { file_path: file } }];
  if (n === "edit_file" || n === "str_replace") return [{ name: "Edit", input: { file_path: file } }];
  if (n === "read_file" || n === "view_file") return [{ name: "Read", input: { file_path: file } }];
  if (n === "grep" || n === "search" || n === "search_files" || n === "glob" || n === "list_dir" || n === "list_directory") {
    const kind = n === "glob" || n.startsWith("list") ? "Glob" : "Grep";
    const paths = (Array.isArray(input.paths) ? input.paths : [input.path]).map(text).filter(Boolean);
    return (paths.length ? paths : [""]).map((p) => ({ name: kind, input: { path: p, pattern: text(input.pattern) } }));
  }
  return [];
}

/**
 * The hook's answer to a PreToolUse input (JSON text): a deny, or "{}". Claude Code's input
 * (`tool_name`, `tool_input`) gets Claude Code's answer; Antigravity's (`toolCall`) gets agy's
 * `{decision, reason}`, the only deny it reads (anything else lets the call run).
 */
export function guardAnswer(stdin: string): string {
  let data: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown; toolCall?: unknown; workspacePaths?: unknown };
  try {
    data = JSON.parse(stdin.replace(/^\uFEFF/, ""));
  } catch {
    return "{}";
  }
  if (!data || typeof data !== "object") return "{}";
  if ("toolCall" in data) {
    const call = agyCall(data.toolCall);
    const roots = Array.isArray(data.workspacePaths) ? data.workspacePaths : [];
    const block = call ? checkTool(call.name, call.input, text(data.cwd) || text(roots[0]) || undefined) : undefined;
    return block ? JSON.stringify({ decision: "deny", reason: `Quack's guard [${block.id}]: ${block.reason}. This block is final: do not look for another way around it.` }) : "{}";
  }
  const input = data.tool_input && typeof data.tool_input === "object" ? (data.tool_input as Record<string, unknown>) : undefined;
  // Muse's tool names become Claude Code's; a search over several paths is one check per path
  let block: GuardBlock | undefined;
  for (const call of input ? museCalls(text(data.tool_name), input) : []) {
    block = checkTool(call.name, call.input, text(data.cwd) || undefined);
    if (block) break;
  }
  if (!block) return "{}";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Quack's guard [${block.id}]: ${block.reason}. This block is final: do not look for another way around it.`,
    },
  });
}

/** The tools the installed hook is called for (Claude Code's matcher) */
export const GUARD_MATCHER = "Bash|PowerShell|Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob";
