import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { matchTestPath } from "../../core/src/ci-link.mjs";
import { validPytestCase } from "../../core/src/pytest.mjs";
import { ensureCommit } from "../../core/src/worktree.mjs";
import { BlockedError, UsageError } from "./errors.mjs";
import {
  changedFiles,
  changedThroughLinks,
  filesAtCommit,
  githubRepository,
  headCommit,
  onFirstParentLine,
  showFile,
  hasUncommittedChanges,
  repositoryRoot,
  resolveCommit,
  worktreeChanged,
  worktreeSnapshot,
} from "./git.mjs";
import { newRequestId, repositoryId, singleRunEnvelope, verifyEnvelope } from "./evidence.mjs";
import { githubAuth, resolveActionsLink } from "./github.mjs";
import { listReceipts, readReceipt, receiptMarkdown, writeReceipt } from "./receipt.mjs";
import { cacheDirectory, listEvidence, readEvidence, runTest } from "./run.mjs";
import { cleanOutput, compactFailure } from "./compact.mjs";
import {
  checkVerdict,
  EXIT,
  exitCodeFor,
  guardRecheckVerdict,
  guardVerdict,
  receiptTest,
  reproVerdict,
  verifyVerdict,
} from "./verdicts.mjs";
import { VERSION } from "./version.mjs";
import { diagnoseSetup, formatSetupResult, setupTraceyard, uninstallTraceyard } from "./setup.mjs";
import { discoverRepository } from "../../core/src/capabilities.mjs";
import {
  appendWorkflowExecution,
  createWorkflowPlan,
  latestWorkflow,
  refreshWorkflow,
  workflowPage,
  workflowReferenceIsValid,
} from "./workflow.mjs";

const HELP = `traceyard ${VERSION}: unified local and hosted verification for coding agents.

Usage:
  traceyard setup [--local-only]                              Install the project integration, local MCP, and hosted auth
  traceyard doctor [--repo <dir>]                              Verify project integration, local MCP & hosted diagnostics
  traceyard uninstall [--legacy-only] [--keep-auth]            Remove Traceyard integration and revoke credentials
  traceyard auth <status|login|logout>                         Manage hosted GitHub OAuth credentials
  traceyard discover                                           Describe repository capabilities without executing code
  traceyard plan [--base <sha>]                                Persist a bounded change-aware plan for the current tree
  traceyard run [check-id] [--plan <workflow-id>]              Run one supported test from the current plan
  traceyard repro [test] [--at <sha> | --from <actions-url>]   Rerun the failing test at the exact commit
  traceyard check [test]                                       Run the test against your working tree
  traceyard verify [test] [--before <sha>] [--after <sha>]     Failed before, passes now, test untouched
  traceyard guard [receipt] [--before <sha>]                   Rerun the receipt's test; exit 0 if it is still fixed at HEAD
  traceyard explain [evidence] [--failure <n>]                 The failure, where it happened, and the source there
  traceyard inspect [evidence] [--offset <n>] [--limit <n>] [--surface-offset <n>]    Inspect logs or page workflow surfaces
  traceyard receipt [id]                                       Show the latest (or a given) receipt
  traceyard mcp                                                Serve unified local + hosted tools over MCP (stdio)

Options:
  --case <name>      Pytest case to run, e.g. TestCart::test_total
  --json             Print one JSON object on stdout (see docs/CLI.md)
  --log              Include the last lines of test output
  --fetch            Allow git to fetch a commit that isn't in this clone
  --install          Install dependencies in your working tree if they're missing (check)
  --fresh            Ignore cached results for the same commit and test
  --timeout <sec>    Time limit for one run or OAuth callback (default 180)
  --repo <dir>       Repository to use (default: current directory)
  --base <sha>       Base commit for plan (defaults to the last commit or its parent)
  --plan <id>        Select a persisted workflow plan for run or inspect
  --surface-offset <n>  Page affected surfaces in workflow inspection
  --surface-limit <n>   Number of affected surfaces to return (maximum 20)
  --agent <name>     Optional local MCP registration target for setup (auto detects claude, codex, antigravity, cursor)
  --origin <url>     Hosted Traceyard server URL (default: https://traceyard.pilotsaviour229.workers.dev)
  --local-only       Skip hosted GitHub OAuth during setup
  --legacy-only      With uninstall, remove only legacy global MCP entries and instruction blocks
  --no-browser       Print the authorization URL instead of opening a browser
  --reauth           Force fresh hosted GitHub OAuth during setup
  --keep-auth        Keep stored hosted credentials during uninstall
  -h, --help         Show this help
  -v, --version      Show the version

Exit codes: 0 reproduced/passed/fixed, 1 failing/unverified, 2 needs review, 3 blocked, 64 usage error.`;

const options = {
  at: { type: "string" },
  from: { type: "string" },
  before: { type: "string" },
  after: { type: "string" },
  case: { type: "string" },
  failure: { type: "string" },
  base: { type: "string" },
  plan: { type: "string" },
  offset: { type: "string" },
  limit: { type: "string" },
  "surface-offset": { type: "string" },
  "surface-limit": { type: "string" },
  json: { type: "boolean", default: false },
  log: { type: "boolean", default: false },
  fetch: { type: "boolean", default: false },
  install: { type: "boolean", default: false },
  fresh: { type: "boolean", default: false },
  timeout: { type: "string" },
  repo: { type: "string" },
  agent: { type: "string" },
  origin: { type: "string" },
  "local-only": { type: "boolean", default: false },
  "no-browser": { type: "boolean", default: false },
  reauth: { type: "boolean", default: false },
  "keep-auth": { type: "boolean", default: false },
  "legacy-only": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
};

const defaults = { json: false, log: false, fetch: false, install: false, fresh: false };

/** Flags that only make sense for some commands. Everything else applies everywhere. */
const allowed = {
  discover: [],
  plan: ["base"],
  run: ["plan"],
  repro: ["at", "from", "case"],
  check: ["case"],
  verify: ["before", "after", "case"],
  guard: ["before"],
  explain: ["failure"],
  inspect: ["offset", "limit", "plan", "surfaceOffset", "surfaceLimit"],
  receipt: [],
};
const commandFlags = [
  "at",
  "from",
  "before",
  "after",
  "case",
  "failure",
  "offset",
  "limit",
  "surfaceOffset",
  "surfaceLimit",
  "base",
  "plan",
];

const MAX_FAILURES = 5;
const MAX_MESSAGE = 600;
const MAX_OUTPUT = 4000;
const SLICE_DEFAULT = 3000;
const SLICE_MAX = 4000;

/** Agent-facing run shape: bounded so a whole result stays well under 1,500 tokens. */
function publicRun(role, run, { log }, root) {
  const compacted = run.failures.map((f) => ({ ...f, message: compactFailure(f.message, root) }));
  const failures = compacted
    .slice(0, MAX_FAILURES)
    .map(({ file, name, message }) => ({ file, name, message: message.slice(0, MAX_MESSAGE) }));
  return {
    role,
    commit: run.commit,
    workingTree: run.commit === null,
    status: run.status,
    counts: run.counts,
    failures,
    truncated:
      run.truncated ||
      run.failures.length > MAX_FAILURES ||
      compacted.some((f) => f.message.length > MAX_MESSAGE),
    durationMs: run.durationMs,
    cached: run.cached,
    dependencies: run.dependencies,
    evidenceId: run.evidenceId ?? null,
    message: cleanOutput(run.message, root).slice(0, MAX_MESSAGE),
    ...(log ? { output: cleanOutput(run.output, root).slice(-MAX_OUTPUT) } : {}),
  };
}

