import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendWorkflowExecution,
  createWorkflowPlan,
  readWorkflow,
} from "../../packages/cli/src/workflow.mjs";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Traceyard", "-c", "user.email=t@traceyard.test", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const repositories: string[] = [];

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repo) => rm(repo, { recursive: true, force: true })));
});

async function changedRepository() {
  const root = await mkdtemp(join(tmpdir(), "traceyard-workflow-lock-"));
  repositories.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { test: "vitest run" } }));
  await writeFile(join(root, "src", "value.js"), "export const value = 1;\n");
  await writeFile(join(root, "src", "value.test.js"), "import { it } from 'vitest'; it('exists', () => {});\n");
  await writeFile(join(root, ".gitignore"), ".traceyard/\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  await writeFile(join(root, "src", "value.js"), "export const value = 2;\n");
  const stateDir = join(root, ".traceyard");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, ".gitignore"), "*\n");
  const planned = await createWorkflowPlan({ root, stateDir, base });
  if (!planned.workflow) throw new Error(`Expected workflow plan: ${planned.message}`);
  return { root, stateDir, workflowId: planned.workflow.workflowId, inputFingerprint: planned.workflow.identity.inputFingerprint };
}

describe("persistent workflow event safety", () => {
  it("serializes concurrent events and treats duplicate retries as idempotent", async () => {
    const { stateDir, workflowId, inputFingerprint } = await changedRepository();
    const checkId = "check_0123456789abcdefabcd";
    const events = Array.from({ length: 24 }, (_, index) => ({
      phase: "check" as const,
      checkId,
      evidenceId: `ev_${String(index).padStart(12, "0")}_run${String(index).padStart(4, "0")}`,
      verdict: "PASSED",
      runStatus: "SUCCEEDED" as const,
      state: "completed" as const,
      revision: {
        commit: null,
        worktreeFingerprint: "a".repeat(64),
        provisional: true,
        complete: true,
        inputFingerprint,
      },
    }));

    await Promise.all(events.map((event) => appendWorkflowExecution(stateDir, workflowId, event)));
    const retried = await appendWorkflowExecution(stateDir, workflowId, events[0]!);
    const saved = await readWorkflow(stateDir, workflowId);

    expect(retried?.executions).toHaveLength(events.length);
    expect(saved?.executions).toHaveLength(events.length);
    expect(new Set(saved!.executions.map((event) => event.evidenceId)).size).toBe(events.length);
    expect(saved!.executions[0]!.revision.inputFingerprint).toBe(inputFingerprint);
  }, 30_000);
});
