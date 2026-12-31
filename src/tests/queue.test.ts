import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verdictText } from "../control/commands.js";
import { fnv1a, inferJobFiles, jobFingerprint, planGroups, playTestFiles } from "../queue/disk.js";
import { RUNNER, StudioLock, rankWaiters, type GrantRecord, type Waiter } from "../queue/lock.js";
import { PRELUDE } from "../queue/prelude.js";
import { collectionMs, PlaceQueue, queueDir, type StudioPort, type Verdict } from "../queue/queue.js";
import { DEFAULT_SETTINGS, effectiveSettings, loadSettings, saveSettings, type QueueSettings } from "../queue/settings.js";
import { removeDir } from "./removeDir.js";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("the verdict distinguishes a completed job that skipped all its checks", () => {
  const job = { name: "profile", pass: true, phases: { check: { checks: [] } } };
  assert.match(verdictText(job), /^NO CHECKS  profile/);
  assert.match(verdictText({ ...job, pass: false }), /^FAIL  profile/);
  assert.match(verdictText({ ...job, phases: { client: { checks: [{ ok: true }] } } }), /^PASS  profile/);
});

test("worktree jobs and play tests include committed, staged and open changes", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "queue-diff-"));
  const game = path.join(tmp, "game"), branch = path.join(tmp, "branch");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, stdio: "pipe" });
  try {
    fs.mkdirSync(path.join(game, "sync"), { recursive: true });
    fs.writeFileSync(path.join(game, "sync/A.luau"), "return 1");
    git(game, "init", "-q");
    git(game, "add", "sync");
    git(game, "commit", "-qm", "base");
    git(game, "worktree", "add", "--detach", branch);
    assert.equal(await inferJobFiles(branch, game), null);
    fs.writeFileSync(path.join(branch, "sync/B.luau"), "return 2");
    git(branch, "add", "sync");
    git(branch, "commit", "-qm", "add B");
    fs.writeFileSync(path.join(branch, "sync/A.luau"), "return 3");
    fs.writeFileSync(path.join(branch, "sync/C.luau"), "return 4");
    assert.equal(await inferJobFiles(branch, game), null);
    git(branch, "add", "sync/C.luau");
    const files = ["sync/A.luau", "sync/B.luau", "sync/C.luau"];
    assert.deepEqual(await inferJobFiles(branch, game), files);
    assert.deepEqual(await playTestFiles(branch, game), files.map(f => path.join(branch, f)));
    fs.unlinkSync(path.join(branch, "sync/A.luau"));
    assert.equal(await inferJobFiles(branch, game), null);
    assert.equal(await playTestFiles(branch, game), null);
  } finally {
    removeDir(tmp);
  }
});

test("an explicit request upgrades a lock first acquired by an MCP call", () => {
  const { lock } = lockWith({ now: { t: 1 } });
  const client = { id: "single" };
  lock.claim(client, "quack play");
  assert.ok(!lock.state.holder?.explicit);
  lock.claim(client, "studio-test exclusive", true);
  lock.claim(client, "quack solo_playtest");
  assert.ok(lock.state.holder?.explicit);
});

test("only different submitting sessions extend the collection window", () => {
  const job = (id: string) => ({ client: { id } });
  assert.equal(collectionMs([job("a"), job("a")], 2500), 2500);
  assert.equal(collectionMs([job("a"), job("b")], 2500), 5000);
});

// ---------------------------------------------------------------------------------------
// The lock and its waiting list

function lockWith(opts: { now: { t: number }; alive?: Set<number>; pending?: { count: number; oldest: number | null }; settings?: Partial<QueueSettings> }) {
  const ended: GrantRecord[] = [];
  const settings = { ...DEFAULT_SETTINGS, ...opts.settings };
  const pending = opts.pending ?? { count: 0, oldest: null };
  const lock = new StudioLock({
    now: () => opts.now.t,
    alive: (pid) => (opts.alive ? opts.alive.has(pid) : true),
    settings: () => settings,
    pending: () => pending,
    onGrantEnd: (r) => ended.push(r),
  });
  return { lock, ended, pending };
}

const waiter = (id: string, level: Waiter["level"], holdMin: number, since: number, extra: Partial<Waiter> = {}): Waiter => ({
  client: { id, pid: 1 },
  task: id,
  holdMin,
  level,
  rush: false,
  since,
  exclusive: false,
  ...extra,
});

test("waiting list: rush first, then level, then who came first; the hold asked never ranks", () => {
  const list = [
    waiter("low-early", "low", 5, 0),
    waiter("normal-long", "normal", 20, 1000),
    waiter("normal-short", "normal", 5, 2000),
    waiter("normal-short-later", "normal", 5, 3000),
    waiter("critical", "critical", 30, 4000),
    waiter("rush-low", "low", 30, 5000, { rush: true }),
  ];
  // decision 13 (15/11/26): the 20-minute ask that came first is no longer passed by the 5-minute ones
  assert.deepEqual(
    rankWaiters(list, 6000, 10).map((w) => w.client.id),
    ["rush-low", "critical", "normal-long", "normal-short", "normal-short-later", "low-early"],
  );
});

test("waiting list: a level rises one step per agingMin waited, so nothing starves", () => {
  const now = { t: 0 };
  const { lock } = lockWith({ now, settings: { agingMin: 10 } });
  lock.join({ client: { id: "low", pid: 1 }, task: "", holdMin: 5, level: "low", rush: false, exclusive: false });
  now.t = 25 * 60_000; // low -> update after two steps
  lock.join({ client: { id: "normal", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: false });
  assert.deepEqual(lock.ranked().map((w) => w.client.id), ["low", "normal"]);
  // Without aging the newer "normal" would be ahead
  const { lock: frozen } = lockWith({ now, settings: { agingMin: 1000 } });
  frozen.join({ client: { id: "low", pid: 1 }, task: "", holdMin: 5, level: "low", rush: false, exclusive: false, since: 0 });
  frozen.join({ client: { id: "normal", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: false });
  assert.deepEqual(frozen.ranked().map((w) => w.client.id), ["normal", "low"]);
});

test("lock: a free Studio goes to the head of the line, the runner skips the line, a grant records asked vs held", () => {
  const now = { t: 1000 };
  const { lock, ended } = lockWith({ now });
  lock.join({ client: { id: "a", pid: 1 }, task: "first", holdMin: 10, level: "normal", rush: false, exclusive: false });
  lock.join({ client: { id: "b", pid: 1 }, task: "urgent", holdMin: 3, level: "critical", rush: false, exclusive: false });
  const refused = lock.claim({ id: "a", pid: 1 }, "tool");
  assert.equal(refused.ok, false);
  assert.deepEqual((refused as any).queue.map((w: Waiter) => w.client.id), ["b"]);
  assert.equal(lock.claim({ id: "b", pid: 1 }, "tool").ok, true);
  assert.equal(lock.claim({ id: "a", pid: 1 }, "tool").ok, false, "held by b");
  now.t += 4 * 60_000;
  assert.ok(lock.release("b"));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].requestedMin, 3);
  assert.equal(ended[0].heldMs, 4 * 60_000);
  assert.equal(ended[0].endedBy, "release");
  // The runner takes a free Studio even with a client in line
  assert.equal(lock.claim(RUNNER, "queue").ok, true);
  assert.ok(lock.release(RUNNER.id));
  assert.equal(lock.claim({ id: "a", pid: 1 }, "tool").ok, true, "a is the head now");
});

