# Quack

Two-way sync between Roblox Studio and your files, for people who work on more than one game at
a time. Studio is the source of truth: the folder on disk mirrors what is in Studio, and a save
on disk goes back into Studio as you type.

Around the sync, Quack gives an AI coding agent (Claude Code, Codex, Cursor) the tools to work on
a Roblox game: check the code without Studio, run tests in a second, drive a playtest, and read
the live game's errors and sessions.

Quack started as a fork of [Azul](https://github.com/Ransomwave/azul). If you already use Azul,
the sync works the same way; what Quack adds is everything around it.

## The sync

- **One hub for every Studio.** No terminal per game and no port per place: the hub listens on
  one port and runs a sync for each game, so several places sync at once, each into its own
  folder.
- **Merges, not overwrites.** When Studio and the disk change the same script at once, Quack
  merges them, by text first and, when that cannot, by AI (optional, see below). The disk
  version it did not use is kept under `.quack/conflicts/`, so no edit is ever lost.
- **A tray app.** Each game's output, playtest log, merges, conflicts and code findings in one
  window, and a question before one connection takes a folder or a place from another. A short
  tour on the first start shows the way around.
- **The Studio plugin connects on its own** to registered places, and a place can be told to
  never sync.
- **Git-aware.** `quack play` runs a playtest with the scripts of a git worktree's branch, so a
  branch is tested without touching the synced folder. `quack changes` says which changed files
  came from Studio, and `--commit-balance` commits only the numbers a designer tuned there.

Everything Azul's sync does is still there: the full DataModel mirrored as folders, `build`,
`push` and `pack`, the Studio console streamed to the terminal, Rojo import, and a
Rojo-compatible `sourcemap.json` for luau-lsp.

## For AI coding agents

**Connect to AI** (in the app's Settings, or `quack connect-ai`) sets up Claude Code, Codex and
Cursor on your computer: Quack's MCP server, the rule that tells the agent how to use it (in
`CLAUDE.md` or `AGENTS.md`), and a review that runs after each edit the agent makes.

- **Check the code without Studio.** `quack analyze` reads the synced Luau with the place's tree
  in a few seconds: a module member a caller uses that no longer exists, a `WaitForChild` of a
  child the tree lacks, a remote fired with no listener, plus its own linter (syntax, undefined
  variables, wrong argument counts) and its warnings (a hidden local, a missing `local`, a
  deprecated member). It also works in a Rojo project. `quack types` gives the type errors, with
  [luau-lsp](https://github.com/JohnnyMorganz/luau-lsp) packaged in the app.
- **Quack Test.** `quack test` runs Luau specs from `tests/` (next to `sync/`, never in the game)
  on Quack's own engine (`engine/`: the official Luau VM, and instances that started as
  [Lune](https://github.com/lune-org/lune)'s) against the place's tree, in about a second, with
  DataStores and MemoryStores in memory. `quack test --headless` runs them in a real play instead, in
  Studios with no window opened on copies of a local place file (Windows, a Studio build with
  headless mode).
- **Runs on its own.** After each AI edit, the findings and failed specs that edit caused go
  back to the agent. Each game's Analysis tab lists every finding, and an optional git
  pre-commit hook stops a commit with findings. Each one is turned on or off in Settings.
- **Drive a playtest.** Start and stop plays, run Luau inside the play's server or client, click
  GUI buttons, send keys, move the player, take screenshots and GIFs, inspect GUIs and
  instances, set logpoints without editing a script, and profile fps, memory and scripts.
  `quack probe` presses every button and requires every module in a test place and lists each
  new error with its file and line.
- **A Studio queue.** Several agents share one Studio: test jobs and publishes wait their turn,
  and one publish answers everyone waiting for it.
- **Assets and docs.** The engine reference with each member's security level, Creator Store
  search, previews that list an asset's scripts before it goes in, inserts with every script
  stripped, and uploads through Open Cloud that never make the same asset twice.

## The live game (Open Cloud)

Save an Open Cloud key in the app's Settings. The hub keeps it encrypted, and no command or
agent ever reads it.

- **Reading:** DataStores, configs, badges, products and passes, localization, analytics,
  leaderboards, MemoryStores, bans, and the place's saved versions (download any of them as an
  `.rbxl`).
- **Production errors and sessions:** `quack errors` lists the live game's most frequent errors
  with the script file and line. `quack play-sessions` finds the sessions that crashed or ran at
  low fps, and compares two versions. `quack session-logs` reads one session's log. Once an hour
  the app checks for an error the game never had before and sends a notification.
- **Writing** (a DataStore save, a config publish, a ban, a server restart, Luau run in the
  cloud...): every change asks you first in Quack's app, listing what changes, and nothing
  happens without your Accept.

## Install (Windows)

1. Install [Node.js](https://nodejs.org) 22.15 or newer. The hub runs on it.
2. Download the installer from the
   [latest release](https://github.com/EnderexDev/Quack/releases/latest) and run it. The app
   installs the Studio plugin for you and updates itself.
3. Open your place in Studio. The plugin connects, and the app asks where the game's folder
   goes: pick an existing folder or let Quack make one.
4. Optional: click **Connect to AI** in Settings to set up your coding agent.

From then on, opening that place syncs it. The scripts live in the folder's `sync/`, the tests
in `tests/`, and Quack's own files (the log, the saved conflict copies) in `.quack/`.

### The AI merge (optional)

When a text merge cannot settle a conflict, Quack can hand it to an AI coding CLI already
installed and logged in on your computer: [Claude Code](https://claude.com/claude-code) or
[Codex](https://github.com/openai/codex). It uses your own account, with no extra key, and the
model is picked in Settings or with `quack ai model`. Without either, Quack keeps Studio's
version and saves yours under `.quack/conflicts/`. Turn it on or off in the app or with
`quack ai on|off`.

## Commands

The app puts `quack` on your PATH. It talks to the hub the app runs. A place is an id or part of
its name; left out, it is the place whose folder you are in.

```
quack status                 the hub, the AI merge and every place: Studio connected, conflicts
quack log <place> -f         a place's log, followed
quack wait <place>           until Studio is connected and nothing synced for 1.5 s
quack verify <place>         whether Studio holds each script's disk text
quack conflicts              then: conflict <id>, resolve <id> --disk|--keep
quack doctor                 checks the hub, the plugin and the registered folders
quack analyze [files]        the static check, no Studio
quack test [files]           Quack Test, no Studio (--headless: in a Studio with no window)
quack play [-w <folder>]     a playtest with the scripts of a git worktree
quack playtest start|stop    a solo play, or several players with --players <n>
quack eval-server | eval-client | click | key | screenshot | gui | perf | probe
quack queue                  the Studio queue: who holds Studio, jobs, publishes
quack errors | play-sessions | session-logs | datastore | config | place versions
quack connect-ai             the MCP server, the rule and the hooks for your AI agents
quack register | unregister | rename | pause | resume | open | ai | restart-hub
```

`quack --help` lists every command and option. Every command takes `--json`. Exit codes: 0 ok,
1 error, 2 hub not running, 3 `wait` timed out. Commands that change something ask first;
`--yes` skips the question.

`build`, `push` and `pack` work as in Azul, from the sync CLI (`node dist/cli.js`, see
`--help`). They listen for the plugin themselves, so they run while no hub holds the port.

## Build from source

```
npm ci
npm test                     builds and runs every test
node plugin/scripts/build-rbxmx.mjs [out.rbxmx]
                             the Studio plugin; with no path it goes straight into
                             Studio's Plugins folder, replacing the installed one
```

The tray app is Tauri 2 (Rust): see `app/README.md`. The repo has two builds side by side, the
official one (port 3825, `quack`) and a development one (port 3826, `quackdev`), so a change can
be tried without touching the installed app.

| | |
|---|---|
| `src/` | the sync of one game, the hub (`src/hub/`), the CLIs and the MCP server (`src/control/`) |
| `src/analyze/` | the static check and Quack's Luau parser |
| `src/quacktest/` | Quack Test |
| `src/cloud/` | Open Cloud |
| `app/` | the tray app |
| `plugin/` | the Studio plugin |

## License and origin

Quack is a modified version of [Azul](https://github.com/Ransomwave/azul) by Ransomwave, forked
in October 2026 and changed since (the hub, the app, merges, the plugin and most of the sync).
Like Azul it is licensed under the GNU General Public License v3.0, in `LICENSE`.
