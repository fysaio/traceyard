import { z } from "zod";

export const repositoryPathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (p) =>
      !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes("..") && !p.startsWith("-"),
  );

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
const entityIdSchema = z.string().regex(/^ent_[a-f0-9]{24}$/);
const snapshotIdSchema = z.string().regex(/^snap_[a-f0-9]{24}$/);

export const systemEntityTypeSchema = z.enum([
  "workspace",
  "repository",
  "package",
  "service",
  "application",
  "api",
  "endpoint",
  "schema",
  "shared_type",
  "database",
  "table",
  "migration",
  "event",
  "event_producer",
  "event_consumer",
  "generated_artifact",
  "source_definition",
  "test",
  "build_target",
  "ci_workflow",
  "deployment_unit",
  "owner",
  "engineering_contract",
]);

export const systemRelationshipTypeSchema = z.enum([
  "CONTAINS",
  "DEPENDS_ON",
  "IMPORTS",
  "IMPLEMENTS",
  "EXPOSES",
  "CONSUMES",
  "PRODUCES",
  "READS",
  "WRITES",
  "GENERATES",
  "GENERATED_FROM",
  "TESTS",
  "DEPLOYS_WITH",
  "OWNED_BY",
  "CONTRACT_GOVERNS",
  "VALIDATED_BY",
]);

export const relationshipStateSchema = z.enum([
  "Confirmed",
  "Candidate",
  "Unknown",
  "Unsupported",
  "Stale",
]);

export const graphQuerySchema = z
  .object({
    snapshotId: snapshotIdSchema.optional(),
    entityId: entityIdSchema.optional(),
    entityType: systemEntityTypeSchema.optional(),
    relationshipType: systemRelationshipTypeSchema.optional(),
    state: relationshipStateSchema.optional(),
    direction: z.enum(["outbound", "inbound", "both"]).default("both"),
    maxDepth: z.number().int().min(1).max(5).default(2),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();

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
