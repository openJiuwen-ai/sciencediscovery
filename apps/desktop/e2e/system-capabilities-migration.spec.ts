/**
 * E2E-META
 * Purpose: Preserve the installed Skill package across Desktop upload, editing and export.
 * Steps:
 *   1. Reject an archive without SKILL.md, then install a valid multi-file package and open its resources.
 *   2. Upload and edit a single SKILL.md, export it with its original license, and delete the installed package.
 * Environment: Desktop Chromium, an isolated Control API, and the local skill adapter fixture.
 * Type: mocked
 * LLM: None.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Test-owned local API token.
 * CostSideEffects: Temporary skill packages in the isolated store.
 */
import { randomUUID } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { Page } from "@playwright/test";

import { expect, test } from "./skill-adapter.fixture.js";
import type { Product } from "./system-fixture.js";

const tag = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];
const uploadName = "Upload skills";

async function openUpload(page: Page, settings: ReturnType<Page["getByRole"]>) {
  await settings.getByRole("button", { name: "Add skill", exact: true }).click();
  await page.getByRole("menuitem", { name: uploadName, exact: true }).click();
  return page.getByRole("dialog", { name: uploadName, exact: true });
}

function archive(files: Record<string, string>) {
  return { name: "local-skill.zip", mimeType: "application/zip",
    buffer: Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, strToU8(content)])))) };
}

function markdown(name: string) {
  return `---\nname: ${name}\ndescription: Local migration fixture\nlicense: MIT\n---\n\nOriginal instructions.\n`;
}

async function localSkill(product: Product, name: string) {
  const skills: Array<{ id: string; name: string }> = await product.api("/api/skills");
  return skills.find(skill => skill.name === name);
}

async function removeOwnedSkill(product: Product, name: string) {
  const skill = await localSkill(product, name);
  if (skill) await product.api(`/api/skills/${encodeURIComponent(skill.id)}`, undefined, "DELETE");
}

test("a local Skill package rejects a missing manifest and opens its imported resources", { tag }, async ({ page, product, openSettings }) => {
  const name = `owned-folder-${randomUUID().slice(0, 8)}`;
  const reference = "Installed reference content";
  const settings = await openSettings("Skills");
  try {
    const dialog = await openUpload(page, settings);
    const input = dialog.locator('input[type="file"]');
    const confirm = dialog.getByRole("button", { name: "OK", exact: true });
    const before = await product.api("/api/skills");

    await input.setInputFiles(archive({ "references/guide.md": reference }));
    await confirm.click();
    await expect(dialog.getByRole("alert")).toContainText(/no SKILL\.md|not one package directory/);
    expect(await product.api("/api/skills")).toEqual(before);

    await input.setInputFiles(archive({ "SKILL.md": markdown(name), "references/guide.md": `# ${reference}\n` }));
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    const row = settings.locator(".settings-card").filter({ hasText: name });
    await row.locator(".settings-card-main").click();
    await settings.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(settings.locator(".skill-file-tree")).toContainText("SKILL.md");
    await expect(settings.getByRole("button", { name: "references", exact: true })).toHaveAttribute("aria-expanded", "true");
    await settings.getByRole("button", { name: "guide.md", exact: true }).click();
    await expect(settings.getByRole("heading", { name: reference, exact: true })).toBeVisible();
  } finally {
    await removeOwnedSkill(product, name);
  }
});

test("a single SKILL.md keeps its license through the Desktop edit and export", { tag }, async ({ page, product, openSettings }) => {
  const name = `owned-manifest-${randomUUID().slice(0, 8)}`;
  await page.evaluate(() => {
    const target = window as Window & { exportedSkill?: { filename?: string; bytes?: number[] } };
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async (options: { suggestedName?: string }) => ({
        createWritable: async () => ({
          close: async () => undefined,
          write: async (blob: Blob) => {
            target.exportedSkill = { filename: options.suggestedName, bytes: Array.from(new Uint8Array(await blob.arrayBuffer())) };
          },
        }),
      }),
    });
  });
  const settings = await openSettings("Skills");
  try {
    const dialog = await openUpload(page, settings);
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(markdown(name)),
    });
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const card = settings.locator(".settings-card").filter({ hasText: name });
    await card.locator(".settings-card-main").click();
    await expect(settings.locator(".skill-detail-facts")).toContainText("MIT");
    await settings.locator(".skill-detail-page-actions").getByRole("button", { name: "Edit", exact: true }).click();
    const content = settings.getByRole("textbox", { name: "Content", exact: true });
    await content.fill((await content.inputValue()).replace("Original instructions.", "Updated instructions."));
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings.locator(".skill-detail-page")).toBeVisible();
    await settings.locator(".skill-detail-back").click();

    await card.locator(".skill-row-menu-trigger").click();
    const responsePromise = page.waitForResponse(response => response.url().endsWith("/package") && response.request().method() === "GET");
    await settings.getByRole("menuitem", { name: "Export", exact: true }).click();
    expect((await responsePromise).ok()).toBe(true);
    const readExport = () => page.evaluate(() => (window as Window & { exportedSkill?: { filename?: string; bytes?: number[] } }).exportedSkill);
    await expect.poll(readExport).toMatchObject({ filename: `${name}.zip` });
    const saved = unzipSync(Uint8Array.from((await readExport())!.bytes!));
    const entry = Object.entries(saved).find(([path]) => path.endsWith("SKILL.md"));
    expect(entry).toBeDefined();
    expect(strFromU8(entry![1])).toContain("license: MIT");
    expect(strFromU8(entry![1])).toContain("Updated instructions.");

    await card.locator(".skill-row-menu-trigger").click();
    await settings.getByRole("menuitem", { name: "Delete", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: `Delete ${name}`, exact: true });
    await confirm.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(card).toHaveCount(0);
    expect(await localSkill(product, name)).toBeUndefined();
  } finally {
    await removeOwnedSkill(product, name);
  }
});
