import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { engine } from "../quacktest/lune.js";

// The plugin's own Luau, run in Lune with the engine around it faked: what a module does with a
// tree, a message or an engine answer, with no Studio. Whatever a case does not name is a stub
// that takes any index and any call, so a module loads whole and only the case's part is real.

const plugin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugin", "sync", "ReplicatedFirst", "QuackPlugin");

const LAB = `
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local roblox = require("@lune/roblox")
local task = require("@lune/task")
local serde = require("@lune/serde")
local PLUGIN = ${JSON.stringify(plugin.replace(/\\/g, "/"))}

local stub
stub = setmetatable({}, { __index = function() return stub end, __newindex = function() end, __call = function() return stub end, __tostring = function() return "stub" end })

local warned, printed = {}, {}
local function joined(...)
	local parts = {}
	for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
	return table.concat(parts, " ")
end

--- Loads a plugin module with these globals and these modules in place of the real ones
local function load(name, globals, modules)
	local env = {
		task = task, Instance = stub, Enum = stub, workspace = stub, Content = stub, script = "script", game = stub,
		Vector2 = roblox.Vector2, Vector3 = roblox.Vector3, CFrame = roblox.CFrame, Color3 = roblox.Color3, UDim2 = roblox.UDim2,
		typeof = typeof, tick = os.clock, time = os.clock,
		warn = function(...) table.insert(warned, joined(...)) end,
		print = function(...) table.insert(printed, joined(...)) end,
		require = function(rel) return modules[string.match(rel, "[^/]+$")] or stub end,
	}
	for key, value in globals do env[key] = value end
	return luau.load(fs.readFile(PLUGIN .. "/" .. name .. ".luau"), { debugName = name, environment = env })()
end
local function services(named)
	return { GetService = function(_, name) return named[name] or stub end, PlaceId = 0 }
end
local function answer(value) print("ANSWER" .. serde.encode("json", value)) end
`;

