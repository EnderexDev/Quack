import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Quack Test's own cache for these tests, never the user's
process.env.QUACK_TEST_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-cache-"));

const { executeTests } = await import("../quacktest/execute.js");
const { engine } = await import("../quacktest/lune.js");
const { StandbyPool } = await import("../quacktest/pool.js");
const { findSpecs, treeSource } = await import("../quacktest/project.js");
const { reachingSpecs } = await import("../quacktest/reach.js");
const { classify, reportFailed, reportText } = await import("../quacktest/report.js");
const { runTestCommand } = await import("../quacktest/command.js");
const { editText, lateText, playText } = await import("../quacktest/text.js");
const { QuackHub } = await import("../hub/hub.js");
const { saveRegistry } = await import("../hub/registry.js");
const { reviewAnswer } = await import("../control/review.js");
const { LuneProcess } = await import("../quacktest/runner.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonCli = path.join(here, "..", "cli.js");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function post(port: number, pathname: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

type Files = Record<string, string>;

interface MapNode {
  name: string;
  className: string;
  filePaths?: string[];
  children?: MapNode[];
}

/** A synced project: sync/ files, tests/ files, and a sourcemap made from `tree` */
function project(sync: Files, tests: Files, tree?: MapNode[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-"));
  for (const [rel, text] of Object.entries(sync)) {
    const p = path.join(root, "sync", rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  for (const [rel, text] of Object.entries(tests)) {
    const p = path.join(root, "tests", rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  if (tree) fs.writeFileSync(path.join(root, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: tree }));
  return root;
}

const module = (name: string, file: string, children?: MapNode[]): MapNode => ({ name, className: "ModuleScript", filePaths: [file], ...(children ? { children } : {}) });

const byName = (report: Awaited<ReturnType<typeof executeTests>>) => new Map(report.rows.map((r) => [r.test, r]));

test("classify: an assertion fails, a piece of Roblox Lune lacks did not run, the game's own error fails", () => {
  assert.deepEqual(classify({ message: "expected 1 (number) to be 2 (number)", expect: true }), { status: "failed" });
  assert.equal(classify({ message: "Raycast is not a valid member of Workspace" }).status, "notRun");
  assert.match(classify({ message: "Raycast is not a valid member of Workspace" }).reason!, /Workspace\.Raycast does not exist outside Studio/);
  // a child the tree lacks is not a member of the class: said as a child
  assert.match(classify({ message: "Coins is not a valid member of Folder" }).reason!, /no child or member "Coins"/);
  // wrapped by the game's own loader: the inner cause still counts
  assert.match(classify({ message: "sync/Library.luau:325: Erro ao carregar Util 'X': GetHashMap is not a valid member of MemoryStoreService" }).reason!, /MemoryStoreService\.GetHashMap/);
  assert.equal(classify({ message: "[outside Studio] settings()" }).reason, "settings()");
  assert.equal(classify({ message: "sync/A.luau:3: attempt to index nil with 'x'" }).status, "failed");
  assert.equal(classify({ message: "timed out after 10 s", timeout: true }).status, "failed");
});

test("a project's specs run against its sourcemap: passes, failures and what did not run, each with its line", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project(
    {
      "ReplicatedStorage/Shop.luau": `local Config = require(script.Parent.Config)
local Shop = {}
function Shop.price(level) return Config.base * level end
function Shop.buy(level) return workspace:Raycast(Vector3.zero, Vector3.one) end
return Shop`,
      "ReplicatedStorage/Config.luau": "return { base = 10 }",
      "ReplicatedStorage/Saver.luau": `local store = game:GetService("DataStoreService"):GetDataStore("Players")
return { save = function(id, v) store:SetAsync(tostring(id), v) end, load = function(id) return store:GetAsync(tostring(id)) end }`,
      // on disk only: made after the sourcemap was written
      "ReplicatedStorage/Fresh.luau": "return 'fresh'",
      "ReplicatedStorage/Loader.luau": `local ok, m = pcall(require, script.Parent.Broken)
if not ok then error(string.format("Erro ao carregar %s: %s", "Broken", m)) end
return m`,
      "ReplicatedStorage/Broken.luau": `local map = game:GetService("BadgeService"):AwardBadge(1, 2)
return {}`,
    },
    {
      "setup.luau": `local remote = Instance.new("RemoteEvent")
remote.Name = "Ping"
remote.Parent = game:GetService("ReplicatedStorage")
return nil`,
      "Shop/ShopSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local T = require("@quack/test")
local expect, network = T.expect, T.network
return {
  ["price grows with the level"] = function() print("price checked") expect(require(RS.Shop).price(3)).toBe(30) end,
  ["a wrong price fails"] = function()
    expect(require(RS.Shop).price(2)).toBe(21)
  end,
  ["never negates"] = function() expect(5).never.toBe(6) end,
  ["buy needs physics"] = function() require(RS.Shop).buy(1) end,
  ["a module made after the sourcemap loads"] = function() expect(require(RS.Fresh)).toBe("fresh") end,
  ["a module the disk lost is gone"] = function() local x = RS.Gone end,
  ["a wrapped cause is still found"] = function() require(RS.Loader) end,
  ["saves"] = function()
    local Saver = require(RS.Saver)
    expect(Saver.load(1)).toBeNil()
    Saver.save(1, { coins = 5 })
    expect(Saver.load(1)).toEqual({ coins = 5 })
  end,
  ["the stores are empty again"] = function() expect(require(RS.Saver).load(1)).toBeNil() end,
  ["a remote round trip"] = function()
    local remote = RS:WaitForChild("Ping")
    network.server(function()
      remote.OnServerEvent:Connect(function(player, m) remote:FireClient(player, m .. " pong") end)
    end)
    local reply
    network.client(function()
      remote.OnClientEvent:Connect(function(m) reply = m end)
      remote:FireServer("ping")
    end)
    network.flush()
    expect(reply).toBe("ping pong")
  end,
  ["an attribute's signal"] = function()
    local f = Instance.new("Folder")
    local seen
    f:GetAttributeChangedSignal("Level"):Connect(function() seen = f:GetAttribute("Level") end)
    f:SetAttribute("Level", 4)
    network.flush(2)
    expect(seen).toBe(4)
  end,
  ["dates and tweens"] = function()
    expect(DateTime.fromUnixTimestampMillis(86400000):FormatUniversalTime("YYYY-MM-DD HH:mm", "en-us")).toBe("1970-01-02 00:00")
    expect(typeof(TweenInfo.new(1))).toBe("TweenInfo")
    expect(RaycastParams.new().FilterType).toBe(Enum.RaycastFilterType.Exclude)
  end,
  ["the game's prints stay with the test"] = function() print("from the test") error("boom") end,
}`,
      "Other/OtherSpec.luau": `local expect = require("@quack/test").expect
local helper = require("./helper")
return { ["uses a helper"] = function() expect(helper.double(2)).toBe(4) end }`,
      "Other/helper.luau": "return { double = function(x) return x * 2 end }",
    },
    [
      {
        name: "ReplicatedStorage",
        className: "ReplicatedStorage",
        children: [
          module("Shop", "sync/ReplicatedStorage/Shop.luau"),
          module("Config", "sync/ReplicatedStorage/Config.luau"),
          module("Saver", "sync/ReplicatedStorage/Saver.luau"),
          module("Loader", "sync/ReplicatedStorage/Loader.luau"),
          module("Broken", "sync/ReplicatedStorage/Broken.luau"),
          // in the sourcemap, no longer on disk
          module("Gone", "sync/ReplicatedStorage/Gone.luau"),
        ],
      },
    ],
  );
  const report = await executeTests({ root });
  assert.equal(report.error, undefined, report.error);
  const rows = byName(report);
  const status = (name: string) => rows.get(name)?.status;
  for (const name of ["price grows with the level", "never negates", "a module made after the sourcemap loads", "saves", "the stores are empty again", "a remote round trip", "an attribute's signal", "dates and tweens", "uses a helper"]) {
    assert.equal(status(name), "passed", `${name}: ${rows.get(name)?.message}`);
  }
  const wrong = rows.get("a wrong price fails")!;
  assert.equal(wrong.status, "failed");
  assert.equal(wrong.line, 7);
  assert.match(wrong.message!, /expected 20 \(number\) to be 21 \(number\)/);
  const buy = rows.get("buy needs physics")!;
  assert.equal(buy.status, "notRun");
  assert.match(buy.reason!, /Workspace\.Raycast/);
  assert.equal(buy.where, "sync/ReplicatedStorage/Shop.luau:4");
  assert.equal(status("a module the disk lost is gone"), "notRun");
  const wrapped = rows.get("a wrapped cause is still found")!;
  assert.equal(wrapped.status, "notRun");
  assert.match(wrapped.reason!, /BadgeService\.AwardBadge/);
  assert.equal(wrapped.where, "sync/ReplicatedStorage/Broken.luau:1");
  const printed = rows.get("the game's prints stay with the test")!;
  assert.equal(printed.status, "failed");
  assert.deepEqual(printed.output, ["from the test"]);
  assert.equal(report.stats.specs, 2);
  assert.equal(reportFailed(report), true);
  const text = reportText(report);
  assert.match(text, /tests\/Shop\/ShopSpec\.luau:7  failed  a wrong price fails: expected 20/);
  assert.match(text, /9 passed, 2 failed, 3 did not run outside Studio: 14 tests in 2 specs/);
  assert.doesNotMatch(text, /price grows with the level/, "a pass is listed only in the verbose mode");
  assert.match(reportText(report, true), /passed  price grows with the level \([\d.]+ ms\)\n    \| price checked/, "verbose shows what a passed test printed");

  // the tree was kept: a second run reads the .rbxl instead of the sourcemap
  const source = await treeSource(root);
  assert.ok(!("error" in source) && source.tree.cache && fs.existsSync(source.tree.cache));
  const again = await executeTests({ root, files: [path.join(root, "tests", "Other", "OtherSpec.luau")] });
  assert.deepEqual(again.rows.map((r) => [r.test, r.status]), [["uses a helper", "passed"]]);
});

test("the specs an edit reaches: through the requires the analyzer reads, a helper, or setup.luau", async () => {
  const root = project(
    {
      "ReplicatedStorage/Config.luau": "return { base = 10 }",
      "ReplicatedStorage/Shop.luau": "local Config = require(script.Parent.Config)\nreturn { price = function(l) return Config.base * l end }",
      "ReplicatedStorage/Pets.luau": "return {}",
    },
    {
      "ShopSpec.luau": `local RS = game:GetService("ReplicatedStorage")\nreturn { a = function() require(RS.Shop) end }`,
      "PetsSpec.luau": `local helper = require("./petsHelper")\nreturn { a = function() helper() end }`,
      "petsHelper.luau": `return function() return require(game:GetService("ReplicatedStorage").Pets) end`,
      "setup.luau": "return nil",
    },
    [
      {
        name: "ReplicatedStorage",
        className: "ReplicatedStorage",
        children: [module("Config", "sync/ReplicatedStorage/Config.luau"), module("Shop", "sync/ReplicatedStorage/Shop.luau"), module("Pets", "sync/ReplicatedStorage/Pets.luau")],
      },
    ],
  );
  const names = async (...files: string[]) => (await reachingSpecs(root, files.map((f) => path.join(root, f)))).map((s) => s.name);
  assert.deepEqual(await names("sync/ReplicatedStorage/Config.luau"), ["ShopSpec"]);
  assert.deepEqual(await names("sync/ReplicatedStorage/Pets.luau"), ["PetsSpec"]);
  assert.deepEqual(await names("tests/petsHelper.luau"), ["PetsSpec"]);
  assert.deepEqual(await names("tests/setup.luau"), ["PetsSpec", "ShopSpec"]);
  assert.deepEqual(findSpecs(root).map((s) => s.name), ["PetsSpec", "ShopSpec"]);
});

test("the hub's pool: a ready process serves the next run, and none is left behind", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(1) end }` }, [
    { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau")] },
  ]);
  const pool = new StandbyPool();
  const first = await executeTests({ root, pool });
  assert.equal(first.stats.warm, false);
  assert.equal(first.stats.passed, 1);
  assert.equal(pool.size, 1, "the next process is loading while nobody waits");
  const second = await executeTests({ root, pool });
  assert.equal(second.stats.warm, true);
  assert.equal(second.stats.passed, 1);
  const kept = (pool as any).kept.values().next().value.proc;
  await kept.ready;
  const pid = kept.pid as number;
  // a run going on when the pool stops ends with it, and none starts after
  fs.writeFileSync(path.join(root, "tests", "SlowSpec.luau"), "return { slow = function() task.wait(30) end }");
  const t0 = Date.now();
  const running = executeTests({ root, pool, files: [path.join(root, "tests", "SlowSpec.luau")] });
  await new Promise((r) => setTimeout(r, 300));
  pool.stop();
  const stopped = await running;
  assert.ok(Date.now() - t0 < 10_000, "not after the slow test's 30 s");
  assert.match(stopped.error ?? "", /Lune exited/);
  assert.ok(await gone(pid), "the pool's process exits when the pool stops");
  assert.match((await executeTests({ root, pool })).error ?? "", /the hub is stopping/);
});

test("a ready process exits by itself when the process that started it dies", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, {}, [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau")] }]);
  const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "quacktest", "runner.js");
  const lune = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "quacktest", "lune.js");
  const projectJs = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "quacktest", "project.js");
  const script = `
    const { LuneProcess } = await import(${JSON.stringify(new URL(`file:///${runner.replace(/\\/g, "/")}`).href)});
    const { engine } = await import(${JSON.stringify(new URL(`file:///${lune.replace(/\\/g, "/")}`).href)});
    const { treeSource } = await import(${JSON.stringify(new URL(`file:///${projectJs.replace(/\\/g, "/")}`).href)});
    const source = await treeSource(${JSON.stringify(root)});
    const p = new LuneProcess(engine(), source.tree);
    await p.ready;
    console.log(p.pid);
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await new Promise((resolve) => child.on("exit", resolve));
  const pid = Number(out.trim());
  assert.ok(pid > 0, `the child printed ${out}`);
  assert.ok(await gone(pid), "Lune exits once its stdin closes");
});

test("quack test with no specs says so and exits 0; with one that fails, exits 1", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const none = project({ "ReplicatedStorage/A.luau": "return 1" }, {});
  const lines: string[] = [];
  assert.equal(await runTestCommand({ cwd: none, files: [], json: false, verbose: false, out: (l) => lines.push(l) }), 0);
  assert.match(lines.join("\n"), /No specs in/);
  // no sourcemap: the sync folder's tree
  const failing = project({ "ReplicatedStorage/A.luau": "return 1" }, { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(2) end }` });
  const json: string[] = [];
  assert.equal(await runTestCommand({ cwd: failing, files: [], json: true, verbose: false, out: (l) => json.push(l) }), 1);
  const report = JSON.parse(json.join("\n"));
  assert.equal(report.stats.failed, 1);
  assert.match(report.stats.tree, /sync folder/);
});

test("a worktree runs its own scripts against the synced checkout's sourcemap, its new script included", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", encoding: "utf8" });
  const checkout = project(
    { "ReplicatedStorage/Price.luau": "return { of = function(l) return 10 * l end }" },
    { "PriceSpec.luau": `local expect = require("@quack/test").expect
return { ["price"] = function() expect(require(game:GetService("ReplicatedStorage").Price).of(2)).toBe(20) end }` },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Price", "sync/ReplicatedStorage/Price.luau")] }],
  );
  git(checkout, "init", "-q");
  git(checkout, "-c", "user.email=t@t", "-c", "user.name=t", "add", "sync", "tests");
  git(checkout, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "place");
  const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-wt-")), "branch");
  git(checkout, "worktree", "add", "-q", worktree);
  assert.equal(fs.existsSync(path.join(worktree, "sourcemap.json")), false, "the sourcemap is not committed");
  // the branch changes the price and adds a module the sourcemap never had
  fs.writeFileSync(path.join(worktree, "sync", "ReplicatedStorage", "Price.luau"), "return { of = function(l) return 11 * l end }");
  fs.writeFileSync(path.join(worktree, "sync", "ReplicatedStorage", "Bonus.luau"), "return 5");
  fs.writeFileSync(path.join(worktree, "tests", "BonusSpec.luau"), `local expect = require("@quack/test").expect
return { ["bonus"] = function() expect(require(game:GetService("ReplicatedStorage").Bonus)).toBe(5) end }`);
  const report = await executeTests({ root: worktree, placeFolders: async () => [checkout] });
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.stats.tree, `tree from ${path.join(checkout, "sourcemap.json")}`);
  assert.deepEqual(report.rows.map((r) => [r.test, r.status]), [["bonus", "passed"], ["price", "failed"]], "the worktree's text, not the checkout's");
  assert.match(report.rows[1].message!, /expected 22 \(number\) to be 20/);
});

test("hub: /api/test runs explicit suites and selects specs for edits and plays", { timeout: 120000 }, async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-hub-"));
  const folder = path.join(tmp, "Game");
  fs.mkdirSync(folder);
  const made = project(
    {
      "ReplicatedStorage/Config.luau": "return { base = 10 }",
      "ReplicatedStorage/Shop.luau": "local Config = require(script.Parent.Config)\nreturn { price = function(l) return Config.base * l end }",
      "ReplicatedStorage/Pets.luau": "return { count = 3 }",
    },
    {
      "ShopSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["price"] = function() expect(require(RS.Shop).price(2)).toBe(20) end }`,
      "PetsSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["count"] = function() expect(require(RS.Pets).count).toBe(4) end }`,
    },
    [
      {
        name: "ReplicatedStorage",
        className: "ReplicatedStorage",
        children: [module("Config", "sync/ReplicatedStorage/Config.luau"), module("Shop", "sync/ReplicatedStorage/Shop.luau"), module("Pets", "sync/ReplicatedStorage/Pets.luau")],
      },
    ],
  );
  fs.cpSync(made, folder, { recursive: true });
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "777": { folder, name: "Game" } } });
  const port = await freePort();
  const hub = new QuackHub({ port, registryFile, daemonCli, log: () => {} });
  await hub.start();
  try {
    // quack test: every spec, then the next process is made ready
    const all = (await post(port, "/api/test", { root: folder })).body;
    assert.deepEqual(all.rows.map((r: any) => [r.test, r.status]), [["count", "failed"], ["price", "passed"]]);
    assert.equal(all.stats.warm, false);
    const again = (await post(port, "/api/test", { root: folder, filter: ["price"] })).body;
    assert.equal(again.stats.warm, true, "the second run finds the tree loaded");
    assert.deepEqual(again.rows.map((r: any) => r.test), ["price"]);
    assert.equal(again.stats.specs, 1, "a spec none of whose tests the filter kept is not counted");

    // after an edit: only the specs the edited file reaches
    const config = path.join(folder, "sync", "ReplicatedStorage", "Config.luau");
    const edit = (await post(port, "/api/test", { feature: "edit", files: [config] })).body;
    assert.equal(edit.reports.length, 1);
    assert.deepEqual(edit.reports[0].rows.map((r: any) => r.test), ["price"]);
    assert.match(editText(edit.reports), /the 1 test of the 1 spec this edit reaches passed/);
    const pets = path.join(folder, "sync", "ReplicatedStorage", "Pets.luau");
    const petsEdit = (await post(port, "/api/test", { feature: "edit", files: [pets] })).body;
    assert.match(editText(petsEdit.reports), /tests\/PetsSpec\.luau:3  failed  count: expected 3 \(number\) to be 4/);
    // the review hook carries it with the analysis's answer
    const hook = JSON.parse(await reviewAnswer(JSON.stringify({ tool_input: { file_path: pets } }), { client: "claude", port }));
    assert.match(hook.hookSpecificOutput.additionalContext, /Quack Test, the specs this edit reaches/);
    // an edit no spec reaches says nothing
    const lonely = path.join(folder, "sync", "ReplicatedStorage", "Lonely.luau");
    fs.writeFileSync(lonely, "return 1");
    assert.deepEqual((await post(port, "/api/test", { feature: "edit", files: [lonely] })).body.reports, []);

    // before a play: every spec, a warning
    const play = (await post(port, "/api/test", { feature: "play", placeId: "777" })).body;
    assert.match(playText(play.report), /Quack Test before this play: 1 passed, 1 failed/);
    // In a checkout, use the same reach graph as edits, including newly written specs.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
    git("init", "-q");
    git("add", "sync", "tests");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    const beforePlay = async () => (await post(port, "/api/test", { feature: "play", placeId: "777" })).body.report;
    fs.appendFileSync(config, "\n-- changed");
    assert.deepEqual((await beforePlay()).rows.map((r: any) => r.test), ["price"]);
    fs.writeFileSync(path.join(folder, "tests", "AddedSpec.luau"), "return { added = function() end }");
    assert.deepEqual((await beforePlay()).rows.map((r: any) => r.test).sort(), ["added", "price"]);
    fs.unlinkSync(lonely);
    assert.equal((await beforePlay()).stats.specs, 3, "a deletion falls back to all specs");
    // each one off in the place's settings
    await post(port, "/api/automation", { placeId: "777", values: { tests: false, playTests: false } });
    assert.equal((await post(port, "/api/test", { feature: "edit", files: [pets] })).body.disabled, true);
    assert.equal((await post(port, "/api/test", { feature: "play", placeId: "777" })).body.disabled, true);
    assert.equal((await post(port, "/api/test", { root: "relative" })).status, 400);
  } finally {
    await hub.stop();
  }
  assert.equal(hub.tests.pool.size, 0, "the hub's stop leaves no Quack Test process");
});

