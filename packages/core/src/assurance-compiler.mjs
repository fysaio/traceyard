import { createHash } from "node:crypto";

export const ASSURANCE_COMPILER_VERSION = "compiler/1.0.0";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export const DEFAULT_ASSURANCE_POLICY = {
  policyId: "default",
  version: "1.0.0",
  requireApprovedContractsOnly: true,
  blockOnUnknownConsumers: true,
  blockOnTruncatedIndex: true,
  blockOnUnexaminedSurfaces: true,
  requireConsumerValidation: true,
  acceptedEvidenceSources: ["HOSTED_ATTESTED"],
  minimumTrustForMerge: "HOSTED_ATTESTED",
  allowAuthorizedExceptions: true,
};

export function policyFingerprintFor(policy) {
  return sha256(canonicalJson({ ...DEFAULT_ASSURANCE_POLICY, ...(policy ?? {}) }));
}

export function obligationInputFingerprintFor({
  obligationId,
  snapshotId,
  candidateCommit,
  worktreeFingerprint,
  requirementRef,
  requirementVersion,
  contractContentFingerprint = null,
  applicableEntityId,
  validationType,
  policyFingerprint,
}) {
  return sha256(
    canonicalJson({
      obligationId,
      snapshotId,
      candidateCommit: candidateCommit ?? null,
      worktreeFingerprint: worktreeFingerprint ?? null,
      requirementRef,
      requirementVersion,
      contractContentFingerprint: contractContentFingerprint ?? null,
      applicableEntityId,
      validationType,
      policyFingerprint,
    }),
  );
}

const ADAPTER_VERSIONS = {
  openapi_compatibility: "compat/1.0.0",
  json_schema_compatibility: "compat/1.0.0",
  consumer_contract_validation: "consumer/1.0.0",
  coverage_gate: "coverage/1.0.0",
  test_runner: "runner/1.0.0",
};

function adapterVersionFor(adapter) {
  return ADAPTER_VERSIONS[adapter] ?? "adapter/1.0.0";
}

export function obligationIdFor(
  assessmentId,
  requirementRef,
  requirementVersion,
  applicableEntityId,
  validationType,
) {
  return `obl_${sha256(
    canonicalJson({
      assessmentId,
      requirementRef,
      requirementVersion,
      applicableEntityId,
      validationType,
    }),
  ).slice(0, 24)}`;
}

/**
 * Deterministically compile ProofObligations from an ImpactAnalysisResult,
 * registered contracts, and repository assurance policy.
 */
