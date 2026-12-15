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

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChildProcess } from "node:child_process";
import { expect } from "@playwright/test";

import { test } from "./helpers/e2e.ts";
import {
  api,
  openDesktopSession,
  seedDesktopOrigin,
  sendMessage,
  startDesktopEntry,
  stopDesktopEntry,
  type DesktopRun,
} from "./helpers/desktop-evolve.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  waitForRunTerminal,
  type JourneyFixture,
} from "./helpers/journeys.ts";

/** A local endpoint that rejects the credential. No provider or public network
 *  is involved, and the failure is the one the card's own sentence names. */
async function rejectingModel() {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "JOURNEY_401 <invalid credential>" } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    stop: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

for (const locale of ["zh-CN", "en"] as const) {
  const copy = locale === "zh-CN"
    ? { title: "模型鉴权失败", action: "去设置 › 模型", pane: "模型", localeKey: "sciencediscovery-desktop:locale" }
    : { title: "Model authentication failed", action: "Open Settings › Models", pane: "Models", localeKey: "sciencediscovery-desktop:locale" };

  /**
   * E2E-META
   * Purpose: A rejected credential names its cause on the Run's failure card, and the card's settings control opens the model pane the sentence already names.
   * Steps:
   *   1. Submit a task to a local endpoint that answers 401 and read the typed failure on the card.
   *   2. Activate the card's settings control and verify the settings dialog opens on the model pane.
   *   3. Close the dialog and verify the card and its control are still there, with no second Run created.
   * Environment: Isolated built API at E2E_BASE_URL; desktop Vite entry on 4178; pinned Chromium at 1440x900.
   * Type: mocked
   * LLM: journey-owned loopback endpoint returning a deterministic 401; no provider call.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: none; non-local browser requests are blocked.
   * Credentials: E2E_API_TOKEN for the isolated API; synthetic model credential with no external access.
   * CostSideEffects: Journey-owned model, Project and Session removed in finally; no external requests or cost.
   */
  test(`desktop failure card opens its settings pane: ${locale}`, {
    tag: ["@mocked", "@isolation:session", "@category:e2e", "@os:linux", "@arch:amd64", "@model:mock", "@sandbox:none"],
  }, async ({ page, journey }) => {
    test.setTimeout(120_000);
    const model = await rejectingModel();
    let fixture: JourneyFixture | undefined;
    let entry: ChildProcess | undefined;
    journey.scenario({
      goal: "Read why a Run failed and follow the card's own settings control to the pane that can fix it.",
      preconditions: [`界面语言 ${locale}`, "服务返回稳定的 401 鉴权失败", "独立 API 与桌面 Vite，仅调用本地模型桩"],
    });
    try {
      await seedDesktopOrigin(page);
      await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [copy.localeKey, locale] as const);
      fixture = await createProjectAndSession(page, {
        projectName: `Failure settings ${locale} ${Date.now()}`,
        sessionTitle: "Failure settings session",
        model: { baseUrl: model.baseUrl, apiToken: "journey-local-only", model: "journey-stub", name: `Failure settings ${Date.now()}`, apiVariant: "openai" },
      });
      entry = await startDesktopEntry();
      await openDesktopSession(page, { ...fixture, modelOwned: true });

      await journey.step("读出失败原因", "任务以鉴权失败结束，卡片用当前语言说明原因，设置入口就在摘要下面。", async () => {
        const run = await sendMessage(page, fixture!.session.id, "Check the failure card");
        expect((await waitForRunTerminal(page, fixture!.session.id, run.id)).status).toBe("failed");
        const card = page.locator(".run-failure-row");
        await expect(card).toBeVisible();
        await expect(card.locator(".run-failure-heading h3")).toHaveText(copy.title);
        await expect(card.getByRole("button", { name: copy.action, exact: true })).toBeVisible();
        // The provider's own words stay folded; the card states the cause and
        // the place the button goes, not a raw diagnostic.
        await expect(card.locator(".run-failure-summary")).not.toContainText("JOURNEY_401");
      });

      await journey.step("按下设置入口", "设置对话框直接停在模型页，而不是让人自己去找。", async () => {
        await page.locator(".run-failure-row").getByRole("button", { name: copy.action, exact: true }).click();
        const settings = page.locator(".config-panel");
        await expect(settings).toBeVisible();
        await expect(settings.locator("#settings-nav-option-models")).toHaveAttribute("aria-current", "page");
        await expect(settings.locator(".settings-detail-header h3")).toHaveText(copy.pane);
      });

      await journey.step("关掉设置后接着重试", "卡片仍在原位，入口仍可再用；打开设置没有开新的一轮。", async () => {
        const runsPath = `/api/sessions/${encodeURIComponent(fixture!.session.id)}/runs`;
        const before = await api<DesktopRun[]>(page, runsPath);
        await page.keyboard.press("Escape");
        await expect(page.locator(".config-panel")).toHaveCount(0);
        await expect(page.locator(".run-failure-row")).toBeVisible();
        await expect(page.locator(".run-failure-row").getByRole("button", { name: copy.action, exact: true })).toBeVisible();
        const after = await api<DesktopRun[]>(page, runsPath);
        expect(after.length).toBe(before.length);
      });
    } finally {
      await stopDesktopEntry(entry);
      try {
        if (fixture) await cleanupJourney(page, fixture);
      } finally {
        await model.stop();
      }
    }
  });
}
