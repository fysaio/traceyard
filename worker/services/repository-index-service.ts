import {
  repositoryIndexManifestSchema,
  type IndexedFile,
  type RepositoryIndexManifest,
} from "../../shared/contracts/repository-index";
import { buildSystemSnapshot } from "../../packages/core/src/system-graph.mjs";
import { saveSystemSnapshot } from "./system-graph-service";
import { getOwnedProject } from "../persistence/projects";
import { conflict, notFound } from "../api/errors";
import { nowIso } from "../lib/time";

export async function beginRepositoryIndex(
  db: D1Database,
  projectId: string,
  manifest: RepositoryIndexManifest,
) {
  const data = JSON.stringify(manifest);
  await db
    .prepare(
      "INSERT INTO repository_indexes(project_id,snapshot_id,commit_sha,manifest_json,files_expected,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    )
    .bind(projectId, manifest.snapshotId, manifest.commit, data, manifest.fileCount, nowIso())
    .run();
  const prior = await db
    .prepare("SELECT manifest_json FROM repository_indexes WHERE project_id=? AND snapshot_id=?")
    .bind(projectId, manifest.snapshotId)
    .first<{ manifest_json: string }>();
  if (prior?.manifest_json !== data)
    throw conflict("INDEX_SNAPSHOT_CHANGED", "An immutable index snapshot cannot be replaced.");
}
export async function uploadRepositoryIndexFiles(
  db: D1Database,
  projectId: string,
  snapshotId: string,
  files: IndexedFile[],
) {
  const manifest = await db
    .prepare(
      "SELECT files_expected,complete FROM repository_indexes WHERE project_id=? AND snapshot_id=?",
    )
    .bind(projectId, snapshotId)
    .first<{ files_expected: number; complete: number }>();
  if (!manifest) throw notFound("Index snapshot not found.");
  for (const file of files) {
    const prior = await db
      .prepare(
        "SELECT metadata_json FROM repository_index_files WHERE project_id=? AND snapshot_id=? AND path=?",
      )
      .bind(projectId, snapshotId, file.path)
      .first<{ metadata_json: string }>();
    if (prior && prior.metadata_json !== JSON.stringify(file))
      throw conflict("INDEX_FILE_CHANGED", "An immutable file record cannot be replaced.");
    if (manifest.complete && !prior)
      throw conflict("INDEX_COMPLETE", "This snapshot is already complete.");
  }
  await db.batch(
    files.map((file) =>
      db
        .prepare(
          "INSERT INTO repository_index_files(project_id,snapshot_id,path,hash,metadata_json) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM repository_index_files WHERE project_id=? AND snapshot_id=?) < ? AND EXISTS(SELECT 1 FROM repository_indexes WHERE project_id=? AND snapshot_id=? AND complete=0) ON CONFLICT DO NOTHING",
        )
        .bind(
          projectId,
          snapshotId,
          file.path,
          file.hash,
          JSON.stringify(file),
          projectId,
          snapshotId,
          manifest.files_expected,
          projectId,
          snapshotId,
        ),
    ),
  );
  const count = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM repository_index_files WHERE project_id=? AND snapshot_id=?",
    )
    .bind(projectId, snapshotId)
    .first<{ n: number }>();
  if ((count?.n ?? 0) > manifest.files_expected)
    throw conflict("INDEX_FILE_LIMIT", "The snapshot contains more files than declared.");
  const stored = await db
    .prepare(
      `SELECT path,metadata_json FROM repository_index_files WHERE project_id=? AND snapshot_id=? AND path IN (${files.map(() => "?").join(",")})`,
    )
    .bind(projectId, snapshotId, ...files.map((f) => f.path))
    .all<{ path: string; metadata_json: string }>();
  if (
    files.some(
      (f) => stored.results.find((r) => r.path === f.path)?.metadata_json !== JSON.stringify(f),
    )
  )
    throw conflict(
      "INDEX_FILE_LIMIT",
      "The upload conflicts with the immutable snapshot or its file limit.",
    );
}
export async function completeRepositoryIndex(
  db: D1Database,
  projectId: string,
  snapshotId: string,
) {
  const result = await db
    .prepare(
      "UPDATE repository_indexes SET complete=1 WHERE project_id=? AND snapshot_id=? AND files_expected=(SELECT COUNT(*) FROM repository_index_files WHERE project_id=? AND snapshot_id=?) RETURNING snapshot_id, manifest_json, commit_sha",
    )
    .bind(projectId, snapshotId, projectId, snapshotId)
    .first<{ snapshot_id: string; manifest_json: string; commit_sha: string | null }>();
  if (!result)
    throw conflict(
      "INDEX_INCOMPLETE",
      "The index is unavailable until every declared file has arrived.",
    );

  // Materialize a deterministic, project-scoped SystemSnapshot from the completed repository index.
  let systemSnapshotId: string | null = null;
  const project = await db
    .prepare("SELECT owner_user_id FROM projects WHERE id=?")
    .bind(projectId)
    .first<{ owner_user_id: string }>();
  if (project) {
    const repo = await db
      .prepare("SELECT repository_id, full_name FROM project_repositories WHERE project_id=?")
      .bind(projectId)
      .first<{ repository_id: number | null; full_name: string }>();
    const fileRows = await db
      .prepare(
        "SELECT metadata_json FROM repository_index_files WHERE project_id=? AND snapshot_id=? ORDER BY path LIMIT 5000",
      )
      .bind(projectId, snapshotId)
      .all<{ metadata_json: string }>();
    const manifest = repositoryIndexManifestSchema.parse(JSON.parse(result.manifest_json));
    const files = fileRows.results.map((r) => JSON.parse(r.metadata_json) as IndexedFile);
    const snapshot = buildSystemSnapshot({
      workspaceId: project.owner_user_id,
      repository: {
        repositoryId: projectId,
        githubRepoId: repo?.repository_id ?? null,
        fullName: repo?.full_name ?? projectId,
        commitSha: result.commit_sha ?? manifest.commit ?? null,
      },
      index: {
        snapshotId: manifest.snapshotId,
        commit: manifest.commit,
        packages: manifest.packages,
        files,
        coverage: manifest.coverage,
      },
      createdAt: nowIso(),
      createdBy: "repository-index",
    });
    await saveSystemSnapshot(db, project.owner_user_id, snapshot, projectId);
    systemSnapshotId = snapshot.snapshotId;
  }

  return { snapshotId, complete: true, systemSnapshotId };
}
const INDEX_PAGE_LIMIT = 100;

