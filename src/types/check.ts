import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { borrowedSourcemap, projectRoot } from "../analyze/locator.js";
import { fileKey } from "../analyze/tree.js";
import { findTypeChecker, LUAU_LSP_VERSION } from "./luauLsp.js";
import { definitionsOf, TypeServer, type TypeFinding } from "./server.js";

/**
 * `quack types`: the type errors of a project's scripts, by Luau's own checker (luauLsp.ts). The
 * hub keeps a server open per project (TypeService), so a file costs milliseconds; with no hub the
 * command starts one for the run. The whole project goes through `luau-lsp analyze`, one process
 * for every file.
 */
export interface TypeRequest {
  root: string;
  /** Absolute; none: every script of the project */
  files: string[];
  /** Only the errors the files did not have at git's HEAD */
  onlyNew?: boolean;
}

export interface TypeReport {
  root: string;
  findings: TypeFinding[];
  files: number;
  ms: number;
  error?: string;
}

const NOT_HERE = `luau-lsp ${LUAU_LSP_VERSION}, or its Roblox definitions, is not installed with this Quack (a checkout gets both with \`node scripts/fetch-luau-lsp.mjs\`)`;

async function sourcemapOf(root: string, placeFolders?: () => Promise<string[]>): Promise<string | undefined> {
  const own = path.join(root, "sourcemap.json");
  if (fs.existsSync(own)) return own;
  return placeFolders ? await borrowedSourcemap(root, placeFolders).catch(() => undefined) : undefined;
}

interface Open {
  server: TypeServer;
  /** Checks going on now: a server at work is never closed for being old */
  busy: number;
  timer?: NodeJS.Timeout;
}

/** The hub's open servers: one per project, the two used last, each closed after a while unused */
export class TypeService {
  private readonly open = new Map<string, Open>();
  /** Replaced while at work (new definitions): each ends with its last check */
  private readonly retired = new Set<Open>();
  private stopped = false;

  constructor(private readonly options: { placeFolders: () => Promise<string[]>; idleMs?: number; max?: number }) {}

  get size(): number {
    return this.open.size;
  }

  async check(asked: TypeRequest): Promise<TypeReport> {
    const started = Date.now();
    // the same file by two names is one
    const req = { ...asked, files: [...new Map(asked.files.map((f) => [fileKey(f), path.resolve(f)])).values()] };
    const root = path.resolve(req.root);
    // `luau-lsp analyze` takes its own folder's name in Windows' code page: in one with an accent no
    // require was found. The server is told it in UTF-8
    if (!req.files.length && process.platform === "win32" && /[^\x00-\x7f]/.test(root)) {
      try {
        req.files = scriptsOf(root);
      } catch {
        // checkAll says why
      }
    }
    const answer = (findings: TypeFinding[], error?: string): TypeReport => ({ root, findings, files: req.files.length, ms: Date.now() - started, ...(error ? { error } : {}) });
    const checker = findTypeChecker();
    if (!checker) return answer([], NOT_HERE);
    if (!req.files.length) return checkAll(root, this.options.placeFolders);
    const sourcemap = await sourcemapOf(root, this.options.placeFolders);
    if (this.stopped) return answer([], "the hub is stopping");
    const id = fileKey(root);
    let entry = this.open.get(id);
    if (entry && (!entry.server.alive || entry.server.key !== TypeServer.keyOf(checker, root, sourcemap))) {
      if (entry.busy && entry.server.alive) {
        this.open.delete(id);
        this.retired.add(entry);
      } else this.close(id);
      entry = undefined;
    }
    const mine: Open = entry ?? { server: new TypeServer(checker, root, sourcemap), busy: 0 };
    clearTimeout(mine.timer);
    mine.busy++;
    // set again last: the map's first is the one used longest ago
    this.open.delete(id);
    this.open.set(id, mine);
    try {
      return answer(await mine.server.check(req.files, req.onlyNew));
    } catch (error) {
      // a file that went away is this answer's error only; a server that died is not kept
      if (!mine.server.alive && this.open.get(id) === mine) this.close(id);
      return answer([], (error as Error).message);
    } finally {
      mine.busy--;
      if (!mine.busy && this.retired.delete(mine)) mine.server.stop();
      if (!mine.busy && this.open.get(id) === mine) {
        mine.timer = setTimeout(() => this.close(id), this.options.idleMs ?? 10 * 60_000);
        mine.timer.unref();
      }
      for (const [other, e] of [...this.open]) {
        if (this.open.size <= (this.options.max ?? 2)) break;
        if (!e.busy) this.close(other);
      }
    }
  }

  private close(id: string): void {
    const entry = this.open.get(id);
    if (!entry) return;
    this.open.delete(id);
    clearTimeout(entry.timer);
    entry.server.stop();
  }

  stop(): void {
    this.stopped = true;
    for (const id of [...this.open.keys()]) this.close(id);
    for (const entry of this.retired) entry.server.stop();
    this.retired.clear();
  }
}

/** How long the whole project may take */
const ALL_MS = 5 * 60_000;

/** The folder of a project's scripts */
const scriptsFolder = (root: string) => (fs.existsSync(path.join(root, "sync")) ? path.join(root, "sync") : root);

function scriptsOf(root: string): string[] {
  return fs.readdirSync(scriptsFolder(root), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.luau?$/i.test(e.name)).map((e) => path.join(e.parentPath, e.name));
}

