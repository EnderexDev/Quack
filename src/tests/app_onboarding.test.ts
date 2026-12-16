import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appCss } from "./app_css.js";

// 13/12/26: a first install opens a short tour (five steps) that teaches the app; Settings shows it
// again. These run the tour's own logic (app/ui/onboarding.js has no DOM) and read the code that
// wires it: the Rust setting, the window's calls, the dialogs' layering and every string.

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p), "utf8").replace(/\r\n/g, "\n");

type Step = { id: string; title: string; text: string; note?: string; points?: string[]; tabs?: string[]; lang?: boolean; ai?: boolean };
type Hub = { online: boolean; state?: { places?: unknown[]; pending?: unknown[] }; approvals?: unknown[] };
type Tour = {
  ONBOARDING_STEPS: Step[];
  TAB_LINES: Record<string, string>;
  onboardingDue: (settings: { onboarded?: boolean } | null, hub: Hub | null) => boolean;
  clampStep: (index: unknown) => number;
  firstLanguage: (language: unknown) => string;
};
const load = async (): Promise<Tour> => import(pathToFileURL(path.join(app, "ui", "onboarding.js")).href);

function keysOf(language: "en" | "pt"): Set<string> {
  const text = read("ui/i18n.js");
  const start = text.indexOf(`  ${language}: {`);
  const end = language === "en" ? text.indexOf("  pt: {") : text.indexOf("\n};", start);
  return new Set([...text.slice(start, end).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
}

test("onboarding: opens by itself only on a first run, with the hub up and nothing waiting for the user", async () => {
  const { onboardingDue } = await load();
  const fresh = { online: true, state: { places: [], pending: [] }, approvals: [] };
  assert.equal(onboardingDue({}, fresh), true, "a settings file from before the tour, no game: a first run");
  assert.equal(onboardingDue({ onboarded: false }, fresh), true);
  assert.equal(onboardingDue({ onboarded: true }, fresh), false, "finished or skipped once: never again by itself");
  assert.equal(onboardingDue({}, { ...fresh, state: { places: [{ placeId: "1" }], pending: [] } }), false, "an install that already syncs a game is not a first run");
  assert.equal(onboardingDue({}, { online: false }), false, "the hub still starting: no flash over Hub offline");
  assert.equal(onboardingDue({}, { online: true }), false, "no state yet");
  assert.equal(onboardingDue({}, { ...fresh, state: { places: [], pending: [{ id: "c" }] } }), false, "a Studio asking where to save comes first");
  assert.equal(onboardingDue({}, { ...fresh, approvals: [{ id: "a" }] }), false, "a live write waiting comes first");
  assert.equal(onboardingDue(null, fresh), false, "settings not read yet");
});

test("onboarding: five steps, each string in English and Portuguese, the screens matching the rail", async () => {
  const { ONBOARDING_STEPS, TAB_LINES, clampStep, firstLanguage } = await load();
  assert.deepEqual(ONBOARDING_STEPS.map((s) => s.id), ["welcome", "connect", "edit", "tabs", "ai"]);
  assert.ok(ONBOARDING_STEPS[0].lang, "the language pick on the first step (the app starts in English)");
  assert.ok(ONBOARDING_STEPS[ONBOARDING_STEPS.length - 1].ai, "the last step offers Connect to AI");

  const en = keysOf("en");
  const pt = keysOf("pt");
  const keys = [
    ...ONBOARDING_STEPS.flatMap((s) => [s.title, s.text, s.note, ...(s.points ?? [])]).filter((k): k is string => !!k),
    ...Object.values(TAB_LINES),
    "obLabel", "obSkip", "obBack", "obNext", "obDone", "obConnectAi", "obReplay", "obReplayHint", "obReplayButton",
  ];
  for (const key of keys) {
    assert.ok(en.has(key), `${key} in English`);
    assert.ok(pt.has(key), `${key} in Portuguese`);
  }

  // The tabs step lists every screen of the rail, in its order, the gear last
  const index = read("ui/index.html");
  const rail = [...index.matchAll(/class="navlink[^"]*" data-view="(\w+)"/g)].map((m) => m[1]);
  const tabs = ONBOARDING_STEPS.find((s) => s.tabs)!.tabs!;
  assert.deepEqual(tabs, rail);
  for (const view of tabs) assert.ok(TAB_LINES[view], `a line for ${view}`);

  assert.equal(clampStep(-1), 0);
  assert.equal(clampStep(99), ONBOARDING_STEPS.length - 1);
  assert.equal(clampStep("2"), 0);
  assert.equal(firstLanguage("pt-BR"), "pt");
  assert.equal(firstLanguage("pt"), "pt");
  assert.equal(firstLanguage("en-US"), "en");
  assert.equal(firstLanguage(undefined), "en");
});

test("onboarding: the setting is saved by the app, the window opens and closes the tour, and Settings shows it again", () => {
  const rust = read("src-tauri/src/main.rs");
  assert.match(rust, /\n {4}onboarded: bool,\n\}/, "a field of Settings (serde default: false on an older file)");
  assert.match(rust, /onboarded: false,\n {8}\}/, "the default");
  assert.match(rust, /fn set_settings\([^)]*onboarded: Option<bool>\)/);
  assert.match(rust, /if let Some\(done\) = onboarded \{\n\s+settings\.onboarded = done;/);

  const main = read("ui/main.js");
  assert.match(main, /import \{[^}]*onboardingDue[^}]*\} from "\.\/onboarding\.js"/);
  const close = main.slice(main.indexOf("function closeOnboarding("), main.indexOf("function openOnboarding("));
  assert.match(close, /invoke\("set_settings", \{ onboarded: true \}\)/, "finishing or skipping saves it");
  const due = main.slice(main.indexOf("function maybeOnboard("), main.indexOf("function renderOnboarding("));
  assert.match(due, /tour\.autoTried/, "by itself once per start of the window");
  assert.match(due, /onboardingDue\(ui\.settings, ui\.hub\)/);
  // Checked on every hub state and every settings change; a language change redraws the same step
  const startCall = main.slice(main.indexOf("await start({"));
  assert.match(startCall, /onSettings:[\s\S]*if \(tour\.open\) renderOnboarding\(\);\n\s+else maybeOnboard\(\);[\s\S]*onState:[\s\S]*renderApproval\(\);\n\s+maybeOnboard\(\);/);
  // Every way out of the tour goes through closeOnboarding: Skip, the last step's button, Esc
  const render = main.slice(main.indexOf("function renderOnboarding("), main.indexOf("// ---------- A connection waiting"));
  assert.match(render, /t\("obSkip"\)/);
  assert.match(render, /last \? closeOnboarding\(\)/);
  assert.match(render, /event\.key === "Escape"\) \{\n\s+closeOnboarding\(\);/);
  assert.match(render, /closeOnboarding\(\);\n\s+const result = await aiConnectDialog\(\);/, "Connect to AI closes the tour, then opens the real dialog");
  // One brand-coloured button, the main answer (Next, then Start), as every dialog
  assert.equal([...render.matchAll(/btn yellow|pill brand/g)].length, 1);
  // Settings: Show again
  assert.match(main, /row\(t\("obReplay"\), t\("obReplayHint"\), h\("button", \{ class: "btn press", onclick: \(\) => openOnboarding\(0\) \}, t\("obReplayButton"\)\)\)/);
});

