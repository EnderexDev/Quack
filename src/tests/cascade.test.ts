import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SyncDaemon } from "../index.js";
import { config } from "../config.js";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Inst {
  guid: string;
  className: string;
  name: string;
  parent?: string;
  children: string[];
  source?: string;
}

const SCRIPT = new Set(["Script", "LocalScript", "ModuleScript"]);

/**
 * Studio as the plugin's SyncSession behaves: it creates, moves and deletes what the daemon asks
 * for with the plugin's own rules (createInstance reuses a child only of the same class, a delete
 * by path keeps a container that holds instances with no file) and reports back what it did.
 */
class FakeStudio {
  public nodes = new Map<string, Inst>();
  public received: any[] = [];
  public destroyed: { guid: string; path: string; count: number; by: string }[] = [];
  private seq = 0;
  constructor(private daemon: any) {}

  public pathOf(guid: string): string[] {
    const out: string[] = [];
    let current = this.nodes.get(guid);
    while (current) {
      out.unshift(current.name);
      current = current.parent ? this.nodes.get(current.parent) : undefined;
    }
    return out;
  }

  private data(inst: Inst) {
    return { guid: inst.guid, className: inst.className, name: inst.name, path: this.pathOf(inst.guid), parentGuid: inst.parent ?? "root", source: inst.source };
  }

  public seed(guid: string, className: string, name: string, parent?: string, source?: string): Inst {
    const inst: Inst = { guid, className, name, parent, children: [], source };
    this.nodes.set(guid, inst);
    if (parent) this.nodes.get(parent)!.children.push(guid);
    return inst;
  }

  public snapshot(): any[] {
    return [...this.nodes.values()].map((inst) => this.data(inst));
  }

  /** Someone makes an instance in Studio (an import, Instance.new) */
  public add(guid: string, className: string, name: string, parent: string, source?: string): void {
    this.daemon.handleStudioMessage({ type: "instanceUpdated", data: this.data(this.seed(guid, className, name, parent, source)) });
  }

  public count(guid: string): number {
    const inst = this.nodes.get(guid);
    if (!inst) return 0;
    return 1 + inst.children.reduce((sum, child) => sum + this.count(child), 0);
  }

  private drop(guid: string): void {
    const inst = this.nodes.get(guid);
    if (!inst) return;
    for (const child of [...inst.children]) this.drop(child);
    this.nodes.delete(guid);
  }

  private remove(guid: string, by: string): void {
    const inst = this.nodes.get(guid);
    if (!inst) return;
    this.destroyed.push({ guid, path: this.pathOf(guid).join("/"), count: this.count(guid), by });
    if (inst.parent) {
      const siblings = this.nodes.get(inst.parent)!.children;
      siblings.splice(siblings.indexOf(guid), 1);
    }
    this.drop(guid);
  }

  /** Someone destroys an instance in Studio */
  public destroy(guid: string): void {
    this.remove(guid, "user");
    this.daemon.handleStudioMessage({ type: "deleted", data: { guid } });
  }

  /** Someone reparents or renames an instance in Studio */
  public move(guid: string, parent: string, name?: string): void {
    const inst = this.nodes.get(guid)!;
    if (inst.parent) {
      const siblings = this.nodes.get(inst.parent)!.children;
      siblings.splice(siblings.indexOf(guid), 1);
    }
    inst.parent = parent;
    this.nodes.get(parent)!.children.push(guid);
    if (name) inst.name = name;
    this.daemon.handleStudioMessage({ type: "instanceUpdated", data: this.data(inst) });
  }

  private child(parent: string | undefined, name: string): Inst | undefined {
    const ids = parent ? this.nodes.get(parent)!.children : [...this.nodes.values()].filter((n) => !n.parent).map((n) => n.guid);
    for (const id of ids) {
      const inst = this.nodes.get(id)!;
      if (inst.name === name) return inst;
    }
    return undefined;
  }

  private getOrCreatePath(segments: string[]): Inst {
    let current: Inst | undefined;
    for (const segment of segments) {
      let next = this.child(current?.guid, segment);
      if (!next) next = this.seed(`made${++this.seq}`, "Folder", segment, current?.guid);
      current = next;
    }
    return current!;
  }

  public receive(message: any): boolean {
    this.received.push(message);
    setImmediate(() => this.process(message));
    return true;
  }

