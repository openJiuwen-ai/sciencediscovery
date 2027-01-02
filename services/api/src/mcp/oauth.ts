// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { auth, extractWWWAuthenticateParams, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { CustomMcpServerConfig, McpAuthorizationStart, McpAuthorizationStatus, ResolvedProxy } from "@sciencediscovery/schema";
import { decryptSecretValue, encryptSecretValue } from "../store/secrets.js";
import { fetchMcpRequest } from "./fetch.js";

export const MCP_OAUTH_CALLBACK = "/api/mcp/oauth/callback";
const AUTH_REQUIRED = "MCP OAuth login required. Open MCP server settings to authorize this server.";
const TTL = 10 * 60_000;
type Challenge = ReturnType<typeof extractWWWAuthenticateParams>;
type Credentials = {
  /** A persisted revocation tombstone also distinguishes repeated empty clears. */
  revision?: string;
  signature: string;
  redirectUrl: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expiresAt?: number;
  discovery?: OAuthDiscoveryState;
};
type Pending = {
  id: string; state: string; expiresAt: number; verifier?: string; authorizationUrl?: string;
  credentials: Credentials; generation: number;
};

export function validateOAuthUrl(value: string | URL): URL {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.hash) {
    throw new Error("OAuth requires HTTPS (HTTP is allowed only on localhost)");
  }
  return url;
}

function signature(config: CustomMcpServerConfig): string {
  return createHash("sha256").update(JSON.stringify([config.transport, config.url, config.authMode, config.oauth])).digest("hex");
}

// SDK discovery and token exchange never follow redirects with client credentials.
function oauthFetch(proxy: ResolvedProxy = { mode: "environment" }): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init);
    validateOAuthUrl(request.url);
    return fetchMcpRequest(new Request(request, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    }), proxy);
  };
}

export class McpOAuthManager {
  private saved: Record<string, Credentials> = {};
  // Discovery has its own lifetime. Only a published login supersedes callbacks and refreshes.
  private readonly starting = new Map<string, Pending>();
  private readonly lastStartError = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  private readonly generations = new Map<string, number>();
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly challenges = new Map<string, Challenge>();
  private readonly errors = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private key?: Buffer;
  /** A ciphertext generation, never an unkeyed fingerprint of an access token. */
  private vaultRevision = "empty";
  private readonly path: string;

  constructor(dataDir: string, private readonly config: (id: string) => CustomMcpServerConfig | undefined,
    private readonly proxyFor: (id: string) => ResolvedProxy | undefined = () => undefined) {
    this.path = resolve(dataDir, "mcp-oauth.enc");
  }

  async load(key: Buffer): Promise<void> {
    this.key = key;
    try {
      const encrypted = await readFile(this.path, "utf8");
      this.saved = JSON.parse(decryptSecretValue(key, "mcp-oauth", encrypted)) as Record<string, Credentials>;
      this.vaultRevision = createHash("sha256").update(encrypted).digest("hex");
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const id of Object.keys(this.saved)) if (!this.current(id)) delete this.saved[id];
  }

  /** [F2] Idempotent lazy key adoption for the write paths.
   *
   * CustomMcpServers.load() returns early when no custom-mcp-servers.enc
   * exists (the W33-1 fresh-install fast path) and therefore never calls
   * `load(key)` — previously the OAuth vault stayed keyless for the whole
   * session, so the first save()/remove()/authorize() died in persist()
   * with "MCP OAuth storage is not initialized" after the config had already
   * been written. Every mutating caller instead funnels the key it resolved
   * through here: a vault that already has its key is untouched (no
   * mcp-oauth.enc re-read, no revision churn); a keyless vault adopts the
   * key so its next persist() can create the file. `load(key)` remains the
   * entry that READS existing credentials; this one only guarantees the
   * vault is usable for writes. */
  ensureKey(key: Buffer): void {
    if (this.key) return;
    this.key = key;
  }

