import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { normalizeOrigin } from "./credentials.mjs";
import { repositoryRoot } from "./git.mjs";
import { VERSION } from "./version.mjs";

export const PROJECT_SKILL_RELATIVE = ".agents/skills/traceyard/SKILL.md";
export const PROJECT_AGENTS_RELATIVE = "AGENTS.md";
export const PROJECT_CLAUDE_RELATIVE = "CLAUDE.md";

const AGENTS_START = "<!-- traceyard:integration:start -->";
const AGENTS_END = "<!-- traceyard:integration:end -->";
const CLAUDE_START = "<!-- traceyard:claude-compat:start -->";
const CLAUDE_END = "<!-- traceyard:claude-compat:end -->";
const SKILL_START = "<!-- traceyard:skill:start -->";
const SKILL_END = "<!-- traceyard:skill:end -->";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function existingText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWritePreservingMode(file, content, defaultMode = 0o644) {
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

async function removeIfEmpty(path) {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) {
      await rmdir(path);
      return true;
    }
    const content = await readFile(path, "utf8");
    if (content.trim() === "") {
      await rm(path, { force: true });
      return true;
    }
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") throw error;
  }
  return false;
}

function markerState(content, start, end) {
  const starts = content.split(start).length - 1;
  const ends = content.split(end).length - 1;
  if (starts === 0 && ends === 0) return { present: false, malformed: false };
  if (starts !== 1 || ends !== 1 || content.indexOf(end) < content.indexOf(start)) {
    return { present: true, malformed: true };
  }
  const startIndex = content.indexOf(start);
  const endIndex = content.indexOf(end) + end.length;
  return {
    present: true,
    malformed: false,
    startIndex,
    endIndex,
    block: content.slice(startIndex, endIndex),
    inner: content.slice(startIndex + start.length, endIndex - end.length).trim(),
  };
}

function wrapManagedBlock(core, start, end) {
  const digest = sha256(core);
  return `${start}\n${core}\n<!-- traceyard:integration-sha256: ${digest} -->\n${end}`;
}

function renderAgentsBlock(origin) {
  const cli = `npx -y traceyard@${VERSION}`;
  const core = `<!-- traceyard:integration-version: ${VERSION} -->
<!-- traceyard:integration-origin: ${origin} -->
## Traceyard engineering assurance

This repository uses Traceyard for engineering assurance. Before assessing or changing code, read \`.agents/skills/traceyard/SKILL.md\` and follow it.

- Use local Traceyard tools for this checkout and uncommitted work. Never upload uncommitted source.
- Use hosted Traceyard tools only for authorized repositories and pushed revisions; hosted endpoint: \`${origin}/mcp\`.
- Keep \`LOCAL_PROVISIONAL\`, \`HOSTED_UNATTESTED\`, and \`HOSTED_ATTESTED\` evidence distinct. Never present local evidence as hosted evidence or claim approval without exact-revision evidence.
- If hosted Traceyard is unavailable or this integration is stale or conflicting, keep local work local and report the limitation. Refresh with \`${cli} setup\` or diagnose with \`${cli} doctor\`.`;
  return wrapManagedBlock(core, AGENTS_START, AGENTS_END);
}

function renderClaudeCompatBlock() {
  const core = `<!-- traceyard:integration-version: ${VERSION} -->
@AGENTS.md`;
  return wrapManagedBlock(core, CLAUDE_START, CLAUDE_END);
}

