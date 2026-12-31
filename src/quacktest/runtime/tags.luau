--!nocheck
-- Quack Test: CollectionService's tag methods in Roblox's form, CollectionService:AddTag(instance,
-- tag). Lune has AddTag, RemoveTag, HasTag and GetTags on every Instance as instance:AddTag(tag),
-- and its own member always wins over roblox.implementMethod (measured 31/12/26), so the
-- service's call reached Instance.AddTag with the instance as the tag and failed.
--
-- Each script's text is rewritten as it loads: the receiver of a call `receiver:AddTag(...)` (and
-- the other three) is wrapped, `__quackTagReceiver(receiver):AddTag(...)`, on the same line, and
-- the call stays a method call (Luau's own order, lines and errors). The wrapper hands back the
-- receiver itself, except CollectionService, which becomes an object with Roblox's methods, and an
-- instance, whose tag argument is checked first (an instance or a Color3 as the tag is the game's
-- error, said as Roblox says it). Text in strings and comments is left alone. Not rewritten, so
-- still Lune's own: a receiver that is not a name or a dotted path (`list[1]:AddTag`,
-- `f():AddTag`) other than `path:GetService("CollectionService")`, and the dotted forms
-- (`CollectionService.AddTag(cs, ...)`, a stored `local add = cs.AddTag`).

local NAMES = { AddTag = true, RemoveTag = true, HasTag = true, GetTags = true }
local HELPER = "__quackTagReceiver"

local B_NL, B_DASH, B_LBR, B_RBR, B_EQ = string.byte("\n"), string.byte("-"), string.byte("["), string.byte("]"), string.byte("=")
local B_DQ, B_SQ, B_BT, B_BS = string.byte('"'), string.byte("'"), string.byte("`"), string.byte("\\")
local B_LCB, B_RCB, B_CR = string.byte("{"), string.byte("}"), string.byte("\r")

-- The source with the text of strings and comments blanked (quotes and newlines kept), so that a
-- search for calls sees code only and every index still points at the same character
local function mask(src: string): string
	local n = #src
	local out = table.create(n)
	local function blank(k: number)
		out[k] = if string.byte(src, k) == B_NL then "\n" else " "
	end
	-- a long bracket `[==[` starting at k: its level, or nil
	local function longLevel(k: number): number?
		if string.byte(src, k) ~= B_LBR then
			return nil
		end
		local j = k + 1
		while string.byte(src, j) == B_EQ do
			j += 1
		end
		return if string.byte(src, j) == B_LBR then j - k - 1 else nil
	end
	local function longEnd(from: number, level: number): number
		local _, e = string.find(src, "]" .. string.rep("=", level) .. "]", from, true)
		return e or n
	end

	local code
	-- a quoted string opening at k; returns the index of its closing quote
	local function quoted(k: number, q: number): number
		out[k] = string.char(q)
		local j = k + 1
		while j <= n do
			local c = string.byte(src, j)
			if c == B_BS then
				blank(j)
				if j + 1 <= n then
					blank(j + 1)
				end
				local z = string.sub(src, j + 1, j + 1) == "z"
				-- an escaped CRLF line end is one escape
				if string.byte(src, j + 1) == B_CR and string.byte(src, j + 2) == B_NL then
					blank(j + 2)
					j += 1
				end
				j += 2
				-- \z skips the whitespace after it, newlines included
				while z and j <= n and string.find(string.sub(src, j, j), "^%s") do
					blank(j)
					j += 1
				end
			elseif c == q then
				out[j] = string.char(q)
				return j
			elseif c == B_NL and q ~= B_BT then
				out[j] = "\n"
				return j
			elseif q == B_BT and c == B_LCB then
				-- an interpolation is code
				out[j] = "{"
				j = code(j + 1, true)
				if j <= n then
					out[j] = "}"
				end
				j += 1
			else
				blank(j)
				j += 1
			end
		end
		return n
	end

	-- code from k; inside an interpolation it stops at the `}` that closes it and returns its index
	function code(k: number, interp: boolean): number
		local depth = 0
		while k <= n do
			local c = string.byte(src, k)
			if c == B_DASH and string.byte(src, k + 1) == B_DASH then
				local level = longLevel(k + 2)
				local e
				if level then
					e = longEnd(k + 4 + level, level)
				else
					e = (string.find(src, "\n", k, true) or (n + 1)) - 1
				end
				for j = k, e do
					blank(j)
				end
				k = e + 1
			elseif c == B_DQ or c == B_SQ or c == B_BT then
				k = quoted(k, c) + 1
			elseif c == B_LBR and longLevel(k) then
				local level = longLevel(k)
				local e = longEnd(k + 2 + level, level)
				for j = k, e do
					blank(j)
				end
				out[k], out[e] = "[", "]"
				k = e + 1
			else
				if c == B_LCB then
					depth += 1
				elseif c == B_RCB then
					if interp and depth == 0 then
						return k
					end
					depth -= 1
				end
				out[k] = string.char(c)
				k += 1
			end
		end
		return n + 1
	end

	code(1, false)
	for k = 1, n do
		out[k] = out[k] or " "
	end
	return table.concat(out)
