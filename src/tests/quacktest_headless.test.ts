import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runTestCommand } from "../quacktest/command.js";
import { findHeadlessStudio, signedIn } from "../quacktest/headless/find.js";
import { classify, drivesNetwork, executeHeadless, located, type HeadlessOptions } from "../quacktest/headless/run.js";
import { CAPS, KEEP_FREE, NEEDS, placeSize, realSystem, Slots, type SlotSystem } from "../quacktest/headless/slots.js";
import { inputCalls, luaString } from "../quacktest/headless/studio.js";
import { engine } from "../quacktest/lune.js";
import { reportFailed, reportText } from "../quacktest/report.js";

/**
 * `quack test --headless` with no Studio: a fake Studio and a fake StudioMCP.exe, both real
 * processes, so ending them, losing them and cleaning up after them is tested for real.
 *
 * The fake Studio registers itself in a folder and stays open. The fake MCP server lists that folder,
 * and plays the runner's part (runtime/headless-runner.luau) from the text of the specs in the copy:
 * a test's name says what it does ("fails", "hangs", "kills Studio"...). As with the real one, a
 * call to a Studio that died is never answered.
 */
const made: string[] = [];
const tmp = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `quack-headless-${name}-`));
  made.push(dir);
  return dir;
};
// Quack Test's own cache for these tests, never the user's
process.env.QUACK_TEST_CACHE = tmp("cache");
process.on("exit", () => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // held a moment longer: only a temporary folder
    }
  }
});

const FAKE_STUDIO = `
import fs from "node:fs"; import path from "node:path";
const dir = process.argv[2], file = process.argv[process.argv.indexOf("-localPlaceFile") + 1];
if (!process.argv.includes("--headless")) process.exit(9);
const flags = fs.existsSync(dir + "/flags") ? fs.readFileSync(dir + "/flags", "utf8") : "";
fs.appendFileSync(dir + "/launched", path.basename(file) + "\\n");
if (flags.includes("signed out")) { const logs = process.env.LOCALAPPDATA + "/Roblox/logs"; fs.mkdirSync(logs, { recursive: true }); fs.writeFileSync(logs + "/1_Studio_" + process.pid + "_last.log", file + " --headless\\nAuthenticated : NO\\nSecure Storage read failed with message: 0x490\\n"); }
if (flags.includes("dies at launch")) process.exit(3);
if (!flags.includes("never lists")) fs.writeFileSync(dir + "/studio-" + process.pid + ".json", JSON.stringify({ id: "S" + process.pid, pid: process.pid, file: path.basename(file), full: file, headless: true, mode: "Edit" }));
setInterval(() => { if (fs.existsSync(dir + "/close-" + process.pid)) process.exit(0); }, 20);
`;

const FAKE_MCP = `
import fs from "node:fs";
const dir = process.argv[2];
const flags = () => fs.existsSync(dir + "/flags") ? fs.readFileSync(dir + "/flags", "utf8") : "";
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const studios = () => fs.readdirSync(dir).filter((f) => f.startsWith("studio-")).map((f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"))).filter((s) => alive(s.pid));
const tests = JSON.parse(fs.readFileSync(dir + "/tests.json", "utf8"));
const running = new Map();
const answer = (id, text, isError = false) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError } }) + "\\n");
let buffer = "";
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (d) => { buffer += d; let i; while ((i = buffer.indexOf("\\n")) >= 0) { const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); if (m.id !== undefined) handle(m); } });
function handle(m) {
  if (m.method === "initialize") return answer(m.id, "");
  const { name, arguments: a } = m.params;
  if (name === "list_roblox_studios") return answer(m.id, JSON.stringify({ studios: [{ id: "user", file: "mine.rbxl", mode: "Edit" }, ...studios()] }));
  fs.appendFileSync(dir + "/calls", JSON.stringify({ name, ...a }) + "\\n");
  const s = studios().find((x) => x.id === a.studio_id);
  if (!s) return; // dead: no answer, ever
  if (name === "start_stop_play") { if (flags().includes(a.is_start ? "never plays" : "never stops")) return; return answer(m.id, "ok"); }
  if (name === "close_place") { if (!flags().includes("never closes")) fs.writeFileSync(dir + "/close-" + s.pid, ""); return; }
  if (name !== "execute_luau") return answer(m.id, "ok");
  if (a.datamodel_type === "Edit") return answer(m.id, flags().includes("http on") ? "0|0|true" : "0|0|false");
  const r = JSON.parse(/Invoke\\(\\[=*\\[(.*)\\]=*\\]\\)$/s.exec(a.code)[1]);
  const say = (o) => answer(m.id, JSON.stringify(o));
  if (r.op === "ready") return say({ client: true });
  if (r.op === "list") return say({ names: tests[r.parts.join("/")] });
  if (r.op === "sent") return say({});
  if (r.op === "start") { running.set(s.id, { name: r.name, typed: false }); return say({ id: 1 }); }
  const t = running.get(s.id);
  if (t.name.includes("hangs")) return;
  if (t.name.includes("freezes")) return answer(m.id, "sabuiltin_Assistant.rbxm.Tools.ExecuteLuauTool:285: Script execution timed out after 16 seconds", true);
  if (t.name.includes("kills Studio")) return process.kill(s.pid, "SIGKILL");
  if (t.name.includes("types") && !t.typed) { t.typed = true; return say({ type: "input", id: 1, kind: "type", text: "hello", key: "Return" }); }
  const result = () => t.name.includes("times out") ? { failure: { message: "timed out after 1 s", timeout: true, traceback: "" } }
    : t.name.includes("fails") ? { failure: { message: "expected 1 (number) to be 2 (number)", expect: true, traceback: "ReplicatedStorage.QuackHeadless.Expect:47 function check\\nReplicatedStorage.QuackHeadless.Tests." + r0(t) + ":4\\nReplicatedStorage.QuackHeadless.Runner:9" } } : {};
  const r0 = () => "ASpec";
  setTimeout(() => say({ type: "result", output: [], ms: 1, ...result() }), t.name.includes("slow") ? 400 : 5);
}
`;

interface Fake {
  dir: string;
  root: string;
  options: HeadlessOptions;
  flag(text: string): void;
  calls(): any[];
  launched(): string[];
  studiosAlive(): Promise<number>;
  /** The same by pid alone, cheap enough to sample every few ms; a pid once seen dead stays dead, whoever takes it */
  pidsAlive(): number;
}