test("onboarding: the choice and the approval dialogs stay over the tour", () => {
  const css = appCss();
  const z = (selector: string) => Number(new RegExp(`${selector.replace(/[#.]/g, "\\$&")} \\{[^}]*z-index: (\\d+)`).exec(css)?.[1]);
  const overlay = z(".overlay");
  const tour = z("#onboarding");
  const approval = z("#approval");
  assert.ok(tour < overlay, `the tour (${tour}) under every other dialog (${overlay}), the choice among them`);
  assert.ok(tour < approval, `the tour (${tour}) under the approval (${approval})`);
});

// 16/12/26 (Spec "App: primeira abertura...", section 2): a friend did not know he had to reopen
// the place after the plugin install (the hint lived only in the tour's second step). The empty
// screen is now a checklist that ticks itself from the hub's state, and a notice asks for a
// reopen while a connected Studio runs another plugin than the one in Plugins. The plugin says
// its stamp in its handshake (hub.test.ts: "the hub shows each Studio's plugin stamp"); these run
// the rules (app/ui/connect.js has no DOM) over each state, and the page is driven by the harness
// shots connect-* and reopen-notice-* (app/harness/capture.mjs).

type Seen = { placeId: string; name?: string; plugin: string | null; connected: boolean };
type Checklist = { steps: { id: string; title: string; how: string; hotHow?: string; hot: boolean; done: boolean }[]; unregistered: { placeId: string; placeName?: string } | null };
type Connect = {
  CONNECT_STEPS: { id: string; title: string; how: string; hotHow?: string }[];
  STUDIO_FRESH_MS: number;
  studiosSeen: (state: unknown, now?: number) => Seen[];
  connectChecklist: (state: unknown, installed: unknown, now?: number) => Checklist;
  pluginBehind: (state: unknown, installed: unknown) => { placeId: string; name: string; plugin: string | null }[];
};
const loadConnect = async (): Promise<Connect> => import(pathToFileURL(path.join(app, "ui", "connect.js")).href);

