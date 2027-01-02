import { spawn, type ChildProcess } from "node:child_process";

/**
 * One session with Roblox's StudioMCP.exe over stdio, kept open for a headless run (studioAwake.ts
 * opens one per call instead). A Studio that died never answers a call, so every call has its own
 * limit, and whoever calls also watches the Studio's process.
 */
export interface CallResult {
  ok: boolean;
  text: string;
}

export class McpTimeout extends Error {}
export class McpGone extends Error {}

/** A program and the arguments that come before the caller's own (tests run a fake through node) */
export type Program = [string, ...string[]];

export class StudioMcpClient {
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, { resolve: (message: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 0;
  private gone?: Error;

  constructor(program: Program) {
    this.child = spawn(program[0], [...program.slice(1), "--stdio"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.child.on("error", (error) => this.end(`StudioMCP.exe did not start: ${error.message}`));
    this.child.on("exit", (code) => this.end(`StudioMCP.exe ended (code ${code})`));
    this.child.stdin!.on("error", () => {});
    let buffer = "";
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // not a JSON-RPC line
        }
        if (message.method !== undefined) {
          // a request of the server's own must be answered, or it waits on us
          if (message.id !== undefined) this.send({ id: message.id, error: { code: -32601, message: "not supported" } });
          continue;
        }
        const call = this.waiting.get(message.id);
        if (!call) continue;
        this.waiting.delete(message.id);
        clearTimeout(call.timer);
        call.resolve(message);
      }
    });
  }

  get alive(): boolean {
    return !this.gone;
  }

  async initialize(ms: number): Promise<void> {
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "quack", version: "1" } }, ms);
    this.send({ method: "notifications/initialized" });
  }

  async call(name: string, args: object, ms: number): Promise<CallResult> {
    const message = await this.rpc("tools/call", { name, arguments: args }, ms);
    const text = (message.result?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
    return { ok: !message.error && !message.result?.isError, text: text || (message.error ? String(message.error.message ?? JSON.stringify(message.error)) : "") };
  }

  kill(): void {
    this.end("StudioMCP.exe was closed by Quack");
    this.child.kill();
  }

  private rpc(method: string, params: object, ms: number): Promise<any> {
    if (this.gone) return Promise.reject(this.gone);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new McpTimeout(`no answer in ${Math.round(ms / 100) / 10} s`));
      }, ms);
      this.waiting.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  private send(message: object): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private end(why: string): void {
    if (this.gone) return;
    this.gone = new McpGone(why);
    for (const call of this.waiting.values()) {
      clearTimeout(call.timer);
      call.reject(this.gone);
    }
    this.waiting.clear();
  }
}
