// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify quota lifecycle through the Desktop product flow.
 * Steps:
 *   1. Verify that an older quota record without a concurrency field displays ten without writing a migration from the pane.
 *   2. Also verify that unlimited request size allows a larger combined upload while its individual file limit stays configured.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect, type Product } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@os:linux",
  "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
const endpoint = "/api/quota-settings";
const concurrent = "Concurrent subagents";
const output = "Output retain limit";
const workspaceQuota = "Workspace quota";
const requestLimit = "Upload request limit";
const installed = {
  runnerMaxCpuCores: 0,
  runnerCpuCoreIds: [],
  runnerMaxOutputBytes: 840_000_000,
  runnerMaxWorkspaceBytes: 2_500_000_000,
  uploadMaxFileBytes: 30_000_000,
  uploadMaxRequestBytes: 40_000_000,
};
const field = (pane: Locator, name: string) => pane.getByRole("spinbutton", { name, exact: true });
const toggle = (pane: Locator, name: string) => pane.getByRole("switch", { name: `${name} · Unlimited`, exact: true });
const settings = (product: Product) => product.api(endpoint);
const isQuotaRequest = (url: URL) => url.pathname === endpoint;

function observeWrites(page: Page) {
  const writes: Array<Record<string, unknown>> = [];
  page.on("request", request => {
    if (isQuotaRequest(new URL(request.url())) && request.method() === "PUT") writes.push(request.postDataJSON());
  });
  return writes;
}

async function enter(input: Locator, value: string) {
  await input.fill(value);
  await input.press("Enter");
}

async function upload(product: Product, sessionId: string, filenames: string[], perFileBytes: number) {
  const body = new FormData();
  for (const filename of filenames) {
    body.append("files", new Blob([Buffer.alloc(perFileBytes, 97)], { type: "text/plain" }), filename);
  }
  return await fetch(`${product.origin}/api/sessions/${sessionId}/workspace/upload?conflict=rename`, {
    method: "POST", headers: { authorization: `Bearer ${product.token}`, connection: "close" },
    body, signal: AbortSignal.timeout(20_000),
  });
}

