import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TreeManager } from "../fs/treeManager.js";
import type { FileMapping } from "../fs/fileWriter.js";
import type { InstanceData } from "../ipc/messages.js";
import { SourcemapGenerator } from "../sourcemap/generator.js";

/**
 * The sourcemap's text is kept per subtree and only the changed part is made again. Whatever the
 * tree goes through, the file must say what a sourcemap made from nothing says.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-sourcemap-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** A repeatable random: a failure names its seed */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const seed of [1, 2, 3, 4]) {
  test(`the sourcemap kept in pieces says what a new one says, after any change (seed ${seed})`, () => {
    const rnd = random(seed);
    const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)];
    const file = path.join(dir, `random-${seed}.json`);
    const tree = new TreeManager();
    const mappings = new Map<string, FileMapping>();
    const kept = new SourcemapGenerator();
    kept.setPlaceId(42);
    let made = 0;
    const names = ["Part", "Model", 'Quote "x"', "Ação", "a\\b", "Line\nbreak", "Wall"];
    const instance = (parent: { guid: string; path: string[] }, className = pick(["Part", "Model", "Folder", "ModuleScript"])): InstanceData => {
      const name = pick(names) + (rnd() < 0.5 ? made : "");
      return { guid: `g${++made}`, className, name, parentGuid: parent.guid, path: [...parent.path, name] };
    };
    const map = (data: InstanceData) => {
      if (data.className === "ModuleScript") mappings.set(data.guid, { guid: data.guid, className: data.className, filePath: path.resolve("sync", ...data.path.map((p) => p.replace(/\W/g, "_"))) + ".luau" });
    };
    const snapshot: InstanceData[] = ["Workspace", "ServerStorage"].map((name) => ({ guid: name, className: name, name, parentGuid: "root", path: [name] }));
    // Large enough for pieces inside pieces, with wide and deep parts
    for (let i = 0; i < 6000; i++) snapshot.push(instance(rnd() < 0.5 ? snapshot[Math.max(0, snapshot.length - 1 - Math.floor(rnd() * 6))] : pick(snapshot)));
    snapshot.forEach(map);
    tree.applyFullSnapshot(snapshot);

    const check = (what: string) => {
      kept.generateAndWrite(tree.getAllNodes(), mappings, file);
      const whole = new SourcemapGenerator().generate(tree.getAllNodes(), mappings);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), JSON.parse(JSON.stringify({ ...whole, _quack: { placeId: 42 } })), what);
    };
    check("the first write");

    for (let step = 0; step < 60; step++) {
      const nodes = [...tree.getAllNodes().values()].filter((n) => n.path.length > 1);
      const node = pick(nodes);
      const as = (change: Partial<InstanceData>): InstanceData => ({ guid: node.guid, className: node.className, name: node.name, parentGuid: node.parentGuid ?? null, path: node.path, ...change });
      const kind = pick(["add", "delete", "rename", "move", "class", "file", "unmapped", "orphan", "loop"]);
      if (kind === "add") {
        const data = instance(node);
        map(data);
        tree.updateInstance(data);
      } else if (kind === "delete") {
        tree.deleteInstance(node.guid);
        for (const guid of [...mappings.keys()]) if (!tree.getNode(guid)) mappings.delete(guid);
      } else if (kind === "rename") {
        const name = `${pick(names)}-${step}`;
        tree.updateInstance(as({ name, path: [...node.path.slice(0, -1), name] }));
      } else if (kind === "move") {
        const parent = pick(nodes);
        tree.updateInstance(as({ parentGuid: parent.guid, path: [...parent.path, node.name] }));
      } else if (kind === "class") {
        tree.updateInstance(as({ className: pick(["Script", "MeshPart", "Folder"]) }));
      } else if (kind === "file") {
        // the file alone moves: no change of the tree's says so
        const mapping = mappings.get(pick([...mappings.keys()]));
        if (mapping) mappings.set(mapping.guid, { ...mapping, filePath: `${mapping.filePath}-${step}.luau` });
      } else if (kind === "unmapped") {
        mappings.delete(pick([...mappings.keys()]));
      } else if (kind === "orphan") {
        // a child before its parent, as a batch can list them
        const parent = instance(node, "Model");
        tree.updateInstance(instance(parent, "Part"));
        kept.generateAndWrite(tree.getAllNodes(), mappings, file);
        tree.updateInstance(parent);
      } else {
        // refused by the tree: a node inside itself
        const inside = [...node.children.values()][0];
        if (inside) tree.updateInstance(as({ parentGuid: inside.guid, path: [...inside.path, node.name] }));
      }
      check(`step ${step}: ${kind} of ${node.path.join("/")}`);
    }
  });
}

test("the same tree again writes nothing, and a file changed by someone else is written again", () => {
  const file = path.join(dir, "same.json");
  const tree = new TreeManager();
  tree.applyFullSnapshot([
    { guid: "w", className: "Workspace", name: "Workspace", parentGuid: "root", path: ["Workspace"] },
    { guid: "p", className: "Part", name: "Part", parentGuid: "w", path: ["Workspace", "Part"] },
  ]);
  const generator = new SourcemapGenerator();
  const write = () => generator.generateAndWrite(tree.getAllNodes(), new Map(), file);
  write();
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const before = fs.statSync(file).mtimeMs;
  write();
  write();
  assert.equal(fs.statSync(file).mtimeMs, before, "nothing changed: the file is left alone");
  fs.writeFileSync(file, "{}");
  write();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).children[0].children[0].name, "Part");
});
