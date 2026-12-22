import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { createOwnedProject, getDefaultProjectId } from "../../worker/persistence/projects";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot, relationshipIdFor } from "../../packages/core/src/system-graph.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  assessAndSaveComposition,
  createChangeAssessment,
  submitEvidenceToAssessment,
} from "../../worker/services/change-record-service";
import { processMergeGroupEvent } from "../../worker/services/merge-group-service";
import type { SystemEntity } from "../../shared/contracts/system-graph";
import { ORIGIN, createSession } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `hp5-${id}`,
    name: `Hardening5 ${id}`,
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

const baseSpec = {
  openapi: "3.0.3",
  info: { title: "HP5 API", version: "1.0.0" },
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

async function makeGitHubEnv(): Promise<Env> {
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
  return {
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
}

describe("Hardening Pass 5: exact revision pinning and mandatory graph-complete composition", () => {
  it("fails closed when a PR advances after merge-group creation while retaining queued commits in history", async () => {
    const user = await account(9995);
    const ghEnv = await makeGitHubEnv();
    const repoNumericId = 880095;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88400, "acc-9995", "hp5-9995", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88400, repoNumericId, "hp5-9995/app", "main", now),
    ]);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "hp5-app" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: {
        repositoryId: user.projectA,
        githubRepoId: repoNumericId,
        fullName: "hp5-9995/app",
        commitSha: "0".repeat(40),
      },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    const queuedSha = "a".repeat(40);
    const newerPrHeadSha = "b".repeat(40);
    const mgHeadSha = "c".repeat(40);
    const fetchedRefs: string[] = [];
    const postedChecks: Array<{ head_sha: string; conclusion: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/app/installations/") && url.includes("/access_tokens")) {
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 201 },
        );
      }
      if (url.endsWith("/check-runs") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { head_sha: string; conclusion: string };
        postedChecks.push({ head_sha: body.head_sha, conclusion: body.conclusion });
        return new Response(JSON.stringify({ id: postedChecks.length }), { status: 201 });
      }
      if (url.includes("/compare/")) {
        // Range still contains the old queuedSha
        return new Response(
          JSON.stringify({
            total_commits: 1,
            commits: [{ sha: queuedSha, parents: [{ sha: "0".repeat(40) }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/") && url.includes("/pulls")) {
        // Associated PR endpoint reports the NEWER head SHA
        return new Response(
          JSON.stringify([{ number: 55, head: { sha: newerPrHeadSha } }]),
          { status: 200 },
        );
      }
      if (/\/pulls\/55$/.test(url)) {
        // Current PR details also report the NEWER head SHA
        return new Response(
          JSON.stringify({ number: 55, head: { sha: newerPrHeadSha } }),
          { status: 200 },
        );
      }
      if (/\/pulls\/55\/commits/.test(url)) {
        // History retains queuedSha alongside newerPrHeadSha
        return new Response(
          JSON.stringify([{ sha: queuedSha }, { sha: newerPrHeadSha }]),
          { status: 200 },
        );
      }
      if (/\/pulls\/55\/files/.test(url)) {
        fetchedRefs.push("files");
        return new Response(JSON.stringify([{ filename: "openapi.json" }]), { status: 200 });
      }
      if (url.includes("/contents/")) {
        fetchedRefs.push(url);
        return new Response(
          JSON.stringify({ encoding: "base64", content: btoa(JSON.stringify(baseSpec)) }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: mgHeadSha, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );

    expect(res.membershipComplete).toBe(false);
    expect(res.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)).toEqual({ head_sha: mgHeadSha, conclusion: "action_required" });
    // Must NEVER fetch files/contents for the newer PR head SHA
    expect(fetchedRefs).toHaveLength(0);
  });

  it("enforces mandatory project-scoped graph snapshot, provider-consumer detection, and cross-project isolation in assessAndSaveComposition", async () => {
    const app = createApp();
    const user = await account(9996);
    const projectB = (await createOwnedProject(env.DB, user.userId, "Project B")).id;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88401, "acc-9996", "hp5-9996", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88401, 880096, "hp5-9996/proj-a", "main", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(projectB, 88401, 880097, "hp5-9996/proj-b", "main", now),
    ]);

    // 1. Missing snapshot can NEVER produce SATISFIED even with membership_complete=1 & SATISFIED ChangeRecord
    const mgMissingSnap = "1".repeat(40);
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status,
        candidates_json, membership_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    )
      .bind(
        "mge_no_snap",
        880096,
        mgMissingSnap,
        "0".repeat(40),
        "refs/heads/gh-readonly-queue/main/pr-1",
        "checks_requested",
        "QUEUED",
        JSON.stringify([{ changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"], contractDeltas: [] }]),
        now,
        now,
      )
      .run();
    const noSnapComp = await assessAndSaveComposition(env.DB, user.userId, {
      repositoryId: user.projectA,
      mergeGroupCommit: mgMissingSnap,
      candidates: [{ changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"], contractDeltas: [] }],
    });
    expect(noSnapComp.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // 2. Build Project A snapshot with API + downstream consumer, and Project B snapshot + contract
    const filesA = [
      { path: "package.json", content: JSON.stringify({ name: "proj-a" }) },
      { path: "packages/api/openapi.json", content: JSON.stringify(baseSpec) },
      { path: "packages/web/src/client.ts", content: "export const callApi = () => {};" },
    ];
    const snapA = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: user.projectA, githubRepoId: 880096, fullName: "hp5-9996/proj-a", commitSha: "0".repeat(40) },
      index: analyzeRepositoryFiles(filesA),
      files: filesA,
      createdAt: "2026-12-22T10:00:00Z",
    });
    const apiEnt = snapA.entities.find((e: SystemEntity) => e.type === "api")!;
    const webFile = snapA.entities.find((e: SystemEntity) => e.path === "packages/web/src/client.ts")!;
    snapA.relationships.push({
      id: relationshipIdFor("CONSUMES", webFile.id, apiEnt.id, "maintainer_confirmed", "ws-map"),
      type: "CONSUMES",
      sourceEntityId: webFile.id,
      targetEntityId: apiEnt.id,
      state: "Confirmed",
      provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
      workspaceId: user.userId,
      repositoryId: user.projectA,
      crossRepository: false,
      metadata: {},
    });
    await saveSystemSnapshot(env.DB, user.userId, snapA, user.projectA);

    const filesB = [
      { path: "package.json", content: JSON.stringify({ name: "proj-b" }) },
      { path: "packages/api/openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snapB = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: projectB, githubRepoId: 880097, fullName: "hp5-9996/proj-b", commitSha: "0".repeat(40) },
      index: analyzeRepositoryFiles(filesB),
      files: filesB,
      createdAt: "2026-12-22T10:00:00Z",
    });
    await saveSystemSnapshot(env.DB, user.userId, snapB, projectB);

    const ctrA = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Proj A API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
        sourcePath: "packages/api/openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    await transitionContractApproval(
      env.DB,
      user.userId,
      ctrA.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctrA.version.versionId, toStatus: "approved", reason: "Approved A" },
      user.projectA,
    );

    // Register a contract in Project B at the SAME sourcePath to verify cross-project isolation
    const ctrB = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Proj B API",
        contractType: "openapi",
        format: "json",
        repositoryId: projectB,
        sourcePath: "packages/api/openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      projectB,
    );

    // 3. Cross-project snapshotId supplied on POST /api/compositions/assess MUST be rejected (404)
    const crossSnapRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: "2".repeat(40),
          snapshotId: snapB.snapshotId,
          candidates: [{ changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"] }],
        }),
      },
      env,
    );
    expect(crossSnapRes.status).toBe(404);

    // 4. Authoritative composition WITHOUT snapshotId still uses Project A's snapshot and detects provider + consumer change
    const mgProvCons = "3".repeat(40);
    const breakingSpec = structuredClone(baseSpec);
    delete (breakingSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).id;

    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status,
        candidates_json, membership_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    )
      .bind(
        "mge_prov_cons",
        880096,
        mgProvCons,
        "0".repeat(40),
        "refs/heads/gh-readonly-queue/main/pr-2",
        "checks_requested",
        "QUEUED",
        JSON.stringify([
          {
            changeId: "pr_provider",
            headCommit: "d".repeat(40),
            changedPaths: ["packages/api/openapi.json"],
            contractDeltas: [
              { contractId: ctrA.contract.contractId, contractName: "Proj A API", candidateSpec: breakingSpec },
            ],
          },
          {
            changeId: "pr_consumer",
            headCommit: "e".repeat(40),
            changedPaths: ["packages/web/src/client.ts"],
            contractDeltas: [],
          },
        ]),
        now,
        now,
      )
      .run();

    const compProvConsRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: mgProvCons,
          candidates: [{ changeId: "pr_provider", headCommit: "d".repeat(40), changedPaths: ["packages/api/openapi.json"] }],
        }),
      },
      env,
    );
    expect(compProvConsRes.status).toBe(201);
    const compProvConsBody = (await compProvConsRes.json()) as {
      data: { outcome: string; conflicts: Array<{ kind: string; contractId: string | null }> };
    };
    expect(compProvConsBody.data.outcome).toBe("VIOLATION");
    expect(
      compProvConsBody.data.conflicts.some(
        (c) => c.kind === "provider_consumer_incompatibility" && c.contractId === ctrA.contract.contractId,
      ),
    ).toBe(true);
    // Project B's contract must never appear in Project A's composition conflicts
    expect(
      compProvConsBody.data.conflicts.some((c) => c.contractId === ctrB.contract.contractId),
    ).toBe(false);

    // 5. Project isolation of merge_group_events & malformed candidates_json
    const mgProjB = "4".repeat(40);
    const asmtB = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snapB.snapshotId,
      projectId: projectB,
      changeSet: {
        changeId: "chg_b",
        repositoryId: projectB,
        headCommit: mgProjB,
        changedPaths: ["packages/api/openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
      policyOverride: { requireApprovedContractsOnly: false },
    });
    const oblB = asmtB.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const { envelope: envB } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: oblB,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: projectB,
      runId: "run_b",
      requestId: "req_b",
      source: "HOSTED_ATTESTED",
    });
    await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      asmtB.assessmentId,
      "supervisor",
      envB,
      oblB.obligationId,
      { trustedSupervisor: true, projectId: projectB },
    );

    // Seed malformed candidates_json in Project B's merge_group_events
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status,
        candidates_json, membership_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    )
      .bind(
        "mge_malformed_b",
        880097,
        mgProjB,
        "0".repeat(40),
        "refs/heads/gh-readonly-queue/main/pr-9",
        "checks_requested",
        "QUEUED",
        "{not-json",
        now,
        now,
      )
      .run();

    const malformedComp = await assessAndSaveComposition(env.DB, user.userId, {
      repositoryId: projectB,
      mergeGroupCommit: mgProjB,
      candidates: [{ changeId: "pr_9", headCommit: "f".repeat(40), changedPaths: ["src/ok.ts"], contractDeltas: [] }],
    });
    expect(malformedComp.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // Project A trying to assess mgProjB cannot consume Project B's merge_group_events
    const crossGroupComp = await assessAndSaveComposition(env.DB, user.userId, {
      repositoryId: user.projectA,
      mergeGroupCommit: mgProjB,
      candidates: [{ changeId: "pr_9", headCommit: "f".repeat(40), changedPaths: ["src/ok.ts"], contractDeltas: [] }],
    });
    expect(crossGroupComp.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });
});