test.describe("Desktop quota configuration against the live service", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    await product.api(endpoint, installed, "PUT");
  });

  test("an older quota record without a concurrency field displays ten without writing a migration from the pane", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Run quotas");
    await expect(field(pane, concurrent)).toHaveValue("10");
    await expect(field(pane, requestLimit)).toHaveValue("0.04");
    expect(await settings(product)).toEqual(installed);
    expect(writes).toEqual([]);
  });

  test("subagent concurrency rejects fractional and out-of-range edits before making a request", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Run quotas");
    const input = field(pane, concurrent);
    for (const value of ["3.5", "0", "11"]) {
      await enter(input, value);
      await expect(input).toHaveAttribute("aria-invalid", "true");
    }
    await enter(input, "10");
    await expect(input).toHaveAttribute("aria-invalid", "false");
    expect(await settings(product)).toEqual(installed);
    expect(writes).toEqual([]);
  });

  test("an explicit single-subagent allowance survives a service and desktop reload with the byte limits intact", async ({ product, page, openSettings }) => {
    const pane = await openSettings("Run quotas");
    await enter(field(pane, concurrent), "1");
    await expect.poll(() => settings(product)).toEqual({ ...installed, maxConcurrentSubagents: 1 });
    await product.restartApi();
    await page.reload();
    const reopened = await openSettings("Run quotas");
    await expect(field(reopened, concurrent)).toHaveValue("1");
    await expect(field(reopened, output)).toHaveValue("0.84");
    expect(await settings(product)).toEqual({ ...installed, maxConcurrentSubagents: 1 });
  });

  test("quota rounding normalizes a fractional display value before persisting exact bytes", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Run quotas");
    await enter(field(pane, output), "0.016");
    await expect.poll(() => settings(product)).toEqual({ ...installed, runnerMaxOutputBytes: 20_000_000 });
    await expect(field(pane, output)).toHaveValue("0.02");
    expect(writes).toEqual([{ ...installed, runnerMaxOutputBytes: 20_000_000 }]);
  });

  test("a byte allowance outside the safe-integer range does not publish a rounded quota", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Run quotas");
    const input = field(pane, workspaceQuota);
    await enter(input, "9123456.78");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    expect(await settings(product)).toEqual(installed);
    await enter(input, "2.51");
    await expect.poll(() => settings(product)).toEqual({ ...installed, runnerMaxWorkspaceBytes: 2_510_000_000 });
  });

  test("a failed quota save keeps the last persisted limits and allows a corrected write", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    let fail = true;
    await page.route(isQuotaRequest, async route => {
      if (route.request().method() !== "PUT" || !fail) return route.continue();
      fail = false;
      await route.fulfill({ status: 503, json: { error: "Owned quota store temporarily unavailable" } });
    });
    const pane = await openSettings("Run quotas");
    await enter(field(pane, output), "0.75");
    await expect(pane.getByRole("alert")).toContainText("Owned quota store temporarily unavailable");
    expect(await settings(product)).toEqual(installed);
    await enter(field(pane, output), "0.76");
    await expect.poll(() => settings(product)).toEqual({ ...installed, runnerMaxOutputBytes: 760_000_000 });
    await expect(pane.getByRole("alert")).toHaveCount(0);
    expect(writes.map(row => row.runnerMaxOutputBytes)).toEqual([750_000_000, 760_000_000]);
  });

  test("a pending quota save disables sibling fields until the next write can use the saved response", async ({ product, page, openSettings }) => {
    const writes = observeWrites(page);
    let release!: () => void;
    const hold = new Promise<void>(done => { release = done; });
    await page.route(isQuotaRequest, async route => {
      if (route.request().method() === "PUT") await hold;
      await route.continue();
    });
    try {
      const pane = await openSettings("Run quotas");
      await enter(field(pane, output), "1.20");
      await expect.poll(() => writes.length).toBe(1);
      await expect(field(pane, concurrent)).toBeDisabled();
      await expect(toggle(pane, requestLimit)).toBeDisabled();
      expect(await settings(product)).toEqual(installed);
      release();
      await expect(field(pane, concurrent)).toBeEnabled();
      await enter(field(pane, concurrent), "4");
      await expect.poll(() => settings(product)).toEqual({ ...installed, runnerMaxOutputBytes: 1_200_000_000, maxConcurrentSubagents: 4 });
      expect(writes[1]).toEqual({ ...installed, runnerMaxOutputBytes: 1_200_000_000, maxConcurrentSubagents: 4 });
    } finally { release(); }
  });

  test("an initially unavailable quota read retries with the real service before presenting editable values", async ({ page, openSettings }) => {
    const pane = await openSettings("Run quotas");
    await expect(field(pane, output)).toHaveValue("0.84");
    await page.keyboard.press("Escape");
    let first = true;
    await page.route(isQuotaRequest, async route => {
      if (route.request().method() !== "GET" || !first) return route.continue();
      first = false;
      await route.fulfill({ status: 503, json: { error: "Owned quota read unavailable" } });
    });
    const reopened = await openSettings("Run quotas");
    await expect(reopened.getByText("Owned quota read unavailable", { exact: true })).toBeVisible();
    await expect(field(reopened, output)).toHaveCount(0);
    await reopened.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(field(reopened, output)).toHaveValue("0.84");
    await expect(field(reopened, output)).toBeEnabled();
  });

  test("a quota published from Desktop rejects a multipart request whose individually valid files exceed the combined limit", async ({ product, workspace, openSettings }) => {
    const pane = await openSettings("Run quotas");
    await enter(field(pane, requestLimit), "0.01");
    await expect.poll(() => settings(product)).toEqual({ ...installed, uploadMaxRequestBytes: 10_000_000 });
    const failed = await upload(product, workspace.sessionId, ["over-limit-a.txt", "over-limit-b.txt"], 5_200_000);
    expect(failed.status).toBe(413);
    expect(await failed.json()).toMatchObject({ error: "Workspace upload exceeds the 10000000 byte limit" });
    const recovered = await upload(product, workspace.sessionId, ["over-limit-a.txt"], 5_200_000);
    expect(recovered.status).toBe(201);
    const result = await recovered.json();
    expect(result.uploaded).toMatchObject([{ path: "over-limit-a.txt", size: 5_200_000, status: "created" }]);
  });

  test("unlimited request size allows a larger combined upload while its individual file limit stays configured", async ({ product, workspace, openSettings }) => {
    const finite = { ...installed, uploadMaxFileBytes: 8_000_000, uploadMaxRequestBytes: 10_000_000 };
    await product.api(endpoint, finite, "PUT");
    const pane = await openSettings("Run quotas");
    await toggle(pane, requestLimit).click();
    await expect.poll(() => settings(product)).toEqual({ ...finite, uploadMaxRequestBytes: 0 });
    await expect(field(pane, requestLimit)).toBeDisabled();
    const accepted = await upload(product, workspace.sessionId, ["uncapped-a.txt", "uncapped-b.txt"], 5_200_000);
    expect(accepted.status).toBe(201);
    expect((await accepted.json()).uploaded).toMatchObject([
      { path: "uncapped-a.txt", status: "created" }, { path: "uncapped-b.txt", status: "created" },
    ]);
    const refused = await upload(product, workspace.sessionId, ["over-individual-limit.txt"], 8_000_001);
    expect(refused.status).toBe(201);
    const refusedBody = await refused.json();
    expect(refusedBody.uploaded).toMatchObject([{ originalName: "over-individual-limit.txt", status: "failed" }]);
    expect(refusedBody.errors).toMatchObject([{ name: "over-individual-limit.txt", error: expect.stringContaining("8000000") }]);
  });
});