/** A project, its base place and the fake programs */
function fake(tests: Record<string, string[]>, o: { source?: string; system?: Partial<SlotSystem>; slotsDir?: string; replication?: string; twins?: boolean } = {}): Fake {
  const dir = tmp("fake");
  const root = tmp("project");
  fs.writeFileSync(path.join(dir, "studio.mjs"), FAKE_STUDIO);
  fs.writeFileSync(path.join(dir, "mcp.mjs"), FAKE_MCP);
  fs.writeFileSync(path.join(dir, "tests.json"), JSON.stringify(tests));
  fs.mkdirSync(path.join(root, "sync", "ReplicatedStorage"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(path.join(root, "sync", "ReplicatedStorage", "M.luau"), o.source ?? "return 1");
  for (const name of Object.keys(tests)) fs.writeFileSync(path.join(root, "tests", `${name}.luau`), `local T = require("@quack/test")\nreturn {}`);
  const base = basePlace(root, o.replication, o.twins);
  const node = process.execPath;
  const dead = new Set<number>();
  const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n") : []);
  return {
    dir,
    root,
    options: {
      root,
      base,
      testTimeout: 1,
      programs: { studio: [node, path.join(dir, "studio.mjs"), dir], mcp: [node, path.join(dir, "mcp.mjs"), dir] },
      system: { ...realSystem, freeMemory: () => 64 * 1024 ** 3, ...o.system },
      limits: { launch: 5000, playStart: 5000, ready: 5000, stop: 5000, close: 5000, grace: 300 },
      slotsDir: o.slotsDir ?? path.join(dir, "slots"),
      copiesDir: path.join(dir, "copies"),
      // a fake Studio writes no log to read its sign-in from
      pastSignIn: async () => {},
    },
    flag: (text) => fs.writeFileSync(path.join(dir, "flags"), text),
    calls: () => read("calls").map((l) => JSON.parse(l)),
    launched: () => read("launched"),
    pidsAlive: () =>
      fs.readdirSync(dir).filter((file) => {
        const pid = Number(/^studio-(\d+)\.json$/.exec(file)?.[1]);
        if (!pid || dead.has(pid)) return false;
        if (!realSystem.alive(pid)) dead.add(pid);
        return !dead.has(pid);
      }).length,
    // by command line too: Windows gives a dead Studio's pid to any new process, and the suite starts hundreds
    studiosAlive: async () => {
      let alive = 0;
      for (const file of fs.readdirSync(dir)) {
        const pid = Number(/^studio-(\d+)\.json$/.exec(file)?.[1]);
        if (!pid || !realSystem.alive(pid)) continue;
        if (process.platform !== "win32" || (await realSystem.commandLine(pid)).includes(dir)) alive++;
      }
      return alive;
    },
  };
}

/** A small .rbxl with HTTP on and, when given, NextGenerationReplication; made by Lune as the runner's copies are */
function basePlace(root: string, replication?: string, twins = false): string {
  const file = path.join(root, "base.rbxl");
  const script = path.join(root, "make.luau");
  fs.writeFileSync(
    script,
    `local fs, roblox = require("@lune/fs"), require("@lune/roblox")
local g = roblox.Instance.new("DataModel")
g:GetService("HttpService").HttpEnabled = true
local w = g:GetService("Workspace")
${replication ? `w.NextGenerationReplication = roblox.Enum.RolloutState.${replication}` : ""}
local old = roblox.Instance.new("ModuleScript") old.Name = "M" old.Source = "return 'old'" old.Parent = g:GetService("ReplicatedStorage")
local gone = roblox.Instance.new("ModuleScript") gone.Name = "Gone" gone.Source = "return 'gone'" gone.Parent = g:GetService("ReplicatedStorage")
${twins ? `for _, class in { "Script", "ModuleScript" } do local d = roblox.Instance.new(class) d.Name = "Dup" d.Source = class d.Parent = g:GetService("ReplicatedStorage") end
local old = roblox.Instance.new("ModuleScript") old.Name = "Old" old.Source = "return 'old'" old.Parent = g:GetService("ServerStorage")` : ""}
fs.writeFile("base.rbxl", roblox.serializePlace(g))`,
  );
  execFileSync(engine()!.exe, ["run", script], { cwd: root });
  return file;
}

/** What a copy holds, read back by Lune */
function readCopy(file: string): any {
  const script = path.join(path.dirname(file), "read.luau");
  fs.writeFileSync(
    script,
    `local fs, roblox, serde = require("@lune/fs"), require("@lune/roblox"), require("@lune/serde")
local g = roblox.deserializePlace(fs.readFile("${path.basename(file)}"))
local out = { off = {}, sources = {}, http = g:GetService("HttpService").HttpEnabled, ngr = tostring(g:GetService("Workspace").NextGenerationReplication) }
for _, d in g:GetDescendants() do if d.ClassName == "ModuleScript" or d.ClassName == "Script" or d.ClassName == "LocalScript" then out.sources[d:GetFullName()] = d.Source if d.ClassName ~= "ModuleScript" then out.off[d:GetFullName()] = d.Disabled == true end end end
out.parents, out.dups = {}, {}
for _, d in g:GetService("ReplicatedStorage"):GetChildren() do if d.Name == "Dup" then table.insert(out.dups, d.ClassName .. " " .. d.Source) end end
for _, n in { "A", "B", "C", "Kid", "Deep" } do local d = g:GetService("ReplicatedStorage"):FindFirstChild(n, true) if d then
  local kids = {} for _, k in d.Parent:GetChildren() do table.insert(kids, k.Name) end
  out.parents[n] = d.Parent.ClassName .. " " .. d.Parent.Name .. ": " .. table.concat(kids, ",") end end
print(serde.encode("json", out))`,
  );
  return JSON.parse(execFileSync(engine()!.exe, ["run", script], { cwd: path.dirname(file), encoding: "utf8" }));
}

const statuses = (r: Awaited<ReturnType<typeof executeHeadless>>) => Object.fromEntries(r.rows.map((x) => [x.test ?? x.spec, x.status]));
const noLune = () => (engine() ? undefined : "no Lune: node scripts/fetch-lune.mjs");
const slotsHeld = (f: Fake) => JSON.parse(fs.readFileSync(path.join(f.options.slotsDir!, "slots.json"), "utf8")).length;
const copiesLeft = (f: Fake) => (fs.existsSync(f.options.copiesDir!) ? fs.readdirSync(f.options.copiesDir!).length : 0);

test("headless: passes and failures, each with its line; Studio stopped, closed and nothing left", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a", "b fails", "c"] });
  fs.writeFileSync(path.join(f.root, "tests", "setup.luau"), "return nil");
  const before = createHash("sha256").update(fs.readFileSync(f.options.base!)).digest("hex");
  const r = await executeHeadless(f.options);
  assert.equal(r.error, undefined);
  assert.deepEqual(statuses(r), { a: "passed", "b fails": "failed", c: "passed" });
  assert.equal(r.rows.find((x) => x.status === "failed")!.line, 4);
  assert.match(reportText(r), /tests\/ASpec\.luau:4  failed  b fails: expected 1/);
  assert.match(reportText(r), /2 passed, 1 failed, 0 timed out, 0 crashed/);
  assert.match(reportText(r), /tests\/setup\.luau did not run/);
  assert.equal(reportFailed(r), true);
  assert.ok(f.calls().some((c) => c.name === "start_stop_play" && c.is_start === false), "the play was stopped");
  assert.ok(f.calls().some((c) => c.name === "close_place"), "the place was closed");
  assert.ok(f.calls().every((c) => c.studio_id !== "user"), "the user's own Studio is never called");
  assert.equal(await f.studiosAlive(), 0);
  assert.equal(copiesLeft(f), 0);
  assert.equal(slotsHeld(f), 0);
  assert.equal(createHash("sha256").update(fs.readFileSync(f.options.base!)).digest("hex"), before);
});

test("headless: the check for a Studio left open finds one, and not a process that took a dead one's pid", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a"] });
  const launch = (...args: string[]) => spawn(process.execPath, args, { stdio: "ignore", windowsHide: true });
  const studio = launch(path.join(f.dir, "studio.mjs"), f.dir, "-localPlaceFile", "x.rbxl", "--headless");
  const other = launch("-e", "setInterval(() => {}, 1000)");
  try {
    for (const until = Date.now() + 10_000; Date.now() < until && f.pidsAlive() === 0; ) await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(f.dir, `studio-${other.pid}.json`), "{}");
    assert.equal(f.pidsAlive(), 2);
    assert.equal(await f.studiosAlive(), process.platform === "win32" ? 1 : 2);
  } finally {
    studio.kill();
    other.kill();
  }
});