function renderSkillBody(origin) {
  const cli = `npx -y traceyard@${VERSION}`;
  return `${SKILL_START}
# Traceyard engineering assurance

Use Traceyard before and after code changes in this repository. It identifies affected surfaces, system-graph relationships, contracts, validation requirements, and what has actually been verified for an exact revision.

## Start here

1. Inspect repository context. Use the unified MCP \`discover\` tool when available; otherwise run \`${cli} discover --json\` for repository capabilities and \`${cli} auth status --json\` for hosted status. The repository root is the checkout containing this skill.
2. Choose local or hosted execution from the operation and revision:
   - Local checkout: use local tools or CLI commands. Local work is \`LOCAL_PROVISIONAL\`.
   - Hosted: use hosted tools only for an explicitly authorized repository and a pushed revision. Hosted work is \`HOSTED_UNATTESTED\` unless the service explicitly returns \`HOSTED_ATTESTED\`.
3. Do not commit or push code just to satisfy hosted prerequisites unless the user asked. If hosted verification needs a pushed revision, state the exact revision required and use local checks meanwhile.

## Local checkout

Use the unified MCP server (\`traceyard\`) when it is configured; otherwise run \`${cli} <command> --json\` from the repository root. In Traceyard's own source checkout, \`node packages/cli/bin/traceyard.mjs\` is the development equivalent.

- \`discover\`: repository shape, package manager, workspaces, candidate tests, policy, and CI hints.
- \`plan\`: deterministic affected-surface and validation plan for the current change. Read selected checks, omitted checks, and coverage uncertainty.
- \`run\`, \`check\`, \`reproduce\`: execute checks. \`check\` includes uncommitted edits; \`reproduce\` and local \`verify\` bind exact commits.
- \`verify\` (without \`investigationId\`) and \`guard\`: prove a local fix and write local receipts. \`guard\` proves one test at the named revisions, not merge safety.
- \`explain\`, \`inspect\`: inspect failures, logs, workflow plans, and local evidence.

Local commands never upload uncommitted source. Do not call local evidence \`HOSTED_ATTESTED\` or use it to claim hosted approval.

## Hosted assurance

Configured hosted endpoint: \`${origin}/mcp\` using Streamable HTTP with OAuth and no API key. When a remote MCP session is available, use the \`traceyard\` server directly. Otherwise configure this endpoint in the agent host, or run \`${cli} auth login --origin ${origin}\` and use the unified local MCP facade, which forwards hosted tools using stored OAuth.

Hosted tools:

- \`assurance_context\`: authorization, repository, revision, evidence, and open assurance state. Start hosted work here.
- \`query_system_graph\`: affected components and indirect dependencies from the system graph. Cite snapshot and revision provenance; report missing or stale graph data.
- \`get_contracts\`: relevant engineering contracts and approval status. A contract is authoritative only at the exact version returned.
- \`assess_change\` and \`get_assessment\`: change impact closure and proof obligations. Treat missing contracts or unknown surfaces as unknown, not satisfied.
- \`request_validation\`, \`investigate\`, and hosted \`verify\`: execute or inspect validation for exact revisions and obligations. Pass the intended commit; never assume "latest".
- \`propose_contract\`: propose a contract for maintainer review. It is recorded as \`agent_proposed\` and cannot self-approve or become authoritative.
- Hosted \`inspect\`: read hosted investigations, checks, evidence, recordings, and capabilities.

## Evidence and decision rules

- Keep \`LOCAL_PROVISIONAL\` (working tree or local commit, not uploaded), \`HOSTED_UNATTESTED\` (hosted execution not attested by the trusted runner), and \`HOSTED_ATTESTED\` (hosted attested evidence) strictly separate. Never upgrade trust by wording or combine evidence from different revisions.
- Bind every claim to repository, commit SHA, check or test, and evidence ID. If the revision differs or evidence is stale, treat the claim as unverified.
- A passing test is scoped to that test and revision. It does not prove the whole suite, merge safety, or approval.
- Do not produce a SATISFIED or approved verdict without the required exact-revision evidence and approved contracts. Report gaps as unknown or blocked.
- If hosted access is unavailable, unauthorized, stale, or returning \`PROJECT_ACCESS_REQUIRED\`, \`HOSTED_AUTH_REQUIRED\`, or a service error, continue safely with local work. Report exactly which hosted check could not run. Never silently downgrade hosted evidence to local or infer success.
- Never send secrets, tokens, credentials, or uncommitted source to hosted tools or logs. Redact secret values in reports.

## Keeping the integration current

This skill and the Traceyard block in \`AGENTS.md\` are managed by Traceyard setup. Do not edit managed content manually. Check health with \`${cli} doctor --json\` from this repository. If installation is stale, conflicting, or damaged, stop rather than improvising and ask the user to refresh with \`${cli} setup\`. Remove with \`${cli} uninstall\`, which preserves user-authored content.
${SKILL_END}`;
}

