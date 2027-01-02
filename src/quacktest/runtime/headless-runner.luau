--!nocheck
-- Quack Test, headless mode: the half of the runner that lives in the play. A real Script and a real
-- LocalScript start it (server() and client()), so a spec's require returns the very modules the game
-- runs, never the separate copies execute_luau gets. Quack talks to it through one BindableFunction on
-- the server: list the tests, start one, then wait for its next event (an input to send, or its end).
--
-- A test is a function (it runs on the server) or { server = fn?, client = fn? }: each half runs on
-- its own side of the play at the same time, given the player, and the test passes when both return.
-- T.network in a test's function is headless-network.luau: the client follows the test step by step.

local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")

local folder = script.Parent
local MAX_OUTPUT = 60
local MAX_LINE = 1000
local isServer = RunService:IsServer()

local Runner = {}

-- ---------------------------------------------------------------------------------------------
-- What a spec requires as "@quack/test"

local ctx = { typeof = typeof }
function ctx.message(e: any): string
	if type(e) == "table" and type(e.message) == "string" then
		return e.message
	end
	return tostring(e)
end
local Network
function ctx.failExpect(message: string)
	Network.failed(message)
	error({ __quackExpect = true, message = message }, 0)
end
local function outside(what: string)
	error("[outside Studio] " .. what, 0)
end

local ask -- the client's way to Quack's input calls
local running -- the client's test now, by its id: a request that arrives after it is refused
local function input(request)
	if isServer then
		error("input is the player's: call it in the test's client half", 3)
	end
	request.test = running
	local ok, answer = pcall(ask.InvokeServer, ask, request)
	if not ok or answer ~= true then
		error(`the input could not be sent: {answer}`, 3)
	end
end
local function pathOf(gui): string
	local names = {}
	local playerGui = Players.LocalPlayer:WaitForChild("PlayerGui")
	if not gui:IsDescendantOf(playerGui) then
		error("the GUI object is not in the player's PlayerGui", 3)
	end
	while gui ~= playerGui do
		-- Studio finds it by names joined with dots: one that could be another object is refused, never guessed
		local twins = 0
		for _, sibling in gui.Parent:GetChildren() do
			twins += if sibling.Name == gui.Name then 1 else 0
		end
		if twins > 1 or string.find(gui.Name, ".", 1, true) then
			error(`{gui.Name} cannot be clicked: {if twins > 1 then "a sibling has the same name" else "its name has a dot"}`, 3)
		end
		table.insert(names, 1, gui.Name)
		gui = gui.Parent
	end
	return "LocalPlayer.PlayerGui." .. table.concat(names, ".")
end

local sendOver -- to the other side, set once the play's remote is there
local capture, takeOutput
Network = require(folder.Network)({
	isServer = isServer,
	outside = outside,
	send = function(...)
		sendOver(...)
	end,
	capture = function(e)
		return capture(e)
	end,
	takeOutput = function()
		return takeOutput()
	end,
	frame = function()
		RunService.Heartbeat:Wait()
	end,
})
Network.api.player = function()
	return Players.LocalPlayer or Players:GetPlayers()[1] or Players.PlayerAdded:Wait()
end

local expect = require(folder.Expect)(ctx)
-- What an expectation is in the client's copy of a test's own code: nothing, whatever is asked of it
local unchecked
unchecked = setmetatable({}, {
	__index = function(_, key)
		return if key == "never" then unchecked else function() end
	end,
})

Runner.api = {
	expect = function(value)
		return if Network.muted() then unchecked else expect(value)
	end,
	network = Network.api,
	resetData = function()
		if Network.muted() then
			return
		end
		if not isServer then
			error("the data is the server's: call resetData in the test's server half", 2)
		end
		if not folder:GetAttribute("MemoryStores") then
			outside("data stores do not work in a local place file: --memory-stores runs with them in memory")
		end
		require(folder.Stores).reset()
	end,
	-- Real input, sent by Studio itself, from a test's client half
	input = {
		-- Types into a TextBox; key ("Return") is then pressed in a call of its own
		type = function(box, text: string, key: string?)
			box:CaptureFocus()
			input({ kind = "type", text = text, key = key })
		end,
		key = function(key: string)
			input({ kind = "key", key = key })
		end,
		click = function(gui)
			input({ kind = "click", path = pathOf(gui) })
		end,
	},
}

-- ---------------------------------------------------------------------------------------------
-- Running one half

local function find(parts)
	local node = folder.Tests
	for _, name in parts do
		node = node:WaitForChild(name, 10)
		if not node then
			error("the spec is not in the place", 0)
		end
	end
	return node
end

-- Text the bridge's JSON takes: a string the game made of raw bytes would fail the whole answer
local function clean(text: string): string
	return if utf8.len(text) then text else (string.gsub(text, "[\128-\255]", "?"))
end

