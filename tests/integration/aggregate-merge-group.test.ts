import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createApp } from "../../worker/api/app";
import { createUserSession, getOrCreateGitHubIdentity } from "../../worker/persistence/identity";
import { createOwnedProject, getDefaultProjectId } from "../../worker/persistence/projects";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import { buildSystemSnapshot, relationshipIdFor } from "../../packages/core/src/system-graph.mjs";
import { OPENAPI_COMPATIBILITY_ADAPTER } from "../../packages/core/src/validation-adapters.mjs";
import { saveSystemSnapshot } from "../../worker/services/system-graph-service";
import {
  registerContract,
  transitionContractApproval,
} from "../../worker/services/contract-registry-service";
import {
  createChangeAssessment,
  grantAuthorizedException,
  submitEvidenceToAssessment,
  verifyCombinedChangeRecord,
} from "../../worker/services/change-record-service";
import {
  fetchAggregateTreeDiff,
  fetchImmutableGitBlob,
} from "../../worker/services/git-tree-diff-service";
import {
  finalizeMergeGroupAssessment,
  processMergeGroupEvent,
} from "../../worker/services/merge-group-service";
import type { SystemEntity } from "../../shared/contracts/system-graph";
import { ORIGIN, createSession } from "./helpers";

const baseSpec = {
  openapi: "3.0.3",
  info: { title: "Aggregate API", version: "1.0.0" },
  paths: {
    "/orders": {
      get: {
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["orderId"],
                  properties: { orderId: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
  },
};

async function gitBlobSha(content: string | Uint8Array): Promise<string> {
  const body = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const hdr = new TextEncoder().encode(`blob ${body.byteLength}\0`);
  const buf = new Uint8Array(hdr.byteLength + body.byteLength);
  buf.set(hdr, 0);
  buf.set(body, hdr.byteLength);
  const dig = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createTestUser(id: number) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `agg-user-${id}`,
    name: `Agg User ${id}`,
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  const projectId = (await getDefaultProjectId(env.DB, user.id))!;
  return {
    userId: user.id,
    projectId,
    cookie: `${(await createSession()).cookie}; ty_auth_session=${session.token}`,
  };
}

async function makeGitHubEnv(): Promise<Env> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  return {
    ...env,
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "traceyard",
    GITHUB_APP_PRIVATE_KEY:
      "-----BEGIN PRIVATE KEY-----\n" +
      btoa(
        String.fromCharCode(
          ...new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)),
        ),
      ) +
      "\n-----END PRIVATE KEY-----",
  };
}

