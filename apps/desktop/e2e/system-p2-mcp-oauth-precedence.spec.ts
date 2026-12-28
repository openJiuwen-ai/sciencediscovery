// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 API-level contract and UI verification checks for MCP OAuth lifecycle (authorize, cancel/late callback,
 *   PKCE token exchange, tool discovery, server revoke & re-auth), global enable toggle persistence, and
 *   unauthorized MCP tool exclusion. Note: global/project/session override precedence is not covered here.
 * Cases: E2E-MCP-05-01, E2E-MCP-05-02, E2E-MCP-05-03, E2E-MCP-06-01, E2E-MCP-06-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Execute the user-facing scenario and assert UI state and backend persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; uses real LLM when E2E_LLM_* env vars are provided.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Local test-owned loopback MCP/OAuth fixtures where required.
 * OtherExternal: None.
 * Credentials: Generated test credentials only (optional E2E_LLM_* secrets in CI).
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

type OAuthProvider = {
  origin: string;
  localOrigin: string;
  mcpUrl: string;
  counts: { registrations: number; exchanges: number; refreshes: number; tools: number; pkce: number };
  expire: () => void;
  revokeRefresh: () => void;
  setStepUp: (value: boolean) => void;
  setTokenDelay: (promise: Promise<void> | undefined) => void;
  close: () => Promise<void>;
};

async function startLocalOAuthProvider(): Promise<OAuthProvider> {
  const { startOAuthFixture } = await import(pathToFileURL(resolve("test/fixtures/mcp-oauth.mjs")).href);
  return await startOAuthFixture() as OAuthProvider;
}

