import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { BUNDLED } from "../bundled.js";
import type { ResidentAnswer, ResidentRequest } from "./resident.js";

/**
 * The hub's side of the resident analysis: one worker thread (worker.ts), started on the first
 * run and stopped after a while with no run, which frees the parses it keeps (~340 MB for a
 * place the size of the Astral). Runs queue in the worker one at a time.
 */
export interface AnalysisServiceOptions {
  /** The worker's file; default: next to this one (analysis-worker.mjs in the app's bundle) */
  workerFile?: string;
  /** Stop the worker after this long with no run (default 10 minutes) */
  idleMs?: number;
  log?: (line: string) => void;
}

export function defaultWorkerFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return BUNDLED ? path.join(here, "analysis-worker.mjs") : path.join(here, "worker.js");
}

interface Queued {
  message: object;
  timeoutMs: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

export class AnalysisService {
  private worker?: Worker;
  private nextId = 1;
  private active?: { id: number; timer: NodeJS.Timeout; resolve: (value: any) => void; reject: (error: Error) => void };
  private readonly queue: Queued[] = [];
  private idleTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly options: AnalysisServiceOptions = {}) {}

  /** Whether the worker is running (holding parses) */
  get loaded(): boolean {
    return !!this.worker;
  }

  run(request: ResidentRequest, timeoutMs = 60_000): Promise<ResidentAnswer> {
    return this.send({ request }, timeoutMs);
  }

  /** Quack Test: the spec files of a project whose requires reach one of `files` */
  reach(request: { root: string; files: string[]; placeFolders: string[] }, timeoutMs = 60_000): Promise<string[]> {
    return this.send({ reach: request }, timeoutMs);
  }

  /** Forgets one project's parses (its place was unregistered), or every one */
  drop(root?: string): Promise<void> {
    if (!this.worker) return Promise.resolve();
    return this.send({ drop: root ?? true }, 10_000);
  }

  stop(): void {
    this.stopped = true;
    this.terminate("the hub is stopping");
  }

  private send(message: object, timeoutMs: number): Promise<any> {
    if (this.stopped) return Promise.reject(new Error("the hub is stopping"));
    return new Promise((resolve, reject) => {
      this.queue.push({ message, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  /** Dispatch one request at a time so each timeout counts only its own run time, never queue wait */
  private pump(): void {
    if (this.active || this.stopped) return;
    const next = this.queue.shift();
    if (!next) {
      this.touch();
      return;
    }
    const worker = this.ensure();
    const id = this.nextId++;
    this.touch();
    const timer = setTimeout(() => {
      if (this.active?.id !== id) return;
      this.active = undefined;
      next.reject(new Error(`the analysis took over ${Math.round(next.timeoutMs / 1000)} s`));
      this.terminate("a run timed out");
    }, next.timeoutMs);
    this.active = { id, timer, resolve: next.resolve, reject: next.reject };
    worker.postMessage({ id, ...next.message });
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.options.workerFile ?? defaultWorkerFile());
    worker.unref();
    worker.on("message", (m: { id: number; ok: boolean; answer?: unknown; error?: string }) => {
      const a = this.active;
      if (!a || a.id !== m.id) return;
      clearTimeout(a.timer);
      this.active = undefined;
      if (m.ok) a.resolve(m.answer);
      else a.reject(new Error(m.error ?? "the analysis failed"));
      this.pump();
    });
    worker.on("error", (error) => {
      if (this.worker !== worker) return;
      this.options.log?.(`Analysis thread failed: ${error.message}`);
      this.terminate(error.message);
    });
    worker.on("exit", () => {
      if (this.worker === worker) this.terminate("the analysis thread exited");
    });
    this.worker = worker;
    return worker;
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.active && !this.queue.length) this.terminate();
    }, this.options.idleMs ?? 10 * 60_000);
    this.idleTimer.unref();
  }

  private terminate(why?: string): void {
    const worker = this.worker;
    this.worker = undefined;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.active) {
      clearTimeout(this.active.timer);
      const a = this.active;
      this.active = undefined;
      a.reject(new Error(why ?? "the analysis thread stopped"));
    }
    const err = new Error(why ?? "the analysis thread stopped");
    for (const q of this.queue.splice(0)) q.reject(err);
    void worker?.terminate();
  }
}
