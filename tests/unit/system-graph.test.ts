import { describe, expect, it } from "vitest";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  buildSystemSnapshot,
  diffSystemSnapshots,
  entityIdFor,
  mergeWorkspaceSnapshots,
  querySystemGraph,
  relationshipIdFor,
  updateSystemSnapshotIncremental,
} from "../../packages/core/src/system-graph.mjs";
import {
  systemSnapshotSchema,
  type SystemEntity,
  type SystemRelationship,
} from "../../shared/contracts/system-graph";

describe("system-graph", () => {
  const sampleFiles = [
    {
      path: "package.json",
      content: JSON.stringify({
        name: "acme-monorepo",
        scripts: { test: "vitest run" },
      }),
    },
    {
      path: "packages/api/package.json",
      content: JSON.stringify({
        name: "@acme/api",
        dependencies: { "@acme/shared": "1.0.0" },
        scripts: { test: "vitest run" },
      }),
    },
    {
      path: "packages/shared/package.json",
      content: JSON.stringify({
        name: "@acme/shared",
        scripts: { test: "vitest run" },
      }),
    },
    {
      path: "packages/api/openapi.json",
      content: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Acme API", version: "1.0.0" },
        paths: {},
      }),
    },
    {
      path: "packages/api/src/server.ts",
      content: `import { hello } from "../../shared/src/index";\nimport { missing } from "./not-there";\nexport const start = () => hello();`,
    },
    {
      path: "packages/shared/src/index.ts",
      content: `export const hello = () => "hi";`,
    },
    {
      path: "packages/api/src/server.test.ts",
      content: `import { describe, it } from "vitest";\nimport { start } from "./server";\ndescribe("server", () => { it("works", () => { start(); }); });`,
    },
    {
      path: "CODEOWNERS",
      content: `* @acme/platform\n`,
    },
  ];

  it("builds a deterministic, schema-valid SystemSnapshot with provenance and coverage", () => {
    const index = analyzeRepositoryFiles(sampleFiles);
    const snapA = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: {
        repositoryId: "repo_1",
        githubRepoId: 42,
        fullName: "acme/monorepo",
        commitSha: "a".repeat(40),
      },
      index,
      files: sampleFiles,
      inaccessibleConsumers: ["partner-mobile-app"],
    });
    const snapB = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: {
        repositoryId: "repo_1",
        githubRepoId: 42,
        fullName: "acme/monorepo",
        commitSha: "a".repeat(40),
      },
      index,
      files: [...sampleFiles].reverse(),
      inaccessibleConsumers: ["partner-mobile-app"],
    });

    expect(systemSnapshotSchema.safeParse(snapA).success).toBe(true);
    expect(snapA.snapshotId).toBe(snapB.snapshotId);
    expect(snapA.contractsDiscovered).toEqual(["packages/api/openapi.json"]);
    expect(snapA.coverage.unknownEdges).toBe(1);
    expect(snapA.coverage.inaccessibleConsumers).toEqual(["partner-mobile-app"]);

    const pkgDep = snapA.relationships.find((r: SystemRelationship) => r.type === "DEPENDS_ON");
    expect(pkgDep).toBeDefined();
    expect(pkgDep?.provenance.category).toBe("package_metadata");
    expect(pkgDep?.state).toBe("Confirmed");

    const ownerRel = snapA.relationships.find((r: SystemRelationship) => r.type === "OWNED_BY");
    expect(ownerRel?.provenance.category).toBe("codeowners");
  });

  it("rejects invalid relationship references", () => {
    const index = analyzeRepositoryFiles(sampleFiles);
    expect(() =>
      buildSystemSnapshot({
        workspaceId: "ws_1",
        repository: { repositoryId: "repo_1", commitSha: "a".repeat(40) },
        index,
        explicitRelationships: [
          {
            id: relationshipIdFor(
              "CONSUMES",
              entityIdFor("ws_1", "service", "missing-a"),
              entityIdFor("ws_1", "api", "missing-b"),
              "maintainer_confirmed",
              "manual",
            ),
            type: "CONSUMES",
            sourceEntityId: entityIdFor("ws_1", "service", "missing-a"),
            targetEntityId: entityIdFor("ws_1", "api", "missing-b"),
            state: "Confirmed",
            provenance: {
              category: "maintainer_confirmed",
              source: "manual",
              extractorVersion: "1.0.0",
            },
            crossRepository: false,
            metadata: {},
          },
        ],
      }),
    ).toThrow(/Invalid relationship/);
  });

  it("supports incremental updates and snapshot diffs without rebuilding unrelated entities", () => {
    const index = analyzeRepositoryFiles(sampleFiles);
    const base = buildSystemSnapshot({
      workspaceId: "ws_1",
      repository: { repositoryId: "repo_1", commitSha: "a".repeat(40) },
      index,
      files: sampleFiles,
    });

    const updated = updateSystemSnapshotIncremental(base, {
      repositoryId: "repo_1",
      commitSha: "b".repeat(40),
      updatedFiles: [
        {
          path: "packages/shared/src/index.ts",
          content: `export const hello = () => "updated";`,
        },
      ],
    });

    expect(updated.snapshotId).not.toBe(base.snapshotId);
    expect(updated.entities.length).toBe(base.entities.length);

    const diff = diffSystemSnapshots(base, updated);
    expect(diff.addedEntities).toHaveLength(0);
    expect(diff.removedEntities).toHaveLength(0);
    expect(diff.changedEntities).toHaveLength(1);
    expect(diff.changedEntities[0]?.after.path).toBe("packages/shared/src/index.ts");
  });

  it("merges multiple repositories into a cross-repo workspace snapshot and queries with pagination", () => {
    const providerSnap = buildSystemSnapshot({
      workspaceId: "ws_multi",
      repository: { repositoryId: "repo_provider", githubRepoId: 101, fullName: "acme/provider", commitSha: "1".repeat(40) },
      index: analyzeRepositoryFiles([
        { path: "openapi.json", content: "{}" },
      ]),
      files: [{ path: "openapi.json", content: "{}" }],
    });
    const consumerSnap = buildSystemSnapshot({
      workspaceId: "ws_multi",
      repository: { repositoryId: "repo_consumer", githubRepoId: 102, fullName: "acme/consumer", commitSha: "2".repeat(40) },
      index: analyzeRepositoryFiles([
        { path: "package.json", content: JSON.stringify({ name: "web-app" }) },
      ]),
      files: [{ path: "package.json", content: JSON.stringify({ name: "web-app" }) }],
    });

    const apiEntity = providerSnap.entities.find((e: SystemEntity) => e.type === "api")!;
    const consumerRepo = consumerSnap.entities.find((e: SystemEntity) => e.type === "repository")!;
    const crossRel = {
      id: relationshipIdFor("CONSUMES", consumerRepo.id, apiEntity.id, "maintainer_confirmed", "ws-map"),
      type: "CONSUMES" as const,
      sourceEntityId: consumerRepo.id,
      targetEntityId: apiEntity.id,
      state: "Confirmed" as const,
      provenance: {
        category: "maintainer_confirmed" as const,
        source: "ws-map",
        extractorVersion: "1.0.0",
      },
      repositoryId: "repo_consumer",
      targetRepositoryId: "repo_provider",
      crossRepository: true,
      metadata: {},
    };

    const merged = mergeWorkspaceSnapshots("ws_multi", [providerSnap, consumerSnap], [crossRel]);
    expect(merged.repositories).toHaveLength(2);
    expect(
      merged.relationships.some((r: SystemRelationship) => r.crossRepository && r.type === "CONSUMES"),
    ).toBe(true);

    const page1 = querySystemGraph(merged, { entityId: apiEntity.id, direction: "inbound", maxDepth: 1, limit: 1 });
    expect(page1.entities).toHaveLength(1);
    expect(page1.nextCursor).toBe("1");
    const page2 = querySystemGraph(merged, {
      entityId: apiEntity.id,
      direction: "inbound",
      maxDepth: 1,
      limit: 1,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.entities).toHaveLength(1);
  });
});
