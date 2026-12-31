import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// A path in a variable: the .mjs is plain JS, outside the TypeScript project
const sel = await import(pathToFileURL(path.join(repo, "scripts", "test-changed.mjs")).href);
const M = (p: string) => ({ status: "M", path: p });
const pick = (changes: { status: string; path: string }[], dir = repo) => sel.selectSuites(changes, dir);

test("test:changed: npm test lists every suite of src/tests, and only those", () => {
  const onDisk = fs.readdirSync(path.join(repo, "src", "tests")).filter((f) => f.endsWith(".test.ts")).map((f) => `dist/tests/${f.replace(/\.ts$/, ".js")}`).sort();
  assert.deepEqual([...sel.suiteList(repo)].sort(), onDisk);
  assert.deepEqual(sel.buildGraph(repo).unresolved, [], "every import statement names a file");
});

test("test:changed: what suites read without importing, and what the choice cannot see, runs every suite", () => {
  const all = sel.suiteList(repo).length;
  for (const p of ["package.json", "package-lock.json", "tsconfig.json", ".gitattributes", "app/ui/main.js", "app/src-tauri/src/main.rs", "plugin/sync/SyncSession.luau", "scripts/bundle-hub.mjs", "scripts/test-changed.mjs", "vendor/parcel-watcher/README.md", "src/quacktest/runtime/main.luau", ...sel.ENTRY_POINTS]) {
    const r = pick([M("src/analyze/luau/parser.ts"), M(p)]);
    assert.equal(r.all, true, p);
    assert.equal(r.suites.length, all, p);
    assert.ok(r.reasons.some((x: string) => x.startsWith(p)), `${p}: ${r.reasons.join("; ")}`);
  }
  for (const status of ["D", "R100", "C75", "T", "U"]) assert.equal(pick([{ status, path: "src/analyze/luau/parser.ts" }]).all, true, status);
});

test("test:changed: a module runs the suites that import it, spawn it, start it as a worker or read it as text", () => {
  const names = (p: string) => pick([M(p)]).suites.map((s: string) => path.basename(s, ".test.js"));
  const parser = pick([M("src/analyze/luau/parser.ts")]);
  assert.equal(parser.all, false);
  assert.ok(parser.suites.length < sel.suiteList(repo).length, "a leaf runs fewer than every suite");
  for (const s of ["analyze", "luau"]) assert.ok(names("src/analyze/luau/parser.ts").includes(s), s);
  // read as text: app_auto reads src/auto/errorsWatch.ts, approval reads src/cloud/approve.ts
  assert.ok(names("src/auto/errorsWatch.ts").includes("app_auto"));
  assert.ok(names("src/cloud/approve.ts").includes("approval"));
  // a worker from new URL("../fs/treeManager.js"), and the daemon hub.test spawns from dist/cli.js
  assert.ok(names("src/fs/treeManager.ts").includes("tree_cycle"));
  assert.ok(names("src/fs/treeManager.ts").includes("hub"));
  // bundle.test bundles every entry point
  assert.ok(names("src/fs/treeManager.ts").includes("bundle"));
  // a changed suite runs itself (and this suite, which reads every source through the graph)
  assert.deepEqual(names("src/tests/rojo.test.ts"), ["rojo", "test_changed"]);
  // a changed file holding a computed import() (an audited one) runs everything
  const loader = pick([M("src/tests/app_auto.test.ts")]);
  assert.equal(loader.all, true);
  assert.ok(loader.reasons.some((x: string) => /^src\/tests\/app_auto\.test\.ts:\d+: the changed file holds a computed import\(\)$/.test(x)), loader.reasons.join("; "));
  // every computed import() of the repo is audited: no change to an unrelated file runs everything
  assert.deepEqual(pick([M("src/analyze/luau/parser.ts")]).reasons.filter((x: string) => x.includes("computed import()")), []);
  // this suite's verdict rests on every file of src/: any change runs it, even one reaching no
  // suite (ast.ts is types only) or one this suite never names (rule.ts, tree_cycle.test.ts)
  for (const f of ["src/analyze/luau/ast.ts", "src/control/rule.ts", "src/tests/tree_cycle.test.ts"]) assert.ok(names(f).includes("test_changed"), f);
  // CHANGELOG.md: changelog.test reads it, and through scripts/changelog.mjs and promote.mjs
  const changelog = pick([M("CHANGELOG.md")]);
  assert.equal(changelog.all, false);
  assert.ok(names("CHANGELOG.md").includes("changelog"));
  assert.ok(changelog.suites.length <= 3, changelog.suites.join(" "));
});

