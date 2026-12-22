import { z } from "zod";
import { repositoryPathSchema } from "./repository-index";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const contractIdSchema = z.string().regex(/^ctr_[a-f0-9]{24}$/);
export const contractVersionIdSchema = z.string().regex(/^ctrv_[a-f0-9]{24}$/);

export const contractTypeSchema = z.enum([
  "openapi",
  "json_schema",
  "asyncapi",
  "protobuf",
  "graphql",
  "db_schema",
  "db_migration",
  "package_interface",
  "architecture_rule",
  "system_invariant",
]);
export type ContractType = z.infer<typeof contractTypeSchema>;

export const contractApprovalStatusSchema = z.enum([
  "discovered",
  "declared",
  "agent_proposed",
  "maintainer_confirmed",
  "approved",
  "deprecated",
  "superseded",
]);
export type ContractApprovalStatus = z.infer<typeof contractApprovalStatusSchema>;

export const compatibilityDirectionSchema = z.enum(["provider", "consumer", "bidirectional"]);
export type CompatibilityDirection = z.infer<typeof compatibilityDirectionSchema>;

export const compatibilityOutcomeSchema = z.enum([
  "compatible",
  "incompatible",
  "invalid_specification",
  "unsupported_feature",
  "insufficient_context",
]);
export type CompatibilityOutcome = z.infer<typeof compatibilityOutcomeSchema>;

export const compatibilityPolicySchema = z
  .object({
    direction: compatibilityDirectionSchema.default("provider"),
    allowAdditiveOptionalResponseProperty: z.boolean().default(true),
    allowAdditiveRequiredResponseProperty: z.boolean().default(true),
    allowAdditiveOptionalRequestProperty: z.boolean().default(true),
    allowRemovedOptionalRequestProperty: z.boolean().default(false),
    allowRemovedEndpoint: z.boolean().default(false),
    strictResponseEnumAdditions: z.boolean().default(false),
    failOnUnsupportedFeatures: z.boolean().default(true),
  })
  .strict();
export type CompatibilityPolicy = z.infer<typeof compatibilityPolicySchema>;

export const compatibilityFindingSchema = z
  .object({
    code: z.string().min(1).max(100),
    severity: z.enum(["breaking", "non_breaking", "unsupported", "invalid"]),
    direction: compatibilityDirectionSchema,
    location: z.string().min(1).max(300),
    message: z.string().min(1).max(500),
    before: z.unknown().optional(),
    after: z.unknown().optional(),
  })
  .strict();
export type CompatibilityFinding = z.infer<typeof compatibilityFindingSchema>;

export const compatibilityAssessmentSchema = z
  .object({
    engineVersion: z.string().min(1).max(64),
    contractType: contractTypeSchema,
    outcome: compatibilityOutcomeSchema,
    direction: compatibilityDirectionSchema,
    policyFingerprint: digest,
    baseFingerprint: digest.nullable(),
    candidateFingerprint: digest.nullable(),
    findings: z.array(compatibilityFindingSchema),
    unsupportedFeatures: z.array(z.string().min(1).max(300)),
    invalidReasons: z.array(z.string().min(1).max(300)),
    summary: z.string().min(1).max(500),
  })
  .strict();
export type CompatibilityAssessment = z.infer<typeof compatibilityAssessmentSchema>;

export const registerContractRequestSchema = z
  .object({
    name: z.string().min(1).max(200),
    contractType: contractTypeSchema,
    format: z.string().min(1).max(64).default("json"),
    repositoryId: z.string().min(1).max(128).optional(),
    sourcePath: repositoryPathSchema.optional(),
    sourceCommitSha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    approvalStatus: z.enum(["discovered", "declared", "agent_proposed"]).default("declared"),
    spec: z.unknown(),
    policy: compatibilityPolicySchema.optional(),
  })
  .strict();
export type RegisterContractRequest = z.infer<typeof registerContractRequestSchema>;

export const contractApprovalTransitionSchema = z
  .object({
    versionId: contractVersionIdSchema.optional(),
    toStatus: contractApprovalStatusSchema,
    reason: z.string().min(1).max(500),
  })
  .strict();
export type ContractApprovalTransition = z.infer<typeof contractApprovalTransitionSchema>;

export const contractVersionRecordSchema = z
  .object({
    versionId: contractVersionIdSchema,
    contractId: contractIdSchema,
    workspaceId: z.string().min(1).max(128),
    versionNumber: z.number().int().positive(),
    contentFingerprint: digest,
    normalizedSpec: z.unknown(),
    sourceCommitSha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable(),
    createdBy: z.string().min(1).max(128),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type ContractVersionRecord = z.infer<typeof contractVersionRecordSchema>;

export const engineeringContractRecordSchema = z
  .object({
    contractId: contractIdSchema,
    workspaceId: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    contractType: contractTypeSchema,
    format: z.string().min(1).max(64),
    repositoryId: z.string().min(1).max(128).nullable(),
    sourcePath: repositoryPathSchema.nullable(),
    ownerIdentity: z.string().min(1).max(128).nullable(),
    approvalStatus: contractApprovalStatusSchema,
    approvedVersionId: contractVersionIdSchema.nullable().optional(),
    policy: compatibilityPolicySchema,
    latestVersionId: contractVersionIdSchema,
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type EngineeringContractRecord = z.infer<typeof engineeringContractRecordSchema>;
