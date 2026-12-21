import type {
  AssurancePolicy,
  ObligationStatus,
  ProofObligation,
} from "../../shared/contracts/assurance";
import type {
  CompatibilityAssessment,
  CompatibilityPolicy,
} from "../../shared/contracts/contracts-registry";
import type { EvidenceEnvelope, EvidenceSource } from "../../shared/contracts/evidence";

export const TRUST_RANK: Record<EvidenceSource, number>;
export const SCOPE_RANK: Record<EvidenceEnvelope["scope"], number>;
export function meetsTrustThreshold(source: EvidenceSource, minimumTrust: EvidenceSource): boolean;
export function meetsScopeThreshold(
  scope: EvidenceEnvelope["scope"],
  requiredScope: EvidenceEnvelope["scope"],
): boolean;

export function evaluateEvidenceForObligation(input: {
  obligation: ProofObligation;
  evidence: EvidenceEnvelope | null | undefined;
  policy?: Partial<AssurancePolicy>;
  now?: string;
}): {
  obligationId: string;
  accepted: boolean;
  status: ObligationStatus;
  reason: string;
  evidenceId: string | null;
};

export const OPENAPI_COMPATIBILITY_ADAPTER: {
  adapterId: string;
  adapterVersion: string;
  supportedValidationTypes: string[];
  execute(input: {
    obligation: ProofObligation;
    baseSpec: unknown;
    candidateSpec: unknown;
    compatibilityPolicy?: Partial<CompatibilityPolicy>;
    repositoryId: string;
    runId: string;
    requestId: string;
    source?: EvidenceSource;
    now?: string;
  }): { assessment: CompatibilityAssessment; envelope: EvidenceEnvelope };
};
