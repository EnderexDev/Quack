import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PackCommand } from "../pack.js";
import { config } from "../config.js";
import { insideSyncDir } from "../util/syncDir.js";

// Use ephemeral IPC port to avoid collisions
config.port = 0;

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("PackCommand.buildSourcemap produces _quack metadata, packed properties, and filePaths", async () => {
  const prevSyncDir = config.syncDir;
  const tmp = tmpDir("quack-pack-test-");
  config.syncDir = tmp;

  const pack = new PackCommand({});
  try {
    const snapshot = [
      {
        guid: "groot",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
      {
        guid: "gmod",
        className: "Folder",
        name: "ModuleA",
        path: ["ReplicatedStorage", "ModuleA"],
        parentGuid: "groot",
      },
      {
        guid: "gfoo",
        className: "ModuleScript",
        name: "Foo",
        path: ["ReplicatedStorage", "ModuleA", "Foo"],
        parentGuid: "gmod",
        properties: { X: 1 },
        attributes: { A: true },
        tags: ["t"],
        source: "-- snapshot source",
      },
    ];

    // Write the script file where FileWriter's naming scheme expects it, so
    // buildSourcemap can discover it without an existing sourcemap.json.
    const scriptDir = path.join(tmp, "ReplicatedStorage", "ModuleA");
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(scriptDir, `Foo${config.scriptExtension}`),
      "-- foo",
      "utf8",
    );

    const { sourcemap: root, packedCount } = (pack as any).buildSourcemap(
      snapshot,
      123456789,
    );
    assert.strictEqual(typeof root._quack?.packedAt, "string");
    assert.strictEqual(root._quack?.packVersion, 2);
    assert.strictEqual(root._quack?.placeId, 123456789);
    assert.strictEqual(packedCount, 1);

    // Unsaved places report PlaceId 0, which is not openable
    const { sourcemap: unsaved } = (pack as any).buildSourcemap(snapshot, 0);
    assert.strictEqual(unsaved._quack?.placeId, undefined);

    const moduleA = root.children[0].children[0];
    const foo = moduleA.children[0];
    assert.strictEqual(foo.name, "Foo");
    assert.strictEqual(
      fs.readFileSync(
        path.join(scriptDir, `Foo${config.scriptExtension}`),
        "utf8",
      ),
      "-- snapshot source",
    );
    assert.deepStrictEqual(foo.properties, { X: 1 });
    assert.deepStrictEqual(foo.attributes, { A: true });
    assert.deepStrictEqual(foo.tags, ["t"]);
    assert.deepStrictEqual(foo.filePaths, [
      path
        .relative(
          process.cwd(),
          path.join(scriptDir, `Foo${config.scriptExtension}`),
        )
        .replace(/\\/g, "/"),
    ]);
  } finally {
    await (pack as any).ipc.close();
    config.syncDir = prevSyncDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PackCommand overwrites whatever is already at the output path instead of merging", async () => {
  const prevSyncDir = config.syncDir;
  const tmp = tmpDir("quack-pack-test-");
  config.syncDir = tmp;
  const outputPath = path.join(tmp, "custom.sourcemap.json");

  fs.writeFileSync(
    outputPath,
    JSON.stringify({
      name: "Game",
      className: "DataModel",
      children: [
        {
          name: "Leftover",
          className: "Folder",
          guid: "stale-guid",
          children: [],
        },
      ],
    }),
    "utf8",
  );

  const pack = new PackCommand({ outputPath });
  try {
    assert.strictEqual((pack as any).outputPath, path.resolve(outputPath));

    const snapshot = [
      {
        guid: "groot",
        className: "ReplicatedStorage",
        name: "ReplicatedStorage",
        path: ["ReplicatedStorage"],
      },
    ];

    const { sourcemap } = (pack as any).buildSourcemap(snapshot);
    (pack as any).writeSourcemap(sourcemap, (pack as any).outputPath);

    const written = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    assert.strictEqual(written.children.length, 1);
    assert.strictEqual(written.children[0].name, "ReplicatedStorage");
    assert.strictEqual(
      written.children.some((n: any) => n.guid === "stale-guid"),
      false,
    );
  } finally {
    await (pack as any).ipc.close();
    config.syncDir = prevSyncDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the CLI exits 1 when a build or a push did not happen", { timeout: 60000 }, () => {
  const cwd = tmpDir("quack-cli-exit-");
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, "--no-warn", "--port", String(40_000 + (process.pid % 20_000))], { cwd, encoding: "utf8", windowsHide: true, timeout: 25_000 });
  try {
    const build = run("build", "--rojo", "--rojo-project", "missing.json");
    assert.equal(build.status, 1, build.stdout + build.stderr);
    assert.doesNotMatch(build.stdout, /command completed/);
    const push = run("push", "--source", "nowhere", "--destination", "ReplicatedStorage", "--rojo", "--rojo-project", "missing.json");
    assert.equal(push.status, 1, push.stdout + push.stderr);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("running from inside the sync folder is noticed, whatever way the folder is written", () => {
  const root = tmpDir("quack-inside-");
  try {
    fs.mkdirSync(path.join(root, "sync", "ReplicatedStorage"), { recursive: true });
    for (const dir of ["./sync", "sync", "sync/", path.join(root, "sync")]) {
      assert.equal(insideSyncDir(path.join(root, "sync"), dir), true, dir);
      assert.equal(insideSyncDir(root, dir), false, dir);
      assert.equal(insideSyncDir(path.join(root, "syncthing"), dir), false, dir);
    }
    assert.equal(insideSyncDir(path.join(root, "sync", "ReplicatedStorage"), "./sync"), false, "a project may live below a folder named sync");
    fs.writeFileSync(path.join(root, "sourcemap.json"), "{}");
    assert.equal(insideSyncDir(path.join(root, "sync", "ReplicatedStorage"), "./sync"), true, "unless that folder is a project's, by its sourcemap");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
