// The harness's separate Windows desktop and its turns, through app/harness/desktop.cs (compiled by
// Windows PowerShell's Add-Type, one helper process per run, one JSON line per request). The app
// starts on a desktop of its own, in a job object: nothing it shows can reach the owner's screen,
// and every process of the run ends with the helper. See desktop.cs for what the helper may do.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The machine-wide lock's name and where its holder is written (one run of the harness at a time) */
export const LOCK_NAME = "quack-real-window-harness";
export const OWNER_FILE = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), "quack-harness", "real-window.json");

/** Starts the helper; `call(cmd, args)` answers its value or throws its error */
export async function desktopHelper() {
  const script = "$ErrorActionPreference = 'Stop'; Add-Type -ReferencedAssemblies System.Drawing, System.Web.Extensions -Path $env:QUACK_DESKTOP_SOURCE; [QuackDesk.Host]::Run()";
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, QUACK_DESKTOP_SOURCE: path.join(here, "desktop.cs") },
  });
  const pending = new Map();
  let next = 0;
  let buffer = "";
  let stderr = "";
  let exited = null;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buffer += d;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = pending.get(answer.id);
      if (!waiter) continue;
      pending.delete(answer.id);
      if (answer.ok) waiter.resolve(answer.value);
      else waiter.reject(new Error(answer.error));
    }
  });
  child.stderr.on("data", (d) => (stderr += d));
  // Gone (an exit, or a start that failed: no powershell): every request waiting fails now
  const gone = (why) => {
    exited ??= why;
    for (const waiter of pending.values()) waiter.reject(new Error(`the desktop helper is gone (${why}): ${stderr.trim().slice(-800)}`));
    pending.clear();
  };
  child.on("exit", (code) => gone(`exit ${code}`));
  child.on("error", (error) => gone(error.message));
  // A write after the helper died (EPIPE) fails the waiting requests, never the harness's cleanup
  child.stdin.on("error", (error) => gone(error.message));
  const call = (cmd, args = {}, ms = 60_000) =>
    new Promise((resolve, reject) => {
      if (exited !== null) return reject(new Error(`the desktop helper is gone (${exited}): ${stderr.trim().slice(-800)}`));
      // "id" and "cmd" are the request's own keys: an argument may not take them
      if ("id" in args || "cmd" in args) return reject(new Error(`${cmd}: an argument named id or cmd`));
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`the desktop helper did not answer ${cmd} in ${ms} ms`));
      }, ms);
      pending.set(id, { resolve: (v) => (clearTimeout(timer), resolve(v)), reject: (e) => (clearTimeout(timer), reject(e)) });
      // Non-ASCII escaped: the pipe's code page never matters
      child.stdin.write(`${JSON.stringify({ id, cmd, ...args }).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
    });
  // The compile takes a few seconds: the first answer says it is up
  await call("desktops", {}, 120_000);
  const close = async () => {
    if (exited !== null) return;
    await call("quit", {}, 30_000).catch(() => {});
    for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
    if (exited === null) child.kill();
  };
  return { call, close, child, stderr: () => stderr };
}

export function readOwner() {
  try {
    return JSON.parse(fs.readFileSync(OWNER_FILE, "utf8"));
  } catch {
    return null;
  }
}

export function writeOwner(owner) {
  fs.mkdirSync(path.dirname(OWNER_FILE), { recursive: true });
  fs.writeFileSync(OWNER_FILE, JSON.stringify(owner, null, 2));
}

/** Removes the owner file only while it is this harness's own */
export function clearOwner() {
  if (readOwner()?.harnessPid === process.pid) fs.rmSync(OWNER_FILE, { force: true });
}

/** Removes a run's profile; the report says whether it is gone, and why not */
export function removeProfile(profile, report) {
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    report.removeError = error.message;
  }
  report.profileRemoved = !fs.existsSync(profile);
}

/**
 * The turn: waits for the lock up to `waitMs`, printing who holds it every 15 s, then checks the
 * app a killed run may have left (the owner file). Nothing ends it here: every app of a run lives
 * in its helper's kill-on-close job and dies with it (measured 04/12/26: a run killed mid-way left
 * no app), so one still alive with that PID, exe and creation time escaped the job, and the run
 * stops and names it instead of guessing it is safe to end. Returns what it found.
 */
export async function takeTurn(helper, { waitMs, log = console.log }) {
  const start = Date.now();
  let lock;
  for (;;) {
    lock = await helper.call("lock", { name: LOCK_NAME, waitMs: Math.min(15_000, Math.max(0, waitMs - (Date.now() - start))) }, 60_000);
    if (lock.locked || Date.now() - start >= waitMs) break;
    const o = readOwner();
    log(`waiting for the harness lock, held by ${o ? `harness pid ${o.harnessPid} from ${o.worktree} since ${o.started}, app pid ${o.appPid}` : "unknown (no owner file)"}`);
  }
  if (!lock.locked) {
    const o = readOwner();
    throw new Error(`gave up after ${Math.round(waitMs / 60_000)} min waiting for the harness lock (held by ${o ? `pid ${o.harnessPid} from ${o.worktree}` : "unknown"})`);
  }
  const turn = { waitedMs: Date.now() - start, abandoned: lock.abandoned, leftover: null };
  const previous = readOwner();
  if (previous?.appPid && previous.appCreated && previous.exe) {
    const now = await helper.call("process", { pid: previous.appPid });
    if (now?.running && now.created === previous.appCreated && now.exe?.toLowerCase() === previous.exe.toLowerCase()) {
      throw new Error(`a run that was killed left its app alive outside its job: pid ${previous.appPid} (${previous.exe}), created ${previous.appCreated}. It is left alone: end it yourself once you know it is the harness's, then run again.`);
    }
  }
  return turn;
}
