import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeDir } from "./removeDir.js";
import { execFileSync } from "node:child_process";

import { SyncDaemon } from "../index.js";
import { STREAK_LIMIT, StudioWrites } from "../fs/studioWrites.js";
import { commitBalance } from "../changes.js";
import { changesText } from "../control/commands.js";
import { config } from "../config.js";
import { isVersionCompatible } from "../util/versionUtils.js";

// Every scratch folder goes with the file, whatever a test left
const made: string[] = [];
after(() => Promise.all(made.map((dir) => removeDir(dir))));

function makeTempDir(prefix = "quack-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** Walk a generated sourcemap tree by exact DataModel path (from the root). */
function findInSourcemap(root: any, pathSegments: string[]): any {
  let current = root;
  for (const segment of pathSegments) {
    if (!current || !Array.isArray(current.children)) return undefined;
    current = current.children.find((c: any) => c.name === segment);
  }
  return current;
}

function readSourcemap(): any {
  return JSON.parse(fs.readFileSync(config.sourcemapPath, "utf8"));
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the sourcemap once the daemon's coalesced write has landed. */
async function readSettledSourcemap(): Promise<any> {
  await wait(250);
  return readSourcemap();
}

test("fullSnapshot writes scripts, generates sourcemap, and removes orphans", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevDeleteOrphansOnConnect = config.deleteOrphansOnConnect;
  let daemon: SyncDaemon | undefined;
  try {
    // Configure daemon to use our temp dir and an ephemeral port
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.deleteOrphansOnConnect = true;

    // Create an orphan file that should be removed on snapshot
    const orphanDir = path.join(tmp, "extra");
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanPath = path.join(orphanDir, "orphan.luau");
    fs.writeFileSync(orphanPath, "print('i am orphan')", "utf8");
    assert.ok(fs.existsSync(orphanPath), "orphan created");

    daemon = new SyncDaemon();

    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "s1",
        className: "ModuleScript",
        name: "Foo",
        path: ["ReplicatedStorage", "Modules", "Foo"],
        source: "print('hello')",
      },
    ];

    // Send full snapshot
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });

    const expectedFile = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "Foo.luau",
    );
    assert.ok(fs.existsSync(expectedFile), "script file was written");

    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap was generated");
    const sourcemap = JSON.parse(fs.readFileSync(config.sourcemapPath, "utf8"));
    assert.strictEqual(sourcemap.name, "Game");

    // Orphan file should have been removed
    assert.strictEqual(fs.existsSync(orphanPath), false, "orphan file removed");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.deleteOrphansOnConnect = prevDeleteOrphansOnConnect;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a snapshot without paths (omitPaths) syncs the same files and sourcemap as one with them", async () => {
  // Parents before children, as the plugin's walk sends them; a name with a dot on purpose
  const withPaths = [
    { guid: "r1", className: "ReplicatedStorage", name: "ReplicatedStorage", parentGuid: "root", path: ["ReplicatedStorage"] },
    { guid: "m1", className: "Folder", name: "Mod.ules", parentGuid: "r1", path: ["ReplicatedStorage", "Mod.ules"] },
    { guid: "s1", className: "ModuleScript", name: "Foo", parentGuid: "m1", path: ["ReplicatedStorage", "Mod.ules", "Foo"], source: "return 1\n" },
    { guid: "s2", className: "Script", name: "Bar", parentGuid: "s1", path: ["ReplicatedStorage", "Mod.ules", "Foo", "Bar"], source: "print(2)\n" },
    { guid: "w1", className: "Workspace", name: "Workspace", parentGuid: "root", path: ["Workspace"] },
    { guid: "p1", className: "Part", name: "Part", parentGuid: "w1", path: ["Workspace", "Part"] },
  ];
  const withoutPaths = withPaths.map(({ path: _path, ...rest }) => rest);

  async function syncInto(data: any[]): Promise<{ files: string[]; sourcemap: string }> {
    const tmp = makeTempDir();
    const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port };
    let daemon: SyncDaemon | undefined;
    try {
      config.syncDir = tmp;
      config.sourcemapPath = path.join(tmp, "sourcemap.json");
      config.port = 0;
      daemon = new SyncDaemon();
      (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: structuredClone(data) });
      const files = (fs.readdirSync(tmp, { recursive: true }) as string[])
        .filter((f) => f.endsWith(".luau"))
        .map((f) => `${f.replaceAll("\\", "/")}=${fs.readFileSync(path.join(tmp, f), "utf8")}`)
        .sort();
      // guids aside, which the sourcemap carries as given, and the temp folder each run gets
      const sourcemap = JSON.stringify(await readSettledSourcemap(), (k, v) => (k === "guid" ? undefined : v))
        .replaceAll(tmp.replaceAll("\\", "/"), "<tmp>");
      return { files, sourcemap };
    } finally {
      await daemon?.stop();
      Object.assign(config, prev);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  const expected = await syncInto(withPaths);
  const actual = await syncInto(withoutPaths);
  assert.equal(expected.files.length, 2, expected.files.join("\n"));
  assert.deepEqual(actual.files, expected.files);
  assert.equal(actual.sourcemap, expected.sourcemap);
});

test("the daemon asks Studio for a snapshot without paths", () => {
  const prevPort = config.port;
  config.port = 0;
  const daemon = new SyncDaemon();
  const sent: any[] = [];
  (daemon as any).ipc.send = (message: any) => {
    sent.push(message);
    return true;
  };
  try {
    // What runs once a plugin's handshake is accepted
    (daemon as any).ipc.handshakeHandler({ session: "s", resume: false });
    const request = sent.find((m) => m.type === "requestSnapshot");
    assert.ok(request, JSON.stringify(sent));
    assert.equal(request.options?.omitPaths, true);
  } finally {
    void daemon.stop();
    config.port = prevPort;
  }
});

test("paths rebuilt from parents: an instance without its parent is dropped, a parent loop ends", async () => {
  const { fillSnapshotPaths } = await import("../fs/snapshotPaths.js");
  const { filled, dropped } = fillSnapshotPaths([
    { guid: "a", className: "Folder", name: "ServerStorage", parentGuid: "root" },
    // child listed before its parent: still placed
    { guid: "c", className: "Folder", name: "C", parentGuid: "b" },
    { guid: "b", className: "Folder", name: "B", parentGuid: "a" },
    // an older plugin's path is kept as sent
    { guid: "k", className: "Folder", name: "K", parentGuid: "a", path: ["ServerStorage", "K"] },
    { guid: "lost", className: "Folder", name: "Lost", parentGuid: "nowhere" },
    { guid: "x", className: "Folder", name: "X", parentGuid: "y" },
    { guid: "y", className: "Folder", name: "Y", parentGuid: "x" },
  ] as any);
  assert.deepEqual(
    Object.fromEntries(filled.map((i) => [i.guid, i.path.join("/")])),
    { a: "ServerStorage", c: "ServerStorage/B/C", b: "ServerStorage/B", k: "ServerStorage/K" },
  );
  assert.equal(dropped, 3);
});

