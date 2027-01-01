export const DEFAULT_TRACEYARD_ORIGIN: string;

export interface StoredCredential {
  origin: string;
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string;
  scope: string;
  updatedAt: string;
  backend?: "os-keychain" | "file-0600";
}

export interface CredentialSummary {
  authenticated: boolean;
  expired: boolean;
  expiringSoon?: boolean;
  scope: string | null;
  expiresAt: string | null;
  backend: string | null;
}

export interface CredentialStore {
  backend(): Promise<"os-keychain" | "file-0600">;
  get(origin?: string): Promise<StoredCredential | null>;
  set(
    origin: string,
    record: {
      clientId: string;
      accessToken: string;
      refreshToken?: string | null;
      expiresAt: string;
      scope?: string;
    },
  ): Promise<{ backend: "os-keychain" | "file-0600" }>;
  delete(origin?: string): Promise<void>;
  getProjectState(origin?: string): Promise<{
    repositories: Record<string, { repository: string; projectId: string; name: string | null; updatedAt: string }>;
  }>;
  setRepositoryProject(
    origin: string,
    repository: string,
    project: { projectId: string; name?: string | null },
  ): Promise<void>;
  clearRepositoryState(origin?: string): Promise<void>;
}

export function normalizeOrigin(raw?: string, env?: Record<string, string | undefined>): string;
export function configDirectory(env?: Record<string, string | undefined>): string;
export function createCredentialStore(options?: {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}): CredentialStore;
export function isCredentialExpired(record: { expiresAt?: string } | null, skewSeconds?: number): boolean;
export function summarizeCredential(record: StoredCredential | null): CredentialSummary;
