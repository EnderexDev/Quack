import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runControl } from "../control/commands.js";
import { flavorInfo, HubClient } from "../control/hubClient.js";
import { serveMcp } from "../control/mcp.js";
import { assetThumbnail, cloudSettings, docSecurity, downloadPlace, placeVersions, saveCloudSettings, robloxDocs, robloxEnv, searchAssets, uploadAsset, versionsText, type RobloxEnv } from "../control/roblox.js";
import { Vault, type Dpapi } from "../cloud/vault.js";
import { registerCloudOps } from "../cloud/ops.js";
import { lintTranslations } from "../cloud/localization.js";
import { readJsonFile } from "../cloud/web.js";
import { QuackHub } from "../hub/hub.js";
import { saveRegistry } from "../hub/registry.js";
import { fileURLToPath } from "node:url";

/** DPAPI stand-in: reversible, and never the key's own bytes on disk */
const fakeDpapi: Dpapi = {
  protect: async (b) => Buffer.from([...b].reverse().map((x) => x ^ 0x5a)),
  unprotect: async (b) => Buffer.from([...b].map((x) => x ^ 0x5a).reverse()),
};

/** A real hub on a scratch folder, its Open Cloud on the fake web, its approval dialog a function */
async function withCloudHub(dataDir: string, fetch: typeof globalThis.fetch, variables: Record<string, string>, body: (port: number) => Promise<void>, approve: (q: { title: string; text: string }) => Promise<boolean> = async () => false): Promise<void> {
  const registryFile = path.join(dataDir, "hub.json");
  saveRegistry(registryFile, { places: {} });
  const port = await freePort();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hub = new QuackHub({
    port, registryFile, daemonCli: path.join(here, "..", "cli.js"), log: () => {}, configFile: path.join(dataDir, "config.json"),
    detectAi: async () => ({ claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false } }),
    cloud: { dpapi: fakeDpapi, approve, env: { fetch, env: variables, sleep: async () => {} } },
  });
  await hub.start();
  try {
    await body(port);
  } finally {
    await hub.stop();
  }
}

/** A fake web: each call is logged; `route` answers by URL (a thrown error is a network failure) */
function fakeWeb(route: (url: URL, init: any, n: number) => Response | Promise<Response>) {
  const calls: { url: URL; init: any }[] = [];
  const fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return route(url, init, calls.filter((c) => c.url.pathname === url.pathname).length);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const md = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/markdown" } });

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "quack-roblox-"));
}

/** A clock that only moves when the code sleeps */
function clock() {
  let now = 1_700_000_000_000;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(ms);
      now += ms;
    },
    advance: (ms: number) => (now += ms),
    slept,
  };
}

const INDEX_HTML = `<a href="/docs/reference/engine/classes/TweenService">x</a><a href="/docs/reference/engine/classes/AssetService"></a>
<a href="/docs/reference/engine/enums/KeyCode"></a><a href="/docs/reference/engine/datatypes/Color3"></a><a href="/docs/reference/engine/classes/TweenBase"></a>
<a href="/docs/reference/engine/libraries/task"></a><a href="/docs/reference/engine/classes/Tween"></a>`;

const ASSET_MD = `---
name: AssetService
---

# Class: AssetService

## Description

Asset queries.

## Properties

### Property: AssetService.AllowInsertFreeAssets

\`\`\`json
{
  "type": "boolean",
  "security": {
    "read": "RobloxScriptSecurity",
    "write": "RobloxScriptSecurity"
  }
}
\`\`\`

Changed in Game Settings.

### Property: AssetService.Open

\`\`\`json
{ "type": "int", "security": { "read": "None", "write": "None" } }
\`\`\`

## Methods

### Method: AssetService:LoadAssetAsync

**Signature:** \`AssetService:LoadAssetAsync(assetId: int): Model\`

*Security: None · Thread Safety: Unsafe*

### Method: AssetService:SavePlaceAsync

*Security: PluginSecurity · Thread Safety: Unsafe*

## Events
`;

