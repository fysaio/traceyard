import { canonicalJson } from "../../shared/contracts/evidence";
import { repositoryPathSchema } from "../../shared/contracts/repository-index";
import { sha256Hex } from "../lib/crypto";

const SHA40_RE = /^[a-f0-9]{40}$/;
const REPO_NAME_RE = /^[^/\s]+\/[^/\s]+$/;
export const MAX_AGGREGATE_CHANGED_PATHS = 25_000;
const utf8Encoder = new TextEncoder();

async function computeGitBlobSha1(bytes: Uint8Array): Promise<string> {
  const header = utf8Encoder.encode(`blob ${bytes.byteLength}\0`);
  const payload = new Uint8Array(header.byteLength + bytes.byteLength);
  payload.set(header, 0);
  payload.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", payload);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface GitTreeEntry {
  path: string;
  type: "blob" | "commit";
  mode: string;
  sha: string;
  size?: number;
}

export type AggregateTreeDiffChangeType =
  | "added"
  | "modified"
  | "deleted"
  | "mode_changed"
  | "type_changed";

export interface AggregateTreeDiffEntry {
  path: string;
  changeType: AggregateTreeDiffChangeType;
  baseType: "blob" | "commit" | null;
  headType: "blob" | "commit" | null;
  baseMode: string | null;
  headMode: string | null;
  baseSha: string | null;
  headSha: string | null;
  isSymlink: boolean;
  isSubmodule: boolean;
  isExecutableModeChange: boolean;
}

export interface AggregateTreeDiffBudgets {
  maxRequests?: number;
  maxDepth?: number;
  maxEntries?: number;
  maxChangedPaths?: number;
  maxResponseBytes?: number;
  maxDurationMs?: number;
}

export interface AggregateTreeDiffOptions extends AggregateTreeDiffBudgets {
  token?: string;
}

export interface AggregateTreeDiffSuccess {
  complete: true;
  repository: string;
  baseSha: string;
  headSha: string;
  baseTreeSha: string;
  headTreeSha: string;
  baseManifest: Map<string, GitTreeEntry>;
  headManifest: Map<string, GitTreeEntry>;
  entries: AggregateTreeDiffEntry[];
  changedPaths: string[];
  diffFingerprint: string;
  coverageLimitations: string[];
  stats: {
    requestsUsed: number;
    bytesRead: number;
    baseEntryCount: number;
    headEntryCount: number;
    truncatedFallbackUsed: boolean;
  };
}

export interface AggregateTreeDiffFailure {
  complete: false;
  repository: string;
  baseSha: string;
  headSha: string;
  baseTreeSha: string | null;
  headTreeSha: string | null;
  entries: [];
  changedPaths: [];
  diffFingerprint: null;
  errorCode: string;
  errorMessage: string;
  coverageLimitations: string[];
  stats: {
    requestsUsed: number;
    bytesRead: number;
    baseEntryCount: number;
    headEntryCount: number;
    truncatedFallbackUsed: boolean;
  };
}

export type AggregateTreeDiffResult = AggregateTreeDiffSuccess | AggregateTreeDiffFailure;

class TreeDiffBudgetOrIntegrityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TreeDiffBudgetOrIntegrityError";
    this.code = code;
  }
}

interface BudgetTracker {
  requestsUsed: number;
  bytesRead: number;
  startedAt: number;
  maxRequests: number;
  maxDepth: number;
  maxEntries: number;
  maxResponseBytes: number;
  maxDurationMs: number;
  truncatedFallbackUsed: boolean;
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function normalizeAndValidatePath(rawPath: string): string {
  const normalized = rawPath.replace(/^\/+/, "");
  const parsed = repositoryPathSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new TreeDiffBudgetOrIntegrityError(
      "INVALID_TREE_PATH",
      `Tree entry path "${rawPath}" is not a valid normalized repository path.`,
    );
  }
  return parsed.data;
}

