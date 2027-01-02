# TraceYard CLI

Prove a failing test is fixed on your own machine. No TraceYard account or server is required. Test execution is local; dependency installation, optional Git fetching, and the initial package bootstrap can use the network when requested.

```bash
traceyard discover                              # inspect repository capabilities without running code
traceyard plan --base <sha>                      # persist a bounded plan for changed paths
traceyard run <check-id>                         # run one supported selected test from that plan
traceyard inspect --plan <workflow-id>           # review selected/omitted checks and linked evidence
traceyard repro src/cart.test.ts --at 3f2c9e1   # fails at the commit CI tested
traceyard check                                 # run it against your edits, as often as you like
git commit -am "Fix cart rounding"
traceyard verify                                # failed before, passes now, test untouched
traceyard guard                                 # rerun the test; exit 0 if still fixed at HEAD
traceyard receipt                               # Markdown you can paste into the PR
```

Coding agents discover Traceyard through the portable project integration installed by `npx -y traceyard setup` (`.agents/skills/traceyard/SKILL.md`, a managed `AGENTS.md` block, and a `CLAUDE.md` import compatibility shim). They get the unified local and hosted tool surface through `traceyard mcp`; it does not expose CLI-only formatting commands such as `receipt`. See [Coding agents](#coding-agents-mcp).

Released use is `npx traceyard@0.2.0` (or `npx traceyard` when you intentionally want the current latest). From a checkout, after `npm ci` and with Node.js 22.12.0 or newer, use `node packages/cli/bin/traceyard.mjs` for development.

## One-command setup

Run one command from the repository root (or ask your coding agent to run it):

```bash
npx -y traceyard setup
```

`traceyard setup` installs one agent-agnostic project integration and then verifies local and hosted access:

1. **Project integration**: creates `.agents/skills/traceyard/SKILL.md` using the Agent Skills layout, adds a managed block to `AGENTS.md`, and adds a `CLAUDE.md` import shim when that file does not already import `AGENTS.md`. Existing user-authored content is preserved. This is the canonical integration, not a separate setup per agent.
2. **Legacy cleanup and local MCP**: removes legacy Traceyard global instruction blocks left by earlier releases while preserving user content. For detected agent installations (`claude`, `codex`, `antigravity`, `cursor`), setup registers the unified local MCP facade (`npx -y traceyard mcp`) without copying project instructions into global agent files. `--agent <name|all>` is an optional compatibility override for local MCP registration.
3. **Local verification**: boots the local MCP server and verifies tool discovery immediately. Local tools work without an account or network access.
4. **Hosted GitHub OAuth and repository authorization**: unless `--local-only` is passed, initiates a PKCE (`S256`) OAuth flow with dynamic client registration against `https://traceyard.pilotsaviour229.workers.dev` (or `--origin <url>`), opens the browser (or prints the URL with `--no-browser`), and verifies repository authorization for the current GitHub repository. If repository access is not yet approved, setup returns `LOCAL_READY` with the browser URL to approve the repository while keeping all local tools usable.

Setup is idempotent and works in a fresh Git repository. It returns `CONFLICT` (exit 2) and leaves files untouched if existing files at the skill path are not managed by Traceyard, managed markers are malformed, or managed content was modified outside setup. Stale content from a previous Traceyard version or origin is updated.

### `traceyard setup`, `doctor`, `auth`, and `uninstall`

- `traceyard setup [--repo <dir>] [--agent <name|auto|all>] [--local-only] [--no-browser] [--reauth] [--origin <url>] [--timeout <sec>]`: Install or refresh the canonical project integration, register local MCP for detected agents, migrate legacy global Traceyard blocks, and configure hosted GitHub OAuth.
- `traceyard doctor [--repo <dir>] [--origin <url>]`: Verify the project integration (current/outdated/modified/conflicting), stale legacy global instruction blocks, local MCP configurations, local MCP startup, repository remotes, and hosted authentication/project status without modifying files.
- `traceyard auth <status|login|logout> [--origin <url>]`: Inspect hosted authentication and repository authorization status, sign in, or revoke and delete stored credentials.
- `traceyard uninstall [--repo <dir>] [--agent <name|all>] [--keep-auth] [--legacy-only]` (alias `disconnect`): Remove Traceyard-managed project files and local MCP entries while preserving user-authored content and unrelated settings, and revoke stored hosted OAuth credentials unless `--keep-auth` is passed. `--legacy-only` removes only legacy global instruction blocks and local MCP entries without touching project files or hosted credentials. If project files are modified or conflicting, uninstall leaves everything in place.

Credentials are stored in the operating system's secure credential store when available (macOS Keychain via `security`, Linux Secret Service via `secret-tool`) with an atomic `0600` file fallback at `$XDG_CONFIG_HOME/traceyard/credentials.json` (`~/.config/traceyard/credentials.json`). Tokens are never printed to stdout/stderr or exposed to the coding agent.

### `traceyard discover`

`discover` returns a versioned, machine-readable capability profile. It reports the repository root, detected package manager, package/workspace boundaries, scripts, candidate test entry points, supported local adapters, policy-file presence, CI workflow hints, prerequisites, and limitations. The same profile is available through the local MCP `discover` tool.

Discovery is observational. It reads repository metadata and source paths but does not execute repository code, resolve dynamic configuration, or turn static source relationships into runtime proof. Unknown and incomplete areas remain explicit, and an indexed candidate test is not a claim that the full suite is covered.

### `traceyard plan [--base <sha>]`, `traceyard run [check-id]`, and persistent inspection

`plan` compares the selected base with the current repository tree, reuses the existing repository index and capability profile, then saves a bounded change-aware candidate plan. Without `--base`, it uses `HEAD` when the working tree has changes; otherwise it uses `HEAD^` when available. The plan records selected and omitted checks, why each was selected or omitted, prerequisites, estimated cost and latency, and a heuristic confidence score for ranking and disclosure. These numeric scores are not calibrated probabilities. It also records affected and unexamined surfaces and static-analysis limits. An incomplete index or unresolved dependency broadens or limits the plan instead of claiming complete coverage. Static relationships do not prove runtime reachability or architectural coverage.

`run` executes only a selected test-file check with a supported local adapter. If the plan contains exactly one supported test check, its ID can be omitted; otherwise pass a selected `check_<20 hex characters>` ID. Package scripts are inspectable candidates but are not executed by this local workflow. Run checks with unmet prerequisites are blocked. A run uses the current working tree, so its evidence is provisional and bound to the measured worktree fingerprint, not an exact commit; its workflow event also records the plan input fingerprint. Traceyard recomputes repository, revision, index, profile, policy, environment and worktree identity before execution and after the run. If those inputs change or cannot be fingerprinted completely, the plan becomes stale and cannot be run again. Run `plan` to refresh.

Plans and their bounded execution history live under `.traceyard/workflows/`. Traceyard keeps at most 20 workflow records per repository; missing, malformed, or evicted IDs are reported as unavailable rather than silently selecting another plan. `inspect --plan <workflow-id>` pages selected and omitted checks with their decision metadata. It also returns a stable affected-surface page with a total and `nextOffset`; use `--surface-offset <n>` and `--surface-limit <n>` (maximum 20) to continue. MCP `inspect` provides the matching `surfaceOffset`, `surfaceLimit`, and `affectedSurfacePage.nextOffset` fields. Appends are serialized and duplicate evidence deliveries update the existing event rather than adding a second copy. `inspect <evidence-id>` continues to page the full test log in bounded slices; use the workflow ID to inspect its linked execution metadata. With no ID, `inspect` summarizes the latest saved workflow alongside recent runs and receipts. The MCP tools `plan`, `run`, and `inspect` use the same state and semantics, so known repository and plan identifiers persist across tool calls.

Use `verify` after committing to compare the failing baseline with the exact candidate commit. That evidence is bound to commit revisions and inputs and is distinct from provisional working-tree evidence. A workflow event sets `exactPlannedCommit` only when the candidate SHA is the planned HEAD, the saved plan captured a clean and complete worktree, and a fresh identity check still matches the plan's input fingerprint. This label describes revision identity only; it does not widen the test scope or promote local evidence to a trusted hosted result. A focused pass still covers only its selected test; it does not prove the complete suite or merge safety.

## Commands

### `traceyard repro [test] [--at <sha> | --from <actions-url>]`

Runs the test at an exact commit in a throwaway `git worktree`. Your working tree, index and stash are never touched. `--at` defaults to `HEAD`.

`--from` takes a GitHub Actions run or job link. Traceyard reads the job log, finds the commit `actions/checkout` checked out, and picks the failing test file if the log names exactly one. It uses `GITHUB_TOKEN` or `GH_TOKEN` if set, then an authenticated `gh` CLI. Public repositories work without either. If the tested commit isn't in your clone (for example a pull request merge commit), add `--fetch`.

Traceyard remembers the test and commit, so `check` and `verify` can run without arguments afterwards.

With `--from`, test paths in a job log are relative to the folder the runner started in. Traceyard looks for the file at the tested commit, so `tests/test_cart.py` can resolve to `services/api/tests/test_cart.py`. If more than one file could be meant, or a failing file can't be found, it stops and asks you for the path.

### `traceyard check [test]`

Runs the test in your working tree, including uncommitted edits. This is the fast loop for each attempt at a fix. It never writes a receipt, because uncommitted code can't be pinned to a commit.

### `traceyard verify [test] [--before <sha>] [--after <sha>]`

Runs the test at the failing commit (`--before`, default: the last reproduced commit) and at the fix commit (`--after`, default `HEAD`). It compares the files changed between them. The verdict is `FIXED` only when all of these are true:

1. The test failed at `--before`.
2. The same test file passed at `--after`, with at least one passing test and no extra skips.
3. No tests, fixtures, snapshots, mocks, setup files or test runner config changed between the two commits. A change to the test script, the `jest` key in `package.json`, or a config file the script names counts as a runner config change. See [execution trust](EXECUTION_TRUST.md#test-inputs).

Each verify writes a receipt to `.traceyard/receipts/` as JSON and Markdown.

### `traceyard guard [receipt] [--before <sha>]`

A check for scripts, hooks and agents. It takes the newest receipt (or the one you name), and if that receipt is intact, says `FIXED` and its fix commit is exactly `HEAD`, it runs the verification again: the receipt's test at its failing commit and at `HEAD`, ignoring cached results, followed by the same rules `verify` uses. It passes (`FIXED`, exit 0) only when that fresh run is `FIXED`. The receipt is never proof by itself, because anyone who can edit the file can also recompute its digest. A guard therefore takes about as long as a `verify`.

If there is no receipt, commits were added after it, or the rerun does not fix the test, the verdict is `UNVERIFIED` (exit 1). An edited receipt, a `NEEDS_REVIEW` receipt or changed test inputs give `NEEDS_REVIEW` (exit 2). A test that cannot run gives `BLOCKED` (exit 3). Uncommitted changes add a warning, because only `HEAD` is checked.

The receipt's failing commit must be on `HEAD`'s first-parent line (the branch's own commits), otherwise the answer is `NEEDS_REVIEW`. That happens after a rebase, when the failing commit arrived through a merge, or when the failure was reproduced on a pull request merge commit. Check which commit really failed and pass it as `--before <sha>`, which replaces the receipt's value. The MCP `guard` tool has no such override.

A pass covers one test. It says nothing about the rest of the suite or whether the change is safe to merge. The receipt still chooses the test and, without `--before`, which earlier commit counts as failing. Someone who can write commits can break the code in one and restore it in the next, or arrange the history so a made-up commit sits on that line, so test changes made before the failing commit are not seen. A reviewer should check both, and a hook that knows the failing commit should pass `--before`. The rerun happens on your machine, with your installed packages and tools, so it is not protection against someone who controls that environment. Use CI for that.

```bash
# .git/hooks/pre-push
traceyard guard || exit 1
```

### `traceyard explain [evidence] [--failure <n>]`

Explains one failure from a recorded run. The default is the last failing run's first failure. You get the failure message with terminal codes and dependency stack frames removed, the `file:line` it points to, and 13 lines of source around that line at the run's commit, so an agent doesn't have to open the file.

### `traceyard inspect [evidence] [--offset <n>] [--limit <n>] [--plan <id>] [--surface-offset <n>] [--surface-limit <n>]`

Without an ID, `inspect` lists the 8 most recent runs and the 5 most recent receipts. With an evidence ID, it returns one slice of that run's full test log, 3,000 characters by default and at most 4,000. Follow `evidence.nextOffset` to read the next slice. With a receipt ID, it behaves like `receipt`.

### `traceyard receipt [id]`

Prints the newest receipt (or the one with that id) as Markdown. With `--json`, it returns the receipt body. Each receipt carries a SHA-256 digest of its contents. If the file was edited, `receipt` reports `intact: false` and the verdict `INCONCLUSIVE`.

Receipts have trust level `local`: they record what ran on this machine. Signed CI receipts come with the GitHub Action in Phase 3.

## Options

| Option                 | Effect                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| `--case <name>`        | Pytest case to run, such as `TestCart::test_total`.                      |
| `--json`               | Print exactly one JSON object on stdout. Progress messages are silenced. |
| `--log`                | Include the last 4,000 characters of test output.                        |
| `--fetch`              | Let git fetch a commit that isn't in this clone.                         |
| `--install`            | `check` only: install missing dependencies in your working tree.         |
| `--fresh`              | Ignore the cached result for the same commit and test.                   |
| `--timeout <sec>`      | Time limit for one test run. Default 180.                                |
| `--repo <dir>`         | Repository to use. Default: the current directory.                       |
| `--failure <n>`        | `explain` only: which failure to explain. Default 1.                     |
| `--offset <n>`         | `inspect` only: where the log slice starts. Default 0.                   |
| `--limit <n>`          | `inspect` only: slice length in characters, 200 to 4,000. Default 3,000. |
| `--base <sha>`         | `plan` only: base commit for changed-path discovery.                     |
| `--plan <id>`          | `run` or `inspect` only: select a persisted workflow ID.                 |
| `--surface-offset <n>` | `inspect` only: start at this affected-surface index.                    |
| `--surface-limit <n>`  | `inspect` only: affected surfaces per page, up to 20.                    |

## Exit codes

| Code | Verdicts                                         | Meaning                                    |
| ---- | ------------------------------------------------ | ------------------------------------------ |
| 0    | `REPRODUCED`, `PASSED`, `FIXED`, `AVAILABLE`     | The command got the answer it was for.     |
| 1    | `FAILING`, `STILL_FAILING`, `UNVERIFIED`         | The test fails, or the fix isn't proven.   |
| 2    | `NOT_REPRODUCED`, `NEEDS_REVIEW`, `INCONCLUSIVE` | A person needs to look before trusting it. |
| 3    | `BLOCKED`                                        | The test could not run here.               |
| 64   | `ERROR`                                          | The command line was wrong.                |
| 70   |                                                  | A bug in Traceyard. Please report it.      |

## JSON output

With `--json`, every supported command prints exactly one JSON object on stdout; without it, commands print human-readable output. Progress is sent to stderr or suppressed as appropriate in JSON mode. The schema is `cliResultSchema` in [`shared/contracts/cli.ts`](../shared/contracts/cli.ts), and contract tests check every command against it. Fields are only added within `schemaVersion: 1`.

```bash
traceyard verify --json
```

```json
{
  "schemaVersion": 1,
  "command": "verify",
  "verdict": "FIXED",
  "exitCode": 0,
  "summary": "src/sum.test.js failed at c2b9e3e081cb and passes at 48c7902bf4c5, with no test files changed.",
  "next": "Open a pull request and attach the receipt.",
  "test": { "path": "src/sum.test.js", "case": null },
  "runs": [
    {
      "role": "baseline",
      "commit": "c2b9e3e081cb88e2a02f39960433d6b625abf56c",
      "workingTree": false,
      "status": "FAILED",
      "counts": { "passed": 1, "failed": 1, "skipped": 0 },
      "failures": [
        {
          "file": "src/sum.test.js",
          "name": "adds numbers",
          "message": "AssertionError: expected -1 to be 3 // Object.is equality\n    at src/sum.test.js:3:44"
        }
      ],
      "truncated": false,
      "durationMs": 737,
      "cached": true,
      "dependencies": "linked",
      "evidenceId": "ev_c2b9e3e081cb_3fd09b30eb84",
      "message": "1 passed, 1 failed, 0 skipped."
    },
    {
      "role": "candidate",
      "commit": "48c7902bf4c59e0320d0749bcf4553a9bd1c9327",
      "status": "SUCCEEDED",
      "...": "..."
    }
  ],
  "changedTests": [],
  "receipt": {
    "id": "rcpt_20261120084918982_d3a80a",
    "path": ".traceyard/receipts/rcpt_20261120084918982_d3a80a.json",
    "markdownPath": ".traceyard/receipts/rcpt_20261120084918982_d3a80a.md"
  },
  "warnings": []
}
```

- `next` is one sentence telling a person or agent what to do next.
- Output is bounded for agents: up to 5 failures, 600 characters each, with stack frames from `node_modules` removed. Raw output only appears with `--log`. A full result stays well under 1,500 tokens.
- Every run that executed has an `evidenceId`. The full log stays on disk; read it with `inspect <evidenceId>` in bounded slices. Terminal colours, progress bars, repeated lines and absolute paths are removed first.
- `repro`, `check` and `verify` also return `evidenceEnvelope`, the versioned evidence contract in [`shared/contracts/evidence.ts`](../shared/contracts/evidence.ts). It keeps the execution `state` (`COMPLETED`, `FAILED`, `BLOCKED`, `STALE`, ...) separate from the `claim` made about it (`FOCUSED_PASS`, `FAILED`, `INCONCLUSIVE`, ...), and records the exact revision (`commit`, or a `worktreeFingerprint` for `check`), input, policy and environment fingerprints, one entry per rule in `checks`, the `limitations`, and `next`. The claim is always derived from the state and checks, never set by hand.
  - CLI evidence is always `source: "LOCAL_PROVISIONAL"` and `scope: "FOCUSED"`: one selected test on this machine. `FOCUSED_PASS` is not proof that the whole suite passes or that a change is safe to merge.
  - `verify` reaches `FOCUSED_PASS` only for a `FIXED` verdict. Its checks are `reproduces-before`, `passes-after`, `distinct-commits`, `no-new-skips` and `test-inputs-unchanged`, so an `INCONCLUSIVE` claim names the rule that failed.
  - `check` fingerprints the working tree before and after the run. Tracked files and non-ignored untracked regular files are hashed directly; symlinks are hashed by target text without following them, so generated dependency links such as `node_modules` do not crash fingerprinting and relevant link-target changes remain visible. If a tracked file, or an untracked file that existed before, changes while the test runs, the state is `STALE`, the claim is `INCONCLUSIVE` and the verdict is `INCONCLUSIVE` (exit code 2). New untracked files, such as caches a test runner writes, don't count. If a path disappears, races, exceeds the untracked-path limit, or has an unsupported type, the snapshot is incomplete, records an actionable error, and `check` is also `INCONCLUSIVE` (exit code 2); it never silently omits that failure.
  - A passing local test is still only `FOCUSED_PASS`: fingerprint completeness protects the integrity of the selected run, but it is not an independent behavioral oracle and does not establish semantic correctness or detect every hardcoded/deceptive implementation. Use an independent behavioral verifier or hidden tests when that claim is required.
  - Receipts store the envelope inside their digest, which catches accidental edits but is not a signature. `guard` reruns the test and also treats a `FIXED` receipt whose envelope doesn't claim `FOCUSED_PASS` for the same fix commit as `NEEDS_REVIEW`. Receipts written before the envelope existed are still accepted.
- `dependencies` says how packages were made available:
  - `existing`: already installed.
  - `linked`: the commit has the same lockfile as your clone, so your `node_modules` was linked in.
  - `cached`: a previous run installed this exact lockfile, and that copy was reused.
  - `installed`: installed with lifecycle scripts off. For single-package projects the install goes into the dependency cache, so the next commit with the same lockfile reuses it.
  - `none`: the project needs no packages.

## Where things are stored

Everything lives in `.traceyard/` at the repository root. That folder contains its own `.gitignore`, so it never shows up in `git status`.

- `runs/`: one file per run, named by evidence ID. A commit's result never changes, so `repro` and `verify` reuse it; `--fresh` reruns. Working-tree runs from `check` are kept too (the newest 20), so `explain` and `inspect` can read them.
- `receipts/`: verification receipts.
- `last-repro.json`: the test and commit that `check` and `verify` default to.
- `last-evidence.json`: the run `explain` defaults to: the last failing one.

Installed dependencies are cached per user, outside the repository: `~/.cache/traceyard` on Linux, `~/Library/Caches/traceyard` on macOS and `%LOCALAPPDATA%\traceyard\Cache` on Windows. Set `TRACEYARD_CACHE_DIR` to move it. The 5 most recently used dependency sets are kept. Workspaces and `file:` or `link:` dependencies install inside the throwaway checkout instead, because they need the rest of the repository.

## Supported projects

- **Vitest and Jest** through a `test` (or `test:<folder>`) script in the nearest `package.json`. npm, pnpm, Yarn and Bun are detected from `packageManager` or the lockfile, including monorepos.
- **Pytest** files named `test_*.py` or `*_test.py`, with a `requirements.txt` or `requirements-test.txt` beside them. Traceyard uses `TRACEYARD_PYTHON`, then an active virtualenv, then `.venv` or `venv` in the repository, then `python3` on `PATH`. The interpreter needs pytest installed.

## Coding agents (MCP)

`traceyard mcp` serves a unified local and hosted MCP surface over stdio to any MCP client. `npx -y traceyard setup` installs the portable project integration (`.agents/skills/traceyard/SKILL.md`, a managed `AGENTS.md` block, and a `CLAUDE.md` import shim) and registers `npx -y traceyard mcp` for detected agent installations (`claude`, `codex`, `antigravity`, `cursor`). Project instructions are not copied into global agent files; global Traceyard blocks from older releases are migrated away.

- **Local tools** (`discover`, `plan`, `run`, `reproduce`, `check`, `verify`, `guard`, `explain`, `inspect`) run on your machine with no account and produce `LOCAL_PROVISIONAL` evidence.
- **Hosted tools** (`investigate`, `verify` with `investigationId`, `inspect` with `investigationId`/`section`, `assurance_context`, `query_system_graph`, `get_contracts`, `assess_change`, `get_assessment`, `propose_contract`, `request_validation`) route through the deterministic `route` capability router to `https://traceyard.pilotsaviour229.workers.dev/mcp` using GitHub OAuth credentials, producing `HOSTED_UNATTESTED` evidence. See [Connect a coding agent](MCP.md).

| Tool        | Same as              | Use                                                                                        |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------ |
| `discover`  | `traceyard discover` | Inspect local repository capabilities and hosted connection/authorization status.          |
| `plan`      | `traceyard plan`     | Persist a bounded selected/omitted candidate-check plan for changed paths.                 |
| `run`       | `traceyard run`      | Run one supported selected test from a fresh plan; stale plans are rejected.               |
| `reproduce` | `traceyard repro`    | Rerun the failing test at the exact commit, or at the commit a GitHub Actions job used.    |
| `check`     | `traceyard check`    | Run it against the working tree after each fix attempt.                                    |
| `verify`    | `traceyard verify`   | Prove the committed fix locally (writes a receipt) or verify a pushed commit in hosted.    |
| `guard`     | `traceyard guard`    | Before claiming "fixed": reruns the receipt's test; `FIXED` covers that test only.         |
| `explain`   | `traceyard explain`  | The first failure, the line it points to, and the source around it.                        |
| `inspect`   | `traceyard inspect`  | Workflow plans, local runs/receipts, or hosted investigations/verifications/capabilities.  |
| `route`     | —                    | Deterministically check whether an operation runs locally or hosted and its prerequisites. |

Each local tool takes an optional `repo` (absolute path). It defaults to the directory the server started in, or to `--repo`.

For clients that require a manual stdio MCP entry (such as `.vscode/mcp.json`) or checkout development, register `npx -y traceyard mcp` (or `node /path/to/traceyard/packages/cli/bin/traceyard.mjs mcp` after `npm ci` with Node.js 22.12.0+). The committed project files remain the instruction entry point:

```json
{
  "servers": {
    "traceyard": { "type": "stdio", "command": "npx", "args": ["-y", "traceyard", "mcp"] }
  }
}
```

### Token budget

Every tool response is under 1,500 tokens. The tests check this on each call, and `node scripts/bench-cli.mjs` records it in [`docs/benchmarks/cli-agent.json`](benchmarks/cli-agent.json). On the benchmark repository (10 Vitest cases, 7 failing), the full loop costs about 2,400 tokens across eight calls: reproduce, reproduce again, explain, two inspects, check, verify and guard. The largest are `verify` and `guard`, at about 450 tokens each, because `guard` reruns both commits. A repeated `reproduce` at the same commit returns in about 70 ms from the cache.