test("same-named sibling scripts keep their file names when the place is reopened (new guids)", async () => {
  const tmp = makeTempDir();
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port };
  let daemon: SyncDaemon | undefined;
  // Studio's debug ids, the guids, change at every session; the files must not
  const session = (ids: string[]) => [
    { guid: ids[0], className: "Workspace", name: "Workspace", parentGuid: "root", path: ["Workspace"] },
    { guid: ids[1], className: "Part", name: "Mesh", parentGuid: ids[0], path: ["Workspace", "Mesh"] },
    { guid: ids[2], className: "Script", name: "Script", parentGuid: ids[1], path: ["Workspace", "Mesh", "Script"], source: "print('a')\n" },
    { guid: ids[3], className: "Script", name: "Script", parentGuid: ids[1], path: ["Workspace", "Mesh", "Script"], source: "print('b')\n" },
    { guid: ids[4], className: "Script", name: "Script", parentGuid: ids[1], path: ["Workspace", "Mesh", "Script"], source: "print('c')\n" },
  ];
  const files = () =>
    Object.fromEntries(
      fs.readdirSync(path.join(tmp, "Workspace", "Mesh")).sort().map((f) => [f, fs.readFileSync(path.join(tmp, "Workspace", "Mesh", f), "utf8")]),
    );
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: session(["1001", "1002", "183751", "183752", "183753"]) });
    const first = files();
    // Numbered from 2, not named after the session's guid
    assert.deepEqual(first, {
      "Script.server.luau": "print('a')\n",
      "Script__2.server.luau": "print('b')\n",
      "Script__3.server.luau": "print('c')\n",
    });
    // Reopened: every guid shifted, and the second and third come in the other order
    const reopened = session(["2001", "2002", "183750", "183761", "183760"]);
    [reopened[3], reopened[4]] = [reopened[4], reopened[3]];
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: reopened });
    assert.deepEqual(files(), first);

    // A project from before: a guid-suffixed file keeps its name while its text matches
    fs.rmSync(path.join(tmp, "Workspace", "Mesh", "Script__3.server.luau"));
    fs.writeFileSync(path.join(tmp, "Workspace", "Mesh", "Script__70742.server.luau"), "print('c')\n");
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: session(["3001", "3002", "3003", "3004", "3005"]) });
    assert.deepEqual(Object.keys(files()), ["Script.server.luau", "Script__2.server.luau", "Script__70742.server.luau"]);
  } finally {
    await daemon?.stop();
    Object.assign(config, prev);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scriptChanged creates file when node missing", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    const msg = {
      type: "scriptChanged",
      data: {
        guid: "new1",
        path: ["ReplicatedStorage", "Modules", "Bar"],
        className: "ModuleScript",
        source: "print('bar')",
      },
    } as any;

    (daemon as any).handleStudioMessage(msg);

    const expected = path.join(tmp, "ReplicatedStorage", "Modules", "Bar.luau");
    assert.ok(fs.existsSync(expected), "scriptChanged created file");

    // Resending identical source leaves the file untouched
    const mtimeBefore = fs.statSync(expected).mtimeMs;
    await wait(20);
    (daemon as any).handleStudioMessage(msg);
    assert.equal(fs.statSync(expected).mtimeMs, mtimeBefore);

    // Changed source is still written
    (daemon as any).handleStudioMessage({
      ...msg,
      data: { ...msg.data, source: "print('baz')" },
    });
    assert.equal(fs.readFileSync(expected, "utf8"), "print('baz')");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deleted removes files and updates sourcemap", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // Create snapshot with one script
    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "m1",
        className: "Folder",
        name: "Modules",
        path: ["ReplicatedStorage", "Modules"],
      },
      {
        guid: "sdel",
        className: "ModuleScript",
        name: "ToDelete",
        path: ["ReplicatedStorage", "Modules", "ToDelete"],
        source: "print('bye')",
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });
    const filePath = path.join(
      tmp,
      "ReplicatedStorage",
      "Modules",
      "ToDelete.luau",
    );
    assert.ok(fs.existsSync(filePath), "initial file exists");
    assert.ok(fs.existsSync(config.sourcemapPath), "sourcemap exists");

    // Send delete
    (daemon as any).handleStudioMessage({
      type: "deleted",
      data: { guid: "sdel" },
    });

    // File should be removed
    assert.strictEqual(fs.existsSync(filePath), false, "file was deleted");

    // Sourcemap should also be pruned for the deleted node/path
    await wait(250);
    const sourcemapRaw = fs.readFileSync(config.sourcemapPath, "utf8");
    const sourcemap = JSON.parse(sourcemapRaw);
    assert.notStrictEqual(sourcemapRaw.includes('"guid":"sdel"'), true);
    assert.notStrictEqual(sourcemapRaw.includes('"name":"ToDelete"'), true);
    const hasDeletedPath = (node: any, pathSegments: string[]): boolean => {
      if (!node || !Array.isArray(node.children)) return false;
      for (const child of node.children) {
        if (child.name === pathSegments[0]) {
          if (pathSegments.length === 1) return true;
          if (hasDeletedPath(child, pathSegments.slice(1))) return true;
        }
        if (hasDeletedPath(child, pathSegments)) return true;
      }
      return false;
    };
    assert.strictEqual(
      hasDeletedPath(sourcemap, ["ReplicatedStorage", "Modules", "ToDelete"]),
      false,
      "deleted path removed from sourcemap",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("filesystem live sync triggers createInstance and deleteInstance IPC messages", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Test handleFileAdd for a Server script
    const serverScriptPath = path.join(
      tmp,
      "ReplicatedStorage",
      "Test.server.luau",
    );
    (daemon as any).handleFileAdd(serverScriptPath, "print('server')");

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "createInstance",
      className: "Script",
      name: "Test",
      parentPath: ["ReplicatedStorage"],
      source: "print('server')",
    });

    sentMessages.length = 0;

    // Test handleDirAdd
    const dirPath = path.join(tmp, "ReplicatedStorage", "NewFolder");
    (daemon as any).handleDirAdd(dirPath);

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "createInstance",
      className: "Folder",
      name: "NewFolder",
      parentPath: ["ReplicatedStorage"],
      source: undefined,
    });

    sentMessages.length = 0;

    // Test handleFileDelete for an unmapped file
    (daemon as any).handleFileDelete(serverScriptPath);

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "deleteInstance",
      guid: undefined,
      path: ["ReplicatedStorage", "Test"],
    });

    sentMessages.length = 0;

    // Test handleDirDelete
    (daemon as any).handleDirDelete(dirPath);

    assert.strictEqual(sentMessages.length, 1);
    assert.deepStrictEqual(sentMessages[0], {
      type: "deleteInstance",
      guid: undefined,
      path: ["ReplicatedStorage", "NewFolder"],
    });
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a script create Studio never answered is sent again until its answer maps the file", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  const prevAnswerMs = SyncDaemon.createAnswerMs;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };
    SyncDaemon.createAnswerMs = 100;

    daemon = new SyncDaemon();
    const d = daemon as any;
    d.ipc.isConnected = () => true;
    // A Studio that makes the script every time but answers only the second create: the
    // first lands while a play swap holds the plugin's sending off
    const creates: any[] = [];
    d.ipc.send = (msg: any) => {
      if (msg.type !== "createInstance") return true;
      creates.push(msg);
      if (creates.length === 2) {
        setTimeout(() => d.handleStudioMessage({
          type: "instanceUpdated",
          data: { guid: "gen1", className: "ModuleScript", name: msg.name, path: [...msg.parentPath, msg.name], source: msg.source },
        }), 10);
      }
      return true;
    };

    const file = path.join(tmp, "ServerScriptService", "CmdrCommands", "generations.luau");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "return 1\r\n");
    d.handleFileAdd(file, "return 1\n");

    await wait(600);
    assert.equal(creates.length, 2, "sent again once, then answered");
    assert.ok(creates.every((m) => m.name === "generations" && m.className === "ModuleScript"));
    assert.equal(d.fileWriter.getGuidByPath(file), "gen1");
    assert.equal(fs.readFileSync(file, "utf8"), "return 1\r\n", "the answer leaves git's CRLF file as it was");

    // One Studio never answers: it gives up after three tries and says so
    const errors: string[] = [];
    const { log } = await import("../util/log.js");
    const error = log.error;
    log.error = (message: string) => void errors.push(message);
    try {
      creates.length = 0;
      d.ipc.send = (msg: any) => {
        if (msg.type === "createInstance") creates.push(msg);
        return true;
      };
      const lost = path.join(tmp, "ServerScriptService", "CmdrCommands", "lost.luau");
      fs.writeFileSync(lost, "return 2\n");
      d.handleFileAdd(lost, "return 2\n");
      await wait(800);
      assert.equal(creates.length, 3);
      assert.match(errors.join("\n"), /never answered the create of .*lost\.luau \(3 tries\)/);
    } finally {
      log.error = error;
    }
  } finally {
    await daemon?.stop();
    SyncDaemon.createAnswerMs = prevAnswerMs;
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a folder on disk moves the instance and preserves non-script descendants", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // Studio has: ReplicatedStorage > Parent(Folder) > { Thing(Part), S(Script) }
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Parent", "Thing"],
        parentGuid: "gP",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    // Write scripts to disk (creates Parent/ and maps the script), then record
    // folder inodes as the daemon does after a snapshot.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Real rename preserves the directory inode.
    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const renamedDir = path.join(tmp, "ReplicatedStorage", "Renamed");
    const oldScript = path.join(parentDir, "S.server.luau");
    fs.renameSync(parentDir, renamedDir);

    // Real ordering: the script's unlink (carrying its OLD path) is processed
    // first and tears the script node out of the tree, then the folder's
    // unlinkDir, then the folder's addDir. This desync is what broke content
    // matching; inode matching is immune to it.
    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(parentDir);
    (daemon as any).handleDirAdd(renamedDir);

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.deepStrictEqual(moves, [
      {
        type: "moveInstance",
        guid: "gP",
        parentPath: ["ReplicatedStorage"],
        name: "Renamed",
        className: undefined,
        source: undefined,
      },
    ]);

    // The folder itself is never deleted (that would destroy the Part in Studio).
    const folderDeletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gP",
    );
    assert.strictEqual(folderDeletes.length, 0, "folder is moved, not deleted");

    // The non-script Part survives and rode along to the new path.
    const part = tree.getNode("gPart");
    assert.ok(part, "Part node still exists");
    assert.deepStrictEqual(part.path, [
      "ReplicatedStorage",
      "Renamed",
      "Thing",
    ]);

    // The descendant script's own mapping is fixed proactively — not left
    // stale until a later round-trip self-heals it.
    const scriptMapping = (daemon as any).fileWriter.getMapping("gS");
    const newScriptPath = path.join(renamedDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(scriptMapping.filePath),
      path.resolve(newScriptPath),
      "descendant script mapping points at its new path immediately",
    );

    // The physical file the folder rename already relocated is now recognized
    // as already-mapped when its own "add" event eventually arrives — not
    // treated as an unrelated new file.
    sentMessages.length = 0;
    (daemon as any).handleFileAdd(
      newScriptPath,
      fs.readFileSync(newScriptPath, "utf8"),
    );
    assert.strictEqual(
      sentMessages.filter((m) => m.type === "createInstance").length,
      0,
      "descendant script's add event does not spawn a spurious createInstance",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script file on disk moves the instance and preserves non-script descendants", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // ReplicatedStorage > Module(ModuleScript) > Thing(Part, non-script descendant).
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Module", "Thing"],
        parentGuid: "gM",
      },
    ]);

    // Write the script to disk (creates ReplicatedStorage/Module.luau and maps
    // it), then record inodes as the daemon does after a snapshot.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Real move preserves the file's inode (mirrors the reported bug: moving
    // Module.luau from ReplicatedStorage to Workspace).
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    // Real chokidar ordering: unlink (old path) fires before add (new path).
    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.deepStrictEqual(moves, [
      {
        type: "moveInstance",
        guid: "gM",
        parentPath: ["Workspace"],
        name: "Module",
        className: undefined,
        source: undefined,
      },
    ]);

    // The script itself is never deleted (that would destroy the Part in Studio).
    const scriptDeletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gM",
    );
    assert.strictEqual(scriptDeletes.length, 0, "script is moved, not deleted");

    // The non-script Part survives and rode along to the new path.
    const part = tree.getNode("gPart");
    assert.ok(part, "Part node still exists");
    assert.deepStrictEqual(part.path, ["Workspace", "Module", "Thing"]);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a script's suffix propagates the class change (ModuleScript -> Script)", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gM", className: "ModuleScript", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "rs", source: "return {}" },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Foo.luau -> Foo.server.luau: same name and directory, only the suffix
    // (and therefore the implied class) changes.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Foo.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "Foo.server.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(newScript, fs.readFileSync(newScript, "utf8"));

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].className, "Script", "class change is sent to Studio");

    const node = tree.getNode("gM");
    assert.strictEqual(node.className, "Script", "daemon tree reflects the new class");

    // FileWriter's mapping matches the actual renamed file, not the old path.
    const mapping = (daemon as any).fileWriter.getMapping("gM");
    assert.strictEqual(
      path.resolve(mapping.filePath),
      path.resolve(newScript),
      "file mapping points at the renamed file",
    );

    // The dangling buffered-delete timer must not fire and destroy the
    // instance after the fact.
    await wait(650);
    const deletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gM",
    );
    assert.strictEqual(deletes.length, 0, "no delayed delete for the renamed instance");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("renaming a script's suffix propagates the class change (Script -> ModuleScript)", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gS", className: "Script", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "rs", source: "print(1)" },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const sentMessages: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sentMessages.push(msg);
      return true;
    };

    // Foo.server.luau -> Foo.luau: dropping the suffix implies ModuleScript.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Foo.server.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "Foo.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(newScript, fs.readFileSync(newScript, "utf8"));

    const moves = sentMessages.filter((m) => m.type === "moveInstance");
    assert.strictEqual(moves.length, 1);
    assert.strictEqual(moves[0].className, "ModuleScript", "class change is sent to Studio");

    const node = tree.getNode("gS");
    assert.strictEqual(node.className, "ModuleScript", "daemon tree reflects the new class");

    await wait(650);
    const deletes = sentMessages.filter(
      (m) => m.type === "deleteInstance" && m.guid === "gS",
    );
    assert.strictEqual(deletes.length, 0, "no delayed delete for the renamed instance");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script file relocates its nested-scripts children folder alongside it", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();

    // ReplicatedStorage > Module(ModuleScript) > Script1(Script, nested script descendant).
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gS1",
        className: "Script",
        name: "Script1",
        path: ["ReplicatedStorage", "Module", "Script1"],
        parentGuid: "gM",
        source: "print(1)",
      },
    ]);

    // Write the tree to disk: creates ReplicatedStorage/Module.luau AND the
    // nested-scripts container ReplicatedStorage/Module/Script1.server.luau.
    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();

    const oldFolder = path.join(tmp, "ReplicatedStorage", "Module");
    const oldNestedScript = path.join(oldFolder, "Script1.server.luau");
    assert.ok(
      fs.existsSync(oldNestedScript),
      "sanity: nested script written under Module/",
    );

    (daemon as any).ipc.send = () => true;

    // Only the script FILE is moved (mirrors the reported bug exactly): the
    // OS operation doesn't know to also move the sibling Module/ folder.
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const newFolder = path.join(tmp, "Workspace", "Module");
    const newNestedScript = path.join(newFolder, "Script1.server.luau");

    assert.ok(
      !fs.existsSync(oldFolder),
      "old children folder no longer exists",
    );
    assert.ok(
      fs.existsSync(newNestedScript),
      "children folder relocated alongside the script",
    );

    // FileWriter's mapping for the nested script is updated, not left stale.
    const mapping = (daemon as any).fileWriter.getMapping("gS1");
    assert.strictEqual(
      path.resolve(mapping.filePath),
      path.resolve(newNestedScript),
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a folder to a different parent updates the tree's parent/child linkage, not just its path", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // ReplicatedStorage > Foo(Folder) > Thing(Part); ServerStorage is the move destination.
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ss",
        className: "ServerStorage",
        name: "ServerStorage",
        path: ["ServerStorage"],
        parentGuid: "root",
      },
      {
        guid: "gF",
        className: "Folder",
        name: "Foo",
        path: ["ReplicatedStorage", "Foo"],
        parentGuid: "rs",
      },
      {
        guid: "gPart",
        className: "Part",
        name: "Thing",
        path: ["ReplicatedStorage", "Foo", "Thing"],
        parentGuid: "gF",
      },
    ]);

    (daemon as any).ipc.send = () => true;

    // Move Foo from ReplicatedStorage to ServerStorage.
    (daemon as any).performInstanceMove(
      "gF",
      ["ReplicatedStorage", "Foo"],
      ["ServerStorage", "Foo"],
    );

    const rs = tree.getNode("rs");
    const ss = tree.getNode("ss");
    const folder = tree.getNode("gF");

    assert.deepStrictEqual(
      folder.path,
      ["ServerStorage", "Foo"],
      "path updated",
    );
    assert.strictEqual(
      folder.parent?.guid,
      "ss",
      "parent link points at the new parent",
    );
    assert.ok(
      !rs.children.has("gF"),
      "old parent no longer lists the folder as a child",
    );
    assert.ok(ss.children.has("gF"), "new parent lists the folder as a child");

    // A later delete of the OLD parent must not cascade into the moved subtree.
    tree.deleteInstance("rs");
    assert.ok(
      tree.getNode("gF"),
      "moved folder survives deletion of its old parent",
    );
    assert.ok(tree.getNode("gPart"), "moved folder's descendant survives too");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("moving a script to become nested under another script resolves the correct parent", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // ReplicatedStorage > { Module(ModuleScript) > Sub(Script), Other(ModuleScript) }.
    // destinationParent must resolve Other even though it's a script, not a folder.
    const tree = (daemon as any).tree;
    tree.applyFullSnapshot([
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "gM", className: "ModuleScript", name: "Module", path: ["ReplicatedStorage", "Module"], parentGuid: "rs", source: "return {}" },
      { guid: "gSub", className: "Script", name: "Sub", path: ["ReplicatedStorage", "Module", "Sub"], parentGuid: "gM", source: "print(1)" },
      { guid: "gOther", className: "ModuleScript", name: "Other", path: ["ReplicatedStorage", "Other"], parentGuid: "rs", source: "return {}" },
    ]);

    (daemon as any).ipc.send = () => true;

    // Move Sub from under Module to under Other (a script, not a folder).
    (daemon as any).performInstanceMove(
      "gSub",
      ["ReplicatedStorage", "Module", "Sub"],
      ["ReplicatedStorage", "Other", "Sub"],
    );

    const module_ = tree.getNode("gM");
    const other = tree.getNode("gOther");
    const sub = tree.getNode("gSub");

    assert.deepStrictEqual(sub.path, ["ReplicatedStorage", "Other", "Sub"]);
    assert.strictEqual(
      sub.parent?.guid,
      "gOther",
      "parent link points at the script-class destination parent",
    );
    assert.ok(
      !module_.children.has("gSub"),
      "old script parent no longer lists Sub as a child",
    );
    assert.ok(
      other.children.has("gSub"),
      "new script parent lists Sub as a child",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("empty folder instances are preserved by cleanupDirectories", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();

    // Create an empty folder on disk
    const emptyFolderPath = path.join(tmp, "ReplicatedStorage", "MyFolder");
    fs.mkdirSync(emptyFolderPath, { recursive: true });

    // Snapshot contains an empty Folder instance at ReplicatedStorage/MyFolder
    const instances = [
      {
        guid: "r1",
        className: "Folder",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "f1",
        className: "Folder",
        name: "MyFolder",
        path: ["ReplicatedStorage", "MyFolder"],
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: instances,
    });

    // Verify the empty directory was NOT cleaned up
    assert.ok(
      fs.existsSync(emptyFolderPath),
      "empty Folder instance directory was preserved",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- Sourcemap staleness after external (filesystem) actions ---

test("sourcemap has no stale entries after a folder is renamed on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Parent(Folder) > S(Script)
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    const before = readSourcemap();
    assert.ok(
      findInSourcemap(before, ["ReplicatedStorage", "Parent"]),
      "sanity: initial sourcemap has the folder at its original path",
    );

    // Real rename preserves the directory inode.
    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const renamedDir = path.join(tmp, "ReplicatedStorage", "Renamed");
    const oldScript = path.join(parentDir, "S.server.luau");
    fs.renameSync(parentDir, renamedDir);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(parentDir);
    (daemon as any).handleDirAdd(renamedDir);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent"]),
      undefined,
      "no stale entry left at the old folder path",
    );

    const folderNode = findInSourcemap(after, ["ReplicatedStorage", "Renamed"]);
    assert.ok(folderNode, "folder entry exists at the new path");
    assert.strictEqual(folderNode.guid, "gP");

    const scriptNode = findInSourcemap(after, [
      "ReplicatedStorage",
      "Renamed",
      "S",
    ]);
    assert.ok(scriptNode, "descendant script entry exists at the new path");
    const newScriptPath = path.join(renamedDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(process.cwd(), scriptNode.filePaths[0]),
      path.resolve(newScriptPath),
      "descendant script's filePaths point at its new location, not the old one",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entries after a folder is moved to a different parent on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Foo(Folder) > S(Script); ServerStorage is the destination.
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ss",
        className: "ServerStorage",
        name: "ServerStorage",
        path: ["ServerStorage"],
        parentGuid: "root",
      },
      {
        guid: "gF",
        className: "Folder",
        name: "Foo",
        path: ["ReplicatedStorage", "Foo"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Foo", "S"],
        parentGuid: "gF",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Foo"]),
      "sanity: initial sourcemap has the folder under ReplicatedStorage",
    );

    const oldDir = path.join(tmp, "ReplicatedStorage", "Foo");
    const newDir = path.join(tmp, "ServerStorage", "Foo");
    const oldScript = path.join(oldDir, "S.server.luau");
    fs.mkdirSync(path.dirname(newDir), { recursive: true });
    fs.renameSync(oldDir, newDir);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleDirDelete(oldDir);
    (daemon as any).handleDirAdd(newDir);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Foo"]),
      undefined,
      "no stale entry left under the old parent",
    );

    const folderNode = findInSourcemap(after, ["ServerStorage", "Foo"]);
    assert.ok(folderNode, "folder entry exists under the new parent");
    assert.strictEqual(folderNode.guid, "gF");

    const scriptNode = findInSourcemap(after, ["ServerStorage", "Foo", "S"]);
    assert.ok(
      scriptNode,
      "descendant script entry exists under the new parent",
    );
    const newScriptPath = path.join(newDir, "S.server.luau");
    assert.strictEqual(
      path.resolve(process.cwd(), scriptNode.filePaths[0]),
      path.resolve(newScriptPath),
      "descendant script's filePaths point at its new location",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap prunes the entry when a folder is deleted on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gP",
        className: "Folder",
        name: "Parent",
        path: ["ReplicatedStorage", "Parent"],
        parentGuid: "rs",
      },
      {
        guid: "gS",
        className: "Script",
        name: "S",
        path: ["ReplicatedStorage", "Parent", "S"],
        parentGuid: "gP",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Parent"]),
      "sanity: initial sourcemap has the folder",
    );

    const parentDir = path.join(tmp, "ReplicatedStorage", "Parent");
    const script = path.join(parentDir, "S.server.luau");
    fs.rmSync(parentDir, { recursive: true, force: true });

    // Real ordering: the descendant script's unlink fires before the folder's.
    (daemon as any).handleFileDelete(script);
    (daemon as any).handleDirDelete(parentDir);

    // No matching add arrives — let the buffered deletes flush for real.
    await wait(650);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent"]),
      undefined,
      "folder entry pruned",
    );
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Parent", "S"]),
      undefined,
      "descendant script entry pruned too",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entry after a script is renamed on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Module"]),
      "sanity: initial sourcemap has the script",
    );

    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "ReplicatedStorage", "IGotRenamed.luau");
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "no stale entry left at the old name",
    );

    const node = findInSourcemap(after, ["ReplicatedStorage", "IGotRenamed"]);
    assert.ok(node, "entry exists at the new name");
    assert.strictEqual(node.guid, "gM");
    assert.strictEqual(
      path.resolve(process.cwd(), node.filePaths[0]),
      path.resolve(newScript),
      "filePaths point at the renamed file",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap has no stale entries after a script (with a nested descendant) is moved on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    // ReplicatedStorage > Module(ModuleScript) > Script1(Script, nested).
    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "ws",
        className: "Workspace",
        name: "Workspace",
        path: ["Workspace"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
      {
        guid: "gS1",
        className: "Script",
        name: "Script1",
        path: ["ReplicatedStorage", "Module", "Script1"],
        parentGuid: "gM",
        source: "print(1)",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    const before = readSourcemap();
    assert.ok(findInSourcemap(before, ["ReplicatedStorage", "Module"]));
    assert.ok(
      findInSourcemap(before, ["ReplicatedStorage", "Module", "Script1"]),
    );

    // Only the script FILE is moved (the sibling children folder is not
    // touched by the OS operation itself — the daemon has to relocate it).
    const oldScript = path.join(tmp, "ReplicatedStorage", "Module.luau");
    const newScript = path.join(tmp, "Workspace", "Module.luau");
    fs.mkdirSync(path.dirname(newScript), { recursive: true });
    fs.renameSync(oldScript, newScript);

    (daemon as any).handleFileDelete(oldScript);
    (daemon as any).handleFileAdd(
      newScript,
      fs.readFileSync(newScript, "utf8"),
    );

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "no stale entry left at the old location",
    );

    const moduleNode = findInSourcemap(after, ["Workspace", "Module"]);
    assert.ok(moduleNode, "script entry exists at the new location");
    assert.strictEqual(moduleNode.guid, "gM");
    assert.strictEqual(
      path.resolve(process.cwd(), moduleNode.filePaths[0]),
      path.resolve(newScript),
    );

    const nestedNode = findInSourcemap(after, [
      "Workspace",
      "Module",
      "Script1",
    ]);
    assert.ok(
      nestedNode,
      "nested descendant entry exists under the new location",
    );
    assert.strictEqual(nestedNode.guid, "gS1");
    const newNestedPath = path.join(
      tmp,
      "Workspace",
      "Module",
      "Script1.server.luau",
    );
    assert.strictEqual(
      path.resolve(process.cwd(), nestedNode.filePaths[0]),
      path.resolve(newNestedPath),
      "nested descendant's filePaths point at its relocated file, not the old one",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sourcemap prunes the entry when a script is deleted on disk", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevLiveFsSync = config.liveFsSync;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prevLiveFsSync, enabled: true };

    daemon = new SyncDaemon();
    const tree = (daemon as any).tree;

    tree.applyFullSnapshot([
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
      {
        guid: "gM",
        className: "ModuleScript",
        name: "Module",
        path: ["ReplicatedStorage", "Module"],
        parentGuid: "rs",
        source: "return {}",
      },
    ]);

    (daemon as any).fileWriter.writeTree(tree.getAllNodes());
    (daemon as any).recordInodes();
    (daemon as any).regenerateSourcemap();
    (daemon as any).ipc.send = () => true;

    assert.ok(
      findInSourcemap(readSourcemap(), ["ReplicatedStorage", "Module"]),
      "sanity: initial sourcemap has the script",
    );

    const scriptPath = path.join(tmp, "ReplicatedStorage", "Module.luau");
    fs.rmSync(scriptPath);
    (daemon as any).handleFileDelete(scriptPath);

    // No matching add arrives — let the buffered delete flush for real.
    await wait(650);

    const after = await readSettledSourcemap();
    assert.strictEqual(
      findInSourcemap(after, ["ReplicatedStorage", "Module"]),
      undefined,
      "script entry pruned",
    );
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.liveFsSync = prevLiveFsSync;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("live sync stamps _quack.placeId on the sourcemap and keeps it when an unsaved place connects", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    const snapshot = [
      {
        guid: "rs",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
        parentGuid: "root",
      },
    ];

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: snapshot,
      placeId: 123456789,
    });

    assert.strictEqual(readSourcemap()._quack?.placeId, 123456789);

    // Quack: an unsaved place (PlaceId 0) connecting to a stamped project is refused
    // (the daemon used to accept it and drop the stamp; with auto-connect, "File > New" would then
    // wipe the project). The stamp stays.
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: snapshot,
      placeId: 0,
    });

    assert.strictEqual(readSourcemap()._quack?.placeId, 123456789);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a burst of Studio changes produces one sourcemap write and one directory cleanup, and identical regens skip the write", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "rs",
          className: "ReplicatedStorage",
          name: "ReplicatedStorage",
          path: ["ReplicatedStorage"],
          parentGuid: "root",
        },
      ],
    });

    const generator = (daemon as any).sourcemapGenerator;
    let writes = 0;
    const originalWrite = generator.generateAndWrite.bind(generator);
    generator.generateAndWrite = (...args: any[]) => {
      writes++;
      return originalWrite(...args);
    };

    let cleanups = 0;
    const fileWriter = (daemon as any).fileWriter;
    const originalCleanup = fileWriter.cleanupEmptyDirectories.bind(fileWriter);
    fileWriter.cleanupEmptyDirectories = (...args: any[]) => {
      cleanups++;
      return originalCleanup(...args);
    };

    const messages = Array.from({ length: 50 }, (_, i) => ({
      type: "instanceUpdated",
      data: {
        guid: `f${i}`,
        className: "Folder",
        name: `F${i}`,
        path: ["ReplicatedStorage", `F${i}`],
        parentGuid: "rs",
      },
    }));
    (daemon as any).handleStudioMessage({ type: "batch", messages });

    const after = await readSettledSourcemap();
    assert.equal(writes, 1, "50 updates coalesce into one write");
    assert.equal(cleanups, 1, "50 updates share one directory walk");
    assert.ok(findInSourcemap(after, ["ReplicatedStorage", "F49"]));

    // Regenerating an unchanged tree leaves the file untouched
    const mtimeBefore = fs.statSync(config.sourcemapPath).mtimeMs;
    await wait(20);
    (daemon as any).regenerateSourcemap();
    assert.equal(fs.statSync(config.sourcemapPath).mtimeMs, mtimeBefore);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("same-name siblings stay separate in the sourcemap through duplicate, rename, and delete", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  const guidsAt = (sourcemap: any, name: string): string[] =>
    findInSourcemap(sourcemap, ["ReplicatedStorage"])
      .children.filter((c: any) => c.name === name)
      .map((c: any) => c.guid)
      .sort();

  const script = (guid: string, name: string) => ({
    guid,
    className: "ModuleScript",
    name,
    path: ["ReplicatedStorage", name],
    parentGuid: "rs",
    source: `return "${guid}"`,
  });

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    (daemon as any).ipc.send = () => true;

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        {
          guid: "rs",
          className: "ReplicatedStorage",
          name: "ReplicatedStorage",
          path: ["ReplicatedStorage"],
          parentGuid: "root",
        },
        script("a", "Mod"),
      ],
    });

    // Duplicating in Studio: new guid, identical name/class/path
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("b", "Mod"),
    });
    assert.deepEqual(guidsAt(await readSettledSourcemap(), "Mod"), ["a", "b"]);

    // Editing one copy doesn't merge or drop the other
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: script("a", "Mod"),
    });
    assert.deepEqual(guidsAt(await readSettledSourcemap(), "Mod"), ["a", "b"]);

    // Renaming one leaves the other in place
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("b", "Other"),
    });
    let after = await readSettledSourcemap();
    assert.deepEqual(guidsAt(after, "Mod"), ["a"]);
    assert.deepEqual(guidsAt(after, "Other"), ["b"]);

    // Deleting one of two same-name siblings keeps the survivor
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: script("c", "Mod"),
    });
    (daemon as any).handleStudioMessage({
      type: "deleted",
      data: { guid: "a" },
    });
    after = await readSettledSourcemap();
    assert.deepEqual(guidsAt(after, "Mod"), ["c"]);
    assert.deepEqual(guidsAt(after, "Other"), ["b"]);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isVersionCompatible only cares about major.minor", () => {
  assert.equal(isVersionCompatible("2.0.0", "2.0.3"), true);
  assert.equal(isVersionCompatible("2.0.0", "2.1.0"), false);
  assert.equal(isVersionCompatible("2.0.0", "3.0.0"), false);
});

