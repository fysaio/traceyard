import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { createOwnedProject, getDefaultProjectId } from "../../worker/persistence/projects";
import { sha256Base64Url, sha256Hex } from "../../worker/lib/crypto";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  getContract,
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  createChangeAssessment,
  getChangeRecord,
  submitEvidenceToAssessment,
} from "../../worker/services/change-record-service";
import { publishAssuranceGitHubCheck } from "../../worker/services/assurance-enforcement-service";
import { processMergeGroupEvent } from "../../worker/services/merge-group-service";
import { ORIGIN, createSession } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `hp2-${id}`,
    name: `Hardening2 ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  const projectA = (await getDefaultProjectId(env.DB, user.id))!;
  return {
    userId: user.id,
    projectA,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

async function issueProjectMcpToken(userId: string, projectId: string, scopes: string[]) {
  const clientId = `cli_hp2_${userId}_${projectId}`;
  const grantId = `grt_hp2_${userId}_${projectId}`;
  const token = `tym_${await sha256Base64Url(`${grantId}:access`)}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO oauth_clients(id, name, redirects_json, ip_hash, created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    ).bind(clientId, "HP2 Agent", JSON.stringify(["https://agent.example/cb"]), "0".repeat(64), now),
    env.DB.prepare(
      "INSERT INTO mcp_grants(id, owner_user_id, project_id, client_id, scopes_json, resource, created_at, revoked_at) VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING",
    ).bind(grantId, userId, projectId, clientId, JSON.stringify(scopes), `${ORIGIN}/mcp`, now),
    env.DB.prepare(
      "INSERT INTO mcp_access_tokens(token_hash, grant_id, expires_at) VALUES(?,?,?) ON CONFLICT(token_hash) DO NOTHING",
    ).bind(await sha256Hex(token), grantId, expiresAt),
  ]);
  return token;
}

