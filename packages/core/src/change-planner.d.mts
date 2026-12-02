import type { CapabilityProfile } from "../../../shared/contracts/capability-profile";
import type {
  ChangeAwarePlan,
  ChangePlannerMetadata,
  ChangePlannerPolicy,
} from "../../../shared/contracts/change-aware-plan";
import type { RepositoryIndex } from "./repository-index.mjs";

export interface ChangePlannerOptions {
  policy?: Partial<ChangePlannerPolicy>;
  metadata?: ChangePlannerMetadata;
}

/** Build a pure, deterministic proposal for checks relevant to explicit changed paths. */
export function planChangedChecks(
  index: RepositoryIndex,
  profile: CapabilityProfile,
  changedPaths: string[],
  options?: ChangePlannerOptions,
): ChangeAwarePlan;