test("headless: a stuck test, a test past its limit and a Studio that dies are told apart, and the rest still runs", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["1 hangs", "2 after", "3 kills Studio", "4 after", "5 times out", "6 after", "7 freezes", "8 after"] });
  const from = Date.now();
  const r = await executeHeadless(f.options);
  assert.deepEqual(statuses(r), { "1 hangs": "timedOut", "2 after": "passed", "3 kills Studio": "crashed", "4 after": "passed", "5 times out": "timedOut", "6 after": "passed", "7 freezes": "timedOut", "8 after": "passed" });
  assert.ok(Date.now() - from < 30_000);
  assert.equal(r.headless!.launches, 4, "a new Studio after the stuck one and after the dead one, none after a test that only ran late");
  assert.equal(new Set(f.launched()).size, 4, "every launch has a copy of its own name");
  assert.equal(r.stats.failed, 0);
  assert.equal(reportFailed(r), true);
  assert.equal(await f.studiosAlive(), 0);
  assert.equal(copiesLeft(f), 0);
});

test("headless: each step has its limit: a launch, a play start, a stop and a close that never end", async (t) => {
  if (noLune()) return t.skip(noLune());
  // each scenario has its own project, Studio folder and slots: they run together
  const run = (flag: string, limits: object, tests: Record<string, string[]> = { ASpec: ["a"] }) => {
    const f = fake(tests);
    f.flag(flag);
    return executeHeadless({ ...f.options, limits: { ...f.options.limits, ...limits } }).then((r) => ({ f, r }));
  };
  const [lists, plays, stops, closes, dead, http] = await Promise.all([
    run("never lists", { launch: 1500 }),
    run("never plays", { playStart: 500 }),
    run("never stops", { stop: 500 }),
    run("never closes", { close: 500 }),
    run("dies at launch", {}, { ASpec: ["a"], BSpec: ["b"], CSpec: ["c"] }),
    run("http on", {}),
  ]);
  for (const [{ f, r }, text] of [[lists, /opening the place took over 1\.5 s/], [plays, /starting the play took over 0\.5 s/]] as const) {
    assert.deepEqual(r.rows.map((x) => x.status), ["timedOut"]);
    assert.match(r.rows[0].message!, text);
    assert.equal(r.headless!.launches, 2, "tried twice");
    assert.equal(f.launched().length, 2);
  }
  for (const [{ r }, text] of [[stops, /killed at the end.*stopping the play took over 0\.5 s/], [closes, /killed at the end.*closing the place took over 0\.5 s/]] as const) {
    assert.deepEqual(statuses(r), { a: "passed" }, "the test's own result stands");
    assert.match(r.headless!.notes.join("\n"), text);
  }
  assert.equal(dead.r.rows[0].status, "crashed");
  assert.match(dead.r.error!, /twice in a row.*code 3.*1 spec did not run/);
  assert.match(http.r.error!, /not a local place with HTTP off/);
  for (const { f } of [lists, plays, stops, closes, dead, http]) {
    assert.equal(await f.studiosAlive(), 0);
    assert.equal(copiesLeft(f), 0);
    assert.equal(slotsHeld(f), 0);
  }
});

test("headless: with nobody signed in the run stops at the first Studio, and one that dies for another reason is tried again", async (t) => {
  if (noLune()) return t.skip(noLune());
  const before = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = tmp("local");
  try {
    // as the real one: it says it found no sign-in, then ends with code 1
    const out = fake({ ASpec: ["a"], BSpec: ["b"], CSpec: ["c"] });
    out.flag("signed out, dies at launch");
    const { pastSignIn: _, ...real } = out.options;
    const r = await executeHeadless({ ...real, workers: 3 });
    assert.match(r.error!, /no Roblox user is signed in to Studio.*\(3 specs did not run\)/);
    assert.equal(out.launched().length, 1, "not tried again, and the workers waiting behind it start none");
    assert.equal(slotsHeld(out), 0);
    const dead = fake({ ASpec: ["a"] });
    dead.flag("dies at launch");
    const died = await executeHeadless(dead.options);
    assert.match(died.rows[0].message!, /process ended \(code 3\)/);
    assert.equal(dead.launched().length, 2);
  } finally {
    process.env.LOCALAPPDATA = before;
  }
});

test("headless: two runs' Studios sign in one at a time", async (t) => {
  if (noLune()) return t.skip(noLune());
  const slotsDir = tmp("signin");
  let now = 0;
  let most = 0;
  const pastSignIn = async () => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 120));
    now--;
  };
  const tests = { ASpec: ["a slow"], BSpec: ["b slow"], CSpec: ["c slow"] };
  const runs = await Promise.all([fake(tests, { slotsDir }), fake(tests, { slotsDir })].map((f) => executeHeadless({ ...f.options, workers: 3, pastSignIn })));
  assert.deepEqual(runs.map((r) => r.stats.passed), [3, 3]);
  assert.equal(most, 1);
  const broken = fake({ ASpec: ["a"] });
  const r = await executeHeadless({ ...broken.options, pastSignIn: async () => { throw new Error("the wait broke"); } });
  assert.match(r.rows[0]?.message ?? r.error!, /the wait broke/);
  assert.equal(await broken.studiosAlive(), 0, "its Studio is not left open");
});

test("headless: text and Return go in two calls, never one", async (t) => {
  assert.deepEqual(inputCalls({ kind: "type", text: "hi", key: "Return" }).map((c: any) => c.args.actions.map((a: any) => a.action)), [["textInput"], ["keyPress"]]);
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["types"] });
  assert.deepEqual(statuses(await executeHeadless(f.options)), { types: "passed" });
  assert.deepEqual(f.calls().filter((c) => c.name === "user_keyboard_input").map((c) => c.actions), [[{ action: "textInput", text_inputs: "hello" }], [{ action: "keyPress", key_code: "Return" }]]);
});

