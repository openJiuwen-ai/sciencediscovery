// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
/**
 * E2E-META
 * Purpose: Verify network settings through the Desktop product flow.
 * Steps:
 *   1. Verify that a refused allowlist entry preserves the Desktop draft until a corrected entry is committed.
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

test("a refused allowlist entry preserves the Desktop draft until a corrected entry is committed", {
  tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64","@arch:arm64", "@model:mock", "@mocked"],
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
  // The page draws three mode cards now; the allowlist block only exists under
  // the second one, and entries are added through a dialog instead of a
  // textarea + Save (#2426).
  await dialog.getByRole("button", { name: "Domain allowlist", exact: true }).click();
  const add = dialog.getByRole("button", { name: "Add allowed domain", exact: true });
  await expect(add).toBeVisible();
  await add.click();

  const entry = page.getByRole("dialog", { name: "Add allowed domain", exact: true });
  const address = entry.getByLabel("Website address", { exact: true });
  const confirm = entry.getByRole("button", { name: "Confirm", exact: true });
  await expect(address).toBeEditable();

  // A refusal must not discard what the user typed: the dialog stays open with
  // its value, and nothing reaches the API.
  const invalid = "not a domain";
  await address.fill(invalid);
  await confirm.click();
  await expect(entry).toBeVisible();
  await expect(entry.getByText("Enter a bare host such as example.org, *.example.org:443, or 127.0.0.1:8000.", { exact: true })).toBeVisible();
  await expect(address).toHaveValue(invalid);
  expect(writes).toBe(0);
  expect(await product.api(settingsPath)).toEqual(baseline);

  // Correcting the entry commits it through the new surface: one PUT, the row
  // appears, and the body carries the normalised domain while the row keeps the
  // address as typed.
  const typed = "https://B.example/path";
  await address.fill(typed);
  const accepted = nextWrite();
  await confirm.click();
  const saved = await accepted;
  expect(saved.status()).toBe(200);
  expect(JSON.parse(saved.request().postData() ?? "{}")).toMatchObject({
    mode: "domain-allowlist",
    allowedDomains: ["b.example"],
    domainAddresses: { "b.example": typed },
  });
  await expect(entry).toHaveCount(0);
  await expect(dialog.getByText(typed, { exact: true })).toBeVisible();
  await expect(page.getByText("Sandbox network saved", { exact: true })).toBeVisible();
  expect(writes).toBe(1);

  // It survives an API restart and a reload, which is what makes the write
  // real rather than a render-time echo.
  await product.restartApi();
  await page.reload();
  const reopened = await openSettings("Sandbox network");
  const pane = reopened.locator(".settings-group-detail");
  await expect(pane.getByText(typed, { exact: true })).toBeVisible();
  expect(await product.api(settingsPath)).toMatchObject({ mode: "domain-allowlist", allowedDomains: ["b.example"] });
});
