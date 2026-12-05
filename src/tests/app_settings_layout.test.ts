import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Settings in the new layout (04/12/26, task C3): no frame of its own, the big title of the kit
// with the search on its row, each section a loose card of the kit on the stage, the index of the
// sections alone in the panel beside the rail, and the kit's segmented control for every choice of
// two. The harness shots "c3-*" (app/harness/capture.mjs) read the same things on the page.

const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui");
const read = (name: string) => fs.readFileSync(path.join(ui, name), "utf8").replace(/\r\n/g, "\n");
const slice = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  assert.ok(start >= 0, `missing: ${from}`);
  const end = text.indexOf(to, start + from.length);
  assert.ok(end > start, `missing after ${from}: ${to}`);
  return text.slice(start, end);
};

test("settings layout: the page is loose cards on the stage, not one panel", () => {
  const main = read("main.js");
  const frame = slice(main, "function renderMain() {", "if (!ui.hub.online) {");
  const toggle = /main\.classList\.toggle\("kit-panel", ([^)]*)\)/.exec(frame)?.[1];
  assert.ok(toggle, "renderMain toggles the empty pages' panel");
  assert.doesNotMatch(toggle, /settings/, "Settings draws its own cards: #main is no panel there");
  // Every section, whoever draws it (the AI card, Open Cloud, the Queue's, the automation card of
  // Analysis), becomes a kit card in the one loop that names the sections
  const settings = slice(main, "async function renderSettings(", "// Ctrl+F in Settings");
  assert.match(settings, /for \(const \[id, node\] of sections\) \{[^}]*node\.classList\.add\("set-group", "kit-card"\)/);
  // The big title is the kit's, as a game's page, and the search shares its row
  assert.match(settings, /h\("div", \{ class: "set-title" \},\s*h\("h1", \{ class: "display kit-title" \}, t\("settings"\)\),\s*h\("label", \{ class: "search-field" \}/);
});

test("settings layout: each choice of two is the kit's segmented control, with its pill", () => {
  const main = read("main.js");
  const helper = slice(main, "function kitSeg(", "\n}\n");
  assert.match(helper, /class: "kit-seg-pill"/);
  assert.match(helper, /classList\.add\("kit-seg-btn"\)/);
  assert.match(helper, /new ResizeObserver\(place\)/, "the pill follows the control's size");
  assert.match(helper, /attributeFilter: \["class"\]/, "the pill follows an .on set later (Open Cloud's kind)");
  // The four of Settings: the AI to use, Open Cloud's owner, the language, the Queue's retry
  const settings = [
    slice(main, "function aiCard(", "const aiNeeds"),
    slice(main, "function cloudCard(", "// ---------- The rule for AI"),
    slice(main, "async function renderSettings(", "// Ctrl+F in Settings"),
    slice(main, "function queueCard(", "function show("),
  ];
  for (const part of settings) assert.doesNotMatch(part, /class: "seg"/, part.slice(0, 40));
  assert.equal(settings.join("\n").match(/kitSeg\(/g)?.length, 4);
});

test("settings layout: the panel beside the rail holds only the index, its title gone", () => {
  const main = read("main.js");
  const branch = slice(main, 'if (ui.view === "settings") {\n    side.append(', "return;");
  assert.doesNotMatch(branch, /side-title/, "the page's title says Settings; the panel does not say it again");
  assert.match(branch, /id: "setIndexSlot", class: "side-index"/);
});

test("settings layout: the stylesheet gives the cards the kit's look and drops the dead narrow rule", () => {
  const css = read("views-settings.css").replace(/\/\*[\s\S]*?\*\//g, "");
  // controls.css (linked after the kit) would put its own .card surface and radius back
  const card = /\.set-group\.kit-card[^{]*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(card, /border-radius: var\(--kit-r-card\)/);
  assert.match(card, /background: var\(--kit-panel-bg/);
  assert.match(card, /color: inherit/);
  // The index lives in the shell's panel now, with no container above it: a rule that hid it
  // under a container width could never match
  assert.doesNotMatch(css, /@container \(max-width: 40rem\)/);
  assert.doesNotMatch(css, /\.set-index \{ display: none/);
  // Open Cloud's key: the field gives way to its label at 820 px ("Chave" was squeezed against it)
  assert.match(css, /\.field:has\(> \.set-key\) > \.grow \{ flex: none; \}/);
  // The title row is the game page's: the kit title, smaller on a narrow page and a short window
  assert.match(css, /@container main \(max-width: 44rem\) \{\s*\.set-title \.kit-title \{ font-size: 1\.75rem; \}/);
  assert.match(css, /@media \(max-height: 660px\) \{\s*\.set-title \.kit-title \{ font-size: 1\.625rem; \}/);
});
