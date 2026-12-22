import {
  assurancePolicySchema,
  changeRecordSchema,
  type AssurancePolicy,
  type AuthorizedException,
  type ChangeRecord,
  type ProofObligation,
} from "../../shared/contracts/assurance";
import { changeSetSchema, type ChangeSet } from "../../shared/contracts/impact-analysis";
import { evidenceEnvelopeSchema, type EvidenceEnvelope } from "../../shared/contracts/evidence";
import {
  ASSURANCE_COMPILER_VERSION,
  compileProofObligations,
  DEFAULT_ASSURANCE_POLICY,
  deriveAssuranceOutcome,
  invalidateStaleObligations,
  policyFingerprintFor,
} from "../../packages/core/src/assurance-compiler.mjs";
import { analyzeCrossSystemImpact } from "../../packages/core/src/impact-engine.mjs";
import { evaluateEvidenceForObligation } from "../../packages/core/src/validation-adapters.mjs";
import { assessComposition } from "../../packages/core/src/composition-engine.mjs";
import {
  compositionAssessmentSchema,
  type CompositionAssessment,
  type CompositionCandidate,
} from "../../shared/contracts/composition";
import { getSystemSnapshot } from "./system-graph-service";
import { listContracts, type ActorKind } from "./contract-registry-service";
import type { EngineeringContractRecord } from "../../shared/contracts/contracts-registry";
import { badRequest, conflict, forbidden, notFound } from "../api/errors";
import { randomId, sha256Hex } from "../lib/crypto";
import { nowIso } from "../lib/time";

export async function getRepositoryAssurancePolicy(
  db: D1Database,
  workspaceId: string,
  repositoryId: string,
): Promise<{ policy: AssurancePolicy; policyFingerprint: string; updatedAt: string | null }> {
  const row = await db
    .prepare(
      "SELECT policy_json, policy_fingerprint, updated_at FROM repository_assurance_policies WHERE workspace_id=? AND repository_id=?",
    )
    .bind(workspaceId, repositoryId)
    .first<{ policy_json: string; policy_fingerprint: string; updated_at: string }>();
  if (!row) {
    const policy = assurancePolicySchema.parse(DEFAULT_ASSURANCE_POLICY);
    return { policy, policyFingerprint: policyFingerprintFor(policy), updatedAt: null };
  }
  const policy = assurancePolicySchema.parse(JSON.parse(row.policy_json));
  return { policy, policyFingerprint: row.policy_fingerprint, updatedAt: row.updated_at };
}

