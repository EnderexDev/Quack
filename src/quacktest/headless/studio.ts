import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { signedIn } from "./find.js";
import { McpGone, McpTimeout, type CallResult, type Program, type StudioMcpClient } from "./mcp.js";

/** Milliseconds each step may take; a step past its limit ends that Studio, never the run */
export interface Limits {
  launch: number;
  playStart: number;
  /** The runner's scripts answering in the play, its client included */
  ready: number;
  stop: number;
  close: number;
  /** What a test's own limit gets on top before Studio counts as stuck */
  grace: number;
}

/** A sign-in takes about 2.3 s after the process starts */
const SIGN_IN_MS = 20_000;
export const SIGNED_OUT = "no Roblox user is signed in to Studio: open Studio, sign in, close it, and run this again";

export const LIMITS: Record<"small" | "large", Limits> = {
  small: { launch: 60_000, playStart: 60_000, ready: 30_000, stop: 45_000, close: 45_000, grace: 8_000 },
  // Anime Astral: 6.4 s to open, 9 s to play, alone
  large: { launch: 180_000, playStart: 120_000, ready: 90_000, stop: 60_000, close: 60_000, grace: 15_000 },
};

/** Studio did not do a step: it ran out of its time, or its process (or StudioMCP.exe) ended */
export class StudioFailure extends Error {
  constructor(
    readonly kind: "timedOut" | "crashed" | "refused",
    message: string,
  ) {
    super(message);
  }
}

/** Every Studio this process started and has not seen exit: what cleanup ends, and nothing else */
export const running = new Set<HeadlessStudio>();

/** Studio ids already given to a Studio of ours: a listed one is never taken twice */
const claimed = new Set<string>();

/** Text as one Luau string, whatever it holds */
export function luaString(text: string): string {
  let level = "=";
  while (text.includes(`]${level}]`)) level += "=";
  return `[${level}[${text}]${level}]`;
}

export type InputRequest = { kind: "type"; text: string; key?: string } | { kind: "key"; key: string } | { kind: "click"; path: string };

/**
 * The calls one input takes. Text and a key are never in one call: Studio then drops the text (10 of
 * 10, 30/12/26), so a Return after a text always goes in its own.
 */
export function inputCalls(request: InputRequest): { tool: string; args: object }[] {
  const keyboard = (action: object) => ({ tool: "user_keyboard_input", args: { datamodel_type: "Client", actions: [action] } });
  if (request.kind === "click") {
    return [{ tool: "user_mouse_input", args: { datamodel_type: "Client", actions: [{ action: "moveTo", instance_path: request.path }, { action: "mouseButtonClick", mouse_button: "left" }] } }];
  }
  if (request.kind === "key") return [keyboard({ action: "keyPress", key_code: request.key })];
  return [keyboard({ action: "textInput", text_inputs: request.text }), ...(request.key ? [keyboard({ action: "keyPress", key_code: request.key })] : [])];
}

const exitText = (code: number | null, signal: string | null) =>
  signal ? `signal ${signal}` : code !== null && (code > 0xffff || code < 0) ? `code 0x${(code >>> 0).toString(16).toUpperCase()}` : `code ${code}`;

/** One Studio with no window, started on its own copy of the place */
export class HeadlessStudio {
  private readonly child: ChildProcess;
  private readonly name: string;
  private readonly started = Date.now();
  private id?: string;
  private exit?: string;
  /** Steps running now, told when the process ends (kept here, not on the promise: a suite has thousands) */
  private readonly steps = new Set<(how: string) => void>();
  /** Settles when the process ended, with how */
  readonly exited: Promise<string>;

