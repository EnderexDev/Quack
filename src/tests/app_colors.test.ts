import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appCss } from "./app_css.js";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p));
const json = (p: string) => JSON.parse(read(p).toString("utf8"));

// The code badge distinguishes Dev, including in the installed app.
test("each app bundles its own icons", () => {
  const dev = json("src-tauri/tauri.conf.json").bundle.icon as string[];
  const official = json("src-tauri/tauri.official.conf.json").bundle.icon as string[];
  assert.ok(dev.length > 0 && dev.every((p) => p.startsWith("icons-dev/")));
  assert.ok(official.length > 0 && official.every((p) => p.startsWith("icons/")));
  for (const p of dev) assert.notDeepEqual(read(`src-tauri/${p}`), read(`src-tauri/${p.replace("icons-dev/", "icons/")}`), p);
});

test("each app swaps its own tray icons", () => {
  const main = read("src-tauri/src/main.rs").toString("utf8");
  // A Windows checkout has CRLF line ends
  const [official, dev] = main.split(/#\[cfg\(not\(feature = "official"\)\)\]\r?\nmod flavor/);
  for (const state of ["ok", "warn", "bad", "paused"]) {
    assert.ok(official.includes(`include_bytes!("../tray/${state}.png")`), state);
    assert.ok(dev.includes(`include_bytes!("../tray-dev/${state}.png")`), state);
    assert.notDeepEqual(read(`src-tauri/tray-dev/${state}.png`), read(`src-tauri/tray/${state}.png`), state);
  }
});

// Astra 6.3 (19/12/26): one amber palette for both apps, the filled button's text near black.
// Dev keeps the gold wordmark and tells apart by its code badge and a "Dev" tag beside the name.
test("Dev and Official share the amber palette, and Dev shows its tag", () => {
  const css = appCss();
  const root = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));
  const token = (name: string) => root.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim();
  assert.equal(token("--brand-400"), "#ffbe32");
  assert.equal(token("--brand-ink"), "#17181c");
  for (const name of ["--brand-hover", "--brand-press", "--brand-soft"]) assert.ok(token(name), name);
  // No flavor repaints a brand or wordmark token
  for (const m of css.matchAll(/html\.dev[^{]*\{([^}]*)\}/g)) assert.doesNotMatch(m[1], /--(brand|word)-/, m[0]);
  assert.ok(!/#ff8a0f|#3d3000|#5ee36a/.test(css.slice(css.indexOf("\n}", css.indexOf(":root {")))), "a hardcoded brand colour outside :root");
  // The tag: only under html.dev, on the lockup of both windows (the top bar's and the tray's)
  // (a lockup is a .brand holding the mark: .pill.brand, a screen's main state, must not get it)
  assert.match(css, /html\.dev \.brand:has\(> \.mark\)::after \{[^}]*content: "Dev";/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/html\.dev \.brand:has\(> \.mark\)::after/g, ""), /\.brand[^{}]*::after/);
  assert.match(read("ui/index.html").toString("utf8"), /<span class="brand"/);
  assert.match(read("ui/tray.html").toString("utf8"), /class="trayhead brand"/);
  assert.match(read("ui/common.js").toString("utf8"), /classList\.toggle\("dev", appInfo\.flavor === "dev"\)/);
});

// The open screen and a picked row: a faint amber wash and an amber bar beside it
test("navigation lights the open item in amber", () => {
  const css = appCss();
  const rule = (sel: string) => css.match(new RegExp(`(?:^|\\n|\\} ?)${sel.replace(/[.()]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
  for (const sel of [".rail .kit-rail-item.on", ".side .game.sel", ".set-index button.on", ".atab.on"]) {
    assert.match(rule(sel), /background: var\(--brand-soft\)/, sel);
    assert.match(rule(`${sel}::before`), /background: var\(--brand-400\)/, `${sel}::before`);
  }
  assert.match(rule(".rail .kit-rail-item.on"), /color: var\(--brand-400\)/);
  // The focus ring is amber, the checkbox's too
  assert.match(rule(":focus-visible"), /outline: 2px solid var\(--brand-400\)/);
  assert.match(rule("input.checkbox:focus-visible"), /var\(--brand-400\)/);
});

// The ribbon has no tile. Keep a square viewport, a transparent corner and a hollow Q.
test("the icon keeps its shape and transparent background", async () => {
  const { Resvg } = await import("@resvg/resvg-js");
  for (const file of ["assets/icon.svg", "assets/icon-small.svg", "assets/icon-dev.svg"]) {
    const rendered = new Resvg(read(file)).render();
    assert.equal(rendered.width, rendered.height, file);
    const alpha = (x: number, y: number) => rendered.pixels[(y * rendered.width + x) * 4 + 3];
    assert.equal(alpha(0, 0), 0, file);
    assert.equal(alpha(62, 48), 0, file);
    assert.equal(alpha(62, 20), 255, file);
    assert.equal(alpha(116, 113) > 0, file.endsWith("-dev.svg"), file);
  }
});

// The status dot sat at the bottom-right, over the Q's tail, and the Q read as an O (22/10/26)
test("the status dot leaves the Q's tail visible", async () => {
  const { Resvg } = await import("@resvg/resvg-js");
  const plugin = path.join(app, "..", "plugin", "assets");
  const pngs = [
    ...["tray", "tray-dev"].map((dir) => path.join(app, "src-tauri", dir, "ok.png")),
    ...["logo-synced.png", "logo-dev-synced.png"].map((f) => path.join(plugin, f)),
  ];
  for (const file of pngs) {
    const uri = `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64"><image width="64" height="64" xlink:href="${uri}"/></svg>`;
    const px = new Resvg(svg).render().pixels;
    const green = (x: number, y: number) => {
      const i = (y * 64 + x) * 4;
      return px[i] < 0x60 && px[i + 1] > 0xc0 && px[i + 2] > 0x60 && px[i + 2] < 0xa0; // #4ade80
    };
    assert.ok(green(52, 12), `${file}: dot in the top-right corner`);
    assert.ok(!green(48, 48) && !green(50, 50), `${file}: nothing green over the tail`);
  }
});
