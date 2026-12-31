/**
 * A Roblox game from a place id or a pasted roblox.com link, read through Roblox's public web
 * endpoints with no Open Cloud key: the place's universe, the game's name and creator, and its
 * icon. Settings' register form shows it as a card before Register, the registered list draws
 * the icon, and the production errors of other games resolve their universe with it.
 *
 * Endpoints as measured on 16/12/26:
 *   apis.roblox.com/universes/v1/places/<place>/universe -> { universeId } (null: no such place, still 200)
 *   games.roblox.com/v1/games?universeIds=<u> -> { data: [{ id, name, creator: { name, type } }] }
 *     (an unknown universe, and a private one, answers id 0 and "[TITLE UNAVAILABLE]")
 *   develop.roblox.com/v1/universes/<u> -> { id, name, privacyType: "Private" | "Public", creatorType, creatorName }
 *     (no key needed, private universes included; an unknown universe answers 400)
 *   thumbnails.roblox.com/v1/games/icons?universeIds=<u>&size=150x150&format=Png
 *     -> { data: [{ targetId, state: "Completed", imageUrl: "https://tr.rbxcdn.com/..." }] }
 */

/** One request's ceiling: a card that waits longer than this is worse than a card that says offline */
const REQUEST_TIMEOUT_MS = 3_000;
/** An icon is a 150x150 PNG of a few KB; anything this big is not one */
const ICON_MAX_BYTES = 256 * 1024;
const ROBLOX_HOSTS = new Set(["roblox.com", "www.roblox.com", "web.roblox.com", "m.roblox.com"]);

/**
 * The place id in what the user typed or pasted: a bare id, or a roblox.com game link
 * (roblox.com/games/<id>/name, with or without www, web. or a scheme, a language segment such as
 * /pt/, a query string or a trailing slash). null when it is neither.
 */
export function parsePlaceRef(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const value = text.trim();
  if (/^\d{1,20}$/.test(value)) return /^0+$/.test(value) ? null : value.replace(/^0+/, "");
  let url: URL;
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

export interface GameInfo {
  placeId: string;
  /**
   * found: Roblox knows the place (name, creator and icon when their reads answered);
   * unknown: Roblox answered that no such place exists; offline: Roblox could not be asked
   */
  state: "found" | "unknown" | "offline";
  universeId?: string;
  name?: string;
  creator?: { name: string; type: string };
  /** Roblox says the game is private (only read for a game whose public listing has no name) */
  private?: boolean;
  /** A data: URI (the app's CSP takes images only from itself and data:) */
  icon?: string;
}

type Fetch = typeof fetch;

async function getJson(fetchImpl: Fetch, url: string): Promise<any> {
  const response = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

/** The icon as a data: URI, only from Roblox's image CDN and only a small PNG; undefined otherwise */
async function iconData(fetchImpl: Fetch, universeId: string): Promise<string | undefined> {
  const body = await getJson(fetchImpl, `https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&size=150x150&format=Png`);
  const entry = (body?.data ?? []).find((d: any) => String(d?.targetId) === universeId);
  if (entry?.state !== "Completed" || typeof entry.imageUrl !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(entry.imageUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !url.hostname.endsWith(".rbxcdn.com")) return undefined;
  const response = await fetchImpl(url.href, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) return undefined;
  const type = response.headers.get("content-type") ?? "image/png";
  if (!/^image\/(png|jpeg|webp)$/i.test(type)) return undefined;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > ICON_MAX_BYTES) return undefined;
  return `data:${type.toLowerCase()};base64,${bytes.toString("base64")}`;
}

/**
 * The game behind a place id. Never throws: a place Roblox does not know is "unknown", a network
 * failure on the first read is "offline", and a failed name or icon read leaves that field out.
 */
export async function lookupGame(env: { fetch: Fetch }, placeId: string): Promise<GameInfo> {
  let universeId: string;
  try {
    const body = await getJson(env.fetch, `https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
    if (body?.universeId === null || body?.universeId === undefined) return { placeId, state: "unknown" };
    universeId = String(body.universeId);
    if (!/^\d+$/.test(universeId) || universeId === "0") return { placeId, state: "unknown" };
  } catch {
    return { placeId, state: "offline" };
  }
  const info: GameInfo = { placeId, state: "found", universeId };
  const [game, icon] = await Promise.allSettled([
    getJson(env.fetch, `https://games.roblox.com/v1/games?universeIds=${universeId}`),
    iconData(env.fetch, universeId),
  ]);
  if (game.status === "fulfilled") {
    // An unknown or private universe answers id 0 and "[TITLE UNAVAILABLE]": only the entry with our id counts
    const entry = (game.value?.data ?? []).find((d: any) => String(d?.id) === universeId);
    if (usable(entry?.name)) info.name = entry.name;
    if (usable(entry?.creator?.name)) info.creator = { name: entry.creator.name, type: String(entry.creator.type ?? "") };
  }
  if (!info.name) {
    // A private or unpublished game (a new user's first place) has no public listing; the
    // universe's own page still says its name and creator without a key
    try {
      const body = await getJson(env.fetch, `https://develop.roblox.com/v1/universes/${universeId}`);
      if (String(body?.id) === universeId) {
        if (usable(body.name)) info.name = body.name;
        if (!info.creator && usable(body.creatorName)) info.creator = { name: body.creatorName, type: String(body.creatorType ?? "") };
        if (body.privacyType === "Private") info.private = true;
      }
    } catch {
      // The card shows what it has
    }
  }
  if (icon.status === "fulfilled" && icon.value) info.icon = icon.value;
  return info;
}

/** Roblox's stand-ins for a name it will not show */
const PLACEHOLDERS = new Set(["[TITLE UNAVAILABLE]", "[UNKNOWN]", "[DESCRIPTION UNAVAILABLE]"]);

/** A name worth showing: text, not empty, not one of Roblox's stand-ins */
export function usable(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !PLACEHOLDERS.has(value.trim());
}

/**
 * Found games are kept 10 minutes; unknown ids, and a game whose icon read failed (a cold
 * connection to the CDN can pass 3 s), 1 minute; an offline answer is never kept
 */
const FOUND_TTL_MS = 10 * 60_000;
const UNKNOWN_TTL_MS = 60_000;
const CACHE_MAX = 200;

/** lookupGame with a small cache, and one request in flight per place */
export class GameInfoCache {
  private readonly entries = new Map<string, { at: number; info: GameInfo }>();
  private readonly flying = new Map<string, Promise<GameInfo>>();
  constructor(private readonly env: { fetch: Fetch }, private readonly now: () => number = Date.now) {}

  get(placeId: string): Promise<GameInfo> {
    const kept = this.entries.get(placeId);
    if (kept && this.now() - kept.at < (kept.info.state === "found" && kept.info.icon ? FOUND_TTL_MS : UNKNOWN_TTL_MS)) return Promise.resolve(kept.info);
    const flying = this.flying.get(placeId);
    if (flying) return flying;
    const pending = lookupGame(this.env, placeId).then((info) => {
      this.flying.delete(placeId);
      if (info.state !== "offline") {
        this.entries.delete(placeId);
        this.entries.set(placeId, { at: this.now(), info });
        // The oldest first out (a Map keeps insertion order)
        while (this.entries.size > CACHE_MAX) this.entries.delete(this.entries.keys().next().value!);
      }
      return info;
    });
    this.flying.set(placeId, pending);
    return pending;
  }
}