test("a snapshot from a different place is refused before anything is written", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;

  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;

    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sent.push(msg);
      return true;
    };
    (daemon as any).ipc.sendError = (message: string) => {
      sent.push({ type: "error", message });
      return true;
    };

    const placeA = [
      { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
      { guid: "a1", className: "ModuleScript", name: "OnlyInA", path: ["ReplicatedStorage", "OnlyInA"], parentGuid: "rs", source: "return 'a'" },
    ];
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: placeA, placeId: 111 });
    const scriptA = path.join(tmp, "ReplicatedStorage", "OnlyInA.luau");
    assert.ok(fs.existsSync(scriptA));
    assert.strictEqual(readSourcemap()._quack?.placeId, 111);

    // Place B has none of A's scripts: accepting it would delete OnlyInA as an orphan
    const placeB = [
      { guid: "rs2", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
    ];
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: placeB, placeId: 222 });

    assert.ok(fs.existsSync(scriptA), "place B must not delete place A's files");
    assert.strictEqual(fs.readFileSync(scriptA, "utf8"), "return 'a'");
    assert.strictEqual(readSourcemap()._quack?.placeId, 111);
    // daemonBusy, the one refusal the plugin does not retry: a daemonDisconnect after the handshake
    // reads as a drop, and auto-connect came back twice a second for good (25/12/26)
    const refusals = sent.filter((m) => ["error", "daemonBusy", "daemonDisconnect"].includes(m.type));
    assert.deepEqual(refusals.map((m) => m.type), ["daemonBusy"]);
    assert.match(refusals[0].message, /syncs place 111, .* place 222 open/);
    assert.match(refusals[0].message, /Settings/, "says how to move the folder to the new place");

    // The same place reconnecting is still accepted
    sent.length = 0;
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", data: placeA, placeId: 111 });
    assert.ok(!sent.some((m) => m.type === "daemonBusy" || m.type === "daemonDisconnect"));
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
  }
});

