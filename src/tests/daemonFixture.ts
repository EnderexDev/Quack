import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import { SyncDaemon } from "../index.js";
import { removeDir } from "./removeDir.js";

export interface DaemonOptions {
  /** The project's folder, the caller's to remove; without it, a temp folder made and removed here */
  root?: string;
  /** Where the scripts sync, inside that folder; without it, the folder itself */
  syncDir?: string;
  /** Turns the disk to Studio side on */
  liveFsSync?: boolean;
  deleteOrphansOnConnect?: boolean;
  createAnswerMs?: number;
}

/** A SyncDaemon on a free port over one folder, stopped and the config put back whatever the body does */
export async function withDaemon<T>(options: DaemonOptions, body: (ctx: { daemon: SyncDaemon; tmp: string }) => Promise<T>): Promise<T> {
  const tmp = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "quack-test-"));
  const prev = { ...config };
  const prevAnswerMs = SyncDaemon.createAnswerMs;
  let daemon: SyncDaemon | undefined;
  try {
    config.syncDir = path.join(tmp, options.syncDir ?? "");
    config.sourcemapPath = path.join(tmp, "sourcemap.json");
    config.port = 0;
    if (options.liveFsSync) config.liveFsSync = { ...prev.liveFsSync, enabled: true };
    if (options.deleteOrphansOnConnect !== undefined) config.deleteOrphansOnConnect = options.deleteOrphansOnConnect;
    if (options.createAnswerMs !== undefined) SyncDaemon.createAnswerMs = options.createAnswerMs;
    daemon = new SyncDaemon();
    return await body({ daemon, tmp });
  } finally {
    try {
      await daemon?.stop();
    } finally {
      SyncDaemon.createAnswerMs = prevAnswerMs;
      Object.assign(config, prev);
      if (!options.root) await removeDir(tmp);
    }
  }
}

/** Every message the daemon sends Studio from here on, as if one were connected */
export function recordSent(daemon: SyncDaemon): any[] {
  const sent: any[] = [];
  (daemon as any).ipc.send = (message: any) => {
    sent.push(message);
    return true;
  };
  return sent;
}