  private process(message: any): void {
    if (message.type === "createInstance") {
      const parent = this.getOrCreatePath(message.parentPath ?? []);
      const existing = this.child(parent.guid, message.name);
      const inst = existing && existing.className === message.className
        ? existing
        : this.seed(`made${++this.seq}`, message.className, message.name, parent.guid, message.source);
      this.daemon.handleStudioMessage({ type: "instanceUpdated", data: this.data(inst) });
    } else if (message.type === "deleteInstance") {
      let target = message.guid ? this.nodes.get(message.guid) : undefined;
      const byGuid = Boolean(target);
      if (!target && Array.isArray(message.path)) {
        let current: Inst | undefined;
        let resolved = true;
        for (const segment of message.path) {
          const next = this.child(current?.guid, segment);
          if (!next) {
            resolved = false;
            break;
          }
          current = next;
        }
        if (resolved) target = current;
      }
      if (!target) return;
      if (!byGuid && !SCRIPT.has(target.className)) {
        const queue = [target];
        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current.className !== "Folder" && !SCRIPT.has(current.className)) return; // kept
          for (const child of current.children) queue.push(this.nodes.get(child)!);
        }
      }
      if (!target.parent) return; // a service
      // Outbound is suppressed while the plugin destroys: no "deleted" goes back
      this.remove(target.guid, byGuid ? "daemon-guid" : "daemon-path");
    } else if (message.type === "moveInstance") {
      const inst = this.nodes.get(message.guid);
      if (!inst || !inst.parent) return;
      const parent = this.getOrCreatePath(message.parentPath ?? []);
      const siblings = this.nodes.get(inst.parent)!.children;
      siblings.splice(siblings.indexOf(inst.guid), 1);
      inst.parent = parent.guid;
      parent.children.push(inst.guid);
      if (message.name) inst.name = message.name;
      this.daemon.handleStudioMessage({ type: "instanceUpdated", data: this.data(inst) });
    }
  }
}

