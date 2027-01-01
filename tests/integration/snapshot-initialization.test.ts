import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { startInitialChecks } from "../../worker/repositories/checks";
import { runnerWorkflow, DEFAULT_RUNNER_REF } from "../../worker/repositories/runner-workflow";
import {
  beginRepositoryIndex,
  completeRepositoryIndex,
  uploadRepositoryIndexFiles,
} from "../../worker/services/repository-index-service";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { sha256Base64Url, sha256Hex } from "../../worker/lib/crypto";
import { ORIGIN } from "./helpers";

async function setupProjectFixture(id: number, overrides: { runnerEnabled?: number } = {}) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `snap-init-${id}`,
    name: `Snap Init ${id}`,
    avatarUrl: null,
  });
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  const at = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO github_installations(id,account_id,account_login,updated_at) VALUES(?,?,?,?)",
  )
    .bind(id, String(id), `snap-init-${id}`, at)
    .run();
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,scan_id,commit_sha,runner_enabled,updated_at) VALUES(?,?,?,?,?,'DISCOVERED',?,?,?,?)",
  )
    .bind(
      projectId,
      id + 1000,
      id,
      `snap-init-${id}/repo`,
      "main",
      `scan_${projectId}_11111111`,
      "a".repeat(40),
      overrides.runnerEnabled ?? 0,
      at,
    )
    .run();

  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const configured: Env = {
    ...env,
    PUBLIC_APP_ORIGIN: "https://traceyard.example",
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "traceyard",
    GITHUB_APP_WEBHOOK_SECRET: "test-only",
    GITHUB_APP_PRIVATE_KEY:
      "-----BEGIN PRIVATE KEY-----\n" +
      btoa(
        String.fromCharCode(
          ...new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey)),
        ),
      ) +
      "\n-----END PRIVATE KEY-----",
  };
  return { userId: user.id, projectId, configured };
}

