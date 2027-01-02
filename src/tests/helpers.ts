import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Dpapi } from "../cloud/vault.js";
import { runControl, type ControlContext } from "../control/commands.js";
import { flavorInfo } from "../control/hubClient.js";
import { serveMcp } from "../control/mcp.js";
import type { InstanceData } from "../ipc/messages.js";
import type { PlaceQueue } from "../queue/queue.js";
import { RojoSnapshotBuilder } from "../snapshot/rojo/index.js";
import { removeDir } from "./removeDir.js";

export const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 15000, every = 50): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    // Which wait ran out: a bare "timed out" did not say, the one time a run failed under load
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${check.toString().slice(0, 160)}`);
    await wait(every);
  }
}

/** A raw HTTP call, so tests can send the headers a browser would (fetch may drop Origin); a string body goes as it is */
export function call(port: number, method: "GET" | "POST", target: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
    // A fresh connection each call: a kept-alive one dies with the hub a test restarts
    const req = http.request({
      host: "127.0.0.1", port, method, path: target, agent: false,
      headers: { ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let answer: any;
        try {
          answer = JSON.parse(text || "null");
        } catch {
          answer = text;
        }
        resolve({ status: res.statusCode ?? 0, body: answer });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** Writes `project` as the folder's default.project.json and builds it */
export function buildProject(dir: string, project: object): Promise<InstanceData[]> {
  fs.writeFileSync(path.join(dir, "default.project.json"), JSON.stringify(project, null, 2), "utf8");
  return new RojoSnapshotBuilder({ cwd: dir, projectFile: "default.project.json" }).build();
}

/** DPAPI stand-in: reversible, and never the key's own bytes on disk */
export const fakeDpapi: Dpapi = {
  protect: async (b) => Buffer.from([...b].reverse().map((x) => x ^ 0x5a)),
  unprotect: async (b) => Buffer.from([...b].map((x) => x ^ 0x5a).reverse()),
};

/** One command line run in this process, with nobody at the terminal; `text` is both outputs in order */
export async function runCli(argv: string[], context: Partial<ControlContext> & Pick<ControlContext, "client" | "cwd">): Promise<{ code: number; out: string; err: string; text: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const both: string[] = [];
  const code = await runControl(argv, {
    info: flavorInfo("dev"),
    out: (l) => void (out.push(l), both.push(l)),
    err: (l) => void (err.push(l), both.push(l)),
    confirm: async () => false,
    interactive: false,
    color: false,
    openUri: async () => {},
    ...context,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), text: both.join("\n") };
}

/** An MCP client on a pipe to serveMcp: `call` sends one request and returns its answer */
export function mcpClient(context: Partial<ControlContext> & Pick<ControlContext, "client" | "cwd">) {
  const input = new PassThrough();
  const output = new PassThrough();
  const answers = new Map<number, (message: any) => void>();
  let buffer = "";
  output.on("data", (chunk) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      answers.get(message.id)?.(message);
    }
  });
  const done = serveMcp(input, output, { info: flavorInfo("dev"), openUri: async () => {}, ...context });
  let next = 1;
  const call = (method: string, params?: object): Promise<any> => {
    const id = next++;
    return new Promise((resolve) => {
      answers.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  const tool = async (name: string, args: object = {}) => (await call("tools/call", { name, arguments: args })).result;
  const close = () => {
    input.end();
    return done;
  };
  return { call, tool, close, write: (line: string) => input.write(`${line}\n`) };
}

/** Ends a test's queue and removes its folder */
export async function endQueue(queue: PlaceQueue, tmp: string): Promise<void> {
  queue.stop();
  await queue.idle();
  // The runner schedules a save on its way out: stop() again runs it now, before the folder goes
  queue.stop();
  await removeDir(tmp);
}