  private persist(): Promise<void> {
    const operation = this.queue.then(async () => {
      if (!this.key) throw new Error("MCP OAuth storage is not initialized");
      const encrypted = encryptSecretValue(this.key, "mcp-oauth", JSON.stringify(this.saved));
      await writeFile(`${this.path}.tmp`, encrypted, { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
      this.vaultRevision = createHash("sha256").update(encrypted).digest("hex");
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private current(id: string): Credentials | undefined {
    const config = this.config(id);
    const entry = this.saved[id];
    return config?.authMode === "oauth" && entry?.signature === signature(config) ? entry : undefined;
  }

  private activePending(id: string): Pending | undefined {
    const pending = this.pending.get(id);
    if (pending && pending.expiresAt <= Date.now()) {
      this.pending.delete(id);
      this.errors.set(id, "OAuth login expired. Please try again.");
      return undefined;
    }
    return pending;
  }

  /** Opaque health isolation key; never expose OAuth credentials in diagnostics. */
  credentialScope(id: string): string {
    return createHash("sha256").update(JSON.stringify(this.current(id) ?? null)).digest("hex");
  }

  status(id: string): McpAuthorizationStatus | undefined {
    if (this.config(id)?.authMode !== "oauth") return undefined;
    const pending = this.activePending(id);
    const entry = this.current(id);
    const credentialError = this.errors.get(id);
    const error = credentialError ?? this.lastStartError.get(id);
    return {
      state: pending ? "authorizing" : credentialError || !entry?.tokens ? "required" : entry.expiresAt && entry.expiresAt <= Date.now() ? "expired" : "authorized",
      ...(entry?.expiresAt ? { expiresAt: new Date(entry.expiresAt).toISOString() } : {}),
      ...(entry?.tokens?.scope ? { scope: entry.tokens.scope } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Server-only generation used by configuration CAS; contains no credential values. */
  configurationRevision(sourceIds?: readonly string[]): string {
    if (sourceIds) return this.key ? createHmac("sha256", this.key).update(JSON.stringify(sourceIds.slice().sort()
      .map(id => [id, this.saved[id] ?? null, this.status(id)?.state ?? null]))).digest("hex") : "not_loaded";
    const ids = [...new Set([...Object.keys(this.saved), ...this.pending.keys()])].sort();
    return createHash("sha256").update(JSON.stringify([this.vaultRevision, ids.map(id => [id, this.status(id)?.state])])).digest("hex");
  }

  /** 仅跟踪用户授权绑定；正常令牌续期仍可发布本轮发现结果。 */
  discoveryRevision(): string {
    const ids = [...new Set([...Object.keys(this.saved), ...this.generations.keys()])].sort();
    return createHash("sha256").update(JSON.stringify(ids.map((id) => [
      id, this.generations.get(id) ?? 0, this.saved[id]?.signature, Boolean(this.saved[id]?.tokens),
    ]))).digest("hex");
  }

  cancel(id: string): void {
    this.starting.delete(id);
    this.lastStartError.delete(id);
    this.pending.delete(id);
  }

  private advanceGeneration(id: string): number {
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    this.refreshing.delete(id);
    return generation;
  }

  async clear(id: string): Promise<void> {
    this.advanceGeneration(id);
    this.cancel(id);
    this.challenges.delete(id);
    this.errors.delete(id);
    const config = this.config(id);
    if (config?.authMode === "oauth") this.saved[id] = { signature: signature(config), redirectUrl: "", revision: randomBytes(16).toString("hex") };
    else delete this.saved[id];
    await this.persist();
  }

  private provider(id: string, credentials: Credentials, generation: number, pending?: Pending): OAuthClientProvider {
    const config = this.config(id)!;
    const discovering = pending && this.starting.get(id) === pending;
    const assertCurrent = () => {
      const current = this.config(id);
      const active = discovering ? this.starting.get(id) === pending && pending.expiresAt > Date.now()
        : this.generations.get(id) === generation && (!pending || this.activePending(id) === pending);
      if (!active || !current || signature(current) !== credentials.signature) throw new Error("OAuth authorization was cancelled or the configuration changed");
    };
    const save = async () => { assertCurrent(); if (!pending) { this.saved[id] = credentials; await this.persist(); } };
    return {
      redirectUrl: credentials.redirectUrl,
      ...(config.oauth?.clientMetadataUrl ? { clientMetadataUrl: config.oauth.clientMetadataUrl } : {}),
      clientMetadata: {
        client_name: "ScienceDiscovery", redirect_uris: [credentials.redirectUrl],
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        token_endpoint_auth_method: config.oauth?.clientSecret ? "client_secret_post" : "none",
        ...(config.oauth?.scope ? { scope: config.oauth.scope } : {}),
      },
      state: () => { assertCurrent(); if (!pending) throw new Error(AUTH_REQUIRED); return pending.state; },
      clientInformation: () => credentials.client,
      saveClientInformation: async (client) => { assertCurrent(); credentials.client = client; await save(); },
      tokens: () => pending ? undefined : credentials.tokens,
      saveTokens: async (tokens) => {
        assertCurrent();
        if (tokens.token_type.toLowerCase() !== "bearer") throw new Error("Unsupported OAuth token type");
        credentials.tokens = { ...tokens, ...(!pending && !tokens.refresh_token && credentials.tokens?.refresh_token ? { refresh_token: credentials.tokens.refresh_token } : {}) };
        credentials.expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
        await save();
      },
      redirectToAuthorization: async (url) => { assertCurrent(); if (!pending) throw new Error(AUTH_REQUIRED); validateOAuthUrl(url); pending.authorizationUrl = url.toString(); },
      saveCodeVerifier: async (verifier) => { assertCurrent(); if (!pending) throw new Error(AUTH_REQUIRED); pending.verifier = verifier; },
      codeVerifier: () => { assertCurrent(); if (!pending?.verifier) throw new Error("Missing OAuth verifier"); return pending.verifier; },
      discoveryState: () => credentials.discovery,
      saveDiscoveryState: async (discovery) => { assertCurrent(); credentials.discovery = discovery; await save(); },
      invalidateCredentials: async (scope) => {
        assertCurrent();
        if (scope === "all" || scope === "tokens") { delete credentials.tokens; delete credentials.expiresAt; }
        if (scope === "all" || scope === "client") delete credentials.client;
        if (scope === "all" || scope === "discovery") delete credentials.discovery;
        if ((scope === "all" || scope === "verifier") && pending) delete pending.verifier;
        await save();
      },
    };
  }

  async begin(id: string, redirectUrl: string): Promise<McpAuthorizationStart> {
    const config = this.config(id);
    if (!config || config.transport === "stdio" || config.authMode !== "oauth") throw new Error("OAuth is not configured for this MCP server");
    const callback = validateOAuthUrl(redirectUrl);
    if (callback.pathname !== MCP_OAUTH_CALLBACK || callback.search) throw new Error("Invalid OAuth callback URL");
    const generation = this.generations.get(id) ?? 0;
    const previous = this.current(id);
    const credentials: Credentials = {
      signature: signature(config), redirectUrl: callback.toString(),
      ...(previous?.redirectUrl === callback.toString() && previous.client ? { client: structuredClone(previous.client) } : {}),
      ...(config.oauth?.clientId ? { client: { client_id: config.oauth.clientId, ...(config.oauth.clientSecret ? { client_secret: config.oauth.clientSecret } : {}) } } : {}),
    };
    const pending: Pending = { id, credentials, generation, state: randomBytes(32).toString("hex"), expiresAt: Date.now() + TTL };
    this.starting.set(id, pending);
    const isCurrent = () => {
      const current = this.config(id);
      return this.starting.get(id) === pending && current && signature(current) === credentials.signature;
    };
    try {
      let challenge = this.challenges.get(id);
      if (!challenge) {
        const headers = Object.fromEntries(Object.entries(config.headers).map(([key, value]) => [key, value.startsWith("$") ? process.env[value.slice(1)] ?? "" : value]));
        const response = await oauthFetch(this.proxyFor(id))(config.url, { headers: { ...headers, Accept: "application/json, text/event-stream" } });
        challenge = extractWWWAuthenticateParams(response);
        await response.body?.cancel();
      }
      if (!isCurrent()) throw new Error("OAuth start cancelled");
      await auth(this.provider(id, credentials, generation, pending), { serverUrl: config.url, ...challenge, fetchFn: oauthFetch(this.proxyFor(id)) });
      if (!isCurrent() || !pending.authorizationUrl || pending.expiresAt <= Date.now()) throw new Error("OAuth start unavailable");
      pending.generation = this.advanceGeneration(id);
      this.pending.set(id, pending);
      this.errors.delete(id);
      this.lastStartError.delete(id);
      return { authorizationUrl: pending.authorizationUrl, expiresAt: new Date(pending.expiresAt).toISOString() };
    } catch {
      if (isCurrent()) this.lastStartError.set(id, "OAuth discovery failed. Check the server URL and registered client configuration.");
      throw new Error("OAuth login could not start. Check server metadata, HTTPS, and client registration (Client ID may be required).");
    } finally {
      if (this.starting.get(id) === pending) this.starting.delete(id);
    }
  }

  async complete(state: string, code: string | null, denied: boolean): Promise<string> {
    const pending = [...this.pending.values()].find((item) => item.state === state && state.length === 64);
    if (!pending || this.activePending(pending.id) !== pending || !pending.verifier) throw new Error("Invalid or expired OAuth state");
    // Consume the state before any network I/O; the provider still owns this pending attempt.
    pending.state = "";
    try {
      if (denied || !code || code.length > 16_384) throw new Error("Authorization denied");
      const config = this.config(pending.id);
      if (!config) throw new Error("Server removed");
      await auth(this.provider(pending.id, pending.credentials, pending.generation, pending), { serverUrl: config.url, authorizationCode: code, fetchFn: oauthFetch(this.proxyFor(pending.id)) });
      if (this.activePending(pending.id) !== pending || this.generations.get(pending.id) !== pending.generation) throw new Error("OAuth authorization was cancelled");
      // A refresh of the old tokens may have started while the browser was open.
      this.advanceGeneration(pending.id);
      this.saved[pending.id] = pending.credentials;
      await this.persist();
      if (this.pending.get(pending.id) !== pending) throw new Error("OAuth authorization was cancelled");
      this.lastStartError.delete(pending.id);
      this.errors.delete(pending.id);
      this.challenges.delete(pending.id);
      return pending.id;
    } catch {
      if (this.pending.get(pending.id) === pending) this.errors.set(pending.id, "OAuth authorization failed or was denied. Please sign in again.");
      throw new Error("OAuth authorization failed or was denied. Return to MCP settings and try again.");
    } finally { if (this.pending.get(pending.id) === pending) this.pending.delete(pending.id); }
  }

  async prepare(id: string, rejectedToken?: string, proxy = this.proxyFor(id)): Promise<void> {
    if (this.config(id)?.authMode !== "oauth") return;
    const credentials = this.current(id);
    if (!credentials?.tokens || this.errors.has(id)) throw new Error(AUTH_REQUIRED);
    if (rejectedToken && credentials.tokens.access_token !== rejectedToken) return;
    if (!rejectedToken && (!credentials.expiresAt || credentials.expiresAt > Date.now() + 5_000)) return;
    const existing = this.refreshing.get(id);
    if (existing) return existing;
    const generation = this.generations.get(id) ?? 0;
    this.generations.set(id, generation);
    const operation = (async () => {
      try {
        if (!credentials.tokens?.refresh_token) throw new Error(AUTH_REQUIRED);
        await auth(this.provider(id, structuredClone(credentials), generation), { serverUrl: this.config(id)!.url, ...this.challenges.get(id), fetchFn: oauthFetch(proxy) });
      } catch {
        if (this.generations.get(id) === generation) this.errors.set(id, AUTH_REQUIRED);
        throw new Error(AUTH_REQUIRED);
      }
    })();
    this.refreshing.set(id, operation);
    try { await operation; } finally { if (this.refreshing.get(id) === operation) this.refreshing.delete(id); }
  }

  fetchFor(id: string, proxy = this.proxyFor(id)): typeof fetch | undefined {
    const config = this.config(id);
    if (config?.authMode !== "oauth") return undefined;
    const origin = new URL(config.url).origin;
    const expected = signature(config);
    return async (input, init) => {
      const request = new Request(input, init);
      const target = validateOAuthUrl(request.url);
      if (target.origin !== origin || !this.config(id) || signature(this.config(id)!) !== expected) throw new Error("OAuth request does not match the configured MCP server");
      await this.prepare(id, undefined, proxy);
      const token = this.current(id)?.tokens?.access_token;
      if (!token) throw new Error(AUTH_REQUIRED);
      const send = (accessToken: string) => {
        const headers = new Headers(request.headers);
        headers.set("Authorization", `Bearer ${accessToken}`);
        return fetchMcpRequest(new Request(request.clone(), { headers }), proxy);
      };
      let response = await send(token);
      if (response.status === 401 || response.status === 403) {
        const challenge = extractWWWAuthenticateParams(response);
        this.challenges.set(id, challenge);
        if (response.status === 403) {
          if (challenge.error === "insufficient_scope") { this.errors.set(id, "Additional OAuth consent is required. Please sign in again."); await response.body?.cancel(); throw new Error(AUTH_REQUIRED); }
          return response;
        }
        await response.body?.cancel();
        await this.prepare(id, token, proxy);
        response = await send(this.current(id)!.tokens!.access_token);
        if (response.status === 401) { this.errors.set(id, AUTH_REQUIRED); await response.body?.cancel(); throw new Error(AUTH_REQUIRED); }
      }
      return response;
    };
  }
}
