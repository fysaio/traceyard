import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { createApp } from "../../worker/api/app";
import { getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { ORIGIN } from "./helpers";

function gateRunsDatabase(db: D1Database, sqlFragment: string, parties: number) {
  let arrivals = 0;
  let signalReached!: () => void;
  let releaseGate!: () => void;
  const reached = new Promise<void>((resolve) => (signalReached = resolve));
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  const wrappedDb = new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes(sqlFragment)) return statement;
        let bound = statement;
        const wrappedStatement: D1PreparedStatement = new Proxy(statement, {
          get(_target, key) {
            if (key === "bind")
              return (...values: unknown[]) => {
                bound = statement.bind(...values);
                return wrappedStatement;
              };
            if (key === "run")
              return async (...values: Parameters<D1PreparedStatement["run"]>) => {
                arrivals++;
                if (arrivals >= parties) signalReached();
                await gate;
                return bound.run(...values);
              };
            const value = Reflect.get(bound, key, bound);
            return typeof value === "function" ? value.bind(bound) : value;
          },
        });
        return wrappedStatement;
      };
    },
  });
  return { db: wrappedDb, reached, release: releaseGate };
}

async function setup() {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id: 7303,
    login: "webhook-race-owner",
    name: "Webhook race owner",
    avatarUrl: null,
  });
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  const at = new Date(Date.now() - 20 * 60000).toISOString();
  await env.DB.prepare(
    "INSERT INTO github_installations(id,account_id,account_login,suspended,updated_at) VALUES(7,'7303','webhook-race-owner',0,?)",
  )
    .bind(at)
    .run();
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,updated_at) VALUES(?,99,7,'webhook-race-owner/app','main','READY',?)",
  )
    .bind(projectId, at)
    .run();
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("webhook-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const configured = { ...env, GITHUB_APP_WEBHOOK_SECRET: "webhook-secret" };
  const app = createApp();
  async function send(action: string, run: Record<string, unknown>, db: D1Database = env.DB) {
    const body = JSON.stringify({
      action,
      repository: { id: 99 },
      workflow_run: run,
    });
    const signature = Array.from(
      new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(body))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    return app.fetch(
      new Request(ORIGIN + "/api/github/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-hub-signature-256": "sha256=" + signature,
        },
        body,
      }),
      { ...configured, DB: db },
      createExecutionContext(),
    );
  }
  return { projectId, at, send };
}

const run = {
  id: 555,
  run_attempt: 1,
  path: ".github/workflows/traceyard.yml",
  head_branch: "main",
  head_sha: "a".repeat(40),
  head_repository: { id: 99 },
  conclusion: null as string | null,
};

it("deduplicates concurrent identical workflow-run deliveries at the job transition", async () => {
  const { projectId, send } = await setup();
  const barrier = gateRunsDatabase(env.DB, "INSERT INTO repository_jobs", 2);
  const first = send("in_progress", run, barrier.db);
  const second = send("in_progress", run, barrier.db);
  await barrier.reached;
  barrier.release();
  const responses = await Promise.all([first, second]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  const job = await env.DB.prepare(
    "SELECT status,events_json FROM repository_jobs WHERE project_id=? AND id='555-1'",
  )
    .bind(projectId)
    .first<{ status: string; events_json: string }>();
  expect(job?.status).toBe("RUNNING");
  expect(JSON.parse(job!.events_json)).toHaveLength(1);
});

it("does not let a delayed in-progress webhook overwrite a completed workflow run", async () => {
  const { projectId, at, send } = await setup();
  const initialEvents = JSON.stringify([
    { phase: "test", status: "RUNNING", message: "Testing", at },
  ]);
  await env.DB.prepare(
    "INSERT INTO repository_jobs(id,project_id,commit_sha,source,phase,status,events_json,updated_at) VALUES('555-1',?,?,'github','test','RUNNING',?,?)",
  )
    .bind(projectId, "a".repeat(40), initialEvents, at)
    .run();
  const barrier = gateRunsDatabase(env.DB, "INSERT INTO repository_jobs", 1);
  const delayed = send("in_progress", run, barrier.db);
  await barrier.reached;
  const completed = await send("completed", { ...run, conclusion: "failure" });
  expect(completed.status).toBe(200);
  barrier.release();
  expect((await delayed).status).toBe(200);
  const job = await env.DB.prepare(
    "SELECT status,phase,events_json FROM repository_jobs WHERE project_id=? AND id='555-1'",
  )
    .bind(projectId)
    .first<{ status: string; phase: string; events_json: string }>();
  expect(job).toMatchObject({ status: "FAILED", phase: "complete" });
  const events = JSON.parse(job!.events_json) as { phase: string; status: string }[];
  expect(events.at(-1)).toMatchObject({ phase: "runner", status: "FAILED" });
  expect(events).toHaveLength(2);
});
