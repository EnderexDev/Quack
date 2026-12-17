// Example data for the UI harness, in the shapes the hub and the app's Rust side answer
// (src/hub/hub.ts state() and listSessions(), src/hub/api.ts, app/src-tauri/src/main.rs).
// Classic script: it runs before stub.js and before the page's modules.
(() => {
  const now = Date.now();
  const min = 60_000;
  const ESC = "\x1b";
  const dim = (s) => `${ESC}[2m${s}${ESC}[0m`;
  const color = (c, s) => `${ESC}[${c}m${s}${ESC}[0m`;

  // src/util/log.ts: "[time] symbol message", warn and error coloured whole
  const daemon = (time, kind, text) => {
    const at = dim(`[${time}]`);
    if (kind === "info") return `${at} ${color(34, "ℹ")} ${text}`;
    if (kind === "ok") return `${at} ${color(32, "✓")} ${text}`;
    if (kind === "warn") return `${at} ${color(33, `⚠ ${text}`)}`;
    if (kind === "err") return `${at} ${color(31, `✗ ${text}`)}`;
    if (kind === "+") return `${at} ${color(32, "+")} ${text}`;
    if (kind === "~") return `${at} ${color(33, "~")} ${text}`;
    if (kind === "-") return `${at} ${color(31, "−")} ${text}`;
    if (kind === "play") return `${at} ${color(32, "▶")} ${text}`;
    if (kind === "stop") return `${at} ${dim("■")} ${text}`;
    return `${at} ${text}`;
  };
  // src/studioOutput.ts: "  00:16:28.796  message  -  Server", errors red and warnings yellow
  const play = (time, level, text, source) => {
    const body = level === "err" ? color(31, text) : level === "warn" ? color(33, text) : text;
    return `  ${dim(time)}  ${body}  -  ${dim(source)}`;
  };

  const astralLog = [
    "===== Quack 1.0.40, daemon for Anime Astral Copy =====",
    daemon("14:02:08.512", "info", "Watching E:\\Dev\\AnimeAstralCopy\\sync"),
    daemon("14:02:09.118", "info", "Studio connected (Anime Astral Copy, place 122779716334700)"),
    daemon("14:02:11.204", "ok", "Snapshot received: 261,412 instances, 1,874 scripts in 2.1 s"),
    daemon("14:02:11.390", "ok", "In sync: 0 files differ"),
    daemon("14:05:42.033", "~", "ServerScriptService/Services/PetService.luau"),
    daemon("14:05:42.040", "+", "ReplicatedStorage/Shared/Config/EggOdds.luau"),
    daemon("14:06:10.871", "~", "StarterPlayer/StarterPlayerScripts/Controllers/HudController.client.luau"),
    daemon("14:06:55.402", "warn", "Merged ServerScriptService/Services/TradeService.luau: Studio and the disk both changed it, 1 hunk kept from Studio"),
    daemon("14:07:03.990", "-", "ReplicatedStorage/Shared/Old/LegacyTween.luau"),
    daemon("14:08:21.517", "err", "Could not write ServerScriptService/Data/ProfileTemplate.luau: EBUSY, resource busy or locked"),
    daemon("14:08:22.640", "ok", "Retried ServerScriptService/Data/ProfileTemplate.luau"),
    daemon("14:09:44.115", "play", "Playtest started"),
    play("14:09:45.002", "", "[PetService] loaded 412 pets for Player1", "Server"),
    play("14:09:45.310", "", "[HudController] mounted 9 windows", "Client"),
    play("14:09:46.877", "warn", "Infinite yield possible on 'ReplicatedStorage.Remotes:WaitForChild(\"Rebirth\")'", "Client"),
    play("14:09:48.120", "err", "ServerScriptService.Services.TradeService:88: attempt to index nil with 'Inventory'", "Server"),
    play("14:09:48.121", "", "Stack Begin\u2028Script 'ServerScriptService.Services.TradeService', Line 88 - function accept\u2028Stack End", "Server"),
    play("14:09:51.664", "", "[EggService] hatched Common Egg x3", "Server"),
    daemon("14:10:30.008", "stop", "Playtest ended"),
    daemon("14:11:02.551", "~", "ServerScriptService/Services/TradeService.luau"),
    daemon("14:11:02.903", "info", "Analysis: 2 findings in 1,874 scripts (1.4 s)"),
    daemon("14:12:40.017", "~", "ReplicatedStorage/Shared/Config/RebirthConfig.luau"),
  ].join("\n") + "\n";

  const places = [
    { placeId: "122779716334700", name: "Anime Astral Copy", folder: "E:\\Dev\\AnimeAstralCopy", today: 14, conflicts: 1, findings: 2, newErrors: 1 },
    { placeId: "138530444532741", name: "PA", folder: "E:\\Dev\\Scratch\\PA", today: 3, conflicts: 0 },
    { placeId: "98112345678901", name: "Quack Lab", folder: "E:\\Dev\\QuackLab", today: 0, conflicts: 0 },
  ];
  const sessions = [
    { placeId: "122779716334700", name: "Anime Astral Copy", folder: places[0].folder, daemonPid: 18244, daemonPort: 51873, studioConnected: true, studioSince: now - 47 * min, daemonSince: now - 52 * min, instances: 261412, scripts: 1874, lastActivity: now - 20_000, syncedAt: now - 46 * min, studioPlugin: "1.0.38" },
    { placeId: "138530444532741", name: "PA", folder: places[1].folder, daemonPid: 20410, daemonPort: 51902, studioConnected: false, daemonSince: now - 3 * 60 * min, instances: 18320, scripts: 211, syncedAt: now - 2 * 60 * min },
  ];

  const state = {
    build: "b41afbbb",
    capabilities: ["queue", "approvals", "publish", "analysis", "automation", "production-errors", "game-info", "linked-errors", "cloud-policy"],
    queues: {},
    startedAt: now - 5 * 60 * min,
    paused: false,
    sessions,
    places,
    pending: [],
    refused: [],
    ai: { state: "on", provider: "claude" },
    approvals: 0,
  };

  const iso = (ago) => new Date(now - ago).toISOString();
  const merges = {
    "122779716334700": {
      today: 14,
      conflicts: [{ agentVersion: "a3f9c1", file: "ServerScriptService/Services/TradeService.luau" }],
      entries: [
        { t: iso(6 * min), file: "ServerScriptService/Services/TradeService.luau", method: "ai", ms: 4210, agentVersion: "a3f9c1", resolved: false, conflictingHunks: 1 },
        { t: iso(18 * min), file: "ReplicatedStorage/Shared/Config/EggOdds.luau", method: "text", ms: 3 },
        { t: iso(31 * min), file: "StarterPlayer/StarterPlayerScripts/Controllers/HudController.client.luau", method: "text", ms: 5 },
        { t: iso(44 * min), file: "ServerScriptService/Services/PetService.luau", method: "ai", ms: 3890, agentVersion: "77be02", resolved: true },
        { t: iso(90 * min), file: "ServerScriptService/Data/ProfileTemplate.luau", method: "error", error: "the AI did not answer in 60 s" },
      ],
    },
  };

  const conflict = {
    file: "ServerScriptService/Services/TradeService.luau",
    path: "E:\\Dev\\AnimeAstralCopy\\sync\\ServerScriptService\\Services\\TradeService.luau",
    current: "local TradeService = {}\n\nfunction TradeService.accept(trade)\n\tlocal a = trade.from\n\tlocal b = trade.to\n\tif not a or not b then return false end\n\tswap(a.Inventory, b.Inventory, trade.items)\n\treturn true\nend\n\nreturn TradeService\n",
    saved: "local TradeService = {}\n\nfunction TradeService.accept(trade)\n\tlocal a = trade.from\n\tlocal b = trade.to\n\tswap(a.Inventory, b.Inventory, trade.items)\n\tlog(\"trade\", trade.id)\n\treturn true\nend\n\nreturn TradeService\n",
  };

  const analysis = {
    state: "on",
    at: now - 2 * min,
    ms: 1400,
    scripts: 1874,
    findings: [
      { file: "ServerScriptService/Services/TradeService.luau", line: 88, rule: "nil-index", message: "a.Inventory may be nil: accept() reaches it before the check on line 86" },
      { file: "StarterPlayer/StarterPlayerScripts/Controllers/HudController.client.luau", line: 214, rule: "wait-for-child", message: "WaitForChild(\"Rebirth\"): ReplicatedStorage.Remotes has no child named Rebirth" },
    ],
  };
  const productionErrors = {
    state: "on",
    checkedAt: now - 12 * min,
    fresh: [{ at: "ServerScriptService/Services/TradeService.luau:88", hash: "9c1e", source: "Server", message: "attempt to index nil with 'Inventory'", count: 37 }],
  };
  // ?errors=examples: one error of each shape the hub sends since Observability phase 2
  // (src/auto/errorsWatch.ts), oldest first as the hub keeps them: an older hub's error, a server
  // error with only its version, a search given up, one still looking (no script line, no
  // count) and one with its example session
  const productionErrorsExamples = {
    state: "on",
    checkedAt: now - 8 * min,
    fresh: [
      { at: "StarterPlayer/StarterPlayerScripts/Controllers/ShopController.client.luau:52", hash: "5d20", source: "Client", message: "attempt to perform arithmetic (sub) on nil and number", count: 5, foundAt: now - 300 * min },
      { at: "ServerScriptService/Services/QuestService.luau:140", hash: "a41f", source: "Server", message: "attempt to index nil with 'Progress'", count: 37, firstSeen: new Date(now - 200 * min).toISOString(), firstSeenPlaceVersion: 291, foundAt: now - 190 * min,
        exampleSearch: { attempts: 0, sessionsRead: 0, lastAt: now - 190 * min, done: "server" } },
      { at: "StarterPlayer/StarterPlayerScripts/Controllers/PetController.client.luau:301", hash: "c7b2", source: "Client", message: "Players.Player.PlayerGui.Pets.Frame is not a valid member of ScreenGui", count: 3, firstSeen: new Date(now - 26 * 60 * min).toISOString(), firstSeenPlaceVersion: 288, foundAt: now - 25 * 60 * min,
        exampleSearch: { attempts: 24, sessionsRead: 480, lastAt: now - 60 * min, done: "gaveUp" } },
      { hash: "e93d51aa", source: "Client", message: "Script timeout: exhausted allowed execution time", firstSeen: new Date(now - 130 * min).toISOString(), firstSeenPlaceVersion: 290, foundAt: now - 125 * min,
        exampleSearch: { attempts: 2, sessionsRead: 31, lastAt: now - 65 * min } },
      { at: "StarterPlayer/StarterPlayerScripts/Controllers/HudController.client.luau:214", hash: "1b8e", source: "Client", message: "Rebirth is not a valid member of Folder \"Remotes\"", count: 12, firstSeen: new Date(now - 70 * min).toISOString(), firstSeenPlaceVersion: 291, foundAt: now - 65 * min,
        example: { sessionId: "3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17", placeId: "122779716334700", placeVersion: 291, platform: "Phone", os: "Android", exitReason: "Crashed", startedTime: new Date(now - 90 * min).toISOString(), durationMs: 14 * min,
          line: "Players.Ana.PlayerScripts.Controllers.HudController:214: Rebirth is not a valid member of Folder \"Remotes\"" },
        exampleSearch: { attempts: 1, sessionsRead: 7, lastAt: now - 8 * min, done: "found" } },
    ],
  };
  const automation = {
    settings: { global: { review: true, panel: true, errors: true, precommit: false, tests: true, playTests: true }, places: { "122779716334700": { precommit: true, playTests: false } } },
    effective: Object.fromEntries(places.map((p) => [p.placeId, { review: true, panel: true, errors: true, precommit: p.placeId === "122779716334700", tests: true, playTests: p.placeId !== "122779716334700" }])),
    precommitHooks: { "122779716334700": "installed" },
  };

  const queue = {
    phase: "running",
    holder: { client: { id: "t3-a1", name: "Claude (Anime Astral)" }, runner: false, heldMs: 4 * min, idleMs: 25_000, tool: "solo_playtest", requestedMin: 10 },
    waiters: [
      { client: { id: "t3-b2", name: "Codex (Quack Share)" }, task: "trade window test", level: "normal", effectiveLevel: "normal", holdMin: 5, waitedMs: 70_000, rush: false },
    ],
    jobs: [
      { id: "j1", name: "pets: hatch three eggs", client: { name: "Claude (Anime Astral)" }, root: "E:\\worktrees\\AnimeAstral\\t3-pets", waitedMs: 40_000 },
      { id: "j2", name: "trade: accept with empty inventory", client: { name: "Codex (Quack Share)" }, root: "E:\\worktrees\\AnimeAstral\\t3-trade", waitedMs: 12_000 },
    ],
    running: { id: "j1", ms: 21_000 },
    play: null,
    cap: null,
    publish: null,
    stuck: null,
    recent: [
      { name: "rebirth: costs scale", client: { name: "Claude (Anime Astral)" }, verdict: "pass", ms: 48_000, at: now - 22 * min },
      { name: "hud: windows open", client: { name: "Codex (Quack Share)" }, verdict: "fail", reason: "check: expected 9 windows, got 8", ms: 61_000, at: now - 40 * min },
    ],
    today: { jobs: 12, passed: 10, plays: 7, sharedPlays: 3, jobsPerPlay: 1.7, queueP50Ms: 38_000, queueP90Ms: 2.4 * min, grants: 15, grantsCapped: 1, failures: { check: 1 }, notRun: 0 },
  };
  const queueSettings = { historyDays: 180, lockIdleMin: 15, lockIdleWaitingMin: 3, capMin: 5, holdSec: 60, readySec: 30, infraWaitSec: [15, 30], infraTries: 3, stuckRetrySec: 30, stuckGiveUpMin: 10, lingerSec: 60, sharedRetry: "all", agingMin: 10 };

  const ai = {
    detected: {
      claude: { installed: true, loggedIn: true, model: "opus", models: ["sonnet", "opus", "haiku"] },
      codex: { installed: false, loggedIn: false, models: [] },
    },
    usable: ["claude"],
    settings: { ai: true, provider: "claude", model: "opus" },
    effective: { state: "on", provider: "claude" },
    file: "C:\\Users\\dev\\AppData\\Roaming\\quack\\config.json",
  };
  const aiClients = {
    clients: [
      { id: "claude", label: "Claude Code", dir: "C:\\Users\\dev\\.claude", installed: true, connected: true, guarded: true, reviewed: true, rule: "current" },
      { id: "codex", label: "Codex", dir: "C:\\Users\\dev\\.codex", installed: false, connected: false },
      { id: "cursor", label: "Cursor", dir: "C:\\Users\\dev\\.cursor", installed: true, connected: false },
    ],
  };

  // /api/game-info (src/cloud/gameInfo.ts): Roblox's public data for a place, the icon a data: URI
  const tile = (a, b, letter) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="150" height="150"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="150" height="150" fill="url(#g)"/><text x="75" y="98" font-family="Segoe UI, sans-serif" font-size="72" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`)}`;
  const gameInfo = {
    "122779716334700": { placeId: "122779716334700", state: "found", universeId: "7012345678", name: "ANIME ASTRAL COPY", creator: { name: "StarX Studio", type: "Group" }, icon: tile("#7b3fe4", "#f25fa8", "A") },
    "138530444532741": { placeId: "138530444532741", state: "found", universeId: "7098765432", name: "PA", creator: { name: "Enderex", type: "User" }, icon: tile("#1f8f6a", "#7fd36b", "P") },
    "98112345678901": { placeId: "98112345678901", state: "found", universeId: "7011122233", name: "Quack Lab", creator: { name: "Enderex", type: "User" }, icon: tile("#e0a21b", "#ff6b3d", "Q") },
    "55501234567890": { placeId: "55501234567890", state: "found", universeId: "7055566677", name: "Tower Tycoon", creator: { name: "Brick Forge Games", type: "Group" }, icon: tile("#2f6fe0", "#36c6d9", "T") },
    "77001234567890": { placeId: "77001234567890", state: "found", universeId: "7077788899", name: "Obby Rush", creator: { name: "Jumpy Studio", type: "Group" }, icon: tile("#d6364f", "#ff9b3d", "O") },
    // A new user's unpublished place: its name and creator come from develop.roblox.com (gameInfo.ts)
    "66601234567890": { placeId: "66601234567890", state: "found", universeId: "7066600011", name: "My First Game", creator: { name: "NewDev", type: "User" }, private: true, icon: tile("#5a5f6e", "#9aa3b5", "M") },
  };
  // ?linked=1: Anime Astral Copy (the test place) shows the errors of the official game too
  // (src/auto/linkedGames.ts): one linked universe with errors of its own, apart from the copy's
  gameInfo["102072869879193"] = { placeId: "102072869879193", state: "found", universeId: "10502841145", name: "Anime Astral", creator: { name: "StarX Studio", type: "Group" }, icon: tile("#3f7be4", "#a85ff2", "A") };
  const linkedErrors = {
    "122779716334700": [{
      placeId: "102072869879193", universeId: "10502841145", name: "Anime Astral",
      view: {
        state: "ready", checkedAt: now - 9 * min, universeId: "10502841145",
        fresh: [
          { at: "ServerScriptService/Services/PetService.luau:233", hash: "77c0", source: "Server", message: "PetService:233: attempt to compare nil < number", count: 412, firstSeenPlaceVersion: 1184, foundAt: now - 50 * min,
            exampleSearch: { attempts: 0, sessionsRead: 0, lastAt: now - 50 * min, done: "server" } },
          { at: "StarterPlayer/StarterPlayerScripts/Controllers/GachaController.client.luau:97", hash: "3ad1", source: "Client", message: "GachaController:97: Banner is not a valid member of Frame \"Main\"", count: 1290, firstSeenPlaceVersion: 1184, foundAt: now - 20 * min,
            example: { sessionId: "8a21c4d0-55e1-4b8e-a0c2-9d4e7f1b3c66", placeId: "102072869879193", placeVersion: 1184, platform: "Phone", os: "iOS", exitReason: "Ended" },
            exampleSearch: { attempts: 1, sessionsRead: 4, lastAt: now - 9 * min, done: "found" } },
        ],
      },
    }],
  };

  window.__QUACK_FIXTURES = {
    state,
    gameInfo,
    linkedErrors,
    logs: { "122779716334700": astralLog, "138530444532741": `${daemon("11:40:02.100", "info", "Watching E:\\Dev\\Scratch\\PA")}\n${daemon("11:52:13.448", "info", "Studio disconnected")}\n` },
    merges,
    conflict,
    analysis,
    productionErrors,
    productionErrorsExamples,
    automation,
    queue,
    queueSettings,
    ai,
    aiClients,
    editors: [
      { id: "cursor", name: "Cursor", lastUsed: now - 3 * min },
      { id: "code", name: "Code", lastUsed: now - 2 * 24 * 60 * min },
      { id: "zed", name: "Zed", lastUsed: now - 9 * 24 * 60 * min },
    ],
    // GET /api/cloud-policy (src/cloud/policy.ts view): two test games, Luau free there, two writes run with no Accept
    cloudPolicy: {
      state: "saved",
      savedAt: "2026-12-17T21:00:00.000Z",
      policy: {
        testGames: [
          { universeId: "10771103861", placeId: "138530444532741", name: "PA" },
          { universeId: "10771951989", placeId: "122779716334700", name: "ANIME ASTRAL COPY" },
        ],
        rules: {
          luau: { test: "allow", other: "ask" }, teamCreate: { test: "ask", other: "ask" }, datastore: { test: "allow", other: "ask" },
          memorystore: { test: "ask", other: "ask" }, messaging: { test: "ask", other: "deny" }, servers: { test: "ask", other: "ask" },
          config: { test: "ask", other: "ask" }, universe: { test: "ask", other: "deny" }, bans: { test: "ask", other: "ask" },
          localization: { test: "ask", other: "ask" }, economy: { test: "ask", other: "ask" },
        },
      },
      kinds: [
        { id: "luau", ops: ["luauRun", "gameServerRun"] }, { id: "teamCreate", ops: ["gameServerJoinTeamCreate", "gameServerStopTeamCreate"] },
        { id: "datastore", ops: ["dsSet", "dsIncrement", "dsDelete"] }, { id: "memorystore", ops: ["sortedMapCreate"] }, { id: "messaging", ops: ["messagePublish"] },
        { id: "servers", ops: ["serversRestart"] }, { id: "config", ops: ["configPublish"] }, { id: "universe", ops: ["universeUpdate"] },
        { id: "bans", ops: ["banUpdate"] }, { id: "localization", ops: ["loc.push"] }, { id: "economy", ops: ["badge.create"], permanent: true },
      ],
      recent: [
        { at: now - min, op: "gameServerRun", kind: "luau", scope: "test", universeId: "10771103861", game: "PA", title: "Quack: run Luau on a Team Test server (place 138530444532741)", text: "Run this Luau on game server 3f1c... (TEAM_TEST, version 412) of place 138530444532741 in PA?\n\nreturn workspace:GetAttribute(\"Marker\")", ok: true },
        { at: now - 5 * min, op: "dsSet", kind: "datastore", scope: "test", universeId: "10771951989", game: "ANIME ASTRAL COPY", title: "Quack: save PlayerData/123 (ANIME ASTRAL COPY)", text: "Save the entry...", ok: false, error: "the entry changed since it was read" },
      ],
    },
    cloud: { hasKey: true, keyEnd: "x9Qa", userId: "48210377", file: "C:\\Users\\dev\\AppData\\Roaming\\quack\\open-cloud.env", fromEnvironment: [] },
    daemonConfig: { config: { merge: { enabled: true }, deleteOrphansOnConnect: false }, path: "C:\\Users\\dev\\AppData\\Roaming\\quack\\config.json" },
    rule: { version: "e70e5483", text: "# Quack: Roblox Studio synced with disk\n..." },
    // The Queue's other states (stub.js &queue=<name>): fields laid over `queue`
    queueStates: {
      // Nobody holds Studio, nothing queued or waiting, no answer yet today
      empty: { phase: "idle", holder: null, waiters: [], jobs: [], running: null, recent: [],
        today: { jobs: 0, passed: 0, plays: 0, sharedPlays: 0, jobsPerPlay: null, queueP50Ms: null, queueP90Ms: null, grants: 0, grantsCapped: 0, failures: {}, notRun: 0 } },
      // Studio refuses every play start: the jobs wait on it
      stuck: { phase: "starting", running: null,
        stuck: { kind: "refused", since: now - 6 * min, error: "Cannot start a new play: a previous one is still in progress", tries: 11 },
        jobs: [
          { id: "j1", name: "pets: hatch three eggs", client: { name: "Claude (Anime Astral)" }, root: "E:\\worktrees\\AnimeAstral\\t3-pets", waitedMs: 6.2 * min, stuck: { since: now - 6 * min, last: "Studio refused the play" } },
          { id: "j2", name: "trade: accept with empty inventory", client: { name: "Codex (Quack Share)" }, root: "E:\\worktrees\\AnimeAstral\\t3-trade", waitedMs: 4 * min, stuck: { since: now - 4 * min, last: "Studio refused the play" } },
        ] },
      // A play Quack did not start (a Local Server test), and the queue's own tests hold Studio
      foreign: { phase: "waiting",
        holder: { client: { id: "queue" }, runner: true, heldMs: 3 * min, idleMs: 8_000, tool: "studio-test" },
        stuck: { kind: "foreign-play", since: now - 2 * min, error: "a play Quack did not start is up", tries: 4 },
        running: null,
        jobs: [{ id: "j2", name: "trade: accept with empty inventory", client: { name: "Codex (Quack Share)" }, root: "E:\\worktrees\\AnimeAstral\\t3-trade", waitedMs: 2.5 * min, stuck: { since: now - 2 * min, last: "a play Quack did not start is up" } }] },
      // Everything at once: a publish riding, the cap, an infra try, a play held, a rush, the not-run
      busy: {
        cap: { active: true, clientId: "t3-a1" },
        publish: {
          current: { client: { name: "Claude (Anime Astral)" }, ms: 40_000, head: "4f1c2a9be0", riders: [{}, {}] },
          last: { version: 812, client: { name: "Codex (Quack Share)" }, at: now - 55 * min, covered: [{}] },
        },
        waiters: [
          { client: { id: "t3-c3", name: "Claude (Quack)" }, task: "hotfix: shop prices", level: "high", effectiveLevel: "high", holdMin: 3, waitedMs: 20_000, rush: true },
          { client: { id: "t3-b2", name: "Codex (Quack Share)" }, task: "publish after the trade fix", level: "normal", effectiveLevel: "normal", holdMin: 2, waitedMs: 70_000, rush: false, publish: { commit: "a83d02c71f" } },
          { client: { id: "t3-d4", name: "Claude (Anime Astral, guilds)" }, task: "guild raid with four players, the boss's second phase", level: "low", effectiveLevel: "normal", holdMin: 10, waitedMs: 11 * min, rush: false, exclusive: true },
        ],
        jobs: [
          { id: "j3", name: "quests: daily reset at midnight", client: { name: "Claude (Quack)" }, root: "E:\\worktrees\\AnimeAstral\\t3-quests", waitedMs: 95_000, infra: { tries: 2, last: "the client never joined", retryInMs: 25_000 } },
          { id: "j1", name: "pets: hatch three eggs", client: { name: "Claude (Anime Astral)" }, root: "E:\\worktrees\\AnimeAstral\\t3-pets", waitedMs: 40_000 },
          { id: "j4", name: "trade: retry after a failed check", client: { name: "Codex (Quack Share)" }, root: "E:\\worktrees\\AnimeAstral\\t3-trade", waitedMs: 30_000, alone: true },
        ],
        running: { id: "j1", ms: 21_000 },
        play: { roots: ["E:\\worktrees\\AnimeAstral\\t3-pets", "E:\\worktrees\\AnimeAstral\\t3-trade"], since: now - 75_000, held: { client: "t3-b2", leftMs: 40_000 } },
        recent: [
          { name: "shop: buy with exact coins", client: { name: "Claude (Quack)" }, verdict: "infra", reason: "Studio refused the play 3 times", at: now - 9 * min },
          { name: "rebirth: costs scale", client: { name: "Claude (Anime Astral)" }, verdict: "pass", ms: 48_000, at: now - 22 * min },
          { name: "hud: windows open", client: { name: "Codex (Quack Share)" }, verdict: "fail", reason: "check: expected 9 windows, got 8", ms: 61_000, at: now - 40 * min },
        ],
        // An hour-long wait: the widest value a tile shows ("1 h 5 min")
        today: { jobs: 12, passed: 10, plays: 7, sharedPlays: 3, jobsPerPlay: 1.7, queueP50Ms: 65 * min, queueP90Ms: 130 * min, grants: 15, grantsCapped: 1, failures: { check: 1, infra: 2 }, notRun: 2 },
      },
    },
  };
})();
