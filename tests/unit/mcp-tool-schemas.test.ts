import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createLocalServer } from "../../packages/cli/src/mcp.mjs";

async function connectLocalMcp(hostedOverrides: Record<string, unknown> = {}) {
  const server = createLocalServer({
    unified: true,
    origin: "https://traceyard.test",
    store: {
      backend: async () => "file-0600" as const,
      get: async () => ({
        origin: "https://traceyard.test",
        clientId: "cli_test",
        accessToken: "tym_test_token",
        refreshToken: null,
        expiresAt: "2099-01-01T00:00:00Z",
        scope: "investigations:read investigations:run",
        updatedAt: "2027-01-01T00:00:00Z",
      }),
      set: async () => ({ backend: "file-0600" as const }),
      delete: async () => {},
      getProjectState: async () => ({
        repositories: {
          "fysaio/traceyard": {
            repository: "fysaio/traceyard",
            projectId: "prj_0123456789abcdef01234567",
            name: "fysaio/traceyard",
            updatedAt: "2027-01-01T00:00:00Z",
          },
        },
      }),
      setRepositoryProject: async () => {},
      clearRepositoryState: async () => {},
    },
    fetcher: async (url, init) => {
      if (String(url).endsWith("/mcp")) {
        if ((init?.method ?? "POST").toUpperCase() === "GET") {
          return new Response(null, { status: 405 });
        }
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        const result =
          body.method === "initialize"
            ? {
                protocolVersion: "2024-11-05",
                capabilities: {},
                serverInfo: { name: "traceyard-hosted", version: "0.1.1" },
              }
            : body.method === "tools/list"
              ? { tools: [{ name: "query_system_graph" }, { name: "assess_change" }] }
              : body.params?.name === "inspect"
                ? {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          status: "READY",
                          authenticated: true,
                          authorizedProjects: [
                            {
                              projectId: "prj_0123456789abcdef01234567",
                              repository: "fysaio/traceyard",
                            },
                          ],
                        }),
                      },
                    ],
                    structuredContent: {
                      status: "READY",
                      authenticated: true,
                      authorizedProjects: [
                        {
                          projectId: "prj_0123456789abcdef01234567",
                          repository: "fysaio/traceyard",
                        },
                      ],
                    },
                  }
                : {
                    content: [{ type: "text", text: JSON.stringify({ status: "OK", ...hostedOverrides }) }],
                    structuredContent: { status: "OK", ...hostedOverrides },
                  };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "schema-audit-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

interface JsonSchemaNode {
  type?: string;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  description?: string;
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
}

describe("MCP tools/list schema discoverability", () => {
  it("exposes complete nested schemas for query_system_graph, assess_change, propose_contract, request_validation, and route", async () => {
    const { client, close } = await connectLocalMcp();
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      const qsg = byName.get("query_system_graph")?.inputSchema as JsonSchemaNode;
      expect(qsg.properties?.query?.type).toBe("object");
      expect(qsg.properties?.query?.additionalProperties).toBe(false);
      expect(qsg.properties?.query?.properties?.entityType?.enum).toContain("service");
      expect(qsg.properties?.query?.properties?.relationshipType?.enum).toContain("IMPORTS");
      expect(qsg.properties?.query?.properties?.state?.enum).toContain("Confirmed");
      expect(qsg.properties?.query?.properties?.direction?.enum).toEqual(["outbound", "inbound", "both"]);
      expect(qsg.properties?.query?.properties?.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 200 });

      const ac = byName.get("assess_change")?.inputSchema as JsonSchemaNode;
      expect(ac.properties?.changeSet?.type).toBe("object");
      expect(ac.properties?.changeSet?.additionalProperties).toBe(false);
      expect(ac.properties?.changeSet?.required).toEqual(["changeId", "repositoryId", "changedPaths"]);
      expect(ac.properties?.changeSet?.properties?.source?.enum).toEqual([
        "git_diff",
        "github_pr",
        "merge_group",
        "local_worktree",
        "manual",
      ]);

      const pc = byName.get("propose_contract")?.inputSchema as JsonSchemaNode;
      expect(pc.required).toEqual(["name", "contractType", "spec"]);
      expect(pc.properties?.contractType?.enum).toContain("openapi");
      expect(pc.properties?.contractType?.enum).toContain("system_invariant");
      expect(pc.properties?.sourcePath).toMatchObject({ type: "string", minLength: 1, maxLength: 240 });
      expect(pc.properties?.spec?.description).toBeTruthy();

      const rv = byName.get("request_validation")?.inputSchema as JsonSchemaNode;
      expect(rv.required).toEqual(["assessmentId", "obligationId"]);
      expect(rv.properties?.candidateSpec?.description).toBeTruthy();

      const rt = byName.get("route")?.inputSchema as JsonSchemaNode;
      expect(rt.properties?.operation?.description).toContain("query_system_graph");
      expect(rt.properties?.operation?.description).toContain("assess_change");
    } finally {
      await close();
    }
  });

  it("accepts valid structured inputs and rejects invalid or unsupported inputs via MCP protocol", async () => {
    const { client, close } = await connectLocalMcp();
    try {
      // Valid query_system_graph
      const validQsg = await client.callTool({
        name: "query_system_graph",
        arguments: {
          projectId: "prj_0123456789abcdef01234567",
          query: { entityType: "service", limit: 10 },
        },
      });
      expect(validQsg.isError, JSON.stringify(validQsg)).not.toBe(true);

      // Invalid query_system_graph (unsupported property `kind`)
      const invalidQsg = await client.callTool({
        name: "query_system_graph",
        arguments: { query: { kind: "entities" } },
      });
      expect(invalidQsg.isError).toBe(true);
      expect(JSON.stringify(invalidQsg.content)).toMatch(/MCP error -32602.*kind/);

      // Valid assess_change
      const validAssess = await client.callTool({
        name: "assess_change",
        arguments: {
          projectId: "prj_0123456789abcdef01234567",
          changeSet: {
            changeId: "chg_1",
            repositoryId: "prj_0123456789abcdef01234567",
            changedPaths: ["src/app.ts"],
          },
        },
      });
      expect(validAssess.isError, JSON.stringify(validAssess)).not.toBe(true);

      // Invalid assess_change (path traversal in changedPaths)
      const invalidAssess = await client.callTool({
        name: "assess_change",
        arguments: {
          changeSet: {
            changeId: "chg_1",
            repositoryId: "prj_1",
            changedPaths: ["../secret.txt"],
          },
        },
      });
      expect(invalidAssess.isError).toBe(true);
      expect(JSON.stringify(invalidAssess.content)).toMatch(/MCP error -32602/);

      // Valid propose_contract
      const validPropose = await client.callTool({
        name: "propose_contract",
        arguments: {
          projectId: "prj_0123456789abcdef01234567",
          name: "Catalog API",
          contractType: "openapi",
          sourcePath: "openapi.json",
          spec: { openapi: "3.0.3" },
        },
      });
      expect(validPropose.isError, JSON.stringify(validPropose)).not.toBe(true);

      // Invalid propose_contract (unknown contractType + invalid sourcePath)
      const invalidContractType = await client.callTool({
        name: "propose_contract",
        arguments: {
          name: "Bad contract",
          contractType: "not_a_real_type",
          spec: {},
        },
      });
      expect(invalidContractType.isError).toBe(true);
      expect(JSON.stringify(invalidContractType.content)).toMatch(/MCP error -32602/);

      const invalidSourcePath = await client.callTool({
        name: "propose_contract",
        arguments: {
          name: "Bad path",
          contractType: "openapi",
          sourcePath: "/absolute/path.json",
          spec: {},
        },
      });
      expect(invalidSourcePath.isError).toBe(true);
      expect(JSON.stringify(invalidSourcePath.content)).toMatch(/MCP error -32602/);

      // Valid request_validation
      const validValidation = await client.callTool({
        name: "request_validation",
        arguments: {
          projectId: "prj_0123456789abcdef01234567",
          assessmentId: `asmt_${"a".repeat(24)}`,
          obligationId: `obl_${"b".repeat(24)}`,
          candidateSpec: { openapi: "3.0.3" },
        },
      });
      expect(validValidation.isError, JSON.stringify(validValidation)).not.toBe(true);

      // Invalid request_validation (malformed assessmentId)
      const invalidValidation = await client.callTool({
        name: "request_validation",
        arguments: {
          assessmentId: "bad_id",
          obligationId: `obl_${"b".repeat(24)}`,
        },
      });
      expect(invalidValidation.isError).toBe(true);
      expect(JSON.stringify(invalidValidation.content)).toMatch(/MCP error -32602/);

      // Valid route call
      const validRoute = await client.callTool({
        name: "route",
        arguments: { operation: "check", workingTree: true },
      });
      expect(validRoute.isError).not.toBe(true);

      // Valid investigate.testPath
      const validInvestigate = await client.callTool({
        name: "investigate",
        arguments: {
          projectId: "prj_0123456789abcdef01234567",
          question: "Check test failure",
          testPath: "tests/unit/app.test.ts",
        },
      });
      expect(validInvestigate.isError, JSON.stringify(validInvestigate)).not.toBe(true);

      // Invalid investigate.testPath (traversal and absolute path)
      const invalidInvestigateTraversal = await client.callTool({
        name: "investigate",
        arguments: {
          question: "Check test failure",
          testPath: "../secret.test.ts",
        },
      });
      expect(invalidInvestigateTraversal.isError).toBe(true);
      expect(JSON.stringify(invalidInvestigateTraversal.content)).toMatch(/MCP error -32602/);

      const invalidInvestigateAbs = await client.callTool({
        name: "investigate",
        arguments: {
          question: "Check test failure",
          testPath: "/abs/test.ts",
        },
      });
      expect(invalidInvestigateAbs.isError).toBe(true);
      expect(JSON.stringify(invalidInvestigateAbs.content)).toMatch(/MCP error -32602/);
    } finally {
      await close();
    }
  });
});