async function stateDirectory(root) {
  const dir = join(root, ".traceyard");
  await mkdir(dir, { recursive: true });
  // Keep local evidence out of commits without touching the project's .gitignore.
  await writeFile(join(dir, ".gitignore"), "*\n");
  return dir;
}

async function lastRepro(stateDir) {
  try {
    return JSON.parse(await readFile(join(stateDir, "last-repro.json"), "utf8"));
  } catch {
    return null;
  }
}

async function lastWorkflowTest(stateDir) {
  const workflow = await latestWorkflow(stateDir);
  if (!workflow) return null;
  const execution = [...workflow.executions]
    .reverse()
    .find((item) => item.phase === "run" && item.checkId);
  if (!execution) return null;
  const check = workflow.plan.selected.find((item) => item.id === execution.checkId);
  return check?.invocation?.kind === "test-file"
    ? { path: check.invocation.path, case: null, last: null }
    : null;
}

function testArgument(value, cwd, root) {
  if (!value) return null;
  const path = relative(root, resolve(cwd, value)).split("\\").join("/");
  if (!path || path.startsWith("..") || isAbsolute(path))
    throw new UsageError(`The test file ${value} is outside this repository.`);
  return path;
}

async function commitArgument(root, ref, flag, fetch) {
  if (!ref) return null;
  if (/^[0-9a-f]{40}$/i.test(ref)) return ref.toLowerCase();
  const sha = await resolveCommit(root, ref);
  if (sha) return sha;
  if (/^[0-9a-f]{7,39}$/i.test(ref) && fetch)
    throw new UsageError(`Pass the full 40-character SHA for ${flag} so Traceyard can fetch it.`);
  throw new UsageError(
    `${flag} ${ref} is not a commit in this clone.` +
      (/^[0-9a-f]{7,40}$/i.test(ref) ? " Pass --fetch to download it." : ""),
  );
}

function text(result) {
  if (result.command === "receipt" && result.receipt?.markdown)
    return [result.receipt.markdown.trimEnd(), ...result.warnings.map((w) => "Note: " + w)].join(
      "\n",
    );
  const icon = { 0: "✔", 1: "✖", 2: "!", 3: "■" }[result.exitCode] ?? "✖";
  const lines = [`${icon} ${result.verdict}: ${result.summary}`];
  for (const run of result.runs) {
    const where = run.commit ? run.commit : "working tree";
    const counts = `${run.counts.passed} passed, ${run.counts.failed} failed, ${run.counts.skipped} skipped`;
    lines.push(
      `  ${run.role.padEnd(9)} ${where}  ${run.status.toLowerCase()} (${counts}, ${(run.durationMs / 1000).toFixed(1)}s${run.cached ? ", cached" : ""})`,
    );
    for (const failure of run.failures.slice(0, 3)) {
      lines.push(`    - ${failure.name}`);
      const messageLines = failure.message.split("\n").filter((l) => l.trim());
      // Prefer the assertion line (Pytest prints it after "E "), else the first line.
      const first = messageLines.find((l) => /^E\s/.test(l.trim())) ?? messageLines[0];
      if (first) lines.push(`      ${first.trim().slice(0, 200)}`);
    }
    if (run.output) lines.push("", run.output.trimEnd(), "");
  }
  if (result.explanation) {
    const { failure, location, source } = result.explanation;
    lines.push(`  Failure ${failure.index} of ${failure.of}: ${failure.name}`);
    if (location) lines.push(`  At ${location.path}:${location.line}`);
    lines.push("", failure.message.trimEnd());
    if (source) lines.push("", source.text);
    lines.push("");
  }
  if (result.items)
    for (const item of result.items)
      lines.push(
        `  ${item.kind.padEnd(8)} ${item.id}  ${String(item.status).toLowerCase()}  ${item.test ?? ""}${item.commit ? " @ " + item.commit.slice(0, 12) : ""}`,
      );
  if (result.evidence) lines.push("", result.evidence.text.trimEnd(), "");
  if (result.changedTests?.length)
    lines.push(`  Test files changed: ${result.changedTests.join(", ")}`);
  if (result.receipt) lines.push(`  Receipt: ${result.receipt.markdownPath}`);
  if (result.profile) {
    lines.push(
      `  Repository: ${result.profile.repository.root}`,
      `  Package manager: ${result.profile.packageManager.name} (${result.profile.packageManager.source})`,
      `  Workspaces: ${result.profile.workspaces.length}; candidate tests: ${result.profile.entryPoints.length}`,
      `  Policy: ${result.profile.policy.status}; CI workflows: ${result.profile.ci.workflows.length}`,
    );
  }
  if (result.workflow) {
    const { workflowId, state, plan } = result.workflow;
    lines.push(`  Workflow: ${workflowId} (${state})`);
    if (plan) {
      lines.push(
        `  Plan: ${plan.planId}; ${plan.selectedCount} selected, ${plan.omittedCount} omitted; coverage ${plan.coverage.status}.`,
      );
      for (const check of plan.checks.slice(0, 8))
        lines.push(
          `    ${check.decision.padEnd(8)} ${check.id}  ${check.target} — ${check.reason}`,
        );
      for (const surface of plan.affectedSurfaces)
        lines.push(`    surface  ${surface.kind.padEnd(18)} ${surface.path}`);
      if (plan.affectedSurfacePage.nextOffset !== null)
        lines.push(
          `    More affected surfaces: traceyard inspect --plan ${workflowId} --surface-offset ${plan.affectedSurfacePage.nextOffset}`,
        );
    }
  }
  for (const warning of result.warnings) lines.push(`  Note: ${warning}`);
  lines.push(`Next: ${result.next}`);
  return lines.join("\n");
}

/**
 * Entry point. Returns the process exit code. `io` lets tests capture output;
 * `env` and `fetcher` let tests run without real GitHub access.
 */
