import { z } from "zod";
import { repositoryPathSchema } from "./repository-index";
import { contractIdSchema } from "./contracts-registry";
import { assuranceOutcomeSchema } from "./assurance";
import { changeSetSchema } from "./impact-analysis";

const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const compositionCandidateSchema = z
  .object({
    changeId: z.string().min(1).max(128),
    headCommit: commitSha,
    changedPaths: z.array(repositoryPathSchema).min(1).max(1000),
    individualAssessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/).optional(),
    contractDeltas: z
      .array(
        z
          .object({
            contractId: contractIdSchema,
            contractName: z.string().min(1).max(200),
            candidateSpec: z.unknown(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();
export type CompositionCandidate = z.infer<typeof compositionCandidateSchema>;

export const compositionConflictSchema = z
  .object({
    conflictId: z.string().regex(/^conf_[a-f0-9]{24}$/),
    kind: z.enum([
      "overlapping_contract_modification",
      "provider_consumer_incompatibility",
      "overlapping_migration_or_shared_surface",
      "invalidated_individual_assumption",
      "deleted_registered_contract",
      "contract_incompatibility",
    ]),
    severity: z.enum(["breaking", "warning"]),
    description: z.string().min(1).max(500),
    involvedChangeIds: z.array(z.string().min(1).max(128)).min(1),
    contractId: contractIdSchema.nullable().optional(),
    affectedPaths: z.array(repositoryPathSchema),
  })
  .strict();
export type CompositionConflict = z.infer<typeof compositionConflictSchema>;

export const compositionAssessmentSchema = z
  .object({
    compositionId: z.string().regex(/^comp_[a-f0-9]{24}$/),
    workspaceId: z.string().min(1).max(128),
    repositoryId: z.string().min(1).max(128),
    mergeGroupCommit: commitSha,
    baseCommit: commitSha.nullable().optional(),
    baseTreeSha: commitSha.nullable().optional(),
    headTreeSha: commitSha.nullable().optional(),
    aggregateDiffFingerprint: digest.nullable().optional(),
    aggregateChangeSet: changeSetSchema.optional(),
    candidates: z.array(compositionCandidateSchema).default([]),
    conflicts: z.array(compositionConflictSchema),
    coverageLimitations: z.array(z.string().min(1).max(500)).default([]),
    individualEvidenceReused: z.literal(false),
    outcome: assuranceOutcomeSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type CompositionAssessment = z.infer<typeof compositionAssessmentSchema>;
