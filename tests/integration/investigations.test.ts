import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:workers";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiFetch, createSession, ORIGIN, readSuccess } from "./helpers";
import { getOrCreateGitHubIdentity, createUserSession } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import {
  beginInvestigation,
  recordInvestigationReport,
} from "../../worker/services/investigation-execution";
import {
  getInvestigation,
  getInvestigationStatus,
} from "../../worker/services/investigation-service";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  beginRepositoryIndex,
  uploadRepositoryIndexFiles,
  completeRepositoryIndex,
  getRepositoryIndex,
} from "../../worker/services/repository-index-service";
import { operationKey } from "../../worker/repositories/catalog";
import {
  investigationRequestSchema,
  type Investigation,
} from "../../shared/contracts/investigations";
import type { InvestigationReport } from "../../shared/contracts/investigation-execution";
import { DEFAULT_RUNNER_REF, runnerWorkflow } from "../../worker/repositories/runner-workflow";
import { normalizePytestEvidence, preparePytest } from "../../packages/core/src/pytest.mjs";
import { runnerSettingsFingerprint } from "../../packages/core/src/test-inputs.mjs";

let configured: Env;
beforeAll(async () => {
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  configured = {
    ...env,
    PUBLIC_APP_ORIGIN: "https://traceyard.example",
    GITHUB_APP_ID: "1",
    GITHUB_APP_SLUG: "traceyard",
    GITHUB_APP_WEBHOOK_SECRET: "fixture",
    GITHUB_APP_PRIVATE_KEY:
      "-----BEGIN PRIVATE KEY-----\n" +
      btoa(
        String.fromCharCode(
          ...new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey)),
        ),
      ) +
      "\n-----END PRIVATE KEY-----",
  };
});

