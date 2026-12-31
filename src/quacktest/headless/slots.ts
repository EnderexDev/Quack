import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * How many headless Studios run at once on this machine, whoever started them: 8 of small places or
 * 3 of large ones (measured 30/12/26 on 64 GB: 8 small ones 8.5 GB, 3 of Anime Astral 11.6 GB, and a
 * fourth of it was where a Studio hung). Every run, of any session and any Quack build, takes its
 * slots from one file, so two runs never pass the cap together. Small and large share one budget.
 *
 * The file is only read and written under a lock the system itself drops when its holder dies (a
 * named pipe). An entry whose run died is cleaned by the next one that looks: its Studio, if it is
 * still there and still has that run's copy open, is ended first.
 */
export type PlaceSize = "small" | "large";

export const CAPS: Record<PlaceSize, number> = { small: 8, large: 3 };
const BUDGET = 24;
const WEIGHT: Record<PlaceSize, number> = { small: BUDGET / CAPS.small, large: BUDGET / CAPS.large };

const GB = 1024 ** 3;
/** What one Studio takes in play (measured: 1.3 GB and 3.9 GB), and what must stay free after it */
export const NEEDS: Record<PlaceSize, number> = { small: 1.5 * GB, large: 4 * GB };
export const KEEP_FREE = 4 * GB;
/** A Studio started this recently has not taken its memory yet: it is counted on top */
const WARMING_MS = 30_000;
const BEAT_MS = 10_000;
/** A run that stopped beating this long ago is gone, even if another process has its pid now */
const STALE_MS = 120_000;

interface Entry {
  id: string;
  /** The run's process */
  pid: number;
  size: PlaceSize;
  at: number;
  beat: number;
  /** The Studio it started and the copy that Studio has open */
  studio?: { pid: number; copy: string };
}

export interface SlotSystem {
  freeMemory: () => number;
  alive: (pid: number) => boolean;
  commandLine: (pid: number) => Promise<string>;
  killTree: (pid: number) => Promise<void>;
}

const run = (file: string, args: string[]) => new Promise<string>((resolve) => execFile(file, args, { windowsHide: true, timeout: 15_000 }, (_error, stdout) => resolve(String(stdout ?? ""))));

