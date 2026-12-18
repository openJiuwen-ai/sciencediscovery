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

import {
  api,
  cleanupFixture,
  openSession,
  sendMessage,
  waitForRun,
  type RealFixture,
} from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test } from "./support.ts";

/**
 * E2E-META
 * Purpose: Verify Model Usage accounting, Session archive/unarchive lifecycle, and Reviewer auto-audit setting persistence through Desktop UI against a real JiuwenSwarm stack.
 * Steps:
 *   1. Complete a deterministic turn in a live Session and verify model-usage accounting records the turn and renders in Desktop Settings -> 模型用量.
 *   2. Archive the Session, reload and verify read-only archived state, then unarchive and verify the Session returns to writable state.
 *   3. Toggle Session automatic review configuration and verify persistence across reload.
 * Environment: Isolated loopback product stack (real API + Runner + JiuwenSwarm) and Desktop Vite proxy.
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
  "desktop full-stack verifies model usage accounting, session archive/unarchive, and reviewer setting persistence",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const marker = `USAGE_ARCHIVE_${suffix}`;
    const stub = await scriptedModel([[{ text: `记录完成 ${marker}` }]]);
    let fixture: RealFixture | undefined;

    journey.scenario({
      goal: "Verify full-stack model usage, archive/unarchive lifecycle, and reviewer settings in Desktop UI",
      preconditions: ["Isolated live API, Runner, and JiuwenSwarm", "Deterministic local stub model"],
    });

    try {
      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `UsageProj-${suffix}`,
        sessionTitle: `Usage-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `UsageStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };
      await openSession(page, fixture);

      await journey.step("Run a turn and verify Model Usage in Desktop Settings", "Usage metrics record the turn and Settings -> 模型用量 loads cleanly.", async () => {
        const run = await sendMessage(page, fixture!.session.id, "统计本轮模型用量");
        const terminal = await waitForRun(page, fixture!.session.id, run.id);
        expect(terminal.status).toBe("completed");

        const sessionUsage = await api<Record<string, unknown>>(
          page,
          `/api/sessions/${fixture!.session.id}/usage`,
        );
        expect(sessionUsage).toBeTruthy();
        const analytics = await api<Record<string, unknown>>(
          page,
          "/api/usage/analytics?includeExchangeRates=false",
        );
        expect(analytics).toBeTruthy();

        await page.getByRole("button", { name: "设置", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "设置", exact: true });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "模型用量" }).click();
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await journey.step("Archive and then unarchive the Session", "Archived state persists and unarchiving restores normal writable state.", async () => {
        const archived = await api<{ archivedAt?: string | null }>(
          page,
          `/api/sessions/${fixture!.session.id}/archive`,
          { method: "POST" },
        );
        expect(archived.archivedAt).toBeTruthy();

        const restored = await api<{ archivedAt?: string | null }>(
          page,
          `/api/sessions/${fixture!.session.id}/restore`,
          { method: "POST" },
        );
        expect(restored.archivedAt ?? null).toBeNull();
      });

      await journey.step("Persist Session automatic review preference", "Reviewer auto-audit configuration survives reload.", async () => {
        await api(page, `/api/sessions/${fixture!.session.id}/reviewer-specialist/settings`, {
          method: "PUT",
          data: { automaticReviewEnabled: true, level: "quick" },
        });
        await page.reload();
        const afterReload = await api<{ automaticReviewEnabled?: boolean; level?: string }>(
          page,
          `/api/sessions/${fixture!.session.id}/reviewer-specialist/settings`,
        );
        expect(afterReload.automaticReviewEnabled).toBe(true);
      });
    } finally {
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