  constructor(
    program: Program,
    private readonly mcp: StudioMcpClient,
    readonly copy: string,
    private readonly limits: Limits,
    private readonly killTree: (pid: number) => Promise<void>,
  ) {
    this.name = path.basename(copy);
    this.child = spawn(program[0], [...program.slice(1), "-localPlaceFile", copy, "--headless"], { stdio: "ignore", windowsHide: true });
    running.add(this);
    this.exited = new Promise((resolve) => {
      const gone = (how: string) => {
        if (this.exit !== undefined) return;
        this.exit = how;
        running.delete(this);
        if (this.id) claimed.delete(this.id);
        for (const tell of this.steps) tell(how);
        resolve(how);
      };
      this.child.on("error", (error) => gone(error.message));
      this.child.on("exit", (code, signal) => gone(exitText(code, signal)));
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return this.exit === undefined;
  }

  /** Waits for this Studio in the official MCP's list, by the name of its own copy, and checks the copy is a safe one */
  async open(before: Set<string>): Promise<void> {
    await this.step("opening the place", this.limits.launch, async (left) => {
      while (!this.id) {
        const listed = await this.mcp.call("list_roblox_studios", {}, Math.min(10_000, left()));
        let studios: { id?: string; file?: string; headless?: boolean; mode?: string }[] = [];
        try {
          studios = JSON.parse(listed.text).studios ?? [];
        } catch {
          // not ready to list yet
        }
        const mine = studios.find((s) => s.id && s.file === this.name && s.headless === true && s.mode === "Edit" && !before.has(s.id) && !claimed.has(s.id));
        if (mine) {
          this.id = mine.id!;
          claimed.add(this.id);
        } else await sleep(100);
      }
      for (;;) {
        const answer = await this.luau("Edit", 'return game.PlaceId .. "|" .. game.GameId .. "|" .. tostring(game:GetService("HttpService").HttpEnabled)', Math.min(10_000, left()));
        if (answer.ok && answer.text === "0|0|false") return;
        if (answer.ok) throw new StudioFailure("refused", `the copy Studio opened is not a local place with HTTP off (${answer.text})`);
        await sleep(100);
      }
    }).catch((error) => {
      if (!this.id && this.signedOut) throw new StudioFailure("refused", SIGNED_OUT);
      throw error;
    });
  }

  private signedIn(): boolean | undefined {
    return signedIn(this.name, this.started);
  }

  /** It ended, or never opened its place, having found nobody signed in */
  get signedOut(): boolean {
    return this.signedIn() === false;
  }

  /** Until this Studio's sign-in is over: done, its process ended, or 20 s, past which nothing is still reading it */
  async pastSignIn(): Promise<void> {
    for (const until = Date.now() + SIGN_IN_MS; this.alive && Date.now() < until && !this.signedIn(); ) await sleep(150);
  }

  async play(): Promise<{ client: boolean }> {
    await this.step("starting the play", this.limits.playStart, async (left) => {
      const answer = await this.tool("start_stop_play", { is_start: true }, left());
      if (!answer.ok) throw new StudioFailure("crashed", `the play did not start: ${answer.text.slice(0, 300)}`);
    });
    return this.step("reaching the runner in the play", this.limits.ready, (left) => this.bridge({ op: "ready", limit: Math.max(1, left() / 1000 - 5) }, left()));
  }

  /** One request to the runner inside the play (runtime/headless-runner.luau) */
  async bridge(message: object, ms: number): Promise<any> {
    const code = `return game:GetService("ServerStorage"):WaitForChild("QuackHeadlessBridge", 30):Invoke(${luaString(JSON.stringify(message))})`;
    const answer = await this.luau("Server", code, ms);
    try {
      if (answer.ok) return JSON.parse(answer.text);
    } catch {
      // said below
    }
    // a loop that never yields freezes the play until Studio gives up on the call, with one of these
    if (/exhausted allowed execution time|execution timed out after/i.test(answer.text)) throw new StudioFailure("timedOut", "the play froze (a loop that never yields?) and Studio gave up on it");
    throw new StudioFailure("crashed", `the runner in the play did not answer: ${answer.text.slice(0, 300) || "(nothing)"}`);
  }

  async input(request: InputRequest, ms: number): Promise<string | undefined> {
    for (const call of inputCalls(request)) {
      const answer = await this.tool(call.tool, call.args, ms);
      if (!answer.ok) return answer.text.slice(0, 300) || "refused";
    }
    return undefined;
  }

  /** Runs one step against its limit and this process's life; a step that fails leaves Studio to be killed */
  async step<T>(what: string, ms: number, work: (left: () => number) => Promise<T>): Promise<T> {
    const deadline = Date.now() + ms;
    const late = () => new StudioFailure("timedOut", `${what} took over ${Math.round(ms / 100) / 10} s`);
    let timer: NodeJS.Timeout | undefined;
    let over = false;
    let ended!: (how: string) => void;
    const gone = new Promise<never>((_, reject) => {
      ended = (how) => reject(new StudioFailure("crashed", `Studio's process ended (${how}) while ${what}`));
    });
    gone.catch(() => {});
    this.steps.add(ended);
    if (this.exit !== undefined) ended(this.exit);
    const doing = work(() => {
      // a loop inside a step that already ended stops here
      if (over) throw late();
      return Math.max(1, deadline - Date.now());
    });
    doing.catch(() => {});
    try {
      return await Promise.race([
        doing,
        gone,
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(late()), ms))),
      ]);
    } catch (error) {
      if (error instanceof McpTimeout) throw late();
      if (error instanceof McpGone) throw new StudioFailure("crashed", `${error.message} while ${what}`);
      throw error;
    } finally {
      over = true;
      this.steps.delete(ended);
      clearTimeout(timer);
    }
  }

  /** Stops the play and closes the place as a user would; what it says is why it had to be killed instead */
  async close(): Promise<string | undefined> {
    if (!this.alive) return undefined;
    try {
      await this.step("stopping the play", this.limits.stop, async (left) => {
        const answer = await this.tool("start_stop_play", { is_start: false }, left());
        if (!answer.ok) throw new StudioFailure("crashed", `the play did not stop: ${answer.text.slice(0, 200)}`);
      });
      const deadline = Date.now() + this.limits.close;
      // closing ends the process: its exit is the answer, the call's own may never come
      void this.tool("close_place", {}, this.limits.close).catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), deadline - Date.now())));
      const closed = await Promise.race([this.exited.then(() => true as const), late]);
      clearTimeout(timer);
      if (!closed) throw new StudioFailure("timedOut", `closing the place took over ${this.limits.close / 1000} s`);
      return undefined;
    } catch (error) {
      await this.kill();
      return (error as Error).message;
    }
  }

  /** Ends this process and its children, by the pid this run started, while it is still that process */
  async kill(): Promise<void> {
    if (this.alive && this.pid !== undefined) {
      await this.killTree(this.pid);
      this.child.kill();
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.exited, new Promise((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  }

  private tool(name: string, args: object, ms: number): Promise<CallResult> {
    return this.mcp.call(name, { studio_id: this.id, ...args }, ms);
  }

  private luau(side: "Edit" | "Server", code: string, ms: number): Promise<CallResult> {
    // Luau's own limit a little past ours: ours is the one that counts
    return this.tool("execute_luau", { datamodel_type: side, code, timeout: Math.min(900, Math.ceil(ms / 1000) + 5) }, ms);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
