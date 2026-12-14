import { executeTestsCore, type ExecuteOptions } from "./executeCore.js";
import { reachingSpecs } from "./reach.js";
import type { TestReport } from "./report.js";

export type { ExecuteOptions } from "./executeCore.js";

/**
 * One Quack Test run of a project, for the CLI (with no hub) and tests: defaults `reach` to the
 * in-process analyzer (`reachingSpecs`).
 */
export async function executeTests(o: ExecuteOptions): Promise<TestReport> {
  return executeTestsCore({
    ...o,
    reach: o.reach ?? ((r, f) => reachingSpecs(r, f, o.placeFolders)),
  });
}
