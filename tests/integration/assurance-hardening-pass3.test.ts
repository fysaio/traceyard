import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import { assessComposition } from "../../packages/core/src/composition-engine.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  createChangeAssessment,
  setRepositoryAssurancePolicy,
  submitEvidenceToAssessment,
  verifyCombinedChangeRecord,
} from "../../worker/services/change-record-service";
import { processMergeGroupEvent } from "../../worker/services/merge-group-service";
import { ORIGIN, createSession } from "./helpers";

async function account(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `hp3-${id}`,
    name: `Hardening3 ${id}`,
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
  info: { title: "HP3 API", version: "1.0.0" },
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

describe("Hardening Pass 3: composition trust & completeness", () => {
  it("rejects caller-controlled combinedVerified=true on POST /api/compositions/assess and never produces SATISFIED without evidence", async () => {
    const app = createApp();
    const user = await account(9981);

    const forgedRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: "1".repeat(40),
          candidates: [
            { changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"] },
          ],
          combinedVerified: true,
        }),
      },
      env,
    );
    expect(forgedRes.status).toBe(400);

    // Valid request without combinedVerified still returns INSUFFICIENT_EVIDENCE
    const cleanRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: user.projectA,
          mergeGroupCommit: "1".repeat(40),
          candidates: [
            { changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"] },
          ],
        }),
      },
      env,
    );
    expect(cleanRes.status).toBe(201);
    const cleanBody = (await cleanRes.json()) as { data: { outcome: string } };
    expect(cleanBody.data.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });

  it("rejects stale, policy/contract-changed, superseded, malformed, and raw-SATISFIED ChangeRecords during combined verification", async () => {
    const user = await account(9982);
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "hp3-svc" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snapA = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: user.projectA, commitSha: "0".repeat(40) },
      index: analyzeRepositoryFiles(files),
      files,
      createdAt: "2026-12-21T10:00:00Z",
    });
    await saveSystemSnapshot(env.DB, user.userId, snapA, user.projectA);

    const ctr = await registerContract(
      env.DB,
      user.userId,
      "maintainer",
      "maintainer",
      {
        name: "HP3 API",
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

    // Helper to build a satisfied assessment at a given commit
    async function makeSatisfiedAt(commit: string) {
      const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snapA.snapshotId,
        projectId: user.projectA,
        changeSet: {
          changeId: `chg_${commit.slice(0, 8)}`,
          repositoryId: user.projectA,
          headCommit: commit,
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
        runId: `run_${commit.slice(0, 8)}`,
        requestId: `req_${commit.slice(0, 8)}`,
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
      return asmt;
    }

    // 1. Raw SATISFIED DB outcome with malformed record_json -> rejected
    const shaMalformed = "a".repeat(40);
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO change_records(
        assessment_id, workspace_id, project_id, repository_id, candidate_commit, worktree_fingerprint,
        snapshot_id, policy_fingerprint, compiler_version, outcome, superseded_by_assessment_id,
        record_json, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
      .bind(
        "asmt_" + "a".repeat(24),
        user.userId,
        user.projectA,
        user.projectA,
        shaMalformed,
        null,
        snapA.snapshotId,
        "0".repeat(64),
        "compiler/1.0.0",
        "SATISFIED",
        null,
        "{not-json",
        now,
        now,
      )
      .run();
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, shaMalformed)).verified,
    ).toBe(false);

    // 2. Raw SATISFIED DB outcome with empty evidence -> rejected
    const shaNoEv = "b".repeat(40);
    const emptyAsmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
      snapshotId: snapA.snapshotId,
      projectId: user.projectA,
      changeSet: {
        changeId: "chg_no_ev",
        repositoryId: user.projectA,
        headCommit: shaNoEv,
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "merge_group",
      },
    });
    // Force raw DB outcome = 'SATISFIED' without changing record_json evidence
    await env.DB.prepare(
      "UPDATE change_records SET outcome='SATISFIED' WHERE workspace_id=? AND assessment_id=?",
    )
      .bind(user.userId, emptyAsmt.assessmentId)
      .run();
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, shaNoEv)).verified,
    ).toBe(false);

    // 3. Superseded assessment -> rejected
    const shaSup = "c".repeat(40);
    const supA = await makeSatisfiedAt(shaSup);
    await env.DB.prepare(
      "UPDATE change_records SET superseded_by_assessment_id=? WHERE workspace_id=? AND assessment_id=?",
    )
      .bind("asmt_" + "9".repeat(24), user.userId, supA.assessmentId)
      .run();
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, shaSup)).verified,
    ).toBe(false);

    // 4. Policy changed after assessment -> rejected
    const shaPol = "d".repeat(40);
    await makeSatisfiedAt(shaPol);
    await new Promise((r) => setTimeout(r, 5));
    await setRepositoryAssurancePolicy(env.DB, user.userId, user.projectA, "maintainer", "maintainer", {
      policyId: "default",
      version: "1.0.0",
      blockOnUnexaminedSurfaces: false,
    });
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, shaPol)).verified,
    ).toBe(false);

    // 5. Stale snapshot (newer snapshot saved) -> rejected
    const shaSnap = "e".repeat(40);
    await makeSatisfiedAt(shaSnap);
    const snapB = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: user.projectA, commitSha: "f".repeat(40) },
      index: analyzeRepositoryFiles([...files, { path: "src/x.ts", content: "export const x=1;" }]),
      files: [...files, { path: "src/x.ts", content: "export const x=1;" }],
      createdAt: "2026-12-21T10:10:00Z",
    });
    await saveSystemSnapshot(env.DB, user.userId, snapB, user.projectA);
    expect(
      (await verifyCombinedChangeRecord(env.DB, user.userId, user.projectA, shaSnap)).verified,
    ).toBe(false);
  });

  it("enforces complete merge-group constituent coverage, SHA pinning, pagination, and contract retrieval", async () => {
    const user = await account(9983);
    const ghEnv = await makeGitHubEnv();
    const repoNumericId = 880083;
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
      ).bind(88200, "acc-9983", "hp3-9983", now),
      env.DB.prepare(
        "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
      ).bind(user.projectA, 88200, repoNumericId, "hp3-9983/repo", "main", now),
    ]);

    const files = [
      { path: "package.json", content: JSON.stringify({ name: "hp3-repo" }) },
      { path: "openapi.json", content: JSON.stringify(baseSpec) },
    ];
    const snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: {
        repositoryId: user.projectA,
        githubRepoId: repoNumericId,
        fullName: "hp3-9983/repo",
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
        name: "HP3 Repo API",
        contractType: "openapi",
        format: "json",
        repositoryId: user.projectA,
        sourcePath: "openapi.json",
        approvalStatus: "declared",
        spec: baseSpec,
      },
      user.projectA,
    );

    const postedChecks: Array<{ head_sha: string; conclusion: string; summary: string }> = [];
    type MockPr = {
      headSha: string;
      failPr?: boolean;
      pages: string[][];
      contractFail?: boolean;
    };
    let prs: Record<number, MockPr> = {};
    let commitPullsOverride: Array<{ number: number }> | null = null;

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
        const body = JSON.parse(String(init.body)) as {
          head_sha: string;
          conclusion: string;
          output: { summary: string };
        };
        postedChecks.push({
          head_sha: body.head_sha,
          conclusion: body.conclusion,
          summary: body.output.summary,
        });
        return new Response(JSON.stringify({ id: postedChecks.length }), { status: 201 });
      }
      if (url.includes("/compare/")) {
        const commits = (commitPullsOverride ?? Object.keys(prs).map((n) => ({ number: Number(n) })))
          .map((p) => prs[p.number]?.headSha)
          .filter(Boolean)
          .map((sha) => ({ sha, parents: [{ sha: "0".repeat(40) }] }));
        return new Response(
          JSON.stringify({ total_commits: commits.length, commits }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/") && url.includes("/pulls")) {
        const list = commitPullsOverride ?? Object.entries(prs).map(([num, p]) => ({
          number: Number(num),
          head: { sha: p.headSha },
        }));
        return new Response(JSON.stringify(list), { status: 200 });
      }
      const prCommitsMatch = /\/pulls\/(\d+)\/commits/.exec(url);
      if (prCommitsMatch) {
        const p = prs[Number(prCommitsMatch[1])];
        if (!p) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify([{ sha: p.headSha }]), { status: 200 });
      }
      const prMatch = /\/pulls\/(\d+)$/.exec(url);
      if (prMatch) {
        const p = prs[Number(prMatch[1])];
        if (!p || p.failPr) return new Response("Server error", { status: 500 });
        return new Response(JSON.stringify({ number: Number(prMatch[1]), head: { sha: p.headSha } }), {
          status: 200,
        });
      }
      const filesMatch = /\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)/.exec(url);
      if (filesMatch) {
        const p = prs[Number(filesMatch[1])];
        const pageIdx = Number(filesMatch[2]) - 1;
        if (!p) return new Response("Not found", { status: 404 });
        const list = p.pages[pageIdx] ?? [];
        return new Response(JSON.stringify(list.map((filename) => ({ filename }))), { status: 200 });
      }
      if (url.includes("/contents/")) {
        const p = Object.values(prs).find((x) => url.includes(`ref=${x.headSha}`));
        if (!p || p.contractFail) return new Response("Not found", { status: 404 });
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: btoa(JSON.stringify(baseSpec)),
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // 1. One constituent PR fails retrieval while another succeeds -> INSUFFICIENT_EVIDENCE / BLOCKED / action_required
    const shaPartial = "1".repeat(40);
    prs = {
      1: { headSha: "a".repeat(40), pages: [["src/ok.ts"]] },
      2: { headSha: "b".repeat(40), failPr: true, pages: [["src/fail.ts"]] },
    };
    const resPartial = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaPartial,
          base_sha: "0".repeat(40),
        },
      },
      mockFetch,
    );
    expect(resPartial.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resPartial.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)?.conclusion).toBe("action_required");

    // 2. PR head SHA changed after associated-PR enumeration -> INSUFFICIENT_EVIDENCE / BLOCKED / action_required
    const shaMoved = "2".repeat(40);
    commitPullsOverride = [{ number: 1, head: { sha: "a".repeat(40) } } as { number: number }];
    prs = {
      1: { headSha: "f".repeat(40), pages: [["src/ok.ts"]] },
    };
    const resMoved = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: {
          head_sha: shaMoved,
          base_sha: "0".repeat(40),
        },
      },
      mockFetch,
    );
    commitPullsOverride = null;
    expect(resMoved.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resMoved.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)?.conclusion).toBe("action_required");
    expect(postedChecks.at(-1)?.summary).toMatch(/head SHA changed/);

    // 3. More than one page of changed files (100 on page 1, 5 on page 2) -> all 105 files retrieved
    const shaPaged = "3".repeat(40);
    const page1 = Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`);
    const page2 = ["src/f100.ts", "src/f101.ts", "src/f102.ts", "src/f103.ts", "src/f104.ts"];
    prs = {
      3: { headSha: "c".repeat(40), pages: [page1, page2] },
    };
    await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaPaged, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    const compRow = await env.DB.prepare(
      "SELECT assessment_json FROM composition_assessments WHERE workspace_id=? AND merge_group_commit=?",
    )
      .bind(user.userId, shaPaged)
      .first<{ assessment_json: string }>();
    const compData = JSON.parse(compRow!.assessment_json) as {
      candidates: Array<{ changedPaths: string[] }>;
    };
    expect(compData.candidates[0]?.changedPaths).toHaveLength(105);

    // 4. Contract source retrieval failure -> INSUFFICIENT_EVIDENCE / BLOCKED
    const shaContractFail = "4".repeat(40);
    prs = {
      4: { headSha: "d".repeat(40), pages: [["openapi.json"]], contractFail: true },
    };
    const resContractFail = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaContractFail, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    expect(resContractFail.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resContractFail.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)?.conclusion).toBe("action_required");

    // 5. Incomplete constituent PR enumeration (100 PRs returned) -> INSUFFICIENT_EVIDENCE / BLOCKED
    const shaEnumCap = "5".repeat(40);
    commitPullsOverride = Array.from({ length: 100 }, (_, i) => ({ number: 1000 + i }));
    prs = Object.fromEntries(
      commitPullsOverride.map((p) => [
        p.number,
        { headSha: "e".repeat(40), pages: [[`src/enum-${p.number}.ts`]] },
      ]),
    );
    const resEnumCap = await processMergeGroupEvent(
      ghEnv,
      {
        action: "checks_requested",
        repository: { id: repoNumericId },
        merge_group: { head_sha: shaEnumCap, base_sha: "0".repeat(40) },
      },
      mockFetch,
    );
    expect(resEnumCap.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(resEnumCap.status).toBe("BLOCKED");
    expect(postedChecks.at(-1)?.conclusion).toBe("action_required");

    // 6. Conflict-free composition with incomplete input coverage -> never SATISFIED
    const incompleteComp = assessComposition({
      workspaceId: user.userId,
      repositoryId: user.projectA,
      mergeGroupCommit: "6".repeat(40),
      candidates: [{ changeId: "pr_1", headCommit: "a".repeat(40), changedPaths: ["src/a.ts"], contractDeltas: [] }],
      combinedVerified: true,
      incompleteCoverageReasons: ["PR #2 missing"],
    });
    expect(incompleteComp.conflicts).toHaveLength(0);
    expect(incompleteComp.outcome).toBe("INSUFFICIENT_EVIDENCE");
  });
});
