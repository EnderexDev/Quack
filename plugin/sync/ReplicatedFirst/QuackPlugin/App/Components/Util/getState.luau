local Quack = script:FindFirstAncestor("QuackPlugin")

local Fusion = require(Quack.Packages.fusion)

type Scope = Fusion.Scope<typeof(Fusion)>
type Handler = (input: InputObject) -> ()

--- A button's hover and press state, with the InputBegan and InputEnded handlers that keep it
return function(scope: Scope): (Fusion.Computed<Enum.GuiState>, Handler, Handler)
	local isHovered = scope:Value(false)
	local isPressed = scope:Value(false)

	local state = scope:Computed(function(use)
		if use(isPressed) then
			return Enum.GuiState.Press
		elseif use(isHovered) then
			return Enum.GuiState.Hover
		else
			return Enum.GuiState.Idle
		end
	end)

	local function set(input: InputObject, value: boolean)
		if input.UserInputType == Enum.UserInputType.MouseMovement then
			isHovered:set(value)
		elseif input.UserInputType == Enum.UserInputType.MouseButton1 then
			isPressed:set(value)
		end
	end

	return state, function(input) set(input, true) end, function(input) set(input, false) end
end
