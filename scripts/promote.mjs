// Promotes what was tested on hub (Quack Dev) to main (Quack Official) and releases it.
//   node scripts/promote.mjs --dry-run   every check, nothing merged, pushed or tagged
//   node scripts/promote.mjs             merge hub into main, test, push main, tag v1.0.N, push the tag
// Run in a checkout of main with a clean tree, after `node scripts/changelog.mjs release` on hub
// (pushed). The pushed tag runs .github/workflows/release.yml: tests, the Official build, signed,
// and the GitHub release installed apps update from. It must be pushed from here, with your own
// login: a tag pushed by a workflow's GITHUB_TOKEN starts no other workflow.
// Until 15/12/26 a private repo (EnderexDev/quack-private) exported main here as one commit per
// version; this script replaces that export and its workflow.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLIC_REPO, checkRelease, nextPublicVersion } from "./changelog.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Why a promotion cannot start from this state, or null when it can */
export function refusal({ branch, dirty, hubAhead, mainAhead = 0, mainBehind = 0, conflicts = false, localTag = null, changelogProblem }) {
  if (branch !== "main") return `run this in a checkout of main (this one is on ${branch || "a detached HEAD"})`;
  if (dirty.length) return `the tree has changes to tracked files, commit or restore them first:\n  ${dirty.join("\n  ")}`;
  if (mainAhead) return `local main has ${mainAhead} commit(s) origin/main lacks: push or drop them first`;
  if (mainBehind) return "local main is behind origin/main: pull it (fast-forward) first";
  if (!hubAhead) return "origin/hub has nothing main lacks: nothing to promote";
  if (changelogProblem) return `origin/hub's CHANGELOG.md: ${changelogProblem}`;
  if (localTag) return `tag ${localTag} already exists here, but not on GitHub: delete it (git tag -d ${localTag}) first`;
  if (conflicts) return "origin/hub does not merge cleanly into main: merge main into hub there first";
  return null;
}

// lower case: Windows hands the drive letter in either case
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run");
  if (args.some((a) => a !== "--dry-run")) {
    console.error("usage: node scripts/promote.mjs [--dry-run]");
    process.exit(2);
  }
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  let merged = false;
  let pendingTag = null;
  // the merge in memory (git 2.38+): exit 1 on a conflict, the tree untouched either way; any
  // other failure (an older git, a bad ref) is git's own error, not a conflict
  const mergesCleanly = () => {
    try {
      execFileSync("git", ["merge-tree", "--write-tree", "origin/main", "origin/hub"], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
      return true;
    } catch (err) {
      if (err.status === 1) return false;
      throw new Error(`git merge-tree failed: ${String(err.stderr ?? err.message).trim()}`);
    }
  };
  const hasLocalTag = (tag) => {
    try {
      execFileSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { cwd: root, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const run = (cmd, a) => execFileSync(cmd, a, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  try {
    git("fetch", "-q", "origin", "main", "hub");
    const tags = execFileSync("git", ["ls-remote", "--tags", "--refs", `https://github.com/${PUBLIC_REPO}.git`], { encoding: "utf8" });
    const version = nextPublicVersion(tags);
    const state = {
      branch: git("branch", "--show-current"),
      dirty: git("status", "--porcelain", "--untracked-files=no").split("\n").filter(Boolean),
      hubAhead: Number(git("rev-list", "--count", "origin/main..origin/hub")),
      mainAhead: Number(git("rev-list", "--count", "origin/main..HEAD")),
      mainBehind: Number(git("rev-list", "--count", "HEAD..origin/main")),
      conflicts: !mergesCleanly(),
      localTag: hasLocalTag(`v${version}`) ? `v${version}` : null,
      changelogProblem: checkRelease(git("show", "origin/hub:CHANGELOG.md"), version),
    };
    const why = refusal(state);
    if (why) throw new Error(why);
    console.log(`promoting ${state.hubAhead} commit(s) of origin/hub as ${version}`);
    if (dry) {
      console.log("dry run: the checks passed and the merge is clean; npm test runs in the real run. Nothing merged, pushed or tagged");
      process.exit(0);
    }
    merged = true;
    git("merge", "--no-ff", "-q", "-m", "Merge branch 'hub'", "origin/hub");
    run("npm", ["ci"]);
    run("npm", ["test"]);
    const why2 = checkRelease(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), version);
    if (why2) throw new Error(why2);
    run("git", ["push", "origin", "main"]);
    merged = false;
    pendingTag = `v${version}`;
    run("git", ["tag", `v${version}`]);
    run("git", ["push", "origin", `refs/tags/v${version}`]);
    console.log(`v${version} pushed: the Release workflow of ${PUBLIC_REPO} builds and publishes it`);
  } catch (err) {
    console.error(err.message);
    if (merged) console.error("the merge is only local: `git merge --abort` (while it is in progress) or `git reset --hard origin/main` undoes it (nothing was tagged)");
    if (pendingTag) console.error(`main is pushed and the tag is not: \`git tag ${pendingTag}\` (if missing) and \`git push origin refs/tags/${pendingTag}\``);
    process.exit(1);
  }
}
