/**
 * A Quack Test report as text, apart from report.ts so the review hook (review.mjs, which runs
 * after every edit and stays small) shows the same lines as `quack test` without loading the
 * analyzer.
 */
/** timedOut and crashed come only from a headless run (its Studio stuck or gone); Lune's timeouts are failures */
export type TestStatus = "passed" | "failed" | "notRun" | "timedOut" | "crashed";

/** What a headless run says of itself (quack test --headless) */
export interface HeadlessInfo {
  /** The place file its copies were made from */
  base: string;
  size: "small" | "large";
  /** Studios that took part, and how many were started in all (one more after each crash) */
  workers: number;
  launches: number;
  /** The longest a worker waited for a free slot */
  waitedMs: number;
  /** The data services were in-memory ones, and what was replaced for it */
  memoryStores: boolean;
  stores?: { calls: number; scripts: number; missed: number };
  timedOut: number;
  crashed: number;
  /** What made this play differ from the game, or the run from what was asked */
  notes: string[];
}

export interface TestRow {
  /** The spec's file, from the project folder */
  spec: string;
  /** The test's name; null when the spec itself (or setup.luau) did not load */
  test: string | null;
  status: TestStatus;
  /** The spec's line the failure went through */
  line?: number;
  /** The innermost script line it came from (a game module's file:line) */
  where?: string;
  message?: string;
  /** Why it did not run outside Studio */
  reason?: string;
  /** What the game printed during the test, and errors of threads it started */
  output?: string[];
  ms?: number;
}

export interface TestReport {
  root: string;
  rows: TestRow[];
  stats: {
    passed: number;
    failed: number;
    notRun: number;
    specs: number;
    ms: number;
    /** Which tree the specs ran against */
    tree: string;
    /** Whether a standby had the tree ready (the hub) or this run loaded it */
    warm?: boolean;
  };
  /** Only on a headless run */
  headless?: HeadlessInfo;
  /** Why nothing ran (no specs is not an error: rows is empty and this says so) */
  note?: string;
  error?: string;
}

/** Whether the command exits 1: a failure, a test that did not run, or a run that could not happen */
export function reportFailed(r: TestReport): boolean {
  return !!r.error || r.stats.failed > 0 || r.stats.notRun > 0 || !!(r.headless && (r.headless.timedOut || r.headless.crashed));
}

const n = (x: number, word: string) => `${x} ${word}${x === 1 ? "" : "s"}`;

/** A test's line: the spec's file:line, what happened, and the innermost script line it came from */
export function rowLine(t: TestRow, headless = false): string {
  const at = `${t.spec}${t.line !== undefined ? `:${t.line}` : ""}`;
  const name = t.test === null ? (t.spec.endsWith("setup.luau") ? "setup.luau did not load" : "the spec did not load") : t.test;
  if (t.status === "passed") return `${at}  passed  ${name}${t.ms !== undefined ? ` (${t.ms} ms)` : ""}`;
  const inner = t.where && !at.startsWith(t.where) ? ` (${t.where})` : "";
  const what =
    t.status === "notRun" ? `did not run ${headless ? "headless" : "outside Studio"}  ${name}: ${t.reason}` : `${t.status === "timedOut" ? "timed out" : t.status}  ${name}: ${t.message}`;
  return `${at}  ${what}${inner}`;
}

/** The summary line: how many passed, failed and did not run, and against which tree */
export function summaryLine(r: TestReport): string {
  const s = r.stats;
  const h = r.headless;
  if (h) {
    const all = s.passed + s.failed + s.notRun + h.timedOut + h.crashed;
    const counts = `${s.passed} passed, ${s.failed} failed, ${h.timedOut} timed out, ${h.crashed} crashed, ${s.notRun} did not run headless`;
    return `${counts}: ${n(all, "test")} in ${n(s.specs, "spec")}, ${(s.ms / 1000).toFixed(1)} s, ${n(h.workers, "headless Studio")} (${n(h.launches, "launch").replace(/launchs$/, "launches")}) on a copy of ${h.base} (${h.size} place)${h.memoryStores ? ", in-memory data" : ""}.`;
  }
  const total = s.passed + s.failed + s.notRun;
  const parts = [`${s.passed} passed`, `${s.failed} failed`, `${s.notRun} did not run outside Studio`];
  return `${parts.join(", ")}: ${n(total, "test")} in ${n(s.specs, "spec")}, ${(s.ms / 1000).toFixed(1)} s, ${s.tree}${s.warm === false ? " (tree loaded for this run)" : ""}.`;
}

/** One line per test that failed or did not run, then the summary; verbose lists every test and what each printed */
export function reportText(r: TestReport, verbose = false): string {
  const lines: string[] = [];
  if (r.error) lines.push(`Quack Test could not run: ${r.error}`);
  for (const t of r.rows) {
    if (t.status === "passed" && !verbose) continue;
    lines.push(rowLine(t, !!r.headless));
    if (verbose) for (const o of t.output ?? []) lines.push(`    | ${o}`);
  }
  if (r.note) lines.push(r.note);
  else if (!r.error || (r.headless && r.rows.length)) lines.push(summaryLine(r));
  if (r.headless) lines.push(...r.headless.notes);
  return lines.join("\n");
}

