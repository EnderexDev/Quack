# What differs from lune-roblox 0.4.1

Taken from https://github.com/lune-org/lune/tree/v0.11.1/crates/lune-roblox (MPL-2.0) on 2 January
2027. The files keep that license; `LICENSE.txt` is Lune's.

- `instance/events.rs` (new): one observer is told of each property, attribute, parent and tag
  change, and of a Destroy, as it happens.
- `Destroy` keeps the instance and its descendants for whoever still holds them, with their
  properties, no parent, no children and a locked `Parent`, as Roblox does. Lune removes them and
  every later use is an error. `ClearAllChildren` destroys each child the same way.
- New instances can be made in the game's own dom (`Instance::share_dom`), so one not parented yet
  keeps its references to the game's. A service or camera made on demand is told as a new child.
- Setting `Parent` refuses an instance's own descendant or itself.
- `AddTag`, `RemoveTag`, `HasTag` and `GetTags` also take CollectionService's form, with the
  instance first. A tag an instance already has is not added twice.
- Property information and class ancestry are remembered after the first lookup, and the key of an
  instance's Lua value is its reference's bytes instead of formatted text.
- A whole-number property given a fraction rounds it, as an IntValue does; a value of the wrong type
  for `CustomPhysicalProperties` or an optional CFrame is an error, where Lune stops the process.
- Data types as Roblox's reference has them: `BrickColor.palette` counts from 0, an unknown BrickColor
  is Medium stone grey and one read from a file keeps its number, `CFrame.lookAt` straight up or down
  has no NaN, color and number sequences check their keypoints, a NumberRange
  refuses a minimum over its maximum, `GetEnumItems` goes by value, and a
  `Content` read from a property finds its object. `Sign` of a zero
  is 0, and a negative hue goes round. A hex color with an accent, a color of NaN, an int16 vector
  over 0 and an enum item newer than the database no longer stop the process.
- `GetDescendants` keeps the order of siblings below the first level, and a `[Name = X]` selector reads
  the name the instance has.
- `shared` is public, for the engine's tree reader.
