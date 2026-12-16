import fs from "node:fs";
import path from "node:path";

/**
 * The games a registered game shows production errors of besides its own (Spec "App: primeira
 * abertura...", section 3, 16/12/26): usually a test place linked to the official game. Kept with
 * the place's other settings, in automation.json / automation-dev.json (src/auto/settings.ts),
 * under `places.<placeId>.linkedErrors`. That file is per flavor, like the registered places, and
 * its writer keeps every key it does not know: an older hub that toggles a feature of the same
 * place leaves the list as it was. hub.json is never used for it, since loadRegistry keeps only
 * `folder` and `name` and every save rewrites the file from that.
 */
export interface LinkedGame {
  /** The place the user linked (any place of the game: its errors are the whole experience's) */
  placeId: string;
  universeId: string;
  /** The game's name when it was linked, for the tab and the alert */
  name: string;
}

/** At most this many games linked to one game */
export const LINKED_MAX = 10;
/** A game's name is cut here: it goes into a tab and a notification */
const NAME_MAX = 100;

function readRaw(file: string): Record<string, any> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * The file for a write: a missing file is empty, but one that exists and cannot be read or parsed
 * stops the write, so the features and other keys in it are never replaced by an empty object
 */
function readForWrite(file: string): Record<string, any> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file} could not be read (${(error as Error).message}); the linked games were not saved`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; the linked games were not saved, so nothing else in it is lost`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} is not a JSON object; the linked games were not saved`);
  return parsed as Record<string, any>;
}

function clean(value: unknown): LinkedGame[] {
  if (!Array.isArray(value)) return [];
  const out: LinkedGame[] = [];
  for (const v of value) {
    if (!v || typeof v !== "object") continue;
    const { placeId, universeId, name } = v as Record<string, unknown>;
    if (typeof placeId !== "string" || !/^\d+$/.test(placeId) || typeof universeId !== "string" || !/^\d+$/.test(universeId)) continue;
    if (out.some((g) => g.universeId === universeId)) continue;
    out.push({ placeId, universeId, name: typeof name === "string" && name.trim() ? name.trim().slice(0, NAME_MAX) : `Place ${placeId}` });
  }
  return out.slice(0, LINKED_MAX);
}

const cache = new Map<string, { stamp: string; value: Record<string, LinkedGame[]> }>();

function stampOf(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "missing";
  }
}

/** Every place's linked games, by place id (read on each hub tick: cached by the file's stamp) */
export function readLinkedGames(file: string): Record<string, LinkedGame[]> {
  const stamp = stampOf(file);
  const kept = cache.get(file);
  if (kept && kept.stamp === stamp) return kept.value;
  const raw = readRaw(file);
  const value: Record<string, LinkedGame[]> = {};
  if (raw.places && typeof raw.places === "object") {
    for (const [id, entry] of Object.entries(raw.places as Record<string, any>)) {
      if (!/^\d+$/.test(id) || !entry || typeof entry !== "object") continue;
      // Frozen: the cached lists are shared by every caller until the file changes
      const list = clean(entry.linkedErrors);
      if (list.length) value[id] = Object.freeze(list.map((g) => Object.freeze(g))) as LinkedGame[];
    }
  }
  if (cache.size > 32) cache.clear();
  cache.set(file, { stamp, value });
  return value;
}

/** Replaces one place's list; every other key of the file (the feature flags, a newer Quack's) stays */
export function writeLinkedGames(file: string, placeId: string, list: LinkedGame[]): LinkedGame[] {
  if (!/^\d+$/.test(placeId)) throw new Error("placeId must be a place id");
  const raw = readForWrite(file);
  const places = raw.places && typeof raw.places === "object" && !Array.isArray(raw.places) ? raw.places : {};
  const own = { ...(places[placeId] && typeof places[placeId] === "object" ? places[placeId] : {}) };
  const next = clean(list);
  if (next.length) own.linkedErrors = next;
  else delete own.linkedErrors;
  if (Object.keys(own).length) places[placeId] = own;
  else delete places[placeId];
  raw.places = places;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.linked.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`);
  fs.renameSync(temp, file);
  cache.delete(file);
  return next;
}
