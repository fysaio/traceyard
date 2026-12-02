import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { discoverRepository } from "../../core/src/capabilities.mjs";
import { fingerprint } from "../../core/src/evidence.mjs";
import { planChangedChecks } from "../../core/src/change-planner.mjs";
import { indexRepository } from "../../core/src/repository-index.mjs";
import { VERSION } from "./version.mjs";
import { git, githubRepository, headCommit, repositoryRoot, resolveCommit, showFile, worktreeSnapshot } from "./git.mjs";
import { repositoryId } from "./evidence.mjs";

const MAX_WORKFLOWS = 20;
const SESSION_STATES = new Set([
  "planned",
  "queued",
  "running",
  "cached",
  "blocked",
  "cancelled",
  "stale",
  "completed",
]);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const comparableRoot = (value) => {
  const resolved = resolve(value);
  const withoutExtendedPrefix = process.platform === "win32"
    ? resolved.replace(/^\\\\\?\\/, "")
    : resolved;
  const normalized = withoutExtendedPrefix.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};
const plansDirectory = (stateDir) => join(stateDir, "workflows");
const recordPath = (stateDir, workflowId) => join(plansDirectory(stateDir), workflowId + ".json");
const validWorkflowId = (value) => /^wf_[a-f0-9]{24}$/.test(value ?? "");

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function changedPathsFrom(root, baseCommit) {
  const diff = await git(root, ["diff", "--name-only", "--no-renames", "-z", baseCommit]);
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set([...diff.split("\0"), ...untracked.split("\0")].filter(Boolean))].sort();
}

async function chooseBase(root, requestedBase) {
  if (requestedBase) {
    const commit = await resolveCommit(root, requestedBase);
    if (!commit) throw new Error(`Base ${requestedBase} is not a commit in this repository.`);
    return commit;
  }
  const head = await headCommit(root);
  if (!head) throw new Error("A plan needs a repository with at least one commit.");
  const dirty = await changedPathsFrom(root, head);
  if (dirty.length) return head;
  return (await resolveCommit(root, "HEAD^")) ?? head;
}

async function currentInputs({ root, baseCommit }) {
  const [actualRoot, inputRoot] = await Promise.all([
    repositoryRoot(root),
    realpath(root).catch(() => root),
  ]);
  if (!actualRoot || comparableRoot(actualRoot) !== comparableRoot(inputRoot))
    throw new Error("The workflow repository root changed; start a new plan from the repository root.");
  const [treeBefore, index, head, github, status] = await Promise.all([
    worktreeSnapshot(root),
    indexRepository(root),
    headCommit(root),
    githubRepository(root),
    git(root, ["status", "--porcelain", "--untracked-files=all"]),
  ]);
  // Discovery and planning share the exact existing repository index, rather
  // than introducing a second scanner or indexing different snapshots.
  const capabilityProfile = await discoverRepository(root, { index });
  const paths = await changedPathsFrom(root, baseCommit);
  if (paths.length > 500)
    throw new Error(`The change contains ${paths.length} paths, above the planner's 500-path bound.`);
  if (paths.some((path) => path.length > 240 || path !== path.trim() || /[\\\r\n\0]/.test(path)))
    throw new Error("A changed path cannot be represented safely within the planner's repository-relative path bounds.");
  const treeAfter = await worktreeSnapshot(root);
  const policyContent = capabilityProfile.policy.path
    ? await showFile(root, null, capabilityProfile.policy.path)
    : null;
  const profileFingerprint = fingerprint(capabilityProfile);
  const repository = repositoryId(github, root);
  const worktreeClean = status.length === 0;
  const plan = paths.length
    ? planChangedChecks(index, capabilityProfile, paths, { metadata: { source: "traceyard-cli" } })
    : null;
  const identity = {
    repositoryId: repository,
    root,
    headCommit: head,
    baseCommit,
    worktreeFingerprint: treeAfter.fingerprint,
    worktreeComplete: treeAfter.complete,
    worktreeClean,
    indexSnapshotId: index.snapshotId,
    profileFingerprint,
    inputFingerprint: fingerprint({
      repositoryId: repository,
      baseCommit,
      headCommit: head,
      worktreeFingerprint: treeAfter.fingerprint,
      worktreeComplete: treeAfter.complete,
      worktreeClean,
      indexSnapshotId: index.snapshotId,
      profileFingerprint,
    }),
    policyFingerprint: fingerprint({
      policy: plan?.policy ?? null,
      declared: capabilityProfile.policy,
      content: policyContent,
      tool: VERSION,
    }),
    environmentFingerprint: fingerprint({ node: process.version, platform: process.platform, arch: process.arch, tool: VERSION }),
  };
  return {
    plan,
    profile: capabilityProfile,
    identity,
    consistent: !(
      treeBefore.fingerprint !== treeAfter.fingerprint ||
      treeBefore.complete !== treeAfter.complete
    ),
  };
}

