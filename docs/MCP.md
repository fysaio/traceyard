# Connect a coding agent

## One project integration

Run this once from the repository root:

```bash
npx -y traceyard setup
```

Setup installs one portable project integration that coding agents discover from the repository itself:

| Path                                | Purpose                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.agents/skills/traceyard/SKILL.md` | Agent Skill following the open Agent Skills layout. Contains the workflow for system graph, contracts, change assessment, validation, exact-revision evidence, and trust rules. |
| `AGENTS.md`                         | A small managed Traceyard block that directs any agent reading the project instructions to the skill. Existing content in this file is preserved.                               |
| `CLAUDE.md`                         | A managed `@AGENTS.md` import when the file does not already import `AGENTS.md`. Existing content is preserved.                                                                 |

The skill and managed blocks are marked with the Traceyard version and origin, and the skill records a content digest. Re-running `npx -y traceyard setup` updates outdated managed content, is idempotent, and **will not overwrite modified managed files or user-authored text**. If managed content was edited outside setup or conflicts with an existing file, setup stops with `CONFLICT` and leaves the files in place.

Commit the generated project files so teammates and coding agents that load repository instructions get the same guidance. Traceyard does not claim automatic installation into every host. In particular, Perplexity Cloud sessions do not automatically discover or load repository skills or instruction files: load the Traceyard skill manually in Perplexity (from `.agents/skills/traceyard/SKILL.md`) or explicitly ask the agent to read `AGENTS.md` and `.agents/skills/traceyard/SKILL.md`. `npx -y traceyard setup` cannot install repository instructions into Perplexity Cloud. Hosted tools can still be used by connecting `https://traceyard.pilotsaviour229.workers.dev/mcp` as a remote MCP connector with OAuth. Other cloud hosts that do not read repository instruction files need the same manual skill step. No agent-selection wizard is required.

## Local checkout and hosted assurance together

Setup also registers the unified local MCP facade (`npx -y traceyard mcp`) for detected agent installations where supported. That registration is a compatibility path; the project integration and hosted endpoint do not depend on a separate Traceyard product for each agent.

- **Local checkout tools** run against the actual repository checkout, including uncommitted changes, and produce `LOCAL_PROVISIONAL` evidence. Local commands never upload uncommitted source.
- **Hosted tools** run at `<origin>/mcp` against authorized repositories and pushed revisions. They produce `HOSTED_UNATTESTED` evidence unless the service explicitly returns `HOSTED_ATTESTED`.
- **Trust levels stay separate.** Local evidence cannot satisfy hosted requirements, and a hosted failure never causes local work to be represented as hosted verification or approval.

## How unified routing works

`traceyard mcp` acts as a unified MCP facade with a deterministic capability router:

| Capability / Task                                                                                                                       | Execution             | Trust Level         | Requirements                                      |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------- | ------------------------------------------------- |
| `discover`                                                                                                                              | Local + Hosted status | Observational       | Local Git repo (hosted status optional)           |
| `plan`, `run`, `check`                                                                                                                  | Local                 | `LOCAL_PROVISIONAL` | Local working tree; no account required           |
| `reproduce`, `verify` (local), `guard`, `explain`                                                                                       | Local                 | `LOCAL_PROVISIONAL` | Local Git commits; no account required            |
| `inspect` (local `workflowId`, `receiptId`, `ev_*`)                                                                                     | Local                 | `LOCAL_PROVISIONAL` | Local `.traceyard/` artifacts                     |
| `investigate`, `verify` (with `investigationId`), `inspect` (with `investigationId`/`section`)                                          | Hosted (`/mcp`)       | `HOSTED_UNATTESTED` | GitHub OAuth, approved repository, pushed commits |
| `assurance_context`, `query_system_graph`, `get_contracts`, `assess_change`, `get_assessment`, `propose_contract`, `request_validation` | Hosted (`/mcp`)       | `HOSTED_UNATTESTED` | GitHub OAuth, approved repository                 |
| `route`                                                                                                                                 | Local router          | Deterministic       | Evaluates execution target & prerequisites        |

### Isolation and assurance guarantees