async function withMergeDaemon(
  body: (ctx: {
    daemon: SyncDaemon;
    tmp: string;
    file: string;
    sent: any[];
    waitMerge: () => Promise<Record<string, unknown>>;
  }) => Promise<void>,
): Promise<void> {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sent.push(msg);
      return true;
    };
    // Real git merge-file; the analyzer finds nothing, so the text merge stands
    // Never this machine's config.json or AI CLIs: Claude is the one AI there
    daemon.mergeTools = {
      ...daemon.mergeTools,
      analyze: async () => [],
      settings: () => ({ ...config.merge, ai: true, provider: "" }),
      detect: async () => ({ claude: { installed: true, loggedIn: true }, codex: { installed: false, loggedIn: false } }),
    };
    let resolveMerge: (e: Record<string, unknown>) => void = () => {};
    daemon.onMergeDone = (_guid, entry) => resolveMerge(entry);
    const waitMerge = () => new Promise<Record<string, unknown>>((r) => (resolveMerge = r));

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "ss", className: "ServerStorage", name: "ServerStorage", path: ["ServerStorage"], parentGuid: "root" },
        { guid: "cfg", className: "ModuleScript", name: "Cfg", path: ["ServerStorage", "Cfg"], parentGuid: "ss", source: "local a = 1\nlocal b = 2\nlocal c = 3\n" },
      ],
    });
    const file = path.join(tmp, "sync", "ServerStorage", "Cfg.luau");
    await body({ daemon, tmp, file, sent, waitMerge });
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
  }
}

test("a Studio edit racing a disk edit is merged, and both sides get the merge", async () => {
  await withMergeDaemon(async ({ daemon, tmp, file, sent, waitMerge }) => {
    // The agent saved line a; Studio, still on the snapshot text, changed line c
    fs.writeFileSync(file, "local a = 100\nlocal b = 2\nlocal c = 3\n");
    const done = waitMerge();
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 2\nlocal c = 300\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    const entry = await done;

    const merged = "local a = 100\nlocal b = 2\nlocal c = 300\n";
    assert.equal(entry.method, "text");
    assert.equal(fs.readFileSync(file, "utf8"), merged);
    assert.deepEqual(sent.filter((m) => m.type === "patchScript"), [{ type: "patchScript", guid: "cfg", source: merged }]);
    const log = fs.readFileSync(path.join(tmp, ".quack", "merge-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(log.length, 1);
    assert.equal(log[0].file, "ServerStorage/Cfg.luau");
    // No temp file left behind by the atomic write
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes("quack-tmp")), []);
  });
});

test("a Studio edit made on top of the current disk text is written as before, no merge", async () => {
  await withMergeDaemon(async ({ daemon, tmp, file, sent }) => {
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 20\nlocal c = 3\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    assert.equal(fs.readFileSync(file, "utf8"), "local a = 1\nlocal b = 20\nlocal c = 3\n");
    assert.equal(sent.filter((m) => m.type === "patchScript").length, 0);
    assert.equal(fs.existsSync(path.join(tmp, ".quack")), false);
  });
});

test("a merge that cannot be checked clean keeps Studio and saves the agent's version", async () => {
  await withMergeDaemon(async ({ daemon, tmp, file, waitMerge }) => {
    daemon.mergeTools = {
      ...daemon.mergeTools,
      analyze: async (text) => (text.includes("300") && text.includes("100") ? ["new error"] : []),
      aiMerge: async () => "still bad 100 300",
    };
    fs.writeFileSync(file, "local a = 100\nlocal b = 2\nlocal c = 3\n");
    const done = waitMerge();
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 2\nlocal c = 300\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    const entry = await done;
    assert.equal(entry.method, "fallback");
    assert.equal(fs.readFileSync(file, "utf8"), "local a = 1\nlocal b = 2\nlocal c = 300\n");
    const saved = path.join(tmp, String(entry.agentVersion));
    assert.equal(fs.readFileSync(saved, "utf8"), "local a = 100\nlocal b = 2\nlocal c = 3\n");
  });
});

test("when Studio wins a line both sides changed, the agent's version is saved", async () => {
  await withMergeDaemon(async ({ daemon, tmp, file, waitMerge }) => {
    fs.writeFileSync(file, "local a = 1\nlocal b = 22\nlocal c = 3\n");
    const done = waitMerge();
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 99\nlocal c = 3\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    const entry = await done;
    assert.equal(entry.conflictingHunks, 1);
    assert.equal(fs.readFileSync(file, "utf8"), "local a = 1\nlocal b = 99\nlocal c = 3\n");
    assert.equal(fs.readFileSync(path.join(tmp, String(entry.agentVersion)), "utf8"), "local a = 1\nlocal b = 22\nlocal c = 3\n");
  });
});

test("Studio edited and reverted to the base while the disk moved: the disk edit stands", async () => {
  await withMergeDaemon(async ({ daemon, file, sent }) => {
    const agent = "local a = 100\nlocal b = 2\nlocal c = 3\n";
    fs.writeFileSync(file, agent);
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 2\nlocal c = 3\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    assert.equal(fs.readFileSync(file, "utf8"), agent);
    assert.deepEqual(sent.filter((m) => m.type === "patchScript"), [{ type: "patchScript", guid: "cfg", source: agent }]);
  });
});

test("a file deleted during the merge is not recreated from the stale input", async () => {
  await withMergeDaemon(async ({ daemon, file, waitMerge }) => {
    daemon.mergeTools = {
      ...daemon.mergeTools,
      analyze: async () => {
        fs.rmSync(file, { force: true });
        return [];
      },
    };
    fs.writeFileSync(file, "local a = 100\nlocal b = 2\nlocal c = 3\n");
    const done = waitMerge();
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 2\nlocal c = 300\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    const entry = await done;
    assert.equal(entry.method, "aborted");
    assert.equal(fs.existsSync(file), false);
  });
});