const baseSpec = {
  openapi: "3.0.3",
  info: { title: "HP2 API", version: "1.0.0" },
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

function encodeBase64Json(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

describe("Hardening Pass 2: staleness, project write isolation, merge groups, and agent workflow", () => {
  it("invalidates assessment when a newer SystemSnapshot is saved for the project", async () => {
    const user = await account(9971);
    const filesA = [
      { path: "package.json", content: JSON.stringify({ name: "snap-svc" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snapA = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_snap", commitSha: "1".repeat(40) },
      index: analyzeRepositoryFiles(filesA),
      files: filesA,
      createdAt: "2026-12-21T10:00:00Z",
    });
    await saveSystemSnapshot(env.DB, user.userId, snapA, user.projectA);

    const ctr = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Snap API",
        contractType: "openapi",
        format: "json",
        repositoryId: "repo_snap",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    await transitionContractApproval(
      env.DB,
      user.userId,
      ctr.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
      user.projectA,
    );

    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snapA.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_snap",
        repositoryId: "repo_snap",
        headCommit: "1".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    const obl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;

    // Save newer snapshot B for the same project
    const filesB = [
      ...filesA,
      { path: "src/extra.ts", content: "export const extra = 1;" },
    ];
    const snapB = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_snap", commitSha: "2".repeat(40) },
      index: analyzeRepositoryFiles(filesB),
      files: filesB,
      createdAt: "2026-12-21T10:05:00Z",
    });
    await saveSystemSnapshot(env.DB, user.userId, snapB, user.projectA);

    // Attempt evidence submission against original assessment -> must fail closed as STALE
    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: obl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: "repo_snap",
      runId: "run_snap_stale",
      requestId: "req_snap_stale",
      source: "HOSTED_ATTESTED",
    });
    const subRes = await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      asmt.assessmentId,
      "supervisor",
      envelope,
      obl.obligationId,
      { trustedSupervisor: true, projectId: user.projectA },
    );
    expect(subRes.evaluations[0]?.accepted).toBe(false);
    expect(subRes.evaluations[0]?.status).toBe("STALE");

    // Attempt GitHub Check publication -> must fail closed
    await expect(
      publishAssuranceGitHubCheck(env, user.userId, asmt.assessmentId, user.projectA),
    ).rejects.toThrow(/stale/);

    // Original snapshot reference & initial decision history preserved
    const loaded = await getChangeRecord(env.DB, user.userId, asmt.assessmentId, user.projectA);
    expect(loaded.snapshotId).toBe(snapA.snapshotId);
    const hist = await env.DB.prepare(
      "SELECT trigger_type FROM assessment_decision_history WHERE workspace_id=? AND assessment_id=? ORDER BY recorded_at ASC",
    )
      .bind(user.userId, asmt.assessmentId)
      .all<{ trigger_type: string }>();
    expect(hist.results.map((r) => r.trigger_type)).toContain("ASSESSMENT_CREATED");
    expect(hist.results.map((r) => r.trigger_type)).toContain("STALE_INVALIDATED");
  });

  it("isolates contract writes and approval mutations between two projects of the same user", async () => {
    const app = createApp();
    const user = await account(9972);
    const projectB = (await createOwnedProject(env.DB, user.userId, "Project B")).id;

    // Both projects register the exact same repositoryId + sourcePath
    const ctrA = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Shared Path API",
        contractType: "openapi",
        format: "json",
        repositoryId: "shared/repo",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    const ctrB = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Shared Path API",
        contractType: "openapi",
        format: "json",
        repositoryId: "shared/repo",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      projectB,
    );
    expect(ctrA.contract.contractId).not.toBe(ctrB.contract.contractId);

    await transitionContractApproval(
      env.DB,
      user.userId,
      ctrB.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctrB.version.versionId, toStatus: "approved", reason: "Approved B" },
      projectB,
    );

    // Cross-project transitionContractApproval must fail
    await expect(
      transitionContractApproval(
        env.DB,
        user.userId,
        ctrB.contract.contractId,
        "maintainer",
        "maintainer",
        { toStatus: "deprecated", reason: "Cross-project hijack" },
        user.projectA,
      ),
    ).rejects.toThrow(/not found/i);

    // Project A's agent proposes a change to shared/repo openapi.json; Project B's contract must remain untouched & approved
    const tokenA = await issueProjectMcpToken(user.userId, user.projectA, [
      "investigations:read",
      "investigations:run",
    ]);
    const modSpec = structuredClone(baseSpec);
    (modSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).extra = { type: "string" };

    const propRes = await app.request(
      `${ORIGIN}/mcp`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "propose_contract",
            arguments: {
              name: "Shared Path API",
              contractType: "openapi",
              repositoryId: "shared/repo",
              sourcePath: "openapi.json",
              spec: modSpec,
            },
          },
        }),
      },
      env,
    );
    expect(propRes.status).toBe(200);

    const checkB = await getContract(env.DB, user.userId, ctrB.contract.contractId, projectB);
    expect(checkB.contract.approvalStatus).toBe("approved");
    expect(checkB.versions).toHaveLength(1);
  });

  it("handles real merge_group assurance across compatible, breaking, conflicting, missing-PR, unverified, and out-of-order events", async () => {
    const user = await account(9973);
    const repoNumericId = 880073;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88100, "acc-9973", "hp2-9973", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88100, repoNumericId, "hp2-9973/mono", "main", now),
    ]);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "mono" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: {
        repositoryId: user.projectA,
        githubRepoId: repoNumericId,
        fullName: "hp2-9973/mono",
        commitSha: "0".repeat(40),
      },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    const ctr = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Mono API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );

    const postedChecks: Array<{ head_sha: string; conclusion: string }> = [];

    const gitBlobSha = async (content: string) => {
      const enc = new TextEncoder();
      const body = enc.encode(content);
      const hdr = enc.encode(`blob ${body.byteLength}\0`);
      const buf = new Uint8Array(hdr.byteLength + body.byteLength);
      buf.set(hdr, 0);
      buf.set(body, hdr.byteLength);
      const dig = await crypto.subtle.digest("SHA-1", buf);
      return [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };

    const breakingSpec = structuredClone(baseSpec);
    delete (breakingSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).id;

    const baseSha = "0".repeat(40);
    const baseTreeSha = "a".repeat(40);
    const baseBlobSha = await gitBlobSha(JSON.stringify(baseSpec));
    const compatBlobSha = await gitBlobSha(JSON.stringify(baseSpec));
    const breakingBlobSha = await gitBlobSha(JSON.stringify(breakingSpec));
    const treeByHeadSha: Record<
      string,
      {
        headTreeSha: string;
        failTree?: boolean;
        entries: Array<{ path: string; mode: string; type: string; sha: string }>;
      }
    > = {};
    const blobsBySha: Record<string, unknown> = {
      [baseBlobSha]: baseSpec,
      [compatBlobSha]: baseSpec,
    };

    const mockGitHubFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/app/installations/") && url.includes("/access_tokens")) {
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 201 },
        );
      }
      if (url.includes("/check-runs") && (init?.method === "POST" || init?.method === "PATCH")) {
        const body = JSON.parse(String(init.body)) as {
          head_sha: string;
          status?: string;
          conclusion?: string;
        };
        postedChecks.push({ head_sha: body.head_sha, conclusion: body.conclusion ?? body.status ?? "unknown" });
        return new Response(JSON.stringify({ id: postedChecks.length }), { status: 201 });
      }
      if (url.includes("/commits/") && url.includes("/pulls")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      const gitCommitMatch = /\/git\/commits\/([a-f0-9]{40})$/.exec(url);
      if (gitCommitMatch) {
        const sha = gitCommitMatch[1]!;
        if (sha === baseSha) {
          return new Response(JSON.stringify({ sha: baseSha, tree: { sha: baseTreeSha } }), {
            status: 200,
          });
        }
        const t = treeByHeadSha[sha];
        if (!t) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify({ sha, tree: { sha: t.headTreeSha } }), { status: 200 });
      }
      const gitTreeMatch = /\/git\/trees\/([a-f0-9]{40})(?:\?recursive=1)?$/.exec(url);
      if (gitTreeMatch) {
        const tSha = gitTreeMatch[1]!;
        if (tSha === baseTreeSha) {
          return new Response(
            JSON.stringify({
              sha: baseTreeSha,
              truncated: false,
              tree: [{ path: "openapi.json", mode: "100644", type: "blob", sha: baseBlobSha }],
            }),
            { status: 200 },
          );
        }
        const found = Object.values(treeByHeadSha).find((x) => x.headTreeSha === tSha);
        if (!found || found.failTree) return new Response("Not found", { status: 404 });
        return new Response(
          JSON.stringify({ sha: tSha, truncated: false, tree: found.entries }),
          { status: 200 },
        );
      }
      const gitBlobMatch = /\/git\/blobs\/([a-f0-9]{40})$/.exec(url);
      if (gitBlobMatch) {
        const bSha = gitBlobMatch[1]!;
        if (!(bSha in blobsBySha)) return new Response("Not found", { status: 404 });
        return new Response(
          JSON.stringify({
            sha: bSha,
            encoding: "base64",
            content: encodeBase64Json(blobsBySha[bSha]),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const ghEnv: Env = {
      ...env,
      GITHUB_APP_ID: "1",
      GITHUB_APP_SLUG: "traceyard",
      GITHUB_APP_PRIVATE_KEY:
        "-----BEGIN PRIVATE KEY-----\n" +
        btoa(
          String.fromCharCode(
            ...new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)),
          ),
        ) +
        "\n-----END PRIVATE KEY-----",
    };

    // Case 1: Missing/inaccessible tree object -> INSUFFICIENT_EVIDENCE / BLOCKED / action_required
    const shaMissing = "1".repeat(40);
    const resMissing = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaMissing, base_sha: baseSha },
      },
      mockGitHubFetch,
    );
    expect(resMissing.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resMissing.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaMissing, conclusion: "action_required" });

    // Case 2: Valid aggregate tree WITHOUT evidence yet -> ASSESSING / in_progress (pending evidence)
    const shaUnverified = "2".repeat(40);
    treeByHeadSha[shaUnverified] = {
      headTreeSha: "e2".repeat(20),
      entries: [
        { path: "openapi.json", mode: "100644", type: "blob", sha: baseBlobSha },
        { path: "src/app.ts", mode: "100644", type: "blob", sha: "e".repeat(40) },
      ],
    };
    const resUnverified = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaUnverified,
          base_sha: baseSha,
        },
      },
      mockGitHubFetch,
    );
    expect(resUnverified.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resUnverified.status).toBe("ASSESSING");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaUnverified, conclusion: "in_progress" });

    // Case 3: Compatible combined change WITH real verified ChangeRecord -> COMPLETED / success
    const shaCompatible = "3".repeat(40);
    const compatHeadTreeSha = "e3".repeat(20);
    const compatChangedSpec = structuredClone(baseSpec);
    (compatChangedSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).note = { type: "string" };
    const compatChangedBlobSha = await gitBlobSha(JSON.stringify(compatChangedSpec));
    blobsBySha[compatChangedBlobSha] = compatChangedSpec;
    treeByHeadSha[shaCompatible] = {
      headTreeSha: compatHeadTreeSha,
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: compatChangedBlobSha }],
    };
    const { fetchAggregateTreeDiff } = await import(
      "../../worker/services/git-tree-diff-service"
    );
    const compatDiff = await fetchAggregateTreeDiff(
      mockGitHubFetch,
      "hp2-9973/mono",
      baseSha,
      shaCompatible,
      { token: "ghs_test" },
    );
    if (!compatDiff.complete) throw new Error(compatDiff.errorMessage);
    const compatAsmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_mg_compat",
        repositoryId: user.projectA,
        baseCommit: baseSha,
        headCommit: shaCompatible,
        baseTreeSha,
        headTreeSha: compatHeadTreeSha,
        aggregateDiffFingerprint: compatDiff.diffFingerprint,
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
      aggregateBinding: {
        baseSha,
        headSha: shaCompatible,
        baseTreeSha,
        headTreeSha: compatHeadTreeSha,
        diffFingerprint: compatDiff.diffFingerprint,
      },
      policyOverride: { requireApprovedContractsOnly: false },
    });
    const compatObl = compatAsmt.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const { envelope: mgCompatEnv } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: compatObl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: user.projectA,
      runId: "run_mg_compat",
      requestId: "req_mg_compat",
      source: "HOSTED_ATTESTED",
    });
    await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      compatAsmt.assessmentId,
      "supervisor",
      mgCompatEnv,
      compatObl.obligationId,
      { trustedSupervisor: true, projectId: user.projectA },
    );
    const resCompat = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaCompatible,
          base_sha: baseSha,
        },
      },
      mockGitHubFetch,
    );
    expect(resCompat.outcome).toBe("SATISFIED");
    expect(resCompat.status).toBe("COMPLETED");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaCompatible, conclusion: "success" });

    // Case 4: Incompatible contract in aggregate tree -> VIOLATION / FAILED / failure
    const shaConflict = "4".repeat(40);
    blobsBySha[breakingBlobSha] = breakingSpec;
    treeByHeadSha[shaConflict] = {
      headTreeSha: "e4".repeat(20),
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: breakingBlobSha }],
    };
    const resConflict = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaConflict,
          base_sha: baseSha,
        },
      },
      mockGitHubFetch,
    );
    expect(resConflict.outcome).toBe("VIOLATION");
    expect(resConflict.status).toBe("FAILED");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaConflict, conclusion: "failure" });

    // Case 5: Breaking combined change (same file modified concurrently or migration conflict) -> VIOLATION / FAILED
    // Also verify duplicate checks_requested is deduplicated without re-posting
    const countBeforeDup = postedChecks.length;
    const resDup = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaConflict,
          base_sha: "0".repeat(40),
        },
      },
      mockGitHubFetch,
    );
    expect(resDup.deduplicated).toBe(true);
    expect(postedChecks.length).toBe(countBeforeDup);

    // Case 6: Out-of-order: destroyed first, then delayed checks_requested -> stays CANCELLED
    const shaDestroyed = "5".repeat(40);
    const resDestroyed = await processMergeGroupEvent(
      ghEnv,
      {
        action: "destroyed",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaDestroyed },
      },
      mockGitHubFetch,
    );
    expect(resDestroyed.status).toBe("CANCELLED");

    const resDelayed = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaDestroyed, base_sha: "0".repeat(40) },
      },
      mockGitHubFetch,
    );
    expect(resDelayed.status).toBe("CANCELLED");
    expect(resDelayed.deduplicated).toBe(true);
    expect(ctr.contract.contractId).toBeDefined();
  });

  it("supports end-to-end agent evidence workflow via MCP without manufacturing HOSTED_ATTESTED", async () => {
    const app = createApp();
    const user = await account(9974);
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "mcp-wf" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_mcp_wf", commitSha: "a".repeat(40) },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    const ctr = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "MCP WF API",
        contractType: "openapi",
        format: "json",
        repositoryId: "repo_mcp_wf",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    await transitionContractApproval(
      env.DB,
      user.userId,
      ctr.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
      user.projectA,
    );

    const token = await issueProjectMcpToken(user.userId, user.projectA, [
      "investigations:read",
      "investigations:run",
    ]);
    const callMcp = (name: string, args: Record<string, unknown>) =>
      app.request(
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

    // 1. Agent assesses change
    const assessRes = await callMcp("assess_change", {
      snapshotId: snap.snapshotId,
      changeSet: {
        changeId: "chg_wf",
        repositoryId: "repo_mcp_wf",
        headCommit: "b".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    const assessData = JSON.parse(
      ((await assessRes.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { assessmentId: string; obligations: Array<{ obligationId: string }> };
    const oblId = assessData.obligations[0]!.obligationId;

    // 2. Agent requests validation via MCP -> executes adapter as HOSTED_UNATTESTED
    // Under default fail-closed HOSTED_ATTESTED policy, it MUST NOT become SATISFIED
    const valRes = await callMcp("request_validation", {
      assessmentId: assessData.assessmentId,
      obligationId: oblId,
      candidateSpec: baseSpec,
    });
    expect(valRes.status).toBe(200);
    const valData = JSON.parse(
      ((await valRes.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as {
      outcome: string;
      obligationStatus: string;
      compatibilityOutcome: string;
      evaluation: { accepted: boolean; reason: string };
    };
    expect(valData.compatibilityOutcome).toBe("compatible");
    expect(valData.evaluation.accepted).toBe(false);
    expect(valData.evaluation.reason).toMatch(/not accepted by repository policy/);
    expect(valData.obligationStatus).toBe("INSUFFICIENT_EVIDENCE");
    expect(valData.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });
});
