import { describe, expect, it } from "vitest";
import {
  assessContractCompatibility,
  compareOpenApiSpecs,
  normalizeOpenApiSpec,
} from "../../packages/core/src/contract-compatibility.mjs";
import type { CompatibilityFinding } from "../../shared/contracts/contracts-registry";

function makeSpec(overrides: {
  userProps?: Record<string, unknown>;
  userRequired?: string[];
  reqProps?: Record<string, unknown>;
  reqRequired?: string[];
  params?: unknown[];
  responses?: Record<string, unknown>;
  extraPaths?: Record<string, unknown>;
  schemaName?: string;
} = {}) {
  const schemaName = overrides.schemaName ?? "User";
  return {
    openapi: "3.0.3",
    info: { title: "Test API", version: "1.0.0" },
    paths: {
      "/users/{id}": {
        get: {
          operationId: "getUser",
          parameters: overrides.params ?? [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: overrides.responses ?? {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: `#/components/schemas/${schemaName}` },
                },
              },
            },
          },
        },
        post: {
          operationId: "updateUser",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: overrides.reqRequired ?? ["email"],
                  properties: overrides.reqProps ?? {
                    email: { type: "string" },
                    nickname: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Updated",
              content: {
                "application/json": {
                  schema: { $ref: `#/components/schemas/${schemaName}` },
                },
              },
            },
          },
        },
      },
      ...(overrides.extraPaths ?? {}),
    },
    components: {
      schemas: {
        [schemaName]: {
          type: "object",
          required: overrides.userRequired ?? ["id", "email"],
          properties: overrides.userProps ?? {
            id: { type: "string" },
            email: { type: "string" },
            role: { type: "string", enum: ["admin", "member"] },
          },
        },
      },
    },
  };
}