end

local function isNameChar(ch: string): boolean
	return string.find(ch, "^[%w_]") ~= nil
end

local function isSpace(ch: string): boolean
	return string.find(ch, "^%s") ~= nil
end

-- The first index of the dotted path (`a.b . c`, spaces and blanked comments allowed around a
-- dot) whose last name ends at `t` in the masked text. `..` is concatenation, never part of it.
local function pathStart(masked: string, t: number): number
	local s = t
	while true do
		while s > 1 and isNameChar(string.sub(masked, s - 1, s - 1)) do
			s -= 1
		end
		local k = s - 1
		while k >= 1 and isSpace(string.sub(masked, k, k)) do
			k -= 1
		end
		if k < 2 or string.sub(masked, k, k) ~= "." or string.sub(masked, k - 1, k - 1) == "." then
			return s
		end
		local m = k - 1
		while m >= 1 and isSpace(string.sub(masked, m, m)) do
			m -= 1
		end
		if m < 1 or not isNameChar(string.sub(masked, m, m)) then
			return s
		end
		s = m
	end
end

-- The receiver of the method call whose `:` is at `colon` in the masked text: its first and last
-- index (code only: a comment before the `:` is left out), or nil when it is not a form this
-- rewrites
local function receiverSpan(src: string, masked: string, colon: number): (number?, number?)
	local j = colon - 1
	while j >= 1 and isSpace(string.sub(masked, j, j)) do
		j -= 1
	end
	if j < 1 then
		return nil
	end
	local last = string.sub(masked, j, j)
	local t -- where the dotted path ends
	if last == ")" then
		-- path:GetService("CollectionService"), read in the masked text (strings and comments are
		-- blank there, so the parentheses balance) with the string's text from the source
		local depth, open = 0, nil
		for k = j, 1, -1 do
			local ch = string.sub(masked, k, k)
			if ch == ")" then
				depth += 1
			elseif ch == "(" then
				depth -= 1
				if depth == 0 then
					open = k
					break
				end
			end
		end
		if not open then
			return nil
		end
		local q1, q2 = string.match(string.sub(masked, open + 1, j - 1), "^%s*[\"']()[^\"']*()[\"']%s*$")
		if not q1 or string.sub(src, open + q1, open + q2 - 1) ~= "CollectionService" then
			return nil
		end
		-- back over `:GetService`, spaces and blank comments allowed around each token
		local k = open - 1
		while k >= 1 and isSpace(string.sub(masked, k, k)) do
			k -= 1
		end
		if k < 10 or string.sub(masked, k - 9, k) ~= "GetService" then
			return nil
		end
		k -= 10
		while k >= 1 and isSpace(string.sub(masked, k, k)) do
			k -= 1
		end
		if k < 1 or string.sub(masked, k, k) ~= ":" then
			return nil
		end
		k -= 1
		while k >= 1 and isSpace(string.sub(masked, k, k)) do
			k -= 1
		end
		t = k
	else
		t = j
	end
	if t < 1 or not isNameChar(string.sub(masked, t, t)) then
		return nil
	end
	local s = pathStart(masked, t)
	if not string.find(string.sub(masked, s, s), "^[%a_]") then
		return nil -- a number
	end
	-- what comes just before: part of a longer expression, or `function` (a method definition)
	local k = s - 1
	while k >= 1 and isSpace(string.sub(masked, k, k)) do
		k -= 1
	end
	local prev = string.sub(masked, k, k)
	if prev == ":" or (prev == "." and string.sub(masked, k - 1, k - 1) ~= ".") then
		return nil -- `x:y.z`, or `.z` after a call or an index
	end
	if k >= 8 and string.sub(masked, k - 7, k) == "function" and (k == 8 or not isNameChar(string.sub(masked, k - 8, k - 8))) then
		return nil
	end
	return s, j
