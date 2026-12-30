import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileWatcher } from "../fs/watcher.js";
import { config } from "../config.js";

// The backstop's loaded copy goes here, not to the real %APPDATA%\quack\native. One fixed folder:
// the copy stays locked while this process runs, and its hashed name is reused next run
process.env.QUACK_NATIVE_DIR ??= path.join(os.tmpdir(), "quack-test-native");

const wait = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

async function withNativeWatcher(
  body: (
    root: string,
    events: string[],
    settle: () => Promise<void>,
    watcher: FileWatcher,
  ) => Promise<void>,
): Promise<void> {
  const prevLive = config.liveFsSync;
  config.liveFsSync = { ...prevLive, watcher: "native" };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-watch-"));
  fs.mkdirSync(path.join(root, "Existing", "Inner"), { recursive: true });
  const old = path.join(root, "Existing", "Inner", "Old.luau");
  fs.writeFileSync(old, "x");
  // Last read a day ago, so Windows updates its last-access time on the next read
  fs.utimesSync(old, new Date(Date.now() - 86_400_000), fs.statSync(old).mtime);

  const watcher = new FileWatcher();
  const events: string[] = [];
  watcher.onEvent((event, filePath, source) => {
    const rel = path.relative(root, filePath).split(path.sep).join("/");
    events.push(source === undefined ? `${event} ${rel}` : `${event} ${rel} =${source}`);
  });
  const settle = () => wait(config.fileWatchDebounce + 150);
  try {
    watcher.watch(root);
    // The backstop watch is live from here (when it loaded)
    await (watcher as unknown as { backstopPending: Promise<unknown> | null }).backstopPending;
    await settle();
    await body(root, events, settle, watcher);
  } finally {
    await watcher.stop();
    config.liveFsSync = prevLive;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("native watcher reports a new script once, with its final content", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.writeFileSync(path.join(root, "A.luau"), "return 1");
    await settle();
    assert.deepEqual(events, ["add A.luau =return 1"]);
  });
});

test("native watcher reports an edit as change with the new content", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    const file = path.join(root, "Existing", "Inner", "Old.luau");
    fs.writeFileSync(file, "return 2");
    await settle();
    assert.deepEqual(events, ["change Existing/Inner/Old.luau =return 2"]);
  });
});

test("native watcher announces a new folder before the script inside it", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.mkdirSync(path.join(root, "New", "Deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "New", "Deep", "S.luau"), "s");
    await settle();
    assert.deepEqual(events, [
      "addDir New",
      "addDir New/Deep",
      "add New/Deep/S.luau =s",
    ]);
  });
});

test("native watcher reports a deleted folder as file unlinks, then folders deepest first", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.rmSync(path.join(root, "Existing"), { recursive: true });
    await settle();
    assert.deepEqual(events, [
      "unlink Existing/Inner/Old.luau",
      "unlinkDir Existing/Inner",
      "unlinkDir Existing",
    ]);
  });
});

test("native watcher leaves a folder with a subfolder renameable (the EPERM polling avoided)", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.renameSync(path.join(root, "Existing"), path.join(root, "Renamed"));
    await settle();
    assert.deepEqual(events, [
      "unlink Existing/Inner/Old.luau",
      "unlinkDir Existing/Inner",
      "unlinkDir Existing",
      "addDir Renamed",
      "addDir Renamed/Inner",
      "add Renamed/Inner/Old.luau =x",
    ]);
  });
});

test("native watcher ignores non-script files but still tracks them", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.writeFileSync(path.join(root, "notes.txt"), "hi");
    fs.writeFileSync(path.join(root, "notes.txt"), "hi again");
    fs.rmSync(path.join(root, "notes.txt"));
    await settle();
    assert.deepEqual(events, []);
  });
});

test("a save caught empty mid-write reaches Studio once, with its final content", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    const file = path.join(root, "Existing", "Inner", "Old.luau");
    fs.writeFileSync(file, "");
    await wait(5);
    fs.writeFileSync(file, "return 9");
    await settle();
    assert.deepEqual(events, ["change Existing/Inner/Old.luau =return 9"]);
  });
});

