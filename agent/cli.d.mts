import type { DiscoveredOperation } from "./discovery.mjs";
export function scanDirectory(
  root: string,
): Promise<{ operations: DiscoveredOperation[]; filesScanned: number; warnings: string[] }>;
export function runFlakiness(
  root: string,
  plan: {
    commit: string;
    flakeCandidate: string;
    testPath: string;
    question: string;
    timeoutMs: number;
  },
  env: Record<string, string | undefined>,
  checkoutToken?: string,
): Promise<{
  status: "SUCCEEDED";
  command: { directory: string; script: string; testPath: string };
  counts: { passed: number; failed: number; skipped: number };
  failures: [];
  message: string;
  durationMs: number;
  exitCode: number;
  truncated: boolean;
  nodeVersion: string;
  runnerConfig?: string;
  flakeRuns: Array<{
    commit: string;
    attempt: number;
    status: "SUCCEEDED" | "FAILED" | "BLOCKED";
    message: string;
    durationMs: number;
  }>;
}>;
export function main(args?: string[]): Promise<void>;