async function issueMcpToken(userId: string, projectId: string) {
  const clientId = `cli_${userId}`;
  const grantId = `grt_${userId}`;
  const token = `tym_${await sha256Base64Url(`${grantId}:access`)}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO oauth_clients(id,name,redirects_json,ip_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    ).bind(clientId, "Snapshot Agent", JSON.stringify(["https://agent.example/cb"]), "0".repeat(64), now),
    env.DB.prepare(
      "INSERT INTO mcp_grants(id,owner_user_id,project_id,client_id,scopes_json,resource,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING",
    ).bind(
      grantId,
      userId,
      projectId,
      clientId,
      JSON.stringify(["investigations:read", "investigations:run"]),
      `${ORIGIN}/mcp`,
      now,
    ),
    env.DB.prepare(
      "INSERT INTO mcp_access_tokens(token_hash,grant_id,expires_at) VALUES(?,?,?) ON CONFLICT(token_hash) DO NOTHING",
    ).bind(await sha256Hex(token), grantId, expiresAt),
  ]);
  return token;
}

async function callMcp(
  app: ReturnType<typeof createApp>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await app.request(
    `${ORIGIN}/mcp`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    },
    env,
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  const payload = JSON.parse(dataLine ? dataLine.slice(6) : text) as {
    result: { structuredContent: Record<string, unknown> };
  };
  return payload.result.structuredContent;
}

describe("repository snapshot initialization bootstrap and MCP status", () => {
  it("reconciles runner_enabled=0 when traceyard.yml is merged and dispatches the first check without duplicates", async () => {
    const { projectId, configured } = await setupProjectFixture(991, { runnerEnabled: 0 });
    const expectedWorkflow = runnerWorkflow(configured.PUBLIC_APP_ORIGIN!, DEFAULT_RUNNER_REF);
    const dispatches: string[] = [];

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/app/installations/") && url.endsWith("/access_tokens")) {
        return Response.json({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (url.includes("/commits/main")) {
        return Response.json({ sha: "a".repeat(40) });
      }
      if (url.includes("/contents/.github/workflows/traceyard.yml")) {
        return Response.json({
          content: btoa(expectedWorkflow),
          sha: "f".repeat(40),
        });
      }
      if (url.endsWith("/actions/workflows/traceyard.yml/dispatches") && init?.method === "POST") {
        dispatches.push(String(init.body));
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    };

    const first = await startInitialChecks(
      configured,
      projectId,
      fetcher,
      `scan_${projectId}_11111111`,
    );
    expect(first).toMatchObject({ state: "QUEUED" });
    expect(dispatches).toHaveLength(1);

    const repoRow = await env.DB.prepare(
      "SELECT runner_enabled,check_setup_state FROM project_repositories WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ runner_enabled: number; check_setup_state: string }>();
    expect(repoRow?.runner_enabled).toBe(1);
    expect(repoRow?.check_setup_state).toBe("QUEUED");

    // Repeated and concurrent webhook / scan invocations for the same scanId must not dispatch duplicate runners.
    const second = await startInitialChecks(
      configured,
      projectId,
      fetcher,
      `scan_${projectId}_11111111`,
    );
    expect(second).toMatchObject({ state: "QUEUED" });
    expect(dispatches).toHaveLength(1);
  });

  it("serializes concurrent startInitialChecks calls into a single persisted dispatch and job", async () => {
    const { projectId, configured } = await setupProjectFixture(997, { runnerEnabled: 0 });
    const expectedWorkflow = runnerWorkflow(configured.PUBLIC_APP_ORIGIN!, DEFAULT_RUNNER_REF);
    const dispatches: string[] = [];

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/app/installations/") && url.endsWith("/access_tokens")) {
        return Response.json({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
      }
      if (url.includes("/commits/main")) {
        return Response.json({ sha: "a".repeat(40) });
      }
      if (url.includes("/contents/.github/workflows/traceyard.yml")) {
        return Response.json({ content: btoa(expectedWorkflow), sha: "f".repeat(40) });
      }
      if (url.endsWith("/actions/workflows/traceyard.yml/dispatches") && init?.method === "POST") {
        dispatches.push(String(init.body));
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    };

    const results = await Promise.all([
      startInitialChecks(configured, projectId, fetcher, `scan_${projectId}_11111111`),
      startInitialChecks(configured, projectId, fetcher, `scan_${projectId}_11111111`),
      startInitialChecks(configured, projectId, fetcher, `scan_${projectId}_11111111`),
    ]);
    expect(results.every((r) => r.state === "QUEUED")).toBe(true);
    expect(dispatches).toHaveLength(1);

    const dispatchCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM github_check_dispatches WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ n: number }>();
    const jobCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM repository_jobs WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ n: number }>();
    expect(dispatchCount?.n).toBe(1);
    expect(jobCount?.n).toBe(1);
  });

  it("does not enable the runner when workflow is absent, mismatched, or GitHub API fails", async () => {
    const absent = await setupProjectFixture(992, { runnerEnabled: 0 });
    const absentFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/access_tokens"))
        return Response.json({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
      if (url.includes("/commits/main")) return Response.json({ sha: "a".repeat(40) });
      return new Response("not found", { status: 404 });
    };
    expect(
      await startInitialChecks(
        absent.configured,
        absent.projectId,
        absentFetcher,
        `scan_${absent.projectId}_11111111`,
      ),
    ).toEqual({ state: "SETUP_REQUIRED" });
    const absentRow = await env.DB.prepare(
      "SELECT runner_enabled FROM project_repositories WHERE project_id=?",
    )
      .bind(absent.projectId)
      .first<{ runner_enabled: number }>();
    expect(absentRow?.runner_enabled).toBe(0);

    const mismatched = await setupProjectFixture(993, { runnerEnabled: 0 });
    const mismatchFetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/access_tokens"))
        return Response.json({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
      if (url.includes("/commits/main")) return Response.json({ sha: "a".repeat(40) });
      if (url.includes("/contents/.github/workflows/traceyard.yml"))
        return Response.json({ content: btoa("name: Wrong Workflow\n"), sha: "f".repeat(40) });
      return new Response("not found", { status: 404 });
    };
    expect(
      await startInitialChecks(
        mismatched.configured,
        mismatched.projectId,
        mismatchFetcher,
        `scan_${mismatched.projectId}_11111111`,
      ),
    ).toEqual({ state: "SETUP_REQUIRED" });

    const failing = await setupProjectFixture(994, { runnerEnabled: 0 });
    const errorFetcher: typeof fetch = async () => new Response("server error", { status: 500 });
    expect(
      await startInitialChecks(
        failing.configured,
        failing.projectId,
        errorFetcher,
        `scan_${failing.projectId}_11111111`,
      ),
    ).toEqual({ state: "SETUP_UNAVAILABLE" });
    const failingRow = await env.DB.prepare(
      "SELECT runner_enabled FROM project_repositories WHERE project_id=?",
    )
      .bind(failing.projectId)
      .first<{ runner_enabled: number }>();
    expect(failingRow?.runner_enabled).toBe(0);
  });

  it("preserves managed-runner dispatch when MANAGED_REPOSITORY_RUNNERS is configured", async () => {
    const { projectId, configured } = await setupProjectFixture(995, { runnerEnabled: 0 });
    const managedEnv = {
      ...configured,
      MANAGED_REPOSITORY_RUNNERS: {
        idFromName: () => ({ toString: () => "do_1" }),
        get: () => ({
          fetch: async () => Response.json({ accepted: true }),
        }),
      } as unknown as Env["MANAGED_REPOSITORY_RUNNERS"],
    };
    const res = await startInitialChecks(
      managedEnv,
      projectId,
      async (input) => {
        const url = String(input);
        if (url.includes("/access_tokens")) {
          return Response.json({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
        }
        if (url.includes("/commits/")) {
          return Response.json({ sha: "a".repeat(40) });
        }
        return Response.json({ accepted: true });
      },
      `scan_${projectId}_11111111`,
    );
    expect(res).toMatchObject({ state: "QUEUED" });
    const managedRow = await env.DB.prepare(
      "SELECT state FROM managed_repository_checks WHERE project_id=?",
    )
      .bind(projectId)
      .first<{ state: string }>();
    expect(["QUEUED", "FINISHED"]).toContain(managedRow?.state);
  });

  it("surfaces initialization states in assurance_context and inspect(capabilities) and transitions to READY on completed index", async () => {
    const { userId, projectId } = await setupProjectFixture(996, { runnerEnabled: 0 });
    const token = await issueMcpToken(userId, projectId);
    const app = createApp();

    // 1. SETUP_REQUIRED
    let ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect(ctx.status).toBe("NO_SNAPSHOT");
    expect((ctx.initialization as { status: string }).status).toBe("SETUP_REQUIRED");
    let caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("SETUP_REQUIRED");

    // 2. AWAITING_MERGE
    await env.DB.prepare(
      "UPDATE project_repositories SET check_setup_state='AWAITING_MERGE', setup_pr_url='https://github.com/snap-init-996/repo/pull/1' WHERE project_id=?",
    )
      .bind(projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string; setupPrUrl: string }).status).toBe(
      "AWAITING_MERGE",
    );
    expect((ctx.initialization as { setupPrUrl: string }).setupPrUrl).toBe(
      "https://github.com/snap-init-996/repo/pull/1",
    );

    // 3. READY_TO_DISPATCH (runner_enabled=1, no job or snapshot yet)
    await env.DB.prepare(
      "UPDATE project_repositories SET runner_enabled=1, check_setup_state='READY' WHERE project_id=?",
    )
      .bind(projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string }).status).toBe("READY_TO_DISPATCH");

    // 4. QUEUED
    await env.DB.prepare(
      "INSERT INTO repository_jobs(id,project_id,source,phase,status,events_json,updated_at) VALUES(?,?,'github-pending','dispatch','QUEUED','[]',?)",
    )
      .bind("job_q1", projectId, new Date().toISOString())
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string }).status).toBe("QUEUED");

    // 5. BOUND dispatch + RUNNING job -> RUNNING
    await env.DB.prepare(
      "INSERT INTO github_check_dispatches(id,project_id,request_key,request_hash,snapshot_request_id,runner_id,state,created_at,updated_at) VALUES(?,?,?,?,?,'job_q1','BOUND',?,?)",
    )
      .bind(
        "ci_bound_1",
        projectId,
        "scan:1",
        "hash",
        "req_1",
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run();
    await env.DB.prepare(
      "UPDATE repository_jobs SET status='RUNNING', updated_at=? WHERE project_id=? AND id='job_q1'",
    )
      .bind(new Date(Date.now() + 1000).toISOString(), projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string }).status).toBe("RUNNING");
    caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("RUNNING");

    // 6. BOUND dispatch + FAILED job -> FAILED (BOUND must not mask terminal job failure)
    await env.DB.prepare(
      "UPDATE repository_jobs SET status='FAILED', updated_at=? WHERE project_id=? AND id='job_q1'",
    )
      .bind(new Date(Date.now() + 2000).toISOString(), projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string }).status).toBe("FAILED");
    caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("FAILED");

    // 7. BOUND dispatch + STALE job -> STALE
    await env.DB.prepare(
      "UPDATE repository_jobs SET status='STALE', updated_at=? WHERE project_id=? AND id='job_q1'",
    )
      .bind(new Date(Date.now() + 3000).toISOString(), projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect((ctx.initialization as { status: string }).status).toBe("STALE");
    caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("STALE");

    // 8. BOUND dispatch + SUCCEEDED job + completed current snapshot -> READY in assurance_context & query_system_graph
    await env.DB.prepare(
      "UPDATE repository_jobs SET status='SUCCEEDED', updated_at=? WHERE project_id=? AND id='job_q1'",
    )
      .bind(new Date(Date.now() + 4000).toISOString(), projectId)
      .run();
    const index = analyzeRepositoryFiles([
      { path: "package.json", content: '{"scripts":{"test":"vitest run"}}' },
      { path: "src/app.ts", content: "export const hello = () => 'world';" },
    ]);
    await beginRepositoryIndex(env.DB, projectId, {
      snapshotId: index.snapshotId,
      commit: "a".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    await uploadRepositoryIndexFiles(env.DB, projectId, index.snapshotId, index.files);
    await completeRepositoryIndex(env.DB, projectId, index.snapshotId);

    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect(ctx.status).toBe("READY");
    expect((ctx.snapshot as { entityCount: number }).entityCount).toBeGreaterThan(0);

    caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("READY");

    const graph = await callMcp(app, token, "query_system_graph", {
      projectId,
      query: { limit: 10 },
    });
    expect(graph.status).toBe("OK");
    expect((graph.entities as unknown[]).length).toBeGreaterThan(0);

    // 9. Older completed snapshot + newer repository commit -> STALE (without deleting historical snapshot)
    await env.DB.prepare("UPDATE project_repositories SET commit_sha=? WHERE project_id=?")
      .bind("b".repeat(40), projectId)
      .run();
    ctx = await callMcp(app, token, "assurance_context", { projectId });
    expect(ctx.status).toBe("STALE");
    expect((ctx.snapshot as { snapshotId: string }).snapshotId).toBeTruthy();
    expect(ctx.initialization).toMatchObject({
      status: "STALE",
      snapshotCommitSha: "a".repeat(40),
      currentCommitSha: "b".repeat(40),
      stale: true,
    });
    caps = await callMcp(app, token, "inspect", { projectId, section: "capabilities" });
    expect(caps.snapshotStatus).toBe("STALE");
    expect(caps.initialization).toMatchObject({
      status: "STALE",
      snapshotCommitSha: "a".repeat(40),
      currentCommitSha: "b".repeat(40),
    });
  });
});
