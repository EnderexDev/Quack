// The second, quieter line of a new production error in a game's Analysis tab, apart from the DOM
// so a test can run it in node. It reads the fields the hub adds since Observability phase 2
// (src/auto/errorsWatch.ts): the version the error first appeared in (firstSeenPlaceVersion), an
// example session whose logs hold the error's text (example), and how the search for one went
// (exampleSearch). An older hub sends none of them, and then there is no line at all.

const PLATFORMS = { Phone: "platformPhone", Tablet: "platformTablet", Computer: "platformComputer", Console: "platformConsole", TV: "platformTV" };
const EXITS = { Crashed: "exitCrashed", Ended: "exitEnded", Active: "exitActive" };
/** How much of a session id the line shows; the whole id is the title and what a click copies */
export const SESSION_ID_SHOWN = 8;

const version = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** "Phone/Android", the platform translated, an unknown system left out; null with neither */
function device(example, t) {
  const platform = text(example.platform);
  const os = text(example.os);
  const parts = [platform ? (PLATFORMS[platform] ? t(PLATFORMS[platform]) : platform) : null, os && os !== "Unknown" ? (os === "OSX" ? "macOS" : os) : null].filter(Boolean);
  return parts.length ? parts.join("/") : null;
}

/**
 * The line's pieces in order, each `{ text, title?, copy? }` (`copy`: a click copies it), or null
 * when there is nothing to say. `t` and `tn` are i18n.js's.
 */
export function errorSubline(e, t, tn) {
  const first = version(e?.firstSeenPlaceVersion);
  const parts = [];
  if (first !== null) parts.push({ text: t("errorsFirstVersion", { v: first }) });
  const example = e?.example && typeof e.example === "object" && text(e.example.sessionId) ? e.example : null;
  const search = e?.exampleSearch && typeof e.exampleSearch === "object" ? e.exampleSearch : null;
  if (example) {
    const line = text(example.line);
    parts.push({ text: t("errorsExample"), title: line ?? undefined });
    const what = device(example, t);
    if (what) parts.push({ text: what });
    // The session's own version, unless the first version above already says it
    const own = version(example.placeVersion);
    if (own !== null && own !== first) parts.push({ text: `v${own}` });
    const exit = text(example.exitReason);
    if (exit) parts.push({ text: EXITS[exit] ? t(EXITS[exit]) : exit });
    const id = text(example.sessionId);
    parts.push({ text: id.slice(0, SESSION_ID_SHOWN), title: id, copy: id });
  } else if (search) {
    const read = Number.isFinite(search.sessionsRead) && search.sessionsRead > 0 ? Math.floor(search.sessionsRead) : 0;
    // A server error gets no example in this phase: its version alone
    if (search.done === "gaveUp" || search.done === "noText") parts.push({ text: tn("errorsExampleNone", read) });
    else if (!search.done) parts.push({ text: tn("errorsExampleLooking", read) });
  }
  return parts.length ? parts : null;
}

/**
 * The tabs of a game's production errors (linked games, Spec section 3, 16/12/26): from the hub's
 * `games` (the place's own universe first, then each linked game), each `{ universe, label, count,
 * own }`, `universe` null for the own one (the hub's default). None while the game links no other:
 * one tab says nothing. An older hub sends no `games`, and there are none either.
 */
export function errorTabs(view) {
  const games = Array.isArray(view?.games) ? view.games.filter((g) => g && typeof g === "object") : [];
  if (games.length < 2) return [];
  return games.map((g) => ({
    universe: g.own ? null : text(g.universeId),
    label: text(g.name) ?? (text(g.placeId) ? `Place ${g.placeId}` : "?"),
    count: Number.isFinite(g.newErrors) && g.newErrors > 0 ? Math.floor(g.newErrors) : 0,
    own: !!g.own,
  })).filter((tab) => tab.own || tab.universe);
}

/** The linked games a game shows the errors of, for the list under the field: `{ universe, name }` */
export function linkedGamesOf(view) {
  return errorTabs(view).filter((tab) => !tab.own).map((tab) => ({ universe: tab.universe, name: tab.label }));
}

/**
 * How many new production errors a game has over every universe it shows (its own and each linked
 * game), the number the rail's count adds to the findings (src/auto/errorsWatch.ts summary): the
 * sum of the hub's `games`, which lists every universe whatever tab is shown. An older hub sends
 * no `games`, and then the one list it sends (`fresh`) is the whole count
 */
export function newErrorsCount(view) {
  const games = Array.isArray(view?.games) ? view.games.filter((g) => g && typeof g === "object") : [];
  if (games.length) return games.reduce((sum, g) => sum + (Number.isFinite(g.newErrors) && g.newErrors > 0 ? Math.floor(g.newErrors) : 0), 0);
  return Array.isArray(view?.fresh) ? view.fresh.length : 0;
}

/** The Analysis screen's three tabs, in order; the first is where it opens */
export const ANALYSIS_TABS = ["findings", "errors", "auto"];

/** The tab to show: the one picked earlier in this window, or Findings */
export function analysisTabOf(picked) {
  return ANALYSIS_TABS.includes(picked) ? picked : ANALYSIS_TABS[0];
}
