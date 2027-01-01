export function git(cwd: string, args: string[], options?: { timeoutMs?: number }): Promise<string>;
export function repositoryRoot(cwd: string): Promise<string | null>;
export function resolveCommit(repo: string, ref: string): Promise<string | null>;
export function changedFiles(repo: string, from: string, to: string): Promise<string[]>;
export function hasUncommittedChanges(repo: string): Promise<boolean>;
export function parseGitHubRemoteUrl(url: string): string | null;
export function githubRepository(repo: string): Promise<string | null>;
export function inspectGitRemotes(repo: string): Promise<{
  remotes: Array<{ name: string; url: string; githubRepository: string | null }>;
  githubRepositories: string[];
  selectedRepository: string | null;
  ambiguous: boolean;
  nonGitHubOnly: boolean;
}>;
export function isCommitPushed(
  repo: string,
  commit: string,
): Promise<{ pushed: boolean | null; remoteBranches: string[] }>;
export function headCommit(repo: string): Promise<string | null>;
export function showFile(repo: string, commit: string | null, path: string): Promise<string | null>;
export interface WorktreeSnapshot {
  /** SHA-256 over HEAD, the tracked diff and every classified untracked path. */
  fingerprint: string;
  /** SHA-256 over HEAD and the tracked diff only. */
  tracked: string;
  /** Untracked, non-ignored path to a deterministic path digest. */
  untracked: Map<string, string>;
  /** False when some untracked files could not be hashed. */
  complete: boolean;
  /** Actionable descriptions of paths that could not be classified or hashed. */
  errors: string[];
}
export function worktreeSnapshot(repo: string): Promise<WorktreeSnapshot>;
export function worktreeChanged(before: WorktreeSnapshot, after: WorktreeSnapshot): boolean;
export function filesAtCommit(repo: string, commit: string): Promise<string[]>;
export function onFirstParentLine(repo: string, ancestor: string, commit: string): Promise<boolean>;
export function changedThroughLinks(
  repo: string,
  from: string,
  to: string,
  changed: readonly string[],
): Promise<string[]>;
