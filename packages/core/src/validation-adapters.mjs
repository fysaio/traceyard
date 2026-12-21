import { createHash } from "node:crypto";
import {
  COMPATIBILITY_ENGINE_VERSION,
  compareOpenApiSpecs,
  canonicalJson,
} from "./contract-compatibility.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const TRUST_RANK = {
  LOCAL_PROVISIONAL: 1,
  HOSTED_UNATTESTED: 2,
  HOSTED_ATTESTED: 3,
};

export const SCOPE_RANK = {
  FOCUSED: 1,
  AFFECTED: 2,
  REQUIRED: 3,
  FULL: 4,
};

export function meetsTrustThreshold(source, minimumTrust) {
  return (TRUST_RANK[source] ?? 0) >= (TRUST_RANK[minimumTrust] ?? 99);
}

export function meetsScopeThreshold(scope, requiredScope) {
  return (SCOPE_RANK[scope] ?? 0) >= (SCOPE_RANK[requiredScope] ?? 99);
}

/**
 * Evaluate whether an EvidenceEnvelope validly satisfies a ProofObligation
 * under the exact obligation, adapter, scope, candidate, snapshot, contract version,
 * policy, input fingerprint, and trust boundary.
 */
export function evaluateEvidenceForObligation({
  obligation,
  evidence,
  policy,
  now = new Date().toISOString(),
}) {
  if (!evidence) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "No evidence provided for obligation.",
      evidenceId: null,
    };
  }

  // 0. Require non-empty candidate identity (commit or worktree fingerprint)
  if (!obligation.candidateCommit && !obligation.worktreeFingerprint) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "Obligation lacks both candidate commit and worktree fingerprint.",
      evidenceId: evidence.evidenceId,
    };
  }

  // 1. Exact revision / worktree identity binding
  if (obligation.candidateCommit && evidence.revision?.commit !== obligation.candidateCommit) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence commit (${evidence.revision?.commit ?? "none"}) does not match candidate commit (${obligation.candidateCommit}).`,
      evidenceId: evidence.evidenceId,
    };
  }

  if (
    obligation.worktreeFingerprint &&
    evidence.revision?.worktreeFingerprint !== obligation.worktreeFingerprint
  ) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "Evidence worktree fingerprint does not match candidate worktree.",
      evidenceId: evidence.evidenceId,
    };
  }

  // 2. Policy & input fingerprint binding
  if (evidence.revision?.policyFingerprint !== obligation.policyFingerprint) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "Evidence policy fingerprint does not match active assurance policy.",
      evidenceId: evidence.evidenceId,
    };
  }

  if (
    !obligation.expectedEvidence?.inputFingerprint ||
    evidence.revision?.inputFingerprint !== obligation.expectedEvidence.inputFingerprint
  ) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "Evidence input fingerprint does not match obligation expected input fingerprint.",
      evidenceId: evidence.evidenceId,
    };
  }

  // 3. Obligation-specific binding: obligationId, snapshotId, adapter, adapterVersion, contractVersionId, contractContentFingerprint
  const binding = evidence.binding;
  if (!binding) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: "Evidence is missing required obligation-specific binding metadata.",
      evidenceId: evidence.evidenceId,
    };
  }
  if (binding.obligationId !== obligation.obligationId) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence is bound to obligation ${binding.obligationId}, not ${obligation.obligationId}.`,
      evidenceId: evidence.evidenceId,
    };
  }
  if (binding.snapshotId !== obligation.snapshotId) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence snapshot (${binding.snapshotId}) does not match obligation snapshot (${obligation.snapshotId}).`,
      evidenceId: evidence.evidenceId,
    };
  }
  if (
    !obligation.expectedEvidence?.adapter ||
    binding.adapter !== obligation.expectedEvidence.adapter
  ) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence adapter "${binding.adapter}" does not match required adapter "${obligation.expectedEvidence?.adapter}".`,
      evidenceId: evidence.evidenceId,
    };
  }
  if (
    !obligation.expectedEvidence?.adapterVersion ||
    binding.adapterVersion !== obligation.expectedEvidence.adapterVersion
  ) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence adapter version "${binding.adapterVersion}" does not match required adapter version "${obligation.expectedEvidence?.adapterVersion}".`,
      evidenceId: evidence.evidenceId,
    };
  }
  if (obligation.requirementType === "contract") {
    if (binding.contractVersionId !== obligation.requirementVersion) {
      return {
        obligationId: obligation.obligationId,
        accepted: false,
        status: "INSUFFICIENT_EVIDENCE",
        reason: `Evidence contract version (${binding.contractVersionId ?? "none"}) does not match required version (${obligation.requirementVersion}).`,
        evidenceId: evidence.evidenceId,
      };
    }
    if (
      obligation.expectedEvidence?.contractContentFingerprint &&
      binding.contractContentFingerprint !== obligation.expectedEvidence.contractContentFingerprint
    ) {
      return {
        obligationId: obligation.obligationId,
        accepted: false,
        status: "INSUFFICIENT_EVIDENCE",
        reason: "Evidence contract content fingerprint does not match expected contract version.",
        evidenceId: evidence.evidenceId,
      };
    }
  }

  // 4. Required scope enforcement
  const requiredScope = obligation.expectedEvidence?.requiredScope ?? "FOCUSED";
  if (!meetsScopeThreshold(evidence.scope, requiredScope)) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence scope "${evidence.scope}" does not satisfy required scope "${requiredScope}".`,
      evidenceId: evidence.evidenceId,
    };
  }

  // 5. Trust boundary enforcement (fail closed: default requires HOSTED_ATTESTED)
  const acceptedSources = policy?.acceptedEvidenceSources ?? ["HOSTED_ATTESTED"];
  if (!acceptedSources.includes(evidence.source)) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence source "${evidence.source}" is not accepted by repository policy.`,
      evidenceId: evidence.evidenceId,
    };
  }

  const minTrust = obligation.expectedEvidence?.minimumTrust ?? "HOSTED_ATTESTED";
  if (!meetsTrustThreshold(evidence.source, minTrust)) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: "INSUFFICIENT_EVIDENCE",
      reason: `Evidence trust "${evidence.source}" is below required minimum "${minTrust}".`,
      evidenceId: evidence.evidenceId,
    };
  }

  // 4. Execution state vs engineering claim separation
  if (["STALE", "REJECTED", "CANCELLED", "BLOCKED"].includes(evidence.state)) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: evidence.state === "STALE" ? "STALE" : "INSUFFICIENT_EVIDENCE",
      reason: `Evidence state is ${evidence.state}.`,
      evidenceId: evidence.evidenceId,
    };
  }

  if (["PLANNED", "QUEUED", "RUNNING"].includes(evidence.state)) {
    return {
      obligationId: obligation.obligationId,
      accepted: false,
      status: evidence.state === "RUNNING" ? "RUNNING" : "PENDING",
      reason: `Validation is still ${evidence.state.toLowerCase()}.`,
      evidenceId: evidence.evidenceId,
    };
  }

  if (evidence.state === "FAILED" || evidence.claim === "FAILED") {
    return {
      obligationId: obligation.obligationId,
      accepted: true,
      status: "VIOLATED",
      reason: evidence.limitations?.[0] ?? "Validation failed.",
      evidenceId: evidence.evidenceId,
    };
  }

  if (
    evidence.state === "COMPLETED" &&
    (evidence.claim === "FOCUSED_PASS" || evidence.claim === "REQUIRED_PASS")
  ) {
    return {
      obligationId: obligation.obligationId,
      accepted: true,
      status: "SATISFIED",
      reason: `Satisfied by ${evidence.source} evidence ${evidence.evidenceId} at ${now}.`,
      evidenceId: evidence.evidenceId,
    };
  }

  return {
    obligationId: obligation.obligationId,
    accepted: false,
    status: "INSUFFICIENT_EVIDENCE",
    reason: `Evidence claim "${evidence.claim}" does not establish satisfaction.`,
    evidenceId: evidence.evidenceId,
  };
}

/**
 * Deterministic OpenAPI compatibility validation adapter producing a valid EvidenceEnvelope
 * bound to exact candidate, contract, snapshot, and policy identities.
 */
export const OPENAPI_COMPATIBILITY_ADAPTER = {
  adapterId: "openapi_compatibility",
  adapterVersion: COMPATIBILITY_ENGINE_VERSION,
  supportedValidationTypes: ["contract_compatibility"],
  execute({
    obligation,
    baseSpec,
    candidateSpec,
    compatibilityPolicy = {},
    repositoryId,
    runId,
    requestId,
    source = "HOSTED_UNATTESTED",
    now = new Date().toISOString(),
  }) {
    const assessment = compareOpenApiSpecs(baseSpec, candidateSpec, compatibilityPolicy);
    const inputFingerprint =
      obligation.expectedEvidence?.inputFingerprint ??
      sha256(
        canonicalJson({
          obligationId: obligation.obligationId,
          snapshotId: obligation.snapshotId,
          baseFingerprint: assessment.baseFingerprint,
          candidateFingerprint: assessment.candidateFingerprint,
          adapterVersion: COMPATIBILITY_ENGINE_VERSION,
        }),
      );
    const environmentFingerprint = sha256(
      canonicalJson({ adapter: "openapi_compatibility", version: COMPATIBILITY_ENGINE_VERSION }),
    );
    const evidenceId = `ev_compat_${sha256(inputFingerprint + obligation.policyFingerprint).slice(0, 24)}`;

    const passed = assessment.outcome === "compatible";
    const violated = assessment.outcome === "incompatible" || assessment.outcome === "invalid_specification";
    const state = passed ? "COMPLETED" : violated ? "FAILED" : "BLOCKED";
    const claim = passed ? "FOCUSED_PASS" : violated ? "FAILED" : "INCONCLUSIVE";

    const envelope = {
      schemaVersion: 1,
      evidenceId,
      runId,
      requestId,
      repositoryId,
      source,
      scope: "FOCUSED",
      state,
      claim,
      revision: {
        commit: obligation.candidateCommit,
        worktreeFingerprint: obligation.worktreeFingerprint,
        inputFingerprint,
        policyFingerprint: obligation.policyFingerprint,
        environmentFingerprint,
      },
      binding: {
        obligationId: obligation.obligationId,
        snapshotId: obligation.snapshotId,
        contractVersionId:
          obligation.requirementType === "contract" &&
          /^ctrv_[a-f0-9]{24}$/.test(obligation.requirementVersion)
            ? obligation.requirementVersion
            : null,
        contractContentFingerprint:
          obligation.expectedEvidence?.contractContentFingerprint ?? assessment.baseFingerprint ?? null,
        adapter: "openapi_compatibility",
        adapterVersion: COMPATIBILITY_ENGINE_VERSION,
      },
      checks: [
        {
          id: obligation.requirementRef,
          status: passed ? "PASSED" : violated ? "FAILED" : "BLOCKED",
          required: true,
        },
      ],
      limitations: [
        ...assessment.unsupportedFeatures,
        ...assessment.invalidReasons,
        ...(violated ? assessment.findings.filter((f) => f.severity === "breaking").map((f) => f.message) : []),
      ].slice(0, 100),
      startedAt: now,
      completedAt: state === "COMPLETED" || state === "FAILED" ? now : null,
    };

    return { assessment, envelope };
  },
};
