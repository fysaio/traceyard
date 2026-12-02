import type { CapabilityProfile } from "../../../shared/contracts/capability-profile";
import type { RepositoryIndex } from "./repository-index.mjs";

export function discoverRepository(
  root: string,
  options?: { index?: RepositoryIndex },
): Promise<CapabilityProfile>;