test("headless: the copy has the disk's scripts now, HTTP and NextGenerationReplication off, and says when the game had it on", async (t) => {
  if (noLune()) return t.skip(noLune());
  const seen: any[] = [];
  const f = fake({ ASpec: ["a"] }, {
    replication: "Enabled",
    source: "return 'first'",
    // the first free-memory question comes once the master copy is written
    system: {
      freeMemory: () => {
        const run = fs.readdirSync(f.options.copiesDir!)[0];
        const copy = path.join(f.dir, `seen-${seen.length}.rbxl`);
        fs.copyFileSync(path.join(f.options.copiesDir!, run, "master.rbxl"), copy);
        seen.push(readCopy(copy));
        return 64 * 1024 ** 3;
      },
    },
  });
  const r = await executeHeadless(f.options);
  assert.equal(r.error, undefined);
  // the stale-module regression: the module edited between two runs is the new one in the second
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "M.luau"), "return 'second'\r\n");
  await executeHeadless({ ...f.options, memoryStores: true });
  assert.equal(seen[0].sources["ReplicatedStorage.M"], "return 'first'");
  assert.equal(seen[1].sources["ReplicatedStorage.M"], "return 'second'\n");
  assert.match(seen[0].sources["ReplicatedStorage.Gone"], /^error\("Gone is in the base place but not on disk/);
  assert.doesNotMatch(seen[0].sources["ReplicatedStorage.QuackHeadless.Tests.ASpec"], /@quack\/test/);
  assert.equal(seen[0].http, false);
  assert.match(seen[0].ngr, /Disabled/);
  assert.match(reportText(r), /has NextGenerationReplication on and this run turned it off/);
  assert.match(reportText(r), /1 script of the base place is no longer on disk/);
  const off = await executeHeadless(fake({ ASpec: ["a"] }, { replication: "Disabled" }).options);
  assert.doesNotMatch(reportText(off), /NextGenerationReplication/);
});

test("headless: same-named siblings each get their own script, in the place the sourcemap gives them", async (t) => {
  if (noLune()) return t.skip(noLune());
  let copy: any;
  const f = fake({ ASpec: ["a"] }, {
    twins: true,
    system: {
      freeMemory: () => {
        const to = path.join(f.dir, "seen.rbxl");
        fs.copyFileSync(path.join(f.options.copiesDir!, fs.readdirSync(f.options.copiesDir!)[0], "master.rbxl"), to);
        copy ??= readCopy(to);
        return 64 * 1024 ** 3;
      },
    },
  });
  const script = (name: string, file: string, children: object[] = []) => ({ name, className: "ModuleScript", filePaths: [`sync/ReplicatedStorage/${file}`], children });
  const folder = (children: object[]) => ({ name: "Twin", className: "Folder", children });
  // Lost is in the sourcemap and neither on disk nor in the base: its child still gets in
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "Orphan.luau"), "return 'orphan'");
  for (const name of ["M", "InFirst", "InSecond", "Twin", "UnderScript", "Dup1", "Dup2", "Miss2", "Kid", "Deep"]) fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", `${name}.luau`), `return "${name}"`);
  fs.writeFileSync(path.join(f.root, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [
    script("M", "M.luau"), folder([script("A", "InFirst.luau")]), script("Twin", "Twin.luau", [script("C", "UnderScript.luau")]), folder([script("B", "InSecond.luau")]),
    script("Dup", "Dup1.luau"), script("Dup", "Dup2.luau"),
    script("Lost", "Lost.luau", [script("Orphan", "Orphan.luau")]),
    script("Miss", "Miss1.luau", [script("Kid", "Kid.luau")]), script("Miss", "Miss2.luau", [script("Deep", "Deep.luau")]),
  ] }, { name: "ServerStorage", className: "ServerStorage", children: [{ name: "Old", className: "ModuleScript", filePaths: ["sync/ServerStorage/Old.luau"] }] }] }));
  assert.equal((await executeHeadless(f.options)).error, undefined);
  assert.equal(copy.sources["ReplicatedStorage.M"], 'return "M"');
  assert.deepEqual(copy.parents, { A: "Folder Twin: A", B: "Folder Twin: B", C: "ModuleScript Twin: C", Kid: "Folder Miss: Kid", Deep: "ModuleScript Miss: Deep" }, "one folder each, none merged or made twice");
  assert.match(copy.sources["ServerStorage.Old"], /^error\(/, "a service whose whole folder left the disk runs nothing old");
  assert.equal(copy.sources["ReplicatedStorage.Lost.Orphan"], "return 'orphan'");
  // the first Dup was a Script in the base and is a module now: made again, it is still the first
  assert.deepEqual(copy.dups.sort(), ['ModuleScript return "Dup1"', 'ModuleScript return "Dup2"']);
});

test("headless: a Rojo project runs too, and scripts only its base has are said, never silent", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a"] });
  fs.renameSync(path.join(f.root, "sync", "ReplicatedStorage"), path.join(f.root, "src"));
  fs.rmdirSync(path.join(f.root, "sync"));
  fs.writeFileSync(path.join(f.root, "default.project.json"), JSON.stringify({ name: "Game", tree: { $className: "DataModel", ReplicatedStorage: { $path: "src" } } }));
  const r = await executeHeadless(f.options);
  assert.equal(r.error, undefined);
  assert.deepEqual(statuses(r), { a: "passed" });
  assert.match(reportText(r), /1 script of the base place is not in the Rojo project and ran as the base has it/);
});