async function fetchGitHubJson<T>(
  fetcher: typeof fetch,
  path: string,
  tracker: BudgetTracker,
  token?: string,
): Promise<T> {
  if (tracker.requestsUsed >= tracker.maxRequests) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_REQUESTS",
      `Git tree traversal exceeded request budget (${tracker.maxRequests}).`,
    );
  }
  if (Date.now() - tracker.startedAt > tracker.maxDurationMs) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_DURATION",
      `Git tree traversal exceeded execution duration budget (${tracker.maxDurationMs}ms).`,
    );
  }

  tracker.requestsUsed += 1;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Traceyard",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetcher(`https://api.github.com${path}`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new TreeDiffBudgetOrIntegrityError(
      response.status === 404 ? "OBJECT_NOT_FOUND" : "GITHUB_API_ERROR",
      `GitHub API request ${path} failed with HTTP ${response.status}.`,
    );
  }

  const buf = await response.arrayBuffer();
  const byteLen = buf.byteLength;
  tracker.bytesRead += byteLen;
  if (byteLen > tracker.maxResponseBytes || tracker.bytesRead > tracker.maxResponseBytes) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_BYTES",
      `Git tree traversal exceeded response-size budget (${tracker.maxResponseBytes} bytes).`,
    );
  }
  if (Date.now() - tracker.startedAt > tracker.maxDurationMs) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_DURATION",
      `Git tree traversal exceeded execution duration budget (${tracker.maxDurationMs}ms).`,
    );
  }

  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  try {
    const parsed = JSON.parse(text) as T;
    if (Date.now() - tracker.startedAt > tracker.maxDurationMs) {
      throw new TreeDiffBudgetOrIntegrityError(
        "BUDGET_EXCEEDED_DURATION",
        `Git tree traversal exceeded execution duration budget (${tracker.maxDurationMs}ms).`,
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof TreeDiffBudgetOrIntegrityError) throw err;
    throw new TreeDiffBudgetOrIntegrityError(
      "MALFORMED_GITHUB_RESPONSE",
      `GitHub API response for ${path} was not valid JSON.`,
    );
  }
}

interface RawGitCommitResponse {
  sha?: string;
  tree?: { sha?: string };
}

interface RawGitTreeItem {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
}

interface RawGitTreeResponse {
  sha?: string;
  truncated?: boolean;
  tree?: RawGitTreeItem[];
}

async function fetchCommitTreeSha(
  fetcher: typeof fetch,
  repository: string,
  commitSha: string,
  tracker: BudgetTracker,
  token?: string,
): Promise<string> {
  const commit = await fetchGitHubJson<RawGitCommitResponse>(
    fetcher,
    `/repos/${repository}/git/commits/${commitSha}`,
    tracker,
    token,
  );
  if (!commit.sha || commit.sha !== commitSha) {
    throw new TreeDiffBudgetOrIntegrityError(
      "INCONSISTENT_COMMIT_OBJECT",
      `Commit object SHA missing or mismatched: expected ${commitSha}, got ${String(commit.sha)}.`,
    );
  }
  const treeSha = commit?.tree?.sha;
  if (!treeSha || !SHA40_RE.test(treeSha)) {
    throw new TreeDiffBudgetOrIntegrityError(
      "MISSING_TREE_SHA",
      `Commit ${commitSha} is missing a valid tree.sha.`,
    );
  }
  return treeSha;
}

function addTreeLeafEntry(
  manifest: Map<string, GitTreeEntry>,
  fullPath: string,
  item: RawGitTreeItem,
  tracker: BudgetTracker,
): void {
  if (!item.sha || !SHA40_RE.test(item.sha)) {
    throw new TreeDiffBudgetOrIntegrityError(
      "INVALID_TREE_ENTRY",
      `Tree entry "${fullPath}" has invalid object SHA.`,
    );
  }
  if (!item.mode || typeof item.mode !== "string") {
    throw new TreeDiffBudgetOrIntegrityError(
      "INVALID_TREE_ENTRY",
      `Tree entry "${fullPath}" is missing file mode.`,
    );
  }
  if (item.type !== "blob" && item.type !== "commit") {
    throw new TreeDiffBudgetOrIntegrityError(
      "UNSUPPORTED_TREE_ENTRY_TYPE",
      `Tree entry "${fullPath}" has unexpected type "${String(item.type)}".`,
    );
  }
  const normalizedPath = normalizeAndValidatePath(fullPath);
  if (manifest.size >= tracker.maxEntries) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_ENTRIES",
      `Git tree manifest exceeded maximum entry budget (${tracker.maxEntries}).`,
    );
  }
  manifest.set(normalizedPath, {
    path: normalizedPath,
    type: item.type,
    mode: item.mode,
    sha: item.sha,
    ...(typeof item.size === "number" ? { size: item.size } : {}),
  });
}

