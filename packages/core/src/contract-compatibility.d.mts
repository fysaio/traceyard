import type {
  CompatibilityAssessment,
  CompatibilityPolicy,
  ContractType,
} from "../../shared/contracts/contracts-registry";

export const COMPATIBILITY_ENGINE_VERSION: string;
export const DEFAULT_COMPATIBILITY_POLICY: CompatibilityPolicy;

export interface NormalizationResult {
  valid: boolean;
  invalidReasons: string[];
  unsupportedFeatures: string[];
  normalized: unknown;
  fingerprint: string | null;
}

export function normalizeOpenApiSpec(rawInput: unknown): NormalizationResult;
export function compareOpenApiSpecs(
  baseRaw: unknown,
  candidateRaw: unknown,
  policyInput?: Partial<CompatibilityPolicy>,
): CompatibilityAssessment;
export function normalizeContractSpec(
  contractType: ContractType,
  rawSpec: unknown,
): NormalizationResult;
export function assessContractCompatibility(
  contractType: ContractType,
  baseSpec: unknown,
  candidateSpec: unknown,
  policy?: Partial<CompatibilityPolicy>,
): CompatibilityAssessment;
