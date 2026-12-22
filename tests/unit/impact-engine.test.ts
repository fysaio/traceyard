import { describe, expect, it } from "vitest";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  buildSystemSnapshot,
  mergeWorkspaceSnapshots,
  relationshipIdFor,
} from "../../packages/core/src/system-graph.mjs";
import { analyzeCrossSystemImpact } from "../../packages/core/src/impact-engine.mjs";
import { impactAnalysisResultSchema, type ImpactFinding } from "../../shared/contracts/impact-analysis";
import type { SystemEntity } from "../../shared/contracts/system-graph";

describe("cross-system impact engine", () => {
  it("propagates API contract changes across repositories to known consumers and preserves incomplete coverage", () => {
    const providerFiles = [
      { path: "package.json", content: JSON.stringify({ name: "provider-api" }) },
      {
        path: "openapi.json",
        content: JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: {} }),
      },
    ];
    const providerSnap = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_provider", githubRepoId: 1, fullName: "acme/provider", commitSha: "a".repeat(40) },
      index: analyzeRepositoryFiles(providerFiles),
      files: providerFiles,
      inaccessibleConsumers: ["legacy-partner-client"],
    });

    const consumer1Files = [
      { path: "package.json", content: JSON.stringify({ name: "web-app" }) },
    ];
    const consumer1Snap = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_web", githubRepoId: 2, fullName: "acme/web", commitSha: "b".repeat(40) },
      index: analyzeRepositoryFiles(consumer1Files),
      files: consumer1Files,
    });

    const consumer2Files = [
      { path: "package.json", content: JSON.stringify({ name: "mobile-bff" }) },
    ];
    const consumer2Snap = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_mobile", githubRepoId: 3, fullName: "acme/mobile", commitSha: "c".repeat(40) },
      index: analyzeRepositoryFiles(consumer2Files),
      files: consumer2Files,
    });

    const apiEntity = providerSnap.entities.find((e: SystemEntity) => e.type === "api")!;
    const webRepo = consumer1Snap.entities.find((e: SystemEntity) => e.type === "repository")!;
    const mobileRepo = consumer2Snap.entities.find((e: SystemEntity) => e.type === "repository")!;

    const merged = mergeWorkspaceSnapshots(
      "ws_1",
      [providerSnap, consumer1Snap, consumer2Snap],
      [
        {
          id: relationshipIdFor("CONSUMES", webRepo.id, apiEntity.id, "maintainer_confirmed", "ws-map"),
          type: "CONSUMES",
          sourceEntityId: webRepo.id,
          targetEntityId: apiEntity.id,
          state: "Confirmed",
          provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
          repositoryId: "repo_web",
          targetRepositoryId: "repo_provider",
          crossRepository: true,
          metadata: {},
        },
        {
          id: relationshipIdFor("CONSUMES", mobileRepo.id, apiEntity.id, "agent_proposed", "proposal"),
          type: "CONSUMES",
          sourceEntityId: mobileRepo.id,
          targetEntityId: apiEntity.id,
          state: "Candidate",
          provenance: { category: "agent_proposed", source: "proposal", extractorVersion: "1.0.0" },
          repositoryId: "repo_mobile",
          targetRepositoryId: "repo_provider",
          crossRepository: true,
          metadata: {},
        },
      ],
    );

    const result = analyzeCrossSystemImpact({
      snapshot: merged,
      changeSet: {
        changeId: "chg_1",
        repositoryId: "repo_provider",
        headCommit: "d".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
      contracts: [
        {
          contractId: "ctr_" + "1".repeat(24),
          workspaceId: "ws_1",
          name: "Provider API",
          contractType: "openapi",
          format: "json",
          repositoryId: "repo_provider",
          sourcePath: "openapi.json",
          ownerIdentity: "maintainer",
          approvalStatus: "approved",
          policy: {
            direction: "provider",
            allowAdditiveOptionalResponseProperty: true,
            allowAdditiveRequiredResponseProperty: true,
            allowAdditiveOptionalRequestProperty: true,
            allowRemovedOptionalRequestProperty: false,
            allowRemovedEndpoint: false,
            strictResponseEnumAdditions: false,
            failOnUnsupportedFeatures: true,
          },
          latestVersionId: "ctrv_" + "1".repeat(24),
          createdAt: "2026-12-21T00:00:00Z",
          updatedAt: "2026-12-21T00:00:00Z",
        },
      ],
    });

    expect(impactAnalysisResultSchema.safeParse(result).success).toBe(true);
    expect(result.affectedContractIds).toEqual(["ctr_" + "1".repeat(24)]);

    const webFinding = result.findings.find((f: ImpactFinding) => f.affectedEntityId === webRepo.id);
    const mobileFinding = result.findings.find(
      (f: ImpactFinding) => f.affectedEntityId === mobileRepo.id,
    );
    expect(webFinding?.crossRepository).toBe(true);
    expect(webFinding?.certainty).toBe("Confirmed");
    expect(mobileFinding?.crossRepository).toBe(true);
    expect(mobileFinding?.certainty).toBe("Candidate");

    // Inaccessible consumer must keep coverage incomplete!
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.inaccessibleConsumers).toEqual(["legacy-partner-client"]);
  });

  it("integrates with change-planner.mjs and flags unexamined changed paths", () => {
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "app", scripts: { test: "vitest run" } }) },
      { path: "src/core.ts", content: "export const x = 1;" },
      { path: "src/core.test.ts", content: "import './core'; test('ok', () => {});" },
    ];
    const index = analyzeRepositoryFiles(files);
    const snap = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_1", commitSha: "a".repeat(40) },
      index,
      files,
    });
    const profile = {
      workspaces: [{ directory: ".", name: "app", scripts: ["test"], testRunner: "vitest", adapters: ["vitest"] }],
      entryPoints: [{ path: "src/core.test.ts", adapter: "vitest", workspace: "." }],
    };

    const result = analyzeCrossSystemImpact({
      snapshot: snap,
      changeSet: {
        changeId: "chg_2",
        repositoryId: "repo_1",
        changedPaths: ["src/core.ts", "docs/unknown.md"],
        isProvisionalLocal: true,
        source: "local_worktree",
      },
      repositoryIndex: index,
      capabilityProfile: profile,
    });

    expect(result.plannedChecks?.selected.length).toBeGreaterThan(0);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.unexaminedSurfaces).toContain("docs/unknown.md");
  });
});