test("a script emptied on purpose still reaches Studio as empty", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.writeFileSync(path.join(root, "Existing", "Inner", "Old.luau"), "");
    await settle();
    assert.deepEqual(events, ["change Existing/Inner/Old.luau ="]);
  });
});

test("saving the same content twice sends it once", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    const file = path.join(root, "Existing", "Inner", "Old.luau");
    fs.writeFileSync(file, "return 5");
    await wait(50);
    fs.writeFileSync(file, "return 5");
    await settle();
    assert.deepEqual(events, ["change Existing/Inner/Old.luau =return 5"]);
  });
});

test("reading a script is not an edit (Windows reports the last-access update)", async () => {
  await withNativeWatcher(async (root, events, settle) => {
    fs.readFileSync(path.join(root, "Existing", "Inner", "Old.luau"), "utf-8");
    await settle();
    assert.deepEqual(events, []);
  });
});

test("a lost-events rescan reports only what changed, without reading every script", async () => {
  await withNativeWatcher(async (root, events, settle, watcher) => {
    (watcher as unknown as { rescanNative(root: string): void }).rescanNative(root);
    await settle();
    assert.deepEqual(events, []);
  });
});

test("a lost-events rescan finds new scripts in folders it already knew", async () => {
  await withNativeWatcher(async (root, events, settle, watcher) => {
    // The OS dropped these: write them with the watch closed, then rescan as an overflow does
    const native = watcher as unknown as {
      closeBackends(): Promise<void>;
      rescanNative(root: string): void;
    };
    await native.closeBackends();
    fs.writeFileSync(path.join(root, "Existing", "Inner", "Lost.luau"), "return 1");
    fs.writeFileSync(path.join(root, "Existing", "Top.luau"), "return 2");
    fs.mkdirSync(path.join(root, "Existing", "Fresh"));
    fs.writeFileSync(path.join(root, "Existing", "Fresh", "F.luau"), "return 3");
    native.rescanNative(root);
    await settle();
    assert.deepEqual([...events].sort(), [
      "add Existing/Fresh/F.luau =return 3",
      "add Existing/Inner/Lost.luau =return 1",
      "add Existing/Top.luau =return 2",
      "addDir Existing/Fresh",
    ]);
  });
});

/** The rescan's log lines while body runs: [level, message] */
async function rescanLog(body: () => Promise<void>): Promise<[string, string][]> {
  const { log } = await import("../util/log.js");
  const { info, warn } = log;
  const lines: [string, string][] = [];
  log.info = (message: string, ...args: unknown[]) => {
    if (message.includes("lost events")) lines.push(["info", message]);
    info(message, ...args);
  };
  log.warn = (message: string, ...args: unknown[]) => {
    if (message.includes("lost events")) lines.push(["warn", message]);
    warn(message, ...args);
  };
  try {
    await body();
  } finally {
    log.info = info;
    log.warn = warn;
  }
  return lines;
}

test("overflows ~120 ms apart in one burst cost one rescan", async () => {
  await withNativeWatcher(async (root, events, settle, watcher) => {
    const lines = await rescanLog(async () => {
      const overflow = watcher as unknown as { requestRescan(root: string): void };
      for (let i = 0; i < 4; i++) {
        overflow.requestRescan(root);
        await wait(120);
      }
      await wait(400);
      await settle();
    });
    assert.equal(lines.length, 1);
    assert.deepEqual(events, []);
  });
});

test("a rescan that finds nothing says so, as info, not as a warning", async () => {
  await withNativeWatcher(async (root, _events, settle, watcher) => {
    const lines = await rescanLog(async () => {
      (watcher as unknown as { rescanNative(root: string): void }).rescanNative(root);
      await settle();
    });
    assert.deepEqual(lines, [["info", "Native watcher lost events; the rescan found nothing missed"]]);
  });
});

