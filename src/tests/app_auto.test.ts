import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

// The app's side of what runs on its own (12/11/26): the Analysis tab of each game, the settings
// of the four features, and the notification of a new production error

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (...parts: string[]) => fs.readFileSync(path.join(app, ...parts), "utf8").replace(/\r\n/g, "\n");

function keysOf(language: "en" | "pt"): Set<string> {
  const text = read("ui", "i18n.js");
  const start = text.indexOf(`  ${language}: {`);
  const end = language === "en" ? text.indexOf("  pt: {") : text.indexOf("\n};", start);
  return new Set([...text.slice(start, end).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
}

test("app: each game has an Analysis tab with the findings panel, the new production errors and its own settings", () => {
  const html = read("ui", "index.html");
  const main = read("ui", "main.js");
  assert.match(html, /data-view="analysis"[^>]*>.*id="analysisBadge"/, "the tab, with a count");
  assert.match(main, /if \(ui\.view === "analysis"\) return renderAnalysis\(target\)/);
  for (const call of ["/api/analysis?placeId=", "/api/production-errors?placeId=", "\"/api/analysis/run\"", "\"/api/production-errors/dismiss\"", "\"/api/production-errors/check\"", "\"/api/automation\""]) {
    assert.ok(main.includes(call), `the window calls ${call}`);
  }
  // the badge counts the panel's findings and the errors not dismissed, from /api/state
  assert.match(main, /\(place\?\.findings \?\? 0\) \+ \(place\?\.newErrors \?\? 0\)/);
  // the six features in Settings (for every game) and in the tab (for that game): Quack Test's two last
  assert.match(main, /const AUTO_FEATURES = \["review", "panel", "errors", "precommit", "tests", "playTests"\]/);
  assert.match(main, /automationCard\(automation\)/);
  assert.match(main, /autoRows\(view, placeId\)/);
  // its poll stops with the view
  assert.match(main.slice(main.indexOf("function stopContent()"), main.indexOf("function stopContent()") + 200), /analysisTimer\?\.stop\(\)/);
  // a folder connected before the review hook existed needs connecting again
  assert.match(main, /c\.reviewed === false/);
});

test("app: every string of the Analysis tab and the automation settings is in English and Portuguese", () => {
  const main = read("ui", "main.js") + read("ui", "errorview.js");
  const en = keysOf("en");
  const pt = keysOf("pt");
  const used = new Set([...main.matchAll(/\btn?\("((?:analysis|errors|auto)\w*)"/g)].map((m) => m[1]));
  for (const f of ["review", "panel", "errors", "precommit", "tests", "playTests"]) used.add(`auto_${f}`).add(`auto_${f}_hint`);
  // An error's second line: tn's "Many" twins, and the platforms and endings picked from a table
  for (const k of ["errorsExampleNone", "errorsExampleLooking"]) used.add(`${k}Many`);
  for (const k of [...main.matchAll(/"((?:platform|exit)[A-Z]\w*)"/g)].map((m) => m[1])) used.add(k);
  assert.ok(used.size >= 25, `${used.size} keys`);
  for (const key of used) {
    assert.ok(en.has(key), `${key} in English`);
    assert.ok(pt.has(key), `${key} in Portuguese`);
  }
});

test("app: a new production error is a notification of its own, with its file and line; a key that cannot read is told once", () => {
  const rust = read("src-tauri", "src", "main.rs");
  const loop = rust.slice(rust.indexOf("fn poll_loop("), rust.indexOf("fn sleep_until_own_hub_exits("));
  assert.match(loop, /place\["newErrors"\]\.as_u64\(\)/);
  assert.match(loop, /latest\["at"\]/);
  assert.match(loop, /if count > \*before\.get\(&id\)\.unwrap_or\(&0\)/, "only when the count goes up");
  assert.match(loop, /place\["errorsProblem"\]\.is_string\(\)/);
  assert.match(loop, /!known_problems\.contains\(&id\)/, "a problem already told is not told again");
  // not behind the conflicts' notify switch: the feature's own setting turns it on
  const block = loop.slice(loop.indexOf("let mut errors_now"), loop.indexOf("known_problems = problems_now"));
  assert.doesNotMatch(block, /\bnotify &&/);
});

// Observability phase 2 (08/12/26): an error's row shows the version it first appeared in and an
// example session, the notification its version. The hub's JSON: ErrorsView.fresh[i].example,
// .exampleSearch and .firstSeenPlaceVersion; /api/state's latestError.version

type Part = { text: string; title?: string; copy?: string };
type ErrorView = { errorSubline(e: unknown, t: unknown, tn: unknown): Part[] | null };
type I18n = { t(key: string, vars?: Record<string, unknown>): string; tn(key: string, n: number): string; setLanguage(lang: string): void };
const loadUi = async <T>(file: string): Promise<T> => import(`${pathToFileURL(path.join(app, "ui", file)).href}?t=${Math.random()}`);
/** i18n.js in node: setLanguage only sets the page's lang */
async function i18nIn(language: "en" | "pt"): Promise<I18n> {
  (globalThis as { document?: unknown }).document ??= { documentElement: {} };
  const i18n = await loadUi<I18n>("i18n.js");
  i18n.setLanguage(language);
  return i18n;
}
/** The harness's example errors (fixtures.js ?errors=examples), run as the page runs it */
function harnessErrors(): Record<string, unknown>[] {
  const window: { __QUACK_FIXTURES?: { productionErrorsExamples: { fresh: Record<string, unknown>[] } } } = {};
  vm.runInNewContext(fs.readFileSync(path.join(app, "harness", "fixtures.js"), "utf8"), { window, Date, URLSearchParams });
  return window.__QUACK_FIXTURES!.productionErrorsExamples.fresh;
}
const line = (parts: Part[] | null) => parts?.map((p) => p.text).join(" · ") ?? null;

test("app: an error's second line, for each shape the hub sends (English and Portuguese)", async () => {
  const { errorSubline } = await loadUi<ErrorView>("errorview.js");
  const example = {
    hash: "1b8e", source: "Client", message: "boom", count: 12, firstSeenPlaceVersion: 291,
    example: { sessionId: "3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17", placeId: "1", placeVersion: 291, platform: "Phone", os: "Android", exitReason: "Crashed", line: "HudController:214: boom" },
    exampleSearch: { attempts: 1, sessionsRead: 7, lastAt: 1, done: "found" },
  };
  const looking = { hash: "e93d", source: "Client", message: "boom", firstSeenPlaceVersion: 290, exampleSearch: { attempts: 2, sessionsRead: 31, lastAt: 1 } };
  const gaveUp = { hash: "c7b2", source: "Client", message: "boom", firstSeenPlaceVersion: 288, exampleSearch: { attempts: 24, sessionsRead: 480, lastAt: 1, done: "gaveUp" } };
  const noText = { hash: "c7b3", source: "Client", message: "", exampleSearch: { attempts: 1, sessionsRead: 1, lastAt: 1, done: "noText" } };
  const server = { hash: "a41f", source: "Server", message: "boom", firstSeenPlaceVersion: 291, exampleSearch: { attempts: 0, sessionsRead: 0, lastAt: 1, done: "server" } };
  const old = { at: "X.luau:52", hash: "5d20", source: "Client", message: "boom", count: 5 };

  const en = await i18nIn("en");
  const sub = (e: unknown) => errorSubline(e, en.t, en.tn);
  assert.equal(line(sub(example)), "since v291 · example session · Phone/Android · crashed · 3f9c2a1e", "the session's own version is not said twice");
  const id = sub(example)!.at(-1)!;
  assert.deepEqual(id, { text: "3f9c2a1e", title: "3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17", copy: "3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17" }, "the whole id in the title and on the clipboard");
  assert.equal(sub(example)![1].title, "HudController:214: boom", "the matching log line in the title");
  assert.equal(line(sub({ ...example, firstSeenPlaceVersion: 290 })), "since v290 · example session · Phone/Android · v291 · crashed · 3f9c2a1e");
  assert.equal(line(sub({ ...example, firstSeenPlaceVersion: null, example: { ...example.example, os: "Unknown", exitReason: "Ended" } })), "example session · Phone · v291 · ended · 3f9c2a1e");
  assert.equal(line(sub(looking)), "since v290 · looking for a session with this error (31 read so far)");
  assert.equal(line(sub(gaveUp)), "since v288 · no session with this error found (480 sessions read)");
  assert.equal(line(sub(noText)), "no session with this error found (1 session read)");
  assert.equal(line(sub(server)), "since v291", "a server error: its version only");
  assert.equal(sub(old), null, "an older hub's error: no line at all");
  // Missing or broken fields read as missing: never "undefined", "null" or "NaN"
  for (const e of [{ exampleSearch: {} }, { exampleSearch: { sessionsRead: "x" } }, { example: { sessionId: "" } }, { example: {}, firstSeenPlaceVersion: "291" }, { example: { sessionId: "abc", placeVersion: null, platform: null } }]) {
    assert.doesNotMatch(line(sub(e)) ?? "", /undefined|null|NaN/, JSON.stringify(e));
  }
  assert.equal(line(sub({ exampleSearch: {} })), "looking for a session with this error (0 read so far)");
  assert.equal(sub({ example: {}, firstSeenPlaceVersion: "291" }), null);

  const pt = await i18nIn("pt");
  const subPt = (e: unknown) => errorSubline(e, pt.t, pt.tn);
  assert.equal(line(subPt(example)), "desde a v291 · sessão de exemplo · Celular/Android · travou · 3f9c2a1e");
  assert.equal(line(subPt(looking)), "desde a v290 · procurando uma sessão com este erro (31 lidas até agora)");
  assert.equal(line(subPt(gaveUp)), "desde a v288 · nenhuma sessão com este erro (480 sessões lidas)");
  assert.equal(line(subPt(server)), "desde a v291");
  assert.equal(subPt(old), null);
  pt.setLanguage("en");
});

test("app: the errors panel draws the second line under each production error, and the session id copies", () => {
  const main = read("ui", "main.js");
  assert.match(main, /import \{ errorSubline[ ,\w]*\} from "\.\/errorview\.js";/);
  const panel = main.slice(main.indexOf("async function renderAnalysis("), main.indexOf("// ---------- Queue ----------"));
  assert.match(panel, /const parts = errorSubline\(e, t, tn\);\n\s+if \(!parts\) return node;/, "no line for an older hub's error");
  assert.match(panel, /copyText\(p\.copy\)\.then\(\(\) => toast\(t\("errorsSessionCopied"\)\)\)/);
  assert.match(panel, /row: withSubline\(row\(e\.at \|\| e\.hash,/, "each production error row, not the findings");
  // On a line of its own, under the message and the count, with or without a count
  const css = read("ui", "views-merges.css");
  assert.match(css, /\.frow \.fsub \{ grid-column: 3 \/ -1;[^}]*color: var\(--muted\)/);
});

test("app: the harness shows one production error of each shape (?errors=examples)", async () => {
  const { errorSubline } = await loadUi<ErrorView>("errorview.js");
  const en = await i18nIn("en");
  const lines = harnessErrors().map((e) => line(errorSubline(e, en.t, en.tn)));
  assert.equal(lines.length, 5);
  assert.ok(lines.includes(null), "an older hub's error");
  assert.ok(lines.includes("since v291"), "a server error with its version only");
  assert.ok(lines.some((l) => l?.includes("no session with this error found (480 sessions read)")), "a search given up");
  assert.ok(lines.some((l) => l?.includes("looking for a session")), "a search still going");
  assert.ok(lines.some((l) => l?.includes("example session · Phone/Android · crashed · 3f9c2a1e")), "an example session");
  const stub = fs.readFileSync(path.join(app, "harness", "stub.js"), "utf8");
  assert.match(stub, /if \(params\.get\("errors"\) === "examples"\) F\.productionErrors = F\.productionErrorsExamples;/);
});

test("app: the new production error's notification ends with its version when the hub knows it", () => {
  const rust = read("src-tauri", "src", "main.rs");
  const loop = rust.slice(rust.indexOf("fn poll_loop("), rust.indexOf("fn sleep_until_own_hub_exits("));
  assert.match(loop, /let version = latest\["version"\]\.as_u64\(\)\.map\(\|v\| format!\(", v\{v\}"\)\)\.unwrap_or_default\(\);/, "a number only; without it nothing is added");
  assert.match(loop, /notify_user\(&app, &title, &format!\("\{message\}\{at\}\{version\}"\)\);/);
});

// Linked games (Spec "App: primeira abertura...", section 3, 16/12/26): a game shows the
// production errors of other games too, one tab per universe, and links them from a field

type Tab = { universe: string | null; label: string; count: number; own: boolean };
type Tabs = { errorTabs(view: unknown): Tab[]; linkedGamesOf(view: unknown): { universe: string; name: string }[] };

test("app: the errors card's tabs, one per universe, the own game first; none while no game is linked or from an older hub", async () => {
  const { errorTabs, linkedGamesOf } = await loadUi<Tabs>("errorview.js");
  const own = { placeId: "555", name: "Test copy", own: true, state: "ready", newErrors: 1 };
  const official = { placeId: "777", universeId: "99", name: "Official", own: false, state: "ready", newErrors: 2 };
  assert.deepEqual(errorTabs({ fresh: [] }), [], "an older hub sends no games");
  assert.deepEqual(errorTabs({ games: [own] }), [], "one tab says nothing");
  assert.deepEqual(errorTabs({ games: [own, official] }), [
    { universe: null, label: "Test copy", count: 1, own: true },
    { universe: "99", label: "Official", count: 2, own: false },
  ]);
  // A linked game with no universe id cannot be asked for: no tab; a name missing falls back to the place
  assert.deepEqual(errorTabs({ games: [own, { ...official, universeId: undefined }, { placeId: "8", universeId: "80", own: false, newErrors: "x" }, null] }).map((t) => [t.label, t.count]),
    [["Test copy", 1], ["Place 8", 0]]);
  assert.deepEqual(linkedGamesOf({ games: [own, official] }), [{ universe: "99", name: "Official" }]);
  assert.deepEqual(linkedGamesOf({ fresh: [] }), []);
});

test("app: the Analysis tab draws the tabs, asks the hub for the tab's universe, and links and unlinks games from its field", () => {
  const main = read("ui", "main.js");
  const panel = main.slice(main.indexOf("async function renderAnalysis("), main.indexOf("// ---------- Queue ----------"));
  assert.match(panel, /`\/api\/production-errors\?placeId=\$\{placeId\}\$\{tab \? `&universe=\$\{tab\}` : ""\}`/, "the tab's universe; none for the own one");
  assert.match(panel, /if \(!tab\) throw error;\n\s+tab = null;/, "a tab whose game was unlinked falls back to the own one");
  assert.match(panel, /renderErrorTabs\(tabs, errorTabs\(prod\), tab,/);
  assert.match(panel, /"\/api\/production-errors\/dismiss", \{ placeId, \.\.\.\(tab \? \{ universe: tab \} : \{\}\) \}/, "Dismiss clears the tab shown");
  assert.match(panel, /"\/api\/production-errors\/check", \{ placeId, \.\.\.\(tab \? \{ universe: tab \} : \{\}\) \}/);
  assert.match(panel, /api\.post\("\/api\/production-errors\/link", \{ placeId, game \}\)/);
  assert.match(panel, /api\.post\("\/api\/production-errors\/unlink", \{ placeId, universe: g\.universe \}\)/);
  // The field sits in the production errors card, right under its title, over the tabs and the list
  assert.match(panel, /dismiss, check\),\n\s+linked\.node,\n\s+tabs,\n\s+errors\);/);
  const css = read("ui", "views-merges.css");
  for (const cls of [".etabs", ".etab-count", ".elink", ".elink-row", ".elink-x"]) assert.ok(css.includes(`${cls} `), cls);
});

test("app: the harness's ?linked=1 links the official game to Anime Astral Copy, with errors of its own", () => {
  const window: { __QUACK_FIXTURES?: { linkedErrors: Record<string, { universeId: string; name: string; view: { fresh: unknown[] } }[]> } } = {};
  vm.runInNewContext(fs.readFileSync(path.join(app, "harness", "fixtures.js"), "utf8"), { window, Date, URLSearchParams, encodeURIComponent });
  const linked = window.__QUACK_FIXTURES!.linkedErrors["122779716334700"];
  // The VM's arrays are of another realm: compared as JSON
  assert.equal(JSON.stringify(linked.map((g) => [g.universeId, g.name, g.view.fresh.length])), JSON.stringify([["10502841145", "Anime Astral", 2]]));
  const stub = fs.readFileSync(path.join(app, "harness", "stub.js"), "utf8");
  for (const path of ["/api/production-errors/link", "/api/production-errors/unlink"]) assert.ok(stub.includes(`case "${path}"`), path);
  assert.match(stub, /const universe = url\.searchParams\.get\("universe"\);/);
});

test("app: a linked game's new error is notified under that game's name, and a key that cannot read it is told once per linked game", () => {
  const rust = read("src-tauri", "src", "main.rs");
  const loop = rust.slice(rust.indexOf("fn poll_loop("), rust.indexOf("fn sleep_until_own_hub_exits("));
  assert.match(loop, /let game = latest\["game"\]\.as_str\(\)\.unwrap_or\(&name\);/, "the hub names a linked game; the place's own name otherwise");
  assert.match(loop, /format!\("\{game\}: new production error"\)/);
  assert.match(loop, /format!\("\{game\}: erro novo em produção"\)/);
  assert.match(loop, /for linked in place\["linkedProblems"\]\.as_array\(\)/);
  assert.match(loop, /let key = format!\("\{id\}:\{universe\}"\);\n\s+if known_errors\.is_some\(\) && !known_problems\.contains\(&key\)/, "told once per place and universe");
  assert.match(loop, /problems_now\.insert\(key\);/);
});

// The Analysis screen's three tabs (17/12/26, Ender after 1.0.59: the linked games field and the
// six toggles sat at the very bottom, under two lists with no height cap). The harness shots
// atabs-* (app/harness/capture.mjs) drive them in a page; this holds the logic and the source

type Tabbed = { newErrorsCount(view: unknown): number; analysisTabOf(picked: unknown): string; ANALYSIS_TABS: string[] };

test("app: the errors tab counts the new errors of every universe the game shows, the rail's number", async () => {
  const { newErrorsCount } = await loadUi<Tabbed>("errorview.js");
  const own = { placeId: "555", name: "Test copy", own: true, newErrors: 1 };
  const official = { placeId: "777", universeId: "99", name: "Official", own: false, newErrors: 2 };
  // The linked game's tab is shown: `fresh` is its two, the count still covers both games
  assert.equal(newErrorsCount({ fresh: [{}, {}], games: [own, official] }), 3);
  assert.equal(newErrorsCount({ fresh: [{}], games: [own] }), 1, "one game: no per-game tabs, still counted");
  assert.equal(newErrorsCount({ fresh: [{}, {}] }), 2, "an older hub sends no games: its one list");
  assert.equal(newErrorsCount({ fresh: [], games: [{ ...own, newErrors: 0 }, { ...official, newErrors: "x" }, null] }), 0);
  assert.equal(newErrorsCount(null), 0);
  // The same sum as the hub's /api/state newErrors (src/auto/errorsWatch.ts summary), which the rail adds to the findings
  const watch = fs.readFileSync(path.join(app, "..", "src", "auto", "errorsWatch.ts"), "utf8");
  assert.match(watch, /count \+= w\.fresh\.length;/);
  assert.match(read("ui", "main.js"), /const flagged = \(place\?\.findings \?\? 0\) \+ \(place\?\.newErrors \?\? 0\);/);
});

test("app: the Analysis screen opens on Findings, then on the tab picked in this window", async () => {
  const { analysisTabOf, ANALYSIS_TABS } = await loadUi<Tabbed>("errorview.js");
  assert.deepEqual([...ANALYSIS_TABS], ["findings", "errors", "auto"]);
  assert.equal(analysisTabOf(undefined), "findings");
  assert.equal(analysisTabOf("nonsense"), "findings");
  assert.equal(analysisTabOf("errors"), "errors");
  assert.equal(analysisTabOf("auto"), "auto");
  const main = read("ui", "main.js");
  // A ui field: it outlives the screen's redraws (language, a toggle, the hub's capabilities, another game)
  assert.match(main, /\n  analysisTab: "findings",\n\};/);
  assert.match(main, /const pick = \(name, focus = false\) => \{\n\s+ui\.analysisTab = name;/);
  assert.match(main, /pick\(analysisTabOf\(ui\.analysisTab\)\);/);
  // Nothing else picks the tab: new errors never jump the screen away from Findings
  assert.equal([...main.matchAll(/ui\.analysisTab = /g)].length, 1);
});

test("app: the Analysis screen draws its three cards under a tab row, with counts and the keyboard", () => {
  const main = read("ui", "main.js");
  const panel = main.slice(main.indexOf("async function renderAnalysis("), main.indexOf("// ---------- Queue ----------"));
  assert.match(panel, /const sections = analysisTabs\(\{ findings: findingsPanel, errors: errorsPanel, auto: own \}\);/);
  // The row out of the view: it stays on screen while the card under it scrolls
  assert.match(panel, /target\.replaceChildren\(sections\.node, h\("div", \{ class: "view analysis" \}, findingsPanel, errorsPanel, own\)\);/);
  assert.match(panel, /sections\.count\("findings", panel\.findings\?\.length \?\? 0\);/);
  assert.match(panel, /sections\.count\("errors", newErrorsCount\(prod\)\);/);
  const tabs = panel.slice(panel.indexOf("function analysisTabs("), panel.indexOf("function renderErrorTabs("));
  assert.match(tabs, /labels = \{ findings: t\("analysisFindings"\), errors: t\("analysisTabErrors"\), auto: t\("autoCard"\) \}/);
  assert.match(tabs, /role: "tablist", "aria-label": t\("analysisTabsLabel"\)/);
  assert.match(tabs, /role: "tab", "aria-controls": `apanel-\$\{key\}`/);
  assert.match(tabs, /setAttribute\("role", "tabpanel"\)/);
  assert.match(tabs, /panels\[key\]\.classList\.toggle\("hidden", !on\);/);
  assert.match(tabs, /ArrowRight: at === last \? 0 : at \+ 1, ArrowLeft: at === 0 \? last : at - 1, Home: 0, End: last/);
  // No count at zero
  assert.match(tabs, /counts\[key\]\.classList\.toggle\("hidden", !shown\);/);
  // Neutral on hover; the open tab in the navigation's amber (Astra 6.3, 19/12/26: a faint wash
  // and a bar under it), never a filled brand button
  const css = read("ui", "views-merges.css");
  assert.match(css, /\.atabs \{ flex: none;/);
  assert.match(css, /\.atab:hover \{ background: var\(--surface-2\); color: var\(--text\); \}/);
  assert.match(css, /\.atab\.on \{ background: var\(--brand-soft\); color: var\(--text\); \}/);
  assert.doesNotMatch(css.slice(css.indexOf(".atabs {"), css.indexOf(".atab-count.bad")), /yellow|--brand-500|--brand-ink/);
  // The field's hairline now under it, over the per-game tabs
  assert.match(css, /\.elink \{[^}]*border-bottom: 1px solid var\(--line\);/);
  // The off text no longer points down the page
  for (const language of ["en", "pt"] as const) {
    const text = read("ui", "i18n.js");
    const block = language === "en" ? text.slice(text.indexOf("  en: {"), text.indexOf("  pt: {")) : text.slice(text.indexOf("  pt: {"));
    assert.doesNotMatch(/analysisOffText: "([^"]*)"/.exec(block)![1], /below|embaixo|abaixo/, language);
    for (const key of ["analysisTabErrors", "analysisTabsLabel"]) assert.ok(keysOf(language).has(key), `${key} in ${language}`);
  }
  // The shots that drive the tabs in a page
  const capture = read("harness", "capture.mjs");
  for (const name of ["atabs-findings${size}", "atabs-errors${size}", "atabs-auto${size}", "atabs-errors-old-hub", "atabs-no-counts", "atabs-errors-only", "atabs-kept-language", "atabs-kept-toggle", "atabs-kept-game", "atabs-keys"]) {
    assert.ok(capture.includes(`name: \`${name}\``) || capture.includes(`name: "${name}"`), name);
  }
});

test("app: nothing opens Analysis on its errors, so no link has a tab to pick", () => {
  // The new error's notification has no click action (notify_user), and the tray opens Merges,
  // Output or Register: none lands on Analysis. A link that did would have to pick the errors tab
  const rust = read("src-tauri", "src", "main.rs");
  const notify = rust.slice(rust.indexOf("fn notify_user("), rust.indexOf("fn alert_approval("));
  assert.doesNotMatch(notify, /navigate|show_main|on_activat/);
  const tray = read("ui", "tray.js");
  assert.doesNotMatch(tray, /"analysis"/);
  assert.doesNotMatch(read("ui", "main.js"), /show\("analysis"|select\([^)]*"analysis"/);
});
