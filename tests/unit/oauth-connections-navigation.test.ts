import { describe, expect, it } from "vitest";
import {
  buildAgentAuthorizationReturnUrl,
  parsePendingAgentAuthorization,
} from "../../src/pages/repositories";

describe("repository connection to agent authorization navigation", () => {
  it("extracts valid pending connection, repository, and connect flag", () => {
    const parsed = parsePendingAgentAuthorization(
      "?connection=grant_0123456789abcdef0123456789abcdef&repository=fysaio%2Ftraceyard&connect=1",
    );
    expect(parsed).toEqual({
      connection: "grant_0123456789abcdef0123456789abcdef",
      repository: "fysaio/traceyard",
      connect: true,
    });
  });

  it("ignores malformed or missing connection and repository parameters", () => {
    const parsed = parsePendingAgentAuthorization(
      "?connection=invalid-grant&repository=https://evil.example/foo&connect=0",
    );
    expect(parsed).toEqual({
      connection: null,
      repository: null,
      connect: false,
    });
  });

  it("builds a return URL to /oauth/connections preserving connection and repository", () => {
    expect(
      buildAgentAuthorizationReturnUrl(
        "grant_0123456789abcdef0123456789abcdef",
        "fysaio/traceyard",
      ),
    ).toBe(
      "/oauth/connections?connection=grant_0123456789abcdef0123456789abcdef&repository=fysaio%2Ftraceyard",
    );

    expect(buildAgentAuthorizationReturnUrl("grant_0123456789abcdef0123456789abcdef", null)).toBe(
      "/oauth/connections?connection=grant_0123456789abcdef0123456789abcdef",
    );
  });
});
