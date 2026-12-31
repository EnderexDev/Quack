import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

/**
 * Whether `cwd` is a project's sync folder, or below one: Quack started there would make a second
 * sync folder inside the first. A folder of that name further up counts only when it belongs to a
 * project (a sourcemap or a .quack folder beside it), so a project may live in D:/sync/game.
 */
export function insideSyncDir(cwd: string, syncDir: string): boolean {
  const same = (a: string, b: string) => path.relative(a, b) === "";
  if (path.isAbsolute(syncDir)) {
    const below = path.relative(syncDir, cwd);
    return below === "" || (!below.startsWith("..") && !path.isAbsolute(below));
  }
  for (let at = cwd; ; at = path.dirname(at)) {
    const project = path.resolve(at, ...path.normalize(syncDir).split(path.sep).filter((s) => s && s !== ".").map(() => ".."));
    if (!same(project, at) && same(path.resolve(project, syncDir), at)) {
      if (at === cwd || [path.basename(config.sourcemapPath), ".quack"].some((mark) => fs.existsSync(path.join(project, mark)))) return true;
    }
    if (path.dirname(at) === at) return false;
  }
}
