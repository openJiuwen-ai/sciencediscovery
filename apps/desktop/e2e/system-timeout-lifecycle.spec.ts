// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify timeout lifecycle through the Desktop product flow.
 * Steps:
 *   1. Verify that a one-millisecond gateway idle remains exact after the service and page restart.
 *   2. Also verify that a generic failed save keeps the entered value and allows a corrected duration to be persisted.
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
const endpoint = "/api/timeout-settings";
const gatewayIdle = "Gateway idle timeout";
const turn = "Turn timeout";
const kernel = "Kernel idle timeout";
const authorization = "Approval wait timeout";
const execution = "Execution timeout";
const installed = {
  gatewayIdleTimeoutMs: 40_000,
  gatewayTurnTimeoutMs: 60_000,
  kernelIdleTimeoutMs: 15_000,
  permissionWaitTimeoutMs: 20_000,
  runnerExecTimeoutMs: 75_000,
};
type Timeouts = typeof installed;

const matches = (url: URL) => url.pathname === endpoint;
const input = (pane: Locator, name: string) => pane.getByRole("spinbutton", { name, exact: true });
const toggle = (pane: Locator, name: string) => pane.getByRole("switch", { name: `${name} · Unlimited`, exact: true });
const values = (product: Product): Promise<Timeouts> => product.api(endpoint);

async function enter(pane: Locator, name: string, value: string) {
  const editor = input(pane, name);
  await editor.fill(value);
  await editor.press("Enter");
}

function observeWrites(page: Page) {
  const writes: Timeouts[] = [];
  page.on("request", request => {
    if (matches(new URL(request.url())) && request.method() === "PUT") writes.push(request.postDataJSON());
  });
  return writes;
}

async function holdFirstWrite(page: Page) {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  await page.route(matches, async route => {
    if (route.request().method() === "PUT" && !held) {
      held = true;
      await barrier;
    }
    await route.continue();
  });
  return release;
}

