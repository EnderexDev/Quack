import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileKey } from "./tree.js";

/** The project file of a folder: default.project.json, or the only *.project.json there */
export function projectFileOf(root: string): string | null {
  const preferred = path.join(root, "default.project.json");
  if (fs.existsSync(preferred)) return preferred;
  let names: string[];
  try {
    names = fs.readdirSync(root).filter((n) => n.endsWith(".project.json"));
  } catch {
    return null;
  }
  return names.length === 1 ? path.join(root, names[0]) : null;
}

/** The folder holding sync/, or a Rojo project file, walking up from `from` */
export function projectRoot(from: string): string | null {
  let dir = path.resolve(from);
  try {
    if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {
    dir = path.dirname(dir);
  }
  for (;;) {
    try {
      if (fs.statSync(path.join(dir, "sync")).isDirectory()) return dir;
    } catch {
      // no sync/ here
    }
    if (projectFileOf(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function gitCommonDir(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return fileKey(out);
  } catch {
    return undefined;
  }
}

/** The sourcemap of the one registered place folder in the same repository as `root` */
export async function borrowedSourcemap(root: string, placeFolders: () => Promise<string[]>): Promise<string | undefined> {
  const mine = gitCommonDir(root);
  if (!mine) return undefined;
  const rootKey = fileKey(root);
  const folders = (await placeFolders()).filter((f) => fileKey(f) !== rootKey && fs.existsSync(path.join(f, "sourcemap.json")) && gitCommonDir(f) === mine);
  return folders.length === 1 ? path.join(folders[0], "sourcemap.json") : undefined;
}
