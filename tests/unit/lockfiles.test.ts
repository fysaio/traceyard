import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("committed lockfiles", () => {
  it("download only from the public npm registry", () => {
    const lockfiles = execFileSync("git", ["ls-files", "*package-lock.json"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    expect(lockfiles).toContain("package-lock.json");
    for (const file of lockfiles) {
      const hosts = [...readFileSync(file, "utf8").matchAll(/"resolved": "https?:\/\/([^/"]+)/g)]
        .map((match) => match[1])
        .filter((host) => host !== "registry.npmjs.org");
      expect([...new Set(hosts)], file).toEqual([]);
    }
  });
});