const MAX_ROWS = 20;
const QUACK_TEST = "`quack test`";

/**
 * What an AI reads after its edit (the review hook): what the specs the edit reaches say, a line
 * when they all passed; "" when it reached none
 */
export function editText(reports: TestReport[], edit = "this edit"): string {
  const lines: string[] = [];
  for (const r of reports) {
    if (r.error) {
      lines.push(`Quack Test could not run the specs ${edit} reaches: ${r.error}`);
      continue;
    }
    if (!r.rows.length) continue;
    const bad = r.rows.filter((t) => t.status !== "passed");
    if (!bad.length) {
      lines.push(`Quack Test: the ${n(r.stats.passed, "test")} of the ${n(r.stats.specs, "spec")} ${edit} reaches passed (${(r.stats.ms / 1000).toFixed(1)} s).`);
      continue;
    }
    lines.push(`Quack Test, the specs ${edit} reaches: ${summaryLine(r)}`, ...bad.slice(0, MAX_ROWS).map((t) => rowLine(t)));
    if (bad.length > MAX_ROWS) lines.push(`(${bad.length - MAX_ROWS} more: ${QUACK_TEST} lists every one)`);
    lines.push(`Fix what ${edit} broke. A test that did not run outside Studio needs a piece of the play: tests/setup.luau can make it, or test it in a playtest.`);
  }
  return lines.join("\n");
}

/** A run that ended after its edit's answer had gone (item 21): told with the same session's next edit */
export interface LateResult {
  /** The edited files, from their project's folder */
  files: string[];
  /** When the edit came (ms since 1970) */
  at: number;
  reports: TestReport[];
  /** A play's own run that ended after the play's answer, not an edit's */
  play?: boolean;
}

const clock = (ms: number) => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, "0")).join(":");
};

/** Earlier edits' late results, each naming its edit; "" when none says anything. dropped: older ones not kept */
export function lateText(late: LateResult[], dropped = 0): string {
  const parts: string[] = [];
  if (dropped > 0) parts.push(`Quack Test: ${n(dropped, "earlier result")} of your edits ended late and ${dropped === 1 ? "was" : "were"} not kept; ${QUACK_TEST} runs every spec.`);
  for (const l of late) {
    if (l.play) {
      // a play edits nothing: its specs' result as a play's warning, not an edit's
      for (const r of l.reports) {
        if (r.error) {
          parts.push(`Quack Test could not run the specs of the play at ${clock(l.at)}: ${r.error}`);
          continue;
        }
        const bad = r.rows.filter((t) => t.status !== "passed");
        if (!bad.length) continue;
        const more = bad.length > MAX_ROWS ? [`(${bad.length - MAX_ROWS} more: ${QUACK_TEST} lists every one)`] : [];
        parts.push([`Quack Test finished the specs of the play at ${clock(l.at)} after that play's answer: ${summaryLine(r)}`, ...bad.slice(0, MAX_ROWS).map((t) => rowLine(t)), ...more, `${QUACK_TEST} runs them again.`].join("\n"));
      }
      continue;
    }
    const which = `your edit of ${l.files.length ? l.files.join(", ") : "a script"} at ${clock(l.at)}`;
    const body = editText(l.reports, "that edit");
    if (body) parts.push(`Quack Test finished after the answer to ${which}:\n${body}`);
  }
  return parts.join("\n\n");
}

/** The reach could not say in time (it failed, or took the longest wait) which specs the edit reaches */
export const WAITING_TEXT = `Quack Test could not yet tell which specs this edit reaches when its answer had to go: if any spec reaches it, the result comes with the answer to a later edit of yours, or ${QUACK_TEST} runs them now and waits.`;

/** A play's start could not wait for an earlier edit's specs still running */
export const LATE_RUNNING_TEXT = `Quack Test was still running specs when this play started (this play's, or an earlier edit's): ${QUACK_TEST} runs them and waits.`;

/** Where no play would tell a late red spec, the answer still waited this long before going */
export const stillRunningText = (ms: number) => `Quack Test was still running the specs this edit reaches after ${Math.round(ms / 1000)} s: their result comes with the answer to a later edit of yours, or ${QUACK_TEST} runs them now and waits.`;

/** The answer went before the specs this edit reaches ended: their result comes with a later edit's answer */
export const DEFERRED_TEXT = `Quack Test was still running the specs this edit reaches when its analysis answered: their result comes with the answer to a later edit of yours once they end, or ${QUACK_TEST} runs them now and waits.`;

/** The warning when a play starts with specs that do not pass; "" when they all pass. It never stops the play */
export function playText(r: TestReport): string {
  if (r.error) return `Quack Test could not run before this play: ${r.error}`;
  const bad = r.rows.filter((t) => t.status !== "passed");
  if (!bad.length) return "";
  return [`Quack Test before this play: ${summaryLine(r)}`, ...bad.slice(0, MAX_ROWS).map((t) => rowLine(t)), `The play started anyway; ${QUACK_TEST} runs them again.`].join("\n");
}