test.describe("Desktop timeout persistence with an actual Control API", { tag: tags }, () => {
  test.beforeEach(async ({ product }) => {
    await product.api(endpoint, installed, "PUT");
  });

  test("a one-millisecond gateway idle remains exact after the service and page restart", async ({ product, page, openSettings }) => {
    const pane = await openSettings("Timeouts");
    await enter(pane, gatewayIdle, "0.001");
    await expect.poll(() => values(product)).toEqual({ ...installed, gatewayIdleTimeoutMs: 1 });
    await product.restartApi();
    await page.reload();
    const reopened = await openSettings("Timeouts");
    await expect(input(reopened, gatewayIdle)).toHaveValue("0.001");
    await expect(input(reopened, turn)).toHaveValue("60");
    expect(await values(product)).toEqual({ ...installed, gatewayIdleTimeoutMs: 1 });
  });

  test("making gateway idle finite seeds it from a shorter persisted turn ceiling", async ({ product, openSettings }) => {
    await product.api(endpoint, { ...installed, gatewayIdleTimeoutMs: 0, gatewayTurnTimeoutMs: 12_000 }, "PUT");
    const pane = await openSettings("Timeouts");
    await expect(input(pane, gatewayIdle)).toBeDisabled();
    await toggle(pane, gatewayIdle).click();
    await expect.poll(() => values(product)).toEqual({ ...installed, gatewayIdleTimeoutMs: 12_000, gatewayTurnTimeoutMs: 12_000 });
    await expect(input(pane, gatewayIdle)).toHaveValue("12");
    await expect(input(pane, gatewayIdle)).toBeEnabled();
  });

  test("an unlimited approval wait survives restart without clearing a finite execution timer", async ({ product, page, openSettings }) => {
    const pane = await openSettings("Timeouts");
    await toggle(pane, authorization).click();
    await expect.poll(() => values(product)).toEqual({ ...installed, permissionWaitTimeoutMs: 0 });
    await product.restartApi();
    await page.reload();
    const reopened = await openSettings("Timeouts");
    await expect(toggle(reopened, authorization)).toBeChecked();
    await expect(input(reopened, authorization)).toHaveValue("");
    await expect(input(reopened, authorization)).toBeDisabled();
    await expect(input(reopened, execution)).toBeEnabled();
    await expect(input(reopened, execution)).toHaveValue("75");
  });

  test("two invalid boxes retain their own accessible error until each field is corrected", async ({ page, product, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Timeouts");
    const kernelBox = input(pane, kernel);
    const executionBox = input(pane, execution);
    await enter(pane, kernel, "0");
    await enter(pane, execution, "-2");
    await expect(kernelBox).toHaveAttribute("aria-describedby", "timeout-invalid-kernelIdleTimeoutMs");
    await expect(executionBox).toHaveAttribute("aria-describedby", "timeout-invalid-runnerExecTimeoutMs");
    expect(writes).toEqual([]);
    expect(await values(product)).toEqual(installed);
    await enter(pane, execution, "3");
    await expect.poll(() => values(product)).toEqual({ ...installed, runnerExecTimeoutMs: 3_000 });
    await expect(kernelBox).toHaveAttribute("aria-invalid", "true");
    await expect(executionBox).toHaveAttribute("aria-invalid", "false");
  });

  test("the same duration entered with equivalent decimal notation produces no settings write", async ({ page, product, openSettings }) => {
    const writes = observeWrites(page);
    const pane = await openSettings("Timeouts");
    await enter(pane, kernel, "015.0000");
    await expect(input(pane, kernel)).toHaveValue("15");
    await expect(input(pane, kernel)).toHaveAttribute("aria-invalid", "false");
    expect(await values(product)).toEqual(installed);
    expect(writes).toEqual([]);
  });

  test("an invalid gateway pair never publishes beside the earlier acknowledged edit", async ({ page, product, openSettings }) => {
    const writes = observeWrites(page);
    const release = await holdFirstWrite(page);
    try {
      const pane = await openSettings("Timeouts");
      await enter(pane, execution, "31");
      await expect.poll(() => writes.length).toBe(1);
      await enter(pane, turn, "20");
      await expect(input(pane, turn)).toHaveAttribute("aria-invalid", "true");
      release();
      await expect.poll(() => values(product)).toEqual({ ...installed, runnerExecTimeoutMs: 31_000 });
      await expect(pane.locator(".settings-detail-meta")).toHaveText("");
      expect(writes).toHaveLength(1);
      await toggle(pane, gatewayIdle).click();
      await expect.poll(() => values(product)).toEqual({
        ...installed, runnerExecTimeoutMs: 31_000, gatewayIdleTimeoutMs: 0, gatewayTurnTimeoutMs: 20_000,
      });
      await expect(input(pane, turn)).toHaveAttribute("aria-invalid", "false");
      await expect(pane.locator(".settings-detail-meta")).toContainText("Saved");
    } finally {
      release();
    }
  });

  test("three valid drafts during an acknowledged save are coalesced into one latest complete write", async ({ page, product, openSettings }) => {
    const writes = observeWrites(page);
    const release = await holdFirstWrite(page);
    try {
      const pane = await openSettings("Timeouts");
      await enter(pane, execution, "13");
      await expect.poll(() => writes.length).toBe(1);
      await enter(pane, authorization, "21");
      await enter(pane, authorization, "22");
      await enter(pane, kernel, "23");
      expect(writes).toHaveLength(1);
      expect(await values(product)).toEqual(installed);
      release();
      const combined = { ...installed, runnerExecTimeoutMs: 13_000, permissionWaitTimeoutMs: 22_000, kernelIdleTimeoutMs: 23_000 };
      await expect.poll(() => values(product)).toEqual(combined);
      expect(writes).toEqual([{ ...installed, runnerExecTimeoutMs: 13_000 }, combined]);
    } finally {
      release();
    }
  });

  test("a generic failed save keeps the entered value and allows a corrected duration to be persisted", async ({ page, product, openSettings }) => {
    let failed = false;
    await page.route(matches, async route => {
      if (route.request().method() !== "PUT" || failed) return route.continue();
      failed = true;
      return route.fulfill({ status: 503, json: { error: "Temporary timeout storage outage" } });
    });
    const pane = await openSettings("Timeouts");
    await enter(pane, execution, "24");
    await expect(pane.getByText("Temporary timeout storage outage", { exact: true })).toBeVisible();
    await expect(input(pane, execution)).toHaveValue("24");
    expect(await values(product)).toEqual(installed);
    await enter(pane, execution, "25");
    await expect.poll(() => values(product)).toEqual({ ...installed, runnerExecTimeoutMs: 25_000 });
    await expect(pane.getByText("Temporary timeout storage outage", { exact: true })).toHaveCount(0);
  });
});
