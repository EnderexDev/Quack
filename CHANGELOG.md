# Changelog

All notable changes to Quack are listed here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are the tags of this repo; each one
has release notes with the details and the source commits.

## [Unreleased]

## [1.0.69] - 2027-01-02

### Added

- `quack test --headless` (and `headless` in the MCP `test` tool) runs Quack Test's specs in a real play, in Roblox Studios with no window: real server, client, remotes in both directions, physics and input. Each Studio opens its own copy of a local place file (`--base`, or `base` in `tests/headless.json`) with the scripts as they are on disk, and the file itself is only read. A `*Headless.luau` spec runs only here, and its tests may have a `server` and a `client` half. `T.network` works there too: its client code runs in the real client and its remotes cross the real network, in a play with the game's own scripts off, as outside Studio. A stuck test, a failed one and a Studio that died are reported apart, and the rest still runs. At most 8 Studios of small places or 3 of large ones run at once on the machine, every run counted. `--memory-stores` gives the game in-memory DataStores, MemoryStores and messages. It needs Windows and a Studio build with headless mode, which Roblox has in early access.
- `quack types [files]` (and the MCP tool `types`) gives the type errors of the scripts named or of the whole project, by Luau's own checker with Roblox's types and the place's tree. The app carries it (luau-lsp 1.71.0), with nothing to install, and the hub keeps it open: the first check of a big game takes about 3 s, most files after that under 50 ms. `--new` leaves out the errors a file already had at git's HEAD.
- `quack analyze` has warnings: a local that hides another (`shadowing`), names and values that do not match (`unbalanced-assignments`), a global made by a missing `local` (`unscoped-variables`) and a deprecated member or enum item (`deprecated`). They are listed for the files named, or with `--warnings`, and the review after an AI's edit gives the ones the edit brought. They never fail the command, stop a commit or count in the panel. With them Quack's linter covers what selene was still run for; `--linter selene` gives an installed selene's findings instead.

### Changed

- Quack Test runs on Quack's own engine instead of Lune. Opening a 347,000-instance place takes 0.45 s instead of 1.3 s, and its 669 tests 1.3 s instead of 2.2 s. Change signals come from the change itself, in the order of Roblox's deferred signals: a value changed and changed back, a child that came and went and a tag added anywhere all fire. `Destroy` is no longer `Parent = nil`: `Destroying` fires, the parent is locked, and a destroyed instance keeps its properties. `quack test --engine lune` or `QUACK_TEST_ENGINE=lune` goes back to Lune, and a run goes there by itself, and says so, when the engine cannot start.
- The first connection of a big place after Windows starts no longer holds the sync for 10 s or more: the scripts on disk are read all at once while Studio is still sending the place, not one by one after it
- Starting a play of a worktree reads the branch with one git process, however many scripts it changed: a branch of 200 scripts held the sync 19 s before the play, now 1 s
- Building a map in Studio no longer holds the sync: a new, moved or deleted instance rewrites only its own part of `sourcemap.json` (0.9 s to 0.03 s per change in a 347,000-instance place). The file is one instance per line with no indentation (91 MB to 25 MB there), and while only map parts change it is written at most once a second

### Fixed

- Quack Test: `require` of a cloned ModuleScript runs the original's file, as a module of its own, instead of answering that it has no file on disk.
- Quack Test: modules that use `game:BindToClose`, `workspace:GetServerTimeNow`, `debug.profilebegin`, `debug.setmemorycategory` or an enum item's old name (`Enum.Font.GothamSemibold`) load outside Studio.
- `quack analyze` in a Rojo project reads `ignoreUnknownInstances` and a folder's `className` from `.meta.json` files: a child only Studio has is no longer reported as missing.
- Desktop app: "Connect to AI" opens its dialog again, from Settings, the notice and the tour.
- Desktop app: a switch or a language change in Settings keeps the game typed in "Add a game" and the unsaved Cloud writes choices; the first-run screen is no longer redrawn (losing the focus) each time an unregistered Studio retries; a merge that failed says so on its conflict page; the windows cannot reach the hub's guarded routes through an encoded path.
- Plugin: `quack build` and `push` keep two scripts of the same name under one parent, and a Folder beside a script of its name, instead of destroying the first; a normal connect shows its "Synced with Quack" notice again; a resumed connect no longer logs "Unknown message type: pushConfig"; a script tab Studio refused to close is not reported closed; clicking a part outside the view says so instead of "behind the camera".
- Quack Test: `SetAsync` and `IncrementAsync` take a `DataStoreSetOptions`/`DataStoreIncrementOptions` and keep its metadata; `GetRangeAsync` honours a bound's `sortKey`; a worktree that deletes a script keeps the modules still in its folder.
- `quack analyze` reads a backtick string with no `{}` as the string it is (no more false "waits forever"), and a name built in one (`` `Wave{n}` ``) matches only names that fit its text instead of silencing every remote with no listener.
- Open Cloud and CLI: a cloud Luau run (`luau_run`) waits out a rate limit or a dropped answer while its script runs, and any other failure names the task and says it may have run; its 40-line limit no longer counts the file's last line break, and counts old Mac line breaks (a lone `\r`), which passed it before; DataStore attributes with characters past ASCII are saved; `memory-store hash list` takes its documented `--limit` of 200 and `--numeric-sort-key` refuses a blank or hexadecimal value; `queue publish` runs a `.cmd` in a folder with a space together with quoted arguments; `wait_for` takes an expression with a `return` inside a callback or a string; installing the pre-commit hook keeps a copy of a project hook set aside earlier.
- A script whose own name holds two underscores (`Round__Manager.luau`) keeps its whole name in Studio instead of becoming `Round`; `quack build --rojo` no longer sends a second, empty Folder for a project node with children or a folder `$path`; `build`, `push` and `pack` exit 1 when they failed; starting Quack from inside the sync folder is noticed with the default `./sync` and with `--sync-dir`.
- A command or MCP tool run from a git worktree with no `place` now finds the place that the worktree's repository syncs, instead of answering "Which place?". In doubt it still asks: from inside another repository, with several places syncing the repository, or when git cannot answer, it never falls back to the only registered place.
- Quack Test: `CollectionService:AddTag(instance, tag)`, `RemoveTag`, `HasTag`, `GetTags` and `GetTagged` run as in Roblox instead of failing with "bad argument #2 to Instance.AddTag" (a game whose server tags instances, such as one built on Replica, now loads). Adding a tag twice keeps one copy, and `GetInstanceAddedSignal` / `GetInstanceRemovedSignal` fire when a listened tag changes, including when a tagged instance is destroyed.
- Sync on Windows: case-only renames in Studio or on disk no longer delete the script file, case-colliding sibling scripts get separate files instead of overwriting each other, orphan cleanup leaves differently-cased live scripts alone, and concurrent edits to a disambiguated script keep its file and merge cleanly.
- Rapid disk edits no longer get overwritten by Studio echoing an older version while a patch is still writing, and edits saved before Studio replies to a new script creation survive the reply.
- A wrong-place connection refusal closes the socket cleanly and keeps the refusal reason visible in the plugin instead of replacing it with "Disconnected from Quack", a plugin tracking error stops auto-connect instead of looping, and clicking Disconnect or Stop trying stops auto-connect instead of reconnecting right away.
- Upgrading the hub when two places pointed at the same folder no longer leaves an orphan daemon running, and moving a folder's place waits for any in-flight daemon replacement before restamping `sourcemap.json`.
- Desktop app: the move-folder dialog stacks above the pending-connection dialog and cancels when it closes; background settings saves no longer reset open dialogs or the tour; the tray Pause button recovers after a failed hub call; slow hub routes (`/api/cloud-policy`, `/api/ai`, `/api/registry`, production error checks) get longer timeouts; a failed hub restart keeps the running hub and approval token intact; taskbar approval flashing clears when the hub goes offline; settings writes serialize atomically.
- Studio queue: re-claiming Studio as the current holder clears any leftover waiter entry so the runner cannot deadlock behind a phantom exclusive waiter; 0-job refused batches no longer lift active caps; a second `fresh` job no longer reuses a held play; concurrent publish claims wait for git validation before returning `"yours"`.
- Automation: saving automation settings refuses to overwrite a corrupt `automation.json` instead of wiping linked games and per-place settings; offline `precommit` resolves git worktrees to their registered place; resident analysis picks up a borrowed `sourcemap.json` created after the first run.
- Quack Test: `Signal:Once` and `Signal:Wait` handle queued `RemoteEvent` fires without crashing or hanging; cached tree snapshots are touched on use and retry after transient read errors.
- Rojo, push/build and worktree play: nested `default.project.json` files no longer double-prefix paths or recurse infinitely on `"$path": "."`, support file `$path` targets and root properties/attributes, and escape control characters as valid Luau `\u{hex}` in JSON modules; `propertyLoader` resolves relative `filePaths` against the sourcemap folder; `quack push` and `quack build` close their IPC server on early error returns; `quack play` handles monorepo subfolders and avoids misattributing verification failures between prefix-sharing script names.
- Open Cloud and guard: localization writes (`loc.push`, `loc.delete`, `loc.translate`) send the exact file snapshot approved in the dialog instead of re-reading from disk; DataStore `set` no longer double-parses quoted JSON strings into numbers or booleans; `universeInfo` falls back to `develop.roblox.com` for private experiences; `luauRun` validates `version` before opening the approval dialog; Quack's guard also blocks PowerShell backslash wildcards under `~`, `$HOME`, and relative paths after `cd $env:APPDATA`.
- CLI, MCP and analyzer: `quack play` and `playtest start` abort their background `/api/test` request on timeout or error so the command does not hang; MicroProfiler warnings print in `capture_micro_profiler` instead of `preview_asset`; `test_profile` (`--name`), `generate_model` (image-only with `place`) and `memory_store_sorted_map` (`sortKey` string vs number) keep their argument types unambiguous; the Luau parser accepts string-singleton unions and optional keys in table indexers.
- `quack analyze` checks the members of a module that ends in `return table.freeze(M)` or returns a frozen table, so a member its callers still use after a rename is reported (before, such a module was skipped). A module whose table is also written under another name (a cast, an alias, `self` copied in a method) or kept as a key elsewhere (`Registry[M] = true`) is still left unchecked; a key only looked up or removed (`Registry[M] = nil`) no longer turns the check off.

## [1.0.68] - 2026-12-25

### Fixed

- A folder can change place. Registering a new place on a folder another place synced was accepted without a word, and then every connection was refused, because the folder's `sourcemap.json` still named the old place. Quack now asks first, in Settings and in Set up: moving the folder takes the old place out of Quack and lets the new one sync, and the question says which files the first sync replaces or deletes. In the terminal it is `quack register <placeId> [folder] --move`.
- Studio no longer connects and disconnects without end when the place open is not the one its folder syncs. The plugin says why once and stops until you click Connect. It takes effect with the new hub, no need to reopen the place.

## [1.0.67] - 2026-12-23

### Fixed

- Connect to AI no longer deletes text of yours from CLAUDE.md or AGENTS.md when one of the two marker lines around Quack's rule is missing. The second connect took everything between the leftover marker and the new rule.
- Connect to AI refuses an instructions file that is not UTF-8 and names it, instead of breaking its accents.
- Claude Code's guard and review hooks also run on a Windows without Git Bash, where Claude Code uses PowerShell. The old hooks did not run there: depending on Claude Code's version, every tool call was blocked or went through unguarded. After updating, click Connect to AI once in Settings to replace them: the app shows "needs an update" until you do. Until then the old hooks work as before, and the new ones work on older and newer versions of Claude Code alike.
- Connect to AI leaves one copy of Quack's rule in a file that held it more than once. Before, only the first copy was updated and the AI kept reading the old one too.
- Codex gets the rule in AGENTS.override.md when you have one with text in it: Codex skips AGENTS.md then, and the rule was shown as in place.
- The AI no longer asks for Connect to AI right after you connected. Claude Code hides the comment that carried the rule's version, so the version is now in the rule's text too. This rule is new: click Connect to AI once after updating to get it.
- Connect to AI finds Claude Code installed by its own installer when `~/.local/bin` is not on PATH, no longer takes Gemini CLI's folder for Antigravity, and reads JSON settings saved with a BOM. A settings file it cannot read is named in the error, and so is a missing Muse Code command.
- The app no longer says "Done" when an AI got Quack's tools but a later step, such as the rule, failed: it shows what went wrong.

