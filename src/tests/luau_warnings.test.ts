import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject, SELENE_RULES } from "../analyze/analyze.js";
import { runAnalyze } from "../analyze/command.js";
import { parseLuau } from "../analyze/luau/parser.js";
import { resolveScopes } from "../analyze/luau/scope.js";
import { warningsOf } from "../analyze/luau/warnings.js";
import { findSelene, withSelene } from "../analyze/selene.js";
import { ResidentAnalysis } from "../auto/resident.js";
import { reviewText } from "../control/review.js";
import { removeDir } from "./removeDir.js";

// The four selene rules Quack's linter took over last (shadowing, unbalanced_assignments,
// unscoped_variables, deprecated). Before the switch both ran over four games (2,759 scripts,
// 02/01/27): every warning selene gave was given here too, on the same line and column, but one,
// which was selene's own mistake (a local seen from inside its own initializer).
const warn = (src: string) => {
  const chunk = parseLuau(src);
  return warningsOf(chunk, resolveScopes(chunk)).map((w) => `${src.slice(0, w.at).split("\n").length} ${w.rule} ${w.message}`);
};

test("warnings: shadowing, by what is in sight where the local is made", () => {
  assert.deepEqual(
    warn(`local x = 1
if x then
  local x = 2
  local x = 3
  local y = x
end
if x then local y = 4 end
local function f(x) return x end
for _ = 1, 5 do for _ = 1, 5 do end end
local z = (function() local z = 1 return z end)()
for i, v in {} do local i = v end
local M = {}
function M:a() return function(self) return self end end
function M:b() local o = {} function o:c() return self end return o end`),
    [
      "3 shadowing `x` hides the `x` of line 1",
      "4 shadowing `x` hides the `x` of line 3",
      "8 shadowing `x` hides the `x` of line 1",
      "11 shadowing `i` hides the `i` of line 11",
      "13 shadowing `self` hides the `self` of line 13",
    ],
  );
});

test("warnings: unbalanced assignments; a call, `...` or a nil at the end is on purpose", () => {
  assert.deepEqual(
    warn(`local a, b, c = 1
a, b, c = 1, 2
a, b, c = 1, 2, 3
a, b, c = call()
a, b, c = call(), 2
a, b, c = 1, call()
local d, e, f
d, e, f = nil
local g, h, i = 1, 2, 3, 4
d = 1, 2
e, f = ...
g, h = (call())`).map((w) => w.split(":")[0]),
    [
      "1 unbalanced-assignments 3 names for 1 value",
      "2 unbalanced-assignments 3 names for 2 values",
      "5 unbalanced-assignments 3 names for 2 values",
      "9 unbalanced-assignments 4 values for 3 names",
      "10 unbalanced-assignments 2 values for 1 name",
      "12 unbalanced-assignments 2 names for 1 value",
    ],
  );
});

test("warnings: unscoped variables; a global function, `_` and Roblox's own globals are not", () => {
  assert.deepEqual(
    warn(`count = 1
local known = 1
known = 2
_ = 3
function helper() end
function M.x() end
shared.value = 1
pcall(function() count += 1 end)`).map((w) => w.split(" ").slice(0, 3).join(" ")),
    ["1 unscoped-variables `count`", "8 unscoped-variables `count`"],
  );
});

test("warnings: deprecated members of what a script names without guessing", () => {
  const found = warn(`local Market = game:GetService("MarketplaceService")
Market:GetProductInfo(1)
script.ChildAdded:connect(print)
workspace:FindPartOnRay(ray)
table.foreach({}, print)
print(table.getn({}))
Instance.new("Part", workspace)
Instance.new("Part", nil)
local filter = Enum.RaycastFilterType.Blacklist
local mine = { connect = function() end }
mine:connect()
local table = { getn = print }
table.getn()
local other = something()
other:connect(print)
Market:GetProductInfoAsync(1)`);
  assert.deepEqual(found.map((w) => w.split(" ").slice(0, 2).join(" ")), [2, 3, 4, 5, 6, 7, 9].map((n) => `${n} deprecated`), found.join("\n"));
});

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quack-warn-"));
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  return root;
}

test("quack analyze: warnings are counted, listed for the files named, silenced by either comment, and never fail it", async (t) => {
  const root = project({
    "sync/ReplicatedStorage/A.luau": `local a = 1
do local a = 2 print(a) end
do local a = 3 print(a) end -- quack: allow(shadowing)
-- selene: allow(unbalanced_assignments)
local b, c = 1
return { a, b, c }
`,
  });
  t.after(() => removeDir(root));
  const run = async (more: object) => {
    const out: string[] = [];
    const code = await runAnalyze({ cwd: root, files: [], json: false, out: (l) => out.push(l), ...more });
    return { code, text: out.join("\n") };
  };
  const whole = await run({});
  assert.equal(whole.code, 0);
  assert.match(whole.text, /^Nothing found[\s\S]*\n1 warning \(--warnings lists them\)/);
  const listed = /^sync\/ReplicatedStorage\/A\.luau:2:10 {2}shadowing {2}`a` hides the `a` of line 1 \(warning\)\n/;
  const named = await run({ files: ["sync/ReplicatedStorage/A.luau"] });
  assert.equal(named.code, 0);
  assert.match(named.text, listed);
  assert.match((await run({ warnings: true })).text, listed);
});

