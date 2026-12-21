import type {
  CompositionAssessment,
  CompositionCandidate,
} from "../../shared/contracts/composition";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import type { SystemSnapshot } from "../../shared/contracts/system-graph";

export function assessComposition(input: {
  workspaceId: string;
  repositoryId: string;
  mergeGroupCommit: string;
  baseCommit?: string | null;
  candidates: CompositionCandidate[];
  baseContracts?: Array<EngineeringContractRecord & { rawSpec?: unknown }>;
  snapshot?: SystemSnapshot | null;
  combinedVerified?: boolean;
  incompleteCoverageReasons?: string[];
  createdAt?: string;
}): CompositionAssessment;
