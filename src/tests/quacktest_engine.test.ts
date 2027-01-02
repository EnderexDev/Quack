import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeDir } from "./removeDir.js";

// What only Quack's own engine does (engine/): a change is told as it happens, Destroy is not a
// Parent set to nil, and the run goes to Lune when the engine cannot start. The specs both engines
// share are in quacktest.test.ts and quacktest_tags.test.ts, which run on either one.
const base = fs.mkdtempSync(path.join(os.tmpdir(), "quack-engine-"));
process.env.QUACK_TEST_CACHE = path.join(base, "cache");
const { engine, findLune } = await import("../quacktest/lune.js");
const { executeTests } = await import("../quacktest/execute.js");
const { StandbyPool } = await import("../quacktest/pool.js");
const { reportText } = await import("../quacktest/report.js");

test.after(() => removeDir(base));

let made = 0;
function project(specs: Record<string, string>): string {
  const root = path.join(base, `p${++made}`);
  const files: Record<string, string> = { "sync/ReplicatedStorage/A.luau": "return { limit = math.floor(2.5), kind = typeof }" };
  for (const [name, text] of Object.entries(specs)) files[`tests/${name}`] = `local T = require("@quack/test")\nlocal expect = T.expect\n${text}`;
  files["sourcemap.json"] = JSON.stringify({
    name: "Game",
    className: "DataModel",
    children: [
      { name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "A", className: "ModuleScript", filePaths: ["sync\\ReplicatedStorage\\A.luau"] }] },
      { name: "Workspace", className: "Workspace", children: [{ name: "Odd", className: "NoSuchClass" }, { name: "Twin", className: "Part" }, { name: "Twin", className: "Model" }] },
    ],
  });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const own = () => engine()?.kind === "quack";

async function allPass(specs: Record<string, string>, count: number): Promise<void> {
  const report = await executeTests({ root: project(specs), engine: "quack" });
  assert.equal(report.stats.engine, "quack");
  assert.equal(report.stats.passed, count, reportText(report, true));
  assert.equal(report.rows.length, count, reportText(report, true));
}

test("engine: property, attribute and child signals come from the write itself, deferred and in order", async (t) => {
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    "SignalsSpec.luau": `return {
  ["a property changed and back in one go still fires, once, after the code yields"] = function()
    local part = Instance.new("Part")
    local fired = 0
    part:GetPropertyChangedSignal("Transparency"):Connect(function() fired += 1 end)
    part.Transparency = 0.5
    part.Transparency = 0
    expect(fired).toBe(0)
    task.wait()
    expect(fired).toBe(1)
    part.Transparency = 0
    task.wait()
    expect(fired).toBe(1)
  end,
  ["Changed names the property; a ValueBase's gives each value"] = function()
    local part, names = Instance.new("Part"), {}
    part.Changed:Connect(function(name) table.insert(names, name) end)
    part.Anchored = true
    part.Name = "Block"
    local value, seen = Instance.new("IntValue"), {}
    value.Changed:Connect(function(v) table.insert(seen, v) end)
    value.Value = 1
    value.Value = 2
    value.Name = "Coins"
    task.wait()
    expect(names).toEqual({ "Anchored", "Name" })
    expect(seen).toEqual({ 1, 2 })
  end,
  ["attributes"] = function()
    local part, names, hp = Instance.new("Part"), {}, 0
    part:SetAttribute("Hp", 5)
    part.AttributeChanged:Connect(function(name) table.insert(names, name) end)
    part:GetAttributeChangedSignal("Hp"):Connect(function() hp += 1 end)
    part:SetAttribute("Hp", 5)
    part:SetAttribute("Hp", 6)
    part:SetAttribute("Other", true)
    part:SetAttribute("Hp", nil)
    task.wait()
    expect(names).toEqual({ "Hp", "Other", "Hp" })
    expect(hp).toBe(1)
  end,
  ["a child that came and went in one go is told both ways, and a move inside is not"] = function()
    local outer, inner, log = Instance.new("Folder"), Instance.new("Folder"), {}
    inner.Name = "inner"
    inner.Parent = outer
    outer.ChildAdded:Connect(function(c) table.insert(log, "+" .. c.Name) end)
    outer.ChildRemoved:Connect(function(c) table.insert(log, "-" .. c.Name) end)
    outer.DescendantAdded:Connect(function(c) table.insert(log, "d+" .. c.Name) end)
    outer.DescendantRemoving:Connect(function(c) table.insert(log, "d-" .. c.Name) end)
    local part = Instance.new("Part")
    part.Name = "p"
    part.Parent = outer
    part.Parent = inner
    part.Parent = nil
    task.wait()
    expect(log).toEqual({ "+p", "d+p", "-p", "d-p" })
  end,
  ["a handler disconnected before its turn does not run; one connected after the change hears nothing"] = function()
    local part, fired = Instance.new("Part"), 0
    local connection = part:GetPropertyChangedSignal("Name"):Connect(function() fired += 1 end)
    part.Name = "a"
    connection:Disconnect()
    part:GetPropertyChangedSignal("Name"):Connect(function() fired += 10 end)
    task.wait()
    expect(fired).toBe(0)
  end,
  ["a handler connected between two changes hears the second, once"] = function()
    local part, first, second = Instance.new("Part"), 0, 0
    local signal = part:GetPropertyChangedSignal("Transparency")
    signal:Connect(function() first += 1 end)
    part.Transparency = 0.1
    signal:Connect(function() second += 1 end)
    part.Transparency = 0.2
    part.Transparency = 0.3
    task.wait()
    expect(first).toBe(1)
    expect(second).toBe(1)
  end,
  ["handlers that keep firing each other stop"] = function()
    local part, runs = Instance.new("Part"), 0
    part:GetPropertyChangedSignal("Transparency"):Connect(function()
      runs += 1
      if runs < 5 then part.Transparency += 0.1 end
    end)
    part.Transparency = 0.1
    task.wait()
    task.wait()
    expect(runs).toBe(5)
  end,
}`,
  }, 7);
});

