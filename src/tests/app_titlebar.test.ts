import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appCss, linkedSheets } from "./app_css.js";

// The main window draws its own title bar (04/12/26): no Windows frame, the top bar drags the
// window, and the kit's three buttons (Quackify's titlebar kit, app/ui/kit.css and
// windowcontrols.js) minimise, maximise or restore, and close it. The harness shots
// (app/harness/capture.mjs "titlebar-*") and the real window (real-window.mjs) drive them.

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (...parts: string[]) => fs.readFileSync(path.join(app, ...parts), "utf8").replace(/\r\n/g, "\n");
const json = (...parts: string[]) => JSON.parse(read(...parts));

test("titlebar: the main window has no frame in both flavors, and keeps its shadow and edges", () => {
  for (const conf of ["tauri.conf.json", "tauri.official.conf.json"]) {
    const windows = json("src-tauri", conf).app.windows;
    const main = windows.find((w: { label: string }) => w.label === "main");
    assert.equal(main.decorations, false, conf);
    assert.equal(main.shadow, true, `${conf}: the shadow keeps the resize borders and the rounded corners`);
    assert.notEqual(main.resizable, false, conf);
    assert.notEqual(main.transparent, true, conf);
    const tray = windows.find((w: { label: string }) => w.label === "tray");
    assert.deepEqual([tray.decorations, tray.transparent, tray.shadow], [false, true, false], `${conf}: the tray panel is unchanged`);
  }
});

test("titlebar: the window's commands that core:default lacks are granted to the main window only", () => {
  const caps = json("src-tauri", "capabilities", "main-window.json");
  assert.deepEqual(caps.windows, ["main"]);
  assert.deepEqual([...caps.permissions].sort(), [
    "core:window:allow-close", "core:window:allow-minimize", "core:window:allow-start-dragging", "core:window:allow-toggle-maximize",
  ]);
  // Both windows get core:default, which already holds is-maximized and internal-toggle-maximize
  // (core:window:default, tauri 2.12): the tray has those two, a read and a no-op on its
  // non-resizable window, and none of the four above
  assert.deepEqual(json("src-tauri", "capabilities", "default.json").permissions, ["core:default"]);
});

