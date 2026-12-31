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

test("classify: the dotted form of CollectionService's tag methods is the one left to Lune, and says how to call it", () => {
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