local printed, dropped = {}, 0
LogService.MessageOut:Connect(function(text, kind)
	text = clean(text)
	if #text > MAX_LINE then
		local cut = MAX_LINE
		while bit32.band(string.byte(text, cut + 1), 0xC0) == 0x80 do
			cut -= 1 -- never through the middle of a character
		end
		text = `{string.sub(text, 1, cut)}... ({#text - cut} more bytes cut)`
	end
	if #printed < MAX_OUTPUT then
		table.insert(printed, (if kind == Enum.MessageType.MessageOutput then "" else `[{string.lower(string.gsub(kind.Name, "^Message", ""))}] `) .. text)
	else
		dropped += 1
	end
end)
local function clearOutput()
	printed, dropped = {}, 0
end
takeOutput = function()
	task.wait() -- signals may be deferred: what was printed last arrives with the next resumption
	local out = printed
	if dropped > 0 then
		table.insert(out, `({dropped} more line{if dropped == 1 then "" else "s"} cut)`)
	end
	clearOutput()
	return out
end

capture = function(e)
	return { message = clean(ctx.message(e)), expect = type(e) == "table" and e.__quackExpect == true or nil, traceback = debug.traceback(nil, 2) }
end

-- fn with a limit: nil when it returned, else the failure
local function limited(limit: number, cancelled: () -> boolean, fn, ...)
	local done, failure = false, nil
	local thread = task.spawn(function(...)
		local ok, err = xpcall(fn, capture, ...)
		done, failure = true, if ok then nil else err
	end, ...)
	local started = os.clock()
	while not done and not cancelled() and os.clock() - started < limit do
		task.wait()
	end
	if done then
		return failure
	end
	local stack = debug.traceback(thread)
	pcall(task.cancel, thread)
	if cancelled() then
		return { message = "stopped: the other half ended the test", cancelled = true, traceback = stack }
	end
	return { message = `timed out after {limit} s`, timeout = true, traceback = stack }
end

local never = function()
	return false
end

local function load(parts, limit: number, cancelled: (() -> boolean)?)
	local value
	clearOutput()
	local failure = limited(limit, cancelled or never, function()
		value = require(find(parts))
	end)
	if not failure and type(value) ~= "table" then
		failure = { message = "a spec returns a table of { [\"test name\"] = function() ... end }", traceback = "" }
	end
	if failure then
		-- require only says "experienced an error": the error itself was printed
		failure.output = takeOutput()
	end
	return value, failure
end

local function half(parts, name: string, side: string, limit: number, cancelled, player)
	local spec, failure = load(parts, limit, cancelled)
	if failure then
		return failure
	end
	if cancelled() then
		return { message = "stopped: the other half ended the test", cancelled = true, traceback = "" }
	end
	local test = spec[name]
	local fn = if type(test) == "table" then test[side] else test
	if type(fn) ~= "function" then
		return { message = `a test is a function, or a table with a server and a client function`, traceback = "" }
	end
	clearOutput()
	return limited(limit, cancelled, function(...)
		Network.enter()
		fn(...)
		Network.settle()
	end, player)
end

-- ---------------------------------------------------------------------------------------------
-- The client

function Runner.client()
	local control = folder:WaitForChild("Control")
	ask = folder:WaitForChild("Input")
	sendOver = function(...)
		control:FireServer(...)
	end
	local active, stopped = {}, {}
	-- The client's copy of a test the server leads: how it ends is the server's to say
	local function follow(message)
		active[message.id] = true
		running = message.id
		Network.begin(message)
		local failure = half(message.parts, message.name, "client", message.limit, function()
			return stopped[message.id] == true
		end, Players.LocalPlayer)
		active[message.id] = nil
		stopped[message.id] = nil
		Network.finish(message.id)
		local output = failure and failure.output or takeOutput()
		control:FireServer({ op = "followed", id = message.id, why = failure and failure.message, output = output })
	end
	control.OnClientEvent:Connect(function(message)
		if message.op == "follow" then
			return follow(message)
		elseif message.op == "step" or message.op == "end" then
			return Network.receive(message)
		end
		if message.op == "stop" then
			if active[message.id] then
				stopped[message.id] = true
			end
			return
		end
		active[message.id] = true
		running = message.id
		local failure = half(message.parts, message.name, "client", message.limit, function()
			return stopped[message.id] == true
		end, Players.LocalPlayer)
		active[message.id] = nil
		if stopped[message.id] then
			stopped[message.id] = nil -- the server ended this test already
			return
		end
		control:FireServer({ op = "done", id = message.id, failure = failure, output = takeOutput() })
	end)
	control:FireServer({ op = "ready" })
end

-- ---------------------------------------------------------------------------------------------
-- The server

