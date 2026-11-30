export const DEFAULT_ATTEMPTS: 6;
export const DEFAULT_DELAY_MS: 10000;
export function verifyNpmAvailability(options?: {
  version?: string;
  registry?: string;
  packageName?: string;
  attempts?: number;
  delayMs?: number;
  npmCommand?: string;
  sleep?: (ms: number) => Promise<void>;
  run?: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
}): Promise<{ attempts: number; version: string }>;
