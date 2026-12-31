// Affected tests: runs only the suites of `npm test` that a change can reach, for the loop while
// working. `npm test` (every suite) stays the check before a push.
//   npm run test:changed                  changes since origin/hub, staged, unstaged and untracked
//   npm run test:changed -- --base <ref>  changes since <ref> instead (a commit: --base <sha>^)
//   npm run test:changed -- --files a,b   these paths, with git's status against HEAD, plus any
//                                         deletion or rename git sees (for a committed range,
//                                         --base: a path list loses a rename's old name)
//   npm run test:changed -- --list        print the choice and its reasons, run nothing
//
// A suite runs when its test file reaches a changed module: through an import (static, `export
// from`, a literal `import()`; not `import type`, which tsc drops and the build checks), or through
// a string that names the module's file ("hub/main.js", "../fs/treeManager.js", "approve.ts"):
// that is how a suite spawns a dist/ entry point, starts a worker or reads a source as text. A
// name shared by two modules reaches both unless its folder tells them apart.
// A Markdown file at the root (CHANGELOG.md) runs the suites that reach code naming it: a module
// of src/, or a script (scripts/, app/scripts/, plugin/scripts/) that a module names.
// test_changed.test (ALWAYS) runs for any change: its checks read the graph of every source.
// Everything runs (the list `npm test` has) when the choice could miss a suite:
//   - any other changed path outside src/**/*.ts: configuration, the lockfile, app/, plugin/,
//     scripts/, vendor/, the Quack Test runtime (.luau): suites read many of those without importing
//   - a deleted, renamed or copied file, or git unable to say what changed
//   - an entry point (ENTRY_POINTS): the processes suites start
//   - a relative import that resolves to no file, or a suite file missing from the list
//   - a computed import() (`import(p)`, `import(\`../${name}.js\`)`) not in AUDITED_IMPORTS, or a
//     change to a file that holds one
//   - this script
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Processes the suites start; a change to one runs everything */
export const ENTRY_POINTS = ["src/cli.ts", "src/index.ts", "src/hub/main.ts", "src/control/main.ts", "src/control/guardMain.ts", "src/control/reviewMain.ts", "src/auto/worker.ts"];
const SELF = ["scripts/test-changed.mjs"];
/** Suites that read every source (this selector's own checks run on the repo's graph): any change runs them */
export const ALWAYS = ["src/tests/test_changed.test.ts"];

/** The suites `npm test` runs, in its order: dist/tests/x.test.js */
export function suiteList(dir = root) {
  const script = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, "")).scripts.test;
  const at = script.indexOf("node --test ");
  if (at < 0) throw new Error("the test script has no `node --test` list");
  return script.slice(at + "node --test ".length).trim().split(/\s+/);
}

