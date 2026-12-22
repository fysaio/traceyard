import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { buildGitHubCheckRunPayload } from "../../worker/services/assurance-enforcement-service";
import type { ChangeRecord } from "../../shared/contracts/assurance";
import { createSession, ORIGIN } from "./helpers";

async function signedInUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `pol-user-${id}`,
    name: `Policy User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

describe("policy enforcement and GitHub Check mapping", () => {
  it("fails closed on invalid repository policy configuration", async () => {
    const app = createApp();
    const user = await signedInUser(9941);

    const badPolicy = await app.request(
      `${ORIGIN}/api/repositories/repo_1/assurance-policy`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          unknownFlag: true,
        }),
      },
      env,
    );
    expect(badPolicy.status).toBe(400);

    const validPolicy = await app.request(
      `${ORIGIN}/api/repositories/repo_1/assurance-policy`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          policyId: "strict-prod",
          version: "2.0.0",
          requireApprovedContractsOnly: true,
          blockOnUnknownConsumers: true,
          minimumTrustForMerge: "HOSTED_ATTESTED",
        }),
      },
      env,
    );
    expect(validPolicy.status).toBe(200);
  });

  it("maps ChangeRecord outcomes to GitHub Check Run conclusions and rejects superseded/provisional records", () => {
    const baseRecord: ChangeRecord = {
      schemaVersion: 1,
      assessmentId: "asmt_" + "a".repeat(24),
      workspaceId: "ws_1",
      repositoryId: "repo_1",
      changeSet: {
        changeId: "chg_1",
        repositoryId: "repo_1",
        headCommit: "1".repeat(40),
        changedPaths: ["openapi.json"],
        isProvisionalLocal: false,
        source: "github_pr",
      },
      snapshotId: "snap_" + "b".repeat(24),
      contractVersions: [],
      policy: {
        policyId: "default",
        version: "1.0.0",
        requireApprovedContractsOnly: false,
        blockOnUnknownConsumers: true,
        blockOnTruncatedIndex: true,
        blockOnUnexaminedSurfaces: false,
        requireConsumerValidation: true,
        acceptedEvidenceSources: ["HOSTED_ATTESTED"],
        minimumTrustForMerge: "HOSTED_ATTESTED",
        allowAuthorizedExceptions: true,
      },
      policyFingerprint: "c".repeat(64),
      compilerVersion: "compiler/1.0.0",
      adapterVersions: {},
      obligations: [],
      evidence: [],
      unknowns: {
        complete: true,
        unexaminedSurfaces: [],
        unresolvedDependencies: [],
        inaccessibleConsumers: [],
        unsupportedSourceTypes: [],
        missingMappings: [],
        indexTruncated: false,
        warnings: [],
      },
      exceptions: [],
      outcome: "SATISFIED",
      supersededByAssessmentId: null,
      createdAt: "2026-12-21T00:00:00Z",
      updatedAt: "2026-12-21T00:00:00Z",
    };

    expect(buildGitHubCheckRunPayload({ ...baseRecord, outcome: "SATISFIED" }).conclusion).toBe(
      "success",
    );
    expect(buildGitHubCheckRunPayload({ ...baseRecord, outcome: "VIOLATION" }).conclusion).toBe(
      "failure",
    );
    expect(
      buildGitHubCheckRunPayload({ ...baseRecord, outcome: "INSUFFICIENT_EVIDENCE" }).conclusion,
    ).toBe("action_required");
    expect(
      buildGitHubCheckRunPayload({ ...baseRecord, outcome: "AUTHORIZED_EXCEPTION" }).conclusion,
    ).toBe("success");

    expect(() =>
      buildGitHubCheckRunPayload({
        ...baseRecord,
        supersededByAssessmentId: "asmt_" + "9".repeat(24),
      }),
    ).toThrow(/superseded/);

    expect(() =>
      buildGitHubCheckRunPayload({
        ...baseRecord,
        changeSet: { ...baseRecord.changeSet, isProvisionalLocal: true },
      }),
    ).toThrow(/Provisional local/);
  });
});