## [1.0.66] - 2026-12-21

### Added

- Connect to AI sets up Muse Code: Quack's tools through its own `mcp add`, and Quack's guard as a plugin it installs and approves. The rule goes into Muse's own AGENTS.md when it has one. Otherwise Muse keeps reading Claude Code's CLAUDE.md or Codex's AGENTS.md (a new file of its own would turn that off), and the MCP server's instructions give it the rule's short form.

### Changed

- Cursor is now listed as Grok Build (formerly Cursor), its new name. It is the same setup in `~/.cursor`, and its id stays `cursor`.

## [1.0.65] - 2026-12-20

### Fixed

- Connect to AI in the app connects the Antigravity setups you tick. In 1.0.64 it stopped with "only takes connect-ai ids" as soon as one was ticked.

## [1.0.64] - 2026-12-19

### Added

- Connect to AI sets up Antigravity (`agy`, T3 Code's Gemini): Quack's MCP tools in its `mcp_config.json`, the rule as its own file in `rules/`, the guard that keeps the AI away from the Open Cloud key and the app's approvals, and the review after each Luau edit. It finds `~/.gemini/config` and every T3 Code Antigravity profile, each on its own line. `quack connect-ai antigravity` does the same from the terminal.

### Changed

- The ribbon dashboard opens with the active game, Studio status, merge counts and recent activity. Filter for pending conflicts or open the full log. Projects, Settings sections and the seven tool shortcuts now use the full width of the window.

### Fixed

- The arrow next to Active Project now lines up with the label and folder icon.

## [1.0.63] - 2026-12-19

### Added

- Roblox's new Open Cloud APIs of December 2026 (all marked Experimental by Roblox), every one read-only unless said:
  - `memory_store_hash_map` (MCP) and `quack memory-store hash` (CLI): a MemoryStore hash map's keys and values (list pages on past the empty pages Roblox sends and counts each key once), one item, or up to 200 in one read. Create, update and delete are writes that ask in the app like the sorted map's; an update carries the version of the value the popup showed, so a change made in between is refused instead of overwritten.
  - `get_place_info` adds two lines from Roblox: the place's moderation status (what is blocked, if anything) and who is in its Team Create session now. Neither one slows down or fails Studio's answer.
  - `production_crash_dumps` (MCP) and `quack crash-dumps` (CLI): the game servers' crash dumps (when, place, version, engine, uptime), and one dump whole. A dump has no player session, so it points at the crashed sessions of the same version in `production_sessions`. Not yet checked against Roblox itself: the Creator Hub does not offer its permission (`universe.crash-dump:read`) for API keys yet.
  - `analytics_live_events` (MCP) and `quack analytics live` (CLI): the newest events TelemetryService sent, seconds after they happen, instead of the 1 to 2 hours the hourly numbers wait.
  - `analytics_insights` (MCP) and `quack analytics insights|summary` (CLI): Roblox's insights on the experience, one in detail, its benchmark scorecard and the written summary of metric queries.
  - `production_alerts` (MCP) and `quack alerts` (CLI): the experience's analytics alert rules and the incidents of the last days; `production_errors` lists the alerts firing now first.
  - `localization info` shows the automatic translation quota left this month and in the bank, and a push shows it in its plan and popup before spending it.
  - `cloud_permissions` names the permission each of these needs.

### Changed

- The queue labels a completed job that ran no checks as `NO CHECKS` in the terminal, even if a conditional check appears in its source.
- Studio gives an idle lock back after one minute when someone is waiting. The queue allows up to five seconds to group jobs from multiple sessions, keeping the usual 2.5 seconds for a single session.
- Starting a play checks the specs reached by changed scripts and tests. A deletion or unavailable Git diff runs the full suite. Quack Test also keeps its ready process when a sourcemap rewrite leaves the instance tree unchanged.

- The Studio queue now waits 20 seconds for another job after a play goes idle, down from 60. A failed job still gets 60 seconds for a corrected submission. Custom timings are unchanged.

## [1.0.62] - 2026-12-19

### Changed

- Studio no longer slows to about 40 fps while Quack drives it from the background. When a play starts, and before `perf_sample`, `capture_screenshot`, `record`, `capture_devices`, the profilers and mouse clicks, Quack makes one read-only call to Roblox's official Studio MCP (its StudioMCP.exe, about 0.1 s), which keeps an unfocused Studio at full frame rate (Roblox says up to 30 minutes in a play and 30 seconds outside one; Quack calls again after 25 minutes and 20 seconds). Measured in a solo play with Studio unfocused: 46 fps before, 162 after. A minimized Studio still draws nothing, and `perf_sample` says when the call failed (no StudioMCP.exe, or the place not among its Studios).

- The app's accent is now amber: the main button of each screen (near-black text on amber), the open screen in the icon bar, the picked game, the Settings index and the Analysis tabs (a faint amber wash and a bar beside the item), and the focus ring. Hover and pressed states are lighter and deeper amber. The gold logo and wordmark stay as they were.
- Quack Dev uses the same amber as Quack instead of green, keeps the gold wordmark, and shows a "Dev" tag beside the name in the window and the tray panel, next to the green code badge on its logo.

## [1.0.61] - 2026-12-17

### Added

- `game_server` (MCP) and `quack game-server` (CLI) drive Roblox's Game Server API (beta): start a Team Test server of a place with no Studio open, run Luau scripts on it one after the other on the same state (each answer brings its return values, error and log lines), list its scripts and read one again, and stop it. A Team Test server starts and stops with no question; the place's Team Create session can be joined, run on and stopped too. A script's return values come back as values (Roblox sends each as JSON text). A script on a Team Create server follows the Team Create choice in Settings > Cloud writes, not the Luau one: a script there can save the place, and a save from there publishes it.
- Settings > Cloud writes: for each kind of Open Cloud write (run Luau, Team Create, DataStores, MemoryStore, messages, server restarts, configs, the experience's settings, bans, translations, badges/products/passes), choose Allow (no Accept), Ask (the popup) or Forbid (refused before anything reaches Roblox). Each kind has a default that every game follows, new games included (Ask, until you change it), and any game can have its own choice for the kinds you change there; the rest keeps following the default. Badges, products and passes can never be deleted, so they always ask at least. Writes run with no Accept are listed under the choices with their whole text. The choices are signed with your Open Cloud key, so a file changed outside the app (or a new key) puts everything back to Ask, and only the app can save them. Quack and Quack Dev keep their own choices.

## [1.0.60] - 2026-12-17

### Changed

- Analysis is now three tabs at the top (Findings, Production errors, Runs on its own) instead of one long page, and the tab row stays on screen while you scroll. The Findings tab shows its number of findings and Production errors its new errors summed over every followed game, the same number as the rail badge. "Also show errors from" moved to the top of the Production errors tab. The last tab you picked stays open across a language change and a game switch, and new errors never switch the tab for you.

## [1.0.59] - 2026-12-16

### Added

- Settings > Add a game takes a roblox.com game link as well as a place id, and shows a card of the game (icon, name, creator, place id and universe id) before Register, so you can confirm it is the right game. The card fills Name unless you typed one. A private or unpublished game shows its name and creator too, marked "Private game". An unknown id, a bad link or Roblox being unreachable each say so, and Register still works.
- Each registered game in Settings shows its icon and an Open in Roblox button.
- With no game registered, the main screen is a live checklist of the four steps to connect one: plugin installed, Studio open, place reopened with the installed plugin, game connected and synced. The reopen step turns amber while a Studio runs an older plugin, and the add button offers the place a refused Studio has open.
- A notice names the connected games whose Studio runs another plugin than the installed one and asks you to reopen the place. It goes away by itself once Studio reconnects with the installed plugin.
- Analysis > Production errors can follow other games too, such as the published game next to the test place you sync: add one by place id or link under "Also show errors from", and each game gets its own tab with its count of new errors. The new-error alert names the game it came from, and a linked game the Open Cloud key cannot read is reported once. Quack and Quack Dev each keep their own list.

### Changed

- The whole app is about 10% more compact: text, spacing and controls shrink together.
- The Studio plugin now tells the hub its version, so this update asks once to reopen your places.
- Right after Quack installs or updates the Studio plugin, the reopen step of the connect checklist turns amber, and with games registered a notice asks you to close and reopen any place already open in Studio. Both go away once a Studio connects with the installed plugin, also while the window is hidden in the tray.
- When the hub left running is older than the app, the game card in Settings and "Also show errors from" in Analysis ask you to use Restart hub instead of failing, and registering a game by its roblox.com link works against that hub too. While an app update waits, they point to Install and restart instead, which restarts the hub with the new version.

### Fixed

- When Open Cloud refuses the key (HTTP 401 or 403), the message no longer stops mid-sentence at "for the experience named": it names the permission the key needs for that experience and says to add it to the key in the Creator Hub.

## [1.0.58] - 2026-12-15

### Changed

- Quack now uses a gold Q in the window and tray. A green code badge marks Quack Dev, with connection status above it.

## [1.0.57] - 2026-12-14

### Changed
- Lighter and faster app, hub, CLI and hooks: the shipped bundles shrink by 46% (3,491 KB to 1,875 KB) through minification, lazy loading and deduplicating Roblox class metadata; CLI and AI hook cold starts drop by 35% to 41%.
- Lower idle CPU and memory in the desktop app and UI: the Rust hub monitor sleeps on Windows kernel handles instead of polling at 40 Hz, reuses a shared HTTP keep-alive pool, updates `PATH` via the Windows Registry directly instead of spawning PowerShell, caches editor discovery for 2 minutes, and emits hub state only to visible windows. The WebView2 UI drops idle tray timers, replaces the software `<feTurbulence>` grain filter with a static 64×64 PNG, batches log rendering with `DocumentFragment`, and caches Settings data briefly.
- Faster syncing, analysis, Quack Test and Open Cloud reads: the sync tree uses an O(1) path index and lazy cleanup without full-tree walks; `hubAuto` splits root and `sync/` watchers; the Luau lexer, parser, tree index and analyzer cache derived per-file metadata and skip redundant tree scans on warm runs; Quack Test refreshes skip walking `sync/`; the Rojo builder pre-indexes directories; and Open Cloud session comparisons parallelize per-round count and probe requests.
- Lighter Studio plugin with zero idle polling: `Vendor/rbx_dom_lua` is loaded lazily instead of at Studio startup, native `EncodingService:Base64Encode` replaces the pure-Luau encoder when available, Fusion springs sleep at 0 Hz once settled, the 60 Hz heartbeat and 4 Hz auto-connect polls are replaced by interval and event-driven waits, heavy walks (`setupListeners`, `applySnapshotInstances`, `boundsOf`, `microProfiler`, `findLive`) are time-sliced, and `plugin.Unloading` disconnects every listener, relay, thread and Fusion scheduler cleanly.

### Fixed
- A Studio plugin error in `readPushConfig` could destroy a live `ServerStorage.Quack.Config` instance instead of an unparented clone.
- Per-instance change listeners and script tracking entries in the Studio plugin leaked when instances were removed, excluded or migrated; they are now disconnected and cleaned up on removal.
- A script edit whose debounce fired during a brief outbound-suppression window (such as `playOverlay` or `createInstance`) could be dropped instead of rescheduled.
- The post-edit review hook could hang up to 12 seconds after `testsWait` finished because the companion HTTP request was not aborted; it now cancels immediately via `AbortController`.
- `TreeManager.updateInstance` cycle detection and mid-body network failures in Open Cloud HTTP reads now fail cleanly with structured errors.

## [1.0.56] - 2026-12-13

### Added
- A short tour on the first start: five steps (what Quack does, connecting a game, editing in your editor, what each screen shows, connecting your AI), in English or Portuguese, picked on its first page. It opens by itself only while no game is registered and it was never finished or skipped, so an install that already syncs a game does not see it after updating. Settings > General > Tour shows it again.

## [1.0.55] - 2026-12-12

### Fixed
- A daemon could hang for good, keeping its port but refusing every connection at 100% CPU and growing to 1 to 3 GB, after an imported model or a rig built from the catalog. The plugin named each instance by its Studio debug id without the id's scope, and instances that came from an asset or a file got numbers already used in the place (1,383 such pairs in one test place), so two instances shared one id and the daemon saw an instance put inside its own subtree. The plugin now keeps the scope in every id (it takes effect when Studio reopens the place), and the daemon refuses any move that would put an instance inside itself, keeps it where it was and asks Studio for its whole place.
- `quack status` and `quack wait --connected` showed a place as connected for as long as its daemon was stuck, because the hub kept the daemon's last answer. A daemon that has not answered for 15 seconds now shows as `daemon not answering`, and its Studio no longer counts as connected.
- `quack open` (and `open_place`) on a place already open and connected opened a second Studio, which closed the place in the first one ("joined a game from another device") with its unsaved work sent to an auto-recovery file. It now leaves the open Studio alone and says so; `--force` (`force`) opens a second one anyway.
- On Windows, a Studio opened by `quack open` closed by itself when the program that ran the command ended, such as an AI session finishing its task, because Studio stayed in that program's process group. Studio is now started through Windows itself, outside that group, with no `cmd` in between (a `%` in a path is no longer expanded, and a name outside the system's code page opens), and a place file that does not exist or has no app is reported as an error instead of a success.

## [1.0.54] - 2026-12-11

### Fixed
- Quack's review never ran in Codex on Windows: Codex runs each hook through `cmd.exe /C`, which dropped the first and last quote of the line Quack wrote (`hook: PostToolUse Failed`). The Codex hook line on Windows now leaves the executable unquoted when its path has no space or special sign, and otherwise wraps the whole line in one more pair of quotes. A new Connect to AI replaces the older line; Claude Code and Cursor keep theirs as before.

## [1.0.53] - 2026-12-09

### Fixed
- `play-sessions --compare` no longer shows a measured rate window for a version that has no session in the window yet, and its request count says how many requests went to finding where each version starts.
- A session log line stamped by a device whose clock is off prints its date, with a note of how far the device's clock is from the session's.
- The place's name instead of its bare id in the one-session `session-logs` header and the per-version rows of `play-sessions`, when Roblox sends no name and the hub registers that place.
- `play-sessions --compare` gave no crash rate (0 of 0, `no session of this version has ended yet`) for a version that had stopped getting new sessions, because its rate window was narrowed past its last session: the window now stays inside the span the version was played in.

## [1.0.52] - 2026-12-08

### Added
- The alert of a new production error shows the place version the error first appeared in, and for a client error one example session where it happened: device, version, how the session ended and its id, found by searching the error's text in the logs of that version's sessions (crashed ones first), tried again every hour until found or dismissed, for at most 24 tries. Roblox's session logs hold fewer errors than its error counts, so some errors never get an example, and the row says how many sessions were read.

### Changed
- `play-sessions --compare` (`production_sessions` compare) takes each version's fps, memory and duration medians from sessions spread over the span that version was really played in inside the window (6 equal slices, from its first finished session to the medians' end) instead of the 500 most recently started. Finding that span takes at most 12 counts, shared by both versions: a normal comparison makes 21 requests, and the most it can make is 49, under Roblox's 50 a minute. A version with no finished session in the window is said to be newer than the windows' end, and its medians are not asked for.
- `session-logs --search` with no session id (`production_session_logs` search) reads crashed sessions first, then ended ones, instead of the 20 most recently started: on a live game those had near-empty logs (0 hits in 59 logs against 9 in 20 crashed sessions, measured 08/12/26). A network failure, or a session whose log cannot be read, no longer loses what was already read: that log counts as not read, with its cause, a failed query for the ended sessions keeps the crashed ones, and the answer names only the groups it read.