export function compileProofObligations({
  assessmentId,
  impactResult,
  contracts = [],
  policy: policyInput = {},
  candidateCommit = null,
  worktreeFingerprint = null,
}) {
  const policy = { ...DEFAULT_ASSURANCE_POLICY, ...policyInput };
  const policyFingerprint = policyFingerprintFor(policy);
  const snapshotId = impactResult.snapshotId;
  const obligationMap = new Map();

  const addObligation = (obl) => {
    if (!obligationMap.has(obl.obligationId)) {
      obligationMap.set(obl.obligationId, obl);
    }
  };

  const contractById = new Map(contracts.map((c) => [c.contractId, c]));
  const contractObligationIds = new Map();

  // 1. Contract compatibility obligations
  for (const contractId of [...(impactResult.affectedContractIds ?? [])].sort(compare)) {
    const contract = contractById.get(contractId);
    const reqVersion = contract?.approvedVersionId ?? contract?.latestVersionId ?? "unknown";
    const applicableEntityId =
      impactResult.findings.find((f) => f.contractId === contractId)?.affectedEntityId ??
      contractId;
    const applicableEntityName = contract?.name ?? contractId;
    const applicableRepoId = contract?.repositoryId ?? impactResult.changeSet.repositoryId;

    const unapprovedBlocked =
      policy.requireApprovedContractsOnly &&
      (!contract ||
        !["approved", "maintainer_confirmed"].includes(contract.approvalStatus) ||
        (contract.approvedVersionId && contract.approvedVersionId !== contract.latestVersionId));

    const oblId = obligationIdFor(
      assessmentId,
      contractId,
      reqVersion,
      applicableEntityId,
      "contract_compatibility",
    );
    contractObligationIds.set(contractId, oblId);
    const adapter = `${contract?.contractType ?? "openapi"}_compatibility`;
    const contractVersionId = /^ctrv_[a-f0-9]{24}$/.test(reqVersion) ? reqVersion : null;
    const contractContentFingerprint = contract?.contentFingerprint ?? null;
    const inputFingerprint = obligationInputFingerprintFor({
      obligationId: oblId,
      snapshotId,
      candidateCommit,
      worktreeFingerprint,
      requirementRef: contractId,
      requirementVersion: reqVersion,
      contractContentFingerprint,
      applicableEntityId,
      validationType: "contract_compatibility",
      policyFingerprint,
    });

    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "contract",
      requirementRef: contractId,
      requirementVersion: reqVersion,
      applicableEntityId,
      applicableEntityName,
      applicableRepositoryId: applicableRepoId,
      reason: `Contract "${applicableEntityName}" is in the impact closure of the change.`,
      validationType: "contract_compatibility",
      expectedEvidence: {
        adapter,
        adapterVersion: adapterVersionFor(adapter),
        requiredScope: "FOCUSED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint,
        contractVersionId,
        contractContentFingerprint,
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: unapprovedBlocked ? "INSUFFICIENT_EVIDENCE" : "READY",
      evidenceRefs: [],
      limitation: unapprovedBlocked
        ? `Contract ${contractId} has status "${contract.approvalStatus}" and policy requires approved contracts.`
        : null,
    });
  }

  // 2. Consumer impact obligations for impacted consumers (cross-repo or downstream)
  if (policy.requireConsumerValidation) {
    for (const finding of impactResult.findings ?? []) {
      if (finding.relationshipPath.length === 0) continue;
      const isConsumer =
        finding.crossRepository ||
        finding.relationshipPath.some((step) =>
          ["CONSUMES", "DEPENDS_ON", "IMPORTS"].includes(step.type),
        );
      if (!isConsumer) continue;
      // Only create consumer_impact_check for repository/package/application/service/test consumers
      if (
        !["repository", "package", "application", "service", "event_consumer"].includes(
          finding.affectedEntityType,
        )
      ) {
        continue;
      }

      const dependsOn = [];
      for (const cid of impactResult.affectedContractIds ?? []) {
        const cOblId = contractObligationIds.get(cid);
        if (cOblId) dependsOn.push(cOblId);
      }

      const reqRef = `consumer:${finding.affectedEntityId}`;
      const oblId = obligationIdFor(
        assessmentId,
        reqRef,
        snapshotId,
        finding.affectedEntityId,
        "consumer_impact_check",
      );
      const inputFingerprint = obligationInputFingerprintFor({
        obligationId: oblId,
        snapshotId,
        candidateCommit,
        worktreeFingerprint,
        requirementRef: reqRef,
        requirementVersion: snapshotId,
        applicableEntityId: finding.affectedEntityId,
        validationType: "consumer_impact_check",
        policyFingerprint,
      });

      addObligation({
        obligationId: oblId,
        assessmentId,
        requirementType: "policy_rule",
        requirementRef: reqRef,
        requirementVersion: snapshotId,
        applicableEntityId: finding.affectedEntityId,
        applicableEntityName: finding.affectedEntityName,
        applicableRepositoryId: finding.affectedRepositoryId,
        reason: finding.reason,
        validationType: "consumer_impact_check",
        expectedEvidence: {
          adapter: "consumer_contract_validation",
          adapterVersion: adapterVersionFor("consumer_contract_validation"),
          requiredScope: "FOCUSED",
          minimumTrust: policy.minimumTrustForMerge,
          inputFingerprint,
        },
        candidateCommit,
        worktreeFingerprint,
        snapshotId,
        policyFingerprint,
        dependsOn: dependsOn.sort(compare),
        status: finding.certainty === "Unknown" ? "INSUFFICIENT_EVIDENCE" : "READY",
        evidenceRefs: [...finding.evidenceRefs],
        limitation: finding.coverageLimitation ?? null,
      });
    }
  }

  // 3. Test execution obligations from plannedChecks
  for (const check of impactResult.plannedChecks?.selected ?? []) {
    const oblId = obligationIdFor(
      assessmentId,
      check.target,
      snapshotId,
      check.id,
      "test_execution",
    );
    const adapter = check.invocation?.runner ?? "test_runner";
    const inputFingerprint = obligationInputFingerprintFor({
      obligationId: oblId,
      snapshotId,
      candidateCommit,
      worktreeFingerprint,
      requirementRef: check.target,
      requirementVersion: snapshotId,
      applicableEntityId: check.id,
      validationType: "test_execution",
      policyFingerprint,
    });
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "test_check",
      requirementRef: check.target,
      requirementVersion: snapshotId,
      applicableEntityId: check.id,
      applicableEntityName: check.target,
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: check.reason,
      validationType: "test_execution",
      expectedEvidence: {
        adapter,
        adapterVersion: adapterVersionFor(adapter),
        requiredScope: "FOCUSED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint,
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "READY",
      evidenceRefs: [...check.evidence],
      limitation: null,
    });
  }

  // 4. Coverage completeness gates
  const cov = impactResult.coverage ?? {};
  if (
    (impactResult.changedEntityIds?.length ?? 0) === 0 ||
    (cov.missingMappings?.length ?? 0) > 0
  ) {
    const oblId = obligationIdFor(
      assessmentId,
      "coverage:unmapped_changes",
      snapshotId,
      "workspace",
      "coverage_completeness",
    );
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "coverage_gate",
      requirementRef: "coverage:unmapped_changes",
      requirementVersion: snapshotId,
      applicableEntityId: "workspace",
      applicableEntityName: "Unmapped Changed Entities",
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: "Changed paths could not be completely mapped to indexed system entities.",
      validationType: "coverage_completeness",
      expectedEvidence: {
        adapter: "coverage_gate",
        adapterVersion: adapterVersionFor("coverage_gate"),
        requiredScope: "AFFECTED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint: obligationInputFingerprintFor({
          obligationId: oblId,
          snapshotId,
          candidateCommit,
          worktreeFingerprint,
          requirementRef: "coverage:unmapped_changes",
          requirementVersion: snapshotId,
          applicableEntityId: "workspace",
          validationType: "coverage_completeness",
          policyFingerprint,
        }),
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "INSUFFICIENT_EVIDENCE",
      evidenceRefs: [],
      limitation: (
        cov.missingMappings?.length > 0
          ? cov.missingMappings.join("; ")
          : "No changed entities matched the system snapshot."
      ).slice(0, 500),
    });
  }

  if (policy.blockOnUnknownConsumers && (cov.unresolvedDependencies?.length ?? 0) > 0) {
    const oblId = obligationIdFor(
      assessmentId,
      "coverage:unresolved_dependencies",
      snapshotId,
      "workspace",
      "coverage_completeness",
    );
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "coverage_gate",
      requirementRef: "coverage:unresolved_dependencies",
      requirementVersion: snapshotId,
      applicableEntityId: "workspace",
      applicableEntityName: "Unresolved Dependencies",
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: "Policy blocks on unresolved dependency edges in the system snapshot.",
      validationType: "coverage_completeness",
      expectedEvidence: {
        adapter: "coverage_gate",
        adapterVersion: adapterVersionFor("coverage_gate"),
        requiredScope: "AFFECTED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint: obligationInputFingerprintFor({
          obligationId: oblId,
          snapshotId,
          candidateCommit,
          worktreeFingerprint,
          requirementRef: "coverage:unresolved_dependencies",
          requirementVersion: snapshotId,
          applicableEntityId: "workspace",
          validationType: "coverage_completeness",
          policyFingerprint,
        }),
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "INSUFFICIENT_EVIDENCE",
      evidenceRefs: [],
      limitation: cov.unresolvedDependencies.join("; "),
    });
  }

  if (policy.blockOnUnknownConsumers && (cov.inaccessibleConsumers?.length ?? 0) > 0) {
    const oblId = obligationIdFor(
      assessmentId,
      "coverage:inaccessible_consumers",
      snapshotId,
      "workspace",
      "coverage_completeness",
    );
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "coverage_gate",
      requirementRef: "coverage:inaccessible_consumers",
      requirementVersion: snapshotId,
      applicableEntityId: "workspace",
      applicableEntityName: "Inaccessible Consumers",
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: "Policy requires complete consumer coverage, but inaccessible consumers exist.",
      validationType: "coverage_completeness",
      expectedEvidence: {
        adapter: "coverage_gate",
        adapterVersion: adapterVersionFor("coverage_gate"),
        requiredScope: "AFFECTED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint: obligationInputFingerprintFor({
          obligationId: oblId,
          snapshotId,
          candidateCommit,
          worktreeFingerprint,
          requirementRef: "coverage:inaccessible_consumers",
          requirementVersion: snapshotId,
          applicableEntityId: "workspace",
          validationType: "coverage_completeness",
          policyFingerprint,
        }),
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "INSUFFICIENT_EVIDENCE",
      evidenceRefs: [],
      limitation: `Inaccessible consumers: ${cov.inaccessibleConsumers.join(", ")}`,
    });
  }

  if (policy.blockOnTruncatedIndex && cov.indexTruncated) {
    const oblId = obligationIdFor(
      assessmentId,
      "coverage:truncated_index",
      snapshotId,
      "workspace",
      "coverage_completeness",
    );
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "coverage_gate",
      requirementRef: "coverage:truncated_index",
      requirementVersion: snapshotId,
      applicableEntityId: "workspace",
      applicableEntityName: "Repository Index Coverage",
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: "Policy blocks on truncated repository index.",
      validationType: "coverage_completeness",
      expectedEvidence: {
        adapter: "coverage_gate",
        adapterVersion: adapterVersionFor("coverage_gate"),
        requiredScope: "AFFECTED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint: obligationInputFingerprintFor({
          obligationId: oblId,
          snapshotId,
          candidateCommit,
          worktreeFingerprint,
          requirementRef: "coverage:truncated_index",
          requirementVersion: snapshotId,
          applicableEntityId: "workspace",
          validationType: "coverage_completeness",
          policyFingerprint,
        }),
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "INSUFFICIENT_EVIDENCE",
      evidenceRefs: [],
      limitation: "Repository index snapshot was truncated.",
    });
  }

  if (policy.blockOnUnexaminedSurfaces && (cov.unexaminedSurfaces?.length ?? 0) > 0) {
    const oblId = obligationIdFor(
      assessmentId,
      "coverage:unexamined_surfaces",
      snapshotId,
      "workspace",
      "coverage_completeness",
    );
    addObligation({
      obligationId: oblId,
      assessmentId,
      requirementType: "coverage_gate",
      requirementRef: "coverage:unexamined_surfaces",
      requirementVersion: snapshotId,
      applicableEntityId: "workspace",
      applicableEntityName: "Unexamined Changed Surfaces",
      applicableRepositoryId: impactResult.changeSet.repositoryId,
      reason: "Policy blocks on unexamined changed surfaces.",
      validationType: "coverage_completeness",
      expectedEvidence: {
        adapter: "coverage_gate",
        adapterVersion: adapterVersionFor("coverage_gate"),
        requiredScope: "AFFECTED",
        minimumTrust: policy.minimumTrustForMerge,
        inputFingerprint: obligationInputFingerprintFor({
          obligationId: oblId,
          snapshotId,
          candidateCommit,
          worktreeFingerprint,
          requirementRef: "coverage:unexamined_surfaces",
          requirementVersion: snapshotId,
          applicableEntityId: "workspace",
          validationType: "coverage_completeness",
          policyFingerprint,
        }),
      },
      candidateCommit,
      worktreeFingerprint,
      snapshotId,
      policyFingerprint,
      dependsOn: [],
      status: "INSUFFICIENT_EVIDENCE",
      evidenceRefs: [],
      limitation: `Unexamined surfaces: ${cov.unexaminedSurfaces.join(", ")}`.slice(0, 500),
    });
  }

  return [...obligationMap.values()].sort((a, b) => compare(a.obligationId, b.obligationId));
}

