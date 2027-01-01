# Connect a coding agent

## Unified one-command setup

```bash
npx -y traceyard setup
```

`npx -y traceyard setup` configures your coding agent automatically with the unified `traceyard` MCP server (`npx -y traceyard mcp`), initiates GitHub OAuth (PKCE `S256`) for hosted capabilities, and verifies both local and hosted connections.

You do not need to configure separate local and hosted MCP servers or manually edit JSON/TOML files.

## How unified routing works

`traceyard mcp` acts as a unified MCP facade with a deterministic capability router:

| Capability / Task | Execution | Trust Level | Requirements |
| --- | --- | --- | --- |
| `discover` | Local + Hosted status | Observational | Local Git repo (hosted status optional) |
| `plan`, `run`, `check` | Local | `LOCAL_PROVISIONAL` | Local working tree; no account required |
| `reproduce`, `verify` (local), `guard`, `explain` | Local | `LOCAL_PROVISIONAL` | Local Git commits; no account required |
| `inspect` (local `workflowId`, `receiptId`, `ev_*`) | Local | `LOCAL_PROVISIONAL` | Local `.traceyard/` artifacts |
| `investigate`, `verify` (with `investigationId`), `inspect` (with `investigationId`/`section`) | Hosted (`/mcp`) | `HOSTED_UNATTESTED` | GitHub OAuth, approved repository, pushed commits |
| `assurance_context`, `query_system_graph`, `get_contracts`, `assess_change`, `get_assessment`, `propose_contract`, `request_validation` | Hosted (`/mcp`) | `HOSTED_UNATTESTED` | GitHub OAuth, approved repository |
| `route` | Local router | Deterministic | Evaluates execution target & prerequisites |

### Isolation and assurance guarantees

- **Local works offline**: Local tools run on your machine without a Traceyard account and are never blocked if hosted authentication is pending or the network is unavailable.
- **No silent uploads**: Uncommitted local changes are never uploaded to hosted Traceyard. Hosted execution (`investigate` with `mode: "execute"|"replay"`, hosted `verify`) requires a pushed commit SHA.
- **No silent downgrades**: Hosted operations never silently fall back to local execution with weaker guarantees, and local `LOCAL_PROVISIONAL` evidence never satisfies `HOSTED_UNATTESTED` or `HOSTED_ATTESTED` requirements.
- **Explicit repository authorization**: Hosted connections use GitHub OAuth with PKCE (`S256`) and require explicit per-repository approval at `/oauth/connections`. Ambiguous Git remotes (for example, fork + upstream) are surfaced explicitly rather than guessed.

## When hosted access is unavailable

If hosted authentication is not yet completed or the repository is not yet approved:

- Local tools (`discover`, `plan`, `run`, `reproduce`, `check`, `verify`, `guard`, `explain`, `inspect`) remain immediately usable.
- Calling a hosted tool returns a structured `HOSTED_AUTH_REQUIRED` or `PROJECT_ACCESS_REQUIRED` response with the exact next step (`npx -y traceyard setup` or the browser authorization URL).

## Diagnostics and disconnecting

- Check configuration, local MCP health, and hosted authorization: `npx -y traceyard doctor`
- Manage hosted auth directly: `npx -y traceyard auth status`, `npx -y traceyard auth login`, `npx -y traceyard auth logout`
- Disconnect and remove Traceyard configuration cleanly (preserving all other MCP servers and user rules): `npx -y traceyard uninstall`

## Direct hosted MCP endpoint (optional)

For browser/cloud clients that connect directly over Streamable HTTP without the local CLI, the hosted server remains available at `https://traceyard.pilotsaviour229.workers.dev/mcp` using Streamable HTTP with OAuth.

[CLI guide](CLI.md) · [Repository setup](REPOSITORY_SETUP.md) · [Interaction replay](REPLAY.md) · [Changelog](../CHANGELOG.md)
