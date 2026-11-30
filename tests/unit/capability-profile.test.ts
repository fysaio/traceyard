import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { discoverRepository } from "../../packages/core/src/capabilities.mjs";
import { capabilityProfileSchema } from "../../shared/contracts/capability-profile";

describe("repository capability profile", () => {
  it("reports deterministic observational capabilities for a workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "traceyard-capabilities-"));
    await mkdir(join(root, "packages", "app"), { recursive: true });
    await mkdir(join(root, ".github", "workflows"), { recursive: true });
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "fixture",
        packageManager: "pnpm@9.1.0",
        workspaces: ["packages/*"],
        scripts: { test: "vitest run" },
      }),
    );
    await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(
      join(root, "packages", "app", "package.json"),
      JSON.stringify({ name: "app", scripts: { test: "jest" } }),
    );
    await writeFile(join(root, "packages", "app", "app.test.ts"), "test('works', () => {})\n");
    await writeFile(join(root, ".github", "workflows", "ci.yml"), "name: CI\n");

    const profile = await discoverRepository(root);
    expect(capabilityProfileSchema.parse(profile)).toEqual(profile);
    expect(profile.packageManager).toMatchObject({
      name: "pnpm",
      major: 9,
      source: "packageManager",
    });
    expect(profile.workspaces.map((p) => p.directory)).toEqual([".", "packages/app"]);
    expect(profile.workspaces.find((p) => p.directory === "packages/app")?.adapters).toEqual([
      "jest",
    ]);
    expect(profile.entryPoints).toEqual([
      {
        path: "packages/app/app.test.ts",
        kind: "test",
        packageDirectory: "packages/app",
        adapter: "jest",
      },
    ]);
    expect(profile.ci).toMatchObject({ present: true, workflows: [".github/workflows/ci.yml"] });
    expect(profile.policy).toEqual({ status: "none", path: null });
    expect(profile.observational).toBe(true);
    expect(profile.limitations.join(" ")).toMatch(/does not execute repository code/);
  });

  it("marks missing prerequisites and unsupported runtime knowledge explicitly", async () => {
    const root = await mkdtemp(join(tmpdir(), "traceyard-capabilities-empty-"));
    await writeFile(join(root, "README.md"), "fixture\n");
    const profile = await discoverRepository(root);
    expect(profile.packageManager.name).toBe("npm");
    expect(profile.prerequisites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "package manifest", status: "missing" }),
        expect.objectContaining({ name: "lockfile", status: "missing" }),
        expect.objectContaining({ name: "test entry point", status: "missing" }),
      ]),
    );
    expect(profile.entryPoints).toEqual([]);
  });
});
