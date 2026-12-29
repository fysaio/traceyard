import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { URLSearchParams } from "node:url";
import {
  createCredentialStore,
  isCredentialExpired,
  normalizeOrigin,
} from "./credentials.mjs";

const DEFAULT_SCOPE = "investigations:read investigations:run";

export class AuthError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.details = details;
  }
}

export function createPkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  return { verifier, challenge, state };
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
  );
}

function callbackHtml(title, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Traceyard</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:1.35rem;margin-bottom:8px}p{color:#444}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
}

export function openBrowserUrl(url, { platform = process.platform, env = process.env } = {}) {
  if (env.TRACEYARD_NO_BROWSER === "1" || env.CI === "true") return false;
  try {
    let command;
    let args;
    if (platform === "darwin") {
      command = "open";
      args = [url];
    } else if (platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
      env,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function startCallbackServer({ expectedState, expectedIssuer, timeoutMs = 180_000 }) {
  let resolveWait;
  let rejectWait;
  const wait = new Promise((res, rej) => {
    resolveWait = res;
    rejectWait = rej;
  });

  let settled = false;
  let timer;
  const finish = (fn, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    fn(value);
  };

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }

    const state = reqUrl.searchParams.get("state");
    const iss = reqUrl.searchParams.get("iss");
    const error = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");

    if (!constantTimeEqual(state, expectedState)) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        callbackHtml(
          "Authorization rejected",
          "The OAuth state parameter did not match. Return to your terminal and run `npx -y traceyard setup` again.",
        ),
      );
      finish(
        rejectWait,
        new AuthError("OAUTH_STATE_MISMATCH", "OAuth callback state verification failed."),
      );
      return;
    }

    if (iss && iss !== expectedIssuer) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        callbackHtml(
          "Authorization rejected",
          "The OAuth issuer did not match the expected Traceyard server.",
        ),
      );
      finish(
        rejectWait,
        new AuthError("OAUTH_ISSUER_MISMATCH", "OAuth callback issuer mismatch."),
      );
      return;
    }

    if (error) {
      const description = reqUrl.searchParams.get("error_description") || "Authorization was denied.";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        callbackHtml(
          "Authorization cancelled",
          "Traceyard hosted access was not granted. Local Traceyard tools remain available.",
        ),
      );
      finish(
        rejectWait,
        new AuthError(
          error === "access_denied" ? "OAUTH_DENIED" : "OAUTH_FAILED",
          description,
        ),
      );
      return;
    }

    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(callbackHtml("Authorization incomplete", "No authorization code was returned."));
      finish(
        rejectWait,
        new AuthError("OAUTH_MISSING_CODE", "OAuth callback did not include an authorization code."),
      );
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      callbackHtml(
        "Traceyard connected",
        "GitHub authentication succeeded. You can close this browser tab and return to your terminal or coding agent.",
      ),
    );
    finish(resolveWait, { code });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const redirectUri = `http://127.0.0.1:${address.port}/callback`;

  timer = setTimeout(() => {
    finish(
      rejectWait,
      new AuthError(
        "OAUTH_TIMEOUT",
        `Timed out waiting for browser authorization after ${Math.round(timeoutMs / 1000)}s.`,
      ),
    );
  }, timeoutMs);
  timer.unref?.();

  return {
    redirectUri,
    waitForCallback: () => wait,
    close: () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        server.close();
      }
    },
  };
}

export async function registerOAuthClient({
  origin,
  redirectUri,
  clientName = "Traceyard CLI",
  fetcher = globalThis.fetch,
}) {
  const response = await fetcher(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: DEFAULT_SCOPE,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new AuthError(
      "OAUTH_REGISTER_FAILED",
      body?.error_description || `OAuth client registration failed (${response.status}).`,
    );
  }
  const data = await response.json();
  if (!data?.client_id) {
    throw new AuthError("OAUTH_REGISTER_FAILED", "OAuth registration did not return a client_id.");
  }
  return data.client_id;
}