test("engine: Destroy is not Parent = nil: Destroying fires, the parent is locked, the properties stay", async (t) => {
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    "DestroySpec.luau": `return {
  ["Parent = nil does not fire Destroying, and can be undone"] = function()
    local part, fired = Instance.new("Part"), 0
    part.Parent = workspace
    part.Destroying:Connect(function() fired += 1 end)
    part.Parent = nil
    task.wait()
    expect(fired).toBe(0)
    part.Parent = workspace
    expect(part.Parent).toBe(workspace)
    part:Destroy()
    task.wait()
    expect(fired).toBe(1)
  end,
  ["a destroyed instance keeps its properties, has no parent or children, and its Parent is locked"] = function()
    local model, child = Instance.new("Model"), Instance.new("Part")
    model.Name, child.Name = "M", "C"
    child:SetAttribute("Hp", 3)
    child.Parent = model
    model.Parent = workspace
    model:Destroy()
    expect(model.Name).toBe("M")
    expect(model.Parent).toBeNil()
    expect(#model:GetChildren()).toBe(0)
    expect(child.Parent).toBeNil()
    expect(child:GetAttribute("Hp")).toBe(3)
    expect(model:GetFullName()).toBe("M")
    local ok, err = pcall(function() child.Parent = workspace end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "The Parent property of C is locked", 1, true) ~= nil).toBe(true)
    child.Parent = nil
    model:Destroy()
    expect(child:Clone().Name).toBe("C")
    expect(#model:Clone():GetChildren()).toBe(0)
  end,
  ["the children's Destroying fires too, the pending handlers run, and then none is connected"] = function()
    local model, child, log = Instance.new("Model"), Instance.new("Part"), {}
    child.Parent = model
    child.Destroying:Connect(function() table.insert(log, "child") end)
    local connection = model:GetPropertyChangedSignal("Name"):Connect(function() table.insert(log, "name") end)
    model.Name = "Last"
    model:Destroy()
    task.wait()
    expect(log).toEqual({ "name", "child" })
    expect(connection.Connected).toBe(false)
    model.Name = "After"
    task.wait()
    expect(#log).toBe(2)
  end,
  ["a loop in the tree is refused, as in Roblox"] = function()
    local a, b = Instance.new("Folder"), Instance.new("Folder")
    b.Parent = a
    expect(pcall(function() a.Parent = b end)).toBe(false)
    expect(pcall(function() a.Parent = a end)).toBe(false)
    expect(a.Parent).toBeNil()
  end,
  ["ClearAllChildren destroys each child"] = function()
    local folder, part, fired = Instance.new("Folder"), Instance.new("Part"), false
    part.Parent = folder
    part.Destroying:Connect(function() fired = true end)
    folder:ClearAllChildren()
    task.wait()
    expect(fired).toBe(true)
    expect(#folder:GetChildren()).toBe(0)
  end,
}`,
  }, 5);
});

