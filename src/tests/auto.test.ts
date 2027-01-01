import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QuackHub } from "../hub/hub.js";
import { saveRegistry } from "../hub/registry.js";
import { autoEnabled, autoSettingsPath, readAutoSettings, writeAutoSettings } from "../auto/settings.js";
import { readLinkedGames } from "../auto/linkedGames.js";
import { ResidentAnalysis } from "../auto/resident.js";
import { fileKey } from "../analyze/tree.js";
import { editedFiles, reviewAnswer, reviewOutput } from "../control/review.js";

// What runs on its own (his call, 12/11/26): the review after each AI edit, the panel of each
// place, through the hub's resident analysis

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonCli = path.join(here, "..", "cli.js");
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 20000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(50);
  }
}

function call(port: number, method: "GET" | "POST", pathname: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

function project(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, "sync", rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

const CONFIG = "local M = {}\nfunction M.getSpeed() return 16 end\nreturn M\n";
const USER = 'local Config = require(game:GetService("ReplicatedStorage").Config)\nprint(Config.getSpeed())\n';

test("automation settings: per flavor next to the registry, a place may differ, null follows the global again, unknown keys stay", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-auto-"));
  assert.equal(autoSettingsPath(path.join(dir, "hub.json")), path.join(dir, "automation.json"));
  assert.equal(autoSettingsPath(path.join(dir, "hub-dev.json")), path.join(dir, "automation-dev.json"));
  const file = path.join(dir, "automation-dev.json");
  fs.writeFileSync(file, JSON.stringify({ newer: { kept: true } }));
  let s = readAutoSettings(file);
  assert.deepEqual(s.global, { review: true, panel: true, errors: true, precommit: false, tests: true, playTests: true }, "the pre-commit check starts off; Quack Test runs on its own");
  s = writeAutoSettings(file, { global: { panel: false }, place: { placeId: "42", values: { precommit: true } } });
  assert.equal(autoEnabled(s, "panel", "42"), false);
  assert.equal(autoEnabled(s, "precommit", "42"), true);
  assert.equal(autoEnabled(s, "precommit", "7"), false);
  assert.equal(autoEnabled(s, "precommit"), false);
  s = writeAutoSettings(file, { place: { placeId: "42", values: { precommit: null } } });
  assert.deepEqual(s.places, {}, "a place with no value of its own is gone");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).newer, { kept: true });
});

test("resident analysis: a second run re-reads only what changed, and names what an edit broke in another file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-resident-"));
  project(root, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER });
  const resident = new ResidentAnalysis();
  const configFile = path.join(root, "sync", "ReplicatedStorage", "Config.luau");
  const first = await resident.run({ root, files: [configFile], placeFolders: [] });
  assert.deepEqual(first.findings, []);
  assert.deepEqual(first.elsewhere, []);
  // the module renames its function: the caller in another file is now wrong
  await wait(80);
  fs.writeFileSync(configFile, CONFIG.replace("getSpeed", "getWalkSpeed"));
  const second = await resident.run({ root, files: [configFile], placeFolders: [] });
  assert.deepEqual(second.findings, [], "the edited file itself is fine");
  assert.deepEqual(second.elsewhere.map((f) => [path.basename(f.file), f.rule]), [["User.server.luau", "missing-member"]]);
  // the same finding is not new after the next edit
  await wait(80);
  fs.writeFileSync(configFile, CONFIG.replace("getSpeed", "getWalkSpeed") + "-- touched\n");
  const third = await resident.run({ root, files: [configFile], placeFolders: [] });
  assert.deepEqual(third.elsewhere, []);
  // a script created just now (no sourcemap node yet) gets only what its text says
  const fresh = path.join(root, "sync", "ReplicatedStorage", "Fresh.luau");
  fs.writeFileSync(fresh, "local x = script.Parent.Nothing.Here\nreturn x\n");
  assert.deepEqual((await resident.run({ root, files: [fresh], placeFolders: [] })).findings, []);
});

test("review hook: the files a call wrote (Claude Code, Codex's patch, Cursor), the answer in each client's format, silent on any failure", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "quack-review-"));
  assert.deepEqual(editedFiles({ tool_name: "Edit", cwd, tool_input: { file_path: path.join(cwd, "a.luau") } }), [path.join(cwd, "a.luau")]);
  assert.deepEqual(editedFiles({ tool_name: "Write", cwd, tool_input: { file_path: path.join(cwd, "a.ts") } }), [], "not Luau");
  const patch = "*** Begin Patch\n*** Update File: sync/b.luau\n@@\n-x\n+y\n*** Add File: sync/c.lua\n+z\n*** Update File: README.md\n*** End Patch";
  assert.deepEqual(editedFiles({ tool_name: "apply_patch", cwd, tool_input: { command: patch } }), [path.join(cwd, "sync", "b.luau"), path.join(cwd, "sync", "c.lua")]);
  assert.deepEqual(editedFiles({ tool_name: "apply_patch", cwd, tool_input: { command: ["apply_patch", patch] } }).length, 2, "argv with the patch last");

  const file = path.join(cwd, "a.luau");
  fs.writeFileSync(file, "print(1)\n");
  const stdin = JSON.stringify({ tool_name: "Edit", cwd, tool_input: { file_path: file } });
  const finding = { file: "sync/a.luau", line: 3, column: 1, rule: "undefined-variable", message: "x is not defined" };
  const claude = JSON.parse(await reviewAnswer(stdin, { client: "claude", port: 1, ask: async () => ({ findings: [finding], elsewhere: [] }) }));
  assert.equal(claude.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(claude.hookSpecificOutput.additionalContext, /^Quack's analysis found 1 problem in the file\(s\) just edited:\nsync\/a\.luau:3:1 {2}undefined-variable {2}x is not defined/);
  assert.equal(claude.decision, undefined, "never blocks");
  const cursor = JSON.parse(await reviewAnswer(stdin, { client: "cursor", port: 1, ask: async () => ({ findings: [finding], elsewhere: [] }) }));
  assert.match(cursor.additional_context, /undefined-variable/);
  assert.equal(await reviewAnswer(stdin, { client: "claude", port: 1, ask: async () => ({ findings: [], elsewhere: [] }) }), "", "nothing found: silent");
  assert.equal(await reviewAnswer(stdin, { client: "claude", port: 1, ask: async () => ({ disabled: true, findings: [], elsewhere: [] }) }), "", "turned off in the app: silent");
  assert.equal(await reviewAnswer(stdin, { client: "claude", port: 1, ask: async () => { throw new Error("ECONNREFUSED"); } }), "", "hub down: silent");
  assert.equal(await reviewAnswer(stdin, { client: "cursor", port: 1, ask: async () => { throw new Error("ECONNREFUSED"); } }), "{}");
  assert.equal(await reviewAnswer("not json", { client: "claude", port: 1 }), "");
  assert.equal(reviewOutput("codex", ""), "");

  // Antigravity: the payloads agy 1.6.1 sent on 19/12/26; only a call that wrote counts, and the
  // answer replaces the tool's result (agy reads nothing else after a tool)
  const agy = (name: string, args: object, extra: object = {}) => ({ hookEventName: "PostToolUse", cwd, workspacePaths: [cwd], toolCall: { id: "t", name, args }, ...extra });
  assert.deepEqual(editedFiles(agy("edit_file", { Path: file, Target: "print(1)", Replacement: "print(2)" })), [file]);
  assert.deepEqual(editedFiles(agy("write_file", { Path: file, Content: "x" })), [file]);
  assert.deepEqual(editedFiles(agy("read_file", { Path: file })), [], "a read writes nothing");
  assert.deepEqual(editedFiles(agy("edit_file", { Path: file, Target: "a", Replacement: "b" }, { error: "exit status 1" })), [], "a failed call wrote nothing");
  assert.deepEqual(editedFiles(agy("run_command", { CommandLine: "echo a.luau" })), []);
  const agyStdin = JSON.stringify(agy("edit_file", { Path: file, Target: "print(1)", Replacement: "print(2)" }));
  const agyOut = JSON.parse(await reviewAnswer(agyStdin, { client: "antigravity", port: 1, ask: async () => ({ findings: [finding], elsewhere: [] }) }));
  assert.deepEqual(Object.keys(agyOut), ["overwriteResult"], "agy parses its answer strictly: no other key");
  assert.match(agyOut.overwriteResult, /^The edit was applied\.\n\nQuack's analysis found 1 problem/);
  assert.equal(await reviewAnswer(agyStdin, { client: "antigravity", port: 1, ask: async () => ({ findings: [], elsewhere: [] }) }), "{}", "nothing found: the tool's own result stays");
  assert.equal(await reviewAnswer("not json", { client: "antigravity", port: 1 }), "{}");
});

test("hub: /api/analyze answers a review from the resident analysis, honours the setting, and the panel follows a place's edits", { timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-hub-auto-"));
  const folder = path.join(tmp, "Game");
  project(folder, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER });
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "555": { folder, name: "Game" } } });
  const port = await freePort();
  const hub = new QuackHub({ port, registryFile, daemonCli, log: () => {}, auto: { debounceMs: 100 } });
  await hub.start();
  try {
    // the panel runs at start, then on each change of a script
    await waitFor(async () => (await call(port, "GET", "/api/analysis?placeId=555")).body.state === "ready");
    assert.deepEqual((await call(port, "GET", "/api/analysis?placeId=555")).body.findings, []);
    const configFile = path.join(folder, "sync", "ReplicatedStorage", "Config.luau");
    fs.writeFileSync(configFile, CONFIG.replace("getSpeed", "getWalkSpeed"));
    await waitFor(async () => (await call(port, "GET", "/api/analysis?placeId=555")).body.findings.length === 1);
    const panel = (await call(port, "GET", "/api/analysis?placeId=555")).body;
    assert.equal(panel.findings[0].file, "sync/ServerScriptService/User.server.luau");
    assert.equal(panel.findings[0].rule, "missing-member");
    const state = (await call(port, "GET", "/api/state")).body;
    assert.equal(state.places.find((p: any) => p.placeId === "555").findings, 1, "the place list carries the count");

    // the review: the edited file's findings, relative to its project
    const user = path.join(folder, "sync", "ServerScriptService", "User.server.luau");
    const review = (await call(port, "POST", "/api/analyze", { files: [user] })).body;
    assert.equal(review.placeId, "555");
    assert.deepEqual(review.findings.map((f: any) => [f.file, f.rule]), [["sync/ServerScriptService/User.server.luau", "missing-member"]]);
    assert.equal((await call(port, "POST", "/api/analyze", { files: ["relative.luau"] })).status, 400);

    // turned off for this place in the app: nothing runs; the panel stops for it
    const set = await call(port, "POST", "/api/automation", { placeId: "555", values: { review: false, panel: false } });
    assert.equal(set.body.effective["555"].review, false);
    assert.equal(set.body.effective["555"].precommit, false, "the pre-commit check starts off");
    assert.equal((await call(port, "POST", "/api/analyze", { files: [user] })).body.disabled, true);
    assert.equal((await call(port, "GET", "/api/analysis?placeId=555")).body.state, "off");
    assert.equal((await call(port, "POST", "/api/automation", { placeId: "999", values: { panel: true } })).status, 404);
    assert.equal((await call(port, "POST", "/api/automation", { global: { panel: "yes" } })).status, 400);
    assert.equal(readAutoSettings(autoSettingsPath(registryFile)).places["555"].review, false, "kept in automation-dev.json, next to the registry");
  } finally {
    await hub.stop();
  }
});

