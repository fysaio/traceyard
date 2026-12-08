export type WorkflowState =
  | "planned"
  | "queued"
  | "running"
  | "cached"
  | "blocked"
  | "cancelled"
  | "stale"
  | "completed";

export interface WorkflowExecution {
  phase: "run" | "repro" | "check" | "verify" | "guard";
  checkId: string;
  evidenceId: string | null;
  verdict: string;
  runStatus: "SUCCEEDED" | "FAILED" | "BLOCKED" | null;
  state: WorkflowState;
  revision: {
    commit: string | null;
    worktreeFingerprint: string | null;
    provisional: boolean;
    complete?: boolean;
    inputFingerprint?: string;
    exactPlannedCommit?: boolean;
  };
  recordedAt: string;
}

export type NewWorkflowExecution = Omit<WorkflowExecution, "recordedAt">;

export interface WorkflowRecord {
  workflowId: string;
  state: WorkflowState;
  identity: {
    inputFingerprint: string;
    [key: string]: unknown;
  };
  plan: {
    selected: unknown[];
    omitted: unknown[];
    [key: string]: unknown;
  };
  executions: WorkflowExecution[];
  [key: string]: unknown;
}

export function appendWorkflowExecution(
  stateDir: string,
  workflowId: string,
  execution: NewWorkflowExecution,
  options?: { makeLatest?: boolean },
): Promise<WorkflowRecord | null>;

export function createWorkflowPlan(input: {
  root: string;
  stateDir: string;
  base?: string;
}): Promise<{
  workflow: WorkflowRecord | null;
  state: WorkflowState;
  message: string | null;
}>;

export function readWorkflow(stateDir: string, workflowId: string): Promise<WorkflowRecord | null>;