test("engine: a tag added, removed, or carried in and out of the game is told at once, through any receiver", async (t) => {
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    "TagsSpec.luau": `local CS = game:GetService("CollectionService")
return {
  ["added and removed in one go are both told"] = function()
    local log, part = {}, Instance.new("Part")
    part.Parent = workspace
    CS:GetInstanceAddedSignal("Hot"):Connect(function(i) table.insert(log, i == part and "+" or "?") end)
    CS:GetInstanceRemovedSignal("Hot"):Connect(function(i) table.insert(log, i == part and "-" or "?") end)
    part:AddTag("Hot")
    part:AddTag("Hot")
    CS:RemoveTag(part, "Hot")
    task.wait()
    expect(log).toEqual({ "+", "-" })
  end,
  ["a tagged child enters with its model and leaves with its Destroy; out of the game nothing is told"] = function()
    local log, model, part = {}, Instance.new("Model"), Instance.new("Part")
    CS:GetInstanceAddedSignal("Deep"):Connect(function() table.insert(log, "+") end)
    CS:GetInstanceRemovedSignal("Deep"):Connect(function() table.insert(log, "-") end)
    part.Parent = model
    part:AddTag("Deep")
    task.wait()
    expect(#log).toBe(0)
    model.Parent = workspace
    expect(CS:GetTagged("Deep")).toEqual({ part })
    model:Destroy()
    task.wait()
    expect(log).toEqual({ "+", "-" })
    expect(#CS:GetTagged("Deep")).toBe(0)
  end,
  ["a receiver that is not a name (the text rewrite Lune needs cannot see these)"] = function()
    local list, part = { CS }, Instance.new("Part")
    list[1]:AddTag(part, "Far")
    expect((function() return CS end)():HasTag(part, "Far")).toBe(true)
    expect(list[1]:GetTags(part)).toEqual({ "Far" })
  end,
}`,
  }, 3);
});