test("production errors: the first check only learns, a new hash later is told once with its file and line, a refused key is said once and asked a day later", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-errors-"));
  const folder = path.join(tmp, "Game");
  project(folder, { "ServerScriptService/Shop.server.luau": "print(1)\n" });
  fs.writeFileSync(path.join(folder, "sourcemap.json"), JSON.stringify({
    name: "Game", className: "DataModel", children: [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Shop", className: "Script", filePaths: ["sync/ServerScriptService/Shop.server.luau"] }] }],
  }));
  let now = Date.parse("2026-11-12T12:00:00Z");
  let hashes = ["1", "2"];
  let refuse = false;
  const asked: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fake = (async (url: string) => {
    asked.push(url.replace(/\?.*/, ""));
    if (url.includes("/universes/v1/places/")) return json({ universeId: 42 });
    if (refuse) return json({ message: "Forbidden" }, 403);
    if (url.includes("/analytics-query-api/")) return json({ done: true, response: { values: hashes.map((h) => ({ breakdowns: [{ dimension: "MessageHash", value: h }], dataPoints: [{ value: 5 }] })) } });
    const ids = new URL(url).searchParams.getAll("messageHashIds");
    // "77": no path in the message, and Roblox's own CorePackages frame above the game's (the live shape, 08/12/26)
    return json({ values: ids.map((id) => ({ id, logSource: "Server", ...(id === "77"
      ? { message: "attempt to call a nil value", stacktrace: "CorePackages.Workspace.Packages._Workspace.Promise.Promise, line 9 - function run\nScript 'ServerScriptService.Shop', Line 21 - function buy" }
      : { message: `ServerScriptService.Shop:7: attempt to index nil (${id})` }), firstSeenUtc: id === "old" ? "2026-01-01T00:00:00Z" : new Date(now).toISOString() })) });
  }) as typeof fetch;
  const lines: string[] = [];
  const { ErrorsWatch } = await import("../auto/errorsWatch.js");
  const file = path.join(tmp, "production-errors-dev.json");
  const options = { file, places: () => ({ "555": { folder, name: "Game" } }), enabled: () => true, log: (l: string) => lines.push(l), env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => now, apiKey: async () => "key" } as any };
  const watch = new ErrorsWatch(options);

  let view = await watch.check("555");
  assert.equal(view.state, "ready");
  assert.deepEqual(view.fresh, [], "the first check only learns what is there");
  assert.equal(asked.filter((a) => a.includes("log-details")).length, 0, "and asks no details for it");

  // an hour later: one new hash (with its file and line), and one that was out of the top 100 before
  now += 3600_000;
  hashes = ["1", "2", "3", "old"];
  view = await watch.check("555");
  assert.deepEqual(view.fresh.map((e) => [e.hash, e.at, e.source]), [["3", "sync/ServerScriptService/Shop.server.luau:7", "Server"]]);
  assert.equal(asked.filter((a) => a.includes("log-details")).length, 2, "details only for the hashes not seen, and once more with the place id for the new one's version");
  assert.equal(asked.filter((a) => a.includes("play-sessions") || a.includes("client-sessions")).length, 0, "a server error: no example searched");
  assert.equal(view.fresh[0].exampleSearch?.done, "server");
  assert.equal(watch.summary("555").newErrors, 1);
  assert.match(watch.summary("555").latestError!.message!, /attempt to index nil \(3\)/);

  // kept on disk: a hub started again (an update) tells nothing twice
  const again = new ErrorsWatch(options);
  now += 3600_000;
  assert.deepEqual((await again.check("555")).fresh.map((e) => e.hash), ["3"]);
  again.dismiss("555");
  assert.deepEqual(again.view("555").fresh, []);
  assert.equal(again.summary("555").newErrors, undefined);

  // a key without universe.analytics:read: said once, then left alone for a day
  refuse = true;
  now += 3600_000;
  view = await again.check("555");
  assert.equal(view.state, "problem");
  assert.match(view.problem!, /universe\.analytics:read/);
  const told = lines.filter((l) => l.includes("not read")).length;
  assert.equal(told, 1);
  const before = asked.length;
  now += 3600_000;
  again.tick();
  await wait(50);
  assert.equal(asked.length, before, "not asked again within a day");
  now += 24 * 3600_000;
  refuse = false;
  again.tick();
  await waitFor(() => again.view("555").state === "ready");

  // A stack whose top frame is Roblox's CorePackages: the game's frame under it names the file
  now += 3600_000;
  hashes = [...hashes, "77"];
  const core = await again.check("555");
  assert.deepEqual(core.fresh.filter((e) => e.hash === "77").map((e) => e.at), ["sync/ServerScriptService/Shop.server.luau:21"]);

  // no key saved: no request at all, nothing to say
  const keyless = new ErrorsWatch({ ...options, file: path.join(tmp, "other.json"), env: { ...options.env, apiKey: async () => undefined } });
  const count = asked.length;
  assert.deepEqual((await keyless.check("555")).fresh, []);
  assert.equal(asked.length, count);
});

