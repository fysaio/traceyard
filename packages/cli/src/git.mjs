import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, readdir, realpath } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd, args, { timeoutMs = 15000 } = {}) {
  const { stdout } = await run("git", args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

/** The top of the git repository that contains `cwd`. */
export async function repositoryRoot(cwd) {
  try {
    // Real paths, so Windows short names (RUNNER~1) and symlinked temp dirs
    // compare equal to the long path git reports.
    return await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]));
  } catch {
    return null;
  }
}

/** Resolve a ref to its full SHA, or null if this clone does not have it. */
export async function resolveCommit(repo, ref) {
  try {
    return await git(repo, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"]);
  } catch {
    return null;
  }
}

/** Files that differ between two commits, as repository-relative paths. */
export async function changedFiles(repo, from, to) {
  // -z keeps names as they are. Without it Git quotes and escapes non-ASCII
  // names, and a quoted path matches none of the test-input rules.
  const out = await git(repo, ["diff", "--name-only", "--no-renames", "-z", from, to], {
    timeoutMs: 60000,
  });
  return out.split("\0").filter(Boolean);
}

/** True when tracked files have uncommitted changes. Untracked files are ignored. */
export async function hasUncommittedChanges(repo) {
  const out = await git(repo, ["status", "--porcelain", "--untracked-files=no"]);
  return out.length > 0;
}

export function parseGitHubRemoteUrl(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  return match?.[1] ?? null;
}

/** "owner/name" for the origin remote when it points at GitHub, otherwise null. */
export async function githubRepository(repo) {
  let url;
  try {
    url = await git(repo, ["remote", "get-url", "origin"]);
  } catch {
    return null;
  }
  return parseGitHubRemoteUrl(url);
}

/**
 * Inspect all configured git remotes to detect GitHub repository identity
 * without guessing when multiple distinct GitHub repositories exist.
 */
export async function inspectGitRemotes(repo) {
  let raw;
  try {
    raw = await git(repo, ["remote", "-v"]);
  } catch {
    return {
      remotes: [],
      githubRepositories: [],
      selectedRepository: null,
      ambiguous: false,
      nonGitHubOnly: false,
    };
  }
  const byName = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^([^\s]+)\s+([^\s]+)\s+\((fetch|push)\)$/);
    if (!match) continue;
    const [, name, url, kind] = match;
    if (!byName.has(name) || kind === "fetch") {
      byName.set(name, { name, url, githubRepository: parseGitHubRemoteUrl(url) });
    }
  }
  const remotes = [...byName.values()];
  const uniqueGitHub = new Map();
  for (const remote of remotes) {
    if (remote.githubRepository) {
      const key = remote.githubRepository.toLowerCase();
      if (!uniqueGitHub.has(key)) uniqueGitHub.set(key, remote.githubRepository);
    }
  }
  const githubRepositories = [...uniqueGitHub.values()];
  const ambiguous = githubRepositories.length > 1;
  return {
    remotes,
    githubRepositories,
    selectedRepository: githubRepositories.length === 1 ? githubRepositories[0] : null,
    ambiguous,
    nonGitHubOnly: remotes.length > 0 && githubRepositories.length === 0,
  };
}

/** Check whether a commit is reachable from any local remote-tracking branch. */
export async function isCommitPushed(repo, commit) {
  if (!commit) return { pushed: false, remoteBranches: [] };
  try {
    const out = await git(repo, ["branch", "-r", "--contains", commit]);
    const remoteBranches = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { pushed: remoteBranches.length > 0, remoteBranches };
  } catch {
    return { pushed: null, remoteBranches: [] };
  }
}

/** Full SHA of HEAD, or null in a repository with no commits. */
export async function headCommit(repo) {
  return resolveCommit(repo, "HEAD");
}

/**
 * A file's contents at a commit (or in the working tree when commit is null).
 * Null when the file doesn't exist there or isn't inside the repository.
 */
export async function showFile(repo, commit, path) {
  if (!path || path.startsWith("/") || path.split("/").includes("..")) return null;
  try {
    if (commit) return await git(repo, ["show", `${commit}:${path}`], { timeoutMs: 15000 });
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    return await readFile(join(repo, path), "utf8");
  } catch {
    return null;
  }
}

const MAX_UNTRACKED = 2000;

const gitBuffer = (repo, args) =>
  run("git", args, {
    cwd: repo,
    timeout: 60000,
    maxBuffer: 256 * 1024 * 1024,
    encoding: "buffer",
  }).then(({ stdout }) => stdout);

const digest = (kind, value) =>
  createHash("sha256").update(kind + "\0").update(value).digest("hex");

async function hashUntrackedPath(repo, path) {
  const absolute = join(repo, path);
  const stat = await lstat(absolute);
  if (stat.isSymbolicLink()) return `symlink:${digest("target", await readlink(absolute))}`;
  if (stat.isFile()) {
    const content = await readFile(absolute);
    return `file:${stat.mode & 0o777}:${digest("content", content)}`;
  }
  throw new Error(`unsupported file type (mode ${stat.mode.toString(8)})`);
}

async function untrackedSpecialFiles(repo) {
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.name === ".git" && directory === repo) continue;
      const stat = await lstat(absolute);
      if (stat.isDirectory()) {
        const path = relative(repo, absolute).split("\\").join("/");
        const ignored = await git(repo, ["check-ignore", "--quiet", "--", path]).then(
          () => true,
          () => false,
        );
        if (ignored) continue;
        await walk(absolute);
        continue;
      }
      if (stat.isFile() || stat.isSymbolicLink()) continue;
      const path = relative(repo, absolute).split("\\").join("/");
      const ignored = await git(repo, ["check-ignore", "--quiet", "--", path]).then(
        () => true,
        () => false,
      );
      if (ignored) continue;
      const tracked = await git(repo, ["ls-files", "--error-unmatch", "--", path]).then(
        () => true,
        () => false,
      );
      if (!tracked) found.push(`${path}: unsupported file type (mode ${stat.mode.toString(8)})`);
    }
  };
  await walk(repo);
  return found;
}

