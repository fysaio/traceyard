# Traceyard Change Assurance — Build Log

Branch: `feat/change-assurance`  
Base commit on `origin/main`: `bdf55cf54e882148e936a080f2927c2043ce4842`

## Stage 0 — Baseline Audit & Architecture Map

### Baseline Verification Results (Clean Checkout)
- `npm run lint`: **PASS** (exit 0; note: must not run concurrently with `test:unit` because `test:unit` creates/deletes `.traceyard-package-*` temp directories).
- `npm run typecheck`: **PASS** (exit 0).
- `npm run test:integration`: **PASS** (17/17 test files, 142/142 tests).
- `npm run test:unit`: **26/33 files passed, 7 failed** (254 passed, 13 failed, 3 skipped out of 270 tests). Pre-existing failures on Windows host (recorded from `steps/9/output.txt`):
  - `tests/unit/agent-runner.test.ts` (2 failed): `runs real project checks and reports SUCCEEDED using the local runner with actual spans`; `runs real project checks and reports FAILED using the local runner with actual spans`
  - `tests/unit/cli-mcp.test.ts` (3 failed): `traceyard mcp > runs the whole loop: reproduce, check, verify, guard`; `traceyard mcp > persists discover, plan, run, inspect and verify without re-entering test identifiers`; `dependency cache > installs a lockfile's dependencies once and reuses them at other commits`
  - `tests/unit/cli-setup.test.ts` (1 failed): `traceyard setup > sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence`
  - `tests/unit/cli.test.ts` (1 failed): `dependencies at an exact commit > links the clone's node_modules when the lockfile matches, and cleanup never deletes them`
  - `tests/unit/local-evidence.test.ts` (2 failed): `working-tree snapshots > hashes generated dependency symlinks without following them`; `working-tree snapshots > preserves unusual names and safely fingerprints dangling links`
  - `tests/unit/request-runner.test.ts` (2 failed): `executes a saved HTTP request against a real application with verdict true`; `executes a saved HTTP request against a real application with verdict false`
  - `tests/unit/telemetry-relay.test.ts` (2 failed): `repository .env.traceyard > supplies only connection settings to a local run`; `repository .env.traceyard > does not override settings already in the environment`
- `npm run build` & `npm run build:managed`: running/verified at baseline.

### Architecture Map: Existing vs. Target

| Target Layer | Existing Foundations (Reuse & Evolve) | Gaps / Missing Capabilities |
|---|---|---|
| 1. System Intelligence | `packages/core/src/repository-index.mjs`, `capabilities.mjs`, `shared/contracts/repository-index.ts`, `capability-profile.ts`, `worker/services/repository-index-service.ts`, `migrations/0017_repository_indexes.sql` | No typed entity/relationship graph, no relationship provenance (`Confirmed`, `Candidate`, `Unknown`, `Unsupported`, `Stale`), no cross-repo workspace graph, no incremental graph updates or graph query API. |
| 2. Engineering Contracts | None (only `requiredCheckPolicyBindingSchema` in `shared/contracts/evidence.ts` and `verification.ts`) | No contract registry, no immutable contract versions, no ownership/approval workflow, no OpenAPI/JSON-Schema/AsyncAPI/Protobuf/GraphQL/SQL adapters, no deterministic semantic compatibility engine. |
| 3. Change & Impact Closure | `packages/core/src/change-planner.mjs`, `shared/contracts/change-aware-plan.ts`, `packages/cli/src/workflow.mjs` | Only local file-import reverse-dependency planning; no contract-to-consumer impact closure, no cross-repo impact, no explicit incomplete/external consumer tracking tied to policy. |
| 4. Assurance Compiler | None | No deterministic obligation derivation, no obligation lifecycle (`PENDING`, `READY`, `RUNNING`, `SATISFIED`, `VIOLATED`, `INSUFFICIENT_EVIDENCE`, `BLOCKED`, `STALE`, `WAIVED_BY_AUTHORIZED_EXCEPTION`), no invalidation on snapshot/contract/policy change. |
| 5. Validation & Evidence | `packages/core/src/evidence.mjs`, `shared/contracts/evidence.ts`, `worker/services/verification-evidence.ts`, `runner/` | Revision-bound evidence envelopes exist (`LOCAL_PROVISIONAL`, `HOSTED_UNATTESTED`, `HOSTED_ATTESTED`), but not yet bound to contract versions, graph snapshots, or proof obligations; no contract validation adapters. |
| 6. Change Records | `worker/services/verification-service.ts`, `investigation-service.ts`, `migrations/0016`, `0018`, `0019`, `0024` | Centered on debugging `investigations` + `verification`; no durable, immutable Change Record assurance case with 4 outcomes (`SATISFIED`, `VIOLATION`, `INSUFFICIENT_EVIDENCE`, `AUTHORIZED_EXCEPTION`) and authorized exceptions. |
| 7. Composition Assurance | None | No `merge_group` webhook handling, no multi-PR/combined-revision assessment, no composition conflict detection. |
| 8. Policy & Enforcement | `migrations/0025_verification_check_policy.sql`, `worker/repositories/github-checks.ts`, `github.ts` | GitHub ruleset reference only; no repository-owned assurance policy governing contract authority, unknowns, evidence trust, exceptions, and GitHub Check status. |
| 9. Agent Interfaces | `packages/cli/src/mcp.mjs`, `main.mjs`, `worker/mcp/server.ts`, `authorization.ts`, `packages/core/src/agent-result.mjs` | Local and hosted MCPs are investigation-centric; need unified, token-budgeted assurance tools (context, graph, contracts, impact, obligations, validation, evidence, proposals) with strict auth separation. |

