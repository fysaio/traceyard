import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import {
  createOwnedProject,
  getDefaultProjectId,
} from "../../worker/persistence/projects";
import { sha256Base64Url, sha256Hex } from "../../worker/lib/crypto";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import {
  deriveAssuranceOutcome,
  policyFingerprintFor,
} from "../../packages/core/src/assurance-compiler.mjs";
import {
  OPENAPI_COMPATIBILITY_ADAPTER,
  evaluateEvidenceForObligation,
} from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  createChangeAssessment,
  getChangeRecord,
  grantAuthorizedException,
  setRepositoryAssurancePolicy,
  submitEvidenceToAssessment,
} from "../../worker/services/change-record-service";
import { publishAssuranceGitHubCheck } from "../../worker/services/assurance-enforcement-service";
import {
  beginRepositoryIndex,
  completeRepositoryIndex,
  uploadRepositoryIndexFiles,
} from "../../worker/services/repository-index-service";
import { createSession, ORIGIN } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `hard-${id}`,
    name: `Hardening User ${id}`,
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

async function createSecondProject(userId: string, name: string) {
  const proj = await createOwnedProject(env.DB, userId, name);
  return proj.id;
}

async function issueProjectMcpToken(userId: string, projectId: string, scopes: string[]) {
  const clientId = `cli_h_${userId}_${projectId}`;
  const grantId = `grt_h_${userId}_${projectId}`;
  const token = `tym_${await sha256Base64Url(`${grantId}:access`)}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO oauth_clients(id, name, redirects_json, ip_hash, created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    ).bind(clientId, "Hardening Agent", JSON.stringify(["https://agent.example/cb"]), "0".repeat(64), now),
    env.DB.prepare(
      "INSERT INTO mcp_grants(id, owner_user_id, project_id, client_id, scopes_json, resource, created_at, revoked_at) VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING",
    ).bind(grantId, userId, projectId, clientId, JSON.stringify(scopes), `${ORIGIN}/mcp`, now),
    env.DB.prepare(
      "INSERT INTO mcp_access_tokens(token_hash, grant_id, expires_at) VALUES(?,?,?) ON CONFLICT(token_hash) DO NOTHING",
    ).bind(await sha256Hex(token), grantId, expiresAt),
  ]);
  return token;
}

async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return "sha256=" + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("assurance hardening (adversarial suite)", () => {
  const baseSpec = {
    openapi: "3.0.3",
    info: { title: "Hardened API", version: "1.0.0" },
    paths: {
      "/orders": {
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

  it("enforces obligation-specific evidence binding (adapter, scope, snapshot, contract version, inputFingerprint)", () => {
    const policyFp = policyFingerprintFor();
    const obl = {
      obligationId: "obl_" + "1".repeat(24),
      assessmentId: "asmt_" + "2".repeat(24),
      requirementType: "contract" as const,
      requirementRef: "ctr_" + "3".repeat(24),
      requirementVersion: "ctrv_" + "4".repeat(24),
      applicableEntityId: "ent_" + "5".repeat(24),
      applicableEntityName: "Orders API",
      applicableRepositoryId: "repo_1",
      reason: "Contract changed",
      validationType: "contract_compatibility" as const,
      expectedEvidence: {
        adapter: "openapi_compatibility",
        adapterVersion: "compat/1.0.0",
        requiredScope: "AFFECTED" as const,
        minimumTrust: "HOSTED_ATTESTED" as const,
        inputFingerprint: "a".repeat(64),
        contractVersionId: "ctrv_" + "4".repeat(24),
        contractContentFingerprint: "b".repeat(64),
      },
      candidateCommit: "1".repeat(40),
      worktreeFingerprint: null,
      snapshotId: "snap_" + "6".repeat(24),
      policyFingerprint: policyFp,
      dependsOn: [],
      status: "READY" as const,
      evidenceRefs: [],
      limitation: null,
    };

    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: obl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: "repo_1",
      runId: "run_1",
      requestId: "req_1",
      source: "HOSTED_ATTESTED",
    });

    // Missing binding -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: obl,
        evidence: { ...envelope, binding: undefined },
      }).accepted,
    ).toBe(false);

    // Wrong inputFingerprint -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: obl,
        evidence: {
          ...envelope,
          revision: { ...envelope.revision, inputFingerprint: "9".repeat(64) },
        },
      }).reason,
    ).toMatch(/input fingerprint/);

    // Matching inputFingerprint but wrong scope (FOCUSED < AFFECTED) -> rejected
    const withInput = {
      ...envelope,
      revision: { ...envelope.revision, inputFingerprint: "a".repeat(64) },
    };
    expect(
      evaluateEvidenceForObligation({ obligation: obl, evidence: withInput }).reason,
    ).toMatch(/scope/);

    // Wrong adapter -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, adapter: "wrong_adapter" },
        },
      }).reason,
    ).toMatch(/adapter/);

    // Wrong adapterVersion -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, adapterVersion: "compat/9.9.9" },
        },
      }).reason,
    ).toMatch(/adapter version/);

    // Wrong contractContentFingerprint -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, contractContentFingerprint: "c".repeat(64) },
        },
      }).reason,
    ).toMatch(/contract content fingerprint/);

    // Wrong contractVersionId -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, contractVersionId: "ctrv_" + "9".repeat(24) },
        },
      }).reason,
    ).toMatch(/contract version/);

    // Wrong snapshotId -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, snapshotId: "snap_" + "9".repeat(24) },
        },
      }).reason,
    ).toMatch(/snapshot/);

    // Wrong obligationId -> rejected
    expect(
      evaluateEvidenceForObligation({
        obligation: { ...obl, expectedEvidence: { ...obl.expectedEvidence, requiredScope: "FOCUSED" } },
        evidence: {
          ...withInput,
          binding: { ...withInput.binding!, obligationId: "obl_" + "9".repeat(24) },
        },
      }).reason,
    ).toMatch(/bound to obligation/);
  });

  it("rejects self-declared HOSTED_ATTESTED via public API, fails closed on default policy & empty assessments, and logs append-only history", async () => {
    const app = createApp();
    const user = await account(9961);

    // Empty obligations NEVER return SATISFIED
    expect(deriveAssuranceOutcome([])).toBe("INSUFFICIENT_EVIDENCE");

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "h-api" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_h", commitSha: "1".repeat(40) },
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
        name: "Hardened API",
        contractType: "openapi",
        format: "json",
        repositoryId: "repo_h",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );

    // Unapproved contract + default fail-closed policy -> INSUFFICIENT_EVIDENCE
    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_h_1",
        repositoryId: "repo_h",
        headCommit: "1".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    expect(asmt.outcome).toBe("INSUFFICIENT_EVIDENCE");
    // Real contentFingerprint stored (matches contract_versions.content_fingerprint, not padded versionId)
    expect(asmt.contractVersions[0]?.contentFingerprint).toBe(ctr.version.contentFingerprint);

    const compatObl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const { envelope: forgedAttested } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: compatObl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: "repo_h",
      runId: "run_forge",
      requestId: "req_forge",
      source: "HOSTED_ATTESTED",
    });

    // Public API MUST reject self-declared HOSTED_ATTESTED with 403
    const forgeRes = await app.request(
      `${ORIGIN}/api/assessments/${asmt.assessmentId}/evidence`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({ evidence: forgedAttested, obligationId: compatObl.obligationId }),
      },
      env,
    );
    expect(forgeRes.status).toBe(403);

    // Unmapped changed path MUST produce INSUFFICIENT_EVIDENCE coverage gate
    const unmapped = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_unmapped",
        repositoryId: "repo_h",
        headCommit: "2".repeat(40),
        changedPaths: ["does/not/exist.ts"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    expect(unmapped.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(
      unmapped.obligations.some(
        (o) =>
          o.requirementRef === "coverage:unmapped_changes" &&
          o.status === "INSUFFICIENT_EVIDENCE",
      ),
    ).toBe(true);

    // Append-only decision history recorded both assessments
    const decRows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM assessment_decision_history WHERE workspace_id=? AND assessment_id=?",
    )
      .bind(user.userId, asmt.assessmentId)
      .first<{ n: number }>();
    expect(decRows?.n).toBeGreaterThanOrEqual(1);
  });

  it("resets approval on new contract version, rejects expired exceptions, and blocks stale GitHub Checks", async () => {
    const user = await account(9962);
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "ver-api" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_ver", commitSha: "1".repeat(40) },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    const v1 = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Versioned API",
        contractType: "openapi",
        format: "json",
        repositoryId: "repo_ver",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    const approved = await transitionContractApproval(
      env.DB,
      user.userId,
      v1.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: v1.version.versionId, toStatus: "approved", reason: "Approved v1" },
    );
    expect(approved.approvedVersionId).toBe(v1.version.versionId);

    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_ver",
        repositoryId: "repo_ver",
        headCommit: "1".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    const obl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;

    // Already-expired exception rejected
    await expect(
      grantAuthorizedException(env.DB, user.userId, asmt.assessmentId, "maintainer", "maintainer", {
        obligationIds: [obl.obligationId],
        reason: "Expired",
        scope: "pr",
        expiresAt: "2020-01-01T00:00:00Z",
      }),
    ).rejects.toThrow(/future timestamp/);

    // Register v2 -> approval_status MUST NOT stay "approved" for unapproved v2!
    const v2Spec = structuredClone(baseSpec);
    (v2Spec.paths["/orders"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).currency = { type: "string" };
    const v2 = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Versioned API",
        contractType: "openapi",
        format: "json",
        repositoryId: "repo_ver",
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: v2Spec,
      },
      user.projectA,
    );
    expect(v2.contract.approvalStatus).toBe("declared");
    expect(v2.contract.approvedVersionId).toBe(v1.version.versionId);

    // Approve v2 -> existing assessment tied to v1 becomes STALE on evidence submission and GitHub Check publication
    await transitionContractApproval(
      env.DB,
      user.userId,
      v1.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: v2.version.versionId, toStatus: "approved", reason: "Approved v2" },
    );

    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: obl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: "repo_ver",
      runId: "run_stale",
      requestId: "req_stale",
      source: "HOSTED_ATTESTED",
    });
    const staleSubmit = await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      asmt.assessmentId,
      "supervisor",
      envelope,
      obl.obligationId,
      { trustedSupervisor: true, projectId: user.projectA },
    );
    expect(staleSubmit.evaluations[0]?.status).toBe("STALE");

    // GitHub Check publication MUST reject stale assessment
    await expect(
      publishAssuranceGitHubCheck(env, user.userId, asmt.assessmentId, user.projectA),
    ).rejects.toThrow(/stale/);

    // Policy change invalidates a fresh assessment too
    const freshAsmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_pol_stale",
        repositoryId: "repo_ver",
        headCommit: "1".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    await setRepositoryAssurancePolicy(env.DB, user.userId, "repo_ver", "maintainer", "maintainer", {
      policyId: "default",
      version: "1.0.0",
      blockOnUnexaminedSurfaces: false,
    });
    await expect(
      publishAssuranceGitHubCheck(env, user.userId, freshAsmt.assessmentId, user.projectA),
    ).rejects.toThrow(/stale/);

    // Append-only evidence history recorded the rejected stale submission
    const evHist = await env.DB.prepare(
      "SELECT accepted, resulting_status FROM assessment_evidence_history WHERE workspace_id=? AND assessment_id=?",
    )
      .bind(user.userId, asmt.assessmentId)
      .first<{ accepted: number; resulting_status: string }>();
    expect(evHist?.accepted).toBe(0);
    expect(evHist?.resulting_status).toBe("STALE");

    // Reading record keeps immutable input references intact
    const readBack = await getChangeRecord(env.DB, user.userId, asmt.assessmentId, user.projectA);
    expect(readBack.snapshotId).toBe(snap.snapshotId);
    expect(readBack.contractVersions[0]?.versionId).toBe(v1.version.versionId);
  });

  it("enforces project-level MCP isolation within the same user account", async () => {
    const app = createApp();
    const user = await account(9963);
    const projectB = await createSecondProject(user.userId, "Project B");

    const filesB = [
      { path: "package.json", content: JSON.stringify({ name: "proj-b" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snapB = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: projectB, commitSha: "b".repeat(40) },
      index: analyzeRepositoryFiles(filesB),
      files: filesB,
    });
    await saveSystemSnapshot(env.DB, user.userId, snapB, projectB);

    const ctrB = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Project B API",
        contractType: "openapi",
        format: "json",
        repositoryId: projectB,
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      projectB,
    );
    const asmtB = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snapB.snapshotId,
      projectId: projectB,
      changeSet: {
        changeId: "chg_b",
        repositoryId: projectB,
        headCommit: "b".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
    });

    // Token scoped ONLY to Project A
    const tokenA = await issueProjectMcpToken(user.userId, user.projectA, [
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
            Authorization: `Bearer ${tokenA}`,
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

    // Project A token MUST NOT see Project B's snapshot, contract, or assessment
    const ctxRes = await callMcp("assurance_context", {});
    const ctxText = ((await ctxRes.json()) as { result: { content: Array<{ text: string }> } })
      .result.content[0]!.text;
    expect(ctxText).not.toContain(snapB.snapshotId);
    expect(ctxText).not.toContain(ctrB.contract.contractId);

    const ctrRes = await callMcp("get_contracts", { contractId: ctrB.contract.contractId });
    expect(((await ctrRes.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    const asmtRes = await callMcp("get_assessment", { assessmentId: asmtB.assessmentId });
    expect(((await asmtRes.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);
  });

  it("materializes a SystemSnapshot on repository index completion and assesses merge_group webhooks", async () => {
    const app = createApp();
    const user = await account(9964);
    const index = analyzeRepositoryFiles([
      { path: "package.json", content: '{"name":"idx-app","scripts":{"test":"vitest run"}}' },
      { path: "src/app.ts", content: "export const ok = true;" },
    ]);
    await beginRepositoryIndex(env.DB, user.projectA, {
      snapshotId: index.snapshotId,
      commit: "a".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    await uploadRepositoryIndexFiles(env.DB, user.projectA, index.snapshotId, index.files);
    const completed = await completeRepositoryIndex(env.DB, user.projectA, index.snapshotId);
    expect(completed.systemSnapshotId).toMatch(/^snap_[a-f0-9]{24}$/);

    // Connect GitHub installation + project_repositories row for merge_group webhook processing
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(99100, "acc-9964", "hard-9964", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 99100, 991001, "hard-9964/idx-app", "main", now),
    ]);

    const secret = env.GITHUB_APP_WEBHOOK_SECRET || "test-secret";
    const payload = JSON.stringify({
      action: "checks_requested",
      repository: { id: 991001 },
      merge_group: {
        head_sha: "c".repeat(40),
        base_sha: "a".repeat(40),
        head_ref: "refs/heads/gh-readonly-queue/main/pr-42",
      },
    });
    const whRes = await app.request(
      `${ORIGIN}/api/github/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-github-event": "merge_group",
          "x-hub-signature-256": await signWebhook(secret, payload),
        },
        body: payload,
      },
      { ...env, GITHUB_APP_WEBHOOK_SECRET: secret },
    );
    expect(whRes.status).toBe(200);

    const mgRow = await env.DB.prepare(
      "SELECT status, outcome FROM merge_group_events WHERE repository_id=991001",
    ).first<{ status: string; outcome: string | null }>();
    expect(mgRow?.status).toBe("BLOCKED");
    expect(mgRow?.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });
});
