--!nocheck
-- Quack Test, headless mode: writes the disposable copy of a place that a headless Studio opens.
--
--   lune run headless-prep.luau <job JSON file>
--
-- The base place is only read. Into the copy go the project's scripts as the disk has them now (so
-- a run never tests an older module), the specs, and the runner's two halves. The settings a local
-- copy needs are written in the file and then read back from it: HttpService.HttpEnabled false, and
-- Workspace.NextGenerationReplication Disabled (Studio ends at the play's start with it on, 10 of 10
-- on 30/12/26, and a script cannot see it). The answer is JSON in job.result.

local fs = require("@lune/fs")
local process = require("@lune/process")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")

local job = serde.decode("json", fs.readFile(process.args[1]))
local Instance = roblox.Instance

local game = roblox.deserializePlace(fs.readFile(job.base))

-- Studio's text has \n alone, whatever git wrote on the disk
local function read(file: string): string
	return (string.gsub(fs.readFile(file), "\r\n", "\n"))
end

local function make(className: string, name: string, parent)
	local inst = Instance.new(className)
	inst.Name = name
	inst.Parent = parent
	return inst
end

local function isScript(inst): boolean
	return inst.ClassName == "ModuleScript" or inst.ClassName == "Script" or inst.ClassName == "LocalScript"
end

local function service(name: string)
	local ok, found = pcall(game.GetService, game, name)
	return if ok then found else game:FindFirstChild(name)
end

-- The nth child of a name among those of its kind: "script", "other", or "any" (the sync folder alone
-- does not say what a folder is: the script it belongs to comes first)
local kin = {} -- the same-named siblings in their first order: a script made again keeps its place among them
local function siblings(parent, name: string)
	local names = kin[parent] or {}
	kin[parent] = names
	if not names[name] then
		names[name] = { scripts = {}, others = {} }
		for _, c in parent:GetChildren() do
			if c.Name == name then
				table.insert(if isScript(c) then names[name].scripts else names[name].others, c)
			end
		end
	end
	return names[name].scripts, names[name].others
end
local function child(parent, name: string, nth: number, kind: string)
	local scripts, others = siblings(parent, name)
	if kind == "script" then
		return scripts[nth]
	elseif kind == "other" then
		return others[nth]
	end
	local all = {}
	for _, list in { scripts, others } do
		for _, c in list do
			if c then
				table.insert(all, c)
			end
		end
	end
	return all[nth]
end
-- Puts one in its place among its same-named scripts; a missing one before it keeps its number
local function place(parent, name: string, nth: number, inst)
	local scripts = siblings(parent, name)
	while #scripts < nth - 1 do
		table.insert(scripts, false)
	end
	scripts[nth] = inst
end