async function enumerateSubtreeNonRecursive(
  fetcher: typeof fetch,
  repository: string,
  treeSha: string,
  prefix: string,
  depth: number,
  manifest: Map<string, GitTreeEntry>,
  tracker: BudgetTracker,
  token?: string,
): Promise<void> {
  if (depth > tracker.maxDepth) {
    throw new TreeDiffBudgetOrIntegrityError(
      "BUDGET_EXCEEDED_DEPTH",
      `Git tree traversal exceeded maximum depth (${tracker.maxDepth}).`,
    );
  }
  const treeResp = await fetchGitHubJson<RawGitTreeResponse>(
    fetcher,
    `/repos/${repository}/git/trees/${treeSha}`,
    tracker,
    token,
  );
  if (!treeResp.sha || treeResp.sha !== treeSha) {
    throw new TreeDiffBudgetOrIntegrityError(
      "INCONSISTENT_TREE_OBJECT",
      `Tree object SHA missing or mismatched: expected ${treeSha}, got ${String(treeResp.sha)}.`,
    );
  }
  if (treeResp.truncated === true) {
    throw new TreeDiffBudgetOrIntegrityError(
      "TRUNCATED_SUBTREE",
      `Non-recursive Git tree ${treeSha} at "${prefix || "/"}" was still truncated.`,
    );
  }
  if (!Array.isArray(treeResp.tree)) {
    throw new TreeDiffBudgetOrIntegrityError(
      "MALFORMED_TREE_OBJECT",
      `Git tree ${treeSha} did not return a valid tree array.`,
    );
  }

  for (const item of treeResp.tree) {
    if (!item.path || item.path.includes("/") || item.path === "." || item.path === "..") {
      throw new TreeDiffBudgetOrIntegrityError(
        "INVALID_TREE_ENTRY",
        `Invalid segment name "${String(item.path)}" in tree ${treeSha}.`,
      );
    }
    const fullPath = prefix ? `${prefix}/${item.path}` : item.path;
    if (item.type === "tree") {
      if (!item.sha || !SHA40_RE.test(item.sha)) {
        throw new TreeDiffBudgetOrIntegrityError(
          "INVALID_TREE_ENTRY",
          `Subtree "${fullPath}" has invalid tree SHA.`,
        );
      }
      await enumerateSubtreeNonRecursive(
        fetcher,
        repository,
        item.sha,
        fullPath,
        depth + 1,
        manifest,
        tracker,
        token,
      );
    } else {
      addTreeLeafEntry(manifest, fullPath, item, tracker);
    }
  }
}

async function fetchCompleteTreeManifest(
  fetcher: typeof fetch,
  repository: string,
  treeSha: string,
  tracker: BudgetTracker,
  token?: string,
): Promise<Map<string, GitTreeEntry>> {
  const manifest = new Map<string, GitTreeEntry>();
  const recursiveResp = await fetchGitHubJson<RawGitTreeResponse>(
    fetcher,
    `/repos/${repository}/git/trees/${treeSha}?recursive=1`,
    tracker,
    token,
  );
  if (!recursiveResp.sha || recursiveResp.sha !== treeSha) {
    throw new TreeDiffBudgetOrIntegrityError(
      "INCONSISTENT_TREE_OBJECT",
      `Root tree SHA missing or mismatched: expected ${treeSha}, got ${String(recursiveResp.sha)}.`,
    );
  }
  if (!Array.isArray(recursiveResp.tree)) {
    throw new TreeDiffBudgetOrIntegrityError(
      "MALFORMED_TREE_OBJECT",
      `Root tree ${treeSha} did not return a valid tree array.`,
    );
  }

  if (recursiveResp.truncated === true) {
    tracker.truncatedFallbackUsed = true;
    await enumerateSubtreeNonRecursive(
      fetcher,
      repository,
      treeSha,
      "",
      0,
      manifest,
      tracker,
      token,
    );
    return manifest;
  }

  for (const item of recursiveResp.tree) {
    if (!item.path) {
      throw new TreeDiffBudgetOrIntegrityError(
        "INVALID_TREE_ENTRY",
        `Tree ${treeSha} contains an entry with an empty path.`,
      );
    }
    if (item.type === "tree" && (!item.sha || !SHA40_RE.test(item.sha))) {
      throw new TreeDiffBudgetOrIntegrityError(
        "INVALID_TREE_ENTRY",
        `Subtree "${item.path}" has invalid tree SHA.`,
      );
    }
    if (item.type === "tree") continue;
    addTreeLeafEntry(manifest, item.path, item, tracker);
  }

  return manifest;
}

