// Captures the real app window (WebView2 of a debug build) in a test profile of its own
// (QUACK_TEST_PROFILE, app/src-tauri/src/test_profile.rs): its own settings, single-instance key,
// hub on a free port with an empty registry, WebView2 data, fixed answers for the AI clients,
// nothing written outside a temporary folder.
//
// Where it runs: on a Windows desktop of its own (app/harness/desktop.cs, CreateDesktop, never
// switched to), in a job object that ends every process of the run with the harness's helper.
// Nothing on that desktop reaches the owner's screens or focus, so the window is really maximised,
// minimised and restored there. The app proves that desktop before any window (QUACK_TEST_DESKTOP,
// main.rs: exit 5 otherwise). Every 200 ms the helper lists the run's top-level windows on the
// test desktop and on the owner's (its own and the input desktop): one window on the owner's, or
// the test desktop on screen, fails the run. Task A's placement stays as the second line: each
// test window starts on a monitor corner covering no pixel and moves off screen once built, and
// the app ends (3) if tao did not keep that corner. A foreground sampler runs the whole time.
//
// Every action is a Runtime.evaluate over the DevTools protocol (no mouse, no keyboard), except
// the restore from minimised: a no-activate ShowWindow by the helper, on the test desktop, as the
// taskbar would (nothing else can: the page may not call unminimize).
//
// Runs take turns: one at a time for this Windows user, in any session (a named mutex held by the helper, freed by
// Windows if it dies; the holder in %LOCALAPPDATA%\quack-harness\real-window.json). A run waits up
// to --wait-minutes (20), naming the holder every 15 s. A killed run's app dies with its job; one
// found alive anyway stops the next run, which never ends it (desktop.mjs takeTurn).
//
//   node app/harness/real-window.mjs --out <dir> [--build] [--exe <quack-app.exe>] [--example-place]
//     [--wait-minutes 20]
//
// --build first runs `npm run bundle:hub` (dist/ for the debug hub, resources/ for the Tauri
// build) and `cargo build` with CARGO_TARGET_DIR=app/src-tauri/target. The debugging port is
// open only while this runs: the app is quit through its own `quit` command (which stops its
// hub), then the job ends whatever is left, and the profile is removed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cdp, sleep, TITLEBAR_PROBE, waitFor } from "./capture.mjs";
import { clearOwner, desktopHelper, takeTurn, writeOwner } from "./desktop.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const tauriDir = path.join(repo, "app", "src-tauri");
const targetDir = path.join(tauriDir, "target");
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const flag = (name) => process.argv.includes(name);

/** The arguments both windows carry (tauri.conf.json), the debugging port, and no occlusion: an
 * off-screen window counts as covered and would stop drawing */
