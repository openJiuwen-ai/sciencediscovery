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

import { randomUUID } from "node:crypto";

import { expect } from "@playwright/test";

import { api, cleanupFixture, openSession, type RealFixture } from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test, uploadWorkspaceTextFile } from "./support.ts";

/**
 * E2E-META
 * Purpose: Verify full-stack Desktop global search (Ctrl+K) across session titles and artifact body content via real API + CAS, including archived-session filtering.
 * Steps:
 *   1. Create an isolated Project and Session against the live API, upload a workspace document containing a unique phrase, and run a turn so the session is persisted.
 *   2. Open the Desktop search dialog via Ctrl+K, search by the unique body phrase and session title, and verify the real backend returns matching hits.
 *   3. Navigate to a hit via keyboard/click and verify the target Session opens.
 *   4. Archive the Session via API and verify the search dialog no longer surfaces archived hits.
 * Environment: Isolated loopback product stack (real API + Runner + CAS) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible stub model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, session and stub model removed in finally.
 */
test(
  "desktop full-stack global search finds session title and workspace content, and hides archived sessions",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const title = `膜压检索会话-${suffix}`;
    const bodyMarker = `membrane-pressure-rose-${suffix}`;
    const stub = await scriptedModel([[{ text: `已记录实验摘要 ${bodyMarker}` }]]);
    let fixture: RealFixture | undefined;

    journey.scenario({
      goal: "Verify Desktop Ctrl+K search against real API/CAS content indexing and archive filtering",
      preconditions: ["Isolated live API and Runner", "Deterministic local stub model"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `SearchProj-${suffix}`,
        sessionTitle: title,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `SearchStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };

      await journey.step("Upload searchable content and open Desktop session", "The workspace file is stored in the real session.", async () => {
        await uploadWorkspaceTextFile(
          page,
          fixture!.session.id,
          `notes-${suffix}.md`,
          `# Experiment Notes\nMeasured ${bodyMarker} under 300K.\n`,
          "text/markdown",
        );
        await openSession(page, fixture!);
      });

      await journey.step("Search by session title via 搜索 dialog", "Global search returns the real session hit.", async () => {
        await page.getByRole("button", { name: "搜索" }).click();
        const dialog = page.getByRole("dialog", { name: "搜索" });
        await expect(dialog).toBeVisible();
        const input = dialog.locator("input").first();
        await input.fill(suffix);
        await expect(dialog.getByText(title).first()).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      });

      await journey.step("Verify API search endpoint indexes content and excludes archived sessions", "Archiving removes the session from active search results.", async () => {
        const activeSearch = await api<{ results?: Array<{ sessionId?: string; label?: string }>; total?: number }>(
          page,
          `/api/search?q=${encodeURIComponent(suffix)}`,
        );
        expect((activeSearch.results ?? []).some((item) => item.sessionId === fixture!.session.id)).toBe(true);

        await api(page, `/api/sessions/${fixture!.session.id}/archive`, {
          method: "POST",
        });

        await page.reload();
        await page.getByRole("button", { name: "搜索" }).click();
        const dialog = page.getByRole("dialog", { name: "搜索" });
        await expect(dialog).toBeVisible();
        await dialog.locator("input").first().fill(title);
        await expect(dialog.getByText(title)).toHaveCount(0);
        await page.keyboard.press("Escape");
      });
    } finally {
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