end

local function rewrite(src: string): string
	if not (string.find(src, "AddTag", 1, true) or string.find(src, "RemoveTag", 1, true) or string.find(src, "HasTag", 1, true) or string.find(src, "GetTags", 1, true)) then
		return src
	end
	local masked = mask(src)
	local parts = {}
	local copied = 0
	local at = 1
	while true do
		-- the `:` of a method call, the method's name, and the index just after its `(`
		local colon, name, paren = string.match(masked, "():%s*([%a_][%w_]*)%s*%(()", at)
		if not colon then
			break
		end
		at = paren
		if NAMES[name] and string.sub(masked, colon - 1, colon - 1) ~= ":" and string.sub(masked, colon + 1, colon + 1) ~= ":" then
			local s, e = receiverSpan(src, masked, colon)
			if s and s > copied then
				table.insert(parts, string.sub(src, copied + 1, s - 1))
				table.insert(parts, `{HELPER}({string.sub(src, s, e)})`)
				copied = e
			end
		end
	end
	if copied == 0 then
		return src
	end
	table.insert(parts, string.sub(src, copied + 1))
	return table.concat(parts)
end

return function(ctx)
	-- a tag argument as Roblox checks it; level 3 is the script that called the method
	local function checkTag(tag, n: number)
		if tag == nil then
			error(`Argument {n} missing or nil`, 3)
		end
		local kind = typeof(tag)
		if kind ~= "string" and kind ~= "number" then
			error(`Unable to cast {kind} to string`, 3)
		end
	end

	local function checkInstance(inst)
		if inst == nil then
			error("Argument 1 missing or nil", 3)
		end
		if typeof(inst) ~= "Instance" then
			error("Unable to cast value to Object", 3)
		end
	end

	local ServiceMethods = {}
	ServiceMethods.__index = ServiceMethods
	function ServiceMethods:AddTag(inst, tag)
		checkInstance(inst)
		checkTag(tag, 2)
		inst:AddTag(tag)
	end
	function ServiceMethods:RemoveTag(inst, tag)
		checkInstance(inst)
		checkTag(tag, 2)
		inst:RemoveTag(tag)
	end
	function ServiceMethods:HasTag(inst, tag)
		checkInstance(inst)
		checkTag(tag, 2)
		return inst:HasTag(tag)
	end
	function ServiceMethods:GetTags(inst)
		checkInstance(inst)
		return inst:GetTags()
	end

	local InstanceMethods = {}
	InstanceMethods.__index = InstanceMethods
	function InstanceMethods:AddTag(tag)
		checkTag(tag, 1)
		self._inst:AddTag(tag)
	end
	function InstanceMethods:RemoveTag(tag)
		checkTag(tag, 1)
		self._inst:RemoveTag(tag)
	end
	function InstanceMethods:HasTag(tag)
		checkTag(tag, 1)
		return self._inst:HasTag(tag)
	end
	function InstanceMethods:GetTags()
		return self._inst:GetTags()
	end

	-- the object a rewritten `receiver:AddTag(...)` calls its method on (one per call: a cache
	-- keyed by the instance would keep every tagged instance alive)
	local function receiver(value)
		if typeof(value) ~= "Instance" then
			return value -- a table with its own method, or nil: Luau says what is wrong
		end
		return setmetatable({ _inst = value }, if value.ClassName == "CollectionService" then ServiceMethods else InstanceMethods)
	end

	return {
		HELPER = HELPER,
		rewrite = rewrite,
		receiver = receiver,
		mask = mask,
	}
end
