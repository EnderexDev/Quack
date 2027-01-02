import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./removeDir.js";

// quack types: Luau's own checker (the pinned luau-lsp) with Roblox's definitions and the place's
// tree. Each test uses the real one, as the app ships it.
const base = fs.mkdtempSync(path.join(os.tmpdir(), "quack-types-"));
const { analyzeFindings, runTypes, TypeService } = await import("../types/check.js");
const { QuackHub } = await import("../hub/hub.js");
const { saveRegistry } = await import("../hub/registry.js");
const { findTypeChecker } = await import("../types/luauLsp.js");
const { TypeServer } = await import("../types/server.js");

test.after(() => removeDir(base));

const missing = () => (findTypeChecker() ? undefined : "no luau-lsp: node scripts/fetch-luau-lsp.mjs");

let made = 0;
function project(name = ""): { root: string; file: (rel: string) => string } {
  const root = path.join(base, `p${++made}`, name);
  const files: Record<string, string> = {
    "sync/ReplicatedStorage/Prices.luau": "--!strict\nlocal Prices = {}\nfunction Prices.of(level: number): number\n\treturn level * 10\nend\nreturn Prices\n",
    "sync/ReplicatedStorage/Shop.luau": '--!strict\nlocal Prices = require(script.Parent.Prices)\nlocal part = Instance.new("Part")\npart.Anchord = true\nreturn Prices.of("two")\n',
    "sync/ReplicatedStorage/Fine.luau": "--!strict\nlocal unused = 1\nreturn math.floor(2.5)\n",
  };
  const script = (name: string) => ({ name, className: "ModuleScript", filePaths: [`sync/ReplicatedStorage/${name}.luau`] });
  files["sourcemap.json"] = JSON.stringify({ name: "Game", className: "DataModel", children: [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [script("Prices"), script("Shop"), script("Fine"), { name: "Empty", className: "Folder" }] }] });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return { root, file: (rel) => path.join(root, "sync", "ReplicatedStorage", rel) };
}

test("types: a file's errors through an open server, a dependency's change included, and the server is closed when unused", { skip: missing() }, async () => {
  const { root, file } = project();
  const service = new TypeService({ placeFolders: async () => [], idleMs: 4000 });
  try {
    const first = await service.check({ root, files: [file("Shop.luau"), file("Fine.luau")] });
    assert.equal(first.error, undefined);
    // the module's type came through the sourcemap, the property through Roblox's definitions
    assert.deepEqual(first.findings.map((f) => `${path.basename(f.file)}:${f.line} ${f.rule}`), ["Shop.luau:4 type-error", "Shop.luau:5 type-error"], JSON.stringify(first.findings));
    assert.match(first.findings[0].message, /Anchord/);
    assert.equal(service.size, 1);

    fs.writeFileSync(file("Prices.luau"), "--!strict\nlocal Prices = {}\nfunction Prices.of(level: string): number\n\treturn #level\nend\nreturn Prices\n");
    await new Promise((r) => setTimeout(r, 300));
    const second = await service.check({ root, files: [file("Shop.luau")] });
    assert.deepEqual(second.findings.map((f) => f.line), [4], "the required module was read again");

    // an instance that is not a script counts, and one made in Studio later reaches the open server
    fs.writeFileSync(file("Shop.luau"), '--!strict\nlocal storage = game:GetService("ReplicatedStorage")\nprint(storage.Empty.Name)\nreturn storage.Later.Name\n');
    const before = await service.check({ root, files: [file("Shop.luau")] });
    assert.deepEqual(before.findings.map((f) => f.line), [4], JSON.stringify(before.findings));
    const map = JSON.parse(fs.readFileSync(path.join(root, "sourcemap.json"), "utf8"));
    map.children[0].children.push({ name: "Later", className: "Folder" });
    fs.writeFileSync(path.join(root, "sourcemap.json"), JSON.stringify(map));
    const after = await service.check({ root, files: [file("Shop.luau")] });
    assert.deepEqual(after.findings, []);

    // the project's own configuration, and one file under two names
    fs.writeFileSync(file("Loose.luau"), "local wrong: string = 1\nreturn wrong\n");
    const loose = [file("Loose.luau"), `${root}/sync/./ReplicatedStorage/Loose.luau`];
    assert.deepEqual((await service.check({ root, files: loose })).findings, []);
    fs.writeFileSync(path.join(root, ".luaurc"), '{ "languageMode": "strict" }');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await service.check({ root, files: loose })).findings.length, 1);
    await new Promise((r) => setTimeout(r, 4500));
    assert.equal(service.size, 0);
  } finally {
    service.stop();
  }
});

