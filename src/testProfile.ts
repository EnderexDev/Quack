import fs from "node:fs";
import path from "node:path";

/**
 * QUACK_TEST_PROFILE as the hub and the CLI see it. The app (app/src-tauri/src/test_profile.rs)
 * runs isolated under it and passes it on to every process it starts. Those processes must not
 * run the user's real AI CLIs either: `claude auth status`, `codex login status` and `claude mcp
 * get` read the real home folder (only APPDATA is the profile's), take seconds and leave node
 * processes behind. In a test profile they get fixed answers instead, read from the profile.
 *
 * Unset (or empty): null, and everything runs as always. Set: the profile's folder, or a problem
 * when it is not one (relative, with "..", or not a folder); a problem never falls back to the
 * real CLIs either.
 */
export type TestProfile = { root: string } | { problem: string };

export const PROFILE_VAR = "QUACK_TEST_PROFILE";

export function testProfile(env: NodeJS.ProcessEnv = process.env): TestProfile | null {
  const value = env[PROFILE_VAR];
  if (!value) return null;
  if (!path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) return { problem: `${PROFILE_VAR} is not an absolute folder: ${value}` };
  try {
    if (!fs.statSync(value).isDirectory()) return { problem: `${PROFILE_VAR} is not a folder: ${value}` };
  } catch {
    return { problem: `${PROFILE_VAR} does not exist: ${value}` };
  }
  return { root: value };
}

/** The file of the profile that holds the AI clients `ai-clients` answers (the harness writes it) */
export const AI_CLIENTS_FILE = "ai-clients.json";
