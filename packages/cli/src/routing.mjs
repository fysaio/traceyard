import { discoverRepository } from "../../core/src/capabilities.mjs";
import {
  hasUncommittedChanges,
  headCommit,
  inspectGitRemotes,
  isCommitPushed,
  repositoryRoot,
} from "./git.mjs";
import { probeHostedCapabilities } from "./hosted-mcp.mjs";
import { createCredentialStore, normalizeOrigin } from "./credentials.mjs";

export const LOCAL_TOOLS = [
  "discover",
  "plan",
  "run",
  "reproduce",
  "check",
  "verify",
  "guard",
  "explain",
  "inspect",
];

export const HOSTED_TOOLS = [
  "investigate",
  "inspect",
  "verify",
  "assurance_context",
  "query_system_graph",
  "get_contracts",
  "assess_change",
  "get_assessment",
  "propose_contract",
  "request_validation",
];

const HOSTED_ONLY_OPERATIONS = new Set([
  "investigate",
  "hosted_verify",
  "hosted_inspect",
  "assurance_context",
  "query_system_graph",
  "get_contracts",
  "assess_change",
  "get_assessment",
  "propose_contract",
  "request_validation",
  "merge_group_assurance",
]);

const LOCAL_ONLY_OPERATIONS = new Set([
  "discover",
  "plan",
  "run",
  "reproduce",
  "check",
  "local_verify",
  "guard",
  "explain",
  "local_inspect",
]);

export async function inspectRepositoryContext(cwd) {
  const root = await repositoryRoot(cwd);
  if (!root) {
    return {
      detected: false,
      root: null,
      headCommit: null,
      hasUncommittedChanges: false,
      headPushed: null,
      remoteBranches: [],
      remotes: [],
      githubRepositories: [],
      selectedRepository: null,
      ambiguousRemotes: false,
      nonGitHubOnly: false,
    };
  }

  const [head, dirty, remoteInfo] = await Promise.all([
    headCommit(root),
    hasUncommittedChanges(root),
    inspectGitRemotes(root),
  ]);
  const pushInfo = head ? await isCommitPushed(root, head) : { pushed: false, remoteBranches: [] };

  return {
    detected: true,
    root,
    headCommit: head,
    hasUncommittedChanges: dirty,
    headPushed: pushInfo.pushed,
    remoteBranches: pushInfo.remoteBranches,
    remotes: remoteInfo.remotes,
    githubRepositories: remoteInfo.githubRepositories,
    selectedRepository: remoteInfo.selectedRepository,
    ambiguousRemotes: remoteInfo.ambiguous,
    nonGitHubOnly: remoteInfo.nonGitHubOnly,
  };
}

