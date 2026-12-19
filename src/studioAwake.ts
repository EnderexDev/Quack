import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Quack: Studio at full frame rate while Quack drives it (19/12/26). Since Roblox's Studio update
 * of 16/12/26 (DevForum "Studio Updates: Better Studio Performance and New MCP Capabilities") a
 * call of the official Studio MCP keeps Studio's frames unthrottled while its window is unfocused,
 * up to 30 min in a playtest and 30 s after the last call otherwise (the display and the PC are
 * kept awake too; a minimized window still draws nothing). Quack's own plugin calls do not count.
 * Measured on Snap a Critter [DEV], solo play, Studio unfocused: 41 fps with Quack's calls only,
 * 165 fps after one official call.
 *
 * So the daemon lists the official MCP server's Studios and asks each of its place for its state
 * (`list_roblox_studios`, then `get_studio_state`: reads; the list alone took a play from 46 to
 * 162 fps, 19/12/26): Roblox's StudioMCP.exe started over stdio, the same program `%LOCALAPPDATA%\Roblox\mcp.bat`
 * runs for an AI, about 110 ms with the connection, then closed. Only on Windows, never an error:
 * with no StudioMCP.exe, no Studio of the place among its Studios, or no answer, the tool goes on
 * throttled as before and `lastResult` says why.
 */

/** In a play one call holds 30 min: ask again after 25 */
export const PLAY_REFRESH_MS = 25 * 60_000;
/** Out of a play one call holds 30 s: ask again after 20 */
export const EDIT_REFRESH_MS = 20_000;
const CALL_TIMEOUT_MS = 5_000;

export interface AwakeResult {
  ok: boolean;
  at: number;
  ms: number;
  /** Why the call did not keep Studio awake */
  reason?: string;
  /** No call was made (no Windows, no place id) */
  skipped?: boolean;
}

/** One stdio session with the official MCP server: the studio ids of `placeId`, then their state */
export type AwakeCaller = (placeId: number) => Promise<{ studios: number; reason?: string }>;

/** StudioMCP.exe of the Studio version mcp.bat names, or the newest version that has one */
export function findStudioMcp(localAppData = process.env.LOCALAPPDATA): string | undefined {
  if (!localAppData) return undefined;
  const roblox = path.join(localAppData, "Roblox");
  try {
    const bat = fs.readFileSync(path.join(roblox, "mcp.bat"), "utf8");
    const named = /"([^"]*StudioMCP\.exe)"/i.exec(bat)?.[1];
    if (named && fs.existsSync(named)) return named;
  } catch {
    // no mcp.bat: look in the versions
  }
  let newest: { file: string; at: number } | undefined;
  try {
    for (const version of fs.readdirSync(path.join(roblox, "Versions"))) {
      const file = path.join(roblox, "Versions", version, "StudioMCP.exe");
      try {
        const at = fs.statSync(file).mtimeMs;
        if (!newest || at > newest.at) newest = { file, at };
      } catch {
        // this version has no StudioMCP.exe
      }
    }
  } catch {
    return undefined;
  }
  return newest?.file;
}

