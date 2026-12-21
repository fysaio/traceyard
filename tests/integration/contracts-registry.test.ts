import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { transitionContractApproval, registerContract } from "../../worker/services/contract-registry-service";
import { createSession, ORIGIN } from "./helpers";

async function signedInUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `contract-user-${id}`,
    name: `Contract User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

describe("contracts registry persistence and API", () => {
  const baseSpec = {
    openapi: "3.0.3",
    info: { title: "Orders API", version: "1.0.0" },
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
                    required: ["id", "total"],
                    properties: {
                      id: { type: "string" },
                      total: { type: "number" },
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

  it("registers immutable contract versions, enforces approval boundaries, and evaluates compatibility", async () => {
    const app = createApp();
    const userA = await signedInUser(9911);
    const userB = await signedInUser(9912);

    // Register v1 via API
    const reg1 = await app.request(
      `${ORIGIN}/api/contracts`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: userA.cookie },
        body: JSON.stringify({
          name: "Orders API",
          contractType: "openapi",
          sourcePath: "services/orders/openapi.json",
          sourceCommitSha: "a".repeat(40),
          spec: baseSpec,
        }),
      },
      env,
    );
    expect(reg1.status).toBe(201);
    const reg1Body = (await reg1.json()) as {
      data: {
        contract: { contractId: string; approvalStatus: string };
        version: { versionId: string; versionNumber: number };
        createdNewVersion: boolean;
      };
    };
    const contractId = reg1Body.data.contract.contractId;
    expect(reg1Body.data.version.versionNumber).toBe(1);
    expect(reg1Body.data.createdNewVersion).toBe(true);

    // Re-registering identical spec returns existing version without creating v2
    const regSame = await app.request(
      `${ORIGIN}/api/contracts`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: userA.cookie },
        body: JSON.stringify({
          name: "Orders API",
          contractType: "openapi",
          sourcePath: "services/orders/openapi.json",
          spec: baseSpec,
        }),
      },
      env,
    );
    expect(regSame.status).toBe(200);
    const regSameBody = (await regSame.json()) as { data: { createdNewVersion: boolean } };
    expect(regSameBody.data.createdNewVersion).toBe(false);

    // Agent cannot promote a contract to approved
    await expect(
      transitionContractApproval(env.DB, userA.userId, contractId, "agent_1", "agent", {
        toStatus: "approved",
        reason: "Self-approving",
      }),
    ).rejects.toThrow(/cannot promote/);

    await expect(
      registerContract(env.DB, userA.userId, "agent_1", "agent", {
        name: "Agent Proposed",
        contractType: "openapi",
        format: "json",
        approvalStatus: "declared",
        spec: baseSpec,
      }),
    ).rejects.toThrow(/discovered or agent_proposed/);

    // Maintainer can approve via API
    const apprRes = await app.request(
      `${ORIGIN}/api/contracts/${contractId}/approval`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: userA.cookie },
        body: JSON.stringify({
          toStatus: "approved",
          reason: "Verified by API owner",
        }),
      },
      env,
    );
    expect(apprRes.status).toBe(200);

    // Cross-workspace isolation
    const isolatedRes = await app.request(
      `${ORIGIN}/api/contracts/${contractId}`,
      { headers: { Cookie: userB.cookie } },
      env,
    );
    expect(isolatedRes.status).toBe(404);

    // Assess breaking candidate spec against v1
    const breakingSpec = structuredClone(baseSpec);
    delete (breakingSpec.paths["/orders"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).total;

    const compatRes = await app.request(
      `${ORIGIN}/api/contracts/${contractId}/compatibility`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: userA.cookie },
        body: JSON.stringify({ candidateSpec: breakingSpec }),
      },
      env,
    );
    expect(compatRes.status).toBe(200);
    const compatBody = (await compatRes.json()) as {
      data: { outcome: string; findings: Array<{ code: string }> };
    };
    expect(compatBody.data.outcome).toBe("incompatible");
    expect(
      compatBody.data.findings.some((f) => f.code === "RESPONSE_REQUIRED_PROPERTY_REMOVED"),
    ).toBe(true);
  });
});
