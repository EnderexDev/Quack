// Builds win32-x64/watcher.node: @parcel/watcher 2.6.0 from its npm source, with pr277.diff
// applied (see README.md for why Quack ships its own build).
//   node vendor/parcel-watcher/build.mjs [--keep]
// Needs Windows x64, the Visual Studio C++ build tools, Python 3 and git on PATH. Everything is
// built in a scratch folder; only win32-x64/watcher.node is written here. --keep leaves the
// scratch folder (the patched source and the build) for a look.
//
// The output is not byte-stable (MSVC stamps each build), and the daemon's build id covers the
// binary's hash: build once, commit the file, and put the sha256 this prints in the test that
// pins it (VENDORED_SHA256 in src/tests/backstop.test.ts) and in README.md. Building in CI would
// replace every daemon on every release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The source every published @parcel/watcher 2.6.0 binary was built from */
const TARBALL = "https://registry.npmjs.org/@parcel/watcher/-/watcher-2.6.0.tgz";
const INTEGRITY = "sha512-7FNeNl8NCE7aINx7WXiKQrPYZWC/hvrTsmk6zmxbI7LTXE7hVek/n8AfVgpe2y82zl3w0HvCHN0bVKMBoJcC0w==";
/** Its one build dependency, pinned (the package asks for ^7.0.0) */
const NODE_ADDON_API = "7.1.1";
const NODE_GYP = "13.1.0";

if (process.platform !== "win32" || process.arch !== "x64") {
  console.error("this builds the Windows x64 binary: run it on Windows x64");
  process.exit(1);
}

const run = (command, args, cwd) => {
  console.log(`> ${command} ${args.join(" ")}`);
  // npm and npx are .cmd files on Windows, which only cmd runs
  const viaCmd = /^np[mx]$/.test(command);
  execFileSync(viaCmd ? (process.env.ComSpec ?? "cmd.exe") : command, viaCmd ? ["/d", "/c", command, ...args] : args, { cwd, stdio: "inherit" });
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "quack-parcel-watcher-"));
try {
  const response = await fetch(TARBALL);
  if (!response.ok) throw new Error(`${TARBALL}: HTTP ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (integrity !== INTEGRITY) throw new Error(`the tarball is not the one this was written for: ${integrity}`);
  fs.writeFileSync(path.join(scratch, "watcher.tgz"), tarball);
  // From inside the folder, by a relative name: GNU tar reads "D:" in a path as a remote host
  run("tar", ["-xzf", "watcher.tgz"], scratch);
  const source = path.join(scratch, "package");

  // With LF whatever the checkout did to it: the tarball's files are LF, and git apply compares bytes
  const patch = path.join(scratch, "pr277.diff");
  fs.writeFileSync(patch, fs.readFileSync(path.join(here, "pr277.diff"), "utf8").replace(/\r\n/g, "\n"));
  run("git", ["apply", "--verbose", "--whitespace=nowarn", patch], source);

  const manifest = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
  manifest.dependencies["node-addon-api"] = NODE_ADDON_API;
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify(manifest, null, 2));
  // No scripts (the package's own install script would build), no prebuilt binaries, no test tools
  run("npm", ["install", "--ignore-scripts", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund"], source);
  run("npx", ["--yes", `node-gyp@${NODE_GYP}`, "rebuild", "--release"], source);

  // Written only once the whole build is done: a failed step leaves the committed binary alone
  const built = fs.readFileSync(path.join(source, "build", "Release", "watcher.node"));
  const target = path.join(here, "win32-x64", "watcher.node");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, built);
  console.log(`\n${target}\n${built.length} bytes, sha256 ${createHash("sha256").update(built).digest("hex")}`);
  console.log(`built with Node ${process.version} headers, node-gyp ${NODE_GYP}, node-addon-api ${NODE_ADDON_API}`);
} finally {
  // After a failed step too: nothing stays in the temp folder unless it was asked for
  if (process.argv.includes("--keep")) console.log(`scratch kept: ${scratch}`);
  else fs.rmSync(scratch, { recursive: true, force: true });
}
