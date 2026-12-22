import type {
  AssuranceOutcome,
  AssurancePolicy,
  AuthorizedException,
  ProofObligation,
} from "../../shared/contracts/assurance";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import type { ImpactAnalysisResult } from "../../shared/contracts/impact-analysis";

export const ASSURANCE_COMPILER_VERSION: string;
export const DEFAULT_ASSURANCE_POLICY: AssurancePolicy;

export function policyFingerprintFor(policy?: Partial<AssurancePolicy>): string;
export function obligationInputFingerprintFor(input: {
  obligationId: string;
  snapshotId: string;
  candidateCommit?: string | null;
  worktreeFingerprint?: string | null;
  requirementRef: string;
  requirementVersion: string;
  contractContentFingerprint?: string | null;
  applicableEntityId: string;
  validationType: ProofObligation["validationType"];
  policyFingerprint: string;
}): string;
export function obligationIdFor(
  assessmentId: string,
  requirementRef: string,
  requirementVersion: string,
  applicableEntityId: string,
  validationType: ProofObligation["validationType"],
): string;
export function compileProofObligations(input: {
  assessmentId: string;
  impactResult: ImpactAnalysisResult;
  contracts?: EngineeringContractRecord[];
  policy?: Partial<AssurancePolicy>;
  candidateCommit?: string | null;
  worktreeFingerprint?: string | null;
}): ProofObligation[];
export function invalidateStaleObligations(
  obligations: ProofObligation[],
  currentContext: {
    snapshotId?: string;
    policyFingerprint?: string;
    candidateCommit?: string | null;
    worktreeFingerprint?: string | null;
    contractVersions?: Record<string, string>;
  },
): ProofObligation[];
export function deriveAssuranceOutcome(
  obligations: ProofObligation[],
  exceptions?: AuthorizedException[],
  policyInput?: Partial<AssurancePolicy>,
  now?: string,
): AssuranceOutcome;
