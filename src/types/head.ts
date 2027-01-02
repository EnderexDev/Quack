import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileKey } from "../analyze/tree.js";

/**
 * A project as git's HEAD has it, for `quack types --new`: which of its scripts changed since, each
 * one's text then, and where a line of then is now. Git that cannot answer is an error said, never
 * "everything is new" nor "nothing is".
 */
export class Head {
  private constructor(
    private readonly root: string,
    /** Scripts changed or deleted since HEAD, by fileKey */
    private readonly texts: Map<string, { file: string; text: string }>,
    /** Scripts HEAD does not have, by fileKey */
    private readonly added: Set<string>,
  ) {}

  /** `files` are the ones that will be asked about */
  static async of(root: string, files: string[]): Promise<Head> {
    const status = (await git(root, ["diff", "--name-status", "--relative", "--no-renames", "-z", "HEAD", "--", "*.luau", "*.lua"])).split("\0");
    const texts = new Map<string, { file: string; text: string }>();
    const added = new Set<string>();
    const changed: string[] = [];
    for (let i = 0; i + 1 < status.length; i += 2) {
      const file = path.join(root, status[i + 1]);
      if (status[i] === "A") added.add(fileKey(file));
      else changed.push(file);
    }
    for (let i = 0; i < changed.length; i += 16) {
      // from the root: a deleted script's own folder may be gone too
      await Promise.all(changed.slice(i, i + 16).map(async (file) => texts.set(fileKey(file), { file, text: await git(root, ["show", `HEAD:./${relative(root, file)}`]) })));
    }
    // a file git does not follow is in no diff
    const tracked = new Set((await git(root, ["ls-files", "-z", "--", "*.luau", "*.lua"])).split("\0").filter(Boolean).map((f) => fileKey(path.join(root, f))));
    for (const f of files) if (!tracked.has(fileKey(f)) && !texts.has(fileKey(f))) added.add(fileKey(f));
    return new Head(root, texts, added);
  }

  /** Every script that was another text, or that is gone */
  get changed(): { file: string; text: string }[] {
    return [...this.texts.values()];
  }

  /** The file's text then; null when HEAD does not have it */
  textOf(file: string): string | null {
    const key = fileKey(file);
    return this.added.has(key) ? null : (this.texts.get(key)?.text ?? fs.readFileSync(file, "utf8"));
  }

  /**
   * Names the place of a line, the same for a line of then and the one it is now: a line no edit
   * touched is its number now, one inside an edit is that edit
   */
  async placesOf(file: string): Promise<{ old: (line: number) => string; now: (line: number) => string }> {
    const diff = this.texts.has(fileKey(file)) ? await git(this.root, ["diff", "--no-color", "--no-ext-diff", "-U0", "HEAD", "--", relative(this.root, file)]) : "";
    const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
      const [oldStart, oldCount, newStart, newCount] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3]), Number(m[4] ?? 1)];
      return { oldStart, oldCount, newStart, newCount };
    });
    return {
      old: (line) => {
        let moved = 0;
        for (const [i, h] of hunks.entries()) {
          if (line >= h.oldStart && line < h.oldStart + h.oldCount) return `edit ${i}`;
          // a hunk that only adds names the line before it
          if (line >= h.oldStart + h.oldCount + (h.oldCount ? 0 : 1)) moved += h.newCount - h.oldCount;
        }
        return `line ${line + moved}`;
      },
      now: (line) => {
        for (const [i, h] of hunks.entries()) if (line >= h.newStart && line < h.newStart + h.newCount) return `edit ${i}`;
        return `line ${line}`;
      },
    };
  }
}

const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true, timeout: 20_000 }, (error, out, stderr) => {
      if (error) reject(new Error(`--new compares with git's HEAD, and git could not answer: ${(stderr || error.message).trim().split("\n")[0]}`));
      else resolve(out);
    });
  });
}