const BROWSER_ARGS = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-gpu";
/** The main window's title in a debug build (Dev): how the helper's window list names it */
const MAIN_TITLE = JSON.parse(fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf8")).app.windows.find((w) => w.label === "main").title;
const SW_SHOWNOACTIVATE = 4;

/**
 * What `ai-clients` answers in the profile (src/testProfile.ts reads <profile>/ai-clients.json):
 * one of each state the Connect to AI dialog shows. Without the file, one client per kind, none installed
 */
const AI_CLIENTS = [
  { client: "claude", id: "claude", label: "Claude Code", installed: true, connected: true, guarded: true, reviewed: true, rule: "current" },
  { client: "claude", id: "claude:C:\\Users\\tester\\.claude-work", label: "Claude Code (.claude-work)", dir: "C:\\Users\\tester\\.claude-work", installed: true, connected: false },
  { client: "cursor", id: "cursor", label: "Grok Build (formerly Cursor)", installed: false, connected: false },
  { client: "codex", id: "codex", label: "Codex", installed: true, connected: true, reviewed: true, rule: "outdated" },
];
/** Ten AI folders (nine installed, one not): the dialog's long list, which scrolls inside it */
const AI_MANY = [
  ...Array.from({ length: 9 }, (_, i) => ({ client: "claude", id: `claude:C:\\Users\\tester\\.claude-${i + 1}`, label: `Claude Code (.claude-${i + 1})`, dir: `C:\\Users\\tester\\.claude-${i + 1}`, installed: true, connected: i % 3 === 0 })),
  { client: "cursor", id: "cursor", label: "Grok Build (formerly Cursor)", installed: false, connected: false },
];
const aiFile = (profile) => path.join(profile, "ai-clients.json");
// Settings' own Connect to AI (its card in .set-list): the AI-rule notice over the page carries a
// button with the same text, which opens the same dialog through another handler (main.js
// renderRuleNotice); this harness means the Settings one
const openAi = "[...document.querySelectorAll('.set-list button')].find((b) => b.textContent === 'Connect to AI').click()";
const cancelAi = "document.querySelector('#aiConnect .dlg-foot .btn.ghost').click()";

const SETTINGS_SHOTS = [
  // Settings opens from the rail's gear (04/12/26: it left the games panel)
  { name: "settings", then: "document.querySelector('.rail .gear').click()", settle: "document.querySelectorAll('.card').length > 5" },
  // Its page scrolled to the end: the bar beside the cards, nothing under it or cut
  { name: "settings-end", then: "document.querySelector('.set-list').scrollTop = 1e6", settle: "document.querySelector('.set-list').scrollTop > 0" },
  // Connect to AI with the profile's clients: it answers at once (no real CLI runs in a test profile)
  { name: "connect-ai", then: openAi, settle: `document.querySelectorAll('#aiConnect .ai-option').length === ${AI_CLIENTS.length} && document.querySelectorAll('#aiConnect .ai-option.off').length === 1`, wait: 5000 },
  // Ten AI folders: the list scrolls inside the dialog, its scrollbar as WebView2 draws it (read:
  // the list's scroll and scrollbar facts), scrolled to its end
  { name: "connect-ai-many", prepare: (profile) => fs.writeFileSync(aiFile(profile), JSON.stringify(AI_MANY, null, 2)),
    then: `(async () => { ${cancelAi}; await new Promise((r) => setTimeout(r, 300)); ${openAi}; })()`,
    settle: `document.querySelectorAll('#aiConnect .ai-option').length === ${AI_MANY.length} && (document.querySelector('#aiConnect .setup-options').scrollTop = 1e6) > 0`, wait: 5000,
    read: `(() => { const l = document.querySelector('#aiConnect .setup-options'); const d = document.querySelector('#aiConnect .dialog'); const s = getComputedStyle(l); const r = (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(Math.round); };
      return { options: l.querySelectorAll('.ai-option').length, scrolls: l.scrollHeight > l.clientHeight, scrollTop: Math.round(l.scrollTop), scrollHeight: l.scrollHeight, clientHeight: l.clientHeight,
        scrollbarPx: l.offsetWidth - l.clientWidth - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth), gutter: s.scrollbarGutter, scrollbarWidth: s.scrollbarWidth, scrollbarColor: s.scrollbarColor,
        list: r(l), dialog: r(d), viewport: [innerWidth, innerHeight], dialogInView: d.getBoundingClientRect().bottom <= innerHeight && d.getBoundingClientRect().top >= 0 }; })()` },
  // The same dialog on a computer with no AI: three clients, none installed, the note under them
  { name: "connect-ai-none", prepare: (profile) => fs.rmSync(aiFile(profile)), then: `(async () => { ${cancelAi}; await new Promise((r) => setTimeout(r, 300)); ${openAi}; })()`,
    settle: "document.querySelectorAll('#aiConnect .ai-option.off').length === 3 && document.querySelector('#aiConnect .setup-options .note')", wait: 5000 },
];
const EMPTY_SHOTS = [{ name: "home", ready: "document.querySelector('.connect .btn') && document.querySelector('#side .side-add')" }, ...SETTINGS_SHOTS];

/**
 * --example-place: a made-up place in a folder of the profile, so the tabs open. Its daemon runs
 * hidden (windowsHide in src/hub/hub.ts) and only this run's hub knows it: the plugins in Studio
 * reach a daemon only through the hub on their own port (3825 / 3826). Nothing clicked here
 * reaches open_path or pick_folder, which would open real windows.
 */
const EXAMPLE = { placeId: "98112345678901", name: "Quack Lab" };
const RENAMED = "Strike Reborn";
const TABS = ["output", "playtest", "merges", "analysis", "queue", "folder"];
const EXAMPLE_SHOTS = [
  // The games panel lists only games now (Settings is the rail's gear): the example place is the one
  { name: "place", ready: "document.querySelectorAll('#side .game').length >= 1", then: "document.querySelector('#side .game').click()", settle: "!document.querySelector('.rail .navlink:disabled')" },
  ...TABS.map((view) => ({ name: `tab-${view}`, then: `document.querySelector('.rail .navlink[data-view="${view}"]').click(); new Promise((r) => setTimeout(r, 1500))`, settle: `document.querySelector('.rail .navlink.on')?.dataset.view === '${view}'` })),
  // Rename, in the Folder tab the last one left open, through the app's real hub: the run then
  // reads the profile's registry for RENAMED (renamedOnDisk in the report)
  { name: "folder-rename", then: "[...document.querySelectorAll('.folder .field .btn')].find((b) => b.textContent === 'Rename').click()", settle: "document.activeElement === document.querySelector('.folder .field .field-input')" },
  { name: "folder-renamed", then: `const i = document.querySelector('.folder .field .field-input'); i.value = '${RENAMED}'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`,
    settle: `document.querySelector('.head h1')?.textContent === '${RENAMED}' && [...document.querySelectorAll('#side .game b')].some((b) => b.textContent === '${RENAMED}')`, wait: 10_000,
    read: "({ toast: document.querySelector('.toast')?.textContent ?? null })" },
  // The header's "Open in" menu, opened by its ▾ (only when this PC has two editors or more): no
  // item is picked, so no editor opens; then closed by a dispatched Escape (no real key)
  { name: "menu-open-in", then: "document.querySelector('#openCode .more')?.click(); true", settle: "document.querySelector('.menu') || !document.querySelector('#openCode .more')",
    read: "({ split: !!document.querySelector('#openCode .more'), menu: !!document.querySelector('.menu'), items: document.querySelectorAll('.menu [role=menuitem]').length, focused: document.activeElement?.closest('.menu') ? document.activeElement.textContent : null })" },
  { name: "menu-closed", then: "dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true", settle: "!document.querySelector('.menu')" },
  ...SETTINGS_SHOTS,
];

/**
 * Where the main window is, in the page, every 100 ms: its outer rect against every monitor (both
 * in physical pixels, from the Tauri API), with whether it was maximised. On the test desktop a
 * maximised window is on that desktop's monitor and nobody sees it, so this is a record, not a
 * check; the check is the helper's list of the owner's desktops. The first read, before any
 * action, must still be off every monitor: task A's placement.
 */
const RECT_WATCH = `(async () => {
  const api = window.__TAURI__.window;
  const w = api.getCurrentWindow();
  const monitors = (await api.availableMonitors()).map((m) => ({ name: m.name, x: m.position.x, y: m.position.y, w: m.size.width, h: m.size.height }));
  const watch = window.__rectWatch = { monitors, samples: 0, onScreen: [], errors: [], last: null };
  watch.check = async () => {
    try {
      const [p, s, maximized] = await Promise.all([w.outerPosition(), w.outerSize(), w.isMaximized()]);
      watch.samples++;
      watch.last = { x: p.x, y: p.y, w: s.width, h: s.height, maximized };
      for (const m of monitors) {
        if (p.x < m.x + m.w && m.x < p.x + s.width && p.y < m.y + m.h && m.y < p.y + s.height) watch.onScreen.push({ at: Date.now(), monitor: m.name, rect: watch.last });
      }
    } catch (error) {
      watch.errors.push(String(error));
    }
  };
  await watch.check();
  setInterval(watch.check, 100);
  return monitors.length;
})()`;
const RECT_READ = "(async () => { const w = window.__rectWatch; if (!w) return null; await w.check(); return JSON.stringify({ monitors: w.monitors, samples: w.samples, onScreen: w.onScreen.slice(0, 3), onScreenCount: w.onScreen.length, onScreenNotMaximized: w.onScreen.filter((s) => !s.rect.maximized).length, errors: w.errors.slice(0, 5), last: w.last }); })()";

/** The window as the Tauri API reads it (physical pixels) */
const WINDOW_FACTS = `(async () => {
  const w = window.__TAURI__.window.getCurrentWindow();
  const [decorated, resizable, scale, outer, inner, outerSize, innerSize, maximized, minimized, visible] = await Promise.all([
    w.isDecorated(), w.isResizable(), w.scaleFactor(), w.outerPosition(), w.innerPosition(), w.outerSize(), w.innerSize(), w.isMaximized(), w.isMinimized(), w.isVisible()]);
  return JSON.stringify({ decorated, resizable, scale, maximized, minimized, visible, viewport: [innerWidth, innerHeight], outer: [outer.x, outer.y, outerSize.width, outerSize.height], inner: [inner.x, inner.y, innerSize.width, innerSize.height],
    insets: { top: inner.y - outer.y, left: inner.x - outer.x, right: outer.x + outerSize.width - inner.x - innerSize.width, bottom: outer.y + outerSize.height - inner.y - innerSize.height } });
})()`;

/**
 * The kit's window layer against the bar it copies (app/ui/windowcontrols.js windowLayer): its
 * drag strip over the bar, its buttons over the bar's own, in CSS pixels. The bar is found as the
 * layer finds it, the outermost run of drag regions around the page's own .window-controls.
 */
const LAYER_READ = `(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map((v) => Math.round(v * 10) / 10); };
  const own = [...document.querySelectorAll('.window-controls')].find((el) => !el.closest('.window-layer'));
  let bar = own;
  for (let el = own?.parentElement; el?.hasAttribute('data-tauri-drag-region'); el = el.parentElement) bar = el;
  const layer = document.querySelector('.window-layer');
  return JSON.stringify({ viewport: [innerWidth, innerHeight], dialog: !!document.querySelector('body > .overlay'), layerShown: !!layer && !layer.classList.contains('hidden'),
    bar: r(bar), drag: r(document.querySelector('.window-layer-drag')), controls: r(own), copy: r(document.querySelector('.window-layer-controls .window-controls')) });
})()`;
const sameRect = (a, b) => !!a && !!b && a.every((v, i) => Math.abs(v - b[i]) <= 1);

/**
 * Whether the page may call a window command, without touching any window: the command is
 * invoked for a window label that does not exist. A command the capability grants gets past the
 * permission check and fails on the label ("window not found"); one it does not grant is refused
 * before ("not allowed"). Dragging is proven granted this way: a drag is the OS following the
 * real mouse.
 */
const aclAnswer = (command) => `window.__TAURI_INTERNALS__.invoke('plugin:window|${command}', { label: 'quack-harness-no-such-window' }).then(() => 'answered', (e) => String(e))`;
const GRANTED_TO_MAIN = ["start_dragging", "internal_toggle_maximize", "toggle_maximize", "minimize", "close", "is_maximized"];

const evalValue = async (page, expression) => {
  const answer = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
  return answer.result.value;
};
/**
 * The window button a user's click lands on: with a dialog open, the window layer's copy (the
 * bar's own set is inert then, app/ui/windowcontrols.js), else the bar's own
 */
const WIN_BUTTON = (i) => `(document.querySelector('.window-layer:not(.hidden) .window-controls') ?? document.querySelector('.topbar .window-controls')).querySelectorAll('button')[${i}]`;
/** Which set that is, for the report */
const WIN_SET = "document.querySelector('.window-layer:not(.hidden) .window-controls') ? 'layer' : 'bar'";

/** Reads `expression` until it is true (waitFor would read a promise itself as true) */
async function until(page, expression, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await evalValue(page, expression).catch(() => false)) return true;
    await sleep(100);
  }
  return false;
}

