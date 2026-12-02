import { describe, expect, it, vi } from "vitest";
import { verifyNpmAvailability } from "../../scripts/verify-npm-availability.mjs";

describe("npm availability verification", () => {
  it("retries a temporarily unavailable version and succeeds when it appears", async () => {
    let calls = 0;
    const sleep = vi.fn(async () => {});
    await expect(
      verifyNpmAvailability({
        version: "0.1.1",
        attempts: 3,
        delayMs: 25,
        sleep,
        run: async () => {
          calls += 1;
          if (calls < 3) throw new Error("E404");
          return { stdout: "0.1.1\n", stderr: "" };
        },
      }),
    ).resolves.toEqual({ attempts: 3, version: "0.1.1" });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(25);
  });

  it("fails visibly after the bounded retry budget when a version never appears", async () => {
    const sleep = vi.fn(async () => {});
    await expect(
      verifyNpmAvailability({
        version: "9.9.9",
        attempts: 4,
        delayMs: 10,
        sleep,
        run: async () => {
          throw new Error("E404 not found");
        },
      }),
    ).rejects.toThrow(/traceyard@9\.9\.9 was not available after 4 attempt\(s\).*E404/);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("does not accept a different version as success", async () => {
    await expect(
      verifyNpmAvailability({
        version: "0.1.1",
        attempts: 1,
        run: async () => ({ stdout: "0.1.0\n", stderr: "" }),
      }),
    ).rejects.toThrow(/expected 0\.1\.1/);
  });

  it("retries timed-out requests with a per-attempt timeout and then fails", async () => {
    const sleep = vi.fn(async () => {});
    const run = vi.fn(async (_command, _args, options) => {
      expect(options).toEqual({ timeout: 7 });
      throw Object.assign(new Error("The npm request timed out"), { code: "ETIMEDOUT" });
    });
    await expect(
      verifyNpmAvailability({
        version: "9.9.9",
        attempts: 2,
        delayMs: 3,
        requestTimeoutMs: 7,
        sleep,
        run,
      }),
    ).rejects.toThrow(/not available after 2 attempt\(s\).*timed out/);
    expect(run).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(3);
  });
});