test("a failed merge backs up what the disk holds at that moment, not the merge's input", async () => {
  await withMergeDaemon(async ({ daemon, tmp, file, waitMerge }) => {
    daemon.mergeTools = {
      ...daemon.mergeTools,
      merge3: async () => {
        fs.writeFileSync(file, "local a = 777 -- saved during the merge\n");
        throw new Error("boom");
      },
    };
    fs.writeFileSync(file, "local a = 100\nlocal b = 2\nlocal c = 3\n");
    const done = waitMerge();
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript",
        source: "local a = 1\nlocal b = 2\nlocal c = 300\n",
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
      },
    });
    const entry = await done;
    assert.equal(entry.method, "error");
    const conflictsDir = path.join(tmp, ".quack", "conflicts", "ServerStorage");
    const saved = fs.readdirSync(conflictsDir).map((n) => fs.readFileSync(path.join(conflictsDir, n), "utf8")).sort();
    assert.deepEqual(saved, ["local a = 100\nlocal b = 2\nlocal c = 3\n", "local a = 777 -- saved during the merge\n"].sort());
  });
});

test("Studio closing the place does not end the daemon", async () => {
  await withMergeDaemon(async ({ daemon }) => {
    const realExit = process.exit;
    let exited = false;
    (process as any).exit = () => {
      exited = true;
    };
    try {
      (daemon as any).handleStudioMessage({ type: "clientDisconnect" });
      await wait(100);
      assert.equal(exited, false);
    } finally {
      process.exit = realExit;
    }
  });
});

test("after a refused place, that Studio's changes are ignored, batch entries included", async () => {
  await withMergeDaemon(async ({ daemon, file, tmp }) => {
    const before = fs.readFileSync(file, "utf8");
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", placeId: 999, data: [] });
    (daemon as any).handleStudioMessage({
      type: "batch",
      messages: [
        { type: "scriptChanged", data: { guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript", source: "return 'wrong place'\n" } },
        { type: "deleted", data: { guid: "cfg" } },
      ],
    });
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.ok(fs.existsSync(file));

    // The right place reconnecting is accepted and lifts the block
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "ss", className: "ServerStorage", name: "ServerStorage", path: ["ServerStorage"], parentGuid: "root" },
        { guid: "cfg", className: "ModuleScript", name: "Cfg", path: ["ServerStorage", "Cfg"], parentGuid: "ss", source: before },
      ],
    });
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: { guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript", source: "return 'right place'\n" },
    });
    assert.equal(fs.readFileSync(file, "utf8"), "return 'right place'\n");
    void tmp;
  });
});

test("a batch nested inside a batch is ignored, not recursed into", async () => {
  await withMergeDaemon(async ({ daemon, file }) => {
    const before = fs.readFileSync(file, "utf8");
    (daemon as any).handleStudioMessage({
      type: "batch",
      messages: [{ type: "batch", messages: [{ type: "scriptChanged", data: { guid: "cfg", path: ["ServerStorage", "Cfg"], className: "ModuleScript", source: "nested\n" } }] }],
    });
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});

test("a reconnect does not rewrite scripts that are already identical on disk", async () => {
  await withMergeDaemon(async ({ daemon, file }) => {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    const before = fs.statSync(file).mtimeMs;
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "ss", className: "ServerStorage", name: "ServerStorage", path: ["ServerStorage"], parentGuid: "root" },
        { guid: "cfg", className: "ModuleScript", name: "Cfg", path: ["ServerStorage", "Cfg"], parentGuid: "ss", source: fs.readFileSync(file, "utf8") },
      ],
    });
    assert.equal(fs.statSync(file).mtimeMs, before);
  });
});

test("renaming a folder whose scripts sit under Models and Parts sends one move and creates nothing", async () => {
  const tmp = makeTempDir();
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port, live: config.liveFsSync };
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prev.live, enabled: true };
    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sent.push(msg);
      return true;
    };
    (daemon as any).ipc.deleteInstance = (guid?: string, p?: string[]) => {
      sent.push({ type: "deleteInstance", guid, path: p });
      return true;
    };
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "k", className: "Folder", name: "K", path: ["ReplicatedStorage", "K"], parentGuid: "rs" },
        { guid: "a", className: "Model", name: "A", path: ["ReplicatedStorage", "K", "A"], parentGuid: "k" },
        { guid: "n", className: "Model", name: "Normal", path: ["ReplicatedStorage", "K", "A", "Normal"], parentGuid: "a" },
        { guid: "t", className: "Part", name: "Torso", path: ["ReplicatedStorage", "K", "A", "Normal", "Torso"], parentGuid: "n" },
        { guid: "c", className: "Model", name: "Chimera", path: ["ReplicatedStorage", "K", "A", "Normal", "Torso", "Chimera"], parentGuid: "t" },
        { guid: "s", className: "Script", name: "Script", path: ["ReplicatedStorage", "K", "A", "Normal", "Torso", "Chimera", "Script"], parentGuid: "c", source: "print(1)" },
      ],
    });
    await wait(300);
    sent.length = 0;

    fs.renameSync(path.join(tmp, "sync", "ReplicatedStorage", "K"), path.join(tmp, "sync", "ReplicatedStorage", "K2"));
    await wait(1500);

    const summary = sent.map((m) => `${m.type} ${m.guid ?? ""} ${(m.parentPath ?? m.path ?? []).join("/")} ${m.name ?? ""}`.trim());
    assert.deepEqual(sent.filter((m) => m.type === "createInstance"), [], summary.join("\n"));
    assert.deepEqual(sent.filter((m) => m.type === "deleteInstance"), [], summary.join("\n"));
    assert.equal(sent.filter((m) => m.type === "moveInstance").length >= 1, true, summary.join("\n"));
  } finally {
    await daemon?.stop();
    config.syncDir = prev.syncDir;
    config.sourcemapPath = prev.sourcemapPath;
    config.port = prev.port;
    config.liveFsSync = prev.live;
  }
});

test("renaming a folder creates nothing when the Models with scripts sit under one of several same-name siblings", async () => {
  // The Anime Astral copy: 9 UnionOperations named AuraCirculo side by side, one holding Models
  const tmp = makeTempDir();
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port, live: config.liveFsSync };
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prev.live, enabled: true };
    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => (sent.push(msg), true);
    (daemon as any).ipc.deleteInstance = (guid?: string, p?: string[]) => (sent.push({ type: "deleteInstance", guid, path: p }), true);
    const map = ["ServerStorage", "Map"];
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "ss", className: "ServerStorage", name: "ServerStorage", path: ["ServerStorage"], parentGuid: "root" },
        { guid: "map", className: "Folder", name: "Map", path: map, parentGuid: "ss" },
        { guid: "u1", className: "UnionOperation", name: "Aura", path: [...map, "Aura"], parentGuid: "map" },
        { guid: "u2", className: "UnionOperation", name: "Aura", path: [...map, "Aura"], parentGuid: "map" },
        { guid: "u3", className: "UnionOperation", name: "Aura", path: [...map, "Aura"], parentGuid: "map" },
        { guid: "levi", className: "Model", name: "Levi", path: [...map, "Aura", "Levi"], parentGuid: "u2" },
        { guid: "s1", className: "Script", name: "Script", path: [...map, "Aura", "Levi", "Script"], parentGuid: "levi", source: "print(1)" },
        { guid: "rig", className: "Model", name: "Rig", path: [...map, "Aura", "Rig"], parentGuid: "u2" },
        { guid: "s2", className: "Script", name: "Script", path: [...map, "Aura", "Rig", "Script"], parentGuid: "rig", source: "print(2)" },
      ],
    });
    await wait(300);
    sent.length = 0;

    fs.renameSync(path.join(tmp, "sync", "ServerStorage", "Map"), path.join(tmp, "sync", "ServerStorage", "Map2"));
    await wait(1500);

    const summary = sent.map((m) => `${m.type} ${m.guid ?? ""} ${(m.parentPath ?? m.path ?? []).join("/")} ${m.name ?? ""}`.trim());
    assert.deepEqual(sent.filter((m) => m.type === "createInstance"), [], summary.join("\n"));
    assert.deepEqual(sent.filter((m) => m.type === "deleteInstance"), [], summary.join("\n"));
    assert.equal(sent.filter((m) => m.type === "moveInstance").length >= 1, true, summary.join("\n"));
  } finally {
    await daemon?.stop();
    config.syncDir = prev.syncDir;
    config.sourcemapPath = prev.sourcemapPath;
    config.port = prev.port;
    config.liveFsSync = prev.live;
  }
});

test("instances that arrive before their parent are adopted when the parent arrives", async () => {
  await withMergeDaemon(async ({ daemon }) => {
    const ws = { guid: "ws", className: "Workspace", name: "Workspace", path: ["Workspace"], parentGuid: "root" };
    (daemon as any).handleStudioMessage({ type: "instanceUpdated", data: ws });
    const children = [];
    for (let i = 0; i < 300; i++) {
      children.push({ type: "instanceUpdated", data: { guid: `p${i}`, className: "Part", name: `P${i}`, path: ["Workspace", "Box", `P${i}`], parentGuid: "box" } });
    }
    // Children first, the parent folder last, in the same batch
    (daemon as any).handleStudioMessage({
      type: "batch",
      messages: [...children, { type: "instanceUpdated", data: { guid: "box", className: "Folder", name: "Box", path: ["Workspace", "Box"], parentGuid: "ws" } }],
    });
    const box = (daemon as any).tree.getNode("box");
    assert.equal(box.children.size, 300);
    assert.equal((daemon as any).tree.getNode("p7").parent, box);

    // Deleting the parent takes the adopted children with it
    (daemon as any).handleStudioMessage({ type: "deleted", data: { guid: "box" } });
    assert.equal((daemon as any).tree.getNode("p7"), undefined);
  });
});

test("a folder stamped by the Azul-era daemon (_azul) still refuses another place", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    // A sourcemap as folders synced before Quack 1.0 have it
    fs.writeFileSync(config.sourcemapPath, JSON.stringify({ name: "Game", className: "DataModel", children: [], _azul: { placeId: 111 } }));

    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => (sent.push(msg), true);
    (daemon as any).ipc.sendError = (message: string) => (sent.push({ type: "error", message }), true);
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 222,
      data: [{ guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" }],
    });
    assert.ok(sent.some((m) => m.type === "daemonBusy" && /place 111/.test(m.message)), JSON.stringify(sent));
  } finally {
    await daemon?.stop?.();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the 2.4 plugin from before Quack's own numbering is accepted by Quack 1.0, both ways", () => {
  assert.equal(isVersionCompatible("2.4.0", "1.0.0"), true);
  assert.equal(isVersionCompatible("1.0.3", "2.4.1"), true);
  assert.equal(isVersionCompatible("1.0.0", "1.0.9"), true);
  assert.equal(isVersionCompatible("2.3.0", "1.0.0"), false);
  assert.equal(isVersionCompatible("1.1.0", "2.4.0"), false);
});