test("titlebar: the kit is its own stylesheet, synced from Quackify's landed kit, linked by both windows right after the tokens", () => {
  for (const page of ["index.html", "tray.html"]) assert.deepEqual(linkedSheets(page).slice(0, 2), ["base.css", "kit.css"], page);
  const kit = read("ui", "kit.css");
  // The title bar's pieces, and the layout's (Quackify 2619f35, 05/12/26) the shell is built on
  for (const name of ["--kit-titlebar-h", "--kit-wc-size", "--kit-close", "--kit-r-btn", "--kit-shadow-color", ".kit-panel", ".kit-icon-btn", ".kit-pill", ".window-controls", ".window-layer", ".window-layer-drag", ".window-strip",
    "--kit-rail-w", "--kit-gap", ".kit-card", ".kit-rail", ".kit-rail-item", ".kit-rail-fill", ".kit-title", ".kit-dim", ".kit-stat", ".kit-stat-label", ".kit-stat-value", ".kit-corner-btn", ".kit-seg"]) {
    assert.ok(kit.includes(name), `kit.css keeps ${name}`);
  }
  // Made by app/scripts/kit-sync.mjs from Quackify's kit, never by hand. Pinned to a full SHA, never
  // a branch name: 2619f35 is Quackify's origin/main with its whole redesign landed (05/12/26)
  assert.match(kit, /^\/\* Quack's copy of Quackify's src\/styles\/kit\.css \((origin\/main|[0-9a-f]{40}) at [0-9a-f]+\), made by app\/scripts\/kit-sync\.mjs/);
  assert.ok(kit.startsWith("/* Quack's copy of Quackify's src/styles/kit.css (2619f35043498a7073c7f8b3ec9d241995cd0408 at 2619f35)"), "the kit pinned to Quackify 2619f35");
  // A card's blur reads its own token first (Quackify 2619f35); Quack leaves it unset, so a card
  // falls back to --kit-blur, which base.css sets to none
  assert.match(kit, /\.kit-card \{[^}]*backdrop-filter: var\(--kit-card-blur, var\(--kit-blur, none\)\);/);
  // The app's own panel colour and blur for the kit, in one place (base.css): Quack's glass, no blur
  const base = read("ui", "base.css");
  assert.match(base, /--kit-panel-bg: var\(--glass\);/);
  assert.match(base, /--kit-blur: none;/);
  // The landed kit's focus ring is the text colour (Quackify b47177e): no --accent to map any more
  assert.match(kit, /\.kit-icon-btn:focus-visible,\n\.kit-pill:focus-visible \{\n {2}outline: 2px solid var\(--text\);/);
  assert.doesNotMatch(appCss(), /--accent/);
});

test("titlebar: the top bar drags the window, its path and logo with it, its buttons do not", () => {
  const index = read("ui", "index.html");
  assert.match(index, /<header class="topbar" data-tauri-drag-region>/);
  assert.match(index, /<span class="brand" data-tauri-drag-region="deep">/);
  assert.match(index, /<span class="crumb" id="crumb" data-tauri-drag-region="deep"><\/span>/);
  // Only the bar, the brand and the path: a button marked would drag instead of click
  assert.equal([...index.matchAll(/data-tauri-drag-region/g)].length, 3);
  const main = read("ui", "main.js");
  assert.ok(main.includes(`document.querySelector(".topbar").append(windowControls());`));
  // The gaps between the window buttons drag too (the kit's .window-controls carries the region)
  assert.ok(read("ui", "windowcontrols.js").includes(`h("div", { class: "window-controls", "data-tauri-drag-region": "" }, min, max, close)`));
  // A language change relabels the buttons (renderNav runs on every settings event)
  assert.match(main, /function renderNav\(\) \{\n {2}applyStatic\(\);\n {2}relabelWindowControls\(\);/);
});

// The new layout (04/12/26, his answer): the six screens of a game are the rail's icons, with the
// counters on them, Settings is the gear at its foot, and the strip of tabs at the top is gone
test("layout: the rail holds the six screens and the gear, the top bar no tabs", () => {
  const index = read("ui", "index.html");
  const bar = index.slice(index.indexOf('<header class="topbar"'), index.indexOf("</header>"));
  assert.doesNotMatch(bar, /navlink|class="tabs"/, "no tab in the title bar");
  assert.doesNotMatch(index, /class="tabs"/);
  const rail = index.slice(index.indexOf('<nav class="rail'), index.indexOf("</nav>"));
  const views = [...rail.matchAll(/<button class="navlink kit-rail-item[^"]*" data-view="(\w+)">/g)].map((m) => m[1]);
  assert.deepEqual(views, ["output", "playtest", "merges", "analysis", "queue", "folder", "settings"]);
  // Each icon is drawn inline, with no text under it: its name is its title and aria-label
  for (const button of rail.split("<button").slice(1)) {
    assert.match(button, /<svg viewBox="0 0 (16 16|24 24)" aria-hidden="true">/);
    assert.doesNotMatch(button, /data-t=/, "applyStatic would write the name over the icon");
  }
  assert.match(rail, /data-view="settings"/);
  assert.match(rail, /data-view="merges">[\s\S]*?id="mergeBadge"/);
  assert.match(rail, /data-view="analysis">[\s\S]*?id="analysisBadge"/);
  const main = read("ui", "main.js");
  assert.ok(main.includes(`setAttr(link, "title", name);`) && main.includes(`setAttr(link, "aria-label", counts[link.dataset.view] ? \`\${name} (\${counts[link.dataset.view]})\` : name);`));
  // The gear opens Settings even with no game; the screens need one
  assert.ok(main.includes(`link.disabled = !ui.placeId && link.dataset.view !== "settings";`));
  // Settings left the games panel: its index of sections is that panel now
  assert.doesNotMatch(main, /onclick: \(\) => show\("settings"\) \}, h\("span", \{ class: "ico sliders" \}\)/);
  assert.ok(main.includes(`const slot = document.getElementById("setIndexSlot");`));
  // The big title says the screen open, dimmed, outside the h1 that holds the game's name
  assert.ok(main.includes(`h("h1", { class: "display kit-title", title: nameOf(place) }, nameOf(place)), h("span", { class: "head-screen kit-title kit-dim" }, viewName(ui.view))`));
  // The numbers are the kit's cards and big thin numbers, the corner button only where it leads somewhere
  assert.ok(main.includes(`h("div", { class: "kit-stat" }, h("span", { class: "kit-stat-label" }, label), h("span", { class: "kit-stat-value" }`));
  assert.ok(main.includes(`stat(compact(session?.instances), t("instances")),`), "Instances: no corner button");
});

test("titlebar: every dialog has the kit's window layer over its dim, and keeps out of the bar's band", () => {
  const main = read("ui", "main.js");
  const overlays = [...main.matchAll(/class: "overlay"/g)].length;
  assert.ok(overlays >= 4, `${overlays} dialogs`);
  // Every dialog is a body > .overlay, which the layer counts (no dialog registers itself)
  assert.equal([...main.matchAll(/\n\s+document\.body\.append\(dialog\);/g)].length, overlays);
  assert.ok(main.includes("windowControls());\n// Over a dialog's dim, the bar's drag area and the buttons again (windowcontrols.js)\nwindowLayer();"));
  const layer = read("ui", "windowcontrols.js");
  assert.ok(layer.includes("new MutationObserver(update).observe(document.body, { childList: true })"));
  assert.ok(layer.includes(`document.querySelector("body > .overlay")`));
  // The first round's own mechanism is gone: no z-index on the buttons, no drag strip per dialog
  const css = appCss();
  assert.doesNotMatch(css, /\.topbar \.window-controls \{[^}]*z-index/);
  assert.doesNotMatch(css + main + layer, /overlay-drag|overlayDrag/);
  // While a dialog is open the covered buttons leave the tab order (their copies take it)
  assert.ok(layer.includes("if (own && own.inert !== open) own.inert = open;"));
  // A dialog keeps out of the bar's band: the layer's drag area covers the whole bar
  assert.match(css, /\.overlay \{[^}]*padding: var\(--kit-titlebar-h\) 1rem 1rem;/);
  assert.match(css, /\.dialog \{[^}]*max-height: calc\(100vh - var\(--kit-titlebar-h\) - 1rem\);/);
});

test("titlebar: the buttons call the window's own minimise, maximise toggle and close, and follow its state", () => {
  const controls = read("ui", "windowcontrols.js");
  for (const call of ["win.minimize()", "win.toggleMaximize()", "win.close()", "win.isMaximized()", "win.isFullscreen()", "win.onResized(readWindowState)"]) {
    assert.ok(controls.includes(call), call);
  }
  // Only the newest read counts (answers out of order: capture.mjs titlebar-max-out-of-order)
  assert.ok(controls.includes("if (mine !== reads || (max === windowState.max && full === windowState.full)) return;"));
  // Close is the frame's close: the main window hides to the tray (main.rs), it does not quit
  assert.doesNotMatch(controls, /invoke\("(quit|hide_window)"/);
  const rs = read("src-tauri", "src", "main.rs");
  assert.match(rs, /\("main", WindowEvent::CloseRequested \{ api, \.\. \}\) => \{\n\s+api\.prevent_close\(\);/);
});

// 04/12/26, the owner's call ("Esconde sem daemon"): the log's Live pill said "Live" beside "No
// daemon running". It shows only while the game has a session, the head's own fact, and is set
// on every render since the log is not redrawn when a daemon comes or goes. The shots
// b-output-daemon and b-output-no-daemon count it.
test("shell: the log's Live pill shows only while the game has a daemon", () => {
  const main = read("ui", "main.js");
  const log = main.slice(main.indexOf("function renderLog("), main.indexOf("\n}\n", main.indexOf("function renderLog(")));
  assert.ok(log.includes(`h("span", { class: "pill live", id: "logLive" }, t("live"))`), "the pill is the log's own, by id");
  assert.match(log, /\n {2}liveSign\(\);/, "renderLog sets it");
  const sign = main.slice(main.indexOf("function liveSign("), main.indexOf("\n}\n", main.indexOf("function liveSign(")));
  assert.ok(sign.includes(`document.getElementById("logLive")?.classList.toggle("hidden", !sessionOf(ui.placeId));`), "hidden with no session");
  assert.match(main, /function renderContent\(\) \{\n {2}liveSign\(\);/, "every render sets it, before the redraw check");
  // The head says "No daemon running" on the same fact
  assert.match(main, /session \? t\("studioClosed"\) : t\("daemonOff"\)/);
});
