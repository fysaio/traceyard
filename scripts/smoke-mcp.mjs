#!/usr/bin/env node
// Starts an installed `traceyard mcp` and checks its local tools and workflow path.
//   node scripts/smoke-mcp.mjs path/to/traceyard
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const bin = process.argv[2];
if (!bin) throw Error("Usage: node scripts/smoke-mcp.mjs <traceyard bin>");
const client = new Client({ name: "traceyard-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.platform === "win32" ? "cmd" : bin,
    args: process.platform === "win32" ? ["/c", bin, "mcp"] : ["mcp"],
    stderr: "inherit",
  }),
);
const { tools } = await client.listTools();
assert.deepEqual(tools.map((tool) => tool.name).sort(), [
  "check",
  "discover",
  "explain",
  "guard",
  "inspect",
  "plan",
  "reproduce",
  "run",
  "verify",
]);
const inspected = await client.callTool({ name: "inspect", arguments: { repo: process.cwd() } });
assert.ok(Array.isArray(inspected.content) && inspected.content.length > 0);
const repo = process.env.GITHUB_WORKSPACE ?? fileURLToPath(new URL("..", import.meta.url));
const planned = await client.callTool({ name: "plan", arguments: { repo } });
assert.equal(planned.structuredContent?.tool, "plan");
assert.ok(planned.structuredContent?.workflow?.workflowId);
const selected = planned.structuredContent.workflow.plan.checks.find(
  (check) => check.decision === "selected" && check.kind === "test" && check.invocation?.runner,
);
assert.ok(selected, "the packaged plan should expose a runnable selected test check");
const executed = await client.callTool({
  name: "run",
  arguments: {
    repo,
    workflowId: planned.structuredContent.workflow.workflowId,
    checkId: selected.id,
  },
});
assert.equal(executed.structuredContent?.tool, "run");
assert.ok(Array.isArray(executed.structuredContent?.runs));
await client.close();
console.log(`MCP server OK: ${tools.length} tools.`);
