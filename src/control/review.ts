/**
 * Quack's review after an AI's edit (his call, 12/11/26): a hook "Connect to AI" installs in each
 * client next to the guard. The client starts it after a tool that edits files, with the call on
 * stdin; it asks the hub to analyze the Luau files the call touched and hands the findings back
 * to the AI at once, in the client's own format. It never blocks or undoes the edit, and it says
 * nothing when there is nothing to say: no Luau file, no project, the hub down, the review turned
 * off in the app, no finding, or any error of its own.
 *
 *  - Claude Code: PostToolUse on Edit|Write|MultiEdit, `tool_input.file_path`; the answer is
 *    `hookSpecificOutput.additionalContext`
 *  - Codex: PostToolUse on apply_patch, the paths read from the patch (`*** Update File: x`); the
 *    same answer. Codex asks the user to trust a new hook once, in its /hooks
 *  - Cursor: postToolUse (its edit tools' names are not documented: every tool comes, and only a
 *    call naming a Luau file goes further); the answer is `additional_context`
 *  - Antigravity: PostToolUse on every tool (`toolCall {name, args}`), and only a call that wrote
 *    (edit_file, write_file: `Path` with `Content` or `Replacement`) goes further. agy has no
 *    added context after a tool: the answer is `overwriteResult`, which replaces the tool's
 *    result, so it says the edit was applied before the findings (measured 19/12/26)
 *
 * Quack Test's specs the edit reaches run too (the `tests` setting), and what they say goes in the
 * same answer. When the client names its session (item 21, 31/12/26), the hub answers once the
 * edit's analysis has: specs still running then end in the hub, and their result comes with the
 * session's next edit, once, naming the edit it belongs to (and a play's start tells its failures;
 * where no play would, the hub waits as before). With no session the hook waits for the specs as
 * before, 8 s at most.
 *
 * Only node:fs, node:http, node:path and Quack Test's text: it runs after every edit, as one small
 * file (review.mjs).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DEFERRED_TEXT, WAITING_TEXT, editText, lateText, stillRunningText, type LateResult } from "../quacktest/text.js";

export type ReviewClient = "claude" | "codex" | "cursor" | "antigravity";

/** The tools the Claude Code hook is called for */
export const REVIEW_MATCHER = "Edit|Write|MultiEdit";
/** Codex's file edits all go through apply_patch */
export const CODEX_REVIEW_MATCHER = "apply_patch|Edit|Write";

const LUAU = /\.luau?$/i;
const MAX_LINES = 40;
/** How long the hook waits for Quack Test's answer (a cold run of the Astral copy: ~4 s, tree included) */
const TESTS_WAIT_MS = 8_000;

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The files a tool call wrote: named in its input, or in an apply_patch patch */
export function editedFiles(data: any): string[] {
  const input = data?.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
  const cwd = text(data?.cwd) || text(data?.workspace_roots?.[0]) || text(data?.workspacePaths?.[0]) || process.cwd();
  const found: string[] = [];
  // Antigravity: a call that failed wrote nothing, and a read names a file too
  if (data?.toolCall && typeof data.toolCall === "object" && !text(data.error)) {
    const name = text(data.toolCall.name);
    const args = data.toolCall.args && typeof data.toolCall.args === "object" ? data.toolCall.args : {};
    const wrote = /edit|write|replace|create|patch/i.test(name) || ["Content", "CodeContent", "Replacement", "ReplacementContent", "ReplacementChunks"].some((k) => k in args);
    if (wrote && !/read|view/i.test(name)) for (const key of ["Path", "TargetFile", "AbsolutePath", "FilePath"]) if (text(args[key])) found.push(text(args[key]));
  }
  for (const key of ["file_path", "path", "target_file", "filePath", "notebook_path"]) if (text(input[key])) found.push(text(input[key]));
  if (Array.isArray(input.edits)) for (const e of input.edits) if (text(e?.file_path)) found.push(text(e.file_path));
  // apply_patch: the patch is the command (a string, or argv with the patch last) or the input
  const patches = [input.command, input.input, input.patch].flatMap((v) => (Array.isArray(v) ? v : [v])).map(text).filter((p) => p.includes("*** "));
  for (const patch of patches) {
    for (const m of patch.matchAll(/^\*\*\* (?:Update File|Add File|Move to):\s*(.+?)\s*$/gm)) found.push(m[1]);
  }
  const out: string[] = [];
  for (const f of found) {
    const abs = path.resolve(cwd, f);
    if (LUAU.test(abs) && !out.includes(abs)) out.push(abs);
  }
  return out;
}

/** The client's session: Claude Code and Codex name it session_id, Cursor conversation_id; none: the hook waits as before */
export function sessionOf(data: any): string | undefined {
  for (const key of ["session_id", "sessionId", "conversation_id", "conversationId", "trajectory_id", "trajectoryId"]) {
    const v = data?.[key];
    if (typeof v === "string" && v.trim() && v.length <= 200) return v;
  }
  return undefined;
}

export interface ReviewFinding {
  file: string;
  line: number;
  column: number;
  rule: string;
  message: string;
}

