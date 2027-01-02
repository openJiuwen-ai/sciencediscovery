/**
 * E2E-META
 * Purpose: Verify skill install through the Desktop product flow.
 * Steps:
 *   1. Verify that same-name upload creates a renamed skill, preserves the disabled original and retries enable without reinstalling.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Owned loopback Git service and local git.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./skill-adapter.fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"];
test("R2-APPC-064 same-name upload creates a renamed skill, preserves the disabled original and retries enable without reinstalling", { tag: tags, annotation: [{ type: "case", description: "R2-APPC-064" }, { type: "spec_correction", description: "Desktop upload explicitly uses onDuplicate=rename; it cannot update the same ID. Real rename/new install plus independent enable retry is verified; no original upload-update claim." }] }, async ({ product, page, openSettings, skillAdapter }) => {
  const name = `owned-disabled-${randomUUID().slice(0, 8)}`, freshName = `owned-fresh-${randomUUID().slice(0, 8)}`;
  const old = await product.api("/api/skills", { name, description: "Owned disabled update", instructions: "Original disabled bytes" });
  skillAdapter.skills.set(old.id, { name: old.id, skillId: old.id, enabled: false, source: "sciencediscovery" });
  const uploads: string[] = [], enabled: Array<{ id: string; body: any }> = [];
  page.on("request", request => { const url = new URL(request.url()); if (request.method() === "POST" && url.pathname === "/api/skills/import") { uploads.push(url.pathname); } const match = url.pathname.match(/^\/api\/jiuwenswarm\/skills-by-id\/([^/]+)$/); if (request.method() === "PUT" && match) { enabled.push({ id: decodeURIComponent(match[1]!), body: request.postDataJSON() }); } });
  const settings = await openSettings("Skills");
  const upload = async (skillName: string, instructions: string) => {
    await settings.getByRole("button", { name: "Add skill", exact: true }).click(); await page.getByRole("menuitem", { name: "Upload skills", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Upload skills", exact: true });
    await dialog.locator('input[type="file"]').setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(`---\nname: ${skillName}\ndescription: Owned upload lifecycle\n---\n\n${instructions}\n`) });
    await dialog.getByRole("button", { name: "OK", exact: true }).click(); await expect(dialog).toHaveCount(0);
  };
  try {
    skillAdapter.failNextEnable = true; await upload(name, "Renamed package exact bytes");
    await expect(settings.locator(".skill-toast.is-error")).toContainText(/not enabled|could not be enabled/i);
    const fresh = (await product.api("/api/skills")).find((row: any) => row.id !== old.id && row.name.startsWith(name)); expect(fresh).toBeTruthy(); expect(fresh.id).not.toBe(old.id);
    expect(enabled).toEqual([{ id: fresh.id, body: { enabled: true } }]); expect(skillAdapter.skills.get(fresh.id)!.enabled).toBe(false);
    expect(JSON.stringify(await product.api(`/api/skills/${old.id}/skill-md`))).toContain("Original disabled bytes"); expect(skillAdapter.skills.get(old.id)!.enabled).toBe(false);
    const row = settings.locator(".settings-card").filter({ hasText: fresh.name }); await row.getByRole("switch").click();
    await expect(row.getByRole("switch")).toBeChecked(); await expect.poll(() => skillAdapter.skills.get(fresh.id)!.enabled).toBe(true);
    expect(uploads).toHaveLength(1); expect(enabled).toEqual([{ id: fresh.id, body: { enabled: true } }, { id: fresh.id, body: { enabled: true } }]);
    expect(skillAdapter.skills.get(old.id)!.enabled).toBe(false); expect(JSON.stringify(await product.api(`/api/skills/${fresh.id}/skill-md`))).toContain("Renamed package exact bytes");
    await upload(freshName, "New package exact bytes"); const newSkill = (await product.api("/api/skills")).find((item: any) => item.name === freshName); await expect.poll(() => skillAdapter.skills.get(newSkill.id)?.enabled).toBe(true); expect(uploads).toHaveLength(2);
    await page.reload(); const reopened = await openSettings("Skills"); await expect(reopened.locator(".settings-card").filter({ hasText: fresh.name }).getByRole("switch")).toBeChecked(); expect((await product.api("/api/jiuwenswarm/skills")).skills.find((item: any) => item.skillId === old.id).enabled).toBe(false);
  } finally { for (const skill of (await product.api("/api/skills")).filter((row: any) => row.name.startsWith(name) || row.name === freshName)) await product.api(`/api/skills/${skill.id}`, undefined, "DELETE"); }
});
