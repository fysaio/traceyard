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

    // Case B: Authoritative merge group has aggregate diff with conflicting/incompatible contract; caller submits clean subset.
    // Server MUST use the authoritative aggregate diff and never return SATISFIED!
    const baseTreeSha = "b".repeat(40);
    const headTreeSha = "c".repeat(40);
    const diffFingerprint = "d".repeat(64);
    await env.DB.prepare(
      `INSERT INTO merge_group_events(
        event_id, repository_id, head_sha, base_sha, base_tree_sha, head_tree_sha,
        diff_fingerprint, aggregate_diff_json, tree_complete,
        head_ref, action, status, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?)`,
    )
      .bind(
        "mge_auth_two_prs",
        repoNumericId,
        mgSha,
        "0".repeat(40),
        baseTreeSha,
        headTreeSha,
        diffFingerprint,
        JSON.stringify({
          baseSha: "0".repeat(40),
          headSha: mgSha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint,
          changedPaths: ["openapi.json", "src/clean.ts"],
        }),
        "refs/heads/gh-readonly-queue/main/pr-1",
        "checks_requested",
        "ASSESSING",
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
      data: { outcome: string; aggregateChangeSet?: { changedPaths: string[] } };
    };
    expect(subsetBody.data.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(subsetBody.data.aggregateChangeSet?.changedPaths).toEqual([
      "openapi.json",
      "src/clean.ts",
    ]);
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

    const compatChangedSpec = structuredClone(baseSpec);
    (compatChangedSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).note = { type: "string" };
    const breakingSpec = structuredClone(baseSpec);
    delete (breakingSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).id;

    const postedChecks: Array<{ head_sha: string; status?: string; conclusion?: string }> = [];
    const baseSha = "0".repeat(40);
    const baseTreeSha = "a".repeat(40);
    const baseBlobSha = await gitBlobSha(JSON.stringify(baseSpec));
    const compatBlobSha = await gitBlobSha(JSON.stringify(compatChangedSpec));
    const breakingBlobSha = await gitBlobSha(JSON.stringify(breakingSpec));

    const treeByHeadSha: Record<
      string,
      {
        headTreeSha: string;
        truncated?: boolean;
        entries: Array<{ path: string; mode: string; type: string; sha: string }>;
      }
    > = {};
    const blobsBySha: Record<string, unknown> = {
      [baseBlobSha]: baseSpec,
      [compatBlobSha]: compatChangedSpec,
    };
    let pullsResponse: Array<{ number: number; head?: { sha: string } }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
        postedChecks.push({
          head_sha: body.head_sha,
          status: body.status,
          conclusion: body.conclusion,
        });
        return new Response(JSON.stringify({ id: postedChecks.length }), { status: 201 });
      }
      if (url.includes("/commits/") && url.includes("/pulls")) {
        return new Response(JSON.stringify(pullsResponse), { status: 200 });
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
        return new Response(JSON.stringify({ sha, tree: { sha: t.headTreeSha } }), {
          status: 200,
        });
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
        if (!found) return new Response("Not found", { status: 404 });
        return new Response(
          JSON.stringify({
            sha: tSha,
            truncated: Boolean(found.truncated),
            tree: found.entries,
          }),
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
            content: btoa(JSON.stringify(blobsBySha[bSha])),
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    async function seedSatisfiedCombined(
      sha: string,
      headTreeSha: string,
      changedPaths: string[],
    ) {
      const { fetchAggregateTreeDiff } = await import(
        "../../worker/services/git-tree-diff-service"
      );
      const diff = await fetchAggregateTreeDiff(
        mockFetch,
        "hp4-9992/mono",
        baseSha,
        sha,
        { token: "ghs_test" },
      );
      if (!diff.complete) throw new Error(diff.errorMessage);
      const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectA,
        changeSet: {
          changeId: `chg_${sha.slice(0, 8)}`,
          repositoryId: user.projectA,
          baseCommit: baseSha,
          headCommit: sha,
          baseTreeSha,
          headTreeSha,
          aggregateDiffFingerprint: diff.diffFingerprint,
          changedPaths,
          isProvisionalLocal: false,
          source: "merge_group",
        },
        aggregateBinding: {
          baseSha,
          headSha: sha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint: diff.diffFingerprint,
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

    // 1. Single-PR group -> COMPLETED / success
    const shaSingle = "1".repeat(40);
    treeByHeadSha[shaSingle] = {
      headTreeSha: "e1".repeat(20),
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: compatBlobSha }],
    };
    await seedSatisfiedCombined(shaSingle, "e1".repeat(20), ["openapi.json"]);
    pullsResponse = [{ number: 101, head: { sha: "a".repeat(40) } }];
    const resSingle = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaSingle,
          base_sha: baseSha,
          head_ref: "refs/heads/gh-readonly-queue/main/pr-101-abc",
          base_ref: "refs/heads/main",
        },
      },
      mockFetch,
    );
    expect(resSingle.treeComplete).toBe(true);
    expect(resSingle.outcome).toBe("SATISFIED");
    expect(postedChecks.at(-1)).toEqual({
      head_sha: shaSingle,
      status: "completed",
      conclusion: "success",
    });

    // 2. Empty associated-PR response -> STILL SATISFIED via aggregate tree!
    const shaEmptyPr = "3".repeat(40);
    treeByHeadSha[shaEmptyPr] = {
      headTreeSha: "e3".repeat(20),
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: compatBlobSha }],
    };
    await seedSatisfiedCombined(shaEmptyPr, "e3".repeat(20), ["openapi.json"]);
    pullsResponse = [];
    const resEmptyPr = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaEmptyPr,
          base_sha: baseSha,
          head_ref: "refs/heads/gh-readonly-queue/main/pr-104-ghi",
        },
      },
      mockFetch,
    );
    expect(resEmptyPr.treeComplete).toBe(true);
    expect(resEmptyPr.outcome).toBe("SATISFIED");
    expect(postedChecks.at(-1)).toEqual({
      head_sha: shaEmptyPr,
      status: "completed",
      conclusion: "success",
    });

    // 3. Truncated tree without subtree fallback -> INSUFFICIENT_EVIDENCE / BLOCKED
    const shaTrunc = "5".repeat(40);
    treeByHeadSha[shaTrunc] = {
      headTreeSha: "e5".repeat(20),
      truncated: true,
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: compatBlobSha }],
    };
    const resTrunc = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaTrunc, base_sha: baseSha },
      },
      mockFetch,
    );
    expect(resTrunc.treeComplete).toBe(false);
    expect(resTrunc.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(postedChecks.at(-1)?.conclusion).toBe("action_required");

    // 4. Incompatible contract in aggregate tree -> VIOLATION / failure
    const shaConflict = "6".repeat(40);
    blobsBySha[breakingBlobSha] = breakingSpec;
    treeByHeadSha[shaConflict] = {
      headTreeSha: "e6".repeat(20),
      entries: [{ path: "openapi.json", mode: "100644", type: "blob", sha: breakingBlobSha }],
    };
    const resConflict = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaConflict, base_sha: baseSha },
      },
      mockFetch,
    );
    expect(resConflict.outcome).toBe("VIOLATION");
    expect(postedChecks.at(-1)).toEqual({
      head_sha: shaConflict,
      status: "completed",
      conclusion: "failure",
    });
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
    const baseSha = "0".repeat(40);
    const baseTreeSha = "1".repeat(40);
    const headTreeSha = "2".repeat(40);
    const diffFingerprint = "3".repeat(64);
    const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snap.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_ctr_ver",
        repositoryId: user.projectA,
        baseCommit: baseSha,
        headCommit: sha,
        baseTreeSha,
        headTreeSha,
        aggregateDiffFingerprint: diffFingerprint,
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
      aggregateBinding: {
        baseSha,
        headSha: sha,
        baseTreeSha,
        headTreeSha,
        diffFingerprint,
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
      (
        await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, sha, {
          expectedManifest: {
            baseSha,
            headSha: sha,
            baseTreeSha,
            headTreeSha,
            diffFingerprint,
            changedPaths: ["openapi.json"],
          },
        })
      ).verified,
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

    const postV2 = await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, sha, {
      expectedManifest: {
        baseSha,
        headSha: sha,
        baseTreeSha,
        headTreeSha,
        diffFingerprint,
        changedPaths: ["openapi.json"],
      },
    });
    expect(postV2.verified).toBe(false);
    expect(postV2.reason).toMatch(/stale/i);
  });
});