const NOW = 1_800_000_000_000;
const empty = { places: [], sessions: [], pending: [], refused: [] };
const refusedOn = (plugin: string | null | undefined, at = NOW - 3000) => ({ ...empty, refused: [{ placeId: "555", placeName: "Tower Tycoon", why: "not registered", at, ...(plugin !== undefined ? { plugin } : {}) }] });
const session = (extra: Record<string, unknown>) => ({ placeId: "111", name: "Anime Astral Copy", folder: "E:\\A", studioConnected: true, syncedAt: NOW - 1000, ...extra });
const stateOf = (c: Checklist) => c.steps.map((s) => `${s.id}:${s.done ? "done" : "todo"}${s.hot ? "!" : ""}`).join(" ");

test("connect checklist: each step ticks from the hub's state and the installed plugin", async () => {
  const { connectChecklist, CONNECT_STEPS } = await loadConnect();
  assert.deepEqual(CONNECT_STEPS.map((s) => s.id), ["plugin", "studio", "reopen", "game"]);

  // A fresh install: no plugin in Plugins yet (or the app has not said), no Studio
  assert.equal(stateOf(connectChecklist(empty, null, NOW)), "plugin:todo studio:todo reopen:todo game:todo");
  assert.equal(stateOf(connectChecklist(empty, undefined, NOW)), "plugin:todo studio:todo reopen:todo game:todo");
  assert.equal(stateOf(connectChecklist(null, "1.0.59", NOW)), "plugin:done studio:todo reopen:todo game:todo", "no state yet");
  // The plugin installed, Studio not open
  assert.equal(stateOf(connectChecklist(empty, "1.0.59", NOW)), "plugin:done studio:todo reopen:todo game:todo");

  // Studio open with the place still on the plugin from before the install: the reopen step is hot
  const old = connectChecklist(refusedOn("1.0.58"), "1.0.59", NOW);
  assert.equal(stateOf(old), "plugin:done studio:done reopen:todo! game:todo");
  assert.deepEqual(old.unregistered && [old.unregistered.placeId, old.unregistered.placeName], ["555", "Tower Tycoon"], "the add button offers that place");
  // The hot step keeps its how-to key apart from the flag (main.js shows t(step.hotHow))
  const reopen = old.steps.find((s) => s.id === "reopen")!;
  assert.equal(reopen.hot, true);
  assert.equal(reopen.hotHow, "ckReopenHot");
  // A plugin too old to say its stamp (null) is another plugin too
  assert.equal(stateOf(connectChecklist(refusedOn(null), "1.0.59", NOW)), "plugin:done studio:done reopen:todo! game:todo");
  // A hub too old to say (no key): a Studio seen, its plugin unknown, so neither ticked nor hot
  assert.equal(stateOf(connectChecklist(refusedOn(undefined), "1.0.59", NOW)), "plugin:done studio:done reopen:todo game:todo");
  // Reopened: the Studio now says the installed stamp
  assert.equal(stateOf(connectChecklist(refusedOn("1.0.59"), "1.0.59", NOW)), "plugin:done studio:done reopen:done game:todo");
  // A refusal the Studio stopped retrying (closed) no longer counts as open
  const stale = connectChecklist(refusedOn("1.0.59", NOW - 60_000), "1.0.59", NOW);
  assert.equal(stateOf(stale), "plugin:done studio:todo reopen:todo game:todo");
  assert.equal(stale.unregistered, null);
  // A Studio waiting for a choice in the app (Set up) is a Studio seen, with its stamp
  const setup = { ...empty, pending: [{ id: "setup:555", kind: "setup", placeId: "555", placeName: "Tower Tycoon", since: NOW - 9000, lastSeen: NOW - 2000, plugin: "1.0.59" }] };
  assert.equal(stateOf(connectChecklist(setup, "1.0.59", NOW)), "plugin:done studio:done reopen:done game:todo");

  // Connected but its first snapshot not written yet, then synced
  const places = [{ placeId: "111", name: "Anime Astral Copy", folder: "E:\\A" }];
  assert.equal(stateOf(connectChecklist({ ...empty, places, sessions: [session({ studioPlugin: "1.0.59", syncedAt: null })] }, "1.0.59", NOW)), "plugin:done studio:done reopen:done game:todo");
  assert.equal(stateOf(connectChecklist({ ...empty, places, sessions: [session({ studioPlugin: "1.0.59" })] }, "1.0.59", NOW)), "plugin:done studio:done reopen:done game:done");
  // Synced on the old plugin: connected, and the reopen step still asks
  assert.equal(stateOf(connectChecklist({ ...empty, places, sessions: [session({ studioPlugin: "1.0.58" })] }, "1.0.59", NOW)), "plugin:done studio:done reopen:todo! game:done");
  // Two Studios, one reopened and one still on the old plugin: the step stays open and hot
  const two = { ...empty, places, sessions: [session({ studioPlugin: "1.0.59" }), session({ placeId: "222", name: "PA", studioPlugin: "1.0.58" })] };
  assert.equal(stateOf(connectChecklist(two, "1.0.59", NOW)), "plugin:done studio:done reopen:todo! game:done");
  // A place never saved to Roblox (no place id) is a Studio seen, but nothing to register
  const unsaved = { ...empty, refused: [{ placeId: "0", placeName: "Place1", why: "this place is not saved to Roblox yet (no place id)", at: NOW - 1000, plugin: "1.0.59" }] };
  assert.equal(stateOf(connectChecklist(unsaved, "1.0.59", NOW)), "plugin:done studio:done reopen:done game:todo");
  assert.equal(connectChecklist(unsaved, "1.0.59", NOW).unregistered, null);
  assert.equal(connectChecklist({ ...unsaved, refused: [{ ...unsaved.refused[0], placeId: "" }] }, "1.0.59", NOW).unregistered, null);
  // A daemon with no Studio is no Studio
  assert.equal(stateOf(connectChecklist({ ...empty, places, sessions: [session({ studioConnected: false })] }, "1.0.59", NOW)), "plugin:done studio:todo reopen:todo game:todo");
});