export async function exchangeAuthorizationCode({
  origin,
  clientId,
  redirectUri,
  code,
  verifier,
  fetcher = globalThis.fetch,
}) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    code,
    resource: `${origin}/mcp`,
  });
  const response = await fetcher(`${origin}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) {
    throw new AuthError(
      "OAUTH_TOKEN_EXCHANGE_FAILED",
      data?.error_description || `Token exchange failed (${response.status}).`,
    );
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  return {
    origin,
    clientId,
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    scope: data.scope ?? DEFAULT_SCOPE,
  };
}

export async function refreshStoredToken({
  origin,
  store,
  fetcher = globalThis.fetch,
}) {
  const normalized = normalizeOrigin(origin);
  const current = await store.get(normalized);
  if (!current?.refreshToken || !current?.clientId) return null;

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: current.clientId,
    refresh_token: current.refreshToken,
    resource: `${normalized}/mcp`,
  });
  let response;
  try {
    response = await fetcher(`${normalized}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new AuthError(
      "HOSTED_UNREACHABLE",
      `Could not reach ${normalized} to refresh credentials: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) {
    if (response.status === 400 || response.status === 401) {
      await store.delete(normalized);
      return null;
    }
    throw new AuthError(
      "OAUTH_REFRESH_FAILED",
      data?.error_description || `Token refresh failed (${response.status}).`,
    );
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  const updated = {
    origin: normalized,
    clientId: current.clientId,
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? current.refreshToken,
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    scope: data.scope ?? current.scope ?? DEFAULT_SCOPE,
  };
  await store.set(normalized, updated);
  return updated;
}

export async function getValidCredential({
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalized = normalizeOrigin(origin, env);
  const current = await store.get(normalized);
  if (!current?.accessToken) return null;
  if (!isCredentialExpired(current, 60)) return current;
  return refreshStoredToken({ origin: normalized, store, fetcher });
}

export async function loginWithOAuth({
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
  clientName = "Traceyard CLI",
  timeoutMs = 180_000,
  onAuthorizationUrl,
  openBrowser = true,
} = {}) {
  const normalized = normalizeOrigin(origin, env);
  const { verifier, challenge, state } = createPkcePair();
  const callback = await startCallbackServer({
    expectedState: state,
    expectedIssuer: normalized,
    timeoutMs,
  });

  try {
    const clientId = await registerOAuthClient({
      origin: normalized,
      redirectUri: callback.redirectUri,
      clientName,
      fetcher,
    });

    const authorizeUrl = new URL(`${normalized}/oauth/authorize`);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", callback.redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("scope", DEFAULT_SCOPE);
    authorizeUrl.searchParams.set("resource", `${normalized}/mcp`);

    const urlString = authorizeUrl.toString();
    const opened = openBrowser ? openBrowserUrl(urlString, { env }) : false;
    onAuthorizationUrl?.({ url: urlString, opened, redirectUri: callback.redirectUri });

    const { code } = await callback.waitForCallback();
    const tokens = await exchangeAuthorizationCode({
      origin: normalized,
      clientId,
      redirectUri: callback.redirectUri,
      code,
      verifier,
      fetcher,
    });
    const saved = await store.set(normalized, tokens);
    return {
      ...tokens,
      backend: saved.backend,
    };
  } finally {
    callback.close();
  }
}

export async function revokeStoredAuth({
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalized = normalizeOrigin(origin, env);
  const current = await store.get(normalized);
  let remoteRevoked = false;
  if (current?.accessToken && current?.clientId) {
    try {
      const response = await fetcher(`${normalized}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: current.accessToken,
          client_id: current.clientId,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      remoteRevoked = response.ok;
    } catch {
      // Best-effort remote revocation; always clear local credentials.
    }
  }
  await store.delete(normalized);
  await store.clearRepositoryState(normalized);
  return { hadCredentials: Boolean(current), remoteRevoked, origin: normalized };
}