export function renderProjectSkill({ origin }) {
  const normalizedOrigin = normalizeOrigin(origin);
  const body = renderSkillBody(normalizedOrigin);
  const digest = sha256(body.trim());
  const description =
    "Use Traceyard to assess change impact, inspect system graph and contracts, plan validation, run local checks, and verify exact-revision evidence for this repository.";
  return `---
name: traceyard
description: ${JSON.stringify(description)}
compatibility: Requires a shell with Node.js 22.12+ for local verification; hosted assurance uses the configured Streamable HTTP MCP endpoint with OAuth.
metadata:
  traceyard-version: ${JSON.stringify(VERSION)}
  traceyard-origin: ${JSON.stringify(normalizedOrigin)}
  traceyard-content-sha256: ${JSON.stringify(digest)}
---

${body}
`;
}

function parseSkill(content) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(content);
  if (!frontmatter) return { managed: false };
  const [, metadataText, body] = frontmatter;
  const marker = markerState(body, SKILL_START, SKILL_END);
  if (!marker.present) return { managed: false };
  if (marker.malformed) return { managed: true, malformed: true };
  const version = /^ {2}traceyard-version: "?([^"\r\n]+)"?\s*$/m.exec(metadataText)?.[1] ?? null;
  const origin = /^ {2}traceyard-origin: "?([^"\r\n]+)"?\s*$/m.exec(metadataText)?.[1] ?? null;
  const digest =
    /^ {2}traceyard-content-sha256: "?([a-f0-9]{64})"?\s*$/m.exec(metadataText)?.[1] ?? null;
  return {
    managed: true,
    malformed: false,
    version,
    origin,
    digest,
    bodyDigest: sha256(body.trim()),
    integrityOk: Boolean(digest && digest === sha256(body.trim())),
  };
}

function inspectManagedBlock(block, start, end) {
  const inner = block.slice(start.length, block.length - end.length).trim();
  const digestMatch = /^<!-- traceyard:integration-sha256: ([a-f0-9]{64}) -->$/m.exec(inner);
  const digest = digestMatch?.[1] ?? null;
  const core = digestMatch
    ? inner.replace(/^<!-- traceyard:integration-sha256: [a-f0-9]{64} -->$/m, "").trim()
    : inner;
  return {
    core,
    digest,
    integrityOk: Boolean(digest && digest === sha256(core)),
    version: /^<!-- traceyard:integration-version: ([^ ]+) -->$/m.exec(core)?.[1] ?? null,
    blockOrigin: /^<!-- traceyard:integration-origin: (\S+) -->$/m.exec(core)?.[1] ?? null,
  };
}

function analyzeAgents(content) {
  if (content === null) {
    return { id: "agents", path: PROJECT_AGENTS_RELATIVE, status: "NOT_INSTALLED" };
  }
  const marker = markerState(content, AGENTS_START, AGENTS_END);
  if (marker.malformed) {
    return {
      id: "agents",
      path: PROJECT_AGENTS_RELATIVE,
      status: "CONFLICT",
      reason: "Traceyard markers in AGENTS.md are incomplete or duplicated.",
    };
  }
  if (!marker.present) {
    return {
      id: "agents",
      path: PROJECT_AGENTS_RELATIVE,
      status: "NOT_INSTALLED",
      existingContent: true,
    };
  }
  const fields = inspectManagedBlock(marker.block, AGENTS_START, AGENTS_END);
  return {
    id: "agents",
    path: PROJECT_AGENTS_RELATIVE,
    status: "PRESENT",
    version: fields.version,
    block: marker.block,
    blockOrigin: fields.blockOrigin,
    integrityOk: fields.integrityOk,
  };
}

