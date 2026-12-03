import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApp } from "../../worker/api/app";
import { getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { syncRepositoryChecks } from "../../worker/repositories/check-sync";
import { base64UrlEncode } from "../../worker/lib/crypto";
import { ORIGIN } from "./helpers";

function gateBatchDatabase(db: D1Database) {
  let signalReached!: () => void;
  let releaseGate!: () => void;
  const reached = new Promise<void>((resolve) => (signalReached = resolve));
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          signalReached();
          await gate;
          return target.batch(statements);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrappedDb, reached, release: releaseGate };
}

it("rejects a runner report when reconciliation wins before its CAS and stores no orphan results", async () => {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id: 7302,
    login: "report-race-owner",
    name: "Report race owner",
    avatarUrl: null,
  });
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicKey = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "race-key",
  };
  const fetcher: typeof fetch = async () => Response.json({ keys: [publicKey] });
  const at = new Date(Date.now() - 20 * 60000).toISOString();
  await env.DB.prepare(
    "INSERT INTO github_installations(id,account_id,account_login,suspended,updated_at) VALUES(7,'7302','report-race-owner',0,?)",
  )
    .bind(at)
    .run();
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,updated_at) VALUES(?,99,7,'report-race-owner/app','main','READY',?)",
  )
    .bind(projectId, at)
    .run();
  const caseId = "case-race";
  const operationKey = "POST /health";
  await env.DB.prepare(
    "INSERT INTO repository_test_cases(id,project_id,operation_key,config_json,updated_at) VALUES(?,?,?,'{\"captureResponse\":false}',?)",
  )
    .bind(caseId, projectId, operationKey, at)
    .run();
  await env.DB.prepare(
    "INSERT INTO repository_check_requests(id,project_id,snapshot_json,runner_id,created_at) VALUES(?,?,?,?,?)",
  )
    .bind(
      "100-1",
      projectId,
      JSON.stringify({ cases: [{ id: caseId, operationKey, captureResponse: false }] }),
      "100-1",
      at,
    )
    .run();
  const initialEvents = JSON.stringify([
    { phase: "test", status: "RUNNING", message: "Testing", at },
  ]);
  await env.DB.prepare(
    "INSERT INTO repository_jobs(id,project_id,commit_sha,source,phase,status,events_json,updated_at) VALUES('100-1',?,?,'github','test','RUNNING',?,?)",
  )
    .bind(projectId, "a".repeat(40), initialEvents, at)
    .run();
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: ORIGIN,
    nbf: Math.floor(Date.now() / 1000) - 10,
    exp: Math.floor(Date.now() / 1000) + 300,
    runner_environment: "github-hosted",
    event_name: "push",
    repository_id: "99",
    repository_owner_id: "7302",
    ref: "refs/heads/main",
    workflow_ref: "report-race-owner/app/.github/workflows/traceyard.yml@refs/heads/main",
    sha: "a".repeat(40),
    run_id: "100",
    run_attempt: "1",
  };
  const encode = (value: unknown) =>
    base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = encode({ alg: "RS256", kid: "race-key" }) + "." + encode(claims);
  const token =
    unsigned +
    "." +
    base64UrlEncode(
      new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          pair.privateKey,
          new TextEncoder().encode(unsigned),
        ),
      ),
    );
  const barrier = gateBatchDatabase(env.DB);
  const app = createApp({ githubFetch: fetcher });
  const result = {
    caseId,
    name: "Health check",
    operationKey,
    traceId: "c".repeat(32),
    status: "SUCCEEDED",
    durationMs: 15,
    responseStatus: 200,
    checks: [{ name: "HTTP status is 200", passed: true }],
  };
  const responsePromise = Promise.resolve(
    app.fetch(
      new Request(ORIGIN + "/api/v1/repository-runs", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({
          id: "100-1",
          sha: "a".repeat(40),
          phase: "test",
          status: "SUCCEEDED",
          message: "Runner report",
          testResults: [result],
        }),
      }),
      { ...env, DB: barrier.db, PUBLIC_APP_ORIGIN: ORIGIN },
      createExecutionContext(),
    ),
  );
  const gateOrResponse = await Promise.race([
    barrier.reached.then(() => null),
    responsePromise.then(async (response) => ({
      status: response.status,
      body: await response.text(),
    })),
  ]);
  if (gateOrResponse)
    throw new Error(
      "Report route returned before the gated CAS: " + JSON.stringify(gateOrResponse),
    );
  await syncRepositoryChecks(
    env,
    projectId,
    async () => ({
      id: 100,
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
      head_sha: "a".repeat(40),
      head_branch: "main",
      path: ".github/workflows/traceyard.yml",
      repository: { id: 99 },
    }),
    "100-1",
  );
  barrier.release();
  const response = await responsePromise;
  expect(response.status).toBe(409);
  expect(
    await env.DB.prepare(
      "SELECT status,phase FROM repository_jobs WHERE project_id=? AND id='100-1'",
    )
      .bind(projectId)
      .first(),
  ).toEqual({ status: "FAILED", phase: "complete" });
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM repository_test_results WHERE project_id=? AND check_id='100-1'",
    )
      .bind(projectId)
      .first(),
  ).toEqual({ count: 0 });
});
