// Quack's own Luau engine (engine/, Rust) for a checkout: built once into vendor/engine/, and again
// only when its sources change.
//   node scripts/build-engine.mjs [--optional]     (--optional: no Rust here is not an error)
// npm test runs it with --optional (with no engine the specs run on Lune); bundle-hub.mjs copies
// the binary into the app, where it is never optional.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "engine");
const exe = process.platform === "win32" ? "quack-engine.exe" : "quack-engine";

/** The hash of every file the build reads */
export function engineStamp() {
  const hash = createHash("sha256");
  const files = ["Cargo.toml", "Cargo.lock"];
  for (const dir of ["src", "crates"]) {
    for (const e of fs.readdirSync(path.join(source, dir), { recursive: true, withFileTypes: true })) {
      if (e.isFile()) files.push(path.relative(source, path.join(e.parentPath, e.name)));
    }
  }
  // line endings are git's choice, not the source's
  for (const f of files.map((f) => f.split(path.sep).join("/")).sort()) {
    hash.update(f).update("\0").update(fs.readFileSync(path.join(source, f), "utf8").replace(/\r\n/g, "\n")).update("\0");
  }
  return hash.digest("hex");
}

/** The engine's binary, built when it is not already this source's; null with no Rust and `optional` */
export function ensureEngine({ optional = false, out = path.join(root, "vendor", "engine") } = {}) {
  const target = path.join(out, exe);
  const stampFile = path.join(out, "SOURCE");
  const stamp = engineStamp();
  if (fs.existsSync(target) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8").trim() === stamp) return target;
  if (spawnSync("cargo", ["--version"], { stdio: "ignore", windowsHide: true }).status !== 0) {
    if (optional) return null;
    throw new Error("Quack's engine needs Rust to build (https://rustup.rs)");
  }
  const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(source, "target");
  // for this machine, where the binary is looked for below
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir, RUSTC_WRAPPER: "", CARGO_BUILD_RUSTC_WRAPPER: "" };
  delete env.CARGO_BUILD_TARGET;
  const built = spawnSync("cargo", ["build", "--release", "--locked"], {
    cwd: source,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
    // no wrapper: sccache starts rustc with its whole command line, past Windows' limit here
    env,
  });
  if (built.status !== 0) throw new Error(`Quack's engine did not build (cargo exited with ${built.status ?? built.signal ?? built.error?.message})`);
  fs.mkdirSync(out, { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  fs.copyFileSync(path.join(targetDir, "release", exe), temp);
  fs.renameSync(temp, target);
  fs.writeFileSync(stampFile, `${stamp}\n`);
  return target;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const file = ensureEngine({ optional: process.argv.includes("--optional") });
  console.log(file ? `Quack's engine: ${file}` : "Quack's engine: no Rust here, the specs run on Lune");
}
