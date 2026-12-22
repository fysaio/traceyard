import type {
  CompositionAssessment,
  CompositionCandidate,
} from "../../shared/contracts/composition";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import type { ChangeSet } from "../../shared/contracts/impact-analysis";
import type { SystemSnapshot } from "../../shared/contracts/system-graph";

export interface AggregateContractDelta {
  contractId: string;
  contractName?: string;
  contractType?: string;
  sourcePath?: string;
  changeKind: "added" | "modified" | "deleted" | "renamed";
  baseSpec?: unknown;
  headSpec?: unknown;
  candidateSpec?: unknown;
  identityPreserved?: boolean;
  unsupportedReason?: string;
}

export function assessComposition(input: {
  workspaceId: string;
  repositoryId: string;
  mergeGroupCommit: string;
  baseCommit?: string | null;
  baseTreeSha?: string | null;
  headTreeSha?: string | null;
  aggregateDiffFingerprint?: string | null;
  aggregateChangeSet?: ChangeSet | null;
  contractDeltas?: AggregateContractDelta[];
  candidates?: CompositionCandidate[];
  baseContracts?: Array<EngineeringContractRecord & { rawSpec?: unknown }>;
  snapshot?: SystemSnapshot | null;
  combinedVerified?: boolean;
  combinedOutcome?: "SATISFIED" | "VIOLATION" | "INSUFFICIENT_EVIDENCE" | "AUTHORIZED_EXCEPTION" | null;
  incompleteCoverageReasons?: string[];
  coverageLimitations?: string[];
  createdAt?: string;
}): CompositionAssessment;