test("the kept tree: two runs building it at once both pass, and a cut one is built again", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(1) end }` }, [
    { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau")] },
  ]);
  const [a, b, c] = await Promise.all([executeTests({ root }), executeTests({ root }), executeTests({ root })]);
  for (const r of [a, b, c]) assert.equal(r.stats.passed, 1, r.error ?? r.rows[0]?.message);
  const source = await treeSource(root);
  assert.ok(!("error" in source));
  const cache = source.tree.cache!;
  assert.deepEqual(fs.readdirSync(path.dirname(cache)).filter((n) => n.endsWith(".tmp")), [], "no temporary file left behind");
  fs.writeFileSync(cache, "not a place");
  const again = await executeTests({ root });
  assert.equal(again.stats.passed, 1, again.error ?? again.rows[0]?.message);
  assert.ok(fs.statSync(cache).size > 100, "the cut tree was replaced");
  // a run keeps the tree and its index alive together (the prune drops what no run touched)
  const old = new Date(Date.now() - 30 * 86400_000);
  for (const f of [cache, `${cache}.index.json`]) fs.utimesSync(f, old, old);
  await executeTests({ root });
  for (const f of [cache, `${cache}.index.json`]) assert.ok(fs.statSync(f).mtimeMs > Date.now() - 60_000, `${path.basename(f)} touched`);
});

test("the pool remakes a ready process when the project's sourcemap changes, before the next run", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const tree = (names: string[]): MapNode[] => [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: names.map((n) => module(n, `sync/ReplicatedStorage/${n}.luau`)) }];
  const root = project({ "ReplicatedStorage/A.luau": "return 1", "ReplicatedStorage/B.luau": "return 2" }, { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(1) end }` }, tree(["A"]));
  const pool = new StandbyPool({ refreshMs: 60_000 });
  try {
    assert.equal((await executeTests({ root, pool })).stats.warm, false);
    const ready = () => (pool as any).kept.values().next().value.proc;
    const first = ready();
    const map = path.join(root, "sourcemap.json");
    const snapshot = await treeSource(root);
    assert.ok("tree" in snapshot);
    const same = JSON.parse(fs.readFileSync(map, "utf8"));
    same.children[0].guid = "another-session";
    fs.writeFileSync(map, JSON.stringify(same, null, 2));
    await pool.refreshAll();
    assert.equal(ready(), first, "timestamps, GUIDs and formatting do not change the Lune tree");
    // Studio made a module: the sourcemap is written again
    fs.writeFileSync(path.join(root, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: tree(["A", "B"]) }));
    assert.equal(JSON.parse(fs.readFileSync(snapshot.tree.source, "utf8")).children[0].children.length, 1, "an older launch still reads its original tree");
    await pool.refreshAll();
    assert.notEqual(ready(), first);
    const after = await executeTests({ root, pool });
    assert.equal(after.stats.warm, true, "the process the refresh made has the new tree ready");
    assert.equal(after.stats.passed, 1);
  } finally {
    pool.stop();
  }
});