/** The monitor (test desktop's, physical) a rect overlaps most, with its work area */
function monitorOf(rect, monitors) {
  const overlap = (m) => Math.max(0, Math.min(rect[2], m.rect[2]) - Math.max(rect[0], m.rect[0])) * Math.max(0, Math.min(rect[3], m.rect[3]) - Math.max(rect[1], m.rect[1]));
  return [...monitors].sort((a, b) => overlap(b) - overlap(a))[0] ?? null;
}

/** How far each edge of a rect lies outside an area (left, top, right, bottom; positive = past it) */
const overflow = (rect, area) => ({ left: area[0] - rect[0], top: area[1] - rect[1], right: rect[2] - area[2], bottom: rect[3] - area[3] });

/**
 * The title bar in the real window, on the test desktop: the frame is gone (the Tauri API's
 * numbers), the bar's buttons and drag areas (the same probe as the harness shots), the commands
 * the buttons and the drag script need are granted to main and not to the tray, a capture of the
 * whole window with its frame (PrintWindow), then through the buttons' own clicks: maximise (the
 * state, the icon, the rect against the monitor's work area, captures), restore, minimise, a
 * dialog opened while minimised, the restore (the helper's no-activate ShowWindow) and the
 * layer's strip and buttons over the bar again, and close last (the window hides to the tray, the
 * app and its hub keep running). Never a mouse event on a drag area.
 */