export async function setRepositoryAssurancePolicy(
  db: D1Database,
  workspaceId: string,
  repositoryId: string,
  actorIdentity: string,
  actorKind: ActorKind,
  rawPolicy: unknown,
): Promise<{ policy: AssurancePolicy; policyFingerprint: string }> {
  if (actorKind === "agent") {
    throw forbidden(
      "AGENT_POLICY_FORBIDDEN",
      "An agent cannot modify repository assurance policy.",
    );
  }
  const policy = assurancePolicySchema.parse(rawPolicy);
  const fp = policyFingerprintFor(policy);
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO repository_assurance_policies(
        workspace_id, repository_id, policy_version, policy_fingerprint, policy_json, updated_by, updated_at
      ) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id, repository_id) DO UPDATE SET
        policy_version=excluded.policy_version,
        policy_fingerprint=excluded.policy_fingerprint,
        policy_json=excluded.policy_json,
        updated_by=excluded.updated_by,
        updated_at=excluded.updated_at`,
    )
    .bind(workspaceId, repositoryId, policy.version, fp, JSON.stringify(policy), actorIdentity, now)
    .run();
  return { policy, policyFingerprint: fp };
}

export async function createChangeAssessment(
  db: D1Database,
  workspaceId: string,
  actorIdentity: string,
  input: {
    snapshotId?: string;
    changeSet: ChangeSet;
    policyOverride?: Partial<AssurancePolicy>;
    previousAssessmentId?: string;
    projectId?: string;
  },
): Promise<ChangeRecord> {
  const changeSet = changeSetSchema.parse(input.changeSet);
  const snapshot = await getSystemSnapshot(db, workspaceId, input.snapshotId, input.projectId);
  const contracts = await listContracts(db, workspaceId, undefined, input.projectId);
  const storedPolicy = await getRepositoryAssurancePolicy(db, workspaceId, changeSet.repositoryId);
  const policy = assurancePolicySchema.parse({
    ...storedPolicy.policy,
    ...(input.policyOverride ?? {}),
  });
  const policyFingerprint = policyFingerprintFor(policy);
  const now = nowIso();

  const assessmentId = `asmt_${(
    await sha256Hex(
      `${workspaceId}:${changeSet.changeId}:${changeSet.headCommit ?? changeSet.worktreeFingerprint ?? now}:${snapshot.snapshotId}:${policyFingerprint}:${randomId("n")}`,
    )
  ).slice(0, 24)}`;

  const impactResult = analyzeCrossSystemImpact({
    snapshot,
    changeSet,
    contracts,
  });

  const contractFingerprints = new Map<string, string>();
  const contractVersions: ChangeRecord["contractVersions"] = [];
  for (const cid of impactResult.affectedContractIds as string[]) {
    const c = contracts.find((item: EngineeringContractRecord) => item.contractId === cid);
    if (!c) continue;
    const versionId = c.approvedVersionId ?? c.latestVersionId;
    const verRow = await db
      .prepare(
        "SELECT content_fingerprint FROM contract_versions WHERE workspace_id=? AND version_id=?",
      )
      .bind(workspaceId, versionId)
      .first<{ content_fingerprint: string }>();
    if (!verRow) continue;
    contractFingerprints.set(c.contractId, verRow.content_fingerprint);
    contractVersions.push({
      contractId: c.contractId,
      versionId,
      contentFingerprint: verRow.content_fingerprint,
    });
  }

  const enrichedContracts = contracts.map((c) => ({
    ...c,
    contentFingerprint: contractFingerprints.get(c.contractId) ?? null,
  }));

  const obligations = compileProofObligations({
    assessmentId,
    impactResult,
    contracts: enrichedContracts,
    policy,
    candidateCommit: changeSet.headCommit ?? null,
    worktreeFingerprint: changeSet.worktreeFingerprint ?? null,
  });

  const outcome = deriveAssuranceOutcome(obligations, [], policy, now);

  const record: ChangeRecord = changeRecordSchema.parse({
    schemaVersion: 1,
    assessmentId,
    workspaceId,
    repositoryId: changeSet.repositoryId,
    changeSet,
    snapshotId: snapshot.snapshotId,
    contractVersions,
    policy,
    policyFingerprint,
    compilerVersion: ASSURANCE_COMPILER_VERSION,
    adapterVersions: {},
    obligations,
    evidence: [],
    unknowns: impactResult.coverage,
    exceptions: [],
    outcome,
    supersededByAssessmentId: null,
    createdAt: now,
    updatedAt: now,
  });

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO change_records(
          assessment_id, workspace_id, project_id, repository_id, candidate_commit, worktree_fingerprint,
          snapshot_id, policy_fingerprint, compiler_version, outcome, superseded_by_assessment_id,
          record_json, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        assessmentId,
        workspaceId,
        input.projectId ?? null,
        changeSet.repositoryId,
        changeSet.headCommit ?? null,
        changeSet.worktreeFingerprint ?? null,
        snapshot.snapshotId,
        policyFingerprint,
        ASSURANCE_COMPILER_VERSION,
        outcome,
        null,
        JSON.stringify(record),
        now,
        now,
      ),
    ...obligations.map((obl) =>
      db
        .prepare(
          `INSERT INTO proof_obligations(
            obligation_id, assessment_id, workspace_id, status, validation_type, requirement_ref, obligation_json
          ) VALUES(?,?,?,?,?,?,?)`,
        )
        .bind(
          obl.obligationId,
          assessmentId,
          workspaceId,
          obl.status,
          obl.validationType,
          obl.requirementRef,
          JSON.stringify(obl),
        ),
    ),
    db
      .prepare(
        `INSERT INTO assessment_decision_history(
          decision_id, workspace_id, assessment_id, outcome, trigger_type, actor,
          policy_fingerprint, snapshot_id, reason, obligation_summary_json, recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("dec"),
        workspaceId,
        assessmentId,
        outcome,
        "ASSESSMENT_CREATED",
        actorIdentity,
        policyFingerprint,
        snapshot.snapshotId,
        `Compiled ${obligations.length} proof obligation(s).`,
        JSON.stringify(obligations.map((o) => ({ id: o.obligationId, status: o.status }))),
        now,
      ),
    db
      .prepare(
        `INSERT INTO assessment_events(
          event_id, workspace_id, assessment_id, event_type, actor, details_json, created_at
        ) VALUES(?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("evt"),
        workspaceId,
        assessmentId,
        "ASSESSMENT_CREATED",
        actorIdentity,
        JSON.stringify({ outcome, obligationCount: obligations.length }),
        now,
      ),
  ];

  if (input.previousAssessmentId) {
    statements.push(
      db
        .prepare(
          "UPDATE change_records SET superseded_by_assessment_id=?, updated_at=? WHERE workspace_id=? AND assessment_id=?",
        )
        .bind(assessmentId, now, workspaceId, input.previousAssessmentId),
    );
  }

  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }

  return record;
}

export async function getChangeRecord(
  db: D1Database,
  workspaceId: string,
  assessmentId: string,
  projectId?: string,
): Promise<ChangeRecord> {
  const row = projectId
    ? await db
        .prepare(
          "SELECT record_json, superseded_by_assessment_id FROM change_records WHERE workspace_id=? AND assessment_id=? AND project_id=?",
        )
        .bind(workspaceId, assessmentId, projectId)
        .first<{ record_json: string; superseded_by_assessment_id: string | null }>()
    : await db
        .prepare(
          "SELECT record_json, superseded_by_assessment_id FROM change_records WHERE workspace_id=? AND assessment_id=?",
        )
        .bind(workspaceId, assessmentId)
        .first<{ record_json: string; superseded_by_assessment_id: string | null }>();
  if (!row) throw notFound("Change record not found.");
  const parsed = JSON.parse(row.record_json) as ChangeRecord;
  // Dynamically re-derive outcome against current time so expired exceptions stop waiving immediately.
  const effectiveOutcome = deriveAssuranceOutcome(
    parsed.obligations,
    parsed.exceptions,
    parsed.policy,
    nowIso(),
  );
  return {
    ...parsed,
    outcome: effectiveOutcome,
    supersededByAssessmentId: row.superseded_by_assessment_id,
  };
}

export async function checkAndInvalidateStaleAssessment(
  db: D1Database,
  workspaceId: string,
  record: ChangeRecord,
  actorIdentity = "system",
  projectId?: string,
): Promise<{ record: ChangeRecord; becameStale: boolean; staleReasons: string[] }> {
  let effectiveProjectId = projectId;
  if (!effectiveProjectId) {
    const row = await db
      .prepare("SELECT project_id FROM change_records WHERE workspace_id=? AND assessment_id=?")
      .bind(workspaceId, record.assessmentId)
      .first<{ project_id: string | null }>();
    effectiveProjectId = row?.project_id ?? undefined;
  }

  const latestSnap = effectiveProjectId
    ? await db
        .prepare(
          "SELECT snapshot_id FROM system_snapshots WHERE workspace_id=? AND project_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .bind(workspaceId, effectiveProjectId)
        .first<{ snapshot_id: string }>()
    : await db
        .prepare(
          "SELECT snapshot_id FROM system_snapshots WHERE workspace_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .bind(workspaceId)
        .first<{ snapshot_id: string }>();

  const currentContracts = await listContracts(db, workspaceId, undefined, effectiveProjectId);
  const currentContractVersions: Record<string, string> = {};
  for (const c of currentContracts) {
    currentContractVersions[c.contractId] = c.approvedVersionId ?? c.latestVersionId;
  }
  const storedPolicy = await getRepositoryAssurancePolicy(db, workspaceId, record.repositoryId);
  const policyChangedAfterCreation =
    Boolean(storedPolicy.updatedAt && storedPolicy.updatedAt > record.createdAt) &&
    storedPolicy.policyFingerprint !== record.policyFingerprint;
  const currentPolicyFp = policyChangedAfterCreation
    ? storedPolicy.policyFingerprint
    : record.policyFingerprint;

  const checked = invalidateStaleObligations(record.obligations, {
    snapshotId: latestSnap?.snapshot_id ?? record.snapshotId,
    policyFingerprint: currentPolicyFp,
    candidateCommit: record.changeSet.headCommit ?? null,
    worktreeFingerprint: record.changeSet.worktreeFingerprint ?? null,
    contractVersions: currentContractVersions,
  });

  const staleReasons: string[] = [];
  let becameStale = false;
  for (let i = 0; i < checked.length; i++) {
    if (checked[i]!.status === "STALE" && record.obligations[i]!.status !== "STALE") {
      becameStale = true;
      if (checked[i]!.limitation) staleReasons.push(checked[i]!.limitation!);
    }
  }

  if (!becameStale) {
    return { record, becameStale: false, staleReasons: [] };
  }

  const now = nowIso();
  const nextOutcome = deriveAssuranceOutcome(checked, record.exceptions, record.policy, now);
  const nextRecord: ChangeRecord = {
    ...record,
    obligations: checked,
    outcome: nextOutcome,
    updatedAt: now,
  };

  await db.batch([
    ...checked.map((obl) =>
      db
        .prepare(
          "UPDATE proof_obligations SET status=?, obligation_json=? WHERE workspace_id=? AND assessment_id=? AND obligation_id=?",
        )
        .bind(obl.status, JSON.stringify(obl), workspaceId, record.assessmentId, obl.obligationId),
    ),
    db
      .prepare(
        "UPDATE change_records SET outcome=?, record_json=?, updated_at=? WHERE workspace_id=? AND assessment_id=?",
      )
      .bind(nextOutcome, JSON.stringify(nextRecord), now, workspaceId, record.assessmentId),
    db
      .prepare(
        `INSERT INTO assessment_decision_history(
          decision_id, workspace_id, assessment_id, outcome, trigger_type, actor,
          policy_fingerprint, snapshot_id, reason, obligation_summary_json, recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("dec"),
        workspaceId,
        record.assessmentId,
        nextOutcome,
        "STALE_INVALIDATED",
        actorIdentity,
        record.policyFingerprint,
        record.snapshotId,
        staleReasons.join(" ") || "Inputs changed since assessment.",
        JSON.stringify(checked.map((o) => ({ id: o.obligationId, status: o.status }))),
        now,
      ),
  ]);

  return { record: nextRecord, becameStale: true, staleReasons };
}

