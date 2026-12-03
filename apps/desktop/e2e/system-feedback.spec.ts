// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify feedback through the Desktop product flow.
 * Steps:
 *   1. Verify that restores an unsent draft and its choices after loading Desktop again.
 *   2. Also verify that choosing more than eight screenshots reports the skipped files and removing one restores a slot.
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

import type { Page, Route } from "@playwright/test";
import type { FeedbackSubmission } from "@sciencediscovery/operational-logging/feedback";
import { expect, test } from "./system-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];
const destination = "https://sciencediscovery-feedback.sciencediscovery.workers.dev/api/feedback";
const prefix = "sciencediscovery-desktop:feedback";
const receipt = "FB-ABCD-EFGH";
const secondReceipt = "FB-JKLM-NPQR";
const createdAt = "2026-01-02T03:04:05.000Z";
const sample = "Review the generated calibration notes before reopening a project.";

async function reply(route: Route, status: number, json: object) {
  await route.fulfill({ status, json, headers: { "access-control-allow-origin": "*" } });
}

async function localRelay(page: Page, callback: (route: Route, count: number) => Promise<void>) {
  const submissions: FeedbackSubmission[] = [];
  await page.route(destination, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: {
        "access-control-allow-origin": "*", "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
      } });
      return;
    }
    expect(route.request().method()).toBe("POST");
    submissions.push(route.request().postDataJSON());
    await callback(route, submissions.length);
  });
  return submissions;
}