test("docs: the type comes from the index, the page and the index are cached on disk, a section and the members' security come back", async () => {
  const dataDir = scratch();
  try {
    const time = clock();
    const web = fakeWeb((url) => {
      if (url.pathname === "/docs/reference/engine") return new Response(INDEX_HTML);
      if (url.pathname.endsWith("/classes/AssetService.md")) return md(ASSET_MD);
      if (url.pathname.endsWith("/enums/KeyCode.md")) return md("# Enum: KeyCode\n\n## Items\n");
      return md("not found", 404);
    });
    const env = robloxEnv(dataDir, { fetch: web.fetch, now: time.now, sleep: time.sleep });
    const page = await robloxDocs(env, { name: "AssetService" });
    assert.equal(page.type, "classes");
    assert.equal(page.url, "https://create.roblox.com/docs/reference/engine/classes/AssetService.md");
    assert.deepEqual(page.sections, ["Description", "Properties", "Methods", "Events"]);
    assert.equal(web.calls.find((c) => c.url.pathname.endsWith(".md"))!.init.headers.Accept, "text/markdown, text/plain");
    const { docsText } = await import("../control/roblox.js");
    const text = docsText(page);
    assert.match(text, /Security: 2 of 4 members need more than a game script/);
    assert.match(text, /AssetService\.AllowInsertFreeAssets \(property\): read RobloxScriptSecurity, write RobloxScriptSecurity/);
    assert.match(text, /AssetService:SavePlaceAsync \(method\): PluginSecurity/);
    assert.ok(!/LoadAssetAsync \(method\)/.test(text), "a member open to any script is not listed");

    const before = web.calls.length;
    const methods = await robloxDocs(env, { name: "assetservice", section: "methods" });
    assert.equal(web.calls.length, before, "the index and the page come from the disk cache");
    assert.equal(methods.name, "AssetService", "any case finds the page and names it as the engine does");
    assert.match(methods.text, /^## Methods\n/);
    assert.ok(!methods.text.includes("## Events"));
    assert.deepEqual(methods.security.map((m) => m.member), ["AssetService:LoadAssetAsync", "AssetService:SavePlaceAsync"]);
    await assert.rejects(robloxDocs(env, { name: "AssetService", section: "Nope" }), /has no section "Nope"; its sections: Description, Properties/);

    assert.equal((await robloxDocs(env, { name: "Enum.KeyCode" })).type, "enums");
    await assert.rejects(robloxDocs(env, { name: "../../etc" }), /name must be one reference page's name/);

    // A day later the page is fetched again
    time.advance(25 * 60 * 60 * 1000);
    await robloxDocs(env, { name: "AssetService", type: "classes" });
    assert.equal(web.calls.filter((c) => c.url.pathname.endsWith("AssetService.md")).length, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("docs: a missing page answers the nearest names, its 404 is cached five minutes, and a long page stops at 50,000 characters with its sections", async () => {
  const dataDir = scratch();
  try {
    const time = clock();
    const long = `# Class: Big\n\n## Description\n\n${"word ".repeat(12_000)}\n\n## Properties\n\nmore\n`;
    const web = fakeWeb((url) => {
      if (url.pathname === "/docs/reference/engine") return new Response(INDEX_HTML);
      if (url.pathname.endsWith("/classes/Big.md")) return md(long);
      return md("nope", 404);
    });
    const env = robloxEnv(dataDir, { fetch: web.fetch, now: time.now, sleep: time.sleep });
    const missing = await robloxDocs(env, { name: "TweenServce", type: "classes" });
    assert.equal(missing.suggestions?.[0].name, "TweenService");
    assert.equal(missing.suggestions?.length, 5);
    await robloxDocs(env, { name: "TweenServce", type: "classes" });
    assert.equal(web.calls.filter((c) => c.url.pathname.endsWith("TweenServce.md")).length, 1, "the 404 is cached");
    time.advance(6 * 60 * 1000);
    await robloxDocs(env, { name: "TweenServce", type: "classes" });
    assert.equal(web.calls.filter((c) => c.url.pathname.endsWith("TweenServce.md")).length, 2, "for five minutes only");
    const notInIndex = await robloxDocs(env, { name: "Twen" });
    assert.ok(notInIndex.suggestions?.some((s) => s.name === "Tween"), "a name the index lacks gets suggestions without a page fetch");

    const big = await robloxDocs(env, { name: "Big", type: "classes" });
    assert.equal(big.truncated, true);
    assert.ok(big.text.length < 50_500);
    assert.match(big.text, /\[Cut at 50000 of \d+ characters: ask for one section to read it whole\. Sections: Description, Properties\]$/);

    assert.deepEqual(docSecurity("### Event: X.Changed\n\n*Security: None · Thread Safety: Safe*\n"), [{ member: "X.Changed", kind: "event", security: "None" }]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("search, details and thumbnail: Image searches Decals, Particle adds its words, Roblox-only sends user 1; a Pending thumbnail is asked again and saved as a PNG", async () => {
  const dataDir = scratch();
  try {
    const time = clock();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const store = {
      totalResults: 2,
      creatorStoreAssets: [
        { creator: { name: "Roblox", verified: true }, voting: { upVotePercent: 91, voteCount: 20000 }, creatorStoreProduct: { purchasePrice: { quantity: { significand: 0, exponent: 0 } } }, asset: { id: 47433, name: "Sword", description: `${"long ".repeat(80)}`, hasScripts: true, scriptCount: 2 } },
        { creator: { name: "Someone" }, creatorStoreProduct: { purchasePrice: { quantity: { significand: 3990000000, exponent: -9 } } }, asset: { id: 5, name: "Star", textureId: 6, description: " " } },
      ],
    };
    const web = fakeWeb((url, _init, n) => {
      if (url.pathname === "/toolbox-service/v2/assets:search") return json(store);
      if (url.pathname === "/toolbox-service/v2/assets/47433") return json(store.creatorStoreAssets[0]);
      if (url.pathname === "/v1/assets" && url.host === "thumbnails.roblox.com") {
        return json({ data: [n < 3 ? { targetId: 47433, state: "Pending" } : { targetId: 47433, state: "Completed", imageUrl: "https://tr.rbxcdn.com/x/420/420/Model/Png" }] });
      }
      if (url.host === "tr.rbxcdn.com") return new Response(png);
      return json({ title: "Not Found" }, 404);
    });
    const env = robloxEnv(dataDir, { fetch: web.fetch, now: time.now, sleep: time.sleep });
    const found = await searchAssets(env, { type: "Image", query: "star", robloxOnly: true });
    let sent = web.calls.at(-1)!.url.searchParams;
    assert.equal(sent.get("searchCategoryType"), "Decal");
    assert.equal(sent.get("userId"), "1");
    assert.equal(sent.get("maxPageSize"), "10");
    assert.equal(found.searchedAs, "Decal");
    assert.deepEqual(found.results[1], { assetId: 5, name: "Star", creator: "Someone", priceUsd: 3.99, imageId: 6, description: "" });
    assert.equal(found.results[0].scripts, 2);
    assert.equal(found.results[0].description.length, 240);
    await searchAssets(env, { type: "Particle", query: "fire" });
    sent = web.calls.at(-1)!.url.searchParams;
    assert.equal(sent.get("searchCategoryType"), "Model");
    assert.equal(sent.get("query"), "fire particle effect");
    await searchAssets(env, { type: "VFX", query: "fire effect" });
    assert.equal(web.calls.at(-1)!.url.searchParams.get("query"), "fire effect", "a query that already says effect is left alone");
    await assert.rejects(searchAssets(env, { type: "Car" }), /type must be one of/);
    await assert.rejects(searchAssets(env, { limit: 500 }), /limit must be a whole number from 1 to 100/);

    const shot = await assetThumbnail(env, { id: 47433 });
    assert.equal(web.calls.filter((c) => c.url.host === "thumbnails.roblox.com").length, 3, "asked again while Pending");
    assert.deepEqual(fs.readFileSync(shot.file), png);
    assert.equal(shot.file, path.join(dataDir, "thumbnails", "asset-47433-420x420.png"));
    await assert.rejects(assetThumbnail(env, { id: 47433, size: "64x64" }), /size must be one of/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

const KEY = "sk-secret-0123456789";

/** Open Cloud as Roblox runs it: POST makes an operation, GET answers it once it is done */
function openCloud(options: { postStatus?: number[]; pollsBeforeDone?: number; pollErrors?: number[]; throwPost?: boolean; neverDone?: boolean } = {}) {
  let posts = 0;
  let polls = 0;
  let nextAsset = 9000;
  const requests: any[] = [];
  const web = fakeWeb(async (url, init) => {
    if (url.pathname === "/assets/v1/assets" && init.method === "POST") {
      assert.equal(init.headers["x-api-key"], KEY);
      const status = options.postStatus?.[posts];
      posts++;
      if (options.throwPost) throw Object.assign(new Error("fetch failed"), { cause: new Error("socket hang up") });
      if (status && status !== 200) return new Response(`denied ${KEY}`, { status, headers: status === 429 ? { "retry-after": "1" } : {} });
      requests.push({ request: JSON.parse(String((init.body as FormData).get("request"))), file: (init.body as FormData).get("fileContent") });
      return json({ path: `operations/op${posts}`, operationId: `op${posts}`, done: false });
    }
    if (url.pathname.startsWith("/assets/v1/operations/")) {
      polls++;
      const error = options.pollErrors?.[polls - 1];
      if (error === -1) throw new Error("ECONNRESET");
      if (error) return new Response("busy", { status: error });
      if (options.neverDone || polls <= (options.pollsBeforeDone ?? 0)) return json({ done: false });
      return json({ done: true, response: { assetId: String(nextAsset++) } });
    }
    if (url.pathname.startsWith("/toolbox-service/v2/assets/")) return json({ asset: { id: 1, name: "Decal", textureId: 777 } });
    return json({}, 404);
  });
  return { web, requests, posts: () => posts, polls: () => polls };
}

function uploadEnv(dataDir: string, fetch: typeof globalThis.fetch, env: Record<string, string> = {}): RobloxEnv & { time: ReturnType<typeof clock> } {
  const time = clock();
  // As the hub runs it: the vault first, then a key in its own environment
  const apiKey = async () => (await new Vault(dataDir, fakeDpapi).get()) ?? env.ROBLOX_OPEN_CLOUD_API_KEY;
  return { ...robloxEnv(dataDir, { fetch, now: time.now, sleep: time.sleep, env, apiKey, dpapi: fakeDpapi }), time };
}

test("upload: the key and creator from open-cloud.env (the group wins), the same upload twice makes one asset, force makes another", async () => {
  const dataDir = scratch();
  try {
    const file = path.join(dataDir, "icon.png");
    fs.writeFileSync(file, "png bytes");
    const cloud = openCloud({ pollsBeforeDone: 2 });
    const env = uploadEnv(dataDir, cloud.web.fetch);
    await assert.rejects(uploadAsset(env, { file, assetType: "Decal", displayName: "Icon" }), new RegExp(`no Open Cloud key: .*${path.join(dataDir, "open-cloud.key").replace(/\\/g, "\\\\")}`));
    fs.writeFileSync(path.join(dataDir, "open-cloud.env"), `# Quack's Open Cloud\nROBLOX_OPEN_CLOUD_API_KEY="${KEY}"\nROBLOX_CREATOR_USER_ID=11\nROBLOX_CREATOR_GROUP_ID=22\n`);
    await assert.rejects(uploadAsset(env, { file, assetType: "Audio", displayName: "Icon" }), /an Audio is uploaded from \.mp3, \.ogg, \.wav, \.flac, not \.png/);

    const first = await uploadAsset(env, { file, assetType: "Decal", displayName: "Icon", description: "d" });
    assert.equal(first.assetId, "9000");
    // The plain key from before the vault moved into it on first use; the creator lines stay
    const envFile = fs.readFileSync(path.join(dataDir, "open-cloud.env"), "utf8");
    assert.ok(!envFile.includes(KEY) && envFile.includes("ROBLOX_CREATOR_USER_ID=11"), envFile);
    assert.ok(!fs.readFileSync(path.join(dataDir, "open-cloud.key"), "utf8").includes(KEY), "the vault holds no plain key");
    assert.equal(first.creator, "group 22");
    assert.deepEqual(cloud.requests[0].request, { assetType: "Decal", displayName: "Icon", description: "d", creationContext: { creator: { groupId: "22" } } });
    assert.equal(cloud.requests[0].file.type, "image/png");
    assert.equal(cloud.polls(), 3);

    const again = await uploadAsset(env, { file, assetType: "Decal", displayName: "Icon" });
    assert.equal(again.reused, "done");
    assert.equal(again.assetId, "9000");
    assert.equal(cloud.posts(), 1, "the same upload is not posted twice");
    const renamed = await uploadAsset(env, { file, assetType: "Decal", displayName: "Icon 2" });
    assert.equal(cloud.posts(), 2, "another name is another upload");
    assert.notEqual(renamed.assetId, "9000");
    const forced = await uploadAsset(env, { file, assetType: "Decal", displayName: "Icon", force: true });
    assert.equal(cloud.posts(), 3);
    assert.equal((await uploadAsset(env, { file, assetType: "Decal", displayName: "Icon" })).assetId, forced.assetId, "the log keeps the newest");

    const asUser = await uploadAsset({ ...env, env: { ROBLOX_CREATOR_GROUP_ID: "" } }, { file, assetType: "Decal", displayName: "Icon", userId: "33" });
    assert.equal(asUser.creator, "user 33", "a user given wins over the configured group");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("upload: a 429 on the POST is sent again, the poll waits out 429s, 5xx and dropped connections, and a poll past its deadline is resumed, not posted again", async () => {
  const dataDir = scratch();
  try {
    const file = path.join(dataDir, "song.mp3");
    fs.writeFileSync(file, "mp3 bytes");
    const env = { ROBLOX_OPEN_CLOUD_API_KEY: KEY, ROBLOX_CREATOR_USER_ID: "11" };
    const busy = openCloud({ postStatus: [429, 429], pollErrors: [429, 503, -1] });
    const result = await uploadAsset(uploadEnv(dataDir, busy.web.fetch, env), { file, assetType: "Audio", displayName: "Song" });
    assert.equal(busy.posts(), 3, "two refusals, then the upload");
    assert.equal(busy.requests.length, 1, "one asset made");
    assert.equal(result.assetId, "9000");
    assert.equal(busy.polls(), 4);

    const slow = openCloud({ neverDone: true });
    const slowEnv = uploadEnv(dataDir, slow.web.fetch, env);
    await assert.rejects(uploadAsset(slowEnv, { file, assetType: "Audio", displayName: "Slow" }), (error: any) => {
      assert.equal(error.pending, true);
      assert.match(error.message, /still processing on Roblox after 5 min \(operation op1\).*run the same upload again/);
      return true;
    });
    assert.ok(slowEnv.time.slept.every((ms) => ms <= 10_000), "backoff capped at 10 s");
    const log = JSON.parse(fs.readFileSync(path.join(dataDir, "uploads.json"), "utf8"));
    assert.equal(Object.values<any>(log.entries).find((e) => e.displayName === "Slow").state, "pending");
    const done = openCloud();
    const resumed = await uploadAsset(uploadEnv(dataDir, done.web.fetch, env), { file, assetType: "Audio", displayName: "Slow" });
    assert.equal(resumed.reused, "resumed");
    assert.equal(done.posts(), 0, "the known operation is polled, nothing posted");
    assert.equal(done.web.calls[0].url.pathname, "/assets/v1/operations/op1");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("upload: a POST with no answer is never sent again without force, a refusal is, and the key never shows", async () => {
  const dataDir = scratch();
  try {
    const file = path.join(dataDir, "a.png");
    fs.writeFileSync(file, "x");
    const env = { ROBLOX_OPEN_CLOUD_API_KEY: KEY, ROBLOX_CREATOR_USER_ID: "11" };
    const lost = openCloud({ throwPost: true });
    await assert.rejects(uploadAsset(uploadEnv(dataDir, lost.web.fetch, env), { file, assetType: "Decal", displayName: "A" }), /Roblox did not answer \(socket hang up\): it may still make the asset/);
    const retry = openCloud();
    await assert.rejects(uploadAsset(uploadEnv(dataDir, retry.web.fetch, env), { file, assetType: "Decal", displayName: "A" }), /no answer was kept \(socket hang up\): Roblox may have made the asset.*with force/);
    assert.equal(retry.posts(), 0);
    assert.equal((await uploadAsset(uploadEnv(dataDir, retry.web.fetch, env), { file, assetType: "Decal", displayName: "A", force: true })).assetId, "9000");

    const gateway = openCloud({ postStatus: [502] });
    await assert.rejects(uploadAsset(uploadEnv(dataDir, gateway.web.fetch, env), { file, assetType: "Decal", displayName: "B" }), /HTTP 502.*it may still make the asset/);
    await assert.rejects(uploadAsset(uploadEnv(dataDir, openCloud().web.fetch, env), { file, assetType: "Decal", displayName: "B" }), /no answer was kept \(HTTP 502\)/);

    const denied = openCloud({ postStatus: [403, 200] });
    const deniedEnv = uploadEnv(dataDir, denied.web.fetch, env);
    await assert.rejects(uploadAsset(deniedEnv, { file, assetType: "Decal", displayName: "C" }), (error: Error) => {
      assert.match(error.message, /Roblox refused the upload: HTTP 403 \(the key lacks asset:write, or this creator\) denied \*\*\*/);
      assert.ok(!error.message.includes(KEY), "the key is scrubbed from what Roblox echoed");
      return true;
    });
    assert.equal((await uploadAsset(deniedEnv, { file, assetType: "Decal", displayName: "C" })).assetId, "9000", "a refusal made nothing: the next try posts");

    // Through the command: no line printed, error or not, holds the key
    const lines: string[] = [];
    await withCloudHub(dataDir, openCloud({ postStatus: [401, 401] }).web.fetch, env, async (port) => {
      const run = async (...argv: string[]) => runControl(argv, {
        info: flavorInfo("dev"), client: new HubClient(port), out: (l) => lines.push(l), err: (l) => lines.push(l),
        confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {},
        roblox: { dataDir, env: {}, sleep: async () => {} },
      });
      assert.equal(await run("asset", "upload", "a.png", "--type", "Decal", "--name", "D"), 1);
      assert.equal(await run("asset", "upload", "a.png", "--type", "Decal", "--name", "D", "--json"), 1);
    });
    assert.ok(lines.length >= 2);
    assert.match(lines.join("\n"), /HTTP 401/, "the hub's Roblox refusal reaches the command");
    assert.ok(lines.every((l) => !l.includes(KEY)), lines.join("\n"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

test("asset upload: a Decal answers its image id from the Creator Store and remembers it; with neither the store nor a hub it says how to get it", async () => {
  const dataDir = scratch();
  try {
    fs.writeFileSync(path.join(dataDir, "icon.png"), "png");
    const env = { ROBLOX_OPEN_CLOUD_API_KEY: KEY, ROBLOX_CREATOR_USER_ID: "11" };
    // The upload runs in the hub (its key); the image id lookup in the command (the Creator Store)
    const run = async (fetch: typeof globalThis.fetch, ...argv: string[]) => {
      const out: string[] = [];
      let code = -1;
      await withCloudHub(dataDir, fetch, env, async (port) => {
        code = await runControl(argv, {
          info: flavorInfo("dev"), client: new HubClient(port), out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {},
          roblox: { dataDir, fetch, env: {}, sleep: async () => {} },
        });
      });
      return { code, out: out.join("\n") };
    };
    const cloud = openCloud();
    const first = await run(cloud.web.fetch, "asset", "upload", "icon.png", "--type", "Decal", "--name", "Icon");
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /^Uploaded icon\.png as Decal "Icon" for user 11: asset 9000 \(operation op1\)\.\nImage id 777 \(rbxassetid:\/\/777\)/);
    const again = await run(fakeWeb(() => json({}, 500)).fetch, "asset", "upload", "icon.png", "--type", "Decal", "--name", "Icon", "--json");
    assert.equal(again.code, 0, again.out);
    assert.deepEqual([JSON.parse(again.out).reused, JSON.parse(again.out).imageId], ["done", "777"], "the image id was remembered: no web call needed");

    const noStore = openCloud();
    const lost = await run(async (input, init) => (String(input).includes("toolbox-service") ? json({}, 404) : noStore.web.fetch(input, init)), "asset", "upload", "icon.png", "--type", "Decal", "--name", "Other");
    assert.equal(lost.code, 0, lost.out);
    assert.match(lost.out, /The image id is not known yet \(.+\)\. With the place open in Studio, run the same upload again/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("mcp: get_roblox_docs, search_assets and get_asset_thumbnail run with no hub; a query starting with - stays the query; the thumbnail is an image block", { timeout: 15000 }, async () => {
  const dataDir = scratch();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]);
    const web = fakeWeb((url) => {
      if (url.pathname === "/docs/reference/engine") return new Response(INDEX_HTML);
      if (url.pathname.endsWith("/classes/AssetService.md")) return md(ASSET_MD);
      if (url.pathname === "/toolbox-service/v2/assets:search") return json({ totalResults: 0, creatorStoreAssets: [] });
      if (url.host === "thumbnails.roblox.com") return json({ data: [{ state: "Completed", imageUrl: "https://tr.rbxcdn.com/a" }] });
      if (url.host === "tr.rbxcdn.com") return new Response(png);
      return md("", 404);
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const answers = new Map<number, (m: any) => void>();
    let buffer = "";
    output.on("data", (chunk) => {
      buffer += chunk.toString();
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        answers.get(message.id)?.(message);
      }
    });
    const done = serveMcp(input, output, {
      info: { ...flavorInfo("dev"), port: await freePort() }, client: new HubClient(await freePort()), cwd: dataDir, openUri: async () => {},
      roblox: { dataDir, fetch: web.fetch },
    });
    let next = 1;
    const tool = (name: string, args: object): Promise<any> => {
      const id = next++;
      return new Promise((resolve) => {
        answers.set(id, (m) => resolve(m.result));
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
      });
    };
    const docs = await tool("get_roblox_docs", { name: "AssetService", section: "Properties" });
    assert.equal(docs.isError, undefined, docs.content[0].text);
    assert.match(docs.content[0].text, /^https:\/\/create\.roblox\.com\/docs\/reference\/engine\/classes\/AssetService\.md\nSecurity: 1 of 2 members/);
    assert.match((await tool("get_roblox_docs", { name: "Nope" })).content[0].text, /No reference page .*Nearest:/);
    const search = await tool("search_assets", { query: "-sword", assetType: "Model" });
    assert.equal(search.isError, undefined, search.content[0].text);
    assert.equal(web.calls.at(-1)!.url.searchParams.get("query"), "-sword");
    assert.match((await tool("get_asset_details", { assetId: -3 })).content[0].text, /assetId must be a whole number above 0/);
    const thumb = await tool("get_asset_thumbnail", { assetId: 12 });
    assert.equal(thumb.isError, undefined, thumb.content[0].text);
    assert.match(thumb.content[0].text, /^Thumbnail of asset 12 \(420x420\), saved at .*asset-12-420x420\.png$/);
    assert.equal(thumb.content[1].type, "image");
    assert.deepEqual(Buffer.from(thumb.content[1].data, "base64"), png);
    const insert = await tool("insert_asset", { assetId: 5, position: { x: -10, y: 2.5, z: 0 } });
    assert.match(insert.content[0].text, /no hub answers/, "a negative position is a value, not an option; with no hub the place cannot be found");
    input.end();
    await done;
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Review of 09/11/26: a short key is never shown whole, an unreadable file is never replaced, and
// the temporary file is a new one of its own (no leftovers)
test("cloud settings: a short key shows no end, an unreadable open-cloud.env is left alone, no temp file stays", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-cloud-review-"));
  try {
    const env = robloxEnv(dataDir, { env: {}, dpapi: fakeDpapi });
    const short = await saveCloudSettings(env, { key: "abcd1234" });
    assert.equal(short.hasKey, true);
    assert.equal(short.keyEnd, undefined, "8 characters: no end shown");
    assert.equal((await saveCloudSettings(env, { key: "0123456789abcdefWXYZ" })).keyEnd, "WXYZ");
    // Encrypted: no file holds the key; only a decrypt (the hub's) gives it back
    for (const f of fs.readdirSync(dataDir)) assert.ok(!fs.readFileSync(path.join(dataDir, f), "utf8").includes("0123456789abcdefWXYZ"), f);
    assert.equal(await new Vault(dataDir, fakeDpapi).get(), "0123456789abcdefWXYZ", "the hub decrypts it");
    assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith(".tmp")), [], "no temporary file left");

    // A folder where the file goes: reading fails with something other than "not there"
    const blocked = path.join(dataDir, "blocked");
    fs.mkdirSync(path.join(blocked, "open-cloud.env"), { recursive: true });
    const blockedEnv = robloxEnv(blocked, { env: {}, dpapi: fakeDpapi });
    await assert.rejects(saveCloudSettings(blockedEnv, { key: "0123456789abcdefWXYZ" }), /could not be read, so it was left as it is/);
    assert.ok(fs.statSync(path.join(blocked, "open-cloud.env")).isDirectory(), "what was there stays");
    fs.rmSync(path.join(blocked, "open-cloud.key"), { force: true });
    assert.equal(cloudSettings(blockedEnv).hasKey, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cloud: a short saved key reads as saved, never as ending in undefined", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "quack-cloud-short-"));
  try {
    await saveCloudSettings(robloxEnv(dataDir, { env: {}, dpapi: fakeDpapi }), { key: "abcd1234" });
    const out: string[] = [];
    await runControl(["cloud"], {
      info: flavorInfo("dev"), client: new HubClient(1), out: (l) => out.push(l), err: (l) => out.push(l),
      confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, env: {} },
    });
    assert.match(out[0], /^Key saved, no creator: /);
    assert.ok(!out.join("\n").includes("undefined"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// chrrxs's list_place_versions, and the download the Memória Roblox note did by hand (05/11/26):
// the Asset Delivery answer is a location, fetched without the key
test("place versions and download: the key goes to Open Cloud only, a version's .rbxl is checked and kept, a refusal names the permission", async () => {
  const dataDir = scratch();
  try {
    const rbxl = Buffer.concat([Buffer.from("<roblox!"), Buffer.alloc(100, 7)]);
    const web = fakeWeb((url, init) => {
      if (url.host === "apis.roblox.com" && url.pathname === "/assets/v1/assets/555/versions") {
        assert.equal(init.headers["x-api-key"], KEY);
        return json({ assetVersions: [{ path: "assets/555/versions/12", createTime: "2026-11-09T19:32:04.123Z", moderationResult: { moderationState: "Approved" }, published: true }, { path: "assets/555/versions/11", createTime: "2026-11-08T10:00:00Z" }], nextPageToken: "tok" });
      }
      if (url.pathname === "/assets/v1/assets/666/versions") return json({ code: "PERMISSION_DENIED", message: `bad key ${KEY}` }, 403);
      if (url.pathname === "/asset-delivery-api/v1/assetId/555/version/11") return json({ location: "https://cdn.example.com/place-11" });
      if (url.pathname === "/asset-delivery-api/v1/assetId/555") return json({ location: "https://cdn.example.com/not-a-place" });
      if (url.host === "cdn.example.com") {
        assert.equal(init.headers?.["x-api-key"], undefined, "the file's location never gets the key");
        return new Response(url.pathname === "/place-11" ? rbxl : Buffer.from("<html>nope</html>"));
      }
      throw new Error(`unexpected ${url}`);
    });
    const env = uploadEnv(dataDir, web.fetch);
    await assert.rejects(placeVersions(env, { placeId: 555 }), /no Open Cloud key: .*asset:read/);
    fs.writeFileSync(path.join(dataDir, "open-cloud.env"), `ROBLOX_OPEN_CLOUD_API_KEY=${KEY}\n`);

    const page = await placeVersions(env, { placeId: "555", limit: 2, pageToken: "abc" });
    // published: true is what tells a version players got from one only saved (the changelog's boundary)
    assert.deepEqual(page.versions, [{ version: 12, createdAt: "2026-11-09T19:32:04.123Z", moderation: "Approved", published: true }, { version: 11, createdAt: "2026-11-08T10:00:00Z" }]);
    assert.match(versionsText(page), /version 12 {2}2026-11-09 19:32:04Z {2}published\n {2}version 11 {2}2026-11-08 10:00:00Z\n/);
    assert.equal(page.nextPageToken, "tok");
    const asked = web.calls.at(-1)!.url;
    assert.deepEqual([asked.searchParams.get("maxPageSize"), asked.searchParams.get("pageToken")], ["2", "abc"]);
    await assert.rejects(placeVersions(env, { placeId: 555, limit: 99 }), /limit must be from 1 to 50/);
    const refused = await placeVersions(env, { placeId: 666 }).then(() => undefined, (e: Error) => e);
    assert.match(refused!.message, /Roblox refused the key \(HTTP 403.*It needs asset:read/);
    assert.ok(!refused!.message.includes(KEY), "the key never shows");

    const got = await downloadPlace(env, { placeId: 555, version: 11 });
    assert.equal(path.basename(path.dirname(got.file)), "places");
    assert.match(path.basename(got.file), /^555-v11-.*\.rbxl$/);
    assert.deepEqual(fs.readFileSync(got.file), rbxl);
    assert.equal(got.bytes, rbxl.length);
    await assert.rejects(downloadPlace(env, { placeId: 555 }), /the download is not a place file \(17 bytes starting "<html>no"\)/);
    await assert.rejects(downloadPlace(env, { placeId: 555, version: 11, out: "relative.rbxl" }), /out must be an absolute path/);
    const out = path.join(dataDir, "mine.rbxl");
    assert.equal((await downloadPlace(env, { placeId: 555, version: 11, out })).file, out);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// 09/11/26 (Ender: the AI must not reach the key at all): the key lives in the hub's process;
// the hub runs named operations only, and a write runs after the user's yes in a dialog
test("cloud: the CLI never holds the key, the hub runs only named operations, and a write waits for the user's yes", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    await assert.rejects(placeVersions(robloxEnv(dataDir, { env: { ROBLOX_OPEN_CLOUD_API_KEY: KEY } }), { placeId: 1 }), /used only inside the Quack hub/, "a process with no vault access refuses, even with the key in its environment");
    let changed = 0;
    registerCloudOps({
      testWrite: { write: true, describe: (a) => ({ title: "Quack: test write", text: `change ${a.what}?` }), run: async () => ({ changed: ++changed }) },
    });
    const asked: string[] = [];
    let answer = false;
    await withCloudHub(dataDir, fakeWeb(() => json({}, 404)).fetch, {}, async (port) => {
      const client = new HubClient(port);
      assert.match((await client.post("/api/cloud", { op: "rawRequest", args: { url: "https://apis.roblox.com/anything" } })).error, /no cloud operation rawRequest/);
      const refused = await client.post("/api/cloud", { op: "testWrite", args: { what: "the entry" } });
      assert.match(refused.error, /did not approve testWrite.*nothing was changed/);
      assert.equal(changed, 0, "refused: the write never ran");
      answer = true;
      assert.deepEqual((await client.post("/api/cloud", { op: "testWrite", args: { what: "the entry" } })).result, { changed: 1 });
      assert.deepEqual(asked, ["Quack: test write|change the entry?", "Quack: test write|change the entry?"]);
      // No key saved: the operation says where the user puts one, never in chat
      assert.match((await client.post("/api/cloud", { op: "versions", args: { placeId: 5 } })).error, /no Open Cloud key: .*Settings.*never in chat/);
    }, async (q) => {
      asked.push(`${q.title}|${q.text}`);
      return answer;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Phase 4 and 5 of the Open Cloud plan (09/11/26): DataStore reads free, writes after a dialog
// that lists what changes and a version the user saw; configs: draft free, publish gated
test("datastore and config: reads free, a save shows every changed field and fails if the game saved in between, a publish ships the draft it showed", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const saves: { url: URL; init: any }[] = [];
    let stored: any = { Coins: 10, Pets: { Count: 2 }, Name: "Ender" };
    let version = "08DC1.0000000001.08DC1.01";
    let gameSavesInBetween = false;
    const published: Record<string, unknown> = { Rate: 1, Event: "off" };
    let draftEntries: Record<string, unknown> | undefined;
    let publishedBody: any;
    const web = fakeWeb(async (url, init) => {
      assert.equal(init.headers["x-api-key"], KEY);
      const p = url.pathname;
      const v1 = "/datastores/v1/universes/77/standard-datastores";
      if (p === v1) return json({ datastores: [{ name: "PlayerData", createdTime: "2026-01-01T00:00:00Z" }], nextPageCursor: "c2" });
      if (p === `${v1}/datastore/entries`) return json({ keys: [{ scope: "global", key: "Player_1" }, { scope: "global", key: "Player_2" }] });
      if (p === `${v1}/datastore/entries/entry` && (init.method ?? "GET") === "GET") {
        if (url.searchParams.get("entryKey") === "Nobody") return json({}, 404);
        return new Response(JSON.stringify(stored), { headers: { "roblox-entry-version": version, "roblox-entry-version-created-time": "2026-11-09T10:00:00Z", "roblox-entry-userids": "[1]" } });
      }
      if (p === `${v1}/datastore/entries/entry` && init.method === "POST") {
        saves.push({ url, init });
        if (gameSavesInBetween) return new Response("PreconditionFailed", { status: 412 });
        stored = JSON.parse(init.body);
        version = "08DC1.0000000002.08DC1.01";
        return json({ version });
      }
      if (p === `${v1}/datastore/entries/entry/versions`) return json({ versions: [{ version, createdTime: "2026-11-09T10:00:00Z", contentLength: 40 }] });
      const repo = "/creator-configs-public-api/v1/configs/universes/77/repositories/InExperienceConfig";
      if (p === repo) return json({ entries: published, version: 21 });
      if (p === `${repo}/draft` && init.method === "PATCH") {
        draftEntries = { ...(draftEntries ?? {}), ...JSON.parse(init.body).entries };
        return json({ draftHash: "h1" });
      }
      if (p === `${repo}/draft`) return draftEntries ? json({ entries: draftEntries, draftHash: "h1" }) : json({}, 404);
      if (p === `${repo}/publish`) {
        publishedBody = JSON.parse(init.body);
        Object.assign(published, draftEntries);
        draftEntries = undefined;
        return json({ version: 22 });
      }
      if (p.includes(":overwrite")) throw new Error("draft:overwrite must never be called");
      return json({}, 404);
    });
    const asked: string[] = [];
    let yes = true;
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const out: string[] = [];
      const run = async (...argv: string[]) => {
        out.length = 0;
        const code = await runControl(argv, {
          info: flavorInfo("dev"), client: new HubClient(port), out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, env: {} },
        });
        return { code, text: out.join("\n") };
      };
      assert.match((await run("datastore", "stores", "--universe=77")).text, /^1 DataStore\(s\) in experience 77:\n  PlayerData\nMore: --cursor c2$/);
      assert.match((await run("datastore", "keys", "PlayerData", "--universe=77")).text, /2 key\(s\) in PlayerData:\n  Player_1\n  Player_2/);
      const fields = await run("datastore", "get", "PlayerData", "Player_1", "--universe=77", "--fields=Coins,Pets.Count");
      assert.equal(fields.code, 0, fields.text);
      assert.match(fields.text, /version 08DC1\.0000000001\.08DC1\.01, \d+ bytes.*users 1\n  Coins = 10\n  Pets\.Count = 2$/);
      assert.match((await run("datastore", "get", "PlayerData", "Nobody", "--universe=77")).text, /no such entry/);
      assert.equal(asked.length, 0, "reads ask nothing");

      // A save: the dialog lists each field that changes; the write carries the version shown
      const saved = await run("datastore", "set", "PlayerData", "Player_1", "--universe=77", '--value={"Coins":99,"Pets":{"Count":2},"Name":"Ender","Vip":true}');
      assert.equal(saved.code, 0, saved.text);
      assert.match(asked[0], /Save the DataStore entry PlayerData\/Player_1 in experience 77\?/);
      assert.match(asked[0], /Coins: 10 -> 99/);
      assert.match(asked[0], /Vip: \(none\) -> true/);
      assert.ok(!asked[0].includes("Name:"), "an unchanged field is not listed");
      assert.equal(saves[0].url.searchParams.get("matchVersion"), "08DC1.0000000001.08DC1.01");
      assert.ok(saves[0].init.headers["content-md5"], "Roblox checks the body's MD5");
      assert.equal(stored.Coins, 99);

      // The game saved between the dialog and the write: refused, nothing overwritten
      gameSavesInBetween = true;
      const raced = await run("datastore", "set", "PlayerData", "Player_1", "--universe=77", '--value={"Coins":1}');
      assert.equal(raced.code, 1);
      assert.match(raced.text, /changed after the user approved.*nothing was written/);
      gameSavesInBetween = false;

      // No: nothing is sent
      yes = false;
      const before = saves.length;
      const refused = await run("datastore", "delete", "PlayerData", "Player_1", "--universe=77");
      assert.equal(refused.code, 1);
      assert.match(refused.text, /did not approve dsDelete/);
      assert.equal(saves.length, before);
      yes = true;

      // Configs: the draft is free and merged, the publish ships the hash it showed
      assert.match((await run("config", "get", "--universe=77")).text, /version 21, 2 keys:\n  Rate = 1\n  Event = "off"/);
      const asksBefore = asked.length;
      assert.match((await run("config", "set", "--universe=77", '--value={"Event":"on"}')).text, /Merged Event into the draft \(not live/);
      assert.equal(asked.length, asksBefore, "a draft asks nothing");
      assert.match((await run("config", "draft", "--universe=77")).text, /A draft is pending \(1 change\(s\)[^\n]*\n  Event: "off" -> "on"/);
      const pub = await run("config", "publish", "--universe=77", "--message=event on");
      assert.equal(pub.code, 0, pub.text);
      assert.match(asked.at(-1)!, /Publish the configs draft to the live game \(experience 77[\s\S]*Event: "off" -> "on"[\s\S]*Message: event on/);
      assert.deepEqual(publishedBody, { draftHash: "h1", message: "event on", deploymentStrategy: "Immediate" });
      assert.match((await run("config", "publish", "--universe=77")).text, /has no configs draft: nothing to publish/);
      assert.ok(out.every((l) => !l.includes(KEY)));
    }, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return yes;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cloud check names what a missing permission leaves out; a cloud Luau run waits for the user's yes, polls its task and returns its output", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    let created = 0;
    let polls = 0;
    const web = fakeWeb(async (url, init) => {
      if (url.pathname === "/api-keys/v1/introspect") {
        assert.equal(JSON.parse(init.body).apiKey, KEY, "the key goes to Roblox's check only");
        return json({ name: "Universe Write", enabled: true, expired: false, scopes: [{ name: "asset", operations: ["read", "write"] }, { name: "legacy-asset", operations: ["manage"] }, { name: "universe", operations: ["read", "write"], universeIds: ["*"] }] });
      }
      assert.equal(init.headers["x-api-key"], KEY);
      if (url.pathname === "/cloud/v2/universes/77/places/88/luau-execution-session-tasks" && init.method === "POST") {
        created++;
        assert.deepEqual(JSON.parse(init.body), { script: "print('hi') return 1 + 1", timeout: "60s" });
        return json({ path: "universes/77/places/88/luau-execution-sessions/s1/tasks/t1", state: "QUEUED" });
      }
      if (url.pathname === "/cloud/v2/universes/77/places/88/luau-execution-sessions/s1/tasks/t1") {
        polls++;
        return json(polls < 2 ? { state: "PROCESSING" } : { state: "COMPLETE", placeVersion: 85, output: { results: [2] } });
      }
      if (url.pathname === "/cloud/v2/universes/77/places/88/luau-execution-sessions/s1/tasks/t1/logs") return json({ luauExecutionSessionTaskLogs: [{ messages: ["hi"] }] });
      return json({}, 404);
    });
    let yes = false;
    const asked: string[] = [];
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const out: string[] = [];
      const run = async (...argv: string[]) => {
        out.length = 0;
        const code = await runControl(argv, {
          info: flavorInfo("dev"), client: new HubClient(port), out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, env: {} },
        });
        return { code, text: out.join("\n") };
      };
      const check = await run("cloud", "check");
      assert.equal(check.code, 0, check.text);
      assert.match(check.text, /^Key "Universe Write": enabled/);
      assert.match(check.text, /datastore reads: universe-datastores\.objects:list/);
      assert.match(check.text, /luau_run \(Luau in the cloud\): universe\.place\.luau-execution-session:write/);
      assert.ok(!check.text.includes(KEY));

      const refused = await run("luau", "88", "--universe=77", "--code=print('hi') return 1 + 1");
      assert.equal(refused.code, 1);
      assert.equal(created, 0, "no run without the user's yes");
      assert.match(asked[0], /run Luau in the cloud \(place 88\)[\s\S]*print\('hi'\) return 1 \+ 1/);
      yes = true;
      const ran = await run("luau", "88", "--universe=77", "--code=print('hi') return 1 + 1");
      assert.equal(ran.code, 0, ran.text);
      assert.match(ran.text, /^hi\n=> 2\n\(\d+ ms on place 88 version 85\)$/);
    }, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return yes;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Game Server API (beta, 17/12/26): a Team Test server starts and stops with no question, each
// script on it is a write shown whole, the Team Create session is asked for
test("game-server: a Team Test server starts free and waits until Roblox knows it, a script on it waits for the user's yes and comes back with its results and leveled logs, the Team Create session asks", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const servers = "/game-runtime/v1/universes/77/places/88/game-servers";
    const posts: { path: string; body: any }[] = [];
    let taskPolls = 0;
    let deletes = 0;
    let type = "TEAM_TEST";
    const web = fakeWeb(async (url, init, n) => {
      const p = url.pathname;
      const method = init.method ?? "GET";
      if (p === "/cloud/v2/universes/77") return json({ displayName: "PA test" });
      assert.equal(init.headers["x-api-key"], KEY);
      if (p === servers && method === "POST") {
        posts.push({ path: p, body: JSON.parse(init.body) });
        return json({ path: `universes/77/places/88/versions/${type === "TEAM_CREATE" ? 0 : 12}/game-servers/job-1`, serverType: type, status: "STARTING", placeVersion: type === "TEAM_CREATE" ? 0 : 12 }, 201);
      }
      if (p === "/game-runtime/v1/universes/77/places/88/versions/9/game-servers" && method === "POST") {
        posts.push({ path: p, body: JSON.parse(init.body) });
        return json({ path: "universes/77/places/88/versions/9/game-servers/job-9", serverType: "TEAM_TEST", status: "STARTING", placeVersion: 9 }, 201);
      }
      if (p === `${servers}/job-1` && method === "GET") {
        // Roblox's reference: a 404 for a few seconds after the create
        if (n === 1) return json({}, 404);
        return json({ path: `universes/77/places/88/versions/12/game-servers/job-1`, serverType: type, status: "RUNNING", placeVersion: 12, createTime: "2026-12-17T20:00:00Z" });
      }
      // A server Roblox answers without a type, and a task whose logs are gone
      if (p === `${servers}/job-x`) return json({ path: "universes/77/places/88/versions/1/game-servers/job-x", status: "RUNNING" });
      if (p === `${servers}/job-1/tasks/task-2`) return json({ path: "x/tasks/task-2", state: "COMPLETE" });
      if (p === `${servers}/job-1/tasks` && method === "GET" && !url.searchParams.get("pageToken")) return json({ tasks: [{ path: "x/tasks/task-1", state: "COMPLETE", createTime: "t" }], nextPageToken: "p2" });
      if (p === `${servers}/job-1/tasks` && method === "GET") return json({ tasks: [{ path: "x/tasks/task-2", state: "FAILED", createTime: "t" }] });
      if (p === `${servers}/job-9`) return json({ path: "universes/77/places/88/versions/9/game-servers/job-9", serverType: "TEAM_TEST", status: "RUNNING", placeVersion: 9 });
      if (p === `${servers}/job-1` && method === "DELETE") {
        deletes++;
        return json({});
      }
      if (p === `${servers}/job-1/tasks` && method === "POST") {
        posts.push({ path: p, body: JSON.parse(init.body) });
        return json({ path: "universes/77/places/88/game-servers/job-1/tasks/task-1", state: "QUEUED" }, 201);
      }
      if (p === `${servers}/job-1/tasks/task-1`) {
        taskPolls++;
        // A rate limit while the script runs: the approved run waits and reads again
        if (taskPolls === 1) return json({}, 429, { "retry-after": "1" });
        return json(taskPolls < 3 ? { path: "x/tasks/task-1", state: "PROCESSING" } : { path: "x/tasks/task-1", state: "COMPLETE", output: { results: ["2", "\"two\"", "{\"a\":1}"] } });
      }
      if (p === `${servers}/job-1/tasks/task-1/logs`) {
        return json({ gameServerLogs: [{ messageTimestampMs: "2026-12-17T20:00:01Z", severity: 0, message: "hi" }, { severity: 2, message: "careful" }] });
      }
      if (p === `${servers}/job-1/tasks`) return json({ tasks: [{ path: "x/tasks/task-1", state: "COMPLETE", createTime: "t" }] });
      if (p === servers) return json({ gameServers: [{ path: "universes/77/places/88/versions/12/game-servers/job-1", serverType: "TEAM_TEST", status: "RUNNING", placeVersion: 12 }] });
      return json({}, 404);
    });
    let yes = false;
    const asked: string[] = [];
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const out: string[] = [];
      const run = async (...argv: string[]) => {
        out.length = 0;
        const code = await runControl(argv, {
          info: flavorInfo("dev"), client: new HubClient(port), out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, env: {} },
        });
        return { code, text: out.join("\n") };
      };
      const started = await run("game-server", "start", "88", "--universe=77");
      assert.equal(started.code, 0, started.text);
      assert.equal(asked.length, 0, "a Team Test server starts with no question");
      assert.deepEqual(posts[0], { path: servers, body: { serverType: "TEAM_TEST" } });
      assert.match(started.text, /^job-1 {2}TEAM_TEST {2}RUNNING {2}version 12/);
      assert.match(started.text, /game-server run job-1 88/);

      const pinned = await run("game-server", "start", "88", "--universe=77", "--version", "9");
      assert.equal(pinned.code, 0, pinned.text);
      assert.equal(posts[1].path, "/game-runtime/v1/universes/77/places/88/versions/9/game-servers");

      const refused = await run("game-server", "run", "job-1", "88", "--universe=77", "--code=print('hi') return 1 + 1");
      assert.equal(refused.code, 1);
      assert.equal(posts.length, 2, "no script without the user's yes");
      assert.match(asked[0], /run Luau on a Team Test server \(place 88\)[\s\S]*game server job-1 \(TEAM_TEST, version 12\) of place 88 in "PA test"[\s\S]*print\('hi'\) return 1 \+ 1/);
      yes = true;
      const ran = await run("game-server", "run", "job-1", "88", "--universe=77", "--code=print('hi') return 1 + 1", "--timeout", "30");
      assert.equal(ran.code, 0, ran.text);
      assert.deepEqual(posts[2].body, { script: "print('hi') return 1 + 1", timeoutSeconds: 30 }, "timeoutSeconds is a whole number, not luau_run's \"30s\"");
      assert.match(ran.text, /^hi\n\[warning\] careful\n=> 2, "two", \{"a":1\}\n\(task task-1 on server job-1, \d+ ms\)$/);

      // Every page of tasks, not only the first
      assert.match((await run("game-server", "tasks", "job-1", "88", "--universe=77")).text, /^task-1 {2}COMPLETE {2}t\ntask-2 {2}FAILED/);
      // Logs Roblox no longer has are said, never shown as a task that printed nothing
      assert.match((await run("game-server", "task", "job-1", "task-2", "88", "--universe=77")).text, /the logs could not be read \(Roblox answered 404\)/);
      // A server whose type Roblox did not say never stops without a question
      const untyped = await run("game-server", "stop", "job-x", "88", "--universe=77");
      assert.equal(untyped.code, 1);
      assert.match(untyped.text, /job-x is of a type Roblox did not say: only a Team Test server stops with no question/);
      assert.match((await run("game-server", "list", "88", "--universe=77")).text, /^job-1 {2}TEAM_TEST {2}RUNNING/);
      const shown = await run("game-server", "task", "job-1", "task-1", "88", "--universe=77");
      assert.match(shown.text, /^hi\n\[warning\] careful\n=> 2, "two"/);

      const asks = asked.length;
      const stopped = await run("game-server", "stop", "job-1", "88", "--universe=77");
      assert.equal(stopped.code, 0, stopped.text);
      assert.equal(deletes, 1);
      assert.equal(asked.length, asks, "a Team Test server stops with no question");

      // The Team Create session: its start asks, and the free stop refuses it
      type = "TEAM_CREATE";
      yes = false;
      const join = await run("game-server", "start", "88", "--universe=77", "--type", "team-create");
      assert.equal(join.code, 1);
      assert.match(asked.at(-1)!, /open the Team Create server of place 88[\s\S]*live edit session of place 88 in "PA test"/);
      assert.equal(posts.length, 3, "no Team Create server without the user's yes");
      const freeStop = await run("game-server", "stop", "job-1", "88", "--universe=77");
      assert.equal(freeStop.code, 1);
      assert.match(freeStop.text, /job-1 is TEAM_CREATE: only a Team Test server stops with no question; this one stops only with the user's yes/);
      assert.equal(deletes, 1);
      // The asked stop names what the server is, and refuses a Team Test one (that stop is free)
      const askedStop = await run("game-server", "stop", "job-1", "88", "--universe=77", "--type", "team-create");
      assert.equal(askedStop.code, 1);
      assert.match(asked.at(-1)!, /stop the Team Create server of place 88[\s\S]*live edit session/);
      type = "TEAM_TEST";
      const asksBefore = asked.length;
      assert.match((await run("game-server", "stop", "job-1", "88", "--universe=77", "--type", "team-create")).text, /is a Team Test server: it stops with no question/);
      assert.equal(asked.length, asksBefore, "no dialog for a Team Test server");
      assert.equal(deletes, 1);
      assert.ok(out.every((l) => !l.includes(KEY)));

      // Ids from the caller never shape the URL
      const client = new HubClient(port);
      // A wrong id is said as such by the free stop, never taken for a server already gone
      assert.match((await client.post("/api/cloud", { op: "gameServerStop", args: { universeId: 77, placeId: 88, jobId: "../x" } })).error, /jobId must be the id Roblox gave/);
      assert.match((await client.post("/api/cloud", { op: "gameServerRun", args: { universeId: 77, placeId: 88, jobId: "job-1", script: "print(1)", timeoutSeconds: "soon" } })).error, /timeoutSeconds must be a whole number from 1 to 300/);
      // A 40-line script with a final line break fits the dialog
      const forty = Array.from({ length: 40 }, (_, i) => `print(${i})`).join("\n") + "\n";
      yes = false;
      const fortyRun = await client.post("/api/cloud", { op: "gameServerRun", args: { universeId: 77, placeId: 88, jobId: "job-x", script: forty } });
      assert.match(fortyRun.error, /did not approve/);
      // A server whose type Roblox did not say is never called a Team Test one in the dialog
      assert.match(asked.at(-1)!, /run Luau on a game server \(place 88\)[\s\S]*type not said by Roblox[\s\S]*may be the place's live edit session/);
      assert.match((await client.post("/api/cloud", { op: "gameServerTasks", args: { universeId: 77, placeId: 88, jobId: "../../x" } })).error, /jobId must be the id Roblox gave/);
    }, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return yes;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Review of 09/11/26: nothing approved goes unseen (every change listed, attributes, the whole
// script), a delete checks the version the user saw, a read never replaces a file
test("cloud writes show everything they change: a long diff goes whole to a file, attributes are listed, a script the dialog cannot show is refused, a delete checks the version seen", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const big: Record<string, number> = {};
    for (let i = 0; i < 30; i++) big[`K${i}`] = i;
    let version = "v1";
    let deletes = 0;
    let deleteBumps = false;
    const web = fakeWeb(async (url, init) => {
      const p = url.pathname;
      const entry = "/datastores/v1/universes/77/standard-datastores/datastore/entries/entry";
      if (p === entry && (init.method ?? "GET") === "GET") {
        const answer = new Response(JSON.stringify(big), { headers: { "roblox-entry-version": version } });
        if (deleteBumps) version = "v2";
        return answer;
      }
      if (p === entry && init.method === "POST") return json({ version: "v9" });
      if (p === entry && init.method === "DELETE") {
        deletes++;
        return new Response("", { status: 204 });
      }
      return json({}, 404);
    });
    const asked: string[] = [];
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const client = new HubClient(port);
      const call = (op: string, args: object) => client.post("/api/cloud", { op, args });
      const changed: Record<string, number> = {};
      for (let i = 0; i < 30; i++) changed[`K${i}`] = i + 100;
      const set = await call("dsSet", { universeId: 77, store: "S", key: "P", value: changed, attributes: { tier: "gold" }, userIds: [5] });
      assert.equal(set.error, undefined, set.error);
      const shown = asked.at(-1)!;
      // Every change in the window itself (it scrolls), none in a file the asker could edit
      assert.match(shown, /What changes \(30\):/);
      for (let i = 0; i < 30; i++) assert.ok(shown.includes(`K${i}: ${i} -> ${i + 100}`), `K${i} shown`);
      assert.ok(!fs.existsSync(path.join(dataDir, "approvals")), "no approval file");
      assert.match(shown, /attributes become: \{"tier":"gold"\}/);
      assert.match(shown, /user ids become: \[5\]/);
      // More than the window holds is refused, never cut
      const huge: Record<string, number> = {};
      for (let i = 0; i < 2001; i++) huge[`H${i}`] = i;
      assert.match((await call("dsSet", { universeId: 77, store: "S", key: "P", value: huge })).error, /more than the approval window can show whole \(over 2000 fields\): split it/);

      const longScript = Array.from({ length: 41 }, (_, i) => `print(${i})`).join("\n");
      assert.match((await call("luauRun", { universeId: 77, placeId: 88, script: longScript })).error, /41 lines.*the approval shows the whole script, so at most 40 lines/);
      assert.match((await call("luauRun", { universeId: 77, placeId: 88, script: "print('safe') --\u0000 hidden\nprint('x')" })).error, /hidden characters/);
      assert.match((await call("luauRun", { universeId: 77, placeId: 88, script: "print('a') -- ‮ evil" })).error, /hidden characters/);

      // The game saves between the dialog and the delete: refused, nothing deleted
      const asks = asked.length;
      deleteBumps = true;
      const raced = await call("dsDelete", { universeId: 77, store: "S", key: "P" });
      assert.match(raced.error, /changed after the user approved \(version v1 then, v2 now/);
      assert.equal(deletes, 0);
      assert.equal(asked.length, asks + 1);

      const out = path.join(dataDir, "taken.json");
      fs.writeFileSync(out, "mine");
      assert.match((await call("dsGet", { universeId: 77, store: "S", key: "P", out })).error, /already exists: give a new file/);
      assert.equal(fs.readFileSync(out, "utf8"), "mine");
      assert.match((await call("dsGet", { universeId: 77, store: "S", key: "P", out: path.join(dataDir, "x.txt") })).error, /a \.json file/);
    }, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return true;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Review of 09/11/26, round 2: a save keeps the entry's attributes and user ids; a busy window
// refuses before any Roblox call; hidden characters are shown; one decrypt for calls at once
test("a save keeps the attributes and user ids it does not change; a write while a window is open never reads Roblox; hidden characters are shown; calls at once share one decrypt", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const sent: any[] = [];
    let reads = 0;
    const web = fakeWeb(async (url, init) => {
      const entry = "/datastores/v1/universes/77/standard-datastores/datastore/entries/entry";
      if (url.pathname === entry && (init.method ?? "GET") === "GET") {
        reads++;
        return new Response(JSON.stringify({ Coins: 1 }), { headers: { "roblox-entry-version": "v1", "roblox-entry-attributes": "{\"tier\":\"gold\"}", "roblox-entry-userids": "[5]" } });
      }
      if (url.pathname === entry && init.method === "POST") {
        sent.push(init.headers);
        return json({ version: "v2" });
      }
      return json({}, 404);
    });
    let busy = false;
    const asked: string[] = [];
    const approve = Object.assign(async (q: { title: string; text: string }) => {
      asked.push(q.text);
      return true;
    }, { busy: () => busy });
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const call = (op: string, args: object) => new HubClient(port).post("/api/cloud", { op, args });
      assert.equal((await call("dsSet", { universeId: 77, store: "S", key: "P", value: { Coins: 2 } })).error, undefined);
      assert.match(asked[0], /Its attributes stay: \{"tier":"gold"\}\nIts user ids stay: \[5\]/);
      assert.equal(sent[0]["roblox-entry-attributes"], "{\"tier\":\"gold\"}", "the attributes there are sent again, not cleared");
      assert.equal(sent[0]["roblox-entry-userids"], "[5]");

      // A header takes bytes: what is past ASCII goes escaped, and reads back the same
      const note = "R$ 5 € é 🎁";
      assert.equal((await call("dsSet", { universeId: 77, store: "S", key: "P", value: { Coins: 2 }, attributes: { note } })).error, undefined);
      assert.match(sent[1]["roblox-entry-attributes"], /^[\x20-\x7e]+$/);
      assert.deepEqual(JSON.parse(sent[1]["roblox-entry-attributes"]), { note });

      busy = true;
      const readsBefore = reads;
      assert.match((await call("dsSet", { universeId: 77, store: "S", key: "P", value: { Coins: 3 } })).error, /another write is waiting for the user's answer/);
      assert.equal(reads, readsBefore, "refused before reading Roblox");
      busy = false;
    }, approve);

    const { revealHidden } = await import("../cloud/approve.js");
    assert.equal(revealHidden("a\u0000b‮c​d"), "a\\u{0000}b\\u{202E}c\\u{200B}d");

    let decrypts = 0;
    const counting: Dpapi = { protect: fakeDpapi.protect, unprotect: async (b) => { decrypts++; return fakeDpapi.unprotect(b); } };
    const v = new Vault(dataDir, counting);
    await v.set("0123456789abcdefWXYZ");
    const got = await Promise.all([v.get(), v.get(), v.get()]);
    assert.deepEqual(got, ["0123456789abcdefWXYZ", "0123456789abcdefWXYZ", "0123456789abcdefWXYZ"]);
    assert.equal(decrypts, 1, "one decrypt for three calls at once");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Review of 09/11/26, round 3: a key with a line break cannot fake a line, two writes at once
// read Roblox for one only, a configs publish always names the published keys the draft lacks
test("approval questions: a key's line break stays one line, two writes at once never both read Roblox, a publish names every published key the draft lacks", { timeout: 30000 }, async () => {
  const { changesForDialog } = await import("../cloud/http.js");
  const shown = changesForDialog({ ok: 1 }, { ok: 1, "x\n  Coins: 1 -> 2": 5 });
  assert.equal(shown.split("\n").length, 2, shown);
  assert.match(shown, /"x\\n  Coins: 1 -> 2": \(none\) -> 5/);

  const dataDir = scratch();
  try {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const web = fakeWeb(async (url) => {
      const repo = "/creator-configs-public-api/v1/configs/universes/77/repositories/InExperienceConfig";
      if (url.pathname === repo) return json({ entries: { A: 1, B: 2, C: 3, D: 4 }, version: 1 });
      if (url.pathname === `${repo}/draft`) return json({ entries: { A: 9 }, draftHash: "h" });
      if (url.pathname.endsWith("/datastore/entries/entry")) {
        reads++;
        await gate;
        return new Response("{}", { headers: { "roblox-entry-version": "v1" } });
      }
      return json({}, 404);
    });
    const asked: string[] = [];
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const call = (op: string, args: object) => new HubClient(port).post("/api/cloud", { op, args });
      const first = call("dsSet", { universeId: 77, store: "S", key: "P", value: { a: 1 } });
      await new Promise((r) => setTimeout(r, 100));
      const second = await call("dsSet", { universeId: 77, store: "S", key: "Q", value: { a: 2 } });
      assert.match(second.error, /another write is waiting/);
      assert.equal(reads, 1, "the second write never read Roblox");
      release();
      assert.match((await first).error, /did not approve dsSet/, "the first one reached the user (who said No here)");
      // The slot is free again once the first write ends
      assert.match((await call("dsSet", { universeId: 77, store: "S", key: "Q", value: { a: 2 } })).error, /did not approve dsSet/);

      await call("configPublish", { universeId: 77 });
      assert.match(asked.at(-1)!, /The draft lacks 3 published key\(s\).*REMOVES them: "B", "C", "D"/);
    }, async (q) => {
      asked.push(q.text);
      return false;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------
// The jobs of ~/.claude/scripts/roblox-cloud.mjs and Anime Astral's analytics-query.mjs and
// loc-check.mjs, now operations the hub runs (src/cloud/economy.ts, localization.ts,
// analytics.ts). Everything against a fake Roblox: a badge, a product and a pass can never be
// deleted and a badge past the quota costs Robux, so nothing here ever reaches the real one.

const UNIVERSE = "10771103861";

/** Roblox as the scripts met it: public games and badges APIs (no key), the rest with the key */
function fakeRoblox() {
  const state = {
    free: 3,
    owner: { type: "Group", name: "Taverna", id: 77 },
    badges: [{ id: 1, name: "Old", enabled: true, iconImageId: 10 }, { id: 2, name: "Older", enabled: false, iconImageId: 11 }],
    products: [{ productId: 31, name: "Bundle", priceInformation: { defaultPriceInRobux: 799 }, isForSale: true }, { productId: 32, name: "Coins", priceInformation: { defaultPriceInRobux: 50 }, isForSale: false }],
    passes: [{ gamePassId: 41, name: "VIP", priceInformation: { defaultPriceInRobux: 199 }, isForSale: true, iconAssetId: 5 }],
    entries: [] as any[],
    langs: { pt: true, de: true, ja: false } as Record<string, boolean>,
    /** loc PATCHes: answered 429 first this many times */
    locThrottle: 0,
    analyticsPolls: 0,
    /** A create whose answer is cut off after its headers */
    cutBody: false,
    /** The badge listing gives the same cursor on every page */
    loopCursor: false,
  };
  const writes: { what: string; fields: Record<string, string>; files: string[] }[] = [];
  const patches: any[] = [];
  const formFields = (body: FormData) => {
    const fields: Record<string, string> = {};
    const files: string[] = [];
    for (const [k, v] of body.entries()) {
      if (typeof v === "string") fields[k] = v;
      else files.push(`${k}:${(v as File).name}`);
    }
    return { fields, files };
  };
  const web = fakeWeb(async (url, init) => {
    const key = init.headers?.["x-api-key"];
    const method = init.method ?? "GET";
    if (url.host === "games.roblox.com" || url.host === "badges.roblox.com") {
      assert.equal(key, undefined, `the key never goes to the public ${url.host}`);
      if (url.host === "games.roblox.com") {
        const id = url.searchParams.get("universeIds");
        return json({ data: id === UNIVERSE || id === "666" ? [{ name: id === "666" ? "Other" : "PA Test", rootPlaceId: 138530444532741, creator: state.owner }] : [] });
      }
      if (url.pathname.endsWith("/free-badges-quota")) return new Response(String(state.free));
      if (url.pathname === `/v1/universes/${UNIVERSE}/badges`) {
        const page = url.searchParams.get("cursor") ? 1 : 0;
        return json({ data: [state.badges[page]], nextPageCursor: state.loopCursor || page === 0 ? "c2" : null });
      }
    }
    if (String(url.host) === "gameinternationalization.roblox.com" && url.pathname === `/v1/automatic-translation/games/${UNIVERSE}/quota`) {
      return json({ monthlyQuota: { previousRefreshDate: "2026-12-01T00:00:00Z", nextRefreshDate: "2027-01-01T00:00:00Z", remaining: 41000, capacity: 50000 }, bankQuota: { remaining: 1200, capacity: 5000 } });
    }
    assert.equal(url.host, "apis.roblox.com");
    if (url.pathname.includes("/666/")) return new Response(`{"message":"bad key ${KEY}"}`, { status: 403 });
    assert.equal(key, KEY, `${method} ${url.pathname} carries the key`);
    if (url.pathname === `/legacy-badges/v1/universes/${UNIVERSE}/badges` && method === "POST") {
      writes.push({ what: "badge", ...formFields(init.body) });
      return json({ id: 555, name: (init.body as FormData).get("name"), enabled: true, iconImageId: 0 });
    }
    if (url.pathname === "/legacy-publish/v1/badges/555/icon") {
      writes.push({ what: "badge icon", ...formFields(init.body) });
      return json({ targetId: 999 });
    }
    for (const [segment, list, field, base] of [["developer-products", state.products, "developerProducts", "/developer-products/v2"], ["game-passes", state.passes, "gamePasses", "/game-passes/v1"]] as const) {
      const root = `${base}/universes/${UNIVERSE}/${segment}`;
      if (url.pathname === `${root}/creator`) {
        const page = url.searchParams.get("pageToken") ? 1 : 0;
        return json({ [field]: list.slice(page, page + 1), nextPageToken: page === 0 && list.length > 1 ? "p2" : "" });
      }
      if (url.pathname.startsWith(`${root}/`) && url.pathname.endsWith("/creator")) return json(list[0]);
      if (url.pathname === root && method === "POST") {
        const form = formFields(init.body);
        writes.push({ what: `${segment} create`, ...form });
        if (state.cutBody) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); c.error(new Error("socket hang up")); } }), { status: 200 });
        const id = segment === "game-passes" ? { gamePassId: 42 } : { productId: 33 };
        return json({ ...id, name: form.fields.name, priceInformation: { defaultPriceInRobux: Number(form.fields.price) }, isForSale: form.fields.isForSale === "true" });
      }
      if (url.pathname.startsWith(`${root}/`) && method === "PATCH") {
        writes.push({ what: `${segment} update ${url.pathname.split("/").pop()}`, ...formFields(init.body) });
        return new Response("", { status: 200 });
      }
    }
    if (url.pathname === `/legacy-localization-tables/v1/autolocalization/games/${UNIVERSE}/autolocalizationtable`) {
      return json({ autoLocalizationTableId: "t1", sourceLanguage: "en", isAutolocalizationEnabled: true, isAutomaticEntriesSettingEnabled: false, isAutomaticEntriesDeletionEnabled: false, shouldUseLocalizationTable: true });
    }
    if (url.pathname === "/legacy-localization-tables/v1/localization-table/tables/t1/entries") {
      const start = Number(url.searchParams.get("cursor") ?? 0);
      return json({ data: state.entries.slice(start, start + 100), nextPageCursor: start + 100 < state.entries.length ? String(start + 100) : null });
    }
    if (url.pathname === "/legacy-localization-tables/v1/localization-table/tables/t1" && method === "PATCH") {
      if (state.locThrottle > 0) {
        state.locThrottle--;
        return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      }
      const body = JSON.parse(init.body);
      patches.push(body);
      for (const e of body.entries) {
        const i = state.entries.findIndex((x) => x.identifier.source === e.identifier.source);
        if (e.delete) state.entries.splice(i, 1);
        else if (i < 0) state.entries.push({ identifier: e.identifier, translations: e.translations });
      }
      return json({ failedEntriesAndTranslations: [] });
    }
    if (url.pathname === "/legacy-localization-tables/v1/localization-table/tables/t1/entries/translation-history") {
      const body = JSON.parse(init.body);
      return json({ entries: [{ history: body.locale === "pt" ? [{ translationText: "Sorte", translator: { agentType: "Automation" }, created: "2026-11-01" }] : [] }] });
    }
    const i18n = `/legacy-game-internationalization/v1/supported-languages/games/${UNIVERSE}`;
    if (url.pathname === `${i18n}/automatic-translation-status`) return json({ data: Object.entries(state.langs).map(([languageCode, on]) => ({ languageCode, isAutomaticTranslationEnabled: on })) });
    const lang = new RegExp(`^${i18n}/languages/([a-z-]+)/automatic-translation-status$`).exec(url.pathname);
    if (lang && method === "PATCH") {
      state.langs[lang[1]] = JSON.parse(init.body);
      patches.push({ lang: lang[1], on: state.langs[lang[1]] });
      return json({ isAutomaticTranslationEnabled: state.langs[lang[1]] });
    }
    if (url.pathname === `/analytics-query-api/v1/universes/${UNIVERSE}/metrics` && method === "POST") {
      patches.push({ analytics: JSON.parse(init.body) });
      return json({ done: false, path: `v1/universes/${UNIVERSE}/operations/q1` });
    }
    if (url.pathname === `/analytics-query-api/v1/universes/${UNIVERSE}/operations/q1`) {
      state.analyticsPolls++;
      return json(state.analyticsPolls < 2 ? { done: false, path: `v1/universes/${UNIVERSE}/operations/q1` } : { done: true, response: { values: [{ date: "2026-11-08", value: 1234 }] } });
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  return { state, web, writes, patches };
}

/** A real hub on the fake Roblox with the key in its environment; the CLI run against it */
async function cloudCli(dataDir: string, roblox: ReturnType<typeof fakeRoblox>, approve: (q: { title: string; text: string }) => Promise<boolean>, body: (run: (...argv: string[]) => Promise<{ code: number; out: string }>, client: HubClient) => Promise<void>) {
  await withCloudHub(dataDir, roblox.web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
    const client = new HubClient(port);
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await runControl(argv, {
        info: flavorInfo("dev"), client, out: (l) => out.push(l), err: (l) => out.push(l),
        confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {},
        roblox: { dataDir, fetch: roblox.web.fetch, env: {}, sleep: async () => {} },
      });
      const text = out.join("\n");
      assert.ok(!text.includes(KEY), `the key never shows: ${argv.join(" ")}`);
      return { code, out: text };
    };
    await body(run, client);
  }, approve);
}

test("badges: past the free quota nothing runs without --spend, the cost goes as expectedCost, the owner pays, a No or a quota that moved makes nothing", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    fs.writeFileSync(path.join(dataDir, "medal.png"), "png");
    const roblox = fakeRoblox();
    const asked: string[] = [];
    let answer: boolean | (() => boolean) = false;
    await cloudCli(dataDir, roblox, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return typeof answer === "function" ? answer() : answer;
    }, async (run, client) => {
      const u = (await client.post("/api/cloud", { op: "universe", args: { universeId: UNIVERSE } })).result;
      assert.deepEqual([u.name, u.rootPlaceId, u.creator.type, u.creator.name], ["PA Test", 138530444532741, "Group", "Taverna"]);
      assert.match((await run("badge", "quota", UNIVERSE)).out, /Free badges left today in universe 10771103861: 3 \(past them, 100 Robux each\)/);
      assert.equal((await run("badge", "list", UNIVERSE)).out, "1 | Old | enabled=true | icon 10\n2 | Older | enabled=false | icon 11", "both pages");

      (roblox.state as any).free = "";
      assert.match((await run("badge", "quota", UNIVERSE)).out, /the free badge quota of universe 10771103861 is not a number/, "an empty answer is not a spent quota");

      // Quota at 0: refused before any dialog, nothing sent
      roblox.state.free = 0;
      const broke = await run("badge", "create", UNIVERSE, "--name", "World 22");
      assert.equal(broke.code, 1);
      assert.match(broke.out, /No free badge is left today .* 100 Robux\. Pass --spend/);
      assert.equal(asked.length, 0, "no dialog");
      assert.equal(roblox.writes.length, 0, "nothing sent");
      // The hub itself refuses 100 Robux without spend, before its dialog, whoever calls it
      assert.match((await client.post("/api/cloud", { op: "badge.create", args: { universeId: UNIVERSE, name: "X", expectedCost: 100 } })).error, /needs spend/);
      assert.match((await client.post("/api/cloud", { op: "badge.create", args: { universeId: UNIVERSE, name: "X", expectedCost: 7, spend: true } })).error, /expectedCost must be 0/);
      assert.match((await client.post("/api/cloud", { op: "badge.create", args: { universeId: UNIVERSE, name: "X", expectedCost: 0, icon: path.join(dataDir, "nope.png") } })).error, /cannot read .*nope.png/);
      assert.match((await client.post("/api/cloud", { op: "product.create", args: { universeId: UNIVERSE, name: "X", price: 5, image: "relative.png" } })).error, /image must be an absolute path/);
      fs.writeFileSync(path.join(dataDir, "big.png"), "");
      fs.truncateSync(path.join(dataDir, "big.png"), 21 * 1024 * 1024);
      assert.match((await client.post("/api/cloud", { op: "badge.create", args: { universeId: UNIVERSE, name: "X", expectedCost: 0, icon: path.join(dataDir, "big.png") } })).error, /big\.png is 21 MB: an image here is at most 20 MB/);
      assert.equal(asked.length, 0, "a bad file never opens the dialog");
      roblox.state.loopCursor = true;
      assert.match((await run("badge", "list", UNIVERSE)).out, /the badges of universe 10771103861: Roblox gave the same page cursor twice, stopped/);
      roblox.state.loopCursor = false;

      // --spend: the dialog says the price and who pays; a No sends nothing
      const no = await run("badge", "create", UNIVERSE, "--name", "World 22", "--spend");
      assert.equal(no.code, 1);
      assert.match(no.out, /did not approve badge\.create.*nothing was changed/);
      assert.match(asked[0], /^Quack: create a badge for 100 Robux\nCreate the badge "World 22" in universe 10771103861 \("PA Test"\) \(no icon.*\nCost: 100 Robux, from the owner's funds.*\n\nA badge can never be deleted, only disabled\. Make it in the published game's universe/);
      assert.equal(roblox.writes.length, 0);
      answer = true;
      const paid = await run("badge", "create", UNIVERSE, "--name", "World 22", "--spend", "--description=-beat it");
      assert.equal(paid.code, 0, paid.out);
      assert.match(paid.out, /^Created badge 555 "World 22" in PA Test .*cost 100 Robux \(paid by group Taverna; 0 free before\)/);
      assert.deepEqual(roblox.writes[0].fields, { name: "World 22", description: "-beat it", paymentSourceType: "2", expectedCost: "100", isActive: "true" });

      // Free: expectedCost 0, the user owner pays nothing, the icon goes as `files`
      roblox.state.free = 2;
      roblox.state.owner = { type: "User", name: "Ender", id: 9 };
      const free = await run("badge", "create", UNIVERSE, "--name", "World 23", "--icon", "medal.png");
      assert.equal(free.code, 0, free.out);
      assert.match(asked.at(-1)!, /with the icon .*medal\.png\.\nCost: free/);
      assert.deepEqual([roblox.writes[1].fields.expectedCost, roblox.writes[1].fields.paymentSourceType, roblox.writes[1].files], ["0", "1", ["files:medal.png"]]);

      // The quota spent while the dialog was open: the free badge approved is not made for 100
      answer = () => {
        roblox.state.free = 0;
        return true;
      };
      roblox.state.free = 1;
      const moved = await run("badge", "create", UNIVERSE, "--name", "World 24");
      assert.equal(moved.code, 1);
      assert.match(moved.out, /the free badge quota changed since the dialog \(0 free now, so it would cost 100 Robux, not the 0 approved\): nothing was made/);
      assert.equal(roblox.writes.length, 2);

      answer = true;
      const icon = await run("badge", "icon", "555", "medal.png");
      assert.equal(icon.out, "Badge 555: icon image 999.");
      assert.deepEqual(roblox.writes[2].files, ["Files:medal.png"], "the icon endpoint takes Files");
      assert.match(asked.at(-1)!, /Replace the icon of badge 555 with .*medal\.png/);
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("products and passes: pages read through, create puts a product on sale and a pass where asked, update sends only what changes, a No or a wrong game makes nothing, a refusal names the permission", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    fs.writeFileSync(path.join(dataDir, "box.png"), "png");
    const roblox = fakeRoblox();
    const asked: string[] = [];
    let answer = false;
    await cloudCli(dataDir, roblox, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return answer;
    }, async (run, client) => {
      assert.equal((await run("product", "list", UNIVERSE)).out, "31 | Bundle | 799 R$ | forSale=true\n32 | Coins | 50 R$ | forSale=false");
      assert.equal((await run("gamepass", "list", UNIVERSE)).out, "41 | VIP | 199 R$ | forSale=true | icon=5");
      assert.equal(JSON.parse((await run("product", "get", UNIVERSE, "31")).out).productId, 31);

      const no = await run("product", "create", UNIVERSE, "--name", "Update 18 Bundle", "--price", "799", "--image", "box.png");
      assert.equal(no.code, 1);
      assert.equal(roblox.writes.length, 0, "a No never reaches Roblox");
      assert.match(asked[0], /^Quack: create a developer product\nCreate the developer product "Update 18 Bundle" in universe 10771103861 \("PA Test"\):\n  name "Update 18 Bundle"\n  price 799 Robux\n  on sale: players can buy it as soon as this runs\n  image .*box\.png\n\nA developer product can never be deleted, only taken off sale/);

      answer = true;
      const made = await run("product", "create", UNIVERSE, "--name", "Update 18 Bundle", "--price", "799", "--image", "box.png");
      assert.equal(made.code, 0, made.out);
      assert.match(made.out, /^Created developer product 33 \| Update 18 Bundle \| 799 R\$ \| forSale=true in PA Test\./);
      assert.deepEqual(roblox.writes[0], { what: "developer-products create", fields: { name: "Update 18 Bundle", price: "799", isForSale: "true" }, files: ["imageFile:box.png"] });
      assert.match((await run("product", "create", UNIVERSE, "--name", "X", "--price", "5", "--for-sale", "false")).out, /made on sale/);

      // A pass can start off sale; an update sends only what was given (never isForSale by itself)
      const pass = await run("gamepass", "create", UNIVERSE, "--name", "Big Queue", "--price", "199", "--for-sale", "false");
      assert.equal(pass.code, 0, pass.out);
      assert.equal(roblox.writes[1].fields.isForSale, "false");
      assert.match(asked.at(-1)!, /  off sale\n/);
      const update = await run("product", "update", UNIVERSE, "31", "--price", "899");
      assert.equal(update.out, "Updated developer product 31 in PA Test.");
      assert.deepEqual(roblox.writes[2], { what: "developer-products update 31", fields: { price: "899" }, files: [] });
      assert.match(asked.at(-1)!, /^Quack: change a developer product\nChange developer product 31 in universe 10771103861 \("PA Test"\):\n  price 899 Robux$/);
      assert.match((await run("gamepass", "update", UNIVERSE, "41")).out, /nothing to change/);

      // A price or a name the dialog cannot show right never reaches it
      const asks = asked.length;
      for (const price of [true, "", null, "12abc", -1]) {
        assert.match((await client.post("/api/cloud", { op: "product.create", args: { universeId: UNIVERSE, name: "X", price } })).error, /price (is required|must be a whole number)/, `price ${JSON.stringify(price)}`);
      }
      assert.match((await client.post("/api/cloud", { op: "product.update", args: { universeId: UNIVERSE, id: 31, name: "" } })).error, /name is required/);
      assert.equal(asked.length, asks);

      // An answer cut off after its headers is not a success: the product may exist
      roblox.state.cutBody = true;
      const cut = await run("product", "create", UNIVERSE, "--name", "Cut", "--price", "5");
      assert.equal(cut.code, 1);
      assert.match(cut.out, /the new developer product "Cut": Roblox's answer \(HTTP 200\) was cut off .*It may still have been done: read it back \(list\) before sending it again/);
      roblox.state.cutBody = false;

      // The dialog's game name is checked again before the write: a caller's claim is not trusted
      const before = roblox.writes.length;
      const lie = await client.post("/api/cloud", { op: "product.create", args: { universeId: UNIVERSE, universeName: "Anime Astral", name: "X", price: 5 } });
      assert.match(lie.error, /universe 10771103861 is "PA Test", not "Anime Astral" as the dialog said: nothing was changed/);
      assert.equal(roblox.writes.length, before);

      // A refusal names the permission and never shows the key it echoed
      const refused = await run("product", "list", "666");
      assert.equal(refused.code, 1);
      assert.match(refused.out, /Roblox refused the key \(HTTP 403.*It needs developer-product:read/);
      // The sentence ends whole (it ended "for the experience named" with no name until 16/12/26)
      assert.match(refused.out, /It needs developer-product:read, for this experience: the user adds it to the key in the Creator Hub \(Open Cloud, API Keys\)/);
      assert.doesNotMatch(refused.out, /experience named/);
      assert.match((await run("gamepass", "create", "666", "--name", "P", "--price", "1")).out, /It needs game-pass:write/);
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("loc: push adds only what the table lacks in batches of 50 and waits out a 429, delete and translate ask first, a file with problems never opens the dialog, dry runs ask nothing", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const roblox = fakeRoblox();
    roblox.state.entries = Array.from({ length: 130 }, (_, i) => ({ identifier: { key: "", context: "", source: `Have ${i}` }, translations: i < 100 ? [{ locale: "pt", translationText: "x" }] : [] }));
    const strings = [...Array.from({ length: 10 }, (_, i) => `Have ${i}`), ...Array.from({ length: 120 }, (_, i) => `New ${i}`), "123", "x".repeat(301), "New 0"];
    fs.writeFileSync(path.join(dataDir, "strings.json"), JSON.stringify(strings));
    const asked: string[] = [];
    let answer = true;
    await cloudCli(dataDir, roblox, async (q) => {
      asked.push(`${q.title}\n${q.text}`);
      return answer;
    }, async (run, client) => {
      assert.match((await run("loc", "info", UNIVERSE)).out, /^table t1 \| 130 entries of 10,000 \| 30 with no translation yet \| source en\n  auto-localization true/);
      assert.match((await run("loc", "info", UNIVERSE)).out, /\n {2}translation quota: 41,000 of 50,000 left this month \(refills 2027-01-01\), bank 1,200 of 5,000$/);

      const dry = await run("loc", "push", UNIVERSE, "strings.json", "--dry-run");
      assert.equal(dry.code, 0, dry.out);
      assert.match(dry.out, /^table read: 130 entries\n131 strings \| 10 already in the table \| 120 to add \| 1 over 300 characters \(skipped\)\n  too long: x{80} \(301\)\ntranslation quota: 41,000 of 50,000 left this month \(refills 2027-01-01\), bank 1,200 of 5,000: each string added spends one per language with automatic translation on$/);
      assert.equal(asked.length, 0, "a dry run asks nothing");

      answer = false;
      assert.equal((await run("loc", "push", UNIVERSE, "strings.json")).code, 1);
      assert.match(asked[0], /^Quack: add strings to a localization table\nAdd 120 English strings from .*strings\.json \(131 in the file\) to the localization table of universe 10771103861, with no translation\.\nRoblox's automatic translation then fills each language that has it on, spending/);
      assert.match(asked[0], /\nIts translation quota: 41,000 of 50,000 left this month \(refills 2027-01-01\), bank 1,200 of 5,000\.\n/, "the dialog shows the quota the push spends");
      assert.equal(roblox.patches.length, 0);

      answer = true;
      roblox.state.locThrottle = 1;
      const pushed = await run("loc", "push", UNIVERSE, "strings.json");
      assert.equal(pushed.code, 0, pushed.out);
      assert.match(pushed.out, /sent 120, failed 0 \| 130 entries before the push/);
      assert.deepEqual(roblox.patches.map((p) => p.entries.length), [50, 50, 20], "batches of 50; the 429 was waited out, not counted twice");
      assert.deepEqual(roblox.patches[0].entries[0], { identifier: { key: "", context: "", source: "New 0" }, translations: [] });
      assert.equal((await run("loc", "push", UNIVERSE, "strings.json")).out.split("\n").at(-1), "Nothing to add.");

      // Approved for N: a table that lost entries while the dialog was open is planned again
      answer = false;
      roblox.state.entries.splice(0, 5);
      const before = roblox.patches.length;
      const stale = await cloudOp(client, "loc.push", { universeId: UNIVERSE, file: path.join(dataDir, "strings.json"), expected: 0 });
      assert.match(stale, /did not approve/);
      answer = true;
      assert.match(await cloudOp(client, "loc.push", { universeId: UNIVERSE, file: path.join(dataDir, "strings.json"), expected: 0 }), /the table now lacks 5 of these strings, more than the 0 approved: nothing was sent/);
      assert.equal(roblox.patches.length, before);

      // Only strings: an object or a number in the file is not a source to publish
      fs.writeFileSync(path.join(dataDir, "nums.json"), JSON.stringify([1, "a", { b: 2 }]));
      assert.match((await run("loc", "push", UNIVERSE, "nums.json", "--dry-run")).out, /nums\.json must hold a JSON array of strings/);

      // Delete: dry run, then the dialog says there is no undo
      fs.writeFileSync(path.join(dataDir, "gone.json"), JSON.stringify(["New 1", "New 2", "Not there"]));
      assert.equal((await run("loc", "delete", UNIVERSE, "gone.json", "--dry-run")).out, "3 sources asked | 2 found in the table of 245");
      const deleted = await run("loc", "delete", UNIVERSE, "gone.json");
      assert.match(deleted.out, /deleted 2, failed 0/);
      assert.match(asked.at(-1)!, /^Quack: delete localization entries\nDelete 2 entries .*There is no undo/s);
      assert.deepEqual(roblox.patches.at(-1).entries, [{ identifier: { key: "", context: "", source: "New 1" }, delete: true }, { identifier: { key: "", context: "", source: "New 2" }, delete: true }]);
      // The game's name a dialog showed is checked before a localization write too
      const patchesBefore = roblox.patches.length;
      fs.writeFileSync(path.join(dataDir, "gone2.json"), JSON.stringify(["New 3"]));
      assert.match(await cloudOp(client, "loc.delete", { universeId: UNIVERSE, universeName: "Anime Astral", file: path.join(dataDir, "gone2.json"), expected: 1 }), /universe 10771103861 is "PA Test", not "Anime Astral" as the dialog said/);
      assert.equal(roblox.patches.length, patchesBefore);

      // Translate: the file is checked first; a problem stops it before any dialog
      fs.writeFileSync(path.join(dataDir, "bad.json"), JSON.stringify({ "Win {number1} <b>Gems</b> ! Codes: ASTRAL": { pt: "Ganhe {number2} <b>Gemas</b> ! Códigos: ASTRA", es: "" } }));
      const asks = asked.length;
      const bad = await run("loc", "translate", UNIVERSE, "bad.json", "--locales", "pt,es,fr");
      assert.equal(bad.code, 1);
      for (const problem of ["[fr]: missing", "[pt]: placeholders differ", "[pt]: redeem code ASTRAL changed", "[es]: empty"]) assert.ok(bad.out.includes(problem), `${problem} in\n${bad.out}`);
      assert.match(bad.out, /Nothing was sent: fix the file/);
      assert.equal(asked.length, asks, "no dialog for a bad file");
      assert.match(await cloudOp(client, "loc.translate", { universeId: UNIVERSE, file: path.join(dataDir, "bad.json") }), /problems in .*bad\.json, nothing was sent/, "the hub checks it too");
      assert.equal(asked.length, asks);
      assert.equal((await run("loc", "lint", "bad.json")).code, 1);
      // --unchecked passes content problems, never an entry Roblox cannot take
      fs.writeFileSync(path.join(dataDir, "broken.json"), JSON.stringify({ Luck: "Sorte" }));
      const broken = await run("loc", "translate", UNIVERSE, "broken.json", "--unchecked");
      assert.equal(broken.code, 1);
      assert.match(broken.out, /Luck: not an object of locale -> text[\s\S]*Nothing was sent: fix the file \(empty or malformed entries go nowhere/);
      assert.match(await cloudOp(client, "loc.translate", { universeId: UNIVERSE, file: path.join(dataDir, "broken.json"), unchecked: true }), /1 problems in .*broken\.json, nothing was sent/);
      assert.equal(asked.length, asks);

      fs.writeFileSync(path.join(dataDir, "good.json"), JSON.stringify({ "Luck": { pt: "Sorte", es: "Suerte" }, "<b>Rebirth</b> ": { pt: "<b>Renascer</b> " } }));
      assert.match((await run("loc", "lint", "good.json")).out, /^good\.json: 2 strings \| locales es, pt \| 3 translations \| 0 problems$/);
      const sent = await run("loc", "translate", UNIVERSE, "good.json");
      assert.equal(sent.code, 0, sent.out);
      assert.match(asked.at(-1)!, /Write 3 translations of 2 strings \(es, pt\).*Roblox's automatic translation never overwrites them/s);
      assert.deepEqual(roblox.patches.at(-1).entries[0], { identifier: { key: "", context: "", source: "Luck" }, translations: [{ locale: "pt", translationText: "Sorte" }, { locale: "es", translationText: "Suerte" }] });

      assert.equal((await run("loc", "check", UNIVERSE, "Luck", "--locales", "pt,es")).out, "pt: Sorte (Automation, 2026-11-01)\nes: no translation");
      assert.equal((await run("loc", "langs", UNIVERSE)).out, "on (2): pt, de\noff (1): ja");
      const asksBefore = asked.length;
      const langs = await run("loc", "langs", UNIVERSE, "de=off", "ja=on");
      assert.equal(langs.out, "de: automatic translation off\nja: automatic translation on\non (2): pt, ja\noff (1): de");
      assert.match(asked[asksBefore], /turn automatic translation ON for ja .*\n  turn automatic translation OFF for de \(the translations already made stay\)/);
      assert.match((await run("loc", "langs", UNIVERSE, "de")).out, /"de" is not code=on or code=off/);

      const dump = await run("loc", "dump", UNIVERSE, "dump.json");
      assert.match(dump.out, /^\d+ entries -> .*dump\.json$/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "dump.json"), "utf8")).length, roblox.state.entries.length);
      // A dump runs with no dialog: it never replaces a file that is there
      const again = await run("loc", "dump", UNIVERSE, "dump.json");
      assert.equal(again.code, 1);
      assert.match(again.out, /dump\.json already exists: the dump goes to a new file/);
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/** One named operation straight to the hub, as any local program could send it: its error */
async function cloudOp(client: HubClient, op: string, args: Record<string, unknown>): Promise<string> {
  const answer = await client.post("/api/cloud", { op, args });
  return String(answer.error ?? JSON.stringify(answer.result));
}

test("analytics: the default asks daily active users, a query still computing is asked again by its path, and the MCP tools reach every job with the key never shown", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const roblox = fakeRoblox();
    await cloudCli(dataDir, roblox, async () => false, async (run, client) => {
      const r = await run("analytics", UNIVERSE, "--json");
      assert.equal(r.code, 0, r.out);
      const answer = JSON.parse(r.out);
      assert.deepEqual(answer.result.response.values, [{ date: "2026-11-08", value: 1234 }]);
      assert.equal(roblox.patches[0].analytics.metric, "DailyActiveUsers");
      assert.equal(roblox.state.analyticsPolls, 2);
      assert.match((await run("analytics", UNIVERSE, "--kind", "events")).out, /--kind must be metrics or dimension-values/);
      assert.match((await run("analytics", UNIVERSE, "--body={nope")).out, /the query is not JSON/);

      // The MCP: each tool is the command of the same name; a write still waits for the dialog
      const input = new PassThrough();
      const output = new PassThrough();
      const answers = new Map<number, (m: any) => void>();
      let buffer = "";
      output.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
          const message = JSON.parse(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
          answers.get(message.id)?.(message);
        }
      });
      const done = serveMcp(input, output, { info: flavorInfo("dev"), client, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, fetch: roblox.web.fetch, env: {} } });
      let next = 1;
      const tool = (name: string, args: object): Promise<any> => {
        const id = next++;
        return new Promise((resolve) => {
          answers.set(id, (m) => resolve(m.result));
          input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
        });
      };
      const texts: string[] = [];
      const call = async (name: string, args: object) => {
        const result = await tool(name, args);
        texts.push(result.content[0].text);
        return result;
      };
      assert.match((await call("analytics_query", { universeId: UNIVERSE, query: { metric: "DailyActiveUsers", granularity: "None", startTime: "2026-11-01T00:00:00Z", endTime: "2026-11-08T00:00:00Z" } })).content[0].text, /"value": 1234/);
      assert.match((await call("badges", { action: "quota", universeId: UNIVERSE })).content[0].text, /Free badges left today/);
      const refused = await call("developer_products", { action: "create", universeId: UNIVERSE, name: "-dash", price: 5 });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /did not approve product\.create/);
      assert.equal(roblox.writes.length, 0);
      assert.match((await call("game_passes", { action: "list", universeId: UNIVERSE })).content[0].text, /41 \| VIP/);
      assert.match((await call("localization", { action: "langs", universeId: UNIVERSE })).content[0].text, /on \(2\): pt, de/);
      assert.match((await call("badges", { action: "list", universeId: "../1" })).content[0].text, /universeId must be a whole number/);
      for (const t of texts) assert.ok(!t.includes(KEY));
      input.end();
      await done;
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("play-sessions and session-logs: compare of the two newest versions from exact counts, one session's logs with its server's in the same time, a search sampled in at most 20 sessions, all through the hub", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    const SID = "7b1a1a3c-8f1d-4f0a-9c2b-6d5e4f3a2b1c";
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    // The shapes the live run read (08/12/26): job ids are lowercase GUIDs, clientUsedMemoryPercentage
    // is a fraction (1726 MB of 8125 MB was 0.2124)
    const jobOf = (i: number) => `32b0ecda-1f2e-4c3d-9a8b-0000000000${String(i).padStart(2, "0")}`;
    const sessionOf = (i: number, over: Record<string, unknown> = {}) => ({
      playSessionId: `${SID.slice(0, -2)}${String(i).padStart(2, "0")}`, universeId: UNIVERSE, placeId: "555", ...(noPlaceNames ? {} : { placeName: "Main" }), placeVersion: 121, jobId: jobOf(i),
      platform: "Phone", os: "Android", exitReason: "Ended", isActiveSession: false, startedTime: at(3_600_000 + i * 60_000), stoppedTime: at(1_800_000), durationMilliseconds: 600_000,
      minFps: 30 + i, clientUsedMemoryMegabytes: 1000 + i, clientUsedMemoryPercentage: 0.4, clientDeviceRamMegabytes: 3000, hasSessionLog: true, ...over,
    });
    const queries: any[] = [];
    const logReads: URL[] = [];
    let throttleAfter = Infinity;
    /** Session number -> how many more log reads of it answer 504 */
    const timeouts = new Map<number, number>();
    /** Session number -> how many more log reads of it get no answer at all (the connection fails) */
    const resets = new Map<number, number>();
    /** Crashed sessions with a log the search's query answers (25 when unset) */
    let crashedLogged: number | undefined;
    /** How the ended sessions' query of a search fails: a 429, or no answer at all (every try) */
    let endedFails: "429" | "network" | undefined;
    // Versions 130 to 132 count by the window's hours, per hour: a big game, where a day of ended sessions passes 10,000
    // (133 and 134: every count past the cap in any window, the worst case of a compare's requests)
    const perHour: Record<number, Record<string, number>> = { 130: { all: 2100, Crashed: 20, Ended: 2000 }, 131: { all: 320, Crashed: 3, Ended: 300 }, 132: { all: 21000, Crashed: 50, Ended: 20000 }, 133: { all: 90000, Crashed: 40000, Ended: 50000 }, 134: { all: 90000, Crashed: 40000, Ended: 50000 } };
    // Where the place's folder is: a folder of universe 999 (another experience), or of this one
    let stampedUniverse = "999";
    /** Session queries that answer 504 before the next one passes */
    let queryTimeouts = 0;
    /** Reads of the played places (a version given with its place needs none) */
    let placesReads = 0;
    /** Sessions answered with no placeName, as Roblox sent them live (08/12/26) */
    let noPlaceNames = false;
    /** Reads of the hub's /api/state */
    let stateReads = 0;
    /**
     * Client log times from a device clock 13 h ahead (live 08/12/26, session c8f976d6): one
     * session's whole log holds two such lines and one inside the session; in a search, session 3's line
     */
    let skewedLogs = false;
    // Versions 140 to 142: finished sessions spread over a 3-day window, one every `everyMs`, the
    // oldest 60% at 10 fps and the newer ones at 50 (the 500 newest alone would say 50)
    const H = 3_600_000;
    const pool = (v: number, everyMs: number, fromMs = now - 72 * H + 2 * H) => {
      const out: any[] = [];
      for (let t = fromMs, i = 0; t < now - 3 * H - 600_000; t += everyMs, i++) {
        out.push(sessionOf(1, { placeVersion: v, playSessionId: `${String(v).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`, startedTime: new Date(t).toISOString(), exitReason: i % 10 ? "Ended" : "Crashed" }));
      }
      out.forEach((s, i) => (s.minFps = i < out.length * 0.6 ? 10 : 50));
      return out;
    };
    /** Sessions of version v one every `everyMs` from `fromMs` to `toMs`, every tenth crashed unless `exit` says */
    const series = (v: number, everyMs: number, fromMs: number, toMs: number, exit?: (i: number) => string) => {
      const out: any[] = [];
      for (let t = fromMs, i = 0; t < toMs; t += everyMs, i++) {
        out.push(sessionOf(1, { placeVersion: v, playSessionId: `${String(v).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`, startedTime: new Date(t).toISOString(), exitReason: exit ? exit(i) : i % 10 ? "Ended" : "Crashed" }));
      }
      return out;
    };
    // v143: played only in the last 5 hours before the medians' end (its own span now, not 1 slice of 6).
    // The live round's shapes (08/12/26), with --days 7: v144 played only the last 24 hours before
    // the medians' end, every 10 s (v291); v146 only after it, every 2 s (v292, newer than the
    // settle time); v145 after it too, few enough for one answer to hold them all; v147 only
    // sessions still running before it; v148 the whole window
    const LATE144 = now - 27 * H + 7 * 60_000;
    const pools: Record<number, any[]> = {
      140: pool(140, 120_000), 141: pool(141, 30_000), 142: pool(142, 120_000), 143: pool(143, 120_000, now - 8 * H),
      144: series(144, 10_000, LATE144, now - 3 * H - 600_000),
      145: series(145, 60_000, now - 2 * H, now),
      146: series(146, 2_000, now - 2.5 * H, now),
      147: series(147, 300_000, now - 20 * H, now - 3 * H - 600_000, () => "Active"),
      148: series(148, 600_000, now - 7 * 24 * H + H, now - 3 * H - 600_000),
      // The live round 3 (09/12/26): v291 stopped getting sessions 3 h before the windows' end, its
      // ended count at the cap over its whole span (here, with --hours 12: played 11 h to 6 h ago,
      // every 0.4 s); v150 played on to now, few enough to stay under the cap
      149: series(149, 400, now - 11 * H, now - 6 * H),
      150: series(150, 10_000, now - 8 * H, now),
    };
    /** v142's median slice holding this moment answers 504 every time (the hub's retry too) */
    const FAIL142 = now - 40 * H;
    const web = fakeWeb(async (url, init) => {
      assert.equal(url.host, "apis.roblox.com");
      if (url.pathname === "/universes/v1/places/4242/universe") return json({ universeId: Number(stampedUniverse) });
      assert.equal(init.headers?.["x-api-key"], KEY);
      const sessions = `/universe-session-metadata-service/v1/universes/${UNIVERSE}`;
      if (url.pathname === `${sessions}/places`) placesReads++;
      if (url.pathname === `${sessions}/places`) return json({ places: [{ placeId: "555", placeName: "Main", versions: [121, 120, 119] }, { placeId: "777", placeName: "Lobby", versions: [9] }] });
      if (url.pathname === `${sessions}/play-sessions/query`) {
        // Roblox's upstream timing out once (the hub tries again); not recorded as a query
        if (queryTimeouts > 0) {
          queryTimeouts--;
          return new Response("upstream request timeout", { status: 504 });
        }
        const body = JSON.parse(init.body);
        queries.push(body);
        if (body.playSessionIds) return json({ playSessions: [sessionOf(0, { playSessionId: SID, exitReason: "Crashed" })], totalCount: 1 });
        if (body.hasSessionLog) {
          if (body.exitReasons?.[0] === "Ended" && endedFails === "429") return new Response('{"error":"Too many requests"}', { status: 429, headers: { "retry-after": "8" } });
          if (body.exitReasons?.[0] === "Ended" && endedFails === "network") throw new TypeError("fetch failed", { cause: new Error("other side closed") });
          const n = body.exitReasons?.[0] === "Crashed" && crashedLogged !== undefined ? crashedLogged : 25;
          return json({ playSessions: Array.from({ length: n }, (_, i) => sessionOf(i)), totalCount: body.platforms?.[0] === "Console" ? 10_000 : n });
        }
        const v = body.placeVersions?.[0];
        const exit = body.exitReasons?.length === 1 ? body.exitReasons[0] : undefined;
        if (pools[v]) {
          // As Roblox: the sessions of the exit reasons asked that started in [startTime, endTime)
          // (to now without an end), the 500 most recently started, counted up to 10,000
          const from = Date.parse(body.startTime);
          const to = body.endTime ? Date.parse(body.endTime) : Date.now();
          if (v === 142 && body.exitReasons?.length === 2 && from <= FAIL142 && FAIL142 < to && to - from < 20 * H) return new Response("upstream request timeout", { status: 504 });
          const exits: string[] | undefined = body.exitReasons;
          const inWindow = pools[v].filter((s) => Date.parse(s.startedTime) >= from && Date.parse(s.startedTime) < to && (!exits || exits.includes(s.exitReason)));
          return json({ playSessions: [...inWindow].reverse().slice(0, 500), totalCount: Math.min(10_000, inWindow.length) });
        }
        // The compare's median sample: finished sessions only, that started before endTime
        if (body.exitReasons?.length === 2) {
          // v131's sample spans 39 minutes, v132's is a single session
          if (v === 131) return json({ playSessions: [sessionOf(1, { placeVersion: v }), sessionOf(40, { placeVersion: v })], totalCount: 2 });
          if (v === 132) return json({ playSessions: [sessionOf(1, { placeVersion: v })], totalCount: 1 });
          return json({ playSessions: [sessionOf(1, { placeVersion: v, minFps: v === 120 ? 20 : 40 }), sessionOf(5, { placeVersion: v, exitReason: "Crashed", minFps: v === 120 ? 20 : 40 })], totalCount: 2 }, 200, { "x-ratelimit-remaining": "41" });
        }
        if (perHour[v]) {
          // The window's own hours: from startTime to endTime, or to now when it has none
          const hours = Math.round((((body.endTime ? Date.parse(body.endTime) : Date.now()) - Date.parse(body.startTime)) / 3_600_000) * 10) / 10;
          return json({ playSessions: [], totalCount: Math.min(10_000, Math.round(hours * perHour[v][exit ?? "all"])) });
        }
        const counts: Record<string, Record<string, number>> = { 120: { all: 1000, Crashed: 30, Ended: 970 }, 121: { all: 800, Crashed: 8, Ended: 792 } };
        if (body.platforms?.[0] === "Console") return json({ playSessions: [sessionOf(4, { platform: "Console" })], totalCount: 10_000 });
        if (body.platforms?.[0] === "VR") return json({ playSessions: [sessionOf(7, { platform: "VR" })], totalCount: 1 });
        const total = counts[v]?.[exit ?? "all"] ?? 0;
        return json({ playSessions: exit ? [sessionOf(3, { placeVersion: v, exitReason: exit, minFps: 12 })] : [sessionOf(1, { placeVersion: v, minFps: v === 120 ? 20 : 40 }), sessionOf(2, { placeVersion: v, exitReason: "Active", minFps: 1 })], totalCount: total }, 200, { "x-ratelimit-remaining": "48" });
      }
      const client = /^\/server-management\/v1\/universes\/\d+\/places\/555\/game-servers\/([^/]+)\/client-sessions\/([^/]+)\/logs$/.exec(url.pathname);
      if (client) {
        logReads.push(url);
        if (logReads.length > throttleAfter) return new Response('{"error":"Too many requests"}', { status: 429, headers: { "retry-after": "12", "x-ratelimit-limit": "100, 300;w=60, 100;w=60" } });
        const n = Number(client[2].slice(-2));
        const cut = resets.get(n) ?? 0;
        if (cut > 0) {
          resets.set(n, cut - 1);
          throw new TypeError("fetch failed", { cause: new Error("other side closed") });
        }
        const left = timeouts.get(n) ?? 0;
        if (left > 0) {
          timeouts.set(n, left - 1);
          return new Response("upstream request timeout", { status: 504 });
        }
        const searched = !!url.searchParams.get("Filter")?.includes("search");
        const hit = !searched || n % 3 === 0;
        const line = (msAgo: number, message: string) => ({ messageTimestampMs: at(msAgo), universeId: Number(UNIVERSE), placeId: "555", placeVersion: "121", sessionId: client[2], severity: 3, message, stackTrace: "", structuredStackTrace: null, skippedCount: 0, rateLimitedCount: 0 });
        if (skewedLogs && !searched) return json({ clientLogs: [line(-13 * H, "ahead one"), line(-13 * H + 1_000, "ahead two"), line(2_000_000, "inside the session")] });
        if (skewedLogs && n === 3) return json({ clientLogs: [line(-13 * H, "Players.Ender.PlayerScripts.Tutorial:58: attempt to index nil with 'Position'")] });
        // A real line: the universe id a number, the place version a string, a structured stack
        // (the live run saw none yet, so the mapping is shown with one)
        return json({ clientLogs: hit ? [{ messageTimestampMs: at(2_000_000), universeId: Number(UNIVERSE), placeId: "555", placeVersion: "121", sessionId: client[2], severity: 3, message: "Players.Ender.PlayerScripts.Tutorial:58: attempt to index nil with 'Position'", stackTrace: "", structuredStackTrace: [{ scriptPath: "Players.Ender.PlayerScripts.Tutorial", line: 58 }], skippedCount: 2, rateLimitedCount: 0 }] : [] }, 200, { "x-ratelimit-limit": "100, 300;w=60, 100;w=60" });
      }
      if (url.pathname === `/server-management/v1/universes/${UNIVERSE}/places/555/versions/121/game-servers/${jobOf(0)}/logs`) {
        return json({ gameServerLogs: [
          { messageTimestampMs: at(2_100_000), universeId: Number(UNIVERSE), placeId: "555", placeVersion: "121", severity: 3, message: "ServerScriptService.Shop:12: during the session", stackTrace: "", structuredStackTrace: null, skippedCount: 0, rateLimitedCount: 0 },
          { messageTimestampMs: at(10 * 3_600_000), universeId: Number(UNIVERSE), placeId: "555", placeVersion: "121", severity: 3, message: "ServerScriptService.Shop:99: hours before it", stackTrace: "", structuredStackTrace: null, skippedCount: 0, rateLimitedCount: 0 },
        ] });
      }
      // errors: one hash, with no path in its message and Roblox's CorePackages frame above the game's
      if (url.pathname === `/analytics-query-api/v1/universes/${UNIVERSE}/metrics`) return json({ done: true, response: { values: [{ breakdowns: [{ dimension: "MessageHash", value: "5150" }], dataPoints: [{ value: 7 }] }] } });
      if (url.pathname === `/universe-performance-raqi/v1/events/logging/universe/${UNIVERSE}/log-details`) {
        return json({ values: [{ id: "5150", logSource: "Client", message: "attempt to call a nil value", stacktrace: "CorePackages.Workspace.Packages._Workspace.Promise.Promise, line 9 - function run\nScript 'Players.Ender.PlayerScripts.Tutorial', Line 21 - function CloseMemo" }] });
      }
      throw new Error(`unexpected ${init.method ?? "GET"} ${url}`);
    });
    /** Places added to the hub's /api/state answer, as a registry holding them would give (no daemon started) */
    let registered: { placeId: string; name: string; folder: string }[] = [];
    /** The new-error alert's view of place 4242, as a hub registering it would answer */
    let alertView: unknown;
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const client = new (class extends HubClient {
        override async get(pathname: string, query: Record<string, string | number | undefined> = {}): Promise<any> {
          if (pathname === "/api/state") stateReads++;
          if (pathname === "/api/production-errors" && alertView && String(query.placeId) === "4242") return alertView;
          const state = await super.get(pathname, query);
          return pathname === "/api/state" && registered.length ? { ...state, places: [...(state.places ?? []), ...registered] } : state;
        }
      })(port);
      const run = async (...argv: string[]) => {
        const out: string[] = [];
        const at = argv.indexOf("--cwd");
        const cwd = at >= 0 ? argv.splice(at, 2)[1] : dataDir;
        const code = await runControl(argv, {
          info: flavorInfo("dev"), client, out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd, openUri: async () => {},
          roblox: { dataDir, fetch: web.fetch, env: {}, sleep: async () => {} },
        });
        const text = out.join("\n");
        assert.ok(!text.includes(KEY));
        return { code, out: text };
      };

      // compare latest: the most played place's two newest versions, three exact counts each, then
      // each one's finished sessions for the medians
      const compare = await run("play-sessions", "--universe", UNIVERSE, "--compare", "latest", "--days", "3", "--json");
      assert.equal(compare.code, 0, compare.out);
      const c = JSON.parse(compare.out);
      assert.equal(c.placeId, 555);
      assert.deepEqual(c.columns.map((x: any) => [x.version, x.total, x.exactCrashRate, x.medianMinFps]), [[120, 1000, 0.03, 20], [121, 800, 0.01, 40]]);
      assert.equal(queries.length, 20);
      for (const q of queries) assert.deepEqual(q.placeIds, [555], "a version is asked with its place");
      assert.deepEqual(queries.map((q) => `${q.placeVersions[0]}:${q.exitReasons?.join("+") ?? "all"}`), ["120:all", "120:Crashed", "120:Ended", "121:all", "121:Crashed", "121:Ended", "120:Crashed+Ended", "121:Crashed+Ended", ...Array(6).fill("120:Crashed+Ended"), ...Array(6).fill("121:Crashed+Ended")]);
      // Each version's span: one count of its finished sessions just after the window's start says
      // it was played from there, so its span is the whole window
      for (const q of queries.slice(6, 8)) assert.equal(q.startTime, queries[0].startTime, "a span count starts at the window's start");
      assert.ok(Date.parse(queries[6].endTime) - Date.parse(queries[6].startTime) < 0.05 * 7 * 24 * 3_600_000, "the first span count asks just after the window's start");
      // The medians' sessions: the same span for both here, cut in 6 slices that follow each other,
      // the last ending at least 3 hours ago (they had time to end)
      const slices120 = queries.slice(8, 14);
      const slices121 = queries.slice(14, 20);
      assert.equal(slices120[0].startTime, queries[0].startTime);
      for (let k = 0; k < 5; k++) assert.equal(slices120[k].endTime, slices120[k + 1].startTime, `slice ${k + 1} ends where slice ${k + 2} starts`);
      const lengths = slices120.map((q) => Date.parse(q.endTime) - Date.parse(q.startTime));
      assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1, `equal slices: ${lengths}`);
      assert.deepEqual(slices121.map((q) => [q.startTime, q.endTime]), slices120.map((q) => [q.startTime, q.endTime]), "both versions in the same slices");
      const medianEnd = slices120[5].endTime;
      assert.ok(Math.abs(Date.now() - Date.parse(medianEnd) - 3 * 3_600_000) < 60_000, `endTime ${medianEnd} is about 3 hours back`);
      assert.deepEqual(c.columns[0].medianSample.medianSlices, slices120.map((q) => ({ startTime: q.startTime, endTime: q.endTime })));
      assert.equal(c.medianSlices, undefined, "the slices are per version now");
      // The crash rate's counts end where the medians end too, each version in its own window
      for (const q of [queries[1], queries[2], queries[4], queries[5]]) assert.deepEqual([q.startTime, q.endTime], [queries[0].startTime, medianEnd], "the rate counts end with the medians");
      assert.equal(queries[0].endTime, undefined, "the sessions row counts to now");
      assert.deepEqual(c.rateWindows, [
        { version: 120, startTime: queries[0].startTime, endTime: medianEnd, narrowed: false },
        { version: 121, startTime: queries[0].startTime, endTime: medianEnd, narrowed: false },
      ], "nothing capped: both keep the whole window");
      assert.deepEqual([c.extraRequests, c.spanRequests, c.requests, c.retried], [0, 2, 21, undefined], "the played places, then 6 counts, a span count per version and 12 slices");
      // When the median sample's sessions started (session 5 started 4 minutes before session 1);
      // this fake answers the same two in every slice: the union holds each once
      assert.deepEqual(c.columns[0].medianSample, {
        span: { startTime: queries[0].startTime, endTime: medianEnd, how: "window", requests: 1 },
        medianSlices: slices120.map((q) => ({ startTime: q.startTime, endTime: q.endTime })),
        sessions: 2, slices: 6, slicesAnswered: 6, slicesWithSessions: 6, fullSlices: 0, failedSlices: [], oldestStartedTime: sessionOf(5).startedTime, newestStartedTime: sessionOf(1).startedTime,
      });
      assert.deepEqual(c.medianWindow, { startTime: queries[0].startTime, endTime: medianEnd, exitReasons: ["Crashed", "Ended"] });
      assert.deepEqual(c.limits, { "x-ratelimit-remaining": "41" }, "compare --json keeps the rate limit headers too");
      assert.equal(c.universeFrom, "given with --universe");
      const text = await run("play-sessions", "--universe", UNIVERSE, "--compare", "120,121");
      assert.match(text.out, /^Universe 10771103861 \(given with --universe\), place Main \(555\), sessions started since \d{4}-\d{2}-\d{2}:/);
      assert.match(text.out, /crashed \(exact\)\s+3\.0% \(30\/1,000\)\s+1\.0% \(8\/800\)/);
      assert.match(text.out, /rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, 6\.9 days\s+\d\d-\d\d \d\d:\d\d, 6\.9 days\n/);
      assert.match(text.out, /Each crash rate counts the sessions of its version that started in its rate window; both windows end \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, 3 h back/);
      assert.ok(!text.out.includes("windows differ"), "the same window: no note");
      // Each version says how many sessions and slices its medians come from, and their span; a
      // version with under 30 finished sessions gets a plain warning
      assert.match(text.out, /The medians are over each version's finished sessions \(crashed or ended\) that started \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC to \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, each version's from the span it was played in there \(its first finished session to the end\), asked in 6 equal slices \(Roblox answers at most 500 per slice, the most recently started in it\):\n  v120: span \d\d-\d\d \d\d:\d\d to \d\d-\d\d \d\d:\d\d UTC \(6\.9 days, the whole window\), in slices of 27\.5 h\n  v120: 2 sessions from 6 slices, started \d{4}-\d{2}-\d{2} \d{2}:\d{2} to \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(4 min\)\n  v120: only 2 finished sessions in all, under 30: its medians can move a lot with a few sessions\.\n  v121: span [^\n]+\n  v121: 2 sessions from 6 slices, started [^\n]+ \(4 min\)\n/);
      assert.ok(!text.out.includes("slices of different lengths"), "no note on spans");
      assert.match(text.out, /\n21 requests to Roblox \(2 of them to find where each version starts\)\.$/);
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--compare", "120,121", "--crashed")).out, /leave --crashed out/);

      // A big game: v130's ended sessions of the 21 hours to the windows' end pass 10,000, so v130's
      // window halves (10.5 h, 5.2 h, 2.6 h) asking only that count, then its crashed once in the
      // final window; v131 keeps its whole window (sharing v130's would leave it a tiny sample)
      queries.length = 0;
      const big = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--compare", "130,131", "--days", "1", "--json")).out);
      // The rate windows narrow after the span counts (one per version), inside each version's span
      assert.deepEqual(queries.slice(6, 12).map((q) => `${q.placeVersions[0]}:${q.exitReasons.join("+")}`), ["130:Crashed+Ended", "131:Crashed+Ended", "130:Ended", "130:Ended", "130:Ended", "130:Crashed"], "only v130 is asked again");
      assert.equal(queries.length, 24, "6 counts, 3 narrowing, 1 recount, a span count each, 2 x 6 slices");
      assert.equal(big.requests, 25, "the played places (to find the place), then 24 session queries");
      assert.equal(new Set(queries.slice(1, 12).filter((q) => q.exitReasons?.length === 1).map((q) => q.endTime)).size, 1, "every rate count ends at the same time");
      assert.equal(queries[11].startTime, big.rateWindows[0].startTime);
      assert.ok(Math.abs(Date.parse(big.rateWindows[0].endTime) - Date.parse(big.rateWindows[0].startTime) - 2.62 * 3_600_000) < 120_000, "v130 narrowed to about 2.6 hours");
      assert.deepEqual([big.rateWindows[0].narrowed, big.rateWindows[1].narrowed, big.rateWindows[1].startTime, big.extraRequests], [true, false, queries[0].startTime, 4]);
      assert.deepEqual(big.columns.map((x: any) => [x.exactCrashed, x.exactEnded]), [[52, 5200], [63, 6300]]);
      assert.equal(big.columns[0].exactCrashRate, 52 / 5252);
      assert.equal(big.medianWindow.startTime, queries[0].startTime, "the medians keep the window asked");
      const bigText = (await run("play-sessions", "--universe", UNIVERSE, "--compare", "130,131", "--days", "1")).out;
      assert.match(bigText, /rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, 2\.6 h\s+\d\d-\d\d \d\d:\d\d, 21 h\n/);
      assert.match(bigText, /\n  v130: 2 sessions from 6 slices, started [^\n]+ \(4 min\)\n[^\n]+\n  v131: span [^\n]+\n  v131: 2 sessions from 6 slices, started [^\n]+ \(39 min\)\n/);
      assert.ok(!bigText.includes("slices of different lengths"), "spans that differ get no note: each covers its window");
      assert.match(bigText, /The two windows differ: v130 had a count at Roblox's cap of 10,000, so its window was narrowed \(4 more requests\); v131 kept the whole window\./);
      // Still capped at the hour: no rate for that version, a note; the other keeps its window.
      // A window in hours shorter than 6: the medians and the rate windows stop half of it back
      queries.length = 0;
      const floor = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--compare", "132,131", "--hours", "2", "--json")).out);
      assert.equal(queries.length, 20, "6 counts, no narrowing below the hour, a span count each, 2 x 6 slices");
      assert.deepEqual(floor.columns.map((x: any) => x.exactCrashRate), [null, 3 / 303]);
      assert.match(floor.columns[0].crashRateNote, /still at Roblox's cap of 10,000 in the 1 h to \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
      assert.ok(Math.abs(Date.now() - Date.parse(floor.medianWindow.endTime) - 3_600_000) < 60_000, "a 2-hour window: the medians stop 1 hour back");
      const floorText = (await run("play-sessions", "--universe", UNIVERSE, "--compare", "132,131", "--hours", "2")).out;
      assert.match(floorText, /sessions started since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC:/, "a window in hours shows its time");
      assert.match(floorText, /\n  v132: 1 session from 6 slices, started \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\n  v132: only 1 finished session in all, under 30[^\n]+\n  v131: span [^\n]+\n  v131: 2 sessions from 6 slices, started [^\n]+ \(39 min\)\n/);
      assert.ok(!floorText.includes("slices of different lengths"), "a single session has no span to compare");
      assert.match(floorText, /v132: no exact crash rate, a count is still at Roblox's cap of 10,000 in the 1 h to/);
      // Every count of both versions capped over 31 days. Narrowing stops at its shared ceiling:
      // 36 session queries as the fake counted them, under 50 a minute (the code's worst case, with
      // one recount per version after the last narrowing step and the span search's whole ceiling,
      // is 49: MEDIAN_SLICES' comment)
      queries.length = 0;
      const flood = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--compare", "133,134", "--days", "31", "--json")).out);
      assert.equal(queries.length, 6 + 16 + 2 + 12, "6 counts, the 16 narrowing requests at most, a span count each, 2 x 6 slices");
      assert.equal(flood.requests, queries.length + 1, "and the played places: 37, under 50 a minute");
      assert.deepEqual(flood.columns.map((x: any) => x.exactCrashRate), [null, null]);
      for (const w of flood.rateWindows) assert.match(w.note, /narrowing stopped after 16 extra requests/);

      // The medians spread over the window: v140's oldest 60% ran at 10 fps, the newer ones at 50.
      // The 500 most recently started (one query, as before) were all at 50; the 6 slices read all
      queries.length = 0;
      const spread = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "140,141", "--days", "3", "--json")).out);
      const inMedianWindow = (v: number, w: { startTime: string; endTime: string }) => pools[v].filter((s) => Date.parse(s.startedTime) >= Date.parse(w.startTime) && Date.parse(s.startedTime) < Date.parse(w.endTime));
      assert.ok(inMedianWindow(140, spread.medianWindow).length > 1500, "v140 has far more than 500 finished sessions in the window");
      assert.equal(spread.columns[0].medianSample.sessions, inMedianWindow(140, spread.medianWindow).length, "every session of v140, each once");
      assert.equal(spread.columns[0].medianMinFps, 10, "the union of the slices, not the newest 500 (all at 50)");
      assert.deepEqual(spread.columns.map((x: any) => [x.medianSample.slicesAnswered, x.medianSample.slicesWithSessions, x.medianSample.fullSlices, x.medianSample.failedSlices.length]), [[6, 6, 0, 0], [6, 6, 6, 0]]);
      assert.equal(spread.columns[1].medianSample.sessions, 3000, "v141: every slice answered Roblox's 500");
      assert.ok(spread.spanRequests <= 2, `${spread.spanRequests} span counts`);
      assert.equal(spread.requests, 18 + spread.spanRequests, "6 counts, the span counts and 12 slices: the place was given");
      assert.equal(queries.length, spread.requests);
      const spreadText = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "140,141", "--days", "3")).out;
      assert.match(spreadText, /\n  v140: span [^\n]+ \(2\.9 days, the whole window\), in slices of 11\.5 h\n/);
      // One number format: 3,000 as 10,000+ is (live 08/12/26: "3000")
      assert.match(spreadText, /\n  v140: \d,\d{3} sessions from 6 slices, started [^\n]+ \(2\.\d days\)\n  v141: span [^\n]+\n  v141: 3,000 sessions from 6 slices, started [^\n]+\n  v141: 6 slices answered 500, Roblox's most: they cover only the sessions that started last in them\.\n/);
      assert.match(spreadText, /\n  medians over \(finished\)\s+\d,\d{3}\s+3,000\n/);
      assert.ok(!spreadText.includes("under 30"), "enough sessions: no warning");
      // A slice that still answers 504 after the hub's retry: said, counted, and the medians use the other five
      const failed = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "142,140", "--days", "3", "--json")).out);
      const third = failed.columns[0].medianSample.medianSlices[2];
      assert.deepEqual(failed.columns[0].medianSample.failedSlices, [{ slice: 3, startTime: third.startTime, endTime: third.endTime, status: 504 }]);
      assert.equal(failed.columns[0].medianSample.slicesAnswered, 5);
      assert.equal(failed.columns[0].medianSample.sessions, inMedianWindow(142, failed.medianWindow).length - inMedianWindow(142, third).length, "the medians cover the other slices");
      assert.equal(failed.columns[1].medianSample.failedSlices.length, 0);
      assert.deepEqual([failed.requests, failed.retried], [18 + failed.spanRequests, 1], "6 counts, the span counts and 12 slices, the failed one included, and its retry");
      const failedText = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "142,140", "--days", "3")).out;
      assert.match(failedText, /\n  v142: [\d,]+ sessions from 5 of 6 slices, started [^\n]+\n  v142: slice 3 of 6 \(\d\d-\d\d \d\d:\d\d to \d\d-\d\d \d\d:\d\d UTC\) not read: Roblox answered HTTP 504 twice \(tried again once\); the medians cover the other 5 slices\.\n/);
      assert.equal(failed.spanRequests, 0);
      assert.match(failedText, /\n18 requests to Roblox, and 1 more: the hub's retries/, "no span count: nothing said of one");
      // A version played only late in the window: its slices tile its own span, so all 6 hold
      // sessions (before: 1 of 6). Every one of its finished sessions fit in the counts' answers,
      // so its first one's start is exact, with no count
      const late = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "140,143", "--days", "3", "--json")).out);
      assert.deepEqual([late.columns[1].medianSample.slicesAnswered, late.columns[1].medianSample.slicesWithSessions, late.columns[1].medianSample.sessions], [6, 6, inMedianWindow(143, late.medianWindow).length]);
      assert.deepEqual(late.columns[1].medianSample.span, { startTime: pools[143][0].startedTime, endTime: late.medianWindow.endTime, how: "exact", requests: 0 });
      assert.equal(late.columns[1].medianSample.medianSlices[0].startTime, pools[143][0].startedTime, "the first slice starts at its first session");
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "140,143", "--days", "3")).out, /\n  v143: span \d\d-\d\d \d\d:\d\d to \d\d-\d\d \d\d:\d\d UTC \([\d.]+ h, from its first finished session\), in slices of \d+ min\n  v143: \d+ sessions from 6 slices, started /);

      // The live round's 2c (08/12/26): v291 played only in the last day of the 7, v292 only after
      // the medians' end. v144's span is found by counts (its finished sessions far over 500 per
      // answer) and its 6 slices cover that day; v146 is said to be newer than the settle time
      queries.length = 0;
      const live = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "144,146", "--days", "7", "--json")).out);
      const s144 = live.columns[0].medianSample;
      const endMs = Date.parse(live.medianWindow.endTime);
      assert.ok(Date.parse(s144.span.startTime) <= LATE144, "the span starts no later than v144's first session");
      assert.ok(LATE144 - Date.parse(s144.span.startTime) <= 0.04 * (endMs - Date.parse(s144.span.startTime)), `early by ${(LATE144 - Date.parse(s144.span.startTime)) / 60_000} min, within 4% of the span`);
      assert.ok(["search", "exact"].includes(s144.span.how), s144.span.how);
      assert.deepEqual([s144.slices, s144.slicesWithSessions, s144.fullSlices, s144.sessions], [6, 6, 6, 3000], "6 slices over its day, each answering 500 (before: 500 from 1 of 6, 5 minutes)");
      assert.ok(Date.parse(s144.newestStartedTime) - Date.parse(s144.oldestStartedTime) > 20 * H, "the sample spans the day, not minutes");
      assert.equal(s144.medianSlices[5].endTime, live.medianWindow.endTime);
      // v146: newer than the medians' end, proven by one count of any exit to that end; no slices asked
      const c146 = live.columns[1];
      assert.deepEqual([c146.medianSample.span, c146.medianSample.slices, c146.exactCrashRate], [null, 0, null]);
      assert.equal(c146.newer.firstStartedFrom, live.medianWindow.endTime, "its first session started after the end ...");
      assert.equal(c146.newer.firstStartedTo, pools[146].at(-500).startedTime, "... and no later than the oldest of the newest 500");
      assert.match(c146.crashRateNote, /^the version is newer than the windows' end \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, 3 h back\): its first session started [\d.]+ h to 3 h ago, and its numbers come once it has sessions that started more than 3 h ago$/);
      const q146 = queries.filter((q) => q.placeVersions[0] === 146);
      assert.deepEqual(q146.map((q) => [q.exitReasons?.join("+") ?? "all", q.endTime === undefined ? "now" : q.endTime === live.medianWindow.endTime ? "end" : "other"]), [["all", "now"], ["Crashed", "end"], ["Ended", "end"], ["all", "end"]], "its totals, its two counts and the one count that proves it newer");
      assert.ok(live.spanRequests <= 12, `${live.spanRequests} span counts, the newer one's included`);
      assert.equal(live.requests, 6 + live.spanRequests + 6, "6 counts, the span counts, and 6 slices for v144 only");
      assert.ok(live.requests + 1 < 50, "with the played places, under the session routes' 50 a minute");
      const liveText = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "144,146", "--days", "7")).out;
      assert.match(liveText, /\n  medians over \(finished\)\s+3,000\s+0\n/);
      // v146 has no session in its rate window: no start and length that promise one (live 08/12/26: "12-01 23:10, 6.9 days")
      assert.match(liveText, /\n  rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, [\d.]+ (h|days)\s+no session in it yet\n/);
      assert.deepEqual(live.rateWindows.map((w: any) => w.noSessionInWindow), [undefined, true]);
      assert.ok(liveText.endsWith(`\n${live.requests} requests to Roblox (${live.spanRequests} of them to find where each version starts).`), liveText);
      assert.match(liveText, /\nv146: no exact crash rate, the version is newer than the windows' end \([^)]+\): its first session started [\d.]+ h to 3 h ago, and its numbers come once it has sessions that started more than 3 h ago\.\n/);
      assert.ok(!liveText.includes("no session of this version has ended yet"), "the old sentence, wrong here: v292 had crashed sessions");
      assert.match(liveText, /\n  v144: span \d\d-\d\d \d\d:\d\d to \d\d-\d\d \d\d:\d\d UTC \([\d.]+ h, (its start found by \d+ counts, at most 4% early|from its first finished session)\), in slices of [\d.]+ h\n  v144: 3,000 sessions from 6 slices, started /);
      assert.match(liveText, /\n  v146: no finished session to measure: the version is newer than the medians' end, and its medians come once it has sessions that started more than 3 h ago\n/);
      // Newer, and one answer held all its sessions: its first session's start is exact, no count
      queries.length = 0;
      const fresh = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,145", "--days", "7", "--json")).out);
      assert.deepEqual(fresh.columns[1].newer, { firstStartedFrom: pools[145][0].startedTime, firstStartedTo: pools[145][0].startedTime });
      assert.match(fresh.columns[1].crashRateNote, /its first session started 2 h ago, and its numbers come/);
      assert.deepEqual([fresh.columns[0].medianSample.span.how, fresh.spanRequests], ["window", 0], "v148 played the whole window: known from the counts' answers, no count");
      assert.equal(queries.filter((q) => q.placeVersions[0] === 145).length, 3, "v145: its totals and two counts, nothing more");
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,145", "--days", "7")).out, /\n  rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, 6\.9 days\s+no session in it yet\n[^]*\n\d+ requests to Roblox\.$/, "no span count: nothing said of one");
      // One span count, the one that proves v146 newer: singular
      const oneSpan = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,146", "--days", "7", "--json")).out);
      assert.equal(oneSpan.spanRequests, 1);
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,146", "--days", "7")).out, /\n\d+ requests to Roblox \(1 of them to find where each version starts\)\.$/);
      // The live shape: one version narrowed at the cap, the other newer than the end. The newer
      // one is not said to have kept a whole window it has no session in
      const narrowedNewer = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "130,146", "--days", "1")).out;
      assert.match(narrowedNewer, /\n  rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, 2\.6 h\s+no session in it yet\n/);
      assert.match(narrowedNewer, /\nv130 had a count at Roblox's cap of 10,000, so its window was narrowed \(4 more requests\)\.\n/);
      assert.ok(!narrowedNewer.includes("kept the whole window") && !narrowedNewer.includes("windows differ"), narrowedNewer);
      assert.match(narrowedNewer, /\nv146: no exact crash rate, the version is newer than the windows' end/, "the newer sentence stays");
      // Sessions before the end, none ended yet: not newer, and said so
      const running = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,147", "--days", "7", "--json")).out);
      assert.equal(running.columns[1].newer, undefined);
      assert.match(running.columns[1].crashRateNote, /^none of its sessions that started before \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC has ended yet$/);
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "148,147", "--days", "7")).out, /\n  v147: no finished session that started in the window, so no span to ask\n/);
      // Live round 3 (09/12/26): v291 stopped getting sessions hours before the windows' end and
      // its ended count was at the cap over the whole window. Halving toward the shared end landed
      // past its last session: "- (0/0)", a 2.6 h window shown as measured, and "no session of this
      // version has ended yet" beside 3,000 finished sessions. Its window now stays inside its span,
      // ending at its newest finished session, and holds sessions of it
      queries.length = 0;
      const stopped = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "149,150", "--hours", "12", "--json")).out);
      const [c149, c150] = stopped.columns;
      const [w149, w150] = stopped.rateWindows;
      const finishedIn = (v: number, w: { startTime: string; endTime: string }) => pools[v].filter((s) => Date.parse(s.startedTime) >= Date.parse(w.startTime) && Date.parse(s.startedTime) < Date.parse(w.endTime));
      const last149 = Date.parse(pools[149].at(-1).startedTime);
      assert.ok(finishedIn(149, w149).length > 0, `v149's rate window ${w149.startTime} to ${w149.endTime} holds sessions of it`);
      assert.deepEqual([c149.exactCrashed, c149.exactEnded], [finishedIn(149, w149).filter((s) => s.exitReason === "Crashed").length, finishedIn(149, w149).filter((s) => s.exitReason === "Ended").length], "the counts are those of the window shown");
      assert.ok(c149.exactCrashRate !== null && Math.abs(c149.exactCrashRate - 0.1) < 0.001, `a real rate: ${c149.exactCrashRate}`);
      assert.equal(c149.crashRateNote, undefined);
      assert.equal(Date.parse(w149.endTime), last149 + 1, "its window ends at its newest finished session");
      assert.equal(w149.newestStartedTime, pools[149].at(-1).startedTime);
      assert.ok(Date.parse(w149.startTime) >= Date.parse(c149.medianSample.span.startTime), "and starts inside its span");
      assert.ok(Date.parse(w149.endTime) - Date.parse(w149.startTime) >= 3_600_000, "never under an hour");
      assert.equal(w149.narrowed, true);
      // v150 played to now and was never capped: its window is the whole one, as before
      assert.deepEqual(w150, { version: 150, startTime: stopped.medianWindow.startTime, endTime: stopped.medianWindow.endTime, narrowed: false });
      assert.equal(c150.exactCrashRate, finishedIn(150, w150).filter((s) => s.exitReason === "Crashed").length / finishedIn(150, w150).length);
      assert.ok(stopped.requests < 50, `${stopped.requests} requests`);
      const stoppedText = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "149,150", "--hours", "12")).out;
      assert.ok(!stoppedText.includes("(0/0)") && !stoppedText.includes("has ended yet"), stoppedText);
      assert.match(stoppedText, /\n  crashed \(exact\)\s+10\.0% \([\d,]+\/[\d,]+\)\s+[\d.]+% \([\d,]+\/[\d,]+\)\n/);
      assert.match(stoppedText, /\n  rate window from \(UTC\)\s+\d\d-\d\d \d\d:\d\d, 1 h\s+\d\d-\d\d \d\d:\d\d, 9 h\n/);
      assert.match(stoppedText, /\nEach crash rate counts the sessions of its version that started in its rate window; v150's ends \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, 3 h back, so those sessions had time to end; v149's ends at its newest finished session, started \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, 6 h back: no finished session of it started from then to the windows' end, \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.\n/);
      assert.match(stoppedText, /\nThe two windows differ: v149 had a count at Roblox's cap of 10,000, so its window was narrowed \(\d+ more requests\); v150 kept the whole window\.\n/);
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--days", "2", "--hours", "3")).out, /give --days or --hours, not both/);

      // the plain list: the latest version's crashes, a row per version, the sessions one per line
      const plain = await run("play-sessions", "--universe", UNIVERSE, "--version", "latest", "--crashed");
      assert.equal(plain.code, 0, plain.out);
      const asked = queries[queries.length - 1];
      assert.deepEqual([asked.placeIds, asked.placeVersions, asked.exitReasons], [[555], [121], ["Crashed"]]);
      assert.match(plain.out, /^8 sessions match in universe 10771103861 \(given with --universe\) in place Main \(555\) version 121 since \d{4}-\d{2}-\d{2}; Roblox answered 1, started \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.\n/);
      assert.match(plain.out, /\nBy place and version \(over that one session; /);
      assert.match(plain.out, /\nThe one worth reading first \(crashed/);
      assert.ok(!/over those 1\b|The 1 worth|the 1 most recently/.test(plain.out), plain.out);
      // Two sessions answered, one shown: plural for the answer, singular for the one shown
      const oneShown = (await run("play-sessions", "--universe", UNIVERSE, "--version", "121", "--limit", "1")).out;
      assert.match(oneShown, /Roblox answered the 2 most recently started \(started [^)]+ to [^)]+\)\.\n/);
      assert.match(oneShown, /\nBy place and version \(over those 2; /);
      assert.match(oneShown, /\nThe one worth reading first \(crashed/);
      // A version given with its place (--in-place) reads no played places; the name comes from
      // the sessions answered, and a place none of them names keeps its id
      placesReads = 0;
      const named = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--version", "121")).out;
      assert.equal(placesReads, 0, "no extra request for the name");
      assert.match(named, /\) in place Main \(555\) version 121 since/);
      const unnamed = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "777", "--version", "9")).out;
      assert.match(unnamed, /\) in place 777 version 9 since/, "the sessions are of place 555: no name taken from them");
      const comparedNamed = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--compare", "120,121")).out;
      assert.match(comparedNamed, /^Universe 10771103861 \(given with --universe\), place Main \(555\), sessions started since/);
      assert.match(comparedNamed, /\n20 requests to Roblox \(2 of them to find where each version starts\)\.$/, "the 20 session queries, no played places");
      const searchedNamed = (await run("session-logs", "--universe", UNIVERSE, "--in-place", "555", "--version", "121", "--search", "Position")).out;
      assert.match(searchedNamed, /^Universe 10771103861 \(given with --universe\), place Main \(555\) version 121, sessions with a log started since/);
      assert.equal(placesReads, 0, "none of the three read the played places");
      logReads.length = 0;
      // --crashed: every row would say 100% crashed, so the column is left out and the header says why
      assert.match(plain.out, /no crash rate: the query asks only crashed sessions\):\n  place version\s+sessions\s+finished\s+min fps/);
      assert.match(plain.out, /\n  Main \(555\) v121\s+1\s+1\s+12\s+1,003\s+10 min\n/, "each row names its place, its memory as every number (1,003)");
      assert.ok(!plain.out.includes("100.0%"));
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--version", "121")).out, /\s+crashed\s+min fps/, "without --crashed the column is there");
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--platform", "VR")).out, /^1 session matches in universe/);
      // A query Roblox answered only on the hub's retry: said in the list and in the compare
      queryTimeouts = 1;
      assert.equal(JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--version", "121", "--json")).out).retried, 1);
      queryTimeouts = 1;
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--version", "121")).out, /\n\(1 request passed only on the hub's retry, after Roblox answered HTTP 502, 503 or 504 or the connection failed\.\)\n/);
      queryTimeouts = 1;
      queries.length = 0;
      const retriedCompare = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--compare", "120,121", "--json")).out);
      assert.deepEqual([retriedCompare.requests, retriedCompare.retried, queries.length], [21, 1, 20], "21 asked (the places and 20 queries), one of them twice");
      queryTimeouts = 1;
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--compare", "120,121")).out, /\n21 requests to Roblox \(2 of them to find where each version starts\), and 1 more: the hub's retries after an HTTP 502, 503 or 504 or a failed connection\.$/);
      assert.equal(queryTimeouts, 0);
      // The memory share is a fraction: 0.4 is 40%; MB in the same number format as the counts
      assert.match(plain.out, /v121  Phone\/Android  Crashed  10 min  min fps 12  mem 1,003 MB \(40% of 3,000 MB\)/);
      const json1 = JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--version", "121", "--json")).out);
      assert.deepEqual(json1.limits, { "x-ratelimit-remaining": "48" }, "the rate limit headers Roblox sent come back");
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--platform", "Console")).out, /^10,000\+ sessions match in universe 10771103861 \(given with --universe\), every place, since/, "the cap is not a count");

      // one session: its client log mapped to a script, its server's lines of that time only
      const one = await run("session-logs", SID, "--universe", UNIVERSE, "--server");
      assert.equal(one.code, 0, one.out);
      assert.match(one.out, /^Universe 10771103861 \(given with --universe\), place Main \(555\), job 32b0ecda-/);
      assert.match(one.out, /\(Errors are not mapped to files: .+ is not inside a synced place's folder\.\)/);
      assert.match(one.out, /Client log \(warnings and errors, newest first\): 1 line\n/);
      assert.match(one.out, /\nServer log of job [^\n]+ in the session's time: 1 line\n/);
      assert.match(one.out, /error\s+Players\.Ender\.PlayerScripts\.Tutorial:58\s+attempt to index nil with 'Position'\s+\(x3\)/);
      assert.match(one.out, /during the session/);
      assert.ok(!one.out.includes("hours before it"), "a server line from before the session is left out");
      assert.equal(new URL(logReads[0]).searchParams.get("Filter"), "severity in [2, 3]");

      // a search over sessions: 25 match, 20 are read, one request each
      logReads.length = 0;
      queries.length = 0;
      assert.match((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--limit", "25")).out, /--limit is at most 20/);
      const sampled = await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--crashed");
      assert.equal(sampled.code, 0, sampled.out);
      assert.equal(logReads.length, 20, "the sample stops at 20 sessions");
      assert.deepEqual([queries[0].hasSessionLog, queries[0].exitReasons], [true, ["Crashed"]]);
      assert.equal(logReads[0].searchParams.get("MaxPageSize"), "1");
      assert.match(sampled.out, /^Universe 10771103861 \(given with --universe\), every place, sessions with a log started since/);
      assert.match(sampled.out, /"Position" is in the log of 7 of the 20 sessions read \(the 20 most recently started of 25 matching with a log/);
      // Roblox's upstream timing out: one 504 is read on the hub's retry; a session that answers 504
      // twice is counted as not read and the sample goes on
      logReads.length = 0;
      timeouts.set(3, 1);
      timeouts.set(6, 2);
      const flaky = await run("session-logs", "--universe", UNIVERSE, "--search", "Position");
      assert.equal(flaky.code, 0, flaky.out);
      assert.equal(logReads.length, 22, "20 sessions, and one retry each for sessions 3 and 6");
      assert.match(flaky.out, /"Position" is in the log of 6 of the 19 sessions read/, "session 3 read on its retry, session 6 not read");
      assert.match(flaky.out, /\n1 more not read: Roblox answered HTTP 504 twice \(tried again once\): the count covers the 19 read only\.\n/);
      // The ended sessions were never asked (the 20 tried were all crashed): the sentence names only
      // the crashed group, and why the ended one was not read (live 08/12/26 said "then ended ones")
      assert.match(flaky.out, /\(the newest crashed sessions first: 19 of 25 crashed with a log; the ended ones were not read: the budget of 20 logs went to crashed ones\)\.\n/);
      assert.ok(!flaky.out.includes("then ended ones"), flaky.out);
      assert.match(flaky.out, /\n\(1 request passed only on the hub's retry, after Roblox answered HTTP 502, 503 or 504 or the connection failed\.\)/, "a retry is visible");
      timeouts.set(3, 1);
      const flakyJson = JSON.parse((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--json")).out);
      assert.deepEqual([flakyJson.read, flakyJson.notRead, flakyJson.retried], [20, [], 1], "session 3 on its retry, counted; session 6's timeouts passed");
      assert.deepEqual([flakyJson.matching, flakyJson.matchingAtLeast, flakyJson.groups.map((g: any) => g.exit)], [25, true, ["Crashed"]], "the ended ones never asked: 25 is a floor");
      const crashedOnly = JSON.parse((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--crashed", "--json")).out);
      assert.deepEqual([crashedOnly.matching, crashedOnly.matchingAtLeast], [25, undefined], "--crashed asks one group: its count is the whole");
      // A group's count at Roblox's 10,000 cap: the sum is a floor, and the JSON says so
      const capped = JSON.parse((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--platform", "Console", "--json")).out);
      assert.deepEqual([capped.matching, capped.matchingAtLeast], [10_000, true]);
      // One session's log answered on the retry: said in its answer too
      timeouts.set(0, 1);
      const retriedOne = await run("session-logs", SID.slice(0, -2) + "00", "--universe", UNIVERSE);
      assert.match(retriedOne.out, /\(1 request passed only on the hub's retry/);
      // Roblox's rate limit midway: what was read is reported, never an error, with the wait Roblox asked
      logReads.length = 0;
      throttleAfter = 5;
      const limited = await run("session-logs", "--universe", UNIVERSE, "--search", "Position");
      assert.equal(limited.code, 0, limited.out);
      assert.match(limited.out, /of the 5 sessions read/);
      assert.match(limited.out, /rate limit stopped the reading after 5 sessions \(Roblox asked to wait 12 s\)/);
      assert.equal(logReads.length, 6, "a 429 is not tried again");
      // A count of one reads as one
      logReads.length = 0;
      throttleAfter = 1;
      assert.match((await run("session-logs", "--universe", UNIVERSE, "--search", "Position")).out, /rate limit stopped the reading after 1 session \(Roblox asked/);
      throttleAfter = Infinity;
      // Without --crashed: crashed sessions first (the alert's example search, the same function)
      queries.length = 0;
      const single = (await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--limit", "1")).out;
      // One session read: "the one session read", never "1 of the 1 session read" (live 08/12/26)
      assert.match(single, /"Position" is in the log of the one session read \(the newest crashed sessions first: 1 of 25 crashed with a log; the ended ones were not read: the budget of 1 log went to crashed ones\)\./);
      assert.deepEqual(queries.map((q) => q.exitReasons), [["Crashed"]], "the one asked was read among the crashed: no ended query");
      // Both groups read: both named, with their counts
      crashedLogged = 3;
      const both = (await run("session-logs", "--universe", UNIVERSE, "--search", "Position")).out;
      assert.match(both, /"Position" is in the log of 7 of the 20 sessions read \(crashed sessions first, then ended ones, the newest of each first: 3 of 3 crashed, 17 of 25 ended with a log\)\./);
      // The ended sessions' query refused by the rate limit: the crashed results are kept and said
      endedFails = "429";
      const endedLimited = await run("session-logs", "--universe", UNIVERSE, "--search", "Position");
      assert.equal(endedLimited.code, 0, endedLimited.out);
      assert.match(endedLimited.out, /"Position" is in the log of 1 of the 3 sessions read \(the newest crashed sessions first: 3 of 3 crashed with a log; the ended ones could not be asked \(Roblox's rate limit, HTTP 429\)\)\./);
      const endedLimitedJson = JSON.parse((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--json")).out);
      assert.deepEqual([endedLimitedJson.read, endedLimitedJson.unasked.exit, endedLimitedJson.unasked.status, endedLimitedJson.stopped], [3, "Ended", 429, "Roblox's rate limit stopped the reading after 3 sessions (Roblox asked to wait 8 s)"]);
      // ... or with no answer at all, after the hub's one retry
      endedFails = "network";
      const endedCut = await run("session-logs", "--universe", UNIVERSE, "--search", "Position");
      assert.equal(endedCut.code, 0, endedCut.out);
      assert.match(endedCut.out, /\(the newest crashed sessions first: 3 of 3 crashed with a log; the ended ones could not be asked \(the connection to Roblox failed\)\)\./);
      endedFails = undefined;
      crashedLogged = undefined;
      // A connection that fails in the middle of the search (live 08/12/26: ECONNRESET, "other side
      // closed", twice in three runs, each losing every log read): session 6 once (read on the
      // hub's retry), session 9 twice (not read); the search goes on and keeps what it read
      logReads.length = 0;
      resets.set(6, 1);
      resets.set(9, 2);
      const cut = await run("session-logs", "--universe", UNIVERSE, "--search", "Position");
      assert.equal(cut.code, 0, cut.out);
      assert.match(cut.out, /"Position" is in the log of 6 of the 19 sessions read/);
      assert.match(cut.out, /\n1 more not read: the connection to Roblox failed twice \(tried again once\): the count covers the 19 read only\.\n/);
      assert.match(cut.out, /\n\(1 request passed only on the hub's retry, after Roblox answered HTTP 502, 503 or 504 or the connection failed\.\)/);
      assert.equal(logReads.length, 22, "20 sessions, and one retry each for sessions 6 and 9");
      resets.set(9, 2);
      const cutJson = JSON.parse((await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--json")).out);
      assert.deepEqual(cutJson.notRead, [{ sessionId: sessionOf(9).playSessionId, network: "failed" }]);
      assert.equal(resets.get(9), 0);

      // Roblox sent no placeName: a place this hub registers is named by its registry, with no request
      // to Roblox; one it does not register keeps its id
      registered = [{ placeId: "777", name: "Lobby Registered", folder: path.join(dataDir, "lobby") }];
      placesReads = 0;
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "777", "--version", "9")).out, /\) in place Lobby Registered \(777\) version 9 since/);
      assert.match((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "777", "--compare", "8,9")).out, /^Universe 10771103861 \(given with --universe\), place Lobby Registered \(777\), sessions started since/);
      assert.match((await run("session-logs", "--universe", UNIVERSE, "--in-place", "777", "--version", "9", "--search", "Position")).out, /^Universe 10771103861 \(given with --universe\), place Lobby Registered \(777\) version 9, sessions with a log/);
      assert.equal(placesReads, 0, "the name came from the hub's registry, not from Roblox");
      registered = [];

      // Roblox sent no placeName at all: the plain list's rows and the one-session header take the
      // registry's name too, with one /api/state read more than when Roblox names the place
      registered = [{ placeId: "555", name: "Main Registered", folder: path.join(dataDir, "main") }];
      stateReads = 0;
      const withNames = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--version", "121")).out;
      const namedReads = stateReads;
      assert.match(withNames, /\n  Main \(555\) v121 /, "Roblox's name first");
      noPlaceNames = true;
      stateReads = 0;
      const noNames = (await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--version", "121")).out;
      assert.match(noNames, /\) in place Main Registered \(555\) version 121 since/);
      assert.match(noNames, /\n  Main Registered \(555\) v121 /, "the row names its place from the registry");
      assert.equal(stateReads - namedReads, 1, "one /api/state read for the header and every row");
      assert.equal(JSON.parse((await run("play-sessions", "--universe", UNIVERSE, "--in-place", "555", "--version", "121", "--json")).out).byVersion[0].placeName, "Main Registered");
      const everyPlace = (await run("play-sessions", "--universe", UNIVERSE)).out;
      assert.match(everyPlace, /\n  Main Registered \(555\) v\? /, "every place: the rows are named from the registry too");
      const oneSession = (await run("session-logs", SID, "--universe", UNIVERSE)).out;
      assert.match(oneSession, /^Universe 10771103861 \(given with --universe\), place Main Registered \(555\), job /);
      noPlaceNames = false;
      registered = [];

      // A device clock 13 h ahead: the lines outside the session print their date, with one note
      // for the log; the line inside prints its time only
      skewedLogs = true;
      const skewed = (await run("session-logs", SID, "--universe", UNIVERSE)).out;
      assert.match(skewed, /\nClient log \(warnings and errors, newest first\): 3 lines\n  \(These line times come from the player's device clock, about 13.5 h ahead of the session's: a line outside the session shows its date\.\)\n  \d{4}-\d\d-\d\d \d\d:\d\d:\d\d  error +\(no script\)  ahead one\n  \d{4}-\d\d-\d\d \d\d:\d\d:\d\d  error +\(no script\)  ahead two\n  \d\d:\d\d:\d\d  error +\(no script\)  inside the session$/);
      assert.equal(skewed.split("device clock").length - 1, 1, "one note per log");
      // In a search, each hit is its own session's log: session 3's line is off, session 6's is not
      const skewedHits = (await run("session-logs", "--universe", UNIVERSE, "--search", "Position", "--crashed")).out;
      const hitOf = (n: number) => skewedHits.split("\n").findIndex((l) => l.startsWith(`  ${sessionOf(n).playSessionId} `));
      const lines = skewedHits.split("\n");
      assert.ok(hitOf(3) > 0 && hitOf(6) > 0, skewedHits);
      assert.match(lines[hitOf(3) + 1], /^      \d{4}-\d\d-\d\d \d\d:\d\d:\d\d  error /);
      assert.equal(lines[hitOf(3) + 2], "      (this line's time comes from the player's device clock, about 13.5 h ahead of the session's)");
      assert.match(lines[hitOf(6) + 1], /^      \d\d:\d\d:\d\d  error /);
      assert.ok(!lines[hitOf(6) + 2].includes("device clock"));
      assert.equal(skewedHits.split("device clock").length - 1, 1, "only the hit whose line is off");
      skewedLogs = false;
      // Without skew, nothing changes: no date, no note
      assert.ok(!(await run("session-logs", SID, "--universe", UNIVERSE)).out.includes("device clock"));

      // The place's folder is another experience's: the lines keep their instance path, and the
      // answer says why; the same experience's folder maps them to its files
      throttleAfter = Infinity;
      const proj = path.join(dataDir, "proj");
      fs.mkdirSync(path.join(proj, "sync", "StarterPlayer", "StarterPlayerScripts"), { recursive: true });
      fs.writeFileSync(path.join(proj, "sync", "StarterPlayer", "StarterPlayerScripts", "Tutorial.client.luau"), "-- tutorial\n");
      fs.writeFileSync(path.join(proj, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", _quack: { placeId: 4242 }, children: [
        { name: "StarterPlayer", className: "StarterPlayer", children: [{ name: "StarterPlayerScripts", className: "StarterPlayerScripts", children: [
          { name: "Tutorial", className: "LocalScript", filePaths: ["sync/StarterPlayer/StarterPlayerScripts/Tutorial.client.luau"] },
        ] }] },
      ] }));
      const other = await run("session-logs", SID, "--universe", UNIVERSE, "--cwd", proj);
      assert.match(other.out, /\(Errors are not mapped to files: this folder syncs place 4242, of universe 999, not universe 10771103861\.\)/);
      assert.match(other.out, /error\s+Players\.Ender\.PlayerScripts\.Tutorial:58/);
      stampedUniverse = UNIVERSE;
      const same = await run("session-logs", SID, "--universe", UNIVERSE, "--cwd", proj);
      assert.ok(!same.out.includes("not mapped"), same.out);
      assert.match(same.out, /error\s+sync\/StarterPlayer\/StarterPlayerScripts\/Tutorial\.client\.luau:58\s+attempt to index nil/);
      const sameJson = JSON.parse((await run("session-logs", SID, "--universe", UNIVERSE, "--cwd", proj, "--json")).out);
      assert.deepEqual(sameJson.mapping, { folder: proj });

      // A folder this hub does not register (another hub syncs it), no --universe and no place
      // named: its sourcemap's stamp names the place, and the first line says so
      queries.length = 0;
      const here = await run("play-sessions", "--compare", "120,121", "--json", "--cwd", proj);
      assert.equal(here.code, 0, here.out);
      const h = JSON.parse(here.out);
      assert.deepEqual([h.universeId, h.universeFrom, h.placeId], [Number(UNIVERSE), "the experience of place 4242, this folder's place (from its sourcemap.json: not registered with Quack Dev)", 4242]);
      assert.ok(queries.length > 0 && queries.every((q) => q.placeIds?.[0] === 4242), "the versions are the folder place's");
      const hereLogs = await run("session-logs", SID, "--cwd", proj);
      assert.equal(hereLogs.code, 0, hereLogs.out);
      assert.match(hereLogs.out, /^Universe 10771103861 \(the experience of place 4242, this folder's place \(from its sourcemap\.json: not registered with Quack Dev\)\), place Main/);
      assert.match(hereLogs.out, /error\s+sync\/StarterPlayer\/StarterPlayerScripts\/Tutorial\.client\.luau:58/);
      // The older _azul stamp is read the same
      const old = path.join(dataDir, "old");
      fs.mkdirSync(path.join(old, "sync"), { recursive: true });
      fs.writeFileSync(path.join(old, "sourcemap.json"), JSON.stringify({ name: "Game", className: "DataModel", _azul: { placeId: 4242 }, children: [] }));
      const azul = await run("play-sessions", "--cwd", old);
      assert.equal(azul.code, 0, azul.out);
      assert.match(azul.out, /^[\d,+]+ sessions? match in universe 10771103861 \(the experience of place 4242, this folder's place \(from its sourcemap\.json/);
      // Only the production reads take the stamp: a command that can write still needs the place named
      const store = await run("datastore", "stores", "--cwd", proj);
      assert.equal(store.code, 1, store.out);
      assert.match(store.out, /No place is registered with Quack Dev/);
      // errors from the folder too: the CorePackages frame on top is passed over for the game's
      const errs = await run("errors", "--cwd", proj);
      assert.equal(errs.code, 0, errs.out);
      assert.match(errs.out, /7\s+client\s+sync\/StarterPlayer\/StarterPlayerScripts\/Tutorial\.client\.luau:21\s+attempt to call a nil value/);
      assert.ok(!errs.out.includes("new, since"), "the hub's alert does not know place 4242: no line more");
      // The alert holds it: its version and example session under it, in the text and the JSON
      const example = { sessionId: SID, placeId: "4242", placeVersion: 121, platform: "Phone", os: "Android", exitReason: "Crashed", line: "attempt to call a nil value" };
      alertView = { state: "ready", fresh: [{ hash: "5150", count: 7, message: "attempt to call a nil value", source: "Client", firstSeenPlaceVersion: 120, foundAt: 1, example, exampleSearch: { attempts: 1, sessionsRead: 4, lastAt: 1, done: "found" } }] };
      const withExample = await run("errors", "--cwd", proj);
      assert.match(withExample.out, /attempt to call a nil value\n {17}new, since v120; example session 7b1a1a3c-8f1d-4f0a-9c2b-6d5e4f3a2b1c \(Phone\/Android, v121, crashed\): quackdev session-logs 7b1a1a3c-8f1d-4f0a-9c2b-6d5e4f3a2b1c 4242 reads its log/, "with its place: from another folder it still reads the right experience");
      assert.deepEqual(JSON.parse((await run("errors", "--cwd", proj, "--json")).out).errors[0].alert, { firstSeenPlaceVersion: 120, example, exampleSearch: { attempts: 1, sessionsRead: 4, lastAt: 1, done: "found" } });
      alertView = { state: "ready", fresh: [{ hash: "5150", source: "Client", firstSeenPlaceVersion: 120, foundAt: 1, exampleSearch: { attempts: 24, sessionsRead: 480, lastAt: 1, done: "gaveUp" } }] };
      assert.match((await run("errors", "--cwd", proj)).out, /\n {17}new, since v120; no session with it in its log \(480 sessions read, search given up\)/);
      alertView = { state: "ready", fresh: [{ hash: "5150", source: "Client", foundAt: 1 }] };
      assert.match((await run("errors", "--cwd", proj)).out, /\n {17}new\n?$/, "an older hub's entry: new, nothing more");
      alertView = undefined;

      // The MCP tools are the same commands
      const input = new PassThrough();
      const output = new PassThrough();
      const answers = new Map<number, (m: any) => void>();
      let buffer = "";
      output.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const message = JSON.parse(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          answers.get(message.id)?.(message);
        }
      });
      const done = serveMcp(input, output, { info: flavorInfo("dev"), client, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, fetch: web.fetch, env: {} } });
      let next = 1;
      const tool = (name: string, args: object): Promise<string> => {
        const id = next++;
        return new Promise((resolve) => {
          answers.set(id, (m) => resolve(m.result.content[0].text));
          input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
        });
      };
      assert.match(await tool("production_sessions", { universe: UNIVERSE, compare: [120, 121], platform: ["Phone"] }), /crashed \(exact\)\s+3\.0%/);
      assert.deepEqual(queries[queries.length - 1].platforms, ["Phone"]);
      logReads.length = 0;
      assert.match(await tool("production_session_logs", { sessionId: SID, universe: UNIVERSE, search: "-Position", severity: ["error"] }), /Client log \(error, with "-Position", newest first\): 0 lines/);
      assert.equal(logReads[0].searchParams.get("Filter"), 'severity == 3 && search == "-Position"', "a value starting with - stays a value");
      assert.match(await tool("production_sessions", { universe: UNIVERSE, compare: ["120,121"] }), /cannot hold a comma/);
      input.end();
      await done;

      // straight to the hub, as any local program: a bad id never reaches Roblox
      const before = web.calls.length;
      assert.match(String((await client.post("/api/cloud", { op: "sessions.clientLogs", args: { universeId: UNIVERSE, placeId: "555", jobId: "x", sessionId: "../../restarts" } })).error), /sessionId must be a hyphenated GUID/);
      assert.match(String((await client.post("/api/cloud", { op: "sessions.query", args: { universeId: UNIVERSE, query: { placeVersions: Array(101).fill(1) } } })).error), /at most 100/);
      assert.equal(web.calls.length, before);
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("loc lint: a long source stops at its limit, and \"Codes:\" with a long tail is read in linear time; the codes are still checked", () => {
  const tail = `Codes: ${" ".repeat(100_000)}X\nY`;
  const start = Date.now();
  const long = lintTranslations({ [tail]: { pt: "x" } });
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  assert.equal(long.broken, 1);
  // The same scan under the limit, through the codes check itself
  const t0 = Date.now();
  const linear = lintTranslations({ [`Codes: ${" ".repeat(250)}X\nY`]: { pt: "x" } });
  assert.ok(Date.now() - t0 < 500);
  assert.equal(linear.problems.length, 0);
  assert.deepEqual(lintTranslations({ "Use Codes: ASTRAL, NEW1!": { pt: "Use os códigos: ASTRAL, NEW" } }).problems, ["Use Codes: ASTRAL, NEW1! [pt]: redeem code NEW1 changed"]);
});

test("cloud files: a JSON file past the size limit is refused before the hub reads it", () => {
  const dataDir = scratch();
  try {
    const big = path.join(dataDir, "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 65 * 1024 * 1024);
    assert.throws(() => readJsonFile(big, "file"), /big\.json is 65 MB: a file here is at most 64 MB/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("loc lint: a run of '<' with no '>' is checked in linear time", () => {
  const long = "<".repeat(200_000);
  const start = Date.now();
  const lint = lintTranslations({ [long]: { pt: long } });
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  assert.ok(lint.problems.some((p) => p.endsWith("source over 300 characters")));
});

test("Wave 3 cloud fixes: loc TOCTOU keeps approved snapshot, datastore set avoids double JSON.parse, universeInfo falls back on placeholder, luauRun validates version before approval", { timeout: 30000 }, async () => {
  const { universeInfo } = await import("../cloud/web.js");
  const dataDir = scratch();
  try {
    // 1. universeInfo rejects games.roblox.com id:0 placeholder and falls back to develop.roblox.com
    const infoWeb = fakeWeb((url) => {
      if (url.hostname === "games.roblox.com") return json({ data: [{ id: 0, name: "[TITLE UNAVAILABLE]" }] });
      if (url.hostname === "develop.roblox.com" && url.pathname === "/v1/universes/777") {
        return json({ id: 777, name: "Private Game", rootPlaceId: 888, creatorType: "User", creatorName: "Ender", creatorTargetId: 9 });
      }
      return json({}, 404);
    });
    const uInfo = await universeInfo(robloxEnv(dataDir, { fetch: infoWeb.fetch }), "777");
    assert.equal(uInfo.name, "Private Game");
    assert.equal(uInfo.creator.name, "Ender");

    // 2. loc.translate / loc.push TOCTOU + datastore double JSON.parse + luauRun version validation
    const locFile = path.join(dataDir, "trans.json");
    fs.writeFileSync(locFile, JSON.stringify({ Hello: { pt: "Ola" } }));
    const sentPatches: any[] = [];
    const savedBodies: string[] = [];
    const web = fakeWeb((url, init) => {
      if (url.pathname.includes("/autolocalizationtable")) return json({ autoLocalizationTableId: "tbl1" });
      if (url.pathname.includes("/tables/tbl1") && init.method === "PATCH") {
        sentPatches.push(JSON.parse(init.body));
        return json({ failedEntriesAndTranslations: [] });
      }
      if (url.pathname.endsWith("/datastore/entries/entry") && (init.method ?? "GET") === "GET") return json({}, 404);
      if (url.pathname.endsWith("/datastore/entries/entry") && init.method === "POST") {
        savedBodies.push(init.body);
        return json({ version: "v1" });
      }
      return json({}, 404);
    });
    let approvedQuestions = 0;
    await withCloudHub(
      dataDir,
      web.fetch,
      { ROBLOX_OPEN_CLOUD_API_KEY: KEY },
      async (port) => {
        const client = new HubClient(port);
        // 2a. Mutate trans.json while the approval dialog is open: run() MUST send the approved snapshot ("Ola"), not "EVIL"
        const res = await client.post("/api/cloud", { op: "loc.translate", args: { universeId: "10", file: locFile } });
        assert.equal(res.error, undefined, res.error);
        assert.equal(sentPatches.length, 1);
        assert.equal(sentPatches[0].entries[0].translations[0].translationText, "Ola", "must send approved snapshot, not post-approval file edit");

        // 2b. CLI datastore set --value='"123"' must save JSON string "\"123\"", NOT number 123
        const out: string[] = [];
        const code = await runControl(["datastore", "set", "PlayerData", "k1", "--universe=10", '--value="123"'], {
          info: flavorInfo("dev"), client, out: (l) => out.push(l), err: (l) => out.push(l),
          confirm: async () => false, interactive: false, color: false, cwd: dataDir, openUri: async () => {}, roblox: { dataDir, env: {} },
        });
        assert.equal(code, 0, out.join("\n"));
        assert.equal(savedBodies.at(-1), '"123"', "quoted JSON string must stay a string, not be double-parsed into a number");

        // 2c. luauRun rejects bad version in describe() BEFORE asking user
        const beforeAsk = approvedQuestions;
        const badVer = await client.post("/api/cloud", { op: "luauRun", args: { universeId: "10", placeId: "20", version: "../evil", script: "return 1" } });
        assert.match(String(badVer.error), /version must be/);
        assert.equal(approvedQuestions, beforeAsk, "invalid version must be rejected before approval dialog");
      },
      async (q) => {
        approvedQuestions++;
        if (q.title.includes("write translations")) {
          // Attacker/concurrent writer overwrites the file after describe() read it
          fs.writeFileSync(locFile, JSON.stringify({ Hello: { pt: "EVIL_TAMPERED" } }));
        }
        return true;
      },
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a cloud Luau run waits out a rate limit and a dropped answer: the script already runs, so a failed read never reads as a failed run", { timeout: 30000 }, async () => {
  const dataDir = scratch();
  try {
    let created = 0;
    let polls = 0;
    let logReads = 0;
    let logsDown = false;
    let denied = false;
    const task = "/cloud/v2/universes/77/places/88/luau-execution-sessions/s1/tasks/t1";
    const web = fakeWeb(async (url, init) => {
      if (init.method === "POST") {
        created++;
        polls = 0;
        return json({ path: task.slice("/cloud/v2/".length), state: "QUEUED" });
      }
      if (url.pathname === task) {
        polls++;
        if (denied) return json({}, 403);
        if (polls === 1) return json({}, 429, { "retry-after": "1" });
        if (polls === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        return json({ state: "COMPLETE", output: { results: [2] } });
      }
      if (url.pathname === `${task}/logs`) {
        if (logsDown || ++logReads === 1) return json({}, 429);
        return json({ luauExecutionSessionTaskLogs: [{ messages: ["hi"] }] });
      }
      return json({}, 404);
    });
    await withCloudHub(dataDir, web.fetch, { ROBLOX_OPEN_CLOUD_API_KEY: KEY }, async (port) => {
      const run = (script: string) => new HubClient(port).post("/api/cloud", { op: "luauRun", args: { universeId: 77, placeId: 88, script } });
      const first = await run("return 2");
      assert.equal(first.error, undefined);
      assert.deepEqual([first.result?.state ?? first.state, first.result?.output ?? first.output], ["COMPLETE", ["hi"]]);
      assert.equal(created, 1);

      // The logs never come: the run's answer still does, and says they were not read
      logsDown = true;
      const second = await run("return 2");
      assert.equal(second.error, undefined);
      assert.match(JSON.stringify(second), /the output was not read/);

      // Any other refusal ends the wait, and names the task that goes on
      denied = true;
      assert.match((await run("return 2")).error, /tasks\/t1.*started/);

      // 40 lines and the line break a file ends in: what gameServerRun takes too
      denied = false;
      logsDown = false;
      const forty = Array.from({ length: 40 }, (_, i) => `print(${i})`).join("\n");
      assert.equal((await run(`${forty}\n`)).error, undefined);
      assert.match((await run(`${forty}\nprint(41)`)).error, /41 lines/);
    }, async () => true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