test("engine: the tree and the environment: an unknown class is a Folder, twins keep their order, typeof knows the simulated types", async (t) => {
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    "TreeSpec.luau": `return {
  ["the tree"] = function()
    expect(workspace.Odd.ClassName).toBe("Folder")
    local twins = {}
    for _, child in workspace:GetChildren() do
      if child.Name == "Twin" then table.insert(twins, child.ClassName) end
    end
    expect(twins).toEqual({ "Part", "Model" })
  end,
  ["a camera destroyed is replaced by another"] = function()
    local camera = workspace.CurrentCamera
    camera:Destroy()
    expect(workspace.CurrentCamera).never.toBe(camera)
    expect(workspace.CurrentCamera.Parent).toBe(workspace)
  end,
  ["a module's library calls, and a typeof passed on"] = function()
    local A = require(game:GetService("ReplicatedStorage").A)
    expect(A.limit).toBe(2)
    expect(A.kind(workspace.ChildAdded)).toBe("RBXScriptSignal")
    expect(typeof(workspace.ChildAdded)).toBe("RBXScriptSignal")
    expect(typeof(workspace)).toBe("Instance")
  end,
  ["an IntValue rounds, and a property given the wrong kind of value is the spec's error"] = function()
    local value = Instance.new("IntValue")
    value.Value = 1.9
    expect(value.Value).toBe(2)
    value.Value = -2.5
    expect(value.Value).toBe(-3)
    expect(pcall(function() Instance.new("Part").CustomPhysicalProperties = Vector3.new() end)).toBe(false)
    local ok, err = pcall(function() return Axes.new(1) end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "argument #1", 1, true) ~= nil).toBe(true)
  end,
  ["data types as in Roblox's reference, and a bad value is an error, not the end of the run"] = function()
    expect(pcall(Color3.fromHex, "\\u{e9}1")).toBe(false)
    Color3.new(0 / 0, 0 / 0, 0 / 0):ToHSV()
    expect(BrickColor.new("No such color").Name).toBe("Medium stone grey")
    expect(pcall(BrickColor.palette, 0)).toBe(true)
    expect(pcall(BrickColor.palette, 128)).toBe(false)
    local part = Instance.new("Part")
    part.BrickColor = BrickColor.new(333)
    local up = CFrame.lookAt(Vector3.new(), Vector3.new(0, 5, 0))
    expect(up.LookVector.Y).toBe(1)
    expect(up.RightVector.Magnitude).toBe(1)
    expect(pcall(ColorSequence.new, {})).toBe(false)
    expect(pcall(NumberRange.new, 10, 5)).toBe(false)
    expect(pcall(function() return Vector2int16.new(1, 1) / 0 end)).toBe(false)
    expect(pcall(function() return Vector3int16.new(1, 1, 1) / Vector3int16.new(1, 0, 1) end)).toBe(false)
    expect((Vector2int16.new(4, 6) / 2).X).toBe(2)
    expect((Vector2int16.new(32767, 0) + Vector2int16.new(1, 0)).X).toBe(-32768)
    local top, names = Instance.new("Folder"), {}
    for _, name in { "a", "b" } do
      local child = Instance.new("Folder")
      child.Name, child.Parent = name, top
      for i = 1, 2 do
        local leaf = Instance.new("Folder")
        leaf.Name, leaf.Parent = name .. i, child
      end
    end
    for _, d in top:GetDescendants() do table.insert(names, d.Name) end
    expect(table.concat(names, " ")).toBe("a b a1 a2 b1 b2")
    expect(#top:QueryDescendants("[Name = a1]")).toBe(1)
    expect(Vector3.new(0, -2, 3):Sign()).toBe(Vector3.new(0, -1, 1))
    expect(Color3.fromHSV(-0.5, 1, 1)).toBe(Color3.fromHSV(0.5, 1, 1))
    expect(tostring(Rect.new(0, 1, 2, 3))).toBe("0, 1, 2, 3")
    expect(pcall(Color3.fromHex, "+F0000")).toBe(false)
    expect(pcall(NumberSequence.new, { NumberSequenceKeypoint.new(0, 1), NumberSequenceKeypoint.new(0 / 0, 1), NumberSequenceKeypoint.new(1, 1) })).toBe(false)
    expect(pcall(NumberSequence.new, { NumberSequenceKeypoint.new(0, 1), NumberSequenceKeypoint.new(0.5, 1) })).toBe(false)
    expect(#NumberSequence.new({ NumberSequenceKeypoint.new(0, 1), NumberSequenceKeypoint.new(1, 0) }).Keypoints).toBe(2)
    expect(Enum.NormalId:GetEnumItems()[1]).toBe(Enum.NormalId.Right)
  end,
  ["an instance not in the game yet keeps its references to the game's"] = function()
    local twin = workspace.Twin
    local value, weld = Instance.new("ObjectValue"), Instance.new("WeldConstraint")
    value.Value = twin
    weld.Part0 = twin
    expect(value.Value).toBe(twin)
    expect(weld.Part0).toBe(twin)
    value.Parent = workspace
    expect(value.Value).toBe(twin)
    value:Destroy()
  end,
  ["an environment changed by setfenv is the one read"] = function()
    local function f() return marker end
    setfenv(f, { marker = "mine" })
    expect(f()).toBe("mine")
  end,
}`,
    "SyntaxSpec.luau": "return { ok = function() end }",
  }, 8);
  const root = project({ "BadSpec.luau": "return {\n  a = = 1,\n}" });
  const report = await executeTests({ root, engine: "quack" });
  assert.equal(report.rows[0].status, "failed");
  assert.match(report.rows[0].message ?? "", /tests\/BadSpec\.luau:4: /, "a syntax error names the spec and its line");
});

test("engine: a cloned ModuleScript runs its original's file, as a module of its own", async (t) => {
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    "CloneSpec.luau": `local storage = game:GetService("ReplicatedStorage")
return {
  ["a clone, and a clone of it, load again and are not the original's value"] = function()
    local copy = storage.A:Clone()
    local again = copy:Clone()
    expect(require(copy).limit).toBe(2)
    expect(require(again).limit).toBe(2)
    expect(require(copy)).never.toBe(require(storage.A))
    expect(require(copy)).toBe(require(copy))
  end,
  ["one inside a cloned folder, its original destroyed"] = function()
    local folder = Instance.new("Folder")
    storage.A:Clone().Parent = folder
    local copy = folder:Clone()
    folder:Destroy()
    expect(require(copy.A).limit).toBe(2)
  end,
  ["a clone made after its original was destroyed"] = function()
    local first = storage.A:Clone()
    first:Destroy()
    expect(require(first:Clone()).limit).toBe(2)
  end,
  ["a module made by the game still has no file"] = function()
    local made = Instance.new("ModuleScript")
    expect(function() require(made:Clone()) end).toThrow("has no file on disk")
  end,
}`,
  }, 4);
});