function analyzeClaude(content) {
  if (content === null) {
    return { id: "claude", path: PROJECT_CLAUDE_RELATIVE, status: "NOT_INSTALLED" };
  }
  const marker = markerState(content, CLAUDE_START, CLAUDE_END);
  if (marker.malformed) {
    return {
      id: "claude",
      path: PROJECT_CLAUDE_RELATIVE,
      status: "CONFLICT",
      reason: "Traceyard markers in CLAUDE.md are incomplete or duplicated.",
    };
  }
  if (marker.present) {
    const fields = inspectManagedBlock(marker.block, CLAUDE_START, CLAUDE_END);
    return {
      id: "claude",
      path: PROJECT_CLAUDE_RELATIVE,
      status: "PRESENT",
      version: fields.version,
      block: marker.block,
      integrityOk: fields.integrityOk,
    };
  }
  if (/^\s*@AGENTS\.md\s*$/m.test(content)) {
    return {
      id: "claude",
      path: PROJECT_CLAUDE_RELATIVE,
      status: "CUSTOM_IMPORT",
      note: "CLAUDE.md already imports AGENTS.md; it was left untouched.",
    };
  }
  return {
    id: "claude",
    path: PROJECT_CLAUDE_RELATIVE,
    status: "NOT_INSTALLED",
    existingContent: true,
  };
}

function analyzeSkill(content) {
  if (content === null) {
    return { id: "skill", path: PROJECT_SKILL_RELATIVE, status: "NOT_INSTALLED" };
  }
  const parsed = parseSkill(content);
  if (!parsed.managed) {
    return {
      id: "skill",
      path: PROJECT_SKILL_RELATIVE,
      status: "CONFLICT",
      reason:
        "An existing Traceyard skill path is not managed by Traceyard and was not overwritten.",
    };
  }
  if (parsed.malformed) {
    return {
      id: "skill",
      path: PROJECT_SKILL_RELATIVE,
      status: "CONFLICT",
      reason: "Traceyard skill markers are incomplete or duplicated.",
    };
  }
  if (!parsed.integrityOk) {
    return {
      id: "skill",
      path: PROJECT_SKILL_RELATIVE,
      status: "MODIFIED",
      version: parsed.version,
      origin: parsed.origin,
      reason: "The managed Traceyard skill was modified outside setup.",
    };
  }
  if (parsed.version === VERSION) {
    let expected = null;
    if (parsed.origin) {
      try {
        expected = renderProjectSkill({ origin: parsed.origin });
      } catch {
        expected = null;
      }
    }
    if (!expected || content !== expected) {
      return {
        id: "skill",
        path: PROJECT_SKILL_RELATIVE,
        status: "MODIFIED",
        version: parsed.version,
        origin: parsed.origin,
        reason: "Managed content differs from this Traceyard version.",
      };
    }
  }
  return {
    id: "skill",
    path: PROJECT_SKILL_RELATIVE,
    status: "PRESENT",
    version: parsed.version,
    origin: parsed.origin,
  };
}