/** What the AI reads, or "" when nothing was found */
export function reviewText(answer: { findings?: ReviewFinding[]; elsewhere?: ReviewFinding[] }): string {
  const own = answer.findings ?? [];
  const other = answer.elsewhere ?? [];
  if (!own.length && !other.length) return "";
  const line = (f: ReviewFinding) => `${f.file}:${f.line}:${f.column}  ${f.rule}  ${f.message}`;
  const lines: string[] = [];
  const problems = (n: number) => `${n} problem${n === 1 ? "" : "s"}`;
  if (own.length) lines.push(`Quack's analysis found ${problems(own.length)} in the file(s) just edited:`, ...own.slice(0, MAX_LINES).map(line));
  if (other.length) lines.push(`${own.length ? "And" : "Quack's analysis found"} ${problems(other.length)} new in other files since this edit (a caller it may have broken):`, ...other.slice(0, MAX_LINES).map(line));
  if (own.length > MAX_LINES || other.length > MAX_LINES) lines.push("(more not shown: `quack analyze` lists every one)");
  lines.push("Fix what this edit caused. A finding left on purpose is silenced with `-- quack: allow(<rule>)` on its line or the one above.");
  return lines.join("\n");
}

/** The answer in the client's format; "" (Claude, Codex) or "{}" (Cursor, Antigravity) when there is nothing */
export function reviewOutput(client: ReviewClient, message: string): string {
  if (client === "cursor") return JSON.stringify(message ? { additional_context: message } : {});
  if (client === "antigravity") return JSON.stringify(message ? { overwriteResult: `The edit was applied.\n\n${message}` } : {});
  if (!message) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: message } });
}

/** This edit, as the hub knows it: its session, and an id its analysis and its specs share */
export interface EditIds {
  session?: string;
  edit?: string;
}

function askHub(port: number, files: string[], timeoutMs: number, ids: EditIds = {}): Promise<any> {
  return post(port, "/api/analyze", { files, feature: "review", ...(ids.edit ? { edit: ids.edit } : {}) }, timeoutMs);
}

/** Quack Test: the specs the edited files reach, run in the hub */
function askTests(port: number, files: string[], timeoutMs: number, signal?: AbortSignal, ids: EditIds = {}): Promise<any> {
  return post(port, "/api/test", { files, feature: "edit", ...ids }, timeoutMs, signal);
}

function post(port: number, pathname: string, payload: object, timeoutMs: number, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const body = JSON.stringify(payload);
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path: pathname, timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          cleanup();
          try {
            if (res.statusCode !== 200) throw new Error(`hub answered ${res.statusCode}`);
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
        res.on("error", (err) => {
          cleanup();
          reject(err);
        });
      },
    );
    const onAbort = () => req.destroy(new Error("aborted"));
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
    req.end(body);
  });
}

/**
 * The hook's whole run: stdin in, the client's answer out; never throws. The analysis and Quack
 * Test's specs run at once in the hub; each part says nothing when it is off, found nothing, or
 * could not answer
 */
export async function reviewAnswer(
  stdin: string,
  options: { client: ReviewClient; port: number; timeoutMs?: number; ask?: typeof askHub; askTests?: (port: number, files: string[], timeoutMs: number, signal?: AbortSignal, ids?: EditIds) => Promise<any>; testsWaitMs?: number },
): Promise<string> {
  const empty = reviewOutput(options.client, "");
  try {
    const data = JSON.parse(stdin);
    const files = editedFiles(data).filter((f) => fs.existsSync(f));
    if (!files.length) return empty;
    // a hub that knows the session answers once the analysis has; an older one ignores both
    const session = sessionOf(data);
    const ids: EditIds = session ? { session, edit: `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}` } : {};
    const timeout = options.timeoutMs ?? 20_000;
    // the specs get a shorter wait than the analysis: a stuck spec never holds the AI's edit
    // longer than this, and the run goes on in the hub
    const testsWait = options.testsWaitMs ?? TESTS_WAIT_MS;
    let late = false;
    const testsAbort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const testsPromise = (options.askTests ?? askTests)(options.port, files, timeout, testsAbort.signal, ids)
      .catch(() => null)
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
    const waitPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        late = true;
        testsAbort.abort();
        resolve(null);
      }, testsWait);
      timer.unref();
    });
    const [analysis, tests] = await Promise.all([
      (options.ask ?? askHub)(options.port, files, timeout, ids).catch(() => null),
      Promise.race([testsPromise, waitPromise]),
    ]);
    const testsPart = tests?.deferred
      ? [Array.isArray(tests.reports) ? editText(tests.reports) : "", tests.waiting ? WAITING_TEXT : DEFERRED_TEXT].filter(Boolean).join("\n")
      : tests && !tests.disabled && Array.isArray(tests.reports)
        ? editText(tests.reports)
        : late
          ? // with a session the hub keeps what it finds for the next edit; without one it is only \`quack test\`
            ids.session
            ? stillRunningText(testsWait)
            : `Quack Test was still running the specs this edit reaches after ${Math.round(testsWait / 1000)} s: \`quack test\` runs them and waits.`
          : "";
    // earlier edits' runs that ended after their answer: first, each naming its edit
    const earlier = tests && (Array.isArray(tests.late) || tests.lateDropped) ? lateText(Array.isArray(tests.late) ? (tests.late as LateResult[]) : [], Number(tests.lateDropped) || 0) : "";
    const parts = [earlier, analysis && !analysis.disabled ? reviewText(analysis) : "", testsPart].filter(Boolean);
    return reviewOutput(options.client, parts.join("\n\n"));
  } catch {
    return empty;
  }
}
