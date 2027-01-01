import type { CredentialStore, StoredCredential } from "./credentials.mjs";

export class AuthError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}

export function createPkcePair(): { verifier: string; challenge: string; state: string };
export function openBrowserUrl(
  url: string,
  options?: { platform?: NodeJS.Platform; env?: Record<string, string | undefined> },
): boolean;
export function startCallbackServer(options: {
  expectedState: string;
  expectedIssuer: string;
  timeoutMs?: number;
}): Promise<{
  redirectUri: string;
  waitForCallback: () => Promise<{ code: string }>;
  close: () => void;
}>;
export function registerOAuthClient(options: {
  origin: string;
  redirectUri: string;
  clientName?: string;
  fetcher?: typeof fetch;
}): Promise<string>;
export function exchangeAuthorizationCode(options: {
  origin: string;
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
  fetcher?: typeof fetch;
}): Promise<StoredCredential>;
export function refreshStoredToken(options: {
  origin: string;
  store: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<StoredCredential | null>;
export function getValidCredential(options?: {
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<StoredCredential | null>;
export function loginWithOAuth(options?: {
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
  clientName?: string;
  timeoutMs?: number;
  onAuthorizationUrl?: (info: { url: string; opened: boolean; redirectUri: string }) => void;
  openBrowser?: boolean;
}): Promise<StoredCredential & { backend: "os-keychain" | "file-0600" }>;
export function revokeStoredAuth(options?: {
  origin?: string;
  env?: Record<string, string | undefined>;
  store?: CredentialStore;
  fetcher?: typeof fetch;
}): Promise<{ hadCredentials: boolean; remoteRevoked: boolean; origin: string }>;