function Runner.server()
	local control = Instance.new("RemoteEvent")
	control.Name = "Control"
	local asked = Instance.new("RemoteFunction")
	asked.Name = "Input"
	local clients = {}
	local events, waiting = {}, nil
	local current, ids = nil, 0

	local function push(event)
		table.insert(events, event)
		if waiting then
			local thread = waiting
			waiting = nil
			task.spawn(thread)
		end
	end

	local inputs = {}
	asked.OnServerInvoke = function(_, request)
		if not current or request.test ~= current.id then
			return "the test had ended" -- never left for the next test to receive
		end
		ids += 1
		local id = ids
		request.type, request.id = "input", id
		inputs[id] = coroutine.running()
		push(request)
		return coroutine.yield()
	end

	sendOver = function(...)
		local player = next(clients)
		if not player then
			outside("the play's client never started the runner")
		end
		control:FireClient(player, ...)
	end
	control.OnServerEvent:Connect(function(player, message, ...)
		if message.op == "ready" then
			clients[player] = true
		elseif message.op == "answer" or message.op == "heard" or message.op == "stray" or message.op == "followed" then
			Network.receive(message, ...)
		elseif message.op == "done" and current and current.id == message.id then
			current.finish("client", message.failure, message.output)
		end
	end)
	control.Parent = folder
	asked.Parent = folder

	local ops = {}

	function ops.ready(m)
		local started = os.clock()
		while next(clients) == nil and os.clock() - started < m.limit do
			task.wait()
		end
		return { client = next(clients) ~= nil }
	end

	function ops.list(m)
		local spec, failure = load(m.parts, m.limit)
		if failure then
			return { failure = failure }
		end
		local names = {}
		for name in spec do
			table.insert(names, tostring(name))
		end
		table.sort(names)
		return { names = names }
	end

	function ops.start(m)
		ids += 1
		local id = ids
		events = {}
		local spec, failure = load(m.parts, m.limit)
		if failure then
			push({ type = "result", failure = failure })
			return { id = id }
		end
		local test = spec[m.name]
		local both = type(test) == "table"
		local left = if both then (if test.server then 1 else 0) + (if test.client then 1 else 0) else 1
		if left == 0 then
			push({ type = "result", failure = { message = "a test is a function, or a table with a server and a client function", traceback = "" } })
			return { id = id }
		end
		local player = next(clients)
		local over, output = false, {}
		local started = os.clock()
		local run = { id = id }
		function run.finish(side: string, why, lines)
			if over then
				return
			end
			left -= 1
			for _, line in lines or {} do
				table.insert(output, if side == "client" then "[client] " .. line else line)
			end
			if why or left == 0 then
				over = true
				if why and side == "client" then
					why.side = "client"
				end
				local followed, printedThere = Network.finish(id)
				for _, line in printedThere do
					table.insert(output, "[client] " .. line)
				end
				if player and (followed or (why and both)) then
					control:FireClient(player, { op = "stop", id = id })
				end
				current = nil
				events = {} -- an input not sent yet never is
				-- an input still asked for: its caller is let go, never left waiting
				for old, thread in inputs do
					inputs[old] = nil
					task.spawn(thread, "the test had ended")
				end
				push({ type = "result", failure = why, output = output, ms = math.floor((os.clock() - started) * 10000) / 10 })
			end
		end
		current = run
		if both and test.client then
			if player then
				control:FireClient(player, { id = id, parts = m.parts, name = m.name, limit = m.limit })
			else
				run.finish("client", { message = "[outside Studio] the play's client never started the runner", traceback = "" })
			end
		end
		if (not both or test.server) and not over then
			if not both then
				Network.begin({ id = id, parts = m.parts, name = m.name, limit = m.limit })
			end
			task.spawn(function()
				local why = half(m.parts, m.name, "server", m.limit, function()
					return over
				end, player)
				if not over then
					run.finish("server", why, takeOutput())
				end
			end)
		end
		return { id = id }
	end

	-- The next event of the running test, or nothing yet after `wait` seconds
	function ops.next(m)
		if #events == 0 then
			local thread = coroutine.running()
			if waiting then
				task.spawn(waiting) -- an older call still waiting ends with nothing
			end
			waiting = thread
			local timer = task.delay(m.wait, function()
				if waiting == thread then
					waiting = nil
					task.spawn(thread)
				end
			end)
			coroutine.yield()
			pcall(task.cancel, timer)
		end
		return table.remove(events, 1) or { type = "none" }
	end

	function ops.sent(m)
		local thread = inputs[m.id]
		inputs[m.id] = nil
		if thread then
			task.spawn(thread, if m.error then m.error else true)
		end
		return {}
	end

	local bridge = Instance.new("BindableFunction")
	bridge.Name = "QuackHeadlessBridge"
	bridge.OnInvoke = function(text: string)
		local m = HttpService:JSONDecode(text)
		return HttpService:JSONEncode(ops[m.op](m))
	end
	bridge.Parent = game:GetService("ServerStorage")
end

return Runner