// Observability phase 2 (his call, 08/12/26): the example session of a new client error
function exampleFake() {
  const sid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const sessionOf = (i: number, exitReason: string) => ({
    playSessionId: sid(i), universeId: "42", placeId: "555", placeName: "Main", placeVersion: 291, jobId: `32b0ecda-1f2e-4c3d-9a8b-${String(i).padStart(12, "0")}`,
    platform: "Phone", os: "Android", exitReason, startedTime: "2026-12-08T10:00:00Z", durationMilliseconds: 600_000, hasSessionLog: true,
  });
  const s = {
    now: Date.parse("2026-12-08T12:00:00Z"),
    hashes: ["9000"] as string[],
    messages: {
      "1001": { logSource: "Client", message: "[RemoteGuard] dropei GachaRoll de <Player>: 26/s acima do limite 25/s" },
      "2001": { logSource: "Server", message: "ServerScriptService.Shop:7: attempt to index nil" },
    } as Record<string, { logSource: string; message: string }>,
    crashed: Array.from({ length: 30 }, (_, i) => sessionOf(i + 1, "Crashed")),
    ended: Array.from({ length: 30 }, (_, i) => sessionOf(i + 101, "Ended")),
    /** Session ids whose log holds the searched text */
    hits: new Set<string>(),
    /** Session ids whose log answers 504 every time */
    failing: new Set<string>(),
    refuseSessions: false,
    /** How far the clock moves on each request, as a real Open Cloud request takes time */
    stepMs: 0,
    gate: undefined as Promise<void> | undefined,
    queries: [] as any[],
    logReads: [] as URL[],
    details: [] as URL[],
    sid,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    s.now += s.stepMs;
    if (url.pathname.includes("/universes/v1/places/")) return json({ universeId: 42 });
    if (url.pathname.includes("/analytics-query-api/")) return json({ done: true, response: { values: s.hashes.map((h) => ({ breakdowns: [{ dimension: "MessageHash", value: h }], dataPoints: [{ value: 5 }] })) } });
    if (url.pathname.endsWith("/log-details")) {
      s.details.push(url);
      const byPlace = url.searchParams.get("placeId") === "555";
      return json({ values: url.searchParams.getAll("messageHashIds").map((id) => ({ id, firstSeenUtc: new Date(s.now).toISOString(), ...(s.messages[id] ?? { logSource: "Client", message: `attempt to index nil with 'Price' ${id}` }), ...(byPlace ? { firstSeenPlaceVersion: 291 } : {}) })) });
    }
    if (url.pathname.endsWith("/play-sessions/query")) {
      if (s.gate) await s.gate;
      if (s.refuseSessions) return json({ message: "Forbidden" }, 403);
      const body = JSON.parse(String(init.body));
      s.queries.push(body);
      const list = body.exitReasons?.[0] === "Crashed" ? s.crashed : s.ended;
      return json({ playSessions: list, totalCount: list.length });
    }
    const log = /\/client-sessions\/([^/]+)\/logs$/.exec(url.pathname);
    if (log) {
      s.logReads.push(url);
      if (s.failing.has(log[1])) return new Response("upstream request timeout", { status: 504 });
      const hit = s.hits.has(log[1]) && /search == "/.test(url.searchParams.get("Filter") ?? "");
      return json({ clientLogs: hit ? [{ messageTimestampMs: "2026-12-08T10:05:00Z", severity: 3, message: "[RemoteGuard] dropei GachaRoll de Ender: 26/s acima do limite 25/s" }] : [] });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof globalThis.fetch;
  return { s, fetch };
}

test("production errors: a new client error is saved with its version first, then searched in crashed sessions before ended ones, again next hour on other sessions, until the first hit", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-example-"));
  const { s, fetch: fake } = exampleFake();
  const lines: string[] = [];
  const { ErrorsWatch, EXAMPLE_WINDOW_HOURS } = await import("../auto/errorsWatch.js");
  const file = path.join(tmp, "production-errors-dev.json");
  const watch = new ErrorsWatch({ file, places: () => ({ "555": { folder: tmp, name: "Game" } as any }), enabled: () => true, log: (l) => lines.push(l), env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });
  await watch.check("555");
  await watch.examplesSettled("555");
  assert.equal(s.queries.length, 0, "the baseline searches nothing");

  // A client error and a server error, an hour later; the session query held until the alert is checked
  s.now += 3600_000;
  s.hashes = ["9000", "1001", "2001"];
  s.failing.add(s.sid(3));
  let release!: () => void;
  s.gate = new Promise<void>((r) => (release = r));
  const view = await watch.check("555");
  const c1 = view.fresh.find((e) => e.hash === "1001")!;
  assert.equal(c1.firstSeenPlaceVersion, 291, "the version from the details asked with the place id");
  assert.deepEqual(c1.exampleSearch, { attempts: 0, sessionsRead: 0, lastAt: s.now }, "the alert is out before the search: looking, nothing read yet");
  assert.equal(c1.example, undefined);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"].fresh.length, 2, "and saved on disk");
  assert.deepEqual(view.fresh.find((e) => e.hash === "2001")!.exampleSearch, { attempts: 0, sessionsRead: 0, lastAt: s.now, done: "server" });
  assert.equal(watch.summary("555").latestError?.version, 291, "/api/state's latest error carries its version");
  assert.equal(s.details.filter((u) => u.searchParams.get("placeId") === "555").length, 1);
  assert.equal(s.queries.length, 0);
  release();
  s.gate = undefined;
  await watch.examplesSettled("555");

  // First search: the version's crashed sessions of the last 24 hours; 20 tried, one of them failing twice
  assert.equal(s.queries.length, 1, "the crashed sessions filled the 20: no query of the ended ones");
  assert.deepEqual(s.queries[0], { startTime: new Date(s.now - EXAMPLE_WINDOW_HOURS * 3600_000).toISOString(), placeIds: [555], placeVersions: [291], hasSessionLog: true, exitReasons: ["Crashed"] });
  assert.equal(s.logReads.length, 21, "20 logs tried, one retried after its 504");
  assert.equal(s.logReads[0].searchParams.get("Filter"), 'severity in [2, 3] && search == "[RemoteGuard] dropei GachaRoll de"');
  let after = watch.view("555");
  let e = after.fresh.find((x) => x.hash === "1001")!;
  assert.equal(after.state, "ready");
  assert.deepEqual([e.exampleSearch?.attempts, e.exampleSearch?.sessionsRead, e.exampleSearch?.done, e.example], [1, 19, undefined, undefined]);
  const firstRead = new Set(s.logReads.map((u) => /client-sessions\/([^/]+)\//.exec(u.pathname)![1]).filter((id) => id !== s.sid(3)));
  assert.equal(firstRead.size, 19);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"].exampleReads["1001"].length, 19, "the ids read kept on disk");

  // Not before the hour: a manual check searches nothing more
  s.logReads.length = 0;
  await watch.check("555");
  await watch.examplesSettled("555");
  assert.equal(s.logReads.length, 0, "at most one search an hour per error");

  // An hour later: the 19 read are skipped; the failing one, the 10 crashed left, then the ended ones until the first hit
  s.now += 3600_000;
  s.hits.add(s.sid(104));
  s.hits.add(s.sid(106));
  s.queries.length = 0;
  await watch.check("555");
  await watch.examplesSettled("555");
  const secondRead = s.logReads.map((u) => /client-sessions\/([^/]+)\//.exec(u.pathname)![1]);
  assert.ok(!secondRead.some((id) => firstRead.has(id)), "no session read twice");
  assert.deepEqual(s.queries.map((q) => q.exitReasons[0]), ["Crashed", "Ended"], "crashed first, then ended");
  assert.equal(secondRead.at(-1), s.sid(104), "stopped at the first hit");
  e = watch.view("555").fresh.find((x) => x.hash === "1001")!;
  assert.deepEqual(e.example, { sessionId: s.sid(104), placeId: "555", placeVersion: 291, platform: "Phone", os: "Android", exitReason: "Ended", startedTime: "2026-12-08T10:00:00Z", durationMs: 600_000, line: "[RemoteGuard] dropei GachaRoll de Ender: 26/s acima do limite 25/s" });
  assert.deepEqual([e.exampleSearch?.attempts, e.exampleSearch?.sessionsRead, e.exampleSearch?.done], [2, 19 + 14, "found"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"].exampleReads, undefined, "found: its read ids dropped");
  // Found: never searched again
  s.now += 3600_000;
  s.logReads.length = 0;
  await watch.check("555");
  await watch.examplesSettled("555");
  assert.equal(s.logReads.length, 0);
  assert.ok(lines.some((l) => /example session 00000000-0000-4000-8000-000000000104/.test(l)));
});

test("production errors: at most three errors searched per check, newest first; a failing search is logged once, leaves the errors as they were and never marks the place", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-example-"));
  const { s, fetch: fake } = exampleFake();
  const lines: string[] = [];
  const { ErrorsWatch, EXAMPLE_ERRORS_PER_CHECK } = await import("../auto/errorsWatch.js");
  const watch = new ErrorsWatch({ file: path.join(tmp, "errors.json"), places: () => ({ "555": { folder: tmp, name: "Game" } as any }), enabled: () => true, log: (l) => lines.push(l), env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });
  await watch.check("555");
  s.now += 3600_000;
  s.hashes = ["9000", "1002", "1003", "1004", "1005"];
  await watch.check("555");
  await watch.examplesSettled("555");
  assert.equal(EXAMPLE_ERRORS_PER_CHECK, 3);
  assert.equal(s.queries.length, 3, "one crashed query for each of three errors");
  const searched = (hash: string) => watch.view("555").fresh.find((x) => x.hash === hash)!.exampleSearch!.attempts;
  assert.deepEqual(["1002", "1003", "1004", "1005"].map(searched), [0, 1, 1, 1], "the newest three");
  assert.ok(s.logReads.length <= 3 * 20);
  assert.match(s.logReads.at(-1)!.searchParams.get("Filter")!, /search == "attempt to index nil with 'Price' 1003"/);

  // Roblox refuses the session query: logged once, nothing counted, the place not marked
  s.refuseSessions = true;
  for (let i = 0; i < 2; i++) {
    s.now += 3600_000;
    await watch.check("555");
    await watch.examplesSettled("555");
  }
  const view = watch.view("555");
  assert.equal(view.state, "ready");
  assert.equal(view.problem, undefined);
  assert.equal(watch.summary("555").errorsProblem, undefined);
  assert.equal(lines.filter((l) => l.includes("no example session searched")).length, 1, "the same failure logged once");
  assert.deepEqual(["1002", "1003", "1004", "1005"].map(searched), [0, 1, 1, 1], "a failed search counts nothing");
  // Roblox answers again: the same three, newest first
  s.refuseSessions = false;
  s.now += 3600_000;
  s.queries.length = 0;
  await watch.check("555");
  await watch.examplesSettled("555");
  // Each of the three: the 10 crashed sessions not read yet, then the ended ones for the other 10
  assert.deepEqual(s.queries.map((q) => q.exitReasons[0]), ["Crashed", "Ended", "Crashed", "Ended", "Crashed", "Ended"]);
  assert.ok(s.logReads.length <= 2 * 3 * 20, "60 logs at most per check, on top of the first round's");
  // Newest first, as decided: the oldest of four waits until a newer one is found or given up
  assert.deepEqual(["1002", "1003", "1004", "1005"].map(searched), [0, 2, 2, 2]);
});

test("production errors: a round that takes minutes (2 s a request) still leaves every error it searched due at the next hourly check", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-example-"));
  const { s, fetch: fake } = exampleFake();
  s.crashed = Array.from({ length: 500 }, (_, i) => ({ ...s.crashed[0], playSessionId: s.sid(i + 1), jobId: `32b0ecda-1f2e-4c3d-9a8b-${String(i + 1).padStart(12, "0")}` }));
  const { ErrorsWatch } = await import("../auto/errorsWatch.js");
  const watch = new ErrorsWatch({ file: path.join(tmp, "errors.json"), places: () => ({ "555": { folder: tmp, name: "Game" } as any }), enabled: () => true, log: () => {}, env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });
  await watch.check("555");
  s.now += 3600_000;
  s.hashes = ["9000", "1002", "1003", "1004"];
  s.stepMs = 2000;
  const attempts = () => ["1002", "1003", "1004"].map((h) => watch.view("555").fresh.find((x) => x.hash === h)!.exampleSearch!.attempts);
  for (let hour = 1; hour <= 4; hour++) {
    await watch.check("555");
    await watch.examplesSettled("555");
    assert.deepEqual(attempts(), [hour, hour, hour], `hour ${hour}: each error searched once every hour`);
    // The hub's next check: the first tick an hour after this one's checkedAt
    s.now = watch.view("555").checkedAt! + 3600_000;
  }
});

test("production errors: a file an older hub wrote loads as it was; its client error is searched with no version, and the 24th search gives up", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-example-"));
  const { s, fetch: fake } = exampleFake();
  const { ErrorsWatch, EXAMPLE_ATTEMPTS_MAX } = await import("../auto/errorsWatch.js");
  const file = path.join(tmp, "errors.json");
  const old = { places: { "555": { universeId: "42", seen: ["9000", "3001", "3002"], baselineAt: s.now - 5 * 3600_000, checkedAt: s.now - 3600_000, fresh: [
    { hash: "3001", count: 3, message: "Players.X.PlayerScripts.Hud:9: attempt to index nil with 'Frame'", source: "Client", firstSeen: "2026-12-08T08:00:00Z", foundAt: s.now - 4 * 3600_000 },
    { hash: "3002", count: 2, message: "not enough memory", source: "Client", firstSeen: "2026-12-07T08:00:00Z", firstSeenPlaceVersion: 289, foundAt: s.now - 30 * 3600_000, exampleSearch: { attempts: EXAMPLE_ATTEMPTS_MAX - 1, sessionsRead: 400, lastAt: s.now - 2 * 3600_000 } },
  ] } } };
  fs.writeFileSync(file, JSON.stringify(old, null, 2));
  const watch = new ErrorsWatch({ file, places: () => ({ "555": { folder: tmp, name: "Game" } as any }), enabled: () => true, log: () => {}, env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });
  assert.deepEqual(watch.view("555").fresh, old.places["555"].fresh, "loaded unchanged");
  assert.equal(watch.summary("555").latestError?.version, 289);
  s.hashes = ["9000", "3001", "3002"];
  await watch.check("555");
  await watch.examplesSettled("555");
  assert.equal(s.queries.length, 2, "two errors searched, nothing new found");
  // The older hub's error knows no version: no place or version filter
  const noVersion = s.queries.find((q) => !q.placeVersions)!;
  assert.ok(noVersion && !noVersion.placeIds);
  assert.deepEqual(s.queries.find((q) => q.placeVersions)!.placeVersions, [289]);
  const fresh = watch.view("555").fresh;
  assert.deepEqual(fresh.find((x) => x.hash === "3001")!.exampleSearch, { attempts: 1, sessionsRead: 20, lastAt: s.now });
  assert.deepEqual(fresh.find((x) => x.hash === "3002")!.exampleSearch, { attempts: EXAMPLE_ATTEMPTS_MAX, sessionsRead: 420, lastAt: s.now, done: "gaveUp" });
  // The saved file keeps every field the older hub wrote
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).places["555"];
  assert.deepEqual([saved.universeId, saved.seen, saved.baselineAt, saved.fresh.length], ["42", ["9000", "3001", "3002"], old.places["555"].baselineAt, 2]);
  // Dismissed: no search, and the read ids go too
  watch.dismiss("555");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"].exampleReads, undefined);
});

// Linked games (Spec "App: primeira abertura...", section 3, 16/12/26): a test place shows the
// official game's production errors too, each universe watched apart
function twoUniverses() {
  const s = {
    now: Date.parse("2026-12-16T12:00:00Z"),
    /** Hashes counted, by universe id */
    hashes: { "42": ["1"], "99": ["500"] } as Record<string, string[]>,
    /** Universes whose Analytics refuse the key */
    refused: new Set<string>(),
    asked: [] as string[],
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = (async (input: string) => {
    const url = new URL(String(input));
    s.asked.push(url.href);
    const place = /\/universes\/v1\/places\/(\d+)\/universe$/.exec(url.pathname);
    if (place) return json({ universeId: place[1] === "555" ? 42 : place[1] === "777" ? 99 : null });
    if (url.hostname === "games.roblox.com") return json({ data: url.searchParams.get("universeIds") === "99" ? [{ id: 99, name: "Official", creator: { name: "Studio", type: "Group" } }] : [{ id: 42, name: "Test copy", creator: { name: "Studio", type: "Group" } }] });
    if (url.hostname === "thumbnails.roblox.com") return json({ data: [] });
    const universe = /\/universes\/(\d+)\/metrics$/.exec(url.pathname)?.[1] ?? /\/universe\/(\d+)\/log-details$/.exec(url.pathname)?.[1];
    if (!universe) throw new Error(`unexpected ${url}`);
    if (s.refused.has(universe)) return json({ message: "Forbidden" }, 403);
    if (url.pathname.endsWith("/metrics")) return json({ done: true, response: { values: (s.hashes[universe] ?? []).map((h) => ({ breakdowns: [{ dimension: "MessageHash", value: h }], dataPoints: [{ value: 5 }] })) } });
    const placeId = url.searchParams.get("placeId");
    return json({ values: url.searchParams.getAll("messageHashIds").map((id) => ({ id, logSource: "Server", message: `ServerScriptService.Shop:7: boom ${id} in ${universe}`, firstSeenUtc: new Date(s.now).toISOString(), ...(placeId ? { firstSeenPlaceVersion: placeId === "777" ? 1184 : 12 } : {}) })) });
  }) as typeof globalThis.fetch;
  return { s, fetch };
}

test("production errors of linked games: each universe has its own baseline, new errors and problem; the alert sums them and names the game", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-linked-"));
  const { s, fetch: fake } = twoUniverses();
  const { ErrorsWatch } = await import("../auto/errorsWatch.js");
  const file = path.join(tmp, "production-errors-dev.json");
  let linked = [{ placeId: "777", universeId: "99", name: "Official" }];
  const lines: string[] = [];
  const watch = new ErrorsWatch({ file, places: () => ({ "555": { folder: tmp, name: "Test copy" } }), enabled: () => true, linked: () => linked, log: (l) => lines.push(l), env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });

  // The tabs: the own game first, then the linked one, before any check
  assert.deepEqual(watch.games("555").map((g) => [g.name, g.own, g.universeId ?? null, g.state]), [["Test copy", true, null, "waiting"], ["Official", false, "99", "waiting"]]);
  // One tick checks both: each only learns what is there
  watch.tick();
  await waitFor(() => watch.view("555").state === "ready" && watch.view("555", "99").state === "ready");
  assert.equal(watch.view("555").universeId, "42");

  // An hour later each universe has a new error: kept apart
  s.now += 3600_000;
  s.hashes = { "42": ["1", "2"], "99": ["500", "501", "1"] };
  await watch.check("555");
  await watch.check("555", "99");
  assert.deepEqual(watch.view("555").fresh.map((e) => e.hash), ["2"], "the own universe's new error only");
  assert.deepEqual(watch.view("555", "99").fresh.map((e) => e.hash), ["501", "1"], "a hash the own universe also has is new in the linked one: the two never share what was seen");
  assert.ok(s.asked.some((u) => u.includes("/universe/99/log-details") && u.includes("placeId=777")), "the linked game's version is asked with the place linked");
  assert.ok(!s.asked.some((u) => u.includes("/universe/99/") && u.includes("placeId=555")), "never with the registered place, which is another experience");
  assert.equal(watch.view("555", "99").fresh[0].firstSeenPlaceVersion, 1184);
  assert.equal(watch.view("555").fresh[0].firstSeenPlaceVersion, 12);
  assert.deepEqual(watch.view("555", "99").game, { placeId: "777", name: "Official", own: false });
  assert.deepEqual(watch.games("555").map((g) => g.newErrors), [1, 2]);
  assert.ok(lines.some((l) => l.startsWith("Test copy (errors of Official): new production error 501")), lines.join("\n"));

  // /api/state: the count over both, the newest error with the linked game's name
  let summary = watch.summary("555");
  assert.equal(summary.newErrors, 3);
  assert.equal(summary.latestError?.game, "Official");
  assert.match(summary.latestError!.message!, /boom 1 in 99/);

  // Saved under the place's entry by universe; a hub started again reads them apart
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).places["555"];
  assert.deepEqual([saved.universeId, saved.fresh.length, Object.keys(saved.linked), saved.linked["99"].fresh.length], ["42", 1, ["99"], 2]);
  const again = new ErrorsWatch({ file, places: () => ({ "555": { folder: tmp, name: "Test copy" } }), enabled: () => true, linked: () => linked, log: () => {}, env: { fetch: fake, dataDir: tmp, env: {}, sleep: async () => {}, now: () => s.now, apiKey: async () => "key" } as any });
  assert.deepEqual(again.view("555", "99").fresh.map((e) => e.hash), ["501", "1"]);

  // Dismissing one tab leaves the other's
  again.dismiss("555", "99");
  assert.deepEqual(again.view("555", "99").fresh, []);
  assert.deepEqual(again.view("555").fresh.map((e) => e.hash), ["2"]);
  summary = again.summary("555");
  assert.equal(summary.newErrors, 1);
  assert.equal(summary.latestError?.game, undefined, "the own game's error carries no linked name");

  // A linked universe the key cannot read: said for it alone, the own one stays ready
  s.refused.add("99");
  s.now += 3600_000;
  await again.check("555", "99");
  await again.check("555");
  assert.equal(again.view("555", "99").state, "problem");
  // The Analysis screen shows this text as is: it names the linked game's universe and ends whole
  // (it ended "for the experience named" with no name until 16/12/26)
  assert.match(again.view("555", "99").problem!, /universe 99: Roblox refused the key \(HTTP 403[^)]*\)\. It needs universe\.analytics:read, for this experience: the user adds it to the key in the Creator Hub \(Open Cloud, API Keys\)$/);
  assert.equal(again.view("555").state, "ready");
  assert.deepEqual(again.summary("555").linkedProblems, [{ universeId: "99", name: "Official" }]);
  assert.equal(again.summary("555").errorsProblem, undefined);

  // A universe the place does not watch is refused; removed, the linked game's state goes
  assert.throws(() => again.view("555", "12345"), /does not watch/);
  linked = [];
  again.forget("555", "99");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"].linked, undefined);
  assert.deepEqual(again.games("555").map((g) => g.name), ["Test copy"]);
  assert.equal(again.summary("555").linkedProblems, undefined);

  // A linked game that is the place's own experience is never watched twice
  linked = [{ placeId: "556", universeId: "42", name: "Same game" }];
  assert.deepEqual(again.games("555").map((g) => g.name), ["Test copy"]);
});

