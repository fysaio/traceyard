import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  graphQuerySchema,
  systemSnapshotSchema,
} from "../../../shared/contracts/system-graph";
import {
  comparePersistedSystemSnapshots,
  getSystemSnapshot,
  queryPersistedSystemGraph,
  saveSystemSnapshot,
} from "../../services/system-graph-service";
import { parseWith, unauthorized } from "../errors";
import { getRequestContext, readJsonBody, type AppEnv } from "../middleware";

function requireWorkspace(c: Context<AppEnv>): string {
  const auth = c.get("auth");
  if (!auth) throw unauthorized("AUTHENTICATION_REQUIRED", "Sign in to continue.");
  return auth.user.id;
}

export function systemGraphRoutes() {
  const routes = new Hono<AppEnv>();

  routes.post("/system/snapshots", async (c) => {
    const workspaceId = requireWorkspace(c);
    const body = parseWith(
      systemSnapshotSchema,
      await readJsonBody(c),
      "Invalid system snapshot payload.",
    );
    const saved = await saveSystemSnapshot(c.env.DB, workspaceId, body);
    return c.json(
      { data: saved, meta: { requestId: getRequestContext(c).requestId } },
      201,
    );
  });

  routes.get("/system/snapshots/latest", async (c) => {
    const workspaceId = requireWorkspace(c);
    const snapshot = await getSystemSnapshot(c.env.DB, workspaceId);
    return c.json({ data: snapshot, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.get("/system/snapshots/diff", async (c) => {
    const workspaceId = requireWorkspace(c);
    const q = parseWith(
      z
        .object({
          base: z.string().regex(/^snap_[a-f0-9]{24}$/),
          candidate: z.string().regex(/^snap_[a-f0-9]{24}$/),
        })
        .strict(),
      c.req.query(),
      "Provide base and candidate snapshot IDs.",
    );
    const diff = await comparePersistedSystemSnapshots(
      c.env.DB,
      workspaceId,
      q.base,
      q.candidate,
    );
    return c.json({ data: diff, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.get("/system/snapshots/:snapshotId", async (c) => {
    const workspaceId = requireWorkspace(c);
    const snapshot = await getSystemSnapshot(c.env.DB, workspaceId, c.req.param("snapshotId"));
    return c.json({ data: snapshot, meta: { requestId: getRequestContext(c).requestId } });
  });

  routes.get("/system/graph/query", async (c) => {
    const workspaceId = requireWorkspace(c);
    const q = c.req.query();
    const parsed = parseWith(
      graphQuerySchema,
      {
        ...(q.snapshotId ? { snapshotId: q.snapshotId } : {}),
        ...(q.entityId ? { entityId: q.entityId } : {}),
        ...(q.entityType ? { entityType: q.entityType } : {}),
        ...(q.relationshipType ? { relationshipType: q.relationshipType } : {}),
        ...(q.state ? { state: q.state } : {}),
        ...(q.direction ? { direction: q.direction } : {}),
        ...(q.maxDepth ? { maxDepth: Number(q.maxDepth) } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
        ...(q.cursor ? { cursor: q.cursor } : {}),
      },
      "Invalid graph query.",
    );
    const result = await queryPersistedSystemGraph(c.env.DB, workspaceId, parsed);
    return c.json({ data: result, meta: { requestId: getRequestContext(c).requestId } });
  });

  return routes;
}