- **Local works offline**: Local tools run on your machine without a Traceyard account and are never blocked if hosted authentication is pending or the network is unavailable.
- **No silent uploads**: Uncommitted local changes are never uploaded to hosted Traceyard. Hosted execution (`investigate` with `mode: "execute"|"replay"`, hosted `verify`) requires a pushed commit SHA.
- **No silent downgrades**: Hosted operations never silently fall back to local execution with weaker guarantees, and local `LOCAL_PROVISIONAL` evidence never satisfies `HOSTED_UNATTESTED` or `HOSTED_ATTESTED` requirements.
- **Explicit repository authorization**: Hosted connections use GitHub OAuth with PKCE (`S256`) and require explicit per-repository approval at `/oauth/connections`. Ambiguous Git remotes (for example, fork + upstream) are surfaced explicitly rather than guessed.
- **Contract proposals are not approvals**: `propose_contract` records an `agent_proposed` proposal for maintainer review and cannot self-approve or become authoritative.
- **Secrets stay out of reports**: Never send secret values, tokens, or credentials to hosted tools or logs.

## When hosted access is unavailable

If hosted authentication is not yet completed, the repository is not approved, or the hosted service is unreachable:

- Local tools (`discover`, `plan`, `run`, `reproduce`, `check`, `verify`, `guard`, `explain`, `inspect`) remain immediately usable on the checkout.
- Calling a hosted tool returns a structured `HOSTED_AUTH_REQUIRED`, `PROJECT_ACCESS_REQUIRED`, or service error with the exact next step (`npx -y traceyard setup` or the browser authorization URL).
- The agent must keep local work local, report which hosted check could not run, and never infer hosted success or approval from an unavailable service.

## Stale, modified, or conflicting integration

- A skill or managed block whose recorded origin differs from the configured origin is `OUTDATED`; re-run setup to refresh it.
- A managed file whose digest or markers were changed outside setup is `MODIFIED` or `CONFLICT`; setup, doctor, and uninstall leave it in place rather than overwriting user edits.
- An existing non-Traceyard file at the skill path, malformed Traceyard markers, or duplicate markers are reported as conflicts and never overwritten.
- The skill instructs agents to stop and report the limitation when the integration is stale or conflicting instead of improvising.

## Diagnostics, updating, and removal

```bash
npx -y traceyard doctor        # verify integration, local MCP, legacy state, and hosted status
npx -y traceyard setup         # idempotently install or refresh managed content
npx -y traceyard uninstall     # remove only Traceyard-managed project content and local entries
```

- `setup` also removes legacy global Traceyard instruction blocks left by earlier releases, preserving user-authored text.
- `uninstall` preserves user-authored `AGENTS.md` and `CLAUDE.md` content, removes only Traceyard-owned content and local MCP entries, and revokes stored hosted credentials unless `--keep-auth` is used. If managed files were modified or conflicting, it leaves everything in place.
- `uninstall --legacy-only --keep-auth` removes only legacy global instruction blocks and local MCP entries without touching project files or hosted credentials.
- Manage hosted auth directly: `npx -y traceyard auth status`, `npx -y traceyard auth login`, `npx -y traceyard auth logout`.

## Direct hosted MCP endpoint

Most repositories only need the project setup command. Clients that connect to remote MCP servers directly can use the hosted Streamable HTTP endpoint:

```text
https://traceyard.pilotsaviour229.workers.dev/mcp
```

It uses OAuth (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`), needs no API key, and requests the `investigations:read investigations:run` scopes. The generic client steps are: add the remote MCP server URL, choose OAuth if asked, finish GitHub sign-in, and allow the repository when prompted. Unauthenticated requests receive `401` with resource metadata; repository access is never broadened automatically.

Self-hosted deployments use their own stable HTTPS origin with `/mcp` and the same OAuth discovery rules; localhost development origins remain supported. No port-forwarding setup is required for deployed Traceyard.

[CLI guide](CLI.md) · [Repository setup](REPOSITORY_SETUP.md) · [Interaction replay](REPLAY.md) · [Changelog](../CHANGELOG.md)
