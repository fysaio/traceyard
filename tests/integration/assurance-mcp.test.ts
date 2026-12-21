import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { sha256Base64Url, sha256Hex } from "../../worker/lib/crypto";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import { createSession, ORIGIN } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `amcp-${id}`,
    name: `AMCP User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  return {
    userId: user.id,
    projectId,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

async function issueAccessToken(userId: string, projectId: string, scopes: string[]) {
  const clientId = `cli_${userId}`;
  const grantId = `grt_${userId}_${scopes.join("_").replace(/:/g, "-")}`;
  const token = `tym_${await sha256Base64Url(`${grantId}:access`)}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO oauth_clients(id, name, redirects_json, ip_hash, created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    ).bind(clientId, "Test Agent", JSON.stringify(["https://agent.example/cb"]), "0".repeat(64), now),
    env.DB.prepare(
      "INSERT INTO mcp_grants(id, owner_user_id, project_id, client_id, scopes_json, resource, created_at, revoked_at) VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING",
    ).bind(grantId, userId, projectId, clientId, JSON.stringify(scopes), `${ORIGIN}/mcp`, now),
    env.DB.prepare(
      "INSERT INTO mcp_access_tokens(token_hash, grant_id, expires_at) VALUES(?,?,?) ON CONFLICT(token_hash) DO NOTHING",
    ).bind(await sha256Hex(token), grantId, expiresAt),
  ]);

  return { token, grantId };
}

async function callMcpTool(
  app: ReturnType<typeof createApp>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  return app.request(
    `${ORIGIN}/mcp`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    },
    env,
  );
}

describe("assurance MCP tools and authorization boundaries", () => {
  const baseSpec = {
    openapi: "3.0.3",
    info: { title: "Catalog API", version: "1.0.0" },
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

  it("exposes assurance tools with strict scope enforcement, proposal-only agents, and cross-workspace isolation", async () => {
    const app = createApp();
    const userA = await account(9951);
    const userB = await account(9952);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "catalog-api" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: userA.userId,
      repository: {
        repositoryId: "repo_catalog",
        githubRepoId: 801,
        fullName: "acme/catalog",
        commitSha: "a".repeat(40),
      },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, userA.userId, snap, userA.projectId);

    const readOnlyA = await issueAccessToken(userA.userId, userA.projectId, ["investigations:read"]);
    const readWriteA = await issueAccessToken(userA.userId, userA.projectId, [
      "investigations:read",
      "investigations:run",
    ]);
    const readOnlyB = await issueAccessToken(userB.userId, userB.projectId, ["investigations:read"]);

    // 1. Read-only token can query assurance_context
    const ctxRes = await callMcpTool(app, readOnlyA.token, "assurance_context", {
      outputChars: 2000,
    });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { result: { content: Array<{ text: string }> } };
    const ctxText = ctxJson.result.content[0]!.text;
    expect(ctxText.length).toBeLessThanOrEqual(2100);
    expect(ctxText).toContain(snap.snapshotId);

    // 2. Read-only token is blocked from propose_contract and assess_change
    const blockedPropose = await callMcpTool(app, readOnlyA.token, "propose_contract", {
      name: "Catalog API",
      contractType: "openapi",
      repositoryId: "repo_catalog",
      sourcePath: "openapi.json",
      spec: baseSpec,
    });
    expect(blockedPropose.status).toBe(403);

    const blockedAssess = await callMcpTool(app, readOnlyA.token, "assess_change", {
      changeSet: {
        changeId: "chg_ro",
        repositoryId: "repo_catalog",
        headCommit: "a".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    expect(blockedAssess.status).toBe(403);

    // 3. Read/write agent can propose a contract, ALWAYS recorded as agent_proposed
    const proposeRes = await callMcpTool(app, readWriteA.token, "propose_contract", {
      name: "Catalog API",
      contractType: "openapi",
      repositoryId: "repo_catalog",
      sourcePath: "openapi.json",
      spec: baseSpec,
    });
    expect(proposeRes.status).toBe(200);
    const propJson = (await proposeRes.json()) as { result: { content: Array<{ text: string }> } };
    const propData = JSON.parse(propJson.result.content[0]!.text) as {
      contractId: string;
      approvalStatus: string;
    };
    expect(propData.approvalStatus).toBe("agent_proposed");

    // 4. Agent can assess_change and inspect get_assessment
    const assessRes = await callMcpTool(app, readWriteA.token, "assess_change", {
      snapshotId: snap.snapshotId,
      changeSet: {
        changeId: "chg_mcp_1",
        repositoryId: "repo_catalog",
        headCommit: "b".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    expect(assessRes.status).toBe(200);
    const assessJson = (await assessRes.json()) as { result: { content: Array<{ text: string }> } };
    const assessData = JSON.parse(assessJson.result.content[0]!.text) as {
      assessmentId: string;
      outcome: string;
    };
    expect(assessData.outcome).toBe("INSUFFICIENT_EVIDENCE");

    const getRes = await callMcpTool(app, readOnlyA.token, "get_assessment", {
      assessmentId: assessData.assessmentId,
    });
    expect(getRes.status).toBe(200);

    // 5. Cross-workspace isolation: userB cannot inspect userA's contract or assessment
    const isoContract = await callMcpTool(app, readOnlyB.token, "get_contracts", {
      contractId: propData.contractId,
    });
    const isoContractJson = (await isoContract.json()) as { result: { isError?: boolean } };
    expect(isoContractJson.result.isError).toBe(true);

    const isoAssessment = await callMcpTool(app, readOnlyB.token, "get_assessment", {
      assessmentId: assessData.assessmentId,
    });
    const isoAssessmentJson = (await isoAssessment.json()) as { result: { isError?: boolean } };
    expect(isoAssessmentJson.result.isError).toBe(true);
  });
});
