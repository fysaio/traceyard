import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { getOrCreateGitHubIdentity, createUserSession } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { sha256Base64Url } from "../../worker/lib/crypto";
import { apiFetch, createSession, ORIGIN } from "./helpers";
async function account(id = 950) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
      id,
      login: `agent-${id}`,
      name: "Owner",
      avatarUrl: null,
    }),
    session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: (await createSession()).cookie + "; ty_auth_session=" + session.token,
    projectId: (await getDefaultProjectId(env.DB, user.id))!,
  };
}
async function connect(scope = "investigations:read investigations:run", accountOnly = false) {
  const a = await account(),
    verifier = "v".repeat(64),
    redirect = "https://agent.example/callback";
  const registration = await apiFetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Fixture coding agent",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(registration.status).toBe(201);
  const client = (await registration.json()) as { client_id: string };
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: await sha256Base64Url(verifier),
    state: "retained-state",
    scope,
    resource: ORIGIN + "/mcp",
  });
  const authorize = await apiFetch("/oauth/authorize?" + query, { headers: { cookie: a.cookie } }),
    html = await authorize.text(),
    consent = /name="consent" value="([^"]+)"/.exec(html)?.[1];
  expect(consent).toBeTruthy();
  const approved = await apiFetch("/oauth/authorize", {
    method: "POST",
    redirect: "manual",
    headers: { cookie: a.cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      consent: consent!,
      ...(accountOnly ? {} : { project: a.projectId }),
      decision: "approve",
    }).toString(),
  });
  expect(approved.status).toBe(302);
  const returned = new URL(approved.headers.get("location")!);
  expect(returned.searchParams.get("state")).toBe("retained-state");
  const fields = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_verifier: verifier,
    code: returned.searchParams.get("code")!,
    resource: ORIGIN + "/mcp",
  });
  const wrong = new URLSearchParams(fields);
  wrong.set("code_verifier", "w".repeat(64));
  expect(
    (
      await apiFetch("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: wrong.toString(),
      })
    ).status,
  ).toBe(400);
  const token = await apiFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: fields.toString(),
  });
  expect(token.status).toBe(200);
  return {
    ...a,
    clientId: client.client_id,
    fields,
    token: (await token.json()) as { access_token: string; refresh_token: string },
  };
}
function client(token: string) {
  const c = new Client({ name: "traceyard-acceptance", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ORIGIN + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
    fetch: async (input, init) => SELF.fetch(String(input), init as RequestInit),
  });
  return { c, transport };
}
describe("authenticated remote MCP", () => {
  it("connects without granting projects and enforces explicit, revocable project access", async () => {
    const a = await connect(undefined, true);
    const other = await account(965);
    const remote = client(a.token.access_token);
    await remote.c.connect(remote.transport);
    try {
      const capabilities = await remote.c.callTool({
        name: "inspect",
        arguments: { section: "capabilities" },
      });
      expect(capabilities.structuredContent).toMatchObject({
        status: "PROJECT_ACCESS_REQUIRED",
        items: [],
      });
      const url = new URL((capabilities.structuredContent as { browserUrl: string }).browserUrl);
      const grant = url.searchParams.get("connection")!;
      const investigate = (projectId?: string) =>
        remote.c.callTool({
          name: "investigate",
          arguments: { projectId, question: "Inspect authorized project source" },
        });
      const manage = (decision: string, project: string, cookie = a.cookie, origin = ORIGIN) =>
        apiFetch("/oauth/connections", {
          method: "POST",
          redirect: "manual",
          headers: { cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ decision, project, connection: grant }).toString(),
        });
      expect((await investigate(a.projectId)).isError).toBe(true);
      expect((await manage("allow", a.projectId, a.cookie, "https://foreign.example")).status).toBe(
        403,
      );
      await manage("allow", other.projectId);
      await manage("allow", other.projectId, other.cookie);
      expect((await investigate(other.projectId)).isError).toBe(true);
      expect((await manage("allow", a.projectId)).status).toBe(303);
      expect((await investigate(a.projectId)).isError).not.toBe(true);
      expect((await investigate(other.projectId)).isError).toBe(true);
      const second = await apiFetch("/api/projects", {
        method: "POST",
        headers: { cookie: a.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Another approved project" }),
      });
      expect(second.status).toBe(201);
      const project = ((await second.json()) as { data: { id: string } }).data;
      await manage("allow", project.id);
      expect((await investigate()).structuredContent).toMatchObject({
        status: "PROJECT_SELECTION_REQUIRED",
      });
      expect((await investigate(project.id)).isError).not.toBe(true);
      await manage("remove", a.projectId);
      expect((await investigate(a.projectId)).isError).toBe(true);
      expect((await investigate(project.id)).isError).not.toBe(true);
    } finally {
      await remote.c.close();
    }
  });

  it("keeps authenticated GET open while POST tools and reconnect remain usable", async () => {
    const a = await connect();
    const headers = {
      Authorization: "Bearer " + a.token.access_token,
      Accept: "text/event-stream",
    };
    const stream = await apiFetch("/mcp", { headers });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.headers.get("cache-control")).toContain("no-transform");
    const reader = stream.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain(": connected");
    try {
      const errors: Error[] = [];
      const remote = client(a.token.access_token);
      remote.c.onerror = (error) => errors.push(error);
      try {
        await remote.c.connect(remote.transport);
        expect((await remote.c.listTools()).tools).toHaveLength(10);
        const finding = await remote.c.callTool({
          name: "investigate",
          arguments: {
            question: "Inspect streaming transport evidence",
            mode: "analyze",
            outputChars: 1000,
          },
        });
        expect(finding.isError).not.toBe(true);
        expect((await remote.c.listTools()).tools).toHaveLength(10);
        expect(errors).toEqual([]);
      } finally {
        await remote.c.close();
      }
    } finally {
      await reader.cancel();
    }
    // A fresh stream works after disconnect; there is no per-process session.
    const reopened = await apiFetch("/mcp", { headers });
    expect(reopened.status).toBe(200);
    await reopened.body!.cancel();
    expect(
      (await apiFetch("/mcp", { headers: { ...headers, Origin: "https://attacker.example" } }))
        .status,
    ).toBe(403);
    expect(
      (
        await apiFetch("/mcp", {
          headers: { Authorization: headers.Authorization, Accept: "application/json" },
        })
      ).status,
    ).toBe(406);
    const deleted = await apiFetch("/mcp", { method: "DELETE", headers });
    expect(deleted.status).toBe(405);
    expect(deleted.headers.get("allow")).toBe("GET, POST, OPTIONS");
    expect((await apiFetch("/mcp", { headers: { Accept: "text/event-stream" } })).status).toBe(401);
  });
  it("keeps consent browser-compatible while rejecting untrusted origins and invalid projects", async () => {
    const a = await account(953),
      other = await account(954);
    const callback = "https://antigravity.google/oauth-callback";
    const registration = await apiFetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Google Antigravity", redirect_uris: [callback] }),
    });
    expect(registration.status).toBe(201);
    const client = (await registration.json()) as { client_id: string };
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: callback,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: await sha256Base64Url("v".repeat(64)),
    });
    const response = await apiFetch("/oauth/authorize?" + query, { headers: { cookie: a.cookie } });
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://antigravity.google;",
    );
    const html = await response.text();
    expect(html).not.toContain('name="project"');
    const consent = /name="consent" value="([^"]+)"/.exec(html)![1]!;
    const fields = new URLSearchParams({ consent, project: a.projectId, decision: "approve" });
    const post = (origin: string, body = fields) =>
      apiFetch("/oauth/authorize", {
        method: "POST",
        redirect: "manual",
        headers: { origin, cookie: a.cookie, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
    for (const origin of ["null", "https://attacker.example"]) {
      const rejected = await post(origin);
      expect(rejected.status).toBe(403);
      expect(rejected.headers.get("content-type")).toContain("text/html");
      expect(await rejected.text()).toContain("Your agent is not connected yet");
    }
    const wrongProject = new URLSearchParams(fields);
    wrongProject.set("project", other.projectId);
    expect((await post(ORIGIN, wrongProject)).status).toBe(403);
    const approved = await post(ORIGIN);
    expect(approved.status).toBe(302);
    expect(approved.headers.get("referrer-policy")).toBe("no-referrer");
    expect(approved.headers.get("content-security-policy")).toContain("form-action 'self';");
    expect(new URL(approved.headers.get("location")!).origin).toBe("https://antigravity.google");
  });
  it("uses the SDK's OAuth discovery and registration flow without a pasted server key", async () => {
    const a = await account();
    let information: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>,
      tokens: Awaited<ReturnType<OAuthClientProvider["tokens"]>>,
      verifier = "",
      code = "";
    const provider: OAuthClientProvider = {
      redirectUrl: "https://agent.example/callback",
      clientMetadata: {
        client_name: "SDK agent",
        redirect_uris: ["https://agent.example/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "investigations:read investigations:run",
      },
      clientInformation: () => information,
      saveClientInformation: (value) => {
        information = value;
      },
      tokens: () => tokens,
      saveTokens: (value) => {
        tokens = value;
      },
      saveCodeVerifier: (value) => {
        verifier = value;
      },
      codeVerifier: () => verifier,
      state: () => "sdk-state",
      redirectToAuthorization: async (url) => {
        const response = await apiFetch(url.pathname + url.search, {
            headers: { cookie: a.cookie },
          }),
          html = await response.text(),
          consent = /name="consent" value="([^"]+)"/.exec(html)![1]!;
        const approved = await apiFetch("/oauth/authorize", {
          method: "POST",
          redirect: "manual",
          headers: { cookie: a.cookie, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            consent,
            project: a.projectId,
            decision: "approve",
          }).toString(),
        });
        code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
      },
    };
    const options = {
      authProvider: provider,
      fetch: async (input: string | URL | Request, init?: RequestInit) =>
        SELF.fetch(String(input), init),
    };
    const transport = new StreamableHTTPClientTransport(new URL(ORIGIN + "/mcp"), options),
      initial = new Client({ name: "oauth-client", version: "1" });
    await expect(initial.connect(transport)).rejects.toThrow();
    expect(code).not.toBe("");
    await transport.finishAuth(code);
    expect(tokens?.access_token).toMatch(/^tym_/);
    await initial.close();
    const connected = new Client({ name: "oauth-client", version: "1" });
    await connected.connect(new StreamableHTTPClientTransport(new URL(ORIGIN + "/mcp"), options));
    expect((await connected.listTools()).tools).toHaveLength(10);
    await connected.close();
  });
  it("completes real SDK negotiation, tool discovery and a retained investigation across reconnect", async () => {
    const a = await connect(),
      first = client(a.token.access_token);
    await first.c.connect(first.transport);
    const tools = await first.c.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      "investigate",
      "inspect",
      "verify",
      "assurance_context",
      "query_system_graph",
      "get_contracts",
      "assess_change",
      "get_assessment",
      "propose_contract",
      "request_validation",
    ]);
    const response = await first.c.callTool({
      name: "investigate",
      arguments: { question: "Inspect available source", outputChars: 1000 },
    });
    expect(response.isError).not.toBe(true);
    const data = response.structuredContent as { investigationId: string; status: string };
    expect(data.investigationId).toMatch(/^inv_/);
    expect(JSON.stringify(response).length).toBeLessThan(1200);
    await first.c.close();
    const next = client(a.token.access_token);
    await next.c.connect(next.transport);
    const retained = await next.c.callTool({
      name: "inspect",
      arguments: { investigationId: data.investigationId, section: "status" },
    });
    expect((retained.structuredContent as { investigationId: string }).investigationId).toBe(
      data.investigationId,
    );
    expect((retained.structuredContent as { statusMeaning: string }).statusMeaning).toContain(
      "EVIDENCE_READY does not itself establish",
    );
    await next.c.close();
  });
  it("qualifies EVIDENCE_READY in recent investigation items", async () => {
    const a = await connect();
    const remote = client(a.token.access_token);
    await remote.c.connect(remote.transport);
    try {
      const created = await remote.c.callTool({
        name: "investigate",
        arguments: { question: "Inspect available source" },
      });
      expect(created.isError).not.toBe(true);
      const investigationId = (created.structuredContent as { investigationId: string })
        .investigationId;
      const recent = await remote.c.callTool({
        name: "inspect",
        arguments: { section: "recent" },
      });
      expect(recent.isError).not.toBe(true);
      const packet = recent.structuredContent as {
        status: string;
        items: { id: string; status: string; statusMeaning: string }[];
      };
      expect(packet.status).toBe("AVAILABLE");
      const evidenceItems = packet.items.filter((item) => item.status === "EVIDENCE_READY");
      expect(evidenceItems.length).toBeGreaterThan(0);
      const item = packet.items.find((candidate) => candidate.id === investigationId);
      expect(item?.status).toBe("EVIDENCE_READY");
      for (const evidenceItem of evidenceItems)
        expect(evidenceItem.statusMeaning).toContain("EVIDENCE_READY does not itself establish");
      expect(item?.statusMeaning).toContain(
        "the question was answered, code was executed, or a change was verified",
      );
      const content = recent.content as { type: string; text: string }[];
      const wire = JSON.parse(content[0]!.text) as typeof packet;
      expect(
        wire.items.find((candidate) => candidate.id === investigationId)?.statusMeaning,
      ).toBe(item?.statusMeaning);
    } finally {
      await remote.c.close();
    }
  });
  it("preserves EVIDENCE_READY and BLOCKED assurance semantics under tight MCP budgets", async () => {
    const a = await connect();
    const remote = client(a.token.access_token);
    await remote.c.connect(remote.transport);
    const assertAssurance = (
      response: Awaited<ReturnType<typeof remote.c.callTool>>,
      status: string,
      meaning: string,
    ) => {
      expect(response.isError).not.toBe(true);
      const packet = response.structuredContent as {
        status: string;
        statusMeaning: string;
        omitted: boolean;
        limitationsTruncated?: boolean;
      };
      expect(packet.status).toBe(status);
      expect(packet.statusMeaning).toContain(meaning);
      const content = response.content as { type: string; text: string }[];
      const wire = JSON.parse(content[0]!.text) as {
        status: string;
        statusMeaning: string;
        limitations?: string[];
        limitationsTruncated?: boolean;
      };
      expect(wire.status).toBe(status);
      expect(wire.statusMeaning).toBe(packet.statusMeaning);
      expect(JSON.stringify(wire).length * 2 + 200).toBeLessThanOrEqual(1000);
      return { packet, wire };
    };
    try {
      const source = await remote.c.callTool({
        name: "investigate",
        arguments: {
          question: "Inspect source analysis under a tight budget",
          mode: "analyze",
          outputChars: 1000,
        },
      });
      assertAssurance(source, "EVIDENCE_READY", "EVIDENCE_READY does not itself establish");
      const investigationId = (source.structuredContent as { investigationId: string })
        .investigationId;
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO repository_jobs(id,project_id,commit_sha,source,phase,status,events_json,updated_at) VALUES('mcp-check',?,?,'local','test','FAILED',?,?)",
        ).bind(
          a.projectId,
          "a".repeat(40),
          JSON.stringify([{ message: "Assertion failed" }]),
          now,
        ),
        env.DB.prepare(
          "INSERT INTO trace_spans(project_id,trace_id,span_id,name,kind,status,started_at,attributes_json,error_json,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).bind(
          a.projectId,
          "mcp-trace",
          "mcp-span",
          "request",
          "server",
          "FAILED",
          now,
          "{}",
          "boom",
          now,
        ),
      ]);
      const check = await remote.c.callTool({
        name: "investigate",
        arguments: {
          question: "Inspect check analysis under a tight budget",
          mode: "analyze",
          target: { kind: "check", ref: "mcp-check" },
          outputChars: 1000,
        },
      });
      assertAssurance(check, "EVIDENCE_READY", "EVIDENCE_READY does not itself establish");
      const trace = await remote.c.callTool({
        name: "investigate",
        arguments: {
          question: "Inspect trace analysis under a tight budget",
          mode: "analyze",
          target: { kind: "trace", ref: "mcp-trace" },
          outputChars: 1000,
        },
      });
      assertAssurance(trace, "EVIDENCE_READY", "EVIDENCE_READY does not itself establish");
      const hugeLimitations = Array.from(
        { length: 5 },
        (_, i) => "Retained limitation " + (i + 1) + ": " + "detail ".repeat(30),
      );
      await env.DB.prepare(
        "UPDATE investigations SET status='EVIDENCE_READY',finding_json=? WHERE id=?",
      )
        .bind(
          JSON.stringify({
            summary:
              "Executed focused test failed (not repository-wide verification): " +
              "detail ".repeat(30),
            basis: "observed",
            limitations: hugeLimitations,
            nextAction: "Inspect the failure evidence.",
          }),
          investigationId,
        )
        .run();
      const executed = await remote.c.callTool({
        name: "inspect",
        arguments: { investigationId, section: "status", outputChars: 1000 },
      });
      const { packet: executedPacket, wire: executedWire } = assertAssurance(
        executed,
        "EVIDENCE_READY",
        "EVIDENCE_READY does not itself establish",
      );
      expect(executedPacket.omitted).toBe(true);
      expect(executedPacket.limitationsTruncated).toBe(true);
      expect(executedWire.limitationsTruncated).toBe(true);
      expect(executedWire.limitations?.length ?? 0).toBeLessThan(5);
      await env.DB.prepare("UPDATE investigations SET status='BLOCKED',finding_json=? WHERE id=?")
        .bind(
          JSON.stringify({
            summary:
              "Blocked focused test attempt; the selected test did not run: Runner prerequisites unavailable",
            basis: "observed",
            limitations: hugeLimitations,
            nextAction: "Resolve the prerequisite.",
          }),
          investigationId,
        )
        .run();
      const blocked = await remote.c.callTool({
        name: "inspect",
        arguments: { investigationId, section: "status", outputChars: 1000 },
      });
      const { packet: blockedPacket, wire: blockedWire } = assertAssurance(
        blocked,
        "BLOCKED",
        "BLOCKED means execution did not complete",
      );
      expect(blockedPacket.statusMeaning).not.toContain("EVIDENCE_READY");
      expect(blockedPacket.limitationsTruncated).toBe(true);
      expect(blockedWire.limitationsTruncated).toBe(true);
      expect(blockedWire.limitations?.length ?? 0).toBeLessThan(5);
    } finally {
      await remote.c.close();
    }
  });
  it("rejects authorization-code replay and rotates refresh tokens without widening scope", async () => {
    const a = await connect("investigations:read");
    const post = (fields: URLSearchParams) =>
      apiFetch("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: fields.toString(),
      });
    expect((await post(a.fields)).status).toBe(400);
    const bad = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: a.clientId,
      refresh_token: a.token.refresh_token,
      scope: "runs:recover",
    });
    expect((await post(bad)).status).toBe(400);
    const refresh = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: a.clientId,
      refresh_token: a.token.refresh_token,
    });
    const rotated = await post(refresh);
    expect(rotated.status).toBe(200);
    expect((await post(refresh)).status).toBe(400);
    const limited = client(a.token.access_token);
    await limited.c.connect(limited.transport);
    await expect(
      limited.c.callTool({
        name: "investigate",
        arguments: { question: "Run the test", mode: "execute" },
      }),
    ).rejects.toThrow();
    await limited.c.close();
  });
  it("enforces project isolation and makes connection revocation effective immediately", async () => {
    const a = await connect(),
      other = await account(951),
      remote = client(a.token.access_token);
    await remote.c.connect(remote.transport);
    const foreign = await apiFetch(`/api/projects/${other.projectId}/investigations`, {
      method: "POST",
      headers: { cookie: other.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Inspect private source" }),
    });
    const body = (await foreign.json()) as { data: { id: string } };
    const denied = await remote.c.callTool({
      name: "inspect",
      arguments: { investigationId: body.data.id },
    });
    expect(denied.isError).toBe(true);
    const deniedStatus = await remote.c.callTool({
      name: "inspect",
      arguments: { investigationId: body.data.id, section: "status" },
    });
    expect(deniedStatus.isError).toBe(true);
    expect(deniedStatus.structuredContent).toMatchObject({ code: "NOT_FOUND" });
    await remote.c.close();
    const grants = await apiFetch(`/api/projects/${a.projectId}/agent-connections`, {
      headers: { cookie: a.cookie },
    });
    const g = (await grants.json()) as { data: { items: { id: string }[] } };
    expect(
      (
        await apiFetch(
          `/api/projects/${a.projectId}/agent-connections/${g.data.items[0]!.id}/revoke`,
          { method: "POST", headers: { cookie: a.cookie } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await SELF.fetch(ORIGIN + "/mcp", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + a.token.access_token,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status,
    ).toBe(401);
  });
  it("accepts multi-callback public clients such as Perplexity's MCP client metadata", async () => {
    const redirectUris = [
      "https://www.perplexity.ai/rest/connections/oauth_callback",
      "https://www.perplexity.com/rest/connections/oauth_callback",
      "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
      "https://enterprise.perplexity.com/rest/connections/oauth_callback",
      "https://staging.perplexity.ai/rest/connections/oauth_callback",
      "https://staging.perplexity.com/rest/connections/oauth_callback",
      "https://testing.perplexity.ai/rest/connections/oauth_callback",
      "https://testing.perplexity.com/rest/connections/oauth_callback",
    ];
    const registration = await apiFetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: "https://www.perplexity.ai/.well-known/mcp-client.json",
        client_name: "Perplexity",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(registration.status).toBe(201);
    expect(await registration.json()).toMatchObject({
      client_name: "Perplexity",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
    });
  });
  it("publishes discovery metadata and rejects unregistered redirects and missing tokens", async () => {
    const metadata = await SELF.fetch(ORIGIN + "/.well-known/oauth-authorization-server");
    expect(
      ((await metadata.json()) as { code_challenge_methods_supported: string[] })
        .code_challenge_methods_supported,
    ).toEqual(["S256"]);
    const denied = await SELF.fetch(ORIGIN + "/mcp");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
    expect(
      (
        await apiFetch("/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["http://evil.example/callback"] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM mcp_grants").first<{ n: number }>())?.n,
    ).toBe(0);
  });
  it("preserves pending connection and repository context when linking to /repositories", async () => {
    const { cookie } = await account(951);
    await env.DB.prepare(
      "INSERT INTO oauth_clients(id,name,redirects_json,ip_hash,created_at) VALUES (?,?,?,?,?)",
    )
      .bind(
        "cli_nav",
        "Nav Agent",
        JSON.stringify(["http://127.0.0.1/cb"]),
        "ip",
        "2026-01-01T00:00:00Z",
      )
      .run();
    const grantId = "grant_" + "a".repeat(32);
    await env.DB.prepare(
      "INSERT INTO mcp_grants(id,owner_user_id,project_id,client_id,scopes_json,resource,created_at) SELECT ?,id,NULL,?,?,?,? FROM users WHERE login=?",
    )
      .bind(
        grantId,
        "cli_nav",
        JSON.stringify(["investigations:read"]),
        ORIGIN + "/mcp",
        "2026-01-01T00:00:00Z",
        "agent-951",
      )
      .run();
    const res = await SELF.fetch(
      `${ORIGIN}/oauth/connections?connection=${grantId}&repository=fysaio%2Fnew-repo`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      `/repositories?connection=${grantId}&amp;repository=fysaio%2Fnew-repo&amp;connect=1`,
    );
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM mcp_project_permissions").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
  });
});