describe("Aggregate-first composition assurance", () => {
  describe("1. Git-tree diff correctness & budgets", () => {
    it("handles added, modified, deleted, renamed/moved, executable mode, symlink, submodule, and >300 files", async () => {
      const baseSha = "0".repeat(40);
      const headSha = "1".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const headTreeSha = "b".repeat(40);

      const bulkBase = Array.from({ length: 305 }, (_, i) => ({
        path: `src/bulk/file-${i}.ts`,
        mode: "100644",
        type: "blob",
        sha: "c".repeat(40),
      }));
      const bulkHead = bulkBase.map((e, i) =>
        i < 305 ? { ...e, sha: "d".repeat(40) } : e,
      );

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/commits/${baseSha}`)) {
          return new Response(JSON.stringify({ sha: baseSha, tree: { sha: baseTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/commits/${headSha}`)) {
          return new Response(JSON.stringify({ sha: headSha, tree: { sha: headTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
          return new Response(
            JSON.stringify({
              sha: baseTreeSha,
              truncated: false,
              tree: [
                { path: "src/deleted.ts", mode: "100644", type: "blob", sha: "1".repeat(40) },
                { path: "src/old-name.ts", mode: "100644", type: "blob", sha: "2".repeat(40) },
                { path: "scripts/run.sh", mode: "100644", type: "blob", sha: "3".repeat(40) },
                ...bulkBase,
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/trees/${headTreeSha}?recursive=1`)) {
          return new Response(
            JSON.stringify({
              sha: headTreeSha,
              truncated: false,
              tree: [
                { path: "src/added.ts", mode: "100644", type: "blob", sha: "4".repeat(40) },
                { path: "src/new-name.ts", mode: "100644", type: "blob", sha: "2".repeat(40) },
                { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "3".repeat(40) },
                { path: "links/current", mode: "120000", type: "blob", sha: "5".repeat(40) },
                { path: "vendor/sub", mode: "160000", type: "commit", sha: "6".repeat(40) },
                ...bulkHead,
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      };

      const diff = await fetchAggregateTreeDiff(mockFetch, "org/repo", baseSha, headSha);
      expect(diff.complete).toBe(true);
      if (!diff.complete) return;

      expect(diff.changedPaths.length).toBeGreaterThan(300);
      expect(diff.diffFingerprint).toMatch(/^[a-f0-9]{64}$/);

      const byPath = new Map(diff.entries.map((e) => [e.path, e]));
      expect(byPath.get("src/added.ts")?.changeType).toBe("added");
      expect(byPath.get("src/deleted.ts")?.changeType).toBe("deleted");
      expect(byPath.get("src/old-name.ts")?.changeType).toBe("deleted");
      expect(byPath.get("src/new-name.ts")?.changeType).toBe("added");
      expect(byPath.get("scripts/run.sh")?.changeType).toBe("mode_changed");
      expect(byPath.get("scripts/run.sh")?.isExecutableModeChange).toBe(true);
      expect(byPath.get("links/current")?.isSymlink).toBe(true);
      expect(byPath.get("vendor/sub")?.isSubmodule).toBe(true);
      expect(diff.coverageLimitations.some((l) => l.includes("Symlink"))).toBe(true);
      expect(diff.coverageLimitations.some((l) => l.includes("Submodule"))).toBe(true);
    });

    it("falls back to non-recursive subtree traversal when recursive=1 is truncated, and fails closed on truncated/inaccessible subtrees or budget exhaustion", async () => {
      const baseSha = "0".repeat(40);
      const headSha = "1".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const headTreeSha = "b".repeat(40);
      const subTreeSha = "c".repeat(40);

      // Case A: Truncated recursive root tree with complete non-recursive subtree fallback
      const fallbackFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/commits/${baseSha}`)) {
          return new Response(JSON.stringify({ sha: baseSha, tree: { sha: baseTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/commits/${headSha}`)) {
          return new Response(JSON.stringify({ sha: headSha, tree: { sha: headTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
          return new Response(JSON.stringify({ sha: baseTreeSha, truncated: false, tree: [] }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${headTreeSha}?recursive=1`)) {
          return new Response(JSON.stringify({ sha: headTreeSha, truncated: true, tree: [] }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${headTreeSha}`)) {
          return new Response(
            JSON.stringify({
              sha: headTreeSha,
              truncated: false,
              tree: [{ path: "packages", mode: "040000", type: "tree", sha: subTreeSha }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/trees/${subTreeSha}`)) {
          return new Response(
            JSON.stringify({
              sha: subTreeSha,
              truncated: false,
              tree: [{ path: "api.json", mode: "100644", type: "blob", sha: "d".repeat(40) }],
            }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      };

      const okFallback = await fetchAggregateTreeDiff(fallbackFetch, "org/repo", baseSha, headSha);
      expect(okFallback.complete).toBe(true);
      if (okFallback.complete) {
        expect(okFallback.stats.truncatedFallbackUsed).toBe(true);
        expect(okFallback.changedPaths).toEqual(["packages/api.json"]);
      }

      // Case B: Subtree itself is truncated -> fail closed
      const truncSubFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/trees/${subTreeSha}`)) {
          return new Response(JSON.stringify({ sha: subTreeSha, truncated: true, tree: [] }), { status: 200 });
        }
        return fallbackFetch(input);
      };
      const failTruncSub = await fetchAggregateTreeDiff(truncSubFetch, "org/repo", baseSha, headSha);
      expect(failTruncSub.complete).toBe(false);
      if (!failTruncSub.complete) {
        expect(failTruncSub.errorCode).toBe("TRUNCATED_SUBTREE");
      }

      // Case C: Inconsistent tree SHA -> fail closed
      const badShaFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/trees/${subTreeSha}`)) {
          return new Response(JSON.stringify({ sha: "9".repeat(40), truncated: false, tree: [] }), { status: 200 });
        }
        return fallbackFetch(input);
      };
      const failBadSha = await fetchAggregateTreeDiff(badShaFetch, "org/repo", baseSha, headSha);
      expect(failBadSha.complete).toBe(false);
      if (!failBadSha.complete) {
        expect(failBadSha.errorCode).toBe("INCONSISTENT_TREE_OBJECT");
      }

      // Case C2: Missing recursive root identity -> fail closed
      const missingRecursiveRootShaFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [] }), { status: 200 });
        }
        return fallbackFetch(input);
      };
      const failMissingRecursiveRootSha = await fetchAggregateTreeDiff(
        missingRecursiveRootShaFetch,
        "org/repo",
        baseSha,
        headSha,
      );
      expect(failMissingRecursiveRootSha.complete).toBe(false);
      if (!failMissingRecursiveRootSha.complete) {
        expect(failMissingRecursiveRootSha.errorCode).toBe("INCONSISTENT_TREE_OBJECT");
      }

      // Case C3: Missing nested identity in a recursive response -> fail closed
      const missingRecursiveNestedShaFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
          return new Response(
            JSON.stringify({
              sha: baseTreeSha,
              truncated: false,
              tree: [{ path: "packages", mode: "040000", type: "tree" }],
            }),
            { status: 200 },
          );
        }
        return fallbackFetch(input);
      };
      const failMissingRecursiveNestedSha = await fetchAggregateTreeDiff(
        missingRecursiveNestedShaFetch,
        "org/repo",
        baseSha,
        headSha,
      );
      expect(failMissingRecursiveNestedSha.complete).toBe(false);
      if (!failMissingRecursiveNestedSha.complete) {
        expect(failMissingRecursiveNestedSha.errorCode).toBe("INVALID_TREE_ENTRY");
      }

      // Case C4: Missing identity in a non-recursive subtree response -> fail closed
      const missingSubtreeShaFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/trees/${headTreeSha}`)) {
          return new Response(JSON.stringify({ truncated: false, tree: [] }), { status: 200 });
        }
        return fallbackFetch(input);
      };
      const failMissingSubtreeSha = await fetchAggregateTreeDiff(
        missingSubtreeShaFetch,
        "org/repo",
        baseSha,
        headSha,
      );
      expect(failMissingSubtreeSha.complete).toBe(false);
      if (!failMissingSubtreeSha.complete) {
        expect(failMissingSubtreeSha.errorCode).toBe("INCONSISTENT_TREE_OBJECT");
      }

      // Case D: Request budget exhaustion -> fail closed
      const failBudget = await fetchAggregateTreeDiff(fallbackFetch, "org/repo", baseSha, headSha, {
        maxRequests: 4,
      });
      expect(failBudget.complete).toBe(false);
      if (!failBudget.complete) {
        expect(failBudget.errorCode).toBe("BUDGET_EXCEEDED_REQUESTS");
      }
    });

    it("detects missing blobs, SHA mismatches, content SHA-1 mismatches, binary files, Git LFS pointers, missing commit/tree SHAs, and changed-path budget exhaustion", async () => {
      const lfsContent = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 12345\n";
      const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
      const binaryB64 = btoa(String.fromCharCode(...binaryBytes));
      const lfsSha = await gitBlobSha(lfsContent);
      const binSha = await gitBlobSha(binaryBytes);
      const wrongContentSha = "5".repeat(40);

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/git/blobs/${"1".repeat(40)}`)) {
          return new Response("Not found", { status: 404 });
        }
        if (url.endsWith(`/git/blobs/${"2".repeat(40)}`)) {
          return new Response(
            JSON.stringify({ sha: "9".repeat(40), encoding: "base64", content: btoa("{}") }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${lfsSha}`)) {
          return new Response(
            JSON.stringify({ sha: lfsSha, encoding: "base64", content: btoa(lfsContent) }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${binSha}`)) {
          return new Response(
            JSON.stringify({ sha: binSha, encoding: "base64", content: binaryB64 }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${wrongContentSha}`)) {
          return new Response(
            JSON.stringify({ sha: wrongContentSha, encoding: "base64", content: btoa("{\"tampered\":true}") }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      };

      const missing = await fetchImmutableGitBlob(mockFetch, "org/repo", "1".repeat(40));
      expect(missing.ok).toBe(false);

      const mismatch = await fetchImmutableGitBlob(mockFetch, "org/repo", "2".repeat(40));
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) expect(mismatch.errorCode).toBe("BLOB_SHA_MISMATCH");

      const contentMismatch = await fetchImmutableGitBlob(mockFetch, "org/repo", wrongContentSha);
      expect(contentMismatch.ok).toBe(false);
      if (!contentMismatch.ok) expect(contentMismatch.errorCode).toBe("BLOB_CONTENT_SHA_MISMATCH");

      const lfs = await fetchImmutableGitBlob(mockFetch, "org/repo", lfsSha);
      expect(lfs.ok).toBe(true);
      if (lfs.ok) expect(lfs.isLfsPointer).toBe(true);

      const bin = await fetchImmutableGitBlob(mockFetch, "org/repo", binSha);
      expect(bin.ok).toBe(true);
      if (bin.ok) expect(bin.isBinary).toBe(true);

      // Missing commit.sha must fail closed
      const baseSha = "0".repeat(40);
      const headSha = "1".repeat(40);
      const missingCommitShaRes = await fetchAggregateTreeDiff(
        async () => new Response(JSON.stringify({ tree: { sha: "a".repeat(40) } }), { status: 200 }),
        "org/repo",
        baseSha,
        headSha,
      );
      expect(missingCommitShaRes.complete).toBe(false);
      if (!missingCommitShaRes.complete) {
        expect(missingCommitShaRes.errorCode).toBe("INCONSISTENT_COMMIT_OBJECT");
      }

      // Changed-path budget exhaustion returns structured failure
      const oversizeRes = await fetchAggregateTreeDiff(
        async (input) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith(`/git/commits/${baseSha}`)) return new Response(JSON.stringify({ sha: baseSha, tree: { sha: "a".repeat(40) } }), { status: 200 });
          if (u.endsWith(`/git/commits/${headSha}`)) return new Response(JSON.stringify({ sha: headSha, tree: { sha: "b".repeat(40) } }), { status: 200 });
          if (u.endsWith(`/git/trees/${"a".repeat(40)}?recursive=1`)) return new Response(JSON.stringify({ sha: "a".repeat(40), truncated: false, tree: [] }), { status: 200 });
          return new Response(
            JSON.stringify({
              sha: "b".repeat(40),
              truncated: false,
              tree: [
                { path: "a.ts", mode: "100644", type: "blob", sha: "1".repeat(40) },
                { path: "b.ts", mode: "100644", type: "blob", sha: "2".repeat(40) },
                { path: "c.ts", mode: "100644", type: "blob", sha: "3".repeat(40) },
              ],
            }),
            { status: 200 },
          );
        },
        "org/repo",
        baseSha,
        headSha,
        { maxChangedPaths: 2 },
      );
      expect(oversizeRes.complete).toBe(false);
      if (!oversizeRes.complete) {
        expect(oversizeRes.errorCode).toBe("BUDGET_EXCEEDED_CHANGED_PATHS");
      }
    });
  });

  describe("2. Contract correctness, aggregate impact, Change Record integrity, and full check lifecycle", () => {
    it("evaluates provider + consumer changes as one aggregate ChangeSet, handles lifecycle pending -> evidence -> SATISFIED without PR discovery, and respects destroyed", async () => {
      const user = await createTestUser(9801);
      const ghEnv = await makeGitHubEnv();
      const repoNumericId = 980101;
      const now = new Date().toISOString();

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
        ).bind(98010, "acc-9801", "agg-user-9801", now),
        env.DB.prepare(
          "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(user.projectId, 98010, repoNumericId, "agg-user-9801/mono", "main", now),
      ]);

      // Build project SystemSnapshot with provider API + in-repo consumer + cross-repo consumer
      const files = [
        { path: "package.json", content: JSON.stringify({ name: "mono" }) },
        { path: "packages/api/openapi.json", content: JSON.stringify(baseSpec) },
        { path: "packages/web/package.json", content: JSON.stringify({ name: "@mono/web" }) },
        { path: "packages/web/src/orders.ts", content: "export const getOrders = () => {};" },
      ];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: {
          repositoryId: user.projectId,
          githubRepoId: repoNumericId,
          fullName: "agg-user-9801/mono",
          commitSha: "0".repeat(40),
        },
        index: analyzeRepositoryFiles(files),
        files,
        createdAt: "2026-12-22T10:00:00Z",
      });
      const apiEnt = snap.entities.find((e: SystemEntity) => e.type === "api")!;
      const webPkg = snap.entities.find((e: SystemEntity) => e.type === "package" && e.path === "packages/web")!;
      snap.relationships.push({
        id: relationshipIdFor("CONSUMES", webPkg.id, apiEnt.id, "maintainer_confirmed", "ws-map"),
        type: "CONSUMES",
        sourceEntityId: webPkg.id,
        targetEntityId: apiEnt.id,
        state: "Confirmed",
        provenance: { category: "maintainer_confirmed", source: "ws-map", extractorVersion: "1.0.0" },
        workspaceId: user.userId,
        repositoryId: user.projectId,
        crossRepository: false,
        metadata: {},
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const ctr = await registerContract(
        env.DB,
        user.userId,
        "maintainer",
        "maintainer",
        {
          name: "Orders API",
          contractType: "openapi",
          format: "json",
          repositoryId: user.projectId,
          sourcePath: "packages/api/openapi.json",
          approvalStatus: "declared",
          spec: baseSpec,
        },
        user.projectId,
      );
      await transitionContractApproval(
        env.DB,
        user.userId,
        ctr.contract.contractId,
        "maintainer",
        "maintainer",
        { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
        user.projectId,
      );

      const compatSpec = structuredClone(baseSpec);
      (compatSpec.paths["/orders"].get.responses["200"].content["application/json"].schema
        .properties as Record<string, unknown>).total = { type: "number" };

      const baseSha = "0".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const baseApiBlob = await gitBlobSha(JSON.stringify(baseSpec));
      const compatApiBlob = await gitBlobSha(JSON.stringify(compatSpec));

      const headSha = "1".repeat(40);
      const headTreeSha = "d".repeat(40);
      const checkUpdates: Array<{ method: string; head_sha: string; status: string; conclusion?: string }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/app/installations/") && url.includes("/access_tokens")) {
          return new Response(JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }), { status: 201 });
        }
        if (url.includes("/check-runs")) {
          const body = JSON.parse(String(init?.body)) as { head_sha: string; status: string; conclusion?: string };
          checkUpdates.push({
            method: init?.method ?? "POST",
            head_sha: body.head_sha,
            status: body.status,
            conclusion: body.conclusion,
          });
          return new Response(JSON.stringify({ id: 501 }), { status: 200 });
        }
        // Simulate GitHub PR discovery failing completely -> must NOT block aggregate assurance!
        if (url.includes("/commits/") && url.includes("/pulls")) {
          return new Response("Internal Server Error", { status: 500 });
        }
        if (url.endsWith(`/git/commits/${baseSha}`)) {
          return new Response(JSON.stringify({ sha: baseSha, tree: { sha: baseTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/commits/${headSha}`)) {
          return new Response(JSON.stringify({ sha: headSha, tree: { sha: headTreeSha } }), { status: 200 });
        }
        if (url.endsWith(`/git/trees/${baseTreeSha}?recursive=1`)) {
          return new Response(
            JSON.stringify({
              sha: baseTreeSha,
              truncated: false,
              tree: [
                { path: "packages/api/openapi.json", mode: "100644", type: "blob", sha: baseApiBlob },
                { path: "packages/web/src/orders.ts", mode: "100644", type: "blob", sha: "e".repeat(40) },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/trees/${headTreeSha}?recursive=1`)) {
          return new Response(
            JSON.stringify({
              sha: headTreeSha,
              truncated: false,
              tree: [
                { path: "packages/api/openapi.json", mode: "100644", type: "blob", sha: compatApiBlob },
                { path: "packages/web/src/orders.ts", mode: "100644", type: "blob", sha: "f".repeat(40) },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${baseApiBlob}`)) {
          return new Response(
            JSON.stringify({ sha: baseApiBlob, encoding: "base64", content: btoa(JSON.stringify(baseSpec)) }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${compatApiBlob}`)) {
          return new Response(
            JSON.stringify({ sha: compatApiBlob, encoding: "base64", content: btoa(JSON.stringify(compatSpec)) }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      };

      // 1. checks_requested arrives before evidence -> ASSESSING & Check Run in_progress (never permanently BLOCKED!)
      const mg1 = await processMergeGroupEvent(
        ghEnv,
        {
          action: "checks_requested",
          repository: { id: repoNumericId },
          merge_group: { head_sha: headSha, base_sha: baseSha },
        },
        mockFetch,
      );
      expect(mg1.treeComplete).toBe(true);
      expect(mg1.status).toBe("ASSESSING");
      expect(mg1.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(mg1.assessmentId).toBeTruthy();
      expect(checkUpdates.at(-1)).toEqual({
        method: "POST",
        head_sha: headSha,
        status: "in_progress",
        conclusion: undefined,
      });

      // 2. Duplicate checks_requested while pending re-evaluates cleanly without duplicating assessment
      const mgDup = await processMergeGroupEvent(
        ghEnv,
        {
          action: "checks_requested",
          repository: { id: repoNumericId },
          merge_group: { head_sha: headSha, base_sha: baseSha },
        },
        mockFetch,
      );
      expect(mgDup.assessmentId).toBe(mg1.assessmentId);
      expect(mgDup.status).toBe("ASSESSING");

      // 3. Submit HOSTED_ATTESTED evidence for all compiled obligations -> finalizes Check Run to success!
      const { getChangeRecord } = await import("../../worker/services/change-record-service");
      const record = await getChangeRecord(env.DB, user.userId, mg1.assessmentId!, user.projectId);
      const contractObl = record.obligations.find((o) => o.validationType === "contract_compatibility");
      const consumerObl = record.obligations.find((o) => o.validationType === "consumer_impact_check");
      expect(contractObl).toBeDefined();
      expect(consumerObl).toBeDefined();

      const { envelope: contractEnv } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: contractObl!,
        baseSpec,
        candidateSpec: compatSpec,
        repositoryId: user.projectId,
        runId: "run_agg_ctr",
        requestId: "req_agg_ctr",
        source: "HOSTED_ATTESTED",
      });
      await submitEvidenceToAssessment(
        env.DB,
        user.userId,
        mg1.assessmentId!,
        "supervisor",
        contractEnv,
        contractObl!.obligationId,
        { trustedSupervisor: true, projectId: user.projectId, env: ghEnv, fetcher: mockFetch },
      );

      // Still waiting for consumer obligation -> Check Run still in_progress
      const midRow = await env.DB.prepare("SELECT status FROM merge_group_events WHERE event_id=?")
        .bind(mg1.eventId)
        .first<{ status: string }>();
      expect(midRow?.status).toBe("ASSESSING");

      // Submit consumer obligation evidence -> triggers finalization to COMPLETED / success!
      await submitEvidenceToAssessment(
        env.DB,
        user.userId,
        mg1.assessmentId!,
        "supervisor",
        {
          schemaVersion: 1,
          evidenceId: "ev_" + "1".repeat(24),
          runId: "run_agg_cons",
          requestId: "req_agg_cons",
          repositoryId: user.projectId,
          source: "HOSTED_ATTESTED",
          scope: "FOCUSED",
          state: "COMPLETED",
          claim: "FOCUSED_PASS",
          revision: {
            commit: headSha,
            worktreeFingerprint: null,
            policyFingerprint: consumerObl!.policyFingerprint,
            inputFingerprint: consumerObl!.expectedEvidence.inputFingerprint,
            environmentFingerprint: "e".repeat(64),
          },
          binding: {
            obligationId: consumerObl!.obligationId,
            snapshotId: consumerObl!.snapshotId,
            adapter: consumerObl!.expectedEvidence.adapter,
            adapterVersion: consumerObl!.expectedEvidence.adapterVersion,
          },
          checks: [{ id: consumerObl!.requirementRef, status: "PASSED", required: true }],
          limitations: [],
          startedAt: now,
          completedAt: now,
        },
        consumerObl!.obligationId,
        { trustedSupervisor: true, projectId: user.projectId, env: ghEnv, fetcher: mockFetch },
      );

      const finalRow = await env.DB.prepare("SELECT status, outcome FROM merge_group_events WHERE event_id=?")
        .bind(mg1.eventId)
        .first<{ status: string; outcome: string }>();
      expect(finalRow?.status).toBe("COMPLETED");
      expect(finalRow?.outcome).toBe("SATISFIED");
      expect(checkUpdates.at(-1)).toEqual({
        method: "PATCH",
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
      });

      // Terminal-state regression: ordinary evidence callbacks never revive a finalized event.
      const checkCountAfterSuccess = checkUpdates.length;
      for (const terminalStatus of ["FAILED", "BLOCKED", "COMPLETED", "CANCELLED"]) {
        await env.DB.prepare("UPDATE merge_group_events SET status=? WHERE event_id=?")
          .bind(terminalStatus, mg1.eventId)
          .run();
        const terminalFinalization = await finalizeMergeGroupAssessment(
          ghEnv,
          user.userId,
          mg1.assessmentId!,
          mockFetch,
        );
        expect(terminalFinalization.finalized).toBe(false);
        expect(terminalFinalization.status).toBe(terminalStatus);
        expect(checkUpdates).toHaveLength(checkCountAfterSuccess);
      }

      // 4. destroyed event cannot be reversed by late evidence or delayed checks_requested
      const headSha2 = "2".repeat(40);
      await processMergeGroupEvent(
        ghEnv,
        {
          action: "checks_requested",
          repository: { id: repoNumericId },
          merge_group: { head_sha: headSha2, base_sha: baseSha },
        },
        async (input, init) => {
          const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith(`/git/commits/${headSha2}`)) {
            return new Response(JSON.stringify({ sha: headSha2, tree: { sha: headTreeSha } }), { status: 200 });
          }
          return mockFetch(input, init);
        },
      );
      const destroyed = await processMergeGroupEvent(
        ghEnv,
        { action: "destroyed", repository: { id: repoNumericId }, merge_group: { head_sha: headSha2 } },
        mockFetch,
      );
      expect(destroyed.status).toBe("CANCELLED");

      const lateFin = await finalizeMergeGroupAssessment(
        ghEnv,
        user.userId,
        destroyed.assessmentId!,
        mockFetch,
      );
      expect(lateFin.finalized).toBe(false);
      expect(lateFin.status).toBe("CANCELLED");
    });

    it("fails closed on deleted registered contract, ambiguous rename, unregistered contract surface, and unsupported migration surface", async () => {
      const user = await createTestUser(9802);
      const ghEnv = await makeGitHubEnv();
      const repoNumericId = 980201;
      const now = new Date().toISOString();

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
        ).bind(98020, "acc-9802", "agg-user-9802", now),
        env.DB.prepare(
          "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(user.projectId, 98020, repoNumericId, "agg-user-9802/contracts", "main", now),
      ]);

      const files = [
        { path: "package.json", content: JSON.stringify({ name: "contracts" }) },
        { path: "openapi.json", content: JSON.stringify(baseSpec) },
      ];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: { repositoryId: user.projectId, commitSha: "0".repeat(40) },
        index: analyzeRepositoryFiles(files),
        files,
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const ctr = await registerContract(
        env.DB,
        user.userId,
        "maintainer",
        "maintainer",
        {
          name: "Core API",
          contractType: "openapi",
          format: "json",
          repositoryId: user.projectId,
          sourcePath: "openapi.json",
          approvalStatus: "declared",
          spec: baseSpec,
        },
        user.projectId,
      );
      await transitionContractApproval(
        env.DB,
        user.userId,
        ctr.contract.contractId,
        "maintainer",
        "maintainer",
        { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
        user.projectId,
      );

      const baseSha = "0".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const baseBlob = "b".repeat(40);
      const treeEntriesByHead: Record<string, { treeSha: string; entries: Array<{ path: string; mode: string; type: string; sha: string }> }> = {};
      const checks: Array<{ head_sha: string; status: string; conclusion?: string }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/app/installations/") && url.includes("/access_tokens")) {
          return new Response(JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }), { status: 201 });
        }
        if (url.includes("/check-runs")) {
          const body = JSON.parse(String(init?.body)) as { head_sha: string; status: string; conclusion?: string };
          checks.push({ head_sha: body.head_sha, status: body.status, conclusion: body.conclusion });
          return new Response(JSON.stringify({ id: checks.length }), { status: 201 });
        }
        if (url.includes("/commits/") && url.includes("/pulls")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        const commitMatch = /\/git\/commits\/([a-f0-9]{40})$/.exec(url);
        if (commitMatch) {
          const sha = commitMatch[1]!;
          if (sha === baseSha) return new Response(JSON.stringify({ sha, tree: { sha: baseTreeSha } }), { status: 200 });
          const entry = treeEntriesByHead[sha];
          if (!entry) return new Response("Not found", { status: 404 });
          return new Response(JSON.stringify({ sha, tree: { sha: entry.treeSha } }), { status: 200 });
        }
        const treeMatch = /\/git\/trees\/([a-f0-9]{40})/.exec(url);
        if (treeMatch) {
          const tSha = treeMatch[1]!;
          if (tSha === baseTreeSha) {
            return new Response(
              JSON.stringify({ sha: baseTreeSha, truncated: false, tree: [{ path: "openapi.json", mode: "100644", type: "blob", sha: baseBlob }] }),
              { status: 200 },
            );
          }
          const found = Object.values(treeEntriesByHead).find((x) => x.treeSha === tSha);
          if (!found) return new Response("Not found", { status: 404 });
          return new Response(JSON.stringify({ sha: tSha, truncated: false, tree: found.entries }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      // A. Deleted registered contract -> VIOLATION / failure
      const shaDeleted = "1".repeat(40);
      treeEntriesByHead[shaDeleted] = {
        treeSha: "c1".repeat(20),
        entries: [{ path: "README.md", mode: "100644", type: "blob", sha: "9".repeat(40) }],
      };
      const resDel = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: shaDeleted, base_sha: baseSha } },
        mockFetch,
      );
      expect(resDel.outcome).toBe("VIOLATION");
      expect(checks.at(-1)?.conclusion).toBe("failure");

      // B. Ambiguous renamed contract (2 added files with identical blob SHA) -> VIOLATION / never SATISFIED
      const shaAmbRename = "2".repeat(40);
      treeEntriesByHead[shaAmbRename] = {
        treeSha: "c2".repeat(20),
        entries: [
          { path: "v1/openapi.json", mode: "100644", type: "blob", sha: baseBlob },
          { path: "v2/openapi.json", mode: "100644", type: "blob", sha: baseBlob },
        ],
      };
      const resAmb = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: shaAmbRename, base_sha: baseSha } },
        mockFetch,
      );
      expect(resAmb.outcome).not.toBe("SATISFIED");
      expect(checks.at(-1)?.conclusion).not.toBe("success");

      // C. Unregistered contract surface -> BLOCKED / INSUFFICIENT_EVIDENCE (never SATISFIED)
      const shaUnreg = "3".repeat(40);
      treeEntriesByHead[shaUnreg] = {
        treeSha: "c3".repeat(20),
        entries: [
          { path: "openapi.json", mode: "100644", type: "blob", sha: baseBlob },
          { path: "events/asyncapi.yaml", mode: "100644", type: "blob", sha: "8".repeat(40) },
        ],
      };
      const resUnreg = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: shaUnreg, base_sha: baseSha } },
        mockFetch,
      );
      expect(resUnreg.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(resUnreg.status).toBe("BLOCKED");
      expect(checks.at(-1)?.conclusion).toBe("action_required");

      // D. Unsupported migration surface -> BLOCKED / INSUFFICIENT_EVIDENCE
      const shaMig = "4".repeat(40);
      treeEntriesByHead[shaMig] = {
        treeSha: "c4".repeat(20),
        entries: [
          { path: "openapi.json", mode: "100644", type: "blob", sha: baseBlob },
          { path: "migrations/0040_alter.sql", mode: "100644", type: "blob", sha: "7".repeat(40) },
        ],
      };
      const resMig = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: shaMig, base_sha: baseSha } },
        mockFetch,
      );
      expect(resMig.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(resMig.status).toBe("BLOCKED");
      expect(checks.at(-1)?.conclusion).toBe("action_required");
    });

    it("rejects ChangeRecords with incomplete changedPaths, wrong diffFingerprint, baseSha mismatch, or wrong snapshot/policy/contract/evidence binding", async () => {
      const user = await createTestUser(9803);
      const app = createApp();
      const now = new Date().toISOString();

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
        ).bind(98030, "acc-9803", "agg-user-9803", now),
        env.DB.prepare(
          "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(user.projectId, 98030, 980301, "agg-user-9803/bind", "main", now),
      ]);

      const files = [
        { path: "package.json", content: JSON.stringify({ name: "bind" }) },
        { path: "openapi.json", content: JSON.stringify(baseSpec) },
        { path: "src/extra.ts", content: "export const x = 1;" },
      ];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: { repositoryId: user.projectId, commitSha: "0".repeat(40) },
        index: analyzeRepositoryFiles(files),
        files,
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const ctr = await registerContract(
        env.DB,
        user.userId,
        "maintainer",
        "maintainer",
        {
          name: "Bind API",
          contractType: "openapi",
          format: "json",
          repositoryId: user.projectId,
          sourcePath: "openapi.json",
          approvalStatus: "declared",
          spec: baseSpec,
        },
        user.projectId,
      );
      await transitionContractApproval(
        env.DB,
        user.userId,
        ctr.contract.contractId,
        "maintainer",
        "maintainer",
        { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
        user.projectId,
      );

      const baseSha = "0".repeat(40);
      const headSha = "5".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const headTreeSha = "b".repeat(40);
      const diffFingerprint = "c".repeat(64);
      const authManifest = {
        baseSha,
        headSha,
        baseTreeSha,
        headTreeSha,
        diffFingerprint,
        changedPaths: ["openapi.json", "src/extra.ts"],
      };

      // Persist authoritative manifest in merge_group_events
      await env.DB.prepare(
        `INSERT INTO merge_group_events(
          event_id, repository_id, head_sha, base_sha, base_tree_sha, head_tree_sha,
          diff_fingerprint, aggregate_diff_json, tree_complete, action, status, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?)`,
      )
        .bind(
          "mge_bind_test",
          980301,
          headSha,
          baseSha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint,
          JSON.stringify(authManifest),
          "checks_requested",
          "ASSESSING",
          now,
          now,
        )
        .run();

      // 1. Correct headSha but incomplete changedPaths (missing src/extra.ts) -> REJECTED
      const incompleteCr = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectId,
        changeSet: {
          changeId: "chg_inc",
          repositoryId: user.projectId,
          baseCommit: baseSha,
          headCommit: headSha,
          baseTreeSha,
          headTreeSha,
          aggregateDiffFingerprint: diffFingerprint,
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        aggregateBinding: {
          baseSha,
          headSha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint,
        },
      });
      const oblInc = incompleteCr.obligations.find((o) => o.validationType === "contract_compatibility")!;
      const { envelope: envInc } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: oblInc,
        baseSpec,
        candidateSpec: baseSpec,
        repositoryId: user.projectId,
        runId: "run_inc",
        requestId: "req_inc",
        source: "HOSTED_ATTESTED",
      });
      await submitEvidenceToAssessment(
        env.DB,
        user.userId,
        incompleteCr.assessmentId,
        "supervisor",
        envInc,
        oblInc.obligationId,
        { trustedSupervisor: true, projectId: user.projectId },
      );

      const verifyInc = await verifyCombinedChangeRecord(
        env.DB,
        user.userId,
        user.projectId,
        headSha,
        { assessmentId: incompleteCr.assessmentId },
      );
      expect(verifyInc.verified).toBe(false);
      expect(verifyInc.reason).toMatch(/changedPaths/);

      // 2. Correct headSha & paths, but different aggregateDiffFingerprint -> REJECTED
      const wrongFpCr = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectId,
        changeSet: {
          changeId: "chg_fp",
          repositoryId: user.projectId,
          baseCommit: baseSha,
          headCommit: headSha,
          baseTreeSha,
          headTreeSha,
          aggregateDiffFingerprint: "f".repeat(64),
          changedPaths: ["openapi.json", "src/extra.ts"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        aggregateBinding: {
          baseSha,
          headSha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint: "f".repeat(64),
        },
      });
      const verifyFp = await verifyCombinedChangeRecord(
        env.DB,
        user.userId,
        user.projectId,
        headSha,
        { assessmentId: wrongFpCr.assessmentId },
      );
      expect(verifyFp.verified).toBe(false);
      expect(verifyFp.reason).toMatch(/fingerprint/i);

      // 3. Base SHA mismatch -> REJECTED
      const wrongBaseCr = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectId,
        changeSet: {
          changeId: "chg_base",
          repositoryId: user.projectId,
          baseCommit: "9".repeat(40),
          headCommit: headSha,
          baseTreeSha,
          headTreeSha,
          aggregateDiffFingerprint: diffFingerprint,
          changedPaths: ["openapi.json", "src/extra.ts"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        aggregateBinding: {
          baseSha: "9".repeat(40),
          headSha,
          baseTreeSha,
          headTreeSha,
          diffFingerprint,
        },
      });
      const verifyBase = await verifyCombinedChangeRecord(
        env.DB,
        user.userId,
        user.projectId,
        headSha,
        { assessmentId: wrongBaseCr.assessmentId },
      );
      expect(verifyBase.verified).toBe(false);

      // 4. Caller-controlled input on POST /api/compositions/assess cannot manufacture SATISFIED
      const callerRes = await app.request(
        `${ORIGIN}/api/compositions/assess`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: user.cookie },
          body: JSON.stringify({
            repositoryId: user.projectId,
            mergeGroupCommit: "8".repeat(40),
            candidates: [{ changeId: "pr_fake", headCommit: "8".repeat(40), changedPaths: ["openapi.json"] }],
          }),
        },
        env,
      );
      expect(callerRes.status).toBe(201);
      const callerBody = (await callerRes.json()) as { data: { outcome: string } };
      expect(callerBody.data.outcome).toBe("INSUFFICIENT_EVIDENCE");
    });

    it("tracks cross-repository consumers and prevents SATISFIED when SystemSnapshot is missing or truncated", async () => {
      const user = await createTestUser(9804);
      const projectB = (await createOwnedProject(env.DB, user.userId, "Consumer Repo")).id;

      const files = [
        { path: "package.json", content: JSON.stringify({ name: "provider" }) },
        { path: "openapi.json", content: JSON.stringify(baseSpec) },
      ];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: { repositoryId: user.projectId, commitSha: "0".repeat(40) },
        index: analyzeRepositoryFiles(files),
        files,
      });
      const apiEnt = snap.entities.find((e: SystemEntity) => e.type === "api")!;
      snap.entities.push({
        id: "ent_" + "c".repeat(24),
        stableKey: `repo:${projectB}`,
        fingerprint: "f".repeat(64),
        type: "repository",
        name: "consumer-repo",
        workspaceId: user.userId,
        repositoryId: projectB,
        metadata: {},
      });
      snap.relationships.push({
        id: relationshipIdFor("CONSUMES", "ent_" + "c".repeat(24), apiEnt.id, "maintainer_confirmed", "ws"),
        type: "CONSUMES",
        sourceEntityId: "ent_" + "c".repeat(24),
        targetEntityId: apiEnt.id,
        state: "Confirmed",
        provenance: { category: "maintainer_confirmed", source: "ws", extractorVersion: "1.0.0" },
        workspaceId: user.userId,
        repositoryId: user.projectId,
        crossRepository: true,
        metadata: {},
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const asmt = await createChangeAssessment(env.DB, user.userId, "maintainer", {
        snapshotId: snap.snapshotId,
        projectId: user.projectId,
        changeSet: {
          changeId: "chg_xrepo",
          repositoryId: user.projectId,
          baseCommit: "0".repeat(40),
          headCommit: "1".repeat(40),
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
      });
      const crossRepoObl = asmt.obligations.find(
        (o) => o.validationType === "consumer_impact_check" && o.applicableRepositoryId === projectB,
      );
      expect(crossRepoObl).toBeDefined();

      // Truncated snapshot prevents SATISFIED
      const truncSnap = structuredClone(snap);
      truncSnap.coverage.truncated = true;
      const { assessComposition } = await import("../../packages/core/src/composition-engine.mjs");
      const truncComp = assessComposition({
        workspaceId: user.userId,
        repositoryId: user.projectId,
        mergeGroupCommit: "1".repeat(40),
        aggregateChangeSet: {
          changeId: "chg_trunc",
          repositoryId: user.projectId,
          headCommit: "1".repeat(40),
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        snapshot: truncSnap,
        combinedVerified: true,
        incompleteCoverageReasons: ["Project system snapshot is truncated."],
      });
      expect(truncComp.outcome).toBe("INSUFFICIENT_EVIDENCE");
    });

    it("fails closed on invalid_specification, unsupported_feature, and empty aggregate diff even with otherwise verified assessment", async () => {
      const { assessComposition } = await import("../../packages/core/src/composition-engine.mjs");
      const ctrId = "ctr_" + "a".repeat(24);

      const invalidSpec = { openapi: "3.0.3" }; // missing paths -> invalid_specification
      const unsupportedSpec = structuredClone(baseSpec);
      (unsupportedSpec.paths["/orders"].get.responses["200"].content["application/json"]
        .schema as Record<string, unknown>).oneOf = [{ type: "string" }, { type: "number" }];

      const baseContract = {
        contractId: ctrId,
        workspaceId: "ws_1",
        name: "Orders API",
        contractType: "openapi" as const,
        format: "json" as const,
        repositoryId: "repo_1",
        sourcePath: "openapi.json",
        ownerIdentity: "maintainer",
        approvalStatus: "approved" as const,
        policy: {
          direction: "provider" as const,
          allowAdditiveOptionalResponseProperty: true,
          allowAdditiveRequiredResponseProperty: true,
          allowAdditiveOptionalRequestProperty: true,
          allowRemovedOptionalRequestProperty: false,
          allowRemovedEndpoint: false,
          strictResponseEnumAdditions: false,
          failOnUnsupportedFeatures: true,
        },
        latestVersionId: "ctrv_" + "a".repeat(24),
        createdAt: "2026-12-22T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
        rawSpec: baseSpec,
      };

      const invalidComp = assessComposition({
        workspaceId: "ws_1",
        repositoryId: "repo_1",
        mergeGroupCommit: "1".repeat(40),
        aggregateChangeSet: {
          changeId: "chg_invalid",
          repositoryId: "repo_1",
          headCommit: "1".repeat(40),
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        contractDeltas: [
          {
            contractId: ctrId,
            contractName: "Orders API",
            changeKind: "modified",
            baseSpec,
            headSpec: invalidSpec,
          },
        ],
        baseContracts: [baseContract],
        combinedVerified: true,
      });
      expect(invalidComp.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(invalidComp.coverageLimitations.some((l: string) => l.includes("invalid_specification"))).toBe(true);

      const unsupportedComp = assessComposition({
        workspaceId: "ws_1",
        repositoryId: "repo_1",
        mergeGroupCommit: "2".repeat(40),
        aggregateChangeSet: {
          changeId: "chg_unsup",
          repositoryId: "repo_1",
          headCommit: "2".repeat(40),
          changedPaths: ["openapi.json"],
          isProvisionalLocal: false,
          source: "merge_group",
        },
        contractDeltas: [
          {
            contractId: ctrId,
            contractName: "Orders API",
            changeKind: "modified",
            baseSpec,
            headSpec: unsupportedSpec,
          },
        ],
        baseContracts: [baseContract],
        combinedVerified: true,
      });
      expect(unsupportedComp.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(unsupportedComp.coverageLimitations.some((l: string) => l.includes("unsupported_feature"))).toBe(true);

      // Empty aggregate diff via webhook -> BLOCKED / INSUFFICIENT_EVIDENCE with Check Run
      const user = await createTestUser(9805);
      const ghEnv = await makeGitHubEnv();
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
        ).bind(98050, "acc-9805", "agg-user-9805", now),
        env.DB.prepare(
          "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(user.projectId, 98050, 980501, "agg-user-9805/empty", "main", now),
      ]);
      const files = [{ path: "package.json", content: JSON.stringify({ name: "empty" }) }];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: { repositoryId: user.projectId, commitSha: "0".repeat(40) },
        index: analyzeRepositoryFiles(files),
        files,
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const emptyChecks: Array<{ status: string; conclusion?: string }> = [];
      const emptyFetch: typeof fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes("/app/installations/") && u.includes("/access_tokens")) {
          return new Response(JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }), { status: 201 });
        }
        if (u.includes("/check-runs")) {
          const body = JSON.parse(String(init?.body)) as { status: string; conclusion?: string };
          emptyChecks.push({ status: body.status, conclusion: body.conclusion });
          return new Response(JSON.stringify({ id: 701 }), { status: 201 });
        }
        if (u.includes("/commits/") && u.includes("/pulls")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (u.endsWith(`/git/commits/${"0".repeat(40)}`) || u.endsWith(`/git/commits/${"1".repeat(40)}`)) {
          const sha = u.slice(-40);
          return new Response(JSON.stringify({ sha, tree: { sha: "a".repeat(40) } }), { status: 200 });
        }
        if (u.includes(`/git/trees/${"a".repeat(40)}`)) {
          return new Response(
            JSON.stringify({
              sha: "a".repeat(40),
              truncated: false,
              tree: [{ path: "package.json", mode: "100644", type: "blob", sha: "b".repeat(40) }],
            }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      };

      const emptyRes = await processMergeGroupEvent(
        ghEnv,
        {
          action: "checks_requested",
          repository: { id: 980501 },
          merge_group: { head_sha: "1".repeat(40), base_sha: "0".repeat(40) },
        },
        emptyFetch,
      );
      expect(emptyRes.treeComplete).toBe(true);
      expect(emptyRes.status).toBe("BLOCKED");
      expect(emptyRes.outcome).toBe("INSUFFICIENT_EVIDENCE");
      expect(emptyChecks.at(-1)).toEqual({ status: "completed", conclusion: "action_required" });
    });

    it("supports authorized exception completion and expiry, plus concurrent destroyed/finalization cancellation", async () => {
      const user = await createTestUser(9806);
      const ghEnv = await makeGitHubEnv();
      const repoNumericId = 980601;
      const now = new Date().toISOString();

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO github_installations(id, account_id, account_login, suspended, updated_at) VALUES(?,?,?,0,?)",
        ).bind(98060, "acc-9806", "agg-user-9806", now),
        env.DB.prepare(
          "INSERT INTO project_repositories(project_id, installation_id, repository_id, full_name, default_branch, updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(user.projectId, 98060, repoNumericId, "agg-user-9806/exc", "main", now),
      ]);

      const files = [
        { path: "package.json", content: JSON.stringify({ name: "exc" }) },
        { path: "openapi.json", content: JSON.stringify(baseSpec) },
      ];
      const snap = buildSystemSnapshot({
        workspaceId: user.userId,
        repository: { repositoryId: user.projectId, commitSha: "0".repeat(40) },
        index: analyzeRepositoryFiles(files),
        files,
      });
      await saveSystemSnapshot(env.DB, user.userId, snap, user.projectId);

      const ctr = await registerContract(
        env.DB,
        user.userId,
        "maintainer",
        "maintainer",
        {
          name: "Exc API",
          contractType: "openapi",
          format: "json",
          repositoryId: user.projectId,
          sourcePath: "openapi.json",
          approvalStatus: "declared",
          spec: baseSpec,
        },
        user.projectId,
      );
      await transitionContractApproval(
        env.DB,
        user.userId,
        ctr.contract.contractId,
        "maintainer",
        "maintainer",
        { versionId: ctr.version.versionId, toStatus: "approved", reason: "Approved" },
        user.projectId,
      );

      const compatSpec = structuredClone(baseSpec);
      (compatSpec.paths["/orders"].get.responses["200"].content["application/json"].schema
        .properties as Record<string, unknown>).extra = { type: "string" };
      const baseBlob = await gitBlobSha(JSON.stringify(baseSpec));
      const headBlob = await gitBlobSha(JSON.stringify(compatSpec));
      const baseSha = "0".repeat(40);
      const baseTree = "a".repeat(40);
      const headTree = "b".repeat(40);

      const checkLog: Array<{ method: string; status: string; conclusion?: string }> = [];
      let injectDestroyDuringCheckPatch = false;
      let failNextCheckPatch = false;
      let finalizationBarrier: { count: number; resolveReached: () => void; release: () => void; released: Promise<void> } | null = null;

      const mockFetch: typeof fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes("/app/installations/") && u.includes("/access_tokens")) {
          return new Response(JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }), { status: 201 });
        }
        if (u.includes("/check-runs")) {
          if (failNextCheckPatch && init?.method === "PATCH") {
            failNextCheckPatch = false;
            return new Response("GitHub 502", { status: 502 });
          }
          if (injectDestroyDuringCheckPatch && init?.method === "PATCH") {
            injectDestroyDuringCheckPatch = false;
            await processMergeGroupEvent(
              ghEnv,
              { action: "destroyed", repository: { id: repoNumericId }, merge_group: { head_sha: "3".repeat(40) } },
              mockFetch,
            );
          }
          const body = JSON.parse(String(init?.body)) as { status: string; conclusion?: string };
          checkLog.push({ method: init?.method ?? "POST", status: body.status, conclusion: body.conclusion });
          if (finalizationBarrier && init?.method === "PATCH") {
            finalizationBarrier.count += 1;
            if (finalizationBarrier.count === 2) finalizationBarrier.resolveReached();
            await finalizationBarrier.released;
          }
          return new Response(JSON.stringify({ id: 801 }), { status: 200 });
        }
        if (u.includes("/commits/") && u.includes("/pulls")) return new Response(JSON.stringify([]), { status: 200 });
        if (u.endsWith(`/git/commits/${baseSha}`)) return new Response(JSON.stringify({ sha: baseSha, tree: { sha: baseTree } }), { status: 200 });
        if (u.includes("/git/commits/")) return new Response(JSON.stringify({ sha: u.slice(-40), tree: { sha: headTree } }), { status: 200 });
        if (u.includes(`/git/trees/${baseTree}`)) {
          return new Response(JSON.stringify({ sha: baseTree, truncated: false, tree: [{ path: "openapi.json", mode: "100644", type: "blob", sha: baseBlob }] }), { status: 200 });
        }
        if (u.includes(`/git/trees/${headTree}`)) {
          return new Response(JSON.stringify({ sha: headTree, truncated: false, tree: [{ path: "openapi.json", mode: "100644", type: "blob", sha: headBlob }] }), { status: 200 });
        }
        if (u.endsWith(`/git/blobs/${baseBlob}`)) {
          return new Response(JSON.stringify({ sha: baseBlob, encoding: "base64", content: btoa(JSON.stringify(baseSpec)) }), { status: 200 });
        }
        if (u.endsWith(`/git/blobs/${headBlob}`)) {
          return new Response(JSON.stringify({ sha: headBlob, encoding: "base64", content: btoa(JSON.stringify(compatSpec)) }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      // A. Merge group completes via authorized exception (and agent cannot grant)
      const headShaExc = "1".repeat(40);
      const mgExc = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: headShaExc, base_sha: baseSha } },
        mockFetch,
      );
      expect(mgExc.status).toBe("ASSESSING");

      const { getChangeRecord } = await import("../../worker/services/change-record-service");
      const rec = await getChangeRecord(env.DB, user.userId, mgExc.assessmentId!, user.projectId);
      const oblIds = rec.obligations.map((o) => o.obligationId);

      await expect(
        grantAuthorizedException(env.DB, user.userId, mgExc.assessmentId!, "agent:1", "agent", {
          obligationIds: oblIds,
          reason: "Agent self-waive",
          scope: "all",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      ).rejects.toThrow(/cannot authorize/i);

      await grantAuthorizedException(
        env.DB,
        user.userId,
        mgExc.assessmentId!,
        "maintainer",
        "maintainer",
        {
          obligationIds: oblIds,
          reason: "Maintainer approved temporary waiver",
          scope: "merge_group",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        { env: ghEnv, fetcher: mockFetch },
      );

      const excRow = await env.DB.prepare("SELECT status, outcome FROM merge_group_events WHERE event_id=?")
        .bind(mgExc.eventId)
        .first<{ status: string; outcome: string }>();
      expect(excRow?.status).toBe("COMPLETED");
      expect(excRow?.outcome).toBe("AUTHORIZED_EXCEPTION");
      expect(checkLog.at(-1)).toEqual({ method: "PATCH", status: "completed", conclusion: "success" });

      // B. Expired exception fails closed before finalization
      const headShaExp = "2".repeat(40);
      const mgExp = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: headShaExp, base_sha: baseSha } },
        mockFetch,
      );
      const recExp = await getChangeRecord(env.DB, user.userId, mgExp.assessmentId!, user.projectId);
      await grantAuthorizedException(
        env.DB,
        user.userId,
        mgExp.assessmentId!,
        "maintainer",
        "maintainer",
        {
          obligationIds: recExp.obligations.map((o) => o.obligationId),
          reason: "Short waiver",
          scope: "merge_group",
          expiresAt: new Date(Date.now() + 10_000).toISOString(),
        },
      );
      // Force expiry in persisted record_json to simulate time passing before finalization
      const expiredRec = {
        ...recExp,
        obligations: recExp.obligations.map((o) => ({
          ...o,
          status: "WAIVED_BY_AUTHORIZED_EXCEPTION",
        })),
        exceptions: [
          {
            exceptionId: "exc_" + "1".repeat(24),
            workspaceId: user.userId,
            assessmentId: mgExp.assessmentId!,
            obligationIds: recExp.obligations.map((o) => o.obligationId),
            authorizedBy: "maintainer",
            reason: "Short waiver",
            scope: "merge_group",
            policyFingerprint: recExp.policyFingerprint,
            createdAt: "2026-01-01T00:00:00Z",
            expiresAt: "2026-01-01T00:01:00Z",
          },
        ],
      };
      await env.DB.prepare("UPDATE change_records SET record_json=? WHERE workspace_id=? AND assessment_id=?")
        .bind(JSON.stringify(expiredRec), user.userId, mgExp.assessmentId!)
        .run();
      const expFin = await finalizeMergeGroupAssessment(ghEnv, user.userId, mgExp.assessmentId!, mockFetch);
      expect(expFin.finalized).toBe(false);
      expect(expFin.outcome).toBe("INSUFFICIENT_EVIDENCE");

      // C. Both finalizers reach GitHub before one wins the conditional database update.
      const headShaConcurrent = "4".repeat(40);
      const mgConcurrent = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: headShaConcurrent, base_sha: baseSha } },
        mockFetch,
      );
      const recConcurrent = await getChangeRecord(env.DB, user.userId, mgConcurrent.assessmentId!, user.projectId);
      const concurrentObl = recConcurrent.obligations[0]!;
      const { envelope: concurrentEnv } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: concurrentObl, baseSpec, candidateSpec: compatSpec, repositoryId: user.projectId,
        runId: "run_concurrent", requestId: "req_concurrent", source: "HOSTED_ATTESTED",
      });
      await submitEvidenceToAssessment(env.DB, user.userId, mgConcurrent.assessmentId!, "supervisor", concurrentEnv,
        concurrentObl.obligationId, { trustedSupervisor: true, projectId: user.projectId });
      let resolveReached!: () => void;
      let resolveReleased!: () => void;
      const reached = new Promise<void>((resolve) => (resolveReached = resolve));
      const released = new Promise<void>((resolve) => (resolveReleased = resolve));
      finalizationBarrier = { count: 0, resolveReached, release: resolveReleased, released };
      const concurrentFinalizers = Promise.all([
        finalizeMergeGroupAssessment(ghEnv, user.userId, mgConcurrent.assessmentId!, mockFetch),
        finalizeMergeGroupAssessment(ghEnv, user.userId, mgConcurrent.assessmentId!, mockFetch),
      ]);
      await reached;
      expect(finalizationBarrier.count).toBe(2);
      finalizationBarrier.release();
      const concurrentResults = await concurrentFinalizers;
      finalizationBarrier = null;
      expect(concurrentResults.filter((result) => result.finalized)).toHaveLength(1);
      const concurrentRow = await env.DB.prepare("SELECT status, outcome, check_run_id FROM merge_group_events WHERE event_id=?")
        .bind(mgConcurrent.eventId).first<{ status: string; outcome: string; check_run_id: number }>();
      expect(concurrentRow).toMatchObject({ status: "COMPLETED", outcome: "SATISFIED", check_run_id: 801 });
      expect(checkLog.at(-1)).toEqual({ method: "PATCH", status: "completed", conclusion: "success" });
      expect(checkLog.slice(-2).every((entry) => entry.conclusion !== "cancelled")).toBe(true);

      // D. Concurrent destroyed during finalization + late evidence + failed Check Run update
      const headShaRace = "3".repeat(40);
      const mgRace = await processMergeGroupEvent(
        ghEnv,
        { action: "checks_requested", repository: { id: repoNumericId }, merge_group: { head_sha: headShaRace, base_sha: baseSha } },
        mockFetch,
      );
      const recRace = await getChangeRecord(env.DB, user.userId, mgRace.assessmentId!, user.projectId);
      const raceObl = recRace.obligations[0]!;
      const { envelope: raceEnv } = OPENAPI_COMPATIBILITY_ADAPTER.execute({
        obligation: raceObl,
        baseSpec,
        candidateSpec: compatSpec,
        repositoryId: user.projectId,
        runId: "run_race",
        requestId: "req_race",
        source: "HOSTED_ATTESTED",
      });
      await submitEvidenceToAssessment(
        env.DB,
        user.userId,
        mgRace.assessmentId!,
        "supervisor",
        raceEnv,
        raceObl.obligationId,
        { trustedSupervisor: true, projectId: user.projectId },
      );

      injectDestroyDuringCheckPatch = true;
      const raceFin = await finalizeMergeGroupAssessment(ghEnv, user.userId, mgRace.assessmentId!, mockFetch);
      expect(raceFin.finalized).toBe(false);
      expect(raceFin.status).toBe("CANCELLED");
      expect(checkLog.at(-1)).toEqual({ method: "PATCH", status: "completed", conclusion: "cancelled" });

      // Late evidence submission after CANCELLED is rejected
      await expect(
        submitEvidenceToAssessment(
          env.DB,
          user.userId,
          mgRace.assessmentId!,
          "supervisor",
          raceEnv,
          raceObl.obligationId,
          { trustedSupervisor: true, projectId: user.projectId },
        ),
      ).rejects.toThrow(/cancelled/i);

      // Repeated destroyed with Check Run update failure still preserves CANCELLED
      failNextCheckPatch = true;
      const dupDestroy = await processMergeGroupEvent(
        ghEnv,
        { action: "destroyed", repository: { id: repoNumericId }, merge_group: { head_sha: headShaRace } },
        mockFetch,
      );
      expect(dupDestroy.status).toBe("CANCELLED");
    });
  });
});
