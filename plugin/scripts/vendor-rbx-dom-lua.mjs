// Vendors rbx_dom_lua into the plugin's Vendor folder, pinned to an upstream commit.
// To update: bump UPSTREAM_REF, run `npm run vendor:rbx-dom-lua`, then review the git diff.
// `--out <folder>` writes somewhere else (to compare first).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RojoSnapshotBuilder } from "../../dist/snapshot/rojo/index.js";

const UPSTREAM_REF = "6b0d828ea699f72065328fcc1f01875d71af5489";
const TARBALL = `https://codeload.github.com/rojo-rbx/rbx-dom/tar.gz/${UPSTREAM_REF}`;
const NAME = "rbx_dom_lua";
const at = process.argv.indexOf("--out");
const VENDOR = at > 0 ? path.resolve(process.argv[at + 1]) : fileURLToPath(new URL("../sync/ReplicatedFirst/QuackPlugin/Vendor", import.meta.url));

// Exclude test files and allValues.json
const isExcluded = (name) => name.endsWith(".spec.lua") || name === "allValues.json";

const tmp = mkdtempSync(path.join(tmpdir(), "quack-vendor-"));
try {
  // GitHub tarballs work for any commit (degit only resolves branch/tag tips).
  const response = await fetch(TARBALL);
  if (!response.ok) throw new Error(`${TARBALL}: HTTP ${response.status}`);
  writeFileSync(path.join(tmp, "src.tar.gz"), Buffer.from(await response.arrayBuffer()));
  mkdirSync(path.join(tmp, NAME));
  // Run from the folder: a tar that is not Windows' own reads C: in a path as a host
  execFileSync("tar", ["-xzf", "src.tar.gz", "-C", NAME, "--strip-components=3", `rbx-dom-${UPSTREAM_REF}/rbx_dom_lua/src`], { cwd: tmp, stdio: "inherit" });
  for (const name of readdirSync(path.join(tmp, NAME)).filter(isExcluded)) rmSync(path.join(tmp, NAME, name));

  // Quack's own reading of a Rojo folder: init.lua is the module itself, database.json a module
  writeFileSync(path.join(tmp, "default.project.json"), JSON.stringify({ name: NAME, tree: { $className: "DataModel", ReplicatedFirst: { [NAME]: { $path: NAME } } } }));
  const modules = (await new RojoSnapshotBuilder({ cwd: tmp, projectFile: path.join(tmp, "default.project.json") }).build()).filter((i) => i.className === "ModuleScript");
  if (!modules.some((i) => i.path.length === 2)) throw new Error("upstream has no init.lua any more: nothing was written");

  // Start clean so files deleted upstream don't linger.
  rmSync(path.join(VENDOR, NAME), { recursive: true, force: true });
  for (const module of modules) {
    const file = `${path.join(VENDOR, ...module.path.slice(1))}.luau`;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, module.source);
  }
  console.log(`vendored ${modules.length} modules of rbx_dom_lua @ ${UPSTREAM_REF} into ${VENDOR}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
