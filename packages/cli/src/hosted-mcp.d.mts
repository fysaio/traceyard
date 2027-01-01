import type { CredentialStore, CredentialSummary } from "./credentials.mjs";

export function callHostedTool(options: {
  origin?: string;
  toolName: string;
  args?: Record<string, unknown>;
  repository?: string | null;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{
  ok: boolean;
  status: string;
  raw?: unknown;
  structured?: Record<string, unknown> | null;
  summary?: string;
  next?: string;
}>;

export function probeHostedCapabilities(options?: {
  origin?: string;
  repository?: string | null;
  projectId?: string | null;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{
  origin: string;
  reachable: boolean | null;
  status: string;
  credential: CredentialSummary;
  authorizedProjects: Array<{ projectId: string; name?: string; repository: string | null; indexedCommit?: string | null }>;
  matchedProjectId: string | null;
  currentRepositoryAuthorized: boolean;
  indexedCommit?: string | null;
  scopes?: string[];
  browserUrl: string | null;
  summary: string;
  next: string | null;
}>;
