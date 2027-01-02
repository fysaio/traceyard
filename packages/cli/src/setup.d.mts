import type { loginWithOAuth } from "./auth.mjs";
import type { CredentialStore } from "./credentials.mjs";
import type { ProjectIntegrationCheck, ProjectIntegrationResult } from "./project-integration.mjs";
import type { RepositoryContext } from "./routing.mjs";

export type SetupAgent = "claude" | "codex" | "antigravity" | "cursor";
export type SetupTarget = SetupAgent | "auto" | "all" | string;
export type SetupAgentStatus = "INSTALLED" | "ALREADY_INSTALLED" | "ERROR";
export type SetupStatus = "ERROR" | "CONFLICT" | "READY" | "LOCAL_READY";
export interface SetupAgentResult {
  agent: SetupAgent;
  status: SetupAgentStatus;
  changed: boolean;
  path: string | null;
  mcpPath: string | null;
  mcpStatus: string;
  instructionStatus: string;
  error?: string;
  next: string;
}

export interface SetupResult {
  command: "setup";
  status: SetupStatus;
  exitCode: number;
  agents: SetupAgent[];
  detectedAgents: SetupAgent[];
  results: SetupAgentResult[];
  repositoryFilesModified: boolean;
  projectIntegration?: ProjectIntegrationResult;
  legacyInstructions?: { removed: string[]; errors: string[] };
  repository?: RepositoryContext;
  local?: {
    verified: boolean;
    mcp: { ok: boolean; toolCount: number; tools: string[]; error?: string };
    tools: readonly string[];
  };
  hosted?: {
    origin: string;
    status: string;
    verified: boolean;
    authenticated: boolean;
    repositoryAuthorized: boolean;
    projectId: string | null;
    authorizedProjects?: unknown[];
    browserUrl: string | null;
    summary: string;
    next: string | null;
  };
  capabilities?: {
    local: readonly string[];
    hosted: readonly string[];
  };
  summary: string;
  next: string;
}

export const TRACEYARD_RULE: string;

export function detectAgents(env?: Record<string, string | undefined>): Promise<SetupAgent[]>;

export function verifyLocalMcp(options?: {
  repo?: string;
  env?: Record<string, string | undefined>;
  origin?: string;
  fetcher?: typeof fetch;
}): Promise<{ ok: boolean; toolCount: number; tools: string[]; error?: string }>;

export function setupTraceyard(options?: {
  agent?: SetupTarget;
  repo?: string;
  origin?: string;
  hostedAuth?: "auto" | "skip" | "force";
  openBrowser?: boolean;
  timeoutMs?: number;
  mcpCommand?: { command: string; args: string[] };
  onAuthorizationUrl?: (info: { url: string; opened: boolean; redirectUri: string }) => void;
  loginFn?: typeof loginWithOAuth;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<SetupResult>;

export function diagnoseSetup(options?: {
  repo?: string;
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{
  command: "doctor";
  status: "HEALTHY" | "NEEDS_ATTENTION";
  exitCode: number;
  origin: string;
  projectIntegration: {
    repositoryRoot: string | null;
    version: string;
    origin: string;
    status: string;
    checks: ProjectIntegrationCheck[];
    relativeRoot?: string;
    error?: string;
  };
  legacyGlobalInstructions: boolean;
  warnings: string[];
  agents: Array<{
    agent: SetupAgent;
    detected: boolean;
    mcpPath: string | null;
    mcpConfigured: boolean;
    mcpError: string | null;
    instructionPath: string | null;
    instructionConfigured: boolean;
    instructionError: string | null;
  }>;
  localMcp: { ok: boolean; toolCount: number; tools: string[]; error?: string };
  repository: RepositoryContext;
  hosted: Record<string, unknown>;
}>;

export function uninstallTraceyard(options?: {
  agent?: SetupTarget;
  revokeHosted?: boolean;
  legacyOnly?: boolean;
  repo?: string;
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{
  command: "uninstall";
  status: "DISCONNECTED" | "ERROR" | "CONFLICT";
  exitCode: number;
  project: ProjectIntegrationResult | null;
  results: Array<{
    agent: SetupAgent;
    instructionRemoved: boolean;
    mcpRemoved: boolean;
    errors: string[];
  }>;
  hosted: { hadCredentials: boolean; remoteRevoked: boolean; origin: string } | null;
  summary: string;
}>;

export function formatSetupResult(result: SetupResult): string;
