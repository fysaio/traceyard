import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { getValidCredential, loginWithOAuth, revokeStoredAuth } from "./auth.mjs";
import { createCredentialStore, normalizeOrigin } from "./credentials.mjs";
import { probeHostedCapabilities } from "./hosted-mcp.mjs";
import {
  inspectProjectIntegration,
  installProjectIntegration,
  removeProjectIntegration,
} from "./project-integration.mjs";
import { discoverUnifiedCapabilities, HOSTED_TOOLS, LOCAL_TOOLS } from "./routing.mjs";
import { VERSION } from "./version.mjs";

export const TRACEYARD_RULE =
  "When diagnosing test failures, checking code changes, or verifying fixes, use the unified Traceyard MCP tools (start with `discover`). Use local tools (`plan`, `run`, `reproduce`, `check`, `verify`, `guard`) for working-tree edits without uploading uncommitted changes; use hosted tools (`investigate`, `verify` with `investigationId`, `assurance_context`, `assess_change`) for pushed commits and persistent project assurance. Never misrepresent evidence scope or trust (`LOCAL_PROVISIONAL` vs `HOSTED_UNATTESTED`), and never claim a check passed unless its result establishes that fact.";

// Markers from the former global per-agent setup. They are read only so doctor
// can report stale duplicate rules and uninstall can remove them cleanly.
const START = "<!-- traceyard:setup:start -->";
const END = "<!-- traceyard:setup:end -->";
const AGENTS = ["claude", "codex", "antigravity", "cursor"];

function userHome(env) {
  return resolve(env.HOME || env.USERPROFILE || homedir());
}

function agentDirectory(agent, env) {
  const home = userHome(env);
  if (agent === "claude") return resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  if (agent === "codex") return resolve(env.CODEX_HOME || join(home, ".codex"));
  if (agent === "antigravity") return join(home, ".gemini");
  if (agent === "cursor") return join(home, ".cursor");
  throw new Error(`Unknown agent ${agent}.`);
}

