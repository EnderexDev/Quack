import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Merges, Conflict and Analysis in the new layout (04/12/26, task C1): out of the #content frame
// that keeps the screens not yet restyled in one card, each block is the kit's card straight on
// the stage (kit.css .kit-card), under the shell's big title. The harness reads the result in the
// page (app/harness/capture.mjs C1_PROBE, every shot with `c1`); this test holds the source.

const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui");
const read = (name: string) => fs.readFileSync(path.join(ui, name), "utf8").replace(/\r\n/g, "\n");

/** One top-level function of main.js, from its declaration to its closing brace at column 0 */
function body(main: string, name: string): string {
  const start = main.search(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(start >= 0, `main.js has ${name}`);
  const end = main.indexOf("\n}\n", start);
  assert.ok(end > start, `${name} ends`);
  return main.slice(start, end);
}

test("layout C1: Merges, Conflict and Analysis left the #content frame", () => {
  // Every game screen is in the new layout (04/12/26, task D), so the frame is gone: #content is
  // made bare, nothing makes it a card, and no rule styles it as one
  const main = read("main.js");
  assert.ok(main.includes(`h("div", { id: "content", class: "content" })`), "#content is made with no card class");
  assert.doesNotMatch(main, /getElementById\("content"\)\.classList\.(toggle|add)\("kit-card"/, "nothing makes #content a card");
  assert.doesNotMatch(read("shell.css"), /\.content\.kit-card/, "no rule for a framed #content is left");
});

test("layout C1: each block of the three screens is one kit card, none inside another", () => {
  const main = read("main.js");
  const merges = body(main, "renderMerges");
  assert.equal([...merges.matchAll(/kit-card/g)].length, 1, "Merges: the list is one card");
  assert.ok(merges.includes(`h("div", { class: "panel mpanel kit-card" }, conflictHeader ?? h("div", { class: "panel-top" }, h("span", { class: "label" }, t("merges"))), list)`));
  assert.ok(merges.includes("entry.agentVersion && !entry.resolved"), "the overview filter keeps only unresolved conflicts");
  const analysis = body(main, "renderAnalysis");
  assert.equal([...analysis.matchAll(/class: "panel apanel kit-card"/g)].length, 2, "Analysis: the findings and the production errors, a card each");
  assert.ok(analysis.includes(`const own = h("div", { class: "card aown kit-card" }, h("span", { class: "label" }, t("autoPlace")));`), "Analysis: this game's automation, a card");
  const conflict = body(main, "renderConflict");
  assert.ok(conflict.includes(`h("div", { class: "cf-title kit-card" },`), "Conflict: the card over the sides");
  assert.ok(conflict.includes(`const side = (label, pane, only, cls, choice) => h("div", { class: "cf-side kit-card" },`), "Conflict: a card per side");
  // The page's one big title is the shell's (.head h1): the script's name is the card's heading
  assert.ok(conflict.includes(`h("h2", { class: "display grow", title: view.file }, view.file.split("/").pop())`));
  assert.doesNotMatch(conflict, /h\("h1"/);
  // No filter or tab exists on these screens today, so none is added (the owner's rule: pills only
  // where a filter or a tab already exists)
  for (const [name, text] of [["renderMerges", merges], ["renderAnalysis", analysis], ["renderConflict", conflict]]) {
    assert.doesNotMatch(text, /kit-seg|kit-pill|class: "seg"|class: "chip/, `${name} adds no pill row`);
  }
  // The brand on the one main action: Conflict's "Use the disk version", nothing on the other two
  assert.equal([...conflict.matchAll(/btn yellow/g)].length, 1);
  assert.ok(conflict.includes(`h("button", { class: "btn yellow press", onclick: resolve("useDisk") }, t("useDisk"))`));
  assert.doesNotMatch(merges + analysis, /btn yellow|pill brand/);
  // The click into a conflict stays on its row
  assert.ok(merges.includes(`h("button", { class: "pill warn", onclick: () => show("conflict", entry.agentVersion) }`));
});

test("layout C1: the cards wear the kit's look over controls.css, the two sides line up, Open in steps aside on Conflict", () => {
  const css = read("views-merges.css");
  // controls.css .panel and .card are linked after the kit: without this rule the darker well and
  // the smaller corners come back
  assert.ok(css.includes(".mpanel.kit-card, .apanel.kit-card, .aown.kit-card, .conflict .kit-card, .cf-wait.kit-card { background: var(--kit-panel-bg); border-radius: var(--kit-r-card); color: inherit; }"));
  // The cards span the stage as the number cards do: controls.css .view's 0.25rem beside the bar is off
  assert.ok(css.includes(".view.conflict, .view.analysis { padding-right: 0; }"));
  // While the conflict is read, a kit card stands where it will be, never a bare line on the stage
  assert.ok(read("main.js").includes(`target.replaceChildren(h("div", { class: "empty cf-wait kit-card" }, "…"));`));
  // Merges' card is as tall as its rows and scrolls inside past the page
  assert.ok(css.includes(".mpanel.kit-card { flex: 0 1 auto; }"));
  // Each side spans the three rows of the diff through a subgrid: a heading on two lines moves both panes
  assert.match(css, /\.diff \{[^}]*grid-template-rows: auto minmax\(0, 1fr\) auto;/);
  assert.match(css, /\.cf-side\.kit-card \{ grid-row: span 3; display: grid; grid-template-rows: subgrid;/);
  assert.match(css, /\.pane \{[^}]*overflow: auto;/, "each side scrolls its own code");
  // The game's Open in hides on Conflict through the header's row, which has no box of its own
  assert.ok(css.includes(".main:has(.view.conflict) .head-row #openCode { display: none; }"));
  assert.doesNotMatch(css, /(^|[\s,}])\.head-row\s*\{/m, "views-merges.css gives .head-row no box");
  assert.match(read("shell.css"), /\.head-row \{ display: contents; \}/);
  // The kit's gap between the blocks, as on the shell's page
  assert.match(css, /\.view\.conflict \{ gap: var\(--kit-gap\);/);
  assert.match(css, /\.view\.analysis \{ gap: var\(--kit-gap\); \}/);
});