### Fixed
- The Dev publish script refuses an argument it does not know instead of starting a publishing build.
- Singular wording with one session or one line in `play-sessions` and `session-logs`, and the place's name instead of its bare id in the headers of `play-sessions --version`, `--compare` and `session-logs --search` when Roblox sends no name and the hub registers that place.

## [1.0.51] - 2026-12-08

### Fixed
- The Studio queue no longer freezes when a client that hit the hold cap is first in line and another client waits for Studio behind it. The capped client could not take Studio until the next batch, the client behind was refused because someone was ahead of it, and the queue's runner kept Studio free for that client instead of running the batch that lifts the cap: `quack queue` showed "Studio handed to a client (exclusive)" with "Studio: free" until one of the waits ended (about 25 minutes on 08/12/26). A capped client no longer counts as ahead in line: the next client takes Studio, and the capped one keeps its place for after the batch.

## [1.0.50] - 2026-12-08

### Added
- `production_sessions` (MCP) and `quack play-sessions` read the live game's play sessions through Open Cloud's Observability API, read only. Filters: version, platform, crashed, minimum fps below, memory above, shorter than, an analytics event or funnel step, a support report, and a window of up to 31 days (`days`) or in hours (`hours`). The answer first names the universe it asked and where that came from (given, the experience of this folder's place, or, when that place is not registered with Quack, the place named in the folder's `sourcemap.json`), then Roblox's total count, a summary by place and version (sessions, share crashed, median minimum fps, median memory, median length) and the most relevant sessions one line each (crashed first, then the ones with a log, then the lowest fps), with memory as a percent of the device's RAM. `compare` puts two versions side by side (crash rate, fps, memory) from Roblox's exact counts. Each version gets its own rate window, and both windows end at the same point a few hours back; a version whose count reaches Roblox's cap of 10,000 narrows its own window (down to one hour) until it counts exactly. Each version's medians come from its most recently started finished sessions before that shared end, at most 500 (Roblox answers no more). The answer gives each window's start and length, says when the two differ, gives the span of start times each version's medians cover (and says when one span is over three times the other), and says how many requests it made (at most 25). A read Roblox answers with HTTP 502, 503 or 504 is tried once more by the hub, and the answer says how many requests passed only on that retry. The CLI is `play-sessions` because `quack sessions` already lists the daemons.
- `production_session_logs` (MCP) and `quack session-logs <id>` find a session by its id and pull its client log (errors and warnings by default, or the lines matching `search`), each error pointed at its file and line in the synced folder by the first stack frame that belongs to the game (a Roblox CorePackages frame above it is passed over), or a note saying why it could not be (for example, this folder syncs another universe). `server` adds the server log of the same game server within the session's time: it reads the newest 500 lines of that log and says so when they do not reach back to the session's start. `search` with a session filter reads up to 20 sessions, one request each, and says in how many the text appeared, with their device and version. A read Roblox answers with HTTP 502, 503 or 504 is tried once more; a session that still fails is counted as not read and the search goes on.
- The first live run against a real game, on 08/12/26, measured what the key and Roblox allow: the scope universe:read is enough, Roblox's headers allow 50 session reads and 100 log reads a minute, and about 5 of 45 client log reads answered HTTP 504 and passed on one retry. A second live run the same day mapped a logged game error to its file and line from a text stack trace; a structured stack trace of a game script has not been seen live yet, so that path is tested against recorded answers only. A third live run on 08/12/26 confirmed the per-version windows (22 requests in about 12 seconds on a game with about 7,000 finished sessions per 1.5 hours) and that Roblox filters both startTime and endTime on the session's start.

## [1.0.49] - 2026-12-05

### Changed
- The backstop file watcher is now Quack's own build of `@parcel/watcher` 2.6.0 with the fix proposed upstream for the crash below (its PR 277), kept in `vendor/parcel-watcher` with the patch, the build script and parcel's MIT license. The published package is no longer a dependency. Removing a watch during saves ended the published binary in 4 of 4 runs of a stress loop and in 4 of 80 real daemons; this build finished 4 of 4 and lost 0 of 80, and `npm test`, which died in `daemon.test.js` in about half its runs, ran clean 5 times in a row. On a tree the size of a 1720-script game the two binaries measured the same: 62 ms for a save through the backstop, 6 ms through the fast watch, 30 000 creates and 30 000 deletes reported whole. Parcel's own Windows tests gave the same result on both (61 pass and the same 10 fail on the machine that ran them, 9 of those for lack of the symlink permission), except the one that removes watches during saves, which only this build survives. With a Studio connected, on a place of 271 820 instances and 1459 scripts, both builds also matched: a single save took the daemon 7 ms, and 300 saves at once and 80 deletes at once all reached Studio with no rescan.

### Fixed
- A daemon no longer dies with an access violation (exit code 0xC0000005) when it is stopped while files are being saved into its folder, as a merge or a formatter does. Stopping removed the backstop file watch through `@parcel/watcher`, and its 2.6.0 can end the process at that moment (its issue 262): of 80 daemons stopped that way during saves, 7 died before "Daemon stopped". A daemon that is about to exit (stopped by its hub, handing its place to the next daemon, or ended by Ctrl+C) now leaves that watch for the exit to close: 0 of 80 in the same run.

## [1.0.48] - 2026-12-05

### Changed
- The app's window has a new layout and its own title bar. The Windows frame is gone: the top bar carries the logo, the path ("Quack / game / screen") and the minimise, maximise and close buttons, and it is the area the window is dragged by. Close still hides the window to the tray. The six screens of a game (Output, Playtest, Merges, Analysis, Queue, Folder) are icons in a bar on the left, with the count of conflicts and findings on the icon, and Settings is the gear at its foot; the games list is the panel beside them. Every screen, the dialogs and the tray panel draw as loose rounded cards, with the game's name as a big title and its numbers as big thin figures. Notices at the top take up to two lines, or one line with the whole text in the tooltip when the window is under 660 px high. The Snap Layouts menu Windows shows on its own maximise button is gone with the frame. The window buttons were tested in a real window; dragging, the double click that should maximise and resizing by the edges were not, since no test moves the real mouse.
- In the dialog that asks about a folder another connection uses, Take over is now on the left and Keep on the right. Keep still has the focus, so Enter keeps.
- A dialog's background is fully opaque. It was 94% opaque, and the page behind showed faintly through the dialog's boxes. The menu and the toast keep their glass.
- In the Folder screen, arming Remove scrolls its warning into view when the window is too short to show it. In the Queue, a row whose name is cut shows the whole name in a tooltip.

### Fixed
- Connect to AI with many AI folders no longer pushes the dialog's title off the window at the smallest size: the list scrolls inside the dialog.
- The Output log's "Live" pill no longer shows while the head says "No daemon running": it shows only while the game has a daemon.

## [1.0.47] - 2026-12-04

### Fixed
- The app no longer shows "Hub offline" while the hub is running. Before each play of a worktree, the test queue read and hashed every script of the folder in one go, and on a 1700-script game that held the hub for 0.3 s to 36 s, so the app's 5-second check gave up. The queue now reads those files without holding the hub (its worst pause on the same folder: 15 ms), and the app waits up to 90 s on a hub that still accepts connections before calling it offline. A hub that stops still shows offline at once and is restarted as before.