/**
 * Authoritatively retrieve and diff the complete Git trees for baseSha and headSha.
 * Fails closed on truncation without full subtree fallback, missing objects, or budget exhaustion.
 */
export async function fetchAggregateTreeDiff(
  fetcher: typeof fetch,
  repository: string,
  baseSha: string,
  headSha: string,
  options: AggregateTreeDiffOptions = {},
): Promise<AggregateTreeDiffResult> {
  const tracker: BudgetTracker = {
    requestsUsed: 0,
    bytesRead: 0,
    startedAt: Date.now(),
    maxRequests: options.maxRequests ?? 200,
    maxDepth: options.maxDepth ?? 32,
    maxEntries: options.maxEntries ?? 25_000,
    maxResponseBytes: options.maxResponseBytes ?? 10 * 1024 * 1024,
    maxDurationMs: options.maxDurationMs ?? 25_000,
    truncatedFallbackUsed: false,
  };

  let baseTreeSha: string | null = null;
  let headTreeSha: string | null = null;
  let baseCount = 0;
  let headCount = 0;

  try {
    if (!REPO_NAME_RE.test(repository)) {
      throw new TreeDiffBudgetOrIntegrityError(
        "INVALID_REPOSITORY",
        `Invalid repository name "${repository}".`,
      );
    }
    if (!SHA40_RE.test(baseSha) || !SHA40_RE.test(headSha)) {
      throw new TreeDiffBudgetOrIntegrityError(
        "INVALID_REVISION_SHA",
        "Both baseSha and headSha must be 40-character lowercase hex SHAs.",
      );
    }

    baseTreeSha = await fetchCommitTreeSha(fetcher, repository, baseSha, tracker, options.token);
    headTreeSha = await fetchCommitTreeSha(fetcher, repository, headSha, tracker, options.token);

    const baseManifest = await fetchCompleteTreeManifest(
      fetcher,
      repository,
      baseTreeSha,
      tracker,
      options.token,
    );
    baseCount = baseManifest.size;

    const headManifest = await fetchCompleteTreeManifest(
      fetcher,
      repository,
      headTreeSha,
      tracker,
      options.token,
    );
    headCount = headManifest.size;

    const allPaths = [...new Set([...baseManifest.keys(), ...headManifest.keys()])].sort(
      compareStrings,
    );
    const entries: AggregateTreeDiffEntry[] = [];
    const coverageLimitations: string[] = [];

    for (const path of allPaths) {
      const base = baseManifest.get(path) ?? null;
      const head = headManifest.get(path) ?? null;
      if (base && head && base.type === head.type && base.mode === head.mode && base.sha === head.sha) {
        continue;
      }

      let changeType: AggregateTreeDiffChangeType;
      if (!base && head) {
        changeType = "added";
      } else if (base && !head) {
        changeType = "deleted";
      } else if (base && head && base.type !== head.type) {
        changeType = "type_changed";
      } else if (base && head && base.mode !== head.mode && base.sha === head.sha) {
        changeType = "mode_changed";
      } else {
        changeType = "modified";
      }

      const isSymlink = base?.mode === "120000" || head?.mode === "120000";
      const isSubmodule =
        base?.type === "commit" ||
        head?.type === "commit" ||
        base?.mode === "160000" ||
        head?.mode === "160000";
      const isExecutableModeChange =
        (base?.mode === "100644" && head?.mode === "100755") ||
        (base?.mode === "100755" && head?.mode === "100644");

      if (isSymlink) {
        coverageLimitations.push(`Symlink changed at "${path}"; symlink targets are not dereferenced.`);
      }
      if (isSubmodule) {
        coverageLimitations.push(
          `Submodule pointer changed at "${path}"; nested submodule repository contents are not inspected.`,
        );
      }

      entries.push({
        path,
        changeType,
        baseType: base?.type ?? null,
        headType: head?.type ?? null,
        baseMode: base?.mode ?? null,
        headMode: head?.mode ?? null,
        baseSha: base?.sha ?? null,
        headSha: head?.sha ?? null,
        isSymlink,
        isSubmodule,
        isExecutableModeChange,
      });
    }

    const maxChangedPaths = options.maxChangedPaths ?? MAX_AGGREGATE_CHANGED_PATHS;
    if (entries.length > maxChangedPaths) {
      throw new TreeDiffBudgetOrIntegrityError(
        "BUDGET_EXCEEDED_CHANGED_PATHS",
        `Aggregate tree diff exceeded changed-path limit (${entries.length} > ${maxChangedPaths}).`,
      );
    }

    const diffFingerprint = await sha256Hex(
      canonicalJson({
        repository,
        baseSha,
        headSha,
        baseTreeSha,
        headTreeSha,
        entries: entries.map((e) => ({
          path: e.path,
          changeType: e.changeType,
          baseType: e.baseType,
          headType: e.headType,
          baseMode: e.baseMode,
          headMode: e.headMode,
          baseSha: e.baseSha,
          headSha: e.headSha,
        })),
      }),
    );

    return {
      complete: true,
      repository,
      baseSha,
      headSha,
      baseTreeSha,
      headTreeSha,
      baseManifest,
      headManifest,
      entries,
      changedPaths: entries.map((e) => e.path),
      diffFingerprint,
      coverageLimitations,
      stats: {
        requestsUsed: tracker.requestsUsed,
        bytesRead: tracker.bytesRead,
        baseEntryCount: baseCount,
        headEntryCount: headCount,
        truncatedFallbackUsed: tracker.truncatedFallbackUsed,
      },
    };
  } catch (err) {
    const code =
      err instanceof TreeDiffBudgetOrIntegrityError ? err.code : "TREE_DIFF_FAILED";
    const message =
      err instanceof Error ? err.message : "Failed to retrieve authoritative Git tree diff.";
    return {
      complete: false,
      repository,
      baseSha,
      headSha,
      baseTreeSha,
      headTreeSha,
      entries: [],
      changedPaths: [],
      diffFingerprint: null,
      errorCode: code,
      errorMessage: message,
      coverageLimitations: [message],
      stats: {
        requestsUsed: tracker.requestsUsed,
        bytesRead: tracker.bytesRead,
        baseEntryCount: baseCount,
        headEntryCount: headCount,
        truncatedFallbackUsed: tracker.truncatedFallbackUsed,
      },
    };
  }
}

