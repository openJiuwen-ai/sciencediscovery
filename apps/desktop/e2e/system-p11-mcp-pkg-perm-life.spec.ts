// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P11 deep contract coverage derived from external review docs:
 *   MCP OAuth clear/re-auth lifecycle, invalid MCP URL rejection, research package
 *   corrupt/missing-session guards, per-session approvalMode isolation, invalid
 *   permission decision enum rejection, project double-delete idempotency,
 *   specialist isolation on delete, concurrent distinct file uploads, and quota isolation.
 * Cases: E2E-RISK-MCP-02, E2E-RISK-MCP-04, MCP-GAP-04, E2E-RISK-MCP-05, E2E-RISK-PKG-02,
 *   E2E-RISK-PKG-03, E2E-RISK-PKG-04, E2E-RISK-PERM-04, E2E-RISK-PERM-05,
 *   E2E-RISK-LIFE-04, E2E-RISK-CFG-05, SPEC-GAP-03, E2E-RISK-IO-03, E2E-RISK-IO-04,
 *   QUOTA-GAP-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise OAuth clear/re-auth, invalid payloads, per-session mode switching, concurrent uploads,
 *      and delete idempotency against the real backend and local OAuth fixture.
 *   3. Assert strict status codes, zero cross-session bleed, and exact persisted bytes.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; no real LLM required.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Repository-owned loopback PKCE OAuth fixture (test/fixtures/mcp-oauth.mjs).
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS } from "./system-p0-helpers.js";

type OAuthProvider = {
  origin: string;
  mcpUrl: string;
  counts: { exchanges: number; pkce: number };
  expire: () => void;
  revokeRefresh: () => void;
  close: () => Promise<void>;
};

async function startOAuth(): Promise<OAuthProvider> {
  const { startOAuthFixture } = await import(pathToFileURL(resolve("test/fixtures/mcp-oauth.mjs")).href);
  return await startOAuthFixture() as OAuthProvider;
}

