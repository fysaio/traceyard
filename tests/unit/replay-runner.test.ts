import { describe, expect, it } from "vitest";
import { replayRunnerFingerprint } from "../../agent/replay-runner.mjs";

describe("isolated replay runner identity", () => {
  it("is deterministic and changes when runner configuration or image identity changes", () => {
    const config = "a".repeat(64),
      image = "b".repeat(64);
    const original = replayRunnerFingerprint(config, image);
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(replayRunnerFingerprint(config, image)).toBe(original);
    expect(replayRunnerFingerprint("c".repeat(64), image)).not.toBe(original);
    expect(replayRunnerFingerprint(config, "d".repeat(64))).not.toBe(original);
  });
});
