export function isPytestFile(path: string): boolean;
export function validPytestCase(value: string): boolean;
export function pytestRunnerConfigDigest(input: {
  packageDirectory: string;
  requirements: { name: string; hash: string };
  configs: Record<string, string>;
}): string;
export function preparePytest(
  directory: string,
  file: string,
  test: { packageDirectory: string; path: string },
  plan: { replayRecording?: unknown; flakeCandidate?: unknown; testCase?: string },
): Promise<
  | { reason: string }
  | {
      directory: string;
      file: string;
      requirements: string;
      runner: "pytest";
      runnerConfig: string;
      command: {
        directory: string;
        script: "pytest";
        testPath: string;
        testCase?: string;
      };
    }
>;
export function pytestEnvironment(
  env: Record<string, string | undefined>,
  install?: boolean,
): Record<string, string | undefined>;
export function pytestArgs(file: string, testCase: string | undefined, output: string): string[];
export function normalizePytestEvidence(
  data: { reason?: string | null; results?: Array<{ name?: string; status?: string; message?: string }> },
  exitCode: number | null,
  command: { testPath: string; testCase?: string },
): {
  status: "SUCCEEDED" | "FAILED" | "BLOCKED";
  counts: { passed: number; failed: number; skipped: number };
  failures: Array<{ file: string; name: string; message: string }>;
  truncated: boolean;
  message: string;
};
