# Third-party notices for Quack Test

## Quack's engine

`quack-engine` runs Luau with the official Luau VM (https://github.com/luau-lang/luau, MIT License,
Copyright (c) 2019-2026 Roblox Corporation, Copyright (c) 1994-2019 Lua.org, PUC-Rio), through mlua
(https://github.com/mlua-rs/mlua, MIT), with the Roblox file formats and class database of rbx-dom
(https://github.com/rojo-rbx/rbx-dom, MIT) and Lune's libraries (below). Its instances are Lune's
`lune-roblox` 0.4.1, changed: those files are in `engine/crates/quack-roblox` of Quack's repository
(https://github.com/EnderexDev/Quack), under the Mozilla Public License 2.0, with what changed in
`CHANGES.md` there.

## luau-lsp

`quack types` runs luau-lsp (https://github.com/JohnnyMorganz/luau-lsp, MIT License, Copyright (c)
2022 JohnnyMorganz), shipped unmodified with its Roblox type definitions (version 1.71.0).

## Lune

Quack Test can also run Luau with Lune (https://github.com/lune-org/lune), shipped unmodified as
`lune.exe` (version 0.11.1). Lune is licensed under the Mozilla Public License 2.0
(https://www.mozilla.org/en-US/MPL/2.0/). Its source code is available at
https://github.com/lune-org/lune/tree/v0.11.1.

## LuneTest

The spec format, the `expect` matchers (`expect.luau`) and the design of the simulated network
(`realm.luau`, `roblox.luau`) follow LuneTest 0.1.4 (https://github.com/AustinBarikdar/LuneTest).

MIT License

Copyright (c) 2026 AustinBarikdar

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