### Key Architectural Constraints & Security Boundaries
- **Migrations**: `migrations/` has a duplicate `0025_` prefix (`0025_drop_legacy_tables.sql`, `0025_verification_check_policy.sql`). New additive migrations must start at `0026_...sql`.
- **Auth & Identity**: `worker/mcp/authorization.ts` enforces OAuth grants and `mcp_project_permissions` per project. Cross-repository workspace access must strictly respect project/grant authorization boundaries.
- **Evidence Trust**: `HOSTED_ATTESTED` requires a trusted supervisor path; never promote `HOSTED_UNATTESTED` or `LOCAL_PROVISIONAL` without actual boundary enforcement.
- **Determinism**: Zero LLM calls in the assurance decision path.

### Checkpoints
- **Stage 0**: Baseline audited, branch `feat/change-assurance` created, build log initialized.
- **Stage 1**: System intelligence & snapshot foundations implemented (`4288d87`).
- **Stage 2**: Engineering contract registry & OpenAPI compatibility engine implemented (`448c77c`).
- **Stage 3**: Cross-system impact engine implemented (`9655aa4`).
- **Stage 4**: Assurance compiler and proof obligations implemented (`432d9f6`).
- **Stage 5**: Validation adapters and evidence binding implemented (`2559f90`).
- **Stage 6**: Change Record assurance cases implemented (`f9f33fd`).
- **Stage 7**: Composition assurance and merge queue implemented (`5742fd3`).
- **Stage 8**: Repository policy enforcement and GitHub Check mapping implemented (`33786fd`).
- **Stage 9–10**: Agent-native hosted MCP assurance tools & scale baseline implemented (`09f9ed8`).
- **Hardening Pass**:
  - **Obligation-specific evidence binding** (`shared/contracts/evidence.ts`, `packages/core/src/validation-adapters.mjs`): requires `evidence.binding` matching `obligationId`, `snapshotId`, `adapter`, `contractVersionId`, `requiredScope` (`FOCUSED < AFFECTED < REQUIRED < FULL`), `inputFingerprint`, `policyFingerprint`, and `candidateCommit`/`worktreeFingerprint`.
  - **Trust boundary & fail-closed defaults** (`shared/contracts/assurance.ts`, `packages/core/src/assurance-compiler.mjs`, `worker/api/routes/assessments.ts`): default merge policy requires `HOSTED_ATTESTED`, `requireApprovedContractsOnly: true`, `blockOnUnknownConsumers: true`, `blockOnTruncatedIndex: true`, `blockOnUnexaminedSurfaces: true`. Public `/api/assessments/:id/evidence` rejects self-declared `HOSTED_ATTESTED` (`403 ATTESTATION_REQUIRED`).
  - **No false `SATISFIED`**: `deriveAssuranceOutcome([])` returns `INSUFFICIENT_EVIDENCE`; unmapped changed paths and unresolved dependencies emit `INSUFFICIENT_EVIDENCE` coverage gates.
  - **Contract approval/version binding & real fingerprints** (`migrations/0030_assurance_hardening.sql`, `worker/services/contract-registry-service.ts`, `worker/services/change-record-service.ts`): `approved_version_id` tracks the exact approved version; registering a new contract version resets `approval_status` to `declared`/`agent_proposed`; `ChangeRecord.contractVersions` stores real `contract_versions.content_fingerprint` values.
  - **Append-only Change Record history & dynamic exception expiry** (`migrations/0030_assurance_hardening.sql`, `worker/services/change-record-service.ts`): added `assessment_evidence_history` and `assessment_decision_history`; `grantAuthorizedException` rejects past `expiresAt`; `getChangeRecord` re-derives outcome against current time; `submitEvidenceToAssessment` and `publishAssuranceGitHubCheck` run `checkAndInvalidateStaleAssessment` and fail closed on `STALE`.
  - **Project-level MCP isolation** (`worker/mcp/server.ts`, `system-graph-service.ts`, `contract-registry-service.ts`, `change-record-service.ts`): all MCP assurance tools scope reads and writes to `selected.projectId`.
  - **Index-to-snapshot & `merge_group` wiring** (`worker/services/repository-index-service.ts`, `worker/api/routes/repositories.ts`): `completeRepositoryIndex` materializes a project-scoped `SystemSnapshot`; `merge_group` webhooks invoke `assessAndSaveComposition` and record `composition_id`.
  - **Verification**: `tests/integration/assurance-hardening.test.ts` (5/5), all 7 assurance unit test files (29/29), `npm run lint`, `npm run build`, `npm run build:managed`, and `npm run test:integration` (24/24 files, 154/154 tests) all PASS.