function classifyChecks(checks, origin) {
  let installed = true;
  let current = true;
  let conflict = false;
  let modified = false;
  let outdated = false;

  for (const check of checks) {
    if (check.status === "PRESENT") {
      if (check.integrityOk === false) {
        current = false;
        conflict = true;
        modified = true;
        check.state = "MODIFIED";
        check.reason = "Managed content was modified outside Traceyard setup.";
      } else if (check.version !== VERSION) {
        current = false;
        outdated = true;
        check.state = "OUTDATED";
      } else if (check.id === "agents") {
        const expected = renderAgentsBlock(origin);
        if (check.block !== expected) {
          current = false;
          if (
            check.blockOrigin &&
            check.blockOrigin !== origin &&
            check.block === renderAgentsBlock(check.blockOrigin)
          ) {
            outdated = true;
            check.state = "OUTDATED";
            check.reason = `Hosted origin changed from ${check.blockOrigin} to ${origin}.`;
          } else {
            modified = true;
            conflict = true;
            check.state = "MODIFIED";
            check.reason = "Managed content differs from this Traceyard version.";
          }
        } else {
          check.state = "CURRENT";
        }
      } else if (check.id === "claude") {
        const expected = renderClaudeCompatBlock();
        if (check.block !== expected) {
          current = false;
          modified = true;
          conflict = true;
          check.state = "MODIFIED";
          check.reason = "Managed content differs from this Traceyard version.";
        } else {
          check.state = "CURRENT";
        }
      } else if (check.id === "skill") {
        const parsedOrigin = check.origin;
        if (parsedOrigin !== origin) {
          current = false;
          outdated = true;
          check.state = "OUTDATED";
          check.reason = `Hosted origin changed from ${parsedOrigin ?? "unknown"} to ${origin}.`;
        } else {
          check.state = "CURRENT";
        }
      }
      delete check.block;
      continue;
    }
    if (check.status === "CUSTOM_IMPORT") continue;
    installed = false;
    current = false;
    if (check.status === "CONFLICT") {
      conflict = true;
      check.state = "CONFLICT";
    }
    if (check.status === "MODIFIED") {
      conflict = true;
      modified = true;
      check.state = "MODIFIED";
    }
  }

  let status;
  if (modified) status = "MODIFIED";
  else if (conflict) status = "CONFLICT";
  else if (!installed) status = "NOT_INSTALLED";
  else if (outdated) status = "OUTDATED";
  else if (!current) status = "CONFLICT";
  else status = "CURRENT";

  return { status, current, installed };
}

function hasUnsafeState(check) {
  return (
    check.status === "CONFLICT" ||
    check.status === "MODIFIED" ||
    check.state === "CONFLICT" ||
    check.state === "MODIFIED" ||
    check.integrityOk === false
  );
}

async function loadCheck(root, id) {
  const relativePath =
    id === "agents"
      ? PROJECT_AGENTS_RELATIVE
      : id === "claude"
        ? PROJECT_CLAUDE_RELATIVE
        : PROJECT_SKILL_RELATIVE;
  const content = await existingText(join(root, relativePath));
  if (id === "agents") return analyzeAgents(content);
  if (id === "claude") return analyzeClaude(content);
  return analyzeSkill(content);
}

export async function inspectProjectIntegration({ repo = process.cwd(), origin } = {}) {
  const root = await repositoryRoot(repo);
  if (!root) {
    throw new Error("Run Traceyard setup inside a Git repository.");
  }
  const normalizedOrigin = normalizeOrigin(origin);
  const checks = [
    await loadCheck(root, "agents"),
    await loadCheck(root, "skill"),
    await loadCheck(root, "claude"),
  ];
  const { status } = classifyChecks(checks, normalizedOrigin);
  return {
    repositoryRoot: root,
    version: VERSION,
    origin: normalizedOrigin,
    status,
    checks,
    relativeRoot: relative(process.cwd(), root) || ".",
  };
}

function upsertBlock(current, start, end, block, blockName) {
  const marker = markerState(current, start, end);
  if (marker.malformed) {
    throw new Error(`Traceyard markers in ${blockName} are incomplete or duplicated.`);
  }
  if (marker.present) {
    if (marker.block === block) return { text: current, changed: false };
    const text = current.slice(0, marker.startIndex) + block + current.slice(marker.endIndex);
    return { text, changed: text !== current };
  }
  const separator =
    current.length === 0
      ? ""
      : current.endsWith("\n\n")
        ? ""
        : current.endsWith("\n")
          ? "\n"
          : "\n\n";
  return { text: `${current}${separator}${block}\n`, changed: true };
}

