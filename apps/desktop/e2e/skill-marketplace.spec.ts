/**
 * E2E-META
 * Purpose: Browse the Skill marketplace in a real browser at a wide and a narrow viewport, filter its long English listings, install one through the confirmation dialog, and open its detail page.
 * Steps:
 *   1. Open 设置 › 技能 and enter 技能广场; assert the breadcrumb, the card count and that every long name wraps without clipping or overlapping its neighbours.
 *   2. Narrow the grid by description search and by discipline; assert the result count follows.
 *   3. Install the first listing through the confirmation dialog; assert the card flips to 已安装 in place and a success toast appears.
 *   4. Open the installed listing's detail page, assert its instructions and provenance digest, then return to the marketplace list.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; viewports 1600×1000 and 900×900; Chinese UI with long English package names.
 * Type: mocked
 * LLM: none; no model call is made.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; the mock answers every /api/ request.
 * Credentials: none beyond the fixture's local token.
 * CostSideEffects: none; local fixtures only.
 */
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { expect, test, type Page } from "@playwright/test";

import {
  installMockApi,
  makeSession,
  TOKEN,
  TOKEN_STORAGE_KEY,
  type JsonRecord,
} from "./fixtures.js";

const SNAPSHOT = "a".repeat(64);
const ALPHA = "sequence-alignment-and-variant-annotation-workbench-for-long-read-genomes";
const BETA = "cross-species-phylogenetic-tree-reconstruction-and-bootstrap-confidence-report";
const GAMMA = "single-cell-transcriptomic-clustering-and-marker-gene-enrichment-pipeline";
const DELTA = "protein-structure-refinement-with-experimental-density-map-validation";
const EPSILON = "Not_A_Usable_Skill_Id_with_an_unusually_long_explanatory_name";

function listing(
  name: string,
  domain: string,
  subdomain: string,
  description: string,
  installation: JsonRecord,
): JsonRecord {
  return {
    assetId: `${domain}/${subdomain}/${name}`,
    author: "ScienceDiscovery Hub",
    category: { domain, subdomain },
    description,
    download: { sha256: "b".repeat(64), size: 4_096 + name.length },
    hardware: "cpu",
    labels: {
      domain: { en: domain === "biology" ? "Biology" : "Chemistry", zh: domain === "biology" ? "生物" : "化学" },
      hardware: { en: "CPU", zh: "CPU" },
      subdomain: { en: subdomain, zh: subdomain },
      type: { en: "Analysis", zh: "分析" },
    },
    name,
    source: "github.com/sciencediscovery/skills",
    type: "analysis",
    version: "2026.12.1",
    installation,
  };
}

const ENTRIES = [
  listing(ALPHA, "biology", "bioinformatics", "Aligns long-read sequences, calls variants and writes an auditable mitochondrial annotation report for every sample in the batch.", { kind: "not-installed" }),
  listing(BETA, "biology", "evolution", "Builds a cross-species phylogenetic tree and reports bootstrap confidence for every branch it keeps.", { kind: "installed", locallyModified: false, revision: 1, skillId: BETA, updateAvailable: false }),
  listing(GAMMA, "biology", "single-cell", "Clusters single-cell transcriptomes and ranks marker genes per cluster with enrichment notes.", { kind: "installed", locallyModified: true, revision: 2, skillId: GAMMA, updateAvailable: true }),
  listing(DELTA, "chemistry", "structural-biology", "Refines a protein structure against an experimental density map and records the validation statistics.", { kind: "name-taken", skillId: DELTA }),
  listing(EPSILON, "chemistry", "quantum", "An entry whose hub name cannot become a catalog id, kept visible so the reason is readable.", { kind: "incompatible", reason: "name-rule" }),
];

const MARKETPLACE: JsonRecord = {
  entries: ENTRIES,
  fetchedAt: "2026-12-02T08:00:00.000Z",
  refreshing: false,
  snapshotId: SNAPSHOT,
  stale: false,
};

async function openSkills(page: Page): Promise<void> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "技能", exact: true }).click();
  await expect(settings.locator(".skill-list-head")).toBeVisible();
}

async function openMarketplace(page: Page) {
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "技能广场", exact: true }).click();
  await expect(settings.locator(".skill-marketplace-toolbar")).toBeVisible();
  return settings;
}

/** A string the browser can measure: the element's content is cut off. */
async function clipped(locator: ReturnType<Page["locator"]>): Promise<boolean> {
  return locator.evaluate((element) => (
    element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1
  ));
}

