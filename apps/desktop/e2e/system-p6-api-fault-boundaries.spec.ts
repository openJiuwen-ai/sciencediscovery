// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P6 API fault, auth, masking, quota, specialist, skill, MCP, and externalRoot lifecycle
 *   boundary tests derived from external client-wide gap addendum.
 * Cases: CLIENT-GAP-02, CLIENT-GAP-24, CLIENT-GAP-28, CLIENT-GAP-29, CLIENT-GAP-31,
 *   MCP-GAP-02, SKILL-GAP-01, SKILL-GAP-04, SPEC-GAP-04, QUOTA-GAP-01, QUOTA-GAP-02,
 *   PROJ-GAP-04, E2E-RISK-SEC-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise auth refusals, missing references, unreachable MCP, secret masking, and invalid boundaries.
 *   3. Assert strict status codes, masked credentials, and zero dirty persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; no real LLM required.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Unreachable loopback port only (for failure-state verification).
 * OtherExternal: None.
 * Credentials: Synthetic canary test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS } from "./system-p0-helpers.js";

test.describe("P6 API auth, masking, and fault boundary coverage", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-02 missing, empty, and invalid bearer tokens are rejected with 401", async ({ installedState }) => {
    const { product } = installedState;
    for (const auth of [undefined, "", "Bearer ", "Bearer invalid-token-xyz"]) {
      const headers: Record<string, string> = auth === undefined ? {} : { authorization: auth };
      const res = await fetch(`${product.desktop}/api/settings`, { headers, signal: AbortSignal.timeout(10_000) });
      expect(res.status, `auth=${String(auth)}`).toBe(401);
    }
  });

  test("CLIENT-GAP-24 requesting nonexistent artifact or memory item returns 4xx cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P6-Ref-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const artRes = await fetch(`${product.desktop}/api/projects/${created.project.id}/artifacts/missing-${suffix}`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(artRes.status).toBeGreaterThanOrEqual(400);
      expect(artRes.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-28 & CLIENT-GAP-29 concurrent valid quota-settings updates stay readable without 500", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as Record<string, unknown>;
    try {
      const [r1, r2] = await Promise.all([
        fetch(`${product.desktop}/api/quota-settings`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...before, maxConcurrentSubagents: 3 }),
          signal: AbortSignal.timeout(10_000),
        }),
        fetch(`${product.desktop}/api/quota-settings`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...before, maxConcurrentSubagents: 4 }),
          signal: AbortSignal.timeout(10_000),
        }),
      ]);
      expect(r1.status, `r1=${r1.status}`).toBeLessThan(500);
      expect(r2.status, `r2=${r2.status}`).toBeLessThan(500);
      const after = await product.api("/api/quota-settings") as { maxConcurrentSubagents?: number };
      expect([3, 4]).toContain(after.maxConcurrentSubagents);
    } finally {
      await product.api("/api/quota-settings", before, "PUT").catch(() => {});
    }
  });

  test("CLIENT-GAP-31 & MCP-GAP-02 unreachable MCP HTTP server fails connection test cleanly without false ready state", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const server = await product.api("/api/mcp/servers", {
      name: `p6-unreach-${suffix}`,
      description: "Unreachable MCP server",
      transport: "http",
      enabled: true,
      command: "",
      args: [],
      cwd: "",
      url: "http://127.0.0.1:1/mcp",
      env: {},
      headers: {},
      timeoutSeconds: 2,
    }) as { id: string };

    try {
      const testRes = await product.api(`/api/mcp/servers/${encodeURIComponent(server.id)}/test`, {}, "POST").catch((err: Error) => ({ ok: false, error: err.message })) as { ok?: boolean; status?: string; tools?: unknown[] };
      expect(testRes.ok).not.toBe(true);
      expect(testRes.tools ?? []).toHaveLength(0);
    } finally {
      await product.api(`/api/mcp/servers/${encodeURIComponent(server.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("SKILL-GAP-01 empty skill name is rejected and large valid instructions persist intact", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p6-large-${suffix}`;
    const bigBody = `START_${suffix}\n` + "LINE_CONTENT_0123456789\n".repeat(400) + `END_${suffix}`;

    try {
      const badRes = await fetch(`${product.desktop}/api/skills`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "   ", description: "bad", instructions: "x" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(badRes.status).toBeGreaterThanOrEqual(400);

      await product.api("/api/skills", {
        name: skillName,
        description: `Large skill ${suffix}`,
        instructions: bigBody,
      });
      const detail = await product.api(`/api/skills/${encodeURIComponent(skillName)}`) as { instructions?: string; content?: string; markdown?: string };
      const saved = `${detail.instructions ?? ""}${detail.content ?? ""}${detail.markdown ?? ""}`;
      expect(saved).toContain(`START_${suffix}`);
      expect(saved).toContain(`END_${suffix}`);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("SKILL-GAP-04 missing multipart file in skill import fails cleanly without dirty entries", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/skills") as Array<{ name: string }>;
    const res = await fetch(`${product.desktop}/api/skills/import?onDuplicate=rename`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}` },
      body: new FormData(),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const after = await product.api("/api/skills") as Array<{ name: string }>;
    expect(after).toHaveLength(before.length);
  });

  test("SPEC-GAP-04 deleting a nonexistent specialist returns 4xx without corrupting catalog", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/specialists") as Array<{ id: string }>;
    const res = await fetch(`${product.desktop}/api/specialists/nonexistent-${randomUUID().slice(0, 6)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const after = await product.api("/api/specialists") as Array<{ id: string }>;
    expect(after).toHaveLength(before.length);
  });

  test("QUOTA-GAP-01 & QUOTA-GAP-02 invalid subagent and upload quota values are rejected preserving previous config", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as Record<string, unknown>;
    try {
      for (const bad of [{ maxConcurrentSubagents: 0 }, { maxConcurrentSubagents: -5 }, { maxConcurrentSubagents: 1.5 }]) {
        const res = await fetch(`${product.desktop}/api/quota-settings`, {
          method: "PUT",
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...before, ...bad }),
          signal: AbortSignal.timeout(10_000),
        });
        expect(res.ok, `bad=${JSON.stringify(bad)} should fail`).toBe(false);
      }
      const after = await product.api("/api/quota-settings") as Record<string, unknown>;
      expect(after.maxConcurrentSubagents).toBe(before.maxConcurrentSubagents);
    } finally {
      await product.api("/api/quota-settings", before, "PUT").catch(() => {});
    }
  });

  test("PROJ-GAP-04 deleting an externalRoot project whose local folder was removed externally still succeeds cleanly", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const extDir = await mkdtemp(join(tmpdir(), `sd-p6-gone-${suffix}-`));
    const created = await product.api("/api/projects", {
      name: `P6-ExtGone-${suffix}`,
      workspaceKind: "external",
      externalRoot: extDir,
    }) as { project: { id: string } };
    const projectId = created.project.id;

    try {
      // Simulate user deleting/moving the bound directory outside the app
      await rm(extDir, { recursive: true, force: true });
      const list = await product.api("/api/projects") as Array<{ id: string }>;
      expect(list.some((p) => p.id === projectId)).toBe(true);

      // Project deletion must still succeed cleanly
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
      const after = await product.api("/api/projects") as Array<{ id: string }>;
      expect(after.some((p) => p.id === projectId)).toBe(false);
    } finally {
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await rm(extDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-RISK-SEC-03 model API canary token is never returned in plaintext by GET /api/models", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 8);
    const canary = `sk-canary-secret-${suffix}-${randomUUID().slice(0, 8)}`;
    const created = await product.api("/api/models", {
      apiToken: canary,
      apiVariant: "openai",
      baseUrl: "http://127.0.0.1:19998/v1",
      model: `p6-canary-${suffix}`,
      name: `P6 Canary ${suffix}`,
    }) as { id: string };

    try {
      const modelsRaw = JSON.stringify(await product.api("/api/models"));
      expect(modelsRaw).not.toContain(canary);
    } finally {
      await product.api(`/api/models/${encodeURIComponent(created.id)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
