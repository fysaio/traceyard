import type { ChangeSet, ImpactAnalysisResult } from "../../shared/contracts/impact-analysis";
import type { SystemSnapshot } from "../../shared/contracts/system-graph";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import type { ChangePlannerPolicy } from "../../shared/contracts/change-aware-plan";

export const IMPACT_ENGINE_VERSION: string;

export function analyzeCrossSystemImpact(input: {
  snapshot: SystemSnapshot;
  changeSet: ChangeSet;
  contracts?: EngineeringContractRecord[];
  repositoryIndex?: unknown;
  capabilityProfile?: unknown;
  plannerPolicy?: Partial<ChangePlannerPolicy>;
  maxDepth?: number;
}): ImpactAnalysisResult;
