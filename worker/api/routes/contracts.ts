import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  compatibilityPolicySchema,
  contractApprovalTransitionSchema,
  contractVersionIdSchema,
  registerContractRequestSchema,
} from "../../../shared/contracts/contracts-registry";
import {
  assessRegisteredContractCompatibility,
  getContract,
  listContracts,
  registerContract,
  transitionContractApproval,
} from "../../services/contract-registry-service";
import { parseWith, unauthorized } from "../errors";
import { getRequestContext, readJsonBody, type AppEnv } from "../middleware";

function requireMaintainer(c: Context<AppEnv>): { workspaceId: string; actorIdentity: string } {
  const auth = c.get("auth");
  if (!auth) throw unauthorized("AUTHENTICATION_REQUIRED", "Sign in to continue.");
  return { workspaceId: auth.user.id, actorIdentity: auth.user.login ?? auth.user.id };
}

export function contractRoutes() {
  const routes = new Hono<AppEnv>();

  routes.get("/contracts", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const repositoryId = c.req.query("repositoryId");
    const contracts = await listContracts(c.env.DB, workspaceId, repositoryId || undefined);
    return c.json({ data: contracts, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/contracts", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      registerContractRequestSchema,
      await readJsonBody(c),
      "Invalid contract registration request.",
    );
    const result = await registerContract(
      c.env.DB,
      workspaceId,
      actorIdentity,
      "maintainer",
      body,
    );
    return c.json(
      { data: result, meta: { requestId: getRequestContext(c).requestId } },
      result.createdNewVersion ? 201 : 200,
    );
  });

  routes.get("/contracts/:contractId", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const result = await getContract(c.env.DB, workspaceId, c.req.param("contractId"));
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/contracts/:contractId/approval", async (c) => {
    const { workspaceId, actorIdentity } = requireMaintainer(c);
    const body = parseWith(
      contractApprovalTransitionSchema,
      await readJsonBody(c),
      "Invalid contract approval transition.",
    );
    const updated = await transitionContractApproval(
      c.env.DB,
      workspaceId,
      c.req.param("contractId"),
      actorIdentity,
      "maintainer",
      body,
    );
    return c.json({ data: updated, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.post("/contracts/:contractId/compatibility", async (c) => {
    const { workspaceId } = requireMaintainer(c);
    const body = parseWith(
      z
        .object({
          baseVersionId: contractVersionIdSchema.optional(),
          candidateVersionId: contractVersionIdSchema.optional(),
          candidateSpec: z.unknown().optional(),
          policy: compatibilityPolicySchema.partial().optional(),
        })
        .strict(),
      await readJsonBody(c),
      "Invalid compatibility assessment request.",
    );
    const assessment = await assessRegisteredContractCompatibility(
      c.env.DB,
      workspaceId,
      c.req.param("contractId"),
      body,
    );
    return c.json({ data: assessment, meta: { requestId: getRequestContext(c).requestId } });
  });

  return routes;
}
