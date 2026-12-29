import type { CredentialStore } from "./credentials.mjs";

export const LOCAL_TOOLS: readonly string[];
export const HOSTED_TOOLS: readonly string[];

export interface RepositoryContext {
  detected: boolean;
  root: string | null;
  headCommit: string | null;
  hasUncommittedChanges: boolean;
  headPushed: boolean | null;
  remoteBranches: string[];
  remotes: Array<{ name: string; url: string; githubRepository: string | null }>;
  githubRepositories: string[];
  selectedRepository: string | null;
  ambiguousRemotes: boolean;
  nonGitHubOnly: boolean;
}

export function inspectRepositoryContext(cwd: string): Promise<RepositoryContext>;

export function discoverUnifiedCapabilities(options?: {
  cwd?: string;
  origin?: string;
  expectedRepository?: string | null;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
  skipHostedProbe?: boolean;
}): Promise<{
  repository: RepositoryContext;
  local: {
    available: boolean;
    trustLevel: "LOCAL_PROVISIONAL";
    tools: readonly string[];
    profile: unknown;
  };
  hosted: Record<string, unknown> & {
    trustLevel: "HOSTED_UNATTESTED";
    tools: readonly string[];
  };
  routing: Record<string, string>;
}>;

export function routeOperation(options?: {
  operation?: string;
  mode?: string | null;
  commit?: string | null;
  expectedRepository?: string | null;
  projectId?: string | null;
  workingTree?: boolean;
  cwd?: string;
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{
  allowed: boolean;
  runtime: "local" | "hosted";
  status?: string;
  trustLevel?: string;
  origin?: string;
  projectId?: string | null;
  repository?: string | null;
  root?: string;
  commit?: string | null;
  browserUrl?: string | null;
  candidates?: string[];
  authorizedProjects?: unknown[];
  summary?: string;
  next?: string | null;
}>;
