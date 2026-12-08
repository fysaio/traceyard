import { describe, expect, it } from "vitest";
import { deriveEvidenceOutcome, evidenceEnvelopeSchema } from "../../shared/contracts/evidence";
import { investigationReportSchema } from "../../shared/contracts/investigation-execution";

const fingerprint = "a".repeat(64);
const commit = "a".repeat(40);
const requiredPolicy = {
  source: "GITHUB_RULESET" as const,
  rulesetId: 28038392,
  targetRef: "refs/heads/main",
  candidateCommit: commit,
  configurationFingerprint: fingerprint,
  expectedCheckIds: ["integration", "unit"],
};
const base = {
  schemaVersion: 1 as const,
  evidenceId: "ev_fixture_run",
  runId: "run_fixture",
  requestId: "req_fixture",
  repositoryId: "github:fysaio/traceyard",
  source: "LOCAL_PROVISIONAL" as const,
  scope: "FOCUSED" as const,
  state: "COMPLETED" as const,
  claim: "FOCUSED_PASS" as const,
  revision: {
    commit: "a".repeat(40),
    worktreeFingerprint: fingerprint,
    inputFingerprint: fingerprint,
    policyFingerprint: fingerprint,
    environmentFingerprint: fingerprint,
  },
  checks: [{ id: "vitest:sum.test.ts", status: "PASSED" as const, required: false }],
  limitations: ["Only the selected test file was executed."],
  startedAt: "2026-11-23T17:00:00+00:00",
  completedAt: "2026-11-23T17:00:01+00:00",
};
const report = {
  requestId: "req_" + "a".repeat(32),
  runId: "runner-a",
  commit: "a".repeat(40),
  status: "SUCCEEDED" as const,
  command: { directory: ".", script: "npm test", testPath: "sum.test.ts" },
  counts: { passed: 1, failed: 0, skipped: 0 },
  failures: [],
  message: "1 passed",
  durationMs: 10,
  exitCode: 0,
  truncated: false,
  nodeVersion: "v22",
};