- **Hardening Pass 2**:
  - **Snapshot staleness detection** (`worker/services/change-record-service.ts`): `checkAndInvalidateStaleAssessment` now resolves the assessment's `project_id`, queries the latest `SystemSnapshot` for `(workspaceId, projectId)` (no longer comparing against `record.snapshotId`), scopes `listContracts` to `projectId`, preserves the original `record.snapshotId` and `ASSESSMENT_CREATED` history, appends `STALE_INVALIDATED`, and blocks stale evidence submission and `publishAssuranceGitHubCheck`.
  - **Authoritative input & adapter-version binding** (`shared/contracts/assurance.ts`, `shared/contracts/evidence.ts`, `packages/core/src/assurance-compiler.mjs`, `packages/core/src/validation-adapters.mjs`): `expectedEvidence` now always populates `adapterVersion` and `inputFingerprint` (via `obligationInputFingerprintFor`), plus `contractVersionId` and `contractContentFingerprint` for contract obligations. `evaluateEvidenceForObligation` rejects missing bindings or mismatches on `obligationId`, `snapshotId`, `adapter`, `adapterVersion`, `contractVersionId`, `contractContentFingerprint`, `inputFingerprint`, `policyFingerprint`, `requiredScope`, and candidate revision.
  - **Project-scoped contract write isolation** (`worker/services/contract-registry-service.ts`): `registerContract` includes `projectId` in `stableKey` and `WHERE` clauses; `transitionContractApproval` and `assessRegisteredContractCompatibility` enforce `projectId` scoping so cross-project mutations are rejected.
  - **Real merge-group assurance** (`migrations/0031_merge_group_lifecycle.sql`, `worker/services/merge-group-service.ts`, `worker/api/routes/repositories.ts`): `processMergeGroupEvent` fetches constituent PRs and changed files via GitHub API, extracts contract deltas, runs `assessComposition` against the exact `merge_group.head_sha` (requiring combined-revision evidence, never reusing individual PR evidence), publishes a GitHub Check Run against `merge_group.head_sha`, handles `destroyed`/duplicate/out-of-order events, and records explicit lifecycle states (`ASSESSING`, `COMPLETED`, `FAILED`, `BLOCKED`, `CANCELLED`).
  - **Agent evidence workflow via MCP** (`worker/mcp/server.ts`): added `request_validation` tool (`investigations:run` scope, project-scoped) to run deterministic OpenAPI compatibility validation and submit `HOSTED_UNATTESTED` evidence through `submitEvidenceToAssessment`, never manufacturing `HOSTED_ATTESTED`.
  - **Verification (Hardening Pass 2)**:
    - Assurance unit tests (7 files, 29 tests): **29/29 PASS**.
    - Complete unit suite (`npm run test:unit`): **36/40 files passed, 4 failed** (291 passed, 5 failed, 3 skipped / 299 total) — 0 new failures vs. Stage 0 Windows baseline (`26/33 passed, 7 failed`, pre-existing Windows symlink/`pnpm` failures in `local-evidence.test.ts`, `cli-setup.test.ts`, `cli.test.ts`).
    - `npm run lint`: **PASS**.
    - `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `assurance-hardening-pass2.test.ts`): **25/25 files, 158/158 tests PASS**.
- **Hardening Pass 3**:
  - **Removed caller-controlled `combinedVerified`** (`worker/api/routes/assessments.ts`, `worker/services/change-record-service.ts`): `POST /api/compositions/assess` no longer accepts `combinedVerified`; `assessAndSaveComposition` derives `combinedVerified` exclusively from `verifyCombinedChangeRecord`.
  - **Combined ChangeRecord verification** (`worker/services/change-record-service.ts`): `verifyCombinedChangeRecord` never trusts `change_records.outcome`; it parses `record_json` with `changeRecordSchema`, checks supersession and non-provisional exact commit match, runs `checkAndInvalidateStaleAssessment`, and re-evaluates every obligation against attached `EvidenceEnvelope`s with `evaluateEvidenceForObligation` and `deriveAssuranceOutcome`.
  - **Complete merge-group constituent coverage** (`worker/services/merge-group-service.ts`, `packages/core/src/composition-engine.mjs` + `.d.mts`): never continues with partial PR candidates, verifies constituent `head_sha` when provided, paginates `/pulls/:number/files` (`per_page=100`, up to 30 pages), fails closed on incomplete PR enumeration (100+ PRs) or contract source fetch/parse failures, and passes `incompleteCoverageReasons` to `assessComposition` so conflict-free compositions with incomplete coverage return `INSUFFICIENT_EVIDENCE` and an `action_required` check run.
  - **Verification (Hardening Pass 3)**:
    - Assurance unit tests (7 files, 29 tests): **29/29 PASS**.
    - `npm run lint`: **PASS**.
    - `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `assurance-hardening-pass3.test.ts`): **26/26 files, 161/161 tests PASS**.
    - Complete unit suite (`npm run test:unit`): **36/40 files passed, 4 failed** (291 passed, 5 failed, 3 skipped / 299 total). All 5 failures are pre-existing Windows-host symlink/dependency-cache/pnpm issues (0 regressions in any assurance or backend code):
      1. `tests/unit/cli-mcp.test.ts` > `dependency cache > installs a lockfile's dependencies once and reuses them at other commits`
      2. `tests/unit/cli-setup.test.ts` > `traceyard setup > sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence` (also failed in Stage 0 baseline)
      3. `tests/unit/cli.test.ts` > `dependencies at an exact commit > links the clone's node_modules when the lockfile matches, and cleanup never deletes them`
      4. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > hashes generated dependency symlinks without following them` (also failed in Stage 0 baseline)
      5. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > preserves unusual names and safely fingerprints dangling links` (also failed in Stage 0 baseline)