-- Replaces calls in the code only (read as text: a local variable named game counts as the global), never in a comment or a string (a string that quotes such a call
-- would break). Each rule is a pattern anchored where a word starts, and its replacement. What an
-- interpolated string has between its braces is code. Answers the new text, how many calls it changed and the other strings the code has.
local function rewrite(source: string, rules: { { string } }): (string, number, { [string]: boolean })
	local out, from, at, count, strings = {}, 1, 1, 0, {}
	local depth, interpolated = 0, {} -- open braces, and the depth each interpolated string left off at
	-- From inside a string to past its end, or to the code between an interpolated one's braces
	local function skip(quote: string)
		while at <= #source do
			local d = string.sub(source, at, at)
			if d == "\\" and string.sub(source, at + 1, at + 1) == "z" then
				at = (string.find(source, "%S", at + 2)) or #source + 1 -- \z skips the space after it, new lines too
				continue
			end
			at += if d == "\\" then 2 else 1
			if d == quote or (d == "\n" and quote ~= "`") then
				return
			elseif d == "{" and quote == "`" then
				table.insert(interpolated, depth)
				return
			end
		end
	end
	while true do
		local i = string.find(source, "[%-\"'`%[{}%a_]", at)
		if not i then
			break
		end
		local c = string.sub(source, i, i)
		if c == "-" or c == "[" then
			local comment = c == "-" and string.sub(source, i, i + 1) == "--"
			local level = string.match(source, "^%[(=*)%[", if comment then i + 2 else i)
			if level and (comment or c == "[") then
				local close, stop = string.find(source, "]" .. level .. "]", i, true)
				at = (stop or #source) + 1
				if close and not comment then
					strings[string.sub(source, i + #level + 2, close - 1)] = true
				end
			elseif comment then
				at = string.find(source, "\n", i, true) or #source + 1
			else
				at = i + 1
			end
		elseif c == '"' or c == "'" or c == "`" then
			at = i + 1
			skip(c)
			strings[string.sub(source, i + 1, at - 2)] = true
		elseif c == "{" then
			depth += 1
			at = i + 1
		elseif c == "}" then
			at = i + 1
			if interpolated[#interpolated] == depth then
				table.remove(interpolated)
				skip("`")
			else
				depth -= 1
			end
		else
			local _, word = string.find(source, "^[%w_]+", i)
			-- a member (x.game, x . game) is not the global; after .. or :: it is
			local b = i - 1
			while b > 0 and string.find(source, "^%s", b) do
				b -= 1
			end
			local mark = string.sub(source, b, b)
			local before = (b > 0 and b == i - 1 and string.find(source, "^[%w_]", b)) or ((mark == "." or mark == ":") and string.sub(source, b - 1, b - 1) ~= mark)
			for _, rule in if before then {} else rules do
				local _, stop = string.find(source, "^" .. rule[1], i)
				if stop then
					table.insert(out, string.sub(source, from, i - 1))
					table.insert(out, rule[2])
					from, word = stop + 1, stop
					count += 1
					break
				end
			end
			at = word + 1
		end
	end
	table.insert(out, string.sub(source, from))
	return table.concat(out), count, strings
end

-- ---------------------------------------------------------------------------------------------
-- The scripts on disk

local result = { replaced = 0, made = 0, emptied = 0, names = {} }
local onDisk = {}
-- Two of one full name cannot be told apart in an error: it then keeps Studio's name, never a wrong file
local function named(inst, rel: string)
	local full = inst:GetFullName()
	result.names[full] = if result.names[full] then "" else rel
end
for _, s in job.scripts do
	local parent = service(s.steps[1][1])
	if not parent then
		error(`the base place has no service {s.steps[1][1]}, which {s.rel} belongs to`, 0)
	end
	for i = 2, #s.steps - 1 do
		local name, nth, kind = s.steps[i][1], s.steps[i][2], s.steps[i][3]
		if kind == "script" and not child(parent, name, nth, kind) then
			-- parents come first, so this one's own file is gone from the disk: a folder holds its children
			place(parent, name, nth, make("Folder", name, parent))
		end
		-- the second of two same-named folders needs the first one there too
		for _ = 1, nth do
			if child(parent, name, nth, kind) then
				break
			end
			local _, others = siblings(parent, name)
			table.insert(others, make("Folder", name, parent))
		end
		parent = child(parent, name, nth, kind)
		if not parent then
			error(`{s.rel}: its folder {name} could not be made in the copy`, 0)
		end
	end
	local last = s.steps[#s.steps]
	local inst = child(parent, last[1], last[2], "script")
	if inst and inst.ClassName ~= s.className then
		-- the same script, now of another class: its children move to the new one
		local new = make(s.className, last[1], parent)
		for _, c in inst:GetChildren() do
			c.Parent = new
		end
		local scripts = siblings(parent, last[1])
		scripts[table.find(scripts, inst)] = new
		inst:Destroy()
		inst = new
	end
	if inst then
		result.replaced += 1
	else
		inst = make(s.className, last[1], parent)
		place(parent, last[1], last[2], inst)
		result.made += 1
	end
	inst.Source = read(s.file)
	onDisk[inst] = true
	named(inst, s.rel)
end

-- A script the base still has and the disk no longer does would run old code: it stays as an
-- instance (its children may be wanted) and does nothing, a module says why
for _, name in job.synced do
	local root = service(name)
	for _, inst in if root then root:GetDescendants() else {} do
		if isScript(inst) and not onDisk[inst] then
			inst.Source = if inst.ClassName == "ModuleScript"
				then `error("{string.gsub(inst.Name, '[\\"%c]', "")} is in the base place but not on disk: quack test --headless emptied it", 0)`
				else ""
			result.emptied += 1
		end
	end
end

-- A Rojo project does not say which parts of the place are its own: such a script runs as the base has it
if #job.synced == 0 then
	result.unknown = 0
	local services = {}
	for _, s in job.scripts do
		services[s.steps[1][1]] = true
	end
	for name in services do
		for _, inst in service(name):GetDescendants() do
			if isScript(inst) and not onDisk[inst] then
				result.unknown += 1
			end
		end
	end
end

-- ---------------------------------------------------------------------------------------------
-- The specs and the runner

local folder = make("Folder", "QuackHeadless", game:GetService("ReplicatedStorage"))
local function module(name: string, file: string)
	make("ModuleScript", name, folder).Source = fs.readFile(file)
end
module("Runner", `{job.runtime}/headless-runner.luau`)
module("Expect", `{job.runtime}/expect.luau`)
module("Network", `{job.runtime}/headless-network.luau`)
module("StoresCore", `{job.runtime}/stores.luau`)
module("Stores", `{job.runtime}/headless-stores.luau`)
folder:SetAttribute("MemoryStores", job.memoryStores == true)

local tests = make("Folder", "Tests", folder)
local API = `require(game:GetService("ReplicatedStorage"):WaitForChild("QuackHeadless"):WaitForChild("Runner")).api`
for _, t in job.tests do
	local parent = tests
	for i = 1, #t.parts - 1 do
		parent = parent:FindFirstChild(t.parts[i]) or make("Folder", t.parts[i], parent)
	end
	local inst = make("ModuleScript", t.parts[#t.parts], parent)
	inst.Source = (rewrite(read(t.file), { { `require%s*%(%s*["']@quack/test["']%s*%)`, API }, { `require%s*["']@quack/test["']`, API } }))
	named(inst, t.rel)
end

local START = `require(game:GetService("ReplicatedStorage"):WaitForChild("QuackHeadless"):WaitForChild("Runner")).`
local serverHalf = make("Script", "QuackHeadlessServer", game:GetService("ServerScriptService"))
serverHalf.Source = START .. "server()"
local starterPlayer = game:GetService("StarterPlayer")
local playerScripts = starterPlayer:FindFirstChild("StarterPlayerScripts") or make("StarterPlayerScripts", "StarterPlayerScripts", starterPlayer)
local clientHalf = make("LocalScript", "QuackHeadlessClient", playerScripts)
clientHalf.Source = START .. "client()"

-- ---------------------------------------------------------------------------------------------
-- Data stores in memory (asked for): calls that name the service literally read the runner's

if job.memoryStores then
	local SERVICES = { "DataStoreService", "MemoryStoreService", "MessagingService" }
	result.stores = { calls = 0, scripts = 0, missed = 0 }
	local rules = {}
	for _, name in SERVICES do
		local with = `require(game:GetService("ReplicatedStorage"):WaitForChild("QuackHeadless"):WaitForChild("Stores")).{name}`
		table.insert(rules, { `game%s*:%s*GetService%s*%(%s*["']{name}["']%s*%)`, with })
		table.insert(rules, { `game%s*:%s*GetService%s*["']{name}["']`, with })
		table.insert(rules, { `game%s*%.%s*{name}%f[^%w_]`, with })
	end
	for _, inst in game:GetDescendants() do
		if not isScript(inst) then
			continue
		end
		local source = inst.Source
		if not string.find(source, "DataStoreService", 1, true) and not string.find(source, "MemoryStoreService", 1, true) and not string.find(source, "MessagingService", 1, true) then
			continue
		end
		local text, calls, strings = rewrite(source, rules)
		if calls > 0 then
			inst.Source = text
		end
		if inst:IsDescendantOf(folder) then
			continue -- a spec's own calls change too; the counts are the game's
		end
		if calls > 0 then
			result.stores.calls += calls
			result.stores.scripts += 1
		end
		-- named some other way too (a loop over service names, an alias): there it is still the real one
		for _, name in SERVICES do
			if strings[name] then
				result.stores.missed += 1
				break
			end
		end
	end
end

-- ---------------------------------------------------------------------------------------------
-- The settings, written and read back

local RolloutState = roblox.Enum.RolloutState
local function replication(place): string
	local ok, value = pcall(function()
		return place:GetService("Workspace").NextGenerationReplication
	end)
	return if ok and value ~= nil then (string.match(tostring(value), "([%w_]+)$") or tostring(value)) else "Default"
end
local function http(place): boolean?
	local ok, value = pcall(function()
		return place:GetService("HttpService").HttpEnabled
	end)
	return if ok then value else nil
end

result.sourceReplication = replication(game)
result.sourceHttp = http(game) == true
game:GetService("Workspace").NextGenerationReplication = RolloutState.Disabled
game:GetService("HttpService").HttpEnabled = false
local count = 0
for _ in game:GetDescendants() do
	count += 1
end
result.instances = count

fs.writeFile(job.out, roblox.serializePlace(game))
local copy = roblox.deserializePlace(fs.readFile(job.out))
result.replication = replication(copy)
result.http = http(copy)

-- The same copy with the game's own scripts off, for the specs that drive T.network: as outside Studio,
-- only the spec runs the game's modules, so the client has asked the server for nothing yet
if job.quiet then
	result.quieted = 0
	for _, inst in game:GetDescendants() do
		if (inst.ClassName == "Script" or inst.ClassName == "LocalScript") and inst ~= serverHalf and inst ~= clientHalf and not inst.Disabled then
			inst.Disabled = true
			result.quieted += 1
		end
	end
	fs.writeFile(job.quiet, roblox.serializePlace(game))
end
fs.writeFile(job.result, serde.encode("json", result))