export async function getRepositoryIndex(
  db: D1Database,
  userId: string,
  projectId: string,
  path?: string,
  commit?: string,
  testsOnly = false,
) {
  if (!(await getOwnedProject(db, userId, projectId))) throw notFound("Project not found.");
  const row = await db
    .prepare(
      "SELECT snapshot_id,manifest_json FROM repository_indexes WHERE project_id=? AND complete=1 AND (? IS NULL OR commit_sha=?) ORDER BY created_at DESC,snapshot_id DESC LIMIT 1",
    )
    .bind(projectId, commit ?? null, commit ?? null)
    .first<{ snapshot_id: string; manifest_json: string }>();
  if (!row) return null;
  const manifest = repositoryIndexManifestSchema.parse(JSON.parse(row.manifest_json));
  const fileFilter =
    "project_id=? AND snapshot_id=? AND (? IS NULL OR path=?) AND (?=0 OR json_extract(metadata_json,'$.isTest')=1)";
  const fileFilterBindings = [
    projectId,
    row.snapshot_id,
    path ?? null,
    path ?? null,
    Number(testsOnly),
  ] as const;
  const [files, fileCount, indexedFileCount, testCount] = await Promise.all([
    db
      .prepare(
        `SELECT metadata_json FROM repository_index_files WHERE ${fileFilter} ORDER BY path LIMIT ${INDEX_PAGE_LIMIT + 1}`,
      )
      .bind(...fileFilterBindings)
      .all<{ metadata_json: string }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM repository_index_files WHERE ${fileFilter}`)
      .bind(...fileFilterBindings)
      .first<{ n: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM repository_index_files WHERE project_id=? AND snapshot_id=?",
      )
      .bind(projectId, row.snapshot_id)
      .first<{ n: number }>(),
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM repository_index_files WHERE project_id=? AND snapshot_id=? AND json_extract(metadata_json,'$.isTest')=1",
      )
      .bind(projectId, row.snapshot_id)
      .first<{ n: number }>(),
  ]);
  let relatedTests: IndexedFile[] = [];
  let relatedTestCount = 0;
  if (path) {
    const affected = `WITH RECURSIVE affected(path) AS (
    SELECT path FROM repository_index_files WHERE project_id=? AND snapshot_id=? AND path=?
    UNION
    SELECT f.path FROM repository_index_files f,json_each(f.metadata_json,'$.imports') i JOIN affected a ON json_extract(i.value,'$.resolved')=a.path WHERE f.project_id=? AND f.snapshot_id=?
  )`;
    const bindings = [
      projectId,
      row.snapshot_id,
      path,
      projectId,
      row.snapshot_id,
      projectId,
      row.snapshot_id,
    ] as const;
    const [relatedPage, relatedCount] = await Promise.all([
      db
        .prepare(
          `${affected} SELECT f.metadata_json FROM repository_index_files f JOIN affected a ON a.path=f.path WHERE f.project_id=? AND f.snapshot_id=? AND json_extract(f.metadata_json,'$.isTest')=1 ORDER BY f.path LIMIT ${INDEX_PAGE_LIMIT + 1}`,
        )
        .bind(...bindings)
        .all<{ metadata_json: string }>(),
      db
        .prepare(
          `${affected} SELECT COUNT(*) AS n FROM repository_index_files f JOIN affected a ON a.path=f.path WHERE f.project_id=? AND f.snapshot_id=? AND json_extract(f.metadata_json,'$.isTest')=1`,
        )
        .bind(...bindings)
        .first<{ n: number }>(),
    ]);
    relatedTests = relatedPage.results
      .slice(0, INDEX_PAGE_LIMIT)
      .map((f) => JSON.parse(f.metadata_json) as IndexedFile);
    relatedTestCount = relatedCount?.n ?? 0;
  }
  const indexedFiles = files.results
    .slice(0, INDEX_PAGE_LIMIT)
    .map((f) => JSON.parse(f.metadata_json) as IndexedFile);
  const matchingFiles = fileCount?.n ?? 0;
  const completeIndexedFiles = indexedFileCount?.n ?? 0;
  const indexedTests = testCount?.n ?? 0;
  const filesTruncated = matchingFiles > INDEX_PAGE_LIMIT;
  const relatedTestsTruncated = relatedTestCount > INDEX_PAGE_LIMIT;
  return {
    ...manifest,
    fileCount: completeIndexedFiles,
    files: indexedFiles,
    relatedTests,
    counts: {
      indexedFiles: completeIndexedFiles,
      indexedTests,
      matchingFiles,
      relatedTests: relatedTestCount,
    },
    page: {
      limit: INDEX_PAGE_LIMIT,
      returnedFiles: indexedFiles.length,
      returnedRelatedTests: relatedTests.length,
      filesTruncated,
      relatedTestsTruncated,
    },
    truncated: filesTruncated || relatedTestsTruncated,
  };
}
