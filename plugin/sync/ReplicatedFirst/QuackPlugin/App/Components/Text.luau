local Quack = script:FindFirstAncestor("QuackPlugin")
local App = Quack.App
local Components = App.Components
local Util = Components.Util

local Fusion = require(Quack.Packages.fusion)

local Theme = require(App.Theme)
local stripProps = require(Util.stripProps)

type Scope = Fusion.Scope<typeof(Fusion)>

local COMPONENT_ONLY_PROPS = {
	"Font",
	"Color",
}

type Props = {
	Font: Fusion.UsedAs<Font>?,
	Color: Fusion.UsedAs<Color3>?,
	[any]: any,
}

return function(scope: Scope, props: Props): Instance
	return scope:Hydrate(scope:New "TextLabel" {
		FontFace = props.Font or Theme.Fonts.Regular,
		TextColor3 = props.Color or Theme.Colors.Text,
		TextSize = Theme.TextSize.Large,
		AutomaticSize = Enum.AutomaticSize.XY,
		TextXAlignment = Enum.TextXAlignment.Left,
		BorderSizePixel = 0,
		BackgroundTransparency = 1,
		RichText = true,
	})(stripProps(props, COMPONENT_ONLY_PROPS))
end
