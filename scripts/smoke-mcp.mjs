#!/usr/bin/env node
// Starts an installed `traceyard mcp` and checks its local tools and workflow path.
//   node scripts/smoke-mcp.mjs path/to/traceyard
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const bin = process.argv[2];
if (!bin) throw Error("Usage: node scripts/smoke-mcp.mjs <traceyard bin>");
const fixture = await mkdtemp(join(tmpdir(), "traceyard-mcp-smoke-"));
const git = (...args) => execFileSync("git", ["-C", fixture, ...args], { encoding: "utf8" }).trim();
await writeFile(
  join(fixture, "package.json"),
  JSON.stringify(
    { name: "traceyard-smoke-fixture", version: "1.0.0", scripts: { test: "vitest run" } },
    null,
    2,
  ) + "\n",
);
await writeFile(
  join(fixture, "package-lock.json"),
  JSON.stringify(
    {
      name: "traceyard-smoke-fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "traceyard-smoke-fixture", version: "1.0.0", scripts: { test: "vitest run" } },
      },
    },
    null,
    2,
  ) + "\n",
);
await writeFile(join(fixture, "value.js"), "export const value = 1;\n");
await writeFile(
  join(fixture, "value.test.js"),
  "import { value } from './value.js';\nvoid value;\n",
);
git("init", "-q");
git("config", "user.name", "Traceyard smoke");
git("config", "user.email", "traceyard-smoke@example.invalid");
git("add", ".");
git("commit", "-qm", "fixture baseline");
const base = git("rev-parse", "HEAD");
await writeFile(join(fixture, "value.js"), "export const value = 2;\n");
const client = new Client({ name: "traceyard-smoke", version: "1.0.0" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.platform === "win32" ? "cmd" : bin,
      args: process.platform === "win32" ? ["/c", bin, "mcp"] : ["mcp"],
      stderr: "inherit",
    }),
  );
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "assess_change",
    "assurance_context",
    "check",
    "discover",
    "explain",
    "get_assessment",
    "get_contracts",
    "guard",
    "inspect",
    "investigate",
    "plan",
    "propose_contract",
    "query_system_graph",
    "reproduce",
    "request_validation",
    "route",
    "run",
    "verify",
  ]);
  const inspected = await client.callTool({ name: "inspect", arguments: { repo: process.cwd() } });
  assert.ok(Array.isArray(inspected.content) && inspected.content.length > 0);
  const planned = await client.callTool({ name: "plan", arguments: { repo: fixture, base } });
  assert.equal(planned.structuredContent?.tool, "plan");
  assert.ok(planned.structuredContent?.workflow?.workflowId);
  const selected = planned.structuredContent.workflow.plan.checks.find(
    (check) => check.decision === "selected" && check.kind === "test" && check.invocation?.runner,
  );
  assert.ok(selected, "the packaged plan should expose a runnable selected test check");
  const executed = await client.callTool({
    name: "run",
    arguments: {
      repo: fixture,
      workflowId: planned.structuredContent.workflow.workflowId,
      checkId: selected.id,
    },
  });
  assert.equal(executed.structuredContent?.tool, "run");
  assert.ok(Array.isArray(executed.structuredContent?.runs));
  await client.close();
  console.log(`MCP server OK: ${tools.length} tools.`);
} finally {
  await rm(fixture, { recursive: true, force: true });
}