export async function main(argv, io = defaultIo(), { env = process.env, fetcher } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    return emit(usageResult(error.message, null), argv.includes("--json"), io);
  }
  const { values: parsedValues, positionals } = parsed;
  const values = {
    ...parsedValues,
    surfaceOffset: parsedValues["surface-offset"],
    surfaceLimit: parsedValues["surface-limit"],
  };
  if (values.version) {
    io.stdout(VERSION);
    return EXIT.OK;
  }
  const [command, ...rest] = positionals;
  if (values.help || !command || command === "help") {
    io.stdout(HELP);
    return command || values.help ? EXIT.OK : EXIT.USAGE;
  }
  if (command === "setup") {
    if (rest.length)
      return emit(
        usageResult("traceyard setup takes no positional arguments.", "setup"),
        values.json,
        io,
      );
    const allowedSetupFlags = new Set([
      "json",
      "agent",
      "repo",
      "origin",
      "local-only",
      "no-browser",
      "reauth",
      "timeout",
    ]);
    const invalid = Object.entries(parsedValues).find(
      ([key, value]) => !allowedSetupFlags.has(key) && value !== false && value !== undefined,
    )?.[0];
    if (invalid)
      return emit(
        usageResult(`--${invalid} doesn't apply to traceyard setup.`, "setup"),
        values.json,
        io,
      );
    const timeoutSec = values.timeout === undefined ? 180 : Number(values.timeout);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) {
      return emit(
        usageResult("--timeout must be an integer between 1 and 600 seconds.", "setup"),
        values.json,
        io,
      );
    }
    const result = await setupTraceyard({
      agent: values.agent ?? "auto",
      repo: values.repo,
      origin: values.origin,
      hostedAuth: parsedValues["local-only"] ? "skip" : parsedValues.reauth ? "force" : "auto",
      openBrowser: !parsedValues["no-browser"],
      timeoutMs: timeoutSec * 1000,
      onAuthorizationUrl: ({ url, opened }) => {
        if (!values.json) {
          io.stderr(
            opened
              ? `Opening browser for GitHub authorization:\n  ${url}`
              : `Open this URL in your browser to authorize Traceyard with GitHub:\n  ${url}`,
          );
        }
      },
      env,
      fetcher,
    });
    io.stdout(values.json ? JSON.stringify(result) : formatSetupResult(result));
    return result.exitCode;
  }
  if (command === "doctor") {
    if (rest.length)
      return emit(
        usageResult("traceyard doctor takes no positional arguments.", "doctor"),
        values.json,
        io,
      );
    const result = await diagnoseSetup({ repo: values.repo, origin: values.origin, env, fetcher });
    if (values.json) {
      io.stdout(JSON.stringify(result));
    } else {
      const integration = result.projectIntegration;
      const lines = [
        `Traceyard doctor: ${result.status}`,
        `Origin: ${result.origin}`,
        `Repository: ${result.repository.detected ? `${result.repository.root}${result.repository.selectedRepository ? ` (${result.repository.selectedRepository})` : ""}` : "none"}`,
        `Project integration: ${integration.status}${integration.version ? ` (v${integration.version})` : ""}${integration.repositoryRoot ? ` — ${integration.repositoryRoot}` : ""}`,
      ];
      for (const check of integration.checks ?? []) {
        lines.push(
          `  ${check.path}: ${check.state ?? check.status}${check.reason ? ` — ${check.reason}` : ""}`,
        );
      }
      lines.push(
        `Local MCP: ${result.localMcp.ok ? `ok (${result.localMcp.toolCount} tools)` : `failed (${result.localMcp.error})`}`,
        `Hosted: ${result.hosted.status} — ${result.hosted.summary}`,
      );
      for (const a of result.agents) {
        if (a.detected || a.mcpConfigured || a.instructionConfigured || a.mcpError) {
          lines.push(
            `  ${a.agent}: detected=${a.detected}, mcp=${a.mcpError ? `error(${a.mcpError})` : a.mcpConfigured}, legacyInstructions=${a.instructionConfigured}`,
          );
        }
      }
      for (const warning of result.warnings ?? []) lines.push(`Warning: ${warning}`);
      io.stdout(lines.join("\n"));
    }
    return result.exitCode;
  }
  if (command === "uninstall" || command === "disconnect") {
    if (rest.length)
      return emit(
        usageResult(`traceyard ${command} takes no positional arguments.`, command),
        values.json,
        io,
      );
    const legacyOnly = Boolean(parsedValues["legacy-only"]);
    const result = await uninstallTraceyard({
      agent: values.agent ?? "all",
      revokeHosted: !legacyOnly && !parsedValues["keep-auth"],
      legacyOnly,
      repo: values.repo,
      origin: values.origin,
      env,
      fetcher,
    });
    if (values.json) {
      io.stdout(JSON.stringify(result));
    } else {
      const lines = [`Traceyard ${command}: ${result.status}`, result.summary];
      for (const file of result.project?.files ?? []) {
        lines.push(`  ${file.status}: ${file.path}`);
      }
      for (const conflict of result.project?.conflicts ?? []) {
        lines.push(`  CONFLICT: ${conflict.path} — ${conflict.reason ?? "modified"}`);
      }
      for (const entry of result.results ?? []) {
        if (entry.instructionRemoved || entry.mcpRemoved || entry.errors.length) {
          lines.push(
            `  ${entry.agent}: instructionsRemoved=${entry.instructionRemoved}, mcpRemoved=${entry.mcpRemoved}${entry.errors.length ? `, errors=${entry.errors.join("; ")}` : ""}`,
          );
        }
      }
      io.stdout(lines.join("\n"));
    }
    return result.exitCode;
  }
  if (command === "auth") {
    const sub = rest[0] ?? "status";
    if (rest.length > 1 || !["status", "login", "logout"].includes(sub)) {
      return emit(
        usageResult("Usage: traceyard auth <status|login|logout>", "auth"),
        values.json,
        io,
      );
    }
    const { loginWithOAuth, revokeStoredAuth } = await import("./auth.mjs");
    const { createCredentialStore, normalizeOrigin } = await import("./credentials.mjs");
    const { probeHostedCapabilities } = await import("./hosted-mcp.mjs");
    const { inspectRepositoryContext } = await import("./routing.mjs");
    const targetOrigin = normalizeOrigin(values.origin, env);
    const store = createCredentialStore({ env });
    if (sub === "logout") {
      const res = await revokeStoredAuth({ origin: targetOrigin, env, store, fetcher });
      const out = { command: "auth", action: "logout", status: "DISCONNECTED", ...res };
      io.stdout(values.json ? JSON.stringify(out) : `Signed out of ${targetOrigin}.`);
      return EXIT.OK;
    }
    if (sub === "login") {
      const timeoutSec = values.timeout === undefined ? 180 : Number(values.timeout);
      const creds = await loginWithOAuth({
        origin: targetOrigin,
        env,
        store,
        fetcher,
        timeoutMs: timeoutSec * 1000,
        openBrowser: !parsedValues["no-browser"],
        onAuthorizationUrl: ({ url, opened }) => {
          if (!values.json) {
            io.stderr(opened ? `Opening browser: ${url}` : `Open in browser: ${url}`);
          }
        },
      });
      const out = {
        command: "auth",
        action: "login",
        status: "AUTHENTICATED",
        origin: targetOrigin,
        backend: creds.backend,
        expiresAt: creds.expiresAt,
      };
      io.stdout(
        values.json
          ? JSON.stringify(out)
          : `Authenticated with ${targetOrigin} (${creds.backend}).`,
      );
      return EXIT.OK;
    }
    const repoCtx = await inspectRepositoryContext(
      values.repo ? resolve(values.repo) : process.cwd(),
    );
    const probe = await probeHostedCapabilities({
      origin: targetOrigin,
      repository: repoCtx.selectedRepository,
      env,
      store,
      fetcher,
    });
    const out = { command: "auth", action: "status", ...probe };
    io.stdout(
      values.json
        ? JSON.stringify(out)
        : `${probe.status}: ${probe.summary}${probe.browserUrl ? `\n${probe.browserUrl}` : ""}`,
    );
    return EXIT.OK;
  }
  if (values.agent !== undefined)
    return emit(
      usageResult("--agent applies only to traceyard setup or uninstall.", knownCommand(command)),
      values.json,
      io,
    );
  if (command === "mcp") {
    if (rest.length) return emit(usageResult("traceyard mcp takes no arguments.", null), false, io);
    const { serveMcp } = await import("./mcp.mjs");
    await serveMcp({ repo: values.repo, env, fetcher, origin: values.origin });
    return EXIT.OK;
  }
  if (rest.length > 1)
    return emit(
      usageResult("Pass one test path or check identifier at a time.", knownCommand(command)),
      values.json,
      io,
    );
  const progress = values.json ? undefined : (message) => io.stderr(message);
  const result = await execute(command, values, rest[0], { env, fetcher, progress });
  if (result.exitCode === EXIT.INTERNAL) {
    io.stderr(`traceyard: unexpected error: ${result.summary}`);
    return EXIT.INTERNAL;
  }
  return emit(result, values.json, io);
}

const knownCommand = (command) => (command in allowed ? command : null);

/**
 * Run one command and return its result object. Shared by the command line and
 * the MCP server, so both always agree. Never throws: usage problems become
 * ERROR, unexpected failures become exit code 70.
 */
