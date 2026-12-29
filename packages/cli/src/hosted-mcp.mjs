import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  getValidCredential,
  refreshStoredToken,
} from "./auth.mjs";
import {
  createCredentialStore,
  normalizeOrigin,
  summarizeCredential,
} from "./credentials.mjs";
import { VERSION } from "./version.mjs";

function withRepositoryParam(browserUrl, repository) {
  if (!browserUrl || !repository) return browserUrl;
  try {
    const url = new URL(browserUrl);
    if (!url.searchParams.has("repository")) {
      url.searchParams.set("repository", repository);
    }
    return url.toString();
  } catch {
    return browserUrl;
  }
}

async function invokeWithToken({
  origin,
  token,
  toolName,
  args,
  fetcher = globalThis.fetch,
}) {
  const client = new Client({ name: "traceyard-cli-facade", version: VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
    ...(fetcher ? { fetch: fetcher } : {}),
  });
  try {
    await client.connect(transport);
    return await client.callTool({ name: toolName, arguments: args });
  } finally {
    await client.close().catch(() => {});
  }
}

function isUnauthorizedError(error) {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b401\b|unauthorized|invalid_token/i.test(msg);
}

export async function callHostedTool({
  origin,
  toolName,
  args = {},
  repository = null,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
}) {
  const normalized = normalizeOrigin(origin, env);
  let credential;
  try {
    credential = await getValidCredential({ origin: normalized, env, store, fetcher });
  } catch (error) {
    return {
      ok: false,
      status: error?.code === "HOSTED_UNREACHABLE" ? "HOSTED_UNREACHABLE" : "HOSTED_AUTH_REQUIRED",
      summary: error instanceof Error ? error.message : String(error),
      next: "Run `npx -y traceyard setup` to authenticate with GitHub.",
    };
  }

  if (!credential) {
    return {
      ok: false,
      status: "HOSTED_AUTH_REQUIRED",
      summary: "Hosted Traceyard authentication is not configured or has expired.",
      next: "Run `npx -y traceyard setup` (or `npx -y traceyard auth login`) to sign in with GitHub.",
    };
  }

  let response;
  try {
    response = await invokeWithToken({
      origin: normalized,
      token: credential.accessToken,
      toolName,
      args,
      fetcher,
    });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      let refreshed;
      try {
        refreshed = await refreshStoredToken({ origin: normalized, store, fetcher });
      } catch {
        refreshed = null;
      }
      if (!refreshed) {
        await store.delete(normalized);
        return {
          ok: false,
          status: "HOSTED_AUTH_REQUIRED",
          summary: "Hosted Traceyard authorization expired or was revoked.",
          next: "Run `npx -y traceyard setup` to re-authenticate with GitHub.",
        };
      }
      try {
        response = await invokeWithToken({
          origin: normalized,
          token: refreshed.accessToken,
          toolName,
          args,
          fetcher,
        });
      } catch (retryError) {
        return {
          ok: false,
          status: "HOSTED_UNREACHABLE",
          summary: `Hosted Traceyard request failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
          next: "Check network connectivity and try again; local Traceyard tools remain available.",
        };
      }
    } else {
      return {
        ok: false,
        status: "HOSTED_UNREACHABLE",
        summary: `Could not reach hosted Traceyard at ${normalized}: ${error instanceof Error ? error.message : String(error)}`,
        next: "Check network connectivity or retry later; local Traceyard tools remain available.",
      };
    }
  }

  const structured =
    response?.structuredContent && typeof response.structuredContent === "object"
      ? { ...response.structuredContent }
      : null;

  if (structured?.browserUrl && repository) {
    structured.browserUrl = withRepositoryParam(structured.browserUrl, repository);
  }
  if (structured?.projectAccessUrl && repository) {
    structured.projectAccessUrl = withRepositoryParam(structured.projectAccessUrl, repository);
  }

  if (structured?.status === "AVAILABLE" && structured.projectId && structured.repository) {
    await store
      .setRepositoryProject(normalized, structured.repository, {
        projectId: structured.projectId,
      })
      .catch(() => {});
  }

  return {
    ok: !response?.isError,
    raw: response,
    structured,
    status: structured?.status ?? (response?.isError ? "ERROR" : "OK"),
  };
}

export async function probeHostedCapabilities({
  origin,
  repository = null,
  projectId = null,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalized = normalizeOrigin(origin, env);
  const rawRecord = await store.get(normalized);
  const credentialSummary = summarizeCredential(rawRecord);
  if (!rawRecord) {
    return {
      origin: normalized,
      reachable: null,
      status: "HOSTED_AUTH_REQUIRED",
      credential: credentialSummary,
      authorizedProjects: [],
      matchedProjectId: null,
      currentRepositoryAuthorized: false,
      browserUrl: null,
      summary: "Not authenticated with hosted Traceyard.",
      next: "Run `npx -y traceyard setup` to authenticate with GitHub.",
    };
  }

  const projectState = await store.getProjectState(normalized);
  const cachedProject = repository
    ? projectState.repositories?.[repository.toLowerCase()]?.projectId ?? null
    : null;
  const effectiveProjectId = projectId ?? cachedProject ?? undefined;

  const call = await callHostedTool({
    origin: normalized,
    toolName: "inspect",
    args: {
      section: "capabilities",
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
    },
    repository,
    env,
    store,
    fetcher,
  });

  if (call.status === "HOSTED_AUTH_REQUIRED" || call.status === "HOSTED_UNREACHABLE") {
    return {
      origin: normalized,
      reachable: call.status !== "HOSTED_UNREACHABLE",
      status: call.status,
      credential: summarizeCredential(await store.get(normalized)),
      authorizedProjects: [],
      matchedProjectId: null,
      currentRepositoryAuthorized: false,
      browserUrl: null,
      summary: call.summary,
      next: call.next,
    };
  }

  const data = call.structured ?? {};
  if (data.status === "AVAILABLE") {
    const repoMatches =
      !repository ||
      (data.repository && data.repository.toLowerCase() === repository.toLowerCase());
    return {
      origin: normalized,
      reachable: true,
      status: repoMatches ? "READY" : "PROJECT_ACCESS_REQUIRED",
      credential: summarizeCredential(await store.get(normalized)),
      authorizedProjects: [
        {
          projectId: data.projectId,
          repository: data.repository ?? null,
          indexedCommit: data.indexedCommit ?? null,
        },
      ],
      matchedProjectId: repoMatches ? data.projectId : null,
      currentRepositoryAuthorized: Boolean(repoMatches),
      indexedCommit: data.indexedCommit ?? null,
      scopes: data.scopes ?? [],
      browserUrl: repoMatches
        ? data.browserUrl ?? null
        : withRepositoryParam(data.projectAccessUrl ?? data.browserUrl ?? null, repository),
      summary: repoMatches
        ? `Hosted Traceyard is connected for ${data.repository ?? data.projectId}.`
        : `Hosted Traceyard is authenticated, but ${repository} is not yet authorized on this connection.`,
      next: repoMatches
        ? "Hosted investigation, verification, and assurance tools are ready."
        : "Open the browser authorization link to allow access to this repository.",
    };
  }

  const items = Array.isArray(data.items) ? data.items : [];
  const matching = repository
    ? items.filter((item) => item.repository?.toLowerCase() === repository.toLowerCase())
    : [];
  const matched = matching.length === 1 ? matching[0] : null;
  if (matched) {
    await store
      .setRepositoryProject(normalized, matched.repository, {
        projectId: matched.projectId,
        name: matched.name,
      })
      .catch(() => {});
  }

  return {
    origin: normalized,
    reachable: true,
    status: matched
      ? "READY"
      : data.status === "PROJECT_SELECTION_REQUIRED"
        ? "PROJECT_SELECTION_REQUIRED"
        : "PROJECT_ACCESS_REQUIRED",
    credential: summarizeCredential(await store.get(normalized)),
    authorizedProjects: items,
    matchedProjectId: matched?.projectId ?? null,
    currentRepositoryAuthorized: Boolean(matched),
    browserUrl: withRepositoryParam(data.browserUrl ?? null, repository),
    summary: matched
      ? `Hosted Traceyard is connected for ${matched.repository}.`
      : (data.summary ?? "Authorize a repository project in Traceyard."),
    next: matched
      ? "Hosted investigation, verification, and assurance tools are ready."
      : "Open the browser authorization link to approve repository access.",
  };
}
