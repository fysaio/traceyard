export const DEFAULT_ATTEMPTS: 6;
export const DEFAULT_DELAY_MS: 10000;
export const DEFAULT_REQUEST_TIMEOUT_MS: 10000;
export function verifyNpmAvailability(options?: {
  version?: string;
  registry?: string;
  packageName?: string;
  attempts?: number;
  delayMs?: number;
  requestTimeoutMs?: number;
  npmCommand?: string;
  sleep?: (ms: number) => Promise<void>;
  run?: (
    command: string,
    args: string[],
    options: { timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}): Promise<{ attempts: number; version: string }>;