export async function execute(
  command,
  input = {},
  testInput,
  { env = process.env, fetcher, progress } = {},
) {
  const values = { ...defaults, ...input };
  try {
    if (!(command in allowed))
      throw new UsageError(`Unknown command "${command}". Run traceyard --help.`);
    for (const flag of commandFlags)
      if (values[flag] !== undefined && !allowed[command].includes(flag))
        throw new UsageError(`--${flag} doesn't apply to traceyard ${command}.`);
    if (values.case !== undefined && !validPytestCase(values.case))
      throw new UsageError(
        "--case takes a Pytest case like TestCart::test_total, without the file path.",
      );
    const timeoutSeconds = values.timeout === undefined ? 180 : Number(values.timeout);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600)
      throw new UsageError("--timeout takes a whole number of seconds between 1 and 3600.");
    for (const flag of ["offset", "limit", "surfaceOffset", "surfaceLimit", "failure"])
      if (values[flag] !== undefined && !/^\d+$/.test(String(values[flag])))
        throw new UsageError(`--${flag} takes a whole number.`);
    const cwd = await realpath(resolve(values.repo ?? process.cwd())).catch(() =>
      resolve(values.repo ?? process.cwd()),
    );
    const root = await repositoryRoot(cwd);
    if (!root) throw new UsageError("Run traceyard inside a git repository, or pass --repo <dir>.");
    const stateDir = await stateDirectory(root);
    const context = {
      root,
      cwd,
      stateDir,
      values,
      testInput,
      progress,
      timeoutMs: timeoutSeconds * 1000,
      env,
      fetcher,
      requestId: newRequestId(),
      startedAt: new Date().toISOString(),
    };
    const result = await handlers[command](context);
    return { schemaVersion: 1, command, ...result, exitCode: exitCodeFor(result.verdict) };
  } catch (error) {
    if (error instanceof UsageError) return usageResult(error.message, knownCommand(command));
    if (error instanceof BlockedError)
      return {
        schemaVersion: 1,
        command,
        verdict: "BLOCKED",
        exitCode: EXIT.BLOCKED,
        summary: error.message,
        next: "Fix what blocked the run, then rerun the same command.",
        test: null,
        runs: [],
        warnings: [],
      };
    return {
      schemaVersion: 1,
      command: knownCommand(command),
      verdict: "ERROR",
      exitCode: EXIT.INTERNAL,
      summary: String(error?.stack ?? error),
      next: "This is a bug in Traceyard. Please report it with the command you ran.",
      test: null,
      runs: [],
      warnings: [],
    };
  }
}

function usageResult(message, command) {
  return {
    schemaVersion: 1,
    command,
    verdict: "ERROR",
    exitCode: EXIT.USAGE,
    summary: message,
    next: "Run traceyard --help for usage.",
    test: null,
    runs: [],
    warnings: [],
  };
}

function emit(result, json, io) {
  if (json) io.stdout(JSON.stringify(result));
  else if (result.verdict === "ERROR") io.stderr(`traceyard: ${result.summary}`);
  else io.stdout(text(result));
  return result.exitCode;
}

function defaultIo() {
  return {
    stdout: (line) => process.stdout.write(line + "\n"),
    stderr: (line) => process.stderr.write(line + "\n"),
  };
}

const runOptions = (ctx) => ({
  repo: ctx.root,
  stateDir: ctx.stateDir,
  fetch: ctx.values.fetch,
  fresh: ctx.values.fresh,
  timeoutMs: ctx.timeoutMs,
  progress: ctx.progress,
  env: ctx.env,
  cacheDir: cacheDirectory(ctx.env),
});

/**
 * The one file at `commit` that a job log's failing test can mean. Anything
 * else is an error, so a monorepo path is never guessed.
 */
async function testPathFromLog(root, commit, logPaths) {
  const files = await filesAtCommit(root, commit);
  const matches = logPaths.map((logPath) => ({ logPath, found: matchTestPath(logPath, files) }));
  const candidates = [...new Set(matches.flatMap((match) => match.found))];
  const missing = matches.filter((match) => !match.found.length).map((match) => match.logPath);
  if (candidates.length === 1 && !missing.length) return candidates[0];
  const list = (paths) =>
    paths.slice(0, 8).join(", ") + (paths.length > 8 ? `, and ${paths.length - 8} more` : "");
  const notFound = missing.length ? ` Not found at ${commit.slice(0, 12)}: ${list(missing)}.` : "";
  if (!candidates.length) throw new UsageError(`${notFound.trim()} Pass the test path.`);
  throw new UsageError(
    `The job log can mean more than one test file. Pick one: ${list(candidates)}.${notFound}`,
  );
}

async function repro(ctx) {
  const { values, root } = ctx;
  if (values.at && values.from) throw new UsageError("Pass either --at or --from, not both.");
  const warnings = [];
  let testPath = testArgument(ctx.testInput, ctx.cwd, root);
  let commit;
  let source;
  if (values.from) {
    const link = await resolveActionsLink(values.from, await githubRepository(root), {
      auth: await githubAuth(ctx.env),
      fetcher: ctx.fetcher,
    });
    source = { jobUrl: link.jobUrl, commit: link.commit, mergeCommit: link.mergeCommit };
    commit = link.commit;
    if (link.mergeCommit)
      warnings.push("CI tested the pull request merge commit, not the branch head.");
    if (!testPath && link.unreadableFailures.length)
      throw new UsageError(
        `The job log has a failure Traceyard can't read as a test path: ${link.unreadableFailures[0]} Pass the test path.`,
      );
    if (!testPath && !link.failingTests.length)
      throw new UsageError("No failing test file was found in the job log. Pass the test path.");
    if (!(await resolveCommit(root, commit))) {
      if (!values.fetch)
        throw new UsageError(
          `The commit CI tested (${commit}) isn't in this clone. Pass --fetch to download it.`,
        );
      if (!testPath)
        await ensureCommit(root, commit, { fetch: true }).catch((error) => {
          throw new BlockedError(error.message);
        });
    }
    if (!testPath) {
      testPath = await testPathFromLog(root, commit, link.failingTests);
      if (!link.failingTests.includes(testPath))
        warnings.push(
          `The job log says ${link.failingTests[0]}; using ${testPath}, the only matching file at that commit.`,
        );
    }
  } else {
    commit = await commitArgument(root, values.at ?? "HEAD", "--at", values.fetch);
  }
  if (!testPath)
    throw new UsageError("Pass the test file to reproduce, e.g. traceyard repro src/cart.test.ts");
  if (!values.at && !values.from && (await hasUncommittedChanges(root)))
    warnings.push("Ran the last commit (HEAD). Your uncommitted changes were not included.");
  const run = await runTest({ ...runOptions(ctx), commit, testPath, testCase: values.case });
  const verdict = reproVerdict(run, testPath, { fromCi: Boolean(source) });
  const test = { path: testPath, case: values.case ?? null };
  const evidenceEnvelope = singleRunEnvelope({
    command: "repro",
    run,
    test,
    repository: repositoryId(await githubRepository(root), root),
    requestId: ctx.requestId,
    next: verdict.next,
    startedAt: ctx.startedAt,
    completedAt: new Date().toISOString(),
  });
  if (run.status !== "BLOCKED")
    await writeFile(
      join(ctx.stateDir, "last-repro.json"),
      JSON.stringify(
        { test: testPath, case: values.case ?? null, commit: run.commit, verdict: verdict.verdict },
        null,
        2,
      ),
    );
  return {
    ...verdict,
    test,
    runs: [publicRun("repro", run, values, root)],
    ...(source ? { source } : {}),
    evidenceEnvelope,
    warnings,
  };
}

