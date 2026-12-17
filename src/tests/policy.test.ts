import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APPROVAL_TOKEN_HEADER } from "../cloud/approve.js";
import { cloudOpNames, isWrite, runCloudOp, WriteForbidden, type CloudContext } from "../cloud/ops.js";
import { CloudPolicy, defaultPolicy, kindOf, WRITE_KINDS } from "../cloud/policy.js";
import type { Dpapi } from "../cloud/vault.js";
import { robloxEnv } from "../control/roblox.js";
import { QuackHub } from "../hub/hub.js";
import { saveRegistry } from "../hub/registry.js";

// Ender's call, 17/12/26: per kind of cloud write, Allow (no Accept), Ask (the default) or
// Forbid, for his test games and for every other game, set only in the app

const here = path.dirname(fileURLToPath(import.meta.url));
const TEST_UNIVERSE = 77;
const TEST_PLACE = 88;
const LIVE_UNIVERSE = 99;
const LIVE_PLACE = 111;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A Roblox with a game server per universe; every call recorded */
function fakeRoblox() {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const place = /\/universes\/v1\/places\/(\d+)\/universe$/.exec(url.pathname);
    if (place) return json({ universeId: place[1] === String(TEST_PLACE) ? TEST_UNIVERSE : place[1] === String(LIVE_PLACE) ? LIVE_UNIVERSE : null });
    const server = /^\/game-runtime\/v1\/universes\/(\d+)\/places\/(\d+)\/game-servers\/job-1(\/.*)?$/.exec(url.pathname);
    if (server) {
      const [, u, p, rest] = server;
      if (!rest) return json({ path: `universes/${u}/places/${p}/versions/3/game-servers/job-1`, serverType: "TEAM_TEST", status: "RUNNING", placeVersion: 3 });
      if (rest === "/tasks" && method === "POST") return json({ path: `universes/${u}/places/${p}/game-servers/job-1/tasks/t-1`, state: "COMPLETE", output: { results: [42] } }, 201);
      if (rest === "/tasks/t-1/logs") return json({ gameServerLogs: [] });
    }
    if (/games\.roblox\.com|\/cloud\/v2\/universes\/\d+$/.test(url.href)) return json({ data: [], displayName: "Game" });
    return json({}, 404);
  }) as typeof fetch;
  return { calls, fetchFn };
}