export interface ImmutableBlobResult {
  ok: true;
  sha: string;
  bytes: Uint8Array;
  text: string | null;
  isBinary: boolean;
  isLfsPointer: boolean;
  size: number;
}

export interface ImmutableBlobError {
  ok: false;
  errorCode: string;
  errorMessage: string;
}

const LFS_POINTER_RE = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:[a-f0-9]{64}\r?\nsize \d+/m;

export interface BlobFetchBudget {
  requestsUsed: number;
  bytesRead: number;
  startedAt: number;
  maxRequests: number;
  maxBytes: number;
  maxDurationMs: number;
}

export function createBlobFetchBudget(
  overrides: Partial<Pick<BlobFetchBudget, "maxRequests" | "maxBytes" | "maxDurationMs">> = {},
): BlobFetchBudget {
  return {
    requestsUsed: 0,
    bytesRead: 0,
    startedAt: Date.now(),
    maxRequests: overrides.maxRequests ?? 100,
    maxBytes: overrides.maxBytes ?? 25 * 1024 * 1024,
    maxDurationMs: overrides.maxDurationMs ?? 20_000,
  };
}

/**
 * Fetch an immutable Git blob by exact SHA, verify its identity and Git SHA-1 content hash,
 * and classify binary/LFS payloads under explicit request, byte, and duration budgets.
 */
