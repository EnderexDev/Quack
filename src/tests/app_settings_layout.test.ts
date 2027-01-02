import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Settings' stylesheet (04/12/26, task C3): each section is a loose card of the kit. What the page
// itself shows is read by the harness shots "c3-*" (app/harness/capture.mjs).

const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui");
const read = (name: string) => fs.readFileSync(path.join(ui, name), "utf8").replace(/\r\n/g, "\n");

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
