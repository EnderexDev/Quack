--!nocheck
-- Quack Test, headless mode with --memory-stores: what the game gets in place of DataStoreService,
-- MemoryStoreService and MessagingService, which a local place file cannot reach. The stores are
-- Quack Test's own (stores.luau); messages go only to this server. Everything else a script asks
-- of one of these services (GetPropertyChangedSignal, an enum...) goes to the real service.

local HttpService = game:GetService("HttpService")

local core = require(script.Parent.StoresCore)({
	Enum = Enum,
	outside = function(what: string)
		error("[outside Studio] " .. what .. " (in-memory data stores)", 0)
	end,
})

local function over(name: string, methods)
	return setmetatable({}, {
		__index = function(_, key)
			if methods[key] then
				return methods[key]
			end
			local service = game:GetService(name)
			local value = service[key]
			if type(value) ~= "function" then
				return value
			end
			return function(_, ...)
				return value(service, ...)
			end
		end,
	})
end

local topics = {}
local messaging = {
	SubscribeAsync = function(_, topic: string, fn)
		local list = topics[topic] or {}
		topics[topic] = list
		table.insert(list, fn)
		return {
			Connected = true,
			Disconnect = function(self)
				if not self.Connected then
					return
				end
				self.Connected = false
				local at = table.find(list, fn)
				if at then
					table.remove(list, at)
				end
			end,
		}
	end,
	PublishAsync = function(_, topic: string, message)
		-- as the real one: what arrives is a copy, and what JSON cannot hold is refused here
		local text = HttpService:JSONEncode({ message })
		for _, fn in table.clone(topics[topic] or {}) do
			task.defer(fn, { Data = HttpService:JSONDecode(text)[1], Sent = os.time() })
		end
	end,
}

return {
	-- the data only: the game subscribed to its topics once, when it started, and still needs them
	reset = core.reset,
	DataStoreService = over("DataStoreService", core.dataStoreService),
	MemoryStoreService = over("MemoryStoreService", core.memoryStoreService),
	MessagingService = over("MessagingService", messaging),
}