test("test:changed: names narrowed by folder, comment lines, and a suite npm test forgets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-test-changed-"));
  try {
    const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); };
    write("package.json", JSON.stringify({ scripts: { test: "npm run build && node --test dist/tests/a.test.js dist/tests/b.test.js dist/tests/c.test.js dist/tests/e.test.js dist/tests/f.test.js" } }));
    write("app/ui/start.js", "");
    write("src/start.ts", `export {};\n`);
    write("src/hub/start.ts", `import "../shared.js";\n`);
    write("src/control/start.ts", `export {};\n`);
    write("src/shared.ts", `export {};\n`);
    write("src/only.ts", `export {};\n`);
    // a spawn of dist/hub/start.js: the folder before the name picks hub/start.ts, not control/start.ts
    write("src/tests/a.test.ts", `spawn(process.execPath, [path.join(here, "..", "hub", "start.js")]);\n`);
    // app/ui/start.js is no module; prose in a comment names nothing; `import type` leaves nothing in dist/
    write("src/tests/b.test.ts", `read("ui", "start.js");\n// the hub ("only.js") is started elsewhere\nimport type { Only } from "../only.js";\n`);
    // a bare name with no folder: every module of that name
    write("src/tests/c.test.ts", `const file = "start.js";\n`);
    // a word before it that is no folder, a call that builds no path, a template folder: every module
    write("src/tests/e.test.ts", `read("utf8", "start.js");\ndecode("hub", "start.js");\nconst a = \`\${dir}/start.js\`;\n`);
    // dist/ is src/: "dist/start.js" is src/start.ts; and f runs a script that reads NOTES.md
    write("src/tests/f.test.ts", `const b = "dist/start.js";\nspawnSync(process.execPath, [path.join(repo, "scripts", "notes.mjs")]);\n`);
    write("scripts/notes.mjs", `export const notes = fs.readFileSync("NOTES.md", "utf8");\n`);
    write("NOTES.md", "# Notes\n");
    const names = (p: string) => pick([M(p)], dir).suites.map((s: string) => path.basename(s, ".test.js"));
    assert.deepEqual(names("src/shared.ts"), ["a", "c", "e"]);
    assert.deepEqual(names("src/start.ts"), ["c", "e", "f"]);
    for (const line of [`read("utf8", "start.js");`, `decode("hub", "start.js");`, `const a = \`\${dir}/start.js\`;`]) {
      write("src/tests/e.test.ts", line + "\n");
      assert.deepEqual(names("src/control/start.ts"), ["c", "e"], line);
    }
    assert.deepEqual(names("src/only.ts"), []);
    assert.deepEqual(names("NOTES.md"), ["f"]);
    write("src/tests/d.test.ts", `export {};\n`);
    const r = pick([M("src/only.ts")], dir);
    assert.equal(r.all, true);
    assert.ok(r.reasons.some((x: string) => x.includes("src/tests/d.test.ts")), r.reasons.join("; "));
    // an import statement that names no file, bare or closing a long import
    fs.rmSync(path.join(dir, "src", "tests", "d.test.ts"));
    for (const text of [`import "./missing.js";\n`, `import {\n  a,\n} from "./missing.js";\n`, `const late = await import("./missing.js");\n`]) {
      write("src/broken.ts", text);
      const b = pick([M("src/only.ts")], dir);
      assert.equal(b.all, true, text);
      assert.ok(b.reasons.some((x: string) => x.includes("src/broken.ts: ./missing.js")), b.reasons.join("; "));
    }
    // spelled in two halves, or this file's own lines would read as computed imports of the repo
    const IMP = "im" + "port";
    // a template with no ${} is a literal: one naming no file runs everything too
    write("src/broken.ts", `export const load = () => ${IMP}(\`./missing.js\`);\n`);
    assert.ok(pick([M("src/only.ts")], dir).reasons.some((x: string) => x.includes("src/broken.ts: ./missing.js")));
    // a computed import() could load the changed module: every suite, wherever it sits
    // also after a comment closed on the same line, and with `(` on the line after the keyword
    for (const text of [
      `const name = "only";\nconst m = await ${IMP}(\`../\${name}.js\`);\n`,
      `export const load = (p: string) => ${IMP}(p);\n`,
      `const name = "only";\n/* c8 ignore next */ const m = await ${IMP}(\`../\${name}.js\`);\n`,
      `const name = "only";\nconst m = await ${IMP}\n(\`../\${name}.js\`);\n`,
    ]) {
      write("src/broken.ts", text);
      const b = pick([M("src/only.ts")], dir);
      assert.equal(b.all, true, text);
      assert.ok(b.reasons.some((x: string) => x.includes("src/broken.ts:") && x.includes("computed import()")), b.reasons.join("; "));
    }
    fs.rmSync(path.join(dir, "src", "broken.ts"));
    assert.equal(pick([M("src/only.ts")], dir).all, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("test:changed: git's view of a change: committed, staged, unstaged, untracked, and a rename", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-test-changed-git-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("config", "user.email", "t@t");
    git("config", "user.name", "t");
    const body = "export const value = 1;\n".repeat(20);
    for (const f of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) { fs.mkdirSync(path.join(dir, "src"), { recursive: true }); fs.writeFileSync(path.join(dir, "src", f), body + f); }
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD").trim();
    fs.appendFileSync(path.join(dir, "src", "a.ts"), "// committed\n");
    git("commit", "-qam", "next");
    fs.appendFileSync(path.join(dir, "src", "b.ts"), "// staged\n");
    git("add", "src/b.ts");
    fs.appendFileSync(path.join(dir, "src", "c.ts"), "// unstaged\n");
    fs.writeFileSync(path.join(dir, "src", "new.ts"), "export {};\n");
    git("mv", "src/d.ts", "src/moved.ts");
    // staged, then undone on disk only: the index still differs from the base
    fs.appendFileSync(path.join(dir, "src", "e.ts"), "// staged then undone\n");
    git("add", "src/e.ts");
    fs.writeFileSync(path.join(dir, "src", "e.ts"), body + "e.ts");
    const got = sel.changedFiles(base, dir).map((c: { status: string; path: string }) => `${c.status[0]} ${c.path}`).sort();
    assert.deepEqual(got, ["A src/new.ts", "M src/a.ts", "M src/b.ts", "M src/c.ts", "M src/e.ts", "R src/d.ts", "R src/moved.ts"]);
    // --files with only a rename's new name (what `git diff --name-only` gives): both sides come back as R
    const listed = (paths: string[]) => sel.filesChanges(paths, dir).map((c: { status: string; path: string }) => `${c.status[0]} ${c.path}`).sort();
    assert.deepEqual(listed(["src/moved.ts"]), ["R src/d.ts", "R src/moved.ts"]);
    // a rename made on disk only: the old name is a deletion, named or not
    fs.renameSync(path.join(dir, "src", "c.ts"), path.join(dir, "src", "c2.ts"));
    assert.deepEqual(listed(["src/c2.ts"]), ["A src/c2.ts", "D src/c.ts", "R src/d.ts", "R src/moved.ts"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
