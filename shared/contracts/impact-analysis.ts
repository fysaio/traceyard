import { z } from "zod";
import { repositoryPathSchema } from "./repository-index";
import {
  relationshipProvenanceCategorySchema,
  relationshipStateSchema,
  systemEntityTypeSchema,
  systemRelationshipTypeSchema,
} from "./system-graph";
import { contractIdSchema } from "./contracts-registry";
import { changeAwarePlanSchema } from "./change-aware-plan";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);

export const changeSetSchema = z
  .object({
    changeId: z.string().min(1).max(128),
    repositoryId: z.string().min(1).max(128),
    githubRepoId: z.number().int().positive().nullable().optional(),
    baseCommit: commitSha.nullable().optional(),
    headCommit: commitSha.nullable().optional(),
    baseTreeSha: commitSha.nullable().optional(),
    headTreeSha: commitSha.nullable().optional(),
    mergeBaseCommit: commitSha.nullable().optional(),
    mergeGroupCommit: commitSha.nullable().optional(),
    aggregateDiffFingerprint: digest.nullable().optional(),
    worktreeFingerprint: digest.nullable().optional(),
    isProvisionalLocal: z.boolean().default(false),
    changedPaths: z.array(repositoryPathSchema).min(1).max(25000),
    source: z
      .enum(["git_diff", "github_pr", "merge_group", "local_worktree", "manual"])
      .default("git_diff"),
  })
  .strict();
export type ChangeSet = z.infer<typeof changeSetSchema>;

export const impactRelationshipStepSchema = z
  .object({
    relationshipId: z.string().regex(/^rel_[a-f0-9]{24}$/),
    type: systemRelationshipTypeSchema,
    fromEntityId: z.string().regex(/^ent_[a-f0-9]{24}$/),
    toEntityId: z.string().regex(/^ent_[a-f0-9]{24}$/),
    state: relationshipStateSchema,
    provenanceCategory: relationshipProvenanceCategorySchema,
  })
  .strict();
export type ImpactRelationshipStep = z.infer<typeof impactRelationshipStepSchema>;

export const impactFindingSchema = z
  .object({
    findingId: z.string().regex(/^imp_[a-f0-9]{24}$/),
    affectedEntityId: z.string().regex(/^ent_[a-f0-9]{24}$/),
    affectedEntityType: systemEntityTypeSchema,
    affectedEntityName: z.string().min(1).max(300),
    affectedRepositoryId: z.string().min(1).max(128).nullable(),
    relationshipPath: z.array(impactRelationshipStepSchema),
    certainty: z.enum(["Confirmed", "Candidate", "Unknown"]),
    reason: z.string().min(1).max(500),
    evidenceRefs: z.array(z.string().min(1).max(300)),
    snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/),
    contractId: contractIdSchema.nullable().optional(),
    crossRepository: z.boolean(),
    coverageLimitation: z.string().min(1).max(300).nullable().optional(),
  })
  .strict();
export type ImpactFinding = z.infer<typeof impactFindingSchema>;

export const impactCoverageSchema = z
  .object({
    complete: z.boolean(),
    unexaminedSurfaces: z.array(z.string().min(1).max(300)),
    unresolvedDependencies: z.array(z.string().min(1).max(300)),
    inaccessibleConsumers: z.array(z.string().min(1).max(300)),
    unsupportedSourceTypes: z.array(z.string().min(1).max(300)),
    missingMappings: z.array(z.string().min(1).max(300)),
    indexTruncated: z.boolean(),
    warnings: z.array(z.string().min(1).max(300)),
  })
  .strict();
export type ImpactCoverage = z.infer<typeof impactCoverageSchema>;

export const impactAnalysisResultSchema = z
  .object({
    engineVersion: z.string().min(1).max(64),
    snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/),
    changeSet: changeSetSchema,
    changedEntityIds: z.array(z.string().regex(/^ent_[a-f0-9]{24}$/)),
    affectedContractIds: z.array(contractIdSchema),
    findings: z.array(impactFindingSchema),
    coverage: impactCoverageSchema,
    plannedChecks: changeAwarePlanSchema.optional(),
  })
  .strict();
export type ImpactAnalysisResult = z.infer<typeof impactAnalysisResultSchema>;
