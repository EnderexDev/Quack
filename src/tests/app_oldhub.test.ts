import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePlaceRef } from "../cloud/gameInfo.js";

// 16/12/26 (Spec "App: primeira abertura...", round 2): after an app update the hub of the
// previous install keeps running until Restart hub. That hub has no /api/game-info and no linked
// games, so the register card blamed Roblox, the rows had no icon, a pasted link was refused by
// its /api/registry, and the Analysis "Also show errors from" Add failed with a 404. The hub now
// lists "game-info" and "linked-errors" in /api/state (queue.test.ts checks the whole list), and
// the app gates both on them (app/ui/oldhub.js). The page itself is driven by the harness shots
// old-hub-* (app/harness/capture.mjs, stub.js &oldHubApis=1).

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.join(here, "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p), "utf8").replace(/\r\n/g, "\n");

type OldHub = {
  GAME_INFO: string;
  LINKED_ERRORS: string;
  hubLacks: (state: unknown, capability: string) => boolean;
  placeIdOf: (text: unknown) => string | null;
};
const loadOldHub = async (): Promise<OldHub> => import(pathToFileURL(path.join(app, "ui", "oldhub.js")).href);
type Card = { kind: string; lines: string[] };
const loadCard = async (): Promise<{ cardView: (answer: unknown, t: (k: string, v?: Record<string, unknown>) => string) => Card }> =>
  import(pathToFileURL(path.join(app, "ui", "gamecard.js")).href);

/** The harness's example hub state (fixtures.js), run as the page runs it */
function fixtureState(): { capabilities: string[] } {
  const window: { __QUACK_FIXTURES?: { state: { capabilities: string[] } } } = {};
  vm.runInNewContext(fs.readFileSync(path.join(app, "harness", "fixtures.js"), "utf8"), { window, Date, URLSearchParams, encodeURIComponent });
  return window.__QUACK_FIXTURES!.state;
}

test("app: the hub's capabilities gate game info and linked games; an older hub's state lacks both", async () => {
  const { GAME_INFO, LINKED_ERRORS, hubLacks } = await loadOldHub();
  assert.equal(GAME_INFO, "game-info");
  assert.equal(LINKED_ERRORS, "linked-errors");
  const current = fixtureState();
  assert.equal(hubLacks(current, GAME_INFO), false, "the harness's hub is the current one");
  assert.equal(hubLacks(current, LINKED_ERRORS), false);
  // The hub of the previous install: the same state without the two new capabilities
  const old = { ...current, capabilities: current.capabilities.filter((c) => c !== GAME_INFO && c !== LINKED_ERRORS) };
  assert.equal(hubLacks(old, GAME_INFO), true);
  assert.equal(hubLacks(old, LINKED_ERRORS), true);
  assert.equal(hubLacks({ ...current, capabilities: undefined }, GAME_INFO), true, "a hub too old to list capabilities lacks them too");
  assert.equal(hubLacks(null, GAME_INFO), false, "no state yet (offline, loading) asks for no restart");
  assert.equal(hubLacks(undefined, LINKED_ERRORS), false);
});

test("app: the register card asks for Restart hub instead of blaming Roblox", async () => {
  const { cardView } = await loadCard();
  const tt = (k: string, v: Record<string, unknown> = {}) => `${k}${Object.keys(v).length ? JSON.stringify(v) : ""}`;
  const card = cardView({ restart: true }, tt);
  assert.equal(card.kind, "restart");
  assert.deepEqual(card.lines, ['gameNeedsRestart{"restart":"restartHub"}']);
  // Both languages say the restart, with the bar's own button name, and never Roblox
  const i18n = read("ui/i18n.js");
  const pt = i18n.indexOf("\n  pt: {");
  assert.ok(pt > 0);
  for (const key of ["gameNeedsRestart", "errorsLinkedNeedsRestart"]) {
    const lines = [...i18n.matchAll(new RegExp(`^ {4}${key}: "(.*)",$`, "gm"))];
    assert.equal(lines.length, 2, `${key} in English and Portuguese`);
    assert.ok(lines[0].index! < pt && lines[1].index! > pt);
    for (const [, text] of lines) {
      assert.match(text, /\{restart\}/);
      assert.doesNotMatch(text, /Roblox|—/);
    }
  }
});

test("app: a pasted link becomes its id in the app the same way the hub reads it", async () => {
  const { placeIdOf } = await loadOldHub();
  const cases: unknown[] = [
    "122779716334700", "  138530444532741 ", "0", "000", "007", "12a", "-5", "1.5", "123456789012345678901", "hello", "", null, undefined, 920587237,
    "https://www.roblox.com/games/920587237/Adopt-Me", "https://roblox.com/games/920587237", "http://web.roblox.com/games/920587237/x/",
    "www.roblox.com/games/920587237/Adopt-Me?privateServerLinkCode=1#top", "roblox.com/games/920587237/", "https://www.roblox.com/pt/games/920587237/Adopt-Me",
    "https://www.roblox.com/pt-br/games/920587237", "https://WWW.ROBLOX.COM/GAMES/920587237", "https://m.roblox.com/games/920587237",
    "https://www.roblox.com/users/1/profile", "https://www.roblox.com/games/", "https://www.roblox.com/games/abc", "https://www.roblox.com/catalog/920587237",
    "https://roblox.com.evil.com/games/920587237", "https://notroblox.com/games/920587237", "https://evil.com/roblox.com/games/920587237",
    "javascript:alert(1)//roblox.com/games/1", "ftp://roblox.com/games/920587237", "https://www.roblox.com/games/0", "https://www.roblox.com/games/00920587237",
  ];
  for (const text of cases) assert.equal(placeIdOf(text), parsePlaceRef(text), String(text));
  assert.equal(placeIdOf("https://www.roblox.com/games/55501234567890/Tower-Tycoon"), "55501234567890");
});

test("app: Settings and Analysis use the gates, Register sends the id, and the harness has an older hub", () => {
  const main = read("ui/main.js");
  assert.match(main, /import \{ GAME_INFO, LINKED_ERRORS, hubLacks, placeIdOf \} from "\.\/oldhub\.js";/);
  // The card and the icons ask nothing of a hub without game info
  assert.match(main, /function fillGameIcons\(list, mine\) \{\n {2}\/\/ [^\n]*\n {2}if \(hubLacks\(state\(\), GAME_INFO\)\) return;/);
  assert.match(main, /if \(hubLacks\(state\(\), GAME_INFO\)\) \{[\s\S]{0,400}\{ restart: true \}[\s\S]{0,200}return card;\n {2}\}\n {2}const run = lookupRunner/);
  // The linked games field is one line against a hub without them
  assert.match(main, /const linked = linkedErrorsSlot\(placeId,/);
  assert.match(main, /function linkedErrorsSlot\(placeId, changed\) \{\n {2}if \(!hubLacks\(state\(\), LINKED_ERRORS\)\) return linkedErrorsField\(placeId, changed\);/);
  assert.match(main, /t\("errorsLinkedNeedsRestart", \{ restart: t\("restartHub"\) \}\)/);
  // Register sends the link's id; the screens redraw when a restart brings the capabilities
  assert.match(main, /api\.post\("\/api\/registry", \{ placeId: placeIdOf\(typed\) \?\? typed,/);
  assert.match(main, /const lacks = \[GAME_INFO, LINKED_ERRORS\]\.filter\(\(c\) => hubLacks\(state\(\), c\)\)\.join\(\);\n {2}const key = `[^`]*\$\{lacks\}`;/);

  const stub = read("harness/stub.js");
  assert.match(stub, /state\.capabilities = state\.capabilities\.filter\(\(c\) => c !== "game-info" && c !== "linked-errors"\)/);
  const capture = read("harness/capture.mjs");
  for (const shot of ["old-hub-card", "old-hub-card-pt-820", "old-hub-register-link", "old-hub-linked", "old-hub-linked-restarted"]) {
    assert.ok(capture.includes(`name: "${shot}"`), shot);
  }
});
