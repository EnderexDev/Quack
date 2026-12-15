import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "scripts", "dev-version.mjs");
// A path in a variable: the .mjs is plain JS, outside the TypeScript project
const devVersion = await import(pathToFileURL(script).href);

// 21/10/26: the channel published 1.0.6 while 1.0.34 was installed; the updater never offered it
test("the next Dev version is above every version seen, compared as numbers", () => {
  assert.equal(devVersion.nextVersion(["1.0.6", "1.0.34", "1.0.9"]), "1.0.35");
  assert.equal(devVersion.nextVersion(["1.0.6", undefined, "junk"]), "1.0.7");
  assert.equal(devVersion.nextVersion(["1.2.0", "1.10.0"]), "1.10.1");
  assert.equal(devVersion.nextVersion([]), "1.0.0");
});

test("an explicit version at or below the highest one is caught", () => {
  assert.equal(devVersion.compareVersions("1.0.6", "1.0.34"), -1);
  assert.equal(devVersion.compareVersions("1.0.34", "1.0.34"), 0);
  assert.equal(devVersion.compareVersions("1.0.35", "1.0.34"), 1);
});

test("a worktree with a non-ASCII path is listed as it is on disk", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "quack-wt-"));
  const repo = path.join(base, "repo");
  const tree = path.join(base, "árvore");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  try {
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
    git(repo, "worktree", "add", "-q", "--detach", tree);
    // .native: the JS realpath keeps an 8.3 temp folder (RUNNER~1 on CI) that git prints long
    const listed = (devVersion.worktrees(repo) as string[]).map((p) => fs.realpathSync.native(p));
    assert.ok(listed.includes(fs.realpathSync.native(tree)), listed.join(" | "));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("built installers are found in every Cargo target folder, Quack Dev only", () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "quack-devver-"));
  try {
    const nsis = (target: string) => path.join(checkout, "app", "src-tauri", target, "release", "bundle", "nsis");
    fs.mkdirSync(nsis("target"), { recursive: true });
    fs.mkdirSync(nsis("target-t3"), { recursive: true });
    // A build with an explicit --target lands under target/<triple>/release
    fs.mkdirSync(nsis("target/x86_64-pc-windows-msvc"), { recursive: true });
    fs.writeFileSync(path.join(nsis("target/x86_64-pc-windows-msvc"), "Quack Dev_1.0.40_x64-setup.exe"), "");
    fs.writeFileSync(path.join(nsis("target"), "Quack Dev_1.0.8_x64-setup.exe"), "");
    fs.writeFileSync(path.join(nsis("target-t3"), "Quack Dev_1.0.21_x64-setup.exe"), "");
    fs.writeFileSync(path.join(nsis("target"), "Quack_1.0.99_x64-setup.exe"), "");
    fs.writeFileSync(path.join(nsis("target-t3"), "Quack Dev_1.0.41_arm64-setup.exe"), "");
    fs.writeFileSync(path.join(nsis("target-t3"), "Quack Dev_1.0.42_x86-setup.exe"), "");
    assert.deepEqual(devVersion.builtVersions(checkout).sort(), ["1.0.21", "1.0.40", "1.0.41", "1.0.42", "1.0.8"]);
    assert.deepEqual(devVersion.builtVersions(path.join(checkout, "missing")), []);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

// 08/12/26: `publish-dev-update.mjs --help` was taken for a normal run and started a publishing
// build. The arguments are checked before anything else: --help answers the usage, anything unknown
// is refused. Run with a PATH that holds only node (no git, npx or gh) and a kill timeout, so a
// regression fails here instead of building or publishing
test("publish-dev-update answers --help and refuses an unknown argument before any build step", () => {
  const publish = path.join(path.dirname(script), "publish-dev-update.mjs");
  const env: Record<string, string> = { PATH: path.dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const runIt = (...args: string[]) => spawnSync(process.execPath, [publish, ...args], { encoding: "utf8", env, timeout: 15_000, cwd: os.tmpdir() });
  for (const flag of ["--help", "-h"]) {
    const r = runIt(flag);
    assert.equal(r.status, 0, `${flag}: ${r.stderr}`);
    assert.match(r.stdout, /^usage: node app\/scripts\/publish-dev-update\.mjs \[x\.y\.z\] \[--local\]/);
    assert.match(r.stdout, /--local\s+build only/);
    assert.ok(!/Dev versions seen|building Quack Dev/.test(r.stdout + r.stderr), "nothing past the argument check ran");
  }
  // --help wins wherever it stands, even after an argument that would build
  assert.equal(runIt("--local", "--help").status, 0);
  for (const args of [["--made-up"], ["--local", "--publish-now"], ["1.0.200", "1.0.201"], ["v1.0.200"], ["-x"]]) {
    const r = runIt(...args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^unknown argument: /);
    assert.match(r.stderr, /\nusage: node app\/scripts\/publish-dev-update\.mjs/);
    assert.ok(!/Dev versions seen|building Quack Dev/.test(r.stdout + r.stderr), `${args.join(" ")}: nothing past the argument check ran`);
  }
});

// 15/12/26: the private repo's exporter was gone, and publish-dev-update still imported
// publicSourceZip from it. The --help test above passes anyway (the import runs after the argument
// check), so a publish would have died after the whole build. Every relative import must exist
test("publish-dev-update imports only scripts that exist in this repo", () => {
  const publish = path.join(path.dirname(script), "publish-dev-update.mjs");
  const source = fs.readFileSync(publish, "utf8");
  const specifiers = [...source.matchAll(/(?:import\s*\(|from\s+)\s*["'](\.{1,2}\/[^"']+)["']/g)].map((m) => m[1]);
  assert.ok(specifiers.includes("./dev-version.mjs"), specifiers.join(" | "));
  for (const spec of specifiers) assert.ok(fs.existsSync(path.resolve(path.dirname(publish), spec)), `missing ${spec}`);
});

test("the Dev build's source zip holds the commit's tracked files under the prefix, nothing untracked", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quack-srczip-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  try {
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "kept");
    fs.writeFileSync(path.join(repo, "notes.local"), "local notes");
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.local\n");
    git("add", "tracked.txt", ".gitignore");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
    const zip = path.join(repo, "..", `${path.basename(repo)}.zip`);
    devVersion.sourceZip(repo, zip, "quack-dev-1.0.0/");
    // A zip keeps each entry's name as plain bytes in its central directory
    const bytes = fs.readFileSync(zip).toString("latin1");
    fs.rmSync(zip, { force: true });
    assert.ok(bytes.includes("quack-dev-1.0.0/tracked.txt"));
    assert.ok(!bytes.includes("notes.local"), "an ignored file stays out of the source");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