test("lock: a client whose process ends loses its lock and its place in line", () => {
  const now = { t: 0 };
  const alive = new Set([10, 20]);
  const { lock, ended } = lockWith({ now, alive });
  assert.equal(lock.claim({ id: "holder", pid: 10 }, "t").ok, true);
  lock.join({ client: { id: "waiting", pid: 20 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: false });
  alive.delete(10);
  alive.delete(20);
  assert.equal(lock.tick(), "gone");
  assert.equal(lock.state.holder, null);
  assert.equal(lock.state.waiters.length, 0);
  assert.equal(ended[0].endedBy, "gone");
});

test("lock: idle ends a hold after lockIdleMin, or lockIdleWaitingMin while someone waits; the runner has no short limit", () => {
  const now = { t: 0 };
  const { lock, pending } = lockWith({ now, settings: { lockIdleMin: 15, lockIdleWaitingMin: 3 } });
  lock.claim({ id: "a" }, "t");
  now.t = 4 * 60_000;
  assert.equal(lock.tick(), null, "nobody waits: 15 min");
  lock.join({ client: { id: "b", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: false });
  assert.equal(lock.tick(), "idle-waiting");
  lock.leave("b");
  lock.claim({ id: "a" }, "t");
  now.t += 16 * 60_000;
  assert.equal(lock.tick(), "idle");
  // The runner with a job waiting idles out only at the long limit
  pending.count = 1;
  pending.oldest = now.t;
  lock.claim(RUNNER, "queue");
  now.t += 4 * 60_000;
  assert.equal(lock.tick(), null);
});

test("lock: a hold past the cap with a job waiting ends; the client gets Studio back only after a batch", () => {
  const now = { t: 0 };
  const { lock, pending, ended } = lockWith({ now, settings: { capMin: 5 } });
  lock.claim({ id: "a" }, "t");
  now.t = 7 * 60_000;
  lock.touch("a");
  assert.equal(lock.tick(), null, "no job waits: no cap");
  pending.count = 1;
  pending.oldest = 6 * 60_000; // waited 1 min so far
  assert.equal(lock.tick(), null);
  now.t = 11.5 * 60_000; // the job waited 5.5 min
  lock.touch("a");
  assert.equal(lock.tick(), "cap");
  assert.equal(ended.at(-1)!.endedBy, "cap");
  const refused = lock.claim({ id: "a" }, "t");
  assert.equal(refused.ok, false);
  assert.equal((refused as any).capped.pending, 1);
  assert.equal(lock.claim({ id: "someone-else" }, "t").ok, true, "only the capped client waits");
  lock.release("someone-else");
  now.t += 1000;
  lock.batchDone();
  assert.equal(lock.claim({ id: "a" }, "t").ok, true);
});

test("lock: an exclusive waiter capped is not served before the batch", () => {
  const now = { t: 0 };
  const { lock, pending } = lockWith({ now });
  pending.count = 1;
  pending.oldest = 0;
  lock.state.cap = { clientId: "x", at: 10, waitedMs: 1, capMs: 1 };
  lock.state.capped = [lock.state.cap];
  lock.join({ client: { id: "x", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: true });
  assert.equal(lock.exclusiveWaiters().length, 0);
  now.t = 20;
  lock.batchDone();
  assert.equal(lock.exclusiveWaiters().length, 1);
});

test("lock: a capped client at the head of the line does not keep Studio from the client behind it", () => {
  const now = { t: 0 };
  const { lock, pending } = lockWith({ now, settings: { capMin: 1 } });
  pending.count = 1;
  pending.oldest = 0;
  lock.claim({ id: "x", pid: 1 }, "t");
  now.t = 61_000;
  lock.touch("x");
  assert.equal(lock.tick(), "cap");
  // Both ask for Studio live again; the capped one is first in line
  lock.join({ client: { id: "x", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: true });
  now.t += 1000;
  lock.join({ client: { id: "y", pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: true });
  assert.deepEqual(lock.ranked().map((w) => w.client.id), ["x", "y"]);
  // The runner hands Studio to y, so y's claim has to take it: refused, nobody ever would
  assert.deepEqual(lock.exclusiveWaiters().map((w) => w.client.id), ["y"]);
  assert.equal(lock.claim({ id: "x", pid: 1 }, "t").ok, false, "x is capped");
  assert.equal(lock.claim({ id: "y", pid: 1 }, "t").ok, true, "y is the first client that may take Studio");
  // x kept its place: after a batch it is the head again
  lock.release("y");
  now.t += 1000;
  lock.batchDone();
  assert.equal(lock.claim({ id: "x", pid: 1 }, "t").ok, true);
});

test("lock: whoever the runner hands Studio to can take it, whatever stands ahead in line", () => {
  const now = { t: 0 };
  const { lock, pending } = lockWith({ now });
  pending.count = 2;
  pending.oldest = 0;
  lock.state.capped = [
    { clientId: "a", at: 10, waitedMs: 1, capMs: 1 },
    { clientId: "c", at: 10, waitedMs: 1, capMs: 1 },
  ];
  for (const id of ["a", "b", "c", "d"]) {
    now.t += 1;
    lock.join({ client: { id, pid: 1 }, task: "", holdMin: 5, level: "normal", rush: false, exclusive: true });
  }
  // Served in the line's own order: b, then d; the capped a and c wait for the batch
  for (const expected of ["b", "d"]) {
    const next = lock.exclusiveWaiters()[0];
    assert.equal(next.client.id, expected);
    assert.equal(lock.claim({ id: "d", pid: 1 }, "t").ok, expected === "d", "d waits for b, who is ahead and not capped");
    if (expected === "d") break;
    assert.equal(lock.claim(next.client, "t").ok, true);
    lock.release(next.client.id);
  }
  lock.release("d");
  assert.equal(lock.exclusiveWaiters().length, 0, "only capped clients are left: the runner runs its batch");
});

// ---------------------------------------------------------------------------------------
// Settings

test("settings: defaults, a checked patch saved, and a game's own file on top", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-qs-"));
  try {
    const file = path.join(tmp, "hub-queue.json");
    assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);
    assert.equal(loadSettings(file).lingerSec, 20);
    assert.equal(loadSettings(file).lockIdleWaitingMin, 1);
    assert.equal(loadSettings(file).holdSec, 60);
    assert.throws(() => saveSettings(file, { capMin: -1 }), /capMin/);
    assert.throws(() => saveSettings(file, { sharedRetry: "some" }), /sharedRetry/);
    assert.equal(DEFAULT_SETTINGS.stuckRetrySec, 30);
    assert.equal(DEFAULT_SETTINGS.stuckGiveUpMin, 10);
    // A retry under a second would ask Studio for a play in a tight loop
    assert.throws(() => saveSettings(file, { stuckRetrySec: 0 }), /stuckRetrySec/);
    assert.throws(() => saveSettings(file, { stuckGiveUpMin: 0 }), /stuckGiveUpMin/);
    assert.equal(saveSettings(file, { stuckRetrySec: 45, stuckGiveUpMin: 20 }).stuckRetrySec, 45);
    const saved = saveSettings(file, { capMin: 7, historyDays: 0, infraWaitSec: [5, 10, 20] });
    assert.equal(saved.capMin, 7);
    assert.equal(loadSettings(file).historyDays, 0);
    assert.deepEqual(loadSettings(file).infraWaitSec, [5, 10, 20]);
    const game = path.join(tmp, "Game");
    fs.mkdirSync(path.join(game, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(game, ".claude", "studio-test.json"), JSON.stringify({ placeIds: [1], sharedRetry: "foreign", lingerSec: 5, capMin: "bad" }));
    const effective = effectiveSettings(loadSettings(file), game);
    assert.equal(effective.sharedRetry, "foreign");
    assert.equal(effective.lingerSec, 5);
    assert.equal(effective.capMin, 7, "a bad value in the game's file is ignored, the hub's stays");
    assert.deepEqual(effective.overridden.sort(), ["lingerSec", "sharedRetry"]);
  } finally {
    removeDir(tmp);
  }
});

test("the prelude keeps the ctx every existing job uses", () => {
  for (const member of ["function ctx.check", "function ctx.expect", "function ctx.waitFor", "function ctx.log", "ctx.state =", "ctx.client =", "ctx.player =", "local ctx = { checks = checks }"]) {
    assert.ok(PRELUDE.includes(member), member);
  }
});

test("planGroups: disjoint worktrees share a play, overlapping ones do not, one fresh per play", () => {
  const set = (...k: string[]) => new Set(k);
  const groups = planGroups([
    { folder: "A", files: set("x"), fresh: false },
    { folder: "B", files: set("y"), fresh: true },
    { folder: "C", files: set("x"), fresh: false },
    { folder: "D", files: set("z"), fresh: true },
  ]);
  assert.deepEqual(groups.map((g) => g.map((c) => c.folder)), [["B", "A"], ["D", "C"]]);
});

// ---------------------------------------------------------------------------------------
// A fake Studio behind the place's daemon

interface FakeOptions {
  /** Job phase behaviour from markers in the job's source */
  failShared?: boolean;
  readyAfter?: number;
  infraFirst?: number;
  /** Called as each job phase starts, before it answers (a test edits a file mid-run there) */
  onPhase?: (phase: string) => void;
}

function fakeStudio(folder: string, options: FakeOptions = {}) {
  const sourcemap = JSON.parse(fs.readFileSync(path.join(folder, "sourcemap.json"), "utf8"));
  const byInstance = new Map<string, string>();
  (function walk(node: any, names: string[]) {
    for (const child of node.children ?? []) {
      const p = [...names, child.name];
      for (const f of child.filePaths ?? []) byInstance.set(p.join("."), f);
      walk(child, p);
    }
  })(sourcemap, []);
  const s = {
    connected: true,
    playing: false,
    roots: [] as string[],
    plays: [] as string[][],
    stops: 0,
    evals: [] as { peer: string; phase?: string; job?: string }[],
    log: [] as { seq: number; source: string; type: string; message: string }[],
    seq: 0,
    readyCalls: 0,
    infraLeft: options.infraFirst ?? 0,
    unsynced: new Set<string>(),
    playRefuse: null as string | null,
    /** shared.__quackQueueOwner in the running play's server */
    owner: null as string | null,
    /** Studio thinks a test is still in progress (edit mode says no play): every start is refused */
    phantom: false,
    /** That test still has a play server Quack's plugin answers from (unstick can end it) */
    phantomPeer: false,
    /** Starts refused that way before Studio takes plays again */
    refuseLeft: 0,
    /** When each play start was asked (refused or not) */
    attempts: [] as number[],
    /** What `playtest start` throws when Studio refuses (the daemon's real answer may differ) */
    startError: null as string | null,
    /** A start (synced or worktree) waits on this before it answers */
    gate: null as Promise<void> | null,
  };
  const refuses = () => {
    s.attempts.push(Date.now());
    if (s.phantom) return true;
    if (s.refuseLeft > 0) {
      s.refuseLeft--;
      return true;
    }
    return false;
  };
  const print = (message: string, type = "MessageOutput") => s.log.push({ seq: ++s.seq, source: "server", type, message });
  const port: StudioPort = {
    async studio(tool, args) {
      if (!s.connected) throw new Error("Studio is not connected to this place: open it in Studio and wait for the sync to connect");
      if (tool === "playtest") {
        if (args.action === "status") {
          // As studioTools answers: a connected server peer is a play, whatever edit mode says (a Local Server test)
          const peer = s.playing || (s.phantom && s.phantomPeer);
          return { editConnected: true, playing: peer, ...(!s.playing && peer ? { multiplayer: true } : {}), server: peer ? "ready" : "none", client: s.playing ? "ready" : "none" };
        }
        if (args.action === "start") {
          if (s.gate) await s.gate;
          if (s.playing) throw new Error("a play is already running: stop it first");
          if (refuses()) throw new Error(s.startError ?? REFUSAL);
          s.playing = true;
          s.owner = null;
          s.roots = [folder];
          s.plays.push([folder]);
          return { action: "start" };
        }
        if (args.action === "stop") {
          if (!s.playing && s.phantom && s.phantomPeer) {
            // The server's EndTest ends the test Studio thought was running
            s.phantom = false;
            s.phantomPeer = false;
            s.stops++;
            return { action: "stop" };
          }
          if (!s.playing) throw new Error("no play is running in this place");
          s.playing = false;
          s.owner = null;
          s.stops++;
          return { action: "stop" };
        }
      }
      if (tool === "logs") {
        const cursor = args.cursor === undefined ? undefined : Number(args.cursor);
        const entries = cursor === undefined ? s.log.slice(-1) : s.log.filter((e) => e.seq > cursor);
        return { entries, cursor: String(s.seq) };
      }
      if (tool === "exec") {
        const json = /JSONDecode\(\[=*\[\n([\s\S]*?)\]=*\]\)/.exec(String(args.code))![1];
        const paths: string[][] = JSON.parse(json);
        return {
          ok: true,
          values: [
            JSON.stringify(
              paths.map((p) => {
                const file = byInstance.get(p.join("."));
                if (!file || s.unsynced.has(file)) return -1;
                try {
                  return fnv1a(fs.readFileSync(path.join(folder, file), "utf8"));
                } catch {
                  return -1;
                }
              }),
            ),
          ],
        };
      }
      if (tool === "eval") {
        if (!s.playing) throw new Error("no play is running in this place (start one with solo_playtest, or `playtest start` in the terminal)");
        const code = String(args.code);
        const phase = /return __run\(__job, "(\w+)"/.exec(code)?.[1];
        if (!phase) {
          const mark = /shared\.__quackQueueOwner = "([^"]+)"/.exec(code);
          if (mark) {
            s.owner = mark[1];
            return { ok: true, values: ["true"] };
          }
          if (code.includes("return shared.__quackQueueOwner")) return { ok: true, values: s.owner ? [s.owner] : [] };
          s.readyCalls++;
          return { ok: true, values: [String(s.readyCalls > (options.readyAfter ?? 0))] };
        }
        const name = /--! name: (.*)/.exec(code)?.[1] ?? "?";
        s.evals.push({ peer: String(args.peer), phase, job: name });
        options.onPhase?.(phase);
        if (phase === "setup" && s.infraLeft > 0 && code.includes("-- INFRA")) {
          s.infraLeft--;
          throw new Error("the play client is not connected: a Run-mode play has no client");
        }
        if (phase === "cleanup") return { ok: true, values: [JSON.stringify({ skipped: true })] };
        if (phase === "check") {
          print(`checking ${name}`);
          const shared = s.roots.length > 1;
          const fail = code.includes("-- FAILCHECK") || (code.includes("-- FAIL_SHARED") && shared);
          if (code.includes("-- ERROR")) {
            print(`ServerStorage.A:3: boom`, "MessageError");
            return { ok: true, values: [JSON.stringify({ ok: false, error: "ServerStorage.A:3: boom", checks: [] })] };
          }
          if (code.includes("-- FOREIGN")) return { ok: true, values: [JSON.stringify({ ok: false, error: "ServerStorage.B:1: theirs", checks: [] })] };
          return { ok: true, values: [JSON.stringify({ ok: true, checks: [{ label: "it works", ok: !fail }] })] };
        }
        return { ok: true, values: [JSON.stringify({ ok: true, checks: [] })] };
      }
      throw new Error(`fake: no tool ${tool}`);
    },
    async play(worktrees) {
      if (s.gate) await s.gate;
      if (s.playing) return { result: { ok: false, error: "a playtest is already running: stop it first" } };
      if (s.playRefuse) throw new Error(s.playRefuse);
      // The daemon's worktree play answers the overlay's startError (ExecutePlayModeAsync's) in its result
      if (refuses()) return { id: "refused", worktree: worktrees[0], patches: 1, creates: 0, disables: 0, checks: 1, conflicts: [], result: { ok: false, error: REFUSAL }, worktrees: [] };
      s.playing = true;
      s.owner = null;
      s.roots = [...worktrees];
      s.plays.push([...worktrees]);
      const parts = worktrees.map((w) => ({ worktree: w, patches: 1, creates: 0, disables: 0, checks: 1, conflicts: [], verify: { ok: true, passed: 1, failed: [], unverified: [] } }));
      return { id: String(s.plays.length), worktree: worktrees[0], patches: parts.length, creates: 0, disables: 0, checks: parts.length, conflicts: [], result: { ok: true }, verify: { ok: true, passed: parts.length, failed: [], unverified: [] }, worktrees: parts };
    },
  };
  return { s, port };
}

const REFUSAL = "Failed to start the test because a previous one is still in progress.";
const FAST = { windowMs: 30, tickMs: 5, lockRetryMs: 20, syncWaitMs: 100, startRetryMs: 300, phaseTimeoutMs: 2000, capPlayMs: 100, stuckSlackMs: 500 };
const FAST_SETTINGS: QueueSettings = { ...DEFAULT_SETTINGS, lingerSec: 0.3, holdSec: 0.6, readySec: 0.3, infraWaitSec: [0.05, 0.1], infraTries: 3 };

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString();
}

/** A synced folder with two scripts and its sourcemap, a git repo with worktrees wtA (changes A) and wtB (changes B) */
function makeGame(withWorktrees = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-queue-"));
  const folder = path.join(tmp, "Game");
  fs.mkdirSync(path.join(folder, "sync", "ServerStorage"), { recursive: true });
  fs.writeFileSync(path.join(folder, "sync", "ServerStorage", "A.luau"), "return 'a'\n");
  fs.writeFileSync(path.join(folder, "sync", "ServerStorage", "B.luau"), "return 'b'\n");
  fs.writeFileSync(
    path.join(folder, "sourcemap.json"),
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "ServerStorage",
          className: "ServerStorage",
          children: [
            { name: "A", className: "ModuleScript", filePaths: ["sync/ServerStorage/A.luau"] },
            { name: "B", className: "ModuleScript", filePaths: ["sync/ServerStorage/B.luau"] },
          ],
        },
      ],
    }),
  );
  const wt: Record<string, string> = {};
  if (withWorktrees) {
    fs.writeFileSync(path.join(folder, ".gitignore"), ".quack/\n");
    git(folder, "init", "-q", "-b", "main");
    git(folder, "config", "user.email", "t@t");
    git(folder, "config", "user.name", "t");
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "1");
    for (const [name, file] of [
      ["wtA", "A"],
      ["wtB", "B"],
      ["wtC", "A"],
    ]) {
      wt[name] = path.join(tmp, name);
      git(folder, "worktree", "add", "-q", "-b", name, wt[name]);
      fs.writeFileSync(path.join(wt[name], "sync", "ServerStorage", `${file}.luau`), `return '${name}'\n`);
    }
  }
  return { tmp, folder, wt };
}

