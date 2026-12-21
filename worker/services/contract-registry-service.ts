import {
  compatibilityPolicySchema,
  type CompatibilityAssessment,
  type CompatibilityPolicy,
  type ContractApprovalStatus,
  type ContractApprovalTransition,
  type ContractVersionRecord,
  type EngineeringContractRecord,
  type RegisterContractRequest,
} from "../../shared/contracts/contracts-registry";
import {
  assessContractCompatibility,
  DEFAULT_COMPATIBILITY_POLICY,
  normalizeContractSpec,
} from "../../packages/core/src/contract-compatibility.mjs";
import { badRequest, forbidden, notFound } from "../api/errors";
import { randomId, sha256Hex } from "../lib/crypto";
import { nowIso } from "../lib/time";

export type ActorKind = "maintainer" | "agent" | "system";

export async function registerContract(
  db: D1Database,
  workspaceId: string,
  actorIdentity: string,
  actorKind: ActorKind,
  input: RegisterContractRequest,
  projectId?: string,
): Promise<{
  contract: EngineeringContractRecord;
  version: ContractVersionRecord;
  createdNewVersion: boolean;
}> {
  if (
    actorKind === "agent" &&
    !["discovered", "agent_proposed"].includes(input.approvalStatus)
  ) {
    throw forbidden(
      "AGENT_APPROVAL_FORBIDDEN",
      "An agent may only register discovered or agent_proposed contracts.",
    );
  }

  const norm = normalizeContractSpec(input.contractType, input.spec);
  if (!norm.valid || !norm.fingerprint) {
    throw badRequest(
      "INVALID_CONTRACT_SPEC",
      norm.invalidReasons[0] ?? "Contract specification is invalid.",
      { invalidReasons: norm.invalidReasons, unsupportedFeatures: norm.unsupportedFeatures },
    );
  }

  const stableKey = `${workspaceId}:${projectId ?? "ws"}:${input.contractType}:${input.repositoryId ?? "ws"}:${input.sourcePath ?? input.name}`;
  const contractId = `ctr_${(await sha256Hex(stableKey)).slice(0, 24)}`;
  const policy: CompatibilityPolicy = compatibilityPolicySchema.parse({
    ...DEFAULT_COMPATIBILITY_POLICY,
    ...(input.policy ?? {}),
  });
  const now = nowIso();

  const existingContract = projectId
    ? await db
        .prepare(
          "SELECT * FROM engineering_contracts WHERE workspace_id=? AND contract_id=? AND project_id=?",
        )
        .bind(workspaceId, contractId, projectId)
        .first<{
          contract_id: string;
          workspace_id: string;
          name: string;
          contract_type: EngineeringContractRecord["contractType"];
          format: string;
          repository_id: string | null;
          source_path: string | null;
          owner_identity: string | null;
          approval_status: ContractApprovalStatus;
          approved_version_id: string | null;
          policy_json: string;
          latest_version_id: string;
          created_at: string;
          updated_at: string;
        }>()
    : await db
        .prepare("SELECT * FROM engineering_contracts WHERE workspace_id=? AND contract_id=?")
        .bind(workspaceId, contractId)
        .first<{
          contract_id: string;
          workspace_id: string;
          name: string;
          contract_type: EngineeringContractRecord["contractType"];
          format: string;
          repository_id: string | null;
          source_path: string | null;
          owner_identity: string | null;
          approval_status: ContractApprovalStatus;
          approved_version_id: string | null;
          policy_json: string;
          latest_version_id: string;
          created_at: string;
          updated_at: string;
        }>();

  if (existingContract) {
    const matchingVersion = await db
      .prepare(
        "SELECT * FROM contract_versions WHERE workspace_id=? AND contract_id=? AND content_fingerprint=?",
      )
      .bind(workspaceId, contractId, norm.fingerprint)
      .first<{
        version_id: string;
        contract_id: string;
        workspace_id: string;
        version_number: number;
        content_fingerprint: string;
        normalized_json: string;
        source_commit_sha: string | null;
        created_by: string;
        created_at: string;
      }>();

    if (matchingVersion) {
      return {
        contract: {
          contractId: existingContract.contract_id,
          workspaceId: existingContract.workspace_id,
          name: existingContract.name,
          contractType: existingContract.contract_type,
          format: existingContract.format,
          repositoryId: existingContract.repository_id,
          sourcePath: existingContract.source_path,
          ownerIdentity: existingContract.owner_identity,
          approvalStatus: existingContract.approval_status,
          policy: JSON.parse(existingContract.policy_json),
          latestVersionId: existingContract.latest_version_id,
          createdAt: existingContract.created_at,
          updatedAt: existingContract.updated_at,
        },
        version: {
          versionId: matchingVersion.version_id,
          contractId: matchingVersion.contract_id,
          workspaceId: matchingVersion.workspace_id,
          versionNumber: matchingVersion.version_number,
          contentFingerprint: matchingVersion.content_fingerprint,
          normalizedSpec: JSON.parse(matchingVersion.normalized_json),
          sourceCommitSha: matchingVersion.source_commit_sha,
          createdBy: matchingVersion.created_by,
          createdAt: matchingVersion.created_at,
        },
        createdNewVersion: false,
      };
    }

    const maxVer = await db
      .prepare(
        "SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM contract_versions WHERE workspace_id=? AND contract_id=?",
      )
      .bind(workspaceId, contractId)
      .first<{ max_ver: number }>();
    const nextVersionNumber = (maxVer?.max_ver ?? 0) + 1;
    const versionId = `ctrv_${(await sha256Hex(`${contractId}:${nextVersionNumber}:${norm.fingerprint}`)).slice(0, 24)}`;

    const nextStatus: ContractApprovalStatus =
      actorKind === "agent" ? "agent_proposed" : "declared";
    await db.batch([
      db
        .prepare(
          `INSERT INTO contract_versions(
            version_id, contract_id, workspace_id, version_number, content_fingerprint,
            normalized_json, raw_spec_json, source_commit_sha, created_by, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          versionId,
          contractId,
          workspaceId,
          nextVersionNumber,
          norm.fingerprint,
          JSON.stringify(norm.normalized),
          JSON.stringify(input.spec),
          input.sourceCommitSha ?? null,
          actorIdentity,
          now,
        ),
      db
        .prepare(
          "UPDATE engineering_contracts SET latest_version_id=?, approval_status=?, updated_at=? WHERE workspace_id=? AND contract_id=? AND (? IS NULL OR project_id=?)",
        )
        .bind(versionId, nextStatus, now, workspaceId, contractId, projectId ?? null, projectId ?? null),
    ]);

    return {
      contract: {
        contractId,
        workspaceId,
        name: existingContract.name,
        contractType: existingContract.contract_type,
        format: existingContract.format,
        repositoryId: existingContract.repository_id,
        sourcePath: existingContract.source_path,
        ownerIdentity: existingContract.owner_identity,
        approvalStatus: nextStatus,
        approvedVersionId: existingContract.approved_version_id ?? null,
        policy: JSON.parse(existingContract.policy_json),
        latestVersionId: versionId,
        createdAt: existingContract.created_at,
        updatedAt: now,
      },
      version: {
        versionId,
        contractId,
        workspaceId,
        versionNumber: nextVersionNumber,
        contentFingerprint: norm.fingerprint,
        normalizedSpec: norm.normalized,
        sourceCommitSha: input.sourceCommitSha ?? null,
        createdBy: actorIdentity,
        createdAt: now,
      },
      createdNewVersion: true,
    };
  }

  const versionId = `ctrv_${(await sha256Hex(`${contractId}:1:${norm.fingerprint}`)).slice(0, 24)}`;
  const ownerIdentity = actorKind === "maintainer" ? actorIdentity : null;

  await db.batch([
    db
      .prepare(
        `INSERT INTO engineering_contracts(
          contract_id, workspace_id, name, contract_type, format, repository_id,
          source_path, owner_identity, approval_status, approved_version_id, project_id,
          policy_json, latest_version_id, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        contractId,
        workspaceId,
        input.name,
        input.contractType,
        input.format,
        input.repositoryId ?? null,
        input.sourcePath ?? null,
        ownerIdentity,
        input.approvalStatus,
        null,
        projectId ?? null,
        JSON.stringify(policy),
        versionId,
        now,
        now,
      ),
    db
      .prepare(
        `INSERT INTO contract_versions(
          version_id, contract_id, workspace_id, version_number, content_fingerprint,
          normalized_json, raw_spec_json, source_commit_sha, created_by, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        versionId,
        contractId,
        workspaceId,
        1,
        norm.fingerprint,
        JSON.stringify(norm.normalized),
        JSON.stringify(input.spec),
        input.sourceCommitSha ?? null,
        actorIdentity,
        now,
      ),
  ]);

  return {
    contract: {
      contractId,
      workspaceId,
      name: input.name,
      contractType: input.contractType,
      format: input.format,
      repositoryId: input.repositoryId ?? null,
      sourcePath: input.sourcePath ?? null,
      ownerIdentity,
      approvalStatus: input.approvalStatus,
      policy,
      latestVersionId: versionId,
      createdAt: now,
      updatedAt: now,
    },
    version: {
      versionId,
      contractId,
      workspaceId,
      versionNumber: 1,
      contentFingerprint: norm.fingerprint,
      normalizedSpec: norm.normalized,
      sourceCommitSha: input.sourceCommitSha ?? null,
      createdBy: actorIdentity,
      createdAt: now,
    },
    createdNewVersion: true,
  };
}

export async function getContract(
  db: D1Database,
  workspaceId: string,
  contractId: string,
  projectId?: string,
): Promise<{ contract: EngineeringContractRecord; versions: ContractVersionRecord[] }> {
  const row = projectId
    ? await db
        .prepare(
          "SELECT * FROM engineering_contracts WHERE workspace_id=? AND contract_id=? AND project_id=?",
        )
        .bind(workspaceId, contractId, projectId)
        .first<{
          contract_id: string;
          workspace_id: string;
          name: string;
          contract_type: EngineeringContractRecord["contractType"];
          format: string;
          repository_id: string | null;
          source_path: string | null;
          owner_identity: string | null;
          approval_status: ContractApprovalStatus;
          approved_version_id: string | null;
          policy_json: string;
          latest_version_id: string;
          created_at: string;
          updated_at: string;
        }>()
    : await db
        .prepare("SELECT * FROM engineering_contracts WHERE workspace_id=? AND contract_id=?")
        .bind(workspaceId, contractId)
        .first<{
          contract_id: string;
          workspace_id: string;
          name: string;
          contract_type: EngineeringContractRecord["contractType"];
          format: string;
          repository_id: string | null;
          source_path: string | null;
          owner_identity: string | null;
          approval_status: ContractApprovalStatus;
          approved_version_id: string | null;
          policy_json: string;
          latest_version_id: string;
          created_at: string;
          updated_at: string;
        }>();
  if (!row) throw notFound("Contract not found.");

  const verRows = await db
    .prepare(
      "SELECT * FROM contract_versions WHERE workspace_id=? AND contract_id=? ORDER BY version_number DESC",
    )
    .bind(workspaceId, contractId)
    .all<{
      version_id: string;
      contract_id: string;
      workspace_id: string;
      version_number: number;
      content_fingerprint: string;
      normalized_json: string;
      source_commit_sha: string | null;
      created_by: string;
      created_at: string;
    }>();

  return {
    contract: {
      contractId: row.contract_id,
      workspaceId: row.workspace_id,
      name: row.name,
      contractType: row.contract_type,
      format: row.format,
      repositoryId: row.repository_id,
      sourcePath: row.source_path,
      ownerIdentity: row.owner_identity,
      approvalStatus: row.approval_status,
      approvedVersionId: row.approved_version_id ?? null,
      policy: JSON.parse(row.policy_json),
      latestVersionId: row.latest_version_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    versions: verRows.results.map((v) => ({
      versionId: v.version_id,
      contractId: v.contract_id,
      workspaceId: v.workspace_id,
      versionNumber: v.version_number,
      contentFingerprint: v.content_fingerprint,
      normalizedSpec: JSON.parse(v.normalized_json),
      sourceCommitSha: v.source_commit_sha,
      createdBy: v.created_by,
      createdAt: v.created_at,
    })),
  };
}

export async function listContracts(
  db: D1Database,
  workspaceId: string,
  repositoryId?: string,
  projectId?: string,
): Promise<EngineeringContractRecord[]> {
  const rows = projectId
    ? repositoryId
      ? await db
          .prepare(
            "SELECT * FROM engineering_contracts WHERE workspace_id=? AND project_id=? AND repository_id=? ORDER BY updated_at DESC",
          )
          .bind(workspaceId, projectId, repositoryId)
          .all()
      : await db
          .prepare(
            "SELECT * FROM engineering_contracts WHERE workspace_id=? AND project_id=? ORDER BY updated_at DESC",
          )
          .bind(workspaceId, projectId)
          .all()
    : repositoryId
      ? await db
          .prepare(
            "SELECT * FROM engineering_contracts WHERE workspace_id=? AND repository_id=? ORDER BY updated_at DESC",
          )
          .bind(workspaceId, repositoryId)
          .all()
      : await db
          .prepare("SELECT * FROM engineering_contracts WHERE workspace_id=? ORDER BY updated_at DESC")
          .bind(workspaceId)
          .all();

  return (rows.results as Array<{
    contract_id: string;
    workspace_id: string;
    name: string;
    contract_type: EngineeringContractRecord["contractType"];
    format: string;
    repository_id: string | null;
    source_path: string | null;
    owner_identity: string | null;
    approval_status: ContractApprovalStatus;
    approved_version_id: string | null;
    policy_json: string;
    latest_version_id: string;
    created_at: string;
    updated_at: string;
  }>).map((row) => ({
    contractId: row.contract_id,
    workspaceId: row.workspace_id,
    name: row.name,
    contractType: row.contract_type,
    format: row.format,
    repositoryId: row.repository_id,
    sourcePath: row.source_path,
    ownerIdentity: row.owner_identity,
    approvalStatus: row.approval_status,
    approvedVersionId: row.approved_version_id ?? null,
    policy: JSON.parse(row.policy_json),
    latestVersionId: row.latest_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function transitionContractApproval(
  db: D1Database,
  workspaceId: string,
  contractId: string,
  actorIdentity: string,
  actorKind: ActorKind,
  input: ContractApprovalTransition,
  projectId?: string,
): Promise<EngineeringContractRecord> {
  if (
    actorKind === "agent" &&
    ["maintainer_confirmed", "approved", "deprecated", "superseded"].includes(input.toStatus)
  ) {
    throw forbidden(
      "AGENT_APPROVAL_FORBIDDEN",
      "An agent cannot promote or deprecate an authoritative engineering contract.",
    );
  }

  const { contract, versions } = await getContract(db, workspaceId, contractId, projectId);
  const versionId = input.versionId ?? contract.latestVersionId;
  if (!versions.some((v) => v.versionId === versionId)) {
    throw badRequest(
      "UNKNOWN_CONTRACT_VERSION",
      `Version ${versionId} does not belong to contract ${contractId}.`,
    );
  }
  const now = nowIso();
  const approvalId = randomId("appr");
  const isApproving = ["approved", "maintainer_confirmed"].includes(input.toStatus);
  const nextApprovedVersionId = isApproving
    ? versionId
    : ["deprecated", "superseded"].includes(input.toStatus)
      ? null
      : (contract.approvedVersionId ?? null);

  await db.batch([
    db
      .prepare(
        `INSERT INTO contract_approvals(
          approval_id, contract_id, version_id, workspace_id, from_status, to_status,
          actor_identity, actor_kind, reason, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        approvalId,
        contractId,
        versionId,
        workspaceId,
        contract.approvalStatus,
        input.toStatus,
        actorIdentity,
        actorKind,
        input.reason,
        now,
      ),
    db
      .prepare(
        "UPDATE engineering_contracts SET approval_status=?, approved_version_id=?, owner_identity=COALESCE(owner_identity, ?), updated_at=? WHERE workspace_id=? AND contract_id=? AND (? IS NULL OR project_id=?)",
      )
      .bind(
        input.toStatus,
        nextApprovedVersionId,
        actorKind === "maintainer" ? actorIdentity : null,
        now,
        workspaceId,
        contractId,
        projectId ?? null,
        projectId ?? null,
      ),
  ]);

  return {
    ...contract,
    approvalStatus: input.toStatus,
    approvedVersionId: nextApprovedVersionId,
    ownerIdentity: contract.ownerIdentity ?? (actorKind === "maintainer" ? actorIdentity : null),
    updatedAt: now,
  };
}

export async function assessRegisteredContractCompatibility(
  db: D1Database,
  workspaceId: string,
  contractId: string,
  options: {
    baseVersionId?: string;
    candidateVersionId?: string;
    candidateSpec?: unknown;
    policy?: Partial<CompatibilityPolicy>;
    projectId?: string;
  },
): Promise<CompatibilityAssessment> {
  const { contract, versions } = await getContract(
    db,
    workspaceId,
    contractId,
    options.projectId,
  );
  const baseVersion = options.baseVersionId
    ? versions.find((v) => v.versionId === options.baseVersionId)
    : versions[0];
  if (!baseVersion) throw notFound("Base contract version not found.");

  const baseRawRow = await db
    .prepare("SELECT raw_spec_json FROM contract_versions WHERE workspace_id=? AND version_id=?")
    .bind(workspaceId, baseVersion.versionId)
    .first<{ raw_spec_json: string }>();
  if (!baseRawRow) throw notFound("Base contract specification not found.");

  let candidateSpec = options.candidateSpec;
  if (options.candidateVersionId) {
    const candRow = await db
      .prepare("SELECT raw_spec_json FROM contract_versions WHERE workspace_id=? AND version_id=?")
      .bind(workspaceId, options.candidateVersionId)
      .first<{ raw_spec_json: string }>();
    if (!candRow) throw notFound("Candidate contract version not found.");
    candidateSpec = JSON.parse(candRow.raw_spec_json);
  }

  if (candidateSpec === undefined) {
    throw badRequest("CANDIDATE_SPEC_REQUIRED", "Provide candidateVersionId or candidateSpec.");
  }

  return assessContractCompatibility(
    contract.contractType,
    JSON.parse(baseRawRow.raw_spec_json),
    candidateSpec,
    { ...contract.policy, ...(options.policy ?? {}) },
  );
}