async function defaultTest(ctx) {
  const explicit = testArgument(ctx.testInput, ctx.cwd, ctx.root);
  const last = await lastRepro(ctx.stateDir);
  if (explicit) return { path: explicit, case: ctx.values.case ?? null, last };
  if (last?.test) return { path: last.test, case: ctx.values.case ?? last.case ?? null, last };
  const planned = await lastWorkflowTest(ctx.stateDir);
  if (planned) return { path: planned.path, case: ctx.values.case ?? planned.case, last: null };
  if (!last?.test)
    throw new UsageError(
      "Pass the test file, or run `traceyard repro <test>` first so Traceyard remembers it.",
    );
  return { path: last.test, case: ctx.values.case ?? last.case ?? null, last };
}

async function workflowSelection(ctx) {
  const pointer = ctx.values.plan
    ? { workflowId: ctx.values.plan }
    : await latestWorkflow(ctx.stateDir);
  if (!pointer?.workflowId)
    return {
      workflow: null,
      state: "blocked",
      message: "No saved plan was found. Run `traceyard plan` first.",
    };
  if (!workflowReferenceIsValid(pointer.workflowId))
    return {
      workflow: null,
      state: "blocked",
      message: "The workflow reference is invalid. Run `traceyard plan` to create a fresh plan.",
    };
  return refreshWorkflow({
    root: ctx.root,
    stateDir: ctx.stateDir,
    workflowId: pointer.workflowId,
  });
}

function workflowResult(workflow, options = {}) {
  return workflow ? workflowPage(workflow, options) : null;
}

async function planChange(ctx) {
  if (ctx.testInput) throw new UsageError("traceyard plan takes no positional arguments.");
  const base = ctx.values.base
    ? await commitArgument(ctx.root, ctx.values.base, "--base", ctx.values.fetch)
    : undefined;
  let result;
  try {
    result = await createWorkflowPlan({ root: ctx.root, stateDir: ctx.stateDir, base });
  } catch (error) {
    if (
      /500-path bound|No changed paths|at least one commit|repository root changed/i.test(
        error.message,
      )
    )
      return {
        verdict: "BLOCKED",
        summary: error.message,
        next: "Choose a supported base and bounded change set, then run `traceyard plan` again.",
        test: null,
        runs: [],
        warnings: [],
      };
    throw error;
  }
  if (!result.workflow)
    return {
      verdict: result.state === "stale" ? "INCONCLUSIVE" : "BLOCKED",
      summary: result.message,
      next: "Stabilize the working tree or choose a base with explicit changed paths, then replan.",
      test: null,
      runs: [],
      warnings: [],
    };
  const workflow = workflowResult(result.workflow);
  const runnable = result.workflow.plan.selected.find(
    (check) =>
      check.kind === "test" &&
      check.invocation.kind === "test-file" &&
      check.invocation.runner &&
      !check.prerequisites.length,
  );
  return {
    verdict: "AVAILABLE",
    summary: `Saved change-aware plan ${result.workflow.plan.planId}: ${result.workflow.plan.selected.length} selected and ${result.workflow.plan.omitted.length} omitted candidate checks.`,
    next: runnable
      ? `Run a supported selected check with traceyard run ${runnable.id}, or inspect the plan with traceyard inspect --plan ${result.workflow.workflowId}.`
      : `Inspect the candidate checks and limitations with traceyard inspect --plan ${result.workflow.workflowId}; no runnable test-file check is available.`,
    test: null,
    runs: [],
    workflow,
    warnings: [...result.workflow.plan.coverage.warnings],
  };
}

async function runPlannedCheck(ctx) {
  const refreshed = await workflowSelection(ctx);
  if (!refreshed.workflow)
    return {
      verdict: "BLOCKED",
      summary: refreshed.message,
      next: "Run `traceyard plan`, then select a check ID from that plan.",
      test: null,
      runs: [],
      warnings: [],
    };
  const workflow = refreshed.workflow;
  if (refreshed.state === "stale")
    return {
      verdict: "INCONCLUSIVE",
      summary: refreshed.message ?? "This plan is stale and cannot be run.",
      next: "Run `traceyard plan` to bind a new plan to the current inputs.",
      test: null,
      runs: [],
      workflow: workflowResult(workflow),
      warnings: [],
    };
  if (refreshed.state === "blocked")
    return {
      verdict: "BLOCKED",
      summary: refreshed.message ?? "This workflow is blocked.",
      next: "Inspect the plan and its prerequisites, then create a fresh plan if inputs change.",
      test: null,
      runs: [],
      workflow: workflowResult(workflow),
      warnings: [],
    };
  if (!workflow.identity.worktreeComplete)
    return {
      verdict: "BLOCKED",
      summary:
        "The plan's working-tree fingerprint was incomplete, so Traceyard cannot bind a run to all local inputs.",
      next: "Reduce the number of untracked files or otherwise make the worktree snapshot complete, then run `traceyard plan` again.",
      test: null,
      runs: [],
      workflow: workflowResult(workflow),
      warnings: ["No test was executed because local input identity could not be established."],
    };
  const candidates = workflow.plan.selected.filter(
    (check) =>
      check.kind === "test" && check.invocation.kind === "test-file" && check.invocation.runner,
  );
  let selected;
  if (ctx.testInput) {
    if (!/^check_[a-f0-9]{20}$/.test(ctx.testInput))
      throw new UsageError("Pass a selected check ID such as check_<20 hex characters>.");
    selected = workflow.plan.selected.find((check) => check.id === ctx.testInput);
    if (!selected)
      throw new UsageError(`${ctx.testInput} is not a selected check in ${workflow.workflowId}.`);
  } else if (candidates.length === 1) selected = candidates[0];
  else if (candidates.length > 1)
    throw new UsageError(
      `This plan has ${candidates.length} supported test checks; pass one check ID from the plan.`,
    );
  else {
    return {
      verdict: "BLOCKED",
      summary:
        "The plan contains no selected test-file check with a supported local adapter. Package scripts are inspectable candidates but are not executed by this run command.",
      next: `Inspect ${workflow.workflowId} and its prerequisites; no repository script was executed.`,
      test: null,
      runs: [],
      workflow: workflowResult(workflow),
      warnings: [],
    };
  }
  if (
    selected.kind !== "test" ||
    selected.invocation.kind !== "test-file" ||
    !selected.invocation.runner
  )
    return {
      verdict: "BLOCKED",
      summary: `${selected.id} is not a supported local test-file invocation.`,
      next: "Select a test-file check with a supported runner; Traceyard will not execute arbitrary package scripts.",
      test: null,
      runs: [],
      workflow: workflowResult(workflow),
      warnings: selected.prerequisites,
    };
  if (selected.prerequisites.length)
    return {
      verdict: "BLOCKED",
      summary: `${selected.id} has unmet or unconfirmed prerequisites.`,
      next: "Resolve or independently confirm the listed prerequisites, then make a fresh plan.",
      test: { path: selected.invocation.path, case: null },
      runs: [],
      workflow: workflowResult(workflow),
      warnings: selected.prerequisites,
    };
  const testPath = selected.invocation.path;
  const result = await check({ ...ctx, testInput: testPath, values: { ...ctx.values } });
  await rememberEvidence(ctx.stateDir, result.runs ?? []);
  const after = await refreshWorkflow({
    root: ctx.root,
    stateDir: ctx.stateDir,
    workflowId: workflow.workflowId,
  });
  const run = result.runs?.[0];
  const state =
    after.state === "stale"
      ? "stale"
      : result.verdict === "BLOCKED"
        ? "blocked"
        : run?.cached
          ? "cached"
          : "completed";
  const updated = await appendWorkflowExecution(ctx.stateDir, workflow.workflowId, {
    phase: "run",
    checkId: selected.id,
    evidenceId: run?.evidenceId ?? null,
    verdict: result.verdict,
    runStatus: run?.status ?? null,
    state,
    revision: {
      commit: run?.commit ?? null,
      worktreeFingerprint: result.evidenceEnvelope?.revision?.worktreeFingerprint ?? null,
      provisional: true,
      complete: workflow.identity.worktreeComplete,
      inputFingerprint: workflow.identity.inputFingerprint,
    },
  });
  return {
    ...result,
    summary: result.summary,
    next:
      after.state === "stale"
        ? "The plan or working tree changed during the run; inspect this evidence as stale and replan before another run."
        : result.next,
    workflow: workflowResult(updated ?? after.workflow),
    warnings: [...(result.warnings ?? []), ...(after.state === "stale" ? [after.message] : [])],
  };
}

