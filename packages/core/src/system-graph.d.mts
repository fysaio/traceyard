import type {
  GraphQuery,
  SnapshotDiff,
  SystemEntity,
  SystemRelationship,
  SystemSnapshot,
} from "../../shared/contracts/system-graph";
import type { IndexedFile, RepositoryPackage } from "../../shared/contracts/repository-index";

export const SYSTEM_GRAPH_EXTRACTOR_VERSION: string;

export function entityIdFor(scope: string, type: SystemEntity["type"], stableKey: string): string;
export function relationshipIdFor(
  type: SystemRelationship["type"],
  sourceEntityId: string,
  targetEntityId: string,
  category: SystemRelationship["provenance"]["category"],
  source: string,
): string;
export function snapshotIdFor(payload: unknown): string;

export interface BuildSystemSnapshotInput {
  workspaceId?: string;
  repository?: {
    repositoryId?: string;
    githubRepoId?: number | null;
    fullName?: string;
    commitSha?: string | null;
    worktreeFingerprint?: string | null;
  };
  index?: {
    snapshotId?: string;
    commit?: string | null;
    packages?: RepositoryPackage[];
    files?: IndexedFile[];
    coverage?: {
      scanned: number;
      skipped: number;
      truncated: boolean;
      warnings: string[];
    };
  };
  files?: Array<{ path: string; content: string }>;
  explicitRelationships?: SystemRelationship[];
  inaccessibleConsumers?: string[];
  createdAt?: string;
  createdBy?: string;
}

export function buildSystemSnapshot(input: BuildSystemSnapshotInput): SystemSnapshot;
export function mergeWorkspaceSnapshots(
  workspaceId: string,
  repoSnapshots: SystemSnapshot[],
  crossRepoLinks?: SystemRelationship[],
  options?: { createdAt?: string; createdBy?: string },
): SystemSnapshot;
export function updateSystemSnapshotIncremental(
  baseSnapshot: SystemSnapshot,
  delta: {
    repositoryId?: string;
    commitSha?: string;
    updatedFiles?: Array<{ path: string; hash?: string; content?: string; metadata?: Record<string, unknown> }>;
    removedPaths?: string[];
    addedEntities?: SystemEntity[];
    addedRelationships?: SystemRelationship[];
    createdAt?: string;
    createdBy?: string;
  },
): SystemSnapshot;
export function diffSystemSnapshots(
  baseSnapshot: SystemSnapshot,
  candidateSnapshot: SystemSnapshot,
): SnapshotDiff;
export function querySystemGraph(
  snapshot: SystemSnapshot,
  query?: Partial<GraphQuery>,
): {
  snapshotId: string;
  entities: SystemEntity[];
  relationships: SystemRelationship[];
  nextCursor: string | null;
  totalEntities: number;
};