export async function listChangeRecords(
  db: D1Database,
  workspaceId: string,
  repositoryId?: string,
): Promise<ChangeRecord[]> {
  const rows = repositoryId
    ? await db
        .prepare(
          "SELECT record_json, superseded_by_assessment_id FROM change_records WHERE workspace_id=? AND repository_id=? ORDER BY created_at DESC LIMIT 50",
        )
        .bind(workspaceId, repositoryId)
        .all()
    : await db
        .prepare(
          "SELECT record_json, superseded_by_assessment_id FROM change_records WHERE workspace_id=? ORDER BY created_at DESC LIMIT 50",
        )
        .bind(workspaceId)
        .all();

  return (rows.results as Array<{ record_json: string; superseded_by_assessment_id: string | null }>).map(
    (r) => ({
      ...(JSON.parse(r.record_json) as ChangeRecord),
      supersededByAssessmentId: r.superseded_by_assessment_id,
    }),
  );
}

export async function submitEvidenceToAssessment(
  db: D1Database,
  workspaceId: string,
  assessmentId: string,
  actorIdentity: string,
  rawEvidence: unknown,
  targetObligationId?: string,
  options: { trustedSupervisor?: boolean; projectId?: string } = {},
): Promise<{
  record: ChangeRecord;
  evaluations: Array<{ obligationId: string; accepted: boolean; status: string; reason: string }>;
}> {
  const evidence: EvidenceEnvelope = evidenceEnvelopeSchema.parse(rawEvidence);
  if (evidence.source === "HOSTED_ATTESTED" && !options.trustedSupervisor) {
    throw forbidden(
      "ATTESTATION_REQUIRED",
      "HOSTED_ATTESTED evidence can only be submitted by a trusted supervisor.",
    );
  }

  const loaded = await getChangeRecord(db, workspaceId, assessmentId, options.projectId);
  if (loaded.supersededByAssessmentId) {
    throw conflict(
      "ASSESSMENT_SUPERSEDED",
      `Assessment ${assessmentId} was superseded by ${loaded.supersededByAssessmentId}.`,
    );
  }

  const staleCheck = await checkAndInvalidateStaleAssessment(
    db,
    workspaceId,
    loaded,
    actorIdentity,
    options.projectId,
  );
  const record = staleCheck.record;
  const now = nowIso();

  const evaluations: Array<{ obligationId: string; accepted: boolean; status: string; reason: string }> =
    [];
  const updatedObligations: ProofObligation[] = record.obligations.map((obl) => {
    if (targetObligationId && obl.obligationId !== targetObligationId) return obl;
    if (!targetObligationId && obl.validationType === "coverage_completeness") return obl;

    if (obl.status === "STALE") {
      const staleEval = {
        obligationId: obl.obligationId,
        accepted: false,
        status: "STALE",
        reason: obl.limitation ?? "Obligation is stale due to changed inputs.",
      };
      evaluations.push(staleEval);
      return obl;
    }

    const evalRes = evaluateEvidenceForObligation({
      obligation: obl,
      evidence,
      policy: record.policy,
      now,
    });
    evaluations.push(evalRes);
    if (!evalRes.accepted && evalRes.status === "INSUFFICIENT_EVIDENCE") {
      return {
        ...obl,
        status: obl.status === "SATISFIED" ? obl.status : evalRes.status,
        limitation: evalRes.reason,
      };
    }
    return {
      ...obl,
      status: evalRes.status,
      evidenceRefs: [...new Set([...obl.evidenceRefs, evidence.evidenceId])],
      limitation: evalRes.status === "SATISFIED" ? null : evalRes.reason,
    };
  });

  const nextEvidence = [
    ...record.evidence.filter((e) => e.evidenceId !== evidence.evidenceId),
    evidence,
  ];
  const nextOutcome = deriveAssuranceOutcome(
    updatedObligations,
    record.exceptions,
    record.policy,
    now,
  );
  const nextRecord: ChangeRecord = {
    ...record,
    obligations: updatedObligations,
    evidence: nextEvidence,
    outcome: nextOutcome,
    updatedAt: now,
  };

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO assurance_evidence(
          evidence_id, assessment_id, workspace_id, source, state, claim,
          commit_sha, worktree_fingerprint, policy_fingerprint, envelope_json, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(workspace_id, assessment_id, evidence_id) DO NOTHING`,
      )
      .bind(
        evidence.evidenceId,
        assessmentId,
        workspaceId,
        evidence.source,
        evidence.state,
        evidence.claim,
        evidence.revision.commit,
        evidence.revision.worktreeFingerprint,
        evidence.revision.policyFingerprint,
        JSON.stringify(evidence),
        now,
      ),
    ...evaluations.map((ev) =>
      db
        .prepare(
          `INSERT INTO assessment_evidence_history(
            entry_id, workspace_id, assessment_id, evidence_id, obligation_id,
            accepted, resulting_status, reason, source, commit_sha,
            policy_fingerprint, actor, envelope_json, recorded_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          randomId("evh"),
          workspaceId,
          assessmentId,
          evidence.evidenceId,
          ev.obligationId,
          ev.accepted ? 1 : 0,
          ev.status,
          ev.reason,
          evidence.source,
          evidence.revision.commit,
          evidence.revision.policyFingerprint,
          actorIdentity,
          JSON.stringify(evidence),
          now,
        ),
    ),
    ...updatedObligations.map((obl) =>
      db
        .prepare(
          "UPDATE proof_obligations SET status=?, obligation_json=? WHERE workspace_id=? AND assessment_id=? AND obligation_id=?",
        )
        .bind(obl.status, JSON.stringify(obl), workspaceId, assessmentId, obl.obligationId),
    ),
    db
      .prepare(
        "UPDATE change_records SET outcome=?, record_json=?, updated_at=? WHERE workspace_id=? AND assessment_id=?",
      )
      .bind(nextOutcome, JSON.stringify(nextRecord), now, workspaceId, assessmentId),
    db
      .prepare(
        `INSERT INTO assessment_decision_history(
          decision_id, workspace_id, assessment_id, outcome, trigger_type, actor,
          policy_fingerprint, snapshot_id, reason, obligation_summary_json, recorded_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("dec"),
        workspaceId,
        assessmentId,
        nextOutcome,
        "EVIDENCE_SUBMITTED",
        actorIdentity,
        record.policyFingerprint,
        record.snapshotId,
        `Evidence ${evidence.evidenceId} submitted (${evaluations.filter((e) => e.accepted).length}/${evaluations.length} accepted).`,
        JSON.stringify(updatedObligations.map((o) => ({ id: o.obligationId, status: o.status }))),
        now,
      ),
    db
      .prepare(
        `INSERT INTO assessment_events(
          event_id, workspace_id, assessment_id, event_type, actor, details_json, created_at
        ) VALUES(?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("evt"),
        workspaceId,
        assessmentId,
        "EVIDENCE_SUBMITTED",
        actorIdentity,
        JSON.stringify({ evidenceId: evidence.evidenceId, outcome: nextOutcome, evaluations }),
        now,
      ),
  ];

  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }

  return { record: nextRecord, evaluations };
}