test("linked games: kept in automation-dev.json with the place's settings, a write by code that does not know them keeps them", async () => {
  const { readLinkedGames, writeLinkedGames } = await import("../auto/linkedGames.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-linked-file-"));
  const file = autoSettingsPath(path.join(dir, "hub-dev.json"));
  writeAutoSettings(file, { place: { placeId: "555", values: { precommit: true } } });
  writeLinkedGames(file, "555", [{ placeId: "777", universeId: "99", name: "Official" }, { placeId: "778", universeId: "99", name: "Same experience" }, { placeId: "x", universeId: "1", name: "bad" } as any]);
  assert.deepEqual(readLinkedGames(file), { "555": [{ placeId: "777", universeId: "99", name: "Official" }] }, "one entry per experience, ids only");
  assert.equal(readAutoSettings(file).places["555"].precommit, true, "the place's own flags stay");
  // The automation writer knows nothing of linkedErrors: a global change, the place's flag
  // changed and then dropped (the place left with no flag of its own) all keep the list
  writeAutoSettings(file, { global: { panel: false } });
  writeAutoSettings(file, { place: { placeId: "555", values: { review: false } } });
  writeAutoSettings(file, { place: { placeId: "555", values: { review: null, precommit: null } } });
  assert.deepEqual(readLinkedGames(file)["555"], [{ placeId: "777", universeId: "99", name: "Official" }]);
  assert.equal(readAutoSettings(file).places["555"], undefined, "no flag of its own left");
  // An older hub's raw rewrite of the file (read, change a key it knows, write back) keeps it too
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.global.review = false;
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(readLinkedGames(file)["555"]?.length, 1);
  // A file that exists but is not JSON stops the write: the rest of it is never replaced by {}
  const good = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, good.slice(0, -5));
  assert.throws(() => writeLinkedGames(file, "555", []), /not valid JSON/);
  assert.deepEqual(readLinkedGames(file), {}, "nothing to read, and not kept: the next read tries again");
  assert.equal(fs.readFileSync(file, "utf8"), good.slice(0, -5), "left as it was");
  fs.writeFileSync(file, good);
  // A long name is cut; a caller cannot change the cached list
  writeLinkedGames(file, "556", [{ placeId: "9", universeId: "90", name: "x".repeat(500) }]);
  assert.equal(readLinkedGames(file)["556"][0].name.length, 100);
  assert.throws(() => (readLinkedGames(file)["556"] as unknown[]).push({}));
  writeLinkedGames(file, "556", []);
  // Emptied: the key goes, and with nothing else the place's entry
  writeLinkedGames(file, "555", []);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places["555"], undefined);
});

