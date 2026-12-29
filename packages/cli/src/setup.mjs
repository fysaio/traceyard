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
import { discoverUnifiedCapabilities, HOSTED_TOOLS, LOCAL_TOOLS } from "./routing.mjs";
import { VERSION } from "./version.mjs";

export const TRACEYARD_RULE =
  "When diagnosing test failures, checking code changes, or verifying fixes, use the unified Traceyard MCP tools (start with `discover`). Use local tools (`plan`, `run`, `reproduce`, `check`, `verify`, `guard`) for working-tree edits without uploading uncommitted changes; use hosted tools (`investigate`, `verify` with `investigationId`, `assurance_context`, `assess_change`) for pushed commits and persistent project assurance. Never misrepresent evidence scope or trust (`LOCAL_PROVISIONAL` vs `HOSTED_UNATTESTED`), and never claim a check passed unless its result establishes that fact.";

const START = "<!-- traceyard:setup:start -->";
const END = "<!-- traceyard:setup:end -->";
const BLOCK = `${START}\n${TRACEYARD_RULE}\n${END}`;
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
    if (await fileExists(antigravityPath) || (await directoryExists(join(geminiDir, "antigravity")))) {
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

function updateManagedBlock(current) {
  const starts = current.split(START).length - 1;
  const ends = current.split(END).length - 1;
  if (starts !== ends || starts > 1)
    throw new Error("The existing TraceYard instruction markers are incomplete or duplicated.");
  if (starts === 1) {
    const start = current.indexOf(START);
    const end = current.indexOf(END) + END.length;
    const updated = current.slice(0, start) + BLOCK + current.slice(end);
    return { text: updated, changed: updated !== current };
  }
  const separator =
    current.length === 0
      ? ""
      : current.endsWith("\n\n")
        ? ""
        : current.endsWith("\n")
          ? "\n"
          : "\n\n";
  return { text: `${current}${separator}${BLOCK}\n`, changed: true };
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

async function writeManagedInstruction(file) {
  const current = (await existingText(file)) ?? "";
  const update = updateManagedBlock(current);
  if (!update.changed) return { path: file, changed: false };
  await atomicWritePreservingMode(file, update.text, 0o600);
  return { path: file, changed: true };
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
      throw new Error(`Existing MCP configuration at ${file} is not valid JSON. Repair it manually before retrying.`);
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
  if (!parsed?.mcpServers || !Object.prototype.hasOwnProperty.call(parsed.mcpServers, "traceyard")) {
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
      current.length === 0 ? "" : current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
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
  let instructionResult;
  let mcpResult = { status: "SKIPPED", changed: false, path: null };
  const errors = [];

  try {
    if (agent === "cursor") {
      instructionResult = {
        status: "MANUAL_REQUIRED",
        changed: false,
        path: null,
        instruction: TRACEYARD_RULE,
        next: "In Cursor, open Customize → Rules → User Rules and add the TraceYard rule shown below.",
      };
    } else {
      const file = await instructionPath(agent, env);
      const written = await writeManagedInstruction(file);
      instructionResult = {
        status: written.changed ? "INSTALLED" : "ALREADY_INSTALLED",
        changed: written.changed,
        path: written.path,
      };
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    instructionResult = { status: "ERROR", changed: false, path: null };
  }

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
  const status = hasError
    ? "ERROR"
    : instructionResult.status === "MANUAL_REQUIRED"
      ? "MANUAL_REQUIRED"
      : instructionResult.changed || mcpResult.changed
        ? "INSTALLED"
        : "ALREADY_INSTALLED";

  return {
    agent,
    status,
    changed: instructionResult.changed || mcpResult.changed,
    path: instructionResult.path,
    mcpPath: mcpResult.path,
    mcpStatus: mcpResult.status,
    instructionStatus: instructionResult.status,
    ...(instructionResult.instruction ? { instruction: instructionResult.instruction } : {}),
    ...(hasError ? { error: errors.join("; ") } : {}),
    next: hasError
      ? "Resolve the configuration file issue above and re-run `npx -y traceyard setup`."
      : agent === "cursor"
        ? "MCP configured automatically. Optionally add the User Rule in Cursor → Customize → Rules → User Rules, then reload MCP."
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
    if (selected.length === 0) {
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
        status: "NEEDS_SELECTION",
        exitCode: 2,
        agents: [],
        detectedAgents: [],
        results: [],
        repositoryFilesModified: false,
        repository: discovery.repository,
        summary: "No supported coding agent configuration directory was detected.",
        next: "Run `npx -y traceyard setup --agent claude|codex|antigravity|cursor|all` for the agent you use.",
      };
    }
  } else {
    const parts = requested.split(",").map((s) => s.trim()).filter(Boolean);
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

  const discovery = await discoverUnifiedCapabilities({
    cwd,
    origin: normalizedOrigin,
    env,
    store,
    fetcher,
    skipHostedProbe: true,
  });

  // Stage B: Local installation & MCP verification
  const mcpEntry = buildMcpEntry(mcpCommand);
  const results = [];
  for (const item of selected) {
    results.push(await configureAgent(item, env, mcpEntry));
  }
  const hasAgentError = results.some((r) => r.status === "ERROR");
  const needsManual = results.some((r) => r.status === "MANUAL_REQUIRED");

  const localVerification = await verifyLocalMcp({
    repo: discovery.repository.root ?? cwd,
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
    const isUnmockedVitest = Boolean(env.VITEST) && loginFn === loginWithOAuth && hostedAuth !== "force";
    if (!credential && !isUnmockedVitest) {
      try {
        await loginFn({
          origin: normalizedOrigin,
          env,
          store,
          fetcher,
          clientName: selected.length === 1 ? `Traceyard (${selected[0]})` : "Traceyard CLI",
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

  // Stage D & E: Overall status & verification
  const localOk = !hasAgentError && localVerification.ok;
  const hostedOk = hostedResult.verified;
  let status;
  let exitCode;
  if (hasAgentError || !localVerification.ok) {
    status = "ERROR";
    exitCode = 1;
  } else if (needsManual && !hostedOk) {
    status = "MANUAL_REQUIRED";
    exitCode = 2;
  } else if (hostedAuth === "skip") {
    status = needsManual ? "MANUAL_REQUIRED" : "LOCAL_READY";
    exitCode = needsManual ? 2 : 0;
  } else if (hostedOk) {
    status = needsManual ? "MANUAL_REQUIRED" : "READY";
    exitCode = needsManual ? 2 : 0;
  } else {
    status = "LOCAL_READY";
    exitCode = 0;
  }

  const summary =
    status === "READY"
      ? "Traceyard local and hosted integrations are configured and verified."
      : status === "LOCAL_READY"
        ? "Local Traceyard is configured and verified; hosted access needs authorization."
        : status === "MANUAL_REQUIRED"
          ? "MCP configuration is ready; Cursor requires the documented User Rules UI step."
          : "Traceyard setup encountered errors configuring one or more integrations.";

  const next =
    status === "READY"
      ? "Start a new agent session (or reload MCP) and ask your agent to run Traceyard."
      : hostedResult.browserUrl
        ? `Open ${hostedResult.browserUrl} to authorize repository access, then reload MCP.`
        : hostedResult.next ?? "Resolve the reported issue and re-run `npx -y traceyard setup`.";

  return {
    command: "setup",
    status,
    exitCode,
    agents: selected,
    detectedAgents,
    results,
    repositoryFilesModified: false,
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
    const instructionConfigured = instrRaw ? instrRaw.includes(START) && instrRaw.includes(END) : false;
    agentChecks.push({
      agent,
      detected: present,
      mcpPath: mcpTarget?.path ?? null,
      mcpConfigured,
      mcpError,
      instructionPath: instrFile,
      instructionConfigured,
    });
  }

  const discovery = await discoverUnifiedCapabilities({
    cwd,
    origin: normalizedOrigin,
    env,
    store,
    fetcher,
  });
  const localMcp = await verifyLocalMcp({
    repo: discovery.repository.root ?? cwd,
    env,
    origin: normalizedOrigin,
    fetcher,
  });

  const healthy =
    localMcp.ok &&
    agentChecks.every((c) => !c.mcpError) &&
    agentChecks.some((c) => c.mcpConfigured);

  return {
    command: "doctor",
    status: healthy ? "HEALTHY" : "NEEDS_ATTENTION",
    exitCode: healthy ? 0 : 1,
    origin: normalizedOrigin,
    agents: agentChecks,
    localMcp,
    repository: discovery.repository,
    hosted: discovery.hosted,
  };
}

export async function uninstallTraceyard({
  agent = "all",
  revokeHosted = true,
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const requested = String(agent || "all").toLowerCase();
  const targets = requested === "all" ? AGENTS : requested.split(",").map((s) => s.trim()).filter((a) => AGENTS.includes(a));
  const results = [];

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
  if (revokeHosted) {
    authRevoked = await revokeStoredAuth({ origin: normalizedOrigin, env, store, fetcher });
  }

  const hasError = results.some((r) => r.errors.length > 0);
  return {
    command: "uninstall",
    status: hasError ? "ERROR" : "DISCONNECTED",
    exitCode: hasError ? 1 : 0,
    results,
    hosted: authRevoked,
    summary: hasError
      ? "Traceyard uninstall encountered errors on one or more configurations."
      : "Traceyard MCP entries, managed instructions, and stored credentials were removed without touching unrelated settings.",
  };
}

export function formatSetupResult(result) {
  const lines = [`Traceyard setup: ${result.status}`, result.summary];
  for (const item of result.results ?? []) {
    lines.push(`\n${item.agent}: ${item.status}`);
    if (item.mcpPath) lines.push(`MCP config (${item.mcpStatus}): ${item.mcpPath}`);
    if (item.path) lines.push(`Personal instructions (${item.instructionStatus}): ${item.path}`);
    if (item.next) lines.push(item.next);
    if (item.error) lines.push(`Error: ${item.error}`);
    if (item.agent === "cursor" && item.instruction)
      lines.push(
        `\nAdd this rule in Cursor → Customize → Rules → User Rules:\n\n${item.instruction}`,
      );
  }
  if (result.local) {
    lines.push(
      `\nLocal MCP: ${result.local.verified ? `verified (${result.local.mcp.toolCount} tools)` : `failed (${result.local.mcp?.error ?? "unknown error"})`}`,
    );
  }
  if (result.hosted) {
    lines.push(`Hosted (${result.hosted.origin}): ${result.hosted.status} — ${result.hosted.summary}`);
    if (result.hosted.browserUrl) lines.push(`Authorize repository: ${result.hosted.browserUrl}`);
  }
  if (result.status === "NEEDS_SELECTION" || result.status === "ERROR") lines.push(result.next);
  lines.push("\nNo repository files were modified.");
  return lines.join("\n");
}
