import { Hono, type Context } from "hono";
import { z } from "zod";
import { assurancePolicySchema } from "../../../shared/contracts/assurance";
import { changeSetSchema } from "../../../shared/contracts/impact-analysis";
import {
  assessAndSaveComposition,
  createChangeAssessment,
  getChangeRecord,
  getCompositionAssessment,
  getRepositoryAssurancePolicy,
  grantAuthorizedException,
  listChangeRecords,
  setRepositoryAssurancePolicy,
  submitEvidenceToAssessment,
} from "../../services/change-record-service";
import { compositionCandidateSchema } from "../../../shared/contracts/composition";
import { publishAssuranceGitHubCheck } from "../../services/assurance-enforcement-service";
import { parseWith, unauthorized } from "../errors";
import { getRequestContext, readJsonBody, type AppEnv } from "../middleware";

function requireMaintainer(c: Context<AppEnv>): { workspaceId: string; actorIdentity: string } {
  const auth = c.get("auth");
  if (!auth) throw unauthorized("AUTHENTICATION_REQUIRED", "Sign in to continue.");
  return { workspaceId: auth.user.id, actorIdentity: auth.user.login ?? auth.user.id };
}

export function assessmentRoutes() {
  const routes = new Hono<AppEnv>();

  routes.get("/assessments", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const repositoryId = c.req.query("repositoryId");
    const records = await listChangeRecords(c.env.DB, workspaceId, repositoryId || undefined);
    return c.json({ data: records, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/assessments", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      z
        .object({
          snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/).optional(),
          changeSet: changeSetSchema,
          policyOverride: assurancePolicySchema.partial().optional(),
          previousAssessmentId: z.string().regex(/^asmt_[a-f0-9]{24}$/).optional(),
        })
        .strict(),
      await readJsonBody(c),
      "Invalid assessment request.",
    );
    const record = await createChangeAssessment(c.env.DB, workspaceId, actorIdentity, body);
    return c.json({ data: record, meta: { requestId: getRequestContext(c).requestId } }, 201);
  });

  routes.get("/assessments/:assessmentId", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const record = await getChangeRecord(c.env.DB, workspaceId, c.req.param("assessmentId"));
    return c.json({ data: record, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/assessments/:assessmentId/evidence", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      z
        .object({
          evidence: z.unknown(),
          obligationId: z.string().regex(/^obl_[a-f0-9]{24}$/).optional(),
        })
        .strict(),
      await readJsonBody(c),
      "Invalid evidence submission.",
    );
    const result = await submitEvidenceToAssessment(
      c.env.DB,
      workspaceId,
      c.req.param("assessmentId"),
      actorIdentity,
      body.evidence,
      body.obligationId,
      { trustedSupervisor: false },
    );
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/assessments/:assessmentId/exceptions", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      z
        .object({
          obligationIds: z.array(z.string().regex(/^obl_[a-f0-9]{24}$/)).min(1),
          reason: z.string().min(1).max(500),
          scope: z.string().min(1).max(300),
          expiresAt: z.string().datetime({ offset: true }),
        })
        .strict(),
      await readJsonBody(c),
      "Invalid exception request.",
    );
    const record = await grantAuthorizedException(
      c.env.DB,
      workspaceId,
      c.req.param("assessmentId"),
      actorIdentity,
      "maintainer",
      body,
    );
    return c.json({ data: record, meta: { requestId: getRequestContext(c).requestId } }, 201);
  });

  routes.get("/repositories/:repositoryId/assurance-policy", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const result = await getRepositoryAssurancePolicy(
      c.env.DB,
      workspaceId,
      c.req.param("repositoryId"),
    );
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.put("/repositories/:repositoryId/assurance-policy", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      assurancePolicySchema,
      await readJsonBody(c),
      "Invalid repository assurance policy.",
    );
    const result = await setRepositoryAssurancePolicy(
      c.env.DB,
      workspaceId,
      c.req.param("repositoryId"),
      actorIdentity,
      "maintainer",
      body,
    );
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/compositions/assess", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const body = parseWith(
      z
        .object({
          repositoryId: z.string().min(1).max(128),
          mergeGroupCommit: z.string().regex(/^[a-f0-9]{40}$/),
          baseCommit: z.string().regex(/^[a-f0-9]{40}$/).nullable().optional(),
          snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/).optional(),
          candidates: z.array(compositionCandidateSchema).min(1),
          combinedVerified: z.boolean().optional(),
        })
        .strict(),
      await readJsonBody(c),
      "Invalid composition assessment request.",
    );
    const assessment = await assessAndSaveComposition(c.env.DB, workspaceId, body);
    return c.json({ data: assessment, meta: { requestId: getRequestContext(c).requestId } }, 201);
  });

  routes.get("/compositions/:compositionId", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const assessment = await getCompositionAssessment(
      c.env.DB,
      workspaceId,
      c.req.param("compositionId"),
    );
    return c.json({ data: assessment, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/assessments/:assessmentId/github-check", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const body = parseWith(
      z.object({ projectId: z.string().min(1).max(128) }).strict(),
      await readJsonBody(c),
      "Provide projectId to publish GitHub Check.",
    );
    const result = await publishAssuranceGitHubCheck(
      c.env,
      workspaceId,
      c.req.param("assessmentId"),
      body.projectId,
    );
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  return routes;
}