test("a script's text changing does not rebuild the sourcemap; a rename does", async () => {
  // The sourcemap holds names, classes and files, never text: rebuilding it on every save held
  // the daemon ~0.5 s per edit on a 262k-instance place
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = tmp;
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    const d = daemon as any;
    d.handleStudioMessage({
      type: "fullSnapshot",
      data: [
        { guid: "r1", className: "Folder", name: "ReplicatedStorage", path: ["ReplicatedStorage"] },
        { guid: "s1", className: "ModuleScript", name: "Foo", path: ["ReplicatedStorage", "Foo"], source: "return 1" },
      ],
    });
    let rebuilds = 0;
    const original = d.regenerateSourcemap.bind(d);
    d.regenerateSourcemap = () => {
      rebuilds++;
      original();
    };
    const settle = () => new Promise((r) => setTimeout(r, 400));

    d.handleStudioMessage({ type: "scriptChanged", data: { guid: "s1", path: ["ReplicatedStorage", "Foo"], className: "ModuleScript", source: "return 2" } });
    d.handleStudioMessage({ type: "instanceUpdated", data: { guid: "s1", className: "ModuleScript", name: "Foo", path: ["ReplicatedStorage", "Foo"], parentGuid: "r1", source: "return 3" } });
    await settle();
    assert.equal(rebuilds, 0, "text-only changes rebuilt the sourcemap");
    assert.equal(fs.readFileSync(path.join(tmp, "ReplicatedStorage", "Foo.luau"), "utf8"), "return 3");

    d.handleStudioMessage({ type: "instanceUpdated", data: { guid: "s1", className: "ModuleScript", name: "Bar", path: ["ReplicatedStorage", "Bar"], parentGuid: "r1", source: "return 3" } });
    await settle();
    assert.equal(rebuilds, 1, "a rename rebuilds it");
    const sourcemap = fs.readFileSync(config.sourcemapPath, "utf8");
    assert.match(sourcemap, /"Bar"/);
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A project in a git repo: sync/ holds the scripts, .quack/ and the sourcemap sit beside it */
function changesProject(files: Record<string, string>): { root: string; sync: string } {
  const root = makeTempDir("quack-changes-");
  const sync = path.join(root, "sync");
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(sync, rel)), { recursive: true });
    fs.writeFileSync(path.join(sync, rel), text);
  }
  fs.writeFileSync(path.join(root, ".gitignore"), ".quack/\nsourcemap.json\n");
  gitIn(root, "init", "-q");
  gitIn(root, "config", "user.email", "test@example.com");
  gitIn(root, "config", "user.name", "Test");
  gitIn(root, "config", "core.autocrlf", "false");
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-q", "-m", "start");
  return { root, sync };
}

async function withChangesDaemon(root: string, sync: string, fn: (daemon: SyncDaemon) => Promise<void>): Promise<void> {
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port, orphans: config.deleteOrphansOnConnect };
  config.syncDir = sync;
  config.sourcemapPath = path.join(root, "sourcemap.json");
  config.port = 0;
  config.deleteOrphansOnConnect = false;
  const daemon = new SyncDaemon();
  try {
    await fn(daemon);
  } finally {
    await daemon.stop();
    config.syncDir = prev.syncDir;
    config.sourcemapPath = prev.sourcemapPath;
    config.port = prev.port;
    config.deleteOrphansOnConnect = prev.orphans;
  }
}

const changesOf = async (daemon: SyncDaemon, args: Record<string, unknown> = {}): Promise<any> => (daemon as any).studioTools.call("changes", args);
const byPath = (result: any) => Object.fromEntries(result.files.map((f: any) => [f.path, f]));