## [1.0.46] - 2026-11-29

### Changed
- `import_rbxm` (`quack import`) leaves a model file's scripts out unless `scripts` is set. A model's scripts used to land with it, sync to disk and run in the next play: a map saved from elsewhere brought four of them into Anime Astral on 28/11/26. Studio now removes every script of the file, at any depth, before anything is parented, and the answer says how many were left out and where each was (whatever sat under a script goes with it). `scripts: true` (`--scripts`) brings them as before; a place file's scripts are still refused until then. A Studio whose plugin is older refuses the import instead of letting the scripts in: reopen the place.

### Fixed
- Quack's guard no longer refuses a script that automates another program's window. Any command holding the word "Quack" and a word like `PostMessage` or `SendMessage` was refused as driving Quack's app, so a browser's own window test was blocked for naming "Quack Share" in a path, and so was a search for those words run inside a folder named Quack. A command that names its window (`PostMessage`, `SendMessage`, `AppActivate`, UI Automation) is now refused only when the target is Quack's app: its window title ("Quack", "Quack Dev", or a wildcard on it), its process (`quack-app`) or its identifier. Keys and clicks sent to the focused window (`SendKeys`, `SendInput`) are still refused next to any mention of Quack's app, but a folder path, another product's name and a `quack` command that only reads (`quack status`, `quack wait`) no longer count as one; next to a `quack` or `quackdev` command that writes they are refused. Of 16 such refusals found in past sessions, 14 no longer happen.

## [1.0.45] - 2026-11-28

### Added
- A game's name can be changed after it is registered. The Folder tab has a Name row with Rename (Enter saves, Esc cancels), and the terminal has `quack rename <place> <name>`. Setup takes the name Studio sends, often the place's default ("Place1"), and until now only removing the game and adding it again changed it. Renaming leaves the folder and the running sync as they are.

### Fixed
- `test_profile restore` works with a large profile. The whole saved profile went into one eval, and Roblox refuses a script over 200 000 characters, so a profile of about 2 MB (Anime Astral's) could be saved but never put back. A profile that does not fit is now sent in pieces under that limit and joined in the play before the game's `__quackRestoreProfile` runs.

## [1.0.44] - 2026-11-26

### Fixed
- Quack's guard no longer blocks AI sessions that never touch Quack. A grep pattern with an escaped `\|` or `\(` read as the drive's root, a search on another drive (`E:/`, `D:/worktrees`), and a code comment's `//` in a heredoc counted as a search over Quack's data folders: of 1073 blocks found in the past two weeks of sessions, 1006 no longer happen. A recursive search of the home folder, AppData or Quack's own folders is still refused, and so is `/` read by PowerShell or cmd.

## [1.0.43] - 2026-11-24

### Added
- Quack Test: `quack test` runs Luau specs outside Studio, in Lune, against the place's tree from the sourcemap (a worktree borrows its checkout's; with none, the sync folder). Specs live in `tests/` next to `sync/` and never reach the game: a module named `*Spec.luau` returns its tests, written with `local T = require("@quack/test")` and `T.expect(x).toBe(y)` (with `.never`), and `tests/setup.luau` runs first to make what only a play has. The output lists only what failed or did not run, each with its `file:line` and the reason, then one summary line; `--verbose` lists every test and what it printed, `--json` gives it all for a script. A test that needs a piece of Roblox Lune lacks (physics, a web call, a child made during the play) is reported as "did not run outside Studio" with the missing piece named, and counts as a failure. The play's pieces it imitates: `DateTime`, `TweenInfo`, `RaycastParams`, `Random`, change signals (`Changed`, `AttributeChanged`, `ChildAdded`...), `WaitForChild`, one player with a client and a server joined by remotes, and DataStores and MemoryStores in memory, empty at the start of each test.
- The MCP tool `test` runs Quack Test as `quack test` does. The hub keeps one Lune process per project with the place's tree already loaded, so a run of the Anime Astral copy's 29 specs takes about a second; with no hub, `quack test` starts Lune for the run.
- Quack Test runs on its own, each on or off for every game or per game in the app's Analysis settings: after each AI edit, the specs the edited file reaches run and what failed goes back to the AI with the review ("Quack Test after each AI edit"); when a play starts (`quack play`, `solo_playtest`), every spec runs and what failed comes as a warning after the play's answer, never stopping the play ("Quack Test before each play").

## [1.0.42] - 2026-11-19

### Changed
- The app has a new look, the one Quackify uses: dark glass panels with thin lines and soft corners replace the thick black outlines, hard shadows and dotted background. The brand colour (yellow, green in Quack Dev) is kept for the logo and the main action of each screen; toggles, tabs and pills are neutral. Every screen was redone (Output, Playtest, Merges, the conflict view, Analysis, Queue, Folder, Settings, the dialogs, the menu, the toasts and the tray panel), and no command or option was removed.
- The window's contents grow with the window, so text stays readable on a large screen.
- Settings is one page with an index of its sections on the left and a search box on top. Each option has a one-line description, with the longer text behind an "i" button, and the daemon's read-only settings show as words.
- Queue lists the running test first, and Merges shows each merge as one line with the time, the file, how it merged and the result. In a conflict, each side has its own button under its code.
- "Free the lock", "Unstick" and "Remove" take two clicks: the first turns the button red, the second runs it.
- Toasts show their kind (done, info or error), and a dialog no longer fades in while the window is not focused.

### Fixed
- An approval request that arrived while the window was not focused could stay invisible: its fade-in never ran.
- A conflict older than the merge history showed "Invalid Date", and a production error without a count showed "(undefined×)".

## [1.0.41] - 2026-11-18

### Fixed
- Quit in the tray panel no longer leaves a hub running. It stopped the hub the app had started, and the app then started a new one before it closed. A hub that was already running before the app opened still keeps running, as before.

## [1.0.40] - 2026-11-18

### Fixed
- A Studio queue verdict's fingerprint now names the code the test ran: it is taken when the job starts running. In 1.0.39 it was taken when the verdict came out, so a file saved while the test ran gave the fingerprint of the edit instead.

## [1.0.39] - 2026-11-18

### Added
- A Studio queue verdict now records the files the job named and a fingerprint of what it tested: the job's own text and the text of each of those files when it ran. Two verdicts of the same test with the same fingerprint ran the same code, so a fail followed by a pass under one fingerprint marks a flaky test, and under two fingerprints a fix.

## [1.0.38] - 2026-11-15

### Changed
- Sessions waiting for Studio at the same priority level now get it in the order they arrived. The hold each one asks for is still shown and recorded, but no longer puts a shorter ask first: in a week of real use, holds ran about a third of what was asked, and a shorter ask did not mean Studio came back sooner, while the session that asked for more kept being passed.

## [1.0.37] - 2026-11-14

### Added
- Settings > AI merge picks the model that merges: click the model pill for Sonnet, Opus or Haiku with Claude Code, or for Codex its default or any model Codex lists. It is one setting for every game, in Quack and Quack Dev; `POST /api/ai` takes `model` / `codexModel`, and `quack ai model [<name>|default]` lists or picks from the terminal.

### Fixed
- While a play Quack did not start keeps the Studio queue waiting (a Local Server test started from Studio), the queue now checks whether it is still up without taking the Studio lock, so a 10-minute test no longer writes a lock hold to the queue's history every few seconds (about 130 on 14/11/26), and a session asking for Studio meanwhile gets it at once. A test answered as infra after Studio refused plays now says how many refusals it waited through itself, not the whole streak's count.

## [1.0.36] - 2026-11-14

### Fixed
- A multiplayer test (`solo_playtest` with `players`, Studio's Local Server) now counts as a play. Studio runs it in other windows and keeps the place in edit mode, so `solo_playtest status` said no play was running while Studio refused every other play with "a previous one is still in progress" (46 plays over 6 minutes on 14/11/26, until the test was stopped). Status now says `playing` and `multiplayer`, a new start or `quack play` is refused before anything is swapped, and the Studio queue stops such a test once the session that started it no longer holds Studio.
- The app's Queue tab no longer shows a test that never ran as if it had been tested. When Studio refuses to start a play ("a previous one is still in progress"), the Studio card says so and for how long, with an Unstick button that stops the play left up. The same card and button show while a play Quack did not start keeps the queue waiting (a Local Server test started from Studio); the waiting tests say they wait on Studio; a new Recent list shows the day's answers with the ones that did not run in red; and Today counts them apart ("did not run") instead of among the tests and failures. Settings > Queue gets the two timings of that wait.
- Test jobs now wait while Studio refuses to start a play ("a previous one is still in progress") instead of failing as infra within a minute without running. The queue tries one play every 30 s for all of them and answers a job as infra only after it has itself waited 10 min of refusals in a row (both in Settings); a play seen up, an empty queue, or a pause of more than two tries' time (a session holding Studio, the hub restarting) starts that count over; `POST /api/queue/unstick` and `quack queue unstick` end the test Studio thinks is running. Jobs answered as infra no longer count as tests or failures in today's numbers: they are counted as not run, and the status lists the day's last 15 results.

## [1.0.35] - 2026-11-14

### Fixed
- The Studio queue no longer stays stuck behind a play nobody uses. A session that started a play with Quack's tools and lost Studio without stopping it (its turn ended, it sat idle while others waited, it closed, or the app's "free the lock" button) left that play up, and the queue waited for it for good; only stopping it by hand in Studio let the test jobs run. The queue now stops a play Quack's tools started once nobody holds Studio. A play started with Studio's own Play button is still never touched.
- A test job whose step ran out of time no longer leaves the next job in the same play, where that step may still be running: the next job gets a play of its own.
- The queue's hold of Studio no longer ends in the middle of a long job when the idle limit in Settings is shorter than one of its steps, which let another session take Studio and stop the play under the job.
- `release-all` takes `keepPlaceInLine`: a client whose turn ended gives Studio back but keeps its place in line while its wait still runs.

## [1.0.34] - 2026-11-12

### Changed
- The app uses less memory while it sits in the tray: hiding its window or panel now also tells the page it is off screen, so the page stops keeping its drawing ready. With everything hidden the app went from about 280 MB to 230 MB of memory, and the window's page from 0.01 of a CPU core to almost nothing (measured 12/11/26).
- The app's window and tray panel draw without the graphics card. They look the same and open as fast, and the app uses about 60 MB less memory, hidden or open (measured 12/11/26). Scrolling a long log without stopping costs more CPU while it lasts.

## [1.0.33] - 2026-11-12

### Fixed
- The app no longer uses CPU while it sits in the tray. Its window, hidden or without focus, kept using about 0.7 of a CPU core (measured 12/11/26): the green dot pulsed with an animation that redrew the page every frame, and the log, merges, analysis and queue views kept asking the hub every one or two seconds. The dot's pulse is now cheap to draw and stops while the window has no focus, and those views stop asking while the window is hidden or minimized, then refresh once when it shows again.

## [1.0.32] - 2026-11-12

### Fixed
- The pre-commit check reads the game as the commit holds it: a script edited again after `git add`, staged in part (`git add -p`) or deleted after it is checked as staged, the scripts it depends on are read the same way, and untracked scripts are left out. Before, the check read the disk, so a staged error fixed only on disk went through, and an error only on disk (or a module renamed on disk only) stopped a clean commit.

## [1.0.31] - 2026-11-12