test("engine: what an older game's modules use as they load: BindToClose, the debug library's tags, an enum item's old name", async (t) => {
  const specs = {
    "OldGameSpec.luau": `return {
  ["BindToClose takes a function and never runs it here"] = function()
    local ran = false
    expect(game:BindToClose(function() ran = true end)).toBe(nil)
    task.wait()
    expect(ran).toBe(false)
    expect(function() game:BindToClose(1) end).toThrow("BindToClose")
  end,
  ["GetServerTimeNow is the time now, with its fraction"] = function()
    local now = workspace:GetServerTimeNow()
    expect(math.abs(now - os.time()) < 5).toBe(true)
    expect(workspace:GetServerTimeNow() >= now).toBe(true)
  end,
  ["debug's profiler and memory tags do nothing"] = function()
    debug.profilebegin("a")
    debug.profileend()
    debug.setmemorycategory("b")
    debug.resetmemorycategory()
    expect(type(debug.traceback())).toBe("string")
    expect(debug.info(1, "l") ~= nil).toBe(true)
  end,
}`,
  };
  if (findLune()) {
    const onLune = await executeTests({ root: project(specs), engine: "lune" });
    assert.equal(onLune.stats.passed, 3, reportText(onLune, true));
  }
  if (!own()) return t.skip("no engine of Quack's own: node scripts/build-engine.mjs");
  await allPass({
    ...specs,
    "OldNameSpec.luau": `return {
  ["an old name is the item it became"] = function()
    expect(Enum.Font.GothamSemibold).toBe(Enum.Font.GothamMedium)
    expect(Enum.Font.GothamSemibold.Name).toBe("GothamMedium")
    expect(Enum.Font:FromName("GothamSemibold")).toBe(Enum.Font.GothamMedium)
    expect(function() return Enum.Font.NoSuchFont end).toThrow("does not exist")
  end,
}`,
  }, 4);});

test("engine: one that cannot start leaves the run to Lune, and the report says so", async (t) => {
  if (!findLune()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "OneSpec.luau": "return { one = function() expect(1).toBe(1) end }" });
  const broken = path.join(base, process.platform === "win32" ? "broken.exe" : "broken");
  fs.writeFileSync(broken, "not a program", { mode: 0o755 });
  const kept = process.env.QUACK_ENGINE;
  process.env.QUACK_ENGINE = broken;
  try {
    const report = await executeTests({ root, engine: "quack" });
    assert.equal(report.stats.passed, 1, reportText(report, true));
    assert.equal(report.stats.engine, "lune");
    assert.match(reportText(report), /^Quack's engine (?:could not start|exited) \(.+\): these ran on Lune instead\n1 passed.*on Lune\.$/s);
    // one that starts and dies at once: the run on Lune still has the place's own tree
    process.env.QUACK_ENGINE = process.execPath;
    const died = await executeTests({ root, engine: "quack" });
    assert.deepEqual([died.stats.passed, died.stats.engine, died.stats.tree], [1, "lune", "tree from the sourcemap"], reportText(died, true));
    process.env.QUACK_ENGINE = broken;
    // with the hub's ready processes too: the one kept for the next run is Lune's
    const pool = new StandbyPool();
    try {
      const pooled = await executeTests({ root, pool, engine: "quack" });
      assert.equal(pooled.stats.engine, "lune", reportText(pooled, true));
      assert.equal(pool.size, 1);
    } finally {
      pool.stop();
    }
  } finally {
    if (kept === undefined) delete process.env.QUACK_ENGINE;
    else process.env.QUACK_ENGINE = kept;
  }
});

test("engine: QUACK_TEST_ENGINE=lune and --engine lune choose Lune", async (t) => {
  if (!findLune()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project({ "OneSpec.luau": "return { one = function() expect(1).toBe(1) end }" });
  assert.equal((await executeTests({ root, engine: "lune" })).stats.engine, "lune");
  const kept = process.env.QUACK_TEST_ENGINE;
  process.env.QUACK_TEST_ENGINE = "lune";
  try {
    assert.equal(engine()?.kind, "lune");
  } finally {
    if (kept === undefined) delete process.env.QUACK_TEST_ENGINE;
    else process.env.QUACK_TEST_ENGINE = kept;
  }
});