test("changes: Studio's writes are told from disk edits, kept across a daemon restart, and forgotten once committed", { timeout: 60000 }, async () => {
  const { root, sync } = changesProject({
    "ReplicatedStorage/Config.luau": "return { Speed = 10, Name = \"Bolt\" }\n",
    "ReplicatedStorage/Shop.luau": "return 1\n",
    "ReplicatedStorage/Draft.luau": "return 'a'\n",
    "ReplicatedStorage/Echo.luau": "return 'e'\n",
    "ReplicatedStorage/Layered.luau": "return 5\n",
    "ReplicatedStorage/Gone.luau": "return 0\n",
  });
  const file = (rel: string) => path.join(sync, ...rel.split("/"));
  const script = (guid: string, name: string, source: string) => ({ guid, className: "ModuleScript", name, parentGuid: "rs", path: ["ReplicatedStorage", name], source });
  const studioEdit = (daemon: SyncDaemon, guid: string, name: string, source: string) =>
    (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid, source, path: ["ReplicatedStorage", name], className: "ModuleScript" } });
  try {
    await withChangesDaemon(root, sync, async (daemon) => {
      (daemon as any).handleStudioMessage({
        type: "fullSnapshot",
        data: [
          { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", parentGuid: "root", path: ["ReplicatedStorage"] },
          script("c", "Config", "return { Speed = 10, Name = \"Bolt\" }\n"),
          script("s", "Shop", "return 1\n"),
          script("d", "Draft", "return 'a'\n"),
          script("e", "Echo", "return 'e'\n"),
          script("l", "Layered", "return 5\n"),
          script("g", "Gone", "return 0\n"),
        ],
      });
      // The snapshot matched the disk: nothing written, nothing changed
      assert.deepEqual((await changesOf(daemon)).files, []);

      studioEdit(daemon, "c", "Config", "return { Speed = 12, Name = \"Bolt\" }\n");
      studioEdit(daemon, "s", "Shop", "return 2\n");
      fs.writeFileSync(file("ReplicatedStorage/Shop.luau"), "return 3\n"); // edited on disk after Studio
      fs.writeFileSync(file("ReplicatedStorage/Draft.luau"), "return 'b'\n"); // an agent's edit only
      // A disk edit sent to Studio and echoed back with the same text: no write, so not Studio's
      fs.writeFileSync(file("ReplicatedStorage/Echo.luau"), "return 'f'\n");
      studioEdit(daemon, "e", "Echo", "return 'f'\n");
      // An agent's uncommitted edit, then the designer tunes the same script in Studio
      fs.writeFileSync(file("ReplicatedStorage/Layered.luau"), "return 5 + bonus\n");
      studioEdit(daemon, "l", "Layered", "return 6 + bonus\n");
      // A script made in Studio, and one removed there
      (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "n", source: "return {}\n", path: ["ReplicatedStorage", "Made"], className: "ModuleScript" } });
      (daemon as any).handleStudioMessage({ type: "deleted", data: { guid: "g" } });

      const result = await changesOf(daemon, { numbersOnly: true });
      assert.equal(result.git, true);
      assert.equal(result.syncDir, "sync");
      const files = byPath(result);
      assert.deepEqual(Object.keys(files).sort(), [
        "sync/ReplicatedStorage/Config.luau", "sync/ReplicatedStorage/Draft.luau", "sync/ReplicatedStorage/Echo.luau",
        "sync/ReplicatedStorage/Gone.luau", "sync/ReplicatedStorage/Layered.luau", "sync/ReplicatedStorage/Made.luau", "sync/ReplicatedStorage/Shop.luau",
      ]);
      const tuned = files["sync/ReplicatedStorage/Config.luau"];
      assert.deepEqual([tuned.origin, tuned.status, tuned.numbersOnly], ["studio", " M", true]);
      assert.equal(typeof tuned.writtenAt, "number");
      assert.deepEqual([files["sync/ReplicatedStorage/Shop.luau"].origin, files["sync/ReplicatedStorage/Shop.luau"].note], ["mixed", "changed on disk after Studio wrote it"]);
      assert.equal(files["sync/ReplicatedStorage/Draft.luau"].origin, "other");
      assert.equal(files["sync/ReplicatedStorage/Echo.luau"].origin, "other");
      assert.deepEqual([files["sync/ReplicatedStorage/Layered.luau"].origin, files["sync/ReplicatedStorage/Layered.luau"].note], ["mixed", "it already held another uncommitted edit when Studio began writing it"]);
      assert.deepEqual([files["sync/ReplicatedStorage/Made.luau"].origin, files["sync/ReplicatedStorage/Made.luau"].status, files["sync/ReplicatedStorage/Made.luau"].numbersOnly], ["studio", "??", false]);
      assert.deepEqual([files["sync/ReplicatedStorage/Gone.luau"].origin, files["sync/ReplicatedStorage/Gone.luau"].status, files["sync/ReplicatedStorage/Gone.luau"].note], ["studio", " D", "removed by Studio"]);
      assert.deepEqual([result.studio, result.mixed, result.other], [3, 2, 2]);

      // A Studio edit that is more than numbers
      studioEdit(daemon, "c", "Config", "return { Speed = 12, Name = \"Bolt\", Fly = true }\n");
      const code = byPath(await changesOf(daemon, { numbersOnly: true }))["sync/ReplicatedStorage/Config.luau"];
      assert.deepEqual([code.origin, code.numbersOnly, code.numbersNote], ["studio", false, "code changed"]);
      studioEdit(daemon, "c", "Config", "return { Speed = 12, Name = \"Bolt\" }\n");
    });

    // A new daemon on the same folder (a restart, a new hub) knows what Studio wrote, with no Studio
    await withChangesDaemon(root, sync, async (daemon) => {
      const files = byPath(await changesOf(daemon));
      assert.equal(files["sync/ReplicatedStorage/Config.luau"].origin, "studio");
      assert.equal(files["sync/ReplicatedStorage/Shop.luau"].origin, "mixed");
      assert.equal(files["sync/ReplicatedStorage/Made.luau"].origin, "studio");

      // Committed: forgotten
      gitIn(root, "add", "sync/ReplicatedStorage/Config.luau");
      gitIn(root, "commit", "-q", "-m", "balance");
      const after = await changesOf(daemon);
      assert.equal(byPath(after)["sync/ReplicatedStorage/Config.luau"], undefined);
    });
    const saved = JSON.parse(fs.readFileSync(path.join(root, ".quack", "studio-writes.json"), "utf8"));
    assert.equal(saved.files["ReplicatedStorage/Config.luau"], undefined, "a committed file is dropped from the record");
    assert.ok(saved.files["ReplicatedStorage/Made.luau"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("changes: balance lists Studio's numbers-only files, and commitBalance commits exactly those, leaving what is staged as it was", { timeout: 60000 }, async () => {
  const { root, sync } = changesProject({
    "ServerStorage/Waves.luau": "return { Hp = 100, Cost = \"1e30\" } -- the boss\n",
    "ServerStorage/Shop.luau": "return 1\n",
    "ServerStorage/Draft.luau": "return 1\n",
    "ServerStorage/Staged.luau": "return 's'\n",
    "ServerStorage/Code.luau": "return { Hp = 1 }\n",
    "ServerStorage/[odd] name.luau": "return 1\n",
  });
  const file = (rel: string) => path.join(sync, ...rel.split("/"));
  const names = ["Waves", "Shop", "Draft", "Staged", "Code", "[odd] name"];
  const edit = (daemon: SyncDaemon, name: string, source: string) =>
    (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: name, source, path: ["ServerStorage", name], className: "ModuleScript" } });
  try {
    await withChangesDaemon(root, sync, async (daemon) => {
      (daemon as any).handleStudioMessage({
        type: "fullSnapshot",
        data: [
          { guid: "ss", className: "ServerStorage", name: "ServerStorage", parentGuid: "root", path: ["ServerStorage"] },
          ...names.map((name) => ({ guid: name, className: "ModuleScript", name, parentGuid: "ss", path: ["ServerStorage", name], source: fs.readFileSync(file(`ServerStorage/${name}.luau`), "utf8") })),
        ],
      });
      // The balancer's: numbers (a BigNum string too) tuned in Studio; a glob character in a name
      edit(daemon, "Waves", "return { Hp = 120, Cost = \"2.5K\" } -- the boss\n");
      edit(daemon, "[odd] name", "return 2\n");
      // Studio's numbers, then the disk changed it: mixed, never the balancer's alone
      edit(daemon, "Shop", "return 2\n");
      fs.writeFileSync(file("ServerStorage/Shop.luau"), "return 3\n");
      // Numbers only, but edited on disk: someone's
      fs.writeFileSync(file("ServerStorage/Draft.luau"), "return 2\n");
      // Someone's edit, staged: stays staged and out of the commit
      fs.writeFileSync(file("ServerStorage/Staged.luau"), "return 't'\n");
      gitIn(root, "add", "sync/ServerStorage/Staged.luau");
      // Studio's, but more than numbers
      edit(daemon, "Code", "return { Hp = 1, Fly = true }\n");

      const listed = await changesOf(daemon, { balance: true });
      assert.deepEqual(listed.balance, ["sync/ServerStorage/Waves.luau", "sync/ServerStorage/[odd] name.luau"].sort());
      assert.equal(listed.committed, undefined, "listing commits nothing");
      assert.equal(gitIn(root, "rev-list", "--count", "HEAD").trim(), "1");

      const done = await changesOf(daemon, { commitBalance: true });
      const head = gitIn(root, "rev-parse", "HEAD").trim();
      assert.deepEqual([done.committed.sha, done.committed.files, done.committed.unjudged], [head, listed.balance, []]);
      assert.equal(gitIn(root, "log", "-1", "--format=%s").trim(), "Balance: values tuned in Studio");
      assert.deepEqual(gitIn(root, "show", "--name-only", "--format=", "HEAD").trim().split("\n").sort(), listed.balance);
      assert.equal(gitIn(root, "show", "HEAD:sync/ServerStorage/Waves.luau"), "return { Hp = 120, Cost = \"2.5K\" } -- the boss\n");
      assert.equal(gitIn(root, "diff", "--cached", "--name-only").trim(), "sync/ServerStorage/Staged.luau", "the staged edit is still staged");
      // The answer is the listing after the commit: the rest is still there, the balance is gone
      assert.deepEqual(done.balance, []);
      assert.deepEqual(done.files.map((f: any) => [f.path, f.origin]).sort(), [
        ["sync/ServerStorage/Code.luau", "studio"], ["sync/ServerStorage/Draft.luau", "other"],
        ["sync/ServerStorage/Shop.luau", "mixed"], ["sync/ServerStorage/Staged.luau", "other"],
      ]);

      // Nothing left: no commit
      const again = await changesOf(daemon, { commitBalance: true });
      assert.equal(again.committed, null);
      assert.equal(gitIn(root, "rev-parse", "HEAD").trim(), head);

      // Studio writes again between the judgement and the commit: the commit holds a text nobody
      // judged, and the answer names it
      edit(daemon, "Waves", "return { Hp = 150, Cost = \"2.5K\" } -- the boss\n");
      const raced = await commitBalance(sync, (daemon as any).studioWrites, { beforeCommit: () => edit(daemon, "Waves", "return { Hp = 150, Cost = \"2.5K\", Fly = true } -- the boss\n") });
      assert.ok(raced.git && raced.committed);
      assert.deepEqual(raced.committed.unjudged, ["sync/ServerStorage/Waves.luau"]);
      assert.match(changesText(raced), /changed again after it was judged/);

      // A commit git refuses says git's own reason (the repo's own hooks folder, whatever the
      // machine's global hooksPath says)
      gitIn(root, "config", "core.hooksPath", path.join(root, ".git", "hooks"));
      fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
      fs.writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho refused by the hook >&2\nexit 1\n", { mode: 0o755 });
      edit(daemon, "Waves", "return { Hp = 160, Cost = \"2.5K\", Fly = true } -- the boss\n");
      await assert.rejects(changesOf(daemon, { commitBalance: true }), /refused by the hook/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("changes: a designer tuning on after part of his work was committed stays Studio's; a sync folder out of git says so", { timeout: 60000 }, async () => {
  const { root, sync } = changesProject({ "ServerStorage/Waves.luau": "return { Hp = 100 }\n" });
  const edit = (daemon: SyncDaemon, source: string) =>
    (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "w", source, path: ["ServerStorage", "Waves"], className: "ModuleScript" } });
  try {
    await withChangesDaemon(root, sync, async (daemon) => {
      (daemon as any).handleStudioMessage({
        type: "fullSnapshot",
        data: [
          { guid: "ss", className: "ServerStorage", name: "ServerStorage", parentGuid: "root", path: ["ServerStorage"] },
          { guid: "w", className: "ModuleScript", name: "Waves", parentGuid: "ss", path: ["ServerStorage", "Waves"], source: "return { Hp = 100 }\n" },
        ],
      });
      edit(daemon, "return { Hp = 120 }\n");
      // Committed by a session that never asked `changes`: the record still holds the streak
      gitIn(root, "commit", "-q", "-am", "balance");
      edit(daemon, "return { Hp = 150 }\n");
      const waves = (await changesOf(daemon)).files[0];
      assert.deepEqual([waves.path, waves.origin], ["sync/ServerStorage/Waves.luau", "studio"]);

      // An agent's edit staged, then the disk put back to Studio's text: the index is not Studio's
      const wavesFile = path.join(sync, "ServerStorage", "Waves.luau");
      fs.writeFileSync(wavesFile, "return { Hp = 150, Boss = true }\n");
      gitIn(root, "add", "sync/ServerStorage/Waves.luau");
      fs.writeFileSync(wavesFile, "return { Hp = 150 }\n");
      const staged = (await changesOf(daemon)).files[0];
      assert.deepEqual([staged.status, staged.origin, staged.note], ["MM", "mixed", "a version staged in git differs from the one on disk"]);
      gitIn(root, "reset", "-q", "--", "sync/ServerStorage/Waves.luau");

      // The commit holds CRLF and Studio writes LF: still only numbers
      (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "t", source: "x\n", path: ["ServerStorage", "Text"], className: "ModuleScript" } });
      fs.writeFileSync(path.join(sync, "ServerStorage", "Text.luau"), "local s = [[a\r\nb]]\r\nreturn 1\r\n");
      gitIn(root, "add", "sync/ServerStorage/Text.luau");
      gitIn(root, "commit", "-q", "-m", "crlf");
      (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "t", source: "local s = [[a\nb]]\nreturn 2\n", path: ["ServerStorage", "Text"], className: "ModuleScript" } });
      const text = byPath(await changesOf(daemon, { numbersOnly: true }))["sync/ServerStorage/Text.luau"];
      assert.deepEqual([text.origin, text.numbersOnly], ["studio", true]);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const loose = makeTempDir("quack-nogit-");
  try {
    fs.mkdirSync(path.join(loose, "sync"));
    await withChangesDaemon(loose, path.join(loose, "sync"), async (daemon) => {
      const result = await changesOf(daemon);
      assert.equal(result.git, false);
      assert.match(result.note, /not in a git repository/);
    });
  } finally {
    fs.rmSync(loose, { recursive: true, force: true });
  }
});

test("changes: a merge is mixed until committed; a Studio write during the git call is not forgotten; a failed save is tried again", { timeout: 60000 }, async () => {
  const { root, sync } = changesProject({ "ServerStorage/Loot.luau": "return { Gold = 1 }\n" });
  const edit = (daemon: SyncDaemon, source: string) =>
    (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "l", source, path: ["ServerStorage", "Loot"], className: "ModuleScript" } });
  try {
    await withChangesDaemon(root, sync, async (daemon) => {
      (daemon as any).handleStudioMessage({
        type: "fullSnapshot",
        data: [
          { guid: "ss", className: "ServerStorage", name: "ServerStorage", parentGuid: "root", path: ["ServerStorage"] },
          { guid: "l", className: "ModuleScript", name: "Loot", parentGuid: "ss", path: ["ServerStorage", "Loot"], source: "return { Gold = 1 }\n" },
        ],
      });
      const writes: StudioWrites = (daemon as any).studioWrites;
      // What the daemon does after a merge lands: the written text is marked as both sides'
      edit(daemon, "return { Gold = 2 }\n");
      writes.markMerged("ServerStorage/Loot.luau", "return { Gold = 2 }\n");
      edit(daemon, "return { Gold = 3 }\n");
      assert.equal((await changesOf(daemon)).files[0].origin, "mixed");
      // The merge committed (by a session that never asked changes since): Studio's next tuning is Studio's
      gitIn(root, "commit", "-q", "-am", "merged");
      edit(daemon, "return { Gold = 4 }\n");
      assert.equal((await changesOf(daemon)).files[0].origin, "studio");

      // A commit in the middle of a long tuning session nobody asked `changes` about: the rest is
      // still Studio's (16 texts a streak lost the committed one)
      edit(daemon, "return { Gold = 5 }\n");
      gitIn(root, "commit", "-q", "-am", "mid-session");
      for (let n = 6; n < 40; n++) edit(daemon, `return { Gold = ${n} }\n`);
      assert.equal((await changesOf(daemon)).files[0].origin, "studio");
      gitIn(root, "commit", "-q", "-am", "session");

      // A merge, then more tuning than the streak keeps texts of: committed, the rest is Studio's
      STREAK_LIMIT.texts = 16;
      try {
        writes.markMerged("ServerStorage/Loot.luau", "return { Gold = 39 }\n");
        for (let n = 40; n < 65; n++) edit(daemon, `return { Gold = ${n} }\n`);
        assert.equal((await changesOf(daemon)).files[0].origin, "mixed");
        gitIn(root, "commit", "-q", "-am", "tuned");
        edit(daemon, "return { Gold = 65 }\n");
        assert.equal((await changesOf(daemon)).files[0].origin, "studio");
        gitIn(root, "commit", "-q", "-am", "tuned again");
      } finally {
        STREAK_LIMIT.texts = 1000;
      }

      // A file bigger than a pipe's chunk, read from git as it streams
      const big = (n: number) => `return {\n${Array.from({ length: 20000 }, (_, i) => `  Item${i} = ${i === 7 ? n : i},`).join("\n")}\n}\n`;
      edit(daemon, big(1));
      gitIn(root, "commit", "-q", "-am", "big");
      edit(daemon, big(2));
      const tuned = (await changesOf(daemon, { numbersOnly: true })).files[0];
      assert.deepEqual([tuned.origin, tuned.numbersOnly], ["studio", true]);

      // A link put where Studio's new file was, with the same text: not Studio's
      (daemon as any).handleStudioMessage({ type: "scriptChanged", data: { guid: "k", source: "return 'k'\n", path: ["ServerStorage", "Linked"], className: "ModuleScript" } });
      const linked = path.join(sync, "ServerStorage", "Linked.luau");
      fs.writeFileSync(path.join(root, "target.luau"), "return 'k'\n");
      fs.rmSync(linked);
      let linkMade = true;
      try {
        fs.symlinkSync(path.join(root, "target.luau"), linked);
      } catch {
        linkMade = false; // Windows without the right to make links: nothing to check
      }
      if (linkMade) {
        const link = byPath(await changesOf(daemon))["sync/ServerStorage/Linked.luau"];
        assert.deepEqual([link.origin, link.note], ["mixed", "a link now stands where Studio wrote a file"]);
      }

      // An entry written after the call took its look is kept, though git did not list it
      const seen = writes.snapshot();
      writes.record("ServerStorage/Late.luau", "return 1\n", undefined);
      assert.equal(writes.keepOnly(new Set(), seen), seen.size, "only the entries it saw go");
      assert.ok(writes.get("ServerStorage/Late.luau"));
    });

    // The save fails (its folder is a file), then works again: the entries are not lost
    const blocked = path.join(root, "blocked");
    fs.writeFileSync(blocked, "");
    const store = new StudioWrites(path.join(blocked, "studio-writes.json"));
    store.record("A.luau", "return 1\n", undefined);
    store.flush();
    fs.rmSync(blocked);
    store.flush();
    assert.ok(JSON.parse(fs.readFileSync(path.join(blocked, "studio-writes.json"), "utf8")).files["A.luau"]);

    // A record of the first build, whole sha256 texts, reads in the short form compared now
    const whole = "a".repeat(64);
    fs.writeFileSync(path.join(blocked, "old.json"), JSON.stringify({ version: 1, files: { "B.luau": { hash: "h", at: 1, streak: ["absent", whole], merged: whole } } }));
    const old = new StudioWrites(path.join(blocked, "old.json")).get("B.luau")!;
    assert.deepEqual([old.streak, old.merged], [["absent", "a".repeat(16)], "a".repeat(16)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-only rename in Studio keeps script files on disk (Windows NTFS)", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "f1", className: "Folder", name: "utils", path: ["ReplicatedStorage", "utils"], parentGuid: "rs" },
        { guid: "m1", className: "ModuleScript", name: "myMod", path: ["ReplicatedStorage", "utils", "myMod"], parentGuid: "f1", source: "return 1" },
      ],
    });
    // Case-only script rename
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: { guid: "m1", className: "ModuleScript", name: "MyMod", path: ["ReplicatedStorage", "utils", "MyMod"], parentGuid: "f1", source: "return 1" },
    });
    const renamedFile = path.join(config.syncDir, "ReplicatedStorage", "utils", "MyMod.luau");
    assert.ok(fs.existsSync(renamedFile), "script must still exist after case-only rename");
    assert.equal(fs.readFileSync(renamedFile, "utf8"), "return 1");
    // Case-only parent folder rename
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: { guid: "f1", className: "Folder", name: "Utils", path: ["ReplicatedStorage", "Utils"], parentGuid: "rs" },
    });
    const underRenamed = path.join(config.syncDir, "ReplicatedStorage", "Utils", "MyMod.luau");
    assert.ok(fs.existsSync(underRenamed), "script must still exist after parent folder case-only rename");
    assert.equal(fs.readFileSync(underRenamed, "utf8"), "return 1");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("FileWriter keeps disambiguated mapping during concurrent edit and sanitizes path separators", async () => {
  await withMergeDaemon(async ({ daemon, tmp, waitMerge }) => {
    const dir = path.join(tmp, "sync", "ReplicatedStorage");
    fs.mkdirSync(dir, { recursive: true });
    // Pre-existing legacy guid-suffixed disambiguated script
    const disambig = path.join(dir, "Twin__a1b2c3.luau");
    fs.writeFileSync(disambig, "local a = 1\nlocal b = 2\nlocal c = 3\n");
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      placeId: 1,
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "t1", className: "ModuleScript", name: "Twin", path: ["ReplicatedStorage", "Twin"], parentGuid: "rs", source: "return 'first'" },
        { guid: "t2", className: "ModuleScript", name: "Twin", path: ["ReplicatedStorage", "Twin"], parentGuid: "rs", source: "local a = 1\nlocal b = 2\nlocal c = 3\n" },
      ],
    });
    assert.equal((daemon as any).fileWriter.getMapping("t2")?.filePath, disambig);
    // Agent edits Twin__a1b2c3.luau on disk while Studio edits another line of the same script
    fs.writeFileSync(disambig, "local a = 10\nlocal b = 2\nlocal c = 3\n");
    (daemon as any).handleStudioMessage({
      type: "scriptChanged",
      data: {
        guid: "t2",
        className: "ModuleScript",
        path: ["ReplicatedStorage", "Twin"],
        base: "local a = 1\nlocal b = 2\nlocal c = 3\n",
        source: "local a = 1\nlocal b = 2\nlocal c = 30\n",
      },
    });
    await waitMerge();
    assert.ok(fs.existsSync(disambig), "disambiguated file must stay in place and merge instead of being deleted");
    assert.equal(fs.readFileSync(disambig, "utf8"), "local a = 10\nlocal b = 2\nlocal c = 30\n");

    // Path traversal / slash characters in instance names stay inside syncDir
    const writer = (daemon as any).fileWriter;
    assert.ok(!writer.sanitizeSegment("Attack/Defense").includes("/"));
    assert.ok(!writer.sanitizeSegment("a\\b").includes("\\"));
    assert.notEqual(writer.sanitizeSegment(".."), "..");
    assert.notEqual(writer.sanitizeSegment("."), ".");
  });
});

