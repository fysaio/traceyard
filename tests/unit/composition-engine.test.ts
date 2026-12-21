import { describe, expect, it } from "vitest";
import { assessComposition } from "../../packages/core/src/composition-engine.mjs";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot, relationshipIdFor } from "../../packages/core/src/system-graph.mjs";
import { compositionAssessmentSchema, type CompositionConflict } from "../../shared/contracts/composition";
import type { SystemEntity } from "../../shared/contracts/system-graph";

describe("composition assurance engine (Scenario F)", () => {
  const baseSpec = {
    openapi: "3.0.3",
    paths: {
      "/items": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    properties: { id: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  it("detects conflicting contract modifications across two individually valid PRs", () => {
    const specA = structuredClone(baseSpec);
    (specA.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).price = { type: "number" };

    const specB = structuredClone(baseSpec);
    (specB.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).price = { type: "string" };

    const contractId = "ctr_" + "1".repeat(24);
    const result = assessComposition({
      workspaceId: "ws_1",
      repositoryId: "repo_1",
      mergeGroupCommit: "f".repeat(40),
      baseCommit: "0".repeat(40),
      candidates: [
        {
          changeId: "pr_101",
          headCommit: "1".repeat(40),
          changedPaths: ["openapi.json"],
          contractDeltas: [{ contractId, contractName: "Items API", candidateSpec: specA }],
        },
        {
          changeId: "pr_102",
          headCommit: "2".repeat(40),
          changedPaths: ["openapi.json"],
          contractDeltas: [{ contractId, contractName: "Items API", candidateSpec: specB }],
        },
      ],
    });

    expect(compositionAssessmentSchema.safeParse(result).success).toBe(true);
    expect(result.individualEvidenceReused).toBe(false);
    expect(result.outcome).toBe("VIOLATION");
    expect(
      result.conflicts.some((c: CompositionConflict) => c.kind === "overlapping_contract_modification"),
    ).toBe(true);
  });

  it("detects provider-consumer incompatibility when one PR changes a contract and another changes its consumer", () => {
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "monorepo" }) },
      { path: "packages/api/openapi.json", content: JSON.stringify(baseSpec) },
      { path: "packages/web/src/client.ts", content: "export const fetchItems = () => {};" },
    ];
    const index = analyzeRepositoryFiles(files);
    const snap = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_1", commitSha: "0".repeat(40) },
      index,
      files,
    });
    const apiEnt = snap.entities.find((e: SystemEntity) => e.type === "api")!;
    const webFile = snap.entities.find((e: SystemEntity) => e.path === "packages/web/src/client.ts")!;
    snap.relationships.push({
      id: relationshipIdFor("CONSUMES", webFile.id, apiEnt.id, "maintainer_confirmed", "ws-map"),
      type: "CONSUMES",
      sourceEntityId: webFile.id,
      targetEntityId: apiEnt.id,
      state: "Confirmed",
      provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
      crossRepository: false,
      metadata: {},
    });

    const contractId = "ctr_" + "2".repeat(24);
    const breakingSpec = structuredClone(baseSpec);
    delete (breakingSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).id;

    const result = assessComposition({
      workspaceId: "ws_1",
      repositoryId: "repo_1",
      mergeGroupCommit: "e".repeat(40),
      snapshot: snap,
      baseContracts: [
        {
          contractId,
          workspaceId: "ws_1",
          name: "Items API",
          contractType: "openapi",
          format: "json",
          repositoryId: "repo_1",
          sourcePath: "packages/api/openapi.json",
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
          latestVersionId: "ctrv_" + "2".repeat(24),
          createdAt: "2026-12-21T00:00:00Z",
          updatedAt: "2026-12-21T00:00:00Z",
          rawSpec: baseSpec,
        },
      ],
      candidates: [
        {
          changeId: "pr_provider",
          headCommit: "1".repeat(40),
          changedPaths: ["packages/api/openapi.json"],
          contractDeltas: [{ contractId, contractName: "Items API", candidateSpec: breakingSpec }],
        },
        {
          changeId: "pr_consumer",
          headCommit: "2".repeat(40),
          changedPaths: ["packages/web/src/client.ts"],
          contractDeltas: [],
        },
      ],
    });

    expect(result.outcome).toBe("VIOLATION");
    expect(
      result.conflicts.some((c: CompositionConflict) => c.kind === "provider_consumer_incompatibility"),
    ).toBe(true);
    expect(result.individualEvidenceReused).toBe(false);
  });

  it("never marks unverified composition SATISFIED even with zero static conflicts", () => {
    const result = assessComposition({
      workspaceId: "ws_1",
      repositoryId: "repo_1",
      mergeGroupCommit: "d".repeat(40),
      candidates: [
        { changeId: "pr_1", headCommit: "1".repeat(40), changedPaths: ["a.ts"], contractDeltas: [] },
        { changeId: "pr_2", headCommit: "2".repeat(40), changedPaths: ["b.ts"], contractDeltas: [] },
      ],
      combinedVerified: false,
    });
    expect(result.conflicts).toHaveLength(0);
    expect(result.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });
});
