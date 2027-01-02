// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { expect, type Page } from "@playwright/test";

/** Open capability management from its primary-navigation entry, not Settings. */
export async function openCapability(page: Page, name: "Skills" | "MCP" | "Specialists" | "技能" | "专家") {
  const entry = page.getByRole("navigation", { name: "ScienceDiscovery", exact: true })
    .getByRole("button", { name, exact: true });
  await entry.click();
  await expect(entry).toHaveAttribute("aria-current", "page");
  const dialog = page.getByRole("dialog", { name: /^(?:Settings|设置)$/ });
  await expect(dialog).toBeVisible();
  return dialog;
}