function removeBlock(current, start, end) {
  const marker = markerState(current, start, end);
  if (marker.malformed) {
    throw new Error("Traceyard markers are incomplete or duplicated.");
  }
  if (!marker.present) return { text: current, changed: false };
  const before = current.slice(0, marker.startIndex).replace(/\n+$/, "");
  const after = current.slice(marker.endIndex).replace(/^\n+/, "");
  const combined =
    before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after ? `${after}` : "";
  return { text: combined, changed: combined !== current };
}

export async function installProjectIntegration({ repo = process.cwd(), origin } = {}) {
  const root = await repositoryRoot(repo);
  if (!root) {
    return {
      status: "ERROR",
      exitCode: 1,
      summary: "Traceyard project setup must run inside a Git repository.",
      next: "Run `npx -y traceyard setup` from the repository root.",
      files: [],
      conflicts: [],
      repositoryRoot: null,
      version: VERSION,
    };
  }
  const normalizedOrigin = normalizeOrigin(origin);
  const checks = await inspectProjectIntegration({ repo: root, origin: normalizedOrigin });
  const conflicts = checks.checks.filter(hasUnsafeState);
  if (conflicts.length) {
    return {
      status: "CONFLICT",
      exitCode: 2,
      summary: "Traceyard found existing files it will not overwrite.",
      next: "Resolve the reported conflict or modification, then re-run `npx -y traceyard setup`.",
      files: [],
      conflicts: conflicts.map(({ id, path, reason }) => ({ id, path, reason })),
      repositoryRoot: root,
      version: VERSION,
      origin: normalizedOrigin,
    };
  }

  const skillFile = join(root, PROJECT_SKILL_RELATIVE);
  const agentsFile = join(root, PROJECT_AGENTS_RELATIVE);
  const claudeFile = join(root, PROJECT_CLAUDE_RELATIVE);
  const skillContent = renderProjectSkill({ origin: normalizedOrigin });
  const agentsContent = renderAgentsBlock(normalizedOrigin);
  const claudeContent = renderClaudeCompatBlock();

  const files = [];
  const planned = [];

  const currentSkill = await existingText(skillFile);
  if (currentSkill !== skillContent) {
    planned.push({
      id: "skill",
      path: PROJECT_SKILL_RELATIVE,
      content: skillContent,
      file: skillFile,
      mode: 0o644,
    });
  } else {
    files.push({ id: "skill", path: PROJECT_SKILL_RELATIVE, status: "CURRENT", changed: false });
  }

  const currentAgents = (await existingText(agentsFile)) ?? "";
  const nextAgents = upsertBlock(
    currentAgents,
    AGENTS_START,
    AGENTS_END,
    agentsContent,
    "AGENTS.md",
  );
  if (nextAgents.changed) {
    planned.push({
      id: "agents",
      path: PROJECT_AGENTS_RELATIVE,
      content: nextAgents.text,
      file: agentsFile,
      mode: 0o644,
    });
  } else {
    files.push({ id: "agents", path: PROJECT_AGENTS_RELATIVE, status: "CURRENT", changed: false });
  }

  const claudeCheck = checks.checks.find((check) => check.id === "claude");
  if (claudeCheck?.status === "CUSTOM_IMPORT") {
    files.push({
      id: "claude",
      path: PROJECT_CLAUDE_RELATIVE,
      status: "CUSTOM_IMPORT",
      changed: false,
    });
  } else {
    const currentClaude = (await existingText(claudeFile)) ?? "";
    const nextClaude = upsertBlock(
      currentClaude,
      CLAUDE_START,
      CLAUDE_END,
      claudeContent,
      "CLAUDE.md",
    );
    if (nextClaude.changed) {
      planned.push({
        id: "claude",
        path: PROJECT_CLAUDE_RELATIVE,
        content: nextClaude.text,
        file: claudeFile,
        mode: 0o644,
      });
    } else {
      files.push({
        id: "claude",
        path: PROJECT_CLAUDE_RELATIVE,
        status: "CURRENT",
        changed: false,
      });
    }
  }

  for (const item of planned) {
    await atomicWritePreservingMode(item.file, item.content, item.mode);
    files.push({ id: item.id, path: item.path, status: "INSTALLED", changed: true });
  }

  const changed = planned.length > 0;
  const status =
    checks.status === "CURRENT" || !changed
      ? changed
        ? "INSTALLED"
        : "ALREADY_INSTALLED"
      : "INSTALLED";
  return {
    status,
    exitCode: 0,
    summary: changed
      ? "Installed the Traceyard project integration."
      : "The Traceyard project integration is already current.",
    next: "Commit the Traceyard project integration files, then open the repository in your coding agent. Run `npx -y traceyard doctor` if you need to verify the installation.",
    files,
    conflicts: [],
    repositoryRoot: root,
    version: VERSION,
    origin: normalizedOrigin,
    changed,
  };
}

