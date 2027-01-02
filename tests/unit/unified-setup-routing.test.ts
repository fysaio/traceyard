import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it } from "vitest";
import {
  createPkcePair,
  getValidCredential,
  loginWithOAuth,
  revokeStoredAuth,
  startCallbackServer,
} from "../../packages/cli/src/auth.mjs";
import { createCredentialStore, summarizeCredential } from "../../packages/cli/src/credentials.mjs";
import {
  inspectGitRemotes,
  isCommitPushed,
  parseGitHubRemoteUrl,
} from "../../packages/cli/src/git.mjs";
import { createLocalServer } from "../../packages/cli/src/mcp.mjs";
import { routeOperation } from "../../packages/cli/src/routing.mjs";
import {
  detectAgents,
  diagnoseSetup,
  setupTraceyard,
  uninstallTraceyard,
} from "../../packages/cli/src/setup.mjs";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=Traceyard Test", "-c", "user.email=test@traceyard.example", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

describe("unified setup, auth, and execution routing", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
  });

  async function makeFixture() {
    const root = await mkdtemp(join(tmpdir(), "traceyard-unified-"));
    roots.push(root);
    const home = join(root, "home");
    const configDir = join(root, "config");
    await mkdir(home, { recursive: true });
    await mkdir(configDir, { recursive: true });
    const env: Record<string, string | undefined> = {
      HOME: home,
      TRACEYARD_CONFIG_DIR: configDir,
      TRACEYARD_CREDENTIAL_STORE: "file",
      TRACEYARD_NO_BROWSER: "1",
    };
    return { root, home, configDir, env };
  }

  it("detects single and multiple agents and configures all detected integrations idempotently", async () => {
    const { root, home, env } = await makeFixture();
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "AGENTS.md"), "# User instructions\n\nKeep this line.\n");
    git(repo, "init", "-q");
    expect(await detectAgents(env)).toEqual([]);

    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "echo" } } }, null, 2) +
        "\n",
    );
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      '# User comment\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "node"\nargs = ["other.js"]\n',
    );
    await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });

    const detected = await detectAgents(env);
    expect(detected).toEqual(["claude", "codex", "antigravity"]);

    const first = await setupTraceyard({
      agent: "auto",
      repo,
      hostedAuth: "skip",
      env,
    });
    expect(first.status).toBe("LOCAL_READY");
    expect(first.exitCode).toBe(0);
    expect(first.agents).toEqual(["claude", "codex", "antigravity"]);
    expect(first.local?.verified).toBe(true);
    expect(first.repositoryFilesModified).toBe(true);
    expect(first.projectIntegration?.status).toBe("INSTALLED");

    // Claude MCP & instructions preserved existing keys
    const claudeJson = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(claudeJson.theme).toBe("dark");
    expect(claudeJson.mcpServers.existing).toEqual({ command: "echo" });
    expect(claudeJson.mcpServers.traceyard).toEqual({
      command: "npx",
      args: ["-y", "traceyard", "mcp"],
    });
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain("Keep this line.");
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
    await expect(readFile(join(home, ".claude", "CLAUDE.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Codex TOML preserved comments and other servers
    const codexToml = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("# User comment");
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).toContain("[mcp_servers.traceyard]");

    // Antigravity MCP config
    const agMcp = JSON.parse(
      await readFile(join(home, ".gemini", "antigravity", "mcp_config.json"), "utf8"),
    );
    expect(agMcp.mcpServers.traceyard).toEqual({
      command: "npx",
      args: ["-y", "traceyard", "mcp"],
    });

    // Idempotent second run
    const second = await setupTraceyard({ agent: "auto", repo, hostedAuth: "skip", env });
    expect(second.results.every((r) => r.changed === false)).toBe(true);
    expect(second.projectIntegration?.status).toBe("ALREADY_INSTALLED");

    // Doctor reports healthy
    const doc = await diagnoseSetup({ repo, env });
    expect(doc.status).toBe("HEALTHY");
    expect(doc.exitCode).toBe(0);

    // Uninstall removes only Traceyard entries and preserves unrelated settings
    const removed = await uninstallTraceyard({ env, revokeHosted: false, repo });
    expect(removed.status).toBe("DISCONNECTED");
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toBe(
      "# User instructions\n\nKeep this line.\n",
    );
    await expect(
      readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8"),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    const claudeAfter = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
    expect(claudeAfter.mcpServers.existing).toEqual({ command: "echo" });
    expect(claudeAfter.mcpServers.traceyard).toBeUndefined();
    const codexAfter = await readFile(join(home, ".codex", "config.toml"), "utf8");
    expect(codexAfter).toContain("[mcp_servers.other]");
    expect(codexAfter).not.toContain("[mcp_servers.traceyard]");
  }, 15_000);

  it("refuses to overwrite malformed existing MCP JSON config", async () => {
    const { root, home, env } = await makeFixture();
    const repo = join(root, "malformed-repo");
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude.json"), "{ invalid json !!!");

    const res = await setupTraceyard({ agent: "claude", repo, hostedAuth: "skip", env });
    expect(res.status).toBe("ERROR");
    expect(res.exitCode).toBe(1);
    expect(res.results[0]!.error).toMatch(/not valid JSON/);
    expect(await readFile(join(home, ".claude.json"), "utf8")).toBe("{ invalid json !!!");
  });

  it("stores credentials with 0600 permissions, refreshes expired tokens, and revokes cleanly", async () => {
    const { configDir, env } = await makeFixture();
    const origin = "https://traceyard.test";
    const store = createCredentialStore({ env });

    await store.set(origin, {
      clientId: "client_123",
      accessToken: "tym_old",
      refreshToken: "tyf_old",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    if (process.platform !== "win32") {
      const mode = (await stat(join(configDir, "credentials.json"))).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const summary = summarizeCredential(await store.get(origin));
    expect(summary.authenticated).toBe(true);
    expect(summary.expired).toBe(true);
    expect(JSON.stringify(summary)).not.toContain("tym_old");

    const fetcher = (async (url, init) => {
      if (String(url).endsWith("/oauth/token")) {
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("tyf_old");
        return new Response(
          JSON.stringify({
            access_token: "tym_new",
            refresh_token: "tyf_new",
            expires_in: 3600,
            scope: "investigations:read investigations:run",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/oauth/revoke")) {
        return new Response("{}", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const valid = await getValidCredential({ origin, env, store, fetcher });
    expect(valid?.accessToken).toBe("tym_new");
    expect(valid?.refreshToken).toBe("tyf_new");

    const revoked = await revokeStoredAuth({ origin, env, store, fetcher });
    expect(revoked.remoteRevoked).toBe(true);
    expect(await store.get(origin)).toBeNull();
  });

  it("enforces PKCE S256, state verification, and timeout in the loopback OAuth callback", async () => {
    const { verifier, challenge, state } = createPkcePair();
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));

    // State mismatch rejection
    const cb1 = await startCallbackServer({
      expectedState: state,
      expectedIssuer: "https://traceyard.test",
      timeoutMs: 5000,
    });
    const wait1 = expect(cb1.waitForCallback()).rejects.toMatchObject({
      code: "OAUTH_STATE_MISMATCH",
    });
    const badRes = await fetch(`${cb1.redirectUri}?code=abc&state=wrong-state`);
    expect(badRes.status).toBe(400);
    await wait1;

    // Timeout
    const cb2 = await startCallbackServer({
      expectedState: state,
      expectedIssuer: "https://traceyard.test",
      timeoutMs: 40,
    });
    await expect(cb2.waitForCallback()).rejects.toMatchObject({ code: "OAUTH_TIMEOUT" });

    // Full mock OAuth login flow
    const { env } = await makeFixture();
    const store = createCredentialStore({ env });
    let capturedAuthUrl = "";
    const mockFetcher = (async (url, init) => {
      if (String(url).endsWith("/oauth/register")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        expect(body.token_endpoint_auth_method).toBe("none");
        return new Response(JSON.stringify({ client_id: "client_test_1" }), { status: 201 });
      }
      if (String(url).endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "tym_live_token",
            refresh_token: "tyf_live_refresh",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const creds = await loginWithOAuth({
      origin: "https://traceyard.test",
      env,
      store,
      fetcher: mockFetcher,
      openBrowser: false,
      timeoutMs: 5000,
      onAuthorizationUrl: ({ url }) => {
        capturedAuthUrl = url;
        const parsed = new URL(url);
        const cb = new URL(parsed.searchParams.get("redirect_uri")!);
        cb.searchParams.set("code", "auth_code_123");
        cb.searchParams.set("state", parsed.searchParams.get("state")!);
        cb.searchParams.set("iss", "https://traceyard.test");
        void fetch(cb.toString());
      },
    });
    expect(capturedAuthUrl).toContain("code_challenge_method=S256");
    expect(creds.accessToken).toBe("tym_live_token");
  });

  it("handles single, ambiguous, non-GitHub remotes and unpushed commits safely", async () => {
    expect(parseGitHubRemoteUrl("https://github.com/fysaio/traceyard.git")).toBe(
      "fysaio/traceyard",
    );
    expect(parseGitHubRemoteUrl("git@github.com:fysaio/traceyard.git")).toBe("fysaio/traceyard");
    expect(parseGitHubRemoteUrl("https://gitlab.com/org/repo.git")).toBeNull();

    const { root, env } = await makeFixture();
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "a.txt"), "hello\n");
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    const head = git(repo, "rev-parse", "HEAD");

    // Non-GitHub remote
    git(repo, "remote", "add", "origin", "https://gitlab.com/org/repo.git");
    const nonGh = await inspectGitRemotes(repo);
    expect(nonGh.nonGitHubOnly).toBe(true);
    expect(nonGh.selectedRepository).toBeNull();

    const nonGhRoute = await routeOperation({
      operation: "investigate",
      cwd: repo,
      env,
      origin: "https://traceyard.test",
    });
    expect(nonGhRoute.allowed).toBe(false);
    expect(nonGhRoute.status).toBe("NON_GITHUB_REPOSITORY");

    // Ambiguous remotes (fork + upstream)
    git(repo, "remote", "set-url", "origin", "git@github.com:forkuser/traceyard.git");
    git(repo, "remote", "add", "upstream", "https://github.com/fysaio/traceyard.git");
    const ambig = await inspectGitRemotes(repo);
    expect(ambig.ambiguous).toBe(true);
    expect(ambig.selectedRepository).toBeNull();
    expect(ambig.githubRepositories).toEqual(["forkuser/traceyard", "fysaio/traceyard"]);

    const ambigRoute = await routeOperation({
      operation: "investigate",
      cwd: repo,
      env,
      origin: "https://traceyard.test",
    });
    expect(ambigRoute.allowed).toBe(false);
    expect(ambigRoute.status).toBe("AMBIGUOUS_REPOSITORY");

    // Local operations still work without auth or GitHub
    const localRoute = await routeOperation({
      operation: "check",
      cwd: repo,
      env,
      origin: "https://traceyard.test",
    });
    expect(localRoute.allowed).toBe(true);
    expect(localRoute.runtime).toBe("local");
    expect(localRoute.trustLevel).toBe("LOCAL_PROVISIONAL");

    // Unpushed commit check
    const pushStatus = await isCommitPushed(repo, head);
    expect(pushStatus.pushed).toBe(false);
  });

  it("never downgrades hosted operations and enforces working-tree isolation", async () => {
    const { root, env } = await makeFixture();
    const repo = join(root, "repo-isolated");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "iso", private: true }));
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "remote", "add", "origin", "https://github.com/fysaio/demo.git");

    // Unauthenticated hosted route -> HOSTED_AUTH_REQUIRED (never local)
    const unauth = await routeOperation({
      operation: "investigate",
      cwd: repo,
      env,
      origin: "https://traceyard.test",
    });
    expect(unauth.allowed).toBe(false);
    expect(unauth.status).toBe("HOSTED_AUTH_REQUIRED");

    // Working-tree hosted request -> UNCOMMITTED_CHANGES_NOT_UPLOADED
    const wt = await routeOperation({
      operation: "investigate",
      workingTree: true,
      cwd: repo,
      env,
      origin: "https://traceyard.test",
    });
    expect(wt.allowed).toBe(false);
    expect(wt.status).toBe("UNCOMMITTED_CHANGES_NOT_UPLOADED");

    // Unified MCP server discover & route
    const server = createLocalServer({ repo, env, origin: "https://traceyard.test" });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "unified-test", version: "1.0.0" });
    await client.connect(clientSide);
    try {
      const discovered = await client.callTool({ name: "discover", arguments: {} });
      expect(discovered.structuredContent).toMatchObject({
        status: "AVAILABLE",
        hosted: { status: "HOSTED_AUTH_REQUIRED", authenticated: false },
        repositoryContext: { githubRepository: "fysaio/demo" },
      });

      const routed = await client.callTool({
        name: "route",
        arguments: { operation: "investigate", mode: "execute" },
      });
      expect(routed.structuredContent).toMatchObject({
        status: "HOSTED_AUTH_REQUIRED",
        runtime: "hosted",
        allowed: false,
      });

      const inv = await client.callTool({
        name: "investigate",
        arguments: { question: "Check failure" },
      });
      expect(inv.isError).toBe(true);
      expect(inv.structuredContent).toMatchObject({ status: "HOSTED_AUTH_REQUIRED" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("completes full setup -> OAuth -> repo approval -> unified local/hosted MCP execution -> uninstall", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { WebStandardStreamableHTTPServerTransport } =
      await import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js");
    const { z } = await import("zod");

    const { root, home, env } = await makeFixture();
    await mkdir(join(home, ".claude"), { recursive: true });
    const repo = join(root, "e2e-repo");
    await mkdir(repo, { recursive: true });
    await writeFile(
      join(repo, "package.json"),
      JSON.stringify({ name: "e2e-demo", private: true }),
    );
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    const headSha = git(repo, "rev-parse", "HEAD");
    git(repo, "remote", "add", "origin", "https://github.com/fysaio/e2e-demo.git");
    // Simulate a pushed remote-tracking ref
    const bare = join(root, "remote.git");
    git(root, "init", "--bare", "-q", bare);
    git(repo, "remote", "add", "mirror", bare);
    git(repo, "push", "-q", "mirror", "HEAD:main");

    let repoApproved = false;
    let revoked = false;
    const hostedOrigin = "https://traceyard.test";

    const hostedFetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/oauth/register") {
        return new Response(JSON.stringify({ client_id: "client_e2e" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/oauth/token") {
        return new Response(
          JSON.stringify({
            access_token: "tym_e2e_access",
            refresh_token: "tyf_e2e_refresh",
            expires_in: 3600,
            scope: "investigations:read investigations:run",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/oauth/revoke") {
        revoked = true;
        return new Response("{}", { status: 200 });
      }
      if (url.pathname === "/mcp") {
        const authHeader = new Headers(init?.headers).get("authorization");
        if (revoked || authHeader !== "Bearer tym_e2e_access") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        const hostedServer = new McpServer({ name: "hosted-double", version: "1.0.0" });
        hostedServer.registerTool(
          "inspect",
          {
            description: "Hosted inspect",
            inputSchema: {
              section: z.string().optional(),
              projectId: z.string().optional(),
              outputChars: z.number().optional(),
            },
          },
          async (args) => {
            if (args.section === "capabilities") {
              const payload = repoApproved
                ? {
                    status: "AVAILABLE",
                    projectId: "prj_e2e_1",
                    repository: "fysaio/e2e-demo",
                    indexedCommit: headSha,
                    scopes: ["investigations:read", "investigations:run"],
                    summary: "Hosted ready",
                  }
                : {
                    status: "PROJECT_ACCESS_REQUIRED",
                    items: [],
                    browserUrl: `${hostedOrigin}/oauth/connections?connection=grant_e2e`,
                    summary: "Approve repository access.",
                  };
              return {
                isError: !repoApproved,
                content: [{ type: "text", text: JSON.stringify(payload) }],
                structuredContent: payload,
              };
            }
            const payload = { status: "AVAILABLE", summary: "ok" };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          },
        );
        hostedServer.registerTool(
          "investigate",
          {
            description: "Hosted investigate",
            inputSchema: {
              question: z.string(),
              mode: z.string().optional(),
              projectId: z.string().optional(),
              expectedRepository: z.string().optional(),
              commit: z.string().optional(),
              outputChars: z.number().optional(),
            },
          },
          async (args) => {
            const payload = {
              investigationId: "inv_e2e_1",
              status: "SUCCEEDED",
              summary: `Investigated ${args.question}`,
              projectId: args.projectId,
            };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          },
        );
        hostedServer.registerTool(
          "verify",
          {
            description: "Hosted verify",
            inputSchema: {
              investigationId: z.string(),
              commit: z.string(),
              projectId: z.string().optional(),
              outputChars: z.number().optional(),
            },
          },
          async (args) => {
            const payload = {
              status: "PASSED",
              summary: `Verified ${args.commit}`,
              claim: { source: "HOSTED_UNATTESTED", claim: "FOCUSED_PASS" },
            };
            return {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            };
          },
        );

        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await hostedServer.connect(transport);
        try {
          return await transport.handleRequest(new Request(url.toString(), init));
        } finally {
          await hostedServer.close();
        }
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const store = createCredentialStore({ env });
    const simulatedLogin = async (opts: Parameters<typeof loginWithOAuth>[0]) =>
      loginWithOAuth({
        ...opts,
        fetcher: hostedFetch,
        openBrowser: false,
        onAuthorizationUrl: ({ url }) => {
          const parsed = new URL(url);
          const cb = new URL(parsed.searchParams.get("redirect_uri")!);
          cb.searchParams.set("code", "e2e_code");
          cb.searchParams.set("state", parsed.searchParams.get("state")!);
          cb.searchParams.set("iss", hostedOrigin);
          void fetch(cb.toString());
        },
      });

    // 1. Setup before repo approval -> LOCAL_READY with browserUrl containing repository
    const step1 = await setupTraceyard({
      agent: "auto",
      repo,
      origin: hostedOrigin,
      env,
      store,
      fetcher: hostedFetch,
      loginFn: simulatedLogin,
    });
    expect(step1.status).toBe("LOCAL_READY");
    expect(step1.hosted?.authenticated).toBe(true);
    expect(step1.hosted?.status).toBe("PROJECT_ACCESS_REQUIRED");
    expect(step1.hosted?.browserUrl).toContain("repository=fysaio%2Fe2e-demo");

    // 2. Approve repo and re-run setup -> READY
    repoApproved = true;
    const step2 = await setupTraceyard({
      agent: "auto",
      repo,
      origin: hostedOrigin,
      env,
      store,
      fetcher: hostedFetch,
      loginFn: simulatedLogin,
    });
    expect(step2.status).toBe("READY");
    expect(step2.exitCode).toBe(0);
    expect(step2.hosted?.verified).toBe(true);
    expect(step2.hosted?.projectId).toBe("prj_e2e_1");

    // 3. Unified MCP routes local and hosted tools appropriately
    const server = createLocalServer({
      repo,
      env,
      origin: hostedOrigin,
      store,
      fetcher: hostedFetch,
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "e2e-agent", version: "1.0.0" });
    await client.connect(clientSide);
    try {
      const disc = await client.callTool({ name: "discover", arguments: {} });
      expect(disc.structuredContent).toMatchObject({
        status: "AVAILABLE",
        hosted: { status: "READY", matchedProjectId: "prj_e2e_1" },
      });

      const inv = await client.callTool({
        name: "investigate",
        arguments: { question: "Inspect pushed commit", mode: "execute", commit: headSha },
      });
      expect(inv.isError).not.toBe(true);
      expect(inv.structuredContent).toMatchObject({
        investigationId: "inv_e2e_1",
        projectId: "prj_e2e_1",
      });

      const ver = await client.callTool({
        name: "verify",
        arguments: { investigationId: "inv_e2e_1", commit: headSha },
      });
      expect(ver.isError).not.toBe(true);
      expect(ver.structuredContent).toMatchObject({
        status: "PASSED",
        claim: { source: "HOSTED_UNATTESTED" },
      });
    } finally {
      await client.close();
      await server.close();
    }

    // 4. Uninstall revokes hosted token and removes config
    const off = await uninstallTraceyard({
      origin: hostedOrigin,
      repo,
      env,
      store,
      fetcher: hostedFetch,
    });
    expect(off.status).toBe("DISCONNECTED");
    expect(off.hosted?.remoteRevoked).toBe(true);
    expect(revoked).toBe(true);
  });
});