async function titlebarChecks({ main, tray, out, hubPort, app, helper, mainWindow }) {
  const result = { problems: [], notTested: ["dragging and double click (the OS follows the real mouse)", "resizing from the edges (the real mouse)"] };
  const problem = (text) => result.problems.push(text);
  const facts = async () => JSON.parse(await evalValue(main.page, WINDOW_FACTS));
  const native = () => helper.call("window", { hwnd: mainWindow() });
  const probe = async (maxState) => {
    const text = await evalValue(main.page, `JSON.stringify(${TITLEBAR_PROBE})`);
    const p = JSON.parse(text);
    // A dialog a shot left open (connect-ai) covers the page: then the band drags, the layer
    // lies exactly on the bar, the bar's own buttons are inert and the dialog keeps out of it, as
    // in the harness's titlebar-dialog-* shots (task B's shell: the shortcuts and the tabs)
    // (capture.mjs TITLEBAR_OK's fields, plus the maximise state and the dialog's own band)
    const ok = p.buttonsHit.length === 3 && p.buttonsHit.every(Boolean) && !p.buttonsDrag.some(Boolean) && p.controlsGapDrags && p.gapDrags && p.brandDrags && p.tabsFit && !p.railDrag && p.railCount === 7
      && p.inView && p.clearOfTools && p.railFits && p.maxState === maxState
      && (p.dialog ? !p.railHit && p.layerShown && p.layerExact && p.ownInert && p.dialog.top >= p.dialog.barBottom - 0.5 && p.dialog.clearOfButtons && p.dialog.bandDrags : p.railHit && !p.layerShown && !p.ownInert);
    return { ok, p, text };
  };
  const pageShot = async (name) => {
    const { data } = await main.page.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(out, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  };
  const frameShot = (name) => helper.call("shot", { hwnd: mainWindow(), path: path.join(out, `${name}.png`) }, 60_000);
  try {
    result.before = await facts();
    result.nativeBefore = await native();
    const f = result.before;
    if (f.decorated !== false) problem(`the window is decorated (${f.decorated})`);
    if (f.resizable !== true) problem("the window is not resizable");
    // A Windows title bar is about 31 px (at 100 %) above the page; without the frame the page
    // starts 1 px (times the scale) under the window's top, the shadow's own inset (tao)
    if (f.insets.top > Math.ceil(2 * f.scale)) problem(`the page starts ${f.insets.top} px under the window's top: a title bar is there`);
    if (f.maximized || f.minimized || !f.visible) problem(`unexpected start state ${JSON.stringify(f)}`);

    // The bar as the user meets it, in English, read by point
    const first = await probe("maximize");
    result.probe = first.p;
    if (!first.ok) problem(`title bar probe: ${first.text}`);
    result.file = await pageShot("titlebar-real");
    // The whole window as Windows draws it: the frame, its border and corners, not only the page
    result.frame = await frameShot("frame-real").catch((error) => (problem(`no frame capture: ${error.message}`), null));

    // Granted to main, refused to the tray (with a command main is not granted as the control)
    result.acl = {};
    for (const command of GRANTED_TO_MAIN) {
      const answer = await evalValue(main.page, aclAnswer(command));
      result.acl[command] = answer;
      if (!/not found/i.test(answer) || /not allowed/i.test(answer)) problem(`main may not call ${command}: ${answer}`);
    }
    const control = await evalValue(main.page, aclAnswer("set_decorations"));
    result.acl.set_decorations = control;
    if (!/not allowed/i.test(control)) problem(`the permission probe cannot tell: set_decorations answered ${control}`);
    if (tray) {
      for (const command of ["minimize", "start_dragging"]) {
        const answer = await evalValue(tray.page, aclAnswer(command));
        result.acl[`tray ${command}`] = answer;
        if (!/not allowed/i.test(answer)) problem(`the tray may call ${command}: ${answer}`);
      }
    } else problem("no tray page for the permission check");

    // Maximise, through the button's own click: the window says so, the button turns into
    // Restore, and the window covers its monitor's work area (on the test desktop's monitor). The
    // connect-ai-none dialog is still open: the click goes to the window layer's copy, the one a
    // user's click lands on (the bar's own set is inert under a dialog)
    result.maximizeClickedOn = await evalValue(main.page, WIN_SET);
    if (result.maximizeClickedOn !== "layer") problem(`maximise was clicked on the ${result.maximizeClickedOn}'s buttons, not the window layer's copy over the open dialog`);
    await evalValue(main.page, `${WIN_BUTTON(1)}.click()`);
    const maximized = await until(main.page, "window.__TAURI__.window.getCurrentWindow().isMaximized()");
    const restoreIcon = await until(main.page, `${WIN_BUTTON(1)}.dataset.state === 'restore'`);
    await sleep(800);
    result.maximized = await facts();
    result.nativeMaximized = await native();
    const monitors = (await helper.call("monitors")).test.monitors;
    const m = monitorOf(result.nativeMaximized.rect, monitors);
    result.maximizedOn = m && {
      monitor: m.rect, work: m.work, rect: result.nativeMaximized.rect, frame: result.nativeMaximized.frame, client: result.nativeMaximized.client,
      rectPastWork: overflow(result.nativeMaximized.rect, m.work), framePastWork: result.nativeMaximized.frame && overflow(result.nativeMaximized.frame, m.work), clientPastWork: overflow(result.nativeMaximized.client, m.work),
    };
    if (!maximized) problem("the maximise button did not maximise the window");
    if (!restoreIcon) problem("the maximise button did not turn into Restore");
    if (!result.nativeMaximized.zoomed) problem("Windows does not read the window as maximised (IsZoomed)");
    const maxProbe = await probe("restore");
    result.probeMaximized = maxProbe.p;
    if (!maxProbe.ok) problem(`title bar probe, maximised: ${maxProbe.text}`);
    result.maximizedFile = await pageShot("titlebar-real-maximized");
    result.maximizedFrame = await frameShot("frame-real-maximized").catch((error) => (problem(`no maximised frame capture: ${error.message}`), null));

    // Restore, through the same button
    result.restoreClickedOn = await evalValue(main.page, WIN_SET);
    await evalValue(main.page, `${WIN_BUTTON(1)}.click()`);
    const restored = await until(main.page, "window.__TAURI__.window.getCurrentWindow().isMaximized().then((m) => !m)");
    const maxIcon = await until(main.page, `${WIN_BUTTON(1)}.dataset.state === 'maximize'`);
    await sleep(800);
    result.restored = await facts();
    result.nativeRestored = await native();
    if (!restored) problem("the restore button did not restore the window");
    if (!maxIcon) problem("the restore button did not turn back into Maximize");
    if (!sameRect(result.nativeRestored.rect, result.nativeBefore.rect)) problem(`restored to ${result.nativeRestored.rect}, not to ${result.nativeBefore.rect}`);

    // Minimise, through the button's own click. The dialog a shot left open is closed first, so
    // the one opened while minimised is a new one
    await evalValue(main.page, `document.querySelector('#aiConnect .dlg-foot .btn.ghost')?.click(); true`);
    await until(main.page, "!document.querySelector('body > .overlay')");
    // The bar with no dialog open (the other reads all have one): the rail answers its point,
    // the window layer is hidden and the bar's own buttons are live
    const plain = await probe("maximize");
    result.probeNoDialog = plain.p;
    if (plain.p.dialog) problem(`title bar probe, no dialog: a dialog is still open: ${plain.text}`);
    else if (!plain.ok) problem(`title bar probe, no dialog: ${plain.text}`);
    result.noDialogFile = await pageShot("titlebar-real-no-dialog");
    await evalValue(main.page, `${WIN_BUTTON(0)}.click()`);
    const minimized = await until(main.page, "window.__TAURI__.window.getCurrentWindow().isMinimized()");
    await sleep(800);
    result.minimized = await facts();
    result.nativeMinimized = await native();
    if (!minimized) problem("the minimise button did not minimise the window");
    if (!result.nativeMinimized.iconic) problem("Windows does not read the window as minimised (IsIconic)");

    // A dialog arrives while minimised (as a write waiting for an answer does, alert_approval):
    // the layer measures the bar when the dialog appears, and again on the page's resize
    await evalValue(main.page, openAi);
    const opened = await until(main.page, "!!document.querySelector('#aiConnect .ai-option')");
    result.layerWhileMinimized = JSON.parse(await evalValue(main.page, LAYER_READ));
    if (!opened) problem("the dialog did not open while minimised");
    // Back from the taskbar: the helper's no-activate ShowWindow, on the test desktop
    result.showAnswer = await helper.call("show", { hwnd: mainWindow(), how: SW_SHOWNOACTIVATE });
    const back = await until(main.page, "window.__TAURI__.window.getCurrentWindow().isMinimized().then((m) => !m)");
    await sleep(800);
    result.afterRestore = await facts();
    result.nativeAfterRestore = await native();
    const layer = JSON.parse(await evalValue(main.page, LAYER_READ));
    result.layerAfterRestore = layer;
    if (!back) problem("the window did not come back from minimised");
    if (!layer.layerShown) problem(`the window layer is not shown over the dialog after the restore: ${JSON.stringify(layer)}`);
    else if (!sameRect(layer.drag, layer.bar) || !sameRect(layer.copy, layer.controls)) problem(`after the restore the layer is not over the bar (app/ui/windowcontrols.js): ${JSON.stringify(layer)}`);
    const dialogProbe = await probe("maximize");
    result.probeAfterRestore = dialogProbe.p;
    if (!dialogProbe.ok) problem(`title bar probe after the restore, dialog open: ${dialogProbe.text}`);
    result.afterRestoreFile = await pageShot("titlebar-real-dialog-after-minimize");

    // Close, through the button's own click: the frame's close did this (main.rs: the window
    // hides to the tray), so the app and its hub keep running
    await evalValue(main.page, `${WIN_BUTTON(2)}.click()`);
    const hidden = await until(main.page, "window.__TAURI__.window.getCurrentWindow().isVisible().then((v) => !v)");
    await sleep(800);
    result.closed = { hidden, appRunning: app.exitCode === null, hubAnswers: await portAnswers(hubPort), pageAnswers: (await evalValue(main.page, "document.readyState").catch(() => null)) === "complete" };
    if (!hidden) problem("the close button did not hide the window");
    if (!result.closed.appRunning) problem("the app quit on close");
    if (!result.closed.hubAnswers) problem("the hub stopped on close");
    if (!result.closed.pageAnswers) problem("the window's page is gone after close (it should only hide)");
  } catch (error) {
    problem(`title bar checks failed: ${error.message}`);
  }
  return result;
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32", ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
}

/**
 * `count` distinct ports nothing listens on now, never a real hub's: all are held open until
 * every one is picked, so two calls cannot get the same port
 */
export async function freePorts(count) {
  const held = [];
  const listen = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  try {
    while (held.filter((s) => ![3825, 3826].includes(s.address().port)).length < count) held.push(await listen());
    return held.map((s) => s.address().port).filter((p) => ![3825, 3826].includes(p)).slice(0, count);
  } finally {
    await Promise.all(held.map((s) => new Promise((r) => s.close(r))));
  }
}

/** A PowerShell command's output; "" (and the reason in `failures`) when it could not run */
function powershell(script, env, failures) {
  // A query that hangs is cut at 30 s, so the cleanup that depends on it still runs
  const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 30_000, ...(env ? { env: { ...process.env, ...env } } : {}) });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    failures?.push(`powershell failed: ${result.error?.message ?? (result.signal ? `stopped (${result.signal})` : `exit ${result.status}`)}`);
    return "";
  }
  return result.stdout;
}

