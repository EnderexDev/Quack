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
