import { z } from "zod";
import { repositoryPathSchema } from "./repository-index";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const entityIdSchema = z.string().regex(/^ent_[a-f0-9]{24}$/);
const relationshipIdSchema = z.string().regex(/^rel_[a-f0-9]{24}$/);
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
export type SystemEntityType = z.infer<typeof systemEntityTypeSchema>;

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
export type SystemRelationshipType = z.infer<typeof systemRelationshipTypeSchema>;

export const relationshipProvenanceCategorySchema = z.enum([
  "static_ast",
  "package_metadata",
  "openapi_spec",
  "asyncapi_spec",
  "proto_spec",
  "graphql_spec",
  "db_schema",
  "codeowners",
  "ci_config",
  "maintainer_confirmed",
  "runtime_integration",
  "agent_proposed",
]);
export type RelationshipProvenanceCategory = z.infer<typeof relationshipProvenanceCategorySchema>;

export const relationshipStateSchema = z.enum([
  "Confirmed",
  "Candidate",
  "Unknown",
  "Unsupported",
  "Stale",
]);
export type RelationshipState = z.infer<typeof relationshipStateSchema>;

export const relationshipProvenanceSchema = z
  .object({
    category: relationshipProvenanceCategorySchema,
    source: z.string().min(1).max(300),
    extractorVersion: z.string().min(1).max(64),
    evidenceRef: z.string().min(1).max(300).optional(),
    observedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type RelationshipProvenance = z.infer<typeof relationshipProvenanceSchema>;

export const systemEntitySchema = z
  .object({
    id: entityIdSchema,
    type: systemEntityTypeSchema,
    stableKey: z.string().min(1).max(300),
    name: z.string().min(1).max(200),
    workspaceId: z.string().min(1).max(128).optional(),
    repositoryId: z.string().min(1).max(128).optional(),
    githubRepoId: z.number().int().positive().nullable().optional(),
    path: repositoryPathSchema.nullable().optional(),
    fingerprint: digest,
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type SystemEntity = z.infer<typeof systemEntitySchema>;

export const systemRelationshipSchema = z
  .object({
    id: relationshipIdSchema,
    type: systemRelationshipTypeSchema,
    sourceEntityId: entityIdSchema,
    targetEntityId: entityIdSchema,
    state: relationshipStateSchema,
    provenance: relationshipProvenanceSchema,
    workspaceId: z.string().min(1).max(128).optional(),
    repositoryId: z.string().min(1).max(128).optional(),
    targetRepositoryId: z.string().min(1).max(128).optional(),
    crossRepository: z.boolean().default(false),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type SystemRelationship = z.infer<typeof systemRelationshipSchema>;

export const snapshotRepositoryRefSchema = z
  .object({
    repositoryId: z.string().min(1).max(128),
    githubRepoId: z.number().int().positive().nullable().optional(),
    fullName: z.string().min(1).max(240).optional(),
    commitSha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable(),
    worktreeFingerprint: digest.nullable().optional(),
    indexSnapshotId: digest.nullable().optional(),
  })
  .strict();
export type SnapshotRepositoryRef = z.infer<typeof snapshotRepositoryRefSchema>;

export const indexingCoverageSchema = z
  .object({
    scannedFiles: z.number().int().min(0),
    skippedFiles: z.number().int().min(0),
    truncated: z.boolean(),
    unknownEdges: z.number().int().min(0),
    unsupportedSurfaces: z.array(z.string().min(1).max(300)).max(100),
    inaccessibleConsumers: z.array(z.string().min(1).max(300)).max(100),
    warnings: z.array(z.string().min(1).max(300)).max(100),
  })
  .strict();
export type IndexingCoverage = z.infer<typeof indexingCoverageSchema>;

export const systemSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    snapshotId: snapshotIdSchema,
    workspaceId: z.string().min(1).max(128),
    repositories: z.array(snapshotRepositoryRefSchema).min(1).max(100),
    inputFingerprint: digest,
    extractorVersion: z.string().min(1).max(64),
    entities: z.array(systemEntitySchema),
    relationships: z.array(systemRelationshipSchema),
    contractsDiscovered: z.array(z.string().min(1).max(240)).max(500),
    coverage: indexingCoverageSchema,
    createdAt: z.string().datetime({ offset: true }),
    createdBy: z.string().min(1).max(128),
  })
  .strict();
export type SystemSnapshot = z.infer<typeof systemSnapshotSchema>;

export const snapshotDiffSchema = z
  .object({
    baseSnapshotId: snapshotIdSchema,
    candidateSnapshotId: snapshotIdSchema,
    addedEntities: z.array(systemEntitySchema),
    removedEntities: z.array(systemEntitySchema),
    changedEntities: z.array(
      z
        .object({
          before: systemEntitySchema,
          after: systemEntitySchema,
        })
        .strict(),
    ),
    addedRelationships: z.array(systemRelationshipSchema),
    removedRelationships: z.array(systemRelationshipSchema),
    changedRelationships: z.array(
      z
        .object({
          before: systemRelationshipSchema,
          after: systemRelationshipSchema,
        })
        .strict(),
    ),
  })
  .strict();
export type SnapshotDiff = z.infer<typeof snapshotDiffSchema>;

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
export type GraphQuery = z.infer<typeof graphQuerySchema>;