function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(500);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
    socket.once("error", () => resolve(false));
  });
}

const json = async (url, ms = 3000) => (await fetch(url, { signal: AbortSignal.timeout(ms) })).json();

/**
 * One PowerShell, read only, for the whole run: every 100 ms the process owning the foreground
 * window (GetForegroundWindow) and its chain of parents, looked up only when the owner changes.
 * A parent is followed only if it started before its child, so a reused PID never joins a
 * chain; a parent that no longer exists ends it. "?" when the owner was gone before it could be
 * looked up or a lookup failed, and the lookup is tried again on the next sample. Any other
 * error stops the sampler, which fails the run. Each sample keeps the time it arrived; the app
 * owned the focus when its PID is in a chain.
 */
export function foregroundSampler() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Q -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'
$last = -1; $chain = ''
while ($true) {
  $p = 0; [void][Q.W]::GetWindowThreadProcessId([Q.W]::GetForegroundWindow(), [ref]$p)
  if ($p -ne $last) {
    $last = $p; $ids = @(); $cur = $p; $born = [datetime]::MaxValue; $chain = ''
    for ($i = 0; $i -lt 32 -and $cur -gt 0; $i++) {
      try { $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" } catch { $chain = '?'; break }
      if (-not $proc) { if ($i -eq 0) { $chain = '?' }; break }
      if ($proc.CreationDate -and $proc.CreationDate -gt $born) { break }
      $ids += [int]$proc.ProcessId; $born = $proc.CreationDate; $cur = [int]$proc.ParentProcessId
      if ($ids -contains $cur) { break }
    }
    if ($chain -eq '?') { $last = -1 } else { $chain = $ids -join ',' }
  }
  [Console]::Out.WriteLine("$p|$chain"); [Console]::Out.Flush(); Start-Sleep -Milliseconds 100
}`;
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const sampler = { child, samples: [], error: null, started: () => sampler.samples.length > 0 };
  child.on("error", (error) => (sampler.error = error));
  let buffer = "";
  child.stdout.on("data", (d) => {
    buffer += d;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const m = /^(\d+)\|([\d,]*|\?)$/.exec(line.trim());
      if (m) sampler.samples.push({ at: Date.now(), pid: Number(m[1]), chain: m[2] === "?" ? null : m[2].split(",").filter(Boolean).map(Number) });
    }
  });
  return sampler;
}

/** Processes whose command line names `text` (this run's profile folder: only this run's) */
export function processesNaming(text, failures) {
  const script = `$t = $env:QUACK_FIND; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($t) -and $_.ProcessId -ne $PID } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
  const out = powershell(script, { QUACK_FIND: text }, failures);
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => ({ pid: Number(l.split(" ")[0]), name: l.split(" ").slice(1).join(" ") }));
}

/**
 * The owner's installed Quack and Quack Dev (their app processes, by install folder, and whoever
 * listens on 3825 and 3826), read only, before and after the run: they must be the same
 */
function installedApps(failures) {
  const script = `$roots = @("$env:LOCALAPPDATA\\Quack\\", "$env:LOCALAPPDATA\\Quack Dev\\")
Get-CimInstance Win32_Process | Where-Object { $p = $_.ExecutablePath; $p -and @($roots | Where-Object { $p.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count } | ForEach-Object { "app $($_.ProcessId) $($_.CreationDate.ToFileTimeUtc()) $($_.Name)" }
Get-NetTCPConnection -State Listen -LocalPort 3825,3826 -ErrorAction SilentlyContinue | ForEach-Object { "hub $($_.LocalPort) $($_.OwningProcess)" }`;
  return [...new Set(powershell(script, null, failures).split(/\r?\n/).map((l) => l.trim()).filter(Boolean))].sort();
}

async function pageTarget(debugPort, match, ms, gone = () => false) {
  const start = Date.now();
  while (Date.now() - start < ms && !gone()) {
    const list = await json(`http://127.0.0.1:${debugPort}/json/list`).catch(() => []);
    const target = list.find((t) => t.type === "page" && match(t.url));
    if (target) return target;
    await sleep(200);
  }
  return null;
}

