import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_TRACEYARD_ORIGIN = "https://traceyard.pilotsaviour229.workers.dev";
const KEYCHAIN_SERVICE = "traceyard-mcp";

export function normalizeOrigin(raw, env = process.env) {
  const candidate = raw || env.TRACEYARD_ORIGIN || DEFAULT_TRACEYARD_ORIGIN;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`Invalid Traceyard origin: ${candidate}`);
  }
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
  ) {
    throw new Error("Use an HTTPS Traceyard origin, or http://localhost / http://127.0.0.1 for local development.");
  }
  return url.origin;
}

export function configDirectory(env = process.env) {
  if (env.TRACEYARD_CONFIG_DIR) return resolve(env.TRACEYARD_CONFIG_DIR);
  const home = resolve(env.HOME || env.USERPROFILE || homedir());
  const xdg = env.XDG_CONFIG_HOME ? resolve(env.XDG_CONFIG_HOME) : join(home, ".config");
  return join(xdg, "traceyard");
}

function credentialsFilePath(env = process.env) {
  return join(configDirectory(env), "credentials.json");
}

function stateFilePath(env = process.env) {
  return join(configDirectory(env), "state.json");
}

async function atomicWriteSecure(file, content) {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const temp = join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
    await chmod(temp, 0o600).catch(() => {});
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJsonFile(file, fallback) {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    return fallback;
  }
}

async function keychainAvailable(platform = process.platform, env = process.env) {
  if (env.TRACEYARD_CREDENTIAL_STORE === "file") return false;
  if (platform === "darwin") {
    try {
      await execFileAsync("security", ["-h"], { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }
  if (platform === "linux" && env.DBUS_SESSION_BUS_ADDRESS) {
    try {
      await execFileAsync("secret-tool", ["--version"], { timeout: 2000, env });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function readKeychain(origin, platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", origin, "-w"],
        { timeout: 3000, env },
      );
      return JSON.parse(stdout.trim());
    } catch {
      return null;
    }
  }
  if (platform === "linux") {
    try {
      const { stdout } = await execFileAsync(
        "secret-tool",
        ["lookup", "service", KEYCHAIN_SERVICE, "origin", origin],
        { timeout: 3000, env },
      );
      return stdout.trim() ? JSON.parse(stdout.trim()) : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function writeKeychain(origin, payload, platform = process.platform, env = process.env) {
  const serialized = JSON.stringify(payload);
  if (platform === "darwin") {
    await execFileAsync(
      "security",
      ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", origin, "-w", serialized],
      { timeout: 3000, env },
    );
    return true;
  }
  if (platform === "linux") {
    const { spawn } = await import("node:child_process");
    await new Promise((resolveRun, reject) => {
      const child = spawn(
        "secret-tool",
        ["store", "--label", `Traceyard (${origin})`, "service", KEYCHAIN_SERVICE, "origin", origin],
        { env, stdio: ["pipe", "ignore", "pipe"] },
      );
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolveRun() : reject(new Error(`secret-tool exited with ${code}`)),
      );
      child.stdin.end(serialized);
    });
    return true;
  }
  return false;
}

async function deleteKeychain(origin, platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    await execFileAsync(
      "security",
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", origin],
      { timeout: 3000, env },
    ).catch(() => {});
  } else if (platform === "linux") {
    await execFileAsync(
      "secret-tool",
      ["clear", "service", KEYCHAIN_SERVICE, "origin", origin],
      { timeout: 3000, env },
    ).catch(() => {});
  }
}

export function createCredentialStore({ env = process.env, platform = process.platform } = {}) {
  const file = credentialsFilePath(env);
  const stateFile = stateFilePath(env);

  return {
    async backend() {
      return (await keychainAvailable(platform, env)) ? "os-keychain" : "file-0600";
    },

    async get(origin) {
      const normalized = normalizeOrigin(origin, env);
      if (await keychainAvailable(platform, env)) {
        const fromKeychain = await readKeychain(normalized, platform, env);
        if (fromKeychain) return { ...fromKeychain, backend: "os-keychain" };
      }
      const all = await readJsonFile(file, {});
      const entry = all.origins?.[normalized];
      return entry ? { ...entry, backend: "file-0600" } : null;
    },

    async set(origin, record) {
      const normalized = normalizeOrigin(origin, env);
      const payload = {
        origin: normalized,
        clientId: record.clientId,
        accessToken: record.accessToken,
        refreshToken: record.refreshToken ?? null,
        expiresAt: record.expiresAt,
        scope: record.scope ?? "investigations:read investigations:run",
        updatedAt: new Date().toISOString(),
      };
      if (await keychainAvailable(platform, env)) {
        try {
          if (await writeKeychain(normalized, payload, platform, env)) {
            return { backend: "os-keychain" };
          }
        } catch {
          // Fall through to 0600 file storage when keychain daemon is unavailable.
        }
      }
      const all = await readJsonFile(file, { version: 1, origins: {} });
      all.version = 1;
      all.origins = all.origins && typeof all.origins === "object" ? all.origins : {};
      all.origins[normalized] = payload;
      await atomicWriteSecure(file, JSON.stringify(all, null, 2) + "\n");
      return { backend: "file-0600" };
    },

    async delete(origin) {
      const normalized = normalizeOrigin(origin, env);
      if (await keychainAvailable(platform, env)) {
        await deleteKeychain(normalized, platform, env);
      }
      const all = await readJsonFile(file, null);
      if (all?.origins?.[normalized]) {
        delete all.origins[normalized];
        await atomicWriteSecure(file, JSON.stringify(all, null, 2) + "\n");
      }
    },

    async getProjectState(origin) {
      const normalized = normalizeOrigin(origin, env);
      const state = await readJsonFile(stateFile, { version: 1, origins: {} });
      return state.origins?.[normalized] ?? { repositories: {} };
    },

    async setRepositoryProject(origin, repository, project) {
      const normalized = normalizeOrigin(origin, env);
      const state = await readJsonFile(stateFile, { version: 1, origins: {} });
      state.version = 1;
      state.origins = state.origins && typeof state.origins === "object" ? state.origins : {};
      state.origins[normalized] = state.origins[normalized] ?? { repositories: {} };
      state.origins[normalized].repositories = state.origins[normalized].repositories ?? {};
      state.origins[normalized].repositories[repository.toLowerCase()] = {
        repository,
        projectId: project.projectId,
        name: project.name ?? null,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteSecure(stateFile, JSON.stringify(state, null, 2) + "\n");
    },

    async clearRepositoryState(origin) {
      const normalized = normalizeOrigin(origin, env);
      const state = await readJsonFile(stateFile, null);
      if (state?.origins?.[normalized]) {
        delete state.origins[normalized];
        await atomicWriteSecure(stateFile, JSON.stringify(state, null, 2) + "\n");
      }
    },
  };
}

export function isCredentialExpired(record, skewSeconds = 60) {
  if (!record?.expiresAt) return true;
  const expiresMs = Date.parse(record.expiresAt);
  if (Number.isNaN(expiresMs)) return true;
  return Date.now() + skewSeconds * 1000 >= expiresMs;
}

export function summarizeCredential(record) {
  if (!record) {
    return { authenticated: false, expired: false, scope: null, expiresAt: null, backend: null };
  }
  return {
    authenticated: true,
    expired: isCredentialExpired(record, 0),
    expiringSoon: isCredentialExpired(record, 60),
    scope: record.scope ?? null,
    expiresAt: record.expiresAt ?? null,
    backend: record.backend ?? null,
  };
}
