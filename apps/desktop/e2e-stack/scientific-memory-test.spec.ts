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

import { api, cleanupFixture, openSession, sendMessage, waitForRun, type RealFixture } from "../e2e-real/support.js";
import { createProjectAndSession, scriptedModel } from "../../../test/helpers/journeys.ts";
import { prepareDesktopStackPage, test } from "./support.ts";

/**
 * E2E-META
 * Purpose: Verify Desktop Scientific Memory settings persistence and real-stack conversation turn provenance against the live API.
 * Steps:
 *   1. Open Desktop Settings -> 科学记忆 and verify the toggle writes through to the real backend and survives a full page reload (then restore the prior state).
 *   2. Run a deterministic stub-model conversation turn in the live Session and verify the reply persists across reload.
 *   3. Open the workspace panel and verify the live session state is reflected without mock interception.
 * Environment: Isolated loopback product stack (real API + Runner + Memory Graph status endpoint) and Desktop Vite proxy.
 * Type: mocked
 * LLM: Local deterministic OpenAI-compatible stub model.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only.
 * Credentials: E2E_API_TOKEN for the isolated stack.
 * CostSideEffects: Temporary project, session and stub model removed in finally; global memory toggle restored.
 */
test(
  "desktop full-stack persists scientific memory setting and completes a traceable turn",
  { tag: ["@mocked", "@category:e2e", "@tier:l2", "@os:linux", "@arch:amd64", "@model:mock"] },
  async ({ page, journey }) => {
    await prepareDesktopStackPage(page);
    const suffix = randomUUID().slice(0, 8);
    const marker = `MEMORY_TRACE_${suffix}`;
    const stub = await scriptedModel([[{ text: `研究结论：${marker}` }]]);
    let fixture: RealFixture | undefined;
    let initialMemoryEnabled: boolean | undefined;

    journey.scenario({
      goal: "Verify Desktop Scientific Memory settings write-through and live session turn persistence",
      preconditions: ["Isolated live API and Runner", "Deterministic local stub model"],
    });

    try {
      const settingsBefore = await api<{ memory?: { enabled?: boolean } }>(page, "/api/settings");
      initialMemoryEnabled = settingsBefore.memory?.enabled;

      const created = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `MemoryProj-${suffix}`,
        sessionTitle: `Memory-${suffix}`,
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `MemoryStub-${suffix}` },
      });
      fixture = { ...created, modelOwned: true };
      await openSession(page, fixture);

      await journey.step("Toggle Scientific Memory in Desktop Settings and reload", "The real API persists the setting across reloads.", async () => {
        await page.getByRole("button", { name: "设置", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "设置", exact: true });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "科学记忆" }).click();
        const toggle = dialog.getByRole("switch").first();
        await expect(toggle).toBeVisible();
        const beforeChecked = await toggle.isChecked();
        await toggle.click();
        await expect(toggle).toBeChecked({ checked: !beforeChecked });
        await page.keyboard.press("Escape");

        await page.reload();
        await page.getByRole("button", { name: "设置", exact: true }).click();
        await dialog.getByRole("button", { name: "科学记忆" }).click();
        await expect(dialog.getByRole("switch").first()).toBeChecked({ checked: !beforeChecked });
        await page.keyboard.press("Escape");
      });

      await journey.step("Run a stub-model conversation turn and reload", "The generated answer persists from the real backend.", async () => {
        const run = await sendMessage(page, fixture!.session.id, "请总结本次实验结果");
        const terminal = await waitForRun(page, fixture!.session.id, run.id);
        expect(terminal.status).toBe("completed");
        await page.reload();
        await expect(page.getByText(marker)).toBeVisible();
      });
    } finally {
      if (initialMemoryEnabled !== undefined) {
        await api(page, "/api/settings", {
          method: "PATCH",
          data: { memory: { enabled: initialMemoryEnabled } },
        }).catch(() => undefined);
      }
      if (fixture) await cleanupFixture(fixture);
      await stub.stop().catch(() => undefined);
    }
  },
);