test("case-only sibling scripts on Windows are disambiguated instead of overwriting each other", async () => {
  if (process.platform !== "win32") return;
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "u1", className: "ModuleScript", name: "Utils", path: ["ReplicatedStorage", "Utils"], parentGuid: "rs", source: "return 'upper'" },
        { guid: "u2", className: "ModuleScript", name: "utils", path: ["ReplicatedStorage", "utils"], parentGuid: "rs", source: "return 'lower'" },
      ],
    });
    const m1 = (daemon as any).fileWriter.getMapping("u1")?.filePath;
    const m2 = (daemon as any).fileWriter.getMapping("u2")?.filePath;
    assert.ok(m1 && m2);
    assert.notEqual(m1.toLowerCase(), m2.toLowerCase(), "case-colliding siblings must not share one file on Windows");
    assert.equal(fs.readFileSync(m1, "utf8"), "return 'upper'");
    assert.equal(fs.readFileSync(m2, "utf8"), "return 'lower'");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanupOrphanFiles suppresses watcher echoes and preserves differently-cased live files on Windows", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  const prevOrphans = config.deleteOrphansOnConnect;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.deleteOrphansOnConnect = true;
    const dir = path.join(config.syncDir, "ReplicatedStorage");
    fs.mkdirSync(dir, { recursive: true });
    // Pre-existing lowercase filename with identical content to Studio's Utils
    const lowerFile = path.join(dir, "utils.luau");
    fs.writeFileSync(lowerFile, "return 'ok'");
    const orphanFile = path.join(dir, "Stale.luau");
    fs.writeFileSync(orphanFile, "return 'stale'");

    daemon = new SyncDaemon();
    const suppressed: Array<{ file: string; event: string }> = [];
    const origSuppress = (daemon as any).fileWatcher.suppressNextEvent.bind((daemon as any).fileWatcher);
    (daemon as any).fileWatcher.suppressNextEvent = (file: string, event: string) => {
      suppressed.push({ file: path.resolve(file), event });
      origSuppress(file, event);
    };

    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "u1", className: "ModuleScript", name: "Utils", path: ["ReplicatedStorage", "Utils"], parentGuid: "rs", source: "return 'ok'" },
      ],
    });

    assert.equal(fs.existsSync(orphanFile), false, "real orphan was deleted");
    assert.ok(suppressed.some((s) => s.event === "unlink" && s.file.toLowerCase() === path.resolve(orphanFile).toLowerCase()), "orphan removal suppresses watcher unlink echo");
    assert.ok((daemon as any).fileWriter.removedByDaemon(orphanFile), "orphan removal is remembered by fileWriter");
    if (process.platform === "win32") {
      assert.ok(fs.existsSync(lowerFile), "live script with different disk casing must not be deleted as an orphan");
    }
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    config.deleteOrphansOnConnect = prevOrphans;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleFileAdd for an already-mapped file with newer content forwards the edit, and moving into an untracked folder detaches from the old parent", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sent.push(msg);
      return true;
    };
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [
        { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" },
        { guid: "old", className: "Folder", name: "OldDir", path: ["ReplicatedStorage", "OldDir"], parentGuid: "rs" },
        { guid: "s1", className: "ModuleScript", name: "Foo", path: ["ReplicatedStorage", "OldDir", "Foo"], parentGuid: "old", source: "return 1" },
      ],
    });
    const oldFile = path.join(config.syncDir, "ReplicatedStorage", "OldDir", "Foo.luau");
    // External edit delivered as "add" while already mapped must patch Studio instead of being dropped
    sent.length = 0;
    (daemon as any).handleFileAdd(oldFile, "return 2");
    assert.ok(sent.some((m) => m.type === "patchScript" && m.guid === "s1" && m.source === "return 2"), JSON.stringify(sent));

    // Move Foo into a brand-new directory not yet in TreeManager, then delete OldDir
    const newDir = path.join(config.syncDir, "ReplicatedStorage", "NewDir");
    fs.mkdirSync(newDir, { recursive: true });
    const newFile = path.join(newDir, "Foo.luau");
    fs.renameSync(oldFile, newFile);
    (daemon as any).performInstanceMove("s1", ["ReplicatedStorage", "OldDir", "Foo"], ["ReplicatedStorage", "NewDir", "Foo"], "ModuleScript", "return 2");
    (daemon as any).handleStudioMessage({ type: "deleted", data: { guid: "old" } });
    assert.ok(fs.existsSync(newFile), "deleting OldDir must not cascade-delete Foo already moved to NewDir");
    assert.ok((daemon as any).tree.getNode("s1"), "moved script stays in tree after OldDir is deleted");
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stripScriptDisambiguationSuffix strips numeric __2/__10 and legacy guid suffixes", async () => {
  const { stripScriptDisambiguationSuffix } = await import("../util/scriptFile.js");
  assert.equal(stripScriptDisambiguationSuffix("Script__2"), "Script");
  assert.equal(stripScriptDisambiguationSuffix("Script__10"), "Script");
  assert.equal(stripScriptDisambiguationSuffix("Script__70742"), "Script");
  assert.equal(stripScriptDisambiguationSuffix("Script__a1b2c3"), "Script");
  assert.equal(stripScriptDisambiguationSuffix("Normal_Name"), "Normal_Name");
  // A word after the two underscores is the script's own name, not a suffix: the 6+ form is an
  // id (hexadecimal, with a digit in it)
  assert.equal(stripScriptDisambiguationSuffix("Script__{1b4e28ba-2fa1-11d2-883f-0016d3cca427}"), "Script");
  for (const own of ["Round__Manager", "Round__Manager2", "Shop__Config", "Type__facade", "UI__Client-Side"]) assert.equal(stripScriptDisambiguationSuffix(own), own);
});

test("handleInstanceUpdated does not overwrite a newer disk edit made before Studio answered createInstance", async () => {
  const tmp = makeTempDir();
  const prevSyncDir = config.syncDir;
  const prevSourcemapPath = config.sourcemapPath;
  const prevPort = config.port;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    const sent: any[] = [];
    (daemon as any).ipc.send = (msg: any) => {
      sent.push(msg);
      return true;
    };
    (daemon as any).handleStudioMessage({
      type: "fullSnapshot",
      data: [{ guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"], parentGuid: "root" }],
    });
    const file = path.join(config.syncDir, "ReplicatedStorage", "Fresh.luau");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "return 'v1'");
    (daemon as any).handleFileAdd(file, "return 'v1'");
    // Agent edits the file to v2 before Studio answers createInstance with v1
    fs.writeFileSync(file, "return 'v2'");
    sent.length = 0;
    (daemon as any).handleStudioMessage({
      type: "instanceUpdated",
      data: { guid: "fresh1", className: "ModuleScript", name: "Fresh", path: ["ReplicatedStorage", "Fresh"], parentGuid: "rs", source: "return 'v1'" },
    });
    assert.equal(fs.readFileSync(file, "utf8"), "return 'v2'", "newer disk edit must survive Studio's create reply");
    assert.ok(sent.some((m) => m.type === "patchScript" && m.guid === "fresh1" && m.source === "return 'v2'"), JSON.stringify(sent));
  } finally {
    await daemon?.stop();
    config.syncDir = prevSyncDir;
    config.sourcemapPath = prevSourcemapPath;
    config.port = prevPort;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a map being built writes the sourcemap once a second; a new script does not wait for it", async () => {
  const tmp = makeTempDir();
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port };
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    daemon = new SyncDaemon();
    const d = daemon as any;
    d.ipc.send = () => true;
    d.handleStudioMessage({
      type: "fullSnapshot",
      data: [{ guid: "ws", className: "Workspace", name: "Workspace", path: ["Workspace"], parentGuid: "root" }],
    });
    const writes: number[] = [];
    const write = d.sourcemapGenerator.generateAndWrite.bind(d.sourcemapGenerator);
    d.sourcemapGenerator.generateAndWrite = (...args: any[]) => {
      writes.push(performance.now());
      return write(...args);
    };
    const add = (name: string, className = "Part") =>
      d.handleStudioMessage({ type: "instanceUpdated", data: { guid: name, className, name, path: ["Workspace", name], parentGuid: "ws", ...(className === "Part" ? {} : { source: "return 1" }) } });
    const began = performance.now();
    for (let i = 0; performance.now() - began < 1500; i++) {
      add(`P${i}`);
      await wait(40);
    }
    assert.ok(writes.length >= 1 && writes.length <= 2, `${writes.length} writes in 1.5 s of building`);
    await wait(2200);
    const last = writes.length;
    add("Late");
    await wait(300);
    assert.equal(writes.length, last + 1, "after a pause, a Part is written at once");
    add("Another");
    add("Code", "ModuleScript");
    await wait(300);
    assert.equal(writes.length, last + 2, "a script brings the pending write forward");
    const map = readSourcemap();
    assert.ok(findInSourcemap(map, ["Workspace", "Code"]) && findInSourcemap(map, ["Workspace", "Another"]));
  } finally {
    await daemon?.stop();
    Object.assign(config, prev);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