const toPosix = (p) => p.replace(/\\/g, "/");
const suiteSource = (suite) => suite.replace(/^dist\//, "src/").replace(/\.js$/, ".ts");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

// a static or literal specifier: quoted, or a template with no ${} (`import(\`./x.js\`)`)
const IMPORT = /\bfrom\s*(["'])([^"'\n]+)\1|\bimport\s*\(?\s*(["'])([^"'\n]+)\3|\bimport\s*\(\s*`([^`$\n]+)`/g;
/**
 * `import(` followed by a literal and its `)`, or by `)` alone (prose: "a computed import()", never
 * valid code): anything else loads a file the graph cannot name
 */
const LITERAL_IMPORT = /^\s*(?:(["'])[^"'\n]*\1|`[^`$\n]*`)?\s*\)/;

/**
 * The `import(<computed>)` lines of this repo, each read and found to load a file outside src/
 * (app/ui, app/scripts, scripts/: a change there runs every suite) or a module the same file names
 * in a string (new URL("../fs/backstopWatcher.js"), path.join(..., "quacktest", "runner.js")).
 * A computed import on any other line, or one of these lines edited, runs every suite: what it
 * loads is uncertain until someone reads it and adds the line here.
 */
export const AUDITED_IMPORTS = {
  "src/tests/app_ai.test.ts": [`const loadView = async (): Promise<AiView> => import(pathToFileURL(path.join(ui, "aiview.js")).href);`],
  "src/tests/app_approval.test.ts": [`const { chimeWav, chimeSamples } = await import(pathToFileURL(path.join(app, "scripts", "chime.mjs")).href);`],
  "src/tests/app_auto.test.ts": ["const loadUi = async <T>(file: string): Promise<T> => import(`${pathToFileURL(path.join(app, \"ui\", file)).href}?t=${Math.random()}`);"],
  "src/tests/app_gamecard.test.ts": [
    `const loadCard = async (): Promise<GameCard> => import(pathToFileURL(path.join(app, "ui", "gamecard.js")).href);`,
    `const i18n = await import(pathToFileURL(path.join(app, "ui", "i18n.js")).href);`,
  ],
  "src/tests/app_idle.test.ts": ["const loadIdle = async (): Promise<Idle> => import(`${pathToFileURL(path.join(app, \"ui\", \"idle.js\")).href}?t=${Math.random()}`);"],
  "src/tests/app_oldhub.test.ts": [
    `const loadOldHub = async (): Promise<OldHub> => import(pathToFileURL(path.join(app, "ui", "oldhub.js")).href);`,
    `import(pathToFileURL(path.join(app, "ui", "gamecard.js")).href);`,
  ],
  "src/tests/app_onboarding.test.ts": [
    `const load = async (): Promise<Tour> => import(pathToFileURL(path.join(app, "ui", "onboarding.js")).href);`,
    `const loadConnect = async (): Promise<Connect> => import(pathToFileURL(path.join(app, "ui", "connect.js")).href);`,
    `const { STUDIO_FRESH_MS } = await import(pathToFileURL(path.join(app, "ui", "connect.js")).href);`,
  ],
  "src/tests/app_queue.test.ts": [`const loadView = async (): Promise<View> => import(pathToFileURL(path.join(ui, "queueview.js")).href);`],
  "src/tests/backstop.test.ts": ["const { loadBackstop } = await import(${JSON.stringify(module)});"],
  "src/tests/bundle.test.ts": [`const { bundleHub } = await import(pathToFileURL(path.join(repo, "scripts", "bundle-hub.mjs")).href);`],
  "src/tests/changelog.test.ts": [
    `const changelog = await import(pathToFileURL(path.join(repo, "scripts", "changelog.mjs")).href);`,
    `const { refusal } = await import(pathToFileURL(path.join(repo, "scripts", "promote.mjs")).href);`,
  ],
  "src/tests/connect.test.ts": [`const { connectOutcome } = await import(pathToFileURL(path.join(ui, "aiview.js")).href);`],
  "src/tests/dev_version.test.ts": [`const devVersion = await import(pathToFileURL(script).href);`],
  "src/tests/quacktest.test.ts": [
    "const { LuneProcess } = await import(${JSON.stringify(new URL(`file:///${runner.replace(/\\\\/g, \"/\")}`).href)});",
    "const { engine } = await import(${JSON.stringify(new URL(`file:///${lune.replace(/\\\\/g, \"/\")}`).href)});",
    "const { treeSource } = await import(${JSON.stringify(new URL(`file:///${projectJs.replace(/\\\\/g, \"/\")}`).href)});",
  ],
  "src/tests/test_changed.test.ts": [`const sel = await import(pathToFileURL(path.join(repo, "scripts", "test-changed.mjs")).href);`],
  "src/tests/tree_cycle.test.ts": ["import(workerData.treeUrl).then(async ({ TreeManager }) => {"],
  "src/tests/watcher.test.ts": [
    "const { loadBackstop } = await import(${JSON.stringify(module)});",
    "const { FileWatcher } = await import(${JSON.stringify(pathToFileURL(path.join(dist, \"fs\", \"watcher.js\")).href)});",
  ],
};

/** The computed `import(...)` calls of a source, by line: [{ line, text }] (comment lines skipped) */
// The whole text, comments included (a line opening with /* can close it and go on with code), and
// `import` may stand on one line and its `(` on the next: a site is named by the line of `import`
function computedImports(text) {
  const out = [];
  const seen = new Set();
  // lines counted forward from the previous site, and the literal test reads only a short window
  let line = 1, at = 0;
  for (const m of text.matchAll(/\bimport\s*\(/g)) {
    if (LITERAL_IMPORT.test(text.slice(m.index + m[0].length, m.index + m[0].length + 400))) continue;
    for (let i = text.indexOf("\n", at); i !== -1 && i < m.index; i = text.indexOf("\n", i + 1)) line++;
    at = m.index;
    const start = text.lastIndexOf("\n", m.index - 1) + 1;
    const end = text.indexOf("\n", m.index);
    if (seen.has(line)) continue;
    seen.add(line);
    out.push({ line, text: text.slice(start, end < 0 ? undefined : end).trim() });
  }
  return out;
}
// .js and .ts only: a .mjs is a script or a bundle (bundle-hub.mjs's names are EXTRA_EDGES), never a module of src
// the whole file name, dots kept ("x.test.js" is x.test.ts), after an optional folder part
const NAMED = /["'`]((?:[^"'`\s]*[\\/])?)([A-Za-z0-9_.-]+)\.(?:js|ts)["'`?]/g;
const TYPE_ONLY = /^[ \t]*(?:import|export)[ \t]+type[ \t]+(?:\{[^}]*\}|[\w$*][\w$ \t,*]*)[ \t\r\n]*from[ \t]*(["'])[^"'\n]+\1;?/gm;
const lineAt = (text, i) => text.slice(text.lastIndexOf("\n", i - 1) + 1, i).trimStart();
/** Whether the end of `before` (a line up to a point) is outside every string: each quote kind closed */
const outsideStrings = (before) => ['"', "'", "`"].every((q) => (before.match(new RegExp(`(?<!\\\\)${q}`, "g")) ?? []).length % 2 === 0);
/** Comment lines name files in prose ("`hub.mjs`", "(main.js)"); code lines keep every string */
const codeLines = (text) => text.split("\n").map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? "" : l)).join("\n");

/** What a suite reaches that no string names: bundle-hub.mjs bundles the entry points from dist/ */
export const EXTRA_EDGES = { "src/tests/bundle.test.ts": ENTRY_POINTS };

/**
 * The modules a string naming a file can mean. The folder narrows it: the string's own
 * ("hub/main.js", "../fs/x.js"), else the string just before it in the same call
 * (`path.join(here, "..", "hub", "main.js")`). With no folder to tell, every module of that name.
 */
function named(file, text, m, candidates, folders) {
  if (candidates.length <= 1) return candidates;
  // dist/ mirrors src/: "dist/cli.js" is src/cli.ts
  const parentOf = (t) => path.posix.basename(path.posix.dirname(t));
  const folder = (s) => (s === "dist" ? "src" : s);
  // "../hub/../start.js" is "../start.js": the folder is read after normalizing, slashes either way
  const rel = m[1].replace(/\\/g, "/");
  const dirs = (rel ? path.posix.normalize(rel) : "").split("/").filter((s) => s && s !== "." && s !== "..");
  // a folder from a template (`${dir}/main.js`) could be any
  if (dirs.some((s) => /[${}]/.test(s))) return candidates;
  if (dirs.length) return candidates.filter((t) => parentOf(t) === folder(dirs[dirs.length - 1]));
  if (m[1]) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), rel + m[2] + ".ts"));
    return candidates.includes(target) ? [target] : candidates;
  }
  // the string before it counts as its folder only inside a flat call of plain arguments to a path
  // builder or reader, the shape of path.join(here, "..", "hub", "main.js") or read("ui", "main.js");
  // another call, an array or a nested call keeps every module
  const line = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
  const call = /\b(join|resolve|read\w*|exists\w*|stat\w*)\s*\(([^()[\]{}]*)$/.exec(line);
  const before = call && /["']([A-Za-z0-9_-]+)["']\s*,\s*$/.exec(call[2]);
  if (!before || !/^(\s*([A-Za-z_$][\w$.]*|"[^"]*"|'[^']*')\s*,)*\s*$/.test(call[2])) return candidates;
  // and only when that string is a folder of this repo ("hub", "ui"), not a word like "utf8"
  if (!folders.has(before[1])) return candidates;
  return candidates.filter((t) => parentOf(t) === folder(before[1]));
}

/** Folder names: every folder of src/, and the repo's folders two levels down (app/ui, plugin/sync) */
function folderNames(dir) {
  const out = new Set();
  const skip = new Set(["node_modules", ".git", "dist", "target"]);
  const visit = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !skip.has(e.name)) { out.add(e.name); if (depth > 1) visit(path.join(d, e.name), depth - 1); }
  };
  visit(dir, 2);
  visit(path.join(dir, "src"), 99);
  return out;
}

/** Every src/**\/*.ts with the modules it reaches directly; `unresolved` lists relative imports that name no file */
export function buildGraph(dir = root) {
  const files = walk(path.join(dir, "src")).map((f) => toPosix(path.relative(dir, f)));
  const known = new Set(files);
  const byName = new Map();
  for (const f of files) {
    const name = path.posix.basename(f, ".ts");
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(f);
  }
  const folders = folderNames(dir);
  const deps = new Map();
  const unresolved = [];
  const computed = new Map();
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    computed.set(f, computedImports(raw));
    // `import type` and `export type` statements leave nothing in dist/ (tsc drops them), and a
    // type broken by the change fails the build test:changed runs first, so they reach no suite
    const text = raw.replace(TYPE_ONLY, "");
    const out = new Set();
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[2] ?? m[4] ?? m[5];
      if (!spec.startsWith(".")) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      const ts = target.replace(/\.(m?js)$/, ".ts");
      if (known.has(ts)) out.add(ts);
      else if (known.has(target)) out.add(target);
      // only real imports, since a guard test's fixture holds `import ... from "./dist/..."` inside a
      // string: a `from` on a line opening with import, export or the `}` of a long one, and an
      // `import("...")` outside any string of its line
      else if (target.startsWith("src/") && (m[2] ? /^(import\b|export\b|\})/.test(lineAt(text, m.index + m[0].length)) : outsideStrings(lineAt(text, m.index)))) unresolved.push(`${f}: ${spec}`);
    }
    const code = codeLines(text);
    for (const m of code.matchAll(NAMED)) for (const t of named(f, code, m, byName.get(m[2]) ?? [], folders)) if (t !== f) out.add(t);
    for (const t of EXTRA_EDGES[f] ?? []) out.add(t);
    deps.set(f, out);
  }
  return { files, deps, unresolved, computed };
}

/** Files that reach `targets`, the targets included */
export function dependents(graph, targets) {
  const back = new Map();
  for (const [f, ds] of graph.deps) for (const d of ds) {
    if (!back.has(d)) back.set(d, new Set());
    back.get(d).add(f);
  }
  const seen = new Set(targets);
  const queue = [...targets];
  while (queue.length) for (const up of back.get(queue.pop()) ?? []) if (!seen.has(up)) { seen.add(up); queue.push(up); }
  return seen;
}

/**
 * The suites to run for `changes` ([{ status: "M" | "A" | "D" | "R" | ..., path }]): { all, reasons, suites }.
 * `all` is true when every suite must run, and `reasons` says why (or which change picked what).
 */
export function selectSuites(changes, dir = root) {
  const suites = suiteList(dir);
  const reasons = [];
  if (changes.length === 0) return { all: false, reasons: ["nothing changed"], suites: [] };
  for (const c of changes) {
    const p = toPosix(c.path);
    if (!/^[MA]$/.test(c.status)) reasons.push(`${p}: ${c.status === "D" ? "deleted" : c.status.startsWith("R") ? "renamed" : `git status ${c.status}`}`);
    else if (SELF.includes(p)) reasons.push(`${p}: the selector itself`);
    else if (!/^src\/.+\.ts$/.test(p) && !ROOT_DOC.test(p)) reasons.push(`${p}: outside src/**/*.ts (suites read such files without importing them)`);
    else if (ENTRY_POINTS.includes(p)) reasons.push(`${p}: an entry point the suites start as a process`);
  }
  const graph = buildGraph(dir);
  for (const u of graph.unresolved) reasons.push(`import names no file: ${u}`);
  // a computed import() loads what the graph cannot name: one nobody audited runs everything, and
  // so does a change to a file holding any (what it loads may be what changed)
  const changedSet = new Set(changes.map((c) => toPosix(c.path)));
  for (const [f, sites] of graph.computed) for (const s of sites) {
    if (!(AUDITED_IMPORTS[f] ?? []).includes(s.text)) reasons.push(`${f}:${s.line}: a computed import() not audited in AUDITED_IMPORTS`);
    else if (changedSet.has(f)) reasons.push(`${f}:${s.line}: the changed file holds a computed import()`);
  }
  // a path the graph lacks (a wrong case on Windows, a typo) reaches nothing it can name
  const inGraph = new Set(graph.files);
  const atRoot = new Set(fs.readdirSync(dir));
  for (const c of changes) {
    const p = toPosix(c.path);
    if (!/^[MA]$/.test(c.status)) continue;
    if (/^src\/.+\.ts$/.test(p) && !inGraph.has(p)) reasons.push(`${p}: no such file among the sources`);
    else if (ROOT_DOC.test(p) && !atRoot.has(p)) reasons.push(`${p}: no file of that exact name at the root`);
  }
  const onDisk = graph.files.filter((f) => /^src\/tests\/[^/]+\.test\.ts$/.test(f));
  const listed = new Set(suites.map(suiteSource));
  for (const f of onDisk) if (!listed.has(f)) reasons.push(`${f}: a suite npm test does not list`);
  for (const s of suites) if (!graph.deps.has(suiteSource(s))) reasons.push(`${s}: listed in npm test, no source at ${suiteSource(s)}`);
  if (reasons.length) return { all: true, reasons, suites };
  const changed = changes.map((c) => toPosix(c.path));
  const readers = new Map();
  const targetsOf = (p) => {
    if (!ROOT_DOC.test(p)) return [p];
    if (!readers.has(p)) readers.set(p, docReaders(p, graph, dir));
    return readers.get(p);
  };
  const reached = dependents(graph, changed.flatMap(targetsOf));
  const picked = suites.filter((s) => reached.has(suiteSource(s)) || ALWAYS.includes(suiteSource(s)));
  const count = (p) => { const up = dependents(graph, targetsOf(p)); return suites.filter((s) => up.has(suiteSource(s))).length; };
  const always = suites.filter((s) => ALWAYS.includes(suiteSource(s)));
  return { all: false, reasons: [...changed.map((p) => `${p}: reaches ${count(p)} suite(s)`), ...always.map((s) => `${s}: runs for any change`)], suites: picked };
}

const ROOT_DOC = /^[^/]+\.md$/;
const SCRIPT_DIRS = ["scripts", "app/scripts", "plugin/scripts"];

/** The modules of src/ that read a root Markdown file: they name it, or name a script that does (or a script naming such a script) */
function docReaders(doc, graph, dir) {
  const texts = new Map();
  const read = (f) => {
    // a file that cannot be read throws: the caller then runs every suite
    if (!texts.has(f)) texts.set(f, fs.readFileSync(path.join(dir, f), "utf8"));
    return texts.get(f);
  };
  // a missing script folder has no scripts; any other error throws (every suite runs)
  const list = (d) => { try { return fs.readdirSync(path.join(dir, d)); } catch (e) { if (e.code === "ENOENT") return []; throw e; } };
  const scripts = SCRIPT_DIRS.flatMap((d) => list(d).filter((n) => /\.(m?js|cjs)$/.test(n)).map((n) => `${d}/${n}`));
  const names = new Set([doc]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of scripts) {
      const n = path.posix.basename(s);
      if (!names.has(n) && [...names].some((x) => read(s).includes(x))) { names.add(n); grew = true; }
    }
  }
  return graph.files.filter((f) => { const text = read(f); return [...names].some((x) => text.includes(x)); });
}