const job = (name: string, root: string, body = "", extra: { files?: string[] | null; fresh?: boolean } = {}) => ({
  name,
  files: extra.files === undefined ? ["sync/ServerStorage/A.luau"] : extra.files,
  fresh: extra.fresh ?? false,
  root,
  source: `--! name: ${name}\n${body}\nreturn { setup = function(ctx) end, check = function(ctx) end }`,
});

function makeQueue(folder: string, port: StudioPort, settings: Partial<QueueSettings> = {}, extra: { alive?: (pid: number) => boolean } = {}) {
  const lines: string[] = [];
  const queue = new PlaceQueue({ placeId: "1", folder, port, settings: () => ({ ...FAST_SETTINGS, ...settings }), timings: FAST, log: (l) => lines.push(l), ...extra });
  return { queue, lines };
}

async function verdictOf(queue: PlaceQueue, id: string, ms = 10_000): Promise<Verdict> {
  const end = Date.now() + ms;
  for (;;) {
    const status = queue.jobStatus(id);
    if (status.state === "done") return status.verdict!;
    if (Date.now() > end) throw new Error(`no verdict for ${id}: ${JSON.stringify(status)}`);
    await wait(10);
  }
}

test("jobFingerprint: same source and text give the same hash; the source, a file's text or the file list change it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-print-"));
  try {
    fs.mkdirSync(path.join(tmp, "sync"));
    fs.writeFileSync(path.join(tmp, "sync", "A.luau"), "return 1");
    const one = jobFingerprint(tmp, "src", ["sync/A.luau"]);
    assert.match(one, /^[0-9a-f]{8}$/);
    assert.equal(jobFingerprint(tmp, "src", ["sync/A.luau"]), one);
    assert.notEqual(jobFingerprint(tmp, "src2", ["sync/A.luau"]), one);
    assert.notEqual(jobFingerprint(tmp, "src", null), one);
    fs.writeFileSync(path.join(tmp, "sync", "A.luau"), "return 2");
    assert.notEqual(jobFingerprint(tmp, "src", ["sync/A.luau"]), one);
  } finally {
    removeDir(tmp);
  }
});