async function withWorkflowLock(stateDir, workflowId, operation) {
  const directory = recordPath(stateDir, workflowId) + ".lock";
  await mkdir(plansDirectory(stateDir), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await mkdir(directory);
      await writeFile(join(directory, "owner"), token);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
      const info = await stat(directory).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 60_000) {
        await rm(directory, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for workflow ${workflowId} to be updated.`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await operation();
  } finally {
    const owner = await readFile(join(directory, "owner"), "utf8").catch(() => null);
    if (owner === token) await rm(directory, { recursive: true, force: true });
  }
}

async function writeWorkflow(stateDir, workflow, { makeLatest = true } = {}) {
  const directory = plansDirectory(stateDir);
  await mkdir(directory, { recursive: true });
  const current = await readJson(recordPath(stateDir, workflow.workflowId));
  if (Array.isArray(current?.executions)) {
    const events = new Map();
    for (const event of [...current.executions, ...workflow.executions]) {
      const key = [event.phase, event.checkId, event.evidenceId, event.verdict].join("\0");
      const earlier = events.get(key);
      events.set(key, earlier ? { ...event, recordedAt: earlier.recordedAt } : event);
    }
    workflow = { ...workflow, executions: [...events.values()].slice(-50) };
  }
  workflow.updatedAt = new Date().toISOString();
  const destination = recordPath(stateDir, workflow.workflowId);
  const temporary = destination + ".tmp-" + randomUUID();
  await writeFile(temporary, JSON.stringify(workflow, null, 2));
  await rename(temporary, destination);
  if (makeLatest)
    await writeFile(join(stateDir, "latest-workflow.json"), JSON.stringify({ workflowId: workflow.workflowId }));
  const entries = [];
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^wf_[a-f0-9]{24}\.json$/.test(name)) continue;
    const value = await readJson(join(directory, name));
    if (value?.workflowId) entries.push(value);
  }
  entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.workflowId.localeCompare(b.workflowId));
  for (const old of entries.slice(MAX_WORKFLOWS))
    if (old.workflowId !== workflow.workflowId) await rm(recordPath(stateDir, old.workflowId), { force: true });
  return workflow;
}

async function persist(stateDir, workflow, options) {
  return withWorkflowLock(stateDir, workflow.workflowId, () =>
    writeWorkflow(stateDir, workflow, options),
  );
}

export async function createWorkflowPlan({ root, stateDir, base }) {
  const baseCommit = await chooseBase(root, base);
  const { plan, profile, identity, consistent } = await currentInputs({ root, baseCommit });
  if (!plan)
    return {
      workflow: null,
      state: "blocked",
      message: "No changed paths were found relative to the selected base; Traceyard did not invent a change set.",
    };
  if (!consistent)
    return {
      workflow: null,
      state: "stale",
      message: "The working tree changed while Traceyard built the plan. Run `traceyard plan` again.",
    };
  if (!identity.worktreeComplete)
    plan.coverage.warnings.push("The worktree snapshot is incomplete; the plan cannot be bound to all local inputs.");
  if (profile.policy.status === "present") {
    plan.coverage.warnings.push("A repository policy file is present but is not interpreted by this local candidate planner.");
    plan.unexaminedSurfaces.push({
      surface: "repository policy file",
      reason: "Its contents are fingerprinted, but this planner does not parse or enforce local policy rules.",
      evidence: ["profile:policy:present"],
    });
  }
  const workflowId = "wf_" + sha256(JSON.stringify(identity)).slice(0, 24);
  const existing = await readWorkflow(stateDir, workflowId);
  if (existing) {
    const refreshed =
      existing.state === "stale"
        ? { ...existing, state: "planned", staleAt: undefined }
        : existing;
    const selected = await persist(stateDir, refreshed);
    return { workflow: selected, state: selected.state, message: null };
  }
  const at = new Date().toISOString();
  const workflow = {
    schemaVersion: 1,
    workflowId,
    state: "planned",
    repository: { id: identity.repositoryId, root },
    identity,
    plan,
    executions: [],
    createdAt: at,
    updatedAt: at,
  };
  return { workflow: await persist(stateDir, workflow), state: workflow.state, message: null };
}

export async function readWorkflow(stateDir, workflowId) {
  if (!validWorkflowId(workflowId)) return null;
  const value = await readJson(recordPath(stateDir, workflowId));
  const identity = value?.identity;
  const plan = value?.plan;
  if (
    !value ||
    value.schemaVersion !== 1 ||
    value.workflowId !== workflowId ||
    !value.repository ||
    typeof value.repository.id !== "string" ||
    typeof value.repository.root !== "string" ||
    !identity ||
    !/^[a-f0-9]{40}$/.test(identity.baseCommit ?? "") ||
    !/^[a-f0-9]{40}$/.test(identity.headCommit ?? "") ||
    !/^[a-f0-9]{64}$/.test(identity.worktreeFingerprint ?? "") ||
    typeof identity.worktreeComplete !== "boolean" ||
    typeof identity.worktreeClean !== "boolean" ||
    !/^[a-f0-9]{64}$/.test(identity.inputFingerprint ?? "") ||
    !/^[a-f0-9]{64}$/.test(identity.indexSnapshotId ?? "") ||
    !/^[a-f0-9]{64}$/.test(identity.profileFingerprint ?? "") ||
    !/^[a-f0-9]{64}$/.test(identity.policyFingerprint ?? "") ||
    !/^[a-f0-9]{64}$/.test(identity.environmentFingerprint ?? "") ||
    typeof identity.repositoryId !== "string" ||
    !plan ||
    !/^plan_[a-f0-9]{24}$/.test(plan.planId ?? "") ||
    !Array.isArray(plan.selected) ||
    !Array.isArray(plan.omitted) ||
    !Array.isArray(value.executions) ||
    !SESSION_STATES.has(value.state)
  )
    return null;
  return value;
}

export async function latestWorkflow(stateDir) {
  const pointer = await readJson(join(stateDir, "latest-workflow.json"));
  return pointer?.workflowId ? readWorkflow(stateDir, pointer.workflowId) : null;
}

export async function refreshWorkflow({ root, stateDir, workflowId }) {
  const saved = await readWorkflow(stateDir, workflowId);
  if (!saved) return { workflow: null, state: "blocked", message: "That workflow reference is invalid, missing, or expired from local retention. Run `traceyard plan` to create a new plan." };
  if (saved.state === "cancelled" || saved.state === "blocked") return { workflow: saved, state: saved.state, message: null };
  let now;
  try {
    now = await currentInputs({ root, baseCommit: saved.identity.baseCommit });
  } catch {
    const stale = { ...saved, state: "stale", staleAt: saved.staleAt ?? new Date().toISOString() };
    await persist(stateDir, stale, { makeLatest: false });
    return { workflow: stale, state: "stale", message: "Freshness could not be established within the local bounds. Refresh with `traceyard plan`; this plan cannot run." };
  }
  const same =
    now.consistent &&
    JSON.stringify(now.identity) === JSON.stringify(saved.identity) &&
    now.plan?.planId === saved.plan.planId;
  if (!same) {
    const stale = { ...saved, state: "stale", staleAt: saved.staleAt ?? new Date().toISOString() };
    await persist(stateDir, stale, { makeLatest: false });
    return { workflow: stale, state: "stale", message: "Plan inputs changed or became uncertain. Refresh with `traceyard plan`; this plan cannot run." };
  }
  return { workflow: saved, state: saved.state, message: null };
}

export async function appendWorkflowExecution(stateDir, workflowId, execution, { makeLatest = false } = {}) {
  return withWorkflowLock(stateDir, workflowId, async () => {
    const saved = await readWorkflow(stateDir, workflowId);
    if (!saved) return null;
    const duplicate = (item) =>
      item.phase === execution.phase &&
      item.checkId === execution.checkId &&
      item.evidenceId === execution.evidenceId &&
      item.verdict === execution.verdict;
    const old = saved.executions.find(duplicate);
    const event = { ...execution, recordedAt: old?.recordedAt ?? new Date().toISOString() };
    const events = old
      ? saved.executions.map((item) => (duplicate(item) ? event : item))
      : [...saved.executions, event].slice(-50);
    const state = SESSION_STATES.has(execution.state) ? execution.state : "completed";
    return writeWorkflow(stateDir, { ...saved, state, executions: events }, { makeLatest });
  });
}

export async function findWorkflowForEvidence(stateDir, evidenceId) {
  if (!evidenceId) return null;
  const directory = plansDirectory(stateDir);
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^wf_[a-f0-9]{24}\.json$/.test(name)) continue;
    const workflow = await readWorkflow(stateDir, name.slice(0, -5));
    if (workflow?.executions.some((event) => event.evidenceId === evidenceId)) return workflow;
  }
  return null;
}

export function workflowPage(
  workflow,
  { offset = 0, limit = 8, surfaceOffset = 0, surfaceLimit = 20 } = {},
) {
  if (!workflow) return null;
  const checks = [
    ...workflow.plan.selected.map((check) => ({ decision: "selected", ...check })),
    ...workflow.plan.omitted.map((check) => ({ decision: "omitted", ...check })),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const safeOffset = Math.max(0, Math.min(checks.length, Number(offset) || 0));
  const safeLimit = Math.max(1, Math.min(20, Number(limit) || 8));
  const page = checks.slice(safeOffset, safeOffset + safeLimit);
  const surfaces = workflow.plan.affectedSurfaces;
  const safeSurfaceOffset = Math.max(0, Math.min(surfaces.length, Number(surfaceOffset) || 0));
  const safeSurfaceLimit = Math.max(1, Math.min(20, Number(surfaceLimit) || 20));
  const surfacePage = surfaces.slice(safeSurfaceOffset, safeSurfaceOffset + safeSurfaceLimit);
  return {
    workflowId: workflow.workflowId,
    state: workflow.state,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    repository: workflow.repository,
    revision: {
      baseCommit: workflow.identity.baseCommit,
      candidateCommit: workflow.identity.headCommit,
      worktreeFingerprint: workflow.identity.worktreeFingerprint,
      worktreeComplete: workflow.identity.worktreeComplete,
      worktreeClean: workflow.identity.worktreeClean,
      inputFingerprint: workflow.identity.inputFingerprint,
      policyFingerprint: workflow.identity.policyFingerprint,
      environmentFingerprint: workflow.identity.environmentFingerprint,
    },
    plan: {
      planId: workflow.plan.planId,
      snapshotId: workflow.plan.snapshotId,
      changedPaths: workflow.plan.changedPaths,
      policy: workflow.plan.policy,
      coverage: workflow.plan.coverage,
      selectedCount: workflow.plan.selected.length,
      omittedCount: workflow.plan.omitted.length,
      checks: page,
      page: {
        offset: safeOffset,
        limit: safeLimit,
        total: checks.length,
        nextOffset: safeOffset + page.length < checks.length ? safeOffset + page.length : null,
      },
      affectedSurfaceCount: surfaces.length,
      affectedSurfaces: surfacePage,
      affectedSurfacePage: {
        offset: safeSurfaceOffset,
        limit: safeSurfaceLimit,
        total: surfaces.length,
        nextOffset: safeSurfaceOffset + surfacePage.length < surfaces.length
          ? safeSurfaceOffset + surfacePage.length
          : null,
      },
      unexaminedSurfaces: workflow.plan.unexaminedSurfaces,
      unsupportedBoundaries: workflow.plan.unsupportedBoundaries,
    },
    executions: workflow.executions.slice(-10),
    ...(workflow.staleAt ? { staleAt: workflow.staleAt } : {}),
  };
}

export const workflowReferenceIsValid = validWorkflowId;