- **Hardening Pass 4**:
  - **Authoritative composition inputs** (`migrations/0032_authoritative_composition.sql`, `worker/services/change-record-service.ts`): `assessAndSaveComposition` derives constituent candidates from persisted `merge_group_events` (`membership_complete = 1`) when present; otherwise caller-supplied candidates are treated as provisional with `incompleteCoverageReasons` and can never produce `SATISFIED`.
  - **Real GitHub `merge_group` schema & commit-coverage verification** (`worker/services/merge-group-service.ts`): removed reliance on synthetic `constituent_pulls` and `head_ref` fallback; requires `base_sha`, verifies `/compare/{base_sha}...{head_sha}` is non-truncated, enumerates `/commits/{head_sha}/pulls`, fetches `/pulls/{number}/commits`, and fails closed if associated PRs are empty, partial, or leave any non-merge commit in the range unaccounted for. Persists `candidates_json` and `membership_complete`.
  - **Contract-version invalidation test** (`tests/integration/assurance-hardening-pass4.test.ts`): verifies a genuinely `SATISFIED` combined `ChangeRecord` is invalidated (`verified: false`, `stale`) when a new version of an affected contract is registered and approved.
  - **Verification (Hardening Pass 4)**:
    - `npm run lint`: **PASS**.
    - `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `assurance-hardening-pass4.test.ts`): **27/27 files, 164/164 tests PASS**.
    - Complete unit suite (`npm run test:unit`): **33/40 files passed, 7 failed** (287 passed, 9 failed, 3 skipped / 299 total). Every one of the 9 failing tests is a strict subset of the Stage 0 baseline (`bdf55cf5`) failures on this same Windows host (0 new regressions):
      1. `tests/unit/agent-runner.test.ts` > `runs real project checks and reports FAILED using the local runner with actual spans` *(in Stage 0 baseline)*
      2. `tests/unit/cli-mcp.test.ts` > `traceyard mcp > persists discover, plan, run, inspect and verify without re-entering test identifiers` *(in Stage 0 baseline)*
      3. `tests/unit/cli-mcp.test.ts` > `dependency cache > installs a lockfile's dependencies once and reuses them at other commits` *(in Stage 0 baseline)*
      4. `tests/unit/cli-setup.test.ts` > `traceyard setup > sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence` *(in Stage 0 baseline)*
      5. `tests/unit/cli.test.ts` > `dependencies at an exact commit > links the clone's node_modules when the lockfile matches, and cleanup never deletes them` *(in Stage 0 baseline)*
      6. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > hashes generated dependency symlinks without following them` *(in Stage 0 baseline)*
      7. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > preserves unusual names and safely fingerprints dangling links` *(in Stage 0 baseline)*
      8. `tests/unit/request-runner.test.ts` > `executes a saved HTTP request against a real application with verdict false` *(in Stage 0 baseline)*
      9. `tests/unit/telemetry-relay.test.ts` > `repository .env.traceyard > does not override settings already in the environment` *(in Stage 0 baseline)*
    - Browser/E2E (`npm run test:e2e`, `playwright.investigations.config.ts`): **Not run**.
