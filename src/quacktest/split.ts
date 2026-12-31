import type { SpecFile } from "./project.js";
import { list, type LuneProcess, type RawResult, type RawSpec, type RunRequest } from "./runner.js";

/**
 * One run's specs split between ready processes (item 26, 31/12/26). Each process loads the tree
 * once and runs its share with setup.luau first, as a run in one process does; the answers are
 * joined back in the order of the specs, so the report reads as one process's would.
 */

/**
 * A run with this many specs splits between two ready processes; fewer run in one. Measured on
 * 31/12/26 with both processes ready, in blocks (median of 5, one process against two): 4 specs
 * 100 against 79 ms (Astral) and 33 against 25 ms (Snap), 6 specs 132 against 119 ms and 108
 * against 85 ms, inside the noise; 8 specs 158 against 137 ms and 125 against 87 ms; 16 specs
 * 334 against 234 ms and 290 against 134 ms. Two specs in turn were slower split (Snap 13 against
 * 21 ms): each process runs setup.luau
 */
export const SPLIT_MIN = 8;

/**
 * The specs as `parts` blocks in their order, each as long as the others (the first a spec longer).
 * Blocks, not every other spec: the first block runs after exactly the specs it runs after in one
 * process, and a later block loses only the specs of the blocks before it, so a spec that leans on
 * what an earlier spec of its own system left (a module required, a store written) keeps it. In turn
 * would balance better (the Astral's 103 specs: 1.32 s against 1.58 s in blocks, 2.16 s in one
 * process, median of 5 on 31/12/26) but parts every spec from half of the specs before it
 */
export function splitSpecs(specs: SpecFile[], parts: number): SpecFile[][] {
  const count = Number.isFinite(parts) ? Math.max(1, Math.min(Math.floor(parts), specs.length || 1)) : 1;
  const out: SpecFile[][] = [];
  for (let i = 0, from = 0; i < count; i++) {
    const to = from + Math.ceil((specs.length - from) / (count - i));
    out.push(specs.slice(from, to));
    from = to;
  }
  return out;
}

/**
 * The answers of a split run as one answer: the specs in their order, the setup's failure if any
 * share's setup failed (and then no spec, as in one process), a crash if any share crashed
 */
export function mergeResults(specs: SpecFile[], results: RawResult[]): RawResult {
  const ms = Math.max(0, ...results.map((r) => r.ms ?? 0));
  const crashed = results.find((r) => r.crashed);
  if (crashed) return { specs: [], ms, crashed: crashed.crashed };
  const failedSetup = results.find((r) => r.setup && !r.setup.ok);
  if (failedSetup) return { specs: [], setup: failedSetup.setup, ms };
  const byRel = new Map<string, RawSpec>();
  for (const result of results) for (const entry of list(result.specs)) byRel.set(entry.rel, entry);
  const merged = specs.map((s) => byRel.get(s.rel)).filter((e): e is RawSpec => !!e);
  return { specs: merged, ...(results[0]?.setup ? { setup: results[0].setup } : {}), ms };
}

/**
 * Runs each share in its process and waits for every answer. The first process that fails (it
 * exits, or shows no progress for idleMs) fails the run with its error, and the others are stopped
 * at once, never left running. A runtime that answers with a crash ends the run the same way: its
 * answer is the run's (one process gives no rows after a crash either)
 */
export async function runShares(procs: LuneProcess[], requests: RunRequest[], idleMs: number): Promise<{ results: RawResult[] } | { error: Error; failed: LuneProcess }> {
  let failure: { error: Error; failed: LuneProcess } | undefined;
  let crash: RawResult | undefined;
  let answers: RawResult[] = [];
  const stopOthers = (proc: LuneProcess) => {
    for (const other of procs) if (other !== proc) other.kill();
  };
  await Promise.all(
    procs.map((proc, i) =>
      proc.run(requests[i], idleMs).then(
        (result) => {
          if (result.crashed && !failure && !crash) {
            crash = result;
            stopOthers(proc);
          }
          return result;
        },
        (error: Error) => {
          // the others' exits after the first failure or a crash are this run's own stops
          if (!failure && !crash) {
            failure = { error, failed: proc };
            stopOthers(proc);
          }
          return undefined;
        },
      ),
    ),
  ).then((results) => {
    if (!failure && !crash) answers = results as RawResult[];
  });
  if (crash) return { results: [crash] };
  if (failure) return failure;
  return { results: answers };
}
