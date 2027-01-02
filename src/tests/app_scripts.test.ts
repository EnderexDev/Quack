import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");

// The app's pages have no build step, so nothing read them before a click ran them: Connect to AI
// assigned to a `const` and its dialog never opened (30/12/26, found on the installed app)
test("app: no script assigns to a constant or holds anything else the bundler warns will fail", async () => {
  const found: string[] = [];
  for (const dir of ["ui", "harness"]) {
    for (const name of fs.readdirSync(path.join(app, dir)).filter((f) => /\.m?js$/.test(f))) {
      const { warnings } = await transform(fs.readFileSync(path.join(app, dir, name), "utf8"), { loader: "js", format: "esm", logLevel: "silent" });
      for (const w of warnings) found.push(`${dir}/${name}:${w.location?.line} ${w.text}`);
    }
  }
  assert.deepEqual(found, []);
});