function git(args, dir) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || r.error?.message || "").trim()}`);
  return r.stdout;
}

/** What changed since `base` (committed, staged, unstaged) plus untracked files, as [{ status, path }] */
export function changedFiles(base, dir = root) {
  const out = new Map();
  // a status other than M wins (a rename seen in one diff keeps everything running)
  const put = (status, p) => { if (!out.has(p) || out.get(p).status === "M") out.set(p, { status, path: p }); };
  // base to the disk, and base to the index: a staged change undone only on disk is still named
  for (const cached of [[], ["--cached"]]) {
    const diff = git(["-c", "core.quotepath=off", "diff", ...cached, "--name-status", "-M", "-z", base], dir).split("\0").filter(Boolean);
    for (let i = 0; i < diff.length; ) {
      const status = diff[i++];
      if (/^[RC]/.test(status)) { put(status, diff[i]); put(status, diff[i + 1]); i += 2; }
      else { put(status, diff[i]); i += 1; }
    }
  }
  for (const f of git(["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard", "-z"], dir).split("\0").filter(Boolean)) if (!out.has(f)) out.set(f, { status: "A", path: f });
  return [...out.values()];
}

/**
 * --files: the paths named, with the status git gives them against HEAD (a rename's new name is R,
 * not M), a path missing from the disk D, one HEAD lacks A; and every deletion, rename or copy
 * git sees against HEAD, named or not: a list from `git diff --name-only` carries only a rename's
 * new name, and the old one is what a suite still loads
 */
export function filesChanges(paths, dir = root) {
  const view = new Map(changedFiles("HEAD", dir).map((c) => [c.path, c]));
  const inHead = (p) => spawnSync("git", ["cat-file", "-e", `HEAD:${p}`], { cwd: dir, windowsHide: true }).status === 0;
  const out = new Map();
  for (const p of paths) out.set(p, view.get(p) ?? { status: !fs.existsSync(path.join(dir, p)) ? "D" : inHead(p) ? "M" : "A", path: p });
  for (const c of view.values()) if (!/^[MA]$/.test(c.status) && !out.has(c.path)) out.set(c.path, c);
  return [...out.values()];
}

function run(cmd, args, shell = false) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell, windowsHide: true });
  return r.status ?? 1;
}

// run as a script (a junction or a drive letter in another case still counts)
const same = (a, b) => { try { a = fs.realpathSync(a); b = fs.realpathSync(b); } catch {} return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b; };
if (process.argv[1] && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const known = new Set(["--base", "--files", "--list"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && !known.has(a)) { console.error(`test:changed: unknown option ${a}`); process.exit(2); }
    if (argv.indexOf(a) !== i) { console.error(`test:changed: ${a} given twice`); process.exit(2); }
    if (a === "--base" || a === "--files") i++;
    else if (!a.startsWith("--")) { console.error(`test:changed: ${a}: name files with --files a,b`); process.exit(2); }
  }
  const opt = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { console.error(`test:changed: ${name} needs a value`); process.exit(2); }
    return v;
  };
  const listOnly = argv.includes("--list");
  // ./src/x.ts, src\x.ts and an absolute path are the same repo path
  const repoPath = (p) => toPosix(path.relative(root, path.resolve(root, p)));
  const files = opt("--files");
  const base = opt("--base");
  const listed = files === undefined ? null : files.split(",").map((p) => p.trim()).filter(Boolean);
  if (listed && listed.length === 0) { console.error("test:changed: --files names no file"); process.exit(2); }
  let result;
  let changes = [];
  try {
    // a ref, never an option git would read (`--base -R`), resolved before the diff
    const commit = (ref) => git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], root).trim();
    changes = listed ? filesChanges(listed.map(repoPath)) : changedFiles(base !== undefined ? commit(base) : git(["merge-base", "HEAD", "origin/hub"], root).trim());
    result = selectSuites(changes);
  } catch (e) {
    let suites;
    try { suites = suiteList(); } catch (e2) { console.error(`test:changed: ${e2.message}`); process.exit(2); }
    result = { all: true, reasons: [`could not tell what changed: ${e.message}`], suites };
    changes = [{ status: "?", path: "?" }];
  }
  console.log(result.all ? `test:changed: every suite (${result.suites.length}), because:` : `test:changed: ${result.suites.length} of ${suiteList().length} suites`);
  for (const r of result.reasons) console.log(`  ${r}`);
  if (!result.all) for (const s of result.suites) console.log(`  - ${s}`);
  if (listOnly || changes.length === 0) process.exit(0);
  // the build runs even when no suite does: it is the check of what `import type` carries
  let code = run("npm", ["run", "build"], true);
  if (code === 0 && result.suites.length === 0) process.exit(0);
  if (code === 0) code = run(process.execPath, [path.join(root, "scripts", "fetch-lune.mjs")]);
  if (code === 0) code = run(process.execPath, ["--test", ...result.suites]);
  process.exit(code);
}
