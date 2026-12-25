// window.__TAURI__ for the UI harness: each command and hub path the windows use answers with
// the example data of fixtures.js, so app/ui runs in a plain browser with no app, no hub and no
// Studio. An unknown command or path rejects loudly. Classic script, loaded before the modules.
//
// The page's URL picks the state: ?flavor=dev (the badge and the Dev tag), &lang=pt, &update=1.0.41 (an update
// ready), &rule=1 (the rule notice), &hubOld=1 (an outdated hub), &offline=1 (no hub),
// &paused=1, &aiChoose=1 (the two banners over a game), &refused=1 (a Studio turned away),
// &noGames=1, &onboarding=1 (a first run: no game, the tour never finished), &approval=1 (a write waiting for the user), &choice=folder|setup (a connection
// waiting for a choice), &unfocused=1 (the window shown without the focus: body.idle),
// &errors=examples (Anime Astral Copy's production errors: one of each shape, fixtures.js),
// &place=<id> and &view=<view> (the screen opened first, through the app's own "navigate"),
// &gameOffline=1 (Roblox unreachable: every /api/game-info answers offline),
// &linked=1 (Anime Astral Copy also shows the official game's production errors, in a tab).
// The connect checklist and the reopen notice (app/ui/connect.js): &plugin=none (no plugin in
// Studio's Plugins folder) or &plugin=<stamp> (the one there; 1.0.38 otherwise, which the
// connected example Studio runs), &studio=old|current (with &noGames=1: a Studio of a place not
// registered retrying, on an older plugin or the installed one), &oldPlugin=1 (the connected
// Studio runs 1.0.31), &noStamp=1 (it runs a plugin too old to say its stamp: null).
// Sessions with no studioPlugin key stand for a hub too old to say: no notice.
// &freshPlugin=1: the app just installed the plugin there (settings pluginChanged, main.rs
// install_plugin), so the reopen step and notice ask even with no Studio seen; &noStudio=1: no
// Studio connected to any game.
// &oldHubApis=1: the hub left running by the previous install (before game info and linked games):
// /api/state lists neither capability, /api/game-info and /api/production-errors/link answer its
// 404 "not found", and /api/registry takes only a bare place id (hub.ts before 5bd8223). Its
// build is not the app's, so the Restart hub bar shows over the screens.
(() => {
  const params = new URLSearchParams(location.search);
  const F = window.__QUACK_FIXTURES;
  const problems = [];
  const listeners = new Map();
  const settings = { hubPort: 3826, language: params.get("lang") === "pt" ? "pt" : "en", notify: true, ruleSeen: params.get("rule") ? "0f00ba11" : F.rule.version, editor: null, aiTargets: ["claude"], onboarded: !params.get("onboarding"),
    ...(params.get("freshPlugin") ? { pluginChanged: params.get("plugin") ?? "1.0.38", pluginChangedAt: Date.now() - 60_000 } : {}) };
  const state = F.state;
  const now = Date.now();
  if (params.get("paused")) state.paused = true;
  if (params.get("errors") === "examples") F.productionErrors = F.productionErrorsExamples;
  // The games each place links for its production errors (src/auto/linkedGames.ts): none unless &linked=1
  const linkedErrors = params.get("linked") ? F.linkedErrors : {};
  // The badge counts the linked games' new errors too (errorsWatch summary())
  if (params.get("linked")) for (const p of state.places) p.newErrors = (p.newErrors ?? 0) + (F.linkedErrors[p.placeId] ?? []).reduce((n, g) => n + g.view.fresh.length, 0);
  if (params.get("aiChoose")) state.ai = { state: "choose" };
  if (params.get("refused")) state.refused = [{ placeId: "77001234567890", placeName: "Obby Rush", at: now - 60_000 }];
  // The first-run tour: never finished, and no game yet (onboarding.js onboardingDue)
  if (params.get("noGames") || params.get("onboarding")) {
    state.places = [];
    state.sessions = [];
  }
  // A refused Studio counts while it retries: its time is always now (connect.js STUDIO_FRESH_MS)
  if (params.get("studio")) {
    const refusal = { placeId: "55501234567890", placeName: "Tower Tycoon", why: "place 55501234567890 is not registered with the hub", plugin: params.get("studio") === "old" ? "1.0.31" : "1.0.38" };
    Object.defineProperty(refusal, "at", { get: () => Date.now(), enumerable: true });
    state.refused = [refusal];
  }
  if (params.get("noStudio")) for (const s of state.sessions) s.studioConnected = false;
  if (params.get("oldPlugin") && state.sessions[0]) state.sessions[0].studioPlugin = "1.0.31";
  if (params.get("noStamp") && state.sessions[0]) state.sessions[0].studioPlugin = null;
  if (params.get("choice") === "folder") {
    state.pending = [{ id: "c1", kind: "folderInUse", placeId: "138530444532741", placeName: "PA", folder: "E:\\Dev\\AnimeAstralCopy", other: { kind: "studio" }, since: now - 5000, lastSeen: now }];
  } else if (params.get("choice") === "setup") {
    state.pending = [{ id: "c2", kind: "setup", placeId: "55501234567890", placeName: "Tower Tycoon", since: now - 5000, lastSeen: now }];
  }
  const approvals = params.get("approval")
    ? [{ id: "a1", title: "DataStore: set PlayerData/Player_48210377 in Anime Astral", text: "Universe 7012345678 (Anime Astral)\nStore PlayerData, key Player_48210377\n\nNew value (412 bytes):\n{\n  \"Coins\": 125000,\n  \"Rebirths\": 7,\n  \"Pets\": [\"Golden Dragon\", \"Neon Cat\"]\n}\n\nAsked by: Claude (Anime Astral), tool datastore", expiresAt: now + 4.5 * 60_000 }]
    : [];

  // The page's start, in ms from this script: each listen, each event and its listener count
  // (capture.mjs prints it on a shot that is never ready)
  const timeline = [];
  // The app has had its first hub-state (the screen to open waits for it, below)
  let stateDelivered = false;
  const mark = (what) => timeline.push(`${what}@${Math.round(performance.now())}`);
  const emit = (event, payload) => {
    if (event === "navigate" || event === "hub-state") mark(`${event}>${listeners.get(event)?.size ?? 0}`);
    for (const fn of listeners.get(event) ?? []) fn({ event, payload });
  };
  const hubState = () => (params.get("offline")
    ? { online: false, error: "the hub is not answering" }
    : { online: true, state, approvals, approvalsAnswerable: true });

  // As src/cloud/gameInfo.ts parsePlaceRef, for the harness's answers: an id or a roblox.com game link
  const placeRef = (text) => {
    const value = String(text ?? "").trim();
    const id = /^\d+$/.test(value) ? value : value.match(/^(?:https?:\/\/)?(?:www\.|web\.|m\.)?roblox\.com\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?games\/(\d+)(?:[/?#]|$)/i)?.[1];
    return id && !/^0+$/.test(id) ? id.replace(/^0+/, "") : null;
  };

  // As src/hub/hub.ts otherPlacesOf, by the registered folders (no stamps here)
  const folderOthers = (folder, placeId) => state.places.filter((p) => p.placeId !== placeId && p.folder.toLowerCase() === String(folder).toLowerCase())
    .map((p) => ({ placeId: p.placeId, name: p.name }));

  function hubGet(path) {
    const url = new URL(path, "http://hub");
    const placeId = url.searchParams.get("placeId");
    switch (url.pathname) {
      case "/api/log": {
        // As src/hub/api.ts readLogChunk: no `from` reads it all, `from` reads on from there (a
        // `from` past the end starts over with reset). The log never grows, so the view stays put
        const text = F.logs[placeId] ?? "";
        const raw = url.searchParams.get("from");
        const from = raw === null ? undefined : Number(raw);
        if (from === undefined || from > text.length) return { text, next: text.length, reset: from !== undefined };
        return { text: text.slice(from), next: text.length, reset: false };
      }
      case "/api/merges": return F.merges[placeId] ?? { today: 0, conflicts: [], entries: [] };
      case "/api/conflict": return F.conflict;
      case "/api/analysis": return placeId === "122779716334700" ? F.analysis : { state: "on", at: Date.now() - 300_000, ms: 300, scripts: 211, findings: [] };
      case "/api/production-errors": {
        // As src/auto/errorsWatch.ts view(): `universe` picks a linked game's errors, and every
        // answer lists the place's universes for the tabs (its own first)
        const own = placeId === "122779716334700" ? F.productionErrors : { state: "on", checkedAt: Date.now() - 600_000, fresh: [] };
        const linked = linkedErrors[placeId] ?? [];
        const games = [{ placeId, name: placeOf(placeId)?.name ?? placeId, own: true, state: own.state, newErrors: own.fresh.length },
          ...linked.map((g) => ({ placeId: g.placeId, universeId: g.universeId, name: g.name, own: false, state: g.view.state, newErrors: g.view.fresh.length }))];
        const universe = url.searchParams.get("universe");
        if (!universe) return { ...own, game: { placeId, name: games[0].name, own: true }, games };
        const g = linked.find((x) => x.universeId === universe);
        if (!g) throw new Error(`place ${placeId} does not watch the errors of universe ${universe}`);
        return { ...g.view, game: { placeId: g.placeId, name: g.name, own: false }, games };
      }
      case "/api/automation": return F.automation;
      case "/api/cloud-policy": return F.cloudPolicy;
      case "/api/queue": return F.queue;
      case "/api/queue/settings": return { settings: F.queueSettings };
      case "/api/ai": return F.ai;
      case "/api/game-info": {
        const id = placeRef(placeId);
        if (!id) throw new Error("placeId must be a place id or a roblox.com game link");
        if (params.get("gameOffline")) return { placeId: id, state: "offline" };
        return F.gameInfo[id] ?? { placeId: id, state: "unknown" };
      }
      case "/api/folder-place": return { others: folderOthers(url.searchParams.get("folder"), placeRef(placeId)) };
      case "/api/setup-candidates": return { existing: [], folderName: url.searchParams.get("name") ?? "Game" };
      default: throw new Error(`harness: no answer for GET ${url.pathname}`);
    }
  }

  // The hub's state as the app's poll would carry it after a write
  const pushState = () => setTimeout(() => emit("hub-state", hubState()), 0);
  const placeOf = (placeId) => state.places.find((p) => p.placeId === placeId);

  /** Each write changes the example data the way the hub would, so the view redraws with it */
  function hubPost(path, body) {
    switch (path) {
      case "/api/pause":
        state.paused = !!body.paused;
        break;
      case "/api/conflict/resolve": {
        const merges = F.merges[body.placeId];
        if (merges) {
          merges.conflicts = merges.conflicts.filter((c) => c.agentVersion !== body.id);
          for (const entry of merges.entries) if (entry.agentVersion === body.id) entry.resolved = true;
        }
        const place = placeOf(body.placeId);
        if (place) place.conflicts = merges?.conflicts.length ?? 0;
        break;
      }
      case "/api/production-errors/dismiss": {
        const g = body.universe ? (linkedErrors[body.placeId] ?? []).find((x) => x.universeId === body.universe) : null;
        if (g) g.view.fresh = [];
        else if (body.placeId === "122779716334700") F.productionErrors.fresh = [];
        if (placeOf(body.placeId)) placeOf(body.placeId).newErrors = (linkedErrors[body.placeId] ?? []).reduce((n, x) => n + x.view.fresh.length, body.placeId === "122779716334700" ? F.productionErrors.fresh.length : 0);
        break;
      }
      case "/api/production-errors/link": {
        // As src/hub/hub.ts linkGame: an id or a link Roblox knows, not the game's own, not twice
        const id = placeRef(body.game);
        if (!id) throw new Error("game must be a place id or a roblox.com game link");
        const info = F.gameInfo[id];
        if (!info) throw new Error(`Roblox knows no place ${id}`);
        const list = (linkedErrors[body.placeId] ??= []);
        if (info.universeId === F.gameInfo[body.placeId]?.universeId) throw new Error("that is this game's own experience: its errors are already here");
        if (list.some((g) => g.universeId === info.universeId)) throw new Error(`${info.name} is already linked`);
        list.push({ placeId: id, universeId: info.universeId, name: info.name, view: { state: "waiting", fresh: [], universeId: info.universeId } });
        return { games: list.map((g) => ({ placeId: g.placeId, universeId: g.universeId, name: g.name, own: false })) };
      }
      case "/api/production-errors/unlink": {
        const list = linkedErrors[body.placeId] ?? [];
        linkedErrors[body.placeId] = list.filter((g) => g.universeId !== body.universe);
        break;
      }
      case "/api/production-errors/check":
        if (body.placeId === "122779716334700") F.productionErrors.checkedAt = Date.now();
        break;
      case "/api/analysis/run":
        F.analysis.at = Date.now();
        break;
      case "/api/rename": {
        const name = String(body.name ?? "").trim();
        if (!name) throw new Error("name must not be empty");
        const place = state.places.find((p) => p.placeId === body.placeId);
        if (!place) throw new Error(`place ${body.placeId} is not registered`);
        place.name = name;
        for (const s of state.sessions) if (s.placeId === body.placeId) s.name = name;
        break;
      }
      case "/api/unregister":
        state.places = state.places.filter((p) => p.placeId !== body.placeId);
        state.sessions = state.sessions.filter((s) => s.placeId !== body.placeId);
        break;
      case "/api/registry": {
        const id = placeRef(body.placeId);
        if (!id || !body.folder) throw new Error("placeId and folder are required");
        const others = folderOthers(body.folder, id);
        if (others.length && !body.move) throw new Error(`${body.folder} holds the files of another place`);
        state.places = [...state.places.filter((p) => p.placeId !== id && !others.some((o) => o.placeId === p.placeId)), { placeId: id, name: body.name, folder: body.folder, today: 0, conflicts: 0 }];
        state.pending = state.pending.filter((c) => c.placeId !== id);
        break;
      }
      case "/api/choice":
        state.pending = state.pending.filter((c) => c.id !== body.id);
        break;
      case "/api/automation": {
        const s = F.automation.settings;
        if (body.global) Object.assign(s.global, body.global);
        if (body.placeId) {
          s.places[body.placeId] = { ...s.places[body.placeId] };
          for (const [k, v] of Object.entries(body.values ?? {})) {
            if (v === null) delete s.places[body.placeId][k];
            else s.places[body.placeId][k] = v;
          }
        }
        for (const p of state.places) F.automation.effective[p.placeId] = { ...s.global, ...s.places[p.placeId] };
        break;
      }
      case "/api/ai":
        Object.assign(F.ai.settings, body);
        F.ai.effective = F.ai.settings.ai ? { state: "on", provider: F.ai.settings.provider ?? "claude" } : { state: "off" };
        state.ai = F.ai.effective;
        break;
      case "/api/queue/settings":
        Object.assign(F.queueSettings, body.settings);
        break;
      case "/api/queue/force-release":
        F.queue.holder = null;
        break;
      case "/api/queue/unstick":
        F.queue.stuck = null;
        break;
      default: throw new Error(`harness: no answer for POST ${path}`);
    }
    pushState();
    return { ok: true };
  }

  const commands = {
    app_info: () => ({ version: "1.0.40", build: params.get("hubOld") || params.get("oldHubApis") ? "newer01" : state.build, flavor: params.get("flavor") === "dev" ? "dev" : "official" }),
    update_status: () => ({ ready: params.get("update") || null }),
    check_update: () => ({ ready: null }),
    install_update: () => { throw new Error("harness: installing is the app's"); },
    ai_rule: () => F.rule,
    ai_clients: () => F.aiClients,
    get_settings: () => ({ ...settings }),
    // As main.rs set_settings: a field left out or null is not changed; editor "" goes back to
    // the one used last (stored as null)
    set_settings: (args) => {
      for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null && k !== "pluginLoaded") settings[k] = k === "editor" && v === "" ? null : v;
      // pluginLoaded: a Studio runs the installed plugin, the reopen ask is over
      if (args.pluginLoaded === true) {
        delete settings.pluginChanged;
        delete settings.pluginChangedAt;
      }
      setTimeout(() => emit("settings", { ...settings }), 0);
      return { ...settings };
    },
    get_autostart: () => true,
    set_autostart: ({ enabled }) => enabled,
    editors: () => F.editors,
    open_path: () => null,
    open_game: ({ placeId }) => {
      if (!/^\d+$/.test(String(placeId))) throw new Error("not a place id");
      return null;
    },
    pick_folder: () => null,
    project_roots: () => ["E:\\Dev"],
    make_folder: () => null,
    plugin_version: () => (params.get("plugin") === "none" ? null : params.get("plugin") ?? "1.0.38"),
    read_daemon_config: () => F.daemonConfig,
    cloud_settings: () => F.cloud,
    cloud_policy_save: ({ policy }) => ({ ...F.cloudPolicy, policy, state: "saved", savedAt: new Date().toISOString() }),
    restart_hub: () => null,
    // The hub drops an answered write from its list; the next state no longer carries it
    approval_answer: ({ id }) => {
      const at = approvals.findIndex((a) => a.id === id);
      if (at < 0) throw new Error("no such approval");
      approvals.splice(at, 1);
      pushState();
      return { ok: true };
    },
    show_main: () => null,
    tray_fit: () => null,
    hide_window: () => null,
    quit: () => null,
    hub_get: ({ path }) => hubGet(path),
    hub_post: ({ path, body }) => hubPost(path, body),
    get_hub_state: () => null,
  };

  // Always a Promise, as Tauri's invoke: callers chain .catch on it
  const invoke = (command, args = {}) => new Promise((resolve, reject) => {
    const fn = commands[command];
    if (!fn) {
      problems.push(`unknown command ${command}`);
      return reject(new Error(`harness: unknown command ${command}`));
    }
    try {
      // An answer held back (&hold=, below) is a promise: it never settles, as a slow hub
      const out = fn(args);
      resolve(out instanceof Promise ? out : structuredClone(out));
    } catch (error) {
      if (String(error.message).startsWith("harness: no answer")) problems.push(error.message);
      reject(error.message);
    }
  });

  const listen = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    if (event === "navigate" || event === "hub-state") mark(`listen:${event}`);
    // The app polls the hub every second; here the state arrives once, as soon as it is listened to
    if (event === "hub-state") setTimeout(() => {
      mark("hub-state>first");
      fn({ event, payload: hubState() });
      stateDelivered = true;
    }, 0);
    return Promise.resolve(() => listeners.get(event)?.delete(fn));
  };

  // A window that is shown (pollers run, idle.js) and focused (animations play) unless &unfocused=1.
  // The title bar's buttons (windowcontrols.js) act on this one: a maximise toggles its state and
  // tells the resize listeners, as Tauri's tauri://resize does; each call is recorded in
  // __harness.windowCalls. A minimise or close changes nothing shown (the page stays captured).
  const windowCalls = [];
  const resized = new Set();
  const winState = { maximized: false, slowNextRead: 0 };
  const resize = () => setTimeout(() => resized.forEach((fn) => fn({ event: "tauri://resize", payload: { width: innerWidth, height: innerHeight } })), 0);
  const win = {
    isFocused: async () => !params.get("unfocused"),
    isVisible: async () => true,
    isMinimized: async () => false,
    // The state when asked; winState.slowNextRead (ms) holds the next answer back, so a shot can
    // make two answers arrive out of order
    isMaximized: async () => {
      const answer = winState.maximized;
      const wait = winState.slowNextRead;
      winState.slowNextRead = 0;
      if (wait) await new Promise((r) => setTimeout(r, wait));
      return answer;
    },
    isFullscreen: async () => false,
    onFocusChanged: async () => () => {},
    onResized: async (fn) => (resized.add(fn), () => resized.delete(fn)),
    minimize: async () => void windowCalls.push("minimize"),
    toggleMaximize: async () => {
      windowCalls.push("toggleMaximize");
      winState.maximized = !winState.maximized;
      resize();
    },
    close: async () => void windowCalls.push("close"),
  };

  window.__TAURI__ = { core: { invoke }, event: { listen }, window: { getCurrentWindow: () => win } };

  // What the capture script drives and reads
  window.__harness = {
    problems,
    timeline,
    go: (view, placeId, id) => emit("navigate", { view, placeId: placeId ?? null, id: id ?? null }),
    emit,
    windowCalls,
    winState,
    winResize: () => resize(),
  };
  if (params.get("view") || params.get("place")) {
    // Once main.js listens to "navigate" (its last await) AND has had its first hub-state: a
    // navigate before that state is undone by it (main.js onState opens Output while no game is
    // chosen; caught under load 04/12/26: navigate at 45 ms, the state at 49 ms, the page left on
    // Output). No give-up: one sent with no listener was lost, and a page that never gets here
    // fails its shot (capture.mjs waits for `navigated`)
    const tick = setInterval(() => {
      if (listeners.get("navigate")?.size && stateDelivered) {
        clearInterval(tick);
        window.__harness.go(params.get("view") ?? "output", params.get("place"), params.get("id"));
        window.__harness.navigated = true;
      }
    }, 20);
  }

  // Merges and Conflict while the hub is slow or failing: &hold=<path> never answers that GET (the
  // screen as it loads), &fail=<path> answers it with an error (/api/merges, /api/conflict)
  if (params.get("hold") || params.get("fail")) {
    const get = commands.hub_get;
    commands.hub_get = (args) => {
      const at = new URL(String(args.path), "http://hub").pathname;
      if (at === params.get("hold")) return new Promise(() => {});
      if (at === params.get("fail")) throw new Error(`the hub did not answer ${at}`);
      return get(args);
    };
  }

  // The Queue and Folder states: &queue=empty|stuck|foreign|busy (fixtures.js queueStates),
  // &queueError=1 (the hub answers no queue), &queueSlow=1 (no answer in the page's first 4 s),
  // &noFolder=1 (the open game has no folder)
  if (F.queueStates[params.get("queue")]) Object.assign(F.queue, F.queueStates[params.get("queue")]);
  if (params.get("queueError")) {
    const get = commands.hub_get;
    commands.hub_get = (args) => {
      if (String(args.path).startsWith("/api/queue?")) throw new Error("the hub did not answer /api/queue");
      return get(args);
    };
  }
  if (params.get("queueSlow")) {
    // Every answer asked in the page's first 4 s comes at 4 s (the view may draw twice on load)
    const core = window.__TAURI__.core;
    const real = core.invoke;
    const at = Date.now() + 4000;
    core.invoke = (command, args = {}) => (command === "hub_get" && String(args.path).startsWith("/api/queue?") && Date.now() < at
      ? new Promise((r) => setTimeout(r, at - Date.now())).then(() => real(command, args))
      : real(command, args));
  }
  if (params.get("noFolder")) state.places[0].folder = "";

  // Dialogs, menu, toast and tray: more states. &choice=studio (a second Studio wants a place),
  // &setupExisting=1 (three folders already stamped with the place), &picked=<path> (the folder
  // picker's answer), &approvalLong=1 (a long write), &aiMany=1 (ten AI folders), &manyPlaces=1
  // (nine games).
  // __harness.hubState() is the state the next poll would carry.
  if (params.get("choice") === "studio") {
    state.pending = [{ id: "c3", kind: "studioInUse", placeId: "122779716334700", placeName: "Anime Astral Copy", folder: "E:\\Dev\\AnimeAstralCopy", other: { kind: "studio" }, since: now - 5000, lastSeen: now }];
  }
  if (params.get("approvalLong") && approvals.length) {
    const players = Array.from({ length: 40 }, (_, i) => `    "Player_${48210377 + i}": { "Coins": ${125000 + i * 1000}, "Rebirths": ${i % 9} }`).join(",\n");
    approvals[0] = { ...approvals[0], title: "DataStore: set 40 entries of PlayerData in Anime Astral, the published experience, for the rebalance of rebirth costs", text: `Universe 7012345678 (Anime Astral)\nStore PlayerData, 40 keys\n\nNew values:\n{\n${players}\n}\n\nAsked by: Claude (Anime Astral), tool datastore` };
  }
  // &aiMany=1: Connect to AI with ten AI folders (account folders of T3 Code providers, ~/.claude-*),
  // one more not installed: the list is the part of the dialog that shrinks and scrolls
  if (params.get("aiMany")) {
    const accounts = ["segunda", "proxy", "work", "t3-claude", "t3-review", "lab"].map((name, i) => ({
      id: `claude:${name}`, label: `Claude Code (${name})`, dir: `C:\\Users\\dev\\.claude-${name}`, installed: true, connected: i % 2 === 0 }));
    F.aiClients = { clients: [...F.aiClients.clients, ...accounts,
      { id: "codex:work", label: "Codex (work)", dir: "C:\\Users\\dev\\.codex-work", installed: false, connected: false }] };
  }
  if (params.get("manyPlaces")) {
    const more = ["Speed Run", "Tower Tycoon", "Pet Sim Lab", "Racing Test", "Map Builder", "Anime Legacy Copy"];
    more.forEach((name, i) => state.places.push({ placeId: String(70001234567890 + i), name, folder: `E:\\Dev\\${name.replace(/ /g, "")}`, today: 0, conflicts: i === 2 ? 2 : 0 }));
    state.sessions.push({ placeId: "70001234567891", name: "Tower Tycoon", folder: "E:\\Dev\\TowerTycoon", daemonPid: 21002, daemonPort: 51990, studioConnected: true, studioSince: now - 5 * 60_000, daemonSince: now - 6 * 60_000, instances: 4210, scripts: 88, studioPlugin: "1.0.38" });
  }
  const getAnswer = commands.hub_get;
  commands.hub_get = (args) => {
    const url = new URL(args.path, "http://hub");
    if (url.pathname === "/api/setup-candidates" && params.get("setupExisting")) {
      return { existing: ["E:\\Dev\\TowerTycoon", "E:\\Games\\Tower Tycoon (old)", "D:\\Backup\\TowerTycoon"], folderName: url.searchParams.get("name") ?? "Game" };
    }
    return getAnswer(args);
  };
  if (params.get("picked")) commands.pick_folder = () => params.get("picked");
  if (params.get("oldHubApis")) {
    state.capabilities = state.capabilities.filter((c) => c !== "game-info" && c !== "linked-errors");
    const get = commands.hub_get;
    commands.hub_get = (args) => {
      if (["/api/game-info", "/api/folder-place"].includes(new URL(args.path, "http://hub").pathname)) throw new Error("not found");
      return get(args);
    };
    const post = commands.hub_post;
    commands.hub_post = (args) => {
      if (args.path === "/api/production-errors/link") throw new Error("not found");
      if (args.path === "/api/registry" && !/^\d+$/.test(String(args.body?.placeId ?? ""))) throw new Error("placeId must be a place id");
      return post(args);
    };
  }
  window.__harness.hubState = hubState;
  // Each event a fresh copy, as the app's Rust side sends it: the tray compares the new state
  // with the last one, and the same object mutated in place read as no change
  const listenShared = window.__TAURI__.event.listen;
  window.__TAURI__.event.listen = (event, fn) => listenShared(event, (e) => fn(structuredClone(e)));
})();

// Every command the windows invoke, in order, as { command, args }, for a shot's check to read (the
// dialogs, Merges, Conflict, Analysis and Settings shots): which side a resolve sent, which file a
// finding opened, what a dialog answered. The commands still answer from the example data above;
// this only records. Wrapped before the page's modules read window.__TAURI__.core.invoke
(() => {
  const core = window.__TAURI__.core;
  const real = core.invoke;
  const calls = [];
  window.__harness.calls = calls;
  core.invoke = (command, args = {}) => {
    calls.push({ command, args: structuredClone(args) });
    return real(command, args);
  };
})();

// &ai=none|both|unknown: the AI merge card with no AI on this computer, with both and no choice
// yet, or with a hub that could not check (its answer is empty)
(() => {
  const which = new URLSearchParams(location.search).get("ai");
  const F = window.__QUACK_FIXTURES;
  if (which === "unknown") F.ai = null;
  if (which === "none") {
    F.ai = { detected: { claude: { installed: false, loggedIn: false, models: [] }, codex: { installed: true, loggedIn: false, models: [] } }, usable: [], settings: { ai: false }, effective: { state: "off" }, file: F.ai.file };
  }
  if (which === "both") {
    F.ai = { detected: { claude: { installed: true, loggedIn: true, models: ["sonnet", "opus"] }, codex: { installed: true, loggedIn: true, models: ["gpt-5.5"] } }, usable: ["claude", "codex"], settings: { ai: true }, effective: { state: "choose" }, file: F.ai.file };
  }
})();

// &ai=nomodel: Claude in use with its model list but no model saved or detected; &qsOld=1: an
// older hub that sends one number for infraWaitSec instead of a list
(() => {
  const params = new URLSearchParams(location.search);
  const F = window.__QUACK_FIXTURES;
  if (params.get("ai") === "nomodel") {
    delete F.ai.settings.model;
    delete F.ai.detected.claude.model;
  }
  if (params.get("qsOld")) F.queueSettings.infraWaitSec = 15;
})();

// Settings' other states: &setErrors=1 (the hub answers neither the Queue's settings nor the
// automation), &setSlow=1 (Open Cloud's file and the AI folders never answer: still reading).
// Wrapped over the recorder above, before the page's modules read the invoke
(() => {
  const params = new URLSearchParams(location.search);
  if (!params.get("setErrors") && !params.get("setSlow")) return;
  const core = window.__TAURI__.core;
  const real = core.invoke;
  core.invoke = (command, args = {}) => {
    const path = String(args.path ?? "");
    if (params.get("setErrors") && command === "hub_get" && (path.startsWith("/api/queue/settings") || path.startsWith("/api/automation"))) {
      return Promise.reject(`the hub did not answer ${path}`);
    }
    if (params.get("setSlow") && (command === "cloud_settings" || command === "ai_clients")) return new Promise(() => {});
    return real(command, args);
  };
})();