export async function removeProjectIntegration({ repo = process.cwd() } = {}) {
  const root = await repositoryRoot(repo);
  if (!root) {
    return {
      status: "NOT_INSTALLED",
      exitCode: 0,
      summary: "No Git repository was detected.",
      files: [],
      conflicts: [],
      repositoryRoot: null,
      changed: false,
    };
  }

  const checks = [
    await loadCheck(root, "skill"),
    await loadCheck(root, "agents"),
    await loadCheck(root, "claude"),
  ];
  const conflicts = checks.filter(hasUnsafeState);
  if (conflicts.length) {
    return {
      status: "CONFLICT",
      exitCode: 2,
      summary:
        "Traceyard found managed files that were modified or conflicting, so it left them in place.",
      next: "Review the reported files and remove only the Traceyard-managed content before retrying.",
      files: [],
      conflicts: conflicts.map(({ id, path, reason }) => ({ id, path, reason })),
      repositoryRoot: root,
      changed: false,
    };
  }

  const files = [];
  let changed = false;

  const skillFile = join(root, PROJECT_SKILL_RELATIVE);
  if ((await existingText(skillFile)) !== null) {
    await rm(skillFile, { force: true });
    files.push({ id: "skill", path: PROJECT_SKILL_RELATIVE, status: "REMOVED", changed: true });
    changed = true;
    await removeIfEmpty(dirname(skillFile));
    await removeIfEmpty(dirname(dirname(skillFile)));
    await removeIfEmpty(dirname(dirname(dirname(skillFile))));
  }

  for (const [id, relativePath, start, end, label] of [
    ["agents", PROJECT_AGENTS_RELATIVE, AGENTS_START, AGENTS_END, "AGENTS.md"],
    ["claude", PROJECT_CLAUDE_RELATIVE, CLAUDE_START, CLAUDE_END, "CLAUDE.md"],
  ]) {
    const file = join(root, relativePath);
    const current = await existingText(file);
    if (current === null) continue;
    const removed = removeBlock(current, start, end);
    if (!removed.changed) continue;
    if (removed.text.trim() === "") {
      await rm(file, { force: true });
    } else {
      await atomicWritePreservingMode(file, removed.text, 0o644);
    }
    files.push({ id, path: relativePath, status: "REMOVED", changed: true });
    changed = true;
    void label;
  }

  return {
    status: "REMOVED",
    exitCode: 0,
    summary: changed
      ? "Removed Traceyard-managed project content while preserving user-authored files."
      : "No Traceyard project integration was installed.",
    files,
    conflicts: [],
    repositoryRoot: root,
    changed,
  };
}

export function renderProjectIntegrationStatus({ integration }) {
  if (!integration) return "Project integration: unknown";
  const checks = integration.checks
    .map((check) => `${check.path}=${check.state ?? check.status}`)
    .join(", ");
  return `Project integration (${integration.version}): ${integration.status} — ${checks}`;
}
