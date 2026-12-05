// The hidden window probe: a debug build in a test profile of its own builds both windows
// HIDDEN at the start real-window.mjs would use, reads where they are (Tauri API), moves them off
// screen, reads again, tries DWM's cloak and transitions attributes, writes it all and exits
// before anything shows (QUACK_TEST_WINDOW_PROBE, main.rs window_probe). No window is shown at
// any point: the app exits with 4 if one ever reads as visible. The foreground sampler runs all
// the same.
//
// Where it runs: on a desktop of the harness's own, in a kill-on-close job (desktop.mjs), like
// real-window.mjs, so every process the app starts ends with the job. Started here with pipes, a
// child the page starts at load (`rule --prompt`, from ai_rule) could outlive the app, hold its
// output pipe and keep this script from ending (04/12/26). The app is not told the desktop
// (no QUACK_TEST_DESKTOP): its watch checks the monitors, which is what --guard proves.
//
// --guard instead proves the app's own off-screen guard: main, still hidden, is put on the first
// monitor and the app must end itself with exit code 3 and window-on-screen.txt (main.rs
// guard_probe, watch_off_screen). A hidden window is not drawn, so nothing shows either way.
//
// --watch <ms> keeps the hidden windows off screen with the app's watch running that long, then
// the app ends: window-watch.txt then gives the watch's pace (rounds per 50 ms).
//
// --desktop-refusal starts the app here, on the owner's desktop, told it runs on a test desktop
// (QUACK_TEST_DESKTOP): it must end with 5 in main, before building any window or starting any
// process. It is the one mode that runs outside the job, since the owner's desktop is what it
// proves; desktop-probe.mjs runs the same on a real test desktop.
//
//   node app/harness/window-probe.mjs [--guard | --watch <ms> | --desktop-refusal] [--exe <quack-app.exe>]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./capture.mjs";
import { clearOwner, desktopHelper, takeTurn, writeOwner } from "./desktop.mjs";
import { foregroundSampler, freePorts, processesNaming } from "./real-window.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const exeArg = process.argv.indexOf("--exe");
const guard = process.argv.includes("--guard");
const watchArg = process.argv.indexOf("--watch");
const watchMs = watchArg > 0 ? Number(process.argv[watchArg + 1]) : 0;
const desktopRefusal = process.argv.includes("--desktop-refusal");
if (exeArg > 0 && !process.argv[exeArg + 1]) throw new Error("--exe takes the path of a quack-app.exe");
const exe = path.resolve(exeArg > 0 ? process.argv[exeArg + 1] : path.join(here, "..", "src-tauri", "target", "debug", "quack-app.exe"));
if (!fs.existsSync(exe)) throw new Error(`${exe} is missing: cargo build in app/src-tauri first`);
if (watchArg > 0 && !(Number.isFinite(watchMs) && watchMs > 0)) throw new Error(`--watch takes a number of milliseconds above 0, not ${process.argv[watchArg + 1]}`);