test("hub: /api/production-errors takes a universe, links a game by link or id and unlinks it; without the parameter it answers as before", { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-hub-linked-"));
  const folder = path.join(tmp, "Game");
  project(folder, { "ServerScriptService/Shop.server.luau": "print(1)\n" });
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "555": { folder, name: "Test copy" } } });
  const { s, fetch: fake } = twoUniverses();
  const port = await freePort();
  const hub = new QuackHub({
    port, registryFile, daemonCli, log: () => {}, configFile: path.join(tmp, "config.json"),
    detectAi: async () => ({ claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false } }),
    cloud: { env: { fetch: fake, env: { ROBLOX_OPEN_CLOUD_API_KEY: "key" }, sleep: async () => {}, now: () => s.now } },
  });
  await hub.start();
  const errorsOf = async (query: string) => (await call(port, "GET", `/api/production-errors?placeId=555${query}`));
  try {
    await waitFor(async () => (await errorsOf("")).body.state === "ready");
    // Without the parameter: the own universe, as before, plus the list of tabs
    let own = (await errorsOf("")).body;
    assert.deepEqual([own.state, own.universeId, own.fresh], ["ready", "42", []]);
    assert.deepEqual(own.games.map((g: any) => g.name), ["Test copy"]);

    // Linked by a pasted link; the same game again, the own experience and what Roblox does not know are refused
    const link = (game: unknown) => call(port, "POST", "/api/production-errors/link", { placeId: "555", game });
    const added = await link("https://www.roblox.com/games/777/Official-Game?privateServerLinkCode=1");
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(added.body.games.map((g: any) => [g.name, g.universeId ?? null, g.own]), [["Test copy", "42", true], ["Official", "99", false]]);
    assert.match((await link("777")).body.error, /already linked/);
    assert.match((await link("555")).body.error, /own experience/);
    assert.equal((await link("404")).status, 400);
    assert.equal((await link("not a game")).status, 400);
    assert.deepEqual(readLinkedGames(autoSettingsPath(registryFile))["555"], [{ placeId: "777", universeId: "99", name: "Official" }]);

    // The link checks the game at once: its first check only learns
    await waitFor(async () => (await errorsOf("&universe=99")).body.state === "ready");
    assert.equal((await errorsOf("&universe=12345")).status, 400, "a universe the place does not watch");
    assert.equal((await errorsOf("&universe=abc")).status, 400);

    // A new error in the linked game, checked through the API: in its tab, not the own one
    s.now += 3600_000;
    s.hashes["99"] = ["500", "501"];
    const checked = await call(port, "POST", "/api/production-errors/check", { placeId: "555", universe: "99" });
    assert.deepEqual(checked.body.fresh.map((e: any) => e.hash), ["501"]);
    assert.deepEqual((await errorsOf("")).body.fresh, []);
    let place = (await call(port, "GET", "/api/state")).body.places.find((p: any) => p.placeId === "555");
    assert.equal(place.newErrors, 1);
    assert.equal(place.latestError.game, "Official", "the alert names the linked game");

    // A change of the place's automation (code that knows nothing of the list) keeps it
    assert.equal((await call(port, "POST", "/api/automation", { placeId: "555", values: { precommit: true } })).status, 200);
    assert.equal(readLinkedGames(autoSettingsPath(registryFile))["555"]?.length, 1);

    // Dismissed in its tab; then unlinked: its tab, its count and its state go
    await call(port, "POST", "/api/production-errors/dismiss", { placeId: "555", universe: "99" });
    assert.deepEqual((await errorsOf("&universe=99")).body.fresh, []);
    s.hashes["99"] = ["500", "501", "502"];
    s.now += 3600_000;
    await call(port, "POST", "/api/production-errors/check", { placeId: "555", universe: "99" });
    assert.equal((await call(port, "GET", "/api/state")).body.places.find((p: any) => p.placeId === "555").newErrors, 1);
    const removed = await call(port, "POST", "/api/production-errors/unlink", { placeId: "555", universe: "99" });
    assert.deepEqual(removed.body.games.map((g: any) => g.name), ["Test copy"]);
    place = (await call(port, "GET", "/api/state")).body.places.find((p: any) => p.placeId === "555");
    assert.equal(place.newErrors, undefined);
    assert.equal((await errorsOf("&universe=99")).status, 400);
    assert.equal(readLinkedGames(autoSettingsPath(registryFile))["555"], undefined);
  } finally {
    await hub.stop();
  }
});

test("pre-commit: the hook goes in and out with the setting, keeps the project's own hook, stops a commit only on findings", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { setPrecommitHook, runPrecommit, FINDINGS_EXIT } = await import("../auto/precommit.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-precommit-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  project(repo, { "ServerScriptService/Main.server.luau": "print(1)\n" });
  const hooks = path.join(repo, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho own >> \"$(git rev-parse --git-dir)/own-ran\"\nexit 0\n", { mode: 0o755 });

  // a fake CLI: what it exits with is what Quack's check would answer
  const cli = path.join(repo, "..", `fake-cli-${path.basename(repo)}.mjs`);
  const answer = (code: number) => fs.writeFileSync(cli, `process.exit(${code});\n`);
  const entry = { node: process.execPath, cli, flavor: "dev" as const };
  assert.equal(await setPrecommitHook(repo, true, entry), "installed");
  assert.equal(await setPrecommitHook(repo, true, entry), "installed", "twice is the same");
  assert.match(fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), /# quack-precommit dev/);
  assert.equal(fs.readFileSync(path.join(hooks, "pre-commit.before-quack"), "utf8").includes("own-ran"), true, "the project's own hook is kept");
  assert.equal(await setPrecommitHook(repo, true, { ...entry, flavor: "official" }), "another Quack's", "the other flavor's hook is left alone");

  const commit = (name: string) => {
    fs.writeFileSync(path.join(repo, "sync", name), "print(2)\n");
    git("add", "-A");
    try {
      git("commit", "-q", "-m", name);
      return true;
    } catch {
      return false;
    }
  };
  answer(FINDINGS_EXIT);
  assert.equal(commit("a.luau"), false, "findings stop the commit");
  answer(0);
  assert.equal(commit("b.luau"), true);
  answer(1);
  assert.equal(commit("c.luau"), true, "Quack failing never stops a commit");
  fs.rmSync(cli);
  assert.equal(commit("d.luau"), true, "nor Quack gone");
  assert.ok(fs.readFileSync(path.join(repo, ".git", "own-ran"), "utf8").split("\n").filter(Boolean).length >= 3, "the project's own hook ran first");

  assert.equal(await setPrecommitHook(repo, false, entry), "not installed");
  assert.match(fs.readFileSync(path.join(hooks, "pre-commit"), "utf8"), /own-ran/, "taken out, the project's own hook is back in place");
  git("config", "core.hooksPath", ".husky");
  assert.equal(await setPrecommitHook(repo, true, entry), "core.hooksPath is set", "a hooks folder of the project's own is not written");
  git("config", "--unset", "core.hooksPath");

  // the check itself: the staged Luau files only, through the hub, or alone with the hub down
  const registry = path.join(repo, "..", `hub-dev-${path.basename(repo)}.json`);
  saveRegistry(registry, { places: { "555": { folder: repo, name: "Game" } } });
  fs.writeFileSync(path.join(repo, "sync", "Bad.luau"), "print(notDefinedAnywhere)\n");
  git("add", "-A");
  const out: string[] = [];
  const finding = { file: "sync/Bad.luau", line: 1, column: 7, rule: "undefined-variable", message: "x" };
  let sent: string[] = [];
  const ctx = { cwd: repo, out: (l: string) => out.push(l), registry, ask: async (files: string[]) => ((sent = files), { findings: [finding] }) };
  assert.equal(await runPrecommit(ctx), FINDINGS_EXIT);
  assert.deepEqual(sent, [fs.realpathSync.native(path.join(repo, "sync", "Bad.luau"))], "only the staged Luau files");
  // the project reached through a junction (or a short 8.3 name, as on the CI runner): git names the real folder
  const link = `${repo}-link`;
  fs.symlinkSync(repo, link, "junction");
  try {
    assert.equal(await runPrecommit({ ...ctx, cwd: link }), FINDINGS_EXIT);
  } finally {
    // the link alone, never what it points at
    fs.unlinkSync(link);
  }
  assert.ok(fs.existsSync(path.join(repo, "sync", "Bad.luau")), "the project is still there");
  assert.match(out.join("\n"), /sync\/Bad\.luau:1:7 {2}undefined-variable/);
  assert.equal(await runPrecommit({ ...ctx, ask: async () => ({ disabled: true, findings: [] }) }), 0, "off in the app");
  // hub down: the setting from its file (off by default), then one analysis here
  assert.equal(await runPrecommit({ ...ctx, ask: async () => null }), 0, "off by default");
  writeAutoSettings(autoSettingsPath(registry), { place: { placeId: "555", values: { precommit: true } } });
  assert.equal(await runPrecommit({ ...ctx, ask: async () => null }), FINDINGS_EXIT);
  assert.equal(await runPrecommit({ ...ctx, cwd: os.tmpdir() }), 0, "not a project: through");
});

