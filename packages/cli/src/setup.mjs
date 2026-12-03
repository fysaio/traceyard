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

export const TRACEYARD_RULE =
  "When diagnosing a test failure or verifying a code change, start with `npx -y traceyard discover --json`; use TraceYard's supported plan/run and verify/guard workflow when applicable. Treat results as selected-scope evidence only, not a full-suite pass or merge approval. Do not add repository guidance files unless asked.";

const START = "<!-- traceyard:setup:start -->";
const END = "<!-- traceyard:setup:end -->";
const BLOCK = `${START}\n${TRACEYARD_RULE}\n${END}`;
const AGENTS = ["claude", "codex", "antigravity", "cursor"];
const FILE_BACKED_AGENTS = ["claude", "codex", "antigravity"];

function userHome(env) {
  return resolve(env.HOME || env.USERPROFILE || homedir());
}

function agentDirectory(agent, env) {
  const home = userHome(env);
  if (agent === "claude") return resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  if (agent === "codex") return resolve(env.CODEX_HOME || join(home, ".codex"));
  if (agent === "antigravity") return join(home, ".gemini");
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

async function writeManagedInstruction(file) {
  await mkdir(dirname(file), { recursive: true });
  let target = file;
  let current = "";
  let mode = 0o600;
  let linkInfo;
  try {
    linkInfo = await lstat(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (linkInfo) {
    target = linkInfo.isSymbolicLink() ? await realpath(file) : file;
    current = await readFile(target, "utf8");
    mode = (await stat(target)).mode & 0o777;
  }

  const update = updateManagedBlock(current);
  if (!update.changed) return { path: file, changed: false };

  const directory = dirname(target);
  const temporary = join(directory, `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, update.text, { encoding: "utf8", mode });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return { path: file, changed: true };
}

function manualCursorResult() {
  return {
    agent: "cursor",
    status: "MANUAL_REQUIRED",
    changed: false,
    path: null,
    instruction: TRACEYARD_RULE,
    next: "In Cursor, open Customize → Rules → User Rules and add the TraceYard rule shown below. Cursor documents User Rules as app-managed global preferences; no supported local file or CLI writer is documented, so TraceYard does not guess a settings format or edit project files.",
  };
}

async function configure(agent, env) {
  if (agent === "cursor") return manualCursorResult();
  try {
    const file = await instructionPath(agent, env);
    const written = await writeManagedInstruction(file);
    return {
      agent,
      status: written.changed ? "INSTALLED" : "ALREADY_INSTALLED",
      changed: written.changed,
      path: written.path,
      next: "Start a new agent session so its global instructions are loaded.",
    };
  } catch (error) {
    return {
      agent,
      status: "ERROR",
      changed: false,
      path: null,
      error: error instanceof Error ? error.message : String(error),
      next: "Check the agent's global instruction file permissions and resolve any TraceYard marker conflict before retrying.",
    };
  }
}

async function autoAgents(env) {
  const found = [];
  for (const agent of FILE_BACKED_AGENTS) {
    if (await directoryExists(agentDirectory(agent, env))) found.push(agent);
  }
  return found;
}

export async function setupTraceyard({ agent = "auto", env = process.env } = {}) {
  const requested = String(agent || env.TRACEYARD_SETUP_AGENT || "auto").toLowerCase();
  let selected;
  if (requested === "all") selected = AGENTS;
  else if (requested === "auto") {
    selected = await autoAgents(env);
    if (selected.length !== 1) {
      return {
        command: "setup",
        status: "NEEDS_SELECTION",
        exitCode: 2,
        agents: selected,
        results: [],
        repositoryFilesModified: false,
        summary: selected.length
          ? `Found multiple agent configuration directories (${selected.join(", ")}); choose one or pass --agent all.`
          : "No supported agent configuration directory was detected.",
        next: "Run `npx -y traceyard setup --agent claude|codex|antigravity|cursor|all` for the agent you use. This writes only to that agent's personal instruction location; Cursor requires a User Rules UI step.",
      };
    }
  } else if (AGENTS.includes(requested)) selected = [requested];
  else {
    return {
      command: "setup",
      status: "ERROR",
      exitCode: 64,
      agents: [],
      results: [],
      repositoryFilesModified: false,
      summary: `Unknown agent "${requested}". Choose ${AGENTS.join(", ")}, all, or auto.`,
      next: "Run `npx -y traceyard setup --help` for usage.",
    };
  }

  const results = [];
  for (const item of selected) results.push(await configure(item, env));
  const hasError = results.some((result) => result.status === "ERROR");
  const needsManual = results.some((result) => result.status === "MANUAL_REQUIRED");
  const status = hasError ? "ERROR" : needsManual ? "MANUAL_REQUIRED" : "READY";
  return {
    command: "setup",
    status,
    exitCode: hasError ? 1 : needsManual ? 2 : 0,
    agents: selected,
    results,
    repositoryFilesModified: false,
    summary: hasError
      ? "TraceYard setup could not update every selected agent instruction file."
      : needsManual
        ? "File-backed agent instructions are ready; Cursor needs the documented User Rules UI step."
        : "TraceYard is ready in the selected agent's personal instructions.",
    next: needsManual
      ? "Complete the Cursor User Rules step shown below, then start a new agent session."
      : "Start a new agent session and ask it what TraceYard can run in this repository.",
  };
}

export function formatSetupResult(result) {
  const lines = [`TraceYard setup: ${result.status}`, result.summary];
  for (const item of result.results) {
    lines.push(`\n${item.agent}: ${item.status}`);
    if (item.path) lines.push(`Personal instructions: ${item.path}`);
    if (item.next) lines.push(item.next);
    if (item.error) lines.push(`Error: ${item.error}`);
    if (item.agent === "cursor" && item.instruction)
      lines.push(
        `\nAdd this rule in Cursor → Customize → Rules → User Rules:\n\n${item.instruction}`,
      );
  }
  if (result.status === "NEEDS_SELECTION" || result.status === "ERROR") lines.push(result.next);
  lines.push("\nNo repository files were modified.");
  return lines.join("\n");
}
