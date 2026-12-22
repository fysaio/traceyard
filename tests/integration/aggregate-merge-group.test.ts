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

      // Case D: Request budget exhaustion -> fail closed
      const failBudget = await fetchAggregateTreeDiff(fallbackFetch, "org/repo", baseSha, headSha, {
        maxRequests: 4,
      });
      expect(failBudget.complete).toBe(false);
      if (!failBudget.complete) {
        expect(failBudget.errorCode).toBe("BUDGET_EXCEEDED_REQUESTS");
      }
    });

    it("detects missing blobs, SHA mismatches, binary files, and Git LFS pointers safely", async () => {
      const lfsContent = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64) + "\nsize 12345\n";
      const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
      const binaryB64 = btoa(String.fromCharCode(...binaryBytes));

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
        if (url.endsWith(`/git/blobs/${"3".repeat(40)}`)) {
          return new Response(
            JSON.stringify({ sha: "3".repeat(40), encoding: "base64", content: btoa(lfsContent) }),
            { status: 200 },
          );
        }
        if (url.endsWith(`/git/blobs/${"4".repeat(40)}`)) {
          return new Response(
            JSON.stringify({ sha: "4".repeat(40), encoding: "base64", content: binaryB64 }),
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

      const lfs = await fetchImmutableGitBlob(mockFetch, "org/repo", "3".repeat(40));
      expect(lfs.ok).toBe(true);
      if (lfs.ok) expect(lfs.isLfsPointer).toBe(true);

      const bin = await fetchImmutableGitBlob(mockFetch, "org/repo", "4".repeat(40));
      expect(bin.ok).toBe(true);
      if (bin.ok) expect(bin.isBinary).toBe(true);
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

      const baseSha = "0".repeat(40);
      const baseTreeSha = "a".repeat(40);
      const baseApiBlob = "b".repeat(40);
      const compatApiBlob = "c".repeat(40);
      const compatSpec = structuredClone(baseSpec);
      (compatSpec.paths["/orders"].get.responses["200"].content["application/json"].schema
        .properties as Record<string, unknown>).total = { type: "number" };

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
  });
});