function lab(t: { skip: (why: string) => void }, body: string): any {
  const lune = engine()?.lune;
  if (!lune) return void t.skip("no Lune: node scripts/fetch-lune.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-plugin-lab-"));
  try {
    const file = path.join(dir, "lab.luau");
    fs.writeFileSync(file, LAB + body);
    const out = execFileSync(lune, ["run", file], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    return JSON.parse(out.split("ANSWER")[1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SNAPSHOT = `
local ids, nextId = setmetatable({}, { __mode = "k" }), 0
roblox.implementMethod("Instance", "GetDebugId", function(self)
	if not ids[self] then nextId += 1; ids[self] = "0_" .. nextId end
	return ids[self]
end)
local place = roblox.Instance.new("DataModel")
local storage = place:GetService("ReplicatedStorage")
local function apply(items)
	local QuackService = load("QuackService", { game = place, Instance = roblox.Instance }, {
		Config = { SILENT_MODE = true, DEBUG_MODE = false, EXCLUDED_PARENTS = {}, IGNORED_CLASSES = {}, SERVICE_LIST = {} },
		Serializer = { applySerializedProperties = function() end, applySerializedAttributes = function() end, applySerializedTags = function() end },
	})
	QuackService.setScriptSources = function(writes) for _, w in writes do w.instance.Source = w.source end end
	local created = QuackService.applySnapshotInstances(items)
	local rows = {}
	for _, inst in storage:GetChildren() do
		table.insert(rows, inst.ClassName .. " " .. inst.Name .. " " .. (if inst.ClassName == "Folder" then tostring(#inst:GetChildren()) else inst.Source))
	end
	table.sort(rows)
	answer({ created = created, rows = rows, warned = warned })
end
local function item(className, guid, source, ...)
	local path = { "ReplicatedStorage", ... }
	return { guid = guid, className = className, name = path[#path], path = path, source = source }
end
`;

test("a build with two same-named scripts under one parent keeps both, each with its own source", (t) => {
  const got = lab(t, `${SNAPSHOT}
apply({ item("ModuleScript", "a", "return 1", "Foo"), item("ModuleScript", "b", "return 2", "Foo") })`);
  if (!got) return;
  assert.equal(got.created, 2);
  assert.deepEqual(got.rows, ["ModuleScript Foo return 1", "ModuleScript Foo return 2"]);
});

test("a build keeps a Folder and a script of the same name side by side, and writes over the scripts already there", (t) => {
  const got = lab(t, `${SNAPSHOT}
for _ = 1, 2 do
	local old = roblox.Instance.new("ModuleScript")
	old.Name, old.Source, old.Parent = "Old", "return 0", storage
end
apply({
	item("Folder", "f", nil, "Foo"), item("ModuleScript", "m", "return 1", "Foo"),
	item("ModuleScript", "x", "return 4", "Old"), item("ModuleScript", "y", "return 5", "Old"),
})`);
  if (!got) return;
  assert.deepEqual(got.rows, ["Folder Foo 0", "ModuleScript Foo return 1", "ModuleScript Old return 4", "ModuleScript Old return 5"]);
});

const SESSION = `
local handlers, sent, notices = {}, {}, {}
local client = {
	connected = true, messageHandlers = {},
	on = function(_, event, fn) handlers[event] = fn end,
	connect = function() return true end,
	send = function(_, text) table.insert(sent, text); return true end,
	disconnect = function() end,
}
local bindable = { Fire = function() end, Event = stub, Destroy = function() end }
local SyncSession = load("SyncSession", {
	game = services({ HttpService = { GenerateGUID = function() return "g" end, JSONEncode = function(_, v) return v.type end } }),
	Instance = { new = function() return bindable end },
}, {
	WebSocketClient = { new = function() return client end },
	QuackService = setmetatable({
		VERSION = "1.0.0", readPushConfig = function() return { mappings = {} } end,
		rebuildServiceSet = function() end, displayVersion = function() return "1.0.0" end,
	}, { __index = function() return stub end }),
	Logger = { info = function(...) table.insert(printed, joined(...)) end },
})
local settings = { isPlaceIgnored = function() return false end, markPlaceSynced = function() end }
local session = SyncSession.new(stub, settings, { WS_URL = "ws://localhost:3825", SILENT_MODE = false, DEBUG_MODE = false })
session.ui = setmetatable({ Notify = function(_, text) table.insert(notices, text) end }, { __index = function() return function() end end })
session.syncEnabled = true
session:openLink()
local function hear(message) pcall(handlers.message, message) end
local ACK = { type = "handshakeAck", version = "1.0.0", daemonLog = true }
`;

test("a normal connect says so once: the daemon asks for the snapshot before its ack", (t) => {
  const got = lab(t, `${SESSION}
hear({ type = "requestSnapshot" })
hear(ACK)
local connected = 0
for _, line in printed do
	if string.find(line, "Connected to Quack", 1, true) then connected += 1 end
end
answer({ notices = notices, connected = connected })`);
  if (!got) return;
  assert.deepEqual(got, { notices: ["Synced with Quack (ws://localhost:3825)"], connected: 1 });
});

test("a resumed connect sends the daemon no push config, which it does not know", (t) => {
  const got = lab(t, `${SESSION}
session._offline, session._offlineSince = true, os.clock()
local ack = table.clone(ACK)
ack.resumed = true
hear(ack)
answer({ done = session.handshakeComplete, sent = sent })`);
  if (!got) return;
  assert.equal(got.done, true);
  assert.ok(!Object.values(got.sent).includes("pushConfig"), JSON.stringify(got.sent));
});

test("script_tabs: a tab Studio refuses to close is not reported closed", (t) => {
  const got = lab(t, `
local function doc(name, ...)
	local result = table.pack(...)
	local source = { Source = "a", GetFullName = function() return name end }
	return {
		IsCommandBar = function() return false end, GetScript = function() return source end, GetText = function() return "b" end,
		CloseAsync = function() return table.unpack(result, 1, result.n) end,
	}
end
local docs = { doc("Kept", false, "a dialog is open"), doc("Shut", true, nil) }
local tools = load("StudioTools", { game = services({ ScriptEditorService = { GetScriptDocuments = function() return docs end } }) }, {})
local _, result = tools.handle("tabs", { closeEdited = true }, "edit")
answer(result)`);
  if (!got) return;
  assert.deepEqual(got.closed.map((c: any) => [c.path, c.ok, c.error ?? null]), [["Kept", false, "a dialog is open"], ["Shut", true, null]]);
});

test("a worktree play names only the tabs that did close", (t) => {
  const got = lab(t, `
local function scriptNamed(name)
	return {
		Source = "old", IsA = function(_, c) return c == "LuaSourceContainer" end, GetFullName = function() return name end,
		GetAttribute = function() return nil end, SetAttribute = function() end,
	}
end
local kept, shut = scriptNamed("Kept"), scriptNamed("Shut")
local editor = { FindScriptDocument = function(_, s)
	return { IsCommandBar = function() return false end, CloseAsync = function() if s == kept then return false, "busy" end return true end }
end }
local testing = { EditModeActive = true, ExecutePlayModeAsync = function() error("no play here") end }
local overlay = load("PlayOverlay", { game = services({ ScriptEditorService = editor, StudioTestService = testing }) }, {})
local result = overlay.run({ patches = { { guid = "a", source = "new" }, { guid = "b", source = "new" } } }, { a = kept, b = shut })
answer({ closed = result.closedTabs or { "none" } })`);
  if (!got) return;
  assert.deepEqual(got.closed, ["Shut"]);
});

test("a click on a part out of view says so, and only a part behind the camera is called behind it", (t) => {
  const got = lab(t, `
local z = 10
local part = {
	Position = roblox.Vector3.new(0, 0, 0), GetFullName = function() return "Workspace.Door" end,
	FindFirstChild = function() return nil end, IsA = function(_, c) return c == "BasePart" end,
}
local camera = { ViewportSize = roblox.Vector2.new(800, 600), WorldToScreenPoint = function() return roblox.Vector3.new(2000, 10, z), false end }
local world = { CurrentCamera = camera, FindFirstChild = function(_, name) return if name == "Door" then part else nil end }
local gui = setmetatable({ GetGuiInset = function() return roblox.Vector2.new(0, 0), roblox.Vector2.new(0, 0) end }, { __index = function() return stub end })
local running = { IsRunning = function() return true end, IsStudio = function() return true end, RenderStepped = stub }
local place = services({ Workspace = world, GuiService = gui, RunService = running })
place.FindFirstChild = function(_, name) return if name == "Workspace" then world else nil end
local probe = { AbsoluteSize = roblox.Vector2.new(800, 600), AbsolutePosition = roblox.Vector2.new(0, 0), Destroy = function() end }
local tools = load("StudioTools", { game = place, workspace = world, Instance = { new = function() return probe end } }, {})
local _, off = tools.handle("mouse", { path = "Workspace.Door" }, "client")
z = -5
local _, behind = tools.handle("mouse", { path = "Workspace.Door" }, "client")
answer({ off = tostring(off), behind = tostring(behind) })`);
  if (!got) return;
  assert.match(got.off, /Workspace\.Door is outside the camera's view/);
  assert.match(got.behind, /Workspace\.Door is behind the camera/);
});
