import { z } from "zod";

const repoPath = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) => !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes(".."),
  );
const evidenceRef = z.string().min(1).max(300);
const invocationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("test-file"),
      path: repoPath,
      packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"]),
      runner: z.enum(["vitest", "jest", "pytest"]).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("package-script"),
      script: z.string().min(1).max(80),
      packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"]),
    })
    .strict(),
]);
const checkFields = {
  id: z.string().regex(/^check_[a-f0-9]{20}$/),
  kind: z.enum(["test", "script-test", "script"]),
  target: z.string().min(1).max(240),
  packageDirectory: repoPath,
  reason: z.string().min(1).max(500),
  evidence: z.array(evidenceRef).min(1).max(100),
  prerequisites: z.array(z.string().max(300)).max(20),
  cost: z.enum(["low", "medium", "high"]),
  latency: z.enum(["short", "moderate", "long"]),
  confidence: z.number().min(0).max(1),
  invocation: invocationSchema,
};
const checkSchema = z.object(checkFields).strict();
const omittedCheckSchema = z
  .object({
    ...checkFields,
    omissionReason: z.enum(["selection_budget", "workspace_budget", "no_detected_relationship"]),
  })
  .strict();

export const changeAwarePlanSchema = z
  .object({
    schemaVersion: z.literal(1),
    planId: z.string().regex(/^plan_[a-f0-9]{24}$/),
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    changedPaths: z.array(repoPath).min(1).max(500),
    metadata: z
      .object({ changeId: z.string().max(120).optional(), source: z.string().max(120).optional() })
      .strict()
      .optional(),
    policy: z
      .object({
        maxChecks: z.number().int().min(1).max(100),
        maxChecksPerWorkspace: z.number().int().min(1).max(100),
        includeScripts: z.boolean(),
      })
      .strict(),
    coverage: z
      .object({
        status: z.enum(["targeted", "broadened", "incomplete"]),
        indexTruncated: z.boolean(),
        unresolvedImportsPresent: z.boolean(),
        unknownChangedPaths: z.array(repoPath).max(500),
        warnings: z.array(z.string().max(300)).max(30),
      })
      .strict(),
    selected: z.array(checkSchema).max(100),
    omitted: z.array(omittedCheckSchema).max(10000),
    affectedSurfaces: z
      .array(
        z
          .object({
            path: repoPath,
            kind: z.enum(["changed", "reverse_dependent", "workspace"]),
            evidence: z.array(evidenceRef).min(1).max(100),
          })
          .strict(),
      )
      .max(10000),
    unexaminedSurfaces: z
      .array(
        z
          .object({
            surface: z.string().min(1).max(200),
            reason: z.string().min(1).max(500),
            evidence: z.array(evidenceRef).max(100),
          })
          .strict(),
      )
      .max(50),
    unsupportedBoundaries: z.array(z.string().min(1).max(500)).max(30),
    observational: z.literal(true),
  })
  .strict();

export type ChangeAwarePlan = z.infer<typeof changeAwarePlanSchema>;
export type ChangePlanCheck = z.infer<typeof checkSchema>;
export type ChangePlanOmittedCheck = z.infer<typeof omittedCheckSchema>;
export type ChangePlannerPolicy = ChangeAwarePlan["policy"];
export type ChangePlannerMetadata = NonNullable<ChangeAwarePlan["metadata"]>;