export async function grantAuthorizedException(
  db: D1Database,
  workspaceId: string,
  assessmentId: string,
  actorIdentity: string,
  actorKind: ActorKind,
  input: {
    obligationIds: string[];
    reason: string;
    scope: string;
    expiresAt: string;
  },
): Promise<ChangeRecord> {
  if (actorKind === "agent") {
    throw forbidden(
      "AGENT_EXCEPTION_FORBIDDEN",
      "An agent cannot authorize an engineering exception.",
    );
  }
  const record = await getChangeRecord(db, workspaceId, assessmentId);
  if (record.supersededByAssessmentId) {
    throw conflict(
      "ASSESSMENT_SUPERSEDED",
      `Assessment ${assessmentId} was superseded by ${record.supersededByAssessmentId}.`,
    );
  }
  const now = nowIso();
  const expMs = Date.parse(input.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= Date.parse(now)) {
    throw badRequest(
      "EXCEPTION_ALREADY_EXPIRED",
      "Exception expiresAt must be a valid future timestamp.",
    );
  }
  if (!record.policy.allowAuthorizedExceptions) {
    throw forbidden(
      "EXCEPTIONS_DISABLED",
      "Repository policy does not permit authorized exceptions.",
    );
  }
  const validOblIds = new Set(record.obligations.map((o) => o.obligationId));
  for (const id of input.obligationIds) {
    if (!validOblIds.has(id)) {
      throw badRequest("UNKNOWN_OBLIGATION", `Obligation ${id} does not belong to this assessment.`);
    }
  }

  const exc: AuthorizedException = {
    exceptionId: `exc_${(await sha256Hex(`${assessmentId}:${now}:${randomId("x")}`)).slice(0, 24)}`,
    workspaceId,
    assessmentId,
    obligationIds: input.obligationIds,
    authorizedBy: actorIdentity,
    reason: input.reason,
    scope: input.scope,
    policyFingerprint: record.policyFingerprint,
    createdAt: now,
    expiresAt: input.expiresAt,
  };

  const nextExceptions = [...record.exceptions, exc];
  const nextObligations = record.obligations.map((o) =>
    input.obligationIds.includes(o.obligationId)
      ? { ...o, status: "WAIVED_BY_AUTHORIZED_EXCEPTION" as const }
      : o,
  );
  const nextOutcome = deriveAssuranceOutcome(nextObligations, nextExceptions, record.policy, now);
  const nextRecord: ChangeRecord = {
    ...record,
    obligations: nextObligations,
    exceptions: nextExceptions,
    outcome: nextOutcome,
    updatedAt: now,
  };

  await db.batch([
    db
      .prepare(
        `INSERT INTO authorized_exceptions(
          exception_id, workspace_id, assessment_id, authorized_by, reason, scope,
          policy_fingerprint, obligation_ids_json, created_at, expires_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        exc.exceptionId,
        workspaceId,
        assessmentId,
        exc.authorizedBy,
        exc.reason,
        exc.scope,
        exc.policyFingerprint,
        JSON.stringify(exc.obligationIds),
        exc.createdAt,
        exc.expiresAt,
      ),
    db
      .prepare(
        "UPDATE change_records SET outcome=?, record_json=?, updated_at=? WHERE workspace_id=? AND assessment_id=?",
      )
      .bind(nextOutcome, JSON.stringify(nextRecord), now, workspaceId, assessmentId),
    db
      .prepare(
        `INSERT INTO assessment_events(
          event_id, workspace_id, assessment_id, event_type, actor, details_json, created_at
        ) VALUES(?,?,?,?,?,?,?)`,
      )
      .bind(
        randomId("evt"),
        workspaceId,
        assessmentId,
        "EXCEPTION_AUTHORIZED",
        actorIdentity,
        JSON.stringify({ exceptionId: exc.exceptionId, outcome: nextOutcome }),
        now,
      ),
  ]);

  return nextRecord;
}

export async function verifyCombinedChangeRecord(
  db: D1Database,
  workspaceId: string,
  repositoryOrProjectId: string,
  mergeGroupCommit: string,
): Promise<{
  verified: boolean;
  assessmentId: string | null;
  snapshotId: string | null;
  projectId: string | null;
  reason: string;
}> {
  const row = await db
    .prepare(
      `SELECT assessment_id, project_id, superseded_by_assessment_id, record_json
       FROM change_records
       WHERE workspace_id=? AND (project_id=? OR repository_id=?) AND candidate_commit=?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .bind(workspaceId, repositoryOrProjectId, repositoryOrProjectId, mergeGroupCommit)
    .first<{
      assessment_id: string;
      project_id: string | null;
      superseded_by_assessment_id: string | null;
      record_json: string;
    }>();

  if (!row) {
    return {
      verified: false,
      assessmentId: null,
      snapshotId: null,
      projectId: null,
      reason: `No ChangeRecord found for combined commit ${mergeGroupCommit}.`,
    };
  }
  if (row.superseded_by_assessment_id) {
    return {
      verified: false,
      assessmentId: row.assessment_id,
      snapshotId: null,
      projectId: row.project_id,
      reason: `Combined-revision assessment ${row.assessment_id} was superseded by ${row.superseded_by_assessment_id}.`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(row.record_json);
  } catch {
    return {
      verified: false,
      assessmentId: row.assessment_id,
      snapshotId: null,
      projectId: row.project_id,
      reason: "Combined-revision ChangeRecord has malformed JSON.",
    };
  }

  const parsed = changeRecordSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      verified: false,
      assessmentId: row.assessment_id,
      snapshotId: null,
      projectId: row.project_id,
      reason: "Combined-revision ChangeRecord failed schema validation.",
    };
  }

  const record = parsed.data;
  if (
    record.supersededByAssessmentId ||
    record.changeSet.isProvisionalLocal ||
    record.changeSet.headCommit !== mergeGroupCommit
  ) {
    return {
      verified: false,
      assessmentId: record.assessmentId,
      snapshotId: record.snapshotId,
      projectId: row.project_id,
      reason: "Combined-revision ChangeRecord does not match exact non-provisional commit.",
    };
  }
  if (record.obligations.length === 0) {
    return {
      verified: false,
      assessmentId: record.assessmentId,
      snapshotId: record.snapshotId,
      projectId: row.project_id,
      reason: "Combined-revision ChangeRecord has no compiled obligations.",
    };
  }

  // Run stale invalidation against latest snapshot, contracts, and policy
  const staleCheck = await checkAndInvalidateStaleAssessment(
    db,
    workspaceId,
    record,
    "composition_verifier",
    row.project_id ?? undefined,
  );
  if (staleCheck.becameStale || staleCheck.record.obligations.some((o) => o.status === "STALE")) {
    return {
      verified: false,
      assessmentId: record.assessmentId,
      snapshotId: record.snapshotId,
      projectId: row.project_id,
      reason: `Combined-revision assessment is stale: ${staleCheck.staleReasons.join(" ") || "inputs changed."}`,
    };
  }

  // Independently re-evaluate every obligation against attached EvidenceEnvelopes
  const now = nowIso();
  const reEvaluated: ProofObligation[] = staleCheck.record.obligations.map((obl) => {
    const matchingEvidence = staleCheck.record.evidence.find(
      (ev) => ev.binding?.obligationId === obl.obligationId,
    );
    if (!matchingEvidence) {
      return { ...obl, status: "INSUFFICIENT_EVIDENCE" as const };
    }
    const evalRes = evaluateEvidenceForObligation({
      obligation: obl,
      evidence: matchingEvidence,
      policy: staleCheck.record.policy,
      now,
    });
    return { ...obl, status: evalRes.status };
  });

  const reDerivedOutcome = deriveAssuranceOutcome(
    reEvaluated,
    staleCheck.record.exceptions,
    staleCheck.record.policy,
    now,
  );
  if (reDerivedOutcome !== "SATISFIED") {
    return {
      verified: false,
      assessmentId: record.assessmentId,
      snapshotId: record.snapshotId,
      projectId: row.project_id,
      reason: `Combined-revision obligations re-evaluated to ${reDerivedOutcome}.`,
    };
  }

  return {
    verified: true,
    assessmentId: record.assessmentId,
    snapshotId: record.snapshotId,
    projectId: row.project_id,
    reason: "Combined-revision ChangeRecord verified.",
  };
}

export async function assessAndSaveComposition(
  db: D1Database,
  workspaceId: string,
  input: {
    repositoryId: string;
    mergeGroupCommit: string;
    baseCommit?: string | null;
    snapshotId?: string;
    candidates: CompositionCandidate[];
  },
): Promise<CompositionAssessment> {
  const now = nowIso();

  // Resolve projectId strictly within workspaceId
  const projRow = await db
    .prepare(
      `SELECT p.id AS project_id
       FROM projects p
       LEFT JOIN project_repositories r ON r.project_id = p.id
       WHERE p.owner_user_id=? AND (p.id=? OR CAST(r.repository_id AS TEXT)=?)
       LIMIT 1`,
    )
    .bind(workspaceId, input.repositoryId, input.repositoryId)
    .first<{ project_id: string }>();
  const projectId = projRow?.project_id ?? input.repositoryId;

  // Scope contracts strictly to this project
  const contracts = await listContracts(db, workspaceId, undefined, projectId);
  const contractsWithRaw: Array<EngineeringContractRecord & { rawSpec?: unknown }> = [];
  for (const c of contracts) {
    const verId = c.approvedVersionId ?? c.latestVersionId;
    const verRow = await db
      .prepare("SELECT raw_spec_json FROM contract_versions WHERE workspace_id=? AND version_id=?")
      .bind(workspaceId, verId)
      .first<{ raw_spec_json: string }>();
    contractsWithRaw.push({
      ...c,
      ...(verRow ? { rawSpec: JSON.parse(verRow.raw_spec_json) } : {}),
    });
  }

  // Derive authoritative constituent candidates from persisted merge_group_events scoped to this project.
  const mgRow = await db
    .prepare(
      `SELECT m.candidates_json, m.membership_complete
       FROM merge_group_events m
       JOIN project_repositories r ON r.repository_id = m.repository_id
       JOIN projects p ON p.id = r.project_id
       WHERE p.owner_user_id=? AND r.project_id=? AND m.head_sha=?
       ORDER BY m.created_at DESC LIMIT 1`,
    )
    .bind(workspaceId, projectId, input.mergeGroupCommit)
    .first<{ candidates_json: string | null; membership_complete: number }>();

  let effectiveCandidates = input.candidates;
  const incompleteCoverageReasons: string[] = [];

  if (mgRow && mgRow.membership_complete === 1 && mgRow.candidates_json) {
    try {
      const authCandidates = JSON.parse(mgRow.candidates_json) as CompositionCandidate[];
      if (Array.isArray(authCandidates) && authCandidates.length > 0) {
        effectiveCandidates = authCandidates;
      } else {
        incompleteCoverageReasons.push(
          "Authoritative merge-group constituent set is empty.",
        );
      }
    } catch {
      incompleteCoverageReasons.push(
        "Authoritative merge-group constituent set could not be parsed.",
      );
    }
  } else {
    incompleteCoverageReasons.push(
      "Caller-supplied candidates are provisional; complete merge-group membership was not established from a trusted server-side source.",
    );
  }

  const verification = await verifyCombinedChangeRecord(
    db,
    workspaceId,
    projectId,
    input.mergeGroupCommit,
  );

  // Resolve mandatory project-scoped SystemSnapshot
  const targetSnapshotId = input.snapshotId ?? verification.snapshotId ?? undefined;
  let snapshot;
  if (input.snapshotId) {
    // Explicit caller snapshotId must belong to this workspace + project (throws 404 if cross-project)
    snapshot = await getSystemSnapshot(db, workspaceId, input.snapshotId, projectId);
    if (verification.verified && verification.snapshotId && input.snapshotId !== verification.snapshotId) {
      incompleteCoverageReasons.push(
        `Supplied snapshot (${input.snapshotId}) does not match verified ChangeRecord snapshot (${verification.snapshotId}).`,
      );
    }
  } else {
    try {
      snapshot = await getSystemSnapshot(db, workspaceId, targetSnapshotId, projectId);
    } catch {
      snapshot = null;
    }
  }

  if (!snapshot) {
    incompleteCoverageReasons.push(
      "Required project system snapshot is unavailable; graph analysis cannot be skipped.",
    );
  } else if (snapshot.coverage?.truncated) {
    incompleteCoverageReasons.push(
      "Project system snapshot is truncated; complete graph analysis is unavailable.",
    );
  }

  const assessment = compositionAssessmentSchema.parse(
    assessComposition({
      workspaceId,
      repositoryId: projectId,
      mergeGroupCommit: input.mergeGroupCommit,
      baseCommit: input.baseCommit ?? null,
      candidates: effectiveCandidates,
      baseContracts: contractsWithRaw,
      snapshot,
      combinedVerified: verification.verified && incompleteCoverageReasons.length === 0,
      incompleteCoverageReasons,
      createdAt: now,
    }),
  );

  await db
    .prepare(
      `INSERT INTO composition_assessments(
        composition_id, workspace_id, repository_id, merge_group_commit, base_commit, outcome, assessment_json, created_at
      ) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id, composition_id) DO UPDATE SET
        outcome=excluded.outcome,
        assessment_json=excluded.assessment_json`,
    )
    .bind(
      assessment.compositionId,
      workspaceId,
      assessment.repositoryId,
      assessment.mergeGroupCommit,
      assessment.baseCommit ?? null,
      assessment.outcome,
      JSON.stringify(assessment),
      now,
    )
    .run();

  return assessment;
}

export async function getCompositionAssessment(
  db: D1Database,
  workspaceId: string,
  compositionId: string,
): Promise<CompositionAssessment> {
  const row = await db
    .prepare(
      "SELECT assessment_json FROM composition_assessments WHERE workspace_id=? AND composition_id=?",
    )
    .bind(workspaceId, compositionId)
    .first<{ assessment_json: string }>();
  if (!row) throw notFound("Composition assessment not found.");
  return JSON.parse(row.assessment_json) as CompositionAssessment;
}
