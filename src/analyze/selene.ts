import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AnalyzeReport, Finding } from "./analyze.js";

/**
 * `quack analyze --linter selene`: selene's findings where Quack's linter would give its own, to
 * compare the two or go back. selene is the user's, never shipped: the newest Rokit installed,
 * else the one on PATH (QUACK_SELENE names another). Its config is the project's selene.toml, else
 * Roblox's standard library with selene's defaults. What only Quack checks (members, paths,
 * remotes) stays as it was.
 */
export function findSelene(): string {
  if (process.env.QUACK_SELENE) return process.env.QUACK_SELENE;
  const exe = process.platform === "win32" ? "selene.exe" : "selene";
  const storage = path.join(os.homedir(), ".rokit", "tool-storage", "kampfkarren", "selene");
  try {
    const versions = fs.readdirSync(storage).filter((v) => fs.existsSync(path.join(storage, v, exe)));
    versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    if (versions[0]) return path.join(storage, versions[0], exe);
  } catch {
    // not installed through Rokit
  }
  return exe;
}

/** The report with selene's errors and warnings in place of the findings of `linterRules` */
export async function seleneReport(report: AnalyzeReport, files: string[], linterRules: ReadonlySet<string>): Promise<AnalyzeReport> {
  const { root } = report;
  let config = path.join(root, "selene.toml");
  let made: string | undefined;
  if (!fs.existsSync(config)) {
    made = fs.mkdtempSync(path.join(os.tmpdir(), "quack-selene-"));
    config = path.join(made, "selene.toml");
    fs.writeFileSync(config, 'std = "roblox"\n');
  }
  try {
    // from the project's folder: selene looks in a folder by pattern, and "Game [DEV]" in the whole
    // path matched nothing, a clean answer with no script read
    const targets = files.length ? files : [fs.existsSync(path.join(root, "sync")) ? "sync" : "."];
    const run = (batch: string[]) => new Promise<string>((resolve, reject) => {
      execFile(findSelene(), ["--display-style", "json2", "--config", config, ...batch], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
        // it exits 1 when it finds something: an answer is one that ends with its summary
        if (/"type":"Summary"/.test(stdout)) resolve(stdout);
        else reject(new Error(`selene could not run: ${(stderr || error?.message || "no answer").trim().split("\n")[0]}`));
      });
    });
    // a folder named is every script in it: in batches, under Windows' limit of a command line
    const batches: string[][] = [[]];
    let length = 0;
    for (const target of targets) {
      length += target.length + 3;
      if (length > 24_000) {
        batches.push([]);
        length = target.length + 3;
      }
      batches[batches.length - 1].push(target);
    }
    const answers: string[] = [];
    for (const batch of batches) answers.push(await run(batch));
    return withSelene(report, answers.join("\n"), linterRules);
  } finally {
    if (made) fs.rmSync(made, { recursive: true, force: true });
  }
}

/** selene's json2 output put in the report in place of the findings of `linterRules` */
export function withSelene(report: AnalyzeReport, out: string, linterRules: ReadonlySet<string>): AnalyzeReport {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("{")) continue;
    const d = JSON.parse(line);
    if (d.type !== "Diagnostic") continue;
    const at = d.primary_label;
    const found = { file: path.resolve(report.root, at.filename), line: at.span.start_line + 1, column: at.span.start_column + 1, rule: `selene:${d.code}`, message: d.message };
    (d.severity === "Error" ? errors : warnings).push(found);
  }
  return { ...report, findings: [...report.findings.filter((f) => !linterRules.has(f.rule)), ...errors], warnings: [...report.warnings.filter((f) => !linterRules.has(f.rule)), ...warnings] };
}
