--!nocheck
-- Quack Test, headless mode: T.network over the play's real server, client and remotes.
--
-- Outside Studio both sides live in one process, so network.client(fn) just runs fn. Here the client is
-- another Luau VM and no function crosses to it, so the client follows the test: from the first
-- network.client or network.spy it runs the same test function from the start, step by step with the
-- server. Each call of T.network is a step, and both sides do their own part of it:
--
--   network.server(fn)  the server runs fn; the client gets what it returned
--   network.client(fn)  the client runs fn, once the server is there too; the server gets what it returned
--   network.flush()     frames pass on both sides, and every remote sent before it has arrived
--   network.spy(remote) the client tells the server of each event that reaches it
--
-- The test's own code (outside those calls) is the server's: on the client its expectations are not
-- checked, the server checks them. A value that cannot cross (a function, a table with a metatable) is
-- a stand-in on the other side, which says so when it is read. An expectation in a thread the test's own
-- code starts (task.spawn outside network.client) is checked on the client too: keep those in server(fn).

return function(deps)
	local isServer: boolean = deps.isServer
	local send = deps.send -- to the other side: a message, then values sent as the remote sends them
	local outside = deps.outside
	local capture = deps.capture
	local frame = deps.frame

	local session = nil -- the running test's
	local testThread = nil -- what runs the test's function on this side
	local stray = nil -- the first expectation that failed in another thread: a callback the test left

	-- ---------------------------------------------------------------------------------------------
	-- What crosses

	local function standIn(what: string)
		local from = if isServer then "client" else "server"
		local function refuse()
			outside(`{what} stays on the {from}: read it inside network.{from}, or return plain values from there`)
		end
		return setmetatable({}, { __index = refuse, __newindex = refuse, __call = refuse, __len = refuse, __iter = refuse })
	end

	local CROSSES = {}
	for _, kind in {
		"nil", "boolean", "number", "string", "buffer", "vector", "Instance", "EnumItem", "Vector2", "Vector2int16", "Vector3",
		"Vector3int16", "CFrame", "Color3", "BrickColor", "UDim", "UDim2", "Rect", "Ray", "Region3", "Region3int16", "NumberRange",
		"NumberSequence", "NumberSequenceKeypoint", "ColorSequence", "ColorSequenceKeypoint", "DateTime", "Font", "Faces", "Axes",
		"PhysicalProperties",
	} do
		CROSSES[kind] = true
	end
	local MOST, DEEPEST = 100_000, 100 -- entries in one value, and tables one inside another
	-- Tables go as numbered keys and values (numbers as text): a remote turns mixed and sparse keys
	-- into others, and an instance only this side has, which arrives as nil, would end a list
	local function encode(value, open)
		local kind = typeof(value)
		if type(value) ~= "table" then
			return if CROSSES[kind] then value else { stays = `a {kind}` }
		elseif open[value] or getmetatable(value) ~= nil then
			return { stays = if open[value] then "a table that holds itself" else "a table with a metatable" }
		end
		open.depth += 1
		if open.depth > DEEPEST then
			open.over = "a table this deep" -- pack gives the whole value up
			return nil
		end
		open[value] = true
		local keys, values, n = {}, {}, 0
		for k, v in value do
			n += 1
			open.count += 1
			if open.count > MOST then
				open.over = "a table this large"
			end
			if open.over then
				return nil
			end
			keys[tostring(n)], values[tostring(n)] = encode(k, open), encode(v, open)
		end
		open[value] = nil
		open.depth -= 1
		return { n = n, keys = keys, values = values }
	end
	local function decode(value)
		if type(value) ~= "table" then
			return value
		elseif value.stays then
			return standIn(value.stays)
		end
		local out = {}
		for i = 1, value.n do
			local key = decode(value.keys[tostring(i)])
			if key ~= nil then
				out[key] = decode(value.values[tostring(i)])
			end
		end
		return out
	end
	local function pack(values)
		local out = { n = values.n }
		for i = 1, values.n do
			local open = { count = 0, depth = 0 }
			local sent = encode(values[i], open)
			out[tostring(i)] = if open.over then { stays = open.over } else sent
		end
		return out
	end
	local function unpack(values)
		local out = {}
		for i = 1, values.n do
			out[i] = decode(values[tostring(i)])
		end
		return table.unpack(out, 1, values.n)
	end

	-- A failure of the other side, raised here as it was raised there
	local function raise(failure)
		if failure.expect then
			error({ __quackExpect = true, message = failure.message }, 0)
		end
		error(failure.message, 0)
	end

	-- Runs a side's function; `inside` says whose code is running
	local function run(s, side: string, fn, ...)
		s.inside = side
		local result = table.pack(xpcall(fn, capture, ...))
		s.inside = nil
		local step = { kind = side, ok = result[1] }
		if result[1] then
			step.value = pack(table.pack(table.unpack(result, 2, result.n)))
		else
			step.failure = { message = result[2].message, expect = result[2].expect }
		end
		return step, result
	end
	local function returned(step, result)
		if not step.ok then
			raise(step.failure)
		end
		return table.unpack(result, 2, result.n)
	end

	local function nextStep(s): number
		s.count += 1
		return s.count
	end

	local function wait(frames: number?)
		for _ = 1, frames or 3 do
			frame()
		end
	end

	local function current(name: string)
		if not session then
			outside(`network.{name} outside a test's own function: in a \{ server = ..., client = ... } test each half is already on its side`)
		end
		return session
	end

	-- ---------------------------------------------------------------------------------------------
	-- The server: it leads

	-- The client starts to follow: it gets the steps made before it
	local function follow(s)
		if s.followed then
			return
		end
		frame() -- what the steps so far made in the game goes out first
		send({ op = "follow", id = s.id, parts = s.parts, name = s.name, limit = s.limit, past = s.past })
		s.followed = true -- once sent: with no client there is none to stop
	end
	-- Tells the client of a step, or keeps it for when one follows
	local function tell(s, index: number, step)
		if s.followed then
			send({ op = "step", id = s.id, index = index, step = step })
		else
			step.past = true
			s.past[index] = step
		end
	end
	local function answerOf(s, index: number)
		while not s.answers[index] do
			if session ~= s then
				error("the test ended", 0)
			end
			if s.lost then
				outside(`the client could not follow the test to this call ({s.lost}): write it as \{ server = ..., client = ... } in a *Headless.luau file`)
			end
			task.wait()
		end
		return s.answers[index]
	end

	local server = {}
	function server.server(fn, ...)
		local s = session
		if not s or s.inside then
			return fn(...)
		end
		local index = nextStep(s)
		local step, result = run(s, "server", fn, ...)
		if s.followed then
			frame()
		end
		tell(s, index, step)
		return returned(step, result)
	end
	function server.client(_fn)
		local s = current("client")
		if s.inside then
			outside("network.client inside network.server")
		end
		follow(s)
		local index = nextStep(s)
		tell(s, index, { kind = "client" })
		local answer = answerOf(s, index)
		for _, line in answer.output or {} do
			table.insert(s.printed, line)
		end
		if not answer.ok then
			raise(answer.failure)
		end
		return unpack(answer.value)
	end
	function server.flush(frames: number?)
		local s = session
		wait(frames)
		if not s or s.inside then
			return
		end
		local index = nextStep(s)
		tell(s, index, { kind = "flush", frames = frames })
		if s.followed then
			answerOf(s, index)
			task.wait() -- what the client sent before its answer reaches its handlers
		end
	end
	function server.spy(remote)
		local s = current("spy")
		if s.inside then
			outside("network.spy inside network.server: call it from the test itself")
		end
		local ok, event = pcall(function()
			return remote:IsA("RemoteEvent") or remote:IsA("UnreliableRemoteEvent")
		end)
		if not ok then
			error("network.spy takes a RemoteEvent", 2)
		elseif not event then
			outside(`network.spy on a {remote.ClassName}: only a remote event can be listened to here`)
		end
		follow(s)
		local index = nextStep(s)
		local log = s.logs[remote]
		if not log then
			log = {}
			s.logs[remote] = log
			table.insert(s.connections, remote.OnServerEvent:Connect(function(_, ...)
				table.insert(log, { direction = "toServer", args = { ... } })
			end))
		end
		s.heard[index] = log
		tell(s, index, { kind = "spy", remote = remote })
		answerOf(s, index)
		return log
	end

	-- ---------------------------------------------------------------------------------------------
	-- The client: it follows

	local function stepOf(s, index: number, kind: string)
		while not s.steps[index] do
			if session ~= s or s.ended then
				error("the test ended", 0)
			end
			task.wait()
		end
		local step = s.steps[index]
		if step.kind ~= kind then
			error(`the two sides of the test went different ways: the server called network.{step.kind} where the client called network.{kind}`, 0)
		end
		return step
	end
	local function answer(s, index: number, step)
		step.op, step.id, step.index = "answer", s.id, index
		send(step)
	end

	local client = {}
	function client.server(_fn)
		local s = current("server")
		if s.inside then
			outside("network.server inside network.client")
		end
		local step = stepOf(s, nextStep(s), "server")
		if not step.ok then
			raise(step.failure)
		end
		return unpack(step.value)
	end
	function client.client(fn, ...)
		local s = current("client")
		if s.inside then
			return fn(...)
		end
		local index = nextStep(s)
		stepOf(s, index, "client")
		local step, result = run(s, "client", fn, ...)
		step.output = deps.takeOutput()
		answer(s, index, step)
		return returned(step, result)
	end
	function client.flush(frames: number?)
		local s = session
		if not s or s.inside then
			wait(frames)
			return
		end
		local index = nextStep(s)
		if stepOf(s, index, "flush").past then
			return
		end
		wait(frames)
		answer(s, index, { ok = true })
	end
	function client.spy()
		local s = current("spy")
		if s.inside then
			outside("network.spy inside network.client: call it from the test itself")
		end
		local index = nextStep(s)
		local step = stepOf(s, index, "spy")
		if not step.remote then
			outside("the client does not have the remote: a spy listens where the events arrive")
		end
		local log = {}
		if not s.logs[step.remote] then
			s.logs[step.remote] = log
			table.insert(s.connections, step.remote.OnClientEvent:Connect(function(...)
				table.insert(log, { direction = "toClient", args = { ... } })
				send({ op = "heard", id = s.id, index = index }, ...)
			end))
		end
		answer(s, index, { ok = true })
		return s.logs[step.remote]
	end

	-- ---------------------------------------------------------------------------------------------
	-- What the runner drives

	local Network = { api = if isServer then server else client }

	-- A test's function starts on this side
	function Network.begin(message)
		if session then
			Network.finish(session.id) -- one still being stopped: its spies go with it
		end
		session = { id = message.id, parts = message.parts, name = message.name, limit = message.limit, count = 0, past = {}, steps = message.past or {}, answers = {}, heard = {}, logs = {}, connections = {}, printed = {} }
	end
	-- It ended: whether the other side follows it and must be told, and what the client printed in it
	function Network.finish(id: number): (boolean, { string })
		local s = session
		if not s or s.id ~= id then
			return false, {}
		end
		session = nil
		for _, connection in s.connections do
			connection:Disconnect()
		end
		return s.followed == true, s.printed
	end
	-- Around a test's function, in the thread that runs it
	function Network.enter()
		testThread, stray = coroutine.running(), nil
	end
	function Network.settle()
		local s = session
		if isServer and s and s.followed then
			-- the client gets to its end too, and what failed there has been told by then
			send({ op = "end", id = s.id })
			while session == s and not s.lost do
				task.wait()
			end
		elseif s and not isServer then
			-- the server may still be in the test: what fails here until it ends counts
			while session == s and not s.ended do
				task.wait()
			end
		end
		testThread = nil
		if stray then
			error({ __quackExpect = true, message = stray }, 0)
		end
	end
	-- An expectation failed. In the test's own thread the error ends the test; in a callback's it would
	-- only be printed, so it is kept and the test fails when it ends
	function Network.failed(message: string)
		if not testThread or coroutine.running() == testThread then
			return
		elseif not isServer and session then
			send({ op = "stray", id = session.id, message = message })
		else
			stray = stray or message
		end
	end
	-- The client's copy of the test's own code: its expectations are the server's to check
	function Network.muted(): boolean
		return not isServer and session ~= nil and session.inside == nil and coroutine.running() == testThread
	end
	function Network.receive(message, ...)
		local s = session
		if not s or s.id ~= message.id then
			return -- a test that ended
		end
		if message.op == "step" then
			s.steps[message.index] = message.step
		elseif message.op == "answer" then
			s.answers[message.index] = message
		elseif message.op == "heard" then
			local log = s.heard[message.index]
			if log then
				table.insert(log, { direction = "toClient", args = { ... } })
			end
		elseif message.op == "stray" then
			stray = stray or message.message
		elseif message.op == "end" then
			s.ended = true
		elseif message.op == "followed" then
			for _, line in message.output or {} do
				table.insert(s.printed, line)
			end
			s.lost = message.why or "its copy of the test ended first"
		end
	end

	return Network
end