/** `luau-lsp analyze` over the whole project */
async function checkAll(root: string, placeFolders?: () => Promise<string[]>): Promise<TypeReport> {
  const started = Date.now();
  const checker = findTypeChecker();
  const folder = scriptsFolder(root);
  const report = (findings: TypeFinding[], files: number, error?: string): TypeReport => ({ root, findings, files, ms: Date.now() - started, ...(error ? { error } : {}) });
  if (!checker) return report([], 0, NOT_HERE);
  const sourcemap = await sourcemapOf(root, placeFolders);
  let files: number;
  try {
    files = scriptsOf(root).length;
  } catch (error) {
    return report([], 0, `the project's scripts could not be read (${(error as Error).message})`);
  }
  const args = ["analyze", "--platform=roblox", "--no-strict-dm-types", `--definitions:@roblox=${definitionsOf(checker, root)}`, ...(sourcemap ? [`--sourcemap=${sourcemap}`] : []), folder];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(checker.exe, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      // Windows refuses a damaged exe here, before there is a process
      return resolve(report([], files, `luau-lsp could not start (${(error as Error).message})`));
    }
    // the errors come on stderr, with its own notes among them
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => out.push(b));
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill();
    }, ALL_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve(report([], files, `luau-lsp could not start (${error.message})`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (late) return resolve(report([], files, `luau-lsp analyze took over ${ALL_MS / 60_000} minutes and was stopped: name the files to check`));
      const text = Buffer.concat(out).toString("utf8");
      // 0: nothing found, 1: something was; anything else is a crash or the time limit, and a 1 with
      // no finding in it is a failure, never a clean project
      if (code !== 0 && !(code === 1 && /\(\d+,\d+\): \w+: /.test(text))) {
        return resolve(report([], files, `luau-lsp analyze failed (code ${code}): ${text.trim().split(/\r?\n/).slice(-3).join(" | ")}`));
      }
      resolve(report(analyzeFindings(text, root), files));
    });
  });
}

/**
 * The errors of `luau-lsp analyze`: `file [game/Path](line,column): TypeError: message`, the part in
 * brackets only for a script of the tree; a lint warning has its rule's name there. (Its plain format calls every one a warning and exits 0: measured 02/01/27)
 */
export function analyzeFindings(text: string, root: string): TypeFinding[] {
  const out: TypeFinding[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(.+?)(?: \[game\/.*\])?\((\d+),(\d+)\): (TypeError|SyntaxError): (.*)$/.exec(line);
    if (!m) continue;
    out.push({ file: path.resolve(root, m[1]), line: Number(m[2]), column: Number(m[3]), rule: m[4] === "SyntaxError" ? "syntax-error" : "type-error", message: m[5] });
  }
  return out;
}

export interface TypesCommand {
  cwd: string;
  root?: string;
  files: string[];
  onlyNew: boolean;
  json: boolean;
  out: (line: string) => void;
  /** Asks the hub's open server; null with no hub, or one too old for it */
  hub?: (body: TypeRequest) => Promise<TypeReport | null>;
  placeFolders?: () => Promise<string[]>;
}

/** Exit 0 when nothing is found, 1 when something is or it could not run */
export async function runTypes(c: TypesCommand): Promise<number> {
  const say = (message: string) => {
    c.out(c.json ? JSON.stringify({ error: message }) : message);
    return 1;
  };
  const start = c.root ? path.resolve(c.cwd, c.root) : c.files[0] ? path.resolve(c.cwd, c.files[0]) : c.cwd;
  const root = c.root ? path.resolve(c.cwd, c.root) : projectRoot(start);
  if (!root) return say(`No sync folder or readable project file at or above ${start}: run it inside a project, or pass --path <project folder>.`);
  const files = c.files.map((f) => [c.cwd, root, path.join(root, "sync")].map((b) => path.resolve(b, f)).find((p) => fs.existsSync(p)) ?? path.resolve(c.cwd, f));
  const missing = files.filter((f) => !fs.existsSync(f) || !fs.statSync(f).isFile());
  if (missing.length) return say(`Not a script: ${missing.join(", ")}`);
  if (c.onlyNew && !files.length) return say("--new compares files with git's HEAD: name the files");
  const request: TypeRequest = { root, files, ...(c.onlyNew ? { onlyNew: true } : {}) };
  let report: TypeReport | null = null;
  try {
    report = (await c.hub?.(request)) ?? null;
  } catch (error) {
    report = { root, findings: [], files: files.length, ms: 0, error: `the hub could not run it: ${(error as Error).message}` };
  }
  if (!report) {
    const service = new TypeService({ placeFolders: c.placeFolders ?? (async () => []) });
    try {
      report = await service.check(request);
    } finally {
      service.stop();
    }
  }
  c.out(c.json ? JSON.stringify(report, null, 2) : typesText(report, c.onlyNew));
  return report.error || report.findings.length ? 1 : 0;
}

function typesText(r: TypeReport, onlyNew: boolean): string {
  if (r.error) return `Quack's type check could not run: ${r.error}`;
  const lines = r.findings.map((f) => `${path.relative(r.root, f.file).replace(/\\/g, "/")}:${f.line}:${f.column}  ${f.rule}  ${f.message}`);
  lines.push(`${r.findings.length ? `${r.findings.length} type error${r.findings.length === 1 ? "" : "s"}` : "No type error"}${onlyNew ? " since HEAD" : ""} in ${r.files} script${r.files === 1 ? "" : "s"}, ${(r.ms / 1000).toFixed(1)} s.`);
  return lines.join("\n");
}
