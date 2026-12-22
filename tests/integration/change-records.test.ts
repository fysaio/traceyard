import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  buildSystemSnapshot,
  mergeWorkspaceSnapshots,
  relationshipIdFor,
} from "../../packages/core/src/system-graph.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import {
  grantAuthorizedException,
  setRepositoryAssurancePolicy,
} from "../../worker/services/change-record-service";
import type { ChangeRecord } from "../../shared/contracts/assurance";
import type { SystemEntity } from "../../shared/contracts/system-graph";
import { createSession, ORIGIN } from "./helpers";

async function signedInUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `cr-user-${id}`,
    name: `CR User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

describe("Change Record assurance lifecycle and acceptance scenarios A-E", () => {
  const baseOpenApi = {
    openapi: "3.0.3",
    info: { title: "Billing API", version: "1.0.0" },
    paths: {
      "/invoices": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id", "amount"],
                    properties: {
                      id: { type: "string" },
                      amount: { type: "number" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  it("executes Scenarios A, B, C, D, E and enforces exception/policy auth boundaries", async () => {
    const app = createApp();
    const user = await signedInUser(9921);

    const providerFiles = [
      { path: "package.json", content: JSON.stringify({ name: "billing-api" }) },
      { path: "openapi.json", content: JSON.stringify(baseOpenApi) },
    ];
    const providerSnap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_billing", githubRepoId: 201, fullName: "acme/billing", commitSha: "1".repeat(40) },
      index: analyzeRepositoryFiles(providerFiles),
      files: providerFiles,
    });
    const consumer1Snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_web", githubRepoId: 202, fullName: "acme/web", commitSha: "2".repeat(40) },
      index: analyzeRepositoryFiles([{ path: "package.json", content: JSON.stringify({ name: "web" }) }]),
      files: [{ path: "package.json", content: JSON.stringify({ name: "web" }) }],
    });
    const consumer2Snap = buildSystemSnapshot({
      workspaceId: user.userId,
      repository: { repositoryId: "repo_cli", githubRepoId: 203, fullName: "acme/cli", commitSha: "3".repeat(40) },
      index: analyzeRepositoryFiles([{ path: "package.json", content: JSON.stringify({ name: "cli" }) }]),
      files: [{ path: "package.json", content: JSON.stringify({ name: "cli" }) }],
    });

    const apiEnt = providerSnap.entities.find((e: SystemEntity) => e.type === "api")!;
    const webRepo = consumer1Snap.entities.find((e: SystemEntity) => e.type === "repository")!;
    const cliRepo = consumer2Snap.entities.find((e: SystemEntity) => e.type === "repository")!;

    const mergedSnap = mergeWorkspaceSnapshots(
      user.userId,
      [providerSnap, consumer1Snap, consumer2Snap],
      [
        {
          id: relationshipIdFor("CONSUMES", webRepo.id, apiEnt.id, "maintainer_confirmed", "ws-map"),
          type: "CONSUMES",
          sourceEntityId: webRepo.id,
          targetEntityId: apiEnt.id,
          state: "Confirmed",
          provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
          repositoryId: "repo_web",
          targetRepositoryId: "repo_billing",
          crossRepository: true,
          metadata: {},
        },
        {
          id: relationshipIdFor("CONSUMES", cliRepo.id, apiEnt.id, "maintainer_confirmed", "ws-map"),
          type: "CONSUMES",
          sourceEntityId: cliRepo.id,
          targetEntityId: apiEnt.id,
          state: "Confirmed",
          provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
          repositoryId: "repo_cli",
          targetRepositoryId: "repo_billing",
          crossRepository: true,
          metadata: {},
        },
      ],
    );

    // Save snapshot & register/approve contract
    const snapRes = await app.request(
      `${ORIGIN}/api/system/snapshots`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify(mergedSnap),
      },
      env,
    );
    expect(snapRes.status).toBe(201);

    const ctrRes = await app.request(
      `${ORIGIN}/api/contracts`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          name: "Billing API",
          contractType: "openapi",
          repositoryId: "repo_billing",
          sourcePath: "openapi.json",
          spec: baseOpenApi,
        }),
      },
      env,
    );
    expect(ctrRes.status).toBe(201);
    const ctrBody = (await ctrRes.json()) as {
      data: { contract: { contractId: string }; version: { versionId: string } };
    };
    await app.request(
      `${ORIGIN}/api/contracts/${ctrBody.data.contract.contractId}/approval`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          versionId: ctrBody.data.version.versionId,
          toStatus: "approved",
          reason: "Approved baseline API contract",
        }),
      },
      env,
    );

    // Explicitly configure policy accepting HOSTED_UNATTESTED for this scenario (default policy is HOSTED_ATTESTED fail-closed)
    const testPolicyOverride = {
      acceptedEvidenceSources: ["HOSTED_UNATTESTED", "HOSTED_ATTESTED"],
      minimumTrustForMerge: "HOSTED_UNATTESTED",
      requireApprovedContractsOnly: true,
      blockOnUnknownConsumers: true,
      blockOnTruncatedIndex: true,
      blockOnUnexaminedSurfaces: true,
    };

    // Scenario A: Non-breaking optional response property
    const commitA = "a".repeat(40);
    const asmtARes = await app.request(
      `${ORIGIN}/api/assessments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          snapshotId: mergedSnap.snapshotId,
          policyOverride: testPolicyOverride,
          changeSet: {
            changeId: "chg_A",
            repositoryId: "repo_billing",
            headCommit: commitA,
            changedPaths: ["openapi.json"],
            isProvisionalLocal: false,
            source: "github_pr",
          },
        }),
      },
      env,
    );
    expect(asmtARes.status).toBe(201);
    const asmtA = ((await asmtARes.json()) as { data: ChangeRecord }).data;
    expect(asmtA.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(asmtA.obligations.length).toBe(3); // 1 contract_compatibility + 2 consumer_impact_check

    const compatObl = asmtA.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const nonBreakingSpec = structuredClone(baseOpenApi);
    (nonBreakingSpec.paths["/invoices"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).currency = { type: "string" };

    const { envelope: compatEnvA } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: compatObl,
      baseSpec: baseOpenApi,
      candidateSpec: nonBreakingSpec,
      repositoryId: "repo_billing",
      runId: "run_a",
      requestId: "req_a",
      source: "HOSTED_UNATTESTED",
    });

    await app.request(
      `${ORIGIN}/api/assessments/${asmtA.assessmentId}/evidence`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({ evidence: compatEnvA, obligationId: compatObl.obligationId }),
      },
      env,
    );

    // Satisfy both consumer obligations with obligation-specific binding matching each obligation's adapter
    for (const cObl of asmtA.obligations.filter((o) => o.validationType === "consumer_impact_check")) {
      const { envelope: cEnv } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: cObl,
        baseSpec: baseOpenApi,
        candidateSpec: nonBreakingSpec,
        repositoryId: cObl.applicableRepositoryId ?? "repo_billing",
        runId: `run_${cObl.obligationId}`,
        requestId: `req_${cObl.obligationId}`,
        source: "HOSTED_UNATTESTED",
      });
      cEnv.binding = {
        obligationId: cObl.obligationId,
        snapshotId: cObl.snapshotId,
        contractVersionId: null,
        adapter: cObl.expectedEvidence.adapter,
        adapterVersion: cObl.expectedEvidence.adapterVersion,
      };
      await app.request(
        `${ORIGIN}/api/assessments/${asmtA.assessmentId}/evidence`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
          body: JSON.stringify({ evidence: cEnv, obligationId: cObl.obligationId }),
        },
        env,
      );
    }

    const finalARes = await app.request(
      `${ORIGIN}/api/assessments/${asmtA.assessmentId}`,
      { headers: { Cookie: user.cookie } },
      env,
    );
    const finalA = ((await finalARes.json()) as { data: ChangeRecord }).data;
    expect(finalA.outcome).toBe("SATISFIED");

    // Scenario B & D & E: Breaking API change at commitB -> VIOLATION -> Agent fixes at commitC -> Stale commitB evidence rejected
    const commitB = "b".repeat(40);
    const asmtBRes = await app.request(
      `${ORIGIN}/api/assessments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          snapshotId: mergedSnap.snapshotId,
          policyOverride: testPolicyOverride,
          changeSet: {
            changeId: "chg_B",
            repositoryId: "repo_billing",
            headCommit: commitB,
            changedPaths: ["openapi.json"],
            isProvisionalLocal: false,
            source: "github_pr",
          },
        }),
      },
      env,
    );
    const asmtB = ((await asmtBRes.json()) as { data: ChangeRecord }).data;
    const compatOblB = asmtB.obligations.find((o) => o.validationType === "contract_compatibility")!;
    const breakingSpec = structuredClone(baseOpenApi);
    delete (breakingSpec.paths["/invoices"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).amount;

    const { envelope: breakingEnvB } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation: compatOblB,
      baseSpec: baseOpenApi,
      candidateSpec: breakingSpec,
      repositoryId: "repo_billing",
      runId: "run_b",
      requestId: "req_b",
    });

    const evBRes = await app.request(
      `${ORIGIN}/api/assessments/${asmtB.assessmentId}/evidence`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({ evidence: breakingEnvB, obligationId: compatOblB.obligationId }),
      },
      env,
    );
    const evBBody = (await evBRes.json()) as { data: { record: ChangeRecord } };
    expect(evBBody.data.record.outcome).toBe("VIOLATION");

    // Agent cannot grant exception or change policy
    await expect(
      grantAuthorizedException(env.DB, user.userId, asmtB.assessmentId, "agent_1", "agent", {
        obligationIds: [compatOblB.obligationId],
        reason: "Ignore breaking change",
        scope: "all",
        expiresAt: "2026-12-31T00:00:00Z",
      }),
    ).rejects.toThrow(/cannot authorize/);

    await expect(
      setRepositoryAssurancePolicy(env.DB, user.userId, "repo_billing", "agent_1", "agent", {}),
    ).rejects.toThrow(/cannot modify/);

    // Scenario D: New candidate commitC supersedes asmtB; asmtB remains immutable VIOLATION
    const commitC = "c".repeat(40);
    const asmtCRes = await app.request(
      `${ORIGIN}/api/assessments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          snapshotId: mergedSnap.snapshotId,
          previousAssessmentId: asmtB.assessmentId,
          changeSet: {
            changeId: "chg_C",
            repositoryId: "repo_billing",
            headCommit: commitC,
            changedPaths: ["openapi.json"],
            isProvisionalLocal: false,
            source: "github_pr",
          },
        }),
      },
      env,
    );
    const asmtC = ((await asmtCRes.json()) as { data: ChangeRecord }).data;
    const compatOblC = asmtC.obligations.find((o) => o.validationType === "contract_compatibility")!;

    // Scenario E: Submitting commitB evidence to commitC assessment is REJECTED
    const staleSubmit = await app.request(
      `${ORIGIN}/api/assessments/${asmtC.assessmentId}/evidence`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({ evidence: breakingEnvB, obligationId: compatOblC.obligationId }),
      },
      env,
    );
    const staleBody = (await staleSubmit.json()) as {
      data: { record: ChangeRecord; evaluations: Array<{ accepted: boolean }> };
    };
    expect(staleBody.data.evaluations[0]?.accepted).toBe(false);
    expect(staleBody.data.record.outcome).toBe("INSUFFICIENT_EVIDENCE");

    // Verify asmtB remained immutable VIOLATION and points to supersededByAssessmentId = asmtC.assessmentId
    const checkBRes = await app.request(
      `${ORIGIN}/api/assessments/${asmtB.assessmentId}`,
      { headers: { Cookie: user.cookie } },
      env,
    );
    const checkB = ((await checkBRes.json()) as { data: ChangeRecord }).data;
    expect(checkB.outcome).toBe("VIOLATION");
    expect(checkB.supersededByAssessmentId).toBe(asmtC.assessmentId);

    // Scenario C: Unknown/inaccessible consumer blocks satisfaction
    const snapWithUnknown = mergeWorkspaceSnapshots(user.userId, [
      { ...providerSnap, coverage: { ...providerSnap.coverage, inaccessibleConsumers: ["external-erp"] } },
    ]);
    await app.request(
      `${ORIGIN}/api/system/snapshots`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify(snapWithUnknown),
      },
      env,
    );
    const asmtUnknownRes = await app.request(
      `${ORIGIN}/api/assessments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          snapshotId: snapWithUnknown.snapshotId,
          changeSet: {
            changeId: "chg_unknown",
            repositoryId: "repo_billing",
            headCommit: commitA,
            changedPaths: ["openapi.json"],
            isProvisionalLocal: false,
            source: "github_pr",
          },
        }),
      },
      env,
    );
    const asmtUnknown = ((await asmtUnknownRes.json()) as { data: ChangeRecord }).data;
    expect(asmtUnknown.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(
      asmtUnknown.obligations.some(
        (o) =>
          o.validationType === "coverage_completeness" && o.status === "INSUFFICIENT_EVIDENCE",
      ),
    ).toBe(true);
  });
});