test("the review hook waits a few seconds at most for the specs, and says they were still running", async () => {
  const file = path.join(project({ "ReplicatedStorage/A.luau": "return 1" }, {}), "sync", "ReplicatedStorage", "A.luau");
  const stdin = JSON.stringify({ tool_input: { file_path: file } });
  const t0 = Date.now();
  const out = JSON.parse(await reviewAnswer(stdin, { client: "claude", port: 1, ask: async () => ({ findings: [], elsewhere: [] }), askTests: () => new Promise(() => {}), testsWaitMs: 150 }));
  assert.ok(Date.now() - t0 < 2000);
  assert.match(out.hookSpecificOutput.additionalContext, /Quack Test was still running the specs this edit reaches/);
});

test("a run is limited by its silence, not its length: a long run with progress ends, a stuck load or an early exit fails fast", async (t) => {
  const real = engine();
  if (!real) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  // five tests of 0.4 s each under a 1 s silence limit: every test's end is a sign of life
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, { "SlowSpec.luau": `local T = {}
for i = 1, 5 do T["slow " .. i] = function() task.wait(0.4) end end
return T` }, [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau")] }]);
  const source = await treeSource(root);
  assert.ok(!("error" in source));
  // no cache folder: the tree's write fails, the run does not
  const tree = { ...source.tree, cache: path.join(root, "no", "such", "folder", "tree.rbxl") };
  const long = await new LuneProcess(real, tree).run({ root, specs: findSpecs(root), testTimeout: 5 }, 1000);
  assert.equal((long.specs as any[])[0].tests.length, 5);
  assert.ok((long.specs as any[])[0].tests.every((x: any) => x.ok), JSON.stringify(long));

  // an engine whose runtime never says it is ready (a load that hangs)
  const fake = (code: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-engine-"));
    fs.writeFileSync(path.join(dir, "main.luau"), code);
    return { lune: real.lune, main: path.join(dir, "main.luau"), dir };
  };
  const t0 = Date.now();
  const hung = new LuneProcess(fake(`require("@lune/task").wait(60)`), tree);
  await assert.rejects(hung.run({ root, specs: [] }, 800), /no progress for 1 s/);
  assert.ok(Date.now() - t0 < 5000, "the limit counts the load too");
  assert.ok(await gone(hung.pid!), "the stuck process is stopped");
  assert.equal(hung.exitedAlone, false, "stopped by the limit: never taken for a tree Lune could not read");

  // a runtime that says it is ready and exits before the request: the run fails at once
  const early = new LuneProcess(fake(`require("@lune/stdio").write("@@quacktest-ready@@ {}\\n")`), tree);
  await early.ready;
  const until = Date.now() + 5000;
  while (early.alive && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  const t1 = Date.now();
  await assert.rejects(early.run({ root, specs: [] }, 60_000), /Lune exited/);
  assert.ok(Date.now() - t1 < 1000, "not after the minute of silence");
  assert.equal(early.exitedAlone, true);

  // an answer past 64 MB is said as such, not lost in silence
  const huge = new LuneProcess(fake(`local stdio = require("@lune/stdio")
stdio.write("@@quacktest-ready@@ {}\\n")
stdio.readLine()
stdio.write('@@quacktest-result@@ {"crashed":"' .. string.rep("x", 65 * 1024 * 1024) .. '"}\\n')`), tree);
  await assert.rejects(huge.run({ root, specs: [] }, 60_000), /its answer was over 64 MB/);
});

test("a sourcemap cut mid-write or emptied: the sync folder's tree, and the run still passes", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(1) end }` });
  for (const text of ['{"name": "Game", "className": "DataModel", "children": [{"name": "Repl', ""]) {
    fs.writeFileSync(path.join(root, "sourcemap.json"), text);
    const report = await executeTests({ root });
    assert.equal(report.stats.passed, 1, report.error ?? report.rows[0]?.message);
    assert.match(report.stats.tree, /sync folder \(.*sourcemap\.json could not be read\)/);
  }
});

test("a sourcemap that looks whole but Lune cannot read, and a cache that cannot be written: the run still passes", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const spec = { "ASpec.luau": `return { one = function() require("@quack/test").expect(require(game:GetService("ReplicatedStorage").A)).toBe(1) end }` };
  // cut right after an object: it ends in "}" and passes the quick check, then Lune refuses it
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, spec);
  fs.writeFileSync(path.join(root, "sourcemap.json"), '{"name": "Game", "className": "DataModel", "children": [{}');
  const cutPool = new StandbyPool({ refreshMs: 60_000 });
  try {
    const cut = await executeTests({ root, pool: cutPool });
    assert.equal(cut.stats.passed, 1, cut.error ?? cut.rows[0]?.message);
    assert.match(cut.stats.tree, /sync folder \(.*sourcemap\.json could not be read\)/);
    // the next ready process has the tree the run fell back to, so the next run is warm
    await cutPool.refreshAll();
    const next = await executeTests({ root, pool: cutPool });
    assert.equal(next.stats.passed, 1, next.error ?? next.rows[0]?.message);
    assert.equal(next.stats.warm, true);
  } finally {
    cutPool.stop();
  }

  // the cache is a path under a file: no folder can be made there
  const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-blocked-")), "a-file");
  fs.writeFileSync(blocker, "");
  const saved = process.env.QUACK_TEST_CACHE;
  process.env.QUACK_TEST_CACHE = path.join(blocker, "cache");
  try {
    const withMap = project({ "ReplicatedStorage/A.luau": "return 1" }, spec, [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau")] }]);
    const a = await executeTests({ root: withMap });
    assert.equal(a.stats.passed, 1, a.error ?? a.rows[0]?.message);
    const noMap = project({ "ReplicatedStorage/A.luau": "return 1" }, spec);
    const b = await executeTests({ root: noMap });
    assert.equal(b.stats.passed, 1, b.error ?? b.rows[0]?.message);
    // with no cache the tree's paths stay the same: the sourcemap's own version tells a rewrite
    const pool = new StandbyPool({ refreshMs: 60_000 });
    try {
      await executeTests({ root: withMap, pool });
      const kept = (pool as any).kept.values().next().value.proc;
      fs.writeFileSync(path.join(withMap, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("A", "sync/ReplicatedStorage/A.luau"), module("B", "sync/ReplicatedStorage/B.luau")] }] }));
      await pool.refreshAll();
      assert.notEqual((pool as any).kept.values().next().value.proc, kept, "the rewritten sourcemap made a new ready process");
    } finally {
      pool.stop();
    }
  } finally {
    process.env.QUACK_TEST_CACHE = saved;
  }
});

test("the runtime's answer as one long line, in many pieces, is read whole and fast", async (t) => {
  const real = engine();
  if (!real) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-engine-"));
  fs.writeFileSync(path.join(dir, "main.luau"), `local stdio = require("@lune/stdio")
stdio.write("@@quacktest-ready@@ {}\\n")
stdio.readLine()
stdio.write('@@quacktest-result@@ {"specs":[],"ms":1,"crashed":"' .. string.rep("x", 4000000) .. '"}\\n')`);
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, {});
  const source = await treeSource(root);
  assert.ok(!("error" in source));
  const t0 = Date.now();
  const raw = await new LuneProcess({ lune: real.lune, main: path.join(dir, "main.luau"), dir }, source.tree).run({ root, specs: [] }, 30_000);
  assert.equal(raw.crashed?.length, 4_000_000);
  assert.ok(Date.now() - t0 < 5000);
});

test("what setup.luau requires reaches every spec; a failing setup.luau is not counted as a spec", async (t) => {
  const root = project(
    { "ReplicatedStorage/Seed.luau": "return 1", "ReplicatedStorage/Other.luau": "return 2" },
    {
      "setup.luau": `require(game:GetService("ReplicatedStorage").Seed)\nreturn nil`,
      "ASpec.luau": `return { a = function() require(game:GetService("ReplicatedStorage").Other) end }`,
      "BSpec.luau": "return { b = function() end }",
    },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Seed", "sync/ReplicatedStorage/Seed.luau"), module("Other", "sync/ReplicatedStorage/Other.luau")] }],
  );
  assert.deepEqual((await reachingSpecs(root, [path.join(root, "sync", "ReplicatedStorage", "Seed.luau")])).map((s) => s.name), ["ASpec", "BSpec"]);
  assert.deepEqual((await reachingSpecs(root, [path.join(root, "sync", "ReplicatedStorage", "Other.luau")])).map((s) => s.name), ["ASpec"]);
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  fs.writeFileSync(path.join(root, "tests", "setup.luau"), "error('setup broke')");
  const report = await executeTests({ root });
  assert.deepEqual(report.rows.map((r) => [r.spec, r.test, r.status]), [["tests/setup.luau", null, "failed"]]);
  assert.equal(report.stats.specs, 0);
  assert.match(reportText(report), /setup\.luau did not load: .*setup broke[\s\S]*0 passed, 1 failed, 0 did not run outside Studio: 1 test in 0 specs/);
});

test("quack test refuses a timeout of 0, and a hub's error is said instead of running a second time", async () => {
  const root = project({ "ReplicatedStorage/A.luau": "return 1" }, { "ASpec.luau": "return { a = function() end }" });
  const lines: string[] = [];
  assert.equal(await runTestCommand({ cwd: root, files: [], testTimeout: 0, json: false, verbose: false, out: (l) => lines.push(l) }), 1);
  assert.match(lines.join("\n"), /--timeout is each test's limit in seconds: above 0/);
  lines.length = 0;
  const code = await runTestCommand({ cwd: root, files: [], json: false, verbose: false, out: (l) => lines.push(l), hub: async () => { throw new Error("the hub took more than 900 s to answer /api/test"); } });
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /Quack Test could not run: the hub could not run it: the hub took more than 900 s/);
  assert.doesNotMatch(lines.join("\n"), /passed/, "nothing ran here");
});

test("Signal:Once and Signal:Wait work on queued RemoteEvent signals fired before listening", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project(
    { "ReplicatedStorage/Ping.luau": "return 1" },
    {
      "SignalQueueSpec.luau": `
local qt = require("@quack/test")
local expect, network = qt.expect, qt.network
local RS = game:GetService("ReplicatedStorage")
return {
  ["Once consumes one queued event without crashing"] = function()
    local ev = Instance.new("RemoteEvent")
    ev.Name = "QueuedOnce"
    ev.Parent = RS
    network.client(function()
      ev:FireServer("first")
      ev:FireServer("second")
    end)
    local got = {}
    network.server(function()
      ev.OnServerEvent:Once(function(_player, v)
        table.insert(got, v)
      end)
    end)
    network.flush()
    expect(#got).toBe(1)
    expect(got[1]).toBe("first")
    local got2 = {}
    network.server(function()
      ev.OnServerEvent:Once(function(_player, v)
        table.insert(got2, v)
      end)
    end)
    network.flush()
    expect(#got2).toBe(1)
    expect(got2[1]).toBe("second")
  end,
  ["Wait returns immediately for a queued event without hanging"] = function()
    local ev = Instance.new("RemoteEvent")
    ev.Name = "QueuedWait"
    ev.Parent = RS
    network.client(function()
      ev:FireServer("hello", 42)
    end)
    local a, b
    network.server(function()
      local _player
      _player, a, b = ev.OnServerEvent:Wait()
    end)
    expect(a).toBe("hello")
    expect(b).toBe(42)
  end,
}
`,
    },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Ping", "sync/ReplicatedStorage/Ping.luau")] }],
  );
  const report = await executeTests({ root, testTimeout: 3 });
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.stats.passed, 2, reportText(report));
  assert.equal(report.stats.failed, 0, reportText(report));
});

/** Whether a process is gone within a few seconds */
async function gone(pid: number): Promise<boolean> {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// quack test --headless, with a fake Studio (its own file; it uses the cache folder set above)
await import("./quacktest_headless.js");

// Item 21 (31/12/26): the review hook's answer goes when the edit's analysis does; a slow spec's
// result comes once with the same session's next edit, never with another session's
test("review hook with a session: answers with the analysis, a slow spec comes once with that session's next edit, a hook with no session waits as before", { timeout: 120000 }, async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-late-"));
  const folder = path.join(tmp, "Game");
  fs.mkdirSync(folder);
  const made = project(
    { "ReplicatedStorage/Slow.luau": "return { v = 1 }", "ReplicatedStorage/Fast.luau": "return { v = 2 }", "ReplicatedStorage/Lone.luau": "return { v = 3 }" },
    {
      "SlowSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["slow"] = function() task.wait(2) expect(require(RS.Slow).v).toBe(99) end }`,
      "FastSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["fast"] = function() expect(require(RS.Fast).v).toBe(2) end }`,
    },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Slow", "sync/ReplicatedStorage/Slow.luau"), module("Fast", "sync/ReplicatedStorage/Fast.luau")] }],
  );
  fs.cpSync(made, folder, { recursive: true });
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "888": { folder, name: "Game" } } });
  const port = await freePort();
  const hub = new QuackHub({ port, registryFile, daemonCli, log: () => {}, editTests: { graceMs: 50, maxWaitMs: 5000 } });
  await hub.start();
  const slow = path.join(folder, "sync", "ReplicatedStorage", "Slow.luau");
  const fast = path.join(folder, "sync", "ReplicatedStorage", "Fast.luau");
  const hook = async (session: string | undefined, file: string) => {
    const out = await reviewAnswer(JSON.stringify({ ...(session ? { session_id: session } : {}), tool_input: { file_path: file } }), { client: "claude", port });
    return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
  };
  // a quack test run of the project queues behind every run before it: when it answers, they ended
  const settle = () => post(port, "/api/test", { root: folder, filter: ["fast"] });
  const count = (text: string, re: RegExp) => (text.match(new RegExp(re, "g")) ?? []).length;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const lateSlow = /Quack Test finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau at \d\d:\d\d:\d\d:\n[^]*?SlowSpec/;
  try {
    // warm: the tree loaded and the analysis thread up
    await post(port, "/api/test", { root: folder });
    await post(port, "/api/analyze", { files: [fast] });

    // session A edits Slow: the answer goes with the analysis, the spec still running
    const t0 = Date.now();
    const a1 = await hook("A", slow);
    assert.ok(Date.now() - t0 < 1500, `answered in ${Date.now() - t0} ms, before the 2 s spec`);
    assert.match(a1, /Quack Test was still running the specs this edit reaches when its analysis answered: their result comes with the answer to a later edit of yours once they end/);
    assert.doesNotMatch(a1, /failed/);
    await settle();
    // session B's edit meanwhile: nothing of A's
    assert.doesNotMatch(await hook("B", fast), /Slow/);
    // A's next edit: the slow failure, naming the edit it belongs to; then never again
    const a2 = await hook("A", fast);
    assert.match(a2, lateSlow);
    assert.match(a2, /SlowSpec\.luau:3  failed  slow: expected 1 \(number\) to be 99/);
    assert.match(a2, /Fix what that edit broke/);
    await settle();
    assert.doesNotMatch(await hook("A", fast), /Slow/, "told once");

    // two sessions editing at once: each gets its own result, once
    const [c1, d1] = await Promise.all([hook("C", slow), hook("D", slow)]);
    assert.match(c1, /still running/);
    assert.match(d1, /still running/);
    await settle();
    const [c2, d2] = await Promise.all([hook("C", fast), hook("D", fast)]);
    assert.equal(count(c2, /finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau/), 1);
    assert.equal(count(d2, /finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau/), 1);

    // no session named: the hook waits for the specs as before, and the failure comes in this answer
    const n1 = await hook(undefined, slow);
    assert.match(n1, /Quack Test, the specs this edit reaches: .*1 failed/);
    assert.doesNotMatch(n1, /still running|finished after/);

    // specs that end before the analysis answers (here: no analysis asked, the longest wait) come in the same answer
    const inline = (await post(port, "/api/test", { feature: "edit", files: [slow], session: "F", edit: "no-analysis" })).body;
    assert.equal(inline.deferred, undefined);
    assert.deepEqual(inline.reports[0].rows.map((r: any) => [r.test, r.status]), [["slow", "failed"]]);

    // no next edit: the play's start tells the failure (the edit's, as soon as its run ends, or its own run's)
    assert.match(await hook("E", slow), /still running/);
    const play = (await post(port, "/api/test", { feature: "play", placeId: "888" })).body;
    assert.match((play.report ? playText(play.report) : "") + lateText(play.late ?? []), /tests\/SlowSpec\.luau:3  failed/);
    // and E's result still waits for its next edit
    await settle();
    assert.match(await hook("E", fast), lateSlow);

    // an edit no spec reaches is never told of specs still running
    assert.doesNotMatch(await hook("H", path.join(folder, "sync", "ReplicatedStorage", "Lone.luau")), /still running/);
    // past the ten kept per session the oldest go, and the answer says how many
    const many = hub.tests as any;
    for (let i = 0; i < 12; i++) many.keepLate("G", { files: [`sync/ReplicatedStorage/M${i}.luau`], at: Date.now(), reports: [{ root: folder, rows: [{ spec: "tests/MSpec.luau", test: `m${i}`, status: "failed", message: "boom" }], stats: { passed: 0, failed: 1, notRun: 0, specs: 1, ms: 1, tree: "x" } }] });
    const g = await hook("G", fast);
    assert.match(g, /Quack Test: 2 earlier results of your edits ended late and were not kept/);
    assert.equal(count(g, /finished after the answer to your edit of sync\/ReplicatedStorage\/M\d+\.luau/), 10);
    assert.doesNotMatch(g, /M0\.luau|M1\.luau/, "the oldest went");
    // results kept past six hours are not told as if fresh: the answer says they were not kept
    // (a newer result of the session does not renew an older one)
    many.keepLate("X", { files: ["sync/ReplicatedStorage/Old.luau"], at: Date.now() - 7 * 3600_000, reports: [{ root: folder, rows: [{ spec: "tests/OldSpec.luau", test: "old", status: "failed", message: "boom" }], stats: { passed: 0, failed: 1, notRun: 0, specs: 1, ms: 1, tree: "x" } }] });
    const x = await hook("X", fast);
    assert.match(x, /Quack Test: 1 earlier result of your edits ended late and was not kept/);
    assert.doesNotMatch(x, /Old\.luau/);
    await settle();
    // the longest wait passed before the reach could say what the edit reaches: said so
    many.options.maxWaitMs = 300;
    many.reachCount = () => new Promise(() => {});
    const ahead = post(port, "/api/test", { root: folder, filter: ["slow"] });
    await wait(100);
    assert.match(await hook("W", fast), /Quack Test could not yet tell which specs this edit reaches when its answer had to go/);
    delete many.reachCount;
    many.options.maxWaitMs = 5000;
    await ahead;
    await settle();
    assert.match(await hook("W", fast), /finished after the answer to your edit of sync\/ReplicatedStorage\/Fast\.luau[^]*?passed/);
  } finally {
    await hub.stop();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // a file still held on Windows: the OS temp folder takes it later
    }
  }
});