test("resident analysis (council review): a sync-folder tree follows new files, a panel run does not eat a review's news, the cache keeps nothing of a run", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-resident2-"));
  project(root, { "ServerScriptService/User.server.luau": "print(1)\n" });
  const resident = new ResidentAnalysis();
  const user = path.join(root, "sync", "ServerScriptService", "User.server.luau");
  await resident.run({ root, files: [user], placeFolders: [] });
  // no sourcemap: a module added after the first run is found by the require that names it
  project(root, { "ReplicatedStorage/Config.luau": CONFIG });
  fs.writeFileSync(user, USER.replace("getSpeed", "getSped"));
  assert.deepEqual((await resident.run({ root, files: [user], placeFolders: [] })).findings.map((f) => f.rule), ["missing-member"]);

  // the module renames its function; the panel runs (whole place) before the review comes
  const config = path.join(root, "sync", "ReplicatedStorage", "Config.luau");
  fs.writeFileSync(user, USER);
  await resident.run({ root, files: [user], placeFolders: [] });
  await wait(80);
  fs.writeFileSync(config, CONFIG.replace("getSpeed", "getWalkSpeed"));
  await resident.run({ root, placeFolders: [] });
  assert.deepEqual((await resident.run({ root, files: [config], placeFolders: [] })).elsewhere.map((f) => path.basename(f.file)), ["User.server.luau"]);

  // what the cache keeps: the parse, never a run's node or bindings (they name nodes of an old tree)
  const { analyzeProject } = await import("../analyze/analyze.js");
  const cache: any = new Map();
  analyzeProject(root, { cache });
  assert.ok(cache.size >= 2);
  for (const { parsed } of cache.values()) {
    assert.equal(parsed.node, undefined);
    assert.equal(parsed.bound.size, 0);
  }
});

test("pre-commit (council review): a place unregistered or moved has its hook taken out of the folder it went in", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { HubAutomation } = await import("../auto/hubAuto.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-unreg-"));
  execFileSync("git", ["-C", repo, "init", "-q"], { windowsHide: true });
  project(repo, { "A.luau": "return 1\n" });
  const settingsFile = path.join(repo, "..", `automation-${path.basename(repo)}.json`);
  writeAutoSettings(settingsFile, { global: { precommit: true, panel: false } });
  let places: Record<string, { folder: string }> = { "555": { folder: repo } };
  const auto = new HubAutomation({ settingsFile, places: () => places, service: {} as any, log: () => {}, precommit: { node: process.execPath, cli: "x.mjs", flavor: "dev" } });
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  await auto.reconcileHooks(true);
  assert.equal(auto.hookStatus()["555"], "installed");
  assert.ok(fs.existsSync(hook));
  places = {};
  await auto.reconcileHooks();
  assert.equal(fs.existsSync(hook), false, "unregistered: the hook is gone from its repository");
  assert.deepEqual(auto.hookStatus(), {});
  auto.stop();
});

test("council review, round 2: the first review has the panel's baseline from before the edit, an edit over two projects reviews both, the sync folder replaced whole counts", async () => {
  const { HubAutomation, panelCounts } = await import("../auto/hubAuto.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-first-review-"));
  project(root, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER });
  const resident = new ResidentAnalysis();
  await resident.run({ root, placeFolders: [] });
  await wait(80);
  const config = path.join(root, "sync", "ReplicatedStorage", "Config.luau");
  fs.writeFileSync(config, CONFIG.replace("getSpeed", "getWalkSpeed"));
  assert.deepEqual((await resident.run({ root, files: [config], placeFolders: [] })).elsewhere.map((f) => path.basename(f.file)), ["User.server.luau"], "the panel's run before the edit is the first review's baseline");

  const other = fs.mkdtempSync(path.join(os.tmpdir(), "quack-second-project-"));
  project(other, { "ServerScriptService/Main.server.luau": "print(otherUndefined)\n" });
  project(root, { "ServerScriptService/Bad.server.luau": "print(rootUndefined)\n" });
  const settingsFile = path.join(other, "automation.json");
  const auto = new HubAutomation({ settingsFile, places: () => ({}), service: { run: (req: any) => resident.run(req) } as any, log: () => {} });
  const answer = await auto.review([path.join(root, "sync", "ServerScriptService", "Bad.server.luau"), path.join(other, "sync", "ServerScriptService", "Main.server.luau")], "review");
  assert.deepEqual(answer.findings.map((f) => f.message.match(/`(\w+)`/)?.[1]).sort(), ["otherUndefined", "rootUndefined"]);
  assert.ok(answer.findings.every((f) => path.isAbsolute(f.file)), "with two projects, the whole path says which");

  assert.equal(panelCounts("sync"), true, "the sync folder replaced or removed whole");
  assert.equal(panelCounts("sourcemap.json"), true);
  assert.equal(panelCounts("sync/A/B.luau"), true);
  assert.equal(panelCounts("sync/A/notes.txt"), false);
  assert.equal(panelCounts(".git/index"), false);
});

test("council review, round 2: one repository's places share its hook, a registry changed from a terminal and one changed while the hub was down take theirs out", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { HubAutomation } = await import("../auto/hubAuto.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-shared-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  project(repo, { "A.luau": "return 1\n" });
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const worktree = `${repo}-wt`;
  git("worktree", "add", "-q", worktree);
  const settingsFile = path.join(repo, "..", `automation-${path.basename(repo)}.json`);
  const hooksFile = path.join(repo, "..", `hooks-${path.basename(repo)}.json`);
  writeAutoSettings(settingsFile, { global: { panel: false }, place: { placeId: "1", values: { precommit: true } } });
  let places: Record<string, { folder: string }> = { "1": { folder: repo }, "2": { folder: worktree } };
  const entry = { node: process.execPath, cli: "x.mjs", flavor: "dev" as const };
  const make = () => new HubAutomation({ settingsFile, hooksFile, places: () => places, service: { drop: async () => {} } as any, log: () => {}, precommit: entry });
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  const auto = make();
  auto.start();
  await auto.hooksSettled();
  assert.ok(fs.existsSync(hook), "place 2 has the check off, place 1 on: the shared hook stays");
  assert.deepEqual(auto.hookStatus(), { "1": "installed", "2": "installed" });

  // unregistered from a terminal: the next refresh (the hub's timer) sees it
  places = { "2": { folder: worktree } };
  auto.refresh();
  await auto.hooksSettled();
  assert.equal(fs.existsSync(hook), false, "place 1 gone, place 2 off: the hook leaves");
  auto.stop();

  // put back, then unregistered while no hub ran: the next hub reads where it went from disk
  places = { "1": { folder: repo } };
  const again = make();
  again.start();
  await again.hooksSettled();
  assert.ok(fs.existsSync(hook));
  again.stop();
  places = {};
  const next = make();
  next.start();
  await next.hooksSettled();
  assert.equal(fs.existsSync(hook), false, "the next hub takes it out");
  next.stop();
});

test("council review, round 3: a review's baseline is the newest run before its edit, whatever ran after; a worktree's borrowed sourcemap is looked up again; a folder with a dot counts", async () => {
  const { panelCounts } = await import("../auto/hubAuto.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-baselines-"));
  project(root, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER, "ServerScriptService/Other.server.luau": "print(1)\n" });
  const config = path.join(root, "sync", "ReplicatedStorage", "Config.luau");
  const other = path.join(root, "sync", "ServerScriptService", "Other.server.luau");
  const user = (f: { file: string }) => path.basename(f.file);

  // a clean panel run, the edit, a panel run after it, then the review: the clean run is the baseline
  let resident = new ResidentAnalysis();
  await resident.run({ root, placeFolders: [] });
  await wait(80);
  fs.writeFileSync(config, CONFIG.replace("getSpeed", "getWalkSpeed"));
  await wait(80);
  await resident.run({ root, placeFolders: [] });
  assert.deepEqual((await resident.run({ root, files: [config], placeFolders: [] })).elsewhere.map(user), ["User.server.luau"]);

  // two edits whose reviews queue: the first review runs after both, the second still sees its own
  fs.writeFileSync(config, CONFIG);
  resident = new ResidentAnalysis();
  await resident.run({ root, files: [other], placeFolders: [] });
  await wait(80);
  fs.writeFileSync(other, "print(2)\n");
  fs.writeFileSync(config, CONFIG.replace("getSpeed", "getWalkSpeed"));
  await wait(80);
  await resident.run({ root, files: [other], placeFolders: [] });
  assert.deepEqual((await resident.run({ root, files: [config], placeFolders: [] })).elsewhere.map(user), ["User.server.luau"]);

  // a worktree with no sourcemap: the synced checkout registered later is found then
  const { execFileSync } = await import("node:child_process");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-borrow-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  project(repo, { "A.luau": "return 1\n" });
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  fs.writeFileSync(path.join(repo, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: [] }));
  const worktree = `${repo}-wt`;
  git("worktree", "add", "-q", worktree);
  resident = new ResidentAnalysis();
  assert.equal((await resident.run({ root: worktree, placeFolders: [] })).stats.sourcemap, null);
  assert.equal(fileKey((await resident.run({ root: worktree, placeFolders: [repo] })).stats.sourcemap ?? ""), fileKey(path.join(repo, "sourcemap.json")));

  // a folder whose name has a dot, renamed or removed
  fs.mkdirSync(path.join(root, "sync", "Version.2"));
  fs.writeFileSync(path.join(root, "sync", "notes.txt"), "x");
  assert.equal(panelCounts("sync/Version.2", root), true, "a folder there now");
  assert.equal(panelCounts("sync/Gone.2", root), true, "a path gone");
  assert.equal(panelCounts("sync/notes.txt", root), false, "a file that is not a script");
});

