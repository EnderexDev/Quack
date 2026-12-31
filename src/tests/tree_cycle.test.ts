import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

/**
 * An update that puts a node inside its own subtree (Exxo place, 12/12/26: a rig's guid came back
 * as a Vector3Value under that rig's accessory Handle). Before the fix the tree linked the loop and
 * recalculateChildPaths went round it forever, holding the daemon at 100% CPU. The scenario runs
 * in a worker: a loop like that cannot be interrupted by a test timeout, only by terminating it.
 */
const treeUrl = new URL("../fs/treeManager.js", import.meta.url).href;

function runInWorker(scenario: string, limitMs = 5000): Promise<any> {
  const code = `
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.treeUrl).then(async ({ TreeManager }) => {
      const tree = new TreeManager();
      const result = await (async () => { ${scenario} })();
      parentPort.postMessage({ done: true, result });
    }).catch((error) => parentPort.postMessage({ done: false, error: String(error && error.stack || error) }));
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData: { treeUrl } });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error(`the tree did not finish within ${limitMs} ms (a parent loop)`));
    }, limitMs);
    worker.once("message", (message) => {
      clearTimeout(timer);
      void worker.terminate();
      if (message.done) resolve(message.result);
      else reject(new Error(message.error));
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const snapshot = `
  const W = ["Workspace"];
  const S = [...W, "Silica"];
  const A = [...S, "Bows"];
  const H = [...A, "Handle"];
  tree.applyFullSnapshot([
    { guid: "w", className: "Workspace", name: "Workspace", path: W },
    { guid: "s", className: "Model", name: "Silica", path: S, parentGuid: "w" },
    { guid: "a", className: "Accessory", name: "Bows", path: A, parentGuid: "s" },
    { guid: "h", className: "MeshPart", name: "Handle", path: H, parentGuid: "a" },
    { guid: "v", className: "Vector3Value", name: "OriginalSize", path: [...H, "OriginalSize"], parentGuid: "h" },
  ]);
`;

test("an update that puts a node inside its own subtree is refused, and the tree asks for a resync", async () => {
  const result = await runInWorker(`
    ${snapshot}
    tree.updateInstance({ guid: "s", className: "Vector3Value", name: "OriginalSize", path: [...H, "OriginalSize"], parentGuid: "h" });
    const silica = tree.getNode("s");
    return {
      parent: silica.parent && silica.parent.guid,
      handleParent: tree.getNode("h").parent.guid,
      inconsistency: tree.takeInconsistency(),
      again: tree.takeInconsistency(),
      maxDepth: tree.getStats().maxDepth,
    };
  `);
  // Silica stays under Workspace, its subtree untouched
  assert.equal(result.parent, "w");
  assert.equal(result.handleParent, "a");
  assert.match(result.inconsistency, /Silica.*cannot go under.*Handle/);
  assert.equal(result.again, null, "taken once");
  assert.ok(result.maxDepth < 10, `paths stay short (max depth ${result.maxDepth})`);
});

test("a node that names itself as its parent is refused", async () => {
  const result = await runInWorker(`
    ${snapshot}
    tree.updateInstance({ guid: "a", className: "Accessory", name: "Bows", path: [...A, "Bows"], parentGuid: "a" });
    return { parent: tree.getNode("a").parent.guid, inconsistency: tree.takeInconsistency() };
  `);
  assert.equal(result.parent, "s");
  assert.ok(result.inconsistency);
});

test("an orphan whose late parent is inside the orphan is not adopted", async () => {
  const result = await runInWorker(`
    // "x" arrives first, waiting for parent "p"; then "p" arrives as a child of "x"
    tree.applyFullSnapshot([{ guid: "w", className: "Workspace", name: "Workspace", path: ["Workspace"] }]);
    tree.updateInstance({ guid: "x", className: "Folder", name: "X", path: ["Workspace", "P", "X"], parentGuid: "p" });
    tree.updateInstance({ guid: "p", className: "Folder", name: "P", path: ["Workspace", "X", "P"], parentGuid: "x" });
    return { xParent: tree.getNode("x").parent ? tree.getNode("x").parent.guid : null, inconsistency: tree.takeInconsistency() };
  `);
  assert.notEqual(result.xParent, "p");
  assert.ok(result.inconsistency);
});

test("an ordinary move still works and asks for nothing", async () => {
  const result = await runInWorker(`
    ${snapshot}
    tree.updateInstance({ guid: "v", className: "Vector3Value", name: "OriginalSize", path: [...S, "OriginalSize"], parentGuid: "s" });
    return { parent: tree.getNode("v").parent.guid, path: tree.getNode("v").path.join("/"), inconsistency: tree.takeInconsistency() };
  `);
  assert.equal(result.parent, "s");
  assert.equal(result.path, "Workspace/Silica/OriginalSize");
  assert.equal(result.inconsistency, null);
});

test("the plugin keeps the debug id's scope in every guid", async () => {
  // GetDebugId(0) drops the scope, and numbers repeat across scopes: an imported model or a rig's
  // catalog accessories shared ids with instances already in the place (Anime Astral test place,
  // 12/12/26: 1,383 pairs), which is how the daemon got a node inside its own subtree
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugin", "sync", "ReplicatedFirst", "QuackPlugin");
  const calls: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".luau")) continue;
    for (const match of fs.readFileSync(path.join(dir, name), "utf8").matchAll(/GetDebugId\(([^)]*)\)/g)) calls.push(`${name}: ${match[0]}`);
  }
  assert.ok(calls.length >= 7, `found ${calls.length} calls`);
  assert.deepEqual(calls.filter((call) => !call.endsWith("GetDebugId(16)")), []);
});

test("TreeManager: orphan adoption cleans old pathIndex, applyFullSnapshot clears inconsistency, and parentGuid stays aligned", async () => {
  const { TreeManager } = await import("../fs/treeManager.js");
  const tree = new TreeManager();

  // 1. Orphan arrives under an outdated path, then its parent arrives at a new path
  tree.applyFullSnapshot([{ guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"] }]);
  tree.updateInstance({ guid: "c1", className: "ModuleScript", name: "Child", path: ["ReplicatedStorage", "OldParent", "Child"], parentGuid: "p1", source: "return 1" });
  tree.updateInstance({ guid: "p1", className: "Folder", name: "NewParent", path: ["ReplicatedStorage", "NewParent"], parentGuid: "rs" });
  assert.deepEqual(tree.nodesAtPath(["ReplicatedStorage", "OldParent", "Child"]), [], "old orphan path must not leak in pathIndex");
  assert.deepEqual(tree.nodesAtPath(["ReplicatedStorage", "NewParent", "Child"]).map((n) => n.guid), ["c1"]);

  // 2. applyFullSnapshot clears stale inconsistency and does not leak duplicate-guid pathIndex entries
  tree.updateInstance({ guid: "p1", className: "Folder", name: "NewParent", path: ["ReplicatedStorage", "NewParent"], parentGuid: "p1" });
  assert.ok(tree.takeInconsistency(), "sanity: cycle set inconsistency");
  tree.updateInstance({ guid: "p1", className: "Folder", name: "NewParent", path: ["ReplicatedStorage", "NewParent"], parentGuid: "p1" });
  tree.applyFullSnapshot([
    { guid: "rs", className: "ReplicatedStorage", name: "ReplicatedStorage", path: ["ReplicatedStorage"] },
    { guid: "dup", className: "Folder", name: "First", path: ["ReplicatedStorage", "First"], parentGuid: "rs" },
    { guid: "dup", className: "Folder", name: "Second", path: ["ReplicatedStorage", "Second"], parentGuid: "rs" },
  ]);
  assert.equal(tree.takeInconsistency(), null, "applyFullSnapshot must clear stale inconsistency");
  assert.deepEqual(tree.nodesAtPath(["ReplicatedStorage", "First"]), [], "overwritten duplicate guid must not leak in pathIndex");

  // 3. Path-based reparenting keeps node.parentGuid aligned with node.parent.guid
  tree.updateInstance({ guid: "m1", className: "ModuleScript", name: "Mod", path: ["ReplicatedStorage", "Mod"], parentGuid: "rs", source: "return 1" });
  tree.updateInstance({ guid: "m1", className: "ModuleScript", name: "Mod", path: ["ReplicatedStorage", "Second", "Mod"], parentGuid: null as any, source: "return 1" });
  const m1 = tree.getNode("m1")!;
  assert.equal(m1.parent?.guid, "dup");
  assert.equal(m1.parentGuid, "dup", "parentGuid must match resolved parent.guid");
});
