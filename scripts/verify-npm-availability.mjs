#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const DEFAULT_ATTEMPTS = 6;
export const DEFAULT_DELAY_MS = 10_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export async function verifyNpmAvailability({
  version,
  registry = "https://registry.npmjs.org/",
  packageName = "traceyard",
  attempts = DEFAULT_ATTEMPTS,
  delayMs = DEFAULT_DELAY_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  npmCommand = "npm",
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  run = (command, args, options) => exec(command, args, options),
} = {}) {
  if (!version) throw new Error("VERSION is required");
  if (!Number.isInteger(attempts) || attempts < 1)
    throw new Error("attempts must be a positive integer");
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error("delayMs must be non-negative");
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0)
    throw new Error("requestTimeoutMs must be positive");

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const { stdout } = await run(
        npmCommand,
        ["view", `${packageName}@${version}`, "version", `--registry=${registry}`],
        { timeout: requestTimeoutMs },
      );
      if (stdout.trim() === version) return { attempts: attempt, version };
      lastError = new Error(
        `registry returned ${JSON.stringify(stdout.trim())}, expected ${version}`,
      );
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  throw new Error(
    `npm package ${packageName}@${version} was not available after ${attempts} attempt(s): ${lastError?.message ?? "unknown error"}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const result = await verifyNpmAvailability({ version: process.env.VERSION });
    console.log(`Verified traceyard@${result.version} on attempt ${result.attempts}.`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