// Item 21, second round (reviewers' repros): the answer goes early only where a play's start
// tells a red spec, never waits behind another run, and counts a spec the edit named itself
test("review hook with a session: defers only where a play tells a red spec, a spec edited counts, another run never holds the answer, a play after a commit tells it", { timeout: 120000 }, async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-late2-"));
  const folder = path.join(tmp, "Game");
  fs.mkdirSync(folder);
  const made = project(
    { "ReplicatedStorage/Slow.luau": "return { v = 99 }", "ReplicatedStorage/Lone.luau": "return { v = 3 }", "ReplicatedStorage/Mix.luau": "return { v = 1 }" },
    {
      "SlowSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["slow"] = function() task.wait(2) expect(require(RS.Slow).v).toBe(99) end }`,
      "MixSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["ok"] = function() expect(require(RS.Mix).v).toBe(require(RS.Mix).v) end, ["bad"] = function() task.wait(1) expect(require(RS.Mix).v).toBe(99) end }`,
    },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Slow", "sync/ReplicatedStorage/Slow.luau"), module("Lone", "sync/ReplicatedStorage/Lone.luau"), module("Mix", "sync/ReplicatedStorage/Mix.luau")] }],
  );
  fs.cpSync(made, folder, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
  git("init", "-q");
  git("add", "sync", "tests");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "green");
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "889": { folder, name: "Game" } } });
  const port = await freePort();
  const hub = new QuackHub({ port, registryFile, daemonCli, log: () => {}, editTests: { graceMs: 50, maxWaitMs: 5000 } });
  await hub.start();
  const slow = path.join(folder, "sync", "ReplicatedStorage", "Slow.luau");
  const lone = path.join(folder, "sync", "ReplicatedStorage", "Lone.luau");
  const spec = path.join(folder, "tests", "SlowSpec.luau");
  const hook = async (session: string, input: object) => {
    const out = await reviewAnswer(JSON.stringify({ session_id: session, tool_input: input }), { client: "claude", port });
    return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
  };
  const settle = () => post(port, "/api/test", { root: folder, filter: ["__none__"] });
  const timed = async <T>(work: () => Promise<T>) => {
    const t0 = Date.now();
    const value = await work();
    return { value, ms: Date.now() - t0 };
  };
  try {
    await post(port, "/api/test", { root: folder });
    fs.writeFileSync(slow, "return { v = 1 }");

    // play's specs off: nothing would tell a late red spec, so the answer waits and carries it
    await post(port, "/api/automation", { placeId: "889", values: { playTests: false } });
    const noPlay = await timed(() => hook("A", { file_path: slow }));
    assert.match(noPlay.value, /tests\/SlowSpec\.luau:3  failed  slow: expected 1 \(number\) to be 99/);
    assert.doesNotMatch(noPlay.value, /still running/);
    assert.ok(noPlay.ms > 1500, `waited for the spec: ${noPlay.ms} ms`);
    // the hub's own longest wait never cuts it short: only the hook's limit does, as before
    const tests = hub.tests as any;
    tests.options.maxWaitMs = 300;
    assert.match(await hook("A1", { file_path: slow }), /tests\/SlowSpec\.luau:3  failed/);
    tests.options.maxWaitMs = 5000;
    // the hook gives up first (its 8 s, here 0.8 s): it says so, and the result comes with the session's next edit
    const long = await timed(async () => {
      const out = await reviewAnswer(JSON.stringify({ session_id: "A2", tool_input: { file_path: slow } }), { client: "claude", port, testsWaitMs: 800 });
      return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
    });
    assert.match(long.value, /Quack Test was still running the specs this edit reaches after 1 s: their result comes with the answer to a later edit of yours/);
    assert.ok(long.ms < 1500, `${long.ms} ms`);
    await settle();
    assert.match(await hook("A2", { file_path: lone }), /finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau[^]*?expected 1 \(number\) to be 99/);
    await post(port, "/api/automation", { placeId: "889", values: { playTests: null } });

    // a spec edited itself is known at once: the answer goes with the analysis, alone or with a module no spec reaches
    const specEdit = await timed(() => hook("B", { file_path: spec }));
    assert.match(specEdit.value, /still running the specs this edit reaches when its analysis answered/);
    assert.ok(specEdit.ms < 1500, `${specEdit.ms} ms`);
    await settle();
    const multi = await timed(() => hook("C", { edits: [{ file_path: spec }, { file_path: lone }] }));
    assert.match(multi.value, /still running/);
    assert.ok(multi.ms < 1500, `${multi.ms} ms`);
    await settle();

    // an edit no spec reaches never waits behind another session's run
    assert.match(await hook("D", { file_path: slow }), /still running/);
    const behind = await timed(() => hook("E", { file_path: lone }));
    assert.equal(behind.value, "");
    assert.ok(behind.ms < 1000, `answered in ${behind.ms} ms, behind a 2 s run`);

    // D's red spec, committed since: the play's diff is empty, and its start still tells it
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "red");
    // (another game's run still going never holds this play's start)
    const other = path.join(tmp, "Other");
    fs.cpSync(made, other, { recursive: true });
    saveRegistry(registryFile, { places: { "889": { folder, name: "Game" }, "890": { folder: other, name: "Other" } } });
    const otherSlow = path.join(other, "sync", "ReplicatedStorage", "Slow.luau");
    fs.writeFileSync(otherSlow, "return { v = 4 }");
    await post(port, "/api/test", { root: other });
    assert.match(await hook("O", { file_path: otherSlow }), /still running/);
    const playTimed = await timed(() => post(port, "/api/test", { feature: "play", placeId: "889" }));
    assert.ok(playTimed.ms < 1500, `the play waited ${playTimed.ms} ms for another game's spec`);
    const play = playTimed.value.body;
    assert.equal(play.report, undefined, "nothing changed since the commit: no run");
    assert.match(lateText(play.late), /Quack Test finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau at [^]*?tests\/SlowSpec\.luau:3  failed/);
    // and it still goes with D's next edit; a second play does not tell it again
    assert.match(await hook("D", { file_path: lone }), /finished after the answer to your edit of sync\/ReplicatedStorage\/Slow\.luau[^]*?failed/);
    assert.equal((await post(port, "/api/test", { feature: "play", placeId: "889" })).body.late, undefined, "told at one play");

    // taken by the session's next edit first: the play still tells it
    fs.writeFileSync(slow, "return { v = 9 }");
    assert.match(await hook("H2", { file_path: slow }), /still running/);
    await settle();
    assert.match(await hook("H2", { file_path: lone }), /expected 9 \(number\) to be 99/);
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "nine");
    assert.match(lateText((await post(port, "/api/test", { feature: "play", placeId: "889" })).body.late ?? []), /expected 9 \(number\) to be 99/);

    // fixed by a later edit and committed: a play tells no red it no longer has
    fs.writeFileSync(slow, "return { v = 10 }");
    assert.match(await hook("J", { file_path: slow }), /still running/);
    await settle();
    fs.writeFileSync(slow, "return { v = 99 }");
    assert.match(await hook("J2", { file_path: slow }), /still running/);
    await settle();
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "fixed");
    assert.doesNotMatch(lateText((await post(port, "/api/test", { feature: "play", placeId: "889" })).body.late ?? []), /expected 10/);

    // a spec with one test passing and one failing: the passing one hides nothing at a play
    const mix = path.join(folder, "sync", "ReplicatedStorage", "Mix.luau");
    fs.writeFileSync(mix, "return { v = 2 }");
    assert.match(await hook("K", { file_path: mix }), /still running/);
    await settle();
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "mix");
    assert.match(lateText((await post(port, "/api/test", { feature: "play", placeId: "889" })).body.late ?? []), /MixSpec\.luau:\d+  failed  bad: expected 2 \(number\) to be 99/);

    // a spec the play runs again is told by the play's own report, not as late
    fs.writeFileSync(slow, "return { v = 5 }");
    assert.match(await hook("F", { file_path: slow }), /still running/);
    await settle();
    const rerun = (await post(port, "/api/test", { feature: "play", placeId: "889" })).body;
    assert.match(playText(rerun.report), /expected 5 \(number\) to be 99/);
    assert.equal(rerun.late, undefined);

    // a worktree of the place: its late red spec is told at the place's own play too
    const wt = path.join(tmp, "Game-wt");
    git("worktree", "add", "-q", wt);
    const wtSlow = path.join(wt, "sync", "ReplicatedStorage", "Slow.luau");
    fs.writeFileSync(wtSlow, "return { v = 7 }");
    assert.match(await hook("G", { file_path: wtSlow }), /still running/);
    const placePlay = (await post(port, "/api/test", { feature: "play", placeId: "889" })).body;
    assert.match(lateText(placePlay.late), /your edit of sync\/ReplicatedStorage\/Slow\.luau[^]*?expected 7 \(number\) to be 99/);

    // a failure no one was told yet is told at the next play however late it comes (the next morning)
    await settle();
    fs.writeFileSync(slow, "return { v = 11 }");
    assert.match(await hook("N", { file_path: slow }), /still running/);
    await settle();
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "eleven");
    for (const r of (hub.tests as any).forPlay) r.at -= 8 * 3600_000;
    assert.match(lateText((await post(port, "/api/test", { feature: "play", placeId: "889" })).body.late ?? []), /expected 11 \(number\) to be 99/);

    // the play's own run is never cut by the wait for edits' runs: its report comes whole, as before
    (hub.tests as any).options.playLateWaitMs = 300;
    fs.writeFileSync(slow, "return { v = 12 }");
    const own = (await post(port, "/api/test", { feature: "play", placeId: "889" })).body;
    assert.match(playText(own.report), /expected 12 \(number\) to be 99/);
    (hub.tests as any).options.playLateWaitMs = undefined;
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "twelve");

    // one edit over two games: each game's play waits for its own run only, and tells its own failure
    await settle();
    await post(port, "/api/test", { root: other, filter: ["__none__"] });
    fs.writeFileSync(slow, "return { v = 8 }");
    fs.writeFileSync(otherSlow, "return { v = 6 }");
    assert.match(await hook("M", { edits: [{ file_path: slow }, { file_path: otherSlow }] }), /still running/);
    // (committed: this play runs nothing of its own, it only waits for the edit's run in its game)
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", "eight");
    const first = await timed(() => post(port, "/api/test", { feature: "play", placeId: "889" }));
    assert.ok(first.ms < 3500, `the first game's play waited ${first.ms} ms (the second game's spec ends at about 4 s)`);
    assert.match(lateText(first.value.body.late ?? []), /expected 8 \(number\) to be 99/);
    assert.doesNotMatch(lateText(first.value.body.late ?? []), /expected 6/);
    await post(port, "/api/test", { root: other, filter: ["__none__"] });
    const second = (await post(port, "/api/test", { feature: "play", placeId: "890" })).body;
    assert.match(playText(second.report) + lateText(second.late ?? []), /expected 6 \(number\) to be 99/);
  } finally {
    await hub.stop();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // a file still held on Windows: the OS temp folder takes it later
    }
  }
});