test("council review, round 3: a hook that would not come out of a moved place's old folder is kept apart and tried again, also by the next hub", async () => {
  const { HubAutomation } = await import("../auto/hubAuto.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-stale-"));
  const settingsFile = path.join(tmp, "automation.json");
  const hooksFile = path.join(tmp, "hooks.json");
  writeAutoSettings(settingsFile, { global: { precommit: true, panel: false } });
  const oldFolder = path.join(tmp, "old");
  const newFolder = path.join(tmp, "new");
  let places: Record<string, { folder: string }> = { "1": { folder: oldFolder } };
  const installed = new Set<string>();
  let failRemoval = true;
  const setHook = async (folder: string, on: boolean) => {
    if (on) installed.add(folder);
    else if (installed.has(folder)) {
      if (failRemoval) throw new Error("EPERM");
      installed.delete(folder);
    }
    return on ? ("installed" as const) : ("not installed" as const);
  };
  const make = () => new HubAutomation({ settingsFile, hooksFile, setHook: setHook as any, places: () => places, service: { drop: async () => {} } as any, log: () => {}, precommit: { node: "n", cli: "c", flavor: "dev" } });
  const auto = make();
  auto.start();
  await auto.hooksSettled();
  assert.deepEqual([...installed], [oldFolder]);
  places = { "1": { folder: newFolder } };
  auto.refresh();
  await auto.hooksSettled();
  assert.deepEqual([...installed].sort(), [newFolder, oldFolder].sort(), "the removal failed, the new one is in");
  auto.stop();
  // the next hub reads the pending removal from disk and finishes it
  failRemoval = false;
  const next = make();
  next.start();
  await next.hooksSettled();
  assert.deepEqual([...installed], [newFolder]);
  next.stop();
});

test("pre-commit (council review): what the commit stages is checked, not the disk: a staged error fixed only on disk still stops it, a clean stage with an error only on disk goes through", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { runPrecommit, FINDINGS_EXIT } = await import("../auto/precommit.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-staged-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  project(repo, { "ServerScriptService/Main.server.luau": "print(1)\n" });
  const registry = path.join(repo, "..", `hub-dev-${path.basename(repo)}.json`);
  saveRegistry(registry, { places: { "555": { folder: repo } } });
  writeAutoSettings(autoSettingsPath(registry), { global: { precommit: true } });
  const main = path.join(repo, "sync", "ServerScriptService", "Main.server.luau");
  // the hub down: one analysis in this process, over the staged texts
  const ctx = { cwd: repo, out: () => {}, registry, ask: async () => null };
  fs.writeFileSync(main, "print(stagedUndefined)\n");
  git("add", "-A");
  fs.writeFileSync(main, "print(1)\n");
  assert.equal(await runPrecommit(ctx), FINDINGS_EXIT, "the staged text has the error");
  fs.writeFileSync(main, "print(2)\n");
  git("add", "-A");
  fs.writeFileSync(main, "print(diskOnlyUndefined)\n");
  assert.equal(await runPrecommit(ctx), 0, "only the disk has it");
  // through the hub: the texts travel with the files
  let sent: Record<string, string> | undefined;
  await runPrecommit({ ...ctx, ask: async (_files: string[], texts?: Record<string, string>) => ((sent = texts), { findings: [] }) });
  assert.deepEqual(Object.values(sent ?? {}), ["print(2)\n"]);

  const port = await freePort();
  const hub = new QuackHub({ port, registryFile: registry, daemonCli, log: () => {}, auto: { debounceMs: 100 } });
  await hub.start();
  try {
    const answer = (await call(port, "POST", "/api/analyze", { files: [main], feature: "precommit", texts: { [main]: "print(hubStagedUndefined)\n" } })).body;
    assert.deepEqual(answer.findings.map((f: any) => f.message.match(/`(\w+)`/)?.[1]), ["hubStagedUndefined"], JSON.stringify(answer));
    assert.equal((await call(port, "POST", "/api/analyze", { files: [main], texts: { "relative.luau": "x" } })).status, 400, "a text only for a script's absolute path");
    assert.equal((await call(port, "POST", "/api/analyze", { files: [main], texts: { [path.join(repo, "notes.txt")]: "x" } })).status, 400);
    assert.equal((await call(port, "POST", "/api/analyze", { files: [main], absent: [42] })).status, 400);
    // a review of the disk right after is the disk's, not the staged text's (never cached)
    assert.deepEqual((await call(port, "POST", "/api/analyze", { files: [main], feature: "precommit" })).body.findings.map((f: any) => f.message.match(/`(\w+)`/)?.[1]), ["diskOnlyUndefined"]);
  } finally {
    await hub.stop();
  }
});

test("pre-commit (council review, round 2): the dependencies are read as the commit holds them too, and a staged file deleted from the disk is still checked", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { runPrecommit, FINDINGS_EXIT } = await import("../auto/precommit.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-deps-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  project(repo, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER });
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const registry = path.join(repo, "..", `hub-dev-${path.basename(repo)}.json`);
  saveRegistry(registry, { places: {} });
  writeAutoSettings(autoSettingsPath(registry), { global: { precommit: true } });
  const ctx = { cwd: repo, out: () => {}, registry, ask: async () => null };
  const config = path.join(repo, "sync", "ReplicatedStorage", "Config.luau");
  const user = path.join(repo, "sync", "ServerScriptService", "User.server.luau");

  // the module renamed on disk only: the commit keeps getSpeed, so a commit of the caller is valid
  fs.writeFileSync(config, CONFIG.replace("getSpeed", "getWalkSpeed"));
  fs.writeFileSync(user, `${USER}-- touched\n`);
  git("add", "--", user);
  assert.equal(await runPrecommit(ctx), 0, "a dependency changed only on disk does not stop a valid commit");

  // the rename staged, the disk put back: the commit's caller is wrong
  git("add", "--", config);
  fs.writeFileSync(config, CONFIG);
  fs.writeFileSync(user, `${USER}-- touched again\n`);
  git("add", "--", user);
  assert.equal(await runPrecommit(ctx), FINDINGS_EXIT, "a dependency changed in the index does not hide the wrong call");
  git("reset", "-q", "--", config);
  git("commit", "-q", "-m", "b");

  // a staged script deleted from the disk afterwards: the commit still has it
  const bad = path.join(repo, "sync", "ServerScriptService", "Bad.server.luau");
  fs.writeFileSync(bad, "print(deletedButStagedUndefined)\n");
  git("add", "--", bad);
  fs.rmSync(bad);
  let sent: string[] = [];
  assert.equal(await runPrecommit({ ...ctx, ask: async (files: string[]) => ((sent = files), null) }), FINDINGS_EXIT);
  assert.deepEqual(sent.map((f) => path.basename(f)), ["Bad.server.luau"]);
});

test("pre-commit (council review, round 3): run from a subfolder, an untracked script there is still left out; a dependency deleted from the disk is found by its require with no sourcemap", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { runPrecommit, FINDINGS_EXIT } = await import("../auto/precommit.js");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-subdir-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  const NO_SPEED = "local M = {}\nfunction M.getWalkSpeed() return 16 end\nreturn M\n";
  project(repo, { "ReplicatedStorage/Config.luau": NO_SPEED, "ServerScriptService/User.server.luau": "print(1)\n" });
  git("add", "-A");
  git("commit", "-q", "-m", "a");
  const registry = path.join(repo, "..", `hub-dev-${path.basename(repo)}.json`);
  saveRegistry(registry, { places: {} });
  writeAutoSettings(autoSettingsPath(registry), { global: { precommit: true } });
  const sss = path.join(repo, "sync", "ServerScriptService");
  // an untracked script beside the caller adds the key the module lacks: the commit does not have it
  fs.writeFileSync(path.join(sss, "Patch.server.luau"), 'local Config = require(game:GetService("ReplicatedStorage").Config)\nConfig.getSpeed = function() return 1 end\n');
  fs.writeFileSync(path.join(sss, "User.server.luau"), USER);
  git("add", "--", path.join(sss, "User.server.luau"));
  const ctx = { cwd: sss, out: () => {}, registry, ask: async () => null };
  assert.equal(await runPrecommit(ctx), FINDINGS_EXIT, "from the subfolder, the untracked Patch is not in the commit");

  // the module deleted from the disk only: the commit keeps it, its require still finds it
  fs.rmSync(path.join(sss, "Patch.server.luau"));
  fs.rmSync(path.join(repo, "sync", "ReplicatedStorage", "Config.luau"));
  assert.equal(await runPrecommit({ ...ctx, cwd: repo }), FINDINGS_EXIT, "Config (index) has no getSpeed");
});

