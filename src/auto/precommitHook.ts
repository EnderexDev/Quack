import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const FINDINGS_EXIT = 9;
const MARK = "# quack-precommit";
const CHAINED = "pre-commit.before-quack";

export interface PrecommitEntry {
  /** node, and the CLI (cli.mjs in the app, dist/control/main.js from the repo) */
  node: string;
  cli: string;
  flavor: "official" | "dev";
}

export type HookStatus = "installed" | "not installed" | "not a git repository" | "core.hooksPath is set" | "another Quack's" | "failed";

export function hookScript(entry: PrecommitEntry): string {
  const q = (s: string) => `"${s.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
  return [
    "#!/bin/sh",
    `${MARK} ${entry.flavor}`,
    `# Quack's pre-commit check: put here by ${entry.flavor === "official" ? "Quack" : "Quack Dev"} and taken out when its setting is off.`,
    "# It stops a commit only when the Luau files of the commit have findings (git commit --no-verify skips it).",
    'here="$(dirname "$0")"',
    `if [ -x "$here/${CHAINED}" ]; then "$here/${CHAINED}" "$@" || exit $?; fi`,
    `node_bin=${q(entry.node)}`,
    `cli=${q(entry.cli)}`,
    '[ -x "$node_bin" ] || node_bin="$(command -v node)" || exit 0',
    '[ -n "$node_bin" ] && [ -f "$cli" ] || exit 0',
    `"$node_bin" "$cli" --flavor ${entry.flavor} precommit`,
    `[ $? -eq ${FINDINGS_EXIT} ] && exit 1`,
    "exit 0",
    "",
  ].join("\n");
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args], { windowsHide: true, timeout: 15_000 });
  return stdout.trim();
}

/** The repository's hooks folder, or why there is none Quack may write */
async function hooksDir(folder: string): Promise<{ dir?: string; status?: HookStatus }> {
  try {
    await git(folder, ["rev-parse", "--git-dir"]);
  } catch {
    return { status: "not a git repository" };
  }
  // a hooks folder of the project's own (husky, .githooks) is committed: Quack does not write there
  const hooksPath = await git(folder, ["config", "--get", "core.hooksPath"]).catch(() => "");
  if (hooksPath) return { status: "core.hooksPath is set" };
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { dir: path.join(common, "hooks") };
}

/** The repository a folder's hook goes in (its common git dir: every worktree shares its hooks), or undefined when it is not one */
export async function hooksRepository(folder: string): Promise<string | undefined> {
  try {
    return await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  } catch {
    return undefined;
  }
}

/** Puts the hook in (on) or takes it out (off); whatever else is there stays */
export async function setPrecommitHook(folder: string, on: boolean, entry: PrecommitEntry): Promise<HookStatus> {
  const where = await hooksDir(folder);
  if (!where.dir) return where.status!;
  const file = path.join(where.dir, "pre-commit");
  const chained = path.join(where.dir, CHAINED);
  let current: string | null = null;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch {
    // none yet
  }
  const ours = current?.includes(`${MARK} ${entry.flavor}`) ?? false;
  const otherQuack = !ours && (current?.includes(MARK) ?? false);
  if (otherQuack) return "another Quack's";
  if (!on) {
    if (!ours) return "not installed";
    fs.rmSync(file, { force: true });
    if (fs.existsSync(chained)) fs.renameSync(chained, file);
    return "not installed";
  }
  const script = hookScript(entry);
  if (ours && current === script) return "installed";
  fs.mkdirSync(where.dir, { recursive: true });
  // the project's own hook keeps running, first; one set aside before it (another tool wrote over
  // Quack's hook since) keeps a copy under a number
  if (current !== null && !ours) {
    if (fs.existsSync(chained) && fs.readFileSync(chained, "utf8") !== current) {
      let n = 1;
      while (fs.existsSync(`${chained}.${n}`)) n++;
      fs.renameSync(chained, `${chained}.${n}`);
    }
    fs.renameSync(file, chained);
  }
  fs.writeFileSync(file, script, { mode: 0o755 });
  return "installed";
}