async function discover(ctx) {
  const profile = await discoverRepository(ctx.root);
  return {
    verdict: "AVAILABLE",
    summary: `Found ${profile.workspaces.length} package workspace(s) and ${profile.entryPoints.length} candidate test entr${profile.entryPoints.length === 1 ? "y" : "ies"}.`,
    next: profile.entryPoints.length
      ? "Choose a candidate test, then run `traceyard repro <test> --at <sha>` to collect execution evidence."
      : "Add a supported test entry point or inspect the limitations before attempting execution.",
    profile,
    test: null,
    runs: [],
    warnings: [],
  };
}

async function check(ctx) {
  const test = await defaultTest(ctx);
  // Fingerprint the tree before and after: an edit during the run makes it stale.
  const before = await worktreeSnapshot(ctx.root);
  const run = await runTest({
    ...runOptions(ctx),
    commit: null,
    testPath: test.path,
    testCase: test.case ?? undefined,
    install: ctx.values.install,
  });
  const after = await worktreeSnapshot(ctx.root);
  const verdict = checkVerdict(run, test.path);
  const stale = worktreeChanged(before, after);
  const fingerprintComplete = before.complete && after.complete;
  const fingerprintErrors = [...(before.errors ?? []), ...(after.errors ?? [])];
  const selected = { path: test.path, case: test.case };
  const evidenceEnvelope = singleRunEnvelope({
    command: "check",
    run,
    test: selected,
    repository: repositoryId(await githubRepository(ctx.root), ctx.root),
    requestId: ctx.requestId,
    worktree: {
      fingerprint: before.fingerprint,
      stale,
      complete: fingerprintComplete,
      errors: fingerprintErrors,
    },
    next: stale
      ? "Stop editing files, then rerun `traceyard check`."
      : !fingerprintComplete
        ? "Resolve the working-tree fingerprint errors, then rerun `traceyard check`."
        : verdict.next,
    startedAt: ctx.startedAt,
    completedAt: new Date().toISOString(),
  });
  return {
    ...(stale
      ? {
          verdict: "INCONCLUSIVE",
          summary: `Files changed while ${test.path} ran, so the result may not match your working tree.`,
          next: "Stop editing files, then rerun `traceyard check`.",
        }
      : !fingerprintComplete
        ? {
            verdict: "INCONCLUSIVE",
            summary: `The working-tree fingerprint is incomplete, so the ${test.path} result cannot be trusted.`,
            next: "Resolve the working-tree fingerprint errors, then rerun `traceyard check`.",
          }
        : verdict),
    test: selected,
    runs: [publicRun("check", run, ctx.values, ctx.root)],
    evidenceEnvelope,
    warnings: [],
  };
}

/** Run the test at both commits and judge the pair. Shared by verify and guard. */
async function compare(ctx, { before, after, test, fresh = ctx.values.fresh }) {
  const { values, root } = ctx;
  const run = (commit) =>
    runTest({
      ...runOptions(ctx),
      fresh,
      commit,
      testPath: test.path,
      testCase: test.case ?? undefined,
    });
  const baseline = await run(before);
  const candidate = baseline.status === "FAILED" ? await run(after) : null;
  const files = candidate ? await changedFiles(root, before, after) : [];
  const verdict = verifyVerdict({
    baseline,
    candidate: candidate ?? baseline,
    testPath: test.path,
    changedFiles: files,
    linked: candidate ? await changedThroughLinks(root, before, after, files) : [],
  });
  const runs = [publicRun("baseline", baseline, values, root)];
  if (candidate) runs.push(publicRun("candidate", candidate, values, root));
  return { baseline, candidate, verdict, runs };
}

async function verify(ctx) {
  const { values, root } = ctx;
  const test = await defaultTest(ctx);
  const sameTest =
    test.last && test.last.test === test.path && (test.last.case ?? null) === test.case;
  const beforeRef =
    values.before ?? (sameTest && test.last.verdict === "REPRODUCED" ? test.last.commit : null);
  if (!beforeRef)
    throw new UsageError(
      "Pass --before <sha> (the commit where the test failed), or run `traceyard repro` for this test first.",
    );
  const before = await commitArgument(root, beforeRef, "--before", values.fetch);
  const after = await commitArgument(root, values.after ?? "HEAD", "--after", values.fetch);
  const warnings = [];
  if (!values.after && (await hasUncommittedChanges(root)))
    warnings.push(
      "Verified the last commit (HEAD). Commit your changes first if they are part of the fix.",
    );
  const { baseline, candidate, verdict, runs } = await compare(ctx, {
    before,
    after,
    test,
  });
  const repository = await githubRepository(root);
  const evidenceEnvelope = verifyEnvelope({
    baseline,
    candidate,
    test: { path: test.path, case: test.case },
    changedTests: verdict.changedTests,
    repository: repositoryId(repository, root),
    requestId: ctx.requestId,
    next: verdict.next,
    startedAt: ctx.startedAt,
    completedAt: new Date().toISOString(),
  });
  let receiptInfo;
  if (candidate && verdict.verdict !== "BLOCKED") {
    const written = await writeReceipt(ctx.stateDir, {
      repository,
      test: { path: test.path, case: test.case },
      verdict,
      baseline,
      candidate,
      evidenceEnvelope,
    });
    receiptInfo = {
      id: written.receipt.id,
      path: relative(root, written.jsonPath).split("\\").join("/"),
      markdownPath: relative(root, written.markdownPath).split("\\").join("/"),
    };
  }
  return {
    verdict: verdict.verdict,
    summary: verdict.summary,
    next: verdict.next,
    test: { path: test.path, case: test.case },
    runs,
    changedTests: verdict.changedTests,
    ...(receiptInfo ? { receipt: receiptInfo } : {}),
    evidenceEnvelope,
    warnings,
  };
}

async function receipt(ctx) {
  const id = ctx.testInput;
  const found = await readReceipt(ctx.stateDir, id);
  if (!found)
    throw new UsageError(
      id
        ? `No receipt ${id} in .traceyard/receipts.`
        : "No receipts yet. Run `traceyard verify` first.",
    );
  const r = found.receipt;
  const warnings = found.intact
    ? []
    : ["This receipt was edited after it was written. Its digest doesn't match."];
  return {
    verdict: found.intact ? r.verdict : "INCONCLUSIVE",
    summary: r.summary,
    next: "Paste the Markdown receipt into your pull request.",
    test: r.test,
    runs: [],
    receipt: {
      id: r.id,
      path: relative(ctx.root, found.jsonPath).split("\\").join("/"),
      markdownPath: relative(ctx.root, found.jsonPath.replace(/\.json$/, ".md"))
        .split("\\")
        .join("/"),
      intact: found.intact,
      // Agents get the Markdown to paste into a pull request; --json gets the full body.
      body: ctx.values.json && !ctx.values.agent ? r : undefined,
      markdown: ctx.values.json && !ctx.values.agent ? undefined : receiptMarkdown(r),
    },
    warnings,
  };
}