### Added
- Quack's analysis runs on its own, in four ways, each turned on or off in Settings > Runs on its own for every game, and in a game's new Analysis tab for that game alone. The settings live in `automation.json` (Dev: `automation-dev.json`) next to the hub's registry, apart from the `config.json` both hubs share.
  - Review after each AI edit (on by default). Connect to AI adds a hook to Claude Code, Codex and Cursor. After the AI edits a Luau file inside a synced folder, a worktree of one, or a Rojo project, the hook hands it at once the findings in that file, plus the ones the edit added in other files (a caller of a function it renamed). The hook never blocks the edit and says nothing when it finds nothing, the hub is down, or the review is off. Codex asks once, in its `/hooks`, to trust it.
  - Findings panel (on by default). Each game's Analysis tab lists the findings of the whole game with file, line, rule and message. The list is analyzed again after each change of a script or of the place's tree, from Studio or from the disk. A finding opens its file in the editor. The tab's badge counts the findings.
  - New production error alert (on by default, read-only). Once an hour, for each game whose experience the saved Open Cloud key can read, Quack checks the live game's errors and sends a notification when one shows up that the game never had, with its message, its side, and the file and line it points at. The first check only learns the errors already there, and an update of Quack does not repeat an alert. A key without `universe.analytics:read` for that experience is reported once.
  - Pre-commit check (off by default). Turned on, Quack puts a git hook in the game's repository that stops a commit whose Luau files have findings. `git commit --no-verify` skips it once, `-- quack: allow(rule)` silences a finding on purpose, and the project's own pre-commit keeps running first. The hook lets a commit through whenever Quack cannot answer, and it is not installed where the project keeps its own hooks folder (`core.hooksPath`). `quack precommit` runs the same check.
- The hub keeps the analysis loaded between runs, in its own thread, so it never holds up a Studio's sync. A run after an edit reads only the files that changed: about 1 s for a game of 1,459 scripts, against 2.5 to 3 s for `quack analyze` from a terminal. The thread stops after 10 minutes with no run.

## [1.0.30] - 2026-11-12

### Added
- `quack sourcemap [folder] [--out <file>]` writes a Rojo project's `sourcemap.json` from its project file with Quack's own reader, no rojo binary needed. Each script carries its file, and a node whose children the disk does not say all (a `$path` that is not there, such as `Packages` before `wally install`; a binary model; a node Rojo lets keep unknown instances) is marked `_quack.open`.
- `quack analyze` works in a Rojo project (a project file, no sync folder): it reads the place's tree from the project file, so a `:WaitForChild("Typo")` under a folder of the project is reported and a lookup under a node the disk does not fully say is not.

### Fixed
- `quack build` and `quack push` in Rojo mode read a package's own project file whose root is a `$path` (every Wally package has one): the package's folder now holds its source, with its `init` script as the package itself, instead of an empty folder.

## [1.0.29] - 2026-11-11

### Changed
- `quack analyze` follows remotes and channels through more of the shapes games use: a central list of names a module walks once to make every channel (no longer read as a use of each name), a name built at run time (`prefix .. "Action"` may only be a name ending in "Action"), a name kept in a config field (`config.Bridges.Request` is one of the strings the game writes as `Bridges.Request`) or walked from such a table, a name in a local constant, a channel kept in a field (`State.Event = get("X")`, then `State.Event:Fire()`), and any `Fire...` or `Invoke...` method as a send (`FireAll`, `FireExcept`).

## [1.0.28] - 2026-11-11

