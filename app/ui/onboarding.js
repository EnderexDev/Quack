// The first-run tour: when it opens and what each step says, apart from the DOM so a test can run
// it in node. main.js draws it (renderOnboarding) with the dialogs' own pieces.

/**
 * The steps in order. Each has its title and text keys (i18n.js); `points` are short lines shown
 * as a numbered list, `tabs` lists the rail's screens with a line each, `lang` adds the language
 * pick, `ai` adds the Connect to AI button.
 */
export const ONBOARDING_STEPS = [
  { id: "welcome", title: "obWelcomeTitle", text: "obWelcomeText", note: "obWelcomeNote", lang: true },
  { id: "connect", title: "obConnectTitle", text: "obConnectText", points: ["obConnect1", "obConnect2", "obConnect3"] },
  { id: "edit", title: "obEditTitle", text: "obEditText", points: ["obEdit1", "obEdit2", "obEdit3"] },
  { id: "tabs", title: "obTabsTitle", text: "obTabsText", tabs: ["output", "playtest", "merges", "analysis", "queue", "folder", "settings"] },
  { id: "ai", title: "obAiTitle", text: "obAiText", note: "obAiNote", ai: true },
];

/** The line under each screen's name in the tabs step */
export const TAB_LINES = {
  output: "obTabOutput",
  playtest: "obTabPlaytest",
  merges: "obTabMerges",
  analysis: "obTabAnalysis",
  queue: "obTabQueue",
  folder: "obTabFolder",
  settings: "obTabSettings",
};

/**
 * Whether the tour opens by itself: never finished nor skipped on this install, the hub answering
 * (a hub still starting would flash it over "Hub offline"), no game registered yet (an install
 * that already syncs a game is not a first run, which also keeps it away from everyone updating
 * from a version without the tour), and nothing waiting for the user: a Studio asking where to
 * save, or a write to the live game, is the real thing and comes first.
 */
export function onboardingDue(settings, hub) {
  if (!settings || settings.onboarded === true) return false;
  if (!hub?.online || !hub.state) return false;
  if ((hub.state.places?.length ?? 0) > 0) return false;
  if ((hub.state.pending?.length ?? 0) > 0) return false;
  if ((hub.approvals?.length ?? 0) > 0) return false;
  return true;
}

/** The step index kept inside the tour: a language change redraws it on the same step */
export function clampStep(index) {
  const n = Number.isInteger(index) ? index : 0;
  return Math.min(Math.max(n, 0), ONBOARDING_STEPS.length - 1);
}

/** The language a first run starts in: Portuguese when the system speaks it, English otherwise */
export function firstLanguage(systemLanguage) {
  return /^pt\b/i.test(String(systemLanguage ?? "")) ? "pt" : "en";
}
