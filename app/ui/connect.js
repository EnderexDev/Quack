// The first-run checklist (the empty screen) and the "reopen the place" notice: what each one
// shows, read from the hub's state and the plugin in Studio's Plugins folder, apart from the DOM
// so a test can run every state in node. main.js draws them (renderConnect, renderPluginNotice).
//
// The plugin says its stamp (the app version that last changed its code) in its handshake: the
// hub shows it on a connected session (studioPlugin), on a Studio it refused and on a Set up
// request (plugin). The installed one comes from the app (plugin_version, the same stamp read
// from the file). A Studio is only seen once its plugin talks to the hub, so "Studio open" and
// "place reopened" tick from the same facts. A stamp is a string, null when the plugin said none
// (never stamped, or older than the field), or absent when the hub or daemon cannot say (one
// older than the field, left running by the previous install): unknown, never counted as old.

/** The stamp a hub entry carries: undefined when the key is absent (unknown) */
const stampOf = (entry, key) => (entry && key in entry ? entry[key] ?? null : undefined);

/** A refused Studio counts as open while it keeps retrying (auto-connect retries every ~5 s) */
export const STUDIO_FRESH_MS = 20_000;

/** The steps in order, each with its title and how-to keys (i18n.js); hotHow replaces the how-to while the step is hot */
export const CONNECT_STEPS = [
  { id: "plugin", title: "ckPlugin", how: "ckPluginHow" },
  { id: "studio", title: "ckStudio", how: "ckStudioHow" },
  { id: "reopen", title: "ckReopen", how: "ckReopenHow", hotHow: "ckReopenHot", freshHow: "ckReopenFresh" },
  { id: "game", title: "ckGame", how: "ckGameHow" },
];

/**
 * Every Studio the hub has heard from lately, with the plugin stamp it said: connected sessions,
 * refused Studios still retrying, and connections waiting for a choice in the app
 */
export function studiosSeen(state, now = Date.now()) {
  if (!state) return [];
  const seen = [];
  for (const s of state.sessions ?? []) if (s.studioConnected) seen.push({ placeId: s.placeId, name: s.name, plugin: stampOf(s, "studioPlugin"), connected: true });
  for (const r of state.refused ?? []) if (now - (r.at ?? 0) < STUDIO_FRESH_MS) seen.push({ placeId: r.placeId, name: r.placeName, plugin: stampOf(r, "plugin"), connected: false });
  for (const p of state.pending ?? []) if (now - (p.lastSeen ?? p.since ?? 0) < STUDIO_FRESH_MS) seen.push({ placeId: p.placeId, name: p.placeName, plugin: stampOf(p, "plugin"), connected: false });
  return seen;
}

/**
 * The app just installed or updated the plugin (settings pluginChanged, written by main.rs
 * install_plugin) and that is still the plugin in Studio's Plugins folder: a Studio left open
 * from before runs the old one, or none, until its place is reopened. A stamp another install
 * has since replaced is over.
 */
export function freshPlugin(settings, installed) {
  return typeof installed === "string" && installed.length > 0 && settings?.pluginChanged === installed;
}

/**
 * A Studio is seen running the installed plugin: the "just installed" ask is over, and the app
 * clears it from its settings. This is its only end: with no Studio open at all it stays, worded
 * as an "if" (ckReopenFresh), until the first Studio opens on the new plugin. main.rs
 * clear_loaded_plugin applies this same rule from its poll loop, so it ends while the window is
 * hidden too; app/src-tauri/src/plugin_loaded_cases.json feeds both (keep them in step).
 */
export function pluginLoaded(state, installed, now = Date.now()) {
  return typeof installed === "string" && installed.length > 0 && studiosSeen(state, now).some((s) => s.plugin === installed);
}

/**
 * The checklist: each step done or not, and the reopen step "hot" when a Studio is seen running
 * another plugin than the installed one (the plugin was just installed or updated and the place
 * still has the old one), or when the plugin was just installed (`fresh`, freshPlugin) and no
 * Studio is seen yet: one open from before has not loaded it (the step then says so as an "if").
 * `installed` is the installed plugin's stamp, null when there is none, undefined while the app
 * has not said yet.
 */
export function connectChecklist(state, installed, now = Date.now(), fresh = false) {
  const studios = studiosSeen(state, now);
  const hasPlugin = typeof installed === "string" && installed.length > 0;
  // Every Studio whose plugin is known runs the installed one: one still on the old plugin keeps
  // the step open, whatever a second Studio runs. Only unknown ones (an older hub): not ticked,
  // not hot either
  const known = studios.filter((s) => s.plugin !== undefined);
  const behind = hasPlugin && known.some((s) => s.plugin !== installed);
  const current = hasPlugin && known.length > 0 && !behind;
  const done = {
    plugin: hasPlugin,
    studio: studios.length > 0,
    reopen: current,
    // Connected and through its first full sync (a big place takes seconds to send its snapshot)
    game: (state?.sessions ?? []).some((s) => s.studioConnected && s.syncedAt != null),
  };
  // Just installed with no Studio seen: one open from before may run no plugin at all, so it never
  // shows up. A Studio seen on an unknown plugin (an older hub) is neither ticked nor hot
  const waiting = fresh === true && hasPlugin && studios.length === 0;
  const hot = behind || waiting;
  // The Studio of a place not registered yet (the hub lists only those): the last step offers to
  // register that one. A place never saved to Roblox has no id to register
  const asking = (state?.refused ?? []).find((r) => now - (r.at ?? 0) < STUDIO_FRESH_MS && /^[1-9]\d*$/.test(String(r.placeId ?? "")));
  // Without its time: every retry of the Studio writes a new one, and the page draws again on any change here
  const { at: _at, ...unregistered } = asking ?? {};
  return {
    steps: CONNECT_STEPS.map((step) => ({ ...step, done: done[step.id], hot: step.id === "reopen" && hot,
      ...(step.freshHow && !behind && waiting ? { hotHow: step.freshHow } : {}) })),
    unregistered: asking ? unregistered : null,
  };
}

/**
 * The connected Studios that run another plugin than the installed one: the notice asks to
 * reopen those places. None while the installed plugin is unknown (a debug app installs none). A
 * plugin that says no stamp (null) is older than this field, so it counts as another one; a hub
 * that cannot say (no key) shows nothing.
 */
export function pluginBehind(state, installed) {
  if (typeof installed !== "string" || !installed) return [];
  return (state?.sessions ?? []).filter((s) => s.studioConnected && stampOf(s, "studioPlugin") !== undefined && s.studioPlugin !== installed)
    .map((s) => ({ placeId: s.placeId, name: s.name ?? s.placeId, plugin: s.studioPlugin ?? null }));
}

/**
 * The notice over a registered game while the plugin was just installed and no Studio is seen:
 * a place open in Studio from before must be reopened (the case of a game registered in
 * Settings, which never shows the checklist). Not shown while any Studio is seen: one on the old
 * plugin gets pluginBehind's notice, one on the installed plugin ends it, and one whose plugin
 * is unknown could not be cleared by a reopen.
 */
export function freshNotice(state, installed, fresh, now = Date.now()) {
  return fresh === true && typeof installed === "string" && installed.length > 0 && (state?.places ?? []).length > 0 && studiosSeen(state, now).length === 0;
}
