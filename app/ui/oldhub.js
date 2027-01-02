// After an app update the hub of the previous install keeps running until Restart hub. Its
// /api/state lists what it can do (src/hub/hub.ts state() capabilities); what this app needs and
// that hub lacks is hidden or explained instead of failing. No DOM here, so the node tests run it
// as the page does (src/tests/app_oldhub.test.ts).

/** GET /api/game-info, and /api/registry taking a roblox.com link */
export const GAME_INFO = "game-info";
/** The production errors of linked games (/api/production-errors/link, unlink, ?universe=) */
export const LINKED_ERRORS = "linked-errors";
/** Settings' Cloud writes: GET and POST /api/cloud-policy (src/cloud/policy.ts) */
export const CLOUD_POLICY = "cloud-policy";

/**
 * True when the hub answered and does not list `capability`. No state yet (offline, loading) is
 * not "lacks": nothing asks for a restart before the hub has said what it is.
 */
export function hubLacks(state, capability) {
  if (!state || typeof state !== "object") return false;
  return !Array.isArray(state.capabilities) || !state.capabilities.includes(capability);
}

const ROBLOX_HOSTS = new Set(["roblox.com", "www.roblox.com", "web.roblox.com", "m.roblox.com"]);

/**
 * The place id in what the user typed or pasted, as src/cloud/gameInfo.ts parsePlaceRef reads it
 * (app_oldhub.test.ts runs both over the same cases): a bare id, or a roblox.com game link. null
 * when it is neither. Register sends this id, so a link registers against an older hub too, whose
 * /api/registry takes only an id.
 */
export function placeIdOf(text) {
  if (typeof text !== "string") return null;
  const value = text.trim();
  if (/^\d{1,20}$/.test(value)) return /^0+$/.test(value) ? null : value.replace(/^0+/, "");
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!ROBLOX_HOSTS.has(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  // A language segment first: /pt/games/..., /pt-br/games/...
  if (parts.length && /^[a-z]{2}(-[a-z]{2,4})?$/i.test(parts[0]) && parts[0].toLowerCase() !== "games") parts.shift();
  if (parts[0]?.toLowerCase() !== "games" || !/^\d{1,20}$/.test(parts[1] ?? "") || /^0+$/.test(parts[1])) return null;
  return parts[1].replace(/^0+/, "");
}

/** Each restart line's wording for when an app update waits (i18n.js, right after its own key) */
const UPDATE_LINES = { gameNeedsRestart: "gameNeedsUpdate", errorsLinkedNeedsRestart: "errorsLinkedNeedsUpdate", cpNeedsRestart: "cpNeedsUpdate" };

/**
 * A line asking for the restart that brings what the hub lacks, naming the button the window
 * shows. While an app update waits (`update`, main.js ui.update) the Restart hub bar is hidden
 * (renderUpdate) and Install and restart takes its place: installing restarts the hub with the
 * new version (main.rs install_update, then finish_update), so the line names that button.
 */
export function restartLine(key, update, t) {
  return update && UPDATE_LINES[key] ? t(UPDATE_LINES[key], { install: t("installUpdate") }) : t(key, { restart: t("restartHub") });
}