describe("OpenAPI compatibility matrix", () => {
  const base = makeSpec();

  it("allows added optional response property", () => {
    const cand = makeSpec({
      userProps: {
        id: { type: "string" },
        email: { type: "string" },
        role: { type: "string", enum: ["admin", "member"] },
        displayName: { type: "string" },
      },
    });
    const res = compareOpenApiSpecs(base, cand);
    expect(res.outcome).toBe("compatible");
    expect(
      res.findings.some((f: CompatibilityFinding) => f.code === "RESPONSE_OPTIONAL_PROPERTY_ADDED"),
    ).toBe(true);
  });

  it("handles added required response property according to policy", () => {
    const cand = makeSpec({
      userRequired: ["id", "email", "displayName"],
      userProps: {
        id: { type: "string" },
        email: { type: "string" },
        role: { type: "string", enum: ["admin", "member"] },
        displayName: { type: "string" },
      },
    });
    expect(compareOpenApiSpecs(base, cand).outcome).toBe("compatible");
    expect(
      compareOpenApiSpecs(base, cand, { allowAdditiveRequiredResponseProperty: false }).outcome,
    ).toBe("incompatible");
  });

  it("rejects removed response property (required or optional)", () => {
    const cand = makeSpec({
      userRequired: ["id"],
      userProps: {
        id: { type: "string" },
        role: { type: "string", enum: ["admin", "member"] },
      },
    });
    const res = compareOpenApiSpecs(base, cand);
    expect(res.outcome).toBe("incompatible");
    expect(
      res.findings.some((f: CompatibilityFinding) => f.code === "RESPONSE_REQUIRED_PROPERTY_REMOVED"),
    ).toBe(true);
  });

  it("allows added optional request property and rejects added required request property", () => {
    const optCand = makeSpec({
      reqProps: {
        email: { type: "string" },
        nickname: { type: "string" },
        bio: { type: "string" },
      },
    });
    expect(compareOpenApiSpecs(base, optCand).outcome).toBe("compatible");

    const reqCand = makeSpec({
      reqRequired: ["email", "bio"],
      reqProps: {
        email: { type: "string" },
        nickname: { type: "string" },
        bio: { type: "string" },
      },
    });
    const res = compareOpenApiSpecs(base, reqCand);
    expect(res.outcome).toBe("incompatible");
    expect(
      res.findings.some((f: CompatibilityFinding) => f.code === "REQUEST_REQUIRED_PROPERTY_ADDED"),
    ).toBe(true);
  });

  it("handles removed request property according to policy", () => {
    const cand = makeSpec({
      reqRequired: ["email"],
      reqProps: { email: { type: "string" } },
    });
    expect(compareOpenApiSpecs(base, cand).outcome).toBe("incompatible");
    expect(
      compareOpenApiSpecs(base, cand, { allowRemovedOptionalRequestProperty: true }).outcome,
    ).toBe("compatible");
  });

  it("rejects property type changes", () => {
    const cand = makeSpec({
      userProps: {
        id: { type: "integer" },
        email: { type: "string" },
        role: { type: "string", enum: ["admin", "member"] },
      },
    });
    const res = compareOpenApiSpecs(base, cand);
    expect(res.outcome).toBe("incompatible");
    expect(
      res.findings.some((f: CompatibilityFinding) => f.code === "PROPERTY_TYPE_CHANGED"),
    ).toBe(true);
  });

  it("evaluates enum removals and strict enum additions", () => {
    const removedEnum = makeSpec({
      userProps: {
        id: { type: "string" },
        email: { type: "string" },
        role: { type: "string", enum: ["admin"] },
      },
    });
    expect(compareOpenApiSpecs(base, removedEnum).outcome).toBe("incompatible");

    const addedEnum = makeSpec({
      userProps: {
        id: { type: "string" },
        email: { type: "string" },
        role: { type: "string", enum: ["admin", "member", "viewer"] },
      },
    });
    expect(compareOpenApiSpecs(base, addedEnum).outcome).toBe("compatible");
    expect(
      compareOpenApiSpecs(base, addedEnum, { strictResponseEnumAdditions: true }).outcome,
    ).toBe("incompatible");
  });

  it("evaluates required-property list transitions", () => {
    const reqBecameRequired = makeSpec({ reqRequired: ["email", "nickname"] });
    expect(compareOpenApiSpecs(base, reqBecameRequired).outcome).toBe("incompatible");

    const resBecameOptional = makeSpec({ userRequired: ["id"] });
    expect(compareOpenApiSpecs(base, resBecameOptional).outcome).toBe("incompatible");
  });

  it("evaluates response status code and request parameter changes", () => {
    const removedStatus = makeSpec({ responses: { "404": { description: "Not found" } } });
    expect(compareOpenApiSpecs(base, removedStatus).outcome).toBe("incompatible");

    const addedRequiredParam = makeSpec({
      params: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "tenant", in: "header", required: true, schema: { type: "string" } },
      ],
    });
    expect(compareOpenApiSpecs(base, addedRequiredParam).outcome).toBe("incompatible");
  });

  it("treats renamed schema with identical resolved structure as compatible", () => {
    const renamed = makeSpec({ schemaName: "AccountUser" });
    expect(compareOpenApiSpecs(base, renamed).outcome).toBe("compatible");
  });

  it("handles added and removed endpoints", () => {
    const addedEp = makeSpec({
      extraPaths: {
        "/health": { get: { responses: { "200": { description: "OK" } } } },
      },
    });
    expect(compareOpenApiSpecs(base, addedEp).outcome).toBe("compatible");

    const removedEp = {
      openapi: "3.0.3",
      info: { title: "Test API", version: "1.0.0" },
      paths: {},
    };
    expect(compareOpenApiSpecs(base, removedEp).outcome).toBe("incompatible");
    expect(compareOpenApiSpecs(base, removedEp, { allowRemovedEndpoint: true }).outcome).toBe(
      "compatible",
    );
  });

  it("fails closed on invalid specification, unresolved $ref, and unsupported features", () => {
    expect(compareOpenApiSpecs("{bad json", base).outcome).toBe("invalid_specification");

    const unresolvedRef = {
      openapi: "3.0.3",
      paths: {
        "/x": {
          get: {
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/DoesNotExist" } },
                },
              },
            },
          },
        },
      },
    };
    expect(normalizeOpenApiSpec(unresolvedRef).valid).toBe(false);
    expect(compareOpenApiSpecs(base, unresolvedRef).outcome).toBe("invalid_specification");

    const unsupportedOneOf = {
      openapi: "3.0.3",
      paths: {
        "/x": {
          get: {
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { oneOf: [{ type: "string" }, { type: "number" }] },
                  },
                },
              },
            },
          },
        },
      },
    };
    expect(compareOpenApiSpecs(base, unsupportedOneOf).outcome).toBe("unsupported_feature");
    expect(assessContractCompatibility("asyncapi", {}, {}).outcome).toBe("unsupported_feature");
  });
});
