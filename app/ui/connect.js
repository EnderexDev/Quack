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
  { id: "reopen", title: "ckReopen", how: "ckReopenHow", hotHow: "ckReopenHot" },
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
 * The checklist: each step done or not, and the reopen step "hot" when a Studio is seen running
 * another plugin than the installed one (the plugin was just installed or updated and the place
 * still has the old one). `installed` is the installed plugin's stamp, null when there is none,
 * undefined while the app has not said yet.
 */
export function connectChecklist(state, installed, now = Date.now()) {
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
  const hot = behind;
  // The Studio of a place not registered yet (the hub lists only those): the last step offers to
  // register that one. A place never saved to Roblox has no id to register
  const unregistered = (state?.refused ?? []).find((r) => now - (r.at ?? 0) < STUDIO_FRESH_MS && /^[1-9]\d*$/.test(String(r.placeId ?? ""))) ?? null;
  return {
    steps: CONNECT_STEPS.map((step) => ({ ...step, done: done[step.id], hot: step.id === "reopen" && hot })),
    unregistered,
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
