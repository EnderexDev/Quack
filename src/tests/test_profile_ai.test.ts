import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectClients, listClients, TEST_PROFILE_CLIENTS } from "../control/connect.js";
import { flavorInfo } from "../control/hubClient.js";
import { runControl } from "../control/commands.js";
import { HubClient } from "../control/hubClient.js";
import { detectAi } from "../merge/ai.js";
import { defaultConfig } from "../config.js";
import { testProfile } from "../testProfile.js";
import { removeDir } from "./removeDir.js";

// 04/12/26: a harness run's hub and its `ai_clients` ran the owner's real `claude auth status`,
// `codex login status` and `claude mcp get` (only APPDATA is the profile's): the Connect to AI
// dialog sat on "Looking..." for 15 s and node processes were left behind. A test profile now gets
// fixed answers from inside it; without one, the real CLIs run exactly as before.

/** A fake claude and codex that write a marker when run, and answer as logged in and connected */
function fakeClis(dir: string) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const marker = path.join(dir, "ran.txt");
  fs.writeFileSync(path.join(bin, "fake.mjs"), `
    import fs from "node:fs";
    fs.appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "\\n");
    process.stdout.write(JSON.stringify({ loggedIn: true }));
  `);
  for (const kind of ["claude", "codex"]) fs.writeFileSync(path.join(bin, `${kind}.cmd`), `@node "%~dp0fake.mjs" ${kind} %*\r\n`);
  return { claudeBin: path.join(bin, "claude.cmd"), codexBin: path.join(bin, "codex.cmd"), ran: () => (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim().split(/\r?\n/) : []), reset: () => fs.rmSync(marker, { force: true }) };
}

function tempDir(name: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `quack-${name}-`));
}

test("a test profile is read from QUACK_TEST_PROFILE, and unusable is never unset", () => {
  const dir = tempDir("tp");
  try {
    assert.equal(testProfile({}), null);
    assert.equal(testProfile({ QUACK_TEST_PROFILE: "" }), null);
    assert.deepEqual(testProfile({ QUACK_TEST_PROFILE: dir }), { root: dir });
    for (const bad of ["relative\\folder", path.join(dir, "missing"), `${dir}${path.sep}..${path.sep}${path.basename(dir)}`, path.join(dir, "file.txt")]) {
      if (bad.endsWith("file.txt")) fs.writeFileSync(bad, "");
      const found = testProfile({ QUACK_TEST_PROFILE: bad });
      assert.ok(found && "problem" in found, `${bad} is a problem, not the normal path`);
    }
  } finally {
    removeDir(dir);
  }
});

test("the hub's AI detection runs the real CLIs only outside a test profile", { skip: process.platform !== "win32" && "the fakes are .cmd" }, async () => {
  const dir = tempDir("tp-detect");
  try {
    const cli = fakeClis(dir);
    const settings = { ...defaultConfig.merge, claudeBin: cli.claudeBin, codexBin: cli.codexBin };
    // Unset: the user's path, unchanged: both CLIs asked, both logged in
    const real = await detectAi(settings, {});
    assert.deepEqual([real.claude.installed, real.claude.loggedIn, real.codex.installed, real.codex.loggedIn], [true, true, true, true]);
    assert.deepEqual(cli.ran().sort(), ["claude auth status", "codex login status"]);
    cli.reset();
    // A test profile: nothing runs, nothing is usable (no merge of a test run reaches an AI)
    const profile = path.join(dir, "profile");
    fs.mkdirSync(profile);
    const fixed = await detectAi(settings, { QUACK_TEST_PROFILE: profile });
    assert.deepEqual(cli.ran(), []);
    assert.deepEqual([fixed.claude.installed, fixed.claude.loggedIn, fixed.codex.installed, fixed.codex.loggedIn], [false, false, false, false]);
    assert.match(fixed.claude.problem ?? "", /test profile/);
    // Set but unusable: nothing runs either
    const broken = await detectAi(settings, { QUACK_TEST_PROFILE: path.join(dir, "missing") });
    assert.deepEqual(cli.ran(), []);
    assert.equal(broken.claude.installed, false);
    assert.match(broken.codex.problem ?? "", /does not exist/);
  } finally {
    removeDir(dir);
  }
});

test("ai-clients answers from the test profile, read on every call, and never connects", { skip: process.platform !== "win32" && "the fakes are .cmd" }, async () => {
  const dir = tempDir("tp-clients");
  try {
    const cli = fakeClis(dir);
    const home = path.join(dir, "home");
    fs.mkdirSync(home);
    const info = flavorInfo("dev");
    const server = { command: process.execPath, args: ["cli.mjs", "mcp"] };
    // Unset: the real path asks each client (`mcp get`)
    const real = await listClients(info, { home, claudeBin: cli.claudeBin, codexBin: cli.codexBin, env: {} });
    assert.ok(cli.ran().some((l) => l.startsWith("claude mcp get")), "the real path ran the CLI");
    assert.equal(real.find((c) => c.id === "claude")?.installed, true);
    cli.reset();

    const profile = path.join(dir, "profile");
    fs.mkdirSync(profile);
    const env = { home, claudeBin: cli.claudeBin, codexBin: cli.codexBin, env: { QUACK_TEST_PROFILE: profile } };
    // No file: one client per kind, none installed
    assert.deepEqual(await listClients(info, env), TEST_PROFILE_CLIENTS);
    // The harness's file, read again on the next call
    const states = [
      [{ client: "claude", id: "claude", label: "Claude Code", installed: true, connected: true, guarded: true, reviewed: true, rule: "current" },
        { client: "cursor", id: "cursor", label: "Grok Build (formerly Cursor)", installed: false, connected: false },
        { client: "codex", id: "codex", label: "Codex", installed: true, connected: false, rule: "missing" }],
      [{ client: "claude", id: "claude", label: "Claude Code", installed: true, connected: true, rule: "outdated", problem: "a problem" }],
    ];
    for (const state of states) {
      fs.writeFileSync(path.join(profile, "ai-clients.json"), JSON.stringify(state));
      assert.deepEqual(await listClients(info, env), state);
    }
    // The command the app runs gives the same, as JSON
    const out: string[] = [];
    const code = await runControl(["--json", "ai-clients"], {
      info, client: new HubClient(1), out: (l) => out.push(l), err: (l) => out.push(l),
      confirm: async () => false, interactive: false, color: false, cwd: home, openUri: async () => {}, server, clients: env,
    });
    assert.deepEqual(JSON.parse(out.join("\n")).clients, states[1]);
    assert.equal(code, 1, "a client's problem still makes the exit 1, as on the real path");
    // A file that is not a list of clients, and an unusable profile, are errors
    fs.writeFileSync(path.join(profile, "ai-clients.json"), JSON.stringify({ clients: [] }));
    await assert.rejects(listClients(info, env), /not a list of AI clients/);
    await assert.rejects(listClients(info, { ...env, env: { QUACK_TEST_PROFILE: path.join(dir, "missing") } }), /does not exist/);
    // Connecting writes into the real clients' folders: refused
    await assert.rejects(connectClients(info, server, env, ["claude"], true), /not in a test profile/);
    assert.deepEqual(cli.ran(), [], "no CLI ran in the test profile");
  } finally {
    removeDir(dir);
  }
});