test("a rescan that recovers changes warns with how many", async () => {
  await withNativeWatcher(async (root, _events, settle, watcher) => {
    const native = watcher as unknown as {
      closeBackends(): Promise<void>;
      rescanNative(root: string): void;
    };
    // The OS dropped these: one edit, a new folder with a script, one delete
    await native.closeBackends();
    fs.writeFileSync(path.join(root, "Existing", "Top.luau"), "return 2");
    fs.mkdirSync(path.join(root, "Existing", "Fresh"));
    fs.writeFileSync(path.join(root, "Existing", "Fresh", "F.luau"), "return 3");
    fs.rmSync(path.join(root, "Existing", "Inner", "Old.luau"));
    const lines = await rescanLog(async () => {
      native.rescanNative(root);
      await settle();
    });
    assert.deepEqual(lines, [
      ["warn", "Native watcher lost events; the rescan found 4 change(s) the OS did not report, now sent"],
    ]);
  });
});

/** 60 scripts in one folder, deleted at once: past fs.watch's buffer (50 deletes overflowed it) */
async function deleteSixty(root: string, settle: () => Promise<void>): Promise<string[]> {
  const dir = path.join(root, "Existing", "Burst");
  fs.mkdirSync(dir);
  const names = Array.from({ length: 60 }, (_, i) => `Action${i}.luau`);
  for (const name of names) fs.writeFileSync(path.join(dir, name), "x");
  await settle();
  for (const name of names) fs.unlinkSync(path.join(dir, name));
  return names.map((name) => `unlink Existing/Burst/${name}`).sort();
}

test("a burst past fs.watch's buffer arrives whole through the backstop, with no rescan", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  await withNativeWatcher(async (root, events, settle, watcher) => {
    assert.ok((watcher as unknown as { backstopSub: unknown }).backstopSub, "the backstop watch is live");
    let expected: string[] = [];
    const lines = await rescanLog(async () => {
      expected = await deleteSixty(root, settle);
      events.length = 0;
      await wait(1500);
    });
    assert.deepEqual(lines, []);
    assert.deepEqual(events.filter((e) => e.startsWith("unlink ")).sort(), expected);
  });
});

test("without the backstop an overflow still rescans and finds the burst", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  const loader = FileWatcher.backstopLoader;
  FileWatcher.backstopLoader = () => null;
  try {
    await withNativeWatcher(async (root, events, settle) => {
      let expected: string[] = [];
      const lines = await rescanLog(async () => {
        expected = await deleteSixty(root, settle);
        events.length = 0;
        await wait(1500);
      });
      assert.equal(lines.length, 1);
      assert.deepEqual(events.filter((e) => e.startsWith("unlink ")).sort(), expected);
    });
  } finally {
    FileWatcher.backstopLoader = loader;
  }
});

