import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectClients, installGuard, installRule, listClients, type ClientsEnv, type ServerCommand } from "../control/connect.js";
import { flavorInfo } from "../control/hubClient.js";
import { instructions, rule } from "../control/rule.js";
import { removeDir } from "./removeDir.js";

// Connect to AI on the computers of people who are not its author (23/12/26): their instruction
// files, their configs, the way their AIs are installed. Every home here is a temporary folder.
const info = flavorInfo("official");
const current = rule(info).text;
const older = current.replace(/<!-- quack-rule [0-9a-f]{8} -->/, "<!-- quack-rule 00000000 -->").replace("## The test cycle", "## An older heading");
const here = path.dirname(fileURLToPath(import.meta.url));

async function inHome(use: (home: string) => void | Promise<void>): Promise<void> {
  // The accented folder sits inside a plain one: Node 24.12's rmSync leaves a path with an accent in place, silently
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-connect-"));
  const home = path.join(root, "José da Silva");
  fs.mkdirSync(home);
  try {
    await use(home);
  } finally {
    await removeDir(root);
  }
}

const envOf = (home: string): ClientsEnv => ({ home, claudeBin: "quack-no-such-claude", codexBin: "quack-no-such-codex", museBin: path.join(home, "no-such-muse.exe"), env: {} });
const serverIn = (home: string): ServerCommand => ({
  command: process.execPath,
  args: [path.join(home, "cli.mjs"), "--flavor", "official", "mcp"],
  guard: { command: process.execPath, args: [path.join(here, "..", "control", "guardMain.js")] },
  review: { command: process.execPath, args: [path.join(home, "review.mjs")], port: 9 },
});
const put = (file: string, body: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

test("the rule leaves the user's bytes as they were: LF, CRLF, no final newline, a BOM, accents, and a second connect changes nothing", () => inHome((home) => {
  const text = "# Minhas regras\n\nNão apague: coração, 日本, 🦆.\n- fim";
  let n = 0;
  for (const [client, name] of [["claude", "CLAUDE.md"], ["codex", "AGENTS.md"]] as const) {
    for (const crlf of [false, true]) for (const tail of ["", "\n", "\n\n"]) for (const bom of ["", "\uFEFF"]) {
      const before = Buffer.from(bom + (crlf ? (text + tail).replace(/\n/g, "\r\n") : text + tail), "utf8");
      const file = put(path.join(home, String(n++), name), before);
      installRule(path.dirname(file), client, info);
      const once = fs.readFileSync(file);
      assert.ok(once.subarray(0, before.length).equals(before), `${name} crlf=${crlf} tail=${tail.length} bom=${bom.length}`);
      assert.ok(once.toString("utf8").replace(/\r\n/g, "\n").includes(current));
      installRule(path.dirname(file), client, info);
      assert.ok(fs.readFileSync(file).equals(once), "a second connect changes nothing");
    }
  }
}));

test("a rule block with a marker missing never takes the user's text with it, however many times Connect runs", () => inHome((home) => {
  const cases: [string, string, string[]][] = [
    ["the end marker is gone", "BEFORE\n<!-- quack-rule 00000000 -->\nold rule\n\nTHE USER'S TEXT\n", ["BEFORE", "THE USER'S TEXT"]],
    ["the start marker is gone", "BEFORE\nold rule\n<!-- /quack-rule -->\nTHE USER'S TEXT\n", ["BEFORE", "THE USER'S TEXT"]],
    ["the end comes before the start", "BEFORE\n<!-- /quack-rule -->\nMIDDLE\n<!-- quack-rule 00000000 -->\nAFTER\n", ["BEFORE", "MIDDLE", "AFTER"]],
    ["a start alone, then a whole older block", `BEFORE\n<!-- quack-rule 00000000 -->\nTHE USER'S TEXT\n${older}\nAFTER\n`, ["BEFORE", "THE USER'S TEXT", "AFTER"]],
  ];
  for (const [i, [name, body, kept]] of cases.entries()) {
    const file = put(path.join(home, String(i), "CLAUDE.md"), body);
    installRule(path.dirname(file), "claude", info);
    const once = fs.readFileSync(file, "utf8");
    installRule(path.dirname(file), "claude", info);
    const twice = fs.readFileSync(file, "utf8");
    for (const words of kept) assert.ok(twice.includes(words), `${name}: "${words}" is still there`);
    assert.equal(twice, once, `${name}: the second connect changes nothing`);
    assert.equal(twice.split(current).length, 2, `${name}: the current rule, once`);
    assert.ok(!twice.includes("An older heading"), `${name}: the whole older block was replaced`);
  }
}));

test("an instructions file that is not UTF-8 is refused by name and left as it was", () => inHome((home) => {
  const cp1252 = Buffer.from("# Regras\nN\xe3o apague: a\xe7\xe3o\n", "latin1");
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# Regras\r\nação\r\n", "utf16le")]);
  const withBlock = Buffer.concat([Buffer.from("a\xe7\xe3o\n", "latin1"), Buffer.from(`${older}\n`)]);
  for (const [i, body] of [cp1252, utf16, withBlock].entries()) {
    const file = put(path.join(home, String(i), "CLAUDE.md"), body);
    assert.throws(() => installRule(path.dirname(file), "claude", info), (e: Error) => e.message.includes(file) && /UTF-8/.test(e.message));
    assert.ok(fs.readFileSync(file).equals(body));
  }
}));

test("Codex reads AGENTS.override.md instead of AGENTS.md when it has text: the rule goes where Codex reads", () => inHome((home) => {
  const dir = path.join(home, ".codex");
  const main = put(path.join(dir, "AGENTS.md"), `mine\n${current}\n`);
  const override = put(path.join(dir, "AGENTS.override.md"), "# Override\n");
  installRule(dir, "codex", info);
  assert.equal(fs.readFileSync(override, "utf8"), `# Override\n\n${current}\n`);
  assert.equal(fs.readFileSync(main, "utf8"), `mine\n${current}\n`, "the file Codex skips stays as it was");
  // An empty override is skipped by Codex, so AGENTS.md is the one
  fs.writeFileSync(override, "\n");
  fs.writeFileSync(main, "mine\n");
  installRule(dir, "codex", info);
  assert.equal(fs.readFileSync(override, "utf8"), "\n");
  assert.equal(fs.readFileSync(main, "utf8"), `mine\n\n${current}\n`);
}));

/** What Claude Code runs a hook's command in on Windows: Git Bash, PowerShell when Git is not there, cmd.exe before 2.1.47 */
const SHELLS: [string, string, string[]][] = process.platform !== "win32" ? [["sh", "/bin/sh", ["-c"]]] : [
  ["Git Bash", path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"), ["-c"]],
  ["Windows PowerShell", path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command"]],
  ["cmd.exe", process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c"]],
];
const inShell = ([name, exe, args]: (typeof SHELLS)[number], line: string, input: string) => {
  // cmd.exe takes its command as Node's `shell: true` passes it: one pair of quotes around it, nothing escaped
  const cmd = name === "cmd.exe";
  return spawnSync(exe, [...args, cmd ? `"${line}"` : line], { input, encoding: "utf8", timeout: 30_000, windowsVerbatimArguments: cmd });
};

test("Claude Code's hooks run in Git Bash, in PowerShell and in cmd.exe: the real guard refuses, the exit code comes through", { timeout: 120_000 }, () => inHome((home) => {
  // A folder with an accent, a space and an & in it, as a Windows user name can have
  const dir = path.join(home, "Tom & Ana");
  put(path.join(dir, "guard.mjs"), `import ${JSON.stringify(pathToFileURL(path.join(here, "..", "control", "guardMain.js")).href)};\n`);
  put(path.join(dir, "exit.mjs"), "process.stdin.resume().on('end', () => process.exit(Number(process.argv[2])));\n");
  const file = path.join(home, ".claude", "settings.json");
  const line = (script: string, ...rest: string[]) => {
    installGuard(file, "quack", { command: process.execPath, args: [path.join(dir, script), ...rest] });
    return JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse[0].hooks[0].command as string;
  };
  const call = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });
  const guard = line("guard.mjs");
  const exit2 = line("exit.mjs", "2");
  const gone = line("gone.mjs");
  for (const shell of SHELLS) {
    const refused = inShell(shell, guard, call(`type open-cloud${".key"} # ação 🦆`));
    assert.equal(refused.status, 0, `${shell[0]}: ${refused.stderr}`);
    assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision, "deny", shell[0]);
    const passed = inShell(shell, guard, call("echo hi"));
    assert.deepEqual([passed.status, JSON.parse(passed.stdout)], [0, {}], shell[0]);
    assert.equal(inShell(shell, exit2, "{}").status, 2, `${shell[0]}: an exit code of 2 blocks, so it must arrive`);
    assert.equal(inShell(shell, gone, "{}").status, 1, `${shell[0]}: a guard that is not there is a failure, not a pass`);
  }
}));

test("an older hook of Quack's keeps running, asks for a connect and is replaced once, whatever form it had", () => inHome(async (home) => {
  const file = path.join(home, ".claude", "settings.json");
  const server = serverIn(home);
  const quoted = [server.guard!.command, ...server.guard!.args].map((p) => `"${p.replace(/\\/g, "/")}"`).join(" ");
  const asLine = (name: string) => ({ matcher: "Bash", hooks: [{ type: "command", command: `${quoted} --quack-guard ${name}`, timeout: 10 }] });
  const asArgs = { matcher: "Bash", hooks: [{ type: "command", command: server.guard!.command, args: [...server.guard!.args, "--quack-guard", "quack"] }] };
  const mine = { matcher: "Bash", hooks: [{ type: "command", command: "mine" }] };
  const guarded = async () => (await listClients(info, { ...envOf(home), claudeBin: process.execPath })).find((c) => c.id === "claude")!.guarded;
  // The line up to 1.0.66 still refuses in the shell it was written for
  const refused = inShell(SHELLS[0], asLine("quack").hooks[0].command, JSON.stringify({ tool_name: "Bash", tool_input: { command: `type open-cloud${".key"}` } }));
  assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision, "deny");
  for (const old of [asLine("quack"), asArgs]) {
    put(file, JSON.stringify({ hooks: { PreToolUse: [mine, old, asLine("quack-dev")] } }));
    // Off Windows the line has always been this one
    assert.equal(await guarded(), process.platform !== "win32" && old !== asArgs, "asks for a new connect");
    installGuard(file, "quack", server.guard!);
    installGuard(file, "quack", server.guard!);
    const entries = JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse;
    assert.deepEqual(entries.slice(0, 2), [mine, asLine("quack-dev")], "the others stay");
    assert.equal(entries.length, 3);
    assert.equal(entries[2].hooks[0].args, undefined);
    assert.equal(await guarded(), true);
  }
}));