// Item 21, last round: on every way out, an edit's late spec failure is either in an answer that
// reached its client or still pending (for the next edit or play); a play tells an edit's failure
// as soon as that edit's run ends, without waiting for its own run behind it
test("late spec failures: told as soon as the edit's run ends at a play, and on every way out either delivered or still pending", { timeout: 120000 }, async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-pending-"));
  const folder = path.join(tmp, "Game");
  fs.mkdirSync(folder);
  const made = project(
    { "ReplicatedStorage/Slow.luau": "return { v = 99 }", "ReplicatedStorage/Lone.luau": "return { v = 3 }" },
    { "SlowSpec.luau": `local RS = game:GetService("ReplicatedStorage")
local expect = require("@quack/test").expect
return { ["slow"] = function() task.wait(2) expect(require(RS.Slow).v).toBe(99) end }` },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [module("Slow", "sync/ReplicatedStorage/Slow.luau"), module("Lone", "sync/ReplicatedStorage/Lone.luau")] }],
  );
  fs.cpSync(made, folder, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "pipe" });
  git("init", "-q");
  git("add", "sync", "tests");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "green");
  const commit = (m: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qam", m);
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "891": { folder, name: "Game" } } });
  const port = await freePort();
  const hub = new QuackHub({ port, registryFile, daemonCli, log: () => {}, editTests: { graceMs: 50, maxWaitMs: 5000 } });
  await hub.start();
  const tests = hub.tests as any;
  const slow = path.join(folder, "sync", "ReplicatedStorage", "Slow.luau");
  const lone = path.join(folder, "sync", "ReplicatedStorage", "Lone.luau");
  const hook = async (session: string, file: string) => {
    const out = await reviewAnswer(JSON.stringify({ session_id: session, tool_input: { file_path: file } }), { client: "claude", port });
    return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : "";
  };
  const settle = () => post(port, "/api/test", { root: folder, filter: ["__none__"] });
  // still pending for a play: listed and not told at one yet
  const pendingAtPlay = (needle: string) =>
    tests.forPlay.some((r: any) => r.reports.some((rep: any) => !tests.toldAtPlay.has(rep) && rep.rows.some((row: any) => row.status !== "passed" && String(row.message).includes(needle))));
  const told = (answer: any, needle: string) => ((answer.report ? playText(answer.report) : "") + lateText(answer.late ?? [])).includes(needle);
  try {
    await post(port, "/api/test", { root: folder });

    // 1. a play right after the edit: the edit's failure comes when its run ends, not after the play's own run queued behind it
    fs.writeFileSync(slow, "return { v = 21 }");
    assert.match(await hook("P1", slow), /still running/);
    const t0 = Date.now();
    const first = (await post(port, "/api/test", { feature: "play", placeId: "891" })).body;
    const ms = Date.now() - t0;
    assert.ok(told(first, "expected 21"), JSON.stringify(first));
    assert.equal(first.lateRunning, true, "its own run still going: said so");
    assert.ok(ms < 3500, `told at ${ms} ms, the play's own run ends at about 4 s`);
    // its own run, not in that answer, is pending for the next play
    await settle();
    assert.ok(pendingAtPlay("expected 21"), "the play's own run's failure is pending");

    // 2. the client gave up before the answer: nothing counts as told, the next play tells it
    fs.writeFileSync(slow, "return { v = 22 }");
    assert.match(await hook("P2", slow), /still running/);
    await settle();
    commit("twenty-two");
    assert.deepEqual(await tests.beforePlay("891", undefined, () => false), {});
    assert.ok(pendingAtPlay("expected 22"), "a cancelled play leaves it pending");
    const again = (await post(port, "/api/test", { feature: "play", placeId: "891" })).body;
    assert.ok(told(again, "expected 22"), JSON.stringify(again));
    assert.ok(!pendingAtPlay("expected 22"), "delivered: no longer pending at a play");

    // 3. the session's next edit whose answer cannot reach its hook: the result stays for the one after
    fs.writeFileSync(slow, "return { v = 23 }");
    assert.match(await hook("P3", slow), /still running/);
    await settle();
    const lost = await tests.edited([lone], { session: "P3", edit: "lost", open: () => false });
    assert.equal(lost.late, undefined, "not taken into a closed connection");
    assert.match(await hook("P3", lone), /expected 23 \(number\) to be 99/);

    // 4. no edit's run going: the play's own run is waited for and its report comes whole, as before
    commit("twenty-three");
    fs.writeFileSync(slow, "return { v = 24 }");
    const own = (await post(port, "/api/test", { feature: "play", placeId: "891" })).body;
    assert.match(playText(own.report), /expected 24 \(number\) to be 99/);
    assert.equal(own.lateRunning, undefined);
  } finally {
    await hub.stop();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // a file still held on Windows: the OS temp folder takes it later
    }
  }
});
