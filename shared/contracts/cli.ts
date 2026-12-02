import { z } from "zod";
import { evidenceEnvelopeSchema } from "./evidence";
import { capabilityProfileSchema } from "./capability-profile";

// The `traceyard --json` output contract. Documented in docs/CLI.md. The local
// MCP server (#48) returns the same shapes. Additive changes keep
// schemaVersion 1; removing or renaming a field bumps it.

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const evidenceId = z.string().regex(/^ev_[a-z0-9]+_[a-z0-9_]+$/);
const counts = z
  .object({
    passed: z.number().int().min(0),
    failed: z.number().int().min(0),
    skipped: z.number().int().min(0),
  })
  .strict();

const workflowState = z.enum([
  "planned",
  "queued",
  "running",
  "cached",
  "blocked",
  "cancelled",
  "stale",
  "completed",
]);
const workflowInvocation = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("test-file"),
    path: z.string().min(1).max(240),
    packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"]),
    runner: z.enum(["vitest", "jest", "pytest"]).nullable(),
  }).strict(),
  z.object({
    kind: z.literal("package-script"),
    script: z.string().min(1).max(80),
    packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"]),
  }).strict(),
]);
const workflowCheckFields = {
  id: z.string().regex(/^check_[a-f0-9]{20}$/),
  kind: z.enum(["test", "script-test", "script"]),
  target: z.string().min(1).max(240),
  packageDirectory: z.string().min(1).max(240),
  reason: z.string().min(1).max(500),
  evidence: z.array(z.string().min(1).max(300)).min(1).max(100),
  prerequisites: z.array(z.string().max(300)).max(20),
  cost: z.enum(["low", "medium", "high"]),
  latency: z.enum(["short", "moderate", "long"]),
  confidence: z.number().min(0).max(1),
  invocation: workflowInvocation,
};
const workflowCheck = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("selected"), ...workflowCheckFields }).strict(),
  z.object({
    decision: z.literal("omitted"),
    ...workflowCheckFields,
    omissionReason: z.enum(["selection_budget", "workspace_budget", "no_detected_relationship"]),
  }).strict(),
]);
const workflowSchema = z.object({
  workflowId: z.string().regex(/^wf_[a-f0-9]{24}$/),
  state: workflowState,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  repository: z.object({ id: z.string(), root: z.string() }).strict(),
  revision: z.object({
    baseCommit: z.string().regex(/^[a-f0-9]{40}$/),
    candidateCommit: z.string().regex(/^[a-f0-9]{40}$/),
    worktreeFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    worktreeComplete: z.boolean(),
    worktreeClean: z.boolean(),
    inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    policyFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    environmentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
  plan: z.object({
    planId: z.string().regex(/^plan_[a-f0-9]{24}$/),
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    changedPaths: z.array(z.string().min(1).max(240)).min(1).max(500),
    policy: z.object({
      maxChecks: z.number().int().min(1).max(100),
      maxChecksPerWorkspace: z.number().int().min(1).max(100),
      includeScripts: z.boolean(),
    }).strict(),
    coverage: z.object({
      status: z.enum(["targeted", "broadened", "incomplete"]),
      indexTruncated: z.boolean(),
      unresolvedImportsPresent: z.boolean(),
      unknownChangedPaths: z.array(z.string().min(1).max(240)).max(500),
      warnings: z.array(z.string().max(300)).max(30),
    }).strict(),
    selectedCount: z.number().int().min(0),
    omittedCount: z.number().int().min(0),
    checks: z.array(workflowCheck).max(20),
    page: z.object({
      offset: z.number().int().min(0),
      limit: z.number().int().min(1).max(20),
      total: z.number().int().min(0),
      nextOffset: z.number().int().min(0).nullable(),
    }).strict(),
    affectedSurfaces: z.array(z.object({
      path: z.string().min(1).max(240),
      kind: z.enum(["changed", "reverse_dependent", "workspace"]),
      evidence: z.array(z.string().min(1).max(300)).min(1).max(100),
    }).strict()).max(20),
    affectedSurfaceCount: z.number().int().min(0),
    affectedSurfacePage: z.object({
      offset: z.number().int().min(0),
      limit: z.number().int().min(1).max(20),
      total: z.number().int().min(0),
      nextOffset: z.number().int().min(0).nullable(),
    }).strict(),
    unexaminedSurfaces: z.array(z.object({
      surface: z.string().min(1).max(200),
      reason: z.string().min(1).max(500),
      evidence: z.array(z.string().max(300)).max(100),
    }).strict()).max(50),
    unsupportedBoundaries: z.array(z.string().min(1).max(500)).max(30),
  }).strict(),
  executions: z.array(z.object({
    phase: z.enum(["run", "repro", "check", "verify", "guard"]),
    checkId: z.string().regex(/^check_[a-f0-9]{20}$/),
    evidenceId: evidenceId.nullable(),
    verdict: z.string(),
    runStatus: z.enum(["SUCCEEDED", "FAILED", "BLOCKED"]).nullable(),
    state: workflowState,
    revision: z.object({
      commit: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
      worktreeFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
      provisional: z.boolean(),
      inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      complete: z.boolean().optional(),
      exactPlannedCommit: z.boolean().optional(),
    }).strict(),
    recordedAt: z.string().datetime(),
  }).strict()).max(10),
  staleAt: z.string().datetime().optional(),
}).strict();

export const cliVerdicts = [
  "REPRODUCED",
  "NOT_REPRODUCED",
  "PASSED",
  "FAILING",
  "FIXED",
  "AVAILABLE",
  "STILL_FAILING",
  "UNVERIFIED",
  "NEEDS_REVIEW",
  "INCONCLUSIVE",
  "BLOCKED",
  "ERROR",
] as const;

export const cliExitCodes = {
  REPRODUCED: 0,
  PASSED: 0,
  FIXED: 0,
  AVAILABLE: 0,
  FAILING: 1,
  STILL_FAILING: 1,
  UNVERIFIED: 1,
  NOT_REPRODUCED: 2,
  NEEDS_REVIEW: 2,
  INCONCLUSIVE: 2,
  BLOCKED: 3,
  ERROR: 64,
} as const satisfies Record<(typeof cliVerdicts)[number], number>;

export const cliRunSchema = z
  .object({
    role: z.enum(["repro", "check", "baseline", "candidate"]),
    commit: sha.nullable(),
    workingTree: z.boolean(),
    status: z.enum(["SUCCEEDED", "FAILED", "BLOCKED"]),
    counts,
    failures: z
      .array(
        z.object({ file: z.string(), name: z.string(), message: z.string().max(600) }).strict(),
      )
      .max(5),
    truncated: z.boolean(),
    durationMs: z.number().int().min(0),
    cached: z.boolean(),
    dependencies: z.enum(["none", "existing", "linked", "cached", "installed"]),
    evidenceId: evidenceId.nullable(),
    message: z.string().max(600),
    output: z.string().max(4000).optional(),
  })
  .strict();

export const cliResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    command: z
      .enum(["discover", "plan", "run", "repro", "check", "verify", "guard", "explain", "inspect", "receipt"])
      .nullable(),
    verdict: z.enum(cliVerdicts),
    exitCode: z.number().int(),
    summary: z.string(),
    next: z.string(),
    test: z.object({ path: z.string(), case: z.string().nullable() }).strict().nullable(),
    runs: z.array(cliRunSchema).max(2),
    changedTests: z.array(z.string()).optional(),
    source: z
      .object({ jobUrl: z.string().url(), commit: sha, mergeCommit: z.boolean() })
      .strict()
      .optional(),
    receipt: z
      .object({
        id: z.string().regex(/^rcpt_\d{17}_[a-f0-9]{6}$/),
        path: z.string(),
        markdownPath: z.string(),
        intact: z.boolean().optional(),
        body: z.record(z.string(), z.unknown()).optional(),
        markdown: z.string().optional(),
      })
      .strict()
      .optional(),
    // inspect without an ID: recent runs and receipts.
    items: z
      .array(
        z
          .object({
            kind: z.enum(["run", "receipt"]),
            id: z.string(),
            test: z.string().nullable(),
            commit: sha.nullable(),
            status: z.string(),
            recordedAt: z.string().nullable(),
          })
          .strict(),
      )
      .max(13)
      .optional(),
    // inspect <evidence>: one bounded slice of a run's full log.
    evidence: z
      .object({
        id: evidenceId,
        offset: z.number().int().min(0),
        nextOffset: z.number().int().min(0).nullable(),
        total: z.number().int().min(0),
        text: z.string().max(4000),
      })
      .strict()
      .optional(),
    explanation: z
      .object({
        evidenceId,
        failure: z
          .object({
            index: z.number().int().min(1),
            of: z.number().int().min(1),
            file: z.string(),
            name: z.string(),
            message: z.string().max(2000),
          })
          .strict(),
        location: z
          .object({ path: z.string(), line: z.number().int(), column: z.number().int().nullable() })
          .strict()
          .nullable(),
        source: z
          .object({
            path: z.string(),
            commit: sha.nullable(),
            startLine: z.number().int().min(1),
            text: z.string().max(1600),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .optional(),
    // repro, check and verify: the versioned evidence envelope for the run.
    evidenceEnvelope: evidenceEnvelopeSchema.optional(),
    profile: capabilityProfileSchema.optional(),
    workflow: workflowSchema.optional(),
    warnings: z.array(z.string()),
  })
  .strict()
  .superRefine((result, ctx) => {
    if (result.exitCode !== cliExitCodes[result.verdict])
      ctx.addIssue({ code: "custom", message: "exitCode must match the verdict." });
    const envelope = result.evidenceEnvelope;
    if (!envelope) return;
    const add = (message: string) =>
      ctx.addIssue({ code: "custom", message, path: ["evidenceEnvelope", "claim"] });
    if (envelope.source !== "LOCAL_PROVISIONAL" || envelope.scope !== "FOCUSED")
      add("CLI evidence is local and focused on one selected test.");
    const passing = result.verdict === "PASSED" || result.verdict === "FIXED";
    if (passing && envelope.claim !== "FOCUSED_PASS")
      add(`A ${result.verdict} verdict needs a FOCUSED_PASS claim.`);
    if (
      envelope.claim === "FOCUSED_PASS" &&
      !["PASSED", "FIXED", "NOT_REPRODUCED"].includes(result.verdict)
    )
      add(`A FOCUSED_PASS claim can't back a ${result.verdict} verdict.`);
  });

export type CliResult = z.infer<typeof cliResultSchema>;
