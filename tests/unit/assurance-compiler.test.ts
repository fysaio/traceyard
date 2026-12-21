import { describe, expect, it } from "vitest";
import {
  compileProofObligations,
  deriveAssuranceOutcome,
  invalidateStaleObligations,
  policyFingerprintFor,
} from "../../packages/core/src/assurance-compiler.mjs";
import { proofObligationSchema, type ProofObligation } from "../../shared/contracts/assurance";
import type { ImpactAnalysisResult } from "../../shared/contracts/impact-analysis";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";

describe("assurance compiler", () => {
  const snapshotId = "snap_" + "a".repeat(24);
  const contractId = "ctr_" + "b".repeat(24);
  const versionId = "ctrv_" + "c".repeat(24);
  const assessmentId = "asmt_" + "d".repeat(24);
  const commitA = "1".repeat(40);
  const commitB = "2".repeat(40);

  const contract: EngineeringContractRecord = {
    contractId,
    workspaceId: "ws_1",
    name: "Orders API",
    contractType: "openapi",
    format: "json",
    repositoryId: "repo_provider",
    sourcePath: "openapi.json",
    ownerIdentity: "maintainer",
    approvalStatus: "approved",
    policy: {
      direction: "provider",
      allowAdditiveOptionalResponseProperty: true,
      allowAdditiveRequiredResponseProperty: true,
      allowAdditiveOptionalRequestProperty: true,
      allowRemovedOptionalRequestProperty: false,
      allowRemovedEndpoint: false,
      strictResponseEnumAdditions: false,
      failOnUnsupportedFeatures: true,
    },
    latestVersionId: versionId,
    createdAt: "2026-12-21T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
  };

  const baseImpact: ImpactAnalysisResult = {
    engineVersion: "impact/1.0.0",
    snapshotId,
    changeSet: {
      changeId: "chg_1",
      repositoryId: "repo_provider",
      headCommit: commitA,
      changedPaths: ["openapi.json"],
      isProvisionalLocal: false,
      source: "github_pr",
    },
    changedEntityIds: ["ent_" + "1".repeat(24)],
    affectedContractIds: [contractId],
    findings: [
      {
        findingId: "imp_" + "1".repeat(24),
        affectedEntityId: "ent_" + "1".repeat(24),
        affectedEntityType: "engineering_contract",
        affectedEntityName: "openapi.json",
        affectedRepositoryId: "repo_provider",
        relationshipPath: [],
        certainty: "Confirmed",
        reason: "Direct change",
        evidenceRefs: ["openapi.json"],
        snapshotId,
        contractId,
        crossRepository: false,
        coverageLimitation: null,
      },
      {
        findingId: "imp_" + "2".repeat(24),
        affectedEntityId: "ent_" + "2".repeat(24),
        affectedEntityType: "repository",
        affectedEntityName: "acme/web-consumer",
        affectedRepositoryId: "repo_web",
        relationshipPath: [
          {
            relationshipId: "rel_" + "3".repeat(24),
            type: "CONSUMES",
            fromEntityId: "ent_" + "2".repeat(24),
            toEntityId: "ent_" + "1".repeat(24),
            state: "Confirmed",
            provenanceCategory: "maintainer_confirmed",
          },
        ],
        certainty: "Confirmed",
        reason: "Consumes Orders API",
        evidenceRefs: ["ws-map"],
        snapshotId,
        contractId: null,
        crossRepository: true,
        coverageLimitation: null,
      },
    ],
    coverage: {
      complete: true,
      unexaminedSurfaces: [],
      unresolvedDependencies: [],
      inaccessibleConsumers: [],
      unsupportedSourceTypes: [],
      missingMappings: [],
      indexTruncated: false,
      warnings: [],
    },
  };

  it("compiles deterministic, duplicate-free obligations with schema validity", () => {
    const oblsA = compileProofObligations({
      assessmentId,
      impactResult: baseImpact,
      contracts: [contract],
      candidateCommit: commitA,
    });
    const oblsB = compileProofObligations({
      assessmentId,
      impactResult: baseImpact,
      contracts: [contract],
      candidateCommit: commitA,
    });

    expect(oblsA).toEqual(oblsB);
    expect(oblsA.length).toBe(2);
    for (const o of oblsA) {
      expect(proofObligationSchema.safeParse(o).success).toBe(true);
    }
    const compatObl = oblsA.find((o: ProofObligation) => o.validationType === "contract_compatibility");
    const consumerObl = oblsA.find((o: ProofObligation) => o.validationType === "consumer_impact_check");
    expect(compatObl?.status).toBe("READY");
    expect(consumerObl?.dependsOn).toContain(compatObl?.obligationId);
  });

  it("emits INSUFFICIENT_EVIDENCE gates for inaccessible consumers, truncated index, or unapproved contracts", () => {
    const obls = compileProofObligations({
      assessmentId,
      impactResult: {
        ...baseImpact,
        coverage: {
          ...baseImpact.coverage,
          complete: false,
          inaccessibleConsumers: ["partner-app"],
          indexTruncated: true,
        },
      },
      contracts: [{ ...contract, approvalStatus: "agent_proposed" }],
      policy: {
        requireApprovedContractsOnly: true,
        blockOnUnknownConsumers: true,
        blockOnTruncatedIndex: true,
      },
      candidateCommit: commitA,
    });

    const gates = obls.filter((o: ProofObligation) => o.status === "INSUFFICIENT_EVIDENCE");
    expect(gates.length).toBe(3);
  });

  it("invalidates stale obligations when commit, snapshot, policy, or contract version changes", () => {
    const obls = compileProofObligations({
      assessmentId,
      impactResult: baseImpact,
      contracts: [contract],
      candidateCommit: commitA,
    });

    const stale = invalidateStaleObligations(obls, {
      snapshotId,
      policyFingerprint: policyFingerprintFor(),
      candidateCommit: commitB,
      worktreeFingerprint: null,
    });
    expect(stale.every((o: ProofObligation) => o.status === "STALE")).toBe(true);
  });

  it("derives SATISFIED, VIOLATION, INSUFFICIENT_EVIDENCE, and AUTHORIZED_EXCEPTION outcomes", () => {
    const obls = compileProofObligations({
      assessmentId,
      impactResult: baseImpact,
      contracts: [contract],
      candidateCommit: commitA,
    });
    const policyFp = policyFingerprintFor();

    expect(deriveAssuranceOutcome(obls, [], {}, "2026-12-21T12:00:00Z")).toBe(
      "INSUFFICIENT_EVIDENCE",
    );

    const satisfied = obls.map((o: ProofObligation) => ({ ...o, status: "SATISFIED" as const }));
    expect(deriveAssuranceOutcome(satisfied, [], {}, "2026-12-21T12:00:00Z")).toBe("SATISFIED");

    const violated = obls.map((o: ProofObligation, idx: number) =>
      idx === 0 ? { ...o, status: "VIOLATED" as const } : { ...o, status: "SATISFIED" as const },
    );
    expect(deriveAssuranceOutcome(violated, [], {}, "2026-12-21T12:00:00Z")).toBe("VIOLATION");

    // Active exception waives the violation
    const activeExc = {
      exceptionId: "exc_" + "e".repeat(24),
      workspaceId: "ws_1",
      assessmentId,
      obligationIds: [violated[0]!.obligationId],
      authorizedBy: "maintainer",
      reason: "Planned migration window",
      scope: "PR #12",
      policyFingerprint: policyFp,
      createdAt: "2026-12-21T10:00:00Z",
      expiresAt: "2026-12-22T10:00:00Z",
    };
    expect(deriveAssuranceOutcome(violated, [activeExc], {}, "2026-12-21T12:00:00Z")).toBe(
      "AUTHORIZED_EXCEPTION",
    );

    // Expired exception must NOT waive
    expect(deriveAssuranceOutcome(violated, [activeExc], {}, "2026-12-23T12:00:00Z")).toBe(
      "VIOLATION",
    );
  });
});
