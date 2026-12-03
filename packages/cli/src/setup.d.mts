export type SetupAgent = "claude" | "codex" | "antigravity" | "cursor";
export type SetupTarget = SetupAgent | "auto" | "all";
export type SetupAgentStatus = "INSTALLED" | "ALREADY_INSTALLED" | "MANUAL_REQUIRED" | "ERROR";
export type SetupStatus = "NEEDS_SELECTION" | "ERROR" | "READY" | "MANUAL_REQUIRED";

export interface SetupAgentResult {
  agent: SetupAgent;
  status: SetupAgentStatus;
  changed: boolean;
  path: string | null;
  instruction?: string;
  error?: string;
  next: string;
}

export interface SetupResult {
  command: "setup";
  status: SetupStatus;
  exitCode: number;
  agents: SetupAgent[];
  results: SetupAgentResult[];
  repositoryFilesModified: false;
  summary: string;
  next: string;
}

export const TRACEYARD_RULE: string;

export function setupTraceyard(options?: {
  agent?: SetupTarget;
  env?: Record<string, string | undefined>;
}): Promise<SetupResult>;

export function formatSetupResult(result: SetupResult): string;