/**
 * Mark obligations STALE when candidate revision, snapshot, policy, or contract version changed.
 */
export function invalidateStaleObligations(obligations, currentContext) {
  return obligations.map((obl) => {
    const staleReasons = [];
    if (currentContext.snapshotId && obl.snapshotId !== currentContext.snapshotId) {
      staleReasons.push("System snapshot changed.");
    }
    if (currentContext.policyFingerprint && obl.policyFingerprint !== currentContext.policyFingerprint) {
      staleReasons.push("Assurance policy changed.");
    }
    if (
      currentContext.candidateCommit !== undefined &&
      obl.candidateCommit !== currentContext.candidateCommit
    ) {
      staleReasons.push("Candidate commit changed.");
    }
    if (
      currentContext.worktreeFingerprint !== undefined &&
      obl.worktreeFingerprint !== currentContext.worktreeFingerprint
    ) {
      staleReasons.push("Worktree fingerprint changed.");
    }
    if (
      currentContext.contractVersions &&
      obl.requirementType === "contract" &&
      currentContext.contractVersions[obl.requirementRef] &&
      currentContext.contractVersions[obl.requirementRef] !== obl.requirementVersion
    ) {
      staleReasons.push("Contract version changed.");
    }

    if (staleReasons.length > 0) {
      return {
        ...obl,
        status: "STALE",
        limitation: staleReasons.join(" "),
      };
    }
    return obl;
  });
}

