import fs from "node:fs";
import path from "node:path";
import { isScriptFileName } from "../util/scriptFile.js";

/** Reads asked for at once; how many run is libuv's pool (READ_THREADS in a daemon the hub starts) */
const READS = 64;

/** UV_THREADPOOL_SIZE of a daemon: read once by libuv, so only what starts the process can set it */
export const READ_THREADS = 32;

/**
 * Reads every script under `dir` and keeps nothing: the next read of each comes from memory.
 *
 * The first snapshot compares each script with its file, one read after another on the daemon's one
 * thread. When Windows has not read the folder since it started, each file costs ~7 ms (its first
 * open is what is slow, not the disk): 50 of 138 connections of Anime Astral held the daemon 2 to
 * 14 s there. Studio takes 7 s or more to send the snapshot, and the daemon has nothing to do then.
 */
export async function readAhead(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir, { recursive: true });
  } catch {
    return 0; // no folder yet: nothing to read
  }
  const files = names.filter((name) => isScriptFileName(path.basename(name)));
  let next = 0;
  let read = 0;
  const reader = async () => {
    while (next < files.length) {
      try {
        await fs.promises.readFile(path.join(dir, files[next++]));
        read++;
      } catch {
        // gone or locked: the comparison reads it itself and says so
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS, files.length) }, reader));
  return read;
}