### Added
- `quack analyze [files]` (the MCP's `analyze`) checks a synced project's Luau with what Quack knows of the place, from the disk alone (no Studio, a few seconds for a whole game). It reports a module member a caller uses that the module no longer has (`Config:GetBoosts()` after the config renamed it), a `:WaitForChild("Name")` or `.Name` of a child the place's tree lacks, and what Quack's own Luau parser and linter find in any project: a syntax error (naming the line a missing `end` opened at), an undefined variable (a local function called above its definition), more arguments than a function takes, a duplicate table key, and the other mistakes selene calls errors, with no selene installed. `-- quack: allow(rule)` silences a finding, and selene's own allow comments keep working. It stays quiet where the text cannot tell: a module filled at run time or by another module, a child made by code. It reads each file's syntax tree with its scopes, so a parameter or an inner local named like a module is not taken for it, a module assigned again is left alone, `Config["Key"]` and a `local X` required later count, and a member the code tests earlier in the same function (`if not Config.k then return end`) is not reported. When a play is already running in the place's Studio, it reads there the keys of the modules whose text does not say them (wrapped, with a metatable, extended by another module), only for modules whose require changes nothing in the game: ones whose top level only builds and reads tables (a config, an Extend that fills the table it is given), or ones the text shows the server already started, so nothing new runs; without a play it uses the text alone and says so. It never starts a play. It knows each instance's class from the place's tree and Roblox's API: `:FireServer()` on a RemoteFunction, `frame.Image` on a Frame, or a property set that the class does not have (`part.Anchord = true`) is reported; a Script or LocalScript kept where it does not run (a template some code clones) is not followed up through its `.Parent`. A loader method the game calls with module names (`Loader.get("Name")`) is reported when the name matches no module in its folder, with the near name when there is one. Remotes and channels are matched across the whole game: a RemoteEvent, RemoteFunction or bindable of the place's tree fired with no code listening (an `InvokeServer` with no `OnServerInvoke` waits forever), listened to with nothing firing it, or fired with more values than its handler takes; and a channel a function makes from a literal name (`GetRemote("Hit", folder)`, a networking library's `ReferenceBridge("Hit")`, a game's own `Net.get("Hit")`, recognized by the game firing and connecting what it returns) sent under a name nothing connects to, or the reverse, with the near name when there is one. A remote handed to other code, cloned, or listed through its folder, and a name written as a string elsewhere or one a call builds at run time, keep these quiet. Player data saved with ProfileService or ProfileStore is checked against the template given to `GetProfileStore`/`ProfileStore.New`: a key the template lacks, read as `profile.Data.Key` or through the game's own accessor (`Data:Get(player, "Key")`, recognized because nearly every name passed to it is a template key), is reported with the near key. The linter also reports `table.remove(t, i)` while a forward loop walks `t` (or removing, one by one, indexes gathered in ascending order: each removal shifts the rest, and every second element stays), an event handler that connects on every run to something that outlives it and drops the connection (the inner handler runs once more each time), and the one record of a list with a field a letter away from the field every other record has. The linter reads Luau's explicit type arguments (`f<<T>>()`) and `const function`, takes TestEZ's globals in a `.spec` file, the deprecated `ypcall` and a global the code tests before using (`if setclipboard then`) as defined, and reports nothing in what Wally installs (`_Index`). `--json` gives each finding's file, line, column and rule. Exit 1 when it finds something. In a git worktree of the game, which has no sourcemap, it reads the place's tree from the synced checkout of the same repository. `quack probe <place>` (the MCP's `probe`) is a robot for a play already running in a test place: it requires every module on the server and the client, presses every button a player could press (and the ones the windows it opens bring, until none is new), and lists each new error with its file and line and what it was doing (the module required, the button pressed). Errors already repeating before it started, and a module's errors on the side it was not written for (a client controller required on the server), are left out. It changes the play as a player would and never starts one. `quack errors [place]` (the MCP's `production_errors`) lists the live game's most frequent errors of the last days from Roblox's Error Reporting, read-only: each one's count, client or server, its message, and the script file and line it points at in the place's synced folder. The Open Cloud key needs `universe.analytics:read`. `node scripts/analyze-battery.mjs <project>` measures the analyzer against a repository's own history: for each fix commit (or every commit, `--all`), the scripts it changed are analyzed before and after it, and a finding in the lines it changed that is gone after it counts as a bug the analyzer would have caught. The Quack rule names the new tools, so its version changes and a connected AI is told once to update it.

## [1.0.27] - 2026-11-10

### Changed
- Connect to AI asks first: a window lists every Claude Code, Codex and Cursor setup found, each account folder on its own line (a T3 Code provider, a `~/.claude-*` folder), and only the ones ticked get Quack's tools, the rule and the guard. The first time, only each AI's default folder comes ticked; after that, the window remembers the choice. The "AI rule" notice opens the same window. `quack connect-ai --exact <id>...` sets up exactly the folders named.

## [1.0.26] - 2026-11-10

### Fixed
- A `quack play` could leave the branch's text in the place: in a big Team Create place, Studio sometimes held a swapped script's branch text again a few seconds after the swap was undone, and the sync wrote it to the place's folder as an edit from Studio, where a commit could pick it up. The plugin now puts the place's text back and sends nothing. For 20 seconds after a play, the daemon refuses that exact text from Studio and sends the place's text back, also when another play started in between. The daemon log also lists the tabs the play closed before the swap.

## [1.0.25] - 2026-11-10

### Added
- Publishing goes through the Studio queue: `quack queue publish [place] [--commit <sha>] -- <command>` waits for Studio like any client, stops the queue's play first (Studio publishes nothing during a play), then runs the command that publishes. Studio publishes everything it holds, so one publish answers every client waiting to publish that it covers: a `--commit` already in the synced checkout it shipped, or a client that asked before it took Studio. Those exit 0 with that publish's version and run nothing. A failed publish covers nobody, and the next client in line publishes. A commit that is not in the synced checkout yet is refused, and one an earlier publish already shipped is answered at once.
- `quack queue` and the app's Queue tab show who is publishing, how many ride on that publish, and the last publish.

## [1.0.24] - 2026-11-10

### Added
- `quack changes --balance` (the MCP's `studio_changes` with `balance`) lists the balance: files only Studio changed since the last commit, and only in numbers, a designer tuning values. `--commit-balance` (`commitBalance`) commits exactly those in their own "Balance: values tuned in Studio" commit, then pushes. Every other change, and whatever is staged, stays as it was. A file Studio writes again while the commit runs is named, and the push is skipped.

## [1.0.23] - 2026-11-10

### Added
- Settings shows the version of the Studio plugin ("Studio plugin"), next to the app's. Not every app update changes the plugin, so the two can differ.

### Changed
- The plugin's header shows its own version, the app version that last changed the plugin, instead of a fixed 1.0.0. An app update that leaves the plugin alone no longer rewrites it in Studio's Plugins folder. The plugin's new number shows after the place reopens.

## [1.0.22] - 2026-11-10

### Added
- `quack place versions` (and the MCP's `list_place_versions`) marks each version players got as `published`; the others were only saved. It tells a fix shipped to players from one only saved in Studio.

### Fixed
- The help of `quack asset upload` and the MCP's `upload_asset` still said the key came from an environment variable or a plain-text file. They now say Quack's hub uploads with the key it keeps encrypted, and the creator is the one in the app's Settings.

## [1.0.21] - 2026-11-10

### Changed
- Each GitHub release carries its version's section of this changelog as its notes, instead of only "Quack 1.0.N". This file now covers 1.0.7 to 1.0.20, which went out without it.

## [1.0.20] - 2026-11-10

### Fixed
- The value glued to an option was also read as if it were a command or a folder change, which could make the guard misjudge the words after it. A glued value is now checked as a path only, never as a command or a `cd`.
- `cd -Path` and `cd -LiteralPath` (and `Set-Location` with them), glued or not, now move the folder where the following words are judged, as a plain `cd` already did.

## [1.0.19] - 2026-11-10

### Fixed
- The guard did not read the value glued to an option (`-Path:$env:APPDATA/qua?k`, `--dir=...`) as a word, so a path to Quack's files written that way passed. It is now resolved and checked like any other path in the command.

## [1.0.18] - 2026-11-10

### Fixed
- A recursive `**` in a pattern had to match at least one folder, so `quack/**/open-clou?.key` passed although it names `quack/open-cloud.key`. `**` now matches zero folders too, and the command is refused.
- A wildcard that names a folder holding Quack's files (`qua?k`, `Roaming/*`, `quack*`) passed as the source of a recursive copy or an archive. It is now refused for `cp -r`, `Copy-Item -Recurse`, `tar`, `zip`, `robocopy` and the other archive and mirror commands, which now count as recursive.
- A command with 20,000 unclosed `[` brackets made the guard slow. It now answers in linear time.

## [1.0.17] - 2026-11-10

### Fixed
- The guard refused ordinary commands in a real session: a `grep` pattern with an escaped star, and a commit message that held a slash and a star, were each read as the root folder with a wildcard. A wildcard now counts only when it can match one of Quack's own files (the key vault, its old plain-text file and the two approval tokens), for this user or the user the path names. A backslash before a wildcard escapes it outside a Windows path.
- Code comments, search patterns, the top folder of a home and other files in AppData now pass. `quack*/*`, `App*/Roaming/quack/open*` and `Users/*/.../dev.enderex.quack*/*` are still refused.

## [1.0.16] - 2026-11-10

### Added
- The live game's Open Cloud, used by name through the hub: `datastore` (stores, keys, values by dot path, versions, set, increment, delete), `config` for experience configs (get, draft, set, publish), `universe`, `servers restart`, `message publish`, `memory-store`, `leaderboard` and `ban`. MCP tools: `datastore`, `experience_config`, `get_universe`, `update_universe`, `restart_servers`, `publish_message`, `memory_store_sorted_map`, `memory_store_queue`, `flush_memory_store`, `ordered_data_store` and `user_restriction`. Reads run at once. Ban lengths read as days, hours and minutes, not seconds.
- Badges, developer products, game passes, the localization table and the Analytics Query API as hub operations (`badge`, `product`, `gamepass`, `loc`, `analytics`; MCP `badges`, `developer_products`, `game_passes`, `localization`, `analytics_query`). A badge is refused when the free quota is 0 unless you pass `--spend`, and 100 Robux or more needs it too.
- `luau` / `luau_run` runs a script on a Roblox server through Open Cloud's Luau Execution API, on the latest saved version of a place or a version you name, and returns its output and return values.
- `cloud check` / `cloud_permissions` asks Roblox what the key may do and lists which Quack tools each missing scope leaves out.
- `changes [place] [--numbers-only]` / `studio_changes` lists the uncommitted files in a synced folder and marks each one `studio` (on disk as Studio wrote it), `mixed` or `other`. `--numbers-only` marks the Studio files that differ from the last commit only in numbers. The daemon records what it writes in `.quack/studio-writes.json`, up to 1000 texts per run of Studio writes, and the record survives a daemon or hub restart.
- `move_player` / `move` moves the character in a play by teleport, walk or path, until it arrives, gets stuck or times out (15 s by default). `find_instances` with a peer searches the running play by name, class, attribute and tag, 50 results by default.
- `import_rbxm` takes a whole place file: `list` reads it without Studio, `paths` brings back only the items you pick into their own parents, and a place with no paths lands under ServerStorage. Scripts in a place file land only with `scripts: true`. An XML model (`.rbxmx`) imports again like an `.rbxm`. An XML place (`.rbxlx`) is still refused, because it would skip the script check.
- More Studio and Open Cloud tools in the CLI and the MCP: `capture_micro_profiler`, `get_request_status`, `get_place_info`, `selection`, `generate_model`, `list_place_versions`, `download_place` and `open_place`. A call that timed out keeps its answer for 15 minutes, so `get_request_status` can read it instead of sending the call again.
- Connect to AI now sets up everything in one click: the MCP server, the rule written into Claude Code's `CLAUDE.md` and Codex's `AGENTS.md` (an older copy is replaced where you keep it, and the rest of the file is left alone), and the guard. Cursor gets the MCP server's instructions, since it keeps its rules in its own settings. Dev and Official keep separate rule blocks side by side. `ai-clients` reports the rule as current, outdated or missing, and the app shows "needs an update" for a client missing any part.
- Quack's guard: a hook that Connect to AI adds to each Claude Code folder's `settings.json`, one entry per flavor, with your other hooks kept and a broken `settings.json` never written over. It blocks an AI's shell commands and file tools that would read the key vault, the approval token or the old plain-text key file, decrypt with DPAPI, run the vault's code or automate Quack's app. A file tool is judged by where it points, not by the text it writes. Searches from Quack's folders or above them (AppData, Roaming, a home folder, a drive), wildcards, paths with `.`, `..`, `~` and `$env:APPDATA`, and PowerShell's encoded command (up to three levels deep) are checked. A folder connected before this shows "connected, no guard".

### Changed
- The Open Cloud key is kept encrypted with the Windows user's DPAPI and only the hub decrypts it. The CLI and the app can set it but never read it back. A plain key line in the old settings file moves into the encrypted store on first use. Upload, place versions and download now go through the hub, and the CLI says the key lives there when the hub is off.
- Every Open Cloud write waits for a yes in Quack's own app, one at a time. A chime plays, the window comes to the front minimized with a flashing taskbar icon, and a toast opens a window that shows the whole change, with Refuse as the default and Accept. No answer in 5 minutes counts as No. If the app is not running, the hub starts it and answers "Quack is opening: ask again". A change that does not fit in the window (2000 fields or 400,000 characters) is refused, not cut. Only the app can answer: the approval token never leaves the app and the hub.
- Before each write, the window shows every field that changes (before and after), names the experience, and says what the write costs players: a restart disconnects them, a private server removes everyone, a new private server price cancels every subscription, a ban also reaches alt accounts. Control, direction and zero-width characters show as `\u{XXXX}`, and a cloud Luau script that holds one is refused. A cloud script too long to show whole (over 40 lines or 4000 characters) is refused.
- A datastore save carries the version you saw, so a game save in between makes Roblox refuse it instead of being overwritten. A config publish carries the draft it showed and names the published keys the draft lacks. A delete reads the version again right before it.
- A write that got a 5xx answer, no answer or an answer that is not JSON now says it may have happened, instead of reporting a failure or an empty success.
- Quack needs Node 22.15 or newer: its zlib reads zstd, which newer `.rbxl` files use. `doctor` and the README say so.
- The rule and the MCP instructions name the new tools and say that Quack's app asks you before a write, not a window. A refusal is never retried.

### Fixed
- `micro` frame-time percentiles (p50, p90, p99) all read the slowest frame. They now read the right frame.
- `micro` could read frames from a capture made minutes earlier (a 500 ms capture read 255 frames, one of them far older, and a scope across the gap read as 166 s). It now reads only the frames of its own capture and says when an earlier one was left out.
- `micro` counted idle threads (Sleep on every worker, 53 ms a frame in an edit-mode place) in the scopes, groups and busy time. Idle scopes are left out unless you pass `--include-idle`, and a game's own scope named like Sleep is no longer dropped.
- `generate_model` rested the model on the wrong height when its primary part was tilted, and anchored nothing, so the parts fell apart. It rests on the world box, anchors the parts and keeps the pivot's rotation. The answer says its mesh has no asset id.
- `wait_for` reported its own limit (5000 ms) when a try was cut short by the deadline, even if the try had 400 ms. It now reports the time it had.
- A long wait made 120 entries in `get_request_status` and pushed a real call out of the 50 kept. `wait_for` tries no longer take an id.
- `move_player` could not find a target streamed out of the client. The server now finds the goal first.
- `download_place` promised an export from the file's Studio, which Quack's tools cannot reach. It now says to save what is missing and use `import_rbxm`.
- A `changes` commit in CRLF against Studio's LF made a long string look changed, and a number written like `1e1_0` read as two. Both read right now.
- A short saved Open Cloud key could show its last 4 characters as "undefined" (the CLI and Settings). A short key shows no end. An unreadable settings file is never replaced.

## [1.0.15] - 2026-11-09

### Added
- "Quack log in Output": a switch in the plugin (off by default, saved for every place) that also prints the daemon's log in Studio's Output. Warnings and errors print as warnings, and the rest follows the "Silent" setting. The daemon sends one message every 50 ms with at most 200 lines, and counts the rest (a first sync writes a line per script). An older daemon or plugin simply does not offer or ask for it.
- The "Open in editor" button opens the editor you work in: each VS Code fork (VS Code, Cursor, Windsurf, Antigravity and others), Zed and Sublime Text found on the machine. The one used last goes first, and an arrow beside the button lists the others. A pick is kept, and Settings > Code editor goes back to the one used last.
- `quack cloud` shows, sets and clears the Open Cloud key and the owner of uploads, keeping the settings file's other lines. The key comes on stdin (`--key-stdin`), never on the command line, and is never shown back, only its last 4 characters. Settings > Open Cloud does the same.
- A notice in the window asks you to give your AI the rule when it changed: a first install asks to teach the AI, and an update that changed the rule asks to pass on the new one. "I gave it to my AI" clears it.

### Changed
- An upload's error for a missing key or owner now points at the Open Cloud setting.
- The window redraws when the order of editors changes, not on every return from the editor.

## [1.0.14] - 2026-11-09

### Added
- `inspect_instance` / `inspect` shows the properties of an instance that differ from a new one of its class, plus attributes, tags, children, pivot and bounding box, in edit mode or in the play's server or client. `set_properties` / `set` changes properties and attributes together: everything is parsed first and put back if one fails, and it is one undo step in edit mode.
- `simulate_conditions` / `simulate` sets Studio's network simulation (delay, jitter, loss, with presets off, great, good and poor) and performance simulation (quality level and emulated memory), in edit mode and the play client.
- `script_tabs` / `tabs` lists the open script tabs and the edited ones, and closes them. `capture_devices` / `devices` takes a screenshot on each simulated device and joins them in one picture. `test_profile` / `profile` runs the place's profile save and restore functions.
- `get_roblox_docs` / `docs` reads an engine API page from create.roblox.com (one section at a time, cached for a day, cut at 50,000 characters with the list of sections). A name that does not exist gets the 5 nearest.
- `search_assets`, `get_asset_details` and `get_asset_thumbnail` search the Creator Store and read an asset's details and image. `preview_asset` loads an asset without keeping it and lists its scripts, flagging what a backdoor uses (`require` by id, `loadstring`, `getfenv`, `HttpService`). `insert_asset` inserts it with every script removed, as one undo step, and inserts nothing if a script is left.
- `upload_asset` uploads through Open Cloud and never uploads the same file twice: a log by file hash, type, name and creator returns the known asset or resumes its operation. An upload with no answer or a 5xx is not sent again without `force`, and the key is removed from every message.
- `get_memory_breakdown` shows memory by tag for the edit mode, server and client at once. `capture_script_profiler` lists the top functions by time with their share of the capture and saves the raw data under `.quack/profiler`. `get_scene_analysis` flattens Studio's six scene breakdowns, sorted.
- `quack rule` prints the rule for an AI, and Settings > "Your AI and Quack" copies it, with a prompt that tells the AI how to add it to its instructions file or replace an older copy. The MCP instructions are shorter (1.8 KB) and end by naming the rule's version.

### Changed
- `play` closes the open Studio tabs of the scripts it swaps and names them in its answer. A tab that was typed in gave the play its own text instead of the file's (31 plays in a month).

### Fixed
- Claude Code cut the MCP instructions at about 4 KB, in the middle of a sentence, so everything after `verify_sync` never reached the AI. They are now short and point to the full rule.
- `preview_asset` and `insert_asset` answered "User is not authorized to access Asset" for a free Creator Store model you do not own. They now load it the way the Toolbox does.
- `inspect` no longer lists derived read-only properties as differences.

## [1.0.13] - 2026-11-08

### Added
- `inspect_gui` / `quack gui` reads a GUI's tree, one line per object: class, text, image, position, modifiers, what hides it, and for a button whether a click reaches it. Children come in their layout's order; hidden subtrees and anything past the depth limit are counted. In a play it reads PlayerGui, in edit mode StarterGui.
- `simulate_mouse_input` / `quack mouse` clicks, double-clicks, presses or releases at a point on the last screenshot, or at the center of a GuiObject or a part. It answers with the GUI object under the point and the part a camera ray hits. There is no move or wheel, so no drag or scroll.
- `verify_sync` / `quack verify` checks that Studio holds the disk's text of each synced script, both the `.Source` and the open editor tab (the text a play copies), and lists only what differs: an older `.Source`, a tab with other text, an instance that is gone. It exits 1 when anything differs. With no file list it checks every script (1459 scripts in 612 to 700 ms in the Astral copy).
- `find_instances` / `quack find` searches the whole place by name (`*` and `?`, any case), by class and under a path, from the daemon's tree with no Studio call. Each script comes with its file.
- `perf_sample` / `quack perf` measures both play peers at once: client fps and frame time percentiles, server Heartbeat, hitches, memory by tag and engine Stats. A solo play runs both in one Studio process, and the answer says so.
- `set_logpoint` / `quack logpoint` prints Luau values when a script line runs, with no edit to the script. The script is named by its synced file or its instance path; add, remove, list and clear are supported. It needs a Studio beta feature and says so when it is off.
- `export_rbxm` / `quack export` writes instances to one `.rbxm` file (default `.quack/exports`). `import_rbxm` / `quack import` puts an `.rbxm`'s instances under a parent in one undo step, rolled back if one cannot be parented. Their scripts sync to disk.
- `solo_playtest` start takes `players` (1 to 8) and runs Studio's Local Server, returning once the server and every player's client are connected. The client tools (`eval_client_runtime`, keys, `click_gui`, `wait_for`, `inspect_gui`, the mouse and `perf_sample`) take `player`, by default the last client that joined; a player not in the test is refused with the ones that are. Screenshots and recordings are refused in a multiplayer test.
- Every Studio tool answer except the log's now ends with the play errors logged since that caller's previous call, grouped with a count and where the stack says they were thrown. An error already shown is only counted afterwards ("and N more of errors shown before"). A caller's first call reads from the start of the play, or from the oldest kept line when the play's start is no longer in the log.
- A file `quack-prelude/<peer>.luau` at the project root (outside `sync/` and `.quack/`, so git keeps it) runs before every `eval`, `exec` and `wait_for` try of that peer. Errors still name the code's own lines, and a prelude line is `prelude:N`.
- `capture_screenshot` takes a width and a focus: a GUI focus crops the capture to that object, and a part or model points the camera at it for the capture and restores it afterwards.
- The instructions the MCP server gives an AI name these tools.

### Fixed
- An error popup showed on every Windows shutdown: the hub ended with the session, and the tray app started a new one that could not initialise (0xc0000142). The app no longer restarts the hub while Windows shuts down; a crash and "Restart hub" restart it as before.
- `verify_sync` reported a script whose `.Source` has CRLF line endings as different from its file; the plugin now reads CRLF as the sync does.
- A cropped screenshot said it had been scaled down; it no longer does.
- The mouse tools named a full-screen frame in front of the point (the device simulator's TouchControlFrame); they now name the button or text box under it.
- `find` listed the first matches in the tree's order and not in path order.
- In edit mode, a path and `inspect_gui` took PlayerGui because Studio sets `Players.LocalPlayer` there too; they take PlayerGui only while a play runs, and StarterGui otherwise.

## [1.0.12] - 2026-11-08

### Added
- A Studio queue for each registered place. Clients submit test jobs (setup, client, check and cleanup steps) and take and release the Studio lock, and a waiting list ranks those who want Studio by rush, level with aging, the shorter hold, then arrival. The hub runs ready jobs in as few plays as it can: it joins the running play, shares one play among worktrees whose branches change different scripts, runs a shared failure again alone, waits for the play to be ready, retries infrastructure failures, and stands down for a client that wants Studio live. A hub restart keeps the jobs, the lock, the line and the play left up. Timings are hub settings and can be overridden per game in `.claude/studio-test.json`. History and verdicts are kept in the place's `.quack/queue/`, and `/api/state` lists `capabilities: ["queue"]`.
- `quack queue` shows the queue, submits a job and releases the lock. A job submitted from a terminal has no process id, so it stays queued after the command stops waiting.
- The app has a Queue tab (who holds Studio, who waits, tests, the play, today's speed, and a button to free the lock) and Settings > Queue with every timing.
- `click_gui` / `quack click` clicks a GUI button in the play by its path (`PlayerGui...`, `StarterGui...` for the player's copy, `Players.LocalPlayer...`), at the center, with virtual input. It refuses with the cause: not a GuiButton, hidden, a disabled ScreenGui, zero size, off screen, covered by another button, or clipped. It checks where the press landed and reports a press off the center as an error (60 to 94 ms measured).
- `wait_for` / `quack wait-for` runs Luau every `intervalMs` until a value is truthy, and/or waits for a play output line after a cursor that matches a regex. At the deadline it answers the last value or error and exits 3.
- `record` / `quack record` records the play as an animated GIF plus a contact sheet PNG under `.quack/recordings` (the last 10 are kept), at up to 10 fps at 640 px with no frame-rate cost. The MCP answer shows the sheet.

### Changed
- `exec` on a Studio whose plugin is older than the Studio tools (right after an update, before Studio reopens the place) now says so after 5 s, and no longer waits 30 s and blames the code. A timeout names an old plugin only when the edit-mode connection never answered; otherwise it says Studio is busy.

### Fixed
- `wait_for` with both code and a pattern ran an eval for every matching output line (43 evals in 1.3 s against a chatty play, with a 500 ms interval). It now evals on its interval and a line only checks the pattern.
- A screenshot where the edit DataModel's image budget refuses the read failed with an error about indexing nil; it now says the budget refused it.
- A click's wait for a frame is at most 0.5 s, so a window that stops drawing no longer leaves a probe in PlayerGui or hangs the call.

## [1.0.11] - 2026-11-08

### Added
- The Studio calls an AI makes most are now tools of Quack itself, each also a CLI command, going through the hub and the daemon to the plugin: `eval_server_runtime` / `eval-server`, `eval_client_runtime` / `eval-client`, `execute_luau` / `exec`, `solo_playtest` / `playtest`, `capture_screenshot` / `screenshot`, `get_runtime_logs` / `output`, `simulate_keyboard_input` / `key` and `set_device_simulator` / `device`.
- Evals run in the play's game VM with the game's require cache, and print, warn and the returned values come back. A compile error comes back as Luau's text.
- `solo_playtest` start returns once the server (and client) have connected; stop returns once the peers left and Studio is back in edit mode.
- A screenshot is a PNG written to `.quack/screenshots`, and the MCP answer carries it as an image. Measured on a test place: 724 ms for 1725x1063.
- The play's output is kept in the daemon (10,000 lines or 4 MB) for `get_runtime_logs`, with a cursor that survives a stop and a new play.
- Every refusal names its cause: Studio not connected, no play, no play client (Run mode), an older plugin, a minimized window, a timeout, or Luau's own error.
- Measured on a test place: `eval_server_runtime` 6.5 ms median, `eval_client_runtime` 6.3 ms, `execute_luau` 11.2 ms, play start 2.1 s, stop 2.0 s.

### Changed
- The play peers' output socket now carries tool calls both ways, and each peer says whether it is the server or a client when it connects. A plugin from before this version is detected, and the error says so. Reopen the place in Studio after updating.

### Fixed
- A Run-mode play in a big place (275k instances) loaded the plugin with `RunService:IsRunning()` still false, so it took the edit path: it asked the hub to sync the place as a second Studio (the app asked for a choice) and `playtest start --run` waited 60 s for a server that never came. Any DataModel that is not edit mode is now a play peer. Run-mode start answers in 4.1 to 7.3 s with no prompt.
- In a Run-mode play a screenshot waited 10 s and a key went to edit mode, where it does nothing. Both now say at once that the play has no client.
- An unfinished `1 +` reported line 2 `got 'end'`, the check's own closing line. It now says the code's last line, "at the end of the code".
- The compile check's own error showed in `get_runtime_logs`, and the MCP screenshot refusal came as `{ error }`; both are fixed.
- Eval tracebacks showed frames from Quack's wrapper; they keep only the code's own frames.

## [1.0.10] - 2026-11-08

### Fixed
- `quack wait` answered "kept syncing" until its timeout every time after Studio resumed its session, because a resume sends no snapshot and the sync time stayed at the tree built before the new connection. A resume now counts as synced at the moment it happens.

## [1.0.9] - 2026-11-08

### Added
- `quack play` can run several worktrees in one play when no two of them change the same script (by file or by instance path). The daemon merges their overlays into one swap, and the play's check and a refused swap are answered for each worktree. The CLI takes `-w` more than once. A hub or daemon that plays one worktree at a time says so. Before, each worktree needed its own play, about 13 s to start.

## [1.0.8] - 2026-11-08

### Fixed
- Each daemon start opened a Terminal window, left open by an error exit: the backstop watcher's default backend first runs `watchman` through cmd.exe, and a daemon has no console. The backstop now always uses the Windows backend and never looks for Watchman.

## [1.0.7] - 2026-11-08

### Added
- A second, lossless file watch runs beside `fs.watch`. Windows gives `fs.watch` a small buffer, so 50 deletes or 10 creates at once overflowed it, and so did reading the folder. `@parcel/watcher` (1 MB buffer, an overflow is reported as an error) now catches the paths an overflow lost, so an overflow no longer costs a full rescan. `fs.watch` stays the fast path (about 2 ms per save). In a copy of the Astral sync tree, reading every script gives no event and no rescan, and 200 scripts deleted at once arrive whole. The watch starts in about 120 ms instead of 75. On other platforms the watcher rescans on overflow, as before.
- The app installs a `quack` / `quackdev` command that works in Git Bash, beside the `.cmd`. Git Bash runs a `.cmd` through `cmd /c`, which stripped the quotes of an argument such as `--name "ANIME ASTRAL COPY"` and looked for a folder named `...\Local\Quack`.

### Changed
- A rescan after lost events says what it found; finding nothing is logged at info and no longer as a warning.
- The daemon runs the watcher binary from a copy named by its hash in `%APPDATA%\quack\native`, since a loaded DLL cannot be overwritten and the installer overwrites the files of a running hub.

## [1.0.6] - 2026-11-07

### Added
- The plugin keeps a copy, for 30 minutes, of a tree of 50 instances or more holding Parts, Models or GUIs that Studio deletes from the synced area (by a person, a plugin or a Team Create collaborator). A pop-up and the window's "Recently deleted in Studio" list restore it in one undo step. A tree destroyed with `Destroy()` is rebuilt from a clone of each instance, since its children are torn off before the plugin hears of it. A tree that comes back under another parent within 2 s raises no pop-up.

### Changed
- The daemon logs one line per deleted tree, with its count and who deleted it: "Deleted in Studio" or "Deleted by Quack (its file or folder left the disk)", instead of one line per instance in arrival order.

## [1.0.5] - 2026-11-06

### Changed
- A folder that leaves the disk no longer deletes, in Studio, a container that holds Parts, Models or GUIs: only its scripts go, and the log says the container was kept. The plugin refuses the same for a delete by path.
- The folder of an instance still in Studio stays on disk, empty, when its last script moves out.
- A late echo of the daemon's own change, an untracked folder deleted and a Folder created from disk are logged at info.

### Fixed
- Moving a Model that holds a script into a container with no script of its own, then back out, deleted the container in Studio (a world of stations and spawns, 82 instances). The echo of the daemon's own folder removal came after its 1 s suppression while a big place held the event loop; the window now opens when the loop is free.
- The same echo of a folder creation made an empty Folder next to each Model holding a script. A new folder that holds a synced script is no longer turned into a Folder.
- A script renamed on disk by a move (same-named siblings) had its old file's removal delivered late by a lost-events rescan and sent as a delete by path, which destroyed a same-named sibling in Studio. The daemon remembers for 60 s what it removed itself, and a `Name__suffix` file with no script is never deleted by path.

## [1.0.4] - 2026-10-27

### Added
- `quack wait` lists script files on disk that have no instance in Studio the sync knows (new `GET /api/unsynced` on the hub).
- `quack wait --fix` sends the create of each listed file again, once; Studio reuses a script already there, so nothing is duplicated. The MCP `wait` tool takes `fix` too.
- The daemon sends a script create again when Studio has not answered it after 3 s, up to 3 tries, then logs an error.

### Changed
- A file created or deleted from outside, and an instance deleted from outside, are logged at info like an edit.

### Fixed
- After the native watcher overflowed, the rescan skipped known folders, so a new script in an existing folder (a git merge or fast-forward) never reached Studio. The rescan now walks known folders too.
- A create answered while another operation held the plugin's outbound sync off (a `quack play` of another session) made the script in Studio but never mapped it. The reply to a create or move from disk now goes out anyway.

## [1.0.3] - 2026-10-26

### Changed
- `connect-ai` and `ai-clients` treat every Claude Code and Codex config folder as its own target: the default one, `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, `~/.claude-*` and `~/.codex-*` folders, and each T3 Code provider's home. A Claude folder pointed at CLIProxyAPI (`localhost:8317`) is labeled as such.
- `connect-ai` takes a kind (every folder of it) or one target's id (`claude:<folder>`, `codex:<folder>`); the `--json` output gains `id` and `dir`.
- Each call sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME` for its target, and the default target unsets the variable so it never lands in the calling session's folder.

### Fixed
- An MCP added to the default Claude Code or Codex folder never reached sessions that run in another config folder.

## [1.0.2] - 2026-10-26

### Added
- `quack mcp` / `quackdev mcp`: an MCP server on stdio with the tools `status`, `wait`, `log`, `conflicts`, `conflict`, `doctor` and `play`, and instructions on how to use Quack. Changing the hub stays out of it on purpose.
- `quack ai-clients` and `quack connect-ai [claude|cursor|codex]...` list and configure Claude Code, Cursor and Codex. An unreadable `~/.cursor/mcp.json` is never written over.
- Settings has a "Your AI and Quack" card with a `Connect to AI` button (first click looks, second connects).

### Changed
- The name is drawn as the logo's lockup (the Q mark beside "Quack" in Fredoka with a gold gradient, green in Dev) in the app, the tray header and the plugin's top bar. The tray head loses the sky and the avatar.

### Fixed
- The tray footer's three buttons needed 299 px of the panel's 290, so `Quit` spilled past the edge.

## [1.0.1] - 2026-10-25

### Added
- `quack play` reports conflicts: a script the branch changed that Studio holds with other text is listed with its reason, and the play still runs the branch's text.
- `quack play` names the likely cause when its check fails on a script with the place's text (a tab open and edited in the Studio running the play).

### Changed
- `quack play` swaps only what the branch changed since it forked (the worktree's diff against the merge-base with the registered checkout). Studio's own uncommitted edits, and what main gained after the fork, are no longer reverted or turned off.
- A branch with no script change since it forked says so.

### Fixed
- The check line read `N of N`; it now divides by the checks sent.
- A swap Studio refused printed only "could not be swapped in"; it now lists the failed scripts.

## [1.0.0] - 2026-10-25

First tagged release. Quack 1.0 itself is the root commit of this repo (see the history below).

### Added
- Release workflow (`.github/workflows/release.yml`): a pushed `v*` tag runs the tests, builds the signed Official app and publishes the installer, its signature and `latest.json` as a release of this repo. It can also run by hand as a draft.
- `QuackService.isTeamCreate()`.

### Changed
- The Official updater reads `latest.json` from the latest release of `EnderexDev/Quack` instead of `EnderexDev/quack-releases`.
- Snapshot scripts are written 32 at a time (20 writes in Team Create: 5.3 s in sequence, 281 ms side by side).

### Fixed
- In Team Create, writing a script by `.Source` left a collaborator's open tab on the old text, and their next keystroke wrote it all back. Existing scripts now go through the editor or `UpdateSourceAsync` there; `.Source` stays outside Team Create and for new instances.
- Text typed while a Team Create write was in flight could be overwritten; it is now sent for a merge instead.
- Patches of one script are applied one at a time, in arrival order, so a write that yields no longer lets the next patch read stale text.

## History

What follows is the changelog as it stood before the tagged releases, kept as it was.

### 1.0.0 (2026-10-20)

Quack's own numbering starts here. The 2.4 plugin from before keeps connecting to a 1.0 hub
until its place is reopened with the new plugin.

- One hub for every Studio, a daemon per game, and the tray app (Official and Dev builds)
- Merges of edits that crossed between Studio and the disk, conflict view in the app
- One connection per folder and per place; taking one over is asked in the app
- Plugin: its own look and layout, a "Sync this place" switch, quieter pop-ups
- Sourcemaps are stamped `_quack` (folders stamped `_azul` before are still recognised); the
  place config lives in `ServerStorage.Quack` (`ServerStorage.Azul` is still read)
- No update check against npm

[Unreleased]: https://github.com/EnderexDev/Quack/compare/v1.0.69...HEAD
[1.0.69]: https://github.com/EnderexDev/Quack/compare/v1.0.68...v1.0.69
[1.0.68]: https://github.com/EnderexDev/Quack/compare/v1.0.67...v1.0.68
[1.0.67]: https://github.com/EnderexDev/Quack/compare/v1.0.66...v1.0.67
[1.0.66]: https://github.com/EnderexDev/Quack/compare/v1.0.65...v1.0.66
[1.0.65]: https://github.com/EnderexDev/Quack/compare/v1.0.64...v1.0.65
[1.0.64]: https://github.com/EnderexDev/Quack/compare/v1.0.63...v1.0.64
[1.0.63]: https://github.com/EnderexDev/Quack/compare/v1.0.62...v1.0.63
[1.0.62]: https://github.com/EnderexDev/Quack/compare/v1.0.61...v1.0.62
[1.0.61]: https://github.com/EnderexDev/Quack/compare/v1.0.60...v1.0.61
[1.0.60]: https://github.com/EnderexDev/Quack/compare/v1.0.59...v1.0.60
[1.0.59]: https://github.com/EnderexDev/Quack/compare/v1.0.58...v1.0.59
[1.0.58]: https://github.com/EnderexDev/Quack/compare/v1.0.57...v1.0.58
[1.0.57]: https://github.com/EnderexDev/Quack/compare/v1.0.56...v1.0.57
[1.0.56]: https://github.com/EnderexDev/Quack/compare/v1.0.55...v1.0.56
[1.0.55]: https://github.com/EnderexDev/Quack/compare/v1.0.54...v1.0.55
[1.0.54]: https://github.com/EnderexDev/Quack/compare/v1.0.53...v1.0.54
[1.0.53]: https://github.com/EnderexDev/Quack/compare/v1.0.52...v1.0.53
[1.0.52]: https://github.com/EnderexDev/Quack/compare/v1.0.51...v1.0.52
[1.0.51]: https://github.com/EnderexDev/Quack/compare/v1.0.50...v1.0.51
[1.0.50]: https://github.com/EnderexDev/Quack/compare/v1.0.49...v1.0.50
[1.0.49]: https://github.com/EnderexDev/Quack/compare/v1.0.48...v1.0.49
[1.0.48]: https://github.com/EnderexDev/Quack/compare/v1.0.47...v1.0.48
[1.0.47]: https://github.com/EnderexDev/Quack/compare/v1.0.46...v1.0.47
[1.0.46]: https://github.com/EnderexDev/Quack/compare/v1.0.45...v1.0.46
[1.0.45]: https://github.com/EnderexDev/Quack/compare/v1.0.44...v1.0.45
[1.0.44]: https://github.com/EnderexDev/Quack/compare/v1.0.43...v1.0.44
[1.0.43]: https://github.com/EnderexDev/Quack/compare/v1.0.42...v1.0.43
[1.0.42]: https://github.com/EnderexDev/Quack/compare/v1.0.41...v1.0.42
[1.0.41]: https://github.com/EnderexDev/Quack/compare/v1.0.40...v1.0.41
[1.0.40]: https://github.com/EnderexDev/Quack/compare/v1.0.39...v1.0.40
[1.0.39]: https://github.com/EnderexDev/Quack/compare/v1.0.38...v1.0.39
[1.0.38]: https://github.com/EnderexDev/Quack/compare/v1.0.37...v1.0.38
[1.0.37]: https://github.com/EnderexDev/Quack/compare/v1.0.36...v1.0.37
[1.0.36]: https://github.com/EnderexDev/Quack/compare/v1.0.35...v1.0.36
[1.0.35]: https://github.com/EnderexDev/Quack/compare/v1.0.34...v1.0.35
[1.0.34]: https://github.com/EnderexDev/Quack/compare/v1.0.33...v1.0.34
[1.0.33]: https://github.com/EnderexDev/Quack/compare/v1.0.32...v1.0.33
[1.0.32]: https://github.com/EnderexDev/Quack/compare/v1.0.31...v1.0.32
[1.0.31]: https://github.com/EnderexDev/Quack/compare/v1.0.30...v1.0.31
[1.0.30]: https://github.com/EnderexDev/Quack/compare/v1.0.29...v1.0.30
[1.0.29]: https://github.com/EnderexDev/Quack/compare/v1.0.28...v1.0.29
[1.0.28]: https://github.com/EnderexDev/Quack/compare/v1.0.27...v1.0.28
[1.0.27]: https://github.com/EnderexDev/Quack/compare/v1.0.26...v1.0.27
[1.0.26]: https://github.com/EnderexDev/Quack/compare/v1.0.25...v1.0.26
[1.0.25]: https://github.com/EnderexDev/Quack/compare/v1.0.24...v1.0.25
[1.0.24]: https://github.com/EnderexDev/Quack/compare/v1.0.23...v1.0.24
[1.0.23]: https://github.com/EnderexDev/Quack/compare/v1.0.22...v1.0.23
[1.0.22]: https://github.com/EnderexDev/Quack/compare/v1.0.21...v1.0.22
[1.0.21]: https://github.com/EnderexDev/Quack/compare/v1.0.20...v1.0.21
[1.0.20]: https://github.com/EnderexDev/Quack/compare/v1.0.19...v1.0.20
[1.0.19]: https://github.com/EnderexDev/Quack/compare/v1.0.18...v1.0.19
[1.0.18]: https://github.com/EnderexDev/Quack/compare/v1.0.17...v1.0.18
[1.0.17]: https://github.com/EnderexDev/Quack/compare/v1.0.16...v1.0.17
[1.0.16]: https://github.com/EnderexDev/Quack/compare/v1.0.15...v1.0.16
[1.0.15]: https://github.com/EnderexDev/Quack/compare/v1.0.14...v1.0.15
[1.0.14]: https://github.com/EnderexDev/Quack/compare/v1.0.13...v1.0.14
[1.0.13]: https://github.com/EnderexDev/Quack/compare/v1.0.12...v1.0.13
[1.0.12]: https://github.com/EnderexDev/Quack/compare/v1.0.11...v1.0.12
[1.0.11]: https://github.com/EnderexDev/Quack/compare/v1.0.10...v1.0.11
[1.0.10]: https://github.com/EnderexDev/Quack/compare/v1.0.9...v1.0.10
[1.0.9]: https://github.com/EnderexDev/Quack/compare/v1.0.8...v1.0.9
[1.0.8]: https://github.com/EnderexDev/Quack/compare/v1.0.7...v1.0.8
[1.0.7]: https://github.com/EnderexDev/Quack/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/EnderexDev/Quack/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/EnderexDev/Quack/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/EnderexDev/Quack/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/EnderexDev/Quack/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/EnderexDev/Quack/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/EnderexDev/Quack/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/EnderexDev/Quack/releases/tag/v1.0.0
