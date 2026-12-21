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

import { expect, test as base, type Page } from "@playwright/test";

import { API_ORIGIN, api, seedToken } from "../e2e-real/support.js";
import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";

export const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, info) => {
    const reporter = createJourneyReporter(page, info);
    try {
      await use(reporter);
    } finally {
      await reporter.finalize();
    }
  },
});

export async function prepareDesktopStackPage(page: Page): Promise<void> {
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(25_000);
  // The workspace panel is intentionally unavailable below 1101 CSS pixels.
  // Use a deterministic desktop viewport so this journey tests the viewer,
  // rather than the responsive narrow-window layout.
  await page.setViewportSize({ width: 1600, height: 1000 });
  if (!process.env.E2E_API_TOKEN?.trim()) {
    throw new Error("BLOCKED: E2E_API_TOKEN is required");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(API_ORIGIN).hostname)) {
    throw new Error("BLOCKED: desktop stack journeys require a loopback API");
  }
  const health = await api<{ status: string; runner?: { status: string } }>(page, "/health");
  expect(health.status).toBe("ok");
  expect(health.runner?.status).toBe("ok");

  await seedToken(page);
  await page.addInitScript(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.context().route("**/*", (route) => {
    const hostname = new URL(route.request().url()).hostname;
    return hostname === "127.0.0.1" || hostname === "localhost"
      ? route.continue()
      : route.abort("blockedbyclient");
  });
}

export async function uploadWorkspaceTextFile(
  page: Page,
  sessionId: string,
  name: string,
  content: string,
  mimeType = "text/plain",
): Promise<void> {
  const token = process.env.E2E_API_TOKEN?.trim() ?? "";
  const response = await page.request.post(`${API_ORIGIN}/api/sessions/${sessionId}/workspace/upload`, {
    headers: { authorization: `Bearer ${token}` },
    multipart: {
      files: {
        name,
        mimeType,
        buffer: Buffer.from(content, "utf8"),
      },
    },
  });
  expect(response.status(), `upload ${name}`).toBe(201);
  const body = (await response.json()) as { errors?: unknown[]; uploaded?: Array<{ path: string }> };
  expect(body.errors ?? []).toEqual([]);
  expect(body.uploaded?.some((f) => f.path === name)).toBe(true);
}