test("types: the whole project in a folder with an accent gives the same errors, none of a require", { skip: missing() }, async () => {
  const { root } = project("Ação [DEV]");
  const service = new TypeService({ placeFolders: async () => [] });
  try {
    const all = await service.check({ root, files: [] });
    assert.equal(all.error, undefined);
    assert.deepEqual(all.findings.map((f) => `${path.basename(f.file)}:${f.line}`), ["Shop.luau:4", "Shop.luau:5"], JSON.stringify(all.findings));
    assert.equal(all.files, 3);
  } finally {
    service.stop();
  }
});

test("types: a service the sourcemap leaves out is still a member of game, and a wrong name still is not", { skip: missing() }, async () => {
  const { root, file } = project();
  // Quack's sourcemap has no Players (nothing in it in edit mode)
  fs.writeFileSync(file("Services.luau"), '--!strict\nprint(game.Players.LocalPlayer, game.Teams:GetTeams(), game.TextChatService.ChatVersion)\nprint(game.ReplicatedStorage.Empty.Name)\nprint(game.Playerz)\nlocal wrong: number = game.Players\nreturn wrong\n');
  const service = new TypeService({ placeFolders: async () => [] });
  try {
    const { findings, error } = await service.check({ root, files: [file("Services.luau")] });
    assert.equal(error, undefined);
    assert.deepEqual(findings.map((f) => f.line), [4, 5], JSON.stringify(findings));
  } finally {
    service.stop();
  }
});

