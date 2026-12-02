import { describe, expect, it } from "vitest";
import { planChangedChecks } from "../../packages/core/src/change-planner.mjs";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { changeAwarePlanSchema } from "../../shared/contracts/change-aware-plan";
import type { CapabilityProfile } from "../../shared/contracts/capability-profile";

const files = [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "fixture",
      scripts: { test: "vitest run", lint: "eslint .", typecheck: "tsc -b" },
    }),
  },
  { path: "src/db.ts", content: "export const read = () => 1;" },
  {
    path: "src/service.ts",
    content: "import { read } from './db.js'; export const load = () => read();",
  },
  { path: "src/unrelated.ts", content: "export const other = 2;" },
  {
    path: "test/service.test.ts",
    content: "import { load } from '../src/service.js'; test('loads', () => load());",
  },
  {
    path: "test/unrelated.test.ts",
    content: "import { other } from '../src/unrelated.js'; test('other', () => other);",
  },
];
const profile: CapabilityProfile = {
  schemaVersion: 1,
  repository: { root: "/tmp/fixture", identity: "fixture" },
  packageManager: {
    name: "npm" as const,
    major: null,
    source: "default" as const,
    installRoot: ".",
    lockfile: null,
  },
  workspaces: [
    {
      directory: ".",
      name: "fixture",
      scripts: ["test", "lint", "typecheck"],
      testRunner: "vitest" as const,
      adapters: ["vitest" as const],
    },
  ],
  entryPoints: [
    {
      path: "test/service.test.ts",
      kind: "test" as const,
      packageDirectory: ".",
      adapter: "vitest" as const,
    },
    {
      path: "test/unrelated.test.ts",
      kind: "test" as const,
      packageDirectory: ".",
      adapter: "vitest" as const,
    },
  ],
  policy: { status: "none" as const, path: null },
  ci: { present: false, workflows: [], hints: [] },
  prerequisites: [{ name: "lockfile", status: "present" as const, detail: "Lockfile is present." }],
  limitations: [],
  observational: true as const,
};

