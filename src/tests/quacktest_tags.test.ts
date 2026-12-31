import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Quack Test's own cache for these tests, never the user's
process.env.QUACK_TEST_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-cache-"));

const { executeTests } = await import("../quacktest/execute.js");
const { engine } = await import("../quacktest/lune.js");
const { classify, reportText } = await import("../quacktest/report.js");

interface MapNode {
  name: string;
  className: string;
  filePaths?: string[];
  children?: MapNode[];
}

/** A synced project: sync/ files, tests/ files, and a sourcemap made from `tree` */
function project(sync: Record<string, string>, tests: Record<string, string>, tree: MapNode[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quacktest-tags-"));
  fs.mkdirSync(path.join(root, "sync"));
  for (const [dir, files] of [["sync", sync], ["tests", tests]] as const) {
    for (const [rel, text] of Object.entries(files)) {
      const p = path.join(root, dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
  }
  fs.writeFileSync(path.join(root, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", children: tree }));
  return root;
}

test("classify: an object as the tag through a receiver the rewrite leaves alone says how to call it", () => {
  const c = classify({ message: "bad argument #2 to `Instance.AddTag`: error converting Lua userdata to String (expected string or number)" });
  assert.equal(c.status, "notRun");
  assert.match(c.reason!, /call it as CollectionService:AddTag\(instance, tag\)/);
  // a tag left nil is the game's own error
  assert.equal(classify({ message: "bad argument #2 to `Instance.AddTag`: error converting Lua nil to String (expected string or number)" }).status, "failed");
});

test("CollectionService's tag methods take the instance first, as in Roblox; instance:AddTag and a table's own HasTag still work", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project(
    {
      // tags an instance while the module loads, as a replication library does
      "ReplicatedStorage/Tagger.luau": `local CollectionService = game:GetService("CollectionService")
local Prefab = Instance.new("NumberValue")
CollectionService:AddTag(Prefab, "Bind")
return { prefab = Prefab }`,
    },
    {
      "TagsSpec.luau": `
local qt = require("@quack/test")
local expect = qt.expect
local CollectionService = game:GetService("CollectionService")
local Services = { CollectionService = CollectionService }
return {
  ["a module that tags while it loads is required"] = function()
    local Tagger = require(game:GetService("ReplicatedStorage").Tagger)
    expect(Tagger.prefab:HasTag("Bind")).toBe(true)
    expect(CollectionService:HasTag(Tagger.prefab, "Bind")).toBe(true)
  end,
  ["AddTag, HasTag, GetTags, GetTagged and RemoveTag with the instance first"] = function()
    local part = Instance.new("Part")
    part.Parent = workspace
    CollectionService:AddTag(part, "Hot")
    expect(CollectionService:HasTag(part, "Hot")).toBe(true)
    expect(CollectionService:HasTag(part, "Cold")).toBe(false)
    local tags = CollectionService:GetTags(part)
    expect(#tags).toBe(1)
    expect(tags[1]).toBe("Hot")
    expect(table.find(CollectionService:GetTagged("Hot"), part) ~= nil).toBe(true)
    Services.CollectionService:AddTag(part, "Warm")
    expect(part:HasTag("Warm")).toBe(true)
    game:GetService("CollectionService"):RemoveTag(part, "Warm")
    expect(part:HasTag("Warm")).toBe(false)
    CollectionService:RemoveTag(part, "Hot")
    expect(CollectionService:HasTag(part, "Hot")).toBe(false)
    expect(#CollectionService:GetTags(part)).toBe(0)
    expect(table.find(CollectionService:GetTagged("Hot"), part) == nil).toBe(true)
  end,
  ["a missing instance is the game's error"] = function()
    local ok, err = pcall(function()
      CollectionService:AddTag(nil, "Hot")
    end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "Argument 1 missing or nil", 1, true) ~= nil).toBe(true)
  end,
  ["instance:AddTag, a table's own HasTag, a string and a comment are left as they were"] = function()
    local part = Instance.new("Part")
    part:AddTag("Mine")
    expect(part:HasTag("Mine")).toBe(true)
    expect(part:GetTags()[1]).toBe("Mine")
    part:RemoveTag("Mine")
    expect(part:HasTag("Mine")).toBe(false)
    local box = { tags = { Mine = true } }
    function box:HasTag(tag) return self.tags[tag] == true end
    function box:GetTags() return { "own" } end
    expect(box:HasTag("Mine")).toBe(true)
    expect(box:GetTags()[1]).toBe("own")
    local text = "x:AddTag(y)" -- a comment with CollectionService:AddTag(
    expect(text).toBe("x:AddTag(y)")
    expect(\`{part:HasTag("Mine")}\`).toBe("false")
  end,
  ["an error keeps its line"] = function()
    local ok, err = pcall(function()
      local missing = nil
      CollectionService:AddTag(missing, "Hot") -- line 57
    end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "TagsSpec.luau:57", 1, true) ~= nil).toBe(true)
  end,
  ["a comment before the colon, and the method looked up before its arguments run"] = function()
    local part = Instance.new("Part")
    CollectionService -- the service
      :AddTag(part, "Noted")
    expect(part:HasTag("Noted")).toBe(true)
    -- the same order as a method this never rewrites (Luau runs the arguments first)
    local function probe(name)
      local box = { [name] = function() return "first" end }
      return box, function()
        box[name] = function() return "second" end
        return "Mine"
      end
    end
    local tagged, swapTagged = probe("HasTag")
    local other, swapOther = probe("Other")
    expect(tagged:HasTag(swapTagged())).toBe(other:Other(swapOther()))
  end,
  ["a concatenation, spaces around a dot, and a nil receiver said as Luau says it"] = function()
    local part = Instance.new("Part")
    part:AddTag("Joined")
    expect("is " .. tostring(CollectionService:HasTag(part, "Joined"))).toBe("is true")
    expect("n" ..CollectionService:GetTags(part)[1]).toBe("nJoined")
    expect(Services . CollectionService:HasTag(part, "Joined")).toBe(true)
    local nothing = nil
    local ok, err = pcall(function()
      return nothing:HasTag("Joined")
    end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "attempt to index nil with 'HasTag'", 1, true) ~= nil).toBe(true)
    expect(string.find(tostring(err), "TagsSpec.luau", 1, true) ~= nil).toBe(true)
    local ok2, err2 = pcall(function()
      return ({}):GetTags()
    end)
    expect(ok2).toBe(false)
    expect(string.find(tostring(err2), "attempt to call missing method 'GetTags' of table", 1, true) ~= nil).toBe(true)
  end,
  ["a wrong tag is the game's error at its line, and a table method's error(msg, 2) still points at its caller"] = function()
    local part = Instance.new("Part")
    local other = Instance.new("Part")
    local ok1, err1 = pcall(function()
      part:AddTag(other)
    end)
    expect(ok1).toBe(false)
    expect(string.find(tostring(err1), "Unable to cast Instance to string", 1, true) ~= nil).toBe(true)
    local ok2, err2 = pcall(function()
      CollectionService:AddTag(part)
    end)
    expect(ok2).toBe(false)
    expect(string.find(tostring(err2), "Argument 2 missing or nil", 1, true) ~= nil).toBe(true)
    local strict = {}
    function strict:HasTag(tag)
      error("no tags here", 2)
    end
    local ok3, err3 = pcall(function()
      return strict:HasTag("x") -- the caller's line
    end)
    expect(ok3).toBe(false)
    local line = string.match(tostring(err3), "TagsSpec.luau:(%d+)")
    expect(line).toBe("116")
  end,
}
`,
    },
    [{ name: "ReplicatedStorage", className: "ReplicatedStorage", children: [{ name: "Tagger", className: "ModuleScript", filePaths: ["sync/ReplicatedStorage/Tagger.luau"] }] }],
  );
  const report = await executeTests({ root, testTimeout: 3 });
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.stats.passed, 8, reportText(report));
  assert.equal(report.stats.failed + report.stats.notRun, 0, reportText(report));
});

test("CollectionService: a tag added twice is there once, the tag signals fire, cs.GetTags read as a value, and GetTagged checks its tag", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project(
    {},
    {
      "TagRulesSpec.luau": `
local qt = require("@quack/test")
local expect = qt.expect
local cs = game:GetService("CollectionService")
return {
  ["a tag added again is a no-op"] = function()
    local model = Instance.new("Model")
    model.Parent = workspace
    cs:AddTag(model, "Paralyzed")
    cs:AddTag(model, "Paralyzed")
    expect(#cs:GetTags(model)).toBe(1)
    model:AddTag("Hot")
    model:AddTag("Hot")
    expect(#model:GetTags()).toBe(2)
    cs:RemoveTag(model, "Paralyzed")
    expect(cs:HasTag(model, "Paralyzed")).toBe(false)
  end,
  ["the added and removed signals fire for a tag and for the tree"] = function()
    local m = Instance.new("Model")
    local added, removed, entered, left = 0, 0, 0, 0
    cs:GetInstanceAddedSignal("Critter"):Connect(function(x) if x == m then added += 1 end end)
    cs:GetInstanceRemovedSignal("Critter"):Connect(function(x) if x == m then removed += 1 end end)
    workspace.DescendantAdded:Connect(function(x) if x == m then entered += 1 end end)
    workspace.DescendantRemoving:Connect(function(x) if x == m then left += 1 end end)
    m.Parent = workspace
    cs:AddTag(m, "Critter")
    task.wait(0.3)
    expect(table.find(cs:GetTagged("Critter"), m) ~= nil).toBe(true)
    cs:RemoveTag(m, "Critter")
    task.wait(0.3)
    expect(table.find(cs:GetTagged("Critter"), m) == nil).toBe(true)
    m.Parent = nil
    task.wait(0.3)
    expect(entered).toBe(1)
    expect(left).toBe(1)
    expect(added).toBe(1)
    expect(removed).toBe(1)
    -- a tagged instance entering and leaving the tree fires them too
    local tagged = Instance.new("Part")
    tagged:AddTag("Critter")
    tagged.Parent = workspace
    task.wait(0.3)
    local seen = 0
    cs:GetInstanceAddedSignal("Critter"):Connect(function(x) if x == tagged then seen += 1 end end)
    cs:GetInstanceRemovedSignal("Critter"):Connect(function(x) if x == tagged then seen += 10 end end)
    tagged.Parent = nil
    task.wait(0.3)
    tagged.Parent = workspace
    task.wait(0.3)
    expect(seen).toBe(11)
  end,
  ["cs.GetTags passed to pcall with the service and the instance"] = function()
    local part = Instance.new("Part")
    cs:AddTag(part, "Loot")
    local ok, tags = pcall(cs.GetTags, cs, part)
    expect(ok).toBe(true)
    expect(tags[1]).toBe("Loot")
    local add = cs.AddTag
    add(cs, part, "Stored")
    expect(part:HasTag("Stored")).toBe(true)
  end,
  ["GetTagged(nil) says Argument 1 missing or nil"] = function()
    local ok, err = pcall(function()
      return cs:GetTagged(nil)
    end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "Argument 1 missing or nil", 1, true) ~= nil).toBe(true)
  end,
  ["GetTagged(instance) is the game's error"] = function()
    cs:GetTagged(Instance.new("Part"))
  end,
  ["a tag added while nobody listened is not fired when a handler connects again"] = function()
    local p = Instance.new("Part")
    p.Parent = workspace
    local first = cs:GetInstanceAddedSignal("Late"):Connect(function() end)
    task.wait(0.1)
    first:Disconnect()
    p:AddTag("Late")
    local fired = 0
    cs:GetInstanceAddedSignal("Late"):Connect(function(x) if x == p then fired += 1 end end)
    task.wait(0.3)
    expect(fired).toBe(0)
  end,
  ["a stored part.AddTag called without the part"] = function()
    local part = Instance.new("Part")
    local add = part.AddTag
    local ok, err = pcall(function()
      add(nil, "x")
    end)
    expect(ok).toBe(false)
    expect(string.find(tostring(err), "Expected ':' not '.' calling member function AddTag", 1, true) ~= nil).toBe(true)
    add(part, "x")
    expect(part:HasTag("x")).toBe(true)
    local addTo = cs.AddTag
    local ok2, err2 = pcall(function()
      addTo(nil, part, "y")
    end)
    expect(ok2).toBe(false)
    expect(string.find(tostring(err2), "TagRulesSpec.luau:", 1, true) ~= nil).toBe(true)
    expect(part:HasTag("y")).toBe(false)
  end,
  ["a call without parentheses"] = function()
    local part = Instance.new("Part")
    part:AddTag"Hot"
    part:AddTag"Hot"
    expect(#part:GetTags()).toBe(1)
    expect(cs:HasTag(part, "Hot")).toBe(true)
  end,
}
`,
    },
    [],
  );
  const report = await executeTests({ root, testTimeout: 5 });
  assert.equal(report.error, undefined, report.error);
  const rows = new Map(report.rows.map((r) => [r.test, r]));
  const wrong = rows.get("GetTagged(instance) is the game's error");
  assert.equal(wrong?.status, "failed", reportText(report));
  // said at the spec's line, not the runtime's
  assert.match(wrong?.message ?? "", /TagRulesSpec\.luau:\d+: Unable to cast Instance to string/);
  assert.equal(report.stats.passed, 7, reportText(report));
  assert.equal(report.stats.notRun, 0, reportText(report));
});

test("tag signals: a handler joining late gets nothing from before it, and handlers that tag or untag fire each change once", async (t) => {
  if (!engine()) return t.skip("no Lune: node scripts/fetch-lune.mjs");
  const root = project(
    {},
    {
      "TagSignalOrderSpec.luau": `
local qt = require("@quack/test")
local expect = qt.expect
local cs = game:GetService("CollectionService")
return {
  ["a second handler connected before the next look, then GetTagged, sees the model once"] = function()
    local first, second = 0, 0
    local model = Instance.new("Model")
    cs:GetInstanceAddedSignal("Critter"):Connect(function(x)
      if x == model then first += 1 end
    end)
    model:AddTag("Critter")
    model.Parent = workspace
    local function attach(x)
      if x == model then second += 1 end
    end
    cs:GetInstanceAddedSignal("Critter"):Connect(attach)
    for _, x in cs:GetTagged("Critter") do attach(x) end
    task.wait(0.3)
    assert(first == 1 and second == 1, ("first=%d second=%d"):format(first, second))
  end,
  ["an added handler tagging another instance"] = function()
    local events = {}
    local m1, m2 = Instance.new("Model"), Instance.new("Model")
    m1.Name, m2.Name = "M1", "M2"
    m2.Parent = workspace
    cs:GetInstanceAddedSignal("Pet"):Connect(function(x)
      table.insert(events, "add:" .. x.Name)
      if x == m1 then cs:AddTag(m2, "Pet") end
    end)
    cs:GetInstanceRemovedSignal("Pet"):Connect(function(x)
      table.insert(events, "rem:" .. x.Name)
    end)
    cs:AddTag(m1, "Pet")
    m1.Parent = workspace
    task.wait(0.4)
    assert(table.concat(events, ",") == "add:M1,add:M2", table.concat(events, ","))
  end,
  ["a removed handler untagging another instance"] = function()
    local events = {}
    local m1, m2 = Instance.new("Model"), Instance.new("Model")
    m1.Name, m2.Name = "R1", "R2"
    m1.Parent, m2.Parent = workspace, workspace
    cs:AddTag(m1, "Enemy")
    cs:AddTag(m2, "Enemy")
    cs:GetInstanceRemovedSignal("Enemy"):Connect(function(x)
      table.insert(events, "rem:" .. x.Name)
      if x == m1 then cs:RemoveTag(m2, "Enemy") end
    end)
    m1.Parent = nil
    task.wait(0.4)
    assert(table.concat(events, ",") == "rem:R1,rem:R2", table.concat(events, ","))
  end,
  ["a handler untagging an instance whose entry is still queued"] = function()
    local events = {}
    local m1, m2 = Instance.new("Model"), Instance.new("Model")
    m1.Name, m2.Name = "Q1", "Q2"
    cs:GetInstanceAddedSignal("Queued"):Connect(function(x)
      table.insert(events, "add:" .. x.Name)
      if x == m1 then cs:RemoveTag(m2, "Queued") end
    end)
    cs:GetInstanceRemovedSignal("Queued"):Connect(function(x) table.insert(events, "rem:" .. x.Name) end)
    m1:AddTag("Queued")
    m2:AddTag("Queued")
    m1.Parent, m2.Parent = workspace, workspace
    task.wait(0.4)
    -- Q2 is heard either not at all (its entry dropped) or entering then leaving, never leaving
    -- first nor entering after it left
    local joined = table.concat(events, ",")
    local entered = table.find(events, "add:Q2")
    local left = table.find(events, "rem:Q2")
    assert((entered == nil and left == nil) or (entered ~= nil and left ~= nil and entered < left), joined)
    expect(table.find(events, "add:Q1") ~= nil).toBe(true)
    expect(m2:HasTag("Queued")).toBe(false)
  end,
  ["a handler moving out an instance whose entry is still queued"] = function()
    local events = {}
    local m1, m2 = Instance.new("Model"), Instance.new("Model")
    m1.Name, m2.Name = "P1", "P2"
    cs:GetInstanceAddedSignal("Moved"):Connect(function(x)
      table.insert(events, "add:" .. x.Name)
      if x == m1 then m2.Parent = nil end
    end)
    cs:GetInstanceRemovedSignal("Moved"):Connect(function(x) table.insert(events, "rem:" .. x.Name) end)
    m1:AddTag("Moved")
    m2:AddTag("Moved")
    m1.Parent, m2.Parent = workspace, workspace
    task.wait(0.4)
    local joined = table.concat(events, ",")
    local entered = table.find(events, "add:P2")
    local left = table.find(events, "rem:P2")
    assert((entered == nil and left == nil) or (entered ~= nil and left ~= nil and entered < left), joined)
  end,
  ["a removed handler connected per instance inside the added handler hears each one once"] = function()
    local removed = {}
    cs:GetInstanceAddedSignal("Each"):Connect(function(x)
      local c
      c = cs:GetInstanceRemovedSignal("Each"):Connect(function(y)
        if y == x then
          removed[x.Name] = (removed[x.Name] or 0) + 1
          c:Disconnect()
        end
      end)
    end)
    local parts = {}
    for i = 1, 5 do
      local p = Instance.new("Part")
      p.Name = "E" .. i
      p.Parent = workspace
      cs:AddTag(p, "Each")
      parts[i] = p
    end
    task.wait(0.2)
    for _, p in parts do
      cs:RemoveTag(p, "Each")
    end
    task.wait(0.2)
    for i = 1, 5 do
      expect(removed["E" .. i]).toBe(1)
    end
  end,
  ["a handler of another tag connecting to this one still gets nothing from before it"] = function()
    local model = Instance.new("Model")
    local late = 0
    local early = 0
    cs:GetInstanceAddedSignal("Later"):Connect(function(x) if x == model then early += 1 end end)
    model:AddTag("Later")
    model.Parent = workspace
    local trigger = Instance.new("Part")
    cs:GetInstanceAddedSignal("Trigger"):Connect(function()
      cs:GetInstanceAddedSignal("Later"):Connect(function(x) if x == model then late += 1 end end)
    end)
    trigger.Parent = workspace
    cs:AddTag(trigger, "Trigger")
    task.wait(0.3)
    expect(early).toBe(1)
    expect(late).toBe(0)
  end,
  ["a handler connecting to a tag whose entries are queued in the same look"] = function()
    local m = Instance.new("Model")
    local late = 0
    cs:GetInstanceAddedSignal("First"):Connect(function() end)
    cs:GetInstanceAddedSignal("Second"):Connect(function() end)
    task.wait(0.1)
    local trigger = Instance.new("Part")
    trigger:AddTag("First")
    m:AddTag("Second")
    cs:GetInstanceAddedSignal("First"):Connect(function()
      cs:GetInstanceAddedSignal("Second"):Connect(function(x) if x == m then late += 1 end end)
    end)
    trigger.Parent = workspace
    m.Parent = workspace
    task.wait(0.3)
    expect(late).toBe(0)
  end,
  ["handlers adding a second listened tag"] = function()
    local events = {}
    local m1, m2 = Instance.new("Model"), Instance.new("Model")
    m1.Name, m2.Name = "A1", "B1"
    cs:GetInstanceAddedSignal("TagA"):Connect(function(x)
      table.insert(events, "addA:" .. x.Name)
      if x == m1 then cs:AddTag(m1, "TagB") end
    end)
    cs:GetInstanceRemovedSignal("TagA"):Connect(function(x) table.insert(events, "remA:" .. x.Name) end)
    cs:GetInstanceAddedSignal("TagB"):Connect(function(x)
      table.insert(events, "addB:" .. x.Name)
      if x == m2 then cs:AddTag(m2, "TagA") end
    end)
    cs:GetInstanceRemovedSignal("TagB"):Connect(function(x) table.insert(events, "remB:" .. x.Name) end)
    cs:AddTag(m1, "TagA")
    m1.Parent = workspace
    cs:AddTag(m2, "TagB")
    m2.Parent = workspace
    task.wait(0.4)
    local joined = table.concat(events, ",")
    assert(not string.find(joined, "rem", 1, true), "spurious remove: " .. joined)
    assert(#events == 4, "expected 4 add events: " .. joined)
  end,
}
`,
    },
    [],
  );
  const report = await executeTests({ root, testTimeout: 5 });
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.stats.passed, 9, reportText(report));
});