test("a file holding the rule more than once keeps one, the current, and every byte between them", () => inHome(async (home) => {
  const status = async () => (await listClients(info, { ...envOf(home), claudeBin: process.execPath })).find((c) => c.id === "claude")!.rule;
  for (const crlf of [false, true]) for (const [first, second] of [[older, older], [current, older], [older, current], [current, current]]) {
    const eol = (s: string) => (crlf ? s.replace(/\n/g, "\r\n") : s);
    const file = put(path.join(home, ".claude", "CLAUDE.md"), eol(`TOP\n${first}\n\nMIDDLE ação\n${second}\nEND`));
    assert.equal(await status(), "outdated");
    installRule(path.dirname(file), "claude", info);
    assert.equal(fs.readFileSync(file, "utf8"), eol(`TOP\n${current}\n\nMIDDLE ação\n\nEND`));
    assert.equal(await status(), "current");
  }
}));

test("a config with a BOM or no text is read, a broken one is named and left alone", () => inHome(async (home) => {
  const file = path.join(home, ".cursor", "mcp.json");
  const cursor = async () => (await connectClients(info, serverIn(home), envOf(home), ["cursor"], true)).find((c) => c.id === "cursor")!;
  put(file, `\uFEFF${JSON.stringify({ mcpServers: { mine: { command: "x" } } })}`);
  put(path.join(home, ".cursor", "hooks.json"), "");
  let state = await cursor();
  assert.deepEqual([state.connected, state.reviewed, state.problem], [true, true, undefined]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers), ["mine", "quack"]);
  for (const body of ["{ broken", `// a comment\n{}`]) {
    fs.writeFileSync(file, body);
    state = await cursor();
    assert.ok(state.problem?.includes(file) && /JSON/.test(state.problem), state.problem);
    assert.equal(fs.readFileSync(file, "utf8"), body);
  }
  // Claude Code's settings.json, the same reading
  const settings = put(path.join(home, "settings.json"), `\uFEFF${JSON.stringify({ model: "x" })}`);
  installGuard(settings, "quack", serverIn(home).guard!);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).model, "x");
}));