export async function discoverUnifiedCapabilities({
  cwd = process.cwd(),
  origin,
  expectedRepository = null,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
  skipHostedProbe = false,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const repository = await inspectRepositoryContext(cwd);
  const localProfile = repository.root ? await discoverRepository(repository.root) : null;
  const targetRepo = expectedRepository ?? repository.selectedRepository;

  const hosted = skipHostedProbe
    ? {
        origin: normalizedOrigin,
        reachable: null,
        status: "SKIPPED",
        credential: { authenticated: false, expired: false, scope: null, expiresAt: null, backend: null },
        authorizedProjects: [],
        matchedProjectId: null,
        currentRepositoryAuthorized: false,
        browserUrl: null,
        summary: "Hosted capability probe skipped.",
        next: null,
      }
    : await probeHostedCapabilities({
        origin: normalizedOrigin,
        repository: targetRepo,
        env,
        store,
        fetcher,
      });

  return {
    repository,
    local: {
      available: Boolean(repository.detected),
      trustLevel: "LOCAL_PROVISIONAL",
      tools: LOCAL_TOOLS,
      profile: localProfile,
    },
    hosted: {
      ...hosted,
      trustLevel: "HOSTED_UNATTESTED",
      tools: HOSTED_TOOLS,
    },
    routing: {
      localExecution: "Use local tools for working-tree edits, uncommitted checks, and local commit verification without an account.",
      hostedExecution:
        "Use hosted tools for pushed commits, durable investigations, system graph/contracts, and repository-level assurance.",
      isolation:
        "Uncommitted changes are never uploaded. Hosted tools require GitHub OAuth, explicit repository authorization, and pushed commits.",
    },
  };
}

export async function routeOperation({
  operation,
  mode = null,
  commit = null,
  expectedRepository = null,
  projectId = null,
  workingTree = false,
  cwd = process.cwd(),
  origin,
  env = process.env,
  store = createCredentialStore({ env }),
  fetcher = globalThis.fetch,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin, env);
  const repository = await inspectRepositoryContext(cwd);

  if (LOCAL_ONLY_OPERATIONS.has(operation) || (workingTree && !HOSTED_ONLY_OPERATIONS.has(operation))) {
    if (!repository.detected) {
      return {
        allowed: false,
        runtime: "local",
        status: "REPOSITORY_REQUIRED",
        summary: "No Git repository was detected at the target path.",
        next: "Run inside a Git repository or pass `repo` with the repository path.",
      };
    }
    return {
      allowed: true,
      runtime: "local",
      trustLevel: "LOCAL_PROVISIONAL",
      repository: repository.selectedRepository,
      root: repository.root,
    };
  }

  // Hosted operation routing: never silently downgrade to local.
  const requiresPushedCommit =
    (operation === "investigate" && (mode === "execute" || mode === "replay")) ||
    operation === "hosted_verify";

  if (workingTree && HOSTED_ONLY_OPERATIONS.has(operation)) {
    return {
      allowed: false,
      runtime: "hosted",
      status: "UNCOMMITTED_CHANGES_NOT_UPLOADED",
      summary:
        "Hosted Traceyard operations never upload or inspect uncommitted working-tree changes.",
      next: "Use local `check` or `run` for working-tree edits, or commit and push before running hosted operations.",
    };
  }

  if (repository.detected && repository.nonGitHubOnly && !expectedRepository && !projectId) {
    return {
      allowed: false,
      runtime: "hosted",
      status: "NON_GITHUB_REPOSITORY",
      summary:
        "This repository's Git remotes are not hosted on GitHub. Hosted Traceyard features require a GitHub repository.",
      next: "Local Traceyard tools (`discover`, `plan`, `run`, `check`, `verify`, `guard`) remain available without GitHub.",
    };
  }

  if (repository.detected && repository.ambiguousRemotes && !expectedRepository && !projectId) {
    return {
      allowed: false,
      runtime: "hosted",
      status: "AMBIGUOUS_REPOSITORY",
      candidates: repository.githubRepositories,
      summary: `Multiple GitHub remotes detected (${repository.githubRepositories.join(", ")}). Specify expectedRepository or projectId instead of guessing.`,
      next: "Pass `expectedRepository` (owner/name) or `projectId` to select the intended repository.",
    };
  }

  const targetRepo = expectedRepository ?? repository.selectedRepository;
  const hosted = await probeHostedCapabilities({
    origin: normalizedOrigin,
    repository: targetRepo,
    projectId,
    env,
    store,
    fetcher,
  });

  if (hosted.status === "HOSTED_AUTH_REQUIRED") {
    return {
      allowed: false,
      runtime: "hosted",
      status: "HOSTED_AUTH_REQUIRED",
      summary: hosted.summary,
      next: hosted.next,
    };
  }

  if (hosted.status === "HOSTED_UNREACHABLE") {
    return {
      allowed: false,
      runtime: "hosted",
      status: "HOSTED_UNREACHABLE",
      summary: hosted.summary,
      next: hosted.next,
    };
  }

  if (!hosted.matchedProjectId && !projectId) {
    return {
      allowed: false,
      runtime: "hosted",
      status: hosted.status,
      browserUrl: hosted.browserUrl,
      authorizedProjects: hosted.authorizedProjects,
      summary: hosted.summary,
      next: hosted.next,
    };
  }

  if (requiresPushedCommit) {
    if (!commit && repository.detected) {
      if (repository.hasUncommittedChanges) {
        return {
          allowed: false,
          runtime: "hosted",
          status: "UNCOMMITTED_CHANGES_NOT_UPLOADED",
          summary:
            "Working tree has uncommitted changes, and hosted execution only runs against pushed commits.",
          next: "Use local `check` for uncommitted changes, or commit and push a 40-character SHA for hosted execution.",
        };
      }
      if (repository.headPushed === false) {
        return {
          allowed: false,
          runtime: "hosted",
          status: "PUSH_REQUIRED",
          commit: repository.headCommit,
          summary: `Local HEAD (${repository.headCommit?.slice(0, 12)}) has not been pushed to a remote branch. Hosted execution requires a pushed commit.`,
          next: "Push your commit to GitHub, or use local `reproduce` / `verify` on this machine.",
        };
      }
    }
    if (
      commit &&
      repository.detected &&
      repository.headCommit === commit &&
      repository.headPushed === false
    ) {
      return {
        allowed: false,
        runtime: "hosted",
        status: "PUSH_REQUIRED",
        commit,
        summary: `Commit ${commit.slice(0, 12)} is only present locally and has not been pushed to a remote branch.`,
        next: "Push the commit to GitHub before running hosted execution or verification.",
      };
    }
  }

  return {
    allowed: true,
    runtime: "hosted",
    trustLevel: "HOSTED_UNATTESTED",
    origin: normalizedOrigin,
    projectId: projectId ?? hosted.matchedProjectId,
    repository: targetRepo,
    commit: commit ?? (requiresPushedCommit ? repository.headCommit : null),
  };
}
