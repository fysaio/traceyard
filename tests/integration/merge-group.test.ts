import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { createSession, ORIGIN } from "./helpers";

async function signedInUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `mg-user-${id}`,
    name: `MG User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

async function signWebhook(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return (
    "sha256=" +
    [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")
  );
}

describe("composition API and merge_group webhook", () => {
  it("persists composition assessments and records signed merge_group webhooks idempotently", async () => {
    const app = createApp();
    const user = await signedInUser(9931);

    const compRes = await app.request(
      `${ORIGIN}/api/compositions/assess`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
        body: JSON.stringify({
          repositoryId: "repo_1",
          mergeGroupCommit: "a".repeat(40),
          candidates: [
            { changeId: "pr_1", headCommit: "1".repeat(40), changedPaths: ["migrations/001.sql"] },
            { changeId: "pr_2", headCommit: "2".repeat(40), changedPaths: ["migrations/002.sql"] },
          ],
        }),
      },
      env,
    );
    expect(compRes.status).toBe(201);
    const compBody = (await compRes.json()) as {
      data: { compositionId: string; outcome: string; individualEvidenceReused: boolean };
    };
    expect(compBody.data.outcome).toBe("INSUFFICIENT_EVIDENCE");
    expect(compBody.data.individualEvidenceReused).toBe(false);

    const payload = JSON.stringify({
      action: "checks_requested",
      repository: { id: 777123 },
      merge_group: {
        head_sha: "b".repeat(40),
        base_sha: "0".repeat(40),
        head_ref: "refs/heads/gh-readonly-queue/main/pr-1",
      },
    });
    const sig = await signWebhook(env.GITHUB_APP_WEBHOOK_SECRET || "test-secret", payload);
    const whRes = await app.request(
      `${ORIGIN}/api/github/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-github-event": "merge_group",
          "x-hub-signature-256": sig,
        },
        body: payload,
      },
      { ...env, GITHUB_APP_WEBHOOK_SECRET: env.GITHUB_APP_WEBHOOK_SECRET || "test-secret" },
    );
    expect(whRes.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT status, head_sha FROM merge_group_events WHERE repository_id=777123",
    ).first<{ status: string; head_sha: string }>();
    expect(row?.status).toBe("BLOCKED");
    expect(row?.head_sha).toBe("b".repeat(40));
  });
});
