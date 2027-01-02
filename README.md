# TraceYard

Evidence-bound engineering verification infrastructure for coding agents.

Today, TraceYard provides repository capability discovery, focused failure reproduction, evidence inspection, and repair verification through its account-free local CLI/MCP and its separately authorized hosted workflows. Its first proven workflow is rerunning a failing test at its original commit and checking the same test against a fix. Bounded planning and broader change-impact context remain product direction rather than claims that every planned workflow is already shipped.

When an engineering change is consequential, the relevant assertion, checkout SHA, affected surfaces, and rerun often end up in different places. TraceYard keeps repository context and verification evidence together so you and your coding agent can review what was checked, what remains uncertain, and whether the evidence applies to the proposed change.

## 5-minute quickstart

The hosted quickstart uses the [TraceYard hosted instance](https://traceyard.pilotsaviour229.workers.dev/). You need a GitHub repository with a committed lockfile and a direct supported test script such as `"test": "vitest run"`. Hosted setup creates a workflow pull request; repository rules, maintainer review, and GitHub Actions queue time can add time. Self-hosted users should use their own origin and follow [Self-hosting](docs/SELF_HOSTING.md).

1. Open [TraceYard](https://traceyard.pilotsaviour229.workers.dev/), sign in with GitHub, and connect your repository. **See an example** is available without an account.
2. In **Repositories**, choose **Set up** and review the generated `.github/workflows/traceyard.yml`. Choose **Open pull request**, then review and merge that pull request on GitHub. TraceYard does not merge it for you.
3. Return to TraceYard after the workflow is merged and choose **Run checks**. Select the failing test file and the full failing commit SHA, or provide a GitHub Actions job link when TraceYard can identify the checkout.
4. Open the retained assertion and output. Under **Verify a repair**, enter the pushed candidate SHA and review the comparison, changed tests, and fixtures.

If the failure does not reproduce, **Check for flakiness** can run three fresh checkouts at each commit on GitHub Actions. Focused runs support Vitest, Jest, and [Pytest](docs/CI_TEST_EVIDENCE.md#rerun-a-pytest-failure). [Browser journey replay](docs/BROWSER_JOURNEYS.md) compares a user flow on two browser builds.

## Connect a coding agent

From a repository checkout, install the single portable project integration:

```bash
npx -y traceyard setup
```

Setup writes `.agents/skills/traceyard/SKILL.md`, a managed block in `AGENTS.md`, and a minimal `CLAUDE.md` import when needed. It preserves existing instructions, configures local MCP where supported, and starts hosted GitHub authorization. Commit those project files once so agents that load repository instructions find Traceyard from the checkout. Perplexity Cloud does not automatically load repository skills or instruction files into a cloud session: load or attach `.agents/skills/traceyard/SKILL.md` manually in Perplexity, or explicitly ask the agent to read `AGENTS.md` and `.agents/skills/traceyard/SKILL.md`. `traceyard setup` cannot install instructions into Perplexity Cloud. For direct hosted access there, connect `https://traceyard.pilotsaviour229.workers.dev/mcp` as a remote MCP connector. Other hosts that do not load repository instruction files have the same manual step. See [Connect a coding agent](docs/MCP.md) for local/hosted routing, trust boundaries, updating, and removal.

## Run it locally

Released CLI usage is available without installing globally:

```bash
npx traceyard@0.2.0 repro src/cart.test.ts --at <failing-sha>
npx traceyard@0.2.0 check
npx traceyard@0.2.0 verify
npx traceyard@0.2.0 guard
```

The CLI runs tests locally and does not require a TraceYard account or server. Dependency installation, optional Git fetching, and the initial `npx` package bootstrap can use the network. From a source checkout, after `npm ci` and with Node.js 22.12.0 or newer, use `node packages/cli/bin/traceyard.mjs ...` instead. See the [CLI guide](docs/CLI.md) for commands, JSON output, MCP, and exit codes.

## More

[CLI](docs/CLI.md) · [CI test evidence](docs/CI_TEST_EVIDENCE.md) · [Connect a coding agent](docs/MCP.md) · [Repository setup](docs/REPOSITORY_SETUP.md) · [Project experience](docs/PROJECT_EXPERIENCE.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Self-hosting](docs/SELF_HOSTING.md) · [Releases](docs/RELEASING.md) · [MIT license](LICENSE)
