# Contributor fixture

This fixture is a small, local-only repair loop for a clean Traceyard checkout. It creates a temporary Git repository containing an npm package and a Vitest test. The first commit is intentionally broken; the repair changes only `sum.js`, leaving the test and package configuration untouched. No GitHub account, hosted repository, secret, Traceyard service, or package publish is required.

## Prerequisites

Use Node.js 22.12.0 or newer, Git, and a clean Traceyard checkout. From the checkout, install dependencies once:

```sh
npm ci
```

## Setup and baseline reproduction

Create the temporary repository. The script refuses to overwrite an existing directory and prints the generated path and exact broken SHA:

```sh
fixture=$(node examples/contributor-fixture/create-fixture.mjs | tee /dev/stderr | sed -n 's/^Fixture: //p')
broken=$(git -C "$fixture" rev-parse HEAD)
cd "$fixture"
npm test
```

The baseline must fail with an expectation that `2 + 3` was `-1`, and `git -C "$fixture" status --short` must remain empty. The test is unchanged and the failure is pinned to `$broken`.

Traceyard can reproduce that exact failure from the checkout (replace `$TRACEYARD` if the command is run elsewhere):

```sh
TRACEYARD=/path/to/traceyard
node "$TRACEYARD/packages/cli/bin/traceyard.mjs" reproduce sum.test.js --at "$broken" --repo "$fixture" --json
```

The result must report `REPRODUCED` for `sum.test.js` at the printed broken SHA.

## Source-only repair and verification

Edit only the implementation, then commit it:

```sh
printf "export const sum = (a, b) => a + b;\n" > sum.js
git add sum.js
git commit -m "repair sum"
candidate=$(git rev-parse HEAD)
npm test
```

The repair run must pass. Verify that the test and package inputs were not changed:

```sh
git diff --name-only "$broken" "$candidate"
# sum.js
git diff --exit-code "$broken" "$candidate" -- sum.test.js package.json
```

Now ask Traceyard to compare the exact two commits and emit the evidence envelope:

```sh
node "$TRACEYARD/packages/cli/bin/traceyard.mjs" verify sum.test.js \
  --before "$broken" --after "$candidate" --repo "$fixture" --json > evidence.json
cat evidence.json
```

The JSON must identify `$broken` and `$candidate`, report `FIXED`, and contain a focused pass rather than a whole-suite or merge-safety claim. Inspect the evidence directly:

```sh
node -e 'const r=require("./evidence.json"); console.log({verdict:r.verdict, before:r.runs?.[0]?.commit, after:r.runs?.[1]?.commit, claim:r.evidenceEnvelope?.claim, scope:r.evidenceEnvelope?.scope})'
```

Expected values are `FIXED`, the two exact SHAs, `FOCUSED_PASS`, and `FOCUSED`. Remove the temporary repository when finished:

```sh
rm -rf "$fixture"
```

## Checkout-only health checks

The fixture itself is local and needs no service. A contributor may also run the supported checkout checks before or after it:

```sh
npm ci
npx vitest run --project unit tests/unit/cli.test.ts tests/unit/cli-mcp.test.ts
npm run dev -- --host 127.0.0.1 > /tmp/traceyard-dev.log 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT
curl --fail http://127.0.0.1:5173/api/health
kill "$server_pid"
trap - EXIT
```

`npm ci` must complete, the CLI/MCP tests must pass, and the health request must return JSON with an `ok` status. These checks do not sign in, connect a repository, publish a package, or test a hosted release.

## What this proves, and what it does not

This synthetic path proves that a clean checkout can create a reproducible failing commit, reproduce the selected test at that SHA, make a source-only repair, and verify the exact candidate while retaining the selected-test evidence. It does not prove the entire Traceyard suite passes, that the change is safe to merge, that hostile code cannot forge every report, or that hosted GitHub execution works. Hosted accounts, repository setup, `/api/health`, and release publication are separate concerns; see [repository setup](../../docs/REPOSITORY_SETUP.md) and [releasing](../../docs/RELEASING.md). The fixture deliberately does not claim to test those hosted paths.