- **Hardening Pass 5**:
  - **Exact merge-group revision pinning** (`worker/services/merge-group-service.ts`): verifies `pr.head.sha` is present in `rangeCommitSet` (`base_sha...head_sha`). If a PR advanced after merge-group creation (even while retaining queued commits in its history), fails closed (`INSUFFICIENT_EVIDENCE`, `BLOCKED`, `membershipComplete: false`, `action_required`) without fetching files/contracts from the newer PR head.
  - **Mandatory project-scoped graph snapshot** (`worker/services/change-record-service.ts`, `worker/services/merge-group-service.ts`): `assessAndSaveComposition` resolves `projectId` strictly within `workspaceId`, scopes `listContracts` (with `rawSpec`) and `merge_group_events` lookups to `(workspaceId, projectId)`, rejects cross-project `snapshotId` (`404`), defaults to `verification.snapshotId` or latest project snapshot when `snapshotId` is omitted, and fails closed (`INSUFFICIENT_EVIDENCE`) if the snapshot is missing or truncated.
  - **Verification (Hardening Pass 5)**:
    - `npm run lint`: **PASS**.
    - `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `assurance-hardening-pass5.test.ts`): **28/28 files, 166/166 tests PASS**.
    - Complete unit suite (`npm run test:unit`): **36/40 files passed, 4 failed** (291 passed, 5 failed, 3 skipped / 299 total). All 5 failing tests are a strict subset of the Stage 0 baseline (`bdf55cf5`, 13 failed across 7 files) on this same Windows host (0 new regressions):
      1. `tests/unit/cli-mcp.test.ts` > `dependency cache > installs a lockfile's dependencies once and reuses them at other commits` *(in Stage 0 baseline)*
      2. `tests/unit/cli-setup.test.ts` > `traceyard setup > sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence` *(in Stage 0 baseline)*
      3. `tests/unit/cli.test.ts` > `dependencies at an exact commit > links the clone's node_modules when the lockfile matches, and cleanup never deletes them` *(in Stage 0 baseline)*
      4. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > hashes generated dependency symlinks without following them` *(in Stage 0 baseline)*
      5. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > preserves unusual names and safely fingerprints dangling links` *(in Stage 0 baseline)*
    - Browser/E2E (`npm run test:e2e`, `playwright.investigations.config.ts`): **Not run**.
