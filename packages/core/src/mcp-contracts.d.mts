import { z } from "zod";

export type SystemEntityType =
  | "workspace"
  | "repository"
  | "package"
  | "service"
  | "application"
  | "api"
  | "endpoint"
  | "schema"
  | "shared_type"
  | "database"
  | "table"
  | "migration"
  | "event"
  | "event_producer"
  | "event_consumer"
  | "generated_artifact"
  | "source_definition"
  | "test"
  | "build_target"
  | "ci_workflow"
  | "deployment_unit"
  | "owner"
  | "engineering_contract";

export type SystemRelationshipType =
  | "CONTAINS"
  | "DEPENDS_ON"
  | "IMPORTS"
  | "IMPLEMENTS"
  | "EXPOSES"
  | "CONSUMES"
  | "PRODUCES"
  | "READS"
  | "WRITES"
  | "GENERATES"
  | "GENERATED_FROM"
  | "TESTS"
  | "DEPLOYS_WITH"
  | "OWNED_BY"
  | "CONTRACT_GOVERNS"
  | "VALIDATED_BY";

export type RelationshipState =
  | "Confirmed"
  | "Candidate"
  | "Unknown"
  | "Unsupported"
  | "Stale";

export interface GraphQuery {
  snapshotId?: string;
  entityId?: string;
  entityType?: SystemEntityType;
  relationshipType?: SystemRelationshipType;
  state?: RelationshipState;
  direction: "outbound" | "inbound" | "both";
  maxDepth: number;
  limit: number;
  cursor?: string;
}

export interface ChangeSet {
  changeId: string;
  repositoryId: string;
  githubRepoId?: number | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  baseTreeSha?: string | null;
  headTreeSha?: string | null;
  mergeBaseCommit?: string | null;
  mergeGroupCommit?: string | null;
  aggregateDiffFingerprint?: string | null;
  worktreeFingerprint?: string | null;
  isProvisionalLocal: boolean;
  changedPaths: string[];
  source: "git_diff" | "github_pr" | "merge_group" | "local_worktree" | "manual";
}

export type ContractType =
  | "openapi"
  | "json_schema"
  | "asyncapi"
  | "protobuf"
  | "graphql"
  | "db_schema"
  | "db_migration"
  | "package_interface"
  | "architecture_rule"
  | "system_invariant";

export const repositoryPathSchema: z.ZodType<string>;
export const systemEntityTypeSchema: z.ZodType<SystemEntityType>;
export const systemRelationshipTypeSchema: z.ZodType<SystemRelationshipType>;
export const relationshipStateSchema: z.ZodType<RelationshipState>;
export const graphQuerySchema: z.ZodType<GraphQuery>;
export const changeSetSchema: z.ZodType<ChangeSet>;
export const contractTypeSchema: z.ZodType<ContractType>;
