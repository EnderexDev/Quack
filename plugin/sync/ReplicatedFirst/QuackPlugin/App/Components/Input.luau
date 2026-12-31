local Quack = script:FindFirstAncestor("QuackPlugin")
local App = Quack.App
local Components = App.Components
local Util = Components.Util

local Fusion = require(Quack.Packages.fusion)

local Theme = require(App.Theme)
local default = require(Util.default)
local stripProps = require(Util.stripProps)

local Out = Fusion.Out
local OnEvent = Fusion.OnEvent
local OnChange = Fusion.OnChange
local peek = Fusion.peek

type Scope = Fusion.Scope<typeof(Fusion)>

local COMPONENT_ONLY_PROPS = {
	"Changed",
	"Finished",
	"Font",
}

type Props = {
	Changed: ((text: string) -> ())?,
	Finished: ((text: string) -> ())?,
	AutomaticSize: Enum.AutomaticSize?,
	Font: Fusion.UsedAs<Font>?,
	ClearTextOnFocus: boolean?,
	[any]: any,
}

return function(scope: Scope, props: Props): Instance
	local text = scope:Value("")

	return scope:Hydrate(scope:New "TextBox" {
		AutomaticSize = default(props.AutomaticSize, Enum.AutomaticSize.None),
		FontFace = props.Font or Theme.Fonts.Regular,
		TextColor3 = Theme.Colors.Text,
		PlaceholderColor3 = Theme.Colors.TextDimmed,
		TextXAlignment = Enum.TextXAlignment.Left,
		TextSize = Theme.TextSize.Large,
		BorderSizePixel = 0,
		BackgroundTransparency = 1,
		PlaceholderText = "...",
		ClearTextOnFocus = props.ClearTextOnFocus or false,
		-- ClipsDescendants so text scrolling works correctly.
		ClipsDescendants = true,
		[OnChange "Text"] = function(text)
			if props.Changed then props.Changed(text) end
		end,
		[OnEvent "FocusLost"] = function()
			if props.Finished then props.Finished(peek(text)) end
		end,
		[Out "Text"] = text,
	})(stripProps(props, COMPONENT_ONLY_PROPS))
end