describe("versioned evidence contract", () => {
  it("accepts a focused pass without presenting it as a required pass", () => {
    const result = evidenceEnvelopeSchema.safeParse(base);
    expect(result.success).toBe(true);
    expect(result.success && result.data.claim).toBe("FOCUSED_PASS");
  });

  it("derives inconclusive rather than pass for incomplete checks", () => {
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "REQUIRED",
        checks: [{ id: "unit", status: "SKIPPED", required: true }],
      }),
    ).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
  });

  it.each(["FOCUSED", "AFFECTED", "REQUIRED", "FULL"] as const)(
    "does not derive a pass for an empty %s scope",
    (scope) => {
      expect(deriveEvidenceOutcome({ state: "COMPLETED", scope, checks: [] })).toEqual({
        state: "COMPLETED",
        claim: "INCONCLUSIVE",
      });
    },
  );

  it.each([
    ["FOCUSED", "FOCUSED_PASS"],
    ["REQUIRED", "REQUIRED_PASS"],
  ] as const)("rejects an empty %s %s envelope", (scope, claim) => {
    const result = evidenceEnvelopeSchema.safeParse({ ...base, scope, claim, checks: [] });
    expect(result.success).toBe(false);
  });

  it("does not treat an affected-check pass as a required-check pass", () => {
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "AFFECTED",
        checks: [{ id: "affected", status: "PASSED", required: false }],
      }),
    ).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
  });

  it("keeps schema-v1 envelopes without later additive fields compatible", () => {
    const result = evidenceEnvelopeSchema.safeParse(base);
    expect(result.success).toBe(true);
    expect(result.success && result.data.next).toBeUndefined();
  });

  it("accepts a completed inconclusive run when a required check was not run", () => {
    const result = evidenceEnvelopeSchema.safeParse({
      ...base,
      scope: "REQUIRED",
      claim: "INCONCLUSIVE",
      checks: [{ id: "integration", status: "NOT_RUN", required: true }],
    });
    expect(result.success).toBe(true);
  });

  it.each([
    ["BLOCKED", "INCONCLUSIVE"],
    ["CANCELLED", "INCONCLUSIVE"],
    ["STALE", "INCONCLUSIVE"],
    ["REJECTED", "INCONCLUSIVE"],
  ] as const)("never turns %s execution into a pass", (state, claim) => {
    expect(deriveEvidenceOutcome({ state, scope: "FULL", checks: [] })).toEqual({ state, claim });
  });

  it("requires a changed-input explanation for stale evidence", () => {
    const result = evidenceEnvelopeSchema.safeParse({
      ...base,
      state: "STALE",
      claim: "INCONCLUSIVE",
      completedAt: null,
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected stale evidence to be rejected");
    expect(result.error.issues.some((issue) => issue.path.join(".") === "limitations")).toBe(true);
  });

  it.each(["HOSTED_UNATTESTED", "HOSTED_ATTESTED"] as const)(
    "requires an exact commit for %s evidence",
    (source) => {
      const result = evidenceEnvelopeSchema.safeParse({
        ...base,
        source,
        revision: { ...base.revision, commit: null },
      });
      expect(result.success).toBe(false);
      if (result.success)
        throw new Error("Expected hosted evidence without a commit to be rejected");
      expect(result.error.issues.some((issue) => issue.path.join(".") === "revision.commit")).toBe(
        true,
      );
    },
  );

  it("rejects a required pass with a missing required check", () => {
    const result = evidenceEnvelopeSchema.safeParse({
      ...base,
      scope: "REQUIRED",
      claim: "REQUIRED_PASS",
      requiredCheckPolicy: requiredPolicy,
      checks: [{ id: "unit", status: "PASSED", required: true }],
    });
    expect(result.success).toBe(false);
  });

  it("requires a repository ruleset reference for REQUIRED requests", async () => {
    const { verificationRequestSchema } = await import("../../shared/contracts/verification");
    expect(verificationRequestSchema.safeParse({ commit, scope: "REQUIRED" }).success).toBe(false);
    expect(
      verificationRequestSchema.safeParse({
        commit,
        scope: "REQUIRED",
        requiredCheckPolicy: {
          source: "GITHUB_RULESET",
          rulesetId: 28038392,
          targetRef: "refs/heads/main",
        },
      }).success,
    ).toBe(true);
  });

  it("does not derive a required pass when an expected ruleset check is absent", () => {
    const representedChecks = [{ id: "unit", status: "PASSED" as const, required: true }];
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "REQUIRED",
        checks: representedChecks,
        commit,
        requiredCheckPolicy: requiredPolicy,
      }),
    ).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(
      evidenceEnvelopeSchema.safeParse({
        ...base,
        scope: "REQUIRED",
        claim: "REQUIRED_PASS",
        requiredCheckPolicy: requiredPolicy,
        checks: representedChecks,
      }).success,
    ).toBe(false);
  });

  it("keeps absent and explicitly NOT_RUN required checks distinguishable and non-passing", () => {
    const missing = [{ id: "unit", status: "PASSED" as const, required: true }];
    const notRun = [...missing, { id: "integration", status: "NOT_RUN" as const, required: true }];
    const outcome = (checks: typeof missing | typeof notRun) =>
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "REQUIRED",
        checks,
        commit,
        requiredCheckPolicy: requiredPolicy,
      });
    expect(outcome(missing)).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(outcome(notRun)).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(missing.some((check) => check.id === "integration")).toBe(false);
    expect(notRun.find((check) => check.id === "integration")?.status).toBe("NOT_RUN");
    expect(
      evidenceEnvelopeSchema.safeParse({
        ...base,
        scope: "REQUIRED",
        claim: "INCONCLUSIVE",
        requiredCheckPolicy: requiredPolicy,
        checks: notRun,
        limitations: ["The integration context was explicitly marked NOT_RUN."],
      }).success,
    ).toBe(true);
  });

  it("derives REQUIRED_PASS only for the complete ruleset check set at the bound commit", () => {
    const checks = requiredPolicy.expectedCheckIds.map((id) => ({
      id,
      status: "PASSED" as const,
      required: true,
    }));
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "REQUIRED",
        checks,
        commit,
        requiredCheckPolicy: requiredPolicy,
      }),
    ).toEqual({ state: "COMPLETED", claim: "REQUIRED_PASS" });
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "REQUIRED",
        checks,
        commit: "b".repeat(40),
        requiredCheckPolicy: requiredPolicy,
      }),
    ).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
  });

  it("keeps FULL non-passing until a separate full-suite policy exists", () => {
    const checks = requiredPolicy.expectedCheckIds.map((id) => ({
      id,
      status: "PASSED" as const,
      required: true,
    }));
    expect(
      deriveEvidenceOutcome({
        state: "COMPLETED",
        scope: "FULL",
        checks,
        commit,
        requiredCheckPolicy: requiredPolicy,
      }),
    ).toEqual({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(
      evidenceEnvelopeSchema.safeParse({
        ...base,
        scope: "FULL",
        claim: "REQUIRED_PASS",
        requiredCheckPolicy: requiredPolicy,
        checks,
      }).success,
    ).toBe(false);
  });

  it("rejects a forged success that carries failure evidence", () => {
    const result = investigationReportSchema.safeParse({
      ...report,
      failures: [{ file: "sum.test.ts", name: "adds", message: "Expected 3" }],
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected contradictory success to be rejected");
    expect(result.error.issues.some((issue) => issue.path.join(".") === "failures")).toBe(true);
  });

  it("rejects an incomplete success with a failed sub-check", () => {
    const result = investigationReportSchema.safeParse({
      ...report,
      checks: [{ testPath: "sum.test.ts", status: "FAILED" }],
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected incomplete success to be rejected");
    expect(result.error.issues.some((issue) => issue.path.join(".") === "checks")).toBe(true);
  });
});
