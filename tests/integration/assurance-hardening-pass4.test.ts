import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  createChangeAssessment,
  submitEvidenceToAssessment,
  verifyCombinedChangeRecord,
} from "../../worker/services/change-record-service";
import { processMergeGroupEvent } from "../../worker/services/merge-group-service";
import { ORIGIN, createSession } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `hp4-${id}`,
    name: `Hardening4 ${id}`,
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
  info: { title: "HP4 API", version: "1.0.0" },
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

describe("Hardening Pass 4: authoritative composition inputs, real merge_group schema, and contract-version invalidation", () => {
  it("prevents caller-supplied candidate subsets from producing SATISFIED on POST /api/compositions/assess", async () => {
    const app = createApp();
    const user = await account(9991);
    const repoNumericId = 880091;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88300, "acc-9991", "hp4-9991", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88300, repoNumericId, "hp4-9991/app", "main", now),
    ]);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "hp4-app" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: {
        repositoryId: user.projectA,
        githubRepoId: repoNumericId,
        fullName: "hp4-9991/app",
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
        name: "HP4 API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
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
      { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved v1" },
      user.projectA,
    );

    // Create a valid SATISFIED combined-revision ChangeRecord
    const mgSha = "1".repeat(40);
    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_mg_auth",
        repositoryId: user.projectA,
        headCommit: mgSha,
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
    });
    const obl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: obl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: user.projectA,
      runId: "run_mg_auth",
      requestId: "req_mg_auth",
      source: "HOSTED_ATTESTED",
    });
    await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      asmt.assessmentId,
      "supervisor",
      envelope,
      obl.obligationId,
      { trustedSupervisor: true, projectId: user.projectA },
    );

    // Case A: Without an authoritative merge_group_events record, caller-supplied subset MUST return INSUFFICIENT_EVIDENCE
    const noGroupRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: mgSha,
          candidates: [
            { changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/clean.ts"] },
          ],
        }),
      },
      env,
    );
    expect(noGroupRes.status).toBe(201);
    const noGroupBody = (await noGroupRes.json()) as { data: { outcome: string } };
    expect(noGroupBody.data.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // Case B: Authoritative merge group has TWO PRs with conflicting changes; caller submits only ONE clean PR.
    // Server MUST use the authoritative two-PR set and return VIOLATION (never SATISFIED!).
    const specP1 = structuredClone(baseSpec);
    (specP1.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).tag = { type: "string" };
    const specP2 = structuredClone(baseSpec);
    (specP2.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).tag = { type: "number" };

    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, head_ref, action, status,
        candidates_json, membership_complete, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,1,?,?)`,
    )
      .bind(
        "mge_auth_two_prs",
        repoNumericId,
        mgSha,
        "0".repeat(40),
        "refs/heads/gh-readonly-queue/main/pr-1",
        "checks_requested",
        "FAILED",
        JSON.stringify([
          {
            changeId: "pr_1",
            headCommit: "a".repeat(40),
            changedPaths: ["openapi.json"],
            contractDeltas: [
              { contractId: ctr.contract.contractId, contractName: "HP4 API", candidateSpec: specP1 },
            ],
          },
          {
            changeId: "pr_2",
            headCommit: "b".repeat(40),
            changedPaths: ["openapi.json"],
            contractDeltas: [
              { contractId: ctr.contract.contractId, contractName: "HP4 API", candidateSpec: specP2 },
            ],
          },
        ]),
        now,
        now,
      )
      .run();

    const subsetRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: mgSha,
          candidates: [
            { changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/clean.ts"] },
          ],
        }),
      },
      env,
    );
    expect(subsetRes.status).toBe(201);
    const subsetBody = (await subsetRes.json()) as {
      data: { outcome: string; candidates: unknown[] };
    };
    expect(subsetBody.data.outcome).toBe("VIOLATION");
    expect(subsetBody.data.candidates).toHaveLength(2);
  });

  it("handles realistic GitHub merge_group payloads without constituent_pulls across single, multi, empty, partial, truncated, and conflicting groups", async () => {
    const user = await account(9992);
    const ghEnv = await makeGitHubEnv();
    const repoNumericId = 880092;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88301, "acc-9992", "hp4-9992", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88301, repoNumericId, "hp4-9992/mono", "main", now),
    ]);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "hp4-mono" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: {
        repositoryId: user.projectA,
        githubRepoId: repoNumericId,
        fullName: "hp4-9992/mono",
        commitSha: "0".repeat(40),
      },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "HP4 Mono API",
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
    let compareResponse: { total_commits: number; commits: Array<{ sha: string; parents?: Array<{ sha: string }> }> } = {
      total_commits: 0,
      commits: [],
    };
    let pullsResponse: Array<{ number: number; head?: { sha: string } }> = [];
    let prData: Record<number, { headSha: string; commits: string[]; files: string[]; spec?: unknown }> = {};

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
        return new Response(JSON.stringify(compareResponse), { status: 200 });
      }
      if (url.includes("/commits/") && url.includes("/pulls")) {
        return new Response(JSON.stringify(pullsResponse), { status: 200 });
      }
      const prCommitsMatch = /\/pulls\/(\d+)\/commits/.exec(url);
      if (prCommitsMatch) {
        const p = prData[Number(prCommitsMatch[1])];
        if (!p) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify(p.commits.map((sha) => ({ sha }))), { status: 200 });
      }
      const prMatch = /\/pulls\/(\d+)$/.exec(url);
      if (prMatch) {
        const p = prData[Number(prMatch[1])];
        if (!p) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify({ number: Number(prMatch[1]), head: { sha: p.headSha } }), {
          status: 200,
        });
      }
      const filesMatch = /\/pulls\/(\d+)\/files/.exec(url);
      if (filesMatch) {
        const p = prData[Number(filesMatch[1])];
        if (!p) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify(p.files.map((filename) => ({ filename }))), { status: 200 });
      }
      const contentsMatch = /\/contents\/([^?]+)\?ref=([a-f0-9]{40})/.exec(url);
      if (contentsMatch) {
        const ref = contentsMatch[2]!;
        const p = Object.values(prData).find((x) => x.headSha === ref);
        if (p?.spec) {
          return new Response(
            JSON.stringify({ encoding: "base64", content: btoa(JSON.stringify(p.spec)) }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      }
      return new Response("Not found", { status: 404 });
    };

    async function seedSatisfiedCombined(sha: string) {
      const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectA,
        changeSet: {
          changeId: `chg_${sha.slice(0, 8)}`,
          repositoryId: user.projectA,
          headCommit: sha,
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        policyOverride: { requireApprovedContractsOnly: false },
      });
      const obl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;
      const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: obl,
        baseSpec,
        candidateSpec: baseSpec,
        repositoryId: user.projectA,
        runId: `run_${sha.slice(0, 8)}`,
        requestId: `req_${sha.slice(0, 8)}`,
        source: "HOSTED_ATTESTED",
      });
      await submitEvidenceToAssessment(
        env.DB,
        user.userId,
        asmt.assessmentId,
        "supervisor",
        envelope,
        obl.obligationId,
        { trustedSupervisor: true, projectId: user.projectA },
      );
    }

    // 1. Single-PR group (realistic payload with head_ref, base_sha, head_sha) -> COMPLETED / success
    const shaSingle = "1".repeat(40);
    await seedSatisfiedCombined(shaSingle);
    compareResponse = {
      total_commits: 1,
      commits: [{ sha: "a".repeat(40), parents: [{ sha: "0".repeat(40) }] }],
    };
    pullsResponse = [{ number: 101, head: { sha: "a".repeat(40) } }];
    prData = {
      101: { headSha: "a".repeat(40), commits: ["a".repeat(40)], files: ["src/one.ts"] },
    };
    const resSingle = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaSingle,
          base_sha: "0".repeat(40),
          head_ref: "refs/heads/gh-readonly-queue/main/pr-101-abc",
          base_ref: "refs/heads/main",
        },
      },
      mockFetch,
    );
    expect(resSingle.membershipComplete).toBe(true);
    expect(resSingle.outcome).toBe("SATISFIED");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaSingle, conclusion: "success" });

    // 2. Multi-PR group -> COMPLETED / success
    const shaMulti = "2".repeat(40);
    await seedSatisfiedCombined(shaMulti);
    compareResponse = {
      total_commits: 2,
      commits: [
        { sha: "b".repeat(40), parents: [{ sha: "0".repeat(40) }] },
        { sha: "c".repeat(40), parents: [{ sha: "b".repeat(40) }] },
      ],
    };
    pullsResponse = [
      { number: 102, head: { sha: "b".repeat(40) } },
      { number: 103, head: { sha: "c".repeat(40) } },
    ];
    prData = {
      102: { headSha: "b".repeat(40), commits: ["b".repeat(40)], files: ["src/two.ts"] },
      103: { headSha: "c".repeat(40), commits: ["c".repeat(40)], files: ["src/three.ts"] },
    };
    const resMulti = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaMulti,
          base_sha: "0".repeat(40),
          head_ref: "refs/heads/gh-readonly-queue/main/pr-103-def",
        },
      },
      mockFetch,
    );
    expect(resMulti.membershipComplete).toBe(true);
    expect(resMulti.outcome).toBe("SATISFIED");

    // 3. Empty associated-PR response (even with pr-104 in head_ref!) -> INSUFFICIENT_EVIDENCE
    const shaEmpty = "3".repeat(40);
    await seedSatisfiedCombined(shaEmpty);
    pullsResponse = [];
    const resEmpty = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaEmpty,
          base_sha: "0".repeat(40),
          head_ref: "refs/heads/gh-readonly-queue/main/pr-104-ghi",
        },
      },
      mockFetch,
    );
    expect(resEmpty.membershipComplete).toBe(false);
    expect(resEmpty.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaEmpty, conclusion: "action_required" });

    // 4. Partial associated-PR response (compare has c1 and c2, pulls only returns PR for c1) -> INSUFFICIENT_EVIDENCE
    const shaPartial = "4".repeat(40);
    await seedSatisfiedCombined(shaPartial);
    compareResponse = {
      total_commits: 2,
      commits: [
        { sha: "b".repeat(40), parents: [{ sha: "0".repeat(40) }] },
        { sha: "c".repeat(40), parents: [{ sha: "b".repeat(40) }] },
      ],
    };
    pullsResponse = [{ number: 102, head: { sha: "b".repeat(40) } }];
    const resPartial = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaPartial, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    expect(resPartial.membershipComplete).toBe(false);
    expect(resPartial.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // 5. Incomplete membership discovery (truncated compare response) -> INSUFFICIENT_EVIDENCE
    const shaTrunc = "5".repeat(40);
    await seedSatisfiedCombined(shaTrunc);
    compareResponse = {
      total_commits: 50,
      commits: [{ sha: "b".repeat(40), parents: [{ sha: "0".repeat(40) }] }],
    };
    pullsResponse = [{ number: 102, head: { sha: "b".repeat(40) } }];
    const resTrunc = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaTrunc, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    expect(resTrunc.membershipComplete).toBe(false);
    expect(resTrunc.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // 6. Multiple PRs with conflicting changes -> VIOLATION / failure
    const shaConflict = "6".repeat(40);
    const specA = structuredClone(baseSpec);
    (specA.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).mode = { type: "string" };
    const specB = structuredClone(baseSpec);
    (specB.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).mode = { type: "number" };
    compareResponse = {
      total_commits: 2,
      commits: [
        { sha: "d".repeat(40), parents: [{ sha: "0".repeat(40) }] },
        { sha: "e".repeat(40), parents: [{ sha: "d".repeat(40) }] },
      ],
    };
    pullsResponse = [
      { number: 201, head: { sha: "d".repeat(40) } },
      { number: 202, head: { sha: "e".repeat(40) } },
    ];
    prData = {
      201: { headSha: "d".repeat(40), commits: ["d".repeat(40)], files: ["openapi.json"], spec: specA },
      202: { headSha: "e".repeat(40), commits: ["e".repeat(40)], files: ["openapi.json"], spec: specB },
    };
    const resConflict = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaConflict, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    expect(resConflict.outcome).toBe("VIOLATION");
    expect(postedChecks.at(-1)).toEqual({ head_sha: shaConflict, conclusion: "failure" });
  });

  it("invalidates a genuinely SATISFIED combined ChangeRecord when a new version of an affected contract is registered", async () => {
    const user = await account(9993);
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "ctr-ver-svc" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: user.projectA, commitSha: "0".repeat(40) },
      index: analyzeRepositoryFiles(files),
      files,
    });
    await saveSystemSnapshot(env.DB, user.userId, snap, user.projectA);

    const ctrV1 = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Versioned Combined API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );
    await transitionContractApproval(
      env.DB,
      user.userId,
      ctrV1.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctrV1.version.versionId, toStatus: "approved", reason: "Approved v1" },
      user.projectA,
    );

    const sha = "7".repeat(40);
    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_ctr_ver",
        repositoryId: user.projectA,
        headCommit: sha,
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
    });
    const obl = asmt.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: obl,
      baseSpec,
      candidateSpec: baseSpec,
      repositoryId: user.projectA,
      runId: "run_ctr_ver",
      requestId: "req_ctr_ver",
      source: "HOSTED_ATTESTED",
    });
    const sub = await submitEvidenceToAssessment(
      env.DB,
      user.userId,
      asmt.assessmentId,
      "supervisor",
      envelope,
      obl.obligationId,
      { trustedSupervisor: true, projectId: user.projectA },
    );
    expect(sub.record.outcome).toBe("SATISFIED");
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, sha)).verified,
    ).toBe(true);

    // Register v2 of the affected contract and approve it
    const v2Spec = structuredClone(baseSpec);
    (v2Spec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).extra = { type: "string" };
    const ctrV2 = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "Versioned Combined API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: v2Spec,
      },
      user.projectA,
    );
    await transitionContractApproval(
      env.DB,
      user.userId,
      ctrV1.contract.contractId,
      "maintainer",
      "maintainer",
      { versionId: ctrV2.version.versionId, toStatus: "approved", reason: "Approved v2" },
      user.projectA,
    );

    const postV2 = await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, sha);
    expect(postV2.verified).toBe(false);
    expect(postV2.reason).toMatch(/stale/i);
  });
});