/** The real caller: StudioMCP.exe over stdio, initialize, list_roblox_studios, get_studio_state of each Studio of the place */
export function studioMcpCaller(exe: () => string | undefined = findStudioMcp): AwakeCaller {
  return (placeId) =>
    new Promise((resolve) => {
      const file = exe();
      if (!file) return resolve({ studios: 0, reason: "Roblox's StudioMCP.exe was not found (%LOCALAPPDATA%\\Roblox\\mcp.bat or Versions)" });
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      } catch (error) {
        return resolve({ studios: 0, reason: `StudioMCP.exe did not start: ${(error as Error).message}` });
      }
      let done = false;
      const finish = (result: { studios: number; reason?: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // already gone
        }
        resolve(result);
      };
      // Studios whose state came back: a timeout waiting on another keeps them
      let answered = 0;
      const timer = setTimeout(() => finish(answered ? { studios: answered } : { studios: 0, reason: `StudioMCP.exe did not answer within ${CALL_TIMEOUT_MS / 1000} s` }), CALL_TIMEOUT_MS);
      // A Studio that already answered was kept awake, whatever the process does after
      const end = (reason: string) => finish(answered ? { studios: answered } : { studios: 0, reason });
      child.on("error", (error) => end(`StudioMCP.exe: ${error.message}`));
      child.on("exit", () => end("StudioMCP.exe exited before answering"));
      child.stdin!.on("error", () => {});
      child.stdout!.on("error", (error) => end(`StudioMCP.exe: ${error.message}`));
      let buffer = "";
      let nextId = 0;
      const waiting = new Map<number, (message: any) => void>();
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            const message = JSON.parse(line);
            // A request or notification from the server shares no id space with our calls
            if (message.method !== undefined) continue;
            const answer = waiting.get(message.id);
            if (answer) {
              waiting.delete(message.id);
              answer(message);
            }
          } catch {
            // not a JSON-RPC line
          }
        }
      });
      const send = (message: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      const rpc = (method: string, params: object) =>
        new Promise<any>((answer) => {
          const id = ++nextId;
          waiting.set(id, answer);
          send({ id, method, params });
        });
      const text = (message: any): string => message?.result?.content?.find?.((c: any) => c?.type === "text")?.text ?? "";
      (async () => {
        await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "quack", version: "1" } });
        send({ method: "notifications/initialized" });
        const listed = await rpc("tools/call", { name: "list_roblox_studios", arguments: {} });
        let studios: Array<{ id?: string; placeId?: number }> = [];
        try {
          studios = JSON.parse(text(listed)).studios ?? [];
        } catch {
          return finish({ studios: 0, reason: `list_roblox_studios gave no list: ${text(listed).slice(0, 200) || JSON.stringify(listed?.error ?? listed).slice(0, 200)}` });
        }
        const ids = studios.filter((s) => s && s.placeId === placeId && typeof s.id === "string").map((s) => s.id!);
        if (!ids.length) return finish({ studios: 0, reason: `no Studio of place ${placeId} among the official MCP's ${studios.length} Studio(s) (its Studio MCP setting off?)` });
        const good = (s: any) => !s?.error && !s?.result?.isError;
        const states = await Promise.all(ids.map((id) => rpc("tools/call", { name: "get_studio_state", arguments: { studio_id: id } }).then((s) => (good(s) && answered++, s))));
        const failed = states.find((s) => s?.error || s?.result?.isError);
        finish(answered ? { studios: answered } : { studios: 0, reason: `get_studio_state failed: ${(text(failed) || JSON.stringify(failed?.error)).slice(0, 200)}` });
      })().catch((error) => finish({ studios: 0, reason: `StudioMCP.exe: ${(error as Error).message}` }));
    });
}

/**
 * When to call: once when a play starts, and before a frame-dependent tool when the last call is
 * older than the window it holds (25 min in a play, 20 s out of one). Calls running at once share
 * one; a failed call is tried again at the next tool, not sooner than 20 s after it.
 */
export class StudioAwake {
  private last: AwakeResult | undefined;
  /** The play the last good call was made in (its start time), or undefined in edit mode */
  private lastPlay: number | undefined;
  private running: Promise<AwakeResult> | undefined;
  private runningPlay: number | undefined;
  /** The place the last call was for: another place (a place switched in Studio) calls again */
  private lastPlace: number | undefined;

  constructor(
    private readonly placeId: () => number | undefined,
    private readonly caller: AwakeCaller | undefined = process.platform === "win32" ? studioMcpCaller() : undefined,
    private readonly now: () => number = Date.now,
  ) {}

  public get lastResult(): AwakeResult | undefined {
    return this.last;
  }

  /**
   * Keep Studio awake for a tool that reads frames. `play`: the start time of the running play,
   * or undefined in edit mode. `force`: a play just started.
   */
  public async ensure(play: number | undefined, force = false): Promise<AwakeResult | undefined> {
    // Not a call: perf can say why, and the next tool tries again at once
    const skip = (reason: string) => (this.last = { ok: false, at: this.now(), ms: 0, reason, skipped: true });
    if (!this.caller) return skip("the official Studio MCP is only called on Windows");
    const placeId = this.placeId();
    if (!placeId || placeId <= 0) return skip("the place has no id yet (not synced, or never saved to Roblox)");
    if (!force && this.last && this.lastPlace === placeId && !this.due(play)) return this.last;
    // A call already running for this play serves it; one started for edit mode or another play
    // holds only 30 s, so this play's call follows it (or reuses it, when its window allows)
    if (this.running) {
      if (this.runningPlay === play) return this.running;
      await this.running;
      return this.ensure(play, force);
    }
    this.runningPlay = play;
    const started = this.now();
    this.running = this.caller(placeId)
      .catch((error) => ({ studios: 0, reason: (error as Error).message }))
      .then(({ studios, reason }) => {
        const result: AwakeResult = { ok: studios > 0, at: started, ms: this.now() - started, ...(reason ? { reason } : {}) };
        this.last = result;
        this.lastPlay = play;
        this.lastPlace = placeId;
        return result;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private due(play: number | undefined): boolean {
    const last = this.last!;
    const age = this.now() - last.at;
    if (last.skipped) return true;
    if (!last.ok) return age >= EDIT_REFRESH_MS;
    // A call from edit mode or an earlier play holds only its own 30 s
    if (play === undefined || this.lastPlay !== play) return age >= EDIT_REFRESH_MS;
    return age >= PLAY_REFRESH_MS;
  }
}