test("writeAutoSettings refuses corrupt file, offline precommit maps worktrees to place, resident re-checks absent sourcemap", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { runPrecommit, FINDINGS_EXIT } = await import("../auto/precommit.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-auto-wave2-"));
  try {
    // 1. Corrupt automation.json must refuse overwrite instead of wiping linkedErrors/other keys
    const badFile = path.join(tmp, "automation.json");
    fs.writeFileSync(badFile, "{ corrupt json");
    assert.throws(() => writeAutoSettings(badFile, { global: { review: false } }), /not valid JSON/);
    assert.equal(fs.readFileSync(badFile, "utf8"), "{ corrupt json");

    // 2. Offline precommit from a worktree must respect the registered place's per-place precommit=true
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { windowsHide: true, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    project(repo, { "ReplicatedStorage/A.luau": "return 1\n" });
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const wt = path.join(tmp, "wt");
    git("worktree", "add", "-q", wt);

    const registry = path.join(tmp, "hub-dev.json");
    saveRegistry(registry, { places: { "42": { name: "Game", folder: repo } } });
    writeAutoSettings(autoSettingsPath(registry), { global: { precommit: false }, place: { placeId: "42", values: { precommit: true } } });
    const badScript = path.join(wt, "sync", "ServerScriptService", "Bad.server.luau");
    fs.mkdirSync(path.dirname(badScript), { recursive: true });
    fs.writeFileSync(badScript, "print(totallyUndefinedVar)\n");
    execFileSync("git", ["-C", wt, "add", "--", badScript], { windowsHide: true, stdio: "ignore" });
    const code = await runPrecommit({ cwd: wt, out: () => {}, registry, ask: async () => null });
    assert.equal(code, FINDINGS_EXIT, "offline precommit must resolve worktree to place 42 where precommit is enabled");

    // 3. ResidentAnalysis does not permanently cache borrowed=null before registered repo writes sourcemap.json
    const resident = new ResidentAnalysis();
    const r1 = await resident.run({ root: wt, placeFolders: [repo] });
    assert.equal(r1.stats.sourcemap, null);
    fs.writeFileSync(path.join(repo, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: [] }));
    const r2 = await resident.run({ root: wt, placeFolders: [repo] });
    assert.equal(fileKey(r2.stats.sourcemap ?? ""), fileKey(path.join(repo, "sourcemap.json")), "resident must pick up newly created borrowed sourcemap");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Item 21 (31/12/26): both flavors' review hooks run after every edit; each hub now reviews its
// own places only, and a project no Quack registered is reviewed by one flavor
test("hub review owner: a hub reviews its own places, leaves the other flavor's to it, and a project nobody registered to one flavor", { timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-hub-owner-"));
  const mine = path.join(tmp, "Mine");
  const theirs = path.join(tmp, "Theirs");
  const both = path.join(tmp, "Both");
  const nobody = path.join(tmp, "Nobody");
  for (const f of [mine, theirs, both, nobody]) project(f, { "ReplicatedStorage/Config.luau": CONFIG, "ServerScriptService/User.server.luau": USER.replace("getSpeed", "getNothing") });
  const registryFile = path.join(tmp, "hub-dev.json");
  saveRegistry(registryFile, { places: { "100": { folder: mine, name: "Mine" }, "300": { folder: both, name: "Both" } } });
  const otherPlaces = { "200": { folder: theirs, name: "Theirs" }, "300": { folder: both, name: "Both" } };
  let officialUp = true;
  let probes = 0;
  const port = await freePort();
  const hub = new QuackHub({
    port,
    registryFile,
    daemonCli,
    log: () => {},
    auto: { debounceMs: 100 },
    otherFlavor: { self: "dev", places: () => otherPlaces, alive: async () => (probes++, officialUp) },
  });
  await hub.start();
  try {
    const user = (root: string) => path.join(root, "sync", "ServerScriptService", "User.server.luau");
    const review = async (root: string) => (await call(port, "POST", "/api/analyze", { files: [user(root)] })).body;
    const tests = async (root: string) => (await call(port, "POST", "/api/test", { feature: "edit", files: [user(root)] })).body;
    try {
      const own = await review(mine);
      assert.equal(own.placeId, "100");
      assert.deepEqual(own.findings.map((f: any) => f.rule), ["missing-member"], "its own place: reviewed");
      const other = await review(theirs);
      assert.equal(other.disabled, true, "the other flavor's place: left to its hub");
      assert.deepEqual(other.findings, []);
      assert.equal((await tests(theirs)).disabled, true, "nor its specs");
      assert.deepEqual((await review(both)).findings.map((f: any) => f.rule), ["missing-member"], "a place both registered: both review");
      // nobody's project, seen from Dev: the Official reviews it while it is up
      assert.equal((await review(nobody)).disabled, true, "Official up: Dev leaves it");
      assert.equal((await tests(nobody)).disabled, true);
      assert.equal(probes, 4, "while it is up the other hub is asked on every review of its place or nobody's: one that stops is seen at once");
      officialUp = false;
      assert.deepEqual((await review(nobody)).findings.map((f: any) => f.rule), ["missing-member"], "no Official up: Dev reviews it");
      assert.deepEqual((await review(theirs)).findings.map((f: any) => f.rule), ["missing-member"], "the other flavor's place with its hub down: reviewed here");
      // the pre-commit check is this flavor's own hook: never left to the other one, even with it up
      officialUp = true;
      assert.equal((await review(theirs)).disabled, true);
      await call(port, "POST", "/api/automation", { global: { precommit: true } });
      assert.deepEqual((await call(port, "POST", "/api/analyze", { files: [user(theirs)], feature: "precommit" })).body.findings.map((f: any) => f.rule), ["missing-member"]);
    } finally {
      await hub.stop();
    }

    // seen from the Official, nobody's project is its own; with no other flavor known, every project is reviewed
    const { HubAutomation } = await import("../auto/hubAuto.js");
    const service = { run: async () => ({ findings: [], elsewhere: [] }) } as any;
    const official = new HubAutomation({ settingsFile: path.join(tmp, "automation.json"), places: () => ({}), service, log: () => {}, otherFlavor: { self: "official", places: () => otherPlaces, alive: async () => true } });
    assert.deepEqual(await official.reviewOwner(nobody), { mine: true });
    assert.deepEqual(await official.reviewOwner(theirs), { mine: false });
    const alone = new HubAutomation({ settingsFile: path.join(tmp, "automation.json"), places: () => ({}), service, log: () => {} });
    assert.deepEqual(await alone.reviewOwner(theirs), { mine: true });
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // a file still held on Windows: the OS temp folder takes it later
    }
  }
});

// Item 21, second round (reviewers' repros): a folder registered exactly wins over a guess by
// repository, and a repository holding several places of one hub stays that hub's
test("hub review owner: an exact registration beats a guess by repository, and a worktree of a repository with two places is their hub's", { timeout: 60000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { HubAutomation } = await import("../auto/hubAuto.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-owner-repo-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { windowsHide: true, stdio: "ignore" });
  try {
    // one repository, Game registered in Dev and its sibling folder Live in the Official
    const mono = path.join(tmp, "Mono");
    const gameDir = path.join(mono, "Game");
    const liveDir = path.join(mono, "Live");
    project(gameDir, { "ReplicatedStorage/Config.luau": CONFIG });
    project(liveDir, { "ReplicatedStorage/Config.luau": CONFIG });
    git(mono, "init", "-q");
    git(mono, "add", "-A");
    git(mono, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const monoFeat = path.join(tmp, "Mono-feat");
    git(mono, "worktree", "add", "-q", monoFeat);
    // another repository: its main checkout and one worktree are Dev places, a third worktree is edited
    const repo = path.join(tmp, "Repo");
    project(repo, { "ReplicatedStorage/Config.luau": CONFIG });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const sub = path.join(tmp, "Repo-sub");
    const feat = path.join(tmp, "Repo-feat");
    git(repo, "worktree", "add", "-q", sub);
    git(repo, "worktree", "add", "-q", feat);
    const devPlaces = { "888": { folder: gameDir, name: "Game" }, "201": { folder: repo, name: "Main" }, "202": { folder: sub, name: "Sub" } };
    const officialPlaces = { "999": { folder: liveDir, name: "Live" } };
    const service = { run: async () => ({ findings: [], elsewhere: [] }) } as any;
    const dev = new HubAutomation({ settingsFile: path.join(tmp, "automation-dev.json"), places: () => devPlaces, service, log: () => {}, otherFlavor: { self: "dev", places: () => officialPlaces, alive: async () => true } });
    const official = new HubAutomation({ settingsFile: path.join(tmp, "automation.json"), places: () => officialPlaces, service, log: () => {}, otherFlavor: { self: "official", places: () => devPlaces, alive: async () => true } });
    assert.deepEqual(await dev.reviewOwner(gameDir), { mine: true, placeId: "888" });
    assert.deepEqual(await official.reviewOwner(gameDir), { mine: false }, "Game is Dev's by its own folder, not a worktree of Live's repository");
    assert.deepEqual(await official.reviewOwner(liveDir), { mine: true, placeId: "999" });
    // a worktree of that repository: its Game folder is Dev's Game and its Live folder the Official's Live, by their path inside it
    assert.deepEqual(await dev.reviewOwner(path.join(monoFeat, "Game")), { mine: true, placeId: "888" });
    assert.deepEqual(await official.reviewOwner(path.join(monoFeat, "Game")), { mine: false });
    assert.deepEqual(await official.reviewOwner(path.join(monoFeat, "Live")), { mine: true, placeId: "999" });
    assert.deepEqual(await dev.reviewOwner(path.join(monoFeat, "Live")), { mine: false });
    assert.deepEqual(await dev.reviewOwner(feat), { mine: true }, "a worktree of Dev's two-place repository: Dev's, no one place for its settings");
    assert.deepEqual(await official.reviewOwner(feat), { mine: false });
    assert.equal(dev.placeOf(feat), undefined, "placeOf keeps its answer: no single place");
    // a folder of the repository holding both flavors' places: the Official's alone, like nobody's
    const loose = path.join(mono, "Loose");
    project(loose, { "ReplicatedStorage/Config.luau": CONFIG });
    assert.equal((await dev.reviewOwner(loose)).mine, false);
    assert.equal((await official.reviewOwner(loose)).mine, true);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // a file still held on Windows: the OS temp folder takes it later
    }
  }
});
