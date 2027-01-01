import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SELF } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sha256Base64Url } from "../../worker/lib/crypto";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { createOwnedProject } from "../../worker/persistence/projects";
import { apiFetch, createSession, ORIGIN } from "./helpers";

describe("hosted OAuth & repository authorization handoff", () => {
  const workerFetch = async (input: string | URL | Request, init?: RequestInit) =>
    SELF.fetch(String(input), init);

  async function setupAccount(githubId: number) {
    const user = await getOrCreateGitHubIdentity(workerEnv.DB, {
      id: githubId,
      login: `handoff-${githubId}`,
      name: "Handoff User",
      avatarUrl: null,
    });
    const session = await createUserSession(workerEnv.DB, user.id, new Request(ORIGIN));
    const cookie = (await createSession()).cookie + "; ty_auth_session=" + session.token;
    return { user, cookie };
  }

  it("supports PKCE OAuth registration, repository-targeted /oauth/connections handoff, refresh, and revocation", async () => {
    const account = await setupAccount(982);
    const repoA = "handoff-owner/alpha-repo";
    const repoB = "handoff-owner/beta-repo";
    const projectA = await createOwnedProject(workerEnv.DB, account.user.id, repoA);
    const projectB = await createOwnedProject(workerEnv.DB, account.user.id, repoB);
    const now = new Date().toISOString();
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        "INSERT INTO github_installations(id,account_id,account_login,suspended,updated_at) VALUES(?,?,?,0,?)",
      ).bind(9821, "982", "handoff-982", now),
      workerEnv.DB.prepare(
        "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,updated_at) VALUES(?,?,?,?,?,'CONNECTED',?)",
      ).bind(projectA.id, 98201, 9821, repoA, "main", now),
      workerEnv.DB.prepare(
        "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,updated_at) VALUES(?,?,?,?,?,'CONNECTED',?)",
      ).bind(projectB.id, 98202, 9821, repoB, "main", now),
    ]);

    const verifier = "v".repeat(64);
    const redirectUri = "http://127.0.0.1:43123/callback";
    const reg = await apiFetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Traceyard (claude)",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };

    const authQuery = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: await sha256Base64Url(verifier),
      state: "cli-state-123",
      scope: "investigations:read investigations:run",
      resource: `${ORIGIN}/mcp`,
    });
    const authGet = await apiFetch(`/oauth/authorize?${authQuery}`, {
      headers: { cookie: account.cookie },
    });
    expect(authGet.status).toBe(200);
    const consent = /name="consent" value="([^"]+)"/.exec(await authGet.text())?.[1];
    expect(consent).toBeTruthy();

    const authPost = await apiFetch("/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      headers: { cookie: account.cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ consent: consent!, decision: "approve" }).toString(),
    });
    expect(authPost.status).toBe(302);
    const callback = new URL(authPost.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("cli-state-123");
    expect(callback.searchParams.get("iss")).toBe(ORIGIN);

    const tokenRes = await apiFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        code: callback.searchParams.get("code")!,
        resource: `${ORIGIN}/mcp`,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };

    // Before project approval, MCP capabilities returns PROJECT_ACCESS_REQUIRED
    const client1 = new Client({ name: "cli-test", version: "1.0.0" });
    await client1.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
        fetch: workerFetch,
      }),
    );
    let browserUrl: string;
    try {
      const cap = await client1.callTool({
        name: "inspect",
        arguments: { section: "capabilities" },
      });
      expect(cap.structuredContent).toMatchObject({ status: "PROJECT_ACCESS_REQUIRED" });
      browserUrl = (cap.structuredContent as { browserUrl: string }).browserUrl;
    } finally {
      await client1.close();
    }

    // /oauth/connections?connection=...&repository=handoff-owner/beta-repo highlights beta-repo first
    const connUrl = new URL(browserUrl);
    connUrl.searchParams.set("repository", repoB);
    const connPage = await apiFetch(connUrl.pathname + connUrl.search, {
      headers: { cookie: account.cookie },
    });
    expect(connPage.status).toBe(200);
    const connHtml = await connPage.text();
    expect(connHtml).toContain(`${repoB}</strong> (Requested)`);
    expect(connHtml.indexOf(repoB)).toBeLessThan(connHtml.indexOf(repoA));

    // Also test banner when a requested repository is not connected yet
    const missingUrl = new URL(browserUrl);
    missingUrl.searchParams.set("repository", "handoff-owner/unconnected-repo");
    const missingPage = await apiFetch(missingUrl.pathname + missingUrl.search, {
      headers: { cookie: account.cookie },
    });
    expect(await missingPage.text()).toContain("handoff-owner/unconnected-repo</strong> is not connected");

    // Approve projectB
    const grantId = connUrl.searchParams.get("connection")!;
    const allowRes = await apiFetch("/oauth/connections", {
      method: "POST",
      redirect: "manual",
      headers: { cookie: account.cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        connection: grantId,
        project: projectB.id,
        decision: "allow",
      }).toString(),
    });
    expect(allowRes.status).toBe(303);

    // Refresh token rotation works
    const refreshRes = await apiFetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokens.refresh_token,
        resource: `${ORIGIN}/mcp`,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as { access_token: string };

    // With rotated token, capabilities reports AVAILABLE for projectB
    const client2 = new Client({ name: "cli-test", version: "1.0.0" });
    await client2.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${rotated.access_token}` } },
        fetch: workerFetch,
      }),
    );
    try {
      const cap2 = await client2.callTool({
        name: "inspect",
        arguments: { section: "capabilities" },
      });
      expect(cap2.structuredContent).toMatchObject({
        status: "AVAILABLE",
        projectId: projectB.id,
        repository: repoB,
      });
    } finally {
      await client2.close();
    }

    // Revoke token via /oauth/revoke
    const revokeRes = await apiFetch("/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: rotated.access_token,
        client_id: clientId,
      }).toString(),
    });
    expect(revokeRes.status).toBe(200);

    // Revoked token is rejected with 401
    const afterRevoke = await apiFetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rotated.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(afterRevoke.status).toBe(401);
  });
});
