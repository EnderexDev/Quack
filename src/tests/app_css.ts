import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The app's styles are split by owner (app/ui/base.css, controls.css, shell.css, one file per
// group of views, dialogs.css, tray.css). Tests that look for a rule read them all, in the order
// the main window links them, so a rule moving between files never breaks a test.

const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app", "ui");

/** The stylesheets a page links, in order */
export const linkedSheets = (page: string): string[] =>
  [...fs.readFileSync(path.join(ui, page), "utf8").matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);

/** Every stylesheet of the main window, joined in link order, with LF line ends */
export const appCss = (): string =>
  linkedSheets("index.html").map((f) => fs.readFileSync(path.join(ui, f), "utf8")).join("\n").replace(/\r\n/g, "\n");

/** One language's block of i18n.js, with LF line ends */
export function langBlock(language: "en" | "pt"): string {
  const text = fs.readFileSync(path.join(ui, "i18n.js"), "utf8").replace(/\r\n/g, "\n");
  const start = text.indexOf(`  ${language}: {`);
  const end = language === "en" ? text.indexOf("  pt: {") : text.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, `i18n.js has no "${language}" block where this test looks for it`);
  return text.slice(start, end);
}

/** The keys of one language's block in i18n.js */
export const keysOf = (language: "en" | "pt"): Set<string> => new Set([...langBlock(language).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