test("headless: --memory-stores replaces the data services' calls, counts them, and the report says so", async (t) => {
  if (noLune()) return t.skip(noLune());
  const source = `local a = game:GetService("DataStoreService")\nlocal b = game:GetService('MemoryStoreService')\nlocal c = game . MessagingService\n-- game:GetService("DataStoreService")\nlocal s = "game:GetService('DataStoreService')" .. [[game.MessagingService]]\nlocal t = \`{ {game.MessagingService, "}"}[1] } game.MessagingService\`\nlocal u = "a\\z\n  game.MessagingService" .. game.MessagingService.Name\nlocal v = holder. game:GetService("DataStoreService")\nreturn 1`;
  let copy: any;
  const f = fake({ ASpec: ["a"] }, {
    source,
    system: {
      freeMemory: () => {
        const to = path.join(f.dir, "seen.rbxl");
        fs.copyFileSync(path.join(f.options.copiesDir!, fs.readdirSync(f.options.copiesDir!)[0], "master.rbxl"), to);
        copy ??= readCopy(to);
        return 64 * 1024 ** 3;
      },
    },
  });
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "Loop.luau"), `for _, n in { "DataStoreService" } do game:GetService(n) end return 1`);
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "Long.luau"), `return game:GetService([[MemoryStoreService]])`);
  const r = await executeHeadless({ ...f.options, memoryStores: true });
  assert.deepEqual(r.headless!.stores, { calls: 5, scripts: 1, missed: 3 });
  const text: string = copy.sources["ReplicatedStorage.M"];
  assert.match(text, /^local a = require\(.*\.DataStoreService\nlocal b = require\(.*\.MemoryStoreService\nlocal c = require\(.*\.MessagingService\n/);
  assert.ok(text.includes(source.slice(source.indexOf("--"), source.indexOf("local t"))), "comments and strings stay as written");
  assert.match(text, /local t = `\{ \{require\(.*\)\.MessagingService, "\}"\}\[1\] \} game\.MessagingService`\n/, "code inside an interpolated string is code");
  assert.match(text, /local u = "a\\z\n  game\.MessagingService" \.\. require\(.*\)\.MessagingService\.Name\nlocal v = holder\. game:GetService\("DataStoreService"\)\nreturn 1$/, "after \\z the string goes on; a member named game is not the global");
  assert.match(reportText(r), /in-memory data\.\nIn-memory data|, in-memory data\./);
  assert.match(reportText(r), /there still get the real one, which fails in a local file: 3/);
  assert.equal((await executeHeadless(f.options)).headless!.memoryStores, false);
});

test("headless slots: 8 small or 3 large, shared by two runs, mixed in one budget", async () => {
  const dir = tmp("slots");
  const system = { ...realSystem, freeMemory: () => 512 * 1024 ** 3 };
  const one = new Slots(dir, system);
  const two = new Slots(dir, system);
  const take = async (s: Slots, size: "small" | "large") => {
    const got = await s.tryTake(size);
    return "full" in got ? null : got;
  };
  for (const size of ["small", "large"] as const) {
    // both runs ask at the same moment: together they still get the cap and no more
    const got = (await Promise.all(Array.from({ length: 12 }, (_, i) => take(i % 2 ? one : two, size)))).filter((s) => s !== null);
    assert.equal(got.length, CAPS[size]);
    assert.equal(await take(two, size), null);
    await got[0].release();
    const next = await take(two, size);
    assert.ok(next, "a freed slot is taken by whoever waits");
    await Promise.all([...got.slice(1), next].map((s) => s!.release()));
  }
  const mixed = [await take(one, "large"), await take(two, "large"), await take(one, "small"), await take(two, "small")];
  assert.ok(mixed.every(Boolean));
  assert.equal(await take(one, "small"), null);
  assert.equal(await take(one, "large"), null);
  await Promise.all(mixed.map((s) => s!.release()));
});

test("headless slots: refused with little free memory, Studios still opening counted", async () => {
  const dir = tmp("memory");
  let free = NEEDS.small + KEEP_FREE - 1;
  const slots = new Slots(dir, { ...realSystem, freeMemory: () => free });
  const low = await slots.tryTake("small");
  assert.ok("full" in low && /too little free memory/.test(low.full));
  free = NEEDS.small * 2 + KEEP_FREE - 1;
  const first = await slots.tryTake("small");
  assert.ok(!("full" in first));
  assert.ok("full" in (await slots.tryTake("small")), "the first one has not taken its memory yet");
  await first.release();
});

test("headless slots: a dead run's slots come back, its Studio is ended, and a reused pid is left alone", async () => {
  const dir = tmp("stale");
  const child = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "their-copy.rbxl"], { stdio: "ignore" });
  const orphan = child();
  const stranger = child();
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => dead.on("exit", r));
  const now = Date.now();
  const entry = (id: string, pid: number, studio: number, copy: string, beat = now) => ({ id, pid, size: "large", at: now - 60_000, beat, studio: { pid: studio, copy } });
  fs.writeFileSync(
    path.join(dir, "slots.json"),
    JSON.stringify([entry("a", dead.pid!, orphan.pid!, "C:/x/their-copy.rbxl"), entry("b", dead.pid!, stranger.pid!, "C:/x/another.rbxl"), entry("c", process.pid, 0, "C:/x/c.rbxl", now - 10 * 60_000)]),
  );
  const killed: number[] = [];
  const lines = new Map([[orphan.pid!, "node their-copy.rbxl"], [stranger.pid!, "node their-copy.rbxl"]]);
  const slots = new Slots(dir, { ...realSystem, freeMemory: () => 512 * 1024 ** 3, commandLine: async (pid) => lines.get(pid) ?? "", killTree: async (pid) => (killed.push(pid), realSystem.killTree(pid)) });
  const got = await Promise.all([1, 2, 3].map(() => slots.tryTake("large")));
  assert.ok(got.every((g) => !("full" in g)), "all three were stale");
  assert.deepEqual(killed, [orphan.pid]);
  assert.ok(realSystem.alive(stranger.pid!));
  stranger.kill();
  for (const g of got) if (!("full" in g)) await g.release();
  fs.writeFileSync(path.join(dir, "slots.json"), JSON.stringify([{ id: "x", pid: process.pid, at: now, beat: now }]));
  await assert.rejects(slots.tryTake("small"), /cannot be read/, "an entry with no size would count as nothing");
  fs.writeFileSync(path.join(dir, "slots.json"), "{cut");
  await assert.rejects(slots.tryTake("small"), /cannot be read/);
});

