import nodeTest, { describe, type TestContext, type TestOptions } from "node:test";

type Body = (t: TestContext) => void | Promise<void>;
type Declare = (name: string, optionsOrBody: TestOptions | Body, body?: Body) => void;

/**
 * `test` for a file whose tests mostly wait on timers, sockets and child processes: up to `limit`
 * of them run at once, where node:test runs one file's tests one after another. Each test needs
 * its own folder, port and hub, and none of the process's shared state.
 *
 * `test.alone` is for one that changes process.env, writes a folder another test reads, or counts
 * on a short real time (a limit, a deadline shrunk to under a second): those run after the others,
 * one by one.
 */
export function sideBySide(name: string, limit: number): Declare & { alone: Declare } {
  const together: (() => void)[] = [];
  const alone: (() => void)[] = [];
  const into = (list: (() => void)[]): Declare => (title, optionsOrBody, body) => {
    list.push(() => void (typeof optionsOrBody === "function" ? nodeTest(title, optionsOrBody) : nodeTest(title, optionsOrBody, body)));
  };
  // Once the file has declared them all
  queueMicrotask(() => {
    describe(name, { concurrency: limit }, () => together.forEach((declare) => declare()));
    alone.forEach((declare) => declare());
  });
  return Object.assign(into(together), { alone: into(alone) });
}