async function directoryExists(path) {
  try {
    await access(path);
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(path) {
  try {
    await access(path);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function existingText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function codexInstructionFile(directory) {
  const override = join(directory, "AGENTS.override.md");
  const overrideContent = await existingText(override);
  return overrideContent?.trim() ? override : join(directory, "AGENTS.md");
}

async function instructionPath(agent, env) {
  const directory = agentDirectory(agent, env);
  if (agent === "claude") return join(directory, "CLAUDE.md");
  if (agent === "codex") return codexInstructionFile(directory);
  if (agent === "antigravity") return join(directory, "AGENTS.md");
  return null;
}

async function mcpConfigPath(agent, env) {
  const home = userHome(env);
  if (agent === "claude") {
    return { path: join(home, ".claude.json"), format: "json" };
  }
  if (agent === "codex") {
    return { path: join(agentDirectory("codex", env), "config.toml"), format: "toml" };
  }
  if (agent === "antigravity") {
    const geminiDir = agentDirectory("antigravity", env);
    const antigravityPath = join(geminiDir, "antigravity", "mcp_config.json");
    if (
      (await fileExists(antigravityPath)) ||
      (await directoryExists(join(geminiDir, "antigravity")))
    ) {
      return { path: antigravityPath, format: "json" };
    }
    return { path: join(geminiDir, "config", "mcp_config.json"), format: "json" };
  }
  if (agent === "cursor") {
    return { path: join(agentDirectory("cursor", env), "mcp.json"), format: "json" };
  }
  return null;
}

async function atomicWritePreservingMode(file, content, defaultMode = 0o600) {
  await mkdir(dirname(file), { recursive: true });
  let target = file;
  let mode = defaultMode;
  try {
    const linkInfo = await lstat(file);
    target = linkInfo.isSymbolicLink() ? await realpath(file) : file;
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const directory = dirname(target);
  const temporary = join(directory, `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode });
    await chmod(temporary, mode).catch(() => {});
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function removeManagedBlock(current) {
  const starts = current.split(START).length - 1;
  const ends = current.split(END).length - 1;
  if (starts !== ends || starts > 1)
    throw new Error("The existing TraceYard instruction markers are incomplete or duplicated.");
  if (starts === 0) return { text: current, changed: false };
  const start = current.indexOf(START);
  const end = current.indexOf(END) + END.length;
  const before = current.slice(0, start).replace(/\n+$/, "");
  const after = current.slice(end).replace(/^\n+/, "");
  const combined =
    before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after ? `${after}` : "";
  return { text: combined, changed: combined !== current };
}

async function cleanupLegacyGlobalInstructions(env) {
  const removed = [];
  const errors = [];
  for (const agent of AGENTS) {
    try {
      const instrFile = await instructionPath(agent, env);
      if (!instrFile) continue;
      const current = await existingText(instrFile);
      if (current === null) continue;
      const updated = removeManagedBlock(current);
      if (!updated.changed) continue;
      if (updated.text.trim() === "") {
        await rm(instrFile, { force: true });
      } else {
        await atomicWritePreservingMode(instrFile, updated.text, 0o600);
      }
      removed.push(instrFile);
    } catch (error) {
      errors.push(`${agent}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { removed, errors };
}

function buildMcpEntry(mcpCommand) {
  if (mcpCommand?.command && Array.isArray(mcpCommand.args)) {
    return { command: mcpCommand.command, args: mcpCommand.args };
  }
  return { command: "npx", args: ["-y", "traceyard", "mcp"] };
}

function entriesEqual(a, b) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  return (
    a.command === b.command &&
    Array.isArray(a.args) &&
    a.args.length === b.args.length &&
    a.args.every((item, idx) => item === b.args[idx])
  );
}

async function writeJsonMcpConfig(file, entry) {
  const raw = await existingText(file);
  let parsed = {};
  if (raw !== null && raw.trim() !== "") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        `Existing MCP configuration at ${file} is not valid JSON. Repair it manually before retrying.`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Existing MCP configuration at ${file} must be a JSON object.`);
    }
  }
  const existingServers =
    parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers
      : {};
  if (entriesEqual(existingServers.traceyard, entry)) {
    return { path: file, changed: false };
  }
  const next = {
    ...parsed,
    mcpServers: {
      ...existingServers,
      traceyard: entry,
    },
  };
  await atomicWritePreservingMode(file, JSON.stringify(next, null, 2) + "\n", 0o644);
  return { path: file, changed: true };
}

async function removeJsonMcpConfig(file) {
  const raw = await existingText(file);
  if (raw === null || raw.trim() === "") return { path: file, changed: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Existing MCP configuration at ${file} is not valid JSON.`);
  }
  if (
    !parsed?.mcpServers ||
    !Object.prototype.hasOwnProperty.call(parsed.mcpServers, "traceyard")
  ) {
    return { path: file, changed: false };
  }
  const nextServers = { ...parsed.mcpServers };
  delete nextServers.traceyard;
  const next = { ...parsed, mcpServers: nextServers };
  await atomicWritePreservingMode(file, JSON.stringify(next, null, 2) + "\n", 0o644);
  return { path: file, changed: true };
}

function renderCodexTomlSection(entry) {
  const argsLiteral = entry.args.map((arg) => JSON.stringify(arg)).join(", ");
  return `[mcp_servers.traceyard]\ncommand = ${JSON.stringify(entry.command)}\nargs = [${argsLiteral}]`;
}

function updateCodexToml(current, entry) {
  const section = renderCodexTomlSection(entry);
  const headerRegex = /^\[mcp_servers\.traceyard\]\s*$/m;
  const match = headerRegex.exec(current);
  if (!match) {
    const separator =
      current.length === 0
        ? ""
        : current.endsWith("\n\n")
          ? ""
          : current.endsWith("\n")
            ? "\n"
            : "\n\n";
    return { text: `${current}${separator}${section}\n`, changed: true };
  }
  const start = match.index;
  const afterHeader = start + match[0].length;
  const rest = current.slice(afterHeader);
  const nextHeaderMatch = /\r?\n\[[^\]]+\]/.exec(rest);
  const end = nextHeaderMatch ? afterHeader + nextHeaderMatch.index : current.length;
  const existingBlock = current.slice(start, end).trimEnd();
  if (existingBlock === section) {
    return { text: current, changed: false };
  }
  const updated = current.slice(0, start) + section + current.slice(end);
  return { text: updated.endsWith("\n") ? updated : `${updated}\n`, changed: true };
}

function removeCodexToml(current) {
  const headerRegex = /^\[mcp_servers\.traceyard\]\s*$/m;
  const match = headerRegex.exec(current);
  if (!match) return { text: current, changed: false };
  const start = match.index;
  const afterHeader = start + match[0].length;
  const rest = current.slice(afterHeader);
  const nextHeaderMatch = /\r?\n\[[^\]]+\]/.exec(rest);
  const end = nextHeaderMatch ? afterHeader + nextHeaderMatch.index + 1 : current.length;
  const before = current.slice(0, start).replace(/\n+$/, "");
  const after = current.slice(end).replace(/^\n+/, "");
  const combined =
    before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after ? `${after}` : "";
  return { text: combined, changed: combined !== current };
}

async function writeTomlMcpConfig(file, entry) {
  const current = (await existingText(file)) ?? "";
  const update = updateCodexToml(current, entry);
  if (!update.changed) return { path: file, changed: false };
  await atomicWritePreservingMode(file, update.text, 0o644);
  return { path: file, changed: true };
}

async function removeTomlMcpConfig(file) {
  const current = await existingText(file);
  if (current === null) return { path: file, changed: false };
  const update = removeCodexToml(current);
  if (!update.changed) return { path: file, changed: false };
  await atomicWritePreservingMode(file, update.text, 0o644);
  return { path: file, changed: true };
}

export async function detectAgents(env = process.env) {
  const home = userHome(env);
  const detected = [];

  if (
    env.CLAUDECODE ||
    env.CLAUDE_CODE_ENTRYPOINT ||
    env.CLAUDE_CONFIG_DIR ||
    (await directoryExists(agentDirectory("claude", env))) ||
    (await fileExists(join(home, ".claude.json")))
  ) {
    detected.push("claude");
  }

  if (
    env.CODEX_HOME ||
    env.CODEX_CI ||
    env.CODEX_THREAD_ID ||
    (await directoryExists(agentDirectory("codex", env)))
  ) {
    detected.push("codex");
  }

  if (
    env.ANTIGRAVITY_AGENT ||
    env.GEMINI_CLI ||
    (await directoryExists(agentDirectory("antigravity", env)))
  ) {
    detected.push("antigravity");
  }

  if (
    env.CURSOR_TRACE_ID ||
    env.CURSOR_AGENT ||
    (await directoryExists(agentDirectory("cursor", env)))
  ) {
    detected.push("cursor");
  }

  return detected;
}

async function configureAgent(agent, env, mcpEntry) {
  let mcpResult = { status: "SKIPPED", changed: false, path: null };
  const errors = [];

  try {
    const target = await mcpConfigPath(agent, env);
    if (target) {
      const written =
        target.format === "toml"
          ? await writeTomlMcpConfig(target.path, mcpEntry)
          : await writeJsonMcpConfig(target.path, mcpEntry);
      mcpResult = {
        status: written.changed ? "INSTALLED" : "ALREADY_INSTALLED",
        changed: written.changed,
        path: written.path,
      };
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    mcpResult = { status: "ERROR", changed: false, path: null };
  }

  const hasError = errors.length > 0;
  const status = hasError ? "ERROR" : mcpResult.changed ? "INSTALLED" : "ALREADY_INSTALLED";

  return {
    agent,
    status,
    changed: mcpResult.changed,
    path: null,
    mcpPath: mcpResult.path,
    mcpStatus: mcpResult.status,
    instructionStatus: "PROJECT_INTEGRATION",
    ...(hasError ? { error: errors.join("; ") } : {}),
    next: hasError
      ? "Resolve the configuration file issue above and re-run `npx -y traceyard setup`."
      : "Start a new agent session (or reload MCP servers) to use Traceyard.",
  };
}

export async function verifyLocalMcp({ repo, env = process.env, origin, fetcher } = {}) {
  try {
    const { createLocalServer } = await import("./mcp.mjs");
    const server = createLocalServer({ repo, env, origin, fetcher, unified: true });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "traceyard-setup-verifier", version: VERSION });
    try {
      await client.connect(clientSide);
      const { tools } = await client.listTools();
      return {
        ok: tools.length >= LOCAL_TOOLS.length,
        toolCount: tools.length,
        tools: tools.map((t) => t.name).sort(),
      };
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  } catch (error) {
    return {
      ok: false,
      toolCount: 0,
      tools: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function setupTraceyard({
  agent = "auto",
  repo,
  origin,
  hostedAuth = "auto",
  openBrowser = true,
  timeoutMs = 180_000,
  mcpCommand,
  onAuthorizationUrl,
  loginFn = loginWithOAuth,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const cwd = repo ? resolve(repo) : process.cwd();
  const requested = String(agent || env.TRACEYARD_SETUP_AGENT || "auto").toLowerCase();

  // Stage A: Environment discovery
  const detectedAgents = await detectAgents(env);
  let selected;
  if (requested === "all") {
    selected = [...AGENTS];
  } else if (requested === "auto") {
    selected = detectedAgents;
  } else {
    const parts = requested
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const invalid = parts.filter((p) => !AGENTS.includes(p));
    if (!parts.length || invalid.length) {
      return {
        command: "setup",
        status: "ERROR",
        exitCode: 64,
        agents: [],
        detectedAgents,
        results: [],
        repositoryFilesModified: false,
        summary: `Unknown agent "${requested}". Choose ${AGENTS.join(", ")}, all, or auto.`,
        next: "Run `npx -y traceyard setup --help` for usage.",
      };
    }
    selected = [...new Set(parts)];
  }

  // Stage B: Canonical project integration
  const projectIntegration = await installProjectIntegration({
    repo: cwd,
    origin: normalizedOrigin,
  });
  if (projectIntegration.exitCode !== 0) {
    const discovery = await discoverUnifiedCapabilities({
      cwd,
      origin: normalizedOrigin,
      env,
      store,
      fetcher,
      skipHostedProbe: true,
    });
    return {
      command: "setup",
      status: projectIntegration.status === "CONFLICT" ? "CONFLICT" : "ERROR",
      exitCode: projectIntegration.exitCode || 1,
      agents: [],
      detectedAgents,
      results: [],
      repositoryFilesModified: false,
      projectIntegration,
      repository: discovery.repository,
      summary: projectIntegration.summary,
      next: projectIntegration.next,
    };
  }

  const repositoryRoot = projectIntegration.repositoryRoot ?? cwd;
  const legacyInstructions = await cleanupLegacyGlobalInstructions(env);
  const discovery = await discoverUnifiedCapabilities({
    cwd: repositoryRoot,
    origin: normalizedOrigin,
    env,
    store,
    fetcher,
    skipHostedProbe: true,
  });

  // Register the unified local MCP facade for detected agents without copying
  // project instructions into each agent's global instruction files.
  const mcpEntry = buildMcpEntry(mcpCommand);
  const results = [];
  for (const item of selected) {
    results.push(await configureAgent(item, env, mcpEntry));
  }
  const hasAgentError = results.some((r) => r.status === "ERROR");

  const localVerification = await verifyLocalMcp({
    repo: repositoryRoot,
    env,
    origin: normalizedOrigin,
    fetcher,
  });

  // Stage C: Hosted connection
  let hostedResult = {
    origin: normalizedOrigin,
    status: "SKIPPED",
    verified: false,
    authenticated: false,
    repositoryAuthorized: false,
    projectId: null,
    browserUrl: null,
    summary: "Hosted authentication skipped (--local-only).",
    next: "Run `npx -y traceyard setup` without --local-only when ready to connect hosted Traceyard.",
  };

  if (hostedAuth !== "skip") {
    let credential = null;
    if (hostedAuth !== "force") {
      try {
        credential = await getValidCredential({
          origin: normalizedOrigin,
          env,
          store,
          fetcher,
        });
      } catch {
        credential = null;
      }
    }

    let authError = null;
    const isUnmockedVitest =
      Boolean(env.VITEST) && loginFn === loginWithOAuth && hostedAuth !== "force";
    if (!credential && !isUnmockedVitest) {
      try {
        await loginFn({
          origin: normalizedOrigin,
          env,
          store,
          fetcher,
          clientName: "Traceyard CLI",
          timeoutMs,
          openBrowser,
          onAuthorizationUrl,
        });
        credential = await store.get(normalizedOrigin);
      } catch (error) {
        authError = error;
      }
    }

    if (!credential) {
      hostedResult = {
        origin: normalizedOrigin,
        status: authError?.code ?? "HOSTED_AUTH_REQUIRED",
        verified: false,
        authenticated: false,
        repositoryAuthorized: false,
        projectId: null,
        browserUrl: null,
        summary: authError
          ? `Hosted authentication did not complete (${authError.message}). Local Traceyard is ready.`
          : "Hosted authentication is required for cloud investigations and assurance.",
        next: "Run `npx -y traceyard setup` (or `npx -y traceyard auth login`) to complete GitHub OAuth.",
      };
    } else {
      const probe = await probeHostedCapabilities({
        origin: normalizedOrigin,
        repository: discovery.repository.selectedRepository,
        env,
        store,
        fetcher,
      });
      const verified = probe.status === "READY";
      hostedResult = {
        origin: normalizedOrigin,
        status: probe.status,
        verified,
        authenticated: probe.status !== "HOSTED_AUTH_REQUIRED",
        repositoryAuthorized: probe.currentRepositoryAuthorized,
        projectId: probe.matchedProjectId,
        authorizedProjects: probe.authorizedProjects,
        browserUrl: probe.browserUrl,
        summary: probe.summary,
        next: probe.next,
      };
    }
  }

  // Stage D: Overall status & verification
  const localOk = !hasAgentError && localVerification.ok;
  const hostedOk = hostedResult.verified;
  let status;
  let exitCode;
  if (hasAgentError || !localVerification.ok) {
    status = "ERROR";
    exitCode = 1;
  } else if (hostedAuth !== "skip" && hostedOk) {
    status = "READY";
    exitCode = 0;
  } else {
    status = "LOCAL_READY";
    exitCode = 0;
  }

  const changedFiles = projectIntegration.files
    .filter((item) => item.changed)
    .map((item) => item.path);
  const commitNext = projectIntegration.changed ? `Commit ${changedFiles.join(", ")}. ` : "";
  const summary =
    status === "READY"
      ? "Traceyard project integration, local MCP, and hosted access are configured and verified."
      : "Traceyard project integration is installed and local tools are verified; hosted authorization is not complete.";
  const next =
    status === "READY"
      ? `${commitNext}Open the repository in a new agent session (or reload MCP) and follow .agents/skills/traceyard/SKILL.md.`
      : hostedResult.browserUrl
        ? `${commitNext}Open ${hostedResult.browserUrl} to authorize repository access.`
        : `${commitNext}${hostedResult.next ?? "Resolve the reported issue and re-run traceyard setup."}`;

  return {
    command: "setup",
    status,
    exitCode,
    agents: selected,
    detectedAgents,
    results,
    repositoryFilesModified: projectIntegration.changed,
    projectIntegration,
    legacyInstructions,
    repository: discovery.repository,
    local: {
      verified: localOk,
      mcp: localVerification,
      tools: LOCAL_TOOLS,
    },
    hosted: hostedResult,
    capabilities: {
      local: LOCAL_TOOLS,
      hosted: HOSTED_TOOLS,
    },
    summary,
    next,
  };
}

export async function diagnoseSetup({
  repo,
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const cwd = repo ? resolve(repo) : process.cwd();
  const detectedAgents = await detectAgents(env);
  const agentChecks = [];

  let projectIntegration;
  try {
    projectIntegration = await inspectProjectIntegration({ repo: cwd, origin: normalizedOrigin });
  } catch (error) {
    projectIntegration = {
      status: "NOT_INSTALLED",
      version: VERSION,
      origin: normalizedOrigin,
      repositoryRoot: null,
      checks: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }

  for (const agent of AGENTS) {
    const present = detectedAgents.includes(agent);
    const mcpTarget = await mcpConfigPath(agent, env);
    let mcpConfigured = false;
    let mcpError = null;
    if (mcpTarget) {
      const raw = await existingText(mcpTarget.path);
      if (raw !== null) {
        if (mcpTarget.format === "json") {
          try {
            const parsed = JSON.parse(raw);
            mcpConfigured = Boolean(parsed?.mcpServers?.traceyard);
          } catch {
            mcpError = `Malformed JSON in ${mcpTarget.path}`;
          }
        } else {
          mcpConfigured = /^\[mcp_servers\.traceyard\]/m.test(raw);
        }
      }
    }
    const instrFile = await instructionPath(agent, env);
    const instrRaw = instrFile ? await existingText(instrFile) : null;
    let instructionConfigured = false;
    let instructionError = null;
    if (instrRaw) {
      const starts = instrRaw.split(START).length - 1;
      const ends = instrRaw.split(END).length - 1;
      if (starts !== ends || starts > 1) {
        instructionError = "Legacy Traceyard instruction markers are incomplete or duplicated.";
      } else if (starts === 1) {
        instructionConfigured = true;
      }
    }
    agentChecks.push({
      agent,
      detected: present,
      mcpPath: mcpTarget?.path ?? null,
      mcpConfigured,
      mcpError,
      instructionPath: instrFile,
      instructionConfigured,
      instructionError,
    });
  }

  const discovery = await discoverUnifiedCapabilities({
    cwd: projectIntegration.repositoryRoot ?? cwd,
    origin: normalizedOrigin,
    env,
    store,
    fetcher,
  });
  const localMcp = await verifyLocalMcp({
    repo: projectIntegration.repositoryRoot ?? discovery.repository.root ?? cwd,
    env,
    origin: normalizedOrigin,
    fetcher,
  });

  const legacyAgents = agentChecks.filter((check) => check.instructionConfigured);
  const legacyInstructionErrors = agentChecks.filter((check) => check.instructionError);
  const warnings = [];
  if (legacyAgents.length) {
    warnings.push(
      `Legacy global Traceyard instruction blocks remain for ${legacyAgents.map((check) => check.agent).join(", ")}. They are superseded by the project integration; run npx -y traceyard uninstall --legacy-only --keep-auth to remove only those entries.`,
    );
  }
  for (const check of legacyInstructionErrors) warnings.push(check.instructionError);
  if (
    projectIntegration.status === "OUTDATED" ||
    projectIntegration.status === "CONFLICT" ||
    projectIntegration.status === "MODIFIED"
  ) {
    warnings.push(
      `Project integration is ${projectIntegration.status}. Run npx -y traceyard setup from the repository root to refresh it.`,
    );
  }
  if (projectIntegration.status === "NOT_INSTALLED" && projectIntegration.error) {
    warnings.push(projectIntegration.error);
  }

  const healthy =
    projectIntegration.status === "CURRENT" &&
    localMcp.ok &&
    agentChecks.every((check) => !check.mcpError && !check.instructionError) &&
    legacyAgents.length === 0;

  return {
    command: "doctor",
    status: healthy ? "HEALTHY" : "NEEDS_ATTENTION",
    exitCode: healthy ? 0 : 1,
    origin: normalizedOrigin,
    projectIntegration,
    legacyGlobalInstructions: legacyAgents.length > 0,
    warnings,
    agents: agentChecks,
    localMcp,
    repository: discovery.repository,
    hosted: discovery.hosted,
  };
}

export async function uninstallTraceyard({
  agent = "all",
  revokeHosted = true,
  legacyOnly = false,
  repo,
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const requested = String(agent || "all").toLowerCase();
  const targets =
    requested === "all"
      ? AGENTS
      : requested
          .split(",")
          .map((s) => s.trim())
          .filter((a) => AGENTS.includes(a));
  const results = [];

  let project = null;
  if (!legacyOnly) {
    project = await removeProjectIntegration({ repo: repo ? resolve(repo) : process.cwd() });
    if (project.exitCode !== 0) {
      const conflict = project.status === "CONFLICT";
      return {
        command: "uninstall",
        status: conflict ? "CONFLICT" : "ERROR",
        exitCode: project.exitCode || 1,
        project,
        results: [],
        hosted: null,
        summary: conflict
          ? "Traceyard project files were modified or conflicting, so Traceyard left everything in place."
          : "Traceyard could not remove the project integration and left other configuration in place.",
      };
    }
  }

  for (const item of targets) {
    const entry = { agent: item, instructionRemoved: false, mcpRemoved: false, errors: [] };
    try {
      const instrFile = await instructionPath(item, env);
      if (instrFile) {
        const current = await existingText(instrFile);
        if (current !== null) {
          const updated = removeManagedBlock(current);
          if (updated.changed) {
            await atomicWritePreservingMode(instrFile, updated.text, 0o600);
            entry.instructionRemoved = true;
          }
        }
      }
    } catch (error) {
      entry.errors.push(error instanceof Error ? error.message : String(error));
    }

    try {
      const mcpTarget = await mcpConfigPath(item, env);
      if (mcpTarget) {
        const removed =
          mcpTarget.format === "toml"
            ? await removeTomlMcpConfig(mcpTarget.path)
            : await removeJsonMcpConfig(mcpTarget.path);
        entry.mcpRemoved = removed.changed;
      }
    } catch (error) {
      entry.errors.push(error instanceof Error ? error.message : String(error));
    }
    results.push(entry);
  }

  let authRevoked = null;
  if (revokeHosted && !legacyOnly) {
    authRevoked = await revokeStoredAuth({ origin: normalizedOrigin, env, store, fetcher });
  }

  const hasAgentError = results.some((r) => r.errors.length > 0);
  const projectConflict = project?.status === "CONFLICT";
  const hasError = hasAgentError || Boolean(project && project.exitCode !== 0);
  const status = projectConflict ? "CONFLICT" : hasError ? "ERROR" : "DISCONNECTED";
  return {
    command: "uninstall",
    status,
    exitCode: hasError ? project?.exitCode || 1 : 0,
    project,
    results,
    hosted: authRevoked,
    summary:
      status === "CONFLICT"
        ? "Traceyard project files were modified or conflicting, so Traceyard left them in place."
        : hasError
          ? "Traceyard uninstall encountered errors on one or more configurations."
          : legacyOnly
            ? "Legacy global Traceyard instruction blocks and local MCP entries were removed without touching project files, unrelated settings, or hosted credentials."
            : "Traceyard project integration, local MCP entries, legacy managed instructions, and stored credentials were removed without touching unrelated settings.",
  };
}

export function formatSetupResult(result) {
  const lines = [`Traceyard setup: ${result.status}`, result.summary];
  if (result.projectIntegration) {
    const integration = result.projectIntegration;
    lines.push(
      `\nProject integration (${integration.version ?? VERSION}): ${integration.status}` +
        (integration.repositoryRoot ? ` — ${integration.repositoryRoot}` : ""),
    );
    for (const file of integration.files ?? []) {
      lines.push(`  ${file.status}: ${file.path}`);
    }
    for (const conflict of integration.conflicts ?? []) {
      lines.push(`  CONFLICT: ${conflict.path} — ${conflict.reason}`);
    }
  }
  if (result.legacyInstructions?.removed.length) {
    lines.push(
      `\nRemoved legacy global instruction blocks: ${result.legacyInstructions.removed.join(", ")}`,
    );
  }
  for (const error of result.legacyInstructions?.errors ?? []) {
    lines.push(`Legacy global instruction cleanup warning: ${error}`);
  }
  for (const item of result.results ?? []) {
    lines.push(`\n${item.agent}: ${item.status}`);
    if (item.mcpPath) lines.push(`Local MCP config (${item.mcpStatus}): ${item.mcpPath}`);
    if (item.error) lines.push(`Error: ${item.error}`);
  }
  if (result.local) {
    lines.push(
      `\nLocal MCP: ${result.local.verified ? `verified (${result.local.mcp.toolCount} tools)` : `failed (${result.local.mcp?.error ?? "unknown error"})`}`,
    );
  }
  if (result.hosted) {
    lines.push(
      `Hosted (${result.hosted.origin}): ${result.hosted.status} — ${result.hosted.summary}`,
    );
    if (result.hosted.browserUrl) lines.push(`Authorize repository: ${result.hosted.browserUrl}`);
  }
  if (result.next) lines.push(`\n${result.next}`);
  return lines.join("\n");
}