async function withStudio(seed: (studio: FakeStudio) => void, body: (studio: FakeStudio, daemon: any) => Promise<void>): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quack-test-"));
  const prev = { syncDir: config.syncDir, sourcemapPath: config.sourcemapPath, port: config.port, live: config.liveFsSync };
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, "sync");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    config.liveFsSync = { ...prev.live, enabled: true };
    daemon = new SyncDaemon();
    const studio = new FakeStudio(daemon);
    (daemon as any).ipc.send = (message: any) => studio.receive(message);
    seed(studio);
    (daemon as any).handleStudioMessage({ type: "fullSnapshot", placeId: 1, data: studio.snapshot() });
    await wait(400);
    studio.received.length = 0;
    await body(studio, daemon);
  } finally {
    try {
      await daemon?.stop();
    } finally {
      config.syncDir = prev.syncDir;
      config.sourcemapPath = prev.sourcemapPath;
      config.port = prev.port;
      config.liveFsSync = prev.live;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

/** Anime Astral, 28/11/26: World 29 as it was, a Folder of Models and Parts with no script */
function world29(studio: FakeStudio): void {
  studio.seed("ws", "Workspace", "Workspace");
  studio.seed("ss", "ServerStorage", "ServerStorage");
  studio.seed("wst", "Folder", "WorldStorage", "ss");
  studio.seed("w29", "Folder", "29", "wst");
  studio.seed("map", "Folder", "Map", "w29");
  studio.seed("kits", "Folder", "StationKits", "map");
  studio.seed("frieren", "Model", "FrierenMap", "map");
  for (let i = 0; i < 20; i++) studio.seed(`rock${i}`, "MeshPart", "Rock", "frieren");
  studio.seed("barrier", "Model", "InvBarrier", "map");
  studio.seed("wall", "Part", "Wall", "barrier");
}

/** The imported arena: a Model whose only scripts are four stubs under Cloud.Model */
function importArena(studio: FakeStudio): void {
  studio.add("wb", "Model", "WorldBoss", "ss");
  studio.add("floor", "Part", "Floor", "wb");
  studio.add("cloud", "Model", "Cloud", "wb");
  for (let i = 1; i <= 4; i++) {
    studio.add(`cm${i}`, "Model", "Model", "cloud");
    studio.add(`mesh${i}`, "MeshPart", "Puff", `cm${i}`);
    studio.add(`s${i}`, "Script", "Script", `cm${i}`, "-- stub");
  }
}

const tree = (root: string): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      out.push(path.relative(root, full).split(path.sep).join("/") + (entry.isDirectory() ? "/" : ""));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out.sort();
};

const structural = (studio: FakeStudio) =>
  studio.received
    .filter((m) => m.type === "deleteInstance" || m.type === "createInstance" || m.type === "moveInstance")
    .map((m) => `${m.type} ${m.guid ?? ""} ${[...(m.parentPath ?? m.path ?? []), m.name ?? ""].filter(Boolean).join("/")}`.replace(/\s+/g, " ").trim());

const bySync = (studio: FakeStudio) => studio.destroyed.filter((d) => d.by !== "user");

// Anime Astral, 28/11/26, 20:20 to 20:23 UTC, call by call. That day ServerStorage.WorldStorage.29
// (3031 instances, no script) was destroyed in Studio seconds after the arena left it. This is
// the same sequence against this daemon and its watcher: it asks Studio for nothing.
test("scripts imported inside a Model and deleted in Studio, then the Model renamed and moved: the sync creates and destroys nothing", { timeout: 60000 }, async () => {
  await withStudio(world29, async (studio, daemon) => {
    const before = studio.count("w29");
    importArena(studio);
    await wait(1500);
    const cloudModel = path.join(config.syncDir, "ServerStorage", "WorldBoss", "Cloud", "Model");
    assert.equal(fs.existsSync(path.join(cloudModel, "Script.server.luau")), true, tree(config.syncDir).join("\n"));

    // 20:20:47 the four stubs are destroyed in Studio: their files go, the Models' folders stay
    for (let i = 1; i <= 4; i++) studio.destroy(`s${i}`);
    await wait(1500);
    assert.deepEqual(tree(config.syncDir), ["ServerStorage/", "ServerStorage/WorldBoss/", "ServerStorage/WorldBoss/Cloud/", "ServerStorage/WorldBoss/Cloud/Model/"]);
    // A rescan after lost events announces those folders again, long after their suppression
    for (const dir of [path.dirname(path.dirname(cloudModel)), path.dirname(cloudModel), cloudModel]) daemon.handleDirAdd(dir);
    await wait(1000);
    assert.deepEqual(structural(studio), [], "an empty folder of a live Model asks for no Folder");

    // 20:21:40 renamed; 20:22:46 into the world's Map; 20:23:04 into Workspace
    studio.move("wb", "ss", "WorldBoss_W29Import");
    await wait(2000);
    studio.move("wb", "map", "WorldBoss");
    await wait(2000);
    studio.move("wb", "ws");
    await wait(3000);

    assert.deepEqual(bySync(studio), [], "the sync destroyed instances");
    assert.equal(studio.count("w29"), before, "World 29 is whole");
    assert.equal(studio.count("wb"), 1 + 1 + 1 + 4 * 2, "the arena is whole, minus its four scripts");
    assert.deepEqual(structural(studio), [], "the sync asked Studio for nothing");
    assert.deepEqual(tree(config.syncDir).filter((p) => p.includes("WorldBoss") || p.includes("WorldStorage")), [], "no folder is left for the arena or made for the world");
  });
});

/** A kit: a Model whose only script sits beside its Parts; and a Folder of both kinds */
function kits(studio: FakeStudio): void {
  studio.seed("ss", "ServerStorage", "ServerStorage");
  studio.seed("world", "Folder", "World", "ss");
  studio.seed("rig", "Model", "Rig", "world");
  for (let i = 0; i < 5; i++) studio.seed(`bone${i}`, "MeshPart", "Bone", "rig");
  studio.seed("rigScript", "Script", "Animate", "rig", "print(1)");
  studio.seed("other", "Model", "Other", "world");
  studio.seed("otherPart", "Part", "Base", "other");
  studio.seed("otherScript", "Script", "Spin", "other", "print(2)");
  studio.seed("mod", "ModuleScript", "Config", "world", "return {}");
}

test("git rm of a Model's only script: the script leaves Studio, the Model and its Parts stay", { timeout: 60000 }, async () => {
  await withStudio(kits, async (studio) => {
    const rigDir = path.join(config.syncDir, "ServerStorage", "World", "Rig");
    assert.equal(fs.existsSync(path.join(rigDir, "Animate.server.luau")), true, tree(config.syncDir).join("\n"));

    // git removes the file, then the folder it left empty
    fs.rmSync(path.join(rigDir, "Animate.server.luau"));
    fs.rmdirSync(rigDir);
    await wait(3000);

    assert.deepEqual(studio.destroyed.map((d) => d.path), ["ServerStorage/World/Rig/Animate"]);
    assert.equal(studio.count("rig"), 6, "the Model keeps its five Parts");
    // The copy not touched came back unchanged
    assert.equal(studio.count("other"), 3);
    assert.equal(fs.existsSync(path.join(config.syncDir, "ServerStorage", "World", "Other", "Spin.server.luau")), true);
  });
});

test("a folder with scripts removed on disk: its scripts leave Studio, every instance the disk never held stays", { timeout: 60000 }, async () => {
  await withStudio(kits, async (studio) => {
    fs.rmSync(path.join(config.syncDir, "ServerStorage", "World"), { recursive: true, force: true });
    await wait(3500);

    assert.deepEqual(studio.destroyed.map((d) => d.path).sort(), ["ServerStorage/World/Config", "ServerStorage/World/Other/Spin", "ServerStorage/World/Rig/Animate"]);
    assert.deepEqual(studio.destroyed.map((d) => d.count), [1, 1, 1], "one instance each: the scripts, nothing above them");
    assert.equal(studio.count("world"), 1 + 6 + 2, "the Folder, both Models and their Parts stay");
  });
});

test("an empty folder of a live Model removed on disk destroys nothing", { timeout: 60000 }, async () => {
  await withStudio(kits, async (studio) => {
    // The Model's only script is deleted in Studio: its file goes, its folder stays, empty
    studio.destroy("rigScript");
    await wait(1500);
    const rigDir = path.join(config.syncDir, "ServerStorage", "World", "Rig");
    assert.equal(fs.existsSync(rigDir), true, "the live Model's folder is kept");
    assert.deepEqual(fs.readdirSync(rigDir), []);
    studio.destroyed.length = 0;

    fs.rmdirSync(rigDir);
    await wait(3000);

    assert.deepEqual(studio.destroyed, []);
    assert.equal(studio.count("rig"), 6);
    assert.deepEqual(structural(studio), []);
  });
});
