import { RobloxError } from "../control/roblox.js";
import { cloudRequest, networkFailure, RobloxHttpError, wholeId } from "./http.js";
import type { CloudContext, CloudOp } from "./ops.js";
import { hasHiddenCharacters } from "./approve.js";

/**
 * Luau run by Roblox in a server of its own against a saved version of a place (Open Cloud's
 * Luau Execution API), with no Studio open. A trial first (Ender, 09/11/26): whether it is
 * usable (time to an answer, the logs, which version runs) is measured before it is relied on.
 * It is a write: the script runs as the experience and can change its DataStores, so the dialog
 * shows the script.
 */

const PERMISSION = "universe.place.luau-execution-session:write";
const POLL_MS = 2000;
/** What the approval dialog can show whole */
const MAX_LINES = 40;
const MAX_CHARS = 4000;
/** Pages of output read back (1000 lines each) */
const LOG_PAGES_MAX = 10;
/** Times a page of a finished run's output is asked for when Roblox does not give it */
const LOG_TRIES = 4;

/**
 * A read of a task that is already running: the script goes on whatever the read meets, so a rate
 * limit or a dropped answer waits and reads again until `over`. Taken for a failed run, it was
 * run again, and its writes landed twice.
 */
async function readTask(ctx: CloudContext, request: Parameters<typeof cloudRequest>[1], over: (tries: number) => boolean) {
  for (let tries = 1; ; tries++) {
    try {
      return await cloudRequest(ctx.env, request);
    } catch (error) {
      const limited = error instanceof RobloxHttpError && error.status === 429;
      if ((!limited && !networkFailure(error)) || over(tries)) throw error;
      await ctx.env.sleep(limited && error.retryAfter ? Math.min(error.retryAfter, 30) * 1000 : POLL_MS);
    }
  }
}

export const luauOps: Record<string, CloudOp> = {
  luauRun: {
    write: true,
    describe: (a) => {
      const universeId = wholeId(a.universeId, "universeId");
      const placeId = wholeId(a.placeId, "placeId");
      const version = a.version === undefined || a.version === null ? undefined : wholeId(a.version, "version");
      if (typeof a.script !== "string" || !a.script.trim()) throw new RobloxError("script is required");
      // The user approves exactly what runs: a script the dialog cannot show whole never runs
      const lines = a.script.replace(/(\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/);
      // A NUL cuts the window's text, bidi and zero-width characters disguise what runs
      if (hasHiddenCharacters(a.script)) throw new RobloxError("the script has hidden characters (controls, bidi or other format characters, variation selectors): the approval must show exactly what runs, so they are refused");
      if (lines.length > MAX_LINES || a.script.length > MAX_CHARS) {
        throw new RobloxError(`the script has ${lines.length} lines and ${a.script.length} characters: the approval shows the whole script, so at most ${MAX_LINES} lines and ${MAX_CHARS} characters`);
      }
      return {
        title: `Quack: run Luau in the cloud (place ${placeId})`,
        text: `Run this Luau in a Roblox server of its own, on ${version ? `version ${version}` : "the latest saved version"} of place ${placeId} (experience ${universeId})? It runs as the experience: it can read and change its DataStores.\n\n${a.script}`,
      };
    },
    run: async (ctx, a) => {
      const universeId = wholeId(a.universeId, "universeId");
      const placeId = wholeId(a.placeId, "placeId");
      const version = a.version === undefined || a.version === null ? undefined : wholeId(a.version, "version");
      const timeoutSeconds = Math.min(Math.max(Math.floor(Number(a.timeoutSeconds) || 60), 1), 300);
      const started = ctx.env.now();
      const create = await cloudRequest(ctx.env, {
        method: "POST",
        url: `https://apis.roblox.com/cloud/v2/universes/${universeId}/places/${placeId}${version ? `/versions/${version}` : ""}/luau-execution-session-tasks`,
        what: `a cloud Luau run on place ${placeId}`,
        permission: PERMISSION,
        body: JSON.stringify({ script: a.script, timeout: `${timeoutSeconds}s` }),
      });
      const taskPath: string | undefined = create.json?.path;
      // The task's path, in either form Roblox documents: .../luau-execution-sessions/{s}/tasks/{t} or .../luau-execution-session-tasks/{t}
      if (!taskPath || !/^universes\/\d+\/places\/\d+\/(versions\/\d+\/)?(luau-execution-sessions\/[\w-]+\/tasks|luau-execution-session-tasks)\/[\w-]+$/.test(taskPath)) {
        throw new RobloxError(`Roblox answered the run without a task path: ${JSON.stringify(create.json ?? create.text).slice(0, 200)}`);
      }
      let task: any = create.json;
      const deadline = started + (timeoutSeconds + 120) * 1000;
      while (!["COMPLETE", "FAILED", "CANCELLED"].includes(task?.state)) {
        if (ctx.env.now() > deadline) throw new RobloxError(`the cloud run did not finish in ${timeoutSeconds + 120} s (task ${taskPath}, state ${task?.state})`);
        await ctx.env.sleep(POLL_MS);
        try {
          task = (await readTask(ctx, { url: `https://apis.roblox.com/cloud/v2/${taskPath}`, what: "the cloud run's state", permission: PERMISSION }, () => ctx.env.now() > deadline)).json;
        } catch (error) {
          throw new RobloxError(`${(error as Error).message} (task ${taskPath}: the script was started and may have run, so check what it changed before running it again)`);
        }
      }
      const lines: string[] = [];
      let pageToken = "";
      let pages = 0;
      for (; pages < LOG_PAGES_MAX; pages++) {
        let logs: Awaited<ReturnType<typeof cloudRequest>>;
        try {
          logs = await readTask(ctx, {
            url: `https://apis.roblox.com/cloud/v2/${taskPath}/logs?maxPageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
            what: "the cloud run's output",
            permission: PERMISSION,
            allow404: true,
          }, (tries) => tries >= LOG_TRIES);
        } catch (error) {
          // The run ended and its result is known: the missing output does not make it a failure
          lines.push(`(the output was not read: ${(error as Error).message})`);
          pageToken = "";
          break;
        }
        for (const page of logs.json?.luauExecutionSessionTaskLogs ?? []) for (const m of page.messages ?? []) lines.push(String(m));
        pageToken = typeof logs.json?.nextPageToken === "string" ? logs.json.nextPageToken : "";
        if (!pageToken) break;
      }
      if (pageToken) lines.push(`(the output goes on past ${LOG_PAGES_MAX} pages: not read)`);
      return {
        state: task.state,
        ms: ctx.env.now() - started,
        placeId,
        version: task.placeVersion ?? version,
        results: task.output?.results,
        error: task.error ? `${task.error.code ?? ""} ${task.error.message ?? ""}`.trim() : undefined,
        output: lines,
        task: taskPath,
      };
    },
  },
};
