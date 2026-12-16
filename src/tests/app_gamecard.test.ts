import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GameInfoCache, lookupGame, parsePlaceRef } from "../cloud/gameInfo.js";
import { QuackHub } from "../hub/hub.js";
import { loadRegistry, saveRegistry } from "../hub/registry.js";

// 16/12/26 (Spec "App: primeira abertura...", section 1): a friend registered a game by its id
// with no way to tell it was the right one. The id field now takes a pasted roblox.com link, the
// hub reads the game from Roblox's public web (no Open Cloud key) and the form shows its card;
// each registered game has its icon and Open in Roblox. The page itself is driven by the harness
// shots set-game-* (app/harness/capture.mjs).

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.join(here, "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p), "utf8").replace(/\r\n/g, "\n");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Roblox's three public reads and its image CDN, as measured 16/12/26; `down` fails every call */
function fakeRoblox(opts: { down?: boolean; gamesFail?: boolean; iconHost?: string } = {}) {
  const calls: { url: URL; key?: string }[] = [];
  const fetchImpl: typeof globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    calls.push({ url, key: init.headers?.["x-api-key"] });
    if (opts.down) throw new TypeError("fetch failed");
    const p = url.pathname;
    if (url.host === "apis.roblox.com" && p.startsWith("/universes/v1/places/")) {
      return json({ universeId: p === "/universes/v1/places/55501234567890/universe" ? 7055566677 : null });
    }
    if (url.host === "games.roblox.com" && p === "/v1/games") {
      if (opts.gamesFail) return json({ errors: [] }, 500);
      const id = Number(url.searchParams.get("universeIds"));
      return json({ data: [id === 7055566677 ? { id, name: "Tower Tycoon", creator: { id: 9, name: "Brick Forge Games", type: "Group" } } : { id: 0, name: "[TITLE UNAVAILABLE]", creator: { id: 0, name: "[UNKNOWN]", type: "User" } }] });
    }
    if (url.host === "thumbnails.roblox.com" && p === "/v1/games/icons") {
      const id = url.searchParams.get("universeIds");
      return json({ data: [{ targetId: Number(id), state: "Completed", imageUrl: `https://${opts.iconHost ?? "tr.rbxcdn.com"}/180DAY-abc/150/150/Image/Png/noFilter` }] });
    }
    if (url.hostname.endsWith("rbxcdn.com") || url.hostname === "evil.example") return new Response(PNG, { headers: { "content-type": "image/png" } });
    return json({}, 404);
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

test("game info: a place id or a roblox.com game link gives the place id; anything else none", () => {
  const ok: [string, string][] = [
    ["122779716334700", "122779716334700"],
    ["  138530444532741 ", "138530444532741"],
    ["https://www.roblox.com/games/920587237/Adopt-Me", "920587237"],
    ["https://roblox.com/games/920587237", "920587237"],
    ["http://web.roblox.com/games/920587237/x/", "920587237"],
    ["www.roblox.com/games/920587237/Adopt-Me?privateServerLinkCode=1#top", "920587237"],
    ["roblox.com/games/920587237/", "920587237"],
    ["https://www.roblox.com/pt/games/920587237/Adopt-Me", "920587237"],
    ["https://www.roblox.com/pt-br/games/920587237", "920587237"],
    ["https://WWW.ROBLOX.COM/GAMES/920587237", "920587237"],
    ["https://m.roblox.com/games/920587237", "920587237"],
  ];
  for (const [text, id] of ok) assert.equal(parsePlaceRef(text), id, text);
  const bad: unknown[] = [
    "", "   ", "0", "000", "12a", "-5", "1.5", "123456789012345678901", "hello",
    "https://www.roblox.com/users/1/profile", "https://www.roblox.com/games/", "https://www.roblox.com/games/abc",
    "https://www.roblox.com/catalog/920587237", "https://roblox.com.evil.com/games/920587237", "https://notroblox.com/games/920587237",
    "https://evil.com/roblox.com/games/920587237", "javascript:alert(1)//roblox.com/games/1", "ftp://roblox.com/games/920587237",
    "https://www.roblox.com/games/0", null, undefined, 920587237,
  ];
  for (const text of bad) assert.equal(parsePlaceRef(text), null, String(text));
});

test("game info: Roblox's public reads give name, creator, universe and the icon as a data: URI, with no key", async () => {
  const web = fakeRoblox();
  const info = await lookupGame(web, "55501234567890");
  assert.equal(info.state, "found");
  assert.equal(info.universeId, "7055566677");
  assert.equal(info.name, "Tower Tycoon");
  assert.deepEqual(info.creator, { name: "Brick Forge Games", type: "Group" });
  assert.equal(info.icon, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.ok(web.calls.every((c) => c.key === undefined), "no Open Cloud key on Roblox's public web");

  // Roblox answers 200 with universeId null for a place it does not have: unknown, and nothing else asked
  const none = fakeRoblox();
  assert.deepEqual(await lookupGame(none, "404404"), { placeId: "404404", state: "unknown" });
  assert.equal(none.calls.length, 1);

  assert.deepEqual(await lookupGame(fakeRoblox({ down: true }), "55501234567890"), { placeId: "55501234567890", state: "offline" });

  // A failed name read keeps the universe; an icon from outside Roblox's CDN is never fetched
  const partial = await lookupGame(fakeRoblox({ gamesFail: true, iconHost: "evil.example" }), "55501234567890");
  assert.deepEqual(partial, { placeId: "55501234567890", state: "found", universeId: "7055566677" });
});

test("game info: the cache keeps found and unknown answers, never an offline one", async () => {
  let down = true;
  const web = fakeRoblox();
  const offline = fakeRoblox({ down: true });
  let clock = 0;
  const cache = new GameInfoCache({ fetch: ((u: any, i: any) => (down ? offline.fetch(u, i) : web.fetch(u, i))) as typeof fetch }, () => clock);
  assert.equal((await cache.get("55501234567890")).state, "offline");
  down = false;
  assert.equal((await cache.get("55501234567890")).state, "found", "offline was not kept");
  const asked = web.calls.length;
  const [a, b] = await Promise.all([cache.get("55501234567890"), cache.get("55501234567890")]);
  assert.equal(a.name, "Tower Tycoon");
  assert.equal(b.name, "Tower Tycoon");
  assert.equal(web.calls.length, asked, "a found game is read once");
  clock += 11 * 60_000;
  await cache.get("55501234567890");
  assert.ok(web.calls.length > asked, "and read again after 10 minutes");

  // A game found with no icon (its read failed) is read again after a minute, not ten
  const noIcon = fakeRoblox({ iconHost: "evil.example" });
  const second = new GameInfoCache(noIcon, () => clock);
  assert.equal((await second.get("55501234567890")).icon, undefined);
  const first = noIcon.calls.length;
  clock += 30_000;
  await second.get("55501234567890");
  assert.equal(noIcon.calls.length, first, "kept for the minute");
  clock += 31_000;
  await second.get("55501234567890");
  assert.ok(noIcon.calls.length > first, "then read again for its icon");
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

test("hub: GET /api/game-info reads a link or an id, and /api/registry registers a pasted link as its place", { timeout: 30000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-gameinfo-"));
  const folder = path.join(dataDir, "game");
  fs.mkdirSync(folder);
  const registryFile = path.join(dataDir, "hub.json");
  saveRegistry(registryFile, { places: {} });
  const web = fakeRoblox();
  const port = await freePort();
  const hub = new QuackHub({
    port, registryFile, daemonCli: path.join(here, "..", "cli.js"), log: () => {}, configFile: path.join(dataDir, "config.json"),
    detectAi: async () => ({ claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false } }),
    cloud: { env: { fetch: web.fetch, env: {}, sleep: async () => {} } },
  });
  await hub.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (ref: string) => {
    const r = await fetch(`${base}/api/game-info?placeId=${encodeURIComponent(ref)}`);
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    const found = await get("https://www.roblox.com/games/55501234567890/Tower-Tycoon?x=1");
    assert.equal(found.status, 200);
    assert.equal(found.body.placeId, "55501234567890");
    assert.equal(found.body.name, "Tower Tycoon");
    assert.equal(found.body.universeId, "7055566677");
    assert.match(found.body.icon, /^data:image\/png;base64,/);
    const before = web.calls.length;
    assert.equal((await get("55501234567890")).body.name, "Tower Tycoon");
    assert.equal(web.calls.length, before, "the id and the link share one cached answer");

    assert.deepEqual((await get("404404")).body, { placeId: "404404", state: "unknown" });
    const bad = await get("https://roblox.com.evil.com/games/1");
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /^placeId must be/, "the app's card reads this prefix as a bad link (gamecard.js)");

    const post = (body: unknown) => fetch(`${base}/api/registry`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ placeId: "https://www.roblox.com/games/55501234567890/Tower-Tycoon", folder, name: "Tower Tycoon" })).status, 200);
    assert.deepEqual(Object.keys(loadRegistry(registryFile).places), ["55501234567890"]);
    assert.equal((await post({ placeId: "https://www.roblox.com/users/1/profile", folder })).status, 400);
    assert.deepEqual(Object.keys(loadRegistry(registryFile).places), ["55501234567890"]);
  } finally {
    await hub.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

type Card = { kind: string; title?: string; lines: string[]; icon?: string | null };
type GameCard = {
  LOOKUP_DELAY_MS: number;
  cardView: (answer: unknown, t: (k: string, v?: Record<string, unknown>) => string) => Card;
  prefillName: (current: string, filled: string | null, info: unknown) => string | null;
  lookupRunner: (fetchInfo: (text: string) => Promise<unknown>, show: (a: any) => void, timers: any) => (text: string) => void;
};
const loadCard = async (): Promise<GameCard> => import(pathToFileURL(path.join(app, "ui", "gamecard.js")).href);
const tt = (k: string, v: Record<string, unknown> = {}) => `${k}${Object.keys(v).length ? JSON.stringify(v) : ""}`;

test("app: the register card says what Roblox answered, fills Name only when the user typed none, and shows only the newest answer", async () => {
  const { cardView, prefillName, lookupRunner, LOOKUP_DELAY_MS } = await loadCard();
  const info = { placeId: "5", state: "found", universeId: "9", name: "Tower Tycoon", creator: { name: "Brick", type: "Group" }, icon: "data:image/png;base64,AA" };
  const found = cardView({ info }, tt);
  assert.equal(found.kind, "found");
  assert.equal(found.title, "Tower Tycoon");
  assert.equal(found.icon, "data:image/png;base64,AA");
  assert.ok(found.lines.some((l) => l.includes("gameUniverse")) && found.lines.some((l) => l.includes("gameBy")));
  assert.equal(cardView({ info: { ...info, icon: "https://tr.rbxcdn.com/x" } }, tt).icon, null, "an icon that is not a data: image is never drawn (CSP)");
  assert.equal(cardView({ info: { ...info, name: undefined } }, tt).title, 'gameUnnamed{"id":"5"}');
  assert.equal(cardView({ info: { placeId: "5", state: "unknown" } }, tt).kind, "unknown");
  assert.equal(cardView({ info: { placeId: "5", state: "offline" } }, tt).kind, "offline");
  assert.equal(cardView({ error: "placeId must be a place id or a roblox.com game link" }, tt).kind, "bad");
  assert.equal(cardView({ error: "the hub is not answering" }, tt).kind, "offline", "no hub: Register still works, the card says Roblox was not reached");

  assert.equal(prefillName("", null, info), "Tower Tycoon");
  assert.equal(prefillName("  ", null, info), "Tower Tycoon");
  assert.equal(prefillName("My test", null, info), null, "a name the user typed stays");
  assert.equal(prefillName("Obby Rush", null, info), null, "a refusal's name stays");
  assert.equal(prefillName("Old Game", "Old Game", info), "Tower Tycoon", "the card's own earlier fill follows the new id");
  assert.equal(prefillName("", null, { placeId: "5", state: "unknown" }), null);

  // Fake timers: the lookup waits for the last key; an older answer arriving later is dropped
  const queue: { fn: () => void; at: number; id: number }[] = [];
  let id = 0;
  const timers = { setTimeout: (fn: () => void, at: number) => (queue.push({ fn, at, id: ++id }), id), clearTimeout: (n: number) => queue.splice(queue.findIndex((q) => q.id === n), 1) };
  const asked: string[] = [];
  const resolvers: Record<string, (v: unknown) => void> = {};
  const shown: any[] = [];
  const run = lookupRunner((text) => new Promise((r) => { asked.push(text); resolvers[text] = r; }), (a) => shown.push(a), timers);
  run("5");
  run("55");
  assert.equal(queue.length, 1, "each key restarts the wait");
  assert.equal(queue[0].at, LOOKUP_DELAY_MS);
  queue.shift()!.fn();
  run("555");
  queue.shift()!.fn();
  assert.deepEqual(asked, ["55", "555"]);
  resolvers["555"]({ placeId: "555", state: "unknown" });
  await new Promise((r) => setImmediate(r));
  resolvers["55"]({ placeId: "55", state: "found" });
  await new Promise((r) => setImmediate(r));
  const answers = shown.filter((a) => a && !a.pending);
  assert.deepEqual(answers, [{ info: { placeId: "555", state: "unknown" } }], "the stale answer for 55 never shows");
  run("");
  assert.equal(shown[shown.length - 1], null, "an emptied field clears the card");
});

test("app: Settings wires the card, the icons and Open in Roblox; every string in both languages; the harness answers them", () => {
  const main = read("ui/main.js");
  assert.match(main, /registerCard\(placeInput, nameInput, mine\)/);
  assert.match(main, /games\.append\(h\("div", \{ class: "place" \}, icon,[^\n]*openInRoblox\(place\), remove\)\)/);
  assert.match(main, /invoke\("open_game", \{ placeId: place\.placeId \}\)/);
  // Settings draws before any Roblox read: the icons fill in after
  const settings = main.slice(main.indexOf("async function renderSettings("), main.indexOf("const placeInput"));
  assert.doesNotMatch(settings.slice(0, settings.indexOf("if (mine !== generation) return;")), /game-info/);

  const rust = fs.readFileSync(path.join(app, "src-tauri", "src", "main.rs"), "utf8");
  assert.match(rust, /\n\s+open_game,\n/, "open_game is registered with Tauri");
  assert.match(rust, /"\/api\/game-info" => Duration::from_secs\(12\)/, "the relay waits for three 3 s reads");

  const i18n = read("ui/i18n.js");
  const block = (lang: string) => {
    const start = i18n.indexOf(`  ${lang}: {`);
    return i18n.slice(start, lang === "en" ? i18n.indexOf("  pt: {") : i18n.indexOf("\n};", start));
  };
  for (const key of ["placeIdOrLink", "gameLooking", "gameBy", "gameUniverse", "gameUnnamed", "gameUnknown", "gameOffline", "gameBadRef", "openInRoblox"]) {
    for (const lang of ["en", "pt"]) assert.match(block(lang), new RegExp(`\\n {4}${key}:`), `${key} in ${lang}`);
  }

  const stub = read("harness/stub.js");
  assert.match(stub, /case "\/api\/game-info":/);
  assert.match(stub, /open_game:/);
  const capture = read("harness/capture.mjs");
  for (const shot of ["set-game-card", "set-pt-game-card", "set-game-card-typed", "set-game-card-unknown", "set-game-card-offline", "set-game-card-bad", "set-game-open", "set-game-card-820"]) {
    assert.ok(capture.includes(`name: "${shot}"`), shot);
  }
});
