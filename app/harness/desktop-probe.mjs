// The separate desktop, proven with nothing shown: a debug build in a test profile starts on a
// desktop of the harness's own (desktop.mjs) with its windows built HIDDEN and the app's watch
// running (QUACK_TEST_WINDOW_PROBE with QUACK_TEST_WINDOW_PROBE_WATCH, main.rs run_probe), and every
// 200 ms the helper lists the top-level windows of the run's processes on the test desktop, on its
// own desktop and on the input desktop (the owner's). It passes only when every window of the run
// was on the test desktop at every sample, none on the owner's, the input desktop was never the
// test one, and the app ended by itself with 0.
//
//   node app/harness/desktop-probe.mjs [--exe <quack-app.exe>] [--ms 6000] [--out <file.json>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./capture.mjs";
import { clearOwner, desktopHelper, takeTurn, writeOwner } from "./desktop.mjs";
import { foregroundSampler, freePorts, processesNaming } from "./real-window.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const exe = path.resolve(arg("--exe") ?? path.join(here, "..", "src-tauri", "target", "debug", "quack-app.exe"));
const ms = Number(arg("--ms") ?? 6000);
if (!Number.isFinite(ms) || ms <= 0) throw new Error(`--ms takes a number of milliseconds above 0, not ${arg("--ms")}`);
if (!fs.existsSync(exe)) throw new Error(`${exe} is missing`);

const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "quack-desktop-probe-")));
const report = { profile, samples: 0, failures: [] };
const sampler = foregroundSampler();
let helper;
try {
  helper = await desktopHelper();
  // Who holds the lock goes to stderr: stdout is the report's JSON
  report.turn = await takeTurn(helper, { waitMs: 20 * 60_000, log: (line) => console.error(line) });
  writeOwner({ harnessPid: process.pid, worktree: path.resolve(here, "..", ".."), started: new Date().toISOString(), exe, appPid: null, appCreated: null });
  for (let i = 0; i < 100 && !sampler.started(); i++) await sleep(100);
  if (!sampler.started()) throw new Error("the foreground sampler did not start: nothing launched");
  const name = `quack-harness-${process.pid}`;
  report.desktops = await helper.call("desktop", { name });
  report.monitors = await helper.call("monitors");
  const [hubPort] = await freePorts(1);
  const env = { ...process.env, QUACK_TEST_PROFILE: profile, QUACK_TEST_PORT: String(hubPort), QUACK_TEST_WINDOW_PROBE: path.join(profile, "probe.json"), QUACK_TEST_WINDOW_PROBE_WATCH: String(ms) };
  // --gate: the app is told its desktop and must prove it (main.rs, test_profile::test_desktop);
  // --gate-wrong names another one, and the app must end with 5 before any window (--expect-refusal)
  if (process.argv.includes("--gate")) env.QUACK_TEST_DESKTOP = name;
  if (process.argv.includes("--gate-wrong")) env.QUACK_TEST_DESKTOP = `${name}-elsewhere`;
  const started = Date.now();
  report.launch = await helper.call("launch", { exe, cwd: profile, log: path.join(profile, "app.log"), env });
  writeOwner({ harnessPid: process.pid, worktree: path.resolve(here, "..", ".."), started: new Date().toISOString(), exe, appPid: report.launch.pid, appCreated: report.launch.created });
  const seen = new Map();
  report.owner = [];
  report.inputWasTest = 0;
  report.pids = new Set();
  for (;;) {
    const w = await helper.call("windows");
    report.samples++;
    for (const p of w.pids) report.pids.add(p);
    for (const win of w.test) seen.set(win.hwnd, { ...win, desktop: w.testName });
    for (const win of [...w.owner, ...(w.input ?? [])]) report.owner.push({ at: Date.now() - started, ...win });
    if (w.input === null) report.inputUnread = (report.inputUnread ?? 0) + 1;
    if (w.inputName?.toLowerCase() === w.testName?.toLowerCase()) report.inputWasTest++;
    report.lastDesktops = { own: w.ownName, input: w.inputName, test: w.testName };
    const status = await helper.call("status");
    if (!status.running) {
      report.exitCode = status.exitCode;
      break;
    }
    if (Date.now() - started > ms + 60_000) {
      report.failures.push("the app did not end by itself");
      break;
    }
    await sleep(200);
  }
  report.ms = Date.now() - started;
  report.pids = [...report.pids];
  report.windows = [...seen.values()].map((w) => `${w.cls} pid ${w.pid} visible=${w.visible} rect=${w.rect} on ${w.desktop}`);
  // The app's own windows (main and the tray panel), built hidden: WebView2's and tao's helper
  // windows report visible at 0,0 18x18 or so, on the test desktop all the same
  report.visibleOnTest = [...seen.values()].filter((w) => w.visible && w.cls === "Tauri Window").length;
  report.appWindows = [...seen.values()].filter((w) => w.cls === "Tauri Window").length;
  const read = (f) => (fs.existsSync(path.join(profile, f)) ? fs.readFileSync(path.join(profile, f), "utf8") : null);
  report.watchRounds = read("window-watch.txt");
  report.windowOnScreen = read("window-on-screen.txt");
  report.appLog = (read("app.log") ?? "").slice(-1500);
  report.end = await helper.call("end", {}, 60_000);
  const during = sampler.samples.filter((s) => s.at >= started);
  report.foregroundSamples = during.length;
  report.stolen = [...new Set(during.filter((s) => s.chain?.some((p) => report.pids.includes(p))).map((s) => s.pid))];
} catch (error) {
  report.error = error.message;
} finally {
  await helper?.call("end", {}, 60_000).catch(() => {});
  await helper?.close();
  clearOwner();
  sampler.child.kill();
  await sleep(1000);
  report.stillNamingProfile = processesNaming(profile, report.failures).map((p) => `${p.pid} ${p.name}`);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    report.removeError = error.message;
  }
  report.profileRemoved = !fs.existsSync(profile);
}
const out = arg("--out");
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
const ok = !report.error && report.exitCode === (process.argv.includes("--expect-refusal") ? 5 : 0) && report.owner.length === 0 && report.inputWasTest === 0
  && (process.argv.includes("--expect-refusal") ? report.windows.length === 0 : report.appWindows === 2) && report.visibleOnTest === 0
  && !report.stolen.length && !report.failures.length && !report.inputUnread && !report.stillNamingProfile.length && report.profileRemoved;
process.exitCode = ok ? 0 : 1;