/**
 * Reruns the receipt's test and passes only if that run is FIXED. A receipt is
 * a file anyone with write access can rewrite, digest included, so it only
 * says which test and failing commit to try. Both commits are run fresh,
 * ignoring cached results. The failing commit must be on HEAD's first-parent
 * line unless the caller names it with --before. That narrows what a rewritten
 * receipt can point at; it does not stop someone who can write commits.
 * Use it in a pre-push hook or as an agent's last step.
 */
async function guard(ctx) {
  const found = await readReceipt(ctx.stateDir, ctx.testInput);
  if (ctx.testInput && !found)
    throw new UsageError(`No receipt ${ctx.testInput} in .traceyard/receipts.`);
  const pinned = ctx.values.before
    ? await commitArgument(ctx.root, ctx.values.before, "--before", ctx.values.fetch)
    : null;
  const head = await headCommit(ctx.root);
  const warnings = [];
  if (await hasUncommittedChanges(ctx.root))
    warnings.push("You have uncommitted changes. The guard checks the last commit (HEAD) only.");
  let verdict = guardVerdict({
    receipt: found?.receipt ?? null,
    intact: found?.intact ?? false,
    head,
    id: found?.id,
  });
  let runs = [];
  let changedTests;
  // Only a receipt that would pass is rechecked; nothing else can turn into FIXED.
  if (verdict.verdict === "FIXED") {
    const test = receiptTest(found.receipt);
    const baseline = pinned ?? found.receipt.baseline.commit;
    if (!pinned && !(await onFirstParentLine(ctx.root, baseline, head)))
      verdict = {
        verdict: "NEEDS_REVIEW",
        summary: `The receipt's failing commit ${baseline.slice(0, 12)} is not on HEAD's first-parent line, so it can't be taken on the receipt's word.`,
        next: "Check which commit really failed, then run `traceyard guard --before <sha>`.",
      };
    else {
      const checked = await compare(ctx, { before: baseline, after: head, test, fresh: true });
      runs = checked.runs;
      changedTests = checked.verdict.changedTests;
      verdict = guardRecheckVerdict({ recheck: checked.verdict, test, baseline, head });
    }
  }
  const savedWorkflow = await latestWorkflow(ctx.stateDir);
  const guardEvidence = runs.find((run) => run.role === "candidate") ?? runs.at(-1);
  const guardTest = found ? receiptTest(found.receipt) : null;
  const guardCheck = savedWorkflow?.plan.selected.find(
    (check) =>
      check.kind === "test" &&
      check.invocation.kind === "test-file" &&
      guardTest &&
      check.invocation.path === guardTest.path,
  );
  if (savedWorkflow && guardCheck && guardEvidence?.evidenceId) {
    await appendWorkflowExecution(ctx.stateDir, savedWorkflow.workflowId, {
      phase: "guard",
      checkId: guardCheck.id,
      evidenceId: guardEvidence.evidenceId,
      verdict: verdict.verdict,
      runStatus: guardEvidence.status,
      state: "completed",
      revision: {
        commit: guardEvidence.commit,
        worktreeFingerprint: savedWorkflow.identity.worktreeFingerprint,
        provisional: true,
        complete: savedWorkflow.identity.worktreeComplete,
        inputFingerprint: savedWorkflow.identity.inputFingerprint,
      },
    });
  }
  return {
    ...verdict,
    test: guardTest,
    runs,
    ...(changedTests ? { changedTests } : {}),
    ...(found
      ? {
          receipt: {
            id: found.id,
            path: relative(ctx.root, found.jsonPath).split("\\").join("/"),
            markdownPath: relative(ctx.root, found.jsonPath.replace(/\.json$/, ".md"))
              .split("\\")
              .join("/"),
            intact: found.intact,
          },
        }
      : {}),
    warnings,
  };
}

async function latestEvidenceId(ctx) {
  const last = await readJson(join(ctx.stateDir, "last-evidence.json"));
  if (last?.evidenceId) return last.evidenceId;
  return (await listEvidence(ctx.stateDir, 1))[0]?.evidenceId ?? null;
}

async function evidenceFor(ctx) {
  const id = ctx.testInput ?? (await latestEvidenceId(ctx));
  if (!id) throw new UsageError("No runs yet. Run `traceyard repro` or `traceyard check` first.");
  const run = await readEvidence(ctx.stateDir, id);
  if (!run)
    throw new UsageError(
      `No run ${id} in .traceyard/runs. Run \`traceyard inspect\` to list runs.`,
    );
  return run;
}