/**
 * Snapshot of the working tree a `check` runs against: HEAD, the diff of
 * tracked files against HEAD (staged and unstaged), and non-ignored untracked
 * paths. Regular files are hashed without Git path-list parsing, and symlinks
 * are represented by their target text without following them. The same tree
 * always gives the same fingerprint, and any edit to a tracked or untracked
 * file changes it. `complete` is false when a path cannot be classified or
 * hashed; `errors` keeps those failures actionable instead of hiding them.
 */
export async function worktreeSnapshot(repo) {
  const head = (await resolveCommit(repo, "HEAD")) ?? "unborn";
  const diff = await gitBuffer(repo, [
    "diff",
    "HEAD",
    "--binary",
    "--no-ext-diff",
    "--no-color",
  ]).catch(
    // No HEAD yet: every tracked file is staged, so diff the index instead.
    () => gitBuffer(repo, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-color"]),
  );
  const tracked = createHash("sha256")
    .update("head\0" + head + "\0diff\0")
    .update(diff)
    .digest("hex");
  const listed = (
    await gitBuffer(repo, ["ls-files", "--others", "--exclude-standard", "-z"])
  ).toString("utf8");
  const names = listed.split("\0").filter(Boolean).sort();
  const untracked = new Map();
  const errors = [];
  const hashed = names.slice(0, MAX_UNTRACKED);
  for (const path of hashed)
    try {
      untracked.set(path, await hashUntrackedPath(repo, path));
    } catch (error) {
      errors.push(`${path}: ${error.message}`);
    }
  if (names.length > MAX_UNTRACKED)
    errors.push(`untracked path limit exceeded: ${names.length} paths, maximum ${MAX_UNTRACKED}`);
  errors.push(...(await untrackedSpecialFiles(repo)));
  const hash = createHash("sha256").update("tracked\0" + tracked + "\0untracked\0" + names.length);
  for (const [path, id] of untracked) hash.update("\0" + path + "\0" + id);
  return {
    fingerprint: hash.digest("hex"),
    tracked,
    untracked,
    complete: errors.length === 0 && hashed.length === names.length,
    errors,
  };
}

/**
 * True when `after` no longer matches the tree `before` described: a tracked
 * file changed, or an untracked file that existed before was edited or
 * removed. New untracked files are ignored, because test runners create
 * caches (__pycache__, coverage) in repositories that don't ignore them.
 */
export const worktreeChanged = (before, after) =>
  before.tracked !== after.tracked ||
  [...before.untracked].some(([path, id]) => after.untracked.get(path) !== id);

/** Every file tracked at a commit, as repository-relative paths. */
export async function filesAtCommit(repo, commit) {
  const out = await gitBuffer(repo, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit]);
  return out.toString("utf8").split("\0").filter(Boolean);
}

/**
 * True when `ancestor` is on `commit`'s own line of history (first parents
 * only). A commit that arrived through a merge doesn't count: a merge can
 * bring in a side commit without taking any of its files.
 */
export async function onFirstParentLine(repo, ancestor, commit) {
  try {
    const line = await gitBuffer(repo, ["rev-list", "--first-parent", commit, "--"]);
    return line.toString("utf8").split("\n").includes(ancestor);
  } catch {
    return false;
  }
}

/** Symlinks tracked at a commit, as `path -> target text`. */
async function symlinksAtCommit(repo, commit) {
  const out = await gitBuffer(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  const links = new Map();
  for (const entry of out.toString("utf8").split("\0")) {
    const match = entry.match(/^120000 blob ([0-9a-f]+)\t([\s\S]+)$/);
    if (match)
      links.set(match[2], (await gitBuffer(repo, ["cat-file", "blob", match[1]])).toString("utf8"));
  }
  return links;
}

/**
 * Every repository path read when opening `link`: each link passed through,
 * including linked folders partway along a target, and the final path. Targets
 * outside the repository end the walk.
 */
function pathsBehind(link, links) {
  const seen = [];
  let done = link.split("/").slice(0, -1);
  let rest = [link.split("/").at(-1)];
  // The limit stops link cycles.
  for (let hops = 0; rest.length;) {
    const part = rest.shift();
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!done.length) return seen;
      done.pop();
      continue;
    }
    const path = [...done, part].join("/");
    const target = links.get(path);
    if (target === undefined) {
      done.push(part);
      continue;
    }
    seen.push(path);
    if (posix.isAbsolute(target) || ++hops > 40) return seen;
    rest = [...target.split("/"), ...rest];
  }
  seen.push(done.join("/"));
  return seen;
}

/**
 * Symlinks that lead to something changed between two commits although the link
 * itself did not. A config or test file that is a link can be rewritten this
 * way without its own name appearing in the diff.
 */
export async function changedThroughLinks(repo, from, to, changed) {
  const maps = [await symlinksAtCommit(repo, from), await symlinksAtCommit(repo, to)];
  const touched = new Set(changed);
  const reached = (link, path) =>
    path !== link &&
    (path === ""
      ? touched.size > 0
      : [...touched].some((f) => f === path || f.startsWith(path + "/")));
  const found = [];
  // Repeat so a linked file inside a linked folder is followed to its end.
  for (let added = true; added;) {
    added = false;
    for (const links of maps)
      for (const link of links.keys())
        if (!touched.has(link) && pathsBehind(link, links).some((path) => reached(link, path))) {
          touched.add(link);
          found.push(link);
          added = true;
        }
  }
  return found;
}
