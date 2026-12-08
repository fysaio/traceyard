import { z } from "zod";
import type { EvidenceEnvelope, EvidenceScope } from "./evidence";
import type { InvestigationReport } from "./investigation-execution";

const targetRefSchema = z
  .string()
  .regex(/^refs\/heads\/[A-Za-z0-9._/-]{1,240}$/)
  .refine((value) => !value.includes(".."), "Invalid target branch ref.");

export const requiredCheckPolicyReferenceSchema = z
  .object({
    source: z.literal("GITHUB_RULESET"),
    rulesetId: z.number().int().positive(),
    targetRef: targetRefSchema,
  })
  .strict();

export const verificationRequestSchema = z
  .object({
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    requestKey: z
      .string()
      .regex(/^[A-Za-z0-9._-]{8,128}$/)
      .optional(),
    scope: z.enum(["FOCUSED", "REQUIRED", "FULL"]).default("FOCUSED"),
    requiredCheckPolicy: requiredCheckPolicyReferenceSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.scope === "REQUIRED" && !request.requiredCheckPolicy)
      context.addIssue({
        code: "custom",
        path: ["requiredCheckPolicy"],
        message: "REQUIRED verification must reference a repository GitHub ruleset.",
      });
    if (request.scope !== "REQUIRED" && request.requiredCheckPolicy)
      context.addIssue({
        code: "custom",
        path: ["requiredCheckPolicy"],
        message: "A GitHub ruleset reference is only valid for REQUIRED verification.",
      });
  });
export type VerificationRequest = z.infer<typeof verificationRequestSchema>;

export interface VerificationRun {
  commit: string;
  testPath: string;
  testCase?: string;
  status: InvestigationReport["status"];
  evidenceId: string | null;
  failure: InvestigationReport["failures"][number] | null;
}

export interface Verification {
  id: string;
  baselineId: string;
  candidateId: string;
  candidateCommit: string;
  scope: EvidenceScope;
  verdict: "PENDING" | "PASSED" | "FAILED" | "BLOCKED" | "REVIEW_TEST_CHANGES" | "INCONCLUSIVE";
  label: "Running" | "Confirmed" | "Passed with test changes" | "Still failing" | "Inconclusive";
  baselineRun: VerificationRun | null;
  candidateRun: VerificationRun | null;
  changedTests: string[];
  limitations: string[];
  summary: string;
  /** Versioned evidence envelope for this verification. Always HOSTED_UNATTESTED for now. */
  evidence: EvidenceEnvelope;
  metrics: {
    baselineDurationMs: number | null;
    candidateDurationMs: number | null;
    evidenceChars: number;
    providerCalls: null;
    agentTokens: null;
  };
}