function setup(key: string | undefined = "key-one") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-policy-"));
  const roblox = fakeRoblox();
  let apiKey: string | undefined = key;
  const env = robloxEnv(dir, { fetch: roblox.fetchFn, env: {}, sleep: async () => {}, apiKey: async () => apiKey });
  const policy = new CloudPolicy({ file: path.join(dir, "cloud-policy.json"), env });
  const asked: string[] = [];
  const logs: string[] = [];
  const ctx: CloudContext = {
    env,
    approve: async (q) => {
      asked.push(q.title);
      return true;
    },
    log: (line) => logs.push(line),
    policy,
  };
  return { dir, roblox, policy, ctx, asked, logs, setKey: (k: string | undefined) => (apiKey = k), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const run = (placeId = TEST_PLACE, universeId = TEST_UNIVERSE) => ({ universeId, placeId, jobId: "job-1", script: "return 42" });

test("policy: every cloud write has exactly one kind, and every kind names real write operations", () => {
  const writes = cloudOpNames().filter(isWrite);
  assert.ok(writes.length > 30, "the real write operations are registered");
  assert.deepEqual(writes.filter((op) => !kindOf(op)), [], "a write with no kind would always ask, and Settings could not show it");
  const named = WRITE_KINDS.flatMap((k) => k.ops);
  assert.equal(new Set(named).size, named.length, "an op in two kinds");
  assert.deepEqual(named.filter((op) => !writes.includes(op)), [], "a kind naming an op that is not a write");
});

test("policy: with nothing saved everything asks, Luau on a test game being the only default Allow", async () => {
  const s = setup();
  try {
    const d = defaultPolicy();
    assert.deepEqual(d.testGames, []);
    for (const kind of WRITE_KINDS) assert.equal(d.rules[kind.id].other, "ask", kind.id);
    assert.equal(d.rules.luau.test, "allow");
    assert.equal((await s.policy.view()).state, "default");
    await runCloudOp(s.ctx, "gameServerRun", run());
    assert.equal(s.asked.length, 1, "no test game yet: the run asked");
  } finally {
    s.done();
  }
});

test("policy: Forbid refuses before any call to Roblox, with no question", async () => {
  const s = setup();
  try {
    await s.policy.save({ testGames: [{ placeId: TEST_PLACE }], rules: { luau: { test: "deny", other: "ask" } } });
    s.roblox.calls.length = 0;
    await assert.rejects(runCloudOp(s.ctx, "gameServerRun", run()), (e: Error) => e instanceof WriteForbidden && /forbidden in Quack's Settings.*nothing was sent to Roblox/.test(e.message));
    assert.deepEqual(s.roblox.calls, [], "not one request");
    assert.deepEqual(s.asked, []);
    // Forbid on other games holds for a write that names no universe at all
    await s.policy.save({ testGames: [], rules: { messaging: { test: "ask", other: "deny" } } });
    s.roblox.calls.length = 0;
    await assert.rejects(runCloudOp(s.ctx, "messagePublish", { topic: "x", message: "y" }), WriteForbidden);
    assert.deepEqual(s.roblox.calls, []);
  } finally {
    s.done();
  }
});

test("policy: Allow on a test game runs with no question and is listed with its whole text", async () => {
  const s = setup();
  try {
    const saved = await s.policy.save({ testGames: [{ placeId: TEST_PLACE }], rules: {} });
    assert.deepEqual(saved.testGames.map((g) => g.universeId), [String(TEST_UNIVERSE)], "the hub found the place's universe");
    const result: any = await runCloudOp(s.ctx, "gameServerRun", run());
    assert.deepEqual(result.results, [42], "it ran");
    assert.deepEqual(s.asked, [], "no dialog");
    const [entry] = s.policy.recent();
    assert.equal(entry.op, "gameServerRun");
    assert.equal(entry.ok, true);
    assert.match(entry.text, /return 42/, "the script is in the app's list");
    assert.ok(s.logs.some((l) => /allowed by the write policy with no Accept/.test(l) && /return 42/.test(l)), "and in the hub's log");
    // The same kind on another game still asks
    await runCloudOp(s.ctx, "gameServerRun", run(LIVE_PLACE, LIVE_UNIVERSE));
    assert.equal(s.asked.length, 1);
  } finally {
    s.done();
  }
});

test("policy: a test universe with a place of another game asks", async () => {
  const s = setup();
  try {
    await s.policy.save({ testGames: [{ placeId: TEST_PLACE }], rules: {} });
    await runCloudOp(s.ctx, "gameServerRun", run(LIVE_PLACE, TEST_UNIVERSE));
    assert.equal(s.asked.length, 1, "the live place in the test universe's URL got the dialog");
    assert.ok(s.logs.some((l) => /is not known to belong to universe 77/.test(l)));
  } finally {
    s.done();
  }
});

test("policy: badges, products and passes never run with no question", async () => {
  const s = setup();
  try {
    const saved = await s.policy.save({ testGames: [{ placeId: TEST_PLACE }], rules: { economy: { test: "allow", other: "allow" } } });
    assert.deepEqual(saved.rules.economy, { test: "ask", other: "ask" });
    assert.equal((await s.policy.decide("badge.create", { universeId: TEST_UNIVERSE })).mode, "ask");
  } finally {
    s.done();
  }
});

test("policy: a file changed by hand, signed with another key, or unreadable is the default (everything asks)", async () => {
  const s = setup();
  try {
    await s.policy.save({ testGames: [{ placeId: TEST_PLACE }], rules: { datastore: { test: "allow", other: "allow" } } });
    assert.equal((await s.policy.decide("dsSet", { universeId: LIVE_UNIVERSE })).mode, "allow");
    assert.equal((await s.policy.view()).state, "saved");

    // An AI that edits the file to free another kind breaks the signature
    const file = JSON.parse(fs.readFileSync(s.policy.file, "utf8"));
    file.policy.rules.messaging = { test: "allow", other: "allow" };
    fs.writeFileSync(s.policy.file, JSON.stringify(file));
    assert.equal((await s.policy.view()).state, "unsigned");
    assert.equal((await s.policy.decide("messagePublish", { universeId: LIVE_UNIVERSE })).mode, "ask");
    assert.equal((await s.policy.decide("dsSet", { universeId: LIVE_UNIVERSE })).mode, "ask", "the whole saved policy is dropped, not only the changed line");

    // A new key: the old choices no longer count
    await s.policy.save({ testGames: [], rules: { datastore: { test: "allow", other: "allow" } } });
    s.setKey("key-two");
    assert.equal((await s.policy.decide("dsSet", { universeId: LIVE_UNIVERSE })).mode, "ask");
    s.setKey(undefined);
    assert.equal((await s.policy.view()).state, "nokey");
    await assert.rejects(s.policy.save({}), /save the Open Cloud key first/);
    s.setKey("key-one");
    await assert.rejects(s.policy.save({ testGames: [{ placeId: "abc" }] }), /give a place id or a universe id/, "a test game with no id is refused, not dropped");

    // A kind a later version adds gets its default; what was saved still counts
    s.setKey("key-one");
    await s.policy.save({ testGames: [], rules: { datastore: { test: "allow", other: "allow" } } });
    const older = JSON.parse(fs.readFileSync(s.policy.file, "utf8"));
    delete older.policy.rules.bans;
    const { createHash, createHmac } = await import("node:crypto");
    older.sig = createHmac("sha256", createHash("sha256").update("quack-cloud-policy-v1|key-one").digest()).update(JSON.stringify(older.policy)).digest("hex");
    fs.writeFileSync(s.policy.file, JSON.stringify(older));
    const view = await s.policy.view();
    assert.equal(view.state, "saved");
    assert.equal(view.policy.rules.datastore.other, "allow");
    assert.deepEqual(view.policy.rules.bans, { test: "ask", other: "ask" });

    fs.writeFileSync(s.policy.file, "not json");
    s.setKey("key-two");
    assert.equal((await s.policy.view()).state, "unsigned");
  } finally {
    s.done();
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

test("policy: only the app's token saves it through the hub; anyone reads it", { timeout: 30000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-policy-hub-"));
  const registryFile = path.join(dataDir, "hub.json");
  saveRegistry(registryFile, { places: {} });
  const port = await freePort();
  const roblox = fakeRoblox();
  const fakeDpapi: Dpapi = { protect: async (b) => Buffer.from(b), unprotect: async (b) => Buffer.from(b) };
  const hub = new QuackHub({
    port, registryFile, daemonCli: path.join(here, "..", "cli.js"), log: () => {}, configFile: path.join(dataDir, "config.json"),
    detectAi: async () => ({ claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false } }),
    cloud: { dpapi: fakeDpapi, env: { fetch: roblox.fetchFn, env: { ROBLOX_OPEN_CLOUD_API_KEY: "hub-key" }, sleep: async () => {} } },
  });
  await hub.start();
  const TOKEN = "ab".repeat(32);
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/api/cloud-policy`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    assert.ok(hub.setApprovalToken(TOKEN));
    const state: any = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
    assert.ok(state.capabilities.includes("cloud-policy"));
    const policy = { testGames: [{ placeId: TEST_PLACE }], rules: { luau: { test: "allow", other: "deny" } } };
    assert.equal((await post({ policy })).status, 403, "no token");
    assert.equal((await post({ policy }, { [APPROVAL_TOKEN_HEADER]: "cd".repeat(32) })).status, 403, "another token");
    assert.equal(fs.existsSync(path.join(dataDir, "cloud-policy.json")), false, "nothing written");
    const saved = await post({ policy }, { [APPROVAL_TOKEN_HEADER]: TOKEN });
    assert.equal(saved.status, 200);
    const view: any = await (await fetch(`http://127.0.0.1:${port}/api/cloud-policy`)).json();
    assert.equal(view.state, "saved");
    assert.equal(view.policy.rules.luau.other, "deny");
    assert.equal(view.policy.testGames[0].universeId, String(TEST_UNIVERSE));
    // The flavor's own file (a Dev hub's is cloud-policy-dev.json)
    assert.ok(fs.existsSync(path.join(dataDir, "cloud-policy.json")));
    // And the hub's writes follow it: forbidden on another game, before any request
    roblox.calls.length = 0;
    const forbidden: any = await (await fetch(`http://127.0.0.1:${port}/api/cloud`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "gameServerRun", args: run(LIVE_PLACE, LIVE_UNIVERSE) }) })).json();
    assert.match(forbidden.error, /forbidden in Quack's Settings/);
    assert.deepEqual(roblox.calls, []);
  } finally {
    await hub.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