test("only the AIs that are there count: Gemini CLI's ~/.gemini is not Antigravity, and Muse's folder without its command says so", () => inHome(async (home) => {
  put(path.join(home, ".gemini", "settings.json"), "{}");
  const agy = async () => (await listClients(info, envOf(home))).find((c) => c.id === "antigravity")!.installed;
  assert.equal(await agy(), false);
  await connectClients(info, serverIn(home), envOf(home));
  assert.deepEqual(fs.readdirSync(path.join(home, ".gemini")), ["settings.json"], "nothing is made for an AI that is not there");
  fs.mkdirSync(path.join(home, ".gemini", "antigravity"));
  assert.equal(await agy(), true, "used, with no config folder yet");

  fs.mkdirSync(path.join(home, ".config", "muse"), { recursive: true });
  const muse = (await connectClients(info, serverIn(home), envOf(home), ["muse"], true)).find((c) => c.id === "muse")!;
  assert.match(muse.problem ?? "", /Muse Code's command was not found/);
}));

test("Claude Code installed by its own installer is found when ~/.local/bin is not on PATH", { skip: process.platform !== "win32", timeout: 60000 }, () => inHome((home) => {
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  // Any program answers for it here: `mcp get` then exits non-zero, which reads as installed, not connected
  try { fs.linkSync(fs.realpathSync(process.execPath), path.join(bin, "claude.exe")); } catch { fs.copyFileSync(process.execPath, path.join(bin, "claude.exe")); }
  const ran = spawnSync(process.execPath, [path.join(here, "..", "control", "main.js"), "--flavor", "dev", "ai-clients", "--json"], {
    encoding: "utf8",
    timeout: 45_000,
    env: { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, PATH: `${process.env.SystemRoot}\\System32`, USERPROFILE: home, APPDATA: path.join(home, "r"), LOCALAPPDATA: path.join(home, "l"), TEMP: os.tmpdir() },
  });
  assert.equal(ran.status, 0, ran.stderr);
  const claude = JSON.parse(ran.stdout).clients.find((c: any) => c.id === "claude");
  assert.deepEqual([claude.installed, claude.connected], [true, false], ran.stderr);
}));

test("the rule names its version in text an AI sees, and the MCP's pointer asks about that", () => {
  // Claude Code strips HTML comments from CLAUDE.md: a version only in the marker was never seen,
  // and the AI told the user to click Connect to AI right after they had
  for (const flavor of ["official", "dev"] as const) {
    const { text, version } = rule(flavorInfo(flavor));
    assert.ok(text.replace(/<!--[\s\S]*?-->/g, "").includes(`version ${version}`), flavor);
    assert.doesNotMatch(instructions(flavorInfo(flavor)), /"quack(dev)?-rule" block/);
  }
});

test("app: an AI that connected with a problem is not reported as done", async () => {
  const ui = path.join(here, "..", "..", "app", "ui");
  const { connectOutcome } = await import(pathToFileURL(path.join(ui, "aiview.js")).href);
  const clients = [
    { id: "claude", label: "Claude Code", connected: true, problem: "CLAUDE.md is locked" },
    { id: "codex", label: "Codex", connected: true },
    { id: "cursor", label: "Grok Build", connected: true },
  ];
  const { done, problem } = connectOutcome({ clients, only: ["claude", "codex"] });
  assert.deepEqual(done.map((c: any) => c.id), ["codex"], "ticked now, and with no problem");
  assert.equal(problem, "Claude Code: CLAUDE.md is locked");
  assert.equal(connectOutcome({ clients, only: ["codex"] }).problem, null);
  const main = fs.readFileSync(path.join(ui, "main.js"), "utf8");
  assert.equal(main.split("connectOutcome(result)").length, 4, "Settings, the rule's notice and the first-run tour all read it");
});
