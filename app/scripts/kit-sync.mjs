// Re-syncs app/ui/kit.css from Quackify's kit (src/styles/kit.css), the shared title bar and
// panel pieces of the Quack apps. The copy is mechanical: Quackify's file as is, line ends as LF,
// every px value above 2 written in rem (px / 16: Quack sizes in rem, 1rem grows with the window,
// app/ui/base.css; 1 and 2 px hairlines and the 999px pill radius stay px, as
// src/tests/app_styles.test.ts allows), under a short Quack header. Read only on Quackify's side.
//
//   node app/scripts/kit-sync.mjs <Quackify repo> [git rev, default origin/main]
//   node app/scripts/kit-sync.mjs --file <kit.css>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, "..", "ui", "kit.css");

const HEADER = `/* Quack's copy of Quackify's src/styles/kit.css ({source}), made by app/scripts/kit-sync.mjs:
   the same names and rules, px above 2 written in rem (px / 16). Never edit this file by hand:
   change the kit in Quackify and run the script again. Quack's own title bar rules (its height,
   the icons' size, dialogs under the bar) live in shell.css and dialogs.css. */

`;

/** Quackify's kit.css with px above 2 (and not the 999px pill) as rem */
export function toRem(css) {
  return css.replace(/\r\n/g, "\n").replace(/(-?\d*\.?\d+)px\b/g, (whole, number) => {
    const px = Math.abs(parseFloat(number));
    if (px <= 2 || px === 999) return whole;
    return `${parseFloat((parseFloat(number) / 16).toFixed(5))}rem`;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [first, second] = process.argv.slice(2);
  let source;
  let css;
  if (first === "--file") {
    css = fs.readFileSync(second, "utf8");
    source = path.basename(second);
  } else if (first) {
    const rev = second ?? "origin/main";
    css = execFileSync("git", ["-C", first, "show", `${rev}:src/styles/kit.css`], { encoding: "utf8" });
    const commit = execFileSync("git", ["-C", first, "rev-parse", "--short", rev], { encoding: "utf8" }).trim();
    source = `${rev} at ${commit}`;
  } else {
    console.error("usage: node app/scripts/kit-sync.mjs <Quackify repo> [rev] | --file <kit.css>");
    process.exit(2);
  }
  fs.writeFileSync(target, HEADER.replace("{source}", source) + toRem(css));
  console.log(`wrote ${target} from ${source}`);
}