test("headless: two runs at once stay under the cap, the one left over waits and says so", async (t) => {
  if (noLune()) return t.skip(noLune());
  const slotsDir = tmp("shared");
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}Spec`, ["slow", "slow too"]]));
  const a = fake(many(8), { slotsDir });
  const b = fake(many(2), { slotsDir });
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, a.pidsAlive() + b.pidsAlive())), 15);
  const [ra, rb] = await Promise.all([executeHeadless({ ...a.options, workers: 9 }), new Promise((r) => setTimeout(r, 700)).then(() => executeHeadless(b.options))]);
  clearInterval(watch);
  assert.equal(ra.stats.passed, 16);
  assert.equal(rb.stats.passed, 4);
  assert.equal(ra.headless!.workers, 8);
  assert.match(ra.headless!.notes.join("\n"), /--workers 9: at most 8/);
  assert.ok(most <= 8, `${most} at once`);
  const late = fake(many(1), { slotsDir, system: { freeMemory: () => 0 } });
  const refused = await executeHeadless({ ...late.options, wait: 0 });
  assert.match(refused.error!, /no headless Studio could start in 0 s: too little free memory.*1 spec did not run/);
  assert.equal(late.launched().length, 0);
});

test("headless: a run that is killed leaves no Studio for long: the next run ends it and removes its copies", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["1 hangs"] });
  const script = path.join(f.dir, "runner.mjs");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const { system: _system, ...plain } = f.options;
  fs.writeFileSync(script, `process.env.QUACK_TEST_CACHE = ${JSON.stringify(process.env.QUACK_TEST_CACHE)};
const { executeHeadless } = await import(${JSON.stringify(pathToFileURL(path.join(here, "..", "quacktest", "headless", "run.js")).href)});
// JSON drops the function: without it the run waits 20 s for a sign-in no fake Studio logs, and is killed there
await executeHeadless({ ...${JSON.stringify({ ...plain, testTimeout: 60 })}, pastSignIn: async () => {} });`);
  const runner = spawn(process.execPath, [script], { stdio: "ignore" });
  for (const until = Date.now() + 20_000; !f.calls().some((c) => String(c.code).includes('"op":"next"')) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
  assert.ok(f.calls().some((c) => String(c.code).includes('"op":"next"')), "killed in the middle of a test");
  assert.equal(await f.studiosAlive(), 1);
  runner.kill("SIGKILL");
  await new Promise((r) => runner.on("exit", r));
  assert.equal(copiesLeft(f), 1);
  fs.writeFileSync(path.join(f.dir, "tests.json"), JSON.stringify({ ASpec: ["a"] }));
  const r = await executeHeadless(f.options);
  assert.deepEqual(statuses(r), { a: "passed" });
  assert.equal(await f.studiosAlive(), 0);
  assert.equal(copiesLeft(f), 0);
  assert.equal(slotsHeld(f), 0);
});

test("headless: small, large and unsure", () => {
  assert.equal(placeSize(50_000, 200), "small");
  assert.equal(placeSize(50_000, undefined), "large", "a count nobody has is large");
  assert.equal(placeSize(3 * 1024 ** 2, 1000), "large", "in between is large");
  assert.equal(placeSize(3 * 1024 ** 2, 1000, "small"), "small", "unless the project says so");
  assert.equal(placeSize(19 * 1024 ** 2, 1000, "small"), "large", "never for a big file");
  assert.equal(placeSize(100, 301_000, "small"), "large", "nor for many instances");
  assert.equal(placeSize(100, 10, "large"), "large");
});

test("headless: refusals say what is missing, and nothing starts", async (t) => {
  const cache = tmp("cache");
  const local = tmp("local");
  const error = (r: ReturnType<typeof findHeadlessStudio>) => ("error" in r ? r.error : "found");
  assert.match(error(findHeadlessStudio(cache, "linux", local)), /only on Windows/);
  assert.match(error(findHeadlessStudio(cache, "win32", local)), /StudioMCP\.exe was not found/);
  const build = (name: string, text?: string) => {
    const dir = path.join(local, "Roblox", "Versions", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "StudioMCP.exe"), "");
    if (text) fs.writeFileSync(path.join(dir, "RobloxStudioBeta.exe"), text);
    return dir;
  };
  const old = build("version-old");
  assert.match(error(findHeadlessStudio(cache, "win32", local)), /RobloxStudioBeta\.exe is not beside it/);
  fs.writeFileSync(path.join(old, "RobloxStudioBeta.exe"), "an old build, headless in name only");
  assert.match(error(findHeadlessStudio(cache, "win32", local)), /no headless mode.*with its window/);
  // mcp.bat names whichever Studio opened last: the other build is still found
  fs.writeFileSync(path.join(local, "Roblox", "mcp.bat"), `"${path.join(old, "StudioMCP.exe")}" %*`);
  const newer = build("version-new", "...--headless...");
  assert.deepEqual(findHeadlessStudio(cache, "win32", local), { studio: [path.join(newer, "RobloxStudioBeta.exe")], mcp: [path.join(newer, "StudioMCP.exe")] });
  // signed out: only the log that names this run's copy counts
  const logs = path.join(local, "Roblox", "logs");
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, "1_Studio_A_last.log"), "RobloxStudioBeta.exe -localPlaceFile C:\\x\\copy-1.rbxl --headless\nAuthenticated : NO\nSecure Storage read failed\n");
  // one with its window says it found no kept sign-in and still signs in
  fs.writeFileSync(path.join(logs, "1_Studio_B_last.log"), "RobloxStudioBeta.exe -localPlaceFile C:\\x\\copy-2.rbxl --headless\nAuthenticated : NO\nSecure Storage read failed\nlogin [end][success]\n");
  fs.writeFileSync(path.join(logs, "1_Studio_C_last.log"), "RobloxStudioBeta.exe -localPlaceFile C:\\x\\copy-3.rbxl --headless\nAuthenticated : NO\n");
  assert.equal(signedIn("copy-1.rbxl", 0, local), false);
  assert.equal(signedIn("copy-2.rbxl", 0, local), true);
  assert.equal(signedIn("copy-3.rbxl", 0, local), undefined, "not there yet");
  assert.equal(signedIn("copy-4.rbxl", 0, local), undefined);
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a"] });
  assert.match((await executeHeadless({ ...f.options, base: undefined })).error!, /needs a local place file to copy: --base/);
  assert.match((await executeHeadless({ ...f.options, base: "none.rbxl" })).error!, /none\.rbxl does not exist/);
  fs.writeFileSync(path.join(f.root, "tests", "headless.json"), `{ "size": "huge" }`);
  assert.match((await executeHeadless(f.options)).error!, /"size" is "small" or "large"/);
  fs.writeFileSync(path.join(f.root, "tests", "headless.json"), `{ "base": "base.rbxl" }`);
  assert.deepEqual(statuses(await executeHeadless({ ...f.options, base: undefined })), { a: "passed" });
  assert.equal(f.launched().length, 1);
});

test("headless: quack test --headless runs in this process, never through the hub; without it nothing changed", async () => {
  const root = tmp("command");
  fs.mkdirSync(path.join(root, "sync"));
  const report = { root, rows: [], stats: { passed: 0, failed: 0, notRun: 0, specs: 0, ms: 0, tree: "" }, note: "ran" };
  const asked: string[] = [];
  let got: HeadlessOptions | undefined;
  const command = (headless?: object) =>
    runTestCommand({ cwd: root, files: [], json: false, verbose: false, out: () => {}, hub: async () => (asked.push("hub"), report), executeHeadless: async (o) => ((got = o), asked.push("headless"), report), ...(headless ? { headless } : {}) });
  await command({ base: "place.rbxl", workers: 2, memoryStores: true });
  assert.equal(got!.base, path.join(root, "place.rbxl"));
  assert.equal(got!.workers, 2);
  await command();
  assert.deepEqual(asked, ["headless", "hub"]);
});

test("headless: the client's record of stopped tests never grows, whichever half ends first", (t) => {
  if (noLune()) return t.skip(noLune());
  // the real runner module, its client side, in Lune with just enough of a play around it
  const dir = tmp("client");
  const runtime = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "quacktest", "runtime", "headless-runner.luau");
  fs.copyFileSync(runtime, path.join(dir, "runner.txt"));
  fs.writeFileSync(
    path.join(dir, "client.luau"),
    `local fs, luau, task, serde = require("@lune/fs"), require("@lune/luau"), require("@lune/task"), require("@lune/serde")
local onClient, sent = nil, {}
local spec = {
  fails = { client = function() error("mine", 0) end },
  waits = { client = function() while true do task.wait() end end },
}
local control = { OnClientEvent = { Connect = function(_, fn) onClient = fn end }, FireServer = function(_, m) table.insert(sent, m) end }
local tests = { WaitForChild = function() return "SPEC" end }
local folder = { Expect = "EXPECT", Network = "NETWORK", Tests = tests, WaitForChild = function(_, name) return if name == "Control" then control else {} end }
local services = {
  RunService = { IsServer = function() return false end },
  LogService = { MessageOut = { Connect = function() end } },
  Players = { LocalPlayer = {} }, HttpService = {},
}
-- the tables the client keeps, seen by the name they have in the source
local source = fs.readFile("runner.txt")
local n
source, n = string.gsub(source, "local active, stopped = {}, {}", "local active, stopped = {}, {} KEPT(active, stopped)")
assert(n == 1, "the client's record was renamed: update this test")
local active, stopped
local run = luau.load(source, { environment = {
  KEPT = function(a, s) active, stopped = a, s end, task = task, script = { Parent = folder },
  game = { GetService = function(_, name) return services[name] end },
  require = function(what)
    return if what == "EXPECT" then function() return {} end elseif what == "NETWORK" then function() return { api = {}, muted = function() return false end, enter = function() end, settle = function() end, failed = function() end } end else spec
  end,
} })()
run.client()
local function count(t) local c = 0 for _ in t do c += 1 end return c end
local function start(id, name) task.spawn(onClient, { id = id, name = name, parts = { "A" }, limit = 5 }) end
for id = 1, 20 do
  start(id, "fails") task.wait(0.03) onClient({ op = "stop", id = id }) -- it ended first: the stop comes late
end
for id = 21, 40 do
  start(id, "waits") task.wait(0.01) onClient({ op = "stop", id = id }) task.wait(0.05) -- the server ended it
end
local done = {}
for _, m in sent do if m.op == "done" then table.insert(done, m.id) end end
print(serde.encode("json", { active = count(active), stopped = count(stopped), done = #done, last = done[#done] }))`,
  );
  const out = JSON.parse(execFileSync(engine()!.exe, ["run", "client.luau"], { cwd: dir, encoding: "utf8" }));
  assert.deepEqual(out, { active: 0, stopped: 0, done: 20, last: 20 });
});

test("headless: a base place gone at the end keeps the results, and only what a local file lacks is said not to run", async (t) => {
  assert.equal(classify({ message: "You must publish this place to the web to access DataStore." }).status, "notRun");
  assert.equal(classify({ message: "MessagingService:PublishAsync: Argument 1 missing or nil" }).status, "failed");
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a slow"] });
  const run = executeHeadless(f.options);
  for (const until = Date.now() + 10_000; !f.launched().length && Date.now() < until; ) await new Promise((r) => setTimeout(r, 10));
  fs.unlinkSync(f.options.base!);
  const r = await run;
  assert.equal(r.error, undefined);
  assert.deepEqual(statuses(r), { "a slow": "passed" });
  assert.match(reportText(r), /base place file changed during the run/);
});

test("headless: an MCP server that never answers is replaced for the next try", async (t) => {
  if (noLune()) return t.skip(noLune());
  const f = fake({ ASpec: ["a"] });
  // the first server ends at once, as one that cannot start does; the second is the working one
  const first = path.join(f.dir, "first");
  fs.writeFileSync(path.join(f.dir, "mcp-once.mjs"), `import fs from "node:fs"; if (!fs.existsSync(${JSON.stringify(first)})) { fs.writeFileSync(${JSON.stringify(first)}, ""); process.exit(1); } await import("./mcp.mjs");`);
  const r = await executeHeadless({ ...f.options, programs: { ...f.options.programs!, mcp: [process.execPath, path.join(f.dir, "mcp-once.mjs"), f.dir] } });
  assert.deepEqual(statuses(r), { a: "passed" });
});

test("headless: a Luau string holds any text, and a failure in a game module keeps the spec's line", () => {
  assert.equal(luaString("a]=]b"), "[==[a]=]b]==]");
  const names = { "ReplicatedStorage.My Shop.v2": "sync/ReplicatedStorage/My Shop/v2.luau", "ReplicatedStorage.QuackHeadless.Tests.ASpec": "tests/ASpec.luau" };
  const failure = { message: "ReplicatedStorage.My Shop.v2:7: boom", traceback: "ReplicatedStorage.My Shop.v2:7 function buy\nReplicatedStorage.QuackHeadless.Tests.ASpec:12\nReplicatedStorage.QuackHeadless.Runner:3" };
  assert.deepEqual(located(failure, "tests/ASpec.luau", names), { message: "sync/ReplicatedStorage/My Shop/v2.luau:7: boom", line: 12, where: "sync/ReplicatedStorage/My Shop/v2.luau:7" });
});

test("headless: a spec that drives T.network gets a play with the game's own scripts off, the others the game's", async (t) => {
  assert.equal(drivesNetwork('local n = require("@quack/test").network\nn.client(function() end)'), true);
  assert.equal(drivesNetwork('local T = require("@quack/test")\n-- not T.network.client(fn)\n--[[ T.network.spy(r)\n]]\nT.network.player()\nreturn { a = { client = function() end } }'), false);
  if (noLune()) return t.skip(noLune());
  const copies: Record<string, any> = {};
  const f = fake({ ASpec: ["a"], NetSpec: ["n"], ZSpec: ["z"] }, {});
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "Main.server.luau"), "print(1)");
  fs.writeFileSync(path.join(f.root, "sync", "ReplicatedStorage", "Hud.client.luau"), "print(2)");
  fs.writeFileSync(path.join(f.root, "tests", "NetSpec.luau"), 'local T = require("@quack/test")\nreturn { n = function() T.network.client(function() end) end }');
  const r = await executeHeadless({
    ...f.options,
    // called once each Studio started: its copy is there to read
    pastSignIn: async () => {
      const dir = path.join(f.options.copiesDir!, fs.readdirSync(f.options.copiesDir!)[0]);
      // the last Studio's own copy went with it
      const copy = fs.readdirSync(dir).find((n) => /^quack-headless-.*\.rbxl$/.test(n))!;
      fs.copyFileSync(path.join(dir, copy), path.join(f.dir, "seen.rbxl"));
      copies[Object.keys(copies).length + 1] = readCopy(path.join(f.dir, "seen.rbxl"));
    },
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(statuses(r), { a: "passed", n: "passed", z: "passed" });
  assert.equal(f.launched().length, 2, "one Studio for the two game specs, one for the network's");
  const runner = { "ServerScriptService.QuackHeadlessServer": false, "StarterPlayer.StarterPlayerScripts.QuackHeadlessClient": false };
  assert.deepEqual(copies[1].off, { ...runner, "ReplicatedStorage.Main": false, "ReplicatedStorage.Hud": false });
  assert.deepEqual(copies[2].off, { ...runner, "ReplicatedStorage.Main": true, "ReplicatedStorage.Hud": true });
  assert.equal(copies[2].http, false);
  assert.match(reportText(r), /1 spec that drives T\.network ran in a play with the game's own scripts off \(2\)/);
});

test("headless: T.network's two sides follow one test, each running its own part", (t) => {
  if (noLune()) return t.skip(noLune());
  // the real module twice, as the server's and the client's, with only messages between them
  const dir = tmp("network");
  const runtime = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "quacktest", "runtime");
  fs.copyFileSync(path.join(runtime, "headless-network.luau"), path.join(dir, "network.txt"));
  fs.writeFileSync(
    path.join(dir, "main.luau"),
    `local fs, luau, task, serde = require("@lune/fs"), require("@lune/luau"), require("@lune/task"), require("@lune/serde")
local function copy(v)
  if typeof(v) == "Instance" or (type(v) == "table" and v.hidden) then return nil end
  if type(v) ~= "table" or v.IsA then return if type(v) == "function" then nil else v end
  assert(getmetatable(v) == nil, "a table with a metatable was sent")
  local out = {} for k, x in v do out[copy(k)] = copy(x) end return out
end
local function signal()
  local s = { list = {} }
  function s:Connect(fn) table.insert(s.list, fn) return { Disconnect = function() table.remove(s.list, table.find(s.list, fn)) end } end
  function s:Fire(...) for _, fn in table.clone(s.list) do task.spawn(fn, ...) end end
  return s
end
local function remote()
  local r = { ClassName = "RemoteEvent", OnServerEvent = signal(), OnClientEvent = signal() }
  function r.IsA(_, class) return class == "RemoteEvent" end
  function r.FireClient(...) local a = table.pack(...) task.defer(function() r.OnClientEvent:Fire(table.unpack(a, 3, a.n)) end) end
  function r.FireServer(...) local a = table.pack(...) task.defer(function() r.OnServerEvent:Fire("player", table.unpack(a, 2, a.n)) end) end
  return r
end
local ONLY_HERE = require("@lune/roblox").Instance.new("Folder") -- an instance the other side does not have: it arrives as nil
local source = fs.readFile("network.txt")
local function capture(e) return if type(e) == "table" then { message = e.message, expect = e.__quackExpect } else { message = tostring(e) } end
local server, client
local function side(isServer)
  return luau.load(source, { environment = { task = task } })()({
    isServer = isServer, capture = capture, takeOutput = function() return { "printed" } end, frame = function() task.wait() end,
    outside = function(what) error("[outside Studio] " .. what, 0) end,
    send = function(message, ...)
      local args = table.pack(copy(message), ...)
      task.defer(function()
        if isServer and args[1].op == "follow" then
          client.begin(args[1])
          local ok, err = pcall(client.test)
          client.followed = { ok, if ok then nil else capture(err).message }
          client.finish(args[1].id)
          server.receive({ op = "followed", id = args[1].id, why = client.followed[2] })
        else
          (if isServer then client else server).receive(table.unpack(args, 1, args.n))
        end
      end)
    end,
  })
end
server, client = side(true), side(false)
local id, out = 0, {}
-- the same test function for both sides, given its side's T.network and name
local function run(name, test)
  id += 1
  client.followed = nil
  client.test = function() client.enter() test(client.api, "client") client.settle() end
  server.begin({ id = id, parts = {}, name = name, limit = 5 })
  local ok, err = pcall(function() server.enter() test(server.api, "server") server.settle() end)
  local failure = if ok then nil else capture(err)
  local _, printed = server.finish(id)
  out.printed = (out.printed or 0) + #printed
  task.wait(0.05)
  client.finish(id) -- the runner's stop
  out[name] = { ok = ok, message = failure and failure.message, expect = failure and failure.expect, followed = client.followed ~= nil, muted = client.muted() }
  return out[name]
end
local hidden = { IsA = function() return true end, ClassName = "RemoteEvent", OnServerEvent = signal(), hidden = true }
local ran = {}
run("each part on its side", function(network, side)
  local held = network.server(function() table.insert(ran, "server in " .. side) return setmetatable({ coins = 1 }, {}) end)
  local got, second = network.client(function() table.insert(ran, "client in " .. side) return { 1, [5] = "five", name = "x", nested = { true } }, nil end)
  local odd = network.client(function() return { kept = 1, [3] = newproxy(true), lost = ONLY_HERE } end)
  if side == "server" then
    assert(odd.kept == 1 and odd.lost == nil, "a value only one side has is left out alone")
    assert(not pcall(function() return odd[3].x end), "what a remote does not carry is a stand-in, never nil")
  end
  local deep = {} for _ = 1, 40 do deep = { deep, deep } end
  assert(side == "client" or not pcall(function() return (network.client(function() return deep end))[1] end))
  if side == "client" then network.client(function() return deep end) end
  assert(got[1] == 1 and got[5] == "five" and got.name == "x" and got.nested[1] == true and second == nil)
  if side == "server" then assert(held.coins == 1) else
    local ok, why = pcall(function() return held.coins end)
    assert(not ok and string.find(tostring(why), "stays on the server", 1, true), tostring(why))
  end
  network.flush()
end)
out.ran = ran
local r = remote()
run("a spy counts what crosses, in order, both ways", function(network, side)
  network.server(function() r:FireClient("player", "before the spy") end)
  network.flush()
  local log = network.spy(r)
  network.server(function() r:FireClient("player", 1) r:FireClient("player", 2) end)
  network.flush()
  if side == "server" then
    assert(#log == 2 and log[1].direction == "toClient" and log[1].args[1] == 1 and log[2].args[1] == 2, #log)
  end
  network.client(function() r:FireServer("up") end)
  network.flush()
  if side == "server" then assert(#log == 3 and log[3].direction == "toServer" and log[3].args[1] == "up", #log) end
  assert(network.spy(r) == log)
end)
run("a remote the client does not see is said", function(network) network.spy(hidden) end)
run("a failed expectation in the client fails the test", function(network)
  network.client(function() error({ __quackExpect = true, message = "expected 1 to be 2" }, 0) end)
end)
run("an error of the client can be caught by the test", function(network, side)
  local ok, why = pcall(network.client, function() error("mine", 0) end)
  assert(not ok and why == "mine", tostring(why))
  assert(network.client(function() return side end) == "client")
end)
run("the client's own code fails where only the server can go", function(network, side)
  if side == "client" then error("ServerScriptService is empty here", 0) end
  network.client(function() end)
end)
run("the two sides take different ways", function(network, side)
  network.client(function() end)
  if side == "server" then network.client(function() end) else network.server(function() end) end
end)
-- an expectation that fails in a callback, after the call that made it returned
run("a late failure in the client fails the test", function(network, side)
  network.client(function()
    task.delay(0.03, function() out.lateMuted = client.muted() client.failed("late, client") end)
  end)
  out.ownMuted = out.ownMuted or client.muted()
  task.wait(0.1)
end)
run("a failure in the client after its copy of the test ended", function(network, side)
  network.client(function() task.delay(0.05, function() client.failed("after its end") end) end)
  if side == "server" then task.wait(0.15) end
end)
run("a late failure in the server fails the test", function(network, side)
  network.server(function() task.delay(0.02, function() server.failed("late, server") end) end)
  task.wait(0.1)
end)
run("the client's copy left behind does not hold the test", function(network, side)
  network.client(function() end)
  if side == "client" then network.flush() end
end)
run("no client needed, none follows", function(network) network.server(function() return 1 end) network.flush(1) end)
out.connections = #r.OnClientEvent.list + #r.OnServerEvent.list
print(serde.encode("json", out))
require("@lune/process").exit(0) -- a client left waiting is the runner's to cancel`,
  );
  const out = JSON.parse(execFileSync(engine()!.exe, ["run", "main.luau"], { cwd: dir, encoding: "utf8", timeout: 30_000 }));
  const passed = (name: string, followed = true) => assert.deepEqual(out[name], { ok: true, followed, muted: false }, `${name}: ${JSON.stringify(out[name])}`);
  passed("each part on its side");
  assert.ok(out.printed > 0, "what the client printed comes with its answers");
  assert.deepEqual(out.ran, ["server in server", "client in client"], "each function ran once, on its own side");
  passed("a spy counts what crosses, in order, both ways");
  assert.deepEqual([out["a failed expectation in the client fails the test"].expect, out["a failed expectation in the client fails the test"].message], [true, "expected 1 to be 2"]);
  passed("an error of the client can be caught by the test");
  assert.match(out["the client's own code fails where only the server can go"].message, /\[outside Studio\] the client could not follow the test to this call \(ServerScriptService is empty here\)/);
  assert.match(out["the two sides take different ways"].message, /could not follow.*went different ways/);
  assert.match(out["a remote the client does not see is said"].message, /could not follow.*the client does not have the remote/);
  assert.equal(out["a late failure in the client fails the test"].message, "late, client");
  assert.equal(out["a late failure in the client fails the test"].expect, true);
  assert.deepEqual([out.lateMuted, out.ownMuted], [false, true], "only the client's copy of the test's own code is unchecked");
  assert.equal(out["a failure in the client after its copy of the test ended"].message, "after its end");
  assert.equal(out["a late failure in the server fails the test"].message, "late, server");
  passed("the client's copy left behind does not hold the test");
  passed("no client needed, none follows", false);
  assert.equal(out.connections, 0, "a spy listens only during its test");
});