test("the review after an edit gives the warnings the edit brought, not the ones already there", async (t) => {
  const file = "sync/ReplicatedStorage/A.luau";
  const root = project({ [file]: "local a = 1\ndo local a = 2 print(a) end\nreturn a\n" });
  t.after(() => removeDir(root));
  const abs = path.join(root, file);
  const resident = new ResidentAnalysis();
  // with no run before the edit there is nothing to call new
  assert.deepEqual((await new ResidentAnalysis().run({ root, placeFolders: [], files: [abs] })).warnings, []);
  await resident.run({ root, placeFolders: [] });
  await new Promise((r) => setTimeout(r, 120));
  // the old warning moves down a line and names another line: still the same one
  fs.writeFileSync(abs, "-- a note\nlocal a = 1\ndo local a = 2 print(a) end\nscore = 1\nreturn a\n");
  const answer = await resident.run({ root, placeFolders: [], files: [abs] });
  assert.deepEqual(answer.findings, []);
  assert.deepEqual(answer.warnings.map((w) => `${w.line} ${w.rule}`), ["4 unscoped-variables"]);
  // the same words again are another warning
  await new Promise((r) => setTimeout(r, 120));
  fs.writeFileSync(abs, "-- a note\nlocal a = 1\ndo local a = 2 print(a) end\nscore = 1\ndo local a = 3 print(a) end\nreturn a\n");
  const again = await resident.run({ root, placeFolders: [], files: [abs] });
  assert.deepEqual(again.warnings.map((w) => `${w.line} ${w.rule}`), ["5 shadowing"]);
  assert.match(reviewText({ findings: [], elsewhere: [], warnings: answer.warnings }), /^1 new warning in the file\(s\) just edited/);
  assert.equal(reviewText({ findings: [], elsewhere: [], warnings: [] }), "");
});

test("quack analyze --linter selene: a project folder with brackets in its name is read, not taken for a pattern", async (t) => {
  if (spawnSync(findSelene(), ["--version"], { windowsHide: true }).status !== 0) return t.skip("no selene installed");
  const outer = project({ "Game [DEV]/sync/ReplicatedStorage/A.luau": "print(Missing)\nreturn nil\n" });
  t.after(() => removeDir(outer));
  const out: string[] = [];
  const code = await runAnalyze({ cwd: path.join(outer, "Game [DEV]"), files: [], json: true, linter: "selene", out: (l) => out.push(l) });
  const report = JSON.parse(out.join("\n"));
  assert.deepEqual(report.findings.map((f: { rule: string; line: number; file: string }) => [f.rule, f.line, path.basename(f.file)]), [["selene:undefined_variable", 1, "A.luau"]]);
  assert.equal(code, 1);
});

test("quack analyze --linter selene: selene's findings in place of the linter's, the place's own checks kept; none installed is said", async (t) => {
  const root = project({
    "sync/ReplicatedStorage/M.luau": "local M = {}\nM.Real = 1\nreturn M\n",
    "sync/ReplicatedStorage/A.luau": "local M = require(game:GetService(\"ReplicatedStorage\").M)\nM.Gone() print(Missing)\nreturn nil\n",
  });
  t.after(() => removeDir(root));
  const report = loadProject(root, {}).report();
  const rules = (list: { rule: string; line: number }[]) => list.map((f) => `${f.rule} ${f.line}`).sort();
  assert.deepEqual(rules(report.findings), ["missing-member 2", "undefined-variable 2"]);
  const at = { filename: "sync/ReplicatedStorage/A.luau", span: { start_line: 1, start_column: 14 } };
  const diagnostic = { type: "Diagnostic", severity: "Error", code: "undefined_variable", message: "`Missing` is not defined", primary_label: at };
  const answer = [diagnostic, { ...diagnostic, severity: "Warning", code: "shadowing" }, { type: "Summary", errors: 1 }].map((l) => JSON.stringify(l)).join("\n");
  const swapped = withSelene(report, answer, SELENE_RULES);
  assert.deepEqual(rules(swapped.findings), ["missing-member 2", "selene:undefined_variable 2"]);
  assert.deepEqual(rules(swapped.warnings), ["selene:shadowing 2"]);
  const kept = process.env.QUACK_SELENE;
  process.env.QUACK_SELENE = path.join(root, "no-selene");
  try {
    const out: string[] = [];
    assert.equal(await runAnalyze({ cwd: root, files: [], json: false, linter: "selene", out: (l) => out.push(l) }), 1);
    assert.match(out.join("\n"), /^selene could not run/);
  } finally {
    if (kept === undefined) delete process.env.QUACK_SELENE;
    else process.env.QUACK_SELENE = kept;
  }
});
