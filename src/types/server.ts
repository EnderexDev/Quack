import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileKey } from "../analyze/tree.js";
import { Head } from "./head.js";
import type { TypeChecker } from "./luauLsp.js";

/**
 * One luau-lsp kept open for a project, asked over its language server protocol: starting one and
 * reading the definitions costs seconds, a file through an open one tens of milliseconds. It reads
 * the place's whole sourcemap: cut to its scripts, a game whose scripts reach into its screens and
 * models got 18 errors that are not there (measured 02/01/27).
 */
export interface TypeFinding {
  file: string;
  line: number;
  column: number;
  rule: string;
  message: string;
}

const REQUEST_MS = 30_000;

/**
 * A file's uri as luau-lsp writes it on Windows: a lower-case drive and an encoded colon. It names
 * a module by its uri, so another form is a second module beside the one requirers see
 */
function uriOf(file: string): string {
  return pathToFileURL(path.resolve(file)).href.replace(/^file:\/\/\/([A-Za-z]):/, (_, d: string) => `file:///${d.toLowerCase()}%3A`);
}

const stampOf = (file: string | undefined): string => {
  try {
    const st = fs.statSync(file!);
    return `${file}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
};

export class TypeServer {
  private child?: ChildProcess;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private version = 1;
  private gone?: Error;
  private stderr = "";
  private readonly changed = new Set<string>();
  /** The sourcemap as the server last read it */
  private mapStamp = "";
  private watcher?: fs.FSWatcher;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly started: Promise<void>;
  readonly key: string;

  constructor(
    private readonly checker: TypeChecker,
    readonly root: string,
    private readonly sourcemap: string | undefined,
  ) {
    this.key = TypeServer.keyOf(checker, root, sourcemap);
    this.started = this.start();
    // one that never started (Windows refuses a damaged exe at once) is not an open server
    this.started.catch((error: Error) => this.end(error));
  }

  /** What an open server stays right for; a sourcemap written again is told to it instead (check) */
  static keyOf(checker: TypeChecker, root: string, sourcemap: string | undefined): string {
    return [fileKey(root), checker.exe, stampOf(definitionsOf(checker, root)), sourcemap ?? ""].join("|");
  }

  get alive(): boolean {
    return !this.gone;
  }

  private async start(): Promise<void> {
    const tree = this.sourcemap;
    this.mapStamp = stampOf(tree);
    const settings = {
      platform: { type: "roblox" },
      sourcemap: { enabled: !!tree, autogenerate: false, ...(tree ? { sourcemapFile: tree } : {}), includeNonScripts: true },
      diagnostics: { workspace: false, strictDatamodelTypes: false },
      types: { roblox: true, definitionFiles: [] },
      fflags: { enableByDefault: true, sync: false },
    };
    let child: ChildProcess;
    try {
      child = spawn(this.checker.exe, ["lsp", "--stdio", `--definitions:@roblox=${definitionsOf(this.checker, this.root)}`], { cwd: this.root, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      // Windows refuses a damaged exe here, before there is a process
      throw new Error(`luau-lsp could not start (${(error as Error).message})`);
    }
    this.child = child;
    child.on("error", (error) => this.end(new Error(`luau-lsp could not start (${error.message})`)));
    child.on("close", (code) => this.end(new Error(`luau-lsp exited (code ${code})${this.stderr.trim() ? `: ${this.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`)));
    child.stdin!.on("error", () => {});
    child.stderr!.setEncoding("utf8").on("data", (text: string) => {
      this.stderr = (this.stderr + text).slice(-4000);
    });
    child.stdout!.on("data", (bytes: Buffer) => this.read(bytes, settings));
    const rootUri = uriOf(this.root);
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: "root" }],
      capabilities: { workspace: { configuration: true, workspaceFolders: true }, textDocument: { publishDiagnostics: {}, diagnostic: { dynamicRegistration: false } } },
    });
    this.send({ method: "initialized", params: {} });
    // it reads a required module once, and again only when told that it changed
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_event, name) => {
        // a .luaurc too: the mode and the aliases of every script under it
        if (name && /(?:\.luau?|\.luaurc)$/i.test(name)) this.changed.add(path.join(this.root, name));
      });
      this.watcher.on("error", () => {});
    } catch {
      // no recursive watch here: each request still sends the asked files' own text
    }
  }

  private end(error: Error): void {
    if (this.gone) return;
    this.gone = error;
    this.watcher?.close();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.child!.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  private request(method: string, params: object): Promise<any> {
    if (this.gone) return Promise.reject(this.gone);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // stuck: the next check starts another
        this.end(new Error(`luau-lsp did not answer ${method} in ${REQUEST_MS / 1000} s`));
        this.child?.kill();
      }, REQUEST_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  private read(bytes: Buffer, settings: object): void {
    this.buffer = Buffer.concat([this.buffer, bytes]);
    for (;;) {
      const head = this.buffer.indexOf("\r\n\r\n");
      if (head < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(this.buffer.toString("latin1", 0, head))?.[1] ?? 0);
      if (this.buffer.length < head + 4 + length) return;
      const text = this.buffer.toString("utf8", head + 4, head + 4 + length);
      this.buffer = this.buffer.subarray(head + 4 + length);
      let message: any;
      try {
        message = JSON.parse(text);
      } catch {
        continue;
      }
      if (message.id !== undefined && message.method) {
        // its settings are asked for, never sent
        const result = message.method === "workspace/configuration" ? (message.params?.items ?? []).map((i: { section?: string }) => (i.section === "luau-lsp" ? settings : null)) : null;
        this.send({ id: message.id, result });
      } else if (message.id !== undefined) {
        const p = this.pending.get(message.id);
        if (!p) continue;
        this.pending.delete(message.id);
        clearTimeout(p.timer);
        if (message.error) p.reject(new Error(message.error.message));
        else p.resolve(message.result);
      }
    }
  }

  private open(file: string, text: string): string {
    const uri = uriOf(file);
    this.send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "luau", version: this.version++, text } } });
    return uri;
  }

  private closeDocument(uri: string): void {
    this.send({ method: "textDocument/didClose", params: { textDocument: { uri } } });
  }

  /** The errors of a file as `text`; Luau's own lint warnings are left to Quack's linter */
  private async diagnose(file: string, text: string): Promise<TypeFinding[]> {
    const uri = this.open(file, text);
    try {
      return await this.ask(file, uri);
    } finally {
      this.closeDocument(uri);
    }
  }

  private async ask(file: string, uri: string): Promise<TypeFinding[]> {
    const answer = await this.request("textDocument/diagnostic", { textDocument: { uri } });
    return (answer?.items ?? [])
      .filter((d: any) => d.severity === undefined || d.severity === 1)
      .map((d: any) => ({
        file,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        rule: d.code === "SyntaxError" ? "syntax-error" : "type-error",
        message: String(d.message).split("\n")[0].replace(/^\w+Error: /, ""),
      }));
  }

  /**
   * The findings less the ones the files had at git's HEAD. Every script changed since is opened as
   * HEAD has it, so an error that comes from a module a file requires is a new one
   */
  private async sinceHead(found: TypeFinding[]): Promise<TypeFinding[]> {
    const files = [...new Set(found.map((f) => f.file))];
    if (!files.length) return found;
    const head = await Head.of(this.root, files);
    const opened = new Map(head.changed.map(({ file, text }) => [fileKey(file), this.open(file, text)]));
    const gone = head.changed.filter(({ file }) => !fs.existsSync(file)).map(({ file }) => file);
    const fresh: TypeFinding[] = [];
    try {
      for (const file of files) {
        const mine = found.filter((f) => f.file === file);
        const text = head.textOf(file);
        if (text === null) {
          fresh.push(...mine);
          continue;
        }
        const uri = opened.get(fileKey(file));
        const before = uri ? await this.ask(file, uri) : await this.diagnose(file, text);
        const places = await head.placesOf(file);
        const known = new Map<string, number>();
        for (const f of before) {
          // a script deleted since is gone from the sourcemap too: HEAD could require it, this cannot
          if (f.message.startsWith("Unknown require") && gone.some((file) => requires(f.message, this.root, file))) continue;
          const id = `${places.old(f.line)} ${f.message}`;
          known.set(id, (known.get(id) ?? 0) + 1);
        }
        for (const f of mine) {
          const id = `${places.now(f.line)} ${f.message}`;
          const n = known.get(id) ?? 0;
          if (n) known.set(id, n - 1);
          else fresh.push(f);
        }
      }
    } finally {
      for (const uri of opened.values()) this.closeDocument(uri);
    }
    return fresh;
  }

  /** Each file's type errors; `onlyNew` leaves out the ones the file already had at git's HEAD */
  check(files: string[], onlyNew = false): Promise<TypeFinding[]> {
    const run = this.queue.catch(() => {}).then(async () => {
      await this.started;
      const map = stampOf(this.sourcemap);
      if (this.sourcemap && map !== this.mapStamp) {
        this.mapStamp = map;
        this.changed.add(this.sourcemap);
      }
      if (this.changed.size) {
        const changes = [...this.changed].map((f) => ({ uri: uriOf(f), type: fs.existsSync(f) ? 2 : 3 }));
        this.changed.clear();
        this.send({ method: "workspace/didChangeWatchedFiles", params: { changes } });
      }
      // all opened, then asked, then closed: opening or closing one makes the checker start again on
      // every module that reaches it (150 files of a game whose modules require each other in a
      // circle: 17 s, over a minute one by one)
      const found: TypeFinding[] = [];
      const opened: [file: string, uri: string][] = [];
      try {
        for (const file of files) opened.push([file, this.open(file, fs.readFileSync(file, "utf8"))]);
        for (const [file, uri] of opened) found.push(...(await this.ask(file, uri)));
      } finally {
        for (const [, uri] of opened) this.closeDocument(uri);
      }
      return onlyNew ? this.sinceHead(found) : found;
    });
    this.queue = run;
    return run;
  }

  stop(): void {
    this.end(new Error("the type checker was stopped"));
    this.child?.kill();
  }
}

/**
 * Whether a message about a require names this script: by its file (written .lua for one the
 * sourcemap does not have) or by its place in the game
 */
function requires(message: string, root: string, file: string): boolean {
  const plain = (text: string) => text.replace(/\\/g, "/").toLowerCase();
  // sync/ReplicatedStorage/Pack/init.luau is .../ReplicatedStorage/Pack
  const module = (p: string) => plain(p).replace(/(?:\.(?:server|client))?\.luau?$/, "").replace(/\/init$/, "");
  // `file [game/Place]`, or one of the two: a name may hold brackets of its own
  const [, whole, place] = /^(.*?)(?: \[(game\/.*)\])?$/.exec(plain(message.replace(/^Unknown require: /, "")))!;
  const inGame = `game/${module(path.relative(path.join(root, "sync"), file))}`;
  return module(whole) === module(path.resolve(file)) || whole === inGame || place === inGame;
}

/** The project's own definitions (.luau/globalTypes.d.luau), else the ones Quack carries */
export function definitionsOf(checker: TypeChecker, root: string): string {
  const own = path.join(root, ".luau", "globalTypes.d.luau");
  return fs.existsSync(own) ? own : checker.definitions;
}