- **Aggregate-First Composition Assurance Refactor**:
  - **Architectural Decision**: Replaced PR-centric `merge_group` composition with aggregate-first assurance. The exact Git tree diff (`base_sha` → `head_sha`) is the authoritative input to assurance; individual PR enumeration is optional attribution metadata only and never gates an otherwise complete aggregate assessment.
  - **Removed from Critical Path**: Removed `membership_complete = 1`, constituent PR enumeration, per-PR file pagination, per-PR head SHA discovery, and caller-supplied `candidates_json` subsets from the authoritative assurance decision. Existing `candidates_json` and `membership_complete` columns are retained for backward compatibility.
  - **Authoritative Aggregate Git-Tree Diff (`worker/services/git-tree-diff-service.ts`)**: Implemented `fetchAggregateTreeDiff(fetcher, repository, baseSha, headSha)` and `fetchImmutableGitBlob(fetcher, repository, blobSha)`:
    - Resolves `baseSha` and `headSha` commit objects and extracts exact `tree.sha` values.
    - Requests recursive trees (`?recursive=1`) and falls back to non-recursive subtree enumeration when `truncated: true`, failing closed on truncated subtrees, missing/inconsistent objects, or request/depth/entry/byte/duration budget exhaustion.
    - Compares complete manifests by path, object type, file mode, and SHA, producing normalized paths (`repositoryPathSchema`) and a deterministic SHA-256 `diffFingerprint`.
    - Classifies symlinks, submodules, executable mode changes, binary files, and Git LFS pointers explicitly, recording coverage limitations rather than misinterpreting them as source files.
  - **Immutable Contract Delta Derivation (`worker/services/merge-group-service.ts`)**: Derives contract deltas by reading base and head revisions by immutable blob SHA (`fetchImmutableGitBlob`), verifying blob identity, handling added/modified/deleted/unambiguously-renamed contracts, and flagging unregistered contract-like paths as coverage limitations.
  - **Aggregate ChangeSet Composition (`packages/core/src/composition-engine.mjs`, `shared/contracts/composition.ts`)**: `assessComposition` evaluates a single aggregate `ChangeSet` against the mandatory project-scoped `SystemSnapshot` and base/head contract deltas, removing the pairwise `candidates.length > 1` loop and same-path false-conflict assumption while keeping unsupported migration surfaces fail-closed.
  - **Cryptographic Change Record Binding (`migrations/0033_aggregate_merge_group.sql`, `worker/services/change-record-service.ts`, `shared/contracts/assurance.ts`)**: `ChangeRecord.aggregateBinding` binds assessments to `baseSha`, `headSha`, `baseTreeSha`, `headTreeSha`, and `diffFingerprint`. `verifyCombinedChangeRecord` validates the persisted aggregate-diff manifest, checks exact `changedPaths` and fingerprint equality, and verifies snapshot, contract, policy, and evidence bindings.
  - **Merge-Group Check Lifecycle (`worker/services/merge-group-service.ts`, `worker/api/routes/assessments.ts`, `worker/mcp/server.ts`)**: `checks_requested` persists the authoritative manifest, creates/resumes an `ASSESSING` aggregate `ChangeRecord`, and publishes an `in_progress` GitHub Check Run on `merge_group.head_sha` while evidence is pending. `submitEvidenceToAssessment` triggers `finalizeMergeGroupAssessment` to update the existing Check Run (`PATCH`) to `success` or `failure`. `destroyed` transitions to `CANCELLED` and blocks late evidence/finalization from reviving the group.
  - **Verification**:
    - `npm run lint`, `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `tests/integration/aggregate-merge-group.test.ts`): **29/29 files, 173/173 tests PASS**.
    - `npm run test:unit`: **36/40 files passed, 4 failed** (291 passed, 5 failed, 3 skipped / 299 total) — 0 new failures vs. Stage 0 Windows baseline (`26/33 passed, 7 failed` across pre-existing Windows symlink/`pnpm`/cache issues).
    - **Remaining Limitations**: Non-OpenAPI contract adapters (`asyncapi`, `protobuf`, `graphql`, `db_schema`, `db_migration`) remain fail-closed (`unsupported_feature`); `HOSTED_ATTESTED` still requires a trusted supervisor path; cross-repository merge orchestration requires a future multi-repo revision-set design.
- **Aggregate-First Acceptance Fixes**:
  - **Compatibility Outcome Handling (`packages/core/src/composition-engine.mjs`)**: Handled actual `compareOpenApiSpecs` outcomes (`compatible`, `incompatible`, `invalid_specification`, `unsupported_feature`) and any unrecognized outcome fail-closed (`VIOLATION` for `incompatible`, `INSUFFICIENT_EVIDENCE` for `invalid_specification`/`unsupported_feature`/unrecognized).
  - **Authorized Exception Lifecycle (`worker/services/change-record-service.ts`, `worker/services/merge-group-service.ts`, `worker/api/routes/assessments.ts`)**: `verifyCombinedChangeRecord` preserves `WAIVED_BY_AUTHORIZED_EXCEPTION` obligations, re-derives against current policy fingerprint and expiry time, and returns `outcome` (`SATISFIED`, `AUTHORIZED_EXCEPTION`, `VIOLATION`, `INSUFFICIENT_EVIDENCE`). `grantAuthorizedException` rejects agents (`403 AGENT_EXCEPTION_FORBIDDEN`) and triggers `finalizeMergeGroupAssessment` to update GitHub Checks (`success` for `AUTHORIZED_EXCEPTION`, `in_progress`/`INSUFFICIENT_EVIDENCE` if expired).
  - **Cancellation & Concurrency (`worker/services/merge-group-service.ts`, `worker/services/change-record-service.ts`)**: `destroyed` updates existing GitHub Check Runs to `completed`/`cancelled` (preserving `CANCELLED` even if GitHub API fails); `submitEvidenceToAssessment` rejects late evidence for `CANCELLED` merge groups (`409 MERGE_GROUP_CANCELLED`); competing finalization vs. `destroyed` checks `UPDATE ... WHERE status != 'CANCELLED'` row changes and reconciles Check Runs back to `cancelled`.
  - **Aggregate Edge Cases & Tree/Blob Integrity (`worker/services/git-tree-diff-service.ts`, `packages/core/src/composition-engine.mjs`)**: Empty aggregate diffs fail closed (`BLOCKED` / `INSUFFICIENT_EVIDENCE` + `action_required` Check Run) without throwing. Enforced consistent `MAX_AGGREGATE_CHANGED_PATHS = 25000` (`BUDGET_EXCEEDED_CHANGED_PATHS`). Required non-empty commit/tree/blob SHA identity checks, recomputed Git blob SHA-1 (`SHA-1("blob <size>\0<bytes>")` -> `BLOB_CONTENT_SHA_MISMATCH`), measured UTF-8 byte lengths via `arrayBuffer()`, enforced `maxDurationMs` through response processing, and added bounded blob request/byte/duration/concurrency budgets (`createBlobFetchBudget`).
  - **Evidence Trust Limitation**: The MCP `request_validation` path emits `HOSTED_UNATTESTED` only and cannot self-attest; a trusted supervisor/reporting integration is still required for automatic merge-group completion under the default `HOSTED_ATTESTED` policy.
  - **Verification**:
    - `npm run lint`, `npm run typecheck`, `npm run build`, `npm run build:managed`: **PASS**.
    - `npm run test:integration` (including `tests/integration/aggregate-merge-group.test.ts`): **29/29 files, 175/175 tests PASS**.
    - `npm run test:unit`: **36/40 files passed, 4 failed** (291 passed, 5 failed, 3 skipped / 299 total). Exact failures (all strict subset of the Stage 0 baseline of 13 failures across 7 files on Windows):
      1. `tests/unit/cli-mcp.test.ts` > `dependency cache > installs a lockfile's dependencies once and reuses them at other commits`
      2. `tests/unit/cli-setup.test.ts` > `traceyard setup > sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence`
      3. `tests/unit/cli.test.ts` > `dependencies at an exact commit > links the clone's node_modules when the lockfile matches, and cleanup never deletes them`
      4. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > hashes generated dependency symlinks without following them`
      5. `tests/unit/local-evidence.test.ts` > `working-tree snapshots > preserves unusual names and safely fingerprints dangling links`

### Known Remaining Items (Future Iterations)
- **Additional contract adapters**: `asyncapi`, `protobuf`, `graphql`, `db_schema`, and `db_migration` adapters currently return `unsupported_feature` (fail-closed) through the extensible adapter registry in `packages/core/src/contract-compatibility.mjs`.
- **Hosted attestation**: `HOSTED_ATTESTED` remains distinct from `HOSTED_UNATTESTED`; a trusted supervisor/reporting path is still required before hosted execution emits `HOSTED_ATTESTED` evidence automatically.
- **Pre-existing Windows baseline failures**: 13 unit tests in 7 pre-existing files (`agent-runner`, `cli-mcp`, `cli-setup`, `cli`, `local-evidence`, `request-runner`, `telemetry-relay`) fail on the Windows host as recorded at Stage 0.
- **Local CLI parity**: local `packages/cli/src/mcp.mjs` retains existing investigation/check tools; wiring the new assurance core modules directly into CLI subcommands is a straightforward follow-up.


- **Final Merge-Group Decision Integrity Correction** (starting commit `3ec16eb`):
  - **Lifecycle eligibility** (`worker/services/merge-group-service.ts`): ordinary evidence finalization now proceeds only for `ASSESSING` events; `FAILED`, `BLOCKED`, `COMPLETED`, and `CANCELLED` events are not revived. The final database transition is conditional on `status='ASSESSING'`.
  - **Persisted composition binding** (`worker/services/merge-group-service.ts`): finalization parses and validates `composition_assessments.assessment_json` against the event’s composition ID, head/base commits, tree SHAs, and aggregate diff fingerprint. Breaking conflicts and coverage limitations cannot produce a successful Check Run. The persisted JSON is updated together with the final composition outcome.
  - **Git-tree identity** (`worker/services/git-tree-diff-service.ts`): recursive tree responses now validate nested subtree SHAs; missing or malformed identities fail closed.
  - **Regression coverage** (`tests/integration/aggregate-merge-group.test.ts`): added missing recursive-root, recursive-nested, and non-recursive tree identity cases, plus terminal-state non-revival coverage.
  - **Verification**:
    - Changed-file ESLint: **PASS**.
    - Aggregate merge-group integration suite: **9/9 tests PASS**.
    - Full integration suite: **29/29 files, 175/175 tests PASS**.
    - `npm run typecheck`, `npm run build`, and `npm run build:managed`: **BLOCKED by pre-existing type errors** in `tests/integration/assurance-hardening.test.ts` and `tests/integration/merge-group.test.ts` (`Env.GITHUB_APP_WEBHOOK_SECRET` is absent from generated `Env`).
    - Full unit suite with one worker: **40/40 files, 299/299 tests PASS**.


- **Finalization Race, OAuth, and Self-hosted Build Correction** (working tree after `e19e9a5`):
  - **Authoritative Check Run reconciliation** (`worker/services/merge-group-service.ts`): when a finalizer loses `UPDATE ... WHERE status='ASSESSING'`, it now rereads the authoritative `merge_group_events` row and maps its persisted `(status, outcome)` to the Check Run (`success` for `COMPLETED/SATISFIED` and `COMPLETED/AUTHORIZED_EXCEPTION`, `failure` for `FAILED/VIOLATION`, `action_required` for `BLOCKED` or `INSUFFICIENT_EVIDENCE`, `cancelled` for `CANCELLED`, and `in_progress` for an assessing row). It no longer blindly publishes cancellation.
  - **Deterministic concurrency regression** (`tests/integration/aggregate-merge-group.test.ts`): two finalizers are held after both Check Run PATCH requests are reached and before either conditional database update continues; exactly one finalizer wins, the event persists `COMPLETED/SATISFIED`, and the final Check Run remains `completed/success` rather than `cancelled`.
  - **OAuth tool visibility** (`tests/acceptance/oauth.spec.ts`): assurance tools remain discoverable before project access so clients can inspect capabilities and receive the browser access URL; the acceptance test now expects the complete 10-tool catalog before and after access. Tool calls still return `PROJECT_ACCESS_REQUIRED` until explicit project permission is granted, preserving scope and project enforcement.
  - **Webhook-secret typing** (`tests/env.d.ts`): added the optional test Env declaration used by integration webhook fixtures. This was proven PR-specific: `origin/main` at `bdf55cf54e882148e936a080f2927c2043ce4842` ran `npm run build` successfully, while PR-only integration references caused the generated-Env errors.
  - **Verification**:
    - Aggregate merge-group integration suite: **9/9 tests PASS**, including the deterministic concurrent-finalization regression.
    - Full `npm test`: **PASS**; integration summary **29/29 files, 175/175 tests PASS**.
    - `npm run typecheck`, `npm run build`, and `npm run build:managed`: **PASS**.
    - Local Docker image build: **not runnable in this sandbox because the Docker CLI is unavailable**; the prior CI failure was at the webhook-secret type errors, now fixed by the test Env declaration.
    - GitHub Actions run `51102403223`: `validate`, browser E2E, packaged runner smoke tests, Windows, and offline replay passed; the two failures were the now-addressed webhook-secret build typing failure in `Self-hosted image and npm package` and the stale three-tool OAuth assertion in `Investigation browser journeys`. A fresh complete workflow rerun is required after pushing this correction and must be inspected before considering merge.


- **Fresh GitHub Actions verification after correction commit `9ddb902`**:
  - Workflow run `51107485313` (`Traceyard checks`): **success**.
  - All seven workflow jobs passed: `validate`, `Browser end-to-end tests`, `Packaged runner smoke tests`, `Self-hosted image and npm package`, `Investigation browser journeys`, `Windows tests and release build`, and `Offline browser replay on historical app builds`.
  - The separate `Authorship` check also passed. PR #139 reports **8 successful checks, 0 failing, 0 pending**, remains open, and was not merged.
