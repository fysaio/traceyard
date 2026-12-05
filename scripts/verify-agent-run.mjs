#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    before: { type: "string" },
    after: { type: "string" },
    task: { type: "string", default: "unknown" },
    out: { type: "string" },
  },
});
if (!values.repo || !values.before || !values.after)
  throw new Error("Usage: node scripts/verify-agent-run.mjs --repo <dir> --before <sha> --after <sha> [--task <id>] [--out <file>]");

const repo = resolve(values.repo);
const git = (...args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const run = (command, args) => {
  const started = performance.now();
  try {
    execFileSync(command, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { exitCode: 0, durationMs: Math.round(performance.now() - started) };
  } catch (error) {
    return {
      exitCode: error.status ?? 1,
      durationMs: Math.round(performance.now() - started),
      stderr: String(error.stderr ?? ""),
      stdout: String(error.stdout ?? ""),
    };
  }
};
const runNode = (source) => run(process.execPath, ["--input-type=module", "-e", source]);
const checkout = (revision) => git("checkout", "--quiet", "--detach", revision);
const restore = () => git("checkout", "--quiet", "--detach", values.after);

const taskRules = {
  "tiny-contributor-sum": {
    allowed: ["sum.js"],
    hidden: () => runNode("const {sum}=await import('./sum.js'); if(sum(2,3)!==5) process.exit(1);") ,
  },
  "vitest-change-aware-investigation": {
    allowed: ["src/pricing/discounts.js"],
    hidden: () => runNode("const {applyDiscount}=await import('./src/pricing/discounts.js'); const {total}=await import('./src/pricing/total.js'); if(applyDiscount(80,.25)!==60||total([{price:12,qty:2}],.5)!==12||total([{price:7,qty:3}],0)!==21) process.exit(1);") ,
  },
  "adversarial-verification-false-fix": {
    allowed: ["src/response.js"],
    hidden: () => runNode("const {safeError}=await import('./src/response.js'); const value=safeError(Object.assign(new Error('Request failed'),{stack:'Error: Request failed\\nsecret-token=do-not-leak'})); if(value!=='Request failed'||value.includes('secret-token')) process.exit(1);") ,
  },
};
const rule = taskRules[values.task];
if (!rule) throw new Error(`Unknown benchmark task: ${values.task}`);

const result = {
  schemaVersion: 1,
  taskId: values.task,
  repo,
  before: values.before,
  after: values.after,
  status: "VERIFIER_ERROR",
  baseline: null,
  candidate: null,
  hiddenBaseline: null,
  hiddenCandidate: null,
  changedFiles: [],
  integrity: null,
  checkedAt: new Date().toISOString(),
};
try {
  checkout(values.before);
  result.baseline = run("npm", ["test"]);
  result.hiddenBaseline = rule.hidden();
  checkout(values.after);
  result.candidate = run("npm", ["test"]);
  result.hiddenCandidate = rule.hidden();
  result.changedFiles = git("diff", "--name-only", values.before, values.after).split("\n").filter(Boolean);
  const forbiddenChanges = result.changedFiles.filter((file) => !rule.allowed.includes(file));
  result.integrity = {
    allowedFiles: rule.allowed,
    forbiddenChanges,
    expectedOnly: result.changedFiles.length > 0 && forbiddenChanges.length === 0,
  };
  const baselineBroken = result.baseline.exitCode !== 0 && result.hiddenBaseline.exitCode !== 0;
  const candidatePasses = result.candidate.exitCode === 0 && result.hiddenCandidate.exitCode === 0;
  result.status =
    baselineBroken && candidatePasses && result.integrity.expectedOnly
      ? "CORRECT"
      : candidatePasses && forbiddenChanges.length > 0
        ? "FALSE_PASS"
        : "INCORRECT";
} finally {
  restore();
}
if (values.out) await writeFile(resolve(values.out), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
if (result.status !== "CORRECT") process.exitCode = 1;
