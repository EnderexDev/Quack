import fs from "node:fs";
import path from "node:path";
import { findStudioMcp } from "../../studioAwake.js";
import type { Program } from "./mcp.js";

/** The Studio a headless run starts, and the StudioMCP.exe of the same build that talks to it */
export interface StudioPrograms {
  studio: Program;
  mcp: Program;
}

/** A Studio that knows --headless holds the switch's text (0.752.612 does, 0.751 does not; the exe has no other sign) */
function knowsHeadless(exe: string, cache: string): boolean {
  const st = fs.statSync(exe);
  const key = `${exe}:${st.size}:${st.mtimeMs}`;
  let known: Record<string, boolean> = {};
  try {
    const kept = JSON.parse(fs.readFileSync(cache, "utf8"));
    if (kept && typeof kept === "object") known = kept;
  } catch {
    // not looked at yet
  }
  if (typeof known[key] === "boolean") return known[key];
  // about 250 MB, half a second, once per Studio build
  const knows = fs.readFileSync(exe).includes("--headless");
  try {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify({ ...known, [key]: knows }));
  } catch {
    // only a cache
  }
  return knows;
}

/**
 * The build mcp.bat names first (findStudioMcp), then the other installed ones, newest first: with
 * two builds installed, each Studio rewrites mcp.bat to itself when it opens
 */
export function findHeadlessStudio(cacheDir: string, platform: string = process.platform, localAppData = process.env.LOCALAPPDATA): StudioPrograms | { error: string } {
  if (platform !== "win32") return { error: "headless Studio runs only on Windows here. Run the specs with `quack test` (Lune), or in a play in Studio" };
  const first = findStudioMcp(localAppData);
  if (!first) return { error: "Roblox's StudioMCP.exe was not found (%LOCALAPPDATA%\\Roblox\\mcp.bat or Versions): install or update Roblox Studio" };
  const versions = path.join(localAppData!, "Roblox", "Versions");
  const others: { file: string; at: number }[] = [];
  for (const name of fs.existsSync(versions) ? fs.readdirSync(versions) : []) {
    const file = path.join(versions, name, "StudioMCP.exe");
    if (file !== first && fs.existsSync(file)) others.push({ file, at: fs.statSync(file).mtimeMs });
  }
  let studios = 0;
  for (const mcp of [first, ...others.sort((a, b) => b.at - a.at).map((o) => o.file)]) {
    const studio = path.join(path.dirname(mcp), "RobloxStudioBeta.exe");
    if (!fs.existsSync(studio)) continue;
    studios++;
    if (knowsHeadless(studio, path.join(cacheDir, "headless-builds.json"))) return { studio: [studio], mcp: [mcp] };
  }
  if (!studios) return { error: "StudioMCP.exe is installed but RobloxStudioBeta.exe is not beside it: open Roblox Studio once so it installs itself" };
  return { error: "the installed Roblox Studio has no headless mode (it is in Roblox's early access: the account must be in it and Studio updated). Test in a play in Studio with its window instead" };
}

/**
 * Whether the Studio that opened `copy` signed in, by its own log: false once it says it found no kept
 * sign-in and no login followed (it then ends with code 1), undefined while neither is written
 */
export function signedIn(copy: string, since: number, localAppData = process.env.LOCALAPPDATA): boolean | undefined {
  const dir = path.join(localAppData ?? "", "Roblox", "logs");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.includes("_Studio_")) continue;
    const file = path.join(dir, name);
    try {
      // made since that Studio started: the user's own open Studio keeps writing a log of many MB
      if (fs.statSync(file).birthtimeMs < since - 2000) continue;
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes(copy)) continue;
      if (/login \[end\]\[success\]|Authenticated : YES/.test(text)) return true;
      return text.includes("Secure Storage read failed") ? false : undefined;
    } catch {
      // a log another Studio is replacing
    }
  }
  return undefined;
}
