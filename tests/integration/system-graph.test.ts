import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  buildSystemSnapshot,
  updateSystemSnapshotIncremental,
} from "../../packages/core/src/system-graph.mjs";
import { createSession, ORIGIN } from "./helpers";

async function signedInUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `graph-user-${id}`,
    name: `Graph User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

describe("system graph persistence and API", () => {
  it("persists, queries, diffs, and isolates workspace snapshots", async () => {
    const app = createApp();
    const userA = await signedInUser(9901);
    const userB = await signedInUser(9902);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "svc-a" }) },
      { path: "src/index.ts", content: "export const ok = true;" },
      { path: "openapi.json", content: JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, paths: {} }) },
    ];
    const index = analyzeRepositoryFiles(files);
    const snap1 = buildSystemSnapshot({
      workspaceId: userA.userId,
      repository: { repositoryId: "repo_a", githubRepoId: 501, fullName: "org/a", commitSha: "a".repeat(40) },
      index,
      files,
      createdAt: "2026-12-21T10:00:00Z",
    });

    const postRes = await app.request(
      `${ORIGIN}/api/system/snapshots`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          Cookie: userA.cookie,
        },
        body: JSON.stringify(snap1),
      },
      env,
    );
    expect(postRes.status).toBe(201);

    // Cross-workspace isolation: userB cannot see userA's snapshot
    const isolatedRes = await app.request(
      `${ORIGIN}/api/system/snapshots/${snap1.snapshotId}`,
      { headers: { Cookie: userB.cookie } },
      env,
    );
    expect(isolatedRes.status).toBe(404);

    // Query graph for API entities
    const queryRes = await app.request(
      `${ORIGIN}/api/system/graph/query?snapshotId=${snap1.snapshotId}&entityType=api`,
      { headers: { Cookie: userA.cookie } },
      env,
    );
    expect(queryRes.status).toBe(200);
    const queryBody = (await queryRes.json()) as { data: { entities: Array<{ type: string }> } };
    expect(queryBody.data.entities.some((e) => e.type === "api")).toBe(true);

    // Incremental update & diff
    const snap2 = updateSystemSnapshotIncremental(snap1, {
      repositoryId: "repo_a",
      commitSha: "b".repeat(40),
      updatedFiles: [{ path: "src/index.ts", content: "export const ok = false;" }],
      createdAt: "2026-12-21T10:05:00Z",
    });
    const post2Res = await app.request(
      `${ORIGIN}/api/system/snapshots`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          Cookie: userA.cookie,
        },
        body: JSON.stringify(snap2),
      },
      env,
    );
    expect(post2Res.status).toBe(201);

    const diffRes = await app.request(
      `${ORIGIN}/api/system/snapshots/diff?base=${snap1.snapshotId}&candidate=${snap2.snapshotId}`,
      { headers: { Cookie: userA.cookie } },
      env,
    );
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as { data: { changedEntities: unknown[] } };
    expect(diffBody.data.changedEntities).toHaveLength(1);
  });
});