/** Drive the real PKCE /authorize -> /approve -> callback HTTP redirect against the installed client backend. */
async function approveAuthorizationUrl(authUrl: string): Promise<{ status: number; location?: string }> {
  const authorizeRes = await fetch(authUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  expect(authorizeRes.status).toBe(200);
  const html = await authorizeRes.text();
  const match = html.match(/href="(\/approve\?[^"]+)"/);
  expect(match, "expected /approve link in OAuth consent page").toBeTruthy();
  const approvePath = match![1]!.replaceAll("&amp;", "&");
  const approveUrl = new URL(approvePath, authUrl).toString();

  // Follow the 302 redirect back to the installed client's /api/mcp/oauth/callback
  const approveRes = await fetch(approveUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  expect(approveRes.status).toBe(302);
  const callbackUrl = approveRes.headers.get("location");
  expect(callbackUrl, "expected redirect Location header back to callback").toBeTruthy();

  const cbRes = await fetch(callbackUrl!, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  return { status: cbRes.status, location: cbRes.headers.get("location") ?? undefined };
}

test.describe("P2 MCP OAuth lifecycle, global toggle persistence, and unauthorized tool guard", { tag: [...P0_TAGS] }, () => {
  test("E2E-MCP-05-01 OAuth start then cancel prevents a late browser callback from reviving authorization", async ({ page, installedState }) => {
    const { product } = installedState;
    const provider = await startLocalOAuthProvider();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p2-oauth-cancel-${suffix}`;
    let serverId: string | undefined;
    let releaseDelay: (() => void) | undefined;

    try {
      await prepareDesktopPage(page, product);
      const server = await product.api("/api/mcp/servers", {
        name: serverName,
        description: serverName,
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }) as { id: string };
      serverId = server.id;

      // Start real OAuth PKCE flow via the installed backend
      const redirectUrl = `${product.desktop}/api/mcp/oauth/callback`;
      const started = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      expect(started.authorizationUrl).toContain(`${provider.origin}/authorize`);

      // Delay token exchange so cancel races with an in-flight late callback
      const delayGate = new Promise<void>((done) => { releaseDelay = done; });
      provider.setTokenDelay(delayGate);
      const lateCallbackPromise = approveAuthorizationUrl(started.authorizationUrl).catch(() => ({ status: 0 }));

      await expect.poll(() => provider.counts.exchanges, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);

      // Cancel authorization while exchange is delayed
      await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/cancel`, {}, "POST");
      releaseDelay?.();
      await lateCallbackPromise;

      // Confirm final authorization state is NOT authorized
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 15_000 }).not.toBe("authorized");

      // Verify MCP settings UI renders the server card (scope searchbox to content toolbar)
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.locator(".settings-catalog-actions").getByRole("searchbox").fill(serverName);
      await expect(dialog.locator(".mcp-card, .mcp-server-card, .settings-card").filter({ hasText: serverName })).toHaveCount(1, { timeout: 15_000 });
      await closeSettings(page, dialog);
    } finally {
      releaseDelay?.();
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await provider.close();
    }
  });

  test("E2E-MCP-05-02 complete local OAuth PKCE flow discovers echo tool via server test", async ({ page, installedState }) => {
    const { product } = installedState;
    const provider = await startLocalOAuthProvider();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p2-oauth-ok-${suffix}`;
    let serverId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      const server = await product.api("/api/mcp/servers", {
        name: serverName,
        description: serverName,
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }) as { id: string };
      serverId = server.id;

      const redirectUrl = `${product.desktop}/api/mcp/oauth/callback`;
      const started = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      const cb = await approveAuthorizationUrl(started.authorizationUrl);
      expect(cb.status).toBeLessThan(500);

      // Verify real PKCE exchange succeeded and backend marks server authorized
      expect(provider.counts.pkce).toBeGreaterThanOrEqual(1);
      expect(provider.counts.exchanges).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 20_000 }).toBe("authorized");

      // Test connection & assert real CustomMcpServerDetails fields (no `ok` field, no `/sources/:id/tools` 404 catch)
      const tested = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/test`, {}, "POST") as {
        status?: string;
        error?: string | null;
        tools?: Array<{ name?: string; mcpToolName?: string }>;
        authorization?: { state?: string };
      };
      expect(tested.status).not.toBe("error");
      expect(tested.error ?? null).toBeNull();
      expect(Array.isArray(tested.tools)).toBe(true);
      expect((tested.tools ?? []).some((t) => (t.mcpToolName ?? t.name ?? "").includes("echo"))).toBe(true);

      // Confirm UI shows server card cleanly via content searchbox
      const dialog = await openSettingsTab(page, product, "MCP 服务器");
      await dialog.locator(".settings-catalog-actions").getByRole("searchbox").fill(serverName);
      await expect(dialog.locator(".mcp-card, .mcp-server-card, .settings-card").filter({ hasText: serverName })).toHaveCount(1, { timeout: 15_000 });
      await closeSettings(page, dialog);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await provider.close();
    }
  });

  test("E2E-MCP-05-03 server-side OAuth revocation surfaces auth error and recovers after re-authorization", async ({ installedState }) => {
    const { product } = installedState;
    const provider = await startLocalOAuthProvider();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p2-oauth-rev-${suffix}`;
    let serverId: string | undefined;

    try {
      const server = await product.api("/api/mcp/servers", {
        name: serverName,
        description: serverName,
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }) as { id: string };
      serverId = server.id;

      const redirectUrl = `${product.desktop}/api/mcp/oauth/callback`;
      const firstStart = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      await approveAuthorizationUrl(firstStart.authorizationUrl);

      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 20_000 }).toBe("authorized");

      // Revoke BOTH access token and refresh token on the OAuth provider side
      provider.expire();
      provider.revokeRefresh();

      // Next test call must detect revocation via real CustomMcpServerDetails fields (status === "error")
      const afterRevoke = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/test`, {}, "POST") as {
        status?: string;
        error?: string | null;
        tools?: unknown[];
      };
      expect(afterRevoke.status).toBe("error");
      expect(afterRevoke.error).toBeTruthy();
      expect(afterRevoke.tools ?? []).toHaveLength(0);

      // Re-authorize cleanly and verify recovery
      const secondStart = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      await approveAuthorizationUrl(secondStart.authorizationUrl);

      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 20_000 }).toBe("authorized");
      const recovered = await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/test`, {}, "POST") as {
        status?: string;
        error?: string | null;
        tools?: unknown[];
      };
      expect(recovered.status).not.toBe("error");
      expect((recovered.tools ?? []).length).toBeGreaterThan(0);
      expect(provider.counts.exchanges).toBeGreaterThanOrEqual(2);
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await provider.close();
    }
  });

  test("E2E-MCP-06-01 global MCP server enable/disable toggle persists independently of session updates", async ({ installedState }) => {
    const { product } = installedState;
    const provider = await startLocalOAuthProvider();
    const suffix = randomUUID().slice(0, 6);
    let serverId: string | undefined;
    let projectId: string | undefined;

    try {
      const server = await product.api("/api/mcp/servers", {
        name: `p2-prec-${suffix}`,
        description: "Precedence test server",
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }) as { id: string; enabled: boolean };
      serverId = server.id;
      expect(server.enabled).toBe(true);

      const created = await product.api("/api/projects", { name: `P2-McpPrec-${suffix}` }) as {
        project: { id: string };
        firstSession: { id: string };
      };
      projectId = created.project.id;
      const sessionId = created.firstSession.id;

      // Explicitly disable server globally using PUT, then confirm session explicit selection remains readable/independent
      await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, {
        name: `p2-prec-${suffix}`,
        description: "Precedence test server",
        transport: "http",
        enabled: false,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }, "PUT");
      const globalAfter = await product.api("/api/mcp/servers") as Array<{ id: string; enabled: boolean }>;
      expect(globalAfter.find((s) => s.id === serverId)?.enabled).toBe(false);

      // Keep disabled across a session PATCH, then verify global disabled state persisted independently
      const patched = await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        title: `P2-McpPrecSess-${suffix}`,
      }, "PATCH") as { id: string; title?: string };
      expect(patched.id).toBe(sessionId);
      const stillDisabled = await product.api("/api/mcp/servers") as Array<{ id: string; enabled: boolean }>;
      expect(stillDisabled.find((s) => s.id === serverId)?.enabled).toBe(false);

      // Re-enable globally and verify readback
      await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, {
        name: `p2-prec-${suffix}`,
        description: "Precedence test server",
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }, "PUT");
      const reEnabled = await product.api("/api/mcp/servers") as Array<{ id: string; enabled: boolean }>;
      expect(reEnabled.find((s) => s.id === serverId)?.enabled).toBe(true);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await provider.close();
    }
  });

  test("E2E-MCP-06-02 unauthorized MCP server is excluded from offered model tools and never executed", async ({ page, installedState }) => {
    const { product } = installedState;
    const provider = await startLocalOAuthProvider();
    const suffix = randomUUID().slice(0, 6);
    const serverName = `p2-unauth-${suffix}`;
    const stub = await scriptedModel([[{ text: `SAFE_NO_OAUTH_${suffix}` }]], undefined, { captureContext: true });
    let serverId: string | undefined;
    let projectId: string | undefined;

    try {
      const server = await product.api("/api/mcp/servers", {
        name: serverName,
        description: "Unauthorized MCP guard",
        transport: "http",
        enabled: true,
        command: "",
        args: [],
        cwd: "",
        url: provider.mcpUrl,
        authMode: "oauth",
        env: {},
        headers: {},
        timeoutSeconds: 10,
      }) as { id: string };
      serverId = server.id;

      const bound = await createBoundSession(product, stub, `unauth-mcp-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Continue without authorizing the MCP server.");
      expect(["completed", "succeeded"]).toContain(run.status);
      expect(stub.calls.length).toBeGreaterThan(0);
      expect(stub.calls.every((call) => !(call.offeredTools ?? []).some((t) => t.includes(serverName) || t.includes("echo")))).toBe(true);
      expect(provider.counts.tools).toBe(0);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      if (serverId) await product.api(`/api/mcp/servers/${encodeURIComponent(serverId)}`, undefined, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
      await provider.close();
    }
  });
});
