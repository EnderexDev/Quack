// Settings' "Add a game" card: what the hub's /api/game-info answered for the place id or link
// typed so far (src/cloud/gameInfo.ts), as text the form draws. No DOM here, so the node tests
// run it as the page does (src/tests/app_gamecard.test.ts).

import { restartLine } from "./oldhub.js";

/** The pause after the last key before Roblox is asked */
export const LOOKUP_DELAY_MS = 400;

/** The hub's 400 for text that is neither a place id nor a roblox.com game link */
const BAD_REF = /^placeId must be/;

/**
 * The card for one answer. `answer` is { info } (the hub's GameInfo) or { error } (the message of
 * a failed call) or { restart: true, update? } (the hub cannot look games up; `update` an app update waiting): { kind, title?, lines[],
 * icon? }, kind one of found, unknown, offline, bad, restart.
 */
export function cardView(answer, t) {
  // A hub left running by an older install has no /api/game-info (oldhub.js): the card says the
  // hub needs a restart, never that Roblox could not be reached
  if (answer?.restart) return { kind: "restart", lines: [restartLine("gameNeedsRestart", answer.update, t)] };
  if (answer?.error !== undefined) {
    return BAD_REF.test(String(answer.error)) ? { kind: "bad", lines: [t("gameBadRef")] } : { kind: "offline", lines: [t("gameOffline")] };
  }
  const info = answer?.info ?? {};
  if (info.state === "unknown") return { kind: "unknown", lines: [t("gameUnknown", { id: info.placeId })] };
  if (info.state !== "found") return { kind: "offline", lines: [t("gameOffline")] };
  const ids = `${t("placeId")} ${info.placeId} · ${t("gameUniverse", { id: info.universeId })}`;
  return {
    kind: "found",
    title: info.name || t("gameUnnamed", { id: info.placeId }),
    // A private game (a new user's unpublished place) says so next to its creator
    lines: [[info.creator?.name ? t("gameBy", { name: info.creator.name }) : null, info.private === true ? t("gamePrivate") : null].filter(Boolean).join(" · ") || null, ids].filter(Boolean),
    icon: typeof info.icon === "string" && info.icon.startsWith("data:image/") ? info.icon : null,
  };
}

/**
 * The Name field after an answer: the game's name when the user has not typed one (the field is
 * empty, or still holds the name filled in for an earlier id); null leaves the field alone.
 */
export function prefillName(current, filled, info) {
  if (info?.state !== "found" || !info.name) return null;
  const now = String(current ?? "").trim();
  if (now !== "" && now !== filled) return null;
  return now === info.name ? null : info.name;
}

/**
 * A debounced lookup: `run(text)` asks `fetchInfo` LOOKUP_DELAY_MS after the last call, and
 * `show` gets only the answer to the newest text (an older answer that lands later is dropped).
 * Empty text shows nothing at once. `timers` is the page's (tests pass their own).
 */
export function lookupRunner(fetchInfo, show, timers = globalThis) {
  let timer = null;
  let seq = 0;
  return function run(text) {
    const value = String(text ?? "").trim();
    const mine = ++seq;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    if (!value) {
      show(null);
      return;
    }
    show({ pending: true });
    timer = timers.setTimeout(async () => {
      timer = null;
      let answer;
      try {
        answer = { info: await fetchInfo(value) };
      } catch (error) {
        answer = { error: error?.message ?? String(error) };
      }
      if (mine === seq) show(answer);
    }, LOOKUP_DELAY_MS);
  };
}
