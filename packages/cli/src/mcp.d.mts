import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CredentialStore } from "./credentials.mjs";

export function createLocalServer(options?: {
  repo?: string;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  origin?: string;
  store?: CredentialStore;
  unified?: boolean;
}): McpServer;

export function serveMcp(options?: {
  repo?: string;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  origin?: string;
  store?: CredentialStore;
  unified?: boolean;
}): Promise<void>;