async function approveOAuth(authUrl: string): Promise<void> {
  const res = await fetch(authUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  const html = await res.text();
  const match = html.match(/href="(\/approve\?[^"]+)"/);
  expect(match).toBeTruthy();
  const approveUrl = new URL(match![1]!.replaceAll("&amp;", "&"), authUrl).toString();
  const approveRes = await fetch(approveUrl, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  const cbUrl = approveRes.headers.get("location");
  expect(cbUrl).toBeTruthy();
  await fetch(cbUrl!, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
}

test.describe("P11 MCP OAuth clear/re-auth, package guards, permission isolation, and IO concurrency", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-MCP-02 & E2E-RISK-MCP-04 / MCP-GAP-04 OAuth clear drops token state and re-auth restores access", async ({ installedState }) => {
    const { product } = installedState;
    const provider = await startOAuth();
    const suffix = randomUUID().slice(0, 6);
    let serverId: string | undefined;

    try {
      const server = await product.api("/api/mcp/servers", {
        name: `p11-oauth-${suffix}`,
        description: "OAuth clear/reauth test",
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
      const s1 = await product.api(`/api/mcp/servers/${serverId}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      await approveOAuth(s1.authorizationUrl);

      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 20_000 }).toBe("authorized");

      // Clear authorization on client side -> must no longer report authorized
      await product.api(`/api/mcp/servers/${serverId}/oauth/clear`, {}, "POST");
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 15_000 }).not.toBe("authorized");

      // Re-authorize cleanly -> returns to authorized
      const s2 = await product.api(`/api/mcp/servers/${serverId}/oauth/start`, { redirectUrl }, "POST") as { authorizationUrl: string };
      await approveOAuth(s2.authorizationUrl);
      await expect.poll(async () => {
        const list = await product.api("/api/mcp/servers") as Array<{ id: string; authorization?: { state?: string } }>;
        return list.find((s) => s.id === serverId)?.authorization?.state;
      }, { timeout: 20_000 }).toBe("authorized");
    } finally {
      if (serverId) await product.api(`/api/mcp/servers/${serverId}`, undefined, "DELETE").catch(() => {});
      await provider.close();
    }
  });

  test("E2E-RISK-MCP-05 malformed MCP server URLs are rejected cleanly without dirty records", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    for (const badUrl of ["not-a-valid-url", "javascript:alert(1)", "file:///etc/passwd"]) {
      const res = await fetch(`${product.desktop}/api/mcp/servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: `p11-bad-${randomUUID().slice(0, 5)}`,
          transport: "http",
          enabled: true,
          command: "",
          args: [],
          cwd: "",
          url: badUrl,
          env: {},
          headers: {},
          timeoutSeconds: 5,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status, `badUrl=${badUrl}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `badUrl=${badUrl}`).toBeLessThan(500);
    }
    const after = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    expect(after).toEqual(before);
  });

  test("E2E-RISK-PKG-02 truncated research package upload fails cleanly without polluting project list", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/projects") as Array<{ id: string }>;
    const created = await product.api("/api/projects", { name: `P11-Inspect-${randomUUID()}` });
    try {
      const baseline = await product.api("/api/projects");
      const res = await fetch(`${product.desktop}/api/projects/${created.project.id}/research-package/inspect`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" },
        body: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff]),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.stringMatching(/research package|gzip|archive|truncat/i) });
      expect(await product.api("/api/projects")).toEqual(baseline);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");
    }
    expect(await product.api("/api/projects")).toEqual(before);
  });

  test("E2E-RISK-PKG-03 & E2E-RISK-PKG-04 missing project or session preview does not reveal another preview", async ({ installedState }) => {
    const { product } = installedState;
    const name = `P11-Preview-${randomUUID()}`;
    const owned = await product.api("/api/projects", { name });
    const projectId = owned.project.id as string;
    const sessionId = owned.firstSession.id as string;
    try {
      const previewPath = (project: string, session: string) => `/api/projects/${project}/research-package/preview?sessionId=${session}`;
      const missingProject = await product.api(previewPath(randomUUID(), sessionId), undefined, "GET", 404);
      expect(missingProject).toEqual({ error: "Project not found" });

      for (const path of [previewPath(randomUUID(), sessionId), previewPath(projectId, randomUUID())]) {
        const snapshot = await product.api(`${path}&defaults=1`, undefined, "GET", 200);
        expect(snapshot).toEqual({ state: "deleted" });
      }
    } finally {
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
    }
  });

  test("E2E-RISK-PERM-04 changing approvalMode on session A does not mutate sibling session B", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const pA = await product.api("/api/projects", { name: `P11-PA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const pB = await product.api("/api/projects", { name: `P11-PB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await product.api(`/api/sessions/${pA.firstSession.id}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
      await product.api(`/api/sessions/${pB.firstSession.id}`, { approvalMode: "ask_for_dangerous" }, "PATCH");

      await product.api(`/api/sessions/${pA.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const a = await product.api(`/api/sessions/${pA.firstSession.id}`) as { approvalMode?: string };
      const b = await product.api(`/api/sessions/${pB.firstSession.id}`) as { approvalMode?: string };
      expect(a.approvalMode).toBe("always_allow");
      expect(b.approvalMode).toBe("ask_for_dangerous");
    } finally {
      await product.api(`/api/projects/${pA.project.id}`, { confirmationId: pA.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${pB.project.id}`, { confirmationId: pB.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-PERM-05 invalid decision leaves an existing permission request pending", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P11-Perm5-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const sessionId = created.firstSession.id;
      const { request } = await product.api(`/api/sessions/${sessionId}/permission-requests`, {
        action: "code", resource: "workspace-code", summary: "Check a permission decision",
      }, "POST", 201);
      expect(request).toMatchObject({ id: expect.any(String), state: "pending" });
      const path = `/api/permission-requests?sessionId=${sessionId}`;
      const before = await product.api(path);
      expect(before).toContainEqual(expect.objectContaining({ id: request.id, state: "pending" }));
      const refusal = await product.api(`/api/permission-requests/${request.id}/decision`, { decision: "invalid-decision" }, "POST", 400);
      expect(refusal).toEqual({ error: "Invalid permission decision" });
      expect(await product.api(path)).toEqual(before);
      await product.api(`/api/permission-requests/${request.id}/decision`, { decision: "deny" }, "POST", 200);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-LIFE-04 deleting a project removes it cleanly and duplicate delete returns 4xx", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P11-Del-${suffix}` }) as { project: { id: string } };
    const projectId = created.project.id;

    await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
    const second = await fetch(`${product.desktop}/api/projects/${projectId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ confirmationId: projectId }),
      signal: AbortSignal.timeout(10_000),
    });
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
  });

  test("E2E-RISK-CFG-05 & SPEC-GAP-03 deleting specialist A leaves specialist B intact and readable", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const specA = await product.api("/api/specialists", {
      name: `P11 SpecA ${suffix}`,
      description: "Specialist A",
      instructions: `A_${suffix}`,
      runtime: { kind: "native" },
    }) as { id: string };
    const specB = await product.api("/api/specialists", {
      name: `P11 SpecB ${suffix}`,
      description: "Specialist B",
      instructions: `B_${suffix}`,
      runtime: { kind: "native" },
    }) as { id: string };

    try {
      await product.api(`/api/specialists/${specA.id}`, undefined, "DELETE");
      const list = await product.api("/api/specialists") as Array<{ id: string; instructions?: string }>;
      expect(list.some((s) => s.id === specA.id)).toBe(false);
      expect(list.find((s) => s.id === specB.id)?.instructions).toContain(`B_${suffix}`);
    } finally {
      await product.api(`/api/specialists/${specA.id}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/specialists/${specB.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-IO-03 & E2E-RISK-IO-04 two concurrent distinct file uploads both persist cleanly in workspace", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P11-IO-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const name1 = `conc-1-${suffix}.txt`;
    const name2 = `conc-2-${suffix}.txt`;

    try {
      const [r1, r2] = await Promise.all([
        page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: name1, buffer: Buffer.from(`ONE_${suffix}`), mimeType: "text/plain" } },
        }),
        page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: name2, buffer: Buffer.from(`TWO_${suffix}`), mimeType: "text/plain" } },
        }),
      ]);
      expect(r1.ok()).toBe(true);
      expect(r2.ok()).toBe(true);

      const files = await product.api(`/api/sessions/${sessionId}/files`) as Array<{ path: string }>;
      expect(files.some((f) => f.path.endsWith(name1))).toBe(true);
      expect(files.some((f) => f.path.endsWith(name2))).toBe(true);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("QUOTA-GAP-03 updating quota settings does not corrupt existing project/session records", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const before = await product.api("/api/quota-settings");
    const created = await product.api("/api/projects", { name: `P11-Q3-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };

    try {
      const sessionPath = `/api/sessions/${created.firstSession.id}`;
      const readProject = async () => (await product.api("/api/projects") as Array<{ id: string; name: string }>)
        .find(({ id }) => id === created.project.id);
      const project = await readProject();
      expect(project).toMatchObject({ id: created.project.id, name: `P11-Q3-${suffix}` });
      const session = await product.api(sessionPath);
      expect(session).toMatchObject({ id: created.firstSession.id, projectId: created.project.id });
      const updatedQuota = { ...before, maxConcurrentSubagents: before.maxConcurrentSubagents === 4 ? 5 : 4 };
      await product.api("/api/quota-settings", updatedQuota, "PUT", 200);
      expect(await product.api("/api/quota-settings")).toEqual(updatedQuota);
      expect(await readProject()).toEqual(project);
      expect(await product.api(sessionPath)).toEqual(session);
    } finally {
      try {
        await product.api("/api/quota-settings", before, "PUT", 200);
      } finally {
        await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");
      }
    }
  });
});