/** Captures one page as it is, with what went wrong on it */
async function shoot(page, events, out, name, shot) {
  const problems = [];
  if (shot.ready && !(await waitFor(page, shot.ready, shot.wait ?? 30_000))) problems.push(`never ready: ${shot.ready}`);
  if (shot.then) {
    // A click that throws (no such button) is a problem even when the wait below is already true
    const answer = await page.send("Runtime.evaluate", { expression: shot.then, awaitPromise: true }).catch((error) => ({ exceptionDetails: { text: error.message } }));
    if (answer.exceptionDetails) problems.push(`action failed: ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}`);
    if (!(await waitFor(page, shot.settle ?? "true", shot.wait ?? 8000))) problems.push(`never settled: ${shot.settle}`);
  }
  // A page that closes or stops answering is this shot's problem, not the end of the run
  let file;
  try {
    await page.send("Runtime.evaluate", { expression: "document.fonts.ready", awaitPromise: true });
    await sleep(400);
    const { data } = await page.send("Page.captureScreenshot", { format: "png" });
    file = path.join(out, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  } catch (error) {
    problems.push(`no capture: ${error.message}`);
  }
  let facts = {};
  try {
    const answer = await page.send("Runtime.evaluate", {
      expression: "JSON.stringify({ visibility: document.visibilityState, focus: document.hasFocus(), width: innerWidth, height: innerHeight, dpr: devicePixelRatio, fonts: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family), tabsDisabled: document.querySelectorAll('.rail .navlink:disabled').length })",
      returnByValue: true,
    });
    facts = JSON.parse(answer.result.value);
  } catch (error) {
    problems.push(`page facts unread: ${error.message}`);
  }
  // What a shot reads for the report (a value, or a promise of one), after its capture
  if (shot.read) {
    const answer = await page.send("Runtime.evaluate", { expression: shot.read, awaitPromise: true, returnByValue: true }).catch((error) => ({ exceptionDetails: { text: error.message } }));
    if (answer.exceptionDetails) problems.push(`read failed: ${answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text}`);
    else facts.read = answer.result.value;
  }
  problems.push(
    ...events.splice(0).flatMap((e) =>
      e.method === "Runtime.exceptionThrown" ? [`exception: ${e.params.exceptionDetails.exception?.description ?? e.params.exceptionDetails.text}`]
      : e.method === "Runtime.consoleAPICalled" && e.params.type === "error" ? [`console.error: ${e.params.args.map((a) => a.value ?? a.description).join(" ")}`]
      : e.method === "Log.entryAdded" && e.params.entry.level === "error" ? [`log: ${e.params.entry.text}`]
      : []),
  );
  return { name, file, problems, facts };
}

async function openPage(target) {
  const events = [];
  const page = await cdp(target.webSocketDebuggerUrl, (m) => events.push(m));
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  return { page, events };
}

/**
 * Every 200 ms until stopped: the run's top-level windows on each desktop (helper `windows`) and
 * whether the app still runs. A window of the run on the owner's desktop, the test desktop read as
 * the input one, or an input desktop that cannot be read, is recorded; the report fails on any.
 */
function watchDesktops(helper, app) {
  const watch = { samples: 0, owner: [], inputWasTest: 0, inputUnread: 0, uncounted: 0, foregroundHits: 0, ownerCounts: [], errors: [], pids: new Set(), exes: new Map(), test: new Map(), main: null, stop: false };
  watch.done = (async () => {
    while (!watch.stop) {
      try {
        const w = await helper.call("windows");
        watch.samples++;
        for (const pid of w.pids) watch.pids.add(pid);
        for (const p of w.procs) if (p.exe) watch.exes.set(p.pid, p.exe);
        // The owner's desktop was really read: it lists windows, and the foreground one among them
        // (a foreground of 0, between two windows, says nothing either way)
        if (!(w.ownerCount > 0) || w.foregroundListed === false) watch.uncounted++;
        // A foreground found in the owner's list: the control really matched at least once
        if (w.foregroundListed === true) watch.foregroundHits++;
        watch.ownerCounts.push(w.ownerCount);
        for (const win of [...w.owner, ...(w.input ?? [])]) if (watch.owner.length < 20) watch.owner.push({ at: Date.now(), desktop: w.ownName, ...win });
        if (w.input === null) watch.inputUnread++;
        if (w.inputName && w.inputName.toLowerCase() === w.testName?.toLowerCase()) watch.inputWasTest++;
        for (const win of w.test) watch.test.set(win.hwnd, `${win.cls} "${win.title}" pid ${win.pid}`);
        // On the owner's screen, or able to reach it: the whole run ends now, by its job
        if (watch.owner.length || watch.inputWasTest) {
          watch.stoppedRun = (await helper.call("end", {}, 60_000).catch((error) => ({ error: error.message })));
          watch.stop = true;
          break;
        }
        const main = w.test.find((win) => win.cls === "Tauri Window" && win.title === MAIN_TITLE && win.pid === app.pid);
        if (main) watch.main = main.hwnd;
        const status = await helper.call("status");
        if (!status.running) app.exitCode = status.exitCode;
      } catch (error) {
        if (watch.errors.length < 10) watch.errors.push(error.message);
      }
      await sleep(200);
    }
  })();
  return watch;
}

export async function realWindow({ out, exe, build, examplePlace = false, waitMinutes = 20 }) {
  if (build) {
    run("npm", ["run", "bundle:hub"], { cwd: repo });
    run("cargo", ["build"], { cwd: tauriDir, env: { ...process.env, CARGO_TARGET_DIR: targetDir } });
  }
  // Absolute: the app starts with the profile as its working folder
  exe = path.resolve(exe ?? path.join(targetDir, "debug", "quack-app.exe"));
  if (!fs.existsSync(exe)) throw new Error(`${exe} is missing: run with --build`);
  fs.mkdirSync(out, { recursive: true });

  // Failures of the process queries the checks and the cleanup rest on
  const failures = [];
  const report = { shots: [], timings: {}, failures, problems: [] };
  report.code = codeThatRan();
  report.installedBefore = installedApps(failures);
  const helper = await desktopHelper();
  const sampler = foregroundSampler();
  const app = { pid: undefined, exitCode: null };
  let profile;
  let started;
  let desktop;
  let turnTaken = false;
  try {
    report.turn = await takeTurn(helper, { waitMs: waitMinutes * 60_000, log: (line) => console.log(line) });
    turnTaken = true;
    const owner = { harnessPid: process.pid, worktree: repo, exe, started: new Date().toISOString(), appPid: null, appCreated: null };
    writeOwner(owner);

    const [hubPort, debugPort] = await freePorts(2);
    if (await portAnswers(hubPort)) throw new Error(`port ${hubPort} answers already: the app would use that hub`);
    // As the app resolves it (junctions, short names): the command lines name this path
    profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "quack-real-window-")));
    Object.assign(report, { hubPort, debugPort, profile });
    fs.writeFileSync(aiFile(profile), JSON.stringify(AI_CLIENTS, null, 2));
    if (examplePlace) {
      // The registry the profile's hub reads (Dev flavor: hub-dev.json under the profile's appdata)
      const game = path.join(profile, "game");
      fs.mkdirSync(path.join(game, "sync"), { recursive: true });
      fs.mkdirSync(path.join(profile, "appdata", "quack"), { recursive: true });
      fs.writeFileSync(path.join(profile, "appdata", "quack", "hub-dev.json"), JSON.stringify({ places: { [EXAMPLE.placeId]: { folder: game, name: EXAMPLE.name } } }, null, 2));
    }

    // The test desktop: named after this harness, never the owner's (the helper refuses those)
    const name = `quack-harness-${process.pid}`;
    report.desktops = await helper.call("desktop", { name });
    report.monitorsByDesktop = await helper.call("monitors");
    for (let i = 0; i < 100 && !sampler.started() && !sampler.error && sampler.child.exitCode === null; i++) await sleep(100);
    // No window opens unless the focus is being watched
    if (!sampler.started()) throw new Error(`the foreground sampler did not start (${sampler.error?.message ?? `exit ${sampler.child.exitCode}`}): no window opened`);
    started = Date.now();
    const env = { ...process.env, QUACK_TEST_PROFILE: profile, QUACK_TEST_PORT: String(hubPort), QUACK_TEST_DESKTOP: name, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `${BROWSER_ARGS} --remote-debugging-port=${debugPort}` };
    const launched = await helper.call("launch", { exe, cwd: profile, log: path.join(profile, "app.log"), env });
    app.pid = launched.pid;
    writeOwner({ ...owner, appPid: launched.pid, appCreated: launched.created });
    desktop = watchDesktops(helper, app);

    const mainTarget = await pageTarget(debugPort, (url) => url.startsWith("http://tauri.localhost/") && !url.includes("tray.html"), 90_000, () => app.exitCode !== null);
    if (!mainTarget) throw new Error(`no page at http://tauri.localhost/ (app exit code ${app.exitCode}); log: ${tail(path.join(profile, "app.log"), 600)}`);
    report.timings.pageMs = Date.now() - started;
    const main = await openPage(mainTarget);
    if (await waitFor(main.page, "document.readyState === 'complete'", 30_000)) report.timings.loadedMs = Date.now() - started;
    else report.problems.push("the page did not finish loading in 30 s");
    // From here to the quit, the window's rect against every monitor (RECT_WATCH), once the
    // page has its Tauri API (readyState can be complete before it: seen 04/12/26)
    if (!(await waitFor(main.page, "window.__TAURI__?.window?.availableMonitors", 30_000))) throw new Error("the page has no Tauri window API: the rect watch cannot start");
    report.monitors = await evalValue(main.page, RECT_WATCH);
    // Task A's placement: off every monitor before any action (the app ends sooner if tao did
    // not keep the corner start, build_window)
    const first = JSON.parse(await evalValue(main.page, RECT_READ));
    if (!first.monitors.length || first.onScreenCount) {
      report.rectWatch = first;
      await main.page.send("Runtime.evaluate", { expression: "window.__TAURI__.core.invoke('quit')" }).catch(() => {});
      throw new Error(`the window opened on a monitor (${JSON.stringify(first.last)}; monitors ${JSON.stringify(first.monitors)}): task A's placement failed, run stopped`);
    }
    for (const shot of examplePlace ? EXAMPLE_SHOTS : EMPTY_SHOTS) {
      shot.prepare?.(profile);
      report.shots.push(await shoot(main.page, main.events, out, shot.name, shot));
      if (report.shots.length === 1) report.timings.firstShotMs = Date.now() - started;
    }
    if (examplePlace) {
      const registry = JSON.parse(fs.readFileSync(path.join(profile, "appdata", "quack", "hub-dev.json"), "utf8"));
      report.renamedOnDisk = registry.places[EXAMPLE.placeId]?.name === RENAMED;
      if (!report.renamedOnDisk) report.problems.push(`the registry still names the place ${registry.places[EXAMPLE.placeId]?.name}`);
    }
    const trayTarget = await pageTarget(debugPort, (url) => url.includes("tray.html"), 10_000);
    let tray = null;
    if (trayTarget) {
      tray = await openPage(trayTarget);
      // The tray window's real size (the app sizes it from the panel, tray_fit), as its page and
      // the Tauri API read it; it stays hidden here, so not against a taskbar
      report.shots.push(await shoot(tray.page, tray.events, out, "tray", { ready: "document.getElementById('list')?.children.length > 0",
        read: `(async () => { const w = window.__TAURI__.window.getCurrentWindow(); const size = async (f) => { try { const s = await f(); return [s.width, s.height]; } catch (e) { return String(e); } };
          return { viewport: [innerWidth, innerHeight], dpr: devicePixelRatio, panel: Math.ceil(document.getElementById('tray').getBoundingClientRect().height), asked: Math.ceil(document.getElementById('tray').getBoundingClientRect().height) + 9,
            outer: await size(() => w.outerSize()), inner: await size(() => w.innerSize()), visible: await w.isVisible().catch((e) => String(e)) }; })()` }));
    } else report.shots.push({ name: "tray", problems: ["no tray.html page"] });

    // After every shot: maximise, restore, minimise, a dialog while minimised, restore, close
    for (let i = 0; i < 50 && !desktop.main; i++) await sleep(100);
    if (!desktop.main) throw new Error(`no window titled ${MAIN_TITLE} of the app on the test desktop`);
    report.titlebar = await titlebarChecks({ main, tray, out, hubPort, app, helper, mainWindow: () => desktop.main });
    report.problems.push(...report.titlebar.problems.map((p) => `title bar: ${p}`));
    tray?.page.close();
    report.rectWatch = JSON.parse((await evalValue(main.page, RECT_READ).catch(() => null)) ?? "null");

    // Quit through the app's own command: RunEvent::Exit then stops the hub it started
    report.quitAt = Date.now();
    await main.page.send("Runtime.evaluate", { expression: "window.__TAURI__.core.invoke('quit')" }).catch(() => {});
    main.page.close();
  } catch (error) {
    report.error = error.message;
  } finally {
    // The app's own exit first (10 s), then the job ends whatever of the run is left
    for (let i = 0; i < 100 && app.pid !== undefined && app.exitCode === null; i++) await sleep(100);
    if (desktop) {
      desktop.stop = true;
      await desktop.done;
      report.timings.runMs = Date.now() - started;
    }
    const status = app.pid !== undefined ? await helper.call("status").catch(() => null) : null;
    if (status && !status.running) app.exitCode = status.exitCode;
    report.exitCode = app.exitCode;
    report.killed = app.pid !== undefined && status?.running !== false;
    // The quit stops the hub it started (RunEvent::Exit): 5 s for that before the job ends what is
    // left, so a hub the quit failed to stop shows here instead of being ended unseen
    for (let i = 0; i < 50 && report.hubPort && (await portAnswers(report.hubPort)); i++) await sleep(100);
    if (report.hubPort) report.hubStoppedByQuit = !(await portAnswers(report.hubPort));
    const ended = await helper.call("end", {}, 60_000).catch((error) => ({ error: error.message }));
    report.endedAfterQuit = (ended.ended ?? []).map((pid) => `${pid} ${desktop?.exes.get(pid) ?? "?"}`);
    report.stillInJob = ended.left ?? [ended.error];
    if (desktop) {
      report.desktop = {
        samples: desktop.samples, ownerWindows: desktop.owner.length, ownerFirst: desktop.owner.slice(0, 5), inputWasTest: desktop.inputWasTest, inputUnread: desktop.inputUnread, stoppedRun: desktop.stoppedRun ?? null,
        uncounted: desktop.uncounted, foregroundHits: desktop.foregroundHits, ownerWindowCount: desktop.ownerCounts.length ? [Math.min(...desktop.ownerCounts), Math.max(...desktop.ownerCounts)] : null,
        // Every executable the run's job held: no claude or codex CLI may be among them
        exes: [...new Set(desktop.exes.values())].sort(),
        errors: desktop.errors, windowsOnTest: [...desktop.test.values()], pids: [...desktop.pids],
      };
    }
    // The port of the hub and of DevTools, once every process of the run is gone
    for (let i = 0; i < 20 && report.hubPort && ((await portAnswers(report.hubPort)) || (await portAnswers(report.debugPort))); i++) await sleep(100);
    if (report.hubPort) {
      report.hubPortClosed = !(await portAnswers(report.hubPort));
      report.debugPortClosed = !(await portAnswers(report.debugPort));
    }
    // A process still naming the profile escaped the job: ended by its own PID only (only this
    // run's profile names it; no /T, which would take children found by parent PID unchecked),
    // and the run fails
    if (profile) {
      await sleep(500);
      const outside = processesNaming(profile, failures);
      report.outsideJob = outside.map((p) => `${p.pid} ${p.name}`);
      for (const { pid } of outside) spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true });
    }
    // The focus over the whole run, the quit and the cleanup included: an owner whose chain of
    // parents holds a process of the job is the run's; an owner gone before its lookup cannot be cleared
    if (started !== undefined) {
      const ours = new Set([app.pid, ...(desktop?.pids ?? [])].filter((pid) => pid !== undefined));
      const during = sampler.samples.filter((s) => s.at >= started);
      report.stolen = [...new Set(during.filter((s) => s.chain?.some((pid) => ours.has(pid))).map((s) => s.pid))];
      report.unexplained = [...new Set(during.filter((s) => s.chain === null).map((s) => s.pid))];
      report.foregroundSamples = during.length;
      report.foregroundOwners = [...new Set(during.map((s) => (s.chain ? s.chain.join("<") || String(s.pid) : `${s.pid}?`)))];
      // Only a sampler still running, that sampled about every 100 ms and saw a real owner, vouches for the focus
      report.focusChecked = sampler.child.exitCode === null && !sampler.error && during.some((s) => s.pid > 0) && during.length >= Math.floor((Date.now() - started) / 400);
    }
    sampler.child.kill();
    await helper.close();
    if (turnTaken) clearOwner();
    if (profile) {
      report.appLog = tail(path.join(profile, "app.log"), 2000);
      // The app's own off-screen check (main.rs refuse): exit code 3 and the reason
      const onScreen = path.join(profile, "window-on-screen.txt");
      report.appSawOnScreen = fs.existsSync(onScreen) ? fs.readFileSync(onScreen, "utf8") : report.exitCode === 3 ? "exit code 3" : null;
      // The app's watch was alive (main.rs watch_off_screen writes its round count every 20
      // rounds of 50 ms): from the page's arrival to the quit it should have run about one round
      // per 50 ms; under half of that, or no file, means it stopped (a panic) or never started
      const watchFile = path.join(profile, "window-watch.txt");
      report.watchRounds = fs.existsSync(watchFile) ? Number(fs.readFileSync(watchFile, "utf8")) : null;
      if (started !== undefined && report.timings.pageMs !== undefined) {
        report.watchExpected = Math.floor(((report.quitAt ?? Date.now()) - started - report.timings.pageMs) / 50);
      }
      report.profileFiles = listFiles(profile);
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch (error) {
        report.removeError = error.message;
      }
      report.profileRemoved = !fs.existsSync(profile);
    }
    report.installedAfter = installedApps(failures);
  }
  return report;
}