test("queue: a file edited while the job runs does not change the fingerprint of what ran", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const file = path.join(folder, "sync", "ServerStorage", "A.luau");
  const { port } = fakeStudio(folder, { onPhase: (phase) => phase === "check" && fs.writeFileSync(file, "return 'edited mid-run'") });
  const { queue } = makeQueue(folder, port);
  try {
    const j = job("mid-run edit", folder);
    const before = jobFingerprint(folder, j.source, j.files);
    const v = await verdictOf(queue, queue.submit(me, j).id);
    assert.equal(v.fingerprint, before, "the fingerprint is the code that ran, not the edit made during the check");
    assert.notEqual(jobFingerprint(folder, j.source, j.files), before);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

const me = { id: "client-1", name: "tester", pid: process.pid };
const other = { id: "client-2", name: "other", pid: process.pid };

test("queue: jobs that arrive together share one play, a late one joins it, a changed file starts a new one", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    const a = queue.submit(me, job("first", folder));
    const b = queue.submit(other, job("second", folder));
    const [va, vb] = await Promise.all([verdictOf(queue, a.id), verdictOf(queue, b.id)]);
    assert.equal(va.pass, true, JSON.stringify(va));
    assert.equal(vb.pass, true);
    assert.equal(s.plays.length, 1, "one play for both");
    assert.equal(va.play, "fresh play");
    // The verdict says what ran: the job's files and the fingerprint of its source and their text
    assert.deepEqual(va.files, ["sync/ServerStorage/A.luau"]);
    const firstPrint = jobFingerprint(folder, job("first", folder).source, ["sync/ServerStorage/A.luau"]);
    assert.equal(va.fingerprint, firstPrint);
    // While the play lingers, a job whose files did not change joins it
    const c = queue.submit(me, job("late", folder));
    const vc = await verdictOf(queue, c.id);
    assert.equal(vc.play, "joined the running play");
    assert.equal(s.plays.length, 1);
    // A changed file: a new play (after the sync check)
    fs.writeFileSync(path.join(folder, "sync", "ServerStorage", "A.luau"), "return 'a2'\n");
    const d = queue.submit(me, job("after edit", folder));
    const vd = await verdictOf(queue, d.id);
    assert.equal(vd.play, "fresh play");
    assert.notEqual(jobFingerprint(folder, job("first", folder).source, ["sync/ServerStorage/A.luau"]), firstPrint, "the same job after the edit has another fingerprint");
    assert.equal(s.plays.length, 2);
    await queue.idle();
    assert.equal(s.playing, false, "the play stops after the linger");
    assert.equal(queue.lock.state.holder, null, "the lock goes back");
    const today = queue.stats();
    assert.equal(today.jobs, 4);
    assert.equal(today.plays, 2);
    assert.equal(today.jobsPerPlay, 2);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a failed check is a FAIL with its checks, an error in its own code holds the play for the client's fixed job", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { holdSec: 2, lingerSec: 0.05 });
  try {
    const bad = queue.submit(me, job("check fails", folder, "-- FAILCHECK"));
    const vbad = await verdictOf(queue, bad.id);
    assert.equal(vbad.pass, false);
    assert.equal(vbad.held, undefined, "a red check holds nothing");
    const err = queue.submit(me, job("own error", folder, "-- ERROR"));
    const verr = await verdictOf(queue, err.id);
    assert.equal(verr.pass, false);
    assert.equal(verr.held, 2);
    assert.ok(verr.console!.some((l) => l.startsWith("ERR ServerStorage.A:3: boom")), JSON.stringify(verr.console));
    const playsBefore = s.plays.length;
    // The fixed job, fresh, runs in the held play with no new play
    await wait(200);
    const fixed = queue.submit(me, job("own error fixed", folder, "", { fresh: true }));
    const vfixed = await verdictOf(queue, fixed.id);
    assert.equal(vfixed.pass, true);
    assert.match(vfixed.play!, /fresh, the play held for its client/);
    assert.equal(s.plays.length, playsBefore);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: an error naming someone else's module is NOT YOURS and holds nothing", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    const j = queue.submit(me, job("foreign", folder, "-- FOREIGN"));
    const v = await verdictOf(queue, j.id);
    assert.equal(v.pass, false);
    assert.match(v.notYours!, /ServerStorage\.B \(sync\/ServerStorage\/B\.luau\)/);
    assert.equal(v.held, undefined);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: infra is retried after a wait and answered as infra only after the tries run out", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder, { infraFirst: 1 });
  const { queue } = makeQueue(folder, port);
  try {
    const j = queue.submit(me, job("flaky", folder, "-- INFRA"));
    const v = await verdictOf(queue, j.id);
    assert.equal(v.pass, true, JSON.stringify(v));
    assert.match(v.infraRetried!, /^1 time\(s\), last: executor: a phase call failed/);
    // Studio gone for good: three tries, then infra
    s.connected = false;
    const k = queue.submit(me, job("no studio", folder));
    const vk = await verdictOf(queue, k.id);
    assert.equal(vk.infra, true);
    assert.match(vk.reason!, /^infra \(after 3 tries\): the queue failed: Studio is not connected/);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a file Studio does not have is answered at once as infra; readyCheck from the game's file is waited for", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder, { readyAfter: 3 });
  fs.mkdirSync(path.join(folder, ".claude"));
  fs.writeFileSync(path.join(folder, ".claude", "studio-test.json"), JSON.stringify({ readyCheck: "return game.Loaded" }));
  const { queue } = makeQueue(folder, port, { readySec: 5 });
  try {
    s.unsynced.add("sync/ServerStorage/A.luau");
    const j = queue.submit(me, job("stale", folder));
    const v = await verdictOf(queue, j.id);
    assert.equal(v.infra, true);
    assert.match(v.reason!, /Studio does not have the disk's version of: sync\/ServerStorage\/A\.luau/);
    s.unsynced.clear();
    const k = queue.submit(me, job("ready", folder));
    const vk = await verdictOf(queue, k.id);
    assert.equal(vk.pass, true);
    assert.ok(s.readyCalls >= 4, `readyCheck polled until true (${s.readyCalls})`);
    assert.equal(vk.syncWarnings, undefined);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a play never ready runs the jobs anyway and says so", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder, { readyAfter: 1e9 });
  const { queue } = makeQueue(folder, port, { readySec: 0.2 });
  try {
    const v = await verdictOf(queue, queue.submit(me, job("unready", folder)).id);
    assert.equal(v.pass, true);
    assert.match(v.syncWarnings!.join("\n"), /the play was not ready after 0.2 s \(no player on the server: returned false\); the jobs ran anyway/);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: worktrees with disjoint branches share one play; a shared failure runs again alone (sharedRetry all)", { timeout: 60_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    const a = queue.submit(me, job("on A", wt.wtA, "-- FAIL_SHARED"));
    const b = queue.submit(other, job("on B", wt.wtB, "", { files: ["sync/ServerStorage/B.luau"] }));
    const [va, vb] = await Promise.all([verdictOf(queue, a.id), verdictOf(queue, b.id)]);
    assert.equal(vb.pass, true);
    assert.match(vb.play!, /^shared quack play of 2 worktrees/);
    assert.ok(vb.quackPlay!.some((l) => l.startsWith("shared play with")));
    // A failed in the shared play, then passed alone: the verdict keeps both
    assert.equal(va.pass, true, JSON.stringify(va));
    assert.equal(va.firstRun?.pass, false);
    assert.deepEqual(va.firstRun?.with.map((f) => path.basename(f)), ["wtB"]);
    assert.match(va.play!, /^quack play, branch of/);
    assert.deepEqual(s.plays.map((p) => p.map((f) => path.basename(f))), [["wtA", "wtB"], ["wtA"]]);
    // wtC changes the same script as wtA: it never shares a play with it
    const c = queue.submit(me, job("on C", wt.wtC));
    const a2 = queue.submit(me, job("on A again", wt.wtA, "", { fresh: true }));
    await Promise.all([verdictOf(queue, c.id), verdictOf(queue, a2.id)]);
    assert.ok(!s.plays.slice(2).some((p) => p.length > 1 && p.some((f) => f.endsWith("wtC")) && p.some((f) => f.endsWith("wtA"))), JSON.stringify(s.plays));
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: sharedRetry foreign answers a shared failure at once when no module outside the job is named", { timeout: 60_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  fs.mkdirSync(path.join(folder, ".claude"));
  fs.writeFileSync(path.join(folder, ".claude", "studio-test.json"), JSON.stringify({ sharedRetry: "foreign" }));
  const { queue } = makeQueue(folder, port);
  try {
    const a = queue.submit(me, job("on A", wt.wtA, "-- FAIL_SHARED"));
    const b = queue.submit(other, job("on B", wt.wtB, "", { files: ["sync/ServerStorage/B.luau"] }));
    const [va] = await Promise.all([verdictOf(queue, a.id), verdictOf(queue, b.id)]);
    assert.equal(va.pass, false);
    assert.deepEqual(va.sharedWith!.map((f) => path.basename(f)), ["wtB"]);
    assert.equal(s.plays.length, 1);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: an exclusive waiter gets Studio after the batch, the runner stops its play and waits", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { lingerSec: 30 });
  try {
    await verdictOf(queue, queue.submit(me, job("warm", folder)).id);
    assert.equal(s.playing, true, "the play lingers");
    queue.lock.join({ client: other, task: "clicks", holdMin: 5, level: "normal", rush: false, exclusive: true });
    queue.kick();
    const end = Date.now() + 5000;
    while (queue.lock.state.holder && Date.now() < end) await wait(10);
    assert.equal(s.playing, false, "the runner stopped its play");
    assert.equal(queue.lock.claim(other, "exclusive").ok, true);
    // A job now waits for the client
    const j = queue.submit(me, job("behind", folder));
    await wait(200);
    assert.equal(queue.jobStatus(j.id).state, "pending");
    queue.lock.release(other.id);
    assert.equal((await verdictOf(queue, j.id)).pass, true);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a capped client first in line does not freeze the queue while another client waits behind it", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    // `me` held Studio past the cap while a job waited: capped until the runner's next batch
    assert.equal(queue.lock.claim(me, "t").ok, true);
    const cap = { clientId: me.id, at: Date.now(), waitedMs: 1, capMs: 1 };
    queue.lock.state.cap = cap;
    queue.lock.state.capped = [cap];
    // Both ask for Studio live, the capped one first, and are in line before the job arrives:
    // the runner checks who waits before it collects jobs, never between collecting and claiming
    const third = { id: "client-3", name: "third", pid: process.pid };
    queue.lock.join({ client: me, task: "again", holdMin: 5, level: "normal", rush: false, exclusive: true, since: 1 });
    queue.lock.join({ client: third, task: "clicks", holdMin: 5, level: "normal", rush: false, exclusive: true, since: 2 });
    const j = queue.submit(other, job("behind the cap", folder));
    await wait(100);
    queue.lock.release(me.id);
    await wait(300);
    assert.equal(queue.jobStatus(j.id).state, "pending", "the runner handed Studio to the third client");
    assert.equal(queue.lock.claim(me, "t").ok, false, "capped");
    // Before the fix this was refused for ever: `me` ahead in line, `me` capped, no batch to lift the cap
    assert.equal(queue.lock.claim(third, "t").ok, true, "the client the runner waits for takes Studio");
    queue.lock.release(third.id);
    // Only the capped client is left: the batch runs, and it lifts the cap
    assert.equal((await verdictOf(queue, j.id)).pass, true);
    const end = Date.now() + 5000;
    while (!queue.lock.claim(me, "t").ok && Date.now() < end) await wait(10);
    assert.equal(queue.lock.state.holder?.client.id, me.id, "after the batch the capped client has Studio back");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a client's process ending drops its waiting jobs (the running one finishes)", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const alive = new Set([111, 222]);
  const { queue } = makeQueue(folder, port, {}, { alive: (pid) => alive.has(pid) });
  try {
    queue.lock.claim({ id: "holder", pid: 222 }, "t");
    const j = queue.submit({ id: "dying", pid: 111 }, job("orphan", folder));
    alive.delete(111);
    queue.tick();
    const v = await verdictOf(queue, j.id);
    assert.match(v.dropped!, /its client's process ended/);
    alive.delete(222);
    queue.tick();
    assert.equal(queue.lock.state.holder, null, "the dead holder's lock went");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a restart keeps the jobs waiting, the lock and the line, and runs the jobs after", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const first = makeQueue(folder, port);
  try {
    first.queue.lock.claim({ id: "holder", name: "holding", pid: process.pid }, "tool");
    first.queue.lock.join({ client: { id: "waiter", pid: process.pid }, task: "next", holdMin: 3, level: "update", rush: false, exclusive: false });
    const j = first.queue.submit(me, job("survives", folder));
    await wait(100);
    assert.equal(first.queue.jobStatus(j.id).state, "pending", "the holder keeps the runner out");
    first.queue.stop();

    const second = makeQueue(folder, port);
    assert.equal(second.queue.lock.state.holder?.client.id, "holder");
    assert.equal(second.queue.lock.ranked()[0].client.id, "waiter");
    assert.equal(second.queue.jobStatus(j.id).state, "pending");
    assert.equal(second.queue.hasWork(), true);
    second.queue.lock.releaseAll("holder");
    second.queue.lock.releaseAll("waiter");
    second.queue.kick();
    assert.equal((await verdictOf(second.queue, j.id)).pass, true);
    second.queue.stop();
    assert.equal(s.plays.length, 1);
  } finally {
    first.queue.stop();
    removeDir(tmp);
  }
});

test("queue: a play the previous hub left up is adopted by its token and stopped; a play someone started is never touched", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  try {
    // Someone's own play: the runner waits for it, never stops it
    s.playing = true;
    const one = makeQueue(folder, port, { lingerSec: 60 });
    const j = one.queue.submit(me, job("behind a foreign play", folder));
    await wait(300);
    assert.equal(s.playing, true);
    assert.equal(one.queue.jobStatus(j.id).state, "pending");
    assert.equal(s.stops, 0);
    s.playing = false;
    await verdictOf(one.queue, j.id);
    one.queue.stop(); // the hub restarts with the queue's play still lingering
    assert.equal(s.playing, true);
    assert.ok(s.owner, "the play carries the queue's token");
    const two = makeQueue(folder, port, { lingerSec: 0.1 });
    assert.equal(two.queue.hasWork(), true, "a play to adopt");
    two.queue.kick();
    await two.queue.idle();
    assert.equal(s.stops, 1, "adopted and stopped after the linger");
    assert.equal(s.playing, false);
    two.queue.stop();
    // A play with another token (someone started it after the hub went down) is not adopted
    const three = makeQueue(folder, port, { lingerSec: 60 });
    await verdictOf(three.queue, three.queue.submit(me, job("again", folder)).id);
    three.queue.stop();
    s.owner = "someone-else";
    const four = makeQueue(folder, port, { lingerSec: 0.1 });
    four.queue.kick();
    await four.queue.idle();
    assert.equal(s.stops, 1, "never stopped");
    assert.equal(s.playing, true);
    four.queue.stop();
  } finally {
    removeDir(tmp);
  }
});

test("queue: a hold past the cap while a job waits is ended and the job runs", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { capMin: 0.02 }); // 1.2 s
  try {
    queue.lock.claim({ id: "hog", pid: process.pid }, "clicks");
    const j = queue.submit(me, job("waits for the hog", folder));
    const end = Date.now() + 5000;
    while (queue.jobStatus(j.id).state === "pending" && Date.now() < end) {
      queue.tick();
      await wait(50);
    }
    assert.equal((await verdictOf(queue, j.id)).pass, true);
    assert.equal(queue.lock.state.cap?.clientId, "hog");
    const historyDir = path.join(folder, ".quack", "queue", "1", "history");
    const history = fs.readFileSync(path.join(historyDir, fs.readdirSync(historyDir)[0]), "utf8");
    assert.match(history, /"kind":"grant".*"endedBy":"cap"/);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: history older than historyDays is pruned, 0 keeps it", () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  try {
    const dir = path.join(folder, ".quack", "queue", "1", "history");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2020-01-01.jsonl"), "{}\n");
    await makeQueue(folder, port, { historyDays: 0 }).queue.pruneAsync();
    assert.ok(fs.existsSync(path.join(dir, "2020-01-01.jsonl")));
    await makeQueue(folder, port, { historyDays: 30 }).queue.pruneAsync();
    assert.equal(fs.existsSync(path.join(dir, "2020-01-01.jsonl")), false);
  } finally {
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------------------
// Through the hub's API

async function freePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as import("node:net").AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function api(port: number, method: "GET" | "POST", pathname: string, body?: unknown): Promise<{ status: number; body: any }> {
  const http = await import("node:http");
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // A fresh connection each call: a kept-alive one dies with the hub a test restarts
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: pathname, agent: false, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "null") }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("hub API: capability, settings, the lock and its line, a job kept over a hub restart", { timeout: 60_000 }, async () => {
  const { QuackHub } = await import("../hub/hub.js");
  const { saveRegistry } = await import("../hub/registry.js");
  const { tmp, folder } = makeGame();
  const registryFile = path.join(tmp, "hub.json");
  saveRegistry(registryFile, { places: { "555": { folder, name: "Game" } } });
  const daemonCli = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "..", "cli.js");
  const settingsFile = path.join(tmp, "hub-queue.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ infraWaitSec: [30], infraTries: 3 }));
  const port = await freePort();
  const options = { port, registryFile, daemonCli, log: () => {}, queue: { timings: FAST, tickMs: 50, settingsFile } };
  let hub = new QuackHub(options);
  await hub.start();
  try {
    const state = (await api(port, "GET", "/api/state")).body;
    assert.deepEqual(state.capabilities, ["queue", "approvals", "publish", "analysis", "automation", "production-errors", "game-info", "linked-errors", "cloud-policy"]);

    assert.equal((await api(port, "POST", "/api/queue/settings", { settings: { capMin: -3 } })).status, 400);
    const set = await api(port, "POST", "/api/queue/settings", { settings: { capMin: 4 } });
    assert.equal(set.body.settings.capMin, 4);
    assert.equal((await api(port, "GET", "/api/queue/settings")).body.settings.capMin, 4);

    const a = { id: "sess-a", name: "A", pid: process.pid };
    const b = { id: "sess-b", name: "B", pid: process.pid };
    assert.equal((await api(port, "POST", "/api/queue/lock", { placeId: "555", op: "claim", client: a, tool: "solo_playtest" })).body.ok, true);
    const refused = (await api(port, "POST", "/api/queue/lock", { placeId: "555", op: "claim", client: b, tool: "solo_playtest" })).body;
    assert.equal(refused.ok, false);
    assert.equal(refused.holder.client.id, "sess-a");
    const joined = (await api(port, "POST", "/api/queue/lock", { placeId: "555", op: "join", client: b, waiter: { task: "click the shop", holdMin: 4, level: "update" } })).body;
    assert.equal(joined.position, 1);
    assert.equal((await api(port, "POST", "/api/queue/release-all", { client: { id: "sess-a" } })).body.released, 1);
    assert.equal((await api(port, "POST", "/api/queue/lock", { placeId: "555", op: "claim", client: b, tool: "wait" })).body.ok, true);
    const status = (await api(port, "GET", "/api/queue?placeId=555")).body;
    assert.equal(status.holder.client.id, "sess-b");
    assert.equal(status.holder.requestedMin, 4, "the hold it asked for, kept for the history");

    // A job: no daemon runs for the place, so it waits out an infra retry; then the hub restarts
    const submitted = await api(port, "POST", "/api/queue/submit", { placeId: "555", client: a, job: { root: folder, source: "--! name: survives\nreturn {}" } });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal((await api(port, "POST", "/api/queue/submit", { placeId: "555", client: a, job: { root: folder, files: ["../x.luau"], source: "return {}" } })).status, 400);
    const id = submitted.body.id;
    // sess-b holds Studio: the job waits for the lock
    await wait(200);
    assert.equal((await api(port, "GET", `/api/queue/job?placeId=555&id=${id}`)).body.state, "pending");
    await hub.stop({ handoff: true });

    hub = new QuackHub(options);
    await hub.start();
    const after = (await api(port, "GET", "/api/queue?placeId=555")).body;
    assert.equal(after.holder.client.id, "sess-b", "the lock survived the restart");
    assert.deepEqual(after.jobs.map((j: any) => j.name), ["survives"]);
    assert.equal((await api(port, "POST", "/api/queue/force-release", { placeId: "555" })).body.released, true);
    // Free now: the runner tries, finds no daemon, and keeps it for an infra retry
    const end = Date.now() + 5000;
    let job: any;
    do {
      await wait(50);
      job = (await api(port, "GET", "/api/queue?placeId=555")).body.jobs[0];
    } while (!job?.infra && Date.now() < end);
    assert.match(job.infra.last, /no daemon runs for this place/);
    // Unstick with no daemon: an answer the app shows, not an HTTP error
    const unstick = await api(port, "POST", "/api/queue/unstick", { placeId: "555" });
    assert.equal(unstick.status, 200, JSON.stringify(unstick.body));
    assert.deepEqual([unstick.body.ok, unstick.body.stopped], [false, false]);
    assert.match(unstick.body.message, /no daemon runs for this place/);
    const status2 = (await api(port, "GET", "/api/queue?placeId=555")).body;
    assert.equal(status2.stuck, null);
    assert.deepEqual(status2.recent, []);
    assert.equal(status2.today.notRun, 0);
  } finally {
    await hub.stop();
    removeDir(tmp);
  }
});

test("luaString: a text ending in ] (or ]=) still round-trips whole", async () => {
  const { luaString } = await import("../queue/prelude.js");
  const decode = (lua: string) => {
    const m = /^\[(=*)\[\n([\s\S]*)\]\1\]$/.exec(lua)!;
    // The first closing bracket of that level is where Luau ends the string
    const close = `]${m[1]}]`;
    return lua.slice(2 + m[1].length + 1, lua.indexOf(close, 2 + m[1].length));
  };
  for (const text of ['["a"]', "x]=", "a]]b", "]", "plain"]) assert.equal(decode(luaString(text)), text, text);
});

test("settings: a settings file holding null or a list is replaced on the next save", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-qs-"));
  try {
    const file = path.join(tmp, "hub-queue.json");
    for (const bad of ["null", "[1,2]", "7"]) {
      fs.writeFileSync(file, bad);
      assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);
      assert.equal(saveSettings(file, { capMin: 6 }).capMin, 6, bad);
    }
  } finally {
    removeDir(tmp);
  }
});

test("hub queues: a hold asked as an absurd number is kept in range, and the line stays in arrival order", async () => {
  const { HubQueues } = await import("../queue/hubQueues.js");
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const queues = new HubQueues({ registryFile: path.join(tmp, "hub.json"), places: () => ({ "9": { folder } }), port: () => port, log: () => {}, settingsFile: path.join(tmp, "s.json") });
  try {
    const join = (id: string, holdMin: unknown) => queues.handlePost("/api/queue/lock", { placeId: "9", op: "join", client: { id, pid: process.pid }, waiter: { holdMin, level: "normal" } }) as any;
    join("huge", "1e999");
    join("long", 5000);
    const last = join("small", 2);
    // Infinity is no number of minutes: the default; a finite one past 10 h is held at 600
    assert.deepEqual(last.queue.map((w: any) => [w.client.id, w.holdMin]), [["huge", 10], ["long", 600], ["small", 2]]);
    assert.equal(queues.summary()["9"].waiters, 3);
    assert.equal(queues.summary()["9"].jobs, 0);
  } finally {
    queues.stop();
    removeDir(tmp);
  }
});

test("queue: a play left up is still adopted when Studio answers only after a moment", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  try {
    const one = makeQueue(folder, port, { lingerSec: 60 });
    await verdictOf(one.queue, one.queue.submit(me, job("warm", folder)).id);
    one.queue.stop();
    assert.equal(s.playing, true);
    // The new hub starts while its Studio is still reconnecting
    s.connected = false;
    const two = new PlaceQueue({ placeId: "1", folder, port, settings: () => ({ ...FAST_SETTINGS, lingerSec: 0.1 }), timings: { ...FAST, adoptMs: 5000 } });
    two.kick();
    await wait(300);
    assert.equal(s.stops, 0);
    s.connected = true;
    await two.idle();
    assert.equal(s.stops, 1, "adopted once Studio answered, then stopped");
    two.stop();
  } finally {
    removeDir(tmp);
  }
});

test("hub queues: a job's name from its header is cut to 200 characters", async () => {
  const { HubQueues } = await import("../queue/hubQueues.js");
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const queues = new HubQueues({ registryFile: path.join(tmp, "hub.json"), places: () => ({ "9": { folder } }), port: () => port, log: () => {}, settingsFile: path.join(tmp, "s.json") });
  try {
    const { id } = await queues.handlePost("/api/queue/submit", { placeId: "9", client: { id: "c" }, job: { root: folder, source: `--! name: ${"x".repeat(10_000)}\nreturn {}` } }) as any;
    assert.equal((queues.queueOf("9").status().jobs.find((j: any) => j.id === id) as any).name.length, 200);
  } finally {
    queues.stop();
    removeDir(tmp);
  }
});

test("queue: a holder's Studio calls do not rewrite the state file each time; a new holder is written at once", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    queue.lock.claim({ id: "a", pid: process.pid }, "t");
    await wait(20);
    const after = queue.saves;
    assert.ok(after >= 1, "the grant is saved");
    for (let i = 0; i < 200; i++) {
      queue.lock.touch("a", "read");
      queue.lock.claim({ id: "a", pid: process.pid }, "call");
    }
    await wait(50);
    assert.equal(queue.saves, after, "200 refreshes wrote nothing yet");
    queue.lock.release("a");
    await wait(20);
    assert.equal(queue.saves, after + 1, "a release is written in the same tick, once");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("settings: a game's file is read again only when it changes", async () => {
  const { readGameConfig } = await import("../queue/settings.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-gc-"));
  try {
    fs.mkdirSync(path.join(tmp, ".claude"));
    const file = path.join(tmp, ".claude", "studio-test.json");
    fs.writeFileSync(file, JSON.stringify({ lingerSec: 5 }));
    const first = readGameConfig(tmp);
    assert.equal(first.overrides.lingerSec, 5);
    assert.equal(readGameConfig(tmp), first, "the same read while the file is untouched");
    fs.writeFileSync(file, JSON.stringify({ lingerSec: 9 }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(readGameConfig(tmp).overrides.lingerSec, 9);
    fs.rmSync(file);
    assert.deepEqual(readGameConfig(tmp).overrides, {});
  } finally {
    removeDir(tmp);
  }
});


test("lock: a second client capped does not free the first one before the batch", () => {
  const now = { t: 0 };
  const { lock, pending } = lockWith({ now, settings: { capMin: 1 } });
  pending.count = 1;
  pending.oldest = 0;
  lock.claim({ id: "a" }, "t");
  now.t = 61_000;
  lock.touch("a");
  assert.equal(lock.tick(), "cap");
  assert.equal(lock.claim({ id: "b" }, "t").ok, true);
  now.t = 122_000;
  lock.touch("b");
  assert.equal(lock.tick(), "cap");
  assert.ok(lock.claim({ id: "a" }, "t").ok === false, "a is still capped");
  assert.ok(lock.claim({ id: "b" }, "t").ok === false, "b too");
  now.t += 1000;
  lock.batchDone();
  assert.equal(lock.claim({ id: "a" }, "t").ok, true);
});

test("disk: an instance whose name holds a space is read whole in a traceback", async () => {
  const { foreignIn } = await import("../queue/disk.js");
  const sourcemap = {
    ok: true,
    byFile: new Map([["sync/ServerStorage/Inventory Config.luau", ["ServerStorage", "Inventory Config"]]]),
    byInstance: new Map([["ServerStorage.Inventory Config", "sync/ServerStorage/Inventory Config.luau"], ["ServerStorage.Inventory", "sync/ServerStorage/Inventory.luau"]]),
  };
  assert.equal(foreignIn("ServerStorage.Inventory Config:3: attempt to index nil", ["sync/ServerStorage/Inventory Config.luau"], sourcemap), null, "its own module");
  assert.deepEqual(foreignIn("ServerStorage.Inventory:9: boom", ["sync/ServerStorage/Inventory Config.luau"], sourcemap), { instance: "ServerStorage.Inventory", file: "sync/ServerStorage/Inventory.luau" });
});

test("queue: two places registered with one folder keep separate queues", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  try {
    const one = new PlaceQueue({ placeId: "1", folder, port, settings: () => FAST_SETTINGS, timings: FAST });
    const two = new PlaceQueue({ placeId: "2", folder, port, settings: () => FAST_SETTINGS, timings: FAST });
    one.lock.claim({ id: "a", pid: process.pid }, "t");
    two.lock.claim({ id: "b", pid: process.pid }, "t");
    one.save();
    two.save();
    one.stop();
    two.stop();
    const again = new PlaceQueue({ placeId: "1", folder, port, settings: () => FAST_SETTINGS, timings: FAST });
    assert.equal(again.lock.state.holder?.client.id, "a", "place 1 kept its own lock");
    again.stop();
  } finally {
    removeDir(tmp);
  }
});

test("queue: a verdict the disk refuses is still answered from memory", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    // .quack is a file: nothing the queue writes reaches the disk
    fs.writeFileSync(path.join(folder, ".quack"), "a file where the folder should be");
    const v = await verdictOf(queue, queue.submit(me, job("unsaved", folder)).id, 4000);
    assert.equal(v.pass, true);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a client that holds Studio after a restart owns the play left up: it is never stopped", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  try {
    const one = makeQueue(folder, port, { lingerSec: 60 });
    await verdictOf(one.queue, one.queue.submit(me, job("warm", folder)).id);
    one.queue.stop();
    const two = makeQueue(folder, port, { lingerSec: 0.05 });
    two.queue.lock.claim({ id: "someone", pid: process.pid }, "solo_playtest");
    two.queue.kick();
    await two.queue.idle();
    assert.equal(s.stops, 0);
    assert.equal(s.playing, true);
    two.queue.stop();
  } finally {
    removeDir(tmp);
  }
});

test("queue: the day's numbers are read again only when the history grew", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    await verdictOf(queue, queue.submit(me, job("one", folder)).id);
    const first = queue.stats();
    assert.equal(queue.stats(), first, "the same numbers while nothing was written");
    await verdictOf(queue, queue.submit(me, job("two", folder)).id);
    assert.equal(queue.stats().jobs, 2);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------------------
// Publishing through the queue (publish.ts): one publish answers every ticket it covers

const pub = (id: string, extra: { commit?: string; pid?: number; level?: Waiter["level"] } = {}) => ({
  client: { id, name: id.toUpperCase(), pid: extra.pid ?? process.pid },
  ...(extra.commit ? { commit: extra.commit } : {}),
  level: extra.level ?? ("blocking" as const),
  rush: false,
});

test("publish: one publish answers the tickets it covers; a commit not landed is refused; one already shipped is answered at once", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    const h1 = git(folder, "rev-parse", "HEAD").trim();
    queue.lock.claim({ id: "holder", pid: process.pid }, "solo_playtest");
    const a: any = await queue.publishes.join(pub("a"));
    const b: any = await queue.publishes.join(pub("b", { commit: h1.slice(0, 10) }));
    assert.equal(a.state, "waiting");
    // A commit that lives only in a worktree's branch: Studio holds the synced folder, never that
    git(wt.wtA, "commit", "-qam", "branch only");
    const onBranch = git(wt.wtA, "rev-parse", "HEAD").trim();
    await assert.rejects(queue.publishes.join(pub("c", { commit: onBranch })), /not in the synced checkout's HEAD/);
    await assert.rejects(queue.publishes.join(pub("c", { commit: "nope1234" })), /is not in the synced checkout/);
    await assert.rejects(queue.publishes.join(pub("c", { commit: "--all" })), /is not in the synced checkout/);
    assert.equal(((await queue.publishes.claim(a.ticket)) as any).state, "waiting", "held by someone else");

    queue.lock.release("holder");
    const mine: any = await queue.publishes.claim(a.ticket);
    assert.equal(mine.state, "yours");
    assert.equal(mine.head, h1);
    assert.deepEqual(mine.riders.map((r: any) => r.client.id), ["b"]);
    const riding: any = await queue.publishes.claim(b.ticket);
    assert.equal(riding.state, "waiting");
    assert.equal(riding.publishing.client.id, "a");
    assert.equal(riding.publishing.rides, true);
    // Asked after a took Studio, with no commit: what it wants may not be in this publish
    const late: any = await queue.publishes.join(pub("late", { level: "normal" }));
    assert.equal(queue.status().publish.current!.riders.length, 1);

    const done: any = await queue.publishes.done(a.ticket, { ok: true, version: 81 });
    assert.equal(done.state, "published");
    assert.deepEqual(done.publish.covered.map((c: any) => c.client.id), ["b"]);
    const answered: any = await queue.publishes.claim(b.ticket);
    assert.equal(answered.state, "covered");
    assert.equal(answered.publish.version, 81);
    assert.equal(answered.publish.client.id, "a");
    assert.equal(queue.lock.state.waiters.some((w) => w.client.id === "b"), false, "b left the line without taking Studio");
    assert.equal(queue.lock.state.holder, null, "a's publish gave Studio back");

    assert.equal(((await queue.publishes.claim(late.ticket)) as any).state, "yours", "the late one publishes on its own");
    await queue.publishes.done(late.ticket, { ok: true, version: 82 });
    const again: any = await queue.publishes.join(pub("d", { commit: h1 }));
    assert.equal(again.state, "published");
    assert.equal(again.publish.version, 82);
    assert.equal(queue.lock.state.waiters.length, 0, "an answered join never enters the line");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish: a failed publish covers nobody, and a publisher whose process ends loses Studio: the next ticket publishes", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame(true);
  const { port } = fakeStudio(folder);
  const alive = new Set([1, 2, 3]);
  const { queue } = makeQueue(folder, port, {}, { alive: (pid) => alive.has(pid) });
  try {
    const a: any = await queue.publishes.join(pub("a", { pid: 1 }));
    const b: any = await queue.publishes.join(pub("b", { pid: 2 }));
    const c: any = await queue.publishes.join(pub("c", { pid: 3 }));
    assert.equal(((await queue.publishes.claim(a.ticket)) as any).state, "yours");
    const failed: any = await queue.publishes.done(a.ticket, { ok: false, reason: "Studio did not come to the front" });
    assert.equal(failed.state, "failed");
    assert.equal(((await queue.publishes.claim(b.ticket)) as any).state, "yours", "b was not covered by a failure");
    alive.delete(2);
    queue.tick();
    const lost: any = await queue.publishes.claim(b.ticket);
    assert.equal(lost.state, "failed");
    assert.match(lost.reason, /hold ended before it said it published/);
    assert.equal(((await queue.publishes.claim(c.ticket)) as any).state, "yours");
    alive.delete(3);
    queue.tick();
    assert.equal(queue.status().publish.current, null);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish: the runner stops its lingering play and hands Studio to a ticket", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { lingerSec: 30 });
  try {
    await verdictOf(queue, queue.submit(me, job("warm", folder)).id);
    assert.equal(s.playing, true, "the play lingers");
    const t: any = await queue.publishes.join(pub("publisher"));
    const end = Date.now() + 5000;
    let answer: any;
    do {
      await wait(10);
      answer = await queue.publishes.claim(t.ticket);
    } while (answer.state !== "yours" && Date.now() < end);
    assert.equal(answer.state, "yours");
    assert.equal(s.playing, false, "Studio publishes nothing during a play: it was stopped first");
    await queue.publishes.done(t.ticket, { ok: true });
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish: the tickets and the publish running survive a hub restart", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame(true);
  const { port } = fakeStudio(folder);
  const first = makeQueue(folder, port);
  const later: ReturnType<typeof makeQueue>[] = [];
  try {
    const h1 = git(folder, "rev-parse", "HEAD").trim();
    const a: any = await first.queue.publishes.join(pub("a"));
    const b: any = await first.queue.publishes.join(pub("b", { commit: h1 }));
    assert.equal(((await first.queue.publishes.claim(a.ticket)) as any).state, "yours");
    first.queue.stop();
    const second = makeQueue(folder, port);
    later.push(second);
    const resumed: any = await second.queue.publishes.claim(a.ticket);
    assert.equal(resumed.state, "yours", "still a's turn");
    assert.equal(resumed.head, h1);
    const done: any = await second.queue.publishes.done(a.ticket, { ok: true, version: 7 });
    assert.deepEqual(done.publish.covered.map((c: any) => c.ticket), [b.ticket]);
    second.queue.stop();
    const third = makeQueue(folder, port);
    later.push(third);
    assert.equal(((await third.queue.publishes.claim(b.ticket)) as any).state, "covered", "the answer is kept too");
  } finally {
    first.queue.stop();
    for (const q of later) q.queue.stop();
    removeDir(tmp);
  }
});

test("publish: a publish that went out after its hold was freed by hand still counts and answers its riders", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame(true);
  const { port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port);
  try {
    const h1 = git(folder, "rev-parse", "HEAD").trim();
    const a: any = await queue.publishes.join(pub("a"));
    const b: any = await queue.publishes.join(pub("b", { commit: h1 }));
    assert.equal(((await queue.publishes.claim(a.ticket)) as any).state, "yours");
    // The app's one button while a's command still runs
    queue.lock.release(null, true);
    queue.tick();
    assert.equal(((await queue.publishes.claim(a.ticket)) as any).state, "failed");
    const done: any = await queue.publishes.done(a.ticket, { ok: true, version: 90 });
    assert.equal(done.state, "published", "the command published: that is the truth, not the lock");
    assert.equal(done.reason, undefined);
    assert.deepEqual(done.publish.covered.map((c: any) => c.client.id), ["b"]);
    assert.equal(((await queue.publishes.claim(b.ticket)) as any).state, "covered");
    // A failure after a lost hold stays a failure
    const c: any = await queue.publishes.join(pub("c"));
    assert.equal(((await queue.publishes.claim(c.ticket)) as any).state, "yours");
    queue.lock.release(null, true);
    queue.tick();
    assert.equal(((await queue.publishes.done(c.ticket, { ok: false })) as any).state, "failed");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

/** A git whose answers wait on a gate the test opens: the races between a publish and git */
function gatedGit() {
  const g = {
    headSha: "h1" as string | null,
    /** "a>b": a is an ancestor of b */
    ancestors: new Set<string>(["c1>h1", "c1>h2", "h1>h2"]),
    gate: null as Promise<void> | null,
    open: () => {},
    hold() {
      g.gate = new Promise<void>((r) => (g.open = () => {
        g.gate = null;
        r();
      }));
    },
    async head() {
      return g.headSha;
    },
    async resolve(_folder: string, ref: string) {
      return /^[ch]\d$/.test(ref) ? ref : null;
    },
    async isAncestor(_folder: string, a: string, b: string) {
      if (g.gate) await g.gate;
      return a === b || g.ancestors.has(`${a}>${b}`);
    },
  };
  return g;
}

function gatedQueue(folder: string, port: StudioPort, git: ReturnType<typeof gatedGit>) {
  return new PlaceQueue({ placeId: "1", folder, port, settings: () => FAST_SETTINGS, timings: FAST, git });
}

test("publish review: an answer keeps its own publish after a newer one; a ticket covered while join asked git is answered", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const g = gatedGit();
  const queue = gatedQueue(folder, port, g);
  try {
    const a: any = await queue.publishes.join(pub("a"));
    const b: any = await queue.publishes.join(pub("b"));
    await queue.publishes.claim(a.ticket);
    await queue.publishes.done(a.ticket, { ok: true, version: 1 });
    const c: any = await queue.publishes.join(pub("c"));
    await queue.publishes.claim(c.ticket);
    await queue.publishes.done(c.ticket, { ok: true, version: 2 });
    const old: any = await queue.publishes.claim(b.ticket);
    assert.equal(old.state, "covered");
    assert.equal(old.publish.version, 1, "b's answer is the publish that covered it, not the newest");

    // d asks with c1 while e's publish of h1 is answered: d must not wait for a publish of its own
    const e: any = await queue.publishes.join(pub("e"));
    await queue.publishes.claim(e.ticket);
    g.hold();
    const joining = queue.publishes.join(pub("d", { commit: "c1" }));
    await wait(20);
    g.open();
    // e's done runs while d's join waited on git
    g.hold();
    const finishing = queue.publishes.done(e.ticket, { ok: true, version: 3 });
    await wait(20);
    g.open();
    await finishing;
    const d: any = await joining;
    assert.equal(d.state, "published");
    assert.equal(queue.lock.state.waiters.length, 0, "d left no place in line");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish review: a hold lost while claim asked git is never 'yours'; a rider that left and came back keeps its new place", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const g = gatedGit();
  const queue = gatedQueue(folder, port, g);
  try {
    const a: any = await queue.publishes.join(pub("a"));
    await queue.publishes.join(pub("rider", { commit: "c1" }));
    g.hold();
    const claiming = queue.publishes.claim(a.ticket);
    await wait(20);
    queue.lock.release(null, true);
    queue.tick();
    g.open();
    const answer: any = await claiming;
    assert.notEqual(answer.state, "yours");
    assert.equal(answer.state, "failed");

    const p: any = await queue.publishes.join(pub("p"));
    const r1: any = await queue.publishes.join(pub("r", { commit: "c1" }));
    const ranked = () => queue.lock.ranked().map((w) => w.publish?.ticket);
    // The rider stays: p claims only after r1 is not ahead of it
    for (const w of queue.lock.state.waiters) if (w.publish?.ticket === p.ticket) w.rush = true;
    assert.equal(((await queue.publishes.claim(p.ticket)) as any).state, "yours");
    g.hold();
    const finishing = queue.publishes.done(p.ticket, { ok: true, version: 5 });
    await wait(20);
    await queue.publishes.leave(r1.ticket);
    const r2: any = await queue.publishes.join(pub("r"));
    g.open();
    await finishing;
    assert.equal(((await queue.publishes.claim(r1.ticket)) as any).state, "left", "the ticket that left is not answered");
    assert.ok(ranked().includes(r2.ticket), "the rider's new place in line stays");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish review: a ticket whose commit left the synced checkout publishes nothing", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const g = gatedGit();
  const queue = gatedQueue(folder, port, g);
  try {
    const a: any = await queue.publishes.join(pub("a", { commit: "c1" }));
    // A reset in the synced checkout: HEAD no longer holds c1
    g.headSha = "h9";
    const answer: any = await queue.publishes.claim(a.ticket);
    assert.equal(answer.state, "failed");
    assert.match(answer.reason, /no longer in the synced checkout's HEAD/);
    assert.equal(queue.lock.state.holder, null, "Studio went back");
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

test("publish review 2: a request answered at once replaces the client's older one; 'yours' only while Studio is held; no riders for a lost publish", { timeout: 20_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { port } = fakeStudio(folder);
  const g = gatedGit();
  const queue = gatedQueue(folder, port, g);
  try {
    const a: any = await queue.publishes.join(pub("a"));
    await queue.publishes.claim(a.ticket);
    await queue.publishes.done(a.ticket, { ok: true, version: 1 });
    queue.lock.claim({ id: "holder", pid: process.pid }, "solo_playtest");
    const older: any = await queue.publishes.join(pub("s"));
    assert.equal(older.position, 1);
    const again: any = await queue.publishes.join(pub("s", { commit: "h1" }));
    assert.equal(again.state, "published");
    assert.equal(((await queue.publishes.claim(older.ticket)) as any).state, "left", "the older request of s left the line");
    assert.equal(queue.lock.state.waiters.length, 0);
    queue.lock.release("holder");

    // Studio freed by hand right after "yours", before the second's tick: asking again is not "yours"
    const b: any = await queue.publishes.join(pub("b"));
    assert.equal(((await queue.publishes.claim(b.ticket)) as any).state, "yours");
    queue.lock.release(null, true);
    assert.equal(((await queue.publishes.claim(b.ticket)) as any).state, "failed");
    assert.equal(queue.status().publish.current, null);

    // The hold ends while claim computes the riders: no ticket shows as riding a publish that is gone
    // A new commit landed after the last publish: the rider waits for the next one
    g.headSha = "h2";
    g.ancestors.add("c3>h2");
    const c: any = await queue.publishes.join(pub("c"));
    const rider: any = await queue.publishes.join(pub("r", { commit: "c3" }));
    assert.equal(rider.state, "waiting");
    g.hold();
    const claiming = queue.publishes.claim(c.ticket);
    await wait(20);
    queue.lock.release(null, true);
    g.open();
    assert.equal(((await claiming) as any).state, "failed");
    assert.equal(queue.status().publish.waiting.find((w: any) => w.ticket === rider.ticket)!.rides, false);
  } finally {
    queue.stop();
    removeDir(tmp);
  }
});

// ---------------------------------------------------------------------------------------
// Studio refusing to start a play (incident of 14/11/26, decisions 23-25): every start failed
// with "a previous one is still in progress" while edit mode said no play, each job spent its 3
// infra tries in ~50 s and left the queue as a test that never ran.

async function until(what: () => boolean, ms: number, why: () => string): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out: ${why()}`);
    await wait(10);
  }
}

test("queue: Studio refusing the play start spends no try: the jobs wait with `stuck`, one start per retry for the whole queue, then run", { timeout: 60_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.25, stuckGiveUpMin: 5 });
  try {
    s.phantom = true;
    // The synced folder, two worktrees that share a play (A and B) and one that plays alone (C changes A too)
    const jobs = [queue.submit(me, job("synced", folder)), queue.submit(me, job("on A", wt.wtA)), queue.submit(other, job("on B", wt.wtB)), queue.submit(other, job("on C", wt.wtC))];
    await until(() => queue.status().stuck !== null, 5000, () => queue.status().phase);
    const firstAt = s.attempts[0];
    await wait(1300);
    const st = queue.status();
    for (const j of jobs) assert.equal(queue.jobStatus(j.id).state, "pending", `${j.name} was answered while Studio refused plays: ${JSON.stringify(queue.jobStatus(j.id).verdict?.reason)}`);
    assert.equal(st.jobs.length, 4);
    for (const j of st.jobs) {
      assert.ok(j.stuck, `${j.name} carries stuck: ${JSON.stringify(j)}`);
      assert.equal((j as any).infra, undefined, `${j.name} shows no infra try`);
      assert.match(j.stuck!.last, /previous one is still in progress/);
      assert.equal(typeof j.stuck!.since, "number");
    }
    assert.ok(st.stuck!.tries >= 3, `tried again every 0.25 s: ${st.stuck!.tries} tries`);
    assert.match(st.stuck!.error, /previous one is still in progress/);
    assert.match(st.phase, /^Studio refuses to start a play: a previous test is still in progress \(for \d+ s; \d+ tries, the next in \d+ s\)$/);
    // One start per retry interval for the whole queue: never one per job, folder or play group
    const gaps = s.attempts.slice(1).map((t, i) => t - s.attempts[i]);
    assert.ok(gaps.every((g) => g >= 200), `starts asked closer than the retry interval: gaps ${gaps.join(", ")} ms`);
    assert.ok(s.attempts.length <= Math.ceil((Date.now() - firstAt) / 250) + 1, `${s.attempts.length} starts in ${Date.now() - firstAt} ms`);
    // Studio takes plays again: every job runs, and none spent a try
    s.phantom = false;
    for (const j of jobs) {
      const v = await verdictOf(queue, j.id);
      assert.equal(v.pass, true, `${j.name}: ${JSON.stringify(v.reason)}`);
      assert.equal(v.infraRetried, undefined, `${j.name} spent no infra try`);
    }
    assert.equal(queue.status().stuck, null);
    assert.equal(queue.stats().notRun, 0);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: three refusals with infraTries 3 still run the job, with no try spent", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 5, infraTries: 3 });
  try {
    s.refuseLeft = 3;
    const v = await verdictOf(queue, queue.submit(me, job("after three refusals", wt.wtA)).id);
    assert.equal(v.pass, true, JSON.stringify(v.reason));
    assert.equal(v.infra, undefined);
    assert.equal(v.infraRetried, undefined);
    assert.equal(s.attempts.length, 4);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: refused past stuckGiveUpMin, the jobs that waited are answered as infra once, as not run today", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  // 10 min shrunk to 0.6 s
  const { queue, lines } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.01 });
  try {
    s.phantom = true;
    const a = queue.submit(me, job("A waits", wt.wtA));
    const c = queue.submit(other, job("C waits", wt.wtC));
    const [va, vc] = await Promise.all([verdictOf(queue, a.id), verdictOf(queue, c.id)]);
    for (const v of [va, vc]) {
      assert.equal(v.infra, true);
      assert.match(v.reason!, /^infra: Studio refused to start a play for \d+ s \(\d+ tries/);
      assert.match(v.reason!, /previous one is still in progress/);
    }
    const tries = s.attempts.length;
    assert.ok(tries >= 2 && tries <= 10, `one start per 0.1 s over 0.6 s: ${tries}`);
    // The give-up answered every job: no cycle asks Studio again for C, and no stuck is left for a later job
    await queue.idle();
    assert.equal(s.attempts.length, tries, "a start was asked after every job was answered");
    assert.equal(queue.status().stuck, null);
    const today = queue.stats();
    assert.equal(today.notRun, 2);
    assert.equal(today.jobs, 0, "a job that did not run is no test");
    assert.equal(today.passed, 0);
    assert.equal(today.failures.infra, undefined);
    assert.equal(lines.filter((l) => / INFRA/.test(l)).length, 2, "each answered once");
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: unstick ends the test Studio thinks is running through its play server, and the queue tries at once; with no server it says so", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  // A retry 30 s away: a verdict within seconds proves unstick tried at once
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 30, stuckGiveUpMin: 10 });
  try {
    s.phantom = true;
    const j = queue.submit(me, job("stuck job", wt.wtA));
    await until(() => queue.status().stuck !== null, 5000, () => queue.status().phase);
    // Studio's test has no play peer Quack reaches
    const none = await queue.unstick();
    assert.deepEqual([none.ok, none.stopped], [false, false]);
    assert.match(none.message, /no play peer Quack can stop .*press Stop in Studio, or close and reopen the place/);
    assert.equal(s.stops, 0);
    assert.equal(queue.jobStatus(j.id).state, "pending");
    // It has one: EndTest, then a play at once
    s.phantomPeer = true;
    const done = await queue.unstick();
    assert.deepEqual([done.ok, done.stopped], [true, true], done.message);
    assert.equal(s.stops, 1);
    const v = await verdictOf(queue, j.id, 5000);
    assert.equal(v.pass, true, JSON.stringify(v.reason));
    assert.equal(queue.status().stuck, null);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: today leaves infra out of jobs and passed; recent lists the day's answers newest first", { timeout: 30_000 }, async () => {
  const { tmp, folder } = makeGame();
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { holdSec: 0 });
  try {
    const pass = await verdictOf(queue, queue.submit(me, job("passes", folder)).id);
    const fail = await verdictOf(queue, queue.submit(other, job("fails", folder, "-- FAILCHECK")).id);
    s.unsynced.add("sync/ServerStorage/A.luau");
    const infra = await verdictOf(queue, queue.submit(me, job("never ran", folder, "", { fresh: true })).id);
    s.unsynced.clear();
    assert.deepEqual([pass.pass, fail.pass, infra.infra], [true, false, true]);
    const st = queue.status();
    assert.equal(st.today.jobs, 2);
    assert.equal(st.today.passed, 1);
    assert.equal(st.today.notRun, 1);
    assert.deepEqual(st.today.failures, { check: 1 });
    assert.equal((st.today as any).recent, undefined, "recent is the status's, not inside today");
    assert.deepEqual(
      st.recent.map((r) => [r.name, r.verdict]),
      [
        ["never ran", "infra"],
        ["fails", "fail"],
        ["passes", "pass"],
      ],
    );
    const [last] = st.recent;
    assert.deepEqual(Object.keys(last).sort(), ["at", "client", "id", "ms", "name", "reason", "verdict"]);
    assert.equal(last.id, infra.id);
    assert.deepEqual(last.client, me);
    assert.match(last.reason!, /Studio does not have the disk's version/);
    assert.equal(typeof last.at, "number");
    assert.equal(st.recent[2].reason, undefined, "a pass has no reason");
    // At most 15, the newest kept
    for (let i = 0; i < 15; i++) await verdictOf(queue, queue.submit(me, job(`more ${i}`, folder)).id);
    const recent = queue.status().recent;
    assert.equal(recent.length, 15);
    assert.equal(recent[0].name, "more 14");
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: while stuck, another failure (Studio gone) still spends the infra tries and answers", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 5 });
  try {
    s.phantom = true;
    const j = queue.submit(me, job("Studio closes", wt.wtA));
    await until(() => queue.status().stuck !== null, 5000, () => queue.status().phase);
    // The user closes the place to reopen it: the next try finds no Studio at all
    s.connected = false;
    const v = await verdictOf(queue, j.id, 8000);
    assert.equal(v.infra, true);
    assert.match(v.reason!, /^infra \(after 3 tries\): the queue failed: Studio is not connected/);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

// Review of the stuck queue (14/11/26): the give-up clock measures refusals in a row, per job; a
// play Quack did not start shows the same banner; a dropped job gets one verdict.

test("queue stuck: a foreign play between refusals starts the refusal clock over, so the next refusal answers nothing", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  // 1.8 s of refusals in a row give up; the retry 0.1 s
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.03 });
  try {
    s.phantom = true;
    const j = queue.submit(me, job("waits", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    await wait(300);
    // A Local Server test comes up (its server peer: status says a play runs) and stays 1.7 s
    s.phantomPeer = true;
    await until(() => queue.status().stuck?.kind === "foreign-play", 5000, () => JSON.stringify(queue.status().stuck));
    await wait(1700);
    const before = s.attempts.length;
    s.phantomPeer = false;
    await until(() => s.attempts.length > before, 5000, () => queue.status().phase);
    await wait(300);
    assert.equal(queue.jobStatus(j.id).state, "pending", `answered on the first refusal after the foreign play: ${queue.jobStatus(j.id).verdict?.reason}`);
    const st = queue.status();
    assert.equal(st.stuck?.kind, "refused");
    assert.ok(Date.now() - st.stuck!.since < 1000, `a new streak: since ${Date.now() - st.stuck!.since} ms ago`);
    s.phantom = false;
    assert.equal((await verdictOf(queue, j.id)).pass, true);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue stuck: a session holding Studio longer than two retries starts the refusal clock over", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.03 });
  try {
    s.phantom = true;
    const j = queue.submit(me, job("waits", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    await wait(300);
    // A session takes Studio between two tries, for longer than the gap (2 x 0.1 s + slack)
    await until(() => queue.lock.state.holder === null, 5000, () => "the runner keeps the lock");
    assert.equal(queue.lock.claim({ id: "session", pid: process.pid }, "solo_playtest").ok, true);
    await wait(1700);
    assert.equal(queue.status().stuck, null, "no banner while the session holds Studio and nothing was refused for a while");
    const before = s.attempts.length;
    queue.lock.release("session");
    await until(() => s.attempts.length > before, 5000, () => queue.status().phase);
    await wait(300);
    assert.equal(queue.jobStatus(j.id).state, "pending", `answered on the first refusal after the hold: ${queue.jobStatus(j.id).verdict?.reason}`);
    s.phantom = false;
    assert.equal((await verdictOf(queue, j.id)).pass, true);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue stuck: a hub down longer than two retries starts the clock over; a stuck kept with no job shows no banner", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const first = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.03 });
  let second: ReturnType<typeof makeQueue> | null = null;
  let third: ReturnType<typeof makeQueue> | null = null;
  try {
    s.phantom = true;
    const j = first.queue.submit(me, job("waits", wt.wtA));
    await until(() => first.queue.status().stuck?.kind === "refused", 5000, () => first.queue.status().phase);
    first.queue.stop();
    await first.queue.idle();
    // The hub was down 20 minutes: the state file's refusals and the job's wait are that old
    const file = path.join(queueDir(folder, "1"), "state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const old = Date.now() - 20 * 60_000;
    state.stuck.since = old;
    state.stuck.last = old;
    for (const saved of state.jobs) saved.stuck = { since: old, last: "refused" };
    fs.writeFileSync(file, JSON.stringify(state));
    const attempts = s.attempts.length;
    second = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.03 });
    assert.equal(second.queue.status().stuck, null, "no banner for refusals 20 minutes old");
    second.queue.kick();
    await until(() => s.attempts.length > attempts, 5000, () => second!.queue.status().phase);
    await wait(300);
    assert.equal(second.queue.jobStatus(j.id).state, "pending", `answered at once after the restart: ${second.queue.jobStatus(j.id).verdict?.reason}`);
    second.queue.stop();
    await second.queue.idle();
    // A state file with a stuck and no job left
    const empty = JSON.parse(fs.readFileSync(file, "utf8"));
    empty.jobs = [];
    empty.stuck = { kind: "refused", since: Date.now(), error: "x", tries: 3, last: Date.now() };
    fs.writeFileSync(file, JSON.stringify(empty));
    third = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.03 });
    assert.equal(third.queue.status().stuck, null, "the banner over an empty queue");
  } finally {
    for (const q of [first.queue, second?.queue, third?.queue]) {
      if (!q) continue;
      q.stop();
      await q.idle();
      q.stop();
    }
    removeDir(tmp);
  }
});

test("queue stuck: the last job dropped ends the stuck state, with its one verdict (dropped)", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const alive = new Set([process.pid, 4242]);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 5 }, { alive: (pid) => alive.has(pid) });
  try {
    s.phantom = true;
    const j = queue.submit({ id: "gone", pid: 4242 }, job("its client dies", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    alive.delete(4242);
    queue.tick();
    assert.equal(queue.status().stuck, null, "the banner over an empty queue");
    await queue.idle();
    assert.equal(queue.status().stuck, null);
    assert.ok(queue.jobStatus(j.id).verdict?.dropped);
    assert.equal(queue.status().today.notRun, 0);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue stuck: each job is answered only after it waited stuckGiveUpMin itself", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  // 1.2 s of refusals give up
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.02 });
  try {
    s.phantom = true;
    const a = queue.submit(me, job("A from the start", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    await wait(800);
    const b = queue.submit(other, job("B late", wt.wtA));
    const va = await verdictOf(queue, a.id);
    assert.equal(va.infra, true, JSON.stringify(va));
    assert.equal(queue.jobStatus(b.id).state, "pending", `B waited ${Date.now() - b.submittedAt} ms and was answered with A: ${queue.jobStatus(b.id).verdict?.reason}`);
    assert.equal(queue.status().stuck?.kind, "refused", "B still waits on the refusals");
    assert.ok(queue.status().jobs[0].stuck, "B still shows it waits on Studio");
    const vb = await verdictOf(queue, b.id);
    assert.equal(vb.infra, true);
    assert.ok(vb.queuedMs >= 1100, `B answered after ${vb.queuedMs} ms`);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue stuck: a play Quack did not start (Local Server test) shows as stuck foreign-play, never answers jobs, and unstick ends it", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.01 });
  try {
    // The real 14/11 shape: Studio refuses every play, and the test it runs has a server peer
    s.phantom = true;
    s.phantomPeer = true;
    const j = queue.submit(me, job("waits on the test", wt.wtA));
    await until(() => queue.status().stuck != null, 5000, () => queue.status().phase);
    let st = queue.status();
    assert.equal(st.stuck!.kind, "foreign-play");
    assert.match(st.stuck!.error, /a play Quack did not start is up/);
    assert.equal(typeof st.stuck!.since, "number");
    // Far past stuckGiveUpMin (0.6 s): a foreign play never answers a job
    await wait(1500);
    assert.equal(queue.jobStatus(j.id).state, "pending", `answered: ${queue.jobStatus(j.id).verdict?.reason}`);
    assert.equal(s.attempts.length, 0, "Studio was never asked for a play over a running one");
    st = queue.status();
    assert.equal(st.stuck?.kind, "foreign-play");
    assert.equal((st.jobs[0] as any).infra, undefined);
    const done = await queue.unstick();
    assert.deepEqual([done.ok, done.stopped], [true, true], done.message);
    const v = await verdictOf(queue, j.id, 5000);
    assert.equal(v.pass, true, JSON.stringify(v.reason));
    assert.equal(queue.status().stuck, null);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

// Dev end-to-end test of 14/11/26: a 10-minute Local Server test left ~130 runner grant rows (one
// claim, look and release every 4.5 s), and a job that came mid-streak was answered with the
// streak's refusal count.

function historyRows(folder: string): Record<string, any>[] {
  const dir = path.join(queueDir(folder, "1"), "history");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("queue stuck: a foreign play is watched without the lock: no grant row per look, a session gets Studio, its end is seen at once", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 5 });
  try {
    s.phantom = true;
    s.phantomPeer = true;
    const j = queue.submit(me, job("waits on a Local Server test", wt.wtA));
    await until(() => queue.status().stuck?.kind === "foreign-play", 5000, () => queue.status().phase);
    const looks = queue.status().stuck!.tries;
    // 1.5 s at lockRetryMs 20 ms: dozens of looks
    await wait(1500);
    const st = queue.status();
    assert.equal(st.stuck?.kind, "foreign-play");
    assert.ok(st.stuck!.tries >= looks + 10, `the runner kept looking: ${looks} then ${st.stuck!.tries} looks`);
    const runnerGrants = historyRows(folder).filter((r) => r.kind === "grant" && r.runner);
    assert.ok(runnerGrants.length <= 1, `${runnerGrants.length} runner grant rows over ${st.stuck!.tries} looks at the foreign play`);
    assert.equal(historyRows(folder).filter((r) => r.kind === "stuck" && r.as === "foreign-play" && !r.ended).length, 1, "the foreign play is recorded once");
    // A session asking for Studio meanwhile gets it, whenever it asks
    for (let i = 0; i < 10; i++) {
      assert.equal(queue.lock.claim({ id: "session", pid: process.pid }, "solo_playtest").ok, true, `refused on ask ${i}: held by ${queue.lock.state.holder?.client.id}`);
      queue.lock.release("session");
      await wait(17);
    }
    // The test ends: the queue sees it within a few looks and runs the job
    s.phantom = false;
    s.phantomPeer = false;
    const v = await verdictOf(queue, j.id, 3000);
    assert.equal(v.pass, true, JSON.stringify(v.reason));
    assert.equal(queue.status().stuck, null);
    assert.equal(queue.stats().grants, 10, "the session's holds, no more");
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue stuck: a job given up says the refusals it waited through, not the whole streak's", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  // 1.2 s of refusals give up; one start every 0.1 s
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.1, stuckGiveUpMin: 0.02 });
  try {
    s.phantom = true;
    const a = queue.submit(me, job("A from the start", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    await wait(800);
    const b = queue.submit(other, job("B late", wt.wtA));
    const atB = s.attempts.length;
    const va = await verdictOf(queue, a.id);
    const vb = await verdictOf(queue, b.id);
    const after = s.attempts.length - atB;
    assert.ok(atB >= 4, `refusals before B came: ${atB}`);
    const triesOf = (v: Verdict) => Number(/ \((\d+) tr(?:y|ies)\): /.exec(v.reason ?? "")?.[1]);
    const ta = triesOf(va);
    const tb = triesOf(vb);
    // A waited from the first refusal: its count is the streak's when it was answered
    assert.ok(ta >= atB, `A waited through ${atB}+ refusals and says ${ta}: ${va.reason}`);
    // B counts only the refusals since it came (one start may have been on its way when it did)
    assert.ok(tb >= 1 && tb <= after + 1, `B says ${tb} tries, ${after} starts were refused after it came (streak: ${s.attempts.length}): ${vb.reason}`);
    // The queue's own count stays the streak's, for the banner and the history
    const gaveUp = historyRows(folder).filter((r) => r.kind === "stuck" && r.gaveUp);
    assert.ok(gaveUp.at(-1)!.tries > tb + 2, `the streak's count ${gaveUp.at(-1)!.tries} against B's ${tb}`);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue: a job dropped while its play starts gets no second verdict, and is not counted as not run", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const alive = new Set([process.pid, 4242, 4343]);
  const { queue } = makeQueue(folder, port, { infraTries: 1 }, { alive: (pid) => alive.has(pid) });
  try {
    // The start fails (infra at once with one try) after the job was dropped
    let open!: () => void;
    s.gate = new Promise<void>((r) => (open = r));
    s.playRefuse = "the daemon is gone";
    const a = queue.submit({ id: "a", pid: 4242 }, job("dropped, start fails", wt.wtA));
    await until(() => /play of/.test(queue.status().phase), 5000, () => queue.status().phase);
    alive.delete(4242);
    queue.tick();
    open();
    await queue.idle();
    assert.ok(queue.jobStatus(a.id).verdict?.dropped, `the verdict: ${JSON.stringify(queue.jobStatus(a.id).verdict)}`);
    // The start works: the dropped job does not run
    s.playRefuse = null;
    s.gate = new Promise<void>((r) => (open = r));
    const b = queue.submit({ id: "b", pid: 4343 }, job("dropped, start works", wt.wtB, "", { files: ["sync/ServerStorage/B.luau"] }));
    await until(() => /play of/.test(queue.status().phase), 5000, () => queue.status().phase);
    alive.delete(4343);
    queue.tick();
    open();
    await queue.idle();
    assert.ok(queue.jobStatus(b.id).verdict?.dropped, `the verdict: ${JSON.stringify(queue.jobStatus(b.id).verdict)}`);
    assert.equal(s.evals.length, 0, "a dropped job ran");
    const st = queue.status();
    assert.equal(st.today.notRun, 0);
    assert.deepEqual(st.recent, []);
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("queue lock: re-claiming as the current holder clears its stale waiter entry", () => {
  const lock = new StudioLock({
    now: () => 1000,
    alive: () => true,
    settings: () => DEFAULT_SETTINGS,
    pending: () => ({ count: 0, oldest: null }),
  });
  const c = { id: "c1", pid: 100 };
  assert.equal(lock.claim(c, "solo_playtest").ok, true);
  lock.join({ client: c, task: "exclusive", holdMin: 5, level: "normal", rush: false, exclusive: true });
  assert.equal(lock.exclusiveWaiters().length, 1);
  assert.equal(lock.claim(c, "solo_playtest", true).ok, true);
  assert.equal(lock.exclusiveWaiters().length, 0, "re-claiming must drop holder's stale waiter entry");
  lock.release(c.id);
  assert.equal(lock.exclusiveWaiters().length, 0, "after release, no phantom exclusive waiter blocks the runner");
});

test("queue: failed 0-job batch does not lift active cap, and second fresh job does not reuse a held play", { timeout: 30_000 }, async () => {
  const { tmp, folder, wt } = makeGame(true);
  const { s, port } = fakeStudio(folder);
  const { queue } = makeQueue(folder, port, { stuckRetrySec: 0.2, stuckGiveUpMin: 5, holdSec: 30 });
  try {
    // 1. Active cap must NOT be lifted when batch fails without running any job (STUDIO_REFUSES)
    queue.lock.state.cap = { clientId: "capped-client", at: Date.now() - 10, waitedMs: 60_000, capMs: 60_000 };
    queue.lock.state.capped = [queue.lock.state.cap];
    s.phantom = true;
    const stuckJob = queue.submit(me, job("refused", wt.wtA));
    await until(() => queue.status().stuck?.kind === "refused", 5000, () => queue.status().phase);
    assert.ok(queue.lock.activeCap("capped-client"), "cap must stay active when 0 jobs ran");
    s.phantom = false;
    assert.equal((await verdictOf(queue, stuckJob.id)).pass, true);
    await queue.idle();

    // 2. Two fresh jobs from the held client: only the first reuses the held play
    let failFirst = true;
    const origEval = port.studio;
    port.studio = async (tool, body) => {
      if (tool === "eval" && typeof body?.code === "string" && body.code.includes("ownBoom") && failFirst) {
        failFirst = false;
        return { ok: true, values: [JSON.stringify({ ok: false, error: "ownBoom", checks: [] })] };
      }
      return origEval(tool, body);
    };
    const broken = queue.submit(me, job("breaks", folder, "-- ownBoom"));
    const v0 = await verdictOf(queue, broken.id);
    assert.equal(v0.pass, false);
    assert.ok(v0.held && v0.held > 0, "play is held for client");
    const startsBefore = s.plays.length;
    const f1 = queue.submit(me, job("fresh1", folder, "", { fresh: true }));
    const f2 = queue.submit(me, job("fresh2", folder, "", { fresh: true }));
    const [v1, v2] = await Promise.all([verdictOf(queue, f1.id), verdictOf(queue, f2.id)]);
    assert.equal(v1.pass, true);
    assert.equal(v2.pass, true);
    assert.ok(v1.play?.includes("joined the running play"), `first fresh job reuses hold: ${v1.play}`);
    assert.ok(!v2.play?.includes("joined the running play"), `second fresh job must get its own play: ${v2.play}`);
    assert.ok(s.plays.length > startsBefore, "second fresh job triggered a fresh play start");
  } finally {
    queue.stop();
    await queue.idle();
    queue.stop();
    removeDir(tmp);
  }
});

test("publish queue: concurrent claim waits for git validation and join checks publish is still current", async () => {
  const { PublishLine } = await import("../queue/publish.js");
  let releaseHead!: () => void;
  let releaseAnc!: () => void;
  const headGate = new Promise<void>((r) => (releaseHead = r));
  const ancGate = new Promise<void>((r) => (releaseAnc = r));
  let now = 1000;
  const lock = new StudioLock({
    now: () => now,
    alive: () => true,
    settings: () => DEFAULT_SETTINGS,
    pending: () => ({ count: 0, oldest: null }),
  });
  let headCalls = 0;
  let blockHead = false;
  let failAncestor = false;
  let blockSlowRider = false;
  const pq = new PublishLine({
    folder: "D:\\fake",
    now: () => now,
    lock,
    git: {
      resolve: async (_f: string, ref: string) => ref,
      head: async () => {
        if (blockHead) {
          headCalls++;
          await headGate;
        }
        return "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
      },
      isAncestor: async (_f: string, commit: string) => {
        if (commit === "missing-commit" && failAncestor) return false;
        if (commit === "slow-rider" && blockSlowRider) {
          blockSlowRider = false;
          await ancGate;
          return true;
        }
        return true;
      },
    },
    kick: () => {},
    history: () => {},
    log: () => {},
    onChange: () => {},
  });
  // Concurrent claim while git.head() is in flight must not return { state: "yours", head: null }
  const joined = await pq.join({ client: { id: "pub1", pid: 1 }, level: "normal", rush: false, commit: "missing-commit" });
  assert.equal(joined.state, "waiting");
  // Now simulate the commit being reset out of HEAD before claim validates
  blockHead = true;
  failAncestor = true;
  const c1 = pq.claim(joined.ticket);
  await wait(20);
  const c2 = pq.claim(joined.ticket);
  releaseHead();
  const [r1, r2] = await Promise.all([c1, c2]);
  blockHead = false;
  assert.equal(headCalls, 1);
  assert.equal(r1.state, "failed", `r1 should fail ancestor check: ${JSON.stringify(r1)}`);
  assert.equal(r2.state, "failed", `concurrent claim must not return yours/head:null: ${JSON.stringify(r2)}`);

  // Join while a publish fails mid-isAncestor must not set rides=true on a finished publish
  const pub2 = await pq.join({ client: { id: "pub2", pid: 2 }, level: "normal", rush: false });
  assert.equal(pub2.state, "waiting");
  const granted = await pq.claim(pub2.ticket);
  assert.equal(granted.state, "yours");
  let ancCount = 0;
  (pq as any).deps.git.isAncestor = async (_f: string, commit: string) => {
    if (commit === "slow-rider") {
      ancCount++;
      // 1st call is join's HEAD check; 2nd call is join's cur.head check
      if (ancCount === 2) await ancGate;
    }
    return true;
  };
  const riderJoin = pq.join({ client: { id: "rider", pid: 3 }, level: "normal", rush: false, commit: "slow-rider" });
  await wait(20);
  await pq.done(pub2.ticket, { ok: false, reason: "publish failed" });
  releaseAnc();
  const riderAns = await riderJoin;
  assert.equal(riderAns.state, "waiting");
  const ticketObj = (pq as any).state.tickets.find((x: any) => x.id === riderAns.ticket);
  assert.notEqual(ticketObj?.rides, true, "stale publish must not mark rider as riding");
});