describe("change-aware core planner", () => {
  it("selects direct reverse-import tests and workspace scripts with explainable stable output", () => {
    const index = analyzeRepositoryFiles(files);
    const plan = planChangedChecks(index, profile, ["src/db.ts"]);
    expect(plan.selected.map((check) => check.target)).toContain("test/service.test.ts");
    expect(
      plan.selected.some(
        (check) => check.invocation.kind === "package-script" && check.invocation.script === "test",
      ),
    ).toBe(true);
    expect(plan.omitted.some((check) => check.target === "test/unrelated.test.ts")).toBe(true);
    expect(plan.affectedSurfaces.map((surface) => surface.path)).toContain("test/service.test.ts");
    expect(plan.coverage.status).toBe("targeted");
    expect(plan.unsupportedBoundaries.join(" ")).toMatch(/runtime reachability/);
    expect(changeAwarePlanSchema.parse(plan)).toEqual(plan);
    expect(planChangedChecks(index, profile, ["src/db.ts"])).toEqual(plan);
  });

  it("honors selection budgets and explains omitted candidates", () => {
    const index = analyzeRepositoryFiles(files);
    const plan = planChangedChecks(index, profile, ["src/db.ts"], {
      policy: { maxChecks: 1, maxChecksPerWorkspace: 1 },
    });
    expect(plan.selected).toHaveLength(1);
    expect(plan.omitted.length).toBeGreaterThan(0);
    expect(
      plan.omitted.every((check) =>
        ["selection_budget", "workspace_budget", "no_detected_relationship"].includes(
          check.omissionReason,
        ),
      ),
    ).toBe(true);
    expect(
      plan.unexaminedSurfaces.some((surface) => surface.surface === "omitted candidate checks"),
    ).toBe(true);
  });

  it("broadens for unresolved dependencies and labels non-related candidates as uncertain", () => {
    const index = analyzeRepositoryFiles([
      ...files,
      {
        path: "src/dynamic.ts",
        content: "import value from 'unresolved-module'; export default value;",
      },
    ]);
    const plan = planChangedChecks(index, profile, ["src/db.ts"], {
      policy: { maxChecksPerWorkspace: 20 },
    });
    expect(plan.coverage.status).toBe("broadened");
    expect(plan.coverage.unresolvedImportsPresent).toBe(true);
    expect(
      plan.selected.some(
        (check) => check.target === "test/unrelated.test.ts" && check.confidence < 0.5,
      ),
    ).toBe(true);
    expect(plan.coverage.warnings.join(" ")).toMatch(/unresolved/);
  });

  it("marks missing changed paths unknown and truncated indexes incomplete", () => {
    const index = analyzeRepositoryFiles(files);
    const unknownPathPlan = planChangedChecks(index, profile, ["src/not-indexed.ts"], {
      policy: { maxChecks: 20, maxChecksPerWorkspace: 20 },
    });
    expect(unknownPathPlan.coverage.unknownChangedPaths).toEqual(["src/not-indexed.ts"]);
    expect(unknownPathPlan.coverage.status).toBe("broadened");
    const truncated = { ...index, coverage: { ...index.coverage, truncated: true, skipped: 1 } };
    const truncatedPlan = planChangedChecks(truncated, profile, ["src/db.ts"]);
    expect(truncatedPlan.coverage.status).toBe("incomplete");
    expect(truncatedPlan.coverage.indexTruncated).toBe(true);
    expect(truncatedPlan.selected.length).toBeGreaterThan(0);
    expect(changeAwarePlanSchema.parse(truncatedPlan)).toEqual(truncatedPlan);
  });

  it("broadens when a source parse failure may hide an import edge", () => {
    const index = analyzeRepositoryFiles([
      ...files.filter((file) => file.path !== "src/service.ts"),
      { path: "src/service.ts", content: "export const = (" },
    ]);
    expect(index.coverage.warnings.join(" ")).toMatch(/Cannot parse source/);
    const plan = planChangedChecks(index, profile, ["src/db.ts"], {
      policy: { maxChecks: 20, maxChecksPerWorkspace: 20 },
    });
    expect(plan.coverage.status).toBe("incomplete");
    expect(plan.selected.find((check) => check.target === "test/unrelated.test.ts")?.reason).toMatch(
      /Coverage uncertainty broadens/,
    );
  });

  it("widens to workspace tests when test-tool configuration changes", () => {
    const index = analyzeRepositoryFiles(files);
    const plan = planChangedChecks(index, profile, ["vitest.config.ts"]);
    expect(plan.coverage.status).toBe("broadened");
    expect(plan.selected.some((check) => check.target === "test/service.test.ts")).toBe(true);
    expect(plan.selected.some((check) => check.target === "test/unrelated.test.ts")).toBe(true);
  });

  it("broadens conservatively for public, generated, migration and event path hints", () => {
    const index = analyzeRepositoryFiles([
      ...files,
      { path: "src/shared/contracts.ts", content: "export type Contract = string;" },
      { path: "src/generated/schema.ts", content: "export const generated = true;" },
      { path: "db/migrations/001.ts", content: "export const migration = true;" },
      { path: "src/events/payment.ts", content: "export const eventHandler = () => {};" },
    ]);
    const plan = planChangedChecks(index, profile, [
      "src/shared/contracts.ts",
      "src/generated/schema.ts",
      "db/migrations/001.ts",
      "src/events/payment.ts",
    ]);
    expect(plan.coverage.status).toBe("broadened");
    const broadCandidates = [...plan.selected, ...plan.omitted];
    expect(broadCandidates.some((check) => check.target === "test/unrelated.test.ts")).toBe(true);
    expect(broadCandidates.find((check) => check.target === "test/unrelated.test.ts")?.reason).toMatch(
      /broadens candidates/,
    );
    expect(plan.unexaminedSurfaces.map((surface) => surface.surface)).toEqual(
      expect.arrayContaining([
        "public-or-shared-surface",
        "generated-or-migration-surface",
        "event-or-handler-surface",
      ]),
    );
    expect(plan.coverage.warnings.join(" ")).toMatch(/broadened candidates conservatively/);
    expect(changeAwarePlanSchema.parse(plan)).toEqual(plan);
  });

  it("rejects invalid and empty explicit change sets", () => {
    const index = analyzeRepositoryFiles(files);
    expect(() => planChangedChecks(index, profile, [])).toThrow(/At least one/);
    expect(() => planChangedChecks(index, profile, ["../outside.ts"])).toThrow(
      /Invalid repository-relative/,
    );
  });
});