for (const viewport of [
  { name: "wide", width: 1600, height: 1000 },
  { name: "narrow", width: 900, height: 900 },
] as const) {
  test(`技能广场 stays readable and installs a long listing at the ${viewport.name} viewport`, { tag: "@mocked" }, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.addInitScript(
      ([key, value]) => localStorage.setItem(key, value),
      [TOKEN_STORAGE_KEY, TOKEN] as const,
    );
    await installMockApi(page, {
      marketplace: MARKETPLACE,
      sessions: [makeSession()],
    });
    await page.goto("/");
    await openSkills(page);
    const settings = await openMarketplace(page);

    // The breadcrumb names the page, and the cards answer the catalog.
    await expect(settings.locator(".skill-breadcrumb")).toContainText("技能");
    await expect(settings.locator(".skill-breadcrumb")).toContainText("技能广场");
    const cards = settings.locator(".skill-marketplace-card");
    await expect(cards).toHaveCount(ENTRIES.length);
    await expect(settings.getByText(`显示 ${ENTRIES.length} 个 / 共 ${ENTRIES.length} 个`)).toBeVisible();

    // Long English names wrap instead of clipping, and cards do not overlap.
    const names = cards.locator(".settings-card-main strong");
    for (let index = 0; index < await names.count(); index += 1) {
      expect(await clipped(names.nth(index)), "a card name is cut off").toBe(false);
    }
    const boxes = [];
    for (let index = 0; index < await cards.count(); index += 1) {
      const box = await cards.nth(index).boundingBox();
      expect(box, "a card has no box").not.toBeNull();
      boxes.push(box!);
    }
    for (let left = 0; left < boxes.length; left += 1) {
      for (let right = left + 1; right < boxes.length; right += 1) {
        const overlapX = Math.min(boxes[left]!.x + boxes[left]!.width, boxes[right]!.x + boxes[right]!.width)
          - Math.max(boxes[left]!.x, boxes[right]!.x);
        const overlapY = Math.min(boxes[left]!.y + boxes[left]!.height, boxes[right]!.y + boxes[right]!.height)
          - Math.max(boxes[left]!.y, boxes[right]!.y);
        expect(overlapX > 1 && overlapY > 1, `cards ${left} and ${right} overlap`).toBe(false);
      }
    }
    const toolbar = await settings.locator(".skill-marketplace-toolbar").boundingBox();
    expect(await clipped(settings.locator(".skill-marketplace-toolbar"))).toBe(false);
    expect(toolbar!.y + toolbar!.height).toBeLessThanOrEqual(boxes[0]!.y + 1);

    // The search reads the description, and the discipline narrows by category.
    const search = settings.getByRole("searchbox", { name: "搜索技能" });
    await search.fill("mitochondrial");
    await expect(cards).toHaveCount(1);
    await expect(settings.getByText("显示 1 个 / 共 5 个")).toBeVisible();
    await search.fill("");
    await settings.getByRole("combobox", { name: "学科" }).selectOption({ label: "化学（2）" });
    await expect(cards).toHaveCount(2);
    await expect(settings.getByText("显示 2 个 / 共 5 个")).toBeVisible();
    await settings.getByRole("combobox", { name: "学科" }).selectOption({ label: "学科" });
    await expect(cards).toHaveCount(ENTRIES.length);

    // Install the first listing; the card flips in place and the toast says so.
    const alpha = cards.filter({ hasText: ALPHA });
    await alpha.getByRole("button", { name: "安装", exact: true }).click();
    const confirm = page.locator(".confirm-footer");
    await expect(confirm.getByRole("button", { name: "安装", exact: true })).toBeVisible();
    await confirm.getByRole("button", { name: "安装", exact: true }).click();
    await expect(alpha.getByRole("button", { name: "已安装", exact: true })).toBeVisible();
    await expect(settings.getByText(`已安装「${ALPHA}」。`)).toBeVisible();

    // The detail page carries the hub's instructions and the full digest.
    await alpha.locator(".settings-card-main").click();
    await expect(settings.locator(".skill-breadcrumb")).toContainText(ALPHA);
    await expect(settings.locator(".skill-marketplace-doc h1")).toHaveText(ALPHA);
    await expect(settings.locator(".skill-marketplace-provenance")).toContainText("来源与验证");
    await expect(settings.locator(".skill-marketplace-provenance")).toContainText("b".repeat(64));
    await settings.getByRole("button", { name: "返回技能广场" }).click();
    await expect(settings.locator(".skill-marketplace-toolbar")).toBeVisible();
    await expect(alpha.getByRole("button", { name: "已安装", exact: true })).toBeVisible();
  });
}
