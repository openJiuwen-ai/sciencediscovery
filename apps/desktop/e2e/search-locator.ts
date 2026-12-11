// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import type { Page } from "@playwright/test";

/** The search entry moves with the task navigation; identify it by its localized accessible name. */
export function searchButton(page: Page) {
  return page.getByRole("button", { name: /^(?:Search|搜索)$/u, exact: true });
}