/**
 * Derive the deterministic AssuranceOutcome from obligations and active authorized exceptions.
 */
export function deriveAssuranceOutcome(obligations, exceptions = [], policyInput = {}, now = new Date().toISOString()) {
  if (!Array.isArray(obligations) || obligations.length === 0) {
    return "INSUFFICIENT_EVIDENCE";
  }

  const policy = { ...DEFAULT_ASSURANCE_POLICY, ...policyInput };
  const policyFingerprint = policyFingerprintFor(policy);
  const nowMs = Date.parse(now);

  const waivedIds = new Set();
  if (policy.allowAuthorizedExceptions && Number.isFinite(nowMs)) {
    for (const exc of exceptions) {
      if (exc.policyFingerprint !== policyFingerprint) continue;
      const expMs = Date.parse(exc.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
      for (const id of exc.obligationIds ?? []) waivedIds.add(id);
    }
  }

  let hasViolation = false;
  let hasInsufficient = false;
  let hasWaived = false;

  for (const obl of obligations) {
    if (obl.status === "SATISFIED") continue;
    if (waivedIds.has(obl.obligationId)) {
      hasWaived = true;
      continue;
    }
    if (obl.status === "VIOLATED") {
      hasViolation = true;
    } else {
      hasInsufficient = true;
    }
  }

  if (hasViolation) return "VIOLATION";
  if (hasInsufficient) return "INSUFFICIENT_EVIDENCE";
  if (hasWaived) return "AUTHORIZED_EXCEPTION";
  return "SATISFIED";
}
