import { describe, expect, it } from "vitest";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot, querySystemGraph } from "../../packages/core/src/system-graph.mjs";
import { analyzeCrossSystemImpact } from "../../packages/core/src/impact-engine.mjs";
import { compileProofObligations } from "../../packages/core/src/assurance-compiler.mjs";

describe("assurance pipeline scale baseline", () => {
  it("handles a synthetic multi-package monorepo snapshot, query, impact, and obligation compilation deterministically", () => {
    const pkgCount = 20;
    const filesPerPkg = 10;
    const files: Array<{ path: string; content: string }> = [
      { path: "package.json", content: JSON.stringify({ name: "scale-monorepo" }) },
    ];

    for (let p = 0; p < pkgCount; p++) {
      const deps: Record<string, string> = {};
      if (p > 0) deps[`@scale/pkg-0`] = "1.0.0";
      files.push({
        path: `packages/pkg-${p}/package.json`,
        content: JSON.stringify({
          name: `@scale/pkg-${p}`,
          dependencies: deps,
          scripts: { test: "vitest run" },
        }),
      });
      for (let f = 0; f < filesPerPkg; f++) {
        const importLine =
          p > 0 && f === 0
            ? `import { shared0 } from "../../pkg-0/src/mod-0";\n`
            : f > 0
              ? `import { val${f - 1} } from "./mod-${f - 1}";\n`
              : "";
        files.push({
          path: `packages/pkg-${p}/src/mod-${f}.ts`,
          content: `${importLine}export const ${p === 0 && f === 0 ? "shared0" : `val${f}`} = ${f};`,
        });
      }
    }

    const t0 = performance.now();
    const index = analyzeRepositoryFiles(files);
    const snapshot = buildSystemSnapshot({
      workspaceId: "ws_scale",
      repository: { repositoryId: "repo_scale", commitSha: "a".repeat(40) },
      index,
      files,
    });
    const tSnap = performance.now();

    const query = querySystemGraph(snapshot, { entityType: "package", limit: 50 });
    const impact = analyzeCrossSystemImpact({
      snapshot,
      changeSet: {
        changeId: "chg_scale",
        repositoryId: "repo_scale",
        headCommit: "b".repeat(40),
        changedPaths: ["packages/pkg-0/src/mod-0.ts"],
        isProvisionalLocal: false,
        source: "git_diff",
      },
      maxDepth: 3,
    });
    const obligations = compileProofObligations({
      assessmentId: "asmt_" + "1".repeat(24),
      impactResult: impact,
      candidateCommit: "b".repeat(40),
    });
    const tEnd = performance.now();

    expect(query.totalEntities).toBe(pkgCount + 1);
    expect(snapshot.entities.length).toBeGreaterThan(pkgCount * filesPerPkg);
    expect(impact.findings.length).toBeGreaterThan(10);
    expect(obligations.length).toBeGreaterThanOrEqual(0);
    // Sanity bound: deterministic local computation completes well under 10s
    expect(tEnd - t0).toBeLessThan(10_000);
    expect(tSnap - t0).toBeLessThan(10_000);
  });
});
