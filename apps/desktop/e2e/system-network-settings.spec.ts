// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
/**
 * E2E-META
 * Purpose: Verify network settings through the Desktop product flow.
 * Steps:
 *   1. Verify that a real sandbox settings refusal preserves the Desktop draft until a corrected allowlist is committed.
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

// Licensed under the Apache License, Version 2.0 (the "License");

import { test, expect } from "./system-fixture.js";

test("a real sandbox settings refusal preserves the Desktop draft until a corrected allowlist is committed", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@model:mock", "@mocked"],
}, async ({ page, product, openSettings }) => {
  const settingsPath = "/api/sandbox-network-settings";
  const baseline = await product.api(settingsPath, { mode: "none", allowedDomains: [] }, "PUT");
  let writes = 0;
  page.on("request", request => {
    if (request.method() === "PUT" && new URL(request.url()).pathname === settingsPath) writes++;
  });
  const nextWrite = () => page.waitForResponse(response =>
    response.request().method() === "PUT" && new URL(response.url()).pathname === settingsPath);

  const settings = await openSettings("Sandbox network");
  const dialog = settings.locator(".settings-group-detail");
  const input = dialog.getByRole("textbox", { name: "Allowed domains" });
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  await dialog.getByRole("button", { name: "Domain allowlist", exact: true }).click();
  await expect(input).toBeEditable();
  await save.click();
  await expect(dialog.getByText("Add at least one allowed domain.", { exact: true })).toBeVisible();
  expect(writes).toBe(0);

  const invalid = "valid.example\ninvalid.example/path";
  await input.fill(invalid);
  const rejected = nextWrite();
  await save.click();
  const refusal = await rejected;
  expect(refusal.status()).toBe(400);
  const { error } = await refusal.json() as { error: string };
  expect(error).toBeTruthy();
  await expect(dialog.getByText(error, { exact: true })).toBeVisible();
  await expect(input).toHaveValue(invalid);
  expect(await product.api(settingsPath)).toEqual(baseline);

  await input.fill("B.example\na.example\nB.example");
  const accepted = nextWrite();
  await save.click();
  expect((await accepted).status()).toBe(200);
  await expect(page.getByText("Sandbox network saved", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("a.example\nb.example");
  expect(writes).toBe(2);

  await product.restartApi();
  await page.reload();
  const reopened = await openSettings("Sandbox network");
  await expect(reopened.getByRole("textbox", { name: "Allowed domains" })).toHaveValue("a.example\nb.example");
  expect(await product.api(settingsPath)).toMatchObject({ mode: "domain-allowlist", allowedDomains: ["a.example", "b.example"] });
});
