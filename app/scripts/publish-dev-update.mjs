// Builds Quack Dev at a given version and publishes it as the Dev app's update, in the
// dev-channel release of EnderexDev/quack-releases (latest-dev.json, the installer, its
// signature and the source). Installed Quack Dev apps download it in the background.
//   node app/scripts/publish-dev-update.mjs           (build and publish)
//   node app/scripts/publish-dev-update.mjs --local   (build only, to install by hand)
//   node app/scripts/publish-dev-update.mjs --help    (the usage; any other argument is refused)
// The version is chosen here (dev-version.mjs): one above every Dev version published, installed
// or built in any worktree. An explicit x.y.z is still accepted, only when above all of them.
// The Official app is released by .github/workflows/release.yml, never from here.
// Signing key: ~/.tauri/quack-dev.key, no password, like Quackify's and Quackblox's (a copy sits
// in Proton Drive); TAURI_SIGNING_PRIVATE_KEY overrides it. The Dev channel's own since 26/11/26
// (the shared key was lost with the old PC). Official is signed by CI with its secret and keeps
// its pubkey in tauri.official.conf.json. Needs gh logged in.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = [
  "usage: node app/scripts/publish-dev-update.mjs [x.y.z] [--local]",
  "  (no argument)  build Quack Dev at the next Dev version and publish it to the dev-channel release",
  "  --local        build only, to install by hand; nothing is published",
  "  x.y.z          build at this version (only when above every Dev version that exists)",
  "  --help, -h     this text",
].join("\n");

// The arguments are checked before anything else runs: 08/12/26, `--help` was taken for a normal
// run and started a publishing build. Anything not listed in USAGE is refused
let local = false;
let asked;
for (const arg of process.argv.slice(2)) {
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  if (arg === "--local") local = true;
  else if (/^\d+\.\d+\.\d+$/.test(arg) && asked === undefined) asked = arg;
  else {
    console.error(`unknown argument: ${arg}\n${USAGE}`);
    process.exit(2);
  }
}

// Imported only once the arguments passed: nothing of the build is loaded for a refused or --help run
const { compareVersions, existingVersions, highestVersion, nextVersion } = await import("./dev-version.mjs");
const { publicSourceZip } = await import("../../scripts/export-public.mjs");

const REPO = "EnderexDev/quack-releases";
const TAG = "dev-channel";
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.join(here, "..");
const repoRoot = path.join(appDir, "..");
// One counter for every Dev build, local or published: one above every version that exists
const seen = await existingVersions(repoRoot);
const top = highestVersion([seen.published, seen.installed, ...seen.built]);
console.log(`Dev versions seen: published ${seen.published ?? "none"}, installed ${seen.installed ?? "none"}, highest built ${highestVersion(seen.built) ?? "none"}`);
if (asked !== undefined && top !== undefined && compareVersions(asked, top) <= 0) {
  console.error(`${asked} is not above ${top}, the highest Quack Dev version that exists: the updater would never offer it`);
  process.exit(1);
}
const version = asked ?? nextVersion([top]);
console.log(`building Quack Dev ${version}`);

// The source zip is HEAD: a build with uncommitted changes, or with a new file not yet in git,
// would ship a binary its source does not match (the GPL asks for the source of the binary
// itself). Only Cargo build folders (app/src-tauri/target*) may be left out of git
const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repoRoot, encoding: "utf8" })
  .split("\n")
  .filter((line) => line.trim() && !/^\?\? app\/src-tauri\/target[^/]*\//.test(line))
  .join("\n");
if (dirty && !local) {
  console.error(`commit first, the published source must match the build:\n${dirty}`);
  process.exit(1);
}

const keyPath = path.join(os.homedir(), ".tauri", "quack-dev.key");
if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !fs.existsSync(keyPath)) {
  console.error(`no signing key at ${keyPath} (a copy is in Proton Drive)`);
  process.exit(1);
}
// Dev builds skip LTO and use 16 codegen units (Ender's call, 08/11/26): with Cargo.toml's
// lto = true and codegen-units = 1, one changed line re-optimised the whole program, 116 s per
// update; without them it took 21 s, for an exe 25% bigger (installer +10%). Only the Dev
// channel: Official is built by CI from Cargo.toml's [profile.release], which is unchanged.
const DEV_PROFILE_ENV = { CARGO_PROFILE_RELEASE_LTO: "false", CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16" };
const env = {
  ...process.env,
  ...DEV_PROFILE_ENV,
  TAURI_SIGNING_PRIVATE_KEY: process.env.TAURI_SIGNING_PRIVATE_KEY ?? fs.readFileSync(keyPath, "utf8"),
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
};
// Only npx needs a shell on Windows (it is a .cmd); gh and git get their arguments as they are,
// so a title with spaces stays one argument
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { stdio: "inherit", ...options });
const runShell = (cmd, args, options = {}) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32", ...options });

const override = JSON.stringify({ version, bundle: { createUpdaterArtifacts: true } });
// Through a file: a JSON argument does not survive cmd.exe's quoting
const overrideFile = path.join(appDir, "src-tauri", "target", "dev-update.conf.json");
fs.mkdirSync(path.dirname(overrideFile), { recursive: true });
fs.writeFileSync(overrideFile, override);
runShell("npx", ["@tauri-apps/cli@2", "build", "--config", overrideFile], { cwd: appDir, env });

const bundleDir = path.join(appDir, "src-tauri", "target", "release", "bundle", "nsis");
const installer = path.join(bundleDir, `Quack Dev_${version}_x64-setup.exe`);
if (!fs.existsSync(installer) || !fs.existsSync(`${installer}.sig`)) {
  console.error(`no signed installer at ${installer}`);
  process.exit(1);
}
if (local) {
  console.log(`built ${installer}`);
  process.exit(0);
}

const out = path.join(appDir, "src-tauri", "target", "dev-update");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const name = `QuackDev_${version}_x64-setup.exe`;
fs.copyFileSync(installer, path.join(out, name));
fs.copyFileSync(`${installer}.sig`, path.join(out, `${name}.sig`));
// The source of this build goes with it (GPL), as the public copy: no private files
const sourceZip = path.join(out, `quack-dev-${version}-source.zip`);
publicSourceZip(sourceZip, `quack-dev-${version}/`);
const manifest = {
  version,
  notes: `Quack Dev ${version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: fs.readFileSync(`${installer}.sig`, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/${TAG}/${name}`,
    },
  },
};
fs.writeFileSync(path.join(out, "latest-dev.json"), JSON.stringify(manifest, null, 2));

let exists = true;
try {
  execFileSync("gh", ["release", "view", TAG, "--repo", REPO], { stdio: "ignore" });
} catch {
  exists = false;
}
if (!exists) {
  // A prerelease: never "latest", so the Official app's latest/download URL never points here
  run("gh", ["release", "create", TAG, "--repo", REPO, "--prerelease", "--title", "Quack Dev (test channel)",
    "--notes", "Test builds of Quack Dev. The Official app updates from the latest release, never from this one."]);
}
// The manifest last, once its installer is there: gh uploads several files at once, and an app
// reading latest-dev.json before the installer landed would fail to download it
const files = fs.readdirSync(out).filter((f) => f !== "latest-dev.json").map((f) => path.join(out, f));
run("gh", ["release", "upload", TAG, "--repo", REPO, "--clobber", ...files]);
run("gh", ["release", "upload", TAG, "--repo", REPO, "--clobber", path.join(out, "latest-dev.json")]);
console.log(`published Quack Dev ${version} to ${REPO} ${TAG}`);