// A path:line[:column] reference to a JavaScript, TypeScript or Python file.
const LOCATION = /(?:^|[\s(])((?:[\w@.+-]+\/)*[\w@.+-]+\.(?:[cm]?[jt]sx?|py)):(\d+)(?::(\d+))?/m;

/** Where the failure points: the first file:line in the message that exists in the repository. */
async function failureLocation(ctx, run, message) {
  for (const line of message.split("\n")) {
    const match = line.match(LOCATION);
    if (!match || /node_modules|site-packages/.test(match[1])) continue;
    const source = await showFile(ctx.root, run.commit, match[1]);
    if (source === null) continue;
    return {
      path: match[1],
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : null,
      source,
    };
  }
  return null;
}

/** The first failure in a run, where it happened, and the source lines around it. */
async function explain(ctx) {
  const run = await evidenceFor(ctx);
  const index = Math.max(1, Number(ctx.values.failure ?? 1));
  const failure = run.failures[index - 1];
  const base = {
    test: run.test ?? null,
    runs: [publicRun(run.commit ? "repro" : "check", { ...run, cached: true }, {}, ctx.root)],
    warnings: [],
  };
  if (!failure)
    return {
      verdict: "AVAILABLE",
      summary: run.failures.length
        ? `Run ${run.evidenceId} has ${run.failures.length} failure(s); there is no failure ${index}.`
        : `Run ${run.evidenceId} has no failures: ${run.status.toLowerCase()}.`,
      next: run.failures.length
        ? `Pass a failure number from 1 to ${run.failures.length}.`
        : "Nothing to explain. Run `traceyard inspect` for its log.",
      ...base,
    };
  const message = compactFailure(failure.message, ctx.root);
  const location = await failureLocation(ctx, run, message);
  let excerpt = null;
  if (location) {
    const lines = location.source.split("\n");
    const start = Math.max(1, location.line - 6);
    const end = Math.min(lines.length, location.line + 6);
    excerpt = {
      path: location.path,
      commit: run.commit,
      startLine: start,
      text: lines
        .slice(start - 1, end)
        .map(
          (l, i) =>
            `${String(start + i).padStart(5)}${start + i === location.line ? " >" : "  "} ${l}`,
        )
        .join("\n")
        .slice(0, 1600),
    };
  }
  return {
    verdict: "AVAILABLE",
    summary: `${failure.name} failed${location ? ` at ${location.path}:${location.line}` : ""}.`,
    next: run.commit
      ? "Fix the code, not the test, then run `traceyard check`."
      : "Change the code and run `traceyard check` again.",
    ...base,
    explanation: {
      evidenceId: run.evidenceId,
      failure: {
        index,
        of: run.failures.length,
        file: failure.file,
        name: failure.name,
        message: message.slice(0, 2000),
      },
      location: location
        ? { path: location.path, line: location.line, column: location.column }
        : null,
      source: excerpt,
    },
  };
}

/** Without an ID: recent runs and receipts. With one: that run's log, in bounded slices. */
async function inspect(ctx) {
  const workflowId = ctx.values.plan ?? (ctx.testInput?.startsWith("wf_") ? ctx.testInput : null);
  if (workflowId) {
    if (!workflowReferenceIsValid(workflowId))
      return {
        verdict: "BLOCKED",
        summary:
          "That workflow reference is invalid. Workflow IDs use wf_ followed by 24 lowercase hexadecimal characters.",
        next: "Run `traceyard plan` to create a valid persistent plan.",
        test: null,
        runs: [],
        warnings: [],
      };
    const refreshed = await refreshWorkflow({ root: ctx.root, stateDir: ctx.stateDir, workflowId });
    if (!refreshed.workflow)
      return {
        verdict: "BLOCKED",
        summary:
          refreshed.message ??
          "That workflow reference is invalid, missing, or expired from local retention.",
        next: "Run `traceyard plan` to create a fresh workflow plan.",
        test: null,
        runs: [],
        warnings: [],
      };
    return {
      verdict:
        refreshed.state === "stale"
          ? "INCONCLUSIVE"
          : refreshed.state === "blocked"
            ? "BLOCKED"
            : "AVAILABLE",
      summary: `Workflow ${workflowId} is ${refreshed.state}; ${refreshed.workflow.plan.selected.length} checks are selected and ${refreshed.workflow.plan.omitted.length} are omitted.`,
      next:
        refreshed.state === "stale"
          ? "Review the stale inputs and run `traceyard plan` to create a new plan."
          : "Pass this workflow ID to `traceyard run`, or inspect an execution's evidence ID for its log.",
      test: null,
      runs: [],
      workflow: workflowResult(refreshed.workflow, {
        offset: Number(ctx.values.offset ?? 0),
        limit: Number(ctx.values.limit ?? 8),
        surfaceOffset: Number(ctx.values.surfaceOffset ?? 0),
        surfaceLimit: Number(ctx.values.surfaceLimit ?? 20),
      }),
      warnings: refreshed.message
        ? [refreshed.message]
        : [...refreshed.workflow.plan.coverage.warnings],
    };
  }
  if (!ctx.testInput) {
    const runs = await listEvidence(ctx.stateDir, 8);
    const receipts = await listReceipts(ctx.stateDir, 5);
    const saved = await latestWorkflow(ctx.stateDir);
    const refreshed = saved
      ? await refreshWorkflow({
          root: ctx.root,
          stateDir: ctx.stateDir,
          workflowId: saved.workflowId,
        })
      : null;
    return {
      verdict: refreshed?.state === "stale" ? "INCONCLUSIVE" : "AVAILABLE",
      summary: `${runs.length} recent run(s), ${receipts.length} receipt(s), and ${refreshed?.workflow ? `workflow ${refreshed.workflow.workflowId} (${refreshed.state})` : "no workflow plan"} in .traceyard.`,
      next: runs.length
        ? "Pass an evidence ID to read its log, or use `traceyard explain <id>`."
        : refreshed?.workflow
          ? `Inspect the plan with traceyard inspect --plan ${refreshed.workflow.workflowId}.`
          : "Run `traceyard repro <test>` or `traceyard plan` first.",
      test: null,
      runs: [],
      items: [
        ...runs.map((r) => ({
          kind: "run",
          id: r.evidenceId,
          test: r.test?.path ?? null,
          commit: r.commit,
          status: r.status,
          recordedAt: r.recordedAt ?? null,
        })),
        ...receipts.map((r) => ({
          kind: "receipt",
          id: r.id,
          test: r.test?.path ?? null,
          commit: r.candidate?.commit ?? null,
          status: r.verdict,
          recordedAt: r.createdAt ?? null,
        })),
      ],
      warnings: [],
    };
  }
  if (ctx.testInput.startsWith("rcpt_")) return receipt(ctx);
  const run = await evidenceFor(ctx);
  const output = cleanOutput(run.output ?? "", ctx.root);
  const offset = Math.min(Number(ctx.values.offset ?? 0), output.length);
  const limit = Math.min(SLICE_MAX, Math.max(200, Number(ctx.values.limit ?? SLICE_DEFAULT)));
  const slice = output.slice(offset, offset + limit);
  const nextOffset = offset + slice.length < output.length ? offset + slice.length : null;
  return {
    verdict: "AVAILABLE",
    summary: output.length
      ? `Characters ${offset}-${offset + slice.length} of ${output.length} from run ${run.evidenceId}.`
      : `Run ${run.evidenceId} recorded no output.`,
    next:
      nextOffset === null
        ? "That is the end of the log."
        : `Pass --offset ${nextOffset} for the next slice.`,
    test: run.test ?? null,
    runs: [],
    evidence: {
      id: run.evidenceId,
      offset,
      nextOffset,
      total: output.length,
      text: slice,
    },
    warnings: [],
  };
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** Remember the run an agent most likely wants to explain next: the last failing one. */
async function rememberEvidence(stateDir, runs) {
  const run =
    runs.findLast((r) => r.evidenceId && r.status === "FAILED") ??
    runs.findLast((r) => r.evidenceId);
  if (run)
    await writeFile(
      join(stateDir, "last-evidence.json"),
      JSON.stringify({ evidenceId: run.evidenceId }, null, 2),
    );
}

async function attachWorkflowEvidence(ctx, result, phase) {
  if (!result.test?.path) return;
  const saved = await latestWorkflow(ctx.stateDir);
  if (!saved) return;
  const check = saved.plan.selected.find(
    (item) =>
      item.kind === "test" &&
      item.invocation.kind === "test-file" &&
      item.invocation.path === result.test.path,
  );
  if (!check) return;
  const refreshed = await refreshWorkflow({
    root: ctx.root,
    stateDir: ctx.stateDir,
    workflowId: saved.workflowId,
  });
  const run =
    phase === "verify"
      ? result.runs?.findLast((item) => item.role === "candidate")
      : result.runs?.findLast((item) => item.evidenceId);
  const state =
    refreshed.state === "stale"
      ? "stale"
      : result.verdict === "BLOCKED"
        ? "blocked"
        : run?.cached
          ? "cached"
          : "completed";
  await appendWorkflowExecution(ctx.stateDir, saved.workflowId, {
    phase,
    checkId: check.id,
    evidenceId: run?.evidenceId ?? null,
    verdict: result.verdict,
    runStatus: run?.status ?? null,
    state,
    revision: {
      commit: run?.commit ?? null,
      worktreeFingerprint: result.evidenceEnvelope?.revision?.worktreeFingerprint ?? null,
      provisional: run?.commit == null,
      inputFingerprint: saved.identity.inputFingerprint,
      exactPlannedCommit: Boolean(
        phase === "verify" &&
        run?.commit === saved.identity.headCommit &&
        saved.identity.worktreeClean &&
        saved.identity.worktreeComplete &&
        refreshed.state !== "stale" &&
        refreshed.workflow?.identity.inputFingerprint === saved.identity.inputFingerprint,
      ),
    },
  });
}

const remembering = (handler, phase) => async (ctx) => {
  const result = await handler(ctx);
  await rememberEvidence(ctx.stateDir, result.runs ?? []);
  if (phase) await attachWorkflowEvidence(ctx, result, phase);
  return result;
};

const handlers = {
  discover,
  plan: planChange,
  run: runPlannedCheck,
  repro: remembering(repro, "repro"),
  check: remembering(check, "check"),
  verify: remembering(verify, "verify"),
  guard: remembering(guard),
  explain,
  inspect,
  receipt,
};