async function openDialog(page: Page) {
  await page.getByRole("button", { name: "Send feedback", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openIdea(page: Page, text = sample) {
  const dialog = await openDialog(page);
  await dialog.getByRole("radio", { name: "Suggest an idea" }).click();
  await dialog.locator("textarea").fill(text);
  return dialog;
}

async function stored(page: Page, suffix: string) {
  return page.evaluate(key => {
    const value = localStorage.getItem(key);
    return value === null ? null : JSON.parse(value);
  }, prefix + suffix);
}

async function png(page: Page, width: number, height: number) {
  const bytes = await page.evaluate(({ width, height }) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "rgb(50, 120, 90)";
    context.fillRect(0, 0, width, height);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, { width, height });
  return Buffer.from(bytes, "base64");
}

test.describe("Desktop feedback with actual browser storage and a controlled relay", { tag: tags }, () => {
  test("restores an unsent draft and its choices after loading Desktop again", async ({ page, workspace }) => {
    const dialog = await openDialog(page);
    await dialog.locator("textarea").fill("校准记录 needs a reproducible follow-up.");
    await dialog.getByRole("combobox", { name: "Frequency" }).selectOption("sometimes");
    await dialog.getByRole("combobox", { name: "Impact" }).selectOption("major");
    await dialog.getByRole("textbox", { name: "Contact (optional)" }).fill("owned-fixture");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.reload();
    await openDialog(page);
    await expect(dialog.locator("textarea")).toHaveValue("校准记录 needs a reproducible follow-up.");
    await expect(dialog.getByRole("combobox", { name: "Frequency" })).toHaveValue("sometimes");
    await expect(dialog.getByRole("combobox", { name: "Impact" })).toHaveValue("major");
    await expect(dialog.getByRole("textbox", { name: "Contact (optional)" })).toHaveValue("owned-fixture");
  });

  test("bug triage gates submission and its localized suffix fits within the visible body allowance", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 201, { receipt, createdAt }));
    const dialog = await openDialog(page);
    const send = dialog.getByRole("button", { name: "Submit", exact: true });
    const text = dialog.locator("textarea");
    await text.fill("X".repeat(2000));
    await expect(send).toBeDisabled();
    await dialog.getByRole("combobox", { name: "Frequency" }).selectOption("always");
    await expect(send).toBeDisabled();
    await dialog.getByRole("combobox", { name: "Impact" }).selectOption("blocker");
    const suffix = "\n\nFrequency: Always\nImpact: Unusable";
    await expect(text).toHaveValue("X".repeat(2000 - suffix.length));
    await expect(send).toBeEnabled();
    await send.click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions[0]?.body).toBe("X".repeat(2000 - suffix.length) + suffix);
  });

  test("invalid contact blocks the form until a trimmed GitHub name can be submitted", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page);
    const contact = dialog.getByRole("textbox", { name: "Contact (optional)" });
    const send = dialog.getByRole("button", { name: "Submit", exact: true });
    await contact.fill("@broken handle");
    await expect(dialog.getByText("This does not look like an email or GitHub username")).toBeVisible();
    await expect(send).toBeDisabled();
    await contact.fill("  owned-fixture  ");
    await send.click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.contact).toEqual({ type: "github", value: "owned-fixture" });
  });

  test("editing the body invalidates a prior personal information confirmation", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page, "Contact the example address first@example.test for this fixture.");
    const send = dialog.getByRole("button", { name: "Submit", exact: true });
    const consent = dialog.getByRole("checkbox", { name: "I confirm this is safe to send" });
    await expect(send).toBeDisabled();
    await consent.click();
    await expect(send).toBeEnabled();
    const changed = "Contact the changed example address second@example.test for this fixture.";
    await dialog.locator("textarea").fill(changed);
    await expect(consent).not.toBeChecked();
    await expect(send).toBeDisabled();
    expect(submissions).toHaveLength(0);
    await consent.click();
    await send.click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions[0]?.body).toBe(changed);
  });

  test("a successful relay receipt clears the draft and survives reload in history", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    expect(await stored(page, "-draft")).toBeNull();
    await page.reload();
    await openDialog(page);
    await expect(dialog.locator("textarea")).toBeEmpty();
    await dialog.getByRole("tab", { name: "My feedback" }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(await stored(page, "-history")).toEqual([{
      receipt, kind: "idea", title: sample, submittedAt: createdAt, status: "submitted",
    }]);
    expect(submissions[0]?.meta).toMatchObject({ locale: "en", installId: expect.any(String) });
  });

  test("deleting one real submission receipt preserves the other after reopening the page", async ({ page, workspace }) => {
    const submissions = await localRelay(page, (route, count) => reply(route, 201, { receipt: count === 1 ? receipt : secondReceipt, createdAt }));
    for (const [description, code] of [[sample, receipt], ["Add a second independent calibration reference for later reuse.", secondReceipt]] as const) {
      const dialog = await openIdea(page, description);
      await dialog.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(dialog.getByText(code, { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
    }
    const dialog = await openDialog(page);
    await dialog.getByRole("tab", { name: "My feedback" }).click();
    await dialog.locator(".feedback-history-item").filter({ hasText: receipt }).getByRole("button", { name: "Delete" }).click();
    await page.reload();
    await openDialog(page);
    await dialog.getByRole("tab", { name: "My feedback" }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(secondReceipt, { exact: true })).toBeVisible();
    expect(submissions).toHaveLength(2);
  });

  test("an upstream duplicate receipt leaves the unsent draft and local history intact", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 409, { error: "duplicate", receipt }));
    const dialog = await openIdea(page);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText("This feedback was already submitted.")).toBeVisible();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(await stored(page, "-history")).toBeNull();
    expect(await stored(page, "-draft")).toMatchObject({ kind: "idea", body: sample });
    await dialog.getByRole("button", { name: "Back", exact: true }).click();
    await expect(dialog.locator("textarea")).toHaveValue(sample);
    expect(submissions).toHaveLength(1);
  });

  test("relay field errors are displayed and a corrected form submits the new text", async ({ page, workspace }) => {
    const submissions = await localRelay(page, (route, count) => count === 1
      ? reply(route, 400, { error: "invalid", fields: { body: "Please use the public calibration identifier" } })
      : reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText("What needs attention")).toBeVisible();
    await expect(dialog.getByText("Please use the public calibration identifier")).toBeVisible();
    await dialog.getByRole("button", { name: "Back", exact: true }).click();
    const corrected = "Public record CAL-123 refers to the generated calibration notes.";
    await dialog.locator("textarea").fill(corrected);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions.map(item => item.body)).toEqual([sample, corrected]);
  });

  test("a broken relay connection keeps the draft and retries using the same installation identity", async ({ page, workspace }) => {
    const submissions = await localRelay(page, (route, count) => count === 1
      ? route.abort("connectionreset")
      : reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText("Could not reach the feedback service. Your draft is kept.")).toBeVisible();
    await page.reload();
    await openDialog(page);
    await expect(dialog.locator("textarea")).toHaveValue(sample);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions).toHaveLength(2);
    expect(submissions[0]?.meta?.installId).toBeTruthy();
    expect(submissions[1]?.meta?.installId).toBe(submissions[0]?.meta?.installId);
  });

  test("an in-flight submission keeps the dialog open through Escape and prevents a second request", async ({ page, workspace }) => {
    const gate = Promise.withResolvers<void>();
    const submissions = await localRelay(page, async (route) => {
      await gate.promise;
      await reply(route, 201, { receipt, createdAt });
    });
    const dialog = await openIdea(page);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    try {
      await expect(dialog.getByRole("button", { name: "Submitting…" })).toBeDisabled();
      await expect.poll(() => submissions.length).toBe(1);
      await page.keyboard.press("Escape");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toBeVisible();
    } finally {
      gate.resolve();
    }
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions).toHaveLength(1);
  });

  test("a wide PNG is encoded and resized in Chromium before entering the feedback request", async ({ page, workspace }) => {
    const submissions = await localRelay(page, route => reply(route, 201, { receipt, createdAt }));
    const dialog = await openIdea(page);
    const original = await png(page, 2000, 1000);
    await dialog.locator("input[type=file]").setInputFiles({ name: "measurement (1).png", mimeType: "image/png", buffer: original });
    const thumbnail = dialog.getByRole("img", { name: "measurement (1).png" });
    await expect(thumbnail).toBeVisible();
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])).toEqual([1600, 800]);
    await dialog.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(dialog.getByText(receipt, { exact: true })).toBeVisible();
    expect(submissions[0]?.images).toMatchObject([{ name: "measurement 1 .png", mime: "image/webp", data: expect.any(String) }]);
    expect(submissions[0]?.images?.[0]?.data).not.toBe(original.toString("base64"));
  });

  test("a damaged PNG shows a browser decode error without dropping a previous attachment", async ({ page, workspace }) => {
    const dialog = await openIdea(page);
    const input = dialog.locator("input[type=file]");
    await input.setInputFiles({ name: "original.png", mimeType: "image/png", buffer: await png(page, 12, 8) });
    await expect(dialog.getByRole("img", { name: "original.png" })).toBeVisible();
    await input.setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("not an image") });
    await expect(dialog.getByText("This image could not be read.")).toBeVisible();
    await expect(dialog.getByRole("img", { name: "original.png" })).toBeVisible();
    await expect(dialog.getByRole("img", { name: "broken.png" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Remove screenshot" }).click();
    await expect(dialog.getByText("This image could not be read.")).toHaveCount(0);
    await expect(dialog.getByRole("img", { name: "original.png" })).toHaveCount(0);
  });

  test("choosing more than eight screenshots reports the skipped files and removing one restores a slot", async ({ page, workspace }) => {
    const dialog = await openIdea(page);
    const input = dialog.locator("input[type=file]");
    const buffer = await png(page, 9, 9);
    const files = Array.from({ length: 10 }, (_, index) => ({
      name: "signal-" + index + ".png", mimeType: "image/png", buffer,
    }));
    await input.setInputFiles(files);
    await expect(dialog.getByRole("img")).toHaveCount(8);
    await expect(dialog.getByText("Only the first 8 screenshots were attached; 2 skipped.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Up to 8 images" })).toBeDisabled();
    await dialog.locator(".feedback-image-item").filter({ has: page.getByRole("img", { name: "signal-3.png" }) })
      .getByRole("button", { name: "Remove screenshot" }).click();
    await expect(dialog.getByRole("button", { name: "Upload image" })).toBeEnabled();
    await expect(dialog.getByText("Only the first 8 screenshots were attached; 2 skipped.")).toHaveCount(0);
    await input.setInputFiles(files.slice(8, 9));
    await expect(dialog.getByRole("img", { name: "signal-8.png" })).toBeVisible();
    await expect(dialog.getByRole("img")).toHaveCount(8);
  });
});
