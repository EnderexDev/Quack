// Quack's type checker for a checkout: the pinned luau-lsp and its Roblox definitions
// (src/types/luauLsp.ts holds the version and the hashes), into vendor/luau-lsp/<version>/.
//   node scripts/fetch-luau-lsp.mjs     (after `npm run build`)
// npm test runs it; bundle-hub.mjs copies both files into the app.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function ensureLuauLsp() {
  const { fetchTypeChecker, luauLspDir } = await import(pathToFileURL(path.join(root, "dist", "types", "luauLsp.js")).href);
  return fetchTypeChecker(luauLspDir(root));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(`luau-lsp: ${(await ensureLuauLsp()).exe}`);
}