export const realSystem: SlotSystem = {
  freeMemory: () => os.freemem(),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  commandLine: async (pid) => {
    if (process.platform !== "win32") return "";
    return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`]);
  },
  killTree: async (pid) => {
    if (process.platform === "win32") await run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
    else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  },
};

export interface Slot {
  /** The Studio now using it, for whoever cleans up after this run */
  studio(pid: number, copy: string): Promise<void>;
  release(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Slots {
  private readonly file: string;
  private readonly lockKey: string;
  private readonly mine = new Set<string>();
  private beating?: NodeJS.Timeout;

  constructor(private readonly dir: string, private readonly system: SlotSystem = realSystem) {
    this.file = path.join(dir, "slots.json");
    const key = createHash("sha256").update(path.resolve(dir).toLowerCase()).digest("hex").slice(0, 16);
    this.lockKey = key;
  }

  /** Takes a slot, or says why there is none now */
  async tryTake(size: PlaceSize): Promise<Slot | { full: string }> {
    return this.locked(async () => {
      const entries = await this.recovered();
      const used = entries.reduce((sum, e) => sum + WEIGHT[e.size], 0);
      if (used + WEIGHT[size] > BUDGET) {
        return { full: `${entries.length} headless Studio${entries.length === 1 ? " is" : "s are"} running on this machine (at most ${CAPS.small} of small places or ${CAPS.large} of large ones)` };
      }
      const now = Date.now();
      const warming = entries.filter((e) => now - e.at < WARMING_MS).reduce((sum, e) => sum + NEEDS[e.size], 0);
      const free = this.system.freeMemory();
      if (free - warming < NEEDS[size] + KEEP_FREE) {
        return { full: `too little free memory (${(free / GB).toFixed(1)} GB free${warming ? `, ${(warming / GB).toFixed(1)} GB of it for Studios still opening` : ""}; a ${size} place needs ${NEEDS[size] / GB} GB with ${KEEP_FREE / GB} GB left over)` };
      }
      const id = randomUUID();
      this.write([...entries, { id, pid: process.pid, size, at: now, beat: now }]);
      this.mine.add(id);
      this.beat();
      return {
        studio: (pid, copy) => this.locked(async () => this.write(this.read().map((e) => (e.id === id ? { ...e, at: Date.now(), studio: { pid, copy } } : e)))),
        release: async () => {
          if (!this.mine.delete(id)) return;
          if (!this.mine.size) clearInterval(this.beating);
          await this.locked(async () => this.write(this.read().filter((e) => e.id !== id)));
        },
      };
    });
  }

  /**
   * One Studio of ours at a time, on the whole machine, from its start to the end of its sign-in.
   * Studios started in the same instant fight over the sign-in Windows keeps for them: on 31/12/26
   * seven of eight found none and ended, and an hour later four at once lost it for good, so the user
   * had to sign in again.
   */
  signIn<T>(work: () => Promise<T>): Promise<T> {
    return this.locked(work, "-signin", 30 * 60_000);
  }

  /** Cleans up after runs that died */
  recover(): Promise<void> {
    return this.locked(async () => {
      await this.recovered();
    });
  }

  private async recovered(): Promise<Entry[]> {
    const entries = this.read();
    const now = Date.now();
    const kept: Entry[] = [];
    for (const e of entries) {
      if (this.mine.has(e.id) || (this.system.alive(e.pid) && now - e.beat < STALE_MS)) {
        kept.push(e);
        continue;
      }
      // the pid may be someone else's by now: only a process that has this run's own copy open
      if (e.studio && this.system.alive(e.studio.pid) && (await this.system.commandLine(e.studio.pid)).includes(path.basename(e.studio.copy))) {
        await this.system.killTree(e.studio.pid);
      }
    }
    if (kept.length !== entries.length) this.write(kept);
    return kept;
  }

  private beat(): void {
    clearInterval(this.beating);
    this.beating = setInterval(() => {
      void this.locked(async () => this.write(this.read().map((e) => (this.mine.has(e.id) ? { ...e, beat: Date.now() } : e)))).catch(() => {});
    }, BEAT_MS);
    this.beating.unref();
  }

  private read(): Entry[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const entries = JSON.parse(text);
      const whole = (e: any) => e && typeof e.id === "string" && Number.isInteger(e.pid) && (e.size === "small" || e.size === "large") && Number.isFinite(e.at) && Number.isFinite(e.beat) && (e.studio === undefined || (Number.isInteger(e.studio?.pid) && typeof e.studio?.copy === "string"));
      if (Array.isArray(entries) && entries.every(whole)) return entries;
    } catch {
      // said below
    }
    // never taken as "none running": that could pass the cap
    throw new Error(`${this.file} cannot be read: with no headless Studio running, delete it`);
  }

  private write(entries: Entry[]): void {
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(entries));
    fs.renameSync(temp, this.file);
  }

  /** One holder at a time on the machine; within this process too, since the name is taken once */
  private async locked<T>(work: () => Promise<T>, name = "", patience = 60_000): Promise<T> {
    fs.mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + patience;
    let server: net.Server | null;
    while (!(server = await this.listen(name))) {
      if (Date.now() > deadline) throw new Error(`the headless slots stayed locked for ${patience / 1000} s`);
      await sleep(10 + Math.random() * 30);
    }
    try {
      return await work();
    } finally {
      const held = server;
      await new Promise<void>((r) => held.close(() => r()));
    }
  }

  private listen(name: string): Promise<net.Server | null> {
    const lockName = process.platform === "win32" ? `\\\\.\\pipe\\quack-headless-${this.lockKey}${name}` : path.join(os.tmpdir(), `quack-headless-${this.lockKey}${name}.sock`);
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => socket.destroy());
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EADDRINUSE" && error.code !== "EACCES") return reject(error);
        if (process.platform === "win32") return resolve(null);
        // a socket file outlives its process: nobody answering means nobody holds it
        const probe = net.connect(lockName);
        probe.once("connect", () => (probe.destroy(), resolve(null)));
        probe.once("error", (e: NodeJS.ErrnoException) => {
          if (e.code === "ECONNREFUSED") fs.rmSync(lockName, { force: true });
          resolve(null);
        });
      });
      server.listen(lockName, () => resolve(server));
    });
  }
}

/** Above these a place is large whatever the project says; below the second pair it is small on its own */
export const LARGE_AT = { bytes: 5 * 1024 ** 2, instances: 50_000 };
export const SMALL_AT = { bytes: 1024 ** 2, instances: 20_000 };

/**
 * Small or large, which picks the cap. The file decides at both ends; in between, or when its count
 * is unknown, it is large unless the project says small ("size" in tests/headless.json).
 */
export function placeSize(bytes: number, instances: number | undefined, said?: PlaceSize): PlaceSize {
  if (said === "large" || bytes >= LARGE_AT.bytes || (instances ?? 0) >= LARGE_AT.instances) return "large";
  if (said === "small") return "small";
  return instances !== undefined && bytes <= SMALL_AT.bytes && instances <= SMALL_AT.instances ? "small" : "large";
}
