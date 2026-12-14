import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Quack hub registry: which folder serves which place.
 * { "places": { "<placeId>": { "folder": "C:\\...\\Game", "name": "Game" } } }
 */
export interface RegisteredPlace {
  folder: string;
  name?: string;
}

export interface Registry {
  places: Record<string, RegisteredPlace>;
}

const registryCache = new Map<string, { stamp: string; places: Record<string, RegisteredPlace> }>();

export function defaultRegistryPath(): string {
  const root =
    process.platform === "win32"
      ? (process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"))
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support")
        : (process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"));
  return path.join(root, "quack", "hub.json");
}

function clonePlaces(places: Record<string, RegisteredPlace>): Record<string, RegisteredPlace> {
  const out: Record<string, RegisteredPlace> = {};
  for (const [id, entry] of Object.entries(places)) out[id] = { ...entry };
  return out;
}

export function loadRegistry(file: string): Registry {
  try {
    const stat = fs.statSync(file);
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = registryCache.get(file);
    if (cached && cached.stamp === stamp) return { places: clonePlaces(cached.places) };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const places: Record<string, RegisteredPlace> = {};
    if (parsed && typeof parsed === "object" && parsed.places && typeof parsed.places === "object") {
      for (const [id, entry] of Object.entries(parsed.places as Record<string, unknown>)) {
        if (!/^\d+$/.test(id) || !entry || typeof entry !== "object") continue;
        const { folder, name } = entry as Record<string, unknown>;
        if (typeof folder !== "string" || folder.trim() === "") continue;
        places[id] = { folder, ...(typeof name === "string" ? { name } : {}) };
      }
    }
    if (registryCache.size > 32) registryCache.clear();
    registryCache.set(file, { stamp, places });
    return { places: clonePlaces(places) };
  } catch {
    registryCache.delete(file);
    return { places: {} };
  }
}

export function saveRegistry(file: string, registry: Registry): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  registryCache.delete(file);
}
