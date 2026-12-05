import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shippedBinary, VENDORED_BINARY } from "../fs/backstopWatcher.js";

// vendor/parcel-watcher: the backstop watcher's binary is Quack's own build of @parcel/watcher
// 2.6.0 with upstream PR 277, because the published 2.6.0 can end the process on an unsubscribe
// (parcel-bundler/watcher issue 262). When parcel releases the fix, that folder and this file go
// and the dependency comes back (the folder's README has the steps).

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const vendor = path.join(repo, "vendor", "parcel-watcher");
const windowsX64 = process.platform === "win32" && process.arch === "x64";

/** What `node vendor/parcel-watcher/build.mjs` printed for the committed binary */
const VENDORED_SHA256 = "4cb59291d88cf100cbba4a90e25592f56cbfecb9dd53a26bde7d7d6bc7b725f4";

test("the repo carries the watcher binary it was tested with, and what its licenses ask for beside it", () => {
  const binary = path.join(repo, ...VENDORED_BINARY);
  // A rebuild is another file (MSVC output is not byte-stable): it gets its own proof, then its hash here
  assert.equal(createHash("sha256").update(fs.readFileSync(binary)).digest("hex"), VENDORED_SHA256);
  // MIT: the notice goes with every copy. GPL, in the public repo: the change and how to build it
  for (const file of ["LICENSE", "pr277.diff", "build.mjs", "README.md"]) {
    assert.ok(fs.existsSync(path.join(vendor, file)), `vendor/parcel-watcher/${file}`);
  }
  assert.match(fs.readFileSync(path.join(vendor, "LICENSE"), "utf8"), /MIT License/);
  assert.match(fs.readFileSync(path.join(vendor, "pr277.diff"), "utf8"), /src\/windows\/WindowsBackend\.cc/);
  // The daemon loads this file, not a published one left in node_modules
  if (windowsX64) assert.equal(shippedBinary(), binary);
});

test("removing a watch while files are being saved into its folder does not end the process", { skip: !windowsX64, timeout: 300000 }, async () => {
  // The published 2.6.0 frees the watch on a libuv thread while its watcher thread still reads
  // events from it: this loop ended it with an access violation before its 150th turn in 8 of 8
  // runs (05/12/26). In a child, since that failure takes the whole process
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-backstop-race-"));
  try {
    const module = new URL("../fs/backstopWatcher.js", import.meta.url).href;
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      const { loadBackstop } = await import(${JSON.stringify(module)});
      const backstop = loadBackstop(undefined, ${JSON.stringify(path.join(scratch, "native"))});
      for (let i = 0; i < 150; i++) {
        const dir = path.join(${JSON.stringify(path.join(scratch, "watched"))}, "d" + (i % 50));
        fs.mkdirSync(dir, { recursive: true });
        const subscription = await backstop.subscribe(dir, () => {}, []);
        for (let k = 0; k < 300; k++) fs.writeFileSync(path.join(dir, "f" + k + ".luau"), String(i));
        await subscription.unsubscribe();
      }
      console.log("every watch removed");
      process.exit(0);
    `;
    // Under the test's own timeout: a watcher that hangs instead of dying is ended here, so no
    // node process is left behind stuck in the unsubscribe
    const childTimeoutMs = 240000;
    const ended = await new Promise<{ code: number | null; timedOut: boolean; out: string }>((resolve) => {
      const child = execFile(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, timeout: childTimeoutMs }, (error, stdout, stderr) => {
        resolve({ code: child.exitCode, timedOut: error?.killed === true, out: `${stdout}${stderr}` });
      });
    });
    assert.equal(ended.timedOut, false, `the child hung and was ended after ${childTimeoutMs / 1000} s: ${ended.out}`);
    assert.equal(ended.code, 0, `exit ${ended.code} (3221225477 is the access violation): ${ended.out}`);
    assert.match(ended.out, /every watch removed/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