async function account(id = 990) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `investigator-${id}`,
    name: "Owner",
    avatarUrl: null,
  });
  const session = await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return {
    userId: user.id,
    cookie: (await createSession()).cookie + "; ty_auth_session=" + session.token,
    projectId: (await getDefaultProjectId(env.DB, user.id))!,
  };
}
function call(a: { cookie: string }, path: string, body?: unknown) {
  return apiFetch(path, {
    method: body ? "POST" : "GET",
    headers: { cookie: a.cookie, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function source(a: { projectId: string }) {
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,full_name,status,commit_sha,scan_json,updated_at) VALUES(?,'Example/app','DISCOVERED',?,?,?)",
  )
    .bind(
      a.projectId,
      "a".repeat(40),
      JSON.stringify({
        filesScanned: 1,
        warnings: ["Partial source coverage"],
        operations: [{ name: "GET /health", file: "api.ts", line: 5, calls: ["load"] }],
      }),
      new Date().toISOString(),
    )
    .run();
}
async function seedIndex(
  a: { projectId: string },
  files: { path: string; content: string }[],
  coverage?: (coverage: ReturnType<typeof analyzeRepositoryFiles>["coverage"]) => ReturnType<
    typeof analyzeRepositoryFiles
  >["coverage"],
) {
  const index = analyzeRepositoryFiles(files);
  await beginRepositoryIndex(env.DB, a.projectId, {
    snapshotId: index.snapshotId,
    commit: "a".repeat(40),
    packages: index.packages,
    fileCount: index.files.length,
    coverage: coverage ? coverage(index.coverage) : index.coverage,
  });
  for (let i = 0; i < index.files.length; i += 50)
    await uploadRepositoryIndexFiles(
      env.DB,
      a.projectId,
      index.snapshotId,
      index.files.slice(i, i + 50),
    );
  await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
  return index;
}
async function testWithDistinctOperations(a: { projectId: string }) {
  return seedIndex(a, [
    { path: "api.ts", content: "export function health() { return 'ok'; }" },
    ...Array.from({ length: 96 }, (_, i) => ({
      path: `src/file-${String(i).padStart(3, "0")}.ts`,
      content: "export const value = 1;",
    })),
    ...Array.from({ length: 101 }, (_, i) => ({
      path: `z/tests/case-${String(i).padStart(3, "0")}.test.ts`,
      content: "import '../../api'; test('works', () => {});",
    })),
  ]);
}
describe("shared investigations", () => {
  it("refuses the wrong connected repository before creating an investigation", async () => {
    const a = await account();
    await source(a);
    const response = await call(a, `/api/projects/${a.projectId}/investigations`, {
      question: "Inspect my local repository",
      expectedRepository: "example/other",
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "REPOSITORY_MISMATCH",
    );
    const list = await readSuccess<{ items: Investigation[] }>(
      await call(a, `/api/projects/${a.projectId}/investigations`),
    );
    expect(list.items).toHaveLength(0);
    const accepted = await call(a, `/api/projects/${a.projectId}/investigations`, {
      question: "Inspect my local repository",
      expectedRepository: "example/app",
    });
    expect(accepted.status).toBe(201);
  });
  it("pins a source snapshot and exposes bounded evidence without application keys", async () => {
    const a = await account();
    await source(a);
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Understand the health operation",
        outputChars: 500,
      }),
    );
    expect(inv.status).toBe("EVIDENCE_READY");
    expect(inv.snapshot.commit).toBe("a".repeat(40));
    expect(inv.finding.basis).toBe("source");
    expect(inv.finding.limitations).toContain("Partial source coverage");
    const evidence = await readSuccess<{ text: string; nextOffset: number | null }>(
      await call(
        a,
        `/api/projects/${a.projectId}/investigations/${inv.id}/evidence/${inv.evidence[0]!.id}?limit=100`,
      ),
    );
    expect(evidence.text.length).toBeLessThanOrEqual(100);
    expect(evidence.nextOffset).not.toBeNull();
    await env.DB.prepare("UPDATE project_repositories SET commit_sha=? WHERE project_id=?")
      .bind("b".repeat(40), a.projectId)
      .run();
    const retained = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations/${inv.id}`),
    );
    expect(retained.snapshot.commit).toBe("a".repeat(40));
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM api_keys").first<{ n: number }>())?.n,
    ).toBe(0);
  });
  it("deduplicates concurrent requests and rejects a reused key with different intent", async () => {
    const a = await account();
    await source(a);
    const path = `/api/projects/${a.projectId}/investigations`,
      body = { question: "Investigate health", requestKey: "request-00001" };
    const results = await Promise.all([call(a, path, body), call(a, path, body)]);
    const invs = await Promise.all(results.map((r) => readSuccess<Investigation>(r)));
    expect(invs[0]!.id).toBe(invs[1]!.id);
    expect((await call(a, path, { ...body, question: "Different problem" })).status).toBe(409);
    const list = await readSuccess<{ items: Investigation[] }>(await call(a, path));
    expect(list.items).toHaveLength(1);
  });
  it("isolates investigations and evidence and does not disclose foreign checks", async () => {
    const a = await account(),
      other = await account(991);
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect available source",
      }),
    );
    const path = `/api/projects/${a.projectId}/investigations/${inv.id}`;
    expect((await call(other, path)).status).toBe(404);
    expect((await call(other, path + `/evidence/${inv.evidence[0]!.id}`)).status).toBe(404);
    expect(
      (
        await call(other, `/api/projects/${other.projectId}/investigations`, {
          question: "Inspect a private check",
          target: { kind: "check", ref: "private-check" },
        })
      ).status,
    ).toBe(404);
    expect((await apiFetch(`/api/projects/${a.projectId}/investigations`)).status).toBe(401);
  });
  it("retains observed failure evidence and the failed check's revision", async () => {
    const a = await account();
    await source(a);
    await env.DB.prepare(
      "INSERT INTO repository_jobs(id,project_id,commit_sha,source,phase,status,events_json,updated_at) VALUES('check-1',?,?,'local','test','FAILED',?,?)",
    )
      .bind(
        a.projectId,
        "c".repeat(40),
        JSON.stringify([{ message: "Assertion failed; Bearer abcdefghijklmnopqrstuvwxyz" }]),
        new Date().toISOString(),
      )
      .run();
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Why did the check fail?",
        target: { kind: "check", ref: "check-1" },
      }),
    );
    expect(inv.snapshot.commit).toBe("c".repeat(40));
    expect(inv.finding.basis).toBe("observed");
    expect(inv.finding.summary).toContain("FAILED");
    expect(JSON.stringify(inv)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    const ev = await readSuccess<{ text: string }>(
      await call(
        a,
        `/api/projects/${a.projectId}/investigations/${inv.id}/evidence/${inv.evidence[0]!.id}`,
      ),
    );
    expect(ev.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
  it("validates evidence ranges and target shapes", async () => {
    const a = await account();
    expect(
      (
        await call(a, `/api/projects/${a.projectId}/investigations`, {
          question: "Inspect",
          outputChars: 1000000,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(a, `/api/projects/${a.projectId}/investigations`, {
          question: "Inspect",
          target: { kind: "shell", command: "anything" },
        })
      ).status,
    ).toBe(400);
  });
  it("reports complete indexed test counts and explicit source-only limits beyond the first page", async () => {
    const a = await account(992);
    await source(a);
    await testWithDistinctOperations(a);
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Explain the architecture",
        outputChars: 2000,
      }),
    );
    expect(inv.status).toBe("EVIDENCE_READY");
    expect(inv.snapshot.filesScanned).toBe(198);
    expect(inv.finding.summary).toContain(
      "Source inventory only; no code was executed and the question was not answered semantically.",
    );
    expect(inv.finding.summary).toContain("Traceyard read 198 indexed files");
    expect(inv.finding.summary).toContain("101 indexed test files");
    expect(inv.finding.summary).not.toContain("1 test file");
    expect(inv.finding.limitations).toContain("Partial source coverage");
    expect(inv.finding.limitations).toContain(
      "The evidence lists only the first 100 of 198 matching indexed files; counts use the complete index.",
    );
    expect(inv.finding.limitations).toContain(
      "EVIDENCE_READY means evidence was recorded; it does not mean the question was answered, code was executed, or a change was verified.",
    );
    expect(
      inv.evidence.find((item) => item.title === "Repository packages and related tests")?.truncated,
    ).toBe(true);
    expect(inv.finding.limitations).toContain(
      "The repository index evidence payload was truncated; inspect the retained API record for the full bounded page.",
    );
    const status = await getInvestigationStatus(
      env.DB,
      a.userId,
      a.projectId,
      inv.id,
    );
    expect(status).toMatchObject({ status: "EVIDENCE_READY", basis: "source" });
    expect(status.limitations).toContain(
      "EVIDENCE_READY means evidence was recorded; it does not mean the question was answered, code was executed, or a change was verified.",
    );
    const key = await operationKey("api.ts", "GET /health");
    const targeted = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Which tests cover health?",
        outputChars: 2000,
        target: { kind: "source", operationKey: key },
      }),
    );
    expect(targeted.finding.summary).toContain("101 related indexed test files");
    expect(targeted.finding.limitations).toContain(
      "The evidence lists only the first 100 of 101 related indexed tests; counts use the complete index.",
    );
  });
  it("labels partial index coverage and merges scan and index warnings", async () => {
    const a = await account(993);
    await source(a);
    await seedIndex(
      a,
      [
        { path: "api.ts", content: "export const value = 1;" },
        { path: "z/tests/api.test.ts", content: "test('works', () => {});" },
      ],
      (coverage) => ({
        ...coverage,
        scanned: 2,
        skipped: 1,
        truncated: true,
        warnings: ["Discovery stopped at the file limit"],
      }),
    );
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect coverage",
        outputChars: 2000,
      }),
    );
    expect(inv.snapshot.filesScanned).toBe(2);
    expect(inv.finding.summary).toContain("Traceyard read 2 indexed files");
    expect(inv.finding.summary).toContain("(index coverage is partial)");
    expect(inv.finding.limitations).toEqual(
      expect.arrayContaining([
        "Partial source coverage",
        "Discovery stopped at the file limit",
        "The hosted repository index is partial (1 file skipped); repository-wide counts cover indexed files only.",
      ]),
    );
    const index = await getRepositoryIndex(env.DB, a.userId, a.projectId);
    expect(index?.coverage).toMatchObject({ scanned: 2, skipped: 1, truncated: true });
    expect(index?.counts).toMatchObject({ indexedFiles: 2, indexedTests: 1, matchingFiles: 2 });
    expect(index?.fileCount).toBe(2);
    expect(index?.page.filesTruncated).toBe(false);
  });
  it("does not promote inconsistent coverage metadata to the complete indexed-file count", async () => {
    const a = await account(994);
    await source(a);
    await seedIndex(
      a,
      [
        { path: "api.ts", content: "export const value = 1;" },
        { path: "z/tests/api.test.ts", content: "test('works', () => {});" },
      ],
      (coverage) => ({ ...coverage, scanned: 1, skipped: 0, truncated: false }),
    );
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect inconsistent coverage",
        outputChars: 2000,
      }),
    );
    expect(inv.snapshot.filesScanned).toBe(2);
    expect(inv.finding.summary).toContain("Traceyard read 2 indexed files");
    expect(inv.finding.summary).toContain("(index coverage is partial)");
    expect(inv.finding.limitations).toContain(
      "Index coverage metadata reported 1 scanned file, but the complete index contains 2 indexed files; repository-wide counts use the complete index.",
    );
    expect(inv.finding.limitations).toContain(
      "The hosted repository index is partial; repository-wide counts cover indexed files only.",
    );
  });
  it("persists authoritative indexed-file counts in source operation evidence", async () => {
    const a = await account(9941);
    await source(a);
    await seedIndex(a, [
      { path: "api.ts", content: "export const value = 1;" },
      { path: "z/tests/api.test.ts", content: "test('works', () => {});" },
    ]);
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect source operations with complete index coverage",
        outputChars: 2000,
      }),
    );
    expect(inv.snapshot.filesScanned).toBe(2);
    expect(inv.finding.summary).toContain("Traceyard read 2 indexed files");
    const stored = await env.DB.prepare(
      "SELECT content_json FROM investigation_evidence WHERE investigation_id=? AND title='Indexed source operations'",
    )
      .bind(inv.id)
      .first<{ content_json: string }>();
    expect(stored).not.toBeNull();
    const content = JSON.parse(stored!.content_json) as { snapshot: { filesScanned: number } };
    expect(content.snapshot.filesScanned).toBe(inv.snapshot.filesScanned);
    expect(content.snapshot.filesScanned).toBe(2);
  });
  it("does not describe scan-only evidence as indexed files", async () => {
    const a = await account(995);
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect an unindexed repository",
      }),
    );
    expect(inv.finding.summary).toContain("Traceyard hasn’t finished reading this repository yet.");
    expect(inv.finding.summary).not.toContain("indexed file");
    const sourceOnly = await account(9951);
    await source(sourceOnly);
    const scanned = await readSuccess<Investigation>(
      await call(sourceOnly, `/api/projects/${sourceOnly.projectId}/investigations`, {
        question: "Inspect scan-only source",
      }),
    );
    expect(scanned.finding.summary).toContain(
      "Traceyard scanned 1 source file and mapped 1 discovered function",
    );
    expect(scanned.finding.summary).not.toContain("indexed file");
  });
  it("reports partial operation discovery from structured scan metadata when warnings are full", async () => {
    const a = await account(996);
    await source(a);
    const scan = {
      filesScanned: 1,
      warnings: Array.from({ length: 20 }, (_, i) => `Discovery warning ${i + 1}`),
      operations: Array.from({ length: 100 }, (_, i) => ({
        name: `operation${i + 1}`,
        file: `src/file-${i + 1}.ts`,
        line: i + 1,
        calls: ["load"],
      })),
      operationsTruncated: true,
      operationsDiscovered: 101,
    };
    await env.DB.prepare("UPDATE project_repositories SET scan_json=? WHERE project_id=?")
      .bind(JSON.stringify(scan), a.projectId)
      .run();
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect partial operation discovery",
        outputChars: 2000,
      }),
    );
    expect(inv.finding.summary).toContain(
      "mapped 100 discovered functions (operation discovery is partial; only the first 100 are retained)",
    );
    expect(inv.finding.limitations).toContain(
      "Repository operation discovery is partial; only the first 100 discovered operations were retained.",
    );
    expect(
      inv.finding.limitations.filter(
        (item) => item === "The evidence contains the first 30 operations.",
      ),
    ).toHaveLength(1);
    expect(inv.finding.limitations).toContain("Discovery warning 20");
  });
  it("deduplicates warnings, retains merge limits, and discloses truncated status limitations", async () => {
    const a = await account(997);
    await source(a);
    const scan = {
      filesScanned: 1,
      warnings: Array.from({ length: 25 }, (_, i) => `scan warning ${i + 1}`),
      operations: [{ name: "GET /health", file: "api.ts", line: 5, calls: ["load"] }],
    };
    await env.DB.prepare("UPDATE project_repositories SET scan_json=? WHERE project_id=?")
      .bind(JSON.stringify(scan), a.projectId)
      .run();
    await seedIndex(
      a,
      [{ path: "api.ts", content: "export const value = 1;" }],
      (coverage) => ({
        ...coverage,
        warnings: [
          "scan warning 1",
          ...Array.from({ length: 19 }, (_, i) => `index warning ${i + 2}`),
        ],
      }),
    );
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect retained warnings",
        outputChars: 2000,
      }),
    );
    const warningLimitations = inv.finding.limitations.filter((item) =>
      /^(scan warning|index warning)/.test(item),
    );
    expect(warningLimitations).toHaveLength(39);
    expect(new Set(warningLimitations).size).toBe(39);
    expect(warningLimitations.filter((item) => item === "scan warning 1")).toHaveLength(1);
    expect(warningLimitations).not.toContain("scan warning 21");
    expect(inv.snapshot.warnings).toHaveLength(39);
    const status = await getInvestigationStatus(env.DB, a.userId, a.projectId, inv.id);
    expect(status.limitations).toHaveLength(5);
    expect(status.limitations[0]).toContain("EVIDENCE_READY means evidence was recorded");
    expect(status.limitationsTruncated).toBe(true);
  });
  it("reports bounded check evidence truncation in finding limitations", async () => {
    const a = await account(998);
    await source(a);
    await env.DB.prepare(
      "INSERT INTO repository_jobs(id,project_id,commit_sha,source,phase,status,events_json,updated_at) VALUES('check-large',?,?,'local','test','FAILED',?,?)",
    )
      .bind(
        a.projectId,
        "a".repeat(40),
        JSON.stringify(
          Array.from({ length: 30 }, () => ({
            message: "failed",
            detail: "x".repeat(1000),
          })),
        ),
        new Date().toISOString(),
      )
      .run();
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect a large check log",
        target: { kind: "check", ref: "check-large" },
        outputChars: 2000,
      }),
    );
    const checkEvidence = inv.evidence.find((item) => item.title === "Reported repository check");
    expect(checkEvidence?.truncated).toBe(true);
    const stored = (await env.DB.prepare(
      "SELECT content_json,truncated FROM investigation_evidence WHERE investigation_id=? AND title='Reported repository check'",
    )
      .bind(inv.id)
      .first<{ content_json: string; truncated: number }>())!;
    expect(stored.truncated).toBe(1);
    expect((JSON.parse(stored.content_json) as { events_json: string }).events_json).toHaveLength(
      8000,
    );
    expect(inv.finding.limitations).toContain(
      "The repository check evidence payload was truncated; inspect the retained evidence for the bounded preview.",
    );
  });
  it("limits trace inspection and failed counts to the first 100 spans", async () => {
    const a = await account(999);
    const traceId = "trace-over-100";
    const start = Date.now();
    await env.DB.batch(
      Array.from({ length: 101 }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO trace_spans(project_id,trace_id,span_id,name,kind,status,started_at,attributes_json,error_json,received_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).bind(
          a.projectId,
          traceId,
          `span-${String(i).padStart(3, "0")}`,
          `span ${i}`,
          "internal",
          i === 0 || i === 50 || i === 100 ? "FAILED" : "OK",
          new Date(start + i).toISOString(),
          "{}",
          i === 0 || i === 50 || i === 100 ? "boom" : null,
          new Date(start + i).toISOString(),
        ),
      ),
    );
    const inv = await readSuccess<Investigation>(
      await call(a, `/api/projects/${a.projectId}/investigations`, {
        question: "Inspect a large trace",
        target: { kind: "trace", ref: traceId },
        outputChars: 2000,
      }),
    );
    expect(inv.finding.summary).toContain("2 failed span(s) recorded in the first 100 spans");
    expect(inv.finding.limitations).toContain(
      "Only the first 100 recorded spans were inspected; failed-span counts are partial.",
    );
    expect(inv.evidence.find((item) => item.title === "Recorded trace spans")?.truncated).toBe(
      true,
    );
  });
});

async function connectedSource(
  a: { projectId: string; userId?: string },
  defaultCommit = "a".repeat(40),
) {
  const at = new Date().toISOString();
  const identity = a.userId
    ? await env.DB.prepare(
        "SELECT provider_subject,provider_login FROM identities WHERE user_id=? AND provider='github'",
      )
        .bind(a.userId)
        .first<{ provider_subject: string; provider_login: string }>()
    : null;
  const accountId = identity?.provider_subject ?? "990";
  const login = identity?.provider_login ?? "investigator-990";
  const installId = Number(accountId) || 99;
  await env.DB.prepare(
    "INSERT INTO github_installations(id,account_id,account_login,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id,account_login=excluded.account_login,updated_at=excluded.updated_at",
  )
    .bind(installId, accountId, login, at)
    .run();
  await env.DB.prepare(
    "INSERT INTO project_repositories(project_id,repository_id,installation_id,full_name,default_branch,status,commit_sha,scan_json,updated_at) VALUES(?,99,?, 'Example/app','main','DISCOVERED',?,?,?)",
  )
    .bind(
      a.projectId,
      installId,
      defaultCommit,
      JSON.stringify({
        filesScanned: 1,
        warnings: ["Partial source coverage"],
        operations: [{ name: "GET /health", file: "api.ts", line: 5, calls: ["load"] }],
      }),
      at,
    )
    .run();
}

function mockGitHub(commitSha?: string, status = 200): typeof fetch {
  return async (input) => {
    const url = String(input);
    const path = new URL(url).pathname;
    if (path.endsWith("/access_tokens")) {
      return Response.json({ token: "fixture-token" });
    }
    if (path.includes("/commits/")) {
      if (status === 200) {
        return Response.json({ sha: commitSha ?? "c".repeat(40) });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status });
    }
    throw Error("Unexpected GitHub request: " + url);
  };
}

describe("explicit commit selection", () => {
  it("executes an explicit commit with an isolated snapshot without stale source evidence", async () => {
    const a = await account(992);
    await connectedSource(a);
    const commitSha = "c".repeat(40);
    const inv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Execute test at specific commit",
        commit: commitSha,
        testPath: "tests/unit/api-client.test.ts",
      }),
      mockGitHub(commitSha),
    );
    expect(inv.snapshot.commit).toBe(commitSha);
    expect(inv.snapshot.repository).toBe("Example/app");
    expect(inv.evidence).toHaveLength(0);

    const attempts = await env.DB.prepare(
      "SELECT plan_json FROM investigation_attempts WHERE investigation_id=?",
    )
      .bind(inv.id)
      .all<{ plan_json: string }>();
    expect(attempts.results).toHaveLength(1);
    const plan = JSON.parse(attempts.results[0]!.plan_json);
    expect(plan.commit).toBe(commitSha);
    expect(plan.testPath).toBe("tests/unit/api-client.test.ts");
  });

  it("dispatches workflow to default branch with explicit commit in runner manifest", async () => {
    const a = await account(999);
    await connectedSource(a);
    await env.DB.prepare(
      "UPDATE project_repositories SET runner_enabled=1,check_setup_state='READY' WHERE project_id=?",
    )
      .bind(a.projectId)
      .run();

    const commitSha = "d".repeat(40);
    const dispatches: { path: string; body: { ref: string; inputs: { run_request: string } } }[] =
      [];
    const workflow = runnerWorkflow(configured.PUBLIC_APP_ORIGIN!, DEFAULT_RUNNER_REF);

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (path.endsWith("/access_tokens")) {
        return Response.json({ token: "fixture-token" });
      }
      if (path.includes("/commits/")) {
        return Response.json({ sha: commitSha });
      }
      if (path.endsWith("/contents/.github/workflows/traceyard.yml")) {
        return Response.json({
          content: btoa(workflow),
          sha: "w".repeat(40),
        });
      }
      if (path.endsWith("/dispatches")) {
        dispatches.push({ path, body });
        return new Response(null, { status: 204 });
      }
      throw Error("Unexpected GitHub request: " + url);
    };

    const inv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Execute test at explicit commit",
        commit: commitSha,
        testPath: "tests/unit/api-client.test.ts",
      }),
      fetcher,
    );

    expect(inv.status).toBe("EXECUTING");
    expect(inv.snapshot.commit).toBe(commitSha);

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.body.ref).toBe("main");
    const runRequestId = dispatches[0]!.body.inputs.run_request;
    expect(typeof runRequestId).toBe("string");

    const savedReq = await env.DB.prepare(
      "SELECT snapshot_json FROM repository_check_requests WHERE id=?",
    )
      .bind(runRequestId)
      .first<{ snapshot_json: string }>();
    expect(savedReq).not.toBeNull();
    const snapshotObj = JSON.parse(savedReq!.snapshot_json);
    expect(snapshotObj.investigation.commit).toBe(commitSha);
    expect(snapshotObj.investigation.testPath).toBe("tests/unit/api-client.test.ts");

    const attempt = await env.DB.prepare(
      "SELECT status,check_id,request_id FROM investigation_attempts WHERE investigation_id=?",
    )
      .bind(inv.id)
      .first<{ status: string; check_id: string; request_id: string }>();
    expect(attempt).not.toBeNull();
    expect(attempt!.status).toBe("QUEUED");
    expect(attempt!.check_id).toMatch(/^ci_/);
    expect(attempt!.request_id).toBe(runRequestId);

    const checkDispatch = await env.DB.prepare(
      "SELECT state,snapshot_request_id FROM github_check_dispatches WHERE id=?",
    )
      .bind(attempt!.check_id)
      .first<{ state: string; snapshot_request_id: string }>();
    expect(checkDispatch).not.toBeNull();
    expect(checkDispatch!.state).toBe("QUEUED");
    expect(checkDispatch!.snapshot_request_id).toBe(runRequestId);
  });

  it("rejects inaccessible or missing commits", async () => {
    const a = await account(993);
    await connectedSource(a);
    const commitSha = "c".repeat(40);
    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "execute",
          question: "Execute missing commit",
          commit: commitSha,
          testPath: "tests/unit/api-client.test.ts",
        }),
        mockGitHub(commitSha, 404),
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "execute",
          question: "Execute inaccessible commit",
          commit: commitSha,
          testPath: "tests/unit/api-client.test.ts",
        }),
        mockGitHub(commitSha, 403),
      ),
    ).rejects.toMatchObject({ status: 400, code: "COMMIT_INACCESSIBLE" });
  });

  it("rejects incompatible requests when commit is provided", async () => {
    const a = await account(994);
    await connectedSource(a);
    const commitSha = "c".repeat(40);

    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "replay",
          question: "Replay incompatible",
          commit: commitSha,
        }),
        mockGitHub(commitSha),
      ),
    ).rejects.toMatchObject({ status: 400, code: "COMMIT_SELECTION_UNSUPPORTED" });

    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "analyze",
          question: "Analyze with commit",
          commit: commitSha,
        }),
        mockGitHub(commitSha),
      ),
    ).rejects.toMatchObject({ status: 400, code: "COMMIT_SELECTION_UNSUPPORTED" });

    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "execute",
          question: "Check target with commit",
          commit: commitSha,
          target: { kind: "check", ref: "check-123" },
        }),
        mockGitHub(commitSha),
      ),
    ).rejects.toMatchObject({ status: 400, code: "COMMIT_SELECTION_UNSUPPORTED" });

    expect(() =>
      investigationRequestSchema.parse({
        question: "Invalid commit format",
        commit: "short-sha",
      }),
    ).toThrow();
  });

  it("preserves default behavior and indexed source when no commit is specified", async () => {
    const a = await account(995);
    await connectedSource(a, "a".repeat(40));
    const inv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "analyze",
        question: "Analyze default branch",
      }),
    );
    expect(inv.snapshot.commit).toBe("a".repeat(40));
    expect(inv.evidence.length).toBeGreaterThan(0);
    expect(inv.evidence[0]!.title).toContain("Indexed source operations");
  });

  it("retains immutable snapshot identity on repeated requests", async () => {
    const a = await account(996);
    await connectedSource(a);
    const commitSha = "c".repeat(40);
    const req = investigationRequestSchema.parse({
      mode: "execute",
      question: "Deduplicated request",
      commit: commitSha,
      requestKey: "test-req-001",
      testPath: "tests/unit/api-client.test.ts",
    });

    const first = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      req,
      mockGitHub(commitSha),
    );
    await env.DB.prepare("UPDATE project_repositories SET commit_sha=? WHERE project_id=?")
      .bind("d".repeat(40), a.projectId)
      .run();

    const second = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      req,
      mockGitHub(commitSha),
    );
    expect(second.id).toBe(first.id);
    expect(second.snapshot.commit).toBe(commitSha);

    const reloaded = await getInvestigation(env.DB, a.userId, a.projectId, first.id);
    expect(reloaded.snapshot.commit).toBe(commitSha);
  });

  it("rejects execution report with commit mismatch", async () => {
    const a = await account(997);
    await connectedSource(a);
    const commitSha = "c".repeat(40);
    const inv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Report mismatch test",
        commit: commitSha,
        testPath: "tests/unit/api-client.test.ts",
      }),
      mockGitHub(commitSha),
    );

    const attempt = (await getInvestigation(env.DB, a.userId, a.projectId, inv.id)).attempts![0]!;
    await env.DB.prepare(
      "UPDATE repository_check_requests SET runner_id='authorized-runner' WHERE id=?",
    )
      .bind(attempt.requestId)
      .run();

    const mismatchedReport: InvestigationReport = {
      requestId: attempt.requestId,
      runId: "authorized-runner",
      commit: "d".repeat(40),
      status: "SUCCEEDED",
      command: { directory: ".", script: "test", testPath: "tests/unit/api-client.test.ts" },
      counts: { passed: 1, failed: 0, skipped: 0 },
      failures: [],
      message: "One test passed",
      durationMs: 150,
      exitCode: 0,
      truncated: false,
      nodeVersion: "v22",
    };

    await expect(
      recordInvestigationReport(env.DB, a.projectId, inv.id, mismatchedReport),
    ).rejects.toMatchObject({
      status: 409,
      code: "INVESTIGATION_REVISION_MISMATCH",
    });
  });

  it("binds Pytest evidence to the authorized case and its exact result count", async () => {
    const a = await account(1007);
    await connectedSource(a);
    const commitSha = "c".repeat(40);
    const inv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Reproduce the wallet checkout",
        commit: commitSha,
        testPath: "tests/test_checkout.py",
        testCase: "TestCheckout::test_total[wallet]",
      }),
      mockGitHub(commitSha),
    );

    const attempt = (await getInvestigation(env.DB, a.userId, a.projectId, inv.id)).attempts![0]!;
    const requestRow = await env.DB.prepare(
      "SELECT snapshot_json FROM repository_check_requests WHERE id=?",
    )
      .bind(attempt.requestId)
      .first<{ snapshot_json: string }>();
    const manifest = JSON.parse(requestRow!.snapshot_json) as {
      config: Record<string, unknown>;
      investigation: { runnerSettingsFingerprint: string };
    };
    const settingsFingerprint = runnerSettingsFingerprint(manifest.config);
    expect(settingsFingerprint).toBe(manifest.investigation.runnerSettingsFingerprint);
    await env.DB.prepare(
      "UPDATE repository_check_requests SET runner_id='authorized-runner' WHERE id=?",
    )
      .bind(attempt.requestId)
      .run();
    // The fixture has no dispatch endpoint, so starting it closed the attempt.
    // A runner only reports for a launched attempt, so reopen it as launched.
    await env.DB.prepare("UPDATE investigation_attempts SET status='QUEUED' WHERE request_id=?")
      .bind(attempt.requestId)
      .run();

    const workspace = await mkdtemp(join(tmpdir(), "traceyard-pytest-int-"));
    try {
      await mkdir(join(workspace, "tests"), { recursive: true });
      await writeFile(join(workspace, "requirements-test.txt"), "pytest==8.3.0\n");
      await writeFile(join(workspace, "pytest.ini"), "[pytest]\ntestpaths = tests\n");
      const testFile = join(workspace, "tests", "test_checkout.py");
      await writeFile(
        testFile,
        "class TestCheckout:\n    def test_total(self, kind):\n        assert True\n",
      );
      const prepared = await preparePytest(
        workspace,
        testFile,
        { packageDirectory: ".", path: "tests/test_checkout.py" },
        { testCase: "TestCheckout::test_total[wallet]" },
      );
      expect("runnerConfig" in prepared && prepared.runnerConfig).toMatch(/^[a-f0-9]{64}$/);
      if (!("runnerConfig" in prepared)) throw new Error(prepared.reason);
      expect(prepared.runnerConfig).not.toBe(settingsFingerprint);

      const normalized = normalizePytestEvidence(
        {
          reason: null,
          results: [{ name: "TestCheckout::test_total[wallet]", status: "passed" }],
        },
        0,
        prepared.command,
      );

      const missingConfigReport: InvestigationReport = {
        requestId: attempt.requestId,
        runId: "authorized-runner",
        commit: commitSha,
        status: normalized.status as "SUCCEEDED",
        command: prepared.command,
        counts: normalized.counts,
        failures: normalized.failures,
        message: normalized.message,
        runnerSettingsFingerprint: settingsFingerprint,
        durationMs: 150,
        exitCode: 0,
        truncated: normalized.truncated,
        nodeVersion: "v22",
      };
      await expect(
        recordInvestigationReport(env.DB, a.projectId, inv.id, missingConfigReport),
      ).rejects.toMatchObject({
        status: 409,
        code: "INVESTIGATION_ENVIRONMENT_UNKNOWN",
      });

      const badSettingsReport: InvestigationReport = {
        ...missingConfigReport,
        runnerConfig: prepared.runnerConfig,
        runnerSettingsFingerprint: "0".repeat(64),
      };
      await expect(
        recordInvestigationReport(env.DB, a.projectId, inv.id, badSettingsReport),
      ).rejects.toMatchObject({
        status: 409,
        code: "INVESTIGATION_ENVIRONMENT_MISMATCH",
      });

      const mismatchedCaseReport: InvestigationReport = {
        ...missingConfigReport,
        command: { ...prepared.command, testCase: "TestCheckout::test_total[card]" },
        runnerConfig: prepared.runnerConfig,
      };
      await expect(
        recordInvestigationReport(env.DB, a.projectId, inv.id, mismatchedCaseReport),
      ).rejects.toMatchObject({
        status: 409,
        code: "INVESTIGATION_TEST_MISMATCH",
      });

      const correct: InvestigationReport = {
        ...missingConfigReport,
        runnerConfig: prepared.runnerConfig,
      };
      await expect(
        recordInvestigationReport(env.DB, a.projectId, inv.id, {
          ...correct,
          counts: { passed: 2, failed: 0, skipped: 0 },
        }),
      ).rejects.toMatchObject({ code: "INVESTIGATION_TEST_MISMATCH" });
      await recordInvestigationReport(env.DB, a.projectId, inv.id, correct);
      const stored = await getInvestigation(env.DB, a.userId, a.projectId, inv.id);
      expect(stored.execution?.command.testCase).toBe("TestCheckout::test_total[wallet]");
      const storedAttempt = await env.DB.prepare(
        "SELECT report_json FROM investigation_attempts WHERE request_id=?",
      )
        .bind(attempt.requestId)
        .first<{ report_json: string }>();
      const persisted = JSON.parse(storedAttempt!.report_json) as InvestigationReport;
      expect(persisted.runnerConfig).toBe(prepared.runnerConfig);
      expect(persisted.runnerSettingsFingerprint).toBe(settingsFingerprint);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("preserves replay compatibility without commit selection", async () => {
    const a = await account(998);
    await connectedSource(a);
    const prev = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Previous run for recording",
        testPath: "tests/unit/api-client.test.ts",
      }),
    );
    const attempt = (await getInvestigation(env.DB, a.userId, a.projectId, prev.id)).attempts![0]!;
    const manifest = JSON.stringify({
      schemaVersion: 1,
      kind: "json-fetch",
      sourceCommit: "a".repeat(40),
      testPath: "tests/unit/api-client.test.ts",
      interactions: [],
      environment: [],
      omissions: [],
      eligible: false,
    });
    await env.DB.prepare(
      "INSERT INTO investigation_recordings(id,investigation_id,project_id,request_id,manifest_json,eligible,created_at) VALUES(?,?,?,?,?,0,?)",
    )
      .bind(
        "rcd_" + "f".repeat(32),
        prev.id,
        a.projectId,
        attempt.requestId,
        manifest,
        new Date().toISOString(),
      )
      .run();

    await expect(
      beginInvestigation(
        configured,
        a.userId,
        a.projectId,
        investigationRequestSchema.parse({
          mode: "replay",
          question: "Replay without commit",
          recordingId: "rcd_" + "f".repeat(32),
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: "REPLAY_UNAVAILABLE" });
  });

  it("executes an eligible replay without commit selection", async () => {
    const a = await account(1001);
    await connectedSource(a);
    const prev = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "execute",
        question: "Previous run for recording",
        testPath: "tests/unit/api-client.test.ts",
      }),
    );
    const attempt = (await getInvestigation(env.DB, a.userId, a.projectId, prev.id)).attempts![0]!;
    const manifest = JSON.stringify({
      schemaVersion: 1,
      kind: "json-fetch",
      sourceCommit: "a".repeat(40),
      testPath: "tests/unit/api-client.test.ts",
      interactions: [],
      environment: [],
      omissions: [],
      eligible: true,
    });
    await env.DB.prepare(
      "INSERT INTO investigation_recordings(id,investigation_id,project_id,request_id,manifest_json,eligible,created_at) VALUES(?,?,?,?,?,1,?)",
    )
      .bind(
        "rcd_" + "e".repeat(32),
        prev.id,
        a.projectId,
        attempt.requestId,
        manifest,
        new Date().toISOString(),
      )
      .run();

    const replayInv = await beginInvestigation(
      configured,
      a.userId,
      a.projectId,
      investigationRequestSchema.parse({
        mode: "replay",
        question: "Replay eligible recording",
        recordingId: "rcd_" + "e".repeat(32),
      }),
    );
    expect(replayInv.snapshot.commit).toBe("a".repeat(40));
    expect(replayInv.snapshot.repository).toBe("Example/app");
    const attemptRow = await env.DB.prepare(
      "SELECT plan_json FROM investigation_attempts WHERE investigation_id=?",
    )
      .bind(replayInv.id)
      .first<{ plan_json: string }>();
    expect(attemptRow).not.toBeNull();
    const plan = JSON.parse(attemptRow!.plan_json);
    expect(plan.replayRecording?.id).toBe("rcd_" + "e".repeat(32));
    expect(plan.commit).toBe("a".repeat(40));
  });
});
