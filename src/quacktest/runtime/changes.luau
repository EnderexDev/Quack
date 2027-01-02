--!nocheck
-- Quack Test on Quack's own engine: the change signals of instances, fed by the engine as each
-- change happens (engine/crates/quack-roblox/src/instance/events.rs). On Lune, which has no such
-- hook, roblox.luau compares values every frame instead.
--
-- The order is that of Roblox's deferred signals: a change is queued with the handlers connected
-- at that moment, and they run at the next resumption point, once the code that made the change
-- yields. A handler disconnected meanwhile does not run; Destroy disconnects an instance's
-- handlers after the ones already queued have run. A signal with no arguments (a property's, an
-- attribute's) is queued once however many times the value changed before the handlers run.

local task = require("@lune/task")

-- Handlers that fire each other's signals: Roblox stops at 10 deep
local MAX_DEPTH = 10

return function(ctx, engine)
	local Signal = ctx.Signal
	local game = ctx.game

	local signals = setmetatable({}, { __mode = "k" }) -- instance -> key -> signal
	local queue = {}
	local waiting = {} -- argument-less signals in the queue, each with the handlers it is queued for
	local scheduled = false
	local depth = 0

	local function drain()
		scheduled = false
		local batch = queue
		queue, waiting = {}, {}
		depth += 1
		if depth > MAX_DEPTH then
			depth = 0
			-- a Destroy's own work is not a handler
			for _, item in batch do
				if item.run then
					item.run()
				end
			end
			ctx.threadError(`Maximum event re-entrancy depth exceeded ({MAX_DEPTH}): handlers keep firing each other's signals`)
			return
		end
		for _, item in batch do
			if item.run then
				item.run()
				continue
			end
			for _, connection in item.connections do
				if connection.Connected then
					ctx.realm.spawnIn(connection._realm, connection._fn, table.unpack(item.args, 1, item.args.n))
				end
			end
		end
		if #queue == 0 then
			depth = 0
		end
	end

	local function push(item)
		table.insert(queue, item)
		if not scheduled then
			scheduled = true
			task.defer(drain)
		end
	end

	local function fire(signal, ...)
		if not signal or #signal._connections == 0 then
			return
		end
		local args = table.pack(...)
		if args.n == 0 then
			-- once per handler: one connected since the first change hears this one, in its turn
			local heard = waiting[signal] or {}
			waiting[signal] = heard
			local fresh = {}
			for _, connection in signal._connections do
				if not heard[connection] then
					heard[connection] = true
					table.insert(fresh, connection)
				end
			end
			if #fresh > 0 then
				push({ connections = fresh, args = args })
			end
			return
		end
		push({ connections = table.clone(signal._connections), args = args })
	end

	-- the signals an instance has, by key; `on` starts when one gets its first handler
	local function signalOf(inst, key: string, on: ((inst: any) -> ())?)
		local byKey = signals[inst]
		if not byKey then
			byKey = {}
			signals[inst] = byKey
		end
		local signal = byKey[key]
		if not signal then
			signal = Signal.new({
				onFirstConnect = function()
					engine.watch(inst)
					if on then
						on(inst)
					end
				end,
			})
			byKey[key] = signal
		end
		return signal
	end

	local function signalIn(inst, key: string)
		local byKey = signals[inst]
		return byKey and byKey[key]
	end

	-- -------------------------------------------------------------------------------------------
	-- Tags

	local tagSignals = {} -- tag -> { added, removed }
	local function tagSignal(tag: string, which: string)
		local entry = tagSignals[tag]
		if not entry then
			entry = {}
			for _, name in { "added", "removed" } do
				entry[name] = Signal.new({
					onFirstConnect = function()
						engine.watchTags()
						engine.watchTree()
					end,
				})
			end
			tagSignals[tag] = entry
		end
		return entry[which]
	end

	local function tagsListened(): boolean
		for _, entry in tagSignals do
			if entry.added:HasConnections() or entry.removed:HasConnections() then
				return true
			end
		end
		return false
	end

	-- -------------------------------------------------------------------------------------------
	-- What the engine tells

	local on = {}

	function on.property(inst, name: string)
		local byKey = signals[inst]
		if not byKey then
			return
		end
		fire(byKey[`prop:{name}`])
		local changed = byKey.Changed
		if changed then
			if not inst:IsA("ValueBase") then
				fire(changed, name)
			elseif name == "Value" then
				fire(changed, inst.Value)
			end
		end
	end

	function on.attribute(inst, name: string)
		local byKey = signals[inst]
		if byKey then
			fire(byKey[`attr:{name}`])
			fire(byKey.AttributeChanged, name)
		end
	end

	local function chain(inst)
		local out = {}
		while inst do
			table.insert(out, inst)
			inst = inst.Parent
		end
		return out
	end

	function on.parent(inst, old, new)
		on.property(inst, "Parent")
		fire(signalIn(old, "ChildRemoved"), inst)
		fire(signalIn(new, "ChildAdded"), inst)

		-- an ancestor it had before and still has saw nothing come or go
		local before, after = chain(old), chain(new)
		local function descendants(list, other, key: string)
			local all
			for _, ancestor in list do
				local signal = signalIn(ancestor, key)
				if signal and signal:HasConnections() and not table.find(other, ancestor) then
					if not all then
						all = inst:GetDescendants()
						table.insert(all, 1, inst)
					end
					for _, d in all do
						fire(signal, d)
					end
				end
			end
		end
		descendants(before, after, "DescendantRemoving")
		descendants(after, before, "DescendantAdded")

		for _, d in engine.watchedIn(inst) do
			fire(signalIn(d, "AncestryChanged"), inst, new)
		end

		local was, is = before[#before] == game, after[#after] == game
		if was ~= is and tagsListened() then
			for _, d in engine.taggedIn(inst) do
				for _, tag in d:GetTags() do
					local entry = tagSignals[tag]
					if entry then
						fire(if is then entry.added else entry.removed, d)
					end
				end
			end
		end
	end

	function on.tag(inst, tag: string, added: boolean)
		local entry = tagSignals[tag]
		if entry and inst:IsDescendantOf(game) then
			fire(if added then entry.added else entry.removed, inst)
		end
	end

	function on.destroying(_, watched)
		for _, d in watched do
			fire(signalIn(d, "Destroying"))
		end
	end

	function on.destroyed(_, watched)
		push({
			run = function()
				for _, d in watched do
					for _, signal in signals[d] or {} do
						signal:DisconnectAll()
					end
				end
			end,
		})
	end

	engine.observe(function(kind: string, ...)
		on[kind](...)
	end)

	local function tree()
		engine.watchTree()
	end

	return {
		-- which of Roblox's events an instance has, and what each needs the engine to tell
		events = {
			Changed = tree,
			AttributeChanged = false,
			ChildAdded = tree,
			ChildRemoved = tree,
			DescendantAdded = tree,
			DescendantRemoving = tree,
			AncestryChanged = tree,
			Destroying = false,
		},
		signal = signalOf,
		property = function(inst, name: string)
			return signalOf(inst, `prop:{name}`, if name == "Parent" then tree else nil)
		end,
		attribute = function(inst, name: string)
			return signalOf(inst, `attr:{name}`)
		end,
		tag = tagSignal,
	}
end
