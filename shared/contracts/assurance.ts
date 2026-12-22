import { z } from "zod";
import { evidenceEnvelopeSchema, evidenceScopeSchema, evidenceSourceSchema } from "./evidence";
import { changeSetSchema, impactCoverageSchema } from "./impact-analysis";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);

export const obligationStatusSchema = z.enum([
  "PENDING",
  "READY",
  "RUNNING",
  "SATISFIED",
  "VIOLATED",
  "INSUFFICIENT_EVIDENCE",
  "BLOCKED",
  "STALE",
  "WAIVED_BY_AUTHORIZED_EXCEPTION",
]);
export type ObligationStatus = z.infer<typeof obligationStatusSchema>;

export const assuranceOutcomeSchema = z.enum([
  "SATISFIED",
  "VIOLATION",
  "INSUFFICIENT_EVIDENCE",
  "AUTHORIZED_EXCEPTION",
]);
export type AssuranceOutcome = z.infer<typeof assuranceOutcomeSchema>;

export const validationTypeSchema = z.enum([
  "contract_compatibility",
  "consumer_impact_check",
  "package_build",
  "test_execution",
  "migration_validation",
  "architecture_rule",
  "coverage_completeness",
  "manual_review",
]);
export type ValidationType = z.infer<typeof validationTypeSchema>;

export const assurancePolicySchema = z
  .object({
    policyId: z.string().min(1).max(128).default("default"),
    version: z.string().min(1).max(64).default("1.0.0"),
    requireApprovedContractsOnly: z.boolean().default(true),
    blockOnUnknownConsumers: z.boolean().default(true),
    blockOnTruncatedIndex: z.boolean().default(true),
    blockOnUnexaminedSurfaces: z.boolean().default(true),
    requireConsumerValidation: z.boolean().default(true),
    acceptedEvidenceSources: z
      .array(evidenceSourceSchema)
      .min(1)
      .default(["HOSTED_ATTESTED"]),
    minimumTrustForMerge: evidenceSourceSchema.default("HOSTED_ATTESTED"),
    allowAuthorizedExceptions: z.boolean().default(true),
    requiredCheckPolicy: z
      .object({
        source: z.literal("GITHUB_RULESET"),
        rulesetId: z.number().int().positive(),
        targetRef: z.string().min(1).max(240),
      })
      .optional(),
  })
  .strict();
export type AssurancePolicy = z.infer<typeof assurancePolicySchema>;

export const proofObligationSchema = z
  .object({
    obligationId: z.string().regex(/^obl_[a-f0-9]{24}$/),
    assessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/),
    requirementType: z.enum(["contract", "policy_rule", "coverage_gate", "test_check"]),
    requirementRef: z.string().min(1).max(300),
    requirementVersion: z.string().min(1).max(128),
    applicableEntityId: z.string().min(1).max(128),
    applicableEntityName: z.string().min(1).max(300),
    applicableRepositoryId: z.string().min(1).max(128).nullable(),
    reason: z.string().min(1).max(500),
    validationType: validationTypeSchema,
    expectedEvidence: z
      .object({
        adapter: z.string().min(1).max(128),
        adapterVersion: z.string().min(1).max(64),
        requiredScope: evidenceScopeSchema,
        minimumTrust: evidenceSourceSchema,
        inputFingerprint: digest,
        contractVersionId: z
          .string()
          .regex(/^ctrv_[a-f0-9]{24}$/)
          .nullable()
          .optional(),
        contractContentFingerprint: digest.nullable().optional(),
      })
      .strict(),
    candidateCommit: commitSha.nullable(),
    worktreeFingerprint: digest.nullable(),
    snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/),
    policyFingerprint: digest,
    dependsOn: z.array(z.string().regex(/^obl_[a-f0-9]{24}$/)),
    status: obligationStatusSchema,
    evidenceRefs: z.array(z.string().min(1).max(300)),
    limitation: z.string().min(1).max(500).nullable(),
  })
  .strict();
export type ProofObligation = z.infer<typeof proofObligationSchema>;

export const authorizedExceptionSchema = z
  .object({
    exceptionId: z.string().regex(/^exc_[a-f0-9]{24}$/),
    workspaceId: z.string().min(1).max(128),
    assessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/),
    obligationIds: z.array(z.string().regex(/^obl_[a-f0-9]{24}$/)).min(1),
    authorizedBy: z.string().min(1).max(128),
    reason: z.string().min(1).max(500),
    scope: z.string().min(1).max(300),
    policyFingerprint: digest,
    createdAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type AuthorizedException = z.infer<typeof authorizedExceptionSchema>;

export const changeRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    assessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/),
    workspaceId: z.string().min(1).max(128),
    repositoryId: z.string().min(1).max(128),
    changeSet: changeSetSchema,
    aggregateBinding: z
      .object({
        baseSha: commitSha,
        headSha: commitSha,
        baseTreeSha: commitSha,
        headTreeSha: commitSha,
        diffFingerprint: digest,
      })
      .strict()
      .nullable()
      .optional(),
    snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/),
    contractVersions: z.array(
      z
        .object({
          contractId: z.string().regex(/^ctr_[a-f0-9]{24}$/),
          versionId: z.string().regex(/^ctrv_[a-f0-9]{24}$/),
          contentFingerprint: digest,
        })
        .strict(),
    ),
    policy: assurancePolicySchema,
    policyFingerprint: digest,
    compilerVersion: z.string().min(1).max(64),
    adapterVersions: z.record(z.string(), z.string()),
    obligations: z.array(proofObligationSchema),
    evidence: z.array(evidenceEnvelopeSchema),
    unknowns: impactCoverageSchema,
    exceptions: z.array(authorizedExceptionSchema),
    outcome: assuranceOutcomeSchema,
    supersededByAssessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type ChangeRecord = z.infer<typeof changeRecordSchema>;
