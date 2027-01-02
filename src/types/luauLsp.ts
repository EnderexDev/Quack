import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED } from "../bundled.js";
import { unzipEntry } from "../quacktest/lune.js";

/**
 * Quack's type checker: luau-lsp (JohnnyMorganz/luau-lsp, MIT), one fixed version with the Roblox
 * definitions of that version, over Luau's own analysis library. It is packaged, never rewritten
 * (his call, 03/11/26). The app ships both files next to the hub (scripts/bundle-hub.mjs); a
 * checkout gets them from `node scripts/fetch-luau-lsp.mjs`, checked against these hashes.
 */
export const LUAU_LSP_VERSION = "1.71.0";

const ASSETS: Record<string, { zip: string; sha256: string }> = {
  "win32-x64": { zip: "luau-lsp-win64.zip", sha256: "161e790671463b39b2f5060df1846c2e7cb1caa62bb579d0e49c695045cf1693" },
  "linux-x64": { zip: "luau-lsp-linux-x86_64.zip", sha256: "8da6ed202c577bca5907ba40d43eb8f50c8807f427a866622c8831fdc11418c2" },
  "linux-arm64": { zip: "luau-lsp-linux-arm64.zip", sha256: "840f1a91119fccf677bedebc695bc7ec74cb72be130cab890d7dcc733517036b" },
  "darwin-x64": { zip: "luau-lsp-macos.zip", sha256: "612629aebc90b80d5925409d42958bacbca4921879ed01474308af1324dea726" },
  "darwin-arm64": { zip: "luau-lsp-macos.zip", sha256: "612629aebc90b80d5925409d42958bacbca4921879ed01474308af1324dea726" },
};
/** globalTypes.d.luau of the same tag */
const DEFINITIONS_SHA256 = "e722cb7e0c4f50402f29c1d60d45fa9be107a5166627b0d3fa503c307df4069f";

/** The services every place has, as Studio's Explorer shows them; game.Workspace is in the definitions */
const SERVICES = ["Players", "Lighting", "MaterialService", "ReplicatedFirst", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "SoundService", "StarterGui", "StarterPack", "StarterPlayer", "Teams", "TextChatService"];

/**
 * The definitions with those services as members of game. luau-lsp takes them from the sourcemap
 * only, and Quack's leaves out a service with nothing in it: `game.Players` was an error (02/01/27).
 * A service the sourcemap has keeps its children: the sourcemap's type wins
 */
export function withServices(definitions: string): string {
  const missing = SERVICES.filter((s) => !definitions.includes(`\n\t${s}: ${s}\n`));
  if (!missing.length) return definitions;
  const at = "\n\tWorkspace: Workspace\n";
  if (definitions.split(at).length !== 2) throw new Error("the Roblox definitions have no single DataModel.Workspace to put the services next to");
  return definitions.replace(at, `${at}${missing.map((s) => `\t${s}: ${s}\n`).join("")}`);
}

export const LUAU_LSP_EXE = process.platform === "win32" ? "luau-lsp.exe" : "luau-lsp";
export const DEFINITIONS_FILE = "globalTypes.d.luau";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Where a checkout keeps the download */
export function luauLspDir(root = path.resolve(here, "..", "..")): string {
  return path.join(root, "vendor", "luau-lsp", LUAU_LSP_VERSION);
}

export interface TypeChecker {
  exe: string;
  definitions: string;
}

/** The checker this Quack carries: QUACK_LUAU_LSP (the exe), the app's copy, or the checkout's download */
export function findTypeChecker(): TypeChecker | null {
  const dir = BUNDLED ? here : luauLspDir();
  // whole: the checker starts in the project's folder
  const exe = path.resolve(process.env.QUACK_LUAU_LSP || path.join(dir, LUAU_LSP_EXE));
  // Quack's own, else ones next to the exe named
  const definitions = [dir, path.dirname(exe)].map((d) => path.join(d, DEFINITIONS_FILE)).find((f) => fs.existsSync(f));
  return fs.existsSync(exe) && definitions ? { exe, definitions } : null;
}

async function download(url: string, sha256: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { "user-agent": "quack" }, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== sha256) throw new Error(`${url}: SHA-256 ${sha}, expected ${sha256}`);
  return bytes;
}

/** Downloads what `dir` lacks of the pinned release, each file checked and written whole */
export async function fetchTypeChecker(dir = luauLspDir(), platform = `${process.platform}-${process.arch}`): Promise<TypeChecker> {
  const exe = path.join(dir, platform.startsWith("win32") ? "luau-lsp.exe" : "luau-lsp");
  const definitions = path.join(dir, DEFINITIONS_FILE);
  const keep = (file: string, bytes: Buffer, mode?: number) => {
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, bytes, mode ? { mode } : {});
    fs.renameSync(temp, file);
  };
  if (!fs.existsSync(exe)) {
    const asset = ASSETS[platform];
    if (!asset) throw new Error(`luau-lsp ${LUAU_LSP_VERSION} has no release for ${platform}`);
    const zip = await download(`https://github.com/JohnnyMorganz/luau-lsp/releases/download/${LUAU_LSP_VERSION}/${asset.zip}`, asset.sha256);
    keep(exe, unzipEntry(zip, (name) => /(^|\/)luau-lsp(\.exe)?$/.test(name)), 0o755);
  }
  // a checkout may still have the file as it was downloaded
  const had = fs.existsSync(definitions) ? fs.readFileSync(definitions, "utf8") : undefined;
  const text = withServices(had ?? (await download(`https://raw.githubusercontent.com/JohnnyMorganz/luau-lsp/${LUAU_LSP_VERSION}/scripts/globalTypes.d.luau`, DEFINITIONS_SHA256)).toString("utf8"));
  if (text !== had) keep(definitions, Buffer.from(text, "utf8"));
  return { exe, definitions };
}