test("reopen notice: shown while a connected Studio runs another plugin than the installed one, gone once it reconnects", async () => {
  const { pluginBehind } = await loadConnect();
  // The harness's example data (fixtures.js): Anime Astral Copy connected on the installed plugin
  const fixtures = fs.readFileSync(path.join(app, "harness", "fixtures.js"), "utf8");
  assert.match(fixtures, /studioConnected: true,[^}]*studioPlugin: "1\.0\.38" \}/, "the connected example Studio runs the stub's installed plugin");
  assert.match(read("harness/stub.js"), /plugin_version: \(\) => \(params\.get\("plugin"\) === "none" \? null : params\.get\("plugin"\) \?\? "1\.0\.38"\)/);

  const current = { ...empty, sessions: [session({ studioPlugin: "1.0.59" }), session({ placeId: "222", name: "PA", studioConnected: false })] };
  assert.deepEqual(pluginBehind(current, "1.0.59"), [], "the installed plugin: no notice");
  const old = { ...empty, sessions: [session({ studioPlugin: "1.0.58" }), session({ placeId: "222", name: "PA", studioPlugin: "1.0.59" })] };
  assert.deepEqual(pluginBehind(old, "1.0.59").map((b) => [b.name, b.plugin]), [["Anime Astral Copy", "1.0.58"]], "only the Studio on the old plugin, by its game's name");
  assert.deepEqual(pluginBehind({ ...empty, sessions: [session({ studioPlugin: null })] }, "1.0.59").map((b) => b.plugin), [null], "a plugin that says no stamp predates it: older");
  // A hub or daemon too old to say (no key, as one left running by the previous install): no
  // notice, which a reopen could never clear
  assert.deepEqual(pluginBehind({ ...empty, sessions: [session({})] }, "1.0.59"), []);
  // Nothing known: no notice (a debug app installs no plugin; the hub offline has no state)
  assert.deepEqual(pluginBehind(old, null), []);
  assert.deepEqual(pluginBehind(old, undefined), []);
  assert.deepEqual(pluginBehind(null, "1.0.59"), []);
  // A Studio that is gone takes its notice with it
  assert.deepEqual(pluginBehind({ ...empty, sessions: [session({ studioConnected: false, studioPlugin: undefined })] }, "1.0.59"), []);
});

