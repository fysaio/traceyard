export const PROJECT_SKILL_RELATIVE: string;
export const PROJECT_AGENTS_RELATIVE: string;
export const PROJECT_CLAUDE_RELATIVE: string;

export type ProjectIntegrationState =
  "CURRENT" | "NOT_INSTALLED" | "OUTDATED" | "CONFLICT" | "MODIFIED" | "CUSTOM_IMPORT";

export interface ProjectIntegrationCheck {
  id: "agents" | "skill" | "claude";
  path: string;
  status: "NOT_INSTALLED" | "PRESENT" | "CONFLICT" | "MODIFIED" | "CUSTOM_IMPORT";
  state?: ProjectIntegrationState;
  version?: string | null;
  origin?: string | null;
  reason?: string;
  note?: string;
}

export interface ProjectIntegrationFile {
  id: "agents" | "skill" | "claude";
  path: string;
  status: "INSTALLED" | "CURRENT" | "REMOVED" | "CUSTOM_IMPORT";
  changed: boolean;
}

export interface ProjectIntegrationConflict {
  id: string;
  path: string;
  reason?: string;
}

export interface ProjectIntegrationInspection {
  repositoryRoot: string;
  version: string;
  origin: string;
  status: "CURRENT" | "NOT_INSTALLED" | "OUTDATED" | "CONFLICT" | "MODIFIED";
  checks: ProjectIntegrationCheck[];
  relativeRoot: string;
}

export interface ProjectIntegrationResult {
  status: "INSTALLED" | "ALREADY_INSTALLED" | "CONFLICT" | "ERROR" | "REMOVED" | "NOT_INSTALLED";
  exitCode: number;
  summary: string;
  next?: string;
  files: ProjectIntegrationFile[];
  conflicts: ProjectIntegrationConflict[];
  repositoryRoot: string | null;
  version?: string;
  origin?: string;
  changed?: boolean;
}

export function renderProjectSkill(options: { origin: string }): string;
export function inspectProjectIntegration(options?: {
  repo?: string;
  origin?: string;
}): Promise<ProjectIntegrationInspection>;
export function installProjectIntegration(options?: {
  repo?: string;
  origin?: string;
}): Promise<ProjectIntegrationResult>;
export function removeProjectIntegration(options?: {
  repo?: string;
}): Promise<ProjectIntegrationResult>;
export function renderProjectIntegrationStatus(options: {
  integration: ProjectIntegrationInspection;
}): string;