export async function fetchImmutableGitBlob(
  fetcher: typeof fetch,
  repository: string,
  blobSha: string,
  options: { token?: string; maxBytes?: number; budget?: BlobFetchBudget } = {},
): Promise<ImmutableBlobResult | ImmutableBlobError> {
  if (!REPO_NAME_RE.test(repository) || !SHA40_RE.test(blobSha)) {
    return {
      ok: false,
      errorCode: "INVALID_BLOB_REQUEST",
      errorMessage: "Invalid repository or blob SHA.",
    };
  }

  const budget = options.budget;
  if (budget) {
    if (budget.requestsUsed >= budget.maxRequests) {
      return {
        ok: false,
        errorCode: "BLOB_BUDGET_EXCEEDED_REQUESTS",
        errorMessage: `Blob retrieval exceeded request budget (${budget.maxRequests}).`,
      };
    }
    if (Date.now() - budget.startedAt > budget.maxDurationMs) {
      return {
        ok: false,
        errorCode: "BLOB_BUDGET_EXCEEDED_DURATION",
        errorMessage: `Blob retrieval exceeded execution duration budget (${budget.maxDurationMs}ms).`,
      };
    }
    budget.requestsUsed += 1;
  }

  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Traceyard",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  let response: Response;
  try {
    response = await fetcher(`https://api.github.com/repos/${repository}/git/blobs/${blobSha}`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: "BLOB_FETCH_ERROR",
      errorMessage: err instanceof Error ? err.message : "Failed to fetch Git blob.",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      errorCode: response.status === 404 ? "BLOB_NOT_FOUND" : "BLOB_HTTP_ERROR",
      errorMessage: `Git blob ${blobSha} returned HTTP ${response.status}.`,
    };
  }

  const buf = await response.arrayBuffer();
  const responseBytes = buf.byteLength;
  if (budget) {
    budget.bytesRead += responseBytes;
    if (budget.bytesRead > budget.maxBytes) {
      return {
        ok: false,
        errorCode: "BLOB_BUDGET_EXCEEDED_BYTES",
        errorMessage: `Blob retrieval exceeded byte budget (${budget.maxBytes} bytes).`,
      };
    }
    if (Date.now() - budget.startedAt > budget.maxDurationMs) {
      return {
        ok: false,
        errorCode: "BLOB_BUDGET_EXCEEDED_DURATION",
        errorMessage: `Blob retrieval exceeded execution duration budget (${budget.maxDurationMs}ms).`,
      };
    }
  }
  if (responseBytes > maxBytes * 2) {
    return {
      ok: false,
      errorCode: "BLOB_TOO_LARGE",
      errorMessage: `Git blob ${blobSha} response exceeded size limit.`,
    };
  }

  const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf);
  let data: { sha?: string; encoding?: string; content?: string; size?: number };
  try {
    data = JSON.parse(rawText) as { sha?: string; encoding?: string; content?: string; size?: number };
  } catch {
    return {
      ok: false,
      errorCode: "BLOB_MALFORMED_JSON",
      errorMessage: `Git blob ${blobSha} returned invalid JSON.`,
    };
  }

  if (!data.sha || data.sha !== blobSha) {
    return {
      ok: false,
      errorCode: "BLOB_SHA_MISMATCH",
      errorMessage: `Git blob SHA missing or mismatched: expected ${blobSha}, got ${String(data.sha)}.`,
    };
  }

  if (data.encoding !== "base64" || typeof data.content !== "string") {
    return {
      ok: false,
      errorCode: "BLOB_UNSUPPORTED_ENCODING",
      errorMessage: `Git blob ${blobSha} returned unsupported encoding "${String(data.encoding)}".`,
    };
  }

  const cleaned = data.content.replace(/\s+/g, "");
  let bytes: Uint8Array;
  try {
    const bin = atob(cleaned);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return {
      ok: false,
      errorCode: "BLOB_BASE64_DECODE_ERROR",
      errorMessage: `Git blob ${blobSha} base64 content could not be decoded.`,
    };
  }

  if (bytes.length > maxBytes) {
    return {
      ok: false,
      errorCode: "BLOB_TOO_LARGE",
      errorMessage: `Git blob ${blobSha} decoded size (${bytes.length}) exceeded limit.`,
    };
  }

  const recomputedSha = await computeGitBlobSha1(bytes);
  if (recomputedSha !== blobSha) {
    return {
      ok: false,
      errorCode: "BLOB_CONTENT_SHA_MISMATCH",
      errorMessage: `Git blob ${blobSha} content SHA-1 mismatch (computed ${recomputedSha}).`,
    };
  }

  if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
    return {
      ok: false,
      errorCode: "BLOB_BUDGET_EXCEEDED_DURATION",
      errorMessage: `Blob retrieval exceeded execution duration budget (${budget.maxDurationMs}ms).`,
    };
  }

  const sampleLen = Math.min(bytes.length, 8192);
  let hasNul = false;
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) {
      hasNul = true;
      break;
    }
  }

  let text: string | null = null;
  let isBinary = hasNul;
  if (!hasNul) {
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      isBinary = true;
    }
  }

  const isLfsPointer = Boolean(text && LFS_POINTER_RE.test(text));
  return {
    ok: true,
    sha: blobSha,
    bytes,
    text,
    isBinary,
    isLfsPointer,
    size: bytes.length,
  };
}