test("the backstop loads a copy, so the shipped binary can still be replaced by an update", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  const { shippedBinary } = await import("../fs/backstopWatcher.js");
  const binary = shippedBinary();
  assert.ok(binary, "the watcher binary is there (vendor/parcel-watcher)");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-backstop-"));
  try {
    const install = path.join(scratch, "install", "watcher.node");
    fs.mkdirSync(path.dirname(install));
    fs.copyFileSync(binary, install);
    // In a child: a loaded DLL stays locked until its process exits. Windows lets it be renamed
    // but not overwritten (EBUSY), and overwriting is what the installer does
    const module = new URL("../fs/backstopWatcher.js", import.meta.url).href;
    const script = `
      import fs from "node:fs";
      const { loadBackstop } = await import(${JSON.stringify(module)});
      const { loadedFrom } = loadBackstop(${JSON.stringify(install)}, ${JSON.stringify(path.join(scratch, "native"))});
      const tryOverwrite = (file) => { try { fs.copyFileSync(${JSON.stringify(binary)}, file); return true; } catch { return false; } };
      console.log(JSON.stringify({ loadedFrom, install: tryOverwrite(${JSON.stringify(install)}), loaded: tryOverwrite(loadedFrom) }));
    `;
    const { execFileSync } = await import("node:child_process");
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }).trim());
    assert.ok(out.loadedFrom.startsWith(path.join(scratch, "native")), out.loadedFrom);
    assert.equal(out.install, true, "the shipped file is free while the watcher runs");
    assert.equal(out.loaded, false, "the copy is the one Windows holds");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("the loaded copy is reused only when every byte is the shipped one, and a relative folder works", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  const { copyForLoading, shippedBinary } = await import("../fs/backstopWatcher.js");
  const binary = shippedBinary()!;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-copy-"));
  const cwd = process.cwd();
  try {
    const first = copyForLoading(binary, path.join(scratch, "native"));
    // Same size, other bytes (a corrupt or planted file under the expected name)
    const size = fs.statSync(first).size;
    fs.writeFileSync(first, Buffer.alloc(size, 0x90));
    const again = copyForLoading(binary, path.join(scratch, "native"));
    assert.equal(again, first);
    assert.deepEqual(fs.readFileSync(again), fs.readFileSync(binary));
    // Another size: replaced (and never read whole), with no temporary file left behind
    fs.writeFileSync(first, Buffer.alloc(size * 2, 0x90));
    copyForLoading(binary, path.join(scratch, "native"));
    assert.deepEqual(fs.readFileSync(first), fs.readFileSync(binary));
    assert.deepEqual(fs.readdirSync(path.join(scratch, "native")), [path.basename(first)]);
    // require() reads a bare relative path as a package name: the copy's path is absolute
    process.chdir(scratch);
    const relative = copyForLoading(binary, "rel-native");
    assert.ok(path.isAbsolute(relative), relative);
    assert.equal(relative, path.join(process.cwd(), "rel-native", path.basename(first)));
  } finally {
    process.chdir(cwd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("the backstop never asks for Watchman, whose check opened a Terminal window per daemon", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  // A fake watchman on PATH that leaves a mark when run. Parcel's default backend runs it
  // through cmd.exe (popen) to see whether Watchman is there; in a daemon, which has no
  // console, that cmd opened a Terminal window left open by its error exit
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-watchman-"));
  try {
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin);
    const mark = path.join(scratch, "ran.txt");
    fs.writeFileSync(path.join(bin, "watchman.cmd"), `@echo ran> "${mark}"\r\n@exit /b 1\r\n`);
    const watched = path.join(scratch, "sync");
    fs.mkdirSync(watched);
    const module = new URL("../fs/backstopWatcher.js", import.meta.url).href;
    const script = `
      const { loadBackstop } = await import(${JSON.stringify(module)});
      const backstop = loadBackstop(undefined, ${JSON.stringify(path.join(scratch, "native"))});
      const subscription = await backstop.subscribe(${JSON.stringify(watched)}, () => {}, []);
      await subscription.unsubscribe();
    `;
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, PATH: `${bin};${process.env.PATH}` },
      windowsHide: true,
      stdio: "ignore",
    });
    assert.equal(fs.existsSync(mark), false, "watchman was run");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// The native unsubscribe of @parcel/watcher 2.6.0 can end the process (parcel-bundler/watcher
// issue 262: it frees the watch on a libuv thread while the watcher thread still reads from it),
// and only with writes landing in the folder at that moment. A daemon stops its watcher just
// before it exits, so there the unsubscribe buys nothing: the exit closes the handle.

/** A backstop that only counts, and whose subscribe waits for `gate` when given one */
function countingBackstop(gate?: Promise<void>) {
  const calls = { subscribed: 0, unsubscribed: 0, callbacks: [] as ((error: Error | null, events: { path: string; type: "create" }[]) => void)[] };
  const loader: typeof FileWatcher.backstopLoader = () => ({
    loadedFrom: "counting",
    subscribe: async (_dir, callback) => {
      calls.subscribed++;
      calls.callbacks.push(callback as (typeof calls.callbacks)[number]);
      await gate;
      return {
        unsubscribe: async () => {
          calls.unsubscribed++;
        },
      };
    },
  });
  return { calls, loader };
}

for (const exiting of [true, false]) {
  test(`a watcher stopped ${exiting ? "as its process exits leaves the native watch alone" : "in a process that goes on removes the native watch"}`, async () => {
    const backstop = countingBackstop();
    const loader = FileWatcher.backstopLoader;
    FileWatcher.backstopLoader = backstop.loader;
    try {
      await withNativeWatcher(async (root, events, settle, watcher) => {
        assert.ok((watcher as unknown as { backstopSub: unknown }).backstopSub, "the backstop watch is live");
        await watcher.stop(exiting ? { exiting: true } : undefined);
        // The watch left behind still reports: nothing of it reaches the daemon
        for (const callback of backstop.calls.callbacks) callback(null, [{ path: path.join(root, "After.luau"), type: "create" }]);
        fs.writeFileSync(path.join(root, "After.luau"), "x");
        await settle();
        assert.deepEqual(events, []);
      });
    } finally {
      FileWatcher.backstopLoader = loader;
    }
    assert.equal(backstop.calls.subscribed, 1, "the backstop was subscribed (or this proves nothing)");
    assert.equal(backstop.calls.unsubscribed, exiting ? 0 : 1);
  });

  test(`a watcher stopped ${exiting ? "as its process exits, while its native watch is still starting, leaves that watch alone too" : "while its native watch is still starting removes it once it is there"}`, async () => {
    let open!: () => void;
    const backstop = countingBackstop(new Promise<void>((resolve) => (open = resolve)));
    const loader = FileWatcher.backstopLoader;
    FileWatcher.backstopLoader = backstop.loader;
    const prevLive = config.liveFsSync;
    config.liveFsSync = { ...prevLive, watcher: "native" };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-watch-"));
    try {
      const watcher = new FileWatcher();
      watcher.watch(root);
      assert.equal(backstop.calls.subscribed, 1, "the backstop was asked for (or this proves nothing)");
      const stopped = watcher.stop(exiting ? { exiting: true } : undefined);
      if (exiting) {
        // On the way out nothing waits for a watch that is still starting
        assert.equal(await Promise.race([stopped.then(() => "stopped"), wait(500).then(() => "waiting")]), "stopped");
      }
      open();
      await stopped;
      await wait(20);
      assert.equal(backstop.calls.unsubscribed, exiting ? 0 : 1);
    } finally {
      open();
      FileWatcher.backstopLoader = loader;
      config.liveFsSync = prevLive;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

/**
 * A real daemon process (dist/cli.js or dist/index.js) with a backstop that writes down each
 * subscribe and unsubscribe, ended one way; returns its exit code and what the backstop saw.
 * Windows cannot deliver a signal to a child (kill() ends it with no handler run), so the
 * signal handlers are run by emitting the signal inside the daemon, asked for over IPC.
 */
async function endDaemon(entry: "cli.js" | "index.js", way: "shutdown" | "export" | "SIGINT" | "SIGTERM"): Promise<{ code: number | null; marks: string[]; log: string }> {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-exit-"));
  try {
    const folder = path.join(scratch, "Game");
    fs.mkdirSync(folder);
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const free = (probe.address() as import("node:net").AddressInfo).port;
        probe.close(() => resolve(free));
      });
    });
    // Its own APPDATA: its own config (index.js takes its port from there), nothing of the real one
    const appData = path.join(scratch, "appdata");
    fs.mkdirSync(path.join(appData, "quack"), { recursive: true });
    fs.writeFileSync(path.join(appData, "quack", "config.json"), JSON.stringify({ port }));
    const seed = path.join(scratch, "seed.json");
    fs.writeFileSync(seed, JSON.stringify({
      session: "S1",
      placeId: 321,
      data: [
        { guid: "ss", className: "ServerStorage", name: "ServerStorage", path: ["ServerStorage"], parentGuid: "root" },
        { guid: "s1", className: "ModuleScript", name: "Kept", path: ["ServerStorage", "Kept"], parentGuid: "ss", source: "return 1\n" },
      ],
    }));
    const marksFile = path.join(scratch, "marks.txt");
    fs.writeFileSync(marksFile, "");
    const preload = path.join(scratch, "preload.mjs");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      const { FileWatcher } = await import(${JSON.stringify(pathToFileURL(path.join(dist, "fs", "watcher.js")).href)});
      const mark = (name) => fs.appendFileSync(${JSON.stringify(marksFile)}, name + "\\n");
      FileWatcher.backstopLoader = () => ({
        loadedFrom: "marking",
        subscribe: async () => {
          mark("subscribe");
          return { unsubscribe: async () => mark("unsubscribe") };
        },
      });
      process.on("message", (signal) => process.emit(signal));
    `);
    const token = "t".repeat(48);
    const logFile = path.join(scratch, "daemon.log");
    const logFd = fs.openSync(logFile, "a");
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, path.join(dist, entry), ...(entry === "cli.js" ? ["--port", String(port), "--no-warn"] : [])], {
      cwd: folder,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd, "ipc"],
      env: { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: appData, QUACK_HUB_TOKEN: token, QUACK_HUB_PID: String(process.pid), QUACK_HUB_SEED: seed },
    });
    fs.closeSync(logFd);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      const marks = () => fs.readFileSync(marksFile, "utf8").split("\n").filter(Boolean);
      const end = Date.now() + 30000;
      while (!marks().includes("subscribe")) {
        if (Date.now() > end || child.exitCode !== null) throw new Error(`the daemon never watched (exit ${child.exitCode}): ${fs.readFileSync(logFile, "utf8")}`);
        await wait(25);
      }
      if (way === "shutdown" || way === "export") {
        // The watch starts while the seed is applied, a moment before the daemon listens
        const ask = () => fetch(`http://127.0.0.1:${port}/${way}`, { method: "POST", headers: { "x-quack-token": token, "content-type": "application/json" }, body: "{}" });
        let res = await ask().catch(() => null);
        for (let tries = 0; res === null && tries < 100; tries++) {
          await wait(50);
          res = await ask().catch(() => null);
        }
        assert.equal(res?.status, 200, res ? await res.text() : "the daemon never listened");
      } else {
        child.send(way);
      }
      const code = await Promise.race([exited, wait(20000).then(() => "running" as const)]);
      if (code === "running") throw new Error(`the daemon did not exit: ${fs.readFileSync(logFile, "utf8")}`);
      return { code, marks: marks(), log: fs.readFileSync(logFile, "utf8") };
    } finally {
      if (child.exitCode === null) child.kill();
      await exited;
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

for (const [entry, way] of [["cli.js", "shutdown"], ["cli.js", "export"], ["cli.js", "SIGINT"], ["cli.js", "SIGTERM"], ["index.js", "SIGINT"], ["index.js", "SIGTERM"]] as const) {
  test(`a daemon (${entry}) ended by ${way === "export" ? "a single-step handoff" : way === "shutdown" ? "its hub's shutdown" : way} exits without the native unsubscribe`, { timeout: 60000 }, async () => {
    const ended = await endDaemon(entry, way);
    assert.equal(ended.code, 0, ended.log);
    assert.deepEqual(ended.marks, ["subscribe"], ended.log);
  });
}

test("suppressNextChange normalizes CRLF so Studio writes with CRLF do not echo back", async () => {
  await withNativeWatcher(async (root, events, settle, watcher) => {
    const file = path.join(root, "Crlf.luau");
    fs.writeFileSync(file, "local a = 1\r\n");
    await settle();
    events.length = 0;

    watcher.suppressNextChange(file, "local a = 2\r\n");
    fs.writeFileSync(file, "local a = 2\r\n");
    await settle();
    assert.deepEqual(events, [], "CRLF expectedSource must match diskText-normalized file content");
  });
});

test("backstop update event delivers a rapid same-size write even when the OS stat stamp did not move", async () => {
  const backstop = countingBackstop();
  const loader = FileWatcher.backstopLoader;
  FileWatcher.backstopLoader = backstop.loader;
  try {
    await withNativeWatcher(async (root, events, settle, watcher) => {
      const file = path.join(root, "Fast.luau");
      fs.writeFileSync(file, "return 100");
      await settle();
      events.length = 0;

      // Write equal-length content and pin knownFiles to the exact current stat stamp
      // (simulates a second write within the same 15.6 ms NTFS clock tick)
      fs.writeFileSync(file, "return 200");
      const st = fs.statSync(file);
      const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      const known = (watcher as unknown as { knownFiles: Map<string, string> }).knownFiles;
      known.set(path.resolve(file), stamp);
      (backstop.calls.callbacks[0] as any)(null, [{ path: file, type: "update" }]);
      await settle();
      assert.ok(events.includes("change Fast.luau =return 200"), `expected change event, got ${JSON.stringify(events)}`);
    });
  } finally {
    FileWatcher.backstopLoader = loader;
  }
});
