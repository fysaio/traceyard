import { Hono, type Context } from "hono";
import { z } from "zod";
import { assurancePolicySchema } from "../../../shared/contracts/assurance";
import { changeSetSchema } from "../../../shared/contracts/impact-analysis";
import {
  createChangeAssessment,
  getChangeRecord,
  getRepositoryAssurancePolicy,
  grantAuthorizedException,
  listChangeRecords,
  setRepositoryAssurancePolicy,
  submitEvidenceToAssessment,
} from "../../services/change-record-service";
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
    const body = await readJsonBody(c);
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

  return routes;
}