/**
 * Which code ran: the worktree's HEAD, whether it had uncommitted changes, and the hash of the
 * helper the run compiled (desktop.cs), so a report is tied to a commit
 */
function codeThatRan() {
  const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true });
  const status = git("status", "--porcelain");
  return {
    head: git("rev-parse", "HEAD").stdout?.trim() || null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
    dirtyFiles: status.status === 0 ? status.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 20) : null,
    desktopCs: createHash("sha256").update(fs.readFileSync(path.join(here, "desktop.cs"))).digest("hex"),
  };
}

/** The last `bytes` of a file, "" when it cannot be read */
function tail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(bytes, size));
    const read = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The profile's files (path and size), to show what the app wrote and where; an unreadable one is named as such */
function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return out.push(`${path.relative(root, dir) || "."}/ unreadable (${error.code ?? error.message})`);
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "webview") out.push("webview/ (WebView2 data)");
        else walk(full);
      } else {
        try {
          out.push(`${path.relative(root, full)} ${fs.statSync(full).size}`);
        } catch (error) {
          out.push(`${path.relative(root, full)} unreadable (${error.code ?? error.message})`);
        }
      }
    }
  };
  walk(root);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("real-window.mjs")) {
  const out = arg("--out");
  if (!out) throw new Error("--out <dir> is required");
  const waitMinutes = Number(arg("--wait-minutes") ?? 20);
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0) throw new Error(`--wait-minutes takes a number of minutes, 0 or more, not ${arg("--wait-minutes")}`);
  if (flag("--skip-minimize")) throw new Error("--skip-minimize is gone: the run is on a desktop of its own, where minimise is safe");
  const report = await realWindow({ out, exe: arg("--exe"), build: flag("--build"), examplePlace: flag("--example-place"), waitMinutes });
  let bad = 0;
  for (const shot of report.shots) {
    console.log(`${shot.problems.length ? "PROBLEM" : "ok     "} ${shot.name.padEnd(15)} ${shot.file ?? ""} ${JSON.stringify(shot.facts ?? {})}`);
    for (const p of shot.problems) console.log(`          ${p}`);
    bad += shot.problems.length;
  }
  const { shots, appLog, ...rest } = report;
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(rest, null, 2));
  if (report.error) (console.log(`ERROR: ${report.error}`), bad++);
  for (const problem of report.problems) (console.log(`PROBLEM: ${problem}`), bad++);
  // Where the windows were: none on the owner's desktop at any sample, the test one never on screen
  const d = report.desktop;
  if (d?.ownerWindows) (console.log(`DESKTOP: ${d.ownerWindows} windows of the run on the owner's desktop: ${JSON.stringify(d.ownerFirst)}`), bad++);
  if (d?.inputWasTest) (console.log(`DESKTOP: the test desktop was the input desktop at ${d.inputWasTest} samples`), bad++);
  if (d?.inputUnread) (console.log(`DESKTOP: the input desktop could not be read at ${d.inputUnread} samples`), bad++);
  if (d && !report.error && !d.foregroundHits) (console.log("DESKTOP: the positive control never matched: no sample found the owner's foreground window in his desktop's list"), bad++);
  if (d?.uncounted) (console.log(`DESKTOP: the owner's desktop was not really read at ${d.uncounted} samples (no window, or the foreground one missing)`), bad++);
  if (d?.exes.some((e) => /^(claude|codex)(\.exe)?$/i.test(e))) (console.log(`AI: a real AI CLI ran in the test profile: ${d.exes}`), bad++);
  if (d?.errors.length) (console.log(`DESKTOP: the helper failed: ${d.errors}`), bad++);
  // At least one sample a second over the run (one every 200 ms when the helper is idle)
  if (!report.error && !(d?.samples >= Math.floor((report.timings.runMs ?? Infinity) / 1000))) (console.log(`DESKTOP: too few samples (${d?.samples} in ${report.timings.runMs} ms)`), bad++);
  if (report.stolen?.length) (console.log(`FOCUS: the app owned the foreground window (pids ${report.stolen})`), bad++);
  if (report.unexplained?.length) (console.log(`FOCUS: a process that ended, never seen in the job, owned the foreground (pids ${report.unexplained}): cannot tell it was not the run's`), bad++);
  if (!report.error && !report.focusChecked) (console.log("FOCUS: not checked (the sampler stopped, sampled too little, or the app's processes were not read)"), bad++);
  if (report.exitCode === 5) (console.log("DESKTOP: the app could not prove its test desktop and ended (5)"), bad++);
  if (report.appSawOnScreen) (console.log(`SCREEN: the app found a test window on screen and ended itself: ${report.appSawOnScreen}`), bad++);
  if (report.timings?.pageMs !== undefined && !(report.watchRounds >= Math.max(1, report.watchExpected * 0.5))) {
    console.log(`SCREEN: the app's watch was not alive (${report.watchRounds ?? "no"} rounds written, about ${report.watchExpected} expected)`);
    bad++;
  }
  const watch = report.rectWatch;
  if (!report.error && (!watch || !watch.monitors?.length || !watch.samples)) (console.log(`SCREEN: the page's rect watch read nothing: ${JSON.stringify(watch)}`), bad++);
  if (report.failures.length) (console.log(`process queries failed: ${[...new Set(report.failures)]}`), bad++);
  if (report.hubPortClosed === false || report.debugPortClosed === false) (console.log("a port stayed open"), bad++);
  if (report.hubStoppedByQuit === false && !report.error) (console.log("the app's quit did not stop its hub (the job ended it)"), bad++);
  if (report.profileRemoved === false) (console.log(`the profile was not removed: ${report.profile}`), bad++);
  if (report.stillInJob?.length) (console.log(`still running in the job: ${report.stillInJob}`), bad++);
  if (report.outsideJob?.length) (console.log(`processes of the run outside its job (ended by PID): ${report.outsideJob}`), bad++);
  if (report.installedBefore.join() !== report.installedAfter.join()) (console.log(`the owner's installed apps changed: ${report.installedBefore} -> ${report.installedAfter}`), bad++);
  if (report.endedAfterQuit?.length) console.log(`ended by the job after the app quit: ${report.endedAfterQuit}`);
  if (bad && appLog) console.log(`app log (end):\n${appLog}`);
  process.exitCode = bad ? 1 : 0;
}