const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "quack-window-probe-")));
const out = path.join(profile, "probe.json");
const failures = [];
const report = { profile, failures };
const sampler = foregroundSampler();
let helper;
let child;
let appPid;
let jobPids = [];
let turnTaken = false;
try {
  for (let i = 0; i < 100 && !sampler.started() && !sampler.error; i++) await sleep(100);
  if (!sampler.started()) throw new Error("the foreground sampler did not start: nothing launched");
  const [hubPort] = await freePorts(1);
  const env = { ...process.env, QUACK_TEST_PROFILE: profile, QUACK_TEST_PORT: String(hubPort), QUACK_TEST_WINDOW_PROBE: out, ...(guard ? { QUACK_TEST_WINDOW_PROBE_GUARD: "1" } : {}), ...(watchMs ? { QUACK_TEST_WINDOW_PROBE_WATCH: String(watchMs) } : {}) };
  // From the launch: never the wait for the turn (up to 20 min), in the time, the deadline or the focus
  let started;
  // The app must end by itself within a minute of its launch, plus the --watch it was asked to
  // run: counted from the launch, never from before the turn (which may wait up to 20 min)
  const deadlineFrom = (launchedAt) => launchedAt + 60_000 + watchMs;
  let deadline;
  if (desktopRefusal) {
    // The owner's desktop, on purpose: the app must refuse it in main, before any window
    started = Date.now();
    child = spawn(exe, [], { cwd: profile, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...env, QUACK_TEST_DESKTOP: `quack-harness-nowhere-${process.pid}` } });
    appPid = child.pid;
    deadline = deadlineFrom(Date.now());
    // Listened for at once: 'close' (its pipes drained) comes after 'exit'
    const closed = new Promise((resolve) => child.once("close", resolve));
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    // A failed start (a locked exe) answers the race instead of throwing past the cleanup
    const exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve(code ?? signal));
      child.once("error", (error) => resolve(`spawn error: ${error.message}`));
    });
    // A timer cleared once the app exits: left running, it would hold this script for the minute
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(() => resolve("timeout"), deadline - Date.now())));
    report.exitCode = await Promise.race([exited, late]);
    clearTimeout(timer);
    // Its output may still be in the pipes when it exits: read until they close, up to 2 s (a
    // child holding the pipe must not hold this script)
    await Promise.race([closed, sleep(2000)]);
    report.log = log.slice(-1500);
  } else {
    helper = await desktopHelper();
    // Who holds the lock goes to stderr: stdout is the report's JSON
    report.turn = await takeTurn(helper, { waitMs: 20 * 60_000, log: (line) => console.error(line) });
    turnTaken = true;
    writeOwner({ harnessPid: process.pid, worktree: path.resolve(here, "..", ".."), started: new Date().toISOString(), exe, appPid: null, appCreated: null });
    report.desktops = await helper.call("desktop", { name: `quack-harness-${process.pid}` });
    started = Date.now();
    const launched = await helper.call("launch", { exe, cwd: profile, log: path.join(profile, "app.log"), env });
    appPid = launched.pid;
    deadline = deadlineFrom(Date.now());
    writeOwner({ harnessPid: process.pid, worktree: path.resolve(here, "..", ".."), started: new Date().toISOString(), exe, appPid: launched.pid, appCreated: launched.created });
    for (;;) {
      for (const pid of await helper.call("jobPids")) if (!jobPids.includes(pid)) jobPids.push(pid);
      const status = await helper.call("status", { waitMs: 200 });
      if (!status.running) {
        report.exitCode = status.exitCode;
        break;
      }
      // Measured on the clock: each round also waits on the helper's answers
      if (Date.now() > deadline) {
        report.exitCode = "timeout";
        break;
      }
    }
    report.log = fs.existsSync(path.join(profile, "app.log")) ? fs.readFileSync(path.join(profile, "app.log"), "utf8").slice(-1500) : "";
  }
  report.ms = Date.now() - started;
  // A probe file cut short (the app ended mid-write) is a diagnostic of its own, not an abort
  try {
    report.probe = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  } catch (error) {
    report.probe = null;
    report.probeUnreadable = error.message;
  }
  const read = (name) => (fs.existsSync(path.join(profile, name)) ? fs.readFileSync(path.join(profile, name), "utf8") : null);
  report.windowOnScreen = read("window-on-screen.txt");
  report.watchRounds = read("window-watch.txt");
  // The foreground over the run: an owner whose chain holds a process of the run is a stolen focus
  const during = sampler.samples.filter((s) => s.at >= started);
  report.foregroundSamples = during.length;
  const ours = new Set([appPid, ...jobPids]);
  report.stolen = [...new Set(during.filter((s) => s.chain?.some((pid) => ours.has(pid))).map((s) => s.pid))];
} catch (error) {
  report.error = error.message;
} finally {
  // The job ends every process the app started, whatever its parent; the refusal mode's app is
  // the PID this script spawned, alone (it starts nothing before it exits)
  if (helper) {
    const ended = await helper.call("end", {}, 60_000).catch((error) => ({ error: error.message }));
    report.endedByJob = ended.ended ?? [];
    report.leftInJob = ended.left ?? [ended.error];
    await helper.close();
  }
  if (turnTaken) clearOwner();
  if (child && child.exitCode === null && child.pid !== undefined) spawnSync("taskkill", ["/PID", String(child.pid), "/F"], { windowsHide: true });
  await sleep(1000);
  // A process naming the profile escaped the job: ended by its own PID, and the run fails
  report.leftover = processesNaming(profile, failures).map((p) => `${p.pid} ${p.name}`);
  for (const p of processesNaming(profile, failures)) spawnSync("taskkill", ["/PID", String(p.pid), "/F"], { windowsHide: true });
  await sleep(500);
  report.stillRunning = processesNaming(profile, failures).map((p) => `${p.pid} ${p.name}`);
  sampler.child.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    report.removeError = error.message;
  }
  report.profileRemoved = !fs.existsSync(profile);
}
if (watchMs) report.watchPace = report.watchRounds ? Number(report.watchRounds) / (watchMs / 50) : 0;
console.log(JSON.stringify(report, null, 2));
const ok = guard ? report.exitCode === 3 && report.windowOnScreen?.startsWith("main at ")
  : desktopRefusal ? report.exitCode === 5 && !report.probe && /runs on the desktop Default, not on quack-harness-nowhere/.test(report.log)
  : watchMs ? report.exitCode === 0 && !report.windowOnScreen && report.watchPace >= 0.5
  : report.exitCode === 0 && report.probe;
// A process query that failed leaves the cleanup unchecked; a process left in the job or still
// naming the profile was not ended; a profile left behind holds the run's files: each fails the run
process.exitCode = report.error || !ok || report.stolen?.length || failures.length || report.leftover?.length || report.stillRunning?.length || report.leftInJob?.length || !report.profileRemoved ? 1 : 0;