test("connect checklist: the empty screen draws it, the notice has its place, the installed plugin is read on each state", async () => {
  const { CONNECT_STEPS } = await loadConnect();
  const en = keysOf("en");
  const pt = keysOf("pt");
  const keys = [...CONNECT_STEPS.flatMap((s) => [s.title, s.how, s.hotHow]).filter((k): k is string => !!k), "ckTitle", "ckText", "ckAddThis", "ckDone", "reopenLabel", "reopenNotice"];
  for (const key of keys) {
    assert.ok(en.has(key), `${key} in English`);
    assert.ok(pt.has(key), `${key} in Portuguese`);
  }
  const main = read("ui/main.js");
  assert.match(main, /import \{ connectChecklist, pluginBehind \} from "\.\/connect\.js"/);
  // The empty frame: the checklist, redrawn when a fact, the installed plugin or the language changes
  const none = main.slice(main.indexOf("  if (!place) {"), main.indexOf("  let top = document.getElementById(\"top\");"));
  assert.match(none, /const checklist = connectChecklist\(state\(\), ui\.plugin\);/);
  assert.match(none, /JSON\.stringify\(\[state\(\)\.places\.length, checklist, ui\.plugin, getLanguage\(\)\]\)/);
  assert.match(none, /main\.replaceChildren\(connectPanel\(checklist\)\)/);
  // One brand-coloured button on the screen, the one that adds a game
  const panel = main.slice(main.indexOf("function connectPanel("), main.indexOf("let pluginNoticeKey"));
  assert.equal([...panel.matchAll(/btn yellow/g)].length, 1);
  assert.match(panel, /openRegister\(asking\)/);
  // The notice drawn on every render, before the notices get their tooltips; the plugin read on each state
  assert.match(main, /renderUpdate\(\);\n\s+renderPluginNotice\(\);\n\s+renderNav\(\);\n\s+renderSide\(\);\n\s+titleNotices\(\);/);
  assert.match(main, /readPlugin\(\);\n\s+renderMain\(\);/);
  assert.match(read("ui/index.html"), /<div class="update row kit-panel hidden" id="pluginReopen"><\/div>/);
  // Driven in a browser by the harness
  const capture = read("harness/capture.mjs");
  for (const shot of ["connect-fresh", "connect-reopen", "connect-current", "connect-reopen-pt-820", "reopen-notice", "reopen-notice-nostamp", "reopen-notice-current"]) {
    assert.ok(capture.includes(`"${shot}"`), shot);
  }
  // The plugin says its stamp, only when the app stamped it
  const plugin = fs.readFileSync(path.join(app, "..", "plugin", "sync", "ReplicatedFirst", "QuackPlugin", "SyncSession.luau"), "utf8");
  assert.match(plugin, /plugin = if QuackService\.APP_VERSION:sub\(1, 2\) == "@@" then nil else QuackService\.APP_VERSION,/);
});
