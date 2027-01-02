import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { getOrCreateGitHubIdentity, createUserSession } from "../../worker/persistence/identity";
import { getDefaultProjectId } from "../../worker/persistence/projects";
import { analyzeRepositoryFiles } from "../../packages/core/src/repository-index.mjs";
import {
  beginRepositoryIndex,
  uploadRepositoryIndexFiles,
  completeRepositoryIndex,
  getRepositoryIndex,
} from "../../worker/services/repository-index-service";
import { ORIGIN } from "./helpers";
async function account(id = 980) {
  const user = await getOrCreateGitHubIdentity(env.DB, {
    id,
    login: `index-${id}`,
    name: "Owner",
    avatarUrl: null,
  });
  await createUserSession(env.DB, user.id, new Request(ORIGIN));
  return { userId: user.id, projectId: (await getDefaultProjectId(env.DB, user.id))! };
}
describe("immutable repository index", () => {
  it("hides incomplete uploads, discovers transitive tests and isolates ownership", async () => {
    const a = await account(),
      other = await account(981);
    const index = analyzeRepositoryFiles([
      { path: "package.json", content: '{"scripts":{"test":"vitest run"}}' },
      { path: "src/db.ts", content: "export const x=1" },
      { path: "src/service.ts", content: "import './db'" },
      { path: "tests/service.test.ts", content: "import '../src/service'; test('loads',()=>{})" },
    ]);
    await beginRepositoryIndex(env.DB, a.projectId, {
      snapshotId: index.snapshotId,
      commit: "a".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    expect(await getRepositoryIndex(env.DB, a.userId, a.projectId)).toBeNull();
    await expect(completeRepositoryIndex(env.DB, a.projectId, index.snapshotId)).rejects.toThrow(
      "every declared file",
    );
    await uploadRepositoryIndexFiles(env.DB, a.projectId, index.snapshotId, index.files);
    await uploadRepositoryIndexFiles(env.DB, a.projectId, index.snapshotId, index.files);
    await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
    const result = await getRepositoryIndex(env.DB, a.userId, a.projectId, "src/db.ts");
    const choices = await getRepositoryIndex(
      env.DB,
      a.userId,
      a.projectId,
      undefined,
      undefined,
      true,
    );
    expect(choices?.files.map((f) => f.path)).toEqual(["tests/service.test.ts"]);
    expect(result?.relatedTests.map((t) => t.path)).toEqual(["tests/service.test.ts"]);
    expect(
      await getRepositoryIndex(env.DB, a.userId, a.projectId, undefined, "b".repeat(40)),
    ).toBeNull();
    await expect(getRepositoryIndex(env.DB, other.userId, a.projectId)).rejects.toThrow(
      "Project not found",
    );
    await expect(
      uploadRepositoryIndexFiles(env.DB, a.projectId, index.snapshotId, [
        { ...index.files[0]!, hash: "b".repeat(64) },
      ]),
    ).rejects.toThrow("cannot be replaced");
  });

  it("returns complete counts while bounding pages at 100 files", async () => {
    const a = await account(982);
    const files = [
      ...Array.from({ length: 96 }, (_, i) => ({
        path: `src/file-${String(i).padStart(3, "0")}.ts`,
        content: "export const value = 1;",
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        path: `z/tests/file-${String(i).padStart(3, "0")}.test.ts`,
        content: "test('works', () => {});",
      })),
    ];
    const index = analyzeRepositoryFiles(files);
    await beginRepositoryIndex(env.DB, a.projectId, {
      snapshotId: index.snapshotId,
      commit: "c".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    for (let i = 0; i < index.files.length; i += 50)
      await uploadRepositoryIndexFiles(
        env.DB,
        a.projectId,
        index.snapshotId,
        index.files.slice(i, i + 50),
      );
    await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
    const result = await getRepositoryIndex(env.DB, a.userId, a.projectId);
    expect(result?.files).toHaveLength(100);
    expect(result?.counts).toMatchObject({ indexedFiles: 100, indexedTests: 4, matchingFiles: 100 });
    expect(result?.page).toMatchObject({
      limit: 100,
      returnedFiles: 100,
      filesTruncated: false,
      relatedTestsTruncated: false,
    });
    expect(result?.truncated).toBe(false);
  });

  it("counts tests beyond the first page and bounds related tests without hiding the total", async () => {
    const a = await account(983);
    const files = [
      { path: "src/service.ts", content: "export const value = 1;" },
      ...Array.from({ length: 101 }, (_, i) => ({
        path: `z/tests/case-${String(i).padStart(3, "0")}.test.ts`,
        content: "import '../../src/service'; test('works', () => {});",
      })),
    ];
    const index = analyzeRepositoryFiles(files);
    await beginRepositoryIndex(env.DB, a.projectId, {
      snapshotId: index.snapshotId,
      commit: "d".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    for (let i = 0; i < index.files.length; i += 50)
      await uploadRepositoryIndexFiles(
        env.DB,
        a.projectId,
        index.snapshotId,
        index.files.slice(i, i + 50),
      );
    await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
    const overview = await getRepositoryIndex(env.DB, a.userId, a.projectId);
    expect(overview?.files).toHaveLength(100);
    expect(overview?.counts).toEqual({
      indexedFiles: 102,
      indexedTests: 101,
      matchingFiles: 102,
      relatedTests: 0,
    });
    expect(overview?.page).toEqual({
      limit: 100,
      returnedFiles: 100,
      returnedRelatedTests: 0,
      filesTruncated: true,
      relatedTestsTruncated: false,
    });
    expect(overview?.truncated).toBe(true);
    const result = await getRepositoryIndex(env.DB, a.userId, a.projectId, "src/service.ts");
    expect(result?.files).toHaveLength(1);
    expect(result?.relatedTests).toHaveLength(100);
    expect(result?.counts).toEqual({
      indexedFiles: 102,
      indexedTests: 101,
      matchingFiles: 1,
      relatedTests: 101,
    });
    expect(result?.page).toEqual({
      limit: 100,
      returnedFiles: 1,
      returnedRelatedTests: 100,
      filesTruncated: false,
      relatedTestsTruncated: true,
    });
    expect(result?.truncated).toBe(true);
    const choices = await getRepositoryIndex(
      env.DB,
      a.userId,
      a.projectId,
      undefined,
      undefined,
      true,
    );
    expect(choices?.files).toHaveLength(100);
    expect(choices?.counts).toMatchObject({ matchingFiles: 101, indexedTests: 101 });
    expect(choices?.page).toMatchObject({ returnedFiles: 100, filesTruncated: true });
    expect(choices?.truncated).toBe(true);
  });

  it("returns empty indexed and tests-only pages without inventing coverage", async () => {
    const a = await account(984);
    const index = analyzeRepositoryFiles([]);
    await beginRepositoryIndex(env.DB, a.projectId, {
      snapshotId: index.snapshotId,
      commit: "e".repeat(40),
      packages: index.packages,
      fileCount: 0,
      coverage: { ...index.coverage, scanned: 0, skipped: 0, truncated: false },
    });
    await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
    const overview = await getRepositoryIndex(env.DB, a.userId, a.projectId);
    expect(overview?.files).toEqual([]);
    expect(overview?.relatedTests).toEqual([]);
    expect(overview?.packages).toEqual([]);
    expect(overview?.counts).toEqual({
      indexedFiles: 0,
      indexedTests: 0,
      matchingFiles: 0,
      relatedTests: 0,
    });
    expect(overview?.page).toEqual({
      limit: 100,
      returnedFiles: 0,
      returnedRelatedTests: 0,
      filesTruncated: false,
      relatedTestsTruncated: false,
    });
    expect(overview?.truncated).toBe(false);
    const testsOnly = await getRepositoryIndex(
      env.DB,
      a.userId,
      a.projectId,
      undefined,
      undefined,
      true,
    );
    expect(testsOnly?.files).toEqual([]);
    expect(testsOnly?.counts).toEqual({
      indexedFiles: 0,
      indexedTests: 0,
      matchingFiles: 0,
      relatedTests: 0,
    });
    expect(testsOnly?.page.returnedFiles).toBe(0);
    const sourceOnly = await account(9841);
    const sourceIndex = analyzeRepositoryFiles([
      { path: "src/service.ts", content: "export const value = 1;" },
    ]);
    await beginRepositoryIndex(env.DB, sourceOnly.projectId, {
      snapshotId: sourceIndex.snapshotId,
      commit: "e".repeat(40),
      packages: sourceIndex.packages,
      fileCount: sourceIndex.files.length,
      coverage: sourceIndex.coverage,
    });
    await uploadRepositoryIndexFiles(
      env.DB,
      sourceOnly.projectId,
      sourceIndex.snapshotId,
      sourceIndex.files,
    );
    await completeRepositoryIndex(env.DB, sourceOnly.projectId, sourceIndex.snapshotId);
    const emptyTestPage = await getRepositoryIndex(
      env.DB,
      sourceOnly.userId,
      sourceOnly.projectId,
      undefined,
      undefined,
      true,
    );
    expect(emptyTestPage?.files).toEqual([]);
    expect(emptyTestPage?.relatedTests).toEqual([]);
    expect(emptyTestPage?.counts).toEqual({
      indexedFiles: 1,
      indexedTests: 0,
      matchingFiles: 0,
      relatedTests: 0,
    });
    expect(emptyTestPage?.page).toEqual({
      limit: 100,
      returnedFiles: 0,
      returnedRelatedTests: 0,
      filesTruncated: false,
      relatedTestsTruncated: false,
    });
    expect(emptyTestPage?.truncated).toBe(false);
  });

  it("does not mark exactly 100 related tests as truncated", async () => {
    const a = await account(985);
    const index = analyzeRepositoryFiles([
      { path: "src/service.ts", content: "export const value = 1;" },
      ...Array.from({ length: 100 }, (_, i) => ({
        path: `z/tests/case-${String(i).padStart(3, "0")}.test.ts`,
        content: "import '../../src/service'; test('works', () => {});",
      })),
    ]);
    await beginRepositoryIndex(env.DB, a.projectId, {
      snapshotId: index.snapshotId,
      commit: "f".repeat(40),
      packages: index.packages,
      fileCount: index.files.length,
      coverage: index.coverage,
    });
    for (let i = 0; i < index.files.length; i += 50)
      await uploadRepositoryIndexFiles(
        env.DB,
        a.projectId,
        index.snapshotId,
        index.files.slice(i, i + 50),
      );
    await completeRepositoryIndex(env.DB, a.projectId, index.snapshotId);
    const result = await getRepositoryIndex(env.DB, a.userId, a.projectId, "src/service.ts");
    expect(result?.relatedTests).toHaveLength(100);
    expect(result?.counts).toEqual({
      indexedFiles: 101,
      indexedTests: 100,
      matchingFiles: 1,
      relatedTests: 100,
    });
    expect(result?.page).toEqual({
      limit: 100,
      returnedFiles: 1,
      returnedRelatedTests: 100,
      filesTruncated: false,
      relatedTestsTruncated: false,
    });
    expect(result?.truncated).toBe(false);
  });
});