test("types: a checker that cannot start is named in the answer", { skip: missing() }, async () => {
  const { root, file } = project();
  const broken = path.join(base, process.platform === "win32" ? "broken-lsp.exe" : "broken-lsp");
  fs.writeFileSync(broken, "not a program", { mode: 0o755 });
  const kept = process.env.QUACK_LUAU_LSP;
  process.env.QUACK_LUAU_LSP = broken;
  const service = new TypeService({ placeFolders: async () => [] });
  try {
    for (const files of [[], [file("Shop.luau")]]) assert.match((await service.check({ root, files })).error ?? "", process.platform === "win32" ? /^luau-lsp could not start \(/ : /^luau-lsp/);
  } finally {
    service.stop();
    if (kept === undefined) delete process.env.QUACK_LUAU_LSP;
    else process.env.QUACK_LUAU_LSP = kept;
  }
});

test("types: many files are opened together, so none makes the checker start the others again", { skip: missing() }, async () => {
  const { root, file } = project();
  const checker = findTypeChecker()!;
  const server = new TypeServer(checker, root, path.join(root, "sourcemap.json"));
  const sent: string[] = [];
  const send = (server as any).send.bind(server);
  (server as any).send = (m: { method?: string }) => {
    if (m.method?.startsWith("textDocument/")) sent.push(m.method.slice(13));
    send(m);
  };
  try {
    const found = await server.check([file("Shop.luau"), file("Fine.luau")]);
    assert.deepEqual(found.map((f) => f.line), [4, 5]);
    assert.deepEqual(sent, ["didOpen", "didOpen", "diagnostic", "diagnostic", "didClose", "didClose"]);
    // one that went away ends the answer, and what was opened is closed
    sent.length = 0;
    await assert.rejects(server.check([file("Fine.luau"), file("Gone.luau")]), /ENOENT/);
    assert.deepEqual(sent, ["didOpen", "didClose"]);
    assert.ok(server.alive);
  } finally {
    server.stop();
  }
});

test("types: --new gives only what the edit brought; the whole project and the command's exit codes", { skip: missing() }, async () => {
  const { root, file } = project();
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  git("init");
  git("add", "sync");
  git("commit", "-m", "start");
  const run = async (files: string[], onlyNew = false) => {
    const out: string[] = [];
    const code = await runTypes({ cwd: root, files, onlyNew, json: false, out: (l) => out.push(l) });
    return { code, text: out.join("\n") };
  };
  const [clean, old, whole] = await Promise.all([run(["Fine.luau"].map(file)), run([file("Shop.luau")], true), run([])]);
  assert.equal(clean.code, 0, clean.text);
  assert.match(clean.text, /^No type error in 1 script/);
  assert.equal(old.code, 0, old.text);
  assert.match(old.text, /^No type error since HEAD/);
  assert.equal(whole.code, 1);
  assert.match(whole.text, /sync\/ReplicatedStorage\/Shop\.luau:4:\d+ {2}type-error[\s\S]*2 type errors in 3 scripts/);

  fs.writeFileSync(file("Shop.luau"), `-- moved down\n${fs.readFileSync(file("Shop.luau"), "utf8").replace("return Prices", "part.Nope = 1\nreturn Prices")}`);
  const edited = await run([file("Shop.luau")], true);
  assert.equal(edited.code, 1);
  assert.match(edited.text, /Shop\.luau:6:\d+ {2}type-error {2}.*Nope[\s\S]*\n1 type error since HEAD/);

  // an error a changed module brings to a file nobody touched is new too
  git("add", "sync");
  git("commit", "-m", "shop");
  fs.writeFileSync(file("Prices.luau"), "--!strict\nlocal Prices = {}\nreturn Prices\n");
  const caller = await run([file("Shop.luau")], true);
  assert.equal(caller.code, 1, caller.text);
  assert.match(caller.text, /type-error {2}.*'?of'?[\s\S]*1 type error since HEAD/);

  // ...and so is one from a module deleted with its folder
  git("checkout", "--", "sync");
  const deep = file("Deep/Inner.luau");
  fs.mkdirSync(path.dirname(deep));
  fs.writeFileSync(deep, "return { value = 1 }\n");
  fs.writeFileSync(file("Uses.luau"), '--!strict\nlocal Inner = require("./Deep/Inner")\nlocal text: string = "a"\nprint(text)\nlocal wrong: string = 1\nreturn Inner.value\n');
  git("add", "sync");
  git("commit", "-m", "deep");
  const uses = () => run([file("Uses.luau")], true);
  assert.equal((await uses()).code, 0);
  fs.rmSync(path.dirname(deep), { recursive: true });
  assert.match((await uses()).text, /1 type error since HEAD/);
  git("checkout", "--", "sync");

  // the old error fixed and the same one made on another line: new; lines added above it: still old
  const text = fs.readFileSync(file("Uses.luau"), "utf8");
  fs.writeFileSync(file("Uses.luau"), `-- one\n-- two\n${text}`);
  assert.equal((await uses()).code, 0);
  fs.writeFileSync(file("Uses.luau"), text.replace('"a"', "1").replace("wrong: string = 1", 'wrong: string = "b"'));
  assert.match((await uses()).text, /Uses\.luau:3:\d+[\s\S]*1 type error since HEAD/);

  // a require that was broken already stays old when another script goes
  fs.writeFileSync(file("Uses.luau"), '--!strict\nlocal Lost = require("./Lost")\nlocal Inner = require("./Deep/Inner")\nreturn { Lost, Inner }\n');
  git("add", "sync");
  git("commit", "-m", "lost");
  fs.rmSync(path.dirname(deep), { recursive: true });
  const lost = (await uses()).text;
  assert.match(lost, /Uses\.luau:3:\d+ {2}type-error {2}Unknown require[\s\S]*\n1 type error since HEAD/);

  // a name with a space, and a folder's own init
  git("checkout", "--", "sync");
  fs.writeFileSync(file("Shop [old] Handler.luau"), "return 1\n");
  fs.mkdirSync(file("Pack"));
  fs.writeFileSync(file("Pack/init.luau"), "return 2\n");
  fs.writeFileSync(file("Uses.luau"), '--!strict\nlocal a = require("./Shop [old] Handler")\nlocal b = require("./Pack")\nreturn { a, b }\n');
  git("add", "sync");
  git("commit", "-m", "names");
  fs.rmSync(file("Shop [old] Handler.luau"));
  fs.rmSync(file("Pack"), { recursive: true });
  assert.match((await uses()).text, /2 type errors since HEAD/);

  // one broken before, with the name of another that was deleted, stays old
  git("checkout", "--", "sync");
  fs.writeFileSync(file("Uses.luau"), '--!strict\nlocal a = require(script.Parent.Nowhere.Inner)\nreturn a\n');
  git("add", "sync");
  git("commit", "-m", "namesake");
  fs.rmSync(path.dirname(deep), { recursive: true });
  assert.match((await uses()).text, /^No type error since HEAD/);

  // git that cannot answer is said
  fs.renameSync(path.join(root, ".git"), path.join(root, "git-away"));
  const noGit = await uses();
  assert.equal(noGit.code, 1);
  assert.match(noGit.text, /could not run: --new compares with git's HEAD, and git could not answer/);

  assert.equal((await run(["nothing.luau"])).code, 1);
  assert.equal((await run([], true)).code, 1);
});

test("types: a server at work is not closed for another project's, and a missing file does not close it", { skip: missing() }, async () => {
  const projects = [project(), project(), project()];
  const service = new TypeService({ placeFolders: async () => [], max: 1, idleMs: 60_000 });
  try {
    const answers = await Promise.all(projects.map((p) => service.check({ root: p.root, files: [p.file("Shop.luau")] })));
    for (const a of answers) assert.deepEqual([a.error, a.findings.length], [undefined, 2]);
    assert.equal(service.size, 1);
    const last = projects[2];
    assert.match((await service.check({ root: last.root, files: [last.file("Gone.luau")] })).error ?? "", /ENOENT/);
    assert.equal(service.size, 1);
  } finally {
    service.stop();
  }
});

test("types: a checker that cannot run is an error, never a clean answer", { skip: missing() }, async () => {
  const { root, file } = project();
  const broken = path.join(base, process.platform === "win32" ? "broken.exe" : "broken");
  fs.writeFileSync(broken, "not a program", { mode: 0o755 });
  const kept = process.env.QUACK_LUAU_LSP;
  process.env.QUACK_LUAU_LSP = broken;
  const service = new TypeService({ placeFolders: async () => [] });
  try {
    assert.ok((await service.check({ root, files: [file("Fine.luau")] })).error);
    assert.ok((await service.check({ root, files: [] })).error);
    assert.equal(service.size, 0);
  } finally {
    service.stop();
    if (kept === undefined) delete process.env.QUACK_LUAU_LSP;
    else process.env.QUACK_LUAU_LSP = kept;
  }
});

test("types: the analyzer's errors, its lint warnings left out", () => {
  const root = path.resolve("/p");
  const found = analyzeFindings("sync/A (1).luau(3,5): TypeError: Type 'string' could not be converted\r\nsync/B.luau(1,1): LocalUnused: x\nsync/C.luau [game/ReplicatedStorage/C [old]](2,1): SyntaxError: Expected 'end'\nnoise\n", root);
  assert.deepEqual(found.map((f) => [path.relative(root, f.file).replace(/\\/g, "/"), f.line, f.column, f.rule]), [["sync/A (1).luau", 3, 5, "type-error"], ["sync/C.luau", 2, 1, "syntax-error"]]);
});

test("hub: /api/types checks a project's files, and refuses a folder that is not a project", { skip: missing() }, async () => {
  const { root, file } = project();
  const registryFile = path.join(base, "hub-dev.json");
  saveRegistry(registryFile, { places: {} });
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
  const hub = new QuackHub({ port, registryFile, daemonCli: "none", log: () => {} });
  await hub.start();
  const post = async (body: object) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/types`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    const good = await post({ root, files: [file("Shop.luau")] });
    assert.equal(good.status, 200);
    assert.deepEqual(good.body.findings.map((f: any) => f.line), [4, 5]);
    for (const bad of [{ root: base }, { root: file("Shop.luau") }, { root, files: ["Shop.luau"] }, { root, files: [file("Gone.luau")] }, {}]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  } finally {
    await hub.stop();
  }
});
