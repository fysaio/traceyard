import { describe, expect, it } from "vitest";
import {
  OPENAPI_COMPATIBILITY_ADAPTER,
  evaluateEvidenceForObligation,
} from "../../packages/core/src/validation-adapters.mjs";
import { policyFingerprintFor } from "../../packages/core/src/assurance-compiler.mjs";
import { evidenceEnvelopeSchema } from "../../shared/contracts/evidence";
import type { ProofObligation } from "../../shared/contracts/assurance";

describe("validation adapters and evidence binding", () => {
  const commitA = "1".repeat(40);
  const commitB = "2".repeat(40);
  const policyFp = policyFingerprintFor();

  const obligation: ProofObligation = {
    obligationId: "obl_" + "a".repeat(24),
    assessmentId: "asmt_" + "b".repeat(24),
    requirementType: "contract",
    requirementRef: "ctr_" + "c".repeat(24),
    requirementVersion: "ctrv_" + "d".repeat(24),
    applicableEntityId: "ent_" + "e".repeat(24),
    applicableEntityName: "Orders API",
    applicableRepositoryId: "repo_1",
    reason: "API contract changed",
    validationType: "contract_compatibility",
    expectedEvidence: {
      adapter: "openapi_compatibility",
      requiredScope: "FOCUSED",
      minimumTrust: "HOSTED_UNATTESTED",
    },
    candidateCommit: commitA,
    worktreeFingerprint: null,
    snapshotId: "snap_" + "f".repeat(24),
    policyFingerprint: policyFp,
    dependsOn: [],
    status: "READY",
    evidenceRefs: [],
    limitation: null,
  };

  const baseSpec = {
    openapi: "3.0.3",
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

  it("produces schema-valid EvidenceEnvelope and satisfies obligation for compatible OpenAPI change", () => {
    const candSpec = structuredClone(baseSpec);
    (candSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).label = { type: "string" };

    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation,
      baseSpec,
      candidateSpec: candSpec,
      repositoryId: "repo_1",
      runId: "run_1",
      requestId: "req_1",
      source: "HOSTED_ATTESTED",
    });

    expect(evidenceEnvelopeSchema.safeParse(envelope).success).toBe(true);
    const evalRes = evaluateEvidenceForObligation({ obligation, evidence: envelope });
    expect(evalRes.accepted).toBe(true);
    expect(evalRes.status).toBe("SATISFIED");
  });

  it("violates obligation for breaking OpenAPI change", () => {
    const candSpec = structuredClone(baseSpec);
    delete (candSpec.paths["/items"].get.responses["200"].content["application/json"].schema
      .properties as Record<string, unknown>).id;

    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation,
      baseSpec,
      candidateSpec: candSpec,
      repositoryId: "repo_1",
      runId: "run_1",
      requestId: "req_1",
      source: "HOSTED_ATTESTED",
    });

    const evalRes = evaluateEvidenceForObligation({ obligation, evidence: envelope });
    expect(evalRes.accepted).toBe(true);
    expect(evalRes.status).toBe("VIOLATED");
  });

  it("rejects stale commit evidence, policy mismatch, and below-threshold trust", () => {
    const candSpec = structuredClone(baseSpec);
    const { envelope } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation,
      baseSpec,
      candidateSpec: candSpec,
      repositoryId: "repo_1",
      runId: "run_1",
      requestId: "req_1",
      source: "LOCAL_PROVISIONAL",
    });

    // Below minimumTrustForMerge (HOSTED_UNATTESTED)
    const lowTrust = evaluateEvidenceForObligation({ obligation, evidence: envelope });
    expect(lowTrust.accepted).toBe(false);
    expect(lowTrust.status).toBe("INSUFFICIENT_EVIDENCE");

    // Wrong commit SHA
    const wrongSha = evaluateEvidenceForObligation({
      obligation: { ...obligation, candidateCommit: commitB },
      evidence: { ...envelope, source: "HOSTED_ATTESTED" },
    });
    expect(wrongSha.accepted).toBe(false);
    expect(wrongSha.reason).toMatch(/commit/);

    // Default adapter source is now HOSTED_UNATTESTED (never self-declared HOSTED_ATTESTED)
    const defaultSource = OPENAPI_COMPATIBILITY_ADAPTER.execute({
      obligation,
      baseSpec,
      candidateSpec: candSpec,
      repositoryId: "repo_1",
      runId: "run_def",
      requestId: "req_def",
    });
    expect(defaultSource.envelope.source).toBe("HOSTED_UNATTESTED");

    // Wrong policy fingerprint
    const wrongPolicy = evaluateEvidenceForObligation({
      obligation: { ...obligation, policyFingerprint: "9".repeat(64) },
      evidence: { ...envelope, source: "HOSTED_ATTESTED" },
    });
    expect(wrongPolicy.accepted).toBe(false);
    expect(wrongPolicy.reason).toMatch(/policy fingerprint/);
  });
});
